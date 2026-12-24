import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

final class ElementRecord {
    let index: Int
    let identifier: String?
    let element: AXUIElement?
    let localFrame: CGRect?
    let role: String?
    let rawActions: [String]
    let prettyActions: [String]
    let isSyntheticText: Bool
    let webAreaDepth: Int?
    let textRevision: EditorRevision?
    var controlLabel: String?
    // AX ranges are UTF-16. Only expose a bounded fragment of visible
    // text from the focused editor, even if AXValue holds the whole file.
    static func visibleExcerpt(_ text: String, range: CFRange) -> (start: Int, end: Int, excerpt: String)? {
        let s = text as NSString
        guard range.location >= 0, range.length > 0, range.location < s.length,
              range.length <= s.length - range.location else { return nil }
        let slice = s.substring(with: NSRange(location: range.location, length: min(1536, range.length)))
        return (range.location, range.location + range.length, slice)
    }

    var controlDisabled = false
    var mayReportFocus = false
    var numericValue: SideDiveNumericValue?
    var visibleMenuCommand: SideDiveMenu.Command?
    var scrollThumb: CGRect?
    var scrollValue: Double?
    var visibleText: (start: Int, end: Int, excerpt: String)?
    var toggleState: Int?

    init(
        index: Int,
        identifier: String?,
        element: AXUIElement?,
        localFrame: CGRect?,
        role: String? = nil,
        rawActions: [String],
        prettyActions: [String],
        isSyntheticText: Bool = false,
        webAreaDepth: Int? = nil,
        textRevision: EditorRevision? = nil
    ) {
        self.index = index
        self.identifier = identifier
        self.element = element
        self.localFrame = localFrame
        self.role = role
        self.rawActions = rawActions
        self.prettyActions = prettyActions
        self.isSyntheticText = isSyntheticText
        self.webAreaDepth = webAreaDepth
        self.textRevision = textRevision
    }
}

enum SnapshotMode {
    case accessibility
    case fixture
}

enum SnapshotRecoveryPolicy: Equatable {
    case allowActivation
    case readOnly
}

/// Only normal-layer windows can become a capture target. Finder's desktop
/// stays on screen even when Finder has no window to act on.
func appOwnsOnScreenWindow(pid: pid_t, windowInfo: [[String: Any]]) -> Bool {
    windowInfo.contains { info in
        windowOwnerPID(info) == pid && info[kCGWindowLayer as String] as? Int == 0
    }
}

func targetWindowIsOnScreen(windowID: CGWindowID?, windowInfo: [[String: Any]]) -> Bool {
    guard let windowID, windowID != 0 else { return false }
    return windowInfo.contains { cgWindowIsOnScreen($0, windowID: windowID) }
}

func liveAppHasOnScreenWindow(pid: pid_t) -> Bool {
    guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        return false
    }
    return appOwnsOnScreenWindow(pid: pid, windowInfo: info)
}

func liveTargetWindowIsOnScreen(windowID: CGWindowID?) -> Bool {
    guard let windowID, windowID != 0 else { return false }
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowID) as? [[String: Any]] ?? []
    return targetWindowIsOnScreen(windowID: windowID, windowInfo: info)
}

private func windowOwnerPID(_ info: [String: Any]) -> pid_t? {
    if let pid = info[kCGWindowOwnerPID as String] as? pid_t {
        return pid
    }
    return (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value
}

private func cgWindowIsOnScreen(_ info: [String: Any], windowID: CGWindowID) -> Bool {
    guard
        let number = info[kCGWindowNumber as String] as? NSNumber,
        number.uint32Value == windowID,
        let onScreen = info[kCGWindowIsOnscreen as String] as? NSNumber
    else {
        return false
    }
    return onScreen.boolValue
}

public struct AccessibilityTreeLimits: Equatable, Sendable {
    public static let defaultMaxNodeCount = 1200
    public static let defaultMaxDepth = 64
    public static let defaults = AccessibilityTreeLimits(
        maxNodeCount: defaultMaxNodeCount,
        maxDepth: defaultMaxDepth
    )

    public let maxNodeCount: Int
    public let maxDepth: Int

    public init(maxNodeCount: Int = defaultMaxNodeCount, maxDepth: Int = defaultMaxDepth) {
        self.maxNodeCount = maxNodeCount
        self.maxDepth = maxDepth
    }

    public func replacing(maxNodeCount: Int? = nil, maxDepth: Int? = nil) -> AccessibilityTreeLimits {
        AccessibilityTreeLimits(
            maxNodeCount: maxNodeCount ?? self.maxNodeCount,
            maxDepth: maxDepth ?? self.maxDepth
        )
    }
}

@usableFromInline
let defaultTextLimit = 500

public struct SnapshotTextLimit: Equatable, Sendable {
    public static let maxKeyword = "max"
    public static let defaults = SnapshotTextLimit(maxCount: defaultTextLimit)
    public static let max = SnapshotTextLimit(maxCount: nil)

    public let maxCount: Int?

    public init(maxCount: Int = defaultTextLimit) {
        precondition(maxCount > 0, "text limit must be positive")
        self.maxCount = maxCount
    }

    private init(maxCount: Int?) {
        self.maxCount = maxCount
    }
}

let accessibilityTreeMaxNodeCount = AccessibilityTreeLimits.defaultMaxNodeCount
let accessibilityTreeMaxDepth = AccessibilityTreeLimits.defaultMaxDepth
let screenshotCaptureTimeout: TimeInterval = 5
let screenshotResultMaxPNGBytes = 900_000
let screenshotResultMaxDimension: CGFloat = 1280
let screenshotResultMinScale: CGFloat = 0.25
private let windowVisibilityRecoveryDelay: TimeInterval = 0.7
private let axWebAreaRole = "AXWebArea"
private let axContentsAttribute = "AXContents"
private let axVisibleChildrenAttribute = "AXVisibleChildren"
private let compactGenericActionTargetMaxWidth: CGFloat = 240
private let compactGenericActionTargetMaxHeight: CGFloat = 120

public struct AppSnapshot {
    public let app: RunningAppDescriptor
    public let windowTitle: String?
    public let windowBounds: CGRect?
    let targetWindowID: CGWindowID?
    let targetWindowLayer: Int?
    public let screenshotPNGData: Data?
    let mode: SnapshotMode
    let treeLines: [String]
    let focusedSummary: String?
    let focusedElement: AXUIElement?
    let selectedText: String?

    let elements: [Int: ElementRecord]
    let observationNote: String?
    var targetWindowElement: AXUIElement? = nil
    var availableWindows: [ObservedAppWindow] = []
    // Only windows proved to belong to this AX root may accompany its live frame.
    var relatedWindowIDs: [CGWindowID] = []
    var liveSheet: SideDiveSheet? = nil
    var sheetKeyboard: SideDiveSheet.Keyboard = .document
    var observationID: String? = nil
    var focusedTextRange: CFRange? = nil
    var usesSelfReportedTextFocus = false
    var focusedElementIndex: Int? = nil
    var focusedTextRevision: EditorRevision? { focusedElementIndex.flatMap { elements[$0]?.textRevision } }
    // The builder already restricts reportedFocus to this AX window. Use
    // the rendered element itself, never an inferred selection or an alias
    // retained for dispatch. No new AX query, text or selection is needed.
    func liveFocusMetadata(controls: [String: [String: Any]]) -> [String: Any]? {
        guard mode == .accessibility, app.pid > 0, let window = targetWindowID, window > 0,
              let root = targetWindowElement, let observationID, !observationID.isEmpty,
              !usesSelfReportedTextFocus, let focusedElement, let index = focusedElementIndex,
              (0..<2500).contains(index), let record = elements[index], record.index == index,
              record.mayReportFocus, !record.isSyntheticText, let element = record.element,
              CFEqual(element, focusedElement), let role = record.role,
              role != "AXSecureTextField", record.visibleMenuCommand == nil,
              (role == "AXWindow") == CFEqual(root, element),
              controls[String(index)]?["role"] as? String == role else { return nil }
        return ["pid": Int(app.pid), "targetWindowID": Int(window), "observationID": observationID,
                "index": String(index), "role": role]
    }

    // Describe the native Save panel's filename editor. Keep the service
    // identity, AX identifiers, path and text out of this observation hint.
    func liveSaveName(controls: [String: [String: Any]]) -> String? {
        guard case .attached(let links) = liveSheet, links.count == 2,
              case .hosted = sheetKeyboard, sheetKeyboard.stillRunning,
              let field = focusedElement, sheetKeyboard.trusts(field, owner: app.pid),
              let index = liveFocusMetadata(controls: controls)?["index"] as? String,
              let role = controls[index]?["role"] as? String, role == kAXTextFieldRole as String,
              !AXTextPrivacy.protected(field) else { return nil }
        return SideDiveSheet.saveName(index: index, depth: links.count, role: role,
            enabled: (controls[index]?["disabled"] as? Bool) == false,
            identifier: stringValue(of: field, attribute: kAXIdentifierAttribute))
    }

    var renderTextLimit: SnapshotTextLimit = .defaults
    var renderTreeLimits: AccessibilityTreeLimits = .defaults
    // Dispatch-only aliases from the requested observation to the refreshed
    // native target. The refreshed cache and rendered state keep their own IDs.
    var actionElementIndexRemapping: [Int: Int] = [:]

    public var renderedText: String {
        renderedText(style: .fullState)
    }

    func withObservationNote(_ note: String) -> AppSnapshot {
        AppSnapshot(
            app: app,
            windowTitle: windowTitle,
            windowBounds: windowBounds,
            targetWindowID: targetWindowID,
            targetWindowLayer: targetWindowLayer,
            screenshotPNGData: screenshotPNGData,
            mode: mode,
            treeLines: treeLines,
            focusedSummary: focusedSummary,
            focusedElement: focusedElement,
            selectedText: selectedText,
            elements: elements,
            observationNote: note,
            targetWindowElement: targetWindowElement,
            availableWindows: availableWindows,
            relatedWindowIDs: relatedWindowIDs,
            liveSheet: liveSheet,
            sheetKeyboard: sheetKeyboard,
            observationID: observationID,
            focusedTextRange: focusedTextRange,
            usesSelfReportedTextFocus: usesSelfReportedTextFocus,
            focusedElementIndex: focusedElementIndex,
            renderTextLimit: renderTextLimit,
            renderTreeLimits: renderTreeLimits,
            actionElementIndexRemapping: actionElementIndexRemapping
        )
    }

    public func renderedText(style: SnapshotTextStyle) -> String {
        var lines: [String] = []
        let displayTitle = displayWindowTitle(windowTitle, appName: app.name)
        let appReference = app.bundleIdentifier ?? app.name

        lines.append("App=\(appReference) (pid \(app.pid))")
        lines.append(windowStateHeader(
            title: displayTitle,
            appName: app.name,
            screenshotPixelSize: screenshotPNGData.flatMap(pngPixelSize),
            observationNote: observationNote
        ))
        if let targetWindowID { lines.append("Window ID=\(targetWindowID)") }
        if let observationID { lines.append("Observation ID=\(observationID)") }
        if !availableWindows.isEmpty {
            lines.append(renderedAvailableWindows(availableWindows, targetWindowID: targetWindowID))
        }
        switch liveSheet {
        case .attached: lines.append("Active sheet. Use only its controls until dismissed.")
        case .ambiguous: lines.append("The active sheet could not be associated with this document.")
        case nil: break
        }
        lines.append(contentsOf: treeLines)

        if let selectedText, !selectedText.isEmpty {
            lines.append("")
            if let focusedElementIndex { lines.append("Focused element_index=\(focusedElementIndex)") }
            lines.append("Selected text: [\(selectedText)]")
        } else if let focusedSummary {
            lines.append("")
            lines.append("The focused UI element is \(focusedSummary).")
        }

        return lines.joined(separator: "\n")
    }
}

public enum SnapshotTextStyle {
    case fullState
    case actionResult
}

extension SideDiveReveal {
    // Only the read immediately before a possible raise can omit the document.
    // The dispatch read after a raise and all published states stay complete.
    final class Preview {
        enum Scope { case pixels, menu, key }
        private let scope: Scope
        private let source: AppSnapshot
        private let originalSize: CGSize
        fileprivate(set) var renderDocument: (() -> AppSnapshot)?

        init?(live: Bool, source: AppSnapshot, windowID: CGWindowID?, observationID: String?,
              intent: ActionObservationIntent, verifyKey: Bool) {
            guard live, source.mode == .accessibility, source.app.pid > 0, let windowID, windowID > 0,
                  let title = source.windowTitle, !title.isEmpty, source.targetWindowLayer != nil,
                  source.targetWindowID == windowID, source.targetWindowElement != nil,
                  let observationID, !observationID.isEmpty, source.observationID == observationID,
                  let bounds = source.windowBounds, !bounds.isEmpty, !bounds.isInfinite,
                  let image = source.screenshotPNGData, source.relatedWindowIDs.isEmpty, source.liveSheet == nil,
                  !source.usesSelfReportedTextFocus else { return nil }
            self.source = source
            switch intent {
            case .coordinate where !verifyKey:
                scope = .pixels
            case .element(let id) where !verifyKey:
                guard let index = Int(id), let record = source.elements[index],
                      record.element != nil, !record.isSyntheticText, !record.controlDisabled,
                      record.visibleMenuCommand?.enabled == true || SideDiveMenu.barTitle(record) != nil
                else { return nil }
                scope = .menu
            case .focusedInput where verifyKey:
                guard let index = source.focusedElementIndex, let old = source.elements[index],
                      let element = old.element, let focus = source.focusedElement, CFEqual(element, focus),
                      !old.isSyntheticText, !old.controlDisabled, old.textRevision == nil,
                      source.focusedTextRange == nil, source.selectedText == nil else { return nil }
                scope = .key
            default: return nil
            }
            guard let size = pngPixelSize(image) else { return nil }
            originalSize = size
        }

        func sameWindow(_ window: AXUIElement, owner: pid_t, id: CGWindowID, layer: Int, title: String?,
                        bounds: CGRect, pixels: CGSize?) -> Bool {
            guard let prior = source.targetWindowElement, CFEqual(window, prior),
                  let title, let original = source.windowTitle, title.utf8.elementsEqual(original.utf8),
                  owner == source.app.pid, id == source.targetWindowID, layer == source.targetWindowLayer,
                  bounds == source.windowBounds, pixels == originalSize else { return false }
            return true
        }

        fileprivate func canDefer(window: AXUIElement, capture: WindowCapture, app: RunningAppDescriptor,
                                  title: String?, context: RenderContext) -> Bool {
            let id = capture.windowID, bounds = capture.bounds
            let focus = context.focusedElement, range = context.focusedTextRange
            guard app.pid == source.app.pid, scope == .menu || focus != nil,
                  sameWindow(window, owner: pid(of: window), id: id, layer: capture.layer,
                             title: title, bounds: bounds, pixels: context.screenshotPixelSize),
                  AXWindowIdentity.windowID(of: window) == id else { return false }
            if scope == .key {
                // Prove that the same directly reported responder cannot
                // carry an editor revision. Never read an unverified AXValue.
                guard let focus, let previous = source.focusedElement, CFEqual(previous, focus),
                      let index = source.focusedElementIndex, let previousRole = source.elements[index]?.role,
                      let role = stringValue(of: focus, attribute: kAXRoleAttribute), role == previousRole,
                      range == nil, !AXTextPrivacy.protected(focus),
                      !SideDiveFocus.describes(role: role, subrole: nil, traits: [], focusedRange: range)
                else { return false }
                var writable = DarwinBoolean(false)
                let status = AXUIElementIsAttributeSettable(focus, kAXValueAttribute as CFString, &writable)
                guard status == .attributeUnsupported || (status == .success && !writable.boolValue)
                else { return false }
            }
            guard let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow, .excludeDesktopElements], id)
                    as? [[String: Any]] else { return false }
            return SideDiveReveal.obscured(bounds, by: above)
        }

        // Errors expose the original capture and observation ID with its full
        // rendering. A later image must not become a coordinate confirmation.
        func complete(_ checked: AppSnapshot) -> AppSnapshot {
            guard let renderDocument else { return checked }
            var result = renderDocument()
            result.observationID = checked.observationID
            result.renderTextLimit = checked.renderTextLimit
            result.renderTreeLimits = checked.renderTreeLimits
            return result
        }
    }
}

enum SnapshotBuilder {
    static func build(
        for app: RunningAppDescriptor,
        windowID requestedWindowID: CGWindowID? = nil,
        textLimit: SnapshotTextLimit = .defaults,
        treeLimits: AccessibilityTreeLimits = .defaults,
        recoveryPolicy: SnapshotRecoveryPolicy = .allowActivation,
        requireScreenshot: Bool = false,
        preview: SideDiveReveal.Preview? = nil
    ) throws -> AppSnapshot {
        if app.name == FixtureBridge.appName, let fixtureState = try FixtureBridge.readState() {
            if let requestedWindowID {
                throw TargetWindowUnavailable(windowID: requestedWindowID, pid: app.pid, availableWindows: [])
            }
            return buildFixtureSnapshot(app: app, state: fixtureState)
        }

        let permissions = PermissionDiagnostics.current()
        guard permissions.accessibilityTrusted else {
            throw ComputerUseError.permissionDenied("Accessibility permission is required. Grant access to Memmy in System Settings.")
        }
        if requireScreenshot && !permissions.screenCaptureGranted {
            throw ComputerUseError.permissionDenied("Screen Recording permission is required. Grant access to Memmy in System Settings.")
        }

        let appElement = AXUIElementCreateApplication(app.pid)
        enableBestEffortAccessibilityModes(appElement)
        let systemWide = AXUIElementCreateSystemWide()
        var focusedApplication = copyElement(systemWide, attribute: kAXFocusedApplicationAttribute)
        var focusedWindow = preferredFocusedWindow(appElement: appElement, appPID: app.pid,
                                                   focusedApplication: focusedApplication, systemWide: systemWide)
        if requestedWindowID == nil, focusedWindow == nil,
           shouldRecoverMissingTargetWindow(recoveryPolicy: recoveryPolicy,
                                            appHasOnScreenWindow: liveAppHasOnScreenWindow(pid: app.pid)),
           recoverVisibleWindow(for: app, appElement: appElement, preferredWindow: nil) {
            focusedApplication = copyElement(systemWide, attribute: kAXFocusedApplicationAttribute)
            focusedWindow = preferredFocusedWindow(appElement: appElement, appPID: app.pid,
                                                   focusedApplication: focusedApplication, systemWide: systemWide)
        }

        let candidates = onScreenWindowCaptureCandidates(pid: app.pid)
        var windows = (copyArray(appElement, attribute: kAXWindowsAttribute) ?? []).filter(isUsableWindowElement)
        if let focusedWindow, !windows.contains(where: { CFEqual($0, focusedWindow) }) { windows.append(focusedWindow) }
        let availableWindows = observedAppWindows(windows: windows, focusedWindow: focusedWindow, candidates: candidates)
        guard let target = resolveBoundWindow(requestedWindowID: requestedWindowID,
            focusedWindow: focusedWindow, windows: windows, candidates: candidates,
            windowID: AXWindowIdentity.windowID, frame: { resolveLocalFrame(of: $0, windowBounds: nil) },
            title: { stringValue(of: $0, attribute: kAXTitleAttribute) }) else {
            if let requestedWindowID {
                throw TargetWindowUnavailable(windowID: requestedWindowID, pid: app.pid, availableWindows: availableWindows)
            }
            throw ComputerUseError.stateUnavailable(computerUseNoWindowFoundMessage)
        }
        let rootWindow = target.element
        let windowTitle = stringValue(of: rootWindow, attribute: kAXTitleAttribute)
        let relatedWindows = supplementalWindows(appElement: appElement, root: rootWindow, mainBounds: target.capture.bounds)
        let relatedWindowIDs = Set(relatedWindows.compactMap { window in
            // An AX association alone cannot identify a CG window by geometry:
            // another document may share its bounds. Require this exact ID.
            return exactRelatedWindowCaptureID(windowID: AXWindowIdentity.windowID(of: window), candidates: candidates)
        })
        let windowCapture = WindowCapture.capture(target.capture, pid: app.pid, candidates: candidates,
            relatedWindowIDs: relatedWindowIDs, includeScreenshot: permissions.screenCaptureGranted)
        if requireScreenshot && windowCapture.image == nil {
            throw ComputerUseError.stateUnavailable("The app screenshot could not be captured even though Screen Recording is enabled.")
        }

        return buildAccessibilitySnapshot(
            app: app,
            appElement: appElement,
            rootElement: rootWindow,
            windowTitle: windowTitle,
            windowCapture: windowCapture,
            focusedApplication: focusedApplication,
            systemWide: systemWide,
            textLimit: textLimit,
            treeLimits: treeLimits,
            availableWindows: availableWindows,
            relatedWindowIDs: Array(relatedWindowIDs.filter { $0 != windowCapture.windowID }).sorted(),
            preview: relatedWindows.isEmpty ? preview : nil
        )
    }

    private static func buildAccessibilitySnapshot(
        app: RunningAppDescriptor,
        appElement: AXUIElement,
        rootElement: AXUIElement,
        windowTitle: String?,
        windowCapture: WindowCapture,
        focusedApplication: AXUIElement?,
        systemWide: AXUIElement,
        textLimit: SnapshotTextLimit,
        treeLimits: AccessibilityTreeLimits,
        availableWindows: [ObservedAppWindow],
        relatedWindowIDs: [CGWindowID],
        preview: SideDiveReveal.Preview? = nil,
        encodedCapture: Data? = nil
    ) -> AppSnapshot {
        let windowBounds = windowCapture.bounds
        let screenshotPNGData = encodedCapture ?? windowCapture.pngDataIfAvailable()
        let applicationFocus = preferredFocusedElement(appElement: appElement, appPID: app.pid,
            focusedApplication: focusedApplication, systemWide: systemWide)
        let reportedFocus = applicationFocus ?? (sideDiveSession ? AXWindowIdentity.copyElement(rootElement, attribute: kAXFocusedUIElementAttribute) : nil)
        var focusedElement = reportedFocus.flatMap { AXWindowIdentity.contains($0, in: rootElement) ? $0 : nil }
        var focusedTextRange = sideDiveSession ? focusedElement.flatMap(SideDiveFocus.selectedRange(in:)) : nil
        let context = RenderContext(
            windowBounds: windowBounds,
            focusedElement: focusedElement,
            focusedTextRange: focusedTextRange,
            textLimit: textLimit,
            treeLimits: treeLimits,
            screenshotPixelSize: screenshotPNGData.flatMap(pngPixelSize)
        )

        let liveSheet = context.sideDiveMode ? SideDiveSheet.capture(application: appElement, root: rootElement,
            owner: app.pid, id: windowCapture.windowID) : nil
        var renderer = TreeRenderer(context: context)
        if let preview, context.sideDiveMode, liveSheet == nil, let screenshotPNGData, reportedFocus != nil,
           preview.canDefer(window: rootElement, capture: windowCapture, app: app, title: windowTitle, context: context) {
            preview.renderDocument = {
                buildAccessibilitySnapshot(app: app, appElement: appElement, rootElement: rootElement,
                    windowTitle: windowTitle, windowCapture: windowCapture, focusedApplication: focusedApplication,
                    systemWide: systemWide, textLimit: textLimit, treeLimits: treeLimits,
                    availableWindows: availableWindows, relatedWindowIDs: relatedWindowIDs,
                    encodedCapture: screenshotPNGData)
            }
        } else if case .attached(let links) = liveSheet, let leaf = links.last {
            // Keep document coordinates for both the screenshot and AX frames.
            // Underlying buttons and commands are not active while modal.
            renderer.render(leaf.node)
        } else if liveSheet == nil {
            renderer.render(rootElement)
            for window in supplementalWindows(appElement: appElement, root: rootElement, mainBounds: windowBounds).prefix(2) {
                renderer.render(window)
            }
        }
        if liveSheet == nil, let menuBar = copyElement(appElement, attribute: kAXMenuBarAttribute),
           !CFEqual(menuBar, rootElement)
        {
            renderer.render(menuBar)
            // Reuse the selection bit read while rendering the bar. Closed
            // menus add no more AX traversals to an ordinary observation.
            if renderer.hasSelectedBarItem, ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1" {
                renderer.appendMenu(SideDiveMenu.commands(app: appElement, window: rootElement, pid: app.pid))
            }
        }

        if let liveSheet, let focus = focusedElement, !liveSheet.contains(focus, owner: app.pid) {
            focusedElement = nil
            focusedTextRange = nil
        }
        let selectedText = focusedElement.flatMap { copySelectedText($0, textLimit: textLimit) }

        return AppSnapshot(
            app: app,
            windowTitle: windowTitle,
            windowBounds: windowBounds,
            targetWindowID: windowCapture.windowID,
            targetWindowLayer: windowCapture.layer,
            screenshotPNGData: screenshotPNGData,
            mode: .accessibility,
            treeLines: renderer.lines,
            focusedSummary: renderer.focusedSummary,
            focusedElement: focusedElement,
            selectedText: selectedText,
            elements: renderer.records,
            observationNote: nil,
            targetWindowElement: rootElement,
            availableWindows: availableWindows,
            relatedWindowIDs: relatedWindowIDs,
            liveSheet: liveSheet,
            sheetKeyboard: .resolve(liveSheet, pid: app.pid, focus: focusedElement),
            focusedTextRange: focusedTextRange,
            focusedElementIndex: renderer.focusedElementIndex
        )
    }

    static func focusedWindowID(for app: RunningAppDescriptor) -> CGWindowID? {
        let appElement = AXUIElementCreateApplication(app.pid)
        guard let window = usableWindowElement(from: copyElement(appElement, attribute: kAXFocusedWindowAttribute)) else { return nil }
        let candidates = onScreenWindowCaptureCandidates(pid: app.pid)
        var windows = (copyArray(appElement, attribute: kAXWindowsAttribute) ?? []).filter(isUsableWindowElement)
        if !windows.contains(where: { CFEqual($0, window) }) { windows.append(window) }
        guard let capture = matchedWindowCaptureCandidate(windowID: AXWindowIdentity.windowID(of: window),
            frame: resolveLocalFrame(of: window, windowBounds: nil), title: stringValue(of: window, attribute: kAXTitleAttribute),
            candidates: candidates),
              let bound = resolveBoundWindow(requestedWindowID: capture.windowID, focusedWindow: window,
                windows: windows, candidates: candidates, windowID: AXWindowIdentity.windowID,
                frame: { resolveLocalFrame(of: $0, windowBounds: nil) }, title: { stringValue(of: $0, attribute: kAXTitleAttribute) }),
              CFEqual(bound.element, window) else { return nil }
        return bound.capture.windowID
    }

    private static func observedAppWindows(windows: [AXUIElement], focusedWindow: AXUIElement?,
                                           candidates: [WindowCaptureCandidate]) -> [ObservedAppWindow] {
        windows.compactMap { window in
            guard let capture = matchedWindowCaptureCandidate(windowID: AXWindowIdentity.windowID(of: window),
                frame: resolveLocalFrame(of: window, windowBounds: nil),
                title: stringValue(of: window, attribute: kAXTitleAttribute), candidates: candidates),
                  let bound = resolveBoundWindow(requestedWindowID: capture.windowID, focusedWindow: focusedWindow,
                    windows: windows, candidates: candidates, windowID: AXWindowIdentity.windowID,
                    frame: { resolveLocalFrame(of: $0, windowBounds: nil) }, title: { stringValue(of: $0, attribute: kAXTitleAttribute) }),
                  CFEqual(bound.element, window) else { return nil }
            return ObservedAppWindow(windowID: capture.windowID,
                title: stringValue(of: window, attribute: kAXTitleAttribute) ?? capture.title,
                isFocused: focusedWindow.map { CFEqual($0, window) } ?? false)
        }
    }

    private static func supplementalWindows(appElement: AXUIElement, root: AXUIElement, mainBounds: CGRect) -> [AXUIElement] {
        let windows = (copyArray(appElement, attribute: kAXWindowsAttribute) ?? [])
        return windows.filter { window in
            !CFEqual(window, root) && AXWindowIdentity.contains(window, in: root) && shouldIncludeSupplementalWindow(
                frame: resolveLocalFrame(of: window, windowBounds: nil),
                mainBounds: mainBounds
            )
        }
    }

    private static func recoverVisibleWindow(for app: RunningAppDescriptor, appElement: AXUIElement, preferredWindow: AXUIElement?) -> Bool {
        var recovered = false

        // Recover the window without activating the app: activation would take
        // the foreground from the user and pause actions on their next input.
        if let runningApplication = NSRunningApplication(processIdentifier: app.pid) {
            recovered = runningApplication.unhide() || recovered
        }

        if let bundleIdentifier = app.bundleIdentifier {
            recovered = openBundleIdentifier(bundleIdentifier) || recovered
        }

        if let window = preferredWindow ?? firstAnyWindow(for: appElement) {
            recovered = unminimize(window) || recovered
            recovered = raise(window) || recovered
            recovered = setBoolAttribute(named: kAXMainAttribute as String, on: window) || recovered
            recovered = setBoolAttribute(named: kAXFocusedAttribute as String, on: window) || recovered
        }

        if recovered {
            Thread.sleep(forTimeInterval: windowVisibilityRecoveryDelay)
        }

        return recovered
    }

    private static func openBundleIdentifier(_ bundleIdentifier: String) -> Bool {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        process.arguments = ["-g", "-b", bundleIdentifier]
        process.standardOutput = Pipe()
        process.standardError = Pipe()

        do {
            try process.run()
            process.waitUntilExit()
            return process.terminationStatus == 0
        } catch {
            return false
        }
    }

    private static func firstWindow(for appElement: AXUIElement) -> AXUIElement? {
        guard let windows = copyArray(appElement, attribute: kAXWindowsAttribute) else {
            return nil
        }

        return windows.first(where: isUsableWindowElement(_:))
    }

    private static func firstAnyWindow(for appElement: AXUIElement) -> AXUIElement? {
        copyElement(appElement, attribute: kAXFocusedWindowAttribute)
            ?? copyArray(appElement, attribute: kAXWindowsAttribute)?.first(where: { stringValue(of: $0, attribute: kAXRoleAttribute) == kAXWindowRole as String })
    }

    private static func unminimize(_ window: AXUIElement) -> Bool {
        guard boolValue(of: window, attribute: kAXMinimizedAttribute) == true else {
            return false
        }

        return AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse) == .success
    }

    private static func raise(_ window: AXUIElement) -> Bool {
        guard copyActions(window)?.contains(where: { $0.caseInsensitiveCompare(kAXRaiseAction as String) == .orderedSame }) == true else {
            return false
        }

        return AXUIElementPerformAction(window, kAXRaiseAction as CFString) == .success
    }

    private static func setBoolAttribute(named attribute: String, on element: AXUIElement) -> Bool {
        AXUIElementSetAttributeValue(element, attribute as CFString, kCFBooleanTrue) == .success
    }

    private static func preferredFocusedWindow(appElement: AXUIElement, appPID: pid_t, focusedApplication: AXUIElement?, systemWide: AXUIElement) -> AXUIElement? {
        // The first window in AXWindows need not be the sheet's document.
        if ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
           let key = AXWindowIdentity.copyElement(appElement, attribute: kAXFocusedWindowAttribute),
           stringValue(of: key, attribute: kAXRoleAttribute) == kAXSheetRole as String,
           let main = usableWindowElement(from: AXWindowIdentity.copyElement(appElement, attribute: kAXMainWindowAttribute)),
           case .attached = SideDiveSheet.capture(application: appElement, root: main,
                owner: appPID, id: AXWindowIdentity.windowID(of: main), key: key) {
            return main
        }
        if let focusedApplication, pid(of: focusedApplication) == appPID {
            return usableWindowElement(from: copyElement(systemWide, attribute: kAXFocusedWindowAttribute))
                ?? usableWindowElement(from: copyElement(focusedApplication, attribute: kAXFocusedWindowAttribute))
                ?? firstWindow(for: focusedApplication)
                ?? usableWindowElement(from: copyElement(appElement, attribute: kAXFocusedWindowAttribute))
                ?? firstWindow(for: appElement)
        }

        return usableWindowElement(from: copyElement(appElement, attribute: kAXFocusedWindowAttribute)) ?? firstWindow(for: appElement)
    }

    private static func usableWindowElement(from element: AXUIElement?) -> AXUIElement? {
        guard let element, isUsableWindowElement(element) else {
            return nil
        }

        return element
    }

    private static func isUsableWindowElement(_ element: AXUIElement) -> Bool {
        stringValue(of: element, attribute: kAXRoleAttribute) == kAXWindowRole as String
            && boolValue(of: element, attribute: kAXMinimizedAttribute) != true
    }

    private static func preferredFocusedElement(appElement: AXUIElement, appPID: pid_t, focusedApplication: AXUIElement?, systemWide: AXUIElement) -> AXUIElement? {
        if let focusedApplication, pid(of: focusedApplication) == appPID {
            return copyElement(systemWide, attribute: kAXFocusedUIElementAttribute)
                ?? copyElement(focusedApplication, attribute: kAXFocusedUIElementAttribute)
                ?? copyElement(appElement, attribute: kAXFocusedUIElementAttribute)
        }

        return copyElement(appElement, attribute: kAXFocusedUIElementAttribute)
    }

    private static func buildFixtureSnapshot(app: RunningAppDescriptor, state: FixtureAppState) -> AppSnapshot {
        var lines: [String] = []

        var records: [Int: ElementRecord] = [:]
        let focusedIdentifier = state.focusedIdentifier
        var focusedSummary: String?

        for element in state.elements.sorted(by: { $0.index < $1.index }) {
            let titleSegment = element.title.map { " \($0)" } ?? ""
            let valueSegment = element.value.map { " Value: \($0)" } ?? ""
            let actionsSegment = element.actions.isEmpty ? "" : " Secondary Actions: \(element.actions.joined(separator: ", "))"
            let focusSegment = focusedIdentifier == element.identifier ? " (focused)" : ""
            lines.append("\(String(repeating: "    ", count: element.index == 0 ? 0 : 1))\(element.index) \(element.role)\(titleSegment)\(focusSegment) ID: \(element.identifier)\(valueSegment)\(actionsSegment) Frame: \(element.frame.cgRect.renderedLocalFrame ?? "unavailable")")

            let record = ElementRecord(
                index: element.index,
                identifier: element.identifier,
                element: nil,
                localFrame: element.frame.cgRect,
                role: element.role,
                rawActions: element.actions,
                prettyActions: element.actions
            )
            records[element.index] = record

            if focusedIdentifier == element.identifier {
                focusedSummary = "\(element.index) \(element.role)"
            }
        }

        return AppSnapshot(
            app: app,
            windowTitle: state.windowTitle,
            windowBounds: state.windowBounds.cgRect,
            targetWindowID: nil,
            targetWindowLayer: nil,
            screenshotPNGData: nil,
            mode: .fixture,
            treeLines: lines,
            focusedSummary: focusedSummary,
            focusedElement: nil,
            selectedText: nil,
            elements: records,
            observationNote: nil
        )
    }
}

private func enableBestEffortAccessibilityModes(_ appElement: AXUIElement) {
    // Chromium/Electron apps may withhold parts of their AX tree until manual
    // accessibility is enabled. These private attributes are best-effort and
    // harmlessly fail on apps that do not support them.
    _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    _ = AXUIElementSetAttributeValue(appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
}

private struct WindowCapture {
    let windowID: CGWindowID
    let layer: Int
    let bounds: CGRect
    let image: CGImage?

    static func capture(_ best: WindowCaptureCandidate, pid: pid_t, candidates: [WindowCaptureCandidate],
                        relatedWindowIDs: Set<CGWindowID>, includeScreenshot: Bool) -> WindowCapture {
        // Supply exact AX associations for the independent composition path.
        // The capture helper also discovers elevated application overlays;
        // smaller overlapping normal documents remain excluded.
        let overlays = overlayCaptureCandidates(main: best, candidates: candidates)
            .filter { relatedWindowIDs.contains($0.windowID) }
            .map { (windowID: $0.windowID, bounds: $0.bounds) }
        let image = includeScreenshot
            ? captureImage(windowID: best.windowID, pid: pid, bounds: best.bounds,
                           relatedWindowIDs: relatedWindowIDs, overlays: overlays) : nil
        return WindowCapture(windowID: best.windowID, layer: best.layer, bounds: best.bounds, image: image)
    }

    private static func captureImage(
        windowID: CGWindowID,
        pid: pid_t,
        bounds: CGRect,
        relatedWindowIDs: Set<CGWindowID>,
        overlays: [(windowID: CGWindowID, bounds: CGRect)]
    ) -> CGImage? {
        try? BlockingAsyncBridge.run(timeout: screenshotCaptureTimeout) {
            try await captureVerifiedWindowScreenshot(windowID: windowID, pid: pid, bounds: bounds,
                relatedWindowIDs: relatedWindowIDs, fallbackOverlays: overlays)
        }
    }

    func pngDataIfAvailable() -> Data? {
        guard let image else {
            return nil
        }

        return boundedScreenshotPNGData(for: image,
            liveWindow: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1")
    }
}

struct WindowCaptureCandidate {
    let windowID: CGWindowID
    let layer: Int
    let bounds: CGRect
    let title: String?
    let area: Int
    let frontToBackIndex: Int
}

func onScreenWindowCaptureCandidates(pid: pid_t) -> [WindowCaptureCandidate] {
    let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    return windowCaptureCandidates(pid: pid, windowInfo: infoList)
}

func windowCaptureCandidates(pid: pid_t, windowInfo: [[String: Any]]) -> [WindowCaptureCandidate] {
    windowInfo.enumerated().compactMap { offset, info in
        guard windowOwnerPID(info) == pid,
              let number = info[kCGWindowNumber as String] as? NSNumber,
              let layer = info[kCGWindowLayer as String] as? Int,
              let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: boundsDictionary),
              bounds.width > 0, bounds.height > 0 else { return nil }
        return WindowCaptureCandidate(windowID: CGWindowID(number.uint32Value), layer: layer, bounds: bounds,
            title: info[kCGWindowName as String] as? String, area: Int(bounds.width * bounds.height),
            frontToBackIndex: offset)
    }
}

func preferredWindowCaptureCandidate(_ candidates: [WindowCaptureCandidate], titleHint: String?) -> WindowCaptureCandidate? {
    let usable = candidates
        .filter { $0.layer == 0 && $0.area >= 20_000 }
        .sorted { lhs, rhs in
            lhs.frontToBackIndex < rhs.frontToBackIndex
        }

    guard !usable.isEmpty else {
        return candidates.sorted { lhs, rhs in
            lhs.area > rhs.area
        }.first
    }

    guard let titleHint, !titleHint.isEmpty,
          let hinted = usable.first(where: { $0.title == titleHint })
    else {
        return usable.first
    }

    guard let frontmost = usable.first else {
        return hinted
    }

    if frontmost.windowID != hinted.windowID,
       frontmost.bounds.intersects(hinted.bounds)
    {
        return frontmost
    }

    return hinted
}

enum DesktopCaptureError: Error {
    case permissionRequired
    case unavailable
}

struct DesktopCaptureShot {
    let png: Data
    let width: Int
    let height: Int
    let displayId: UInt32
}

func captureDesktopPNG(displayId: UInt32?) throws -> DesktopCaptureShot {
    guard CGPreflightScreenCaptureAccess() else { throw DesktopCaptureError.permissionRequired }
    let shot = try BlockingAsyncBridge.run(timeout: screenshotCaptureTimeout) {
        try await captureDesktopImage(displayId: displayId)
    }
    guard let png = boundedScreenshotPNGData(for: shot.image),
          let size = pngPixelSize(png)
    else { throw DesktopCaptureError.unavailable }
    return DesktopCaptureShot(png: png, width: Int(size.width), height: Int(size.height), displayId: shot.displayId)
}

public func memmyDesktopCaptureJSON(displayId: String?) -> String {
    let selected = displayId.flatMap { UInt32($0) }
    do {
        let shot = try captureDesktopPNG(displayId: selected)
        let object: [String: Any] = [
            "ok": true,
            "pngBase64": shot.png.base64EncodedString(),
            "width": shot.width,
            "height": shot.height,
            "displayId": String(shot.displayId),
        ]
        let data = try JSONSerialization.data(withJSONObject: object)
        return String(decoding: data, as: UTF8.self)
    } catch DesktopCaptureError.permissionRequired {
        return #"{"ok":false,"code":"permission_required"}"#
    } catch {
        return #"{"ok":false,"code":"capture_failed"}"#
    }
}

private func captureDesktopImage(displayId: UInt32?) async throws -> (image: CGImage, displayId: UInt32) {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    let display = content.displays.first { candidate in
        guard let displayId else { return true }
        return candidate.displayID == displayId
    }
    guard let display else { throw DesktopCaptureError.unavailable }
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let configuration = SCStreamConfiguration()
    configuration.width = max(1, display.width)
    configuration.height = max(1, display.height)
    configuration.showsCursor = false
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
    return (image, display.displayID)
}

func boundedScreenshotPNGData(
    for image: CGImage,
    maxBytes: Int = screenshotResultMaxPNGBytes,
    maxDimension: CGFloat = screenshotResultMaxDimension,
    minScale: CGFloat = screenshotResultMinScale,
    liveWindow: Bool = false,
    encode: (CGImage) -> Data? = pngData(for:)
) -> Data? {
    guard image.width > 0, image.height > 0, maxBytes > 0 else {
        return nil
    }

    let largestDimension = CGFloat(max(image.width, image.height))
    var scale = min(1, maxDimension / largestDimension)
    // A live window larger than the delivery size must be resized anyway.
    // Keep this exact capture as fallback without encoding it on the hot path.
    let deferred = liveWindow && scale < 1 && scale >= minScale
    let original = deferred ? nil : encode(image)

    if scale >= 1, let original, original.count <= maxBytes {
        return original
    }

    var best = original
    while scale >= minScale {
        guard let resized = resizedCGImage(image, scale: scale),
              let data = encode(resized)
        else {
            break
        }

        best = data
        if data.count <= maxBytes {
            return data
        }

        scale *= 0.85
    }

    return best ?? (deferred ? encode(image) : nil)
}

private func pngData(for image: CGImage) -> Data? {
    let bitmap = NSBitmapImageRep(cgImage: image)
    return bitmap.representation(using: .png, properties: [:])
}

private func resizedCGImage(_ image: CGImage, scale: CGFloat) -> CGImage? {
    let width = max(1, Int((CGFloat(image.width) * scale).rounded()))
    let height = max(1, Int((CGFloat(image.height) * scale).rounded()))
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue

    guard let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        return nil
    }

    context.interpolationQuality = .medium
    context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    return context.makeImage()
}

private final class AsyncResultBox<T>: @unchecked Sendable {
    var result: Result<T, Error>?
}

enum BlockingAsyncBridge {
    static func run<T>(timeout: TimeInterval? = nil, _ operation: @escaping @Sendable () async throws -> T) throws -> T {
        let semaphore = DispatchSemaphore(value: 0)
        let resultBox = AsyncResultBox<T>()

        let task = Task.detached {
            do {
                resultBox.result = .success(try await operation())
            } catch {
                resultBox.result = .failure(error)
            }

            semaphore.signal()
        }

        guard waitForSignal(semaphore, timeout: timeout) else {
            task.cancel()
            throw ComputerUseError.message("ScreenCaptureKit screenshot task timed out after \(timeout ?? 0) seconds.")
        }

        return try resultBox.result?.get() ?? {
            throw ComputerUseError.message("ScreenCaptureKit screenshot task finished without producing a result.")
        }()
    }

    private static func waitForSignal(_ semaphore: DispatchSemaphore, timeout: TimeInterval?) -> Bool {
        let deadline = timeout.map { Date(timeIntervalSinceNow: $0) }

        if Thread.isMainThread {
            while semaphore.wait(timeout: .now()) == .timedOut {
                if let deadline, Date() >= deadline {
                    return false
                }

                RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
            }
            return true
        }

        if let timeout {
            return semaphore.wait(timeout: .now() + timeout) == .success
        }

        semaphore.wait()
        return true
    }
}

private struct RenderContext {
    let sideDiveMode = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1"
    let windowBounds: CGRect?
    let focusedElement: AXUIElement?
    let focusedTextRange: CFRange?
    let textLimit: SnapshotTextLimit
    let treeLimits: AccessibilityTreeLimits
    let screenshotPixelSize: CGSize?
}

// The batch lives for one rendered element only. These fields are already
// read unconditionally. Never batch roles, protected state, text, selection
// ranges, actions, children, window identity or dispatch-time checks.
struct LiveRenderAttributes {
    static let names = [
        kAXDescriptionAttribute, kAXHelpAttribute, kAXIdentifierAttribute,
        kAXSelectedAttribute, kAXExpandedAttribute, kAXEnabledAttribute,
        "AXPlaceholderValue", kAXPositionAttribute, kAXSizeAttribute, kAXTitleAttribute,
    ]
    private let fields: [String: AnyObject]
    subscript(_ key: String) -> AnyObject? { fields[key] }

    static func read(enabled: inout Bool, batch: ([String]) -> [AnyObject]?) -> Self? {
        guard enabled else { return nil }
        // A provider may implement scalar reads only. Avoid paying for the
        // same failed operation on every remaining node in this observation.
        guard let values = batch(names), values.count == names.count else {
            enabled = false
            return nil
        }
        var valid: [String: AnyObject] = [:]
        for (name, value) in zip(names, values) {
            // AX can return CFNull or an AXError value for just one field.
            // Missing, malformed and unsupported values use the scalar read.
            let type = CFGetTypeID(value)
            switch name {
            case kAXSelectedAttribute, kAXExpandedAttribute, kAXEnabledAttribute:
                guard type == CFBooleanGetTypeID() else { continue }
            case kAXPositionAttribute, kAXSizeAttribute:
                let shape: AXValueType = name == kAXPositionAttribute ? .cgPoint : .cgSize
                guard type == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == shape else { continue }
            default:
                guard type == CFStringGetTypeID() else { continue }
            }
            valid[name] = value
        }
        if valid.isEmpty { enabled = false }
        return Self(fields: valid)
    }
}

// Valid only on the current renderer's call stack. A nested web area starts at
// zero itself; its descendants still count from the first web area encountered.
enum LiveWebPath: Equatable {
    case outside
    case inside(Int)
    case unresolved

    func child(of role: String?, live: Bool) -> Self {
        guard live else { return .unresolved }
        switch self {
        case .unresolved: return .unresolved
        case .inside(let depth): return .inside(depth + 1)
        case .outside:
            guard let role, role != kAXUnknownRole else { return .unresolved }
            return role == "AXWebArea" ? .inside(1) : .outside
        }
    }

    func depth(for role: String, passive: Bool, read: () -> Int?) -> Int? {
        guard passive && (role == kAXStaticTextRole || role == kAXImageRole) else { return read() }
        switch self {
        case .unresolved: return read()
        case .outside: return nil
        case .inside(let depth): return depth
        }
    }
}

private struct TreeRenderer {
    let context: RenderContext
    var hasSelectedBarItem = false
    private var liveBatch: Bool

    mutating func appendMenu(_ commands: [SideDiveMenu.Command]) {
        for command in commands {
            guard shouldContinueRendering(nextIndex: nextIndex, depth: 2, limits: context.treeLimits) else { break }
            let index = nextIndex
            nextIndex += 1
            let record = ElementRecord(index: index, identifier: nil, element: command.element,
                localFrame: nil, role: kAXMenuItemRole, rawActions: command.enabled ? [kAXPressAction] : [],
                prettyActions: [])
            record.visibleMenuCommand = command
            record.controlLabel = command.title
            record.controlDisabled = !command.enabled
            records[index] = record
            let shortcut = command.shortcut.map { " [\($0)]" } ?? ""
            let state = (command.enabled ? "" : " (disabled)") + (command.marked ? " (checked)" : "")
            lines.append("\t\t\(index) menu item \(command.path) › \(command.title)\(shortcut)\(state)")
        }
    }

    var nextIndex = 0
    var lines: [String] = []
    var records: [Int: ElementRecord] = [:]
    var focusedSummary: String?
    var focusedElementIndex: Int?

    init(context: RenderContext) {
        self.context = context
        liveBatch = context.sideDiveMode
    }

    mutating func render(_ root: AXUIElement, depth: Int = 0, ancestors: [AXUIElement] = [],
                         path: LiveWebPath = .outside) {
        guard shouldContinueRendering(nextIndex: nextIndex, depth: depth, limits: context.treeLimits) else {
            return
        }

        guard !ancestors.contains(where: { CFEqual($0, root) }) else {
            return
        }
        let nextAncestors = ancestors + [root]

        let index = nextIndex

        let readRole = stringValue(of: root, attribute: kAXRoleAttribute)
        let role = readRole ?? "AXUnknown"
        let childPath = path.child(of: readRole, live: context.sideDiveMode)
        let subrole = stringValue(of: root, attribute: kAXSubroleAttribute)
        let baseRoleText = roleDescription(of: root, role: role, subrole: subrole)
        let fields = LiveRenderAttributes.read(enabled: &liveBatch) { names in
            var result: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(root, names as CFArray, [], &result) == .success else { return nil }
            return result as? [AnyObject]
        }
        let label = stringValue(of: root, attribute: kAXDescriptionAttribute, fields: fields)
            .map { sanitizeText($0, textLimit: context.textLimit) }
        let help = stringValue(of: root, attribute: kAXHelpAttribute, fields: fields)
            .map { sanitizeText($0, textLimit: context.textLimit) }
        // Read AXValue once. Keep a revision of the exact text for validation even
        // when the rendered description has been shortened or whitespace-normalized.
        let protectedText = AXTextPrivacy.protected(role: role, subrole: subrole,
            containsProtectedContent: boolValue(of: root, attribute: NSAccessibility.Attribute.containsProtectedContent.rawValue) == true)
        let rawValue = attributeValue(of: root, attribute: kAXValueAttribute, protectedText: protectedText)
        let value = sanitizedValue(rawValue, of: root, textLimit: context.textLimit)
        let axIdentifier = displayIdentifier(stringValue(of: root, attribute: kAXIdentifierAttribute, fields: fields))
        let traits = summarizeTraits(of: root, rawValue: rawValue, fields: fields)
        if role == kAXMenuBarItemRole as String && traits.contains("selected") { hasSelectedBarItem = true }
        let actions = copyActions(root) ?? []
        let exposesPrimaryClickAction = hasPrimaryClickAction(actions)
        let prettyActions = meaningfulActions(actions, role: role)
        let placeholder = placeholderValue(of: root, textLimit: context.textLimit, fields: fields)
        let isFocused = context.focusedElement.map { CFEqual($0, root) } ?? false
        let passive = context.sideDiveMode && !protectedText && !isFocused && actions.isEmpty &&
            !traits.contains("settable") && !traits.contains("selected")
        let webAreaDepth = path.depth(for: role, passive: passive) {
            self.webAreaDepth(role: role, ancestors: ancestors)
        }
        let localFrame = resolveLocalFrame(of: root, windowBounds: context.windowBounds, fields: fields)
        let rowTexts = role == kAXRowRole as String ? flattenedRowTexts(of: root, textLimit: context.textLimit) : []
        let childElements = children(of: root)
        let hasActionableLinkDescendant =
            (role == kAXGroupRole as String || role == kAXUnknownRole as String)
            && exposesPrimaryClickAction
            && containsActionableLinkDescendant(
                in: childElements,
                textLimit: context.textLimit
            )
        let rendersCompactGenericActionTarget = shouldRenderCompactGenericActionTarget(
            role: role,
            hasPrimaryClickAction: exposesPrimaryClickAction,
            localFrame: localFrame,
            hasActionableLinkDescendant: hasActionableLinkDescendant
        )
        let genericTextSummary: String?
        if hasActionableLinkDescendant {
            genericTextSummary = nil
        } else {
            genericTextSummary = summarizedGenericText(
                of: root,
                role: role,
                childElements: childElements,
                textLimit: context.textLimit,
                minimumTextCount: rendersCompactGenericActionTarget ? 1 : 2
            )
        }
        let summaryImageChildren = genericTextSummary == nil ? [] : summaryImageDescendants(of: root)
        let rendersSummaryAsChildren = !rendersCompactGenericActionTarget
            && shouldRenderGenericTextSummaryAsChildren(
                genericTextSummary,
                summaryImageCount: summaryImageChildren.count
            )
        let title = preferredDisplayTitle(
            for: root, fields: fields,
            role: role,
            label: label,
            identifier: axIdentifier,
            explicitValue: value,
            rowTexts: rowTexts,
            textLimit: context.textLimit
        )
        let linkText = role == "AXLink" ? markdownLinkText(for: root, title: title, label: label, value: value, textLimit: context.textLimit) : nil
        let displayTitle = linkText ?? title
        let inlineRowSummary = outlineRowSummary(for: root, role: role)
        let hidesChildren = shouldSuppressChildren(
            role: role,
            title: displayTitle,
            label: label,
            help: help,
            value: value,
            identifier: axIdentifier,
            traits: traits,
            actions: prettyActions,
            children: childElements,
            genericTextSummary: genericTextSummary
        )
        let roleText = displayRoleText(
            baseRoleText: baseRoleText,
            role: role,
            title: displayTitle,
            label: label,
            suppressChildren: hidesChildren
        )

        if shouldElideNode(
            role: role,
            title: displayTitle,
            label: label,
            value: value,
            identifier: axIdentifier,
            traits: traits,
            actions: prettyActions,
            childCount: childElements.count,
            genericTextSummary: genericTextSummary,
            webAreaDepth: webAreaDepth,
            preservesCompactGenericActionTarget: rendersCompactGenericActionTarget
        ) {
            for child in childElements {
                render(child, depth: depth, ancestors: nextAncestors, path: childPath)
            }
            return
        }

        nextIndex += 1

        let traitsSegment = traits.isEmpty ? "" : " (\(traits.joined(separator: ", ")))"
        let titleSegment = displayTitle.map { " \($0)" } ?? ""
        let rowSummary = inlineRowSummary ?? (rendersSummaryAsChildren ? nil : genericTextSummary)
        let rowSummarySegment = rowSummary.map { " \($0)" } ?? ""
        let labelSegment = formattedLabelSegment(label, title: displayTitle, linkText: linkText, textLimit: context.textLimit)
        let helpSegment = {
            guard let help else {
                return ""
            }
            if help == displayTitle || help == label {
                return ""
            }
            return " Help: \(help)"
        }()
        let urlSegment = formattedURLSegment(for: root, title: displayTitle, label: label, textLimit: context.textLimit)
        let identifierSegment = displayIdentifierSegment(for: root, role: role, identifier: axIdentifier, title: displayTitle)
        let rawValueSegment = formattedValueSegment(for: root, roleText: roleText, title: displayTitle, value: value)
        let valueSegment = formattedValueSegmentWithSeparator(
            rawValueSegment,
            precedingSegments: [labelSegment, helpSegment, urlSegment, identifierSegment]
        )
        let placeholderSegment = formattedPlaceholderSegment(
            placeholder,
            title: displayTitle,
            label: label,
            value: value,
            precedingSegments: [labelSegment, helpSegment, urlSegment, identifierSegment, valueSegment]
        )
        let frameSegment = screenshotFrameSegment(
            role: role,
            localFrame: localFrame,
            windowBounds: context.windowBounds,
            screenshotPixelSize: context.screenshotPixelSize,
            force: rendersCompactGenericActionTarget
        )
        let actionsPrefix = shouldCommaSeparateActions(
            title: displayTitle,
            inlineRowSummary: inlineRowSummary,
            genericTextSummary: genericTextSummary,
            segments: [labelSegment, helpSegment, urlSegment, identifierSegment, valueSegment, placeholderSegment]
        ) ? ", Secondary Actions: " : " Secondary Actions: "
        let actionsSegment = prettyActions.isEmpty ? "" : "\(actionsPrefix)\(prettyActions.joined(separator: ", "))"
        let renderedRoleText = rendersCompactGenericActionTarget ? "button" : roleText
        let linePrefix = renderedRoleText.isEmpty ? "\(index)" : "\(index) \(renderedRoleText)"

        let focusedRange = isFocused ? context.focusedTextRange : nil
        let liveEditor = context.sideDiveMode && !protectedText && SideDiveFocus.describes(role: role,
            subrole: subrole, traits: traits, focusedRange: focusedRange)
        let numericValue: SideDiveNumericValue?
        if !protectedText, SideDiveNumericValue.handles(role, live: context.sideDiveMode) {
            numericValue = SideDiveNumericValue(raw: rawValue,
                minimum: attributeValue(of: root, attribute: kAXMinValueAttribute, protectedText: false),
                maximum: attributeValue(of: root, attribute: kAXMaxValueAttribute, protectedText: false),
                writable: traits.contains("settable") && !traits.contains("disabled"))
        } else {
            numericValue = nil
        }
        let lineBody = "\(linePrefix)\(traitsSegment)\(titleSegment)\(rowSummarySegment)\(labelSegment)\(helpSegment)\(urlSegment)\(identifierSegment)\(valueSegment)\(placeholderSegment)\(frameSegment)\(numericValue?.rangeText ?? "")"
        lines.append("\(String(repeating: "\t", count: depth))\(lineBody)\(actionsSegment)")

        let record = ElementRecord(
            index: index,
            identifier: axIdentifier,
            element: root,
            localFrame: localFrame,
            role: role,
            rawActions: actions,
            prettyActions: prettyActions,
            webAreaDepth: webAreaDepth,
            textRevision: liveEditor ? (rawValue as? String).map(EditorRevision.init) : nil
        )
        record.controlLabel = role == "AXSecureTextField" ? nil : (displayTitle ?? label ?? placeholder)
        // Only advertise the currently focused field. A title element can
        // point outside the active document, even inside the same process.
        if context.sideDiveMode, isFocused, !protectedText, role == kAXTextFieldRole as String,
           record.controlLabel?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false,
           let tree = nextAncestors.first {
            let owner = pid(of: tree)
            if let caption = AXWindowIdentity.copyElement(root, attribute: kAXTitleUIElementAttribute) {
                record.controlLabel = SideDiveSheet.caption(field: root, label: caption, tree: tree, owner: owner,
                    equal: { CFEqual($0, $1) }, process: { pid(of: $0) },
                    role: { stringValue(of: $0, attribute: kAXRoleAttribute) },
                    parent: { AXWindowIdentity.copyElement($0, attribute: kAXParentAttribute) },
                    isPrivate: { AXTextPrivacy.protected($0) },
                    text: { stringValue(of: $0, attribute: $1 ? kAXValueAttribute : kAXTitleAttribute) },
                    limit: context.textLimit)
            }
            // Some sheets expose a role description and no title. Do not
            // copy the user's text or the current path into the label.
            if record.controlLabel?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false,
               owner > 1, pid(of: root) == owner,
               stringValue(of: tree, attribute: kAXRoleAttribute) == kAXSheetRole as String,
               SideDiveSheet.descends(root, from: tree, equal: { CFEqual($0, $1) },
                    owner: { pid(of: $0) == owner },
                    parent: { AXWindowIdentity.copyElement($0, attribute: kAXParentAttribute) }),
               let summary = stringValue(of: root, attribute: kAXRoleDescriptionAttribute) {
                record.controlLabel = SideDiveSheet.shortLabel(summary, context.textLimit)
            }
        }
        if !protectedText, (role == kAXScrollBarRole as String || (isFocused && role == kAXTextAreaRole as String)),
           ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1" {
            if role == kAXScrollBarRole as String, !traits.contains("disabled"),
               let number = (rawValue as? NSNumber)?.doubleValue, (0...1).contains(number) {
                record.scrollValue = number
                let indicators = childElements.filter { stringValue(of: $0, attribute: kAXRoleAttribute) == "AXValueIndicator" }
                if indicators.count == 1, let indicator = indicators.first, let localFrame,
                   let knob = resolveLocalFrame(of: indicator, windowBounds: context.windowBounds),
                   !knob.isEmpty, !knob.isInfinite, localFrame.insetBy(dx: -1, dy: -1).contains(knob) {
                    record.scrollThumb = knob
                }
            } else if role == kAXTextAreaRole as String, let text = rawValue as? String,
                      let value = attributeValue(of: root, attribute: "AXVisibleCharacterRange", protectedText: false),
                      CFGetTypeID(value) == AXValueGetTypeID() {
                var range = CFRange()
                if AXValueGetValue(value as! AXValue, .cfRange, &range) {
                    record.visibleText = ElementRecord.visibleExcerpt(text, range: range)
                }
            }
        }
        record.controlDisabled = traits.contains("disabled")
        record.numericValue = numericValue
        if role == kAXCheckBoxRole as String, let state = rawValue as? NSNumber,
           (0...2).contains(state.intValue), state.doubleValue == Double(state.intValue) {
            record.toggleState = state.intValue
        }
        records[index] = record

        if isFocused {
            record.mayReportFocus = context.sideDiveMode && !protectedText
            focusedSummary = lineBody
            focusedElementIndex = index
        }

        if role == kAXRowRole as String, boolValue(of: root, attribute: kAXSelectedAttribute) != true {
            for text in Array(rowTexts.dropFirst()) {
                lines.append(text)
            }
            return
        }

        if rendersSummaryAsChildren, let genericTextSummary {
            renderSyntheticText(genericTextSummary, representedBy: root, depth: depth + 1)
            for image in summaryImageChildren {
                render(image, depth: depth + 1, ancestors: nextAncestors, path: childPath)
            }
            return
        }

        if hidesChildren {
            return
        }

        for child in childElements {
            render(child, depth: depth + 1, ancestors: nextAncestors, path: childPath)
        }
    }

    private mutating func renderSyntheticText(_ text: String, representedBy element: AXUIElement, depth: Int) {
        guard shouldContinueRendering(nextIndex: nextIndex, depth: depth, limits: context.treeLimits) else {
            return
        }

        let index = nextIndex
        nextIndex += 1
        lines.append("\(String(repeating: "\t", count: depth))\(index) text \(text)")

        records[index] = ElementRecord(
            index: index,
            identifier: nil,
            element: element,
            localFrame: resolveLocalFrame(of: element, windowBounds: context.windowBounds),
            rawActions: [],
            prettyActions: [],
            isSyntheticText: true
        )
    }

    private func opaqueIdentifier(for element: AXUIElement) -> String {
        String(CFHash(element))
    }

    private func webAreaDepth(role: String, ancestors: [AXUIElement]) -> Int? {
        if role == axWebAreaRole {
            return 0
        }

        guard let webAreaIndex = ancestors.firstIndex(where: { ancestor in
            stringValue(of: ancestor, attribute: kAXRoleAttribute) == axWebAreaRole
        }) else {
            return nil
        }

        return ancestors.count - webAreaIndex
    }

    private func children(of element: AXUIElement) -> [AXUIElement] {
        let role = stringValue(of: element, attribute: kAXRoleAttribute)
        let rows = copyArray(element, attribute: kAXRowsAttribute) ?? []
        let visibleChildren = copyArray(element, attribute: axVisibleChildrenAttribute) ?? []
        let attributes = childTraversalAttributes(
            role: role,
            hasRows: !rows.isEmpty,
            hasVisibleChildren: !visibleChildren.isEmpty
        )
        var children: [AXUIElement] = []

        for attribute in attributes {
            let sourceValues: [AXUIElement]
            if attribute == kAXRowsAttribute {
                sourceValues = rows
            } else if attribute == axVisibleChildrenAttribute {
                sourceValues = visibleChildren
            } else {
                sourceValues = copyArray(element, attribute: attribute) ?? []
            }

            if context.sideDiveMode && sourceValues.isEmpty { continue }
            let values = attribute == kAXRowsAttribute ? visibleRows(in: sourceValues, parent: element) : sourceValues

            for child in values {
                if shouldSkipChild(child, of: element, role: context.sideDiveMode ? role : nil) {
                    continue
                }

                if !children.contains(where: { CFEqual($0, child) }) {
                    children.append(child)
                }
            }
        }

        return children
    }

    private func containsActionableLinkDescendant(
        in elements: [AXUIElement],
        textLimit: SnapshotTextLimit,
        ancestors: [AXUIElement] = [],
        depth: Int = 0
    ) -> Bool {
        guard depth < 8 else {
            return false
        }

        for element in elements {
            guard !ancestors.contains(where: { CFEqual($0, element) }) else {
                continue
            }

            let role = stringValue(of: element, attribute: kAXRoleAttribute) ?? ""
            if role == "AXLink",
               let url = urlValue(of: element, attribute: kAXURLAttribute, textLimit: textLimit),
               !url.isEmpty
            {
                return true
            }

            if containsActionableLinkDescendant(
                in: children(of: element),
                textLimit: textLimit,
                ancestors: ancestors + [element],
                depth: depth + 1
            ) {
                return true
            }
        }

        return false
    }
}

func childTraversalAttributes(role: String?, hasRows: Bool, hasVisibleChildren: Bool) -> [String] {
    var attributes: [String] = []
    if !(hasRows && usesRowsAsPrimaryRole(role)) && !(hasVisibleChildren && usesVisibleChildrenAsPrimaryRole(role)) {
        attributes.append(kAXChildrenAttribute)
    }
    attributes.append(kAXRowsAttribute)
    attributes.append(axContentsAttribute)
    attributes.append(axVisibleChildrenAttribute)
    return attributes
}

private func usesRowsAsPrimaryRole(_ role: String?) -> Bool {
    return [
        kAXOutlineRole as String,
        kAXListRole as String,
        kAXTableRole as String,
        "AXBrowser",
    ].contains(role)
}

private func usesVisibleChildrenAsPrimaryRole(_ role: String?) -> Bool {
    role == kAXListRole as String
}

private func shouldSkipChild(_ child: AXUIElement, of parent: AXUIElement, role: String?) -> Bool {
    let parentRole = role ?? stringValue(of: parent, attribute: kAXRoleAttribute)
    guard parentRole == kAXMenuBarRole as String else {
        return false
    }

    return stringValue(of: child, attribute: kAXTitleAttribute) == "Apple"
}

func shouldContinueRendering(
    nextIndex: Int,
    depth: Int,
    limits: AccessibilityTreeLimits = .defaults
) -> Bool {
    nextIndex < limits.maxNodeCount && depth < limits.maxDepth
}

private func summarizeTraits(of element: AXUIElement, rawValue: CFTypeRef?, fields: LiveRenderAttributes?) -> [String] {
    var values: [String] = []

    if boolValue(of: element, attribute: kAXSelectedAttribute, fields: fields) == true {
        values.append("selected")
    }

    if boolValue(of: element, attribute: kAXExpandedAttribute, fields: fields) == true {
        values.append("expanded")
    }

    if boolValue(of: element, attribute: kAXEnabledAttribute, fields: fields) == false {
        values.append("disabled")
    }

    if isSettable(of: element, attribute: kAXValueAttribute) {
        values.append("settable")
        if let rawValue, let valueType = valueTypeTrait(of: element, value: rawValue) {
            values.append(valueType)
        }
    }

    return values
}

private func valueTypeTrait(of element: AXUIElement, value: CFTypeRef) -> String? {
    if CFGetTypeID(value) == CFStringGetTypeID() {
        return "string"
    }

    if value is NSNumber {
        if numericValueRepresentsBoolean(for: element, value: value) {
            return "boolean"
        }

        return "float"
    }

    return nil
}

private func copyElement(_ element: AXUIElement, attribute: String) -> AXUIElement? {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    guard error == .success, let value else {
        return nil
    }

    return (value as! AXUIElement)
}

private func copyArray(_ element: AXUIElement, attribute: String) -> [AXUIElement]? {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    guard error == .success, let value else {
        return nil
    }

    return value as? [AXUIElement]
}

private func copyActions(_ element: AXUIElement) -> [String]? {
    var actions: CFArray?
    let error = AXUIElementCopyActionNames(element, &actions)
    guard error == .success else {
        return nil
    }

    return actions as? [String]
}

private func attributeValue(of element: AXUIElement, attribute: String, protectedText: Bool? = nil) -> CFTypeRef? {
    guard AXTextPrivacy.permits(attribute, protected: protectedText ?? AXTextPrivacy.protected(element)) else { return nil }
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    guard error == .success else {
        return nil
    }

    return value
}

private func stringValue(of element: AXUIElement, attribute: String, fields: LiveRenderAttributes? = nil) -> String? {
    guard let value = fields?[attribute] ?? attributeValue(of: element, attribute: attribute) else {
        return nil
    }

    if CFGetTypeID(value) == CFStringGetTypeID() {
        guard let string = value as? String else {
            return nil
        }

        return string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : string
    }

    return nil
}

private func copySelectedText(_ element: AXUIElement, textLimit: SnapshotTextLimit = .defaults) -> String? {
    guard let value = stringValue(of: element, attribute: kAXSelectedTextAttribute) else {
        return nil
    }

    let sanitized = sanitizeText(value, textLimit: textLimit)
    return sanitized.isEmpty ? nil : sanitized
}

private func boolValue(of element: AXUIElement, attribute: String, fields: LiveRenderAttributes? = nil) -> Bool? {
    guard let value = fields?[attribute] ?? attributeValue(of: element, attribute: attribute) else {
        return nil
    }

    return value as? Bool
}

private func pid(of element: AXUIElement) -> pid_t {
    var processIdentifier: pid_t = 0
    AXUIElementGetPid(element, &processIdentifier)
    return processIdentifier
}

private func isSettable(of element: AXUIElement, attribute: String) -> Bool {
    var settable = DarwinBoolean(false)
    let error = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
    return error == .success && settable.boolValue
}

private func sanitizedValue(of element: AXUIElement, textLimit: SnapshotTextLimit = .defaults) -> String? {
    sanitizedValue(attributeValue(of: element, attribute: kAXValueAttribute), of: element, textLimit: textLimit)
}

private func sanitizedValue(_ value: CFTypeRef?, of element: AXUIElement, textLimit: SnapshotTextLimit) -> String? {
    guard let value else { return nil }
    if let string = value as? String {
        let sanitized = sanitizeText(string, textLimit: textLimit)
        return sanitized.isEmpty ? nil : sanitized
    }

    if let number = value as? NSNumber {
        if numericValueRepresentsBoolean(for: element, value: value) {
            return number.boolValue ? "on" : "off"
        }

        return number.stringValue
    }

    return nil
}

private func placeholderValue(of element: AXUIElement, textLimit: SnapshotTextLimit, fields: LiveRenderAttributes?) -> String? {
    for attribute in ["AXPlaceholderValue", "AXPlaceholder"] {
        if let string = stringValue(of: element, attribute: attribute, fields: fields) {
            let sanitized = sanitizeText(string, textLimit: textLimit)
            if !sanitized.isEmpty {
                return sanitized
            }
        }
    }

    return nil
}

private func numericValueRepresentsBoolean(for element: AXUIElement, value: CFTypeRef) -> Bool {
    guard let number = value as? NSNumber else {
        return false
    }

    guard number == 0 || number == 1 else {
        return false
    }

    let role = stringValue(of: element, attribute: kAXRoleAttribute) ?? ""
    let roleText = roleDescription(
        of: element,
        role: role,
        subrole: stringValue(of: element, attribute: kAXSubroleAttribute)
    )

    return roleText == "tab"
        || role == kAXCheckBoxRole as String
        || role == kAXRadioButtonRole as String
}

private func preferredDisplayTitle(
    for element: AXUIElement, fields: LiveRenderAttributes?,
    role: String,
    label: String?,
    identifier: String?,
    explicitValue: String?,
    rowTexts: [String],
    textLimit: SnapshotTextLimit = .defaults
) -> String? {
    if let title = stringValue(of: element, attribute: kAXTitleAttribute, fields: fields), !title.isEmpty {
        return sanitizeText(title, textLimit: textLimit)
    }

    if role == kAXRowRole as String {
        return rowTexts.first
    }

    if (role == kAXOutlineRole as String || role == kAXListRole as String), let identifier {
        return identifier
    }

    if (role == kAXButtonRole as String || role == kAXPopUpButtonRole as String), let label, !label.isEmpty {
        return sanitizeText(label, textLimit: textLimit)
    }

    if role == kAXImageRole as String, let label, !label.isEmpty {
        return sanitizeText(label, textLimit: textLimit)
    }

    if (role == kAXGroupRole as String || role == kAXUnknownRole as String || role == "AXWebArea"),
       let label,
       !label.isEmpty
    {
        return sanitizeText(label, textLimit: textLimit)
    }

    guard roleDescription(of: element, role: role, subrole: stringValue(of: element, attribute: kAXSubroleAttribute)) == "search text field" else {
        return nil
    }

    return explicitValue
}

private func markdownLinkText(
    for element: AXUIElement,
    title: String?,
    label: String?,
    value: String?,
    textLimit: SnapshotTextLimit = .defaults
) -> String? {
    guard let url = urlValue(of: element, attribute: kAXURLAttribute, textLimit: textLimit), !url.isEmpty else {
        return nil
    }

    let text = [label, title, value]
        .compactMap { candidate -> String? in
            guard let candidate else {
                return nil
            }
            let sanitized = sanitizeText(candidate, textLimit: textLimit)
            return sanitized.isEmpty ? nil : sanitized
        }
        .first

    guard let text else {
        return nil
    }

    return "[\(markdownEscapedLinkText(text))](\(url))"
}

private func markdownEscapedLinkText(_ text: String) -> String {
    text
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "[", with: "\\[")
        .replacingOccurrences(of: "]", with: "\\]")
}

private func outlineRowSummary(for element: AXUIElement, role: String) -> String? {
    guard role == kAXOutlineRole as String || role == kAXListRole as String else {
        return nil
    }

    guard let allRows = copyArray(element, attribute: kAXRowsAttribute), !allRows.isEmpty else {
        return nil
    }

    let visibleRows = visibleRows(in: allRows, parent: element)
    guard !visibleRows.isEmpty, visibleRows.count < allRows.count else {
        return nil
    }

    return "(showing 0-\(visibleRows.count - 1) of \(allRows.count) items)"
}

private func formattedValueSegment(for element: AXUIElement, roleText: String, title: String?, value: String?) -> String {
    guard let value, !value.isEmpty else {
        return ""
    }

    if roleText == "search text field", title == value {
        return ""
    }

    if title == nil, let role = stringValue(of: element, attribute: kAXRoleAttribute), role == kAXStaticTextRole as String {
        return " \(value)"
    }

    if ["scroll bar", "value indicator"].contains(roleText) {
        return " \(value)"
    }

    if roleText == "text entry area" {
        return " \(value)"
    }

    return " Value: \(value)"
}

func formattedLabelSegment(
    _ label: String?,
    title: String?,
    linkText: String?,
    textLimit: SnapshotTextLimit = .defaults
) -> String {
    guard let label, label != title else {
        return ""
    }

    let sanitizedLabel = sanitizeText(label, textLimit: textLimit)
    guard !sanitizedLabel.isEmpty, sanitizedLabel != title else {
        return ""
    }

    let comparableLabel = markdownEscapedLinkText(sanitizedLabel)
    if let linkText, linkText.hasPrefix("[\(comparableLabel)](") {
        return ""
    }

    return " Description: \(sanitizedLabel)"
}

private func formattedValueSegmentWithSeparator(_ valueSegment: String, precedingSegments: [String]) -> String {
    guard valueSegment.hasPrefix(" Value:"), precedingSegments.contains(where: { !$0.isEmpty }) else {
        return valueSegment
    }

    return ",\(valueSegment)"
}

func formattedPlaceholderSegment(_ placeholder: String?, title: String?, label: String?, value: String?, precedingSegments: [String]) -> String {
    guard let placeholder, !placeholder.isEmpty else {
        return ""
    }

    if placeholder == title || placeholder == label || placeholder == value {
        return ""
    }

    let prefix = precedingSegments.contains(where: { !$0.isEmpty }) || title != nil ? ", Placeholder: " : " Placeholder: "
    return "\(prefix)\(placeholder)"
}

private func shouldCommaSeparateActions(
    title: String?,
    inlineRowSummary: String?,
    genericTextSummary: String?,
    segments: [String]
) -> Bool {
    title != nil
        || inlineRowSummary != nil
        || genericTextSummary != nil
        || segments.contains(where: { !$0.isEmpty })
}

private func formattedURLSegment(
    for element: AXUIElement,
    title: String?,
    label: String?,
    textLimit: SnapshotTextLimit = .defaults
) -> String {
    guard stringValue(of: element, attribute: kAXRoleAttribute) == "AXWebArea" else {
        return ""
    }

    guard let url = urlValue(of: element, attribute: kAXURLAttribute, textLimit: textLimit), !url.isEmpty else {
        return ""
    }

    if url == title || url == label {
        return ""
    }

    return ", URL: \(url)"
}

private func urlValue(
    of element: AXUIElement,
    attribute: String,
    textLimit: SnapshotTextLimit = .defaults
) -> String? {
    guard let value = attributeValue(of: element, attribute: attribute) else {
        return nil
    }

    if CFGetTypeID(value) == CFStringGetTypeID(), let string = value as? String {
        let sanitized = sanitizeText(string, textLimit: textLimit)
        return sanitized.isEmpty ? nil : sanitized
    }

    if CFGetTypeID(value) == CFURLGetTypeID(), let url = value as? URL {
        let sanitized = sanitizeText(url.absoluteString, textLimit: textLimit)
        return sanitized.isEmpty ? nil : sanitized
    }

    return nil
}

private func displayIdentifierSegment(for element: AXUIElement, role: String, identifier: String?, title: String?) -> String {
    guard let identifier else {
        return ""
    }

    if (role == kAXOutlineRole as String || role == kAXListRole as String), title == identifier {
        return ""
    }

    return " ID: \(identifier)"
}

private func resolveLocalFrame(of element: AXUIElement, windowBounds: CGRect?, fields: LiveRenderAttributes? = nil) -> CGRect? {
    var positionValue: CFTypeRef? = fields?[kAXPositionAttribute]
    var sizeValue: CFTypeRef? = fields?[kAXSizeAttribute]
    if positionValue == nil || sizeValue == nil {
        // Refresh both halves together. Never mix geometry from two reads.
        let positionError = AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionValue)
        let sizeError = AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue)
        guard positionError == .success, sizeError == .success else { return nil }
    }
    guard let positionValue, let sizeValue else { return nil }
    let positionAXValue = positionValue as! AXValue
    let sizeAXValue = sizeValue as! AXValue
    var position = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(positionAXValue, .cgPoint, &position), AXValueGetValue(sizeAXValue, .cgSize, &size) else {
        return nil
    }

    let frame = CGRect(origin: position, size: size)

    guard let windowBounds else {
        return frame
    }

    return windowRelativeFrame(elementFrame: frame, windowBounds: windowBounds)
}

func shouldElideNode(
    role: String,
    title: String?,
    label: String?,
    value: String?,
    identifier: String?,
    traits: [String],
    actions: [String],
    childCount: Int,
    genericTextSummary: String? = nil,
    webAreaDepth: Int? = nil,
    preservesCompactGenericActionTarget: Bool = false
) -> Bool {
    let genericRoles = [kAXGroupRole as String, kAXUnknownRole as String]
    guard genericRoles.contains(role) else {
        return false
    }

    if preservesCompactGenericActionTarget {
        return false
    }

    if genericTextSummary != nil {
        return false
    }

    if shouldPreserveWebAreaGenericContainer(childCount: childCount, webAreaDepth: webAreaDepth) {
        return false
    }

    if childCount == 1,
       title == nil,
       label == nil,
       value == nil,
       identifier == nil,
       actions.isEmpty,
       traitsAreNonDescriptiveWrapperTraits(traits)
    {
        return true
    }

    return title == nil
        && label == nil
        && value == nil
        && identifier == nil
        && traits.isEmpty
        && actions.isEmpty
}

func shouldPreserveWebAreaGenericContainer(childCount: Int, webAreaDepth: Int?) -> Bool {
    guard childCount > 0, webAreaDepth != nil else {
        return false
    }

    return childCount > 1
}

private func traitsAreNonDescriptiveWrapperTraits(_ traits: [String]) -> Bool {
    traits.isEmpty || traits == ["settable", "string"]
}

func hasPrimaryClickAction(_ actions: [String]) -> Bool {
    let primaryActions = [
        kAXPressAction as String,
        kAXConfirmAction as String,
        "AXOpen",
    ]

    return actions.contains { action in
        primaryActions.contains { $0.caseInsensitiveCompare(action) == .orderedSame }
    }
}

func shouldRenderCompactGenericActionTarget(
    role: String,
    hasPrimaryClickAction: Bool,
    localFrame: CGRect?,
    hasActionableLinkDescendant: Bool = false
) -> Bool {
    guard hasPrimaryClickAction else {
        return false
    }

    // A URL-bearing AXLink is the navigation target. Do not hide it behind a
    // generic action wrapper that happens to expose AXPress as well.
    guard !hasActionableLinkDescendant else {
        return false
    }

    guard role == kAXGroupRole as String || role == kAXUnknownRole as String else {
        return false
    }

    guard let localFrame,
          localFrame.width > 0,
          localFrame.height > 0,
          localFrame.width <= compactGenericActionTargetMaxWidth,
          localFrame.height <= compactGenericActionTargetMaxHeight
    else {
        return false
    }

    return true
}

private func shouldSuppressChildren(
    role: String,
    title: String?,
    label: String?,
    help: String?,
    value: String?,
    identifier: String?,
    traits: [String],
    actions: [String],
    children: [AXUIElement],
    genericTextSummary: String?
) -> Bool {
    if role == kAXMenuBarItemRole as String {
        return true
    }

    if role == "AXLink", title?.hasPrefix("[") == true {
        return true
    }

    return genericTextSummary != nil
}

private func summarizedGenericText(
    of element: AXUIElement,
    role: String,
    childElements: [AXUIElement],
    textLimit: SnapshotTextLimit = .defaults,
    minimumTextCount: Int = 2
) -> String? {
    guard role == kAXGroupRole as String || role == kAXUnknownRole as String else {
        return nil
    }

    guard !childElements.isEmpty else {
        return nil
    }

    guard isPlainGenericTextContainer(element, children: childElements) else {
        return nil
    }

    let texts = descendantTextsForSummary(of: element, textLimit: textLimit)
    guard texts.count >= minimumTextCount else {
        return nil
    }

    guard shouldMergeTextOnlySiblings(texts) else {
        return nil
    }

    let joined = sanitizeText(texts.joined(separator: " "), textLimit: textLimit)
        .replacingOccurrences(of: " : ", with: " :  ")
    return joined.isEmpty ? nil : joined
}

private func summaryImageDescendants(of element: AXUIElement, depth: Int = 0) -> [AXUIElement] {
    guard depth < 4 else {
        return []
    }

    let children = copyArray(element, attribute: kAXChildrenAttribute) ?? []
    var images: [AXUIElement] = []

    for child in children {
        let role = stringValue(of: child, attribute: kAXRoleAttribute) ?? ""
        if role == kAXImageRole as String {
            if !images.contains(where: { CFEqual($0, child) }) {
                images.append(child)
            }
        } else {
            for image in summaryImageDescendants(of: child, depth: depth + 1) {
                if !images.contains(where: { CFEqual($0, image) }) {
                    images.append(image)
                }
            }
        }

        if images.count >= 4 {
            return Array(images.prefix(4))
        }
    }

    return images
}

func shouldRenderGenericTextSummaryAsChildren(_ genericTextSummary: String?, summaryImageCount: Int) -> Bool {
    genericTextSummary != nil && summaryImageCount > 0
}

func shouldMergeTextOnlySiblings(_ texts: [String]) -> Bool {
    if texts.contains("日期") && texts.contains("时间") {
        return false
    }

    if texts.contains(where: isSiblingCounterText(_:)) {
        return false
    }

    if texts.contains(where: isStandaloneTimeRangeText(_:)) {
        return false
    }

    let totalLength = texts.reduce(0) { $0 + $1.count }
    return texts.count <= 8 && totalLength <= 220
}

private func isSiblingCounterText(_ text: String) -> Bool {
    text.range(of: #"^\d+\s*/\s*\d+$"#, options: .regularExpression) != nil
}

private func isStandaloneTimeRangeText(_ text: String) -> Bool {
    text.range(of: #"^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$"#, options: .regularExpression) != nil
}

private func isPlainGenericTextContainer(_ element: AXUIElement, children: [AXUIElement], depth: Int = 0) -> Bool {
    for child in children {
        let childRole = stringValue(of: child, attribute: kAXRoleAttribute) ?? ""

        if childRole == kAXStaticTextRole as String || childRole == kAXImageRole as String {
            continue
        }

        if childRole == "AXLink", summaryTextForLink(child) != nil {
            continue
        }

        if childRole == kAXGroupRole as String || childRole == kAXUnknownRole as String {
            // Crossing this boundary would collapse the actionable child into its parent's text summary.
            if isGenericPrimaryActionSummaryBoundary(
                role: childRole,
                actions: copyActions(child) ?? []
            ) {
                return false
            }

            guard depth < 3 else {
                return false
            }

            if isPlainGenericTextContainer(child, children: copyArray(child, attribute: kAXChildrenAttribute) ?? [], depth: depth + 1) {
                continue
            }
        }

        return false
    }

    return true
}

func isGenericPrimaryActionSummaryBoundary(role: String, actions: [String]) -> Bool {
    let genericRoles = [kAXGroupRole as String, kAXUnknownRole as String]
    return genericRoles.contains(role) && hasPrimaryClickAction(actions)
}

func displayRoleText(
    baseRoleText: String,
    role: String,
    title: String?,
    label: String?,
    suppressChildren: Bool
) -> String {
    if role == kAXMenuBarItemRole as String {
        return ""
    }

    if role == "AXLink" {
        return baseRoleText
    }

    if suppressChildren {
        return "container"
    }

    if baseRoleText == "radio group", role == kAXRadioGroupRole as String, title == nil, label != nil {
        return ""
    }

    return baseRoleText
}

func windowRelativeFrame(elementFrame: CGRect, windowBounds: CGRect) -> CGRect {
    CGRect(
        x: elementFrame.minX - windowBounds.minX,
        y: elementFrame.minY - windowBounds.minY,
        width: elementFrame.width,
        height: elementFrame.height
    )
}

private func roleDescription(of element: AXUIElement, role: String, subrole: String?) -> String {
    if role == kAXRowRole as String {
        return "row"
    }

    if role == kAXGroupRole as String {
        return "container"
    }

    if role == kAXMenuBarItemRole as String {
        return ""
    }

    if role == "AXLink" {
        return "link"
    }

    if role == "AXWebArea" {
        return stringValue(of: element, attribute: kAXRoleDescriptionAttribute) ?? "HTML 内容"
    }

    if let roleDescription = stringValue(of: element, attribute: kAXRoleDescriptionAttribute), !roleDescription.isEmpty {
        return roleDescription.lowercased()
    }

    if let subrole, subrole == kAXStandardWindowSubrole as String {
        return "standard window"
    }

    return humanizeAXToken(role)
}

func meaningfulActions(_ values: [String], role: String) -> [String] {
    let rawActions = meaningfulRawActions(values, role: role)
    let names = rawActions.map(secondaryActionDisplayName(_:))
    return names.indices.map { index in
        let collides = names.indices.contains { other in
            other != index && secondaryActionNamesEquivalent(names[index], names[other])
        }
        // Exact raw-action lookup takes precedence over display-name lookup,
        // including actions omitted from the rendered list.
        let shadowsRawAction = values.contains { rawAction in
            rawAction != rawActions[index]
                && rawAction.caseInsensitiveCompare(names[index]) == .orderedSame
        }
        return collides || shadowsRawAction ? rawActions[index] : names[index]
    }
}

func meaningfulRawActions(_ values: [String], role: String) -> [String] {
    values
        .filter {
            var ignored = [
                kAXPressAction as String,
                "AXShowDefaultUI",
                "AXShowAlternateUI",
                "AXShowMenu",
                "AXConfirm",
                "AXScrollToVisible",
            ]

            if [
                kAXMenuBarRole as String,
                kAXMenuBarItemRole as String,
                kAXMenuRole as String,
                kAXMenuItemRole as String,
            ].contains(role) {
                ignored.append(contentsOf: ["AXCancel", "AXPick"])
            }

            return !ignored.contains($0)
        }
        .filter {
            guard role == kAXScrollAreaRole as String else {
                return true
            }

            if values.contains("AXScrollUpByPage") || values.contains("AXScrollDownByPage") {
                return $0 != "AXScrollLeftByPage" && $0 != "AXScrollRightByPage"
            }

            return true
        }
}

func secondaryActionDisplayName(_ value: String) -> String {
    if let name = accessibilityActionDescriptionName(value) {
        return name
    }

    if value == "AXZoomWindow" {
        return "zoom the window"
    }

    let stripped = value.hasPrefix("AX") ? String(value.dropFirst(2)) : value
    let withoutPage = stripped.replacingOccurrences(of: "ByPage", with: "")
    return splitCamelCase(withoutPage)
}

func secondaryActionNamesEquivalent(_ lhs: String, _ rhs: String) -> Bool {
    !normalizedSecondaryActionCandidates(lhs).isDisjoint(with: normalizedSecondaryActionCandidates(rhs))
}

func accessibilityActionDescriptionName(_ value: String) -> String? {
    guard let nameStart = actionDescriptionValueStart(label: "name", in: value) else {
        return nil
    }

    let nameEnd = ["target", "selector", "button clicked"]
        .compactMap { actionDescriptionLabelStart(label: $0, in: value, from: nameStart) }
        .min() ?? value.endIndex
    let name = value[nameStart..<nameEnd].trimmingCharacters(in: .whitespacesAndNewlines)
    return name.isEmpty ? nil : name
}

private func actionDescriptionValueStart(label: String, in value: String) -> String.Index? {
    var searchStart = value.startIndex
    while let range = value.range(of: label, options: .caseInsensitive, range: searchStart..<value.endIndex) {
        if range.lowerBound != value.startIndex, !value[value.index(before: range.lowerBound)].isWhitespace {
            searchStart = range.upperBound
            continue
        }

        var cursor = range.upperBound
        while cursor < value.endIndex, value[cursor].isWhitespace {
            cursor = value.index(after: cursor)
        }
        guard cursor < value.endIndex, value[cursor] == ":" else {
            searchStart = range.upperBound
            continue
        }
        cursor = value.index(after: cursor)
        while cursor < value.endIndex, value[cursor].isWhitespace {
            cursor = value.index(after: cursor)
        }
        return cursor
    }
    return nil
}

private func actionDescriptionLabelStart(label: String, in value: String, from start: String.Index) -> String.Index? {
    var searchStart = start
    while let range = value.range(of: label, options: .caseInsensitive, range: searchStart..<value.endIndex) {
        if range.lowerBound != value.startIndex, !value[value.index(before: range.lowerBound)].isWhitespace {
            searchStart = range.upperBound
            continue
        }

        var cursor = range.upperBound
        while cursor < value.endIndex, value[cursor].isWhitespace {
            cursor = value.index(after: cursor)
        }
        guard cursor < value.endIndex, value[cursor] == ":" else {
            searchStart = range.upperBound
            continue
        }
        return range.lowerBound
    }
    return nil
}

private func normalizedSecondaryActionCandidates(_ value: String) -> Set<String> {
    var candidates = Set<String>()
    let normalized = normalizedSecondaryActionName(value)
    if !normalized.isEmpty {
        candidates.insert(normalized)
    }
    if let descriptionName = accessibilityActionDescriptionName(value) {
        candidates.insert(normalizedSecondaryActionName(descriptionName))
    }
    return candidates
}

private func normalizedSecondaryActionName(_ value: String) -> String {
    value
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .replacingOccurrences(of: "_", with: " ")
        .replacingOccurrences(of: "-", with: " ")
        .split(whereSeparator: { $0.isWhitespace })
        .joined(separator: " ")
        .lowercased()
}

private func humanizeAXToken(_ value: String) -> String {
    let stripped = value.hasPrefix("AX") ? String(value.dropFirst(2)) : value
    return splitCamelCase(stripped).lowercased()
}

private func splitCamelCase(_ value: String) -> String {
    var result = ""
    for character in value {
        if character.isUppercase, !result.isEmpty {
            result.append(" ")
        }
        result.append(character)
    }
    return result
}

func sanitizeText(_ value: String, textLimit: SnapshotTextLimit = .defaults) -> String {
    let collapsed = value
        .replacingOccurrences(of: "\n", with: "\\n")
        .trimmingCharacters(in: .whitespacesAndNewlines)

    if let maxCount = textLimit.maxCount, collapsed.count > maxCount {
        return String(collapsed.prefix(maxCount)) + "..."
    }

    return collapsed
}

private func flattenedRowTexts(
    of element: AXUIElement,
    textLimit: SnapshotTextLimit = .defaults
) -> [String] {
    let cells = copyArray(element, attribute: kAXChildrenAttribute) ?? []
    let texts = cells
        .flatMap { descendantTexts(of: $0, textLimit: textLimit) }
        .map { sanitizeText($0, textLimit: textLimit) }
        .filter { !$0.isEmpty }

    var unique: [String] = []
    var seen: Set<String> = []
    for text in texts {
        if seen.insert(text).inserted {
            unique.append(text)
        }
    }

    return unique
}

private func descendantTexts(
    of element: AXUIElement,
    depth: Int = 0,
    textLimit: SnapshotTextLimit = .defaults
) -> [String] {
    guard depth < 4 else {
        return []
    }

    var values: [String] = []
    let role = stringValue(of: element, attribute: kAXRoleAttribute) ?? ""
    if role == kAXStaticTextRole as String || role == kAXTextFieldRole as String {
        if let value = sanitizedValue(of: element, textLimit: textLimit) {
            values.append(value)
        } else if let title = stringValue(of: element, attribute: kAXTitleAttribute) {
            values.append(sanitizeText(title, textLimit: textLimit))
        }
    }

    for child in copyArray(element, attribute: kAXChildrenAttribute) ?? [] {
        values.append(contentsOf: descendantTexts(of: child, depth: depth + 1, textLimit: textLimit))
    }

    return values
}

private func descendantTextsForSummary(
    of element: AXUIElement,
    depth: Int = 0,
    textLimit: SnapshotTextLimit = .defaults
) -> [String] {
    guard depth < 8 else {
        return []
    }

    let role = stringValue(of: element, attribute: kAXRoleAttribute) ?? ""
    if role == "AXLink", let linkText = summaryTextForLink(element, textLimit: textLimit) {
        return [linkText]
    }

    if role == kAXStaticTextRole as String || role == kAXTextFieldRole as String {
        if let value = sanitizedValue(of: element, textLimit: textLimit), !value.isEmpty {
            return [value]
        }

        if let title = stringValue(of: element, attribute: kAXTitleAttribute) {
            let sanitized = sanitizeText(title, textLimit: textLimit)
            return sanitized.isEmpty ? [] : [sanitized]
        }
    }

    return (copyArray(element, attribute: kAXChildrenAttribute) ?? [])
        .flatMap { descendantTextsForSummary(of: $0, depth: depth + 1, textLimit: textLimit) }
}

private func summaryTextForLink(
    _ element: AXUIElement,
    textLimit: SnapshotTextLimit = .defaults
) -> String? {
    guard let url = urlValue(of: element, attribute: kAXURLAttribute, textLimit: textLimit), !url.isEmpty else {
        return nil
    }

    let childText = (copyArray(element, attribute: kAXChildrenAttribute) ?? [])
        .flatMap { descendantTextsForSummary(of: $0, textLimit: textLimit) }
        .joined(separator: " ")
    let sanitized = sanitizeText(childText, textLimit: textLimit)
    guard !sanitized.isEmpty else {
        return nil
    }

    return summaryMarkdownLinkText(text: sanitized, url: url)
}

func summaryMarkdownLinkText(text: String, url: String) -> String {
    "[\(markdownEscapedLinkText(text))](\(url))"
}

private func visibleRows(in rows: [AXUIElement], parent: AXUIElement) -> [AXUIElement] {
    guard let parentFrame = resolveLocalFrame(of: parent, windowBounds: nil) else {
        return Array(rows.prefix(20))
    }

    let visible = rows.filter { row in
        guard let rowFrame = resolveLocalFrame(of: row, windowBounds: nil) else {
            return false
        }

        return rowFrame.intersects(parentFrame)
    }

    if visible.isEmpty {
        return Array(rows.prefix(20))
    }

    return Array(visible.prefix(20))
}

private func displayIdentifier(_ value: String?) -> String? {
    guard let value, !value.isEmpty, !value.hasPrefix("_NS:") else {
        return nil
    }

    return value
}

private func displayWindowTitle(_ value: String?, appName: String) -> String {
    guard let value, !value.isEmpty else {
        return appName
    }

    if value.hasPrefix("\(appName) –") {
        return appName
    }

    return value
}

private func quoted(_ value: String) -> String {
    "\"\(value)\""
}

func windowStateHeader(title: String, appName: String, screenshotPixelSize: CGSize?, observationNote: String?) -> String {
    var line = "Window: \(quoted(title)), App: \(appName)."
    if let screenshotPixelSize, screenshotPixelSize.width >= 1, screenshotPixelSize.height >= 1 {
        line += " Screenshot: \(Int(screenshotPixelSize.width.rounded()))x\(Int(screenshotPixelSize.height.rounded())) pixels; click x/y are these pixels, do not rescale."
    }
    if let observationNote {
        let trimmed = observationNote.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
            line += " \(trimmed.hasSuffix(".") ? trimmed : trimmed + ".")"
        }
    }
    return line
}

func pngPixelSize(_ data: Data) -> CGSize? {
    guard
        let source = CGImageSourceCreateWithData(data as CFData, nil),
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
        let width = properties[kCGImagePropertyPixelWidth] as? CGFloat,
        let height = properties[kCGImagePropertyPixelHeight] as? CGFloat,
        width > 0,
        height > 0
    else {
        return nil
    }

    return CGSize(width: width, height: height)
}

func isOverlayWindowLayer(_ layer: Int) -> Bool {
    (layer >= 0 && layer <= 25) || layer == 101
}

func overlayCaptureCandidates(main: WindowCaptureCandidate, candidates: [WindowCaptureCandidate]) -> [WindowCaptureCandidate] {
    candidates.filter { candidate in
        guard candidate.windowID != main.windowID else {
            return false
        }
        guard candidate.frontToBackIndex < main.frontToBackIndex else {
            return false
        }
        guard isOverlayWindowLayer(candidate.layer) else {
            return false
        }
        guard candidate.bounds.width >= 80, candidate.bounds.height >= 80 else {
            return false
        }
        guard candidate.area >= 8_000, candidate.area < main.area else {
            return false
        }
        return candidate.bounds.intersects(main.bounds)
    }
    .sorted { $0.frontToBackIndex > $1.frontToBackIndex }
}

func shouldIncludeSupplementalWindow(frame: CGRect?, mainBounds: CGRect) -> Bool {
    guard let frame, frame.width >= 80, frame.height >= 80 else {
        return false
    }

    let mainArea = mainBounds.width * mainBounds.height
    guard mainArea > 0, frame.width * frame.height < mainArea else {
        return false
    }

    return frame.intersects(mainBounds)
}

func publishesScreenshotFrame(role: String, localFrame: CGRect, windowBounds: CGRect) -> Bool {
    let roles: Set<String> = [
        kAXButtonRole as String,
        kAXPopUpButtonRole as String,
        kAXMenuItemRole as String,
        kAXCheckBoxRole as String,
        kAXRadioButtonRole as String,
        "AXLink",
        "AXMenuButton",
    ]
    guard roles.contains(role) else {
        return false
    }
    guard localFrame.width >= 8, localFrame.height >= 8 else {
        return false
    }
    guard localFrame.minX >= -8, localFrame.minY >= -8 else {
        return false
    }
    guard localFrame.width <= windowBounds.width + 8, localFrame.height <= windowBounds.height + 8 else {
        return false
    }

    let visible = CGRect(origin: .zero, size: windowBounds.size).insetBy(dx: -8, dy: -8)
    return visible.intersects(localFrame)
}

func screenshotPixelFrame(localFrame: CGRect, windowBounds: CGRect, screenshotPixelSize: CGSize) -> CGRect {
    let scale = screenshotPixelScale(
        screenshotPixelSize: screenshotPixelSize,
        windowBounds: windowBounds
    )
    return CGRect(
        x: localFrame.minX * scale.width,
        y: localFrame.minY * scale.height,
        width: localFrame.width * scale.width,
        height: localFrame.height * scale.height
    )
}

func screenshotFrameSegment(
    role: String,
    localFrame: CGRect?,
    windowBounds: CGRect?,
    screenshotPixelSize: CGSize?,
    force: Bool
) -> String {
    guard let localFrame, let windowBounds, let screenshotPixelSize else {
        return ""
    }
    let insideWindow = localFrame.minX >= -8 && localFrame.minY >= -8
        && localFrame.width >= 8 && localFrame.height >= 8
        && localFrame.width <= windowBounds.width + 8
        && localFrame.height <= windowBounds.height + 8
    guard insideWindow, force || publishesScreenshotFrame(role: role, localFrame: localFrame, windowBounds: windowBounds) else {
        return ""
    }

    let pixels = screenshotPixelFrame(
        localFrame: localFrame,
        windowBounds: windowBounds,
        screenshotPixelSize: screenshotPixelSize
    )
    guard pixels.width >= 1, pixels.height >= 1, let rendered = pixels.renderedLocalFrame else {
        return ""
    }

    return " ScreenshotFrame: \(rendered)"
}

func compositeWindowScreenshot(base: CGImage, baseBounds: CGRect, overlay: CGImage, overlayBounds: CGRect) -> CGImage? {
    guard base.width > 0, base.height > 0, baseBounds.width > 0, baseBounds.height > 0 else {
        return nil
    }

    let scaleX = CGFloat(base.width) / baseBounds.width
    let scaleY = CGFloat(base.height) / baseBounds.height
    let width = overlayBounds.width * scaleX
    let height = overlayBounds.height * scaleY
    guard width >= 1, height >= 1 else {
        return base
    }

    let x = (overlayBounds.minX - baseBounds.minX) * scaleX
    let yFromTop = (overlayBounds.minY - baseBounds.minY) * scaleY
    let destination = CGRect(
        x: x,
        y: CGFloat(base.height) - yFromTop - height,
        width: width,
        height: height
    )
    guard let context = CGContext(
        data: nil,
        width: base.width,
        height: base.height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return nil
    }

    context.interpolationQuality = .none
    context.draw(base, in: CGRect(x: 0, y: 0, width: base.width, height: base.height))
    context.draw(overlay, in: destination)
    return context.makeImage()
}

extension CGRect {
    // Accessibility providers can report null rectangles or sentinel coordinates.
    // Omit those labels instead of trapping or inventing a valid click position.
    var renderedLocalFrame: String? {
        guard let x = Int(exactly: origin.x.rounded(.towardZero)),
              let y = Int(exactly: origin.y.rounded(.towardZero)),
              let w = Int(exactly: width.rounded(.towardZero)),
              let h = Int(exactly: height.rounded(.towardZero)) else { return nil }
        return "x=\(x), y=\(y), w=\(w), h=\(h)"
    }
}

/// A sheet can own AXFocusedWindow while CG captures its document. Never
/// substitute the service's window number or treat a matching PID as proof.
enum SideDiveSheet {
    static func saveName(index: String, depth: Int, role: String, enabled: Bool, identifier: String?) -> String? {
        guard depth == 2, role == kAXTextFieldRole as String, enabled, identifier == "saveAsNameTextField",
              let i = Int(index), (0..<2500).contains(i), String(i) == index else { return nil }
        return index
    }

    struct Link {
        let node: AXUIElement
        let id: CGWindowID
        let frame: CGRect
    }
    case ambiguous
    case attached([Link])

    // Follow the unique sheet chain, not arbitrary windows at equal coordinates.
    // Record every parent so a nested confirmation invalidates the outer form.
    static func chain<Node>(root: Node, key: Node, equal: (Node, Node) -> Bool,
                            parent: (Node) -> Node?, sheets: (Node) -> [Node]?,
                            owned: (Node) -> Bool, id: (Node) -> CGWindowID?) -> [Node]? {
        guard owned(root), let first = id(root), first != 0 else { return nil }
        var nodes = [root], seen: Set<CGWindowID> = [first]
        while let last = nodes.last, nodes.count <= 5 {
            guard let children = sheets(last), children.count <= 1 else { return nil }
            guard let child = children.first else {
                return nodes.count > 1 && equal(last, key) ? nodes : nil
            }
            guard owned(child), let owner = parent(child), equal(last, owner),
                  let next = id(child), next != 0, seen.insert(next).inserted else { return nil }
            nodes.append(child)
        }
        return nil
    }

    static func capture(application: AXUIElement, root: AXUIElement, owner: pid_t, id: CGWindowID?,
                        key: AXUIElement? = nil) -> SideDiveSheet? {
        guard let key = key ?? AXWindowIdentity.copyElement(application, attribute: kAXFocusedWindowAttribute),
              !CFEqual(root, key), stringValue(of: key, attribute: kAXRoleAttribute) == kAXSheetRole as String
        else { return nil }
        guard owner > 0, let id, id != 0, AXWindowIdentity.windowID(of: root) == id,
              let main = AXWindowIdentity.copyElement(application, attribute: kAXMainWindowAttribute), CFEqual(main, root),
              let path = chain(root: root, key: key, equal: { CFEqual($0, $1) },
                parent: { AXWindowIdentity.copyElement($0, attribute: kAXParentAttribute) },
                sheets: { element in
                    guard let children = copyArray(element, attribute: kAXChildrenAttribute) else { return nil }
                    return children.filter { stringValue(of: $0, attribute: kAXRoleAttribute) == kAXSheetRole as String }
                },
                owned: { pid(of: $0) == owner }, id: AXWindowIdentity.windowID)
        else { return .ambiguous }
        var links = [Link]()
        for node in path {
            guard let number = AXWindowIdentity.windowID(of: node),
                  let frame = resolveLocalFrame(of: node, windowBounds: nil),
                  !frame.isEmpty, !frame.isInfinite, frame.origin.x.isFinite, frame.origin.y.isFinite
            else { return .ambiguous }
            links.append(Link(node: node, id: number, frame: frame))
        }
        guard let again = AXWindowIdentity.copyElement(application, attribute: kAXFocusedWindowAttribute),
              CFEqual(again, key) else { return .ambiguous }
        return .attached(links)
    }

    static func same(_ first: SideDiveSheet?, _ second: SideDiveSheet?) -> Bool {
        switch (first, second) {
        case (nil, nil): return true
        case let (.attached(before), .attached(after)):
            return before.count >= 2 && before.elementsEqual(after) {
                $0.id == $1.id && $0.frame == $1.frame && CFEqual($0.node, $1.node)
            }
        default: return false
        }
    }

    // AXWindow can point to the document even for controls behind the sheet.
    // Require the actual ancestry of the destination in the innermost panel.
    static func descends<Node>(_ node: Node, from sheet: Node, equal: (Node, Node) -> Bool,
                               owner: (Node) -> Bool, parent: (Node) -> Node?) -> Bool {
        var current = node
        for _ in 0..<64 {
            guard owner(current) else { return false }
            if equal(current, sheet) { return true }
            guard let next = parent(current), !equal(current, next) else { return false }
            current = next
        }
        return false
    }

    func contains(_ element: AXUIElement, owner: pid_t) -> Bool {
        guard case .attached(let path) = self, let leaf = path.last else { return false }
        return Self.descends(element, from: leaf.node, equal: { CFEqual($0, $1) },
            owner: { pid(of: $0) == owner },
            parent: { AXWindowIdentity.copyElement($0, attribute: kAXParentAttribute) })
    }

    func current(in snapshot: AppSnapshot, key: AXUIElement? = nil) -> Bool {
        let owner = snapshot.app.pid
        guard let root = snapshot.targetWindowElement, owner > 0,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == owner,
              Self.same(self, Self.capture(application: AXUIElementCreateApplication(owner), root: root,
                    owner: owner, id: snapshot.targetWindowID, key: key)) else { return false }
        return NSWorkspace.shared.frontmostApplication?.processIdentifier == owner
    }

    // Only the active, directly attached sheet can close back to this same
    // document. Re-use the post-action snapshot, then recheck its real AX
    // parent and focus. Absence of a sheet hint alone is not proof.
    func dismissedAfterPress(in source: AppSnapshot, observed: AppSnapshot) -> CGWindowID? {
        guard case .attached(let path) = self, path.count == 2,
              Self.same(self, source.liveSheet), source.mode == .accessibility, observed.mode == .accessibility,
              let root = source.targetWindowElement, CFEqual(root, path[0].node),
              let current = observed.targetWindowElement, CFEqual(current, root),
              let window = source.targetWindowID, window > 0, path[0].id == window,
              path[1].id > 0, path[1].id != window, observed.targetWindowID == window,
              let priorID = source.observationID, let nextID = observed.observationID,
              !priorID.isEmpty, !nextID.isEmpty, priorID != nextID,
              observed.liveSheet == nil, observed.relatedWindowIDs.isEmpty,
              source.app.pid == observed.app.pid, source.app.pid > 1, pid(of: current) == source.app.pid,
              AXWindowIdentity.windowID(of: current) == window else { return nil }
        let owner = source.app.pid
        let app = AXUIElementCreateApplication(owner)
        func focused() -> Bool {
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == owner,
                  let main = AXWindowIdentity.copyElement(app, attribute: kAXMainWindowAttribute),
                  let key = AXWindowIdentity.copyElement(app, attribute: kAXFocusedWindowAttribute)
            else { return false }
            return CFEqual(current, main) && CFEqual(current, key)
        }
        guard focused(), let children = copyArray(current, attribute: kAXChildrenAttribute),
              !children.isEmpty, children.allSatisfy({ child in
                  guard !CFEqual(child, path[1].node),
                        let role = stringValue(of: child, attribute: kAXRoleAttribute) else { return false }
                  return role != kAXSheetRole as String && role != "AXDialog"
              }), focused() else { return nil }
        return path[1].id
    }

    func require(_ element: AXUIElement?, in snapshot: AppSnapshot) throws {
        guard let element, contains(element, owner: snapshot.app.pid), current(in: snapshot) else {
            throw SideDiveInputWithheld("Observe the active sheet and choose a control inside it.")
        }
    }

    // A title relation alone is not a window boundary. Both peers must still
    // belong to this render tree, without traversing another sheet or window.
    static func caption<Node>(field: Node, label: Node, tree: Node, owner: pid_t,
                              equal: (Node, Node) -> Bool, process: (Node) -> pid_t, role: (Node) -> String?,
                              parent: (Node) -> Node?, isPrivate: (Node) -> Bool,
                              text: (Node, Bool) -> String?, limit: SnapshotTextLimit = .defaults) -> String? {
        func member(_ node: Node) -> Bool {
            descends(node, from: tree, equal: equal, owner: { n in
                guard process(n) == owner, let kind = role(n) else { return false }
                return equal(n, tree) || (kind != "AXSheet" && kind != "AXWindow")
            }, parent: parent)
        }
        guard owner > 1, !equal(label, field), role(label) == "AXStaticText",
              member(field), member(label), !isPrivate(label), !isPrivate(field) else { return nil }
        for useValue in [false, true] {
            if let raw = text(label, useValue), let value = shortLabel(raw, limit) { return value }
        }
        return nil
    }

    static func shortLabel(_ raw: String, _ limit: SnapshotTextLimit) -> String? {
        guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        let value = sanitizeText(raw, textLimit: limit)
        return !value.isEmpty && value.utf8.count <= 256 ? value : nil
    }

    /// AppKit hosts some responders in an Apple view service. The AX
    /// elements can report the document owner's PID even when only that
    /// service receives key events. A service never becomes an app target.
    enum Keyboard: Equatable {
        case document
        case unavailable
        case hosted(Endpoint)

        struct Endpoint: Equatable {
            let pid: pid_t
            let started: UInt64
            let window: CGWindowID
        }

        var receiver: pid_t? {
            if case .hosted(let endpoint) = self { return endpoint.pid }
            return nil
        }

        var stillRunning: Bool {
            switch self {
            case .document: return true
            case .unavailable: return false
            case .hosted(let host): return Self.start(host.pid) == host.started
            }
        }

        // A release can run after cancellation, when a fresh focus check
        // is deliberately skipped. Recheck the node's process and the
        // identity of the original service even on that path.
        func trusts(_ node: AXUIElement, owner: pid_t) -> Bool {
            trusts(nodePID: pid(of: node), owner: owner, verify: Self.verifiedPanel)
        }

        func trusts(nodePID: pid_t, owner: pid_t, verify: (pid_t) -> UInt64?) -> Bool {
            guard owner > 1 else { return false }
            switch self {
            case .unavailable: return false
            case .document: return nodePID == owner
            case .hosted(let endpoint):
                guard endpoint.pid > 1, endpoint.pid != owner, endpoint.started > 0,
                      nodePID == owner || nodePID == endpoint.pid else { return false }
                return verify(endpoint.pid) == endpoint.started
            }
        }

        private static func start(_ pid: pid_t) -> UInt64? {
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard pid > 1, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
                  info.pbi_pid == UInt32(pid), info.pbi_uid == geteuid(),
                  info.pbi_start_tvsec > 0, info.pbi_start_tvusec < 1_000_000 else { return nil }
            return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
        }

        func canRelease(to destination: pid_t, owner: pid_t) -> Bool {
            receiver == destination && trusts(nodePID: destination, owner: owner, verify: Self.verifiedPanel)
        }

        private static func verifiedPanel(_ pid: pid_t) -> UInt64? {
            let panel = "com.apple.appkit.xpc.openAndSavePanelService"
            guard let stamp = start(pid), let app = NSRunningApplication(processIdentifier: pid),
                  app.bundleIdentifier == panel, let bundle = app.bundleURL?.resolvingSymlinksInPath(),
                  bundle.path.hasPrefix("/System/Library/"), let descriptor = Bundle(url: bundle),
                  descriptor.bundleIdentifier == panel, let binary = descriptor.executableURL?.resolvingSymlinksInPath(),
                  binary.path.hasPrefix(bundle.path + "/Contents/MacOS/") else { return nil }
            var bytes = [UInt8](repeating: 0, count: 4096)
            let length = bytes.withUnsafeMutableBytes { proc_pidpath(pid, $0.baseAddress, UInt32($0.count)) }
            guard length > 0, length < bytes.count, let path = String(bytes: bytes.prefix(Int(length)), encoding: .utf8),
                  URL(fileURLWithPath: path).resolvingSymlinksInPath() == binary,
                  !app.isTerminated, start(pid) == stamp else { return nil }
            return stamp
        }

        static func accepts(owner: pid_t, peers: Set<pid_t>, endpoint: Endpoint, hierarchy: Set<CGWindowID>,
                            field: CGWindowID?, content: Set<CGWindowID>, hostFocus: Bool, serviceFocus: Bool) -> Bool {
            guard owner > 1, endpoint.pid > 1, endpoint.pid != owner, peers == [endpoint.pid],
                  endpoint.started > 0, endpoint.window > 0, !hierarchy.contains(endpoint.window),
                  hostFocus, serviceFocus else { return false }
            if let field { return field == endpoint.window }
            // A nested field may lack an AX window number. It must still
            // belong directly to the key sheet, with an unambiguous view.
            return hierarchy.count > 2 && content == [endpoint.window]
        }

        static func localReceiver(hierarchy: Set<CGWindowID>, field: CGWindowID?, content: Set<CGWindowID>) -> Keyboard {
            guard hierarchy.count >= 2, !hierarchy.contains(0) else { return .unavailable }
            // A missing service is not proof of a local responder. Prefer
            // the field's own window over evidence from sibling controls.
            if let field { return hierarchy.contains(field) ? .document : .unavailable }
            return content.isSubset(of: hierarchy) ? .document : .unavailable
        }

        static func resolve(_ sheet: SideDiveSheet?, pid owner: pid_t, focus: AXUIElement?) -> Keyboard {
            guard let sheet else { return .document }
            guard case .attached(let links) = sheet, links.count >= 2, let key = links.last else { return .unavailable }
            var peers = Set<pid_t>(), content = Set<CGWindowID>()
            // Inspect only the document's sheet containers. Never enumerate
            // service processes, filenames, rows, or arbitrary peer windows.
            var groups = links.dropFirst().map { ($0.node, 0) }, budget = 128
            while let (node, depth) = groups.popLast() {
                guard let children = copyArray(node, attribute: kAXChildrenAttribute),
                      children.count <= budget else { return .unavailable }
                budget -= children.count
                for child in children {
                    let childPID = pid(of: child)
                    guard childPID > 1 else { return .unavailable }
                    if childPID != owner {
                        guard let parent = AXWindowIdentity.copyElement(child, attribute: kAXParentAttribute),
                              CFEqual(parent, node) else { return .unavailable }
                        peers.insert(childPID)
                    }
                    let role = stringValue(of: child, attribute: kAXRoleAttribute)
                    if CFEqual(node, key.node), role != kAXSheetRole as String,
                       let id = AXWindowIdentity.windowID(of: child) { content.insert(id) }
                    if childPID == owner, depth < 2, role == kAXSplitGroupRole as String || role == kAXGroupRole as String {
                        groups.append((child, depth + 1))
                    }
                }
            }
            let field = focus.flatMap(AXWindowIdentity.windowID)
            let hierarchy = Set(links.map(\.id))
            guard !peers.isEmpty else {
                return localReceiver(hierarchy: hierarchy, field: field, content: content)
            }
            guard peers.count == 1, let peer = peers.first, let stamp = verifiedPanel(peer),
                  let focus, sheet.contains(focus, owner: owner), !AXTextPrivacy.protected(focus),
                  stringValue(of: focus, attribute: kAXRoleAttribute) == kAXTextFieldRole as String,
                  SideDiveFocus.hasSelfReportedFocus(focus),
                  let appFocus = SideDiveFocus.focusedElement(pid: owner),
                  let peerFocus = SideDiveFocus.focusedElement(pid: peer),
                  let window = AXWindowIdentity.copyElement(AXUIElementCreateApplication(peer), attribute: kAXFocusedWindowAttribute),
                  [owner, peer].contains(pid(of: window)),
                  let number = AXWindowIdentity.windowID(of: window) else { return .unavailable }
            if field == nil {
                guard let parent = AXWindowIdentity.copyElement(focus, attribute: kAXParentAttribute),
                      CFEqual(parent, key.node) else { return .unavailable }
            }
            let endpoint = Endpoint(pid: peer, started: stamp, window: number)
            guard accepts(owner: owner, peers: peers, endpoint: endpoint, hierarchy: hierarchy,
                          field: field, content: content, hostFocus: CFEqual(appFocus, focus),
                          serviceFocus: CFEqual(peerFocus, focus)),
                  start(peer) == stamp else { return .unavailable }
            return .hosted(endpoint)
        }

        // An ordinary tap may open or dismiss one child sheet before its
        // key-up. No other change of responder qualifies. The destination
        // remains the original service instance, never the new window's PID.
        static func adjacent<Node>(_ before: [Node], _ after: [Node], equal: (Node, Node) -> Bool) -> Bool {
            let n = min(before.count, after.count)
            guard n >= 2, n < 5, abs(before.count - after.count) == 1 else { return false }
            return zip(before, after).allSatisfy(equal)
        }

        func sameService(as other: Self, owner: pid_t) -> Bool {
            guard case .hosted(let old) = self, case .hosted(let next) = other,
                  owner > 1, old.pid > 1, old.pid != owner, old.pid == next.pid,
                  old.started > 0, old.started == next.started, old.window > 0, next.window > 0
            else { return false }
            return true
        }

        func permitsSheetRelease(_ snapshot: AppSnapshot) -> Bool {
            let owner = snapshot.app.pid
            guard case .hosted = self, stillRunning, case .attached(let from) = snapshot.liveSheet,
                  let root = snapshot.targetWindowElement, let id = snapshot.targetWindowID,
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == owner,
                  let current = SideDiveSheet.capture(application: AXUIElementCreateApplication(owner),
                      root: root, owner: owner, id: id), case .attached(let to) = current,
                  Self.adjacent(from, to, equal: {
                      $0.id == $1.id && $0.frame == $1.frame && CFEqual($0.node, $1.node)
                  }),
                  let focus = SideDiveFocus.focusedElement(pid: owner),
                  sameService(as: Self.resolve(current, pid: owner, focus: focus), owner: owner),
                  current.current(in: snapshot), stillRunning else { return false }
            return true
        }

        func requireCurrent(_ snapshot: AppSnapshot) throws {
            guard snapshot.liveSheet != nil else { return }
            guard stillRunning, self == Self.resolve(snapshot.liveSheet, pid: snapshot.app.pid, focus: snapshot.focusedElement)
            else { throw SideDiveInputWithheld("The active sheet's keyboard receiver changed.") }
        }
    }
}
