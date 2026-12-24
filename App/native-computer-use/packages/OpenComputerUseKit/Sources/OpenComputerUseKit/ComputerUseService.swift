import AppKit
import ApplicationServices
import Foundation
import ImageIO

struct VisualCursorTarget: Equatable {
    let point: CGPoint
    let window: CursorTargetWindow?
}

public enum ClickMethod: String, CaseIterable, Sendable {
    case auto
    case accessibility
    case appPost = "app_post"
    case skyClick = "sky_click"
    case global
}

func clickActionSnapshotRecoveryPolicy(for method: ClickMethod) -> SnapshotRecoveryPolicy {
    method == .global ? .allowActivation : .readOnly
}

/// A background refresh must not steal focus while the target window is already on screen.
/// An off-screen or minimized window of that same app still has to be raised, or the action
/// cannot run and the model tries to click the Dock instead.
func shouldRecoverMissingTargetWindow(recoveryPolicy: SnapshotRecoveryPolicy, appHasOnScreenWindow: Bool) -> Bool {
    recoveryPolicy == .allowActivation || !appHasOnScreenWindow
}

func shouldReuseCachedAppSnapshot(isFixture: Bool, targetWindowOnScreen: Bool) -> Bool {
    isFixture || targetWindowOnScreen
}

func shouldRestoreFrontmostApp(previousPID: pid_t?, currentPID: pid_t?, targetPID: pid_t,
                              inputIdle: TimeInterval? = nil) -> Bool {
    guard let previousPID, previousPID > 0, previousPID != targetPID else {
        return false
    }
    guard let currentPID, currentPID == targetPID, currentPID != previousPID else {
        return false
    }
    // A human may have brought the target forward during dispatch. Restoring
    // the previous app then would take focus away from that explicit choice.
    if let inputIdle, !inputIdle.isFinite || inputIdle < 0.45 {
        return false
    }
    return true
}

struct FrontmostAppLease {
    let previousPID: pid_t?

    static func capture() -> FrontmostAppLease {
        FrontmostAppLease(previousPID: NSWorkspace.shared.frontmostApplication?.processIdentifier)
    }

    func restoreIfStolen(by targetPID: pid_t) {
        let currentPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        guard let anyEvent = CGEventType(rawValue: UInt32.max) else { return }
        let idle = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: anyEvent)
        guard shouldRestoreFrontmostApp(previousPID: previousPID, currentPID: currentPID,
                                       targetPID: targetPID, inputIdle: idle),
              let previousPID,
              let application = NSRunningApplication(processIdentifier: previousPID) else {
            return
        }
        _ = application.activate(options: [])
    }
}

let clickSettleDelay: TimeInterval = 0.4

let unchangedClickObservation = "The last click did not change the window or the accessibility tree. A background window does not draw its text cursor or focus ring, so this alone does not mean the click was ignored: if it was meant to place the cursor or focus a field, continue with the next step, such as type_text, and check that result. Otherwise do not send the same single click again. If a menu or popup is visible in the screenshot but missing from the tree, click it with x and y in these screenshot pixels and do not rescale. To edit text inside an object on a canvas, such as a slide placeholder, use click_count 2 on it."

let screenshotOnlyClickObservation = "The accessibility tree did not change, but the screenshot did. Use the screenshot; a menu or popup may be visible there and missing from the tree. Click it with x and y in these screenshot pixels and do not rescale."

let foregroundUnchangedClickObservation = "The foreground click did not change the window either; the app's menu bar or a keyboard shortcut may reach the same command."

func foregroundClickHandBackObservation(_ handBack: ForegroundClickHandBack) -> String? {
    switch handBack {
    case .notNeeded:
        return nil
    case .returned:
        return "The window was made active for this click, and the previously active app is in front again."
    case .keptForUser:
        return "The user took over the foreground during this click, so it was left as they set it."
    case .notReturned:
        return "The previously active app could not be brought back to the front."
    }
}

/// A dialog or popover is its own window. Input routed through the window
/// behind it, even at pixels where it shows in that window's screenshot,
/// reaches the window behind.
func openedWindowObservation(_ windowIDs: [CGWindowID]) -> String? {
    guard !windowIDs.isEmpty else { return nil }
    let ids = windowIDs.map { "window_id=\($0)" }.joined(separator: ", ")
    return "The click opened \(ids). A dialog or popup is its own window: call get_app_state with that window_id and act there, not through this window's screenshot."
}

func clickObservationNote(
    surfaceChanged: Bool,
    onlyScreenshotChanged: Bool,
    foreground: ForegroundClickHandBack?,
    openedWindowIDs: [CGWindowID] = []
) -> String? {
    var notes: [String] = []
    if let opened = openedWindowObservation(openedWindowIDs) {
        notes.append(opened)
    } else if !surfaceChanged {
        notes.append(foreground == nil ? unchangedClickObservation : foregroundUnchangedClickObservation)
    } else if onlyScreenshotChanged {
        notes.append(screenshotOnlyClickObservation)
    }
    if let foreground, let handBack = foregroundClickHandBackObservation(foreground) {
        notes.append(handBack)
    }
    return notes.isEmpty ? nil : notes.joined(separator: " ")
}

struct ClickSurfaceFingerprint: Equatable {
    var windowID: UInt32
    var windowTitle: String
    var tree: String
    var screenshot: Data
}

func clickSurfaceFingerprint(_ snapshot: AppSnapshot) -> ClickSurfaceFingerprint {
    ClickSurfaceFingerprint(
        windowID: snapshot.targetWindowID ?? 0,
        windowTitle: snapshot.windowTitle ?? "",
        tree: snapshot.treeLines.joined(separator: "\n"),
        screenshot: snapshot.screenshotPNGData ?? Data()
    )
}

func clickSurfaceChanged(_ before: ClickSurfaceFingerprint, _ after: ClickSurfaceFingerprint) -> Bool {
    before != after
}

/// An accepted click can start an asynchronous transition. Reobserve once if
/// its first frame is unchanged; never use that absence of change to dispatch
/// another mutation through a different input channel.
func observeClickTransition<State>(
    observe: () throws -> State,
    hasChanged: (State) -> Bool
) rethrows -> State {
    let first = try observe()
    return hasChanged(first) ? first : try observe()
}

func clickCandidateMatchesRequestedPoint(
    role: String?, frame: CGRect?, requestedWindowPoint: CGPoint?
) -> Bool {
    // An element-index request may deliberately identify a container. Preserve
    // that semantic path; coordinate requests must stay at their exact point.
    guard let requestedWindowPoint else { return true }
    guard role != kAXWindowRole as String, role != kAXApplicationRole as String,
          let frame, !frame.isEmpty, !frame.isNull else { return false }
    return frame.contains(requestedWindowPoint)
}

func performFirstPointMatchedClick<Candidate>(
    _ candidates: [Candidate],
    requestedWindowPoint: CGPoint?,
    geometry: (Candidate) -> (role: String?, frame: CGRect?),
    click: (Candidate) throws -> Bool
) rethrows -> Bool {
    for candidate in candidates {
        let bounds = geometry(candidate)
        guard clickCandidateMatchesRequestedPoint(role: bounds.role, frame: bounds.frame,
                                                 requestedWindowPoint: requestedWindowPoint) else { continue }
        if try click(candidate) { return true }
    }
    return false
}

func globalPointForWindowPoint(_ point: CGPoint, windowBounds: CGRect) -> CGPoint {
    CGPoint(x: windowBounds.minX + point.x, y: windowBounds.minY + point.y)
}

struct AccessibilityActionUncertain: LocalizedError {
    let action: String
    let result: AXError

    var errorDescription: String? {
        "Accessibility action \(action) may already have executed (AX error \(result.rawValue)). Its result is uncertain and the action was not replayed. Do not repeat it. Run get_app_state to observe the current state before continuing."
    }
}

func performAccessibilityActionSequence(
    action: String,
    repeatCount: Int,
    perform: () -> AXError,
    pause: (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) }
) throws -> Bool {
    let attempts = max(repeatCount, 1)
    var accepted = false
    for index in 0..<attempts {
        try SideDiveGesture.checkLiveRequest()
        let result = perform()
        guard result == .success else {
            // A later failure cannot undo an earlier accepted action. AX
            // cannotComplete is also ambiguous on the first attempt: the app
            // may have consumed the request before its response was lost.
            if accepted || result == .cannotComplete {
                throw AccessibilityActionUncertain(action: action, result: result)
            }
            switch result {
            case .failure, .actionUnsupported, .attributeUnsupported, .noValue, .invalidUIElement, .illegalArgument:
                return false
            default:
                throw ComputerUseError.message("AXUIElementPerformAction(\(action)) failed with \(result.rawValue)")
            }
        }
        accepted = true
        if index < attempts - 1 { pause(0.05) }
    }
    return true
}

func parseClickMethod(_ rawValue: String?) throws -> ClickMethod {
    let normalized = rawValue?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() ?? ClickMethod.auto.rawValue

    guard let method = ClickMethod(rawValue: normalized) else {
        let expected = ClickMethod.allCases.map(\.rawValue).joined(separator: ", ")
        throw ComputerUseError.message(
            "Invalid click_method '\(rawValue ?? "")'. Expected one of: \(expected)"
        )
    }

    return method
}

func validateClickMethod(
    _ method: ClickMethod,
    hasElementIndex: Bool,
    environment: [String: String]
) throws {
    if method == .accessibility, !hasElementIndex {
        throw ComputerUseError.message("click_method 'accessibility' requires element_index")
    }

    if method == .global, !globalPointerFallbacksEnabled(environment: environment) {
        throw ComputerUseError.message(
            "click_method 'global' requires OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 because it may move the system pointer and change foreground focus"
        )
    }
}

func validateForegroundClick(foreground: Bool, method: ClickMethod) throws {
    guard foreground, method == .accessibility || method == .global else {
        return
    }

    throw ComputerUseError.message(
        "foreground=true sends a pointer click; use click_method auto, app_post, or sky_click"
    )
}

func validateSkyClickArguments(
    method: ClickMethod,
    mouseButton: String,
    clickCount: Int
) throws {
    guard method == .skyClick else {
        return
    }

    guard mouseButton.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == MouseButtonKind.left.rawValue else {
        throw ComputerUseError.message(
            "click_method 'sky_click' only supports mouse_button 'left'"
        )
    }

    guard (1...2).contains(clickCount) else {
        throw ComputerUseError.message(
            "click_method 'sky_click' supports click_count 1 or 2"
        )
    }
}

struct VisualCursorScreenMapping: Equatable {
    let screenStateFrame: CGRect
    let appKitFrame: CGRect
}

func currentVisualCursorScreenMappings() -> [VisualCursorScreenMapping] {
    NSScreen.screens.compactMap { screen in
        guard let screenNumber = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
            return nil
        }

        return VisualCursorScreenMapping(
            screenStateFrame: CGDisplayBounds(CGDirectDisplayID(screenNumber.uint32Value)),
            appKitFrame: screen.frame
        )
    }
}

func screenStatePointToAppKitGlobalPoint(
    fromScreenStatePoint point: CGPoint,
    screenMappings: [VisualCursorScreenMapping] = currentVisualCursorScreenMappings()
) -> CGPoint {
    guard let mapping = screenMappings.first(where: { $0.screenStateFrame.contains(point) }) else {
        return point
    }

    let localX = point.x - mapping.screenStateFrame.minX
    let localY = point.y - mapping.screenStateFrame.minY

    return CGPoint(
        x: mapping.appKitFrame.minX + localX,
        y: mapping.appKitFrame.maxY - localY
    )
}

func visualCursorAppKitPoint(
    fromScreenStatePoint point: CGPoint,
    screenMappings: [VisualCursorScreenMapping] = currentVisualCursorScreenMappings()
) -> CGPoint {
    screenStatePointToAppKitGlobalPoint(
        fromScreenStatePoint: point,
        screenMappings: screenMappings
    )
}

func inputEventPoint(
    fromScreenStatePoint point: CGPoint,
    screenMappings: [VisualCursorScreenMapping] = currentVisualCursorScreenMappings()
) -> CGPoint {
    point
}

func makeVisualCursorTarget(
    at point: CGPoint,
    targetWindowID: CGWindowID?,
    targetWindowLayer: Int?,
    screenMappings: [VisualCursorScreenMapping] = currentVisualCursorScreenMappings()
) -> VisualCursorTarget {
    VisualCursorTarget(
        point: screenStatePointToAppKitGlobalPoint(
            fromScreenStatePoint: point,
            screenMappings: screenMappings
        ),
        window: targetWindowID.map { CursorTargetWindow(windowID: $0, layer: targetWindowLayer ?? 0) }
    )
}

func makeVisualCursorTarget(
    localFrame: CGRect?,
    windowBounds: CGRect?,
    targetWindowID: CGWindowID?,
    targetWindowLayer: Int?,
    screenMappings: [VisualCursorScreenMapping] = currentVisualCursorScreenMappings()
) -> VisualCursorTarget? {
    guard let localFrame, let windowBounds else {
        return nil
    }

    let point = CGPoint(
        x: windowBounds.minX + localFrame.midX,
        y: windowBounds.minY + localFrame.midY
    )
    return makeVisualCursorTarget(
        at: point,
        targetWindowID: targetWindowID,
        targetWindowLayer: targetWindowLayer,
        screenMappings: screenMappings
    )
}

func inputFallbackDebugEnabled(environment: [String: String]) -> Bool {
    guard let rawValue = environment["OPEN_COMPUTER_USE_DEBUG_INPUT_FALLBACKS"]?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    else {
        return false
    }

    return ["1", "true", "yes", "on"].contains(rawValue)
}

func globalPointerFallbacksEnabled(environment: [String: String]) -> Bool {
    guard let rawValue = environment["OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS"]?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    else {
        return false
    }

    return ["1", "true", "yes", "on"].contains(rawValue)
}

/// How a `drag` is delivered. `drag` has no method argument; the path is decided
/// by the same process-level gate that authorizes `click_method=global`.
enum DragDeliveryPath: String, CaseIterable {
    /// `CGEvent.postToPid`: never moves the system pointer, but the events do not
    /// pass through the window server, so window-server drag sessions (window
    /// moves, text selection, Finder drag-and-drop) are not driven.
    case appPost = "app_post"
    /// `.cghidEventTap`: drives window-server drag sessions and may move the
    /// real pointer or change foreground focus.
    case global
}

func dragDeliveryPath(environment: [String: String]) -> DragDeliveryPath {
    globalPointerFallbacksEnabled(environment: environment) ? .global : .appPost
}

func dragDeliveryNote(for path: DragDeliveryPath) -> String {
    switch path {
    case .appPost:
        return "Drag delivered via app_post: mouse events were posted directly to the target process and the system pointer did not move. This path cannot drive window-server drag sessions such as window moves, text selection, or Finder drag-and-drop. If the drag had no effect, set OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 in the server process environment to use the global pointer path, which may move the real pointer and change foreground focus."
    case .global:
        return "Drag delivered via global pointer path: OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS is enabled, so the real pointer may have moved and foreground focus may have changed."
    }
}

/// Inserts the delivery note after the snapshot text and before any screenshot,
/// so `primaryText` remains the snapshot for existing consumers.
func appendingDragDeliveryNote(to result: ToolCallResult, path: DragDeliveryPath) -> ToolCallResult {
    var content = result.content
    let insertIndex = content.firstIndex { $0.dictionary["type"] as? String == "image" } ?? content.endIndex
    content.insert(.text(dragDeliveryNote(for: path)), at: insertIndex)
    return ToolCallResult(content: content, isError: result.isError, metadata: result.metadata)
}

func screenshotPixelScale(
    screenshotPixelSize: CGSize?,
    windowBounds: CGRect?
) -> CGSize {
    guard
        let screenshotPixelSize,
        let windowBounds,
        windowBounds.width > 0,
        windowBounds.height > 0,
        screenshotPixelSize.width > 0,
        screenshotPixelSize.height > 0
    else {
        return CGSize(width: 1, height: 1)
    }

    return CGSize(
        width: screenshotPixelSize.width / windowBounds.width,
        height: screenshotPixelSize.height / windowBounds.height
    )
}

func screenshotPixelToWindowPoint(
    _ point: CGPoint,
    screenshotPixelSize: CGSize?,
    windowBounds: CGRect?
) -> CGPoint {
    let scale = screenshotPixelScale(
        screenshotPixelSize: screenshotPixelSize,
        windowBounds: windowBounds
    )
    return CGPoint(
        x: point.x / scale.width,
        y: point.y / scale.height
    )
}

func coordinateActionScreenshotError(hasScreenshot: Bool, screenRecordingGranted: Bool) -> ComputerUseError? {
    if !screenRecordingGranted {
        return .permissionDenied("Screen Recording permission is required. Grant access to Memmy in System Settings.")
    }
    if !hasScreenshot {
        return .stateUnavailable("Pixel coordinates require a current app screenshot. Call get_app_state with require_screenshot=true, then use coordinates from that image.")
    }
    return nil
}

let nonSettableSetValueErrorMessage = "Cannot set a value for an element that is not settable"

func setValueAttributeIsSettable(result: AXError, settable: Bool, attribute: String) throws -> Bool {
    guard result == .success else {
        throw ComputerUseError.message("AXUIElementIsAttributeSettable(\(attribute)) failed with \(result.rawValue)")
    }

    return settable
}

func invalidSecondaryActionErrorMessage(action: String, elementIndex: Int) -> String {
    "\(action) is not a valid secondary action for \(elementIndex)"
}

func localClickActionPoints(frame: CGRect, isSyntheticText: Bool) -> [CGPoint] {
    let center = CGPoint(x: frame.midX, y: frame.midY)
    let leading = CGPoint(
        x: frame.minX + min(max(frame.width * 0.3, 20), max(frame.width - 4, 20)),
        y: frame.midY
    )

    if isSyntheticText {
        return [leading]
    }

    if abs(leading.x - center.x) < 1 {
        return [center]
    }

    return [center, leading]
}

func isLikelySyntheticSideActionCandidate(
    parentFrame: CGRect?,
    candidateFrame: CGRect?,
    hasPrimaryAction: Bool,
    labels: [String]
) -> Bool {
    let hasSideActionLabel = labels.contains { label in
        let normalized = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else {
            return false
        }

        if normalized == "完成" || normalized == "done" || normalized == "complete" || normalized == "archive" {
            return true
        }

        if normalized.count <= 24 {
            if normalized.contains("完成") {
                return true
            }

            if normalized.contains("mark") && (normalized.contains("done") || normalized.contains("complete")) {
                return true
            }
        }

        return false
    }

    guard let parentFrame, let candidateFrame else {
        return false
    }

    let trailingBandWidth = min(max(parentFrame.width * 0.22, 56), 140)
    let isTrailing = candidateFrame.midX >= parentFrame.maxX - trailingBandWidth
    let compactWidth = candidateFrame.width <= max(88, parentFrame.width * 0.18)
    let compactHeight = candidateFrame.height <= max(44, parentFrame.height * 1.2)
    let isCompact = compactWidth && compactHeight

    if hasSideActionLabel && hasPrimaryAction && isCompact {
        return true
    }

    return isTrailing && isCompact && (hasPrimaryAction || hasSideActionLabel)
}

func shouldScanDescendantsOfHitRecord(originalFrame: CGRect?, hitFrame: CGRect?) -> Bool {
    guard let originalFrame, let hitFrame else {
        return true
    }

    let originalArea = max(originalFrame.width * originalFrame.height, 1)
    let hitArea = hitFrame.width * hitFrame.height
    if hitArea > max(originalArea * 12, 20_000) {
        return false
    }

    if hitFrame.height > max(originalFrame.height * 4, 96),
       hitFrame.width > max(originalFrame.width * 2, 240)
    {
        return false
    }

    return true
}

func isLikelyContainingRowActionFrame(
    targetFrame: CGRect,
    candidateFrame: CGRect?,
    hasPrimaryAction: Bool
) -> Bool {
    let targetCenter = CGPoint(x: targetFrame.midX, y: targetFrame.midY)
    guard
        hasPrimaryAction,
        let candidateFrame,
        candidateFrame.insetBy(dx: -2, dy: -2).contains(targetCenter),
        candidateFrame.width >= targetFrame.width,
        candidateFrame.height >= targetFrame.height,
        candidateFrame.height <= max(targetFrame.height + 32, targetFrame.height * 2)
    else {
        return false
    }

    return true
}

func canUseActivationOnlyClickFallback(role: String?) -> Bool {
    guard let role else {
        return false
    }

    return role == kAXWindowRole as String
}

/// A hit test at an element's point may reach something drawn over it, such
/// as a floating bar over a list. Only the element, its contents or one of its
/// containers stands for it there.
func hitElement(_ hit: AXUIElement, standsFor element: AXUIElement) -> Bool {
    CFEqual(hit, element) || AXWindowIdentity.contains(hit, in: element) || AXWindowIdentity.contains(element, in: hit)
}

let unchangedTypeTextObservation = "The window and the accessibility tree have not changed yet. Some apps redraw a background window late, so the text may already be there: call get_app_state again and check before typing anything again. If it is still missing, the focus may not be the intended text position (a slide placeholder takes text after click_count 2), or the focus may drop keystrokes, as a PowerPoint slide in the background does; type_text with paste: true enters text there."

func isElectronScopedWebRowClickOptimizationTarget(appName: String, bundleIdentifier: String?) -> Bool {
    let normalizedBundleIdentifier = bundleIdentifier?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    let normalizedName = appName
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()

    if let normalizedBundleIdentifier,
       normalizedBundleIdentifier.hasPrefix("com.electron.")
            || normalizedBundleIdentifier.contains(".electron.")
            || normalizedBundleIdentifier.contains("lark")
            || normalizedBundleIdentifier.contains("feishu")
    {
        return true
    }

    return normalizedName == "lark" || normalizedName == "feishu" || normalizedName == "飞书"
}

func shouldPreferContainingWebRowAXClickCandidate(
    role: String?,
    isSyntheticText: Bool,
    hasWebAreaAncestor: Bool,
    appName: String,
    bundleIdentifier: String?
) -> Bool {
    guard hasWebAreaAncestor,
          isElectronScopedWebRowClickOptimizationTarget(
            appName: appName,
            bundleIdentifier: bundleIdentifier
          )
    else {
        return false
    }

    guard let role else {
        return isSyntheticText
    }

    return role == kAXStaticTextRole as String || role == kAXGroupRole as String || isSyntheticText
}

public final class ComputerUseService {
    private var liveEditor = SideDiveEditor()
    private var liveSelection: SideDiveFileSelection?
    func discardFileSelection() { liveSelection = nil }
    // Aliases identify the last observed window without retaining evicted AX
    // objects or PNGs outside the bounded per-window snapshot store.
    private var snapshotsByApp: [String: (app: RunningAppDescriptor, targetWindowID: CGWindowID?)] = [:]
    private var snapshotsByWindow = WindowSnapshotStore<AppSnapshot>()
    private var confirmedCoordinateRetry: (observationID: String, intent: CoordinateObservationIntent)?
    typealias SnapshotLoader = (RunningAppDescriptor, CGWindowID?, SnapshotTextLimit, AccessibilityTreeLimits, SnapshotRecoveryPolicy, Bool) throws -> AppSnapshot
    private let lockScreenState: () -> LockScreenState
    private let appResolver: (String) throws -> RunningAppDescriptor
    private let snapshotLoader: (RunningAppDescriptor, CGWindowID?, SnapshotTextLimit,
                                 AccessibilityTreeLimits, SnapshotRecoveryPolicy, Bool, SideDiveReveal.Preview?) throws -> AppSnapshot
    private let fixtureCommandPoster: (FixtureCommand) throws -> Void
    private let appIsRunning: (RunningAppDescriptor) -> Bool
    private let sameRunningInstance: (RunningAppDescriptor) -> Bool

    public init(lockScreenState: @escaping () -> LockScreenState = LockScreenState.current) {
        self.lockScreenState = lockScreenState
        self.appResolver = AppDiscovery.resolve
        self.snapshotLoader = { app, windowID, textLimit, treeLimits, recoveryPolicy, requireScreenshot, preview in
            try SnapshotBuilder.build(for: app, windowID: windowID, textLimit: textLimit, treeLimits: treeLimits,
                                      recoveryPolicy: recoveryPolicy, requireScreenshot: requireScreenshot, preview: preview)
        }
        self.fixtureCommandPoster = FixtureBridge.post
        self.appIsRunning = { !$0.runningApplication.isTerminated }
        self.sameRunningInstance = { app in
            guard let live = NSRunningApplication(processIdentifier: app.pid) else { return false }
            return !live.isTerminated && live.isEqual(app.runningApplication)
                && live.bundleIdentifier == app.bundleIdentifier
                && live.executableURL == app.runningApplication.executableURL
        }
    }

    // Exercise the actual service dispatch boundary without opening apps or
    // posting fixture commands to another process in source regression tests.
    init(lockScreenState: @escaping () -> LockScreenState,
         appResolver: @escaping (String) throws -> RunningAppDescriptor,
         snapshotLoader: @escaping SnapshotLoader,
         appIsRunning: @escaping (RunningAppDescriptor) -> Bool,
         fixtureCommandPoster: @escaping (FixtureCommand) throws -> Void) {
        self.lockScreenState = lockScreenState
        self.appResolver = appResolver
        self.snapshotLoader = { app, windowID, textLimit, treeLimits, recoveryPolicy, requireScreenshot, _ in
            try snapshotLoader(app, windowID, textLimit, treeLimits, recoveryPolicy, requireScreenshot)
        }
        self.fixtureCommandPoster = fixtureCommandPoster
        self.appIsRunning = appIsRunning
        self.sameRunningInstance = appIsRunning
    }

    public func listApps() -> ToolCallResult {
        ToolCallResult.text(
            AppDiscovery.listCatalog()
                .map(\.renderedLine)
                .joined(separator: "\n")
        )
    }

    public func getAppState(
        app query: String,
        windowID: CGWindowID? = nil,
        textLimit: SnapshotTextLimit = .defaults,
        treeLimits: AccessibilityTreeLimits = .defaults,
        requireScreenshot: Bool = false
    ) throws -> ToolCallResult {
        let snapshot = try refreshSnapshot(for: query, windowID: windowID, textLimit: textLimit, treeLimits: treeLimits,
                                           requireScreenshot: requireScreenshot)
        if requireScreenshot && snapshot.screenshotPNGData == nil {
            throw ComputerUseError.stateUnavailable("The app screenshot is unavailable for this target.")
        }
        return snapshotResult(for: snapshot, style: .fullState)
    }

    // A ready sequence uses the continuously captured window. A press can
    // acknowledge delivery immediately without manufacturing a post-action
    // observation. Every next button still has to pass native hit testing.
    private var liveButtonObservation: (id: String, source: String, pid: pid_t, window: CGWindowID, presence: SideDiveGesture.UserPresence)?

    private func pressVisibleButton(
        in query: String, windowID: CGWindowID, observationID: String, index: String
    ) throws -> ToolCallResult? {
        let prior = liveButtonObservation
        liveButtonObservation = nil
        let continuing = observationID.hasPrefix("button-")
        if continuing && (prior?.id != observationID || prior?.window != windowID) {
            throw SideDiveInputWithheld("The window observation expired. Observe it again.")
        }
        let original = continuing ? prior?.source : observationID
        func unavailable() throws -> ToolCallResult? {
            if continuing {
                throw SideDiveInputWithheld("The next button could not be verified in the current window. Observe it again.")
            }
            return nil
        }
        guard let binding = snapshotsByApp[query.lowercased()], binding.targetWindowID == windowID,
              let snapshot = snapshotsByWindow.snapshot(pid: binding.app.pid, windowID: windowID),
              snapshot.mode == .accessibility, snapshot.liveSheet == nil,
              let original, snapshot.observationID == original,
              !continuing || prior?.pid == binding.app.pid,
              let bounds = snapshot.windowBounds, let number = Int(index),
              let record = snapshot.elements[number], let element = record.element,
              let role = record.role, role == "AXButton" || role == "AXRadioButton",
              let label = record.controlLabel, !label.isEmpty, !record.controlDisabled,
              record.webAreaDepth == nil, !record.isSyntheticText, record.rawActions.contains(kAXPressAction as String),
              let rect = record.localFrame, !rect.isEmpty, !rect.isInfinite,
              CGRect(origin: .zero, size: bounds.size).contains(rect) else { return try unavailable() }
        let local = CGPoint(x: rect.midX, y: rect.midY)
        let point = try windowPointToGlobalPoint(snapshot: snapshot, point: local)
        let pid = snapshot.app.pid
        func matches() throws -> Bool {
            var enabled: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &enabled) == .success,
                  enabled as? Bool == true,
                  stringValue(of: element, attribute: kAXRoleAttribute) == role,
                  localFrame(of: element, windowBounds: bounds) == rect,
                  [kAXTitleAttribute, kAXDescriptionAttribute].contains(where: {
                      stringValue(of: element, attribute: $0) == label
                  }),
                  let hit = try hitTestElement(at: local, in: snapshot), let touched = hit.element,
                  CFEqual(touched, element) || AXWindowIdentity.contains(touched, in: element),
                  copyActions(for: element)?.contains(kAXPressAction as String) == true else { return false }
            return true
        }
        try SideDiveGesture.checkLiveRequest()
        guard try matches() else { return try unavailable() }
        // PID posts reset the idle timer. Continue monitoring the same physical
        // event counters across button pairs, including the gap between them.
        var presence = (continuing ? prior?.presence : nil) ?? SideDiveGesture.UserPresence()
        _ = try SideDiveReveal.reveal(snapshot, presence: &presence)
        var checked = false
        try SideDiveGesture.click(at: point, windowLocation: local, button: .left,
            windowID: windowID, flags: [], durationMS: 30, check: {
                try self.checkPointerMotion(snapshot, id: windowID, bounds: bounds, presence: &presence, from: point)
                if !checked {
                    guard try matches() else { throw SideDiveInputWithheld("The button changed before dispatch.") }
                    checked = true
                }
            }, post: { $0.postToPid(pid) })
        // Observe only the current window identity and bounds after release.
        // A one-use window token is never entered in the full AX snapshot
        // store, so it cannot authorize an edit, keyboard event or pixel input.
        let now = onScreenWindowCaptureCandidates(pid: pid)
        guard SideDiveGesture.matchesWindow(id: windowID, bounds: bounds,
            focused: SnapshotBuilder.focusedWindowID(for: snapshot.app), windows: now, live: true) else {
            return ToolCallResult(content: [.text("Button press dispatched; the window changed.")])
                .sideDiveDispatch("app_post_pointer")
        }
        let token = "button-" + UUID().uuidString
        liveButtonObservation = (token, original, pid, windowID, presence)
        let frame = [bounds.minX, bounds.minY, bounds.width, bounds.height]
        return ToolCallResult(
            content: [.text("Window ID=\(windowID) frame=\(frame). Recheck the next button before pressing it.")],
            metadata: ["memmyComputerUse": ["pid": Int(pid), "targetWindowID": Int(windowID),
                "windowFrame": frame, "observationID": token,
                "liveButtonObservation": observationID] as [String: Any]]
        ).sideDiveDispatch("app_post_pointer")
    }

    public func click(
        app query: String,
        windowID: CGWindowID? = nil,
        observationID: String? = nil,
        elementIndex: String?,
        x: Double?,
        y: Double?,
        clickCount: Int,
        mouseButton: String,
        clickMethod requestedMethod: ClickMethod = .auto,
        foreground: Bool = false,
        modifierFlags: CGEventFlags = [],
        durationMS: Int = 0,
        probeSelection: Bool = false
    ) throws -> ToolCallResult {
        liveSelection = nil
        let durationMS = try SideDiveGesture.duration(durationMS)
        // A live screenshot point already refers to one observed window. A
        // semantic hit test or a temporary focus change can select something else.
        let livePoint = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1"
            && elementIndex == nil && x != nil && y != nil && !foreground
        var probe: SideDiveFileSelection?
        let pointerMethod = livePoint && requestedMethod == .auto ? ClickMethod.appPost : requestedMethod
        var clickMethod = try SideDiveGesture.pointerMethod(pointerMethod, count: clickCount, foreground: foreground,
                                                           flags: modifierFlags, durationMS: durationMS)
        try validateClickMethod(
            clickMethod,
            hasElementIndex: elementIndex != nil,
            environment: ProcessInfo.processInfo.environment
        )
        try validateSkyClickArguments(
            method: clickMethod,
            mouseButton: mouseButton,
            clickCount: clickCount
        )
        try validateForegroundClick(foreground: foreground, method: clickMethod)

        if ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
           !foreground, requestedMethod == .auto, mouseButton == "left", clickCount == 1,
           modifierFlags.isEmpty, durationMS == 0, x == nil, y == nil,
           let elementIndex, let windowID, let observationID,
           let result = try pressVisibleButton(in: query, windowID: windowID, observationID: observationID, index: elementIndex) {
            return result
        }
        let coordinateIntent: CoordinateObservationIntent? = elementIndex == nil ? x.flatMap { x in y.map { .click(CGPoint(x: x, y: $0)) } } : nil
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: elementIndex.map(ActionObservationIntent.element)
                ?? coordinateIntent.map(ActionObservationIntent.coordinate) ?? .window)
        var foregroundHandBack: ForegroundClickHandBack?
        let frontmost = FrontmostAppLease.capture()
        defer {
            // A foreground session decides the hand-back itself; after it has
            // returned the foreground, this still catches a later steal.
            if !foreground || foregroundHandBack == .returned { frontmost.restoreIfStolen(by: snapshot.app.pid) }
        }
        let button = MouseButtonKind(rawValue: mouseButton.lowercased()) ?? .left
        if snapshot.mode == .fixture {
            guard clickMethod == .auto, !foreground else {
                throw ComputerUseError.message(
                    "click_method '\(clickMethod.rawValue)'\(foreground ? " with foreground=true" : "") is not supported for fixture apps"
                )
            }

            let cursorTarget: VisualCursorTarget?
            if let elementIndex {
                let record = try lookupElement(snapshot: snapshot, index: elementIndex)
                guard let identifier = record.identifier else {
                    throw ComputerUseError.invalidArguments("fixture click requires an identifier-backed element")
                }
                cursorTarget = visualCursorTarget(for: record, snapshot: snapshot)
                moveVisualCursor(to: cursorTarget)
                try fixtureCommandPoster(FixtureCommand(kind: "click", identifier: identifier))
            } else if let x, let y {
                let identifier = try fixtureIdentifier(at: CGPoint(x: x, y: y), snapshot: snapshot)
                cursorTarget = fixtureVisualCursorTarget(identifier: identifier, snapshot: snapshot)
                moveVisualCursor(to: cursorTarget)
                try fixtureCommandPoster(FixtureCommand(kind: "click", identifier: identifier, x: x, y: y))
            } else {
                throw ComputerUseError.invalidArguments("click requires either element_index or x/y")
            }

            Thread.sleep(forTimeInterval: 0.15)
            pulseVisualCursor(at: cursorTarget, clickCount: clickCount, mouseButton: button)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "fixture")
        }

        try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
        if let sheet = snapshot.liveSheet {
            // A sheet can be hosted by a different CG window from its document.
            // Never fall through to a pointer post addressed to the document.
            guard !foreground, requestedMethod == .auto, mouseButton == "left", clickCount == 1,
                  modifierFlags.isEmpty, durationMS == 0 else {
                throw SideDiveInputWithheld("Use a single press on an active sheet control.")
            }
            let record: ElementRecord
            if let elementIndex {
                record = try lookupElement(snapshot: snapshot, index: elementIndex)
            } else if let x, let y, let hit = try hitTestElement(at: screenshotPixelToWindowPoint(
                        CGPoint(x: x, y: y), screenshotPixelSize: screenshotPixelSize(snapshot: snapshot),
                        windowBounds: snapshot.windowBounds), in: snapshot) {
                record = hit
            } else { throw SideDiveInputWithheld("No control was found on the current sheet.") }
            guard let element = record.element, !record.controlDisabled,
                  record.rawActions.contains(kAXPressAction as String),
                  copyActions(for: element)?.contains(kAXPressAction as String) == true else {
                throw SideDiveInputWithheld("Choose a pressable control on the active sheet.")
            }
            try sheet.require(element, in: snapshot)
            try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
            try SideDiveGesture.checkLiveRequest()
            let result = SideDiveDispatchClock.accessibility {
                AXUIElementPerformAction(element, kAXPressAction as CFString)
            }
            guard result == .success else {
                throw AccessibilityActionUncertain(action: kAXPressAction, result: result)
            }
            Thread.sleep(forTimeInterval: clickSettleDelay)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "accessibility_action", pressedSheet: sheet)
        }
        if let elementIndex {
            let record = try lookupElement(snapshot: snapshot, index: elementIndex, allowMenu: true)
            let barPress = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1"
                && SideDiveMenu.unframedBar(record) != nil
            if record.visibleMenuCommand != nil || barPress {
                guard !foreground, requestedMethod == .auto, mouseButton == "left", clickCount == 1,
                      modifierFlags.isEmpty, durationMS == 0, x == nil, y == nil,
                      windowID != nil, observationID != nil, let window = snapshot.targetWindowElement else {
                    throw SideDiveInputWithheld("A visible menu command requires a single observed press.")
                }
                let pid = snapshot.app.pid
                let app = AXUIElementCreateApplication(pid)
                let element: AXUIElement
                if let command = record.visibleMenuCommand {
                    let current = SideDiveMenu.commands(app: app, window: window, pid: pid, target: command)
                    try SideDiveMenu.validate(command, current: current)
                    element = command.element
                } else {
                    element = try SideDiveMenu.barTarget(record, app: app, window: window, pid: pid)
                }
                try requirePIDInputTarget(snapshot)
                try InputSimulation.stopIfUserIsOperatingTarget(pid: pid)
                try SideDiveGesture.checkLiveRequest()
                // A menu is not part of the client screenshot. Never substitute
                // a coordinate click or a key if this command disappears.
                let result = SideDiveDispatchClock.accessibility {
                    AXUIElementPerformAction(element, kAXPressAction as CFString)
                }
                guard result == .success else {
                    throw AccessibilityActionUncertain(action: kAXPressAction, result: result)
                }
                Thread.sleep(forTimeInterval: clickSettleDelay)
                return try resultAfterDelivery(for: query, snapshot: snapshot, method: "accessibility_action")
            }
            guard let windowPoint = clickPoint(for: record, snapshot: snapshot) else {
                throw ComputerUseError.stateUnavailable("element \(elementIndex) has no clickable frame")
            }
            clickMethod = SideDiveGesture.indexedMethod(clickMethod, actions: record.rawActions,
                button: button, live: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
                foreground: foreground)
            if probeSelection, ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
               requestedMethod == .auto, clickMethod == .appPost, !foreground, mouseButton == "left",
               clickCount == 1, x == nil, y == nil, modifierFlags.isEmpty, durationMS == 0,
               let windowID, let observationID, sameRunningInstance(snapshot.app) {
                let prior = snapshotsByWindow.snapshot(pid: snapshot.app.pid, windowID: windowID)
                probe = SideDiveFileSelection.begin(prior, checked: snapshot, record: record,
                                                   source: observationID, from: elementIndex)
            }
            let targetPoint = try windowPointToGlobalPoint(snapshot: snapshot, point: windowPoint)
            let cursorTarget = makeVisualCursorTarget(
                at: targetPoint,
                targetWindowID: snapshot.targetWindowID,
                targetWindowLayer: snapshot.targetWindowLayer
            )

            moveVisualCursor(to: cursorTarget)

            do {
                switch clickMethod {
                case _ where foreground:
                    try requireUncoveredPointerTarget(record, elementIndex: elementIndex, at: windowPoint, in: snapshot)
                    foregroundHandBack = try performForegroundClick(
                        method: clickMethod,
                        at: targetPoint,
                        windowPoint: windowPoint,
                        button: button,
                        clickCount: clickCount,
                        targetDescription: "element_index=\(elementIndex)",
                        snapshot: snapshot
                    )
                case .auto:
                    if !(try performAXClickSequence(
                        on: record,
                        snapshot: snapshot,
                        button: button,
                        clickCount: clickCount,
                        includeNearbyHitTesting: true,
                        allowActivationFallback: false
                    )) {
                        try requireUncoveredPointerTarget(record, elementIndex: elementIndex, at: windowPoint, in: snapshot)
                        try performNonAXClickFallback(
                            at: targetPoint,
                            button: button,
                            clickCount: clickCount,
                            targetDescription: "element_index=\(elementIndex)",
                            snapshot: snapshot
                        )
                    }
                case .accessibility:
                    guard try performAXClickSequence(
                        on: record,
                        snapshot: snapshot,
                        button: button,
                        clickCount: clickCount,
                        includeNearbyHitTesting: true,
                        allowActivationFallback: false
                    ) else {
                        throw ComputerUseError.message(
                            "click_method 'accessibility' could not click element_index=\(elementIndex)"
                        )
                    }
                case .appPost, .skyClick, .global:
                    try requireUncoveredPointerTarget(record, elementIndex: elementIndex, at: windowPoint, in: snapshot)
                    try performExplicitMouseClick(
                        method: clickMethod,
                        at: targetPoint,
                        windowPoint: windowPoint,
                        button: button,
                        clickCount: clickCount,
                        targetDescription: "element_index=\(elementIndex)",
                        snapshot: snapshot,
                        modifierFlags: modifierFlags, durationMS: durationMS
                    )
                }
            } catch let error as InputSimulation.UserInputYield {
                settleVisualCursor(at: cursorTarget)
                // Auto may have attempted an AX action before reaching the
                // guarded pointer fallback. Never call the whole tool unsent.
                throw foreground ? error : InputSimulation.UserInputYield(dispatched: error.dispatched || clickMethod == .auto)
            } catch {
                settleVisualCursor(at: cursorTarget)
                throw error
            }

            pulseVisualCursor(at: cursorTarget, clickCount: clickCount, mouseButton: button)
        } else if let x, let y {
            if let error = coordinateActionScreenshotError(
                hasScreenshot: snapshot.screenshotPNGData != nil,
                screenRecordingGranted: PermissionDiagnostics.current().screenCaptureGranted
            ) {
                throw error
            }
            let screenshotPoint = CGPoint(x: x, y: y)
            let point = screenshotPixelToWindowPointInSnapshot(snapshot: snapshot, point: screenshotPoint)
            let targetPoint = try windowPointToGlobalPoint(snapshot: snapshot, point: point)
            let cursorTarget = makeVisualCursorTarget(
                at: targetPoint,
                targetWindowID: snapshot.targetWindowID,
                targetWindowLayer: snapshot.targetWindowLayer
            )

            moveVisualCursor(to: cursorTarget)

            do {
                switch clickMethod {
                case _ where foreground:
                    foregroundHandBack = try performForegroundClick(
                        method: clickMethod,
                        at: targetPoint,
                        windowPoint: point,
                        button: button,
                        clickCount: clickCount,
                        targetDescription: "x=\(Int(screenshotPoint.x)) y=\(Int(screenshotPoint.y))",
                        snapshot: snapshot
                    )
                case .auto:
                    let candidates = try clickCandidates(at: point, in: snapshot)
                    let handled = try performFirstPointMatchedClick(candidates,
                        requestedWindowPoint: point, geometry: { ($0.role, $0.localFrame) }, click: { record in
                        try performAXClickSequence(
                            on: record,
                            snapshot: snapshot,
                            button: button,
                            clickCount: clickCount,
                            includeNearbyHitTesting: false,
                            allowActivationFallback: false,
                            requestedWindowPoint: point
                        )
                    })

                    if !handled {
                        try performNonAXClickFallback(
                            at: targetPoint,
                            button: button,
                            clickCount: clickCount,
                            targetDescription: "x=\(Int(screenshotPoint.x)) y=\(Int(screenshotPoint.y))",
                            snapshot: snapshot
                        )
                    }
                case .accessibility:
                    throw ComputerUseError.message("click_method 'accessibility' requires element_index")
                case .appPost, .skyClick, .global:
                    try performExplicitMouseClick(
                        method: clickMethod,
                        at: targetPoint,
                        windowPoint: point,
                        button: button,
                        clickCount: clickCount,
                        targetDescription: "x=\(Int(screenshotPoint.x)) y=\(Int(screenshotPoint.y))",
                        snapshot: snapshot,
                        modifierFlags: modifierFlags, durationMS: durationMS
                    )
                }
            } catch let error as InputSimulation.UserInputYield {
                settleVisualCursor(at: cursorTarget)
                throw foreground ? error : InputSimulation.UserInputYield(dispatched: error.dispatched || clickMethod == .auto)
            } catch {
                settleVisualCursor(at: cursorTarget)
                throw error
            }

            pulseVisualCursor(at: cursorTarget, clickCount: clickCount, mouseButton: button)
        } else {
            throw ComputerUseError.invalidArguments("click requires either element_index or x/y")
        }

        if !sideDiveSession {
            let before = clickSurfaceFingerprint(snapshot)
            var observed = try observeClickTransition(
                observe: { try captureSettledClickSnapshot(for: query, snapshot: snapshot, clickMethod: clickMethod) },
                hasChanged: { clickSurfaceChanged(before, clickSurfaceFingerprint($0)) }
            )
            let after = clickSurfaceFingerprint(observed)
            let surfaceChanged = clickSurfaceChanged(before, after)
            let onlyScreenshotChanged = surfaceChanged && before.windowID == after.windowID
                && before.windowTitle == after.windowTitle && before.tree == after.tree
            let knownWindowIDs = Set(snapshot.availableWindows.map(\.windowID))
            if let note = clickObservationNote(
                surfaceChanged: surfaceChanged,
                onlyScreenshotChanged: onlyScreenshotChanged,
                foreground: foregroundHandBack,
                openedWindowIDs: knownWindowIDs.isEmpty ? [] : observed.availableWindows.map(\.windowID)
                    .filter { !knownWindowIDs.contains($0) && $0 != observed.targetWindowID }
            ) {
                observed = observed.withObservationNote(note)
            }
            return snapshotResult(for: observed, style: .actionResult)
        }
        let deliveryMethod: String? = switch clickMethod {
        case _ where foreground: "foreground_pointer"
        case .auto: nil
        case .appPost: "app_post_pointer"
        case .skyClick: "sky_click"
        case .accessibility: "accessibility_action"
        case .global: "global_pointer"
        }
        let before = clickSurfaceFingerprint(snapshot)
        var observed = try SideDiveGesture.observeAfterDispatch(deliveryMethod) {
            // The live stream continues through dispatch and readback.
                return try refreshAfterAction(for: query, snapshot: snapshot,
                                              recoveryPolicy: clickActionSnapshotRecoveryPolicy(for: clickMethod))
        }
        let after = clickSurfaceFingerprint(observed)
        let surfaceChanged = clickSurfaceChanged(before, after)
        let onlyScreenshotChanged = surfaceChanged && before.windowID == after.windowID
            && before.windowTitle == after.windowTitle && before.tree == after.tree
        let knownWindowIDs = Set(snapshot.availableWindows.map(\.windowID))
        if let note = clickObservationNote(
            surfaceChanged: surfaceChanged,
            onlyScreenshotChanged: onlyScreenshotChanged,
            foreground: foregroundHandBack,
            openedWindowIDs: knownWindowIDs.isEmpty ? [] : observed.availableWindows.map(\.windowID)
                .filter { !knownWindowIDs.contains($0) && $0 != observed.targetWindowID }
        ) {
            observed = observed.withObservationNote(note)
        }
        let result = snapshotResult(for: observed, style: .actionResult).sideDiveDispatch(deliveryMethod)
        guard var probe, deliveryMethod == "app_post_pointer", sameRunningInstance(snapshot.app),
              let proof = probe.observe(observed), var metadata = result.metadata,
              var native = metadata["memmyComputerUse"] as? [String: Any] else { return result }
        liveSelection = probe
        native["liveSelection"] = proof
        metadata["memmyComputerUse"] = native
        return ToolCallResult(content: result.content, isError: result.isError, metadata: metadata)
    }

    private func captureSettledClickSnapshot(for query: String, snapshot: AppSnapshot, clickMethod: ClickMethod) throws -> AppSnapshot {
        Thread.sleep(forTimeInterval: clickSettleDelay)
        return try refreshAfterAction(for: query, snapshot: snapshot,
                                      recoveryPolicy: clickActionSnapshotRecoveryPolicy(for: clickMethod))
    }

    private func refreshAfterAction(for query: String, snapshot: AppSnapshot,
                                    recoveryPolicy: SnapshotRecoveryPolicy = .readOnly) throws -> AppSnapshot {
        do {
            return try refreshSnapshot(for: query, windowID: snapshot.targetWindowID, expectedApp: snapshot.app,
                                       recoveryPolicy: recoveryPolicy)
        } catch var error as TargetWindowUnavailable {
            error.closedAfterAction = true
            throw error
        }
    }

    private func resultAfterDelivery(for query: String, snapshot: AppSnapshot, method: String,
                                     pressedSheet: SideDiveSheet? = nil) throws -> ToolCallResult {
        if !sideDiveSession {
            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }
        let observed = try SideDiveGesture.observeAfterDispatch(method) {
            try refreshAfterAction(for: query, snapshot: snapshot)
        }
        let result = snapshotResult(for: observed, style: .actionResult).sideDiveDispatch(method)
        guard let pressedSheet, method == "accessibility_action", !result.isError,
              ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
              sameRunningInstance(snapshot.app),
              let closed = pressedSheet.dismissedAfterPress(in: snapshot, observed: observed),
              sameRunningInstance(snapshot.app),
              var metadata = result.metadata, var native = metadata["memmyComputerUse"] as? [String: Any]
        else { return result }
        // This success hint is consumed only by the live worker's focus guard.
        native["liveDismissedSheet"] = Int(closed)
        metadata["memmyComputerUse"] = native
        return ToolCallResult(content: result.content, isError: result.isError, metadata: metadata)
    }

    public func performSecondaryAction(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, elementIndex: String, action: String) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: .element(elementIndex))
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)

        if snapshot.mode == .fixture {
            guard action.caseInsensitiveCompare("Raise") == .orderedSame else {
                throw ComputerUseError.message(invalidSecondaryActionMessage(action: action, record: record))
            }

            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }

        guard let rawAction = matchingAction(requested: action, record: record) else {
            throw ComputerUseError.message(invalidSecondaryActionMessage(action: action, record: record))
        }

        guard let element = record.element else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) has no backing accessibility object")
        }

        try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
        let result = SideDiveDispatchClock.accessibility { AXUIElementPerformAction(element, rawAction as CFString) }
        guard result == .success else {
            if !sideDiveSession { throw ComputerUseError.message("AXUIElementPerformAction failed with \(result.rawValue)") }
            throw AccessibilityActionUncertain(action: rawAction, result: result)
        }

        Thread.sleep(forTimeInterval: 0.15)
        return try resultAfterDelivery(for: query, snapshot: snapshot, method: "accessibility_action")
    }

    public func scroll(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, direction: String, elementIndex: String?, x: Double?, y: Double?, pages: Double) throws -> ToolCallResult {
        let normalized = direction.lowercased()
        guard ["up", "down", "left", "right"].contains(normalized) else {
            throw ComputerUseError.message("Invalid scroll direction: \(direction)")
        }
        guard pages.isFinite, pages > 0 else {
            throw ComputerUseError.message("pages must be > 0")
        }

        guard x == nil && y == nil || (x != nil && y != nil) else {
            throw ComputerUseError.invalidArguments("scroll requires both x and y")
        }
        guard elementIndex != nil || x != nil else {
            throw ComputerUseError.invalidArguments("scroll requires either element_index or x/y")
        }
        guard elementIndex == nil || (x == nil && y == nil) else {
            throw ComputerUseError.invalidArguments("scroll accepts either element_index or x/y, not both")
        }
        let coordinateIntent: CoordinateObservationIntent? = elementIndex == nil ? x.flatMap { x in y.map { .click(CGPoint(x: x, y: $0)) } } : nil
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: elementIndex.map(ActionObservationIntent.element)
                ?? coordinateIntent.map(ActionObservationIntent.coordinate) ?? .window)
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }

        if snapshot.mode != .fixture {
            try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
        }

        if elementIndex == nil, let x, let y {
            guard x.isFinite, y.isFinite, x >= 0, y >= 0,
                  let screenshotSize = screenshotPixelSize(snapshot: snapshot),
                  x < screenshotSize.width, y < screenshotSize.height else {
                throw ComputerUseError.stateUnavailable("scroll coordinates are outside the current app screenshot")
            }
            guard snapshot.mode != .fixture else {
                throw ComputerUseError.invalidArguments("fixture scroll requires element_index")
            }
            let point = try screenshotToGlobalPoint(snapshot: snapshot, x: x, y: y)
            // PiP coordinate scrolling must remain targeted even if a diagnostic global fallback is enabled.
            try requirePIDInputTarget(snapshot)
            try InputSimulation.scrollTargeted(at: inputEventPoint(fromScreenStatePoint: point),
                                               direction: normalized, pages: pages, pid: snapshot.app.pid)
            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }

        let index = elementIndex!
        let record = try lookupElement(snapshot: snapshot, index: index)

        if snapshot.mode == .fixture {
            guard let identifier = record.identifier else {
                throw ComputerUseError.invalidArguments("fixture scroll requires an identifier-backed element")
            }
            try fixtureCommandPoster(FixtureCommand(kind: "scroll", identifier: identifier, direction: normalized, pages: pages))
            Thread.sleep(forTimeInterval: 0.15)
            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }

        if let repeatCount = integralScrollPageCount(pages),
           let rawAction = record.rawActions.first(where: { $0.caseInsensitiveCompare("AXScroll\(normalized.capitalized)ByPage") == .orderedSame }),
           let element = record.element {
            for _ in 0..<repeatCount {
                _ = AXUIElementPerformAction(element, rawAction as CFString)
                Thread.sleep(forTimeInterval: 0.05)
            }
        } else if let point = try globalPoint(for: record, snapshot: snapshot) {
            try performScrollEvent(
                at: point,
                direction: normalized,
                pages: pages,
                targetDescription: "element_index=\(index)",
                snapshot: snapshot
            )
        } else {
            throw ComputerUseError.stateUnavailable("element \(index) has no scrollable frame")
        }

        return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
    }

    public func drag(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, fromX: Double, fromY: Double, toX: Double, toY: Double) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: .coordinate(.drag(CGPoint(x: fromX, y: fromY), CGPoint(x: toX, y: toY))))
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }
        if snapshot.mode == .fixture {
            try fixtureCommandPoster(FixtureCommand(kind: "drag", identifier: "fixture-drag-pad", x: fromX, y: fromY, toX: toX, toY: toY))
            Thread.sleep(forTimeInterval: 0.15)
            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }

        if let error = coordinateActionScreenshotError(
            hasScreenshot: snapshot.screenshotPNGData != nil,
            screenRecordingGranted: PermissionDiagnostics.current().screenCaptureGranted
        ) {
            throw error
        }

        let start = try screenshotToGlobalPoint(snapshot: snapshot, x: fromX, y: fromY)
        let end = try screenshotToGlobalPoint(snapshot: snapshot, x: toX, y: toY)
        let path = try performDragEvent(
            from: start,
            to: end,
            targetDescription: "from=(\(Int(fromX)), \(Int(fromY))) to=(\(Int(toX)), \(Int(toY)))",
            snapshot: snapshot
        )
        return appendingDragDeliveryNote(
            to: snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult),
            path: path
        )
    }

    public func typeText(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, text: String,
                         paste: Bool = false) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: .focusedInput)
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }
        if snapshot.mode == .fixture {
            try fixtureCommandPoster(FixtureCommand(kind: "type_text", identifier: "fixture-input", value: text))
            Thread.sleep(forTimeInterval: 0.15)
            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }

        try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
        let before = clickSurfaceFingerprint(snapshot)
        let observeTyping = { () throws -> AppSnapshot in
            let first = try self.refreshAfterAction(for: query, snapshot: snapshot)
            guard !clickSurfaceChanged(before, clickSurfaceFingerprint(first)) else { return first }
            Thread.sleep(forTimeInterval: clickSettleDelay)
            return try self.refreshAfterAction(for: query, snapshot: snapshot)
        }
        if !paste, try typeTextBySettingFocusedValueIfAvailable(text, in: snapshot) {
            Thread.sleep(forTimeInterval: 0.1)
            return snapshotResult(for: try observeTyping(), style: .actionResult)
        }

        try requirePIDInputTarget(snapshot)
        if paste {
            try InputSimulation.pasteText(text, pid: snapshot.app.pid, windowID: snapshot.targetWindowID)
        } else {
            try InputSimulation.typeText(text, pid: snapshot.app.pid, windowID: snapshot.targetWindowID)
        }
        let observed = try observeTyping()
        return snapshotResult(for: clickSurfaceChanged(before, clickSurfaceFingerprint(observed))
            ? observed : observed.withObservationNote(unchangedTypeTextObservation), style: .actionResult)
    }

    public func pressKey(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, key: String) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: .focusedInput)
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }
        if snapshot.mode == .fixture {
            try fixtureCommandPoster(FixtureCommand(kind: "press_key", identifier: "fixture-key-capture", value: key))
            Thread.sleep(forTimeInterval: 0.15)
            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }

        try requirePIDInputTarget(snapshot)
        try InputSimulation.pressKey(key, pid: snapshot.app.pid, windowID: snapshot.targetWindowID)
        return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
    }

    public func setValue(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, elementIndex: String, value: String) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: .element(elementIndex))
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)

        if snapshot.mode == .fixture {
            guard let identifier = record.identifier else {
                throw ComputerUseError.invalidArguments("fixture set_value requires a known element identifier")
            }

            let cursorTarget = visualCursorTarget(for: record, snapshot: snapshot)
            moveVisualCursor(to: cursorTarget)
            try fixtureCommandPoster(FixtureCommand(kind: "set_value", identifier: identifier, value: value))
            Thread.sleep(forTimeInterval: 0.15)
            settleVisualCursor(at: cursorTarget)
            return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
        }

        guard let element = record.element else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) has no backing accessibility object")
        }

        guard try isSettableForSetValue(element: element, attribute: kAXValueAttribute) else {
            throw ComputerUseError.message(nonSettableSetValueErrorMessage)
        }

        let cursorTarget = visualCursorTarget(for: record, snapshot: snapshot)
        moveVisualCursor(to: cursorTarget)

        do {
            try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
            let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
            guard result == .success else {
                throw ComputerUseError.message("AXUIElementSetAttributeValue failed with \(result.rawValue)")
            }

            Thread.sleep(forTimeInterval: 0.1)
        } catch {
            settleVisualCursor(at: cursorTarget)
            throw error
        }

        settleVisualCursor(at: cursorTarget)
        return snapshotResult(for: try refreshAfterAction(for: query, snapshot: snapshot), style: .actionResult)
    }

    func sideDiveScroll(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, direction: String, elementIndex: String?, x: Double?, y: Double?, pages: Double, pixels: (dy: Int32, dx: Int32, flags: CGEventFlags)? = nil) throws -> ToolCallResult {
        let normalized = direction.lowercased()
        if let pixels {
            guard normalized == "pixels", elementIndex == nil, windowID != nil, observationID != nil,
                  pixels.dy != 0 || pixels.dx != 0,
                  ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1" else {
                throw ComputerUseError.invalidArguments("A live scroll must be pinned to the observed window.")
            }
        } else if !["up", "down", "left", "right"].contains(normalized) {
            throw ComputerUseError.message("Invalid scroll direction: \(direction)")
        }
        guard pages.isFinite, pages > 0 else {
            throw ComputerUseError.message("pages must be > 0")
        }

        guard x == nil && y == nil || (x != nil && y != nil) else {
            throw ComputerUseError.invalidArguments("scroll requires both x and y")
        }
        guard elementIndex != nil || x != nil else {
            throw ComputerUseError.invalidArguments("scroll requires either element_index or x/y")
        }
        guard elementIndex == nil || (x == nil && y == nil) else {
            throw ComputerUseError.invalidArguments("scroll accepts either element_index or x/y, not both")
        }
        let coordinateIntent: CoordinateObservationIntent? = elementIndex == nil ? x.flatMap { x in y.map { .click(CGPoint(x: x, y: $0)) } } : nil
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: elementIndex.map(ActionObservationIntent.element)
                ?? coordinateIntent.map(ActionObservationIntent.coordinate) ?? .window)
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }

        if snapshot.mode != .fixture {
            try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
        }

        if pixels == nil, snapshot.mode != .fixture,
           ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1" {
            guard let bounds = snapshot.windowBounds, windowID != nil, observationID != nil else {
                throw ComputerUseError.invalidArguments("Live pages require the observed window.")
            }
            let window = CGRect(origin: .zero, size: bounds.size)
            let point: CGPoint
            if let elementIndex {
                let record = try lookupElement(snapshot: snapshot, index: elementIndex)
                guard let frame = record.localFrame, frame.intersects(window), !frame.isInfinite else {
                    throw ComputerUseError.stateUnavailable("No visible scrolling area.")
                }
                let visible = frame.intersection(window)
                point = CGPoint(x: visible.midX, y: visible.midY)
            } else if let x, let y, let size = screenshotPixelSize(snapshot: snapshot),
                      x.isFinite, y.isFinite, x >= 0, y >= 0, x < size.width, y < size.height {
                point = screenshotPixelToWindowPointInSnapshot(snapshot: snapshot, point: CGPoint(x: x, y: y))
            } else {
                throw ComputerUseError.invalidArguments("A page needs an observed element or window point.")
            }
            let areas = snapshot.elements.values.compactMap { $0.role == kAXScrollAreaRole as String ? $0.localFrame : nil }
            let wheel = try SideDiveGesture.pageWheel(direction: normalized, pages: pages, point: point,
                                                       window: window, areas: areas)
            let global = try windowPointToGlobalPoint(snapshot: snapshot, point: point)
            try postBoundScroll(at: inputEventPoint(fromScreenStatePoint: global), direction: normalized,
                                pages: pages, snapshot: snapshot, pixels: wheel)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "app_post_pointer")
        }

        if elementIndex == nil, let x, let y {
            guard x.isFinite, y.isFinite, x >= 0, y >= 0,
                  let screenshotSize = screenshotPixelSize(snapshot: snapshot),
                  x < screenshotSize.width, y < screenshotSize.height else {
                throw ComputerUseError.stateUnavailable("scroll coordinates are outside the current app screenshot")
            }
            guard snapshot.mode != .fixture else {
                throw ComputerUseError.invalidArguments("fixture scroll requires element_index")
            }
            let point = try screenshotToGlobalPoint(snapshot: snapshot, x: x, y: y)
            // PiP coordinate scrolling must remain targeted even if a diagnostic global fallback is enabled.
            try postBoundScroll(at: inputEventPoint(fromScreenStatePoint: point), direction: normalized, pages: pages,
                               snapshot: snapshot, pixels: pixels)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "app_post_pointer")
        }

        let index = elementIndex!
        let record = try lookupElement(snapshot: snapshot, index: index)

        if snapshot.mode == .fixture {
            guard let identifier = record.identifier else {
                throw ComputerUseError.invalidArguments("fixture scroll requires an identifier-backed element")
            }
            try fixtureCommandPoster(FixtureCommand(kind: "scroll", identifier: identifier, direction: normalized, pages: pages))
            Thread.sleep(forTimeInterval: 0.15)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "fixture")
        }

        let method: String
        if let repeatCount = integralScrollPageCount(pages),
           let rawAction = record.rawActions.first(where: { $0.caseInsensitiveCompare("AXScroll\(normalized.capitalized)ByPage") == .orderedSame }),
           let element = record.element {
            method = "accessibility_action"
            for page in 0..<repeatCount {
                try SideDiveGesture.checkLiveRequest()
                let result = SideDiveDispatchClock.accessibility { AXUIElementPerformAction(element, rawAction as CFString) }
                guard result == .success else {
                    throw SideDiveUnconfirmed(message: "Accessibility scrolling did not confirm page \(page + 1) (AX error \(result.rawValue)). Observe the window before another scroll.",
                                               attemptedMethod: method, dispatched: page > 0)
                }
                Thread.sleep(forTimeInterval: 0.05)
            }
        } else if let point = try globalPoint(for: record, snapshot: snapshot) {
            method = try performSideDiveScrollEvent(
                at: point,
                direction: normalized,
                pages: pages,
                targetDescription: "element_index=\(index)",
                snapshot: snapshot
            )
        } else {
            throw ComputerUseError.stateUnavailable("element \(index) has no scrollable frame")
        }

        return try resultAfterDelivery(for: query, snapshot: snapshot, method: method)
    }

    func drag(app query: String, windowID: CGWindowID?, observationID: String?, fromX: Double, fromY: Double,
              toX: Double, toY: Double, options: SideDiveGesture.DragOptions) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: .coordinate(.drag(CGPoint(x: fromX, y: fromY), CGPoint(x: toX, y: toY))))
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }
        if snapshot.mode == .fixture {
            guard !options.isExtended else {
                throw ComputerUseError.invalidArguments("Extended drags require a live window.")
            }
            try fixtureCommandPoster(FixtureCommand(kind: "drag", identifier: "fixture-drag-pad", x: fromX, y: fromY, toX: toX, toY: toY))
            Thread.sleep(forTimeInterval: 0.15)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "fixture")
        }

        if let error = coordinateActionScreenshotError(
            hasScreenshot: snapshot.screenshotPNGData != nil,
            screenRecordingGranted: PermissionDiagnostics.current().screenCaptureGranted
        ) {
            throw error
        }

        let start = try screenshotToGlobalPoint(snapshot: snapshot, x: fromX, y: fromY)
        let end = try screenshotToGlobalPoint(snapshot: snapshot, x: toX, y: toY)
        var converted = options
        converted.via = try options.via.map { try screenshotToGlobalPoint(snapshot: snapshot, x: $0.x, y: $0.y) }
        let path = try performDragEvent(
            options: converted,
            from: start,
            to: end,
            targetDescription: "from=(\(Int(fromX)), \(Int(fromY))) to=(\(Int(toX)), \(Int(toY)))",
            snapshot: snapshot
        )
        let method = path == .global ? "global_pointer" : "app_post_pointer"
        return appendingDragDeliveryNote(to: try resultAfterDelivery(for: query, snapshot: snapshot, method: method),
                                         path: path)
    }


    // An experiment may address a focused field, but it never rewrites
    // selection ranges. Use the standard plain keyboard/paste primitives.
    func sideDiveType(app query: String, windowID: CGWindowID?, observationID: String?,
                     elementIndex: String?, text: String, paste: Bool) throws -> ToolCallResult {
        let intent = elementIndex.map(ActionObservationIntent.element) ?? .focusedInput
        let snapshot = try SideDiveTextFailure.capture(.validation) {
            try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
                                actionIntent: intent, verifyKeyTarget: true)
        }
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }
        let focus = snapshot.focusedElement
        if let elementIndex {
            let record = try SideDiveTextFailure.capture(.validation) {
                try lookupElement(snapshot: snapshot, index: elementIndex)
            }
            guard let field = record.element, let focus, CFEqual(focus, field),
                  !record.controlDisabled, !record.isSyntheticText, !AXTextPrivacy.protected(field) else {
                throw SideDiveTextFailure(phase: .validation, code: .targetNotFocused, delivery: .notSent,
                    underlying: SideDiveInputWithheld("The requested editor is not focused."))
            }
        }
        guard let id = snapshot.targetWindowID, windowID == id, observationID?.isEmpty == false else {
            throw SideDiveTextFailure(phase: .validation, code: .observationChanged, delivery: .notSent,
                underlying: SideDiveInputWithheld("SideDive input needs a current window observation."))
        }
        let pid = snapshot.app.pid
        let expected: SideDiveExpectedValue?
        if let field = focus, let value = SideDiveFocus.text(in: field), let range = snapshot.focusedTextRange,
           range.location >= 0, range.length >= 0, range.location <= value.utf16.count,
           range.length <= value.utf16.count - range.location {
            expected = SideDiveExpectedValue(previous: value, range: range, replacement: text)
        } else {
            expected = nil
        }
        let sheet = try SideDiveTextFailure.capture(.validation) {
            try SideDiveSheet.Keyboard.Binding(snapshot, running: sameRunningInstance)
        }
        func validate(firstChunk: Bool = true) throws {
            try SideDiveGesture.checkLiveRequest()
            if let sheet {
                try sheet.requireCurrent(pid: pid, windowID: id)
            } else {
                try self.requirePIDInputTarget(snapshot, liveText: true)
                try self.checkLiveKeyFocus(snapshot, id: id, initialFrontmost: frontmost.previousPID,
                                           beforeDown: firstChunk, held: !firstChunk)
            }
        }
        try SideDiveTextFailure.capture(.validation) { try validate() }
        try SideDiveTextFailure.capture(.dispatch) {
            if paste {
                try InputSimulation.pasteText(text, pid: pid, windowID: id, liveSheet: sheet, validateLive: { try validate() })
            } else {
                try InputSimulation.typeText(text, pid: pid, windowID: id, liveSheet: sheet, validateLive: validate)
            }
        }
        return try SideDiveTextFailure.capture(.readback) {
            try liveTextResult(for: query, snapshot: snapshot, method: paste ? "clipboard_paste" : "keyboard",
                               element: focus, expectation: expected, sourceID: observationID, sourceIndex: elementIndex)
        }
    }

    private func liveTextResult(for query: String, snapshot: AppSnapshot, method: String, element: AXUIElement?,
                                expectation: SideDiveExpectedValue?, sourceID: String?, sourceIndex: String?) throws -> ToolCallResult {
        try SideDiveGesture.observeAfterDispatch(method) {
            let observed = try refreshAfterAction(for: query, snapshot: snapshot)
            let result = snapshotResult(for: observed, style: .actionResult).sideDiveDispatch(method)
            guard sideDiveSession,
                  let sourceID, let window = snapshot.targetWindowID,
                  let source = snapshotsByWindow.snapshot(pid: snapshot.app.pid, windowID: window, observationID: sourceID),
                  SideDiveTextMatch.verified(source: source, current: snapshot, after: observed,
                                           sourceIndex: sourceIndex, element: element, expected: expectation),
                  var metadata = result.metadata,
                  var native = metadata["memmyComputerUse"] as? [String: Any] else { return result }
            native["textEffect"] = "matched"
            native["liveWrittenObservation"] = sourceID
            metadata["memmyComputerUse"] = native
            return ToolCallResult(content: result.content, isError: result.isError, metadata: metadata)
        }
    }

    func systemShortcut(app query: String, windowID: CGWindowID?, observationID: String?,
                        name: String) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
                                           actionIntent: .focusedInput)
        guard snapshot.mode != .fixture, let id = snapshot.targetWindowID,
              let observationID, !observationID.isEmpty, id == windowID else {
            throw SideDiveInputWithheld("A system shortcut needs a current window.")
        }
        var presence = SideDiveGesture.UserPresence()
        let binding = try SideDiveGesture.SystemShortcut.current(name)
        try binding.send(check: {
            try self.checkGestureTarget(snapshot, presence: &presence)
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == snapshot.app.pid, SnapshotBuilder.focusedWindowID(for: snapshot.app) == id else {
                throw SideDiveInputWithheld("The window is no longer in front.")
            }
        }, post: { $0.post(tap: .cghidEventTap) })
        return try resultAfterDelivery(for: query, snapshot: snapshot, method: "system_shortcut")
    }

    func sideDiveKey(app query: String, windowID: CGWindowID? = nil, observationID: String? = nil, key: String,
                         durationMS: Int = 0, transfer: [String: Any]? = nil) throws -> ToolCallResult {
        let durationMS = try SideDiveGesture.duration(durationMS)
        let live = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1"
        let prior = liveSelection
        liveSelection = nil
        var clipboard = try SideDiveClipboard(transfer, key: key, durationMS: durationMS, live: live)
        var selected: SideDiveFileSelection?
        if clipboard?.selected == true {
            guard let prior, let app = snapshotsByApp[query.lowercased()]?.app, app.pid == prior.pid,
                  sameRunningInstance(app), prior.retained(by: snapshotsByWindow.snapshot(pid: app.pid, windowID: prior.id),
                    observation: observationID, windowID: windowID)
            else { throw SideDiveInputWithheld("The observed file selection expired.") }
            selected = prior
        }
        // Never activate or raise an old source to finish a queued copy.
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
            actionIntent: .focusedInput, verifyKeyTarget: live, mayReveal: selected == nil)
        let frontmost = FrontmostAppLease.capture()
        defer { frontmost.restoreIfStolen(by: snapshot.app.pid) }
        if snapshot.mode == .fixture {
            guard durationMS == 0 else { throw ComputerUseError.invalidArguments("fixture does not support held keys") }
            guard clipboard == nil else { throw SideDiveInputWithheld("A transfer needs a live window.") }
            try fixtureCommandPoster(FixtureCommand(kind: "press_key", identifier: "fixture-key-capture", value: key))
            Thread.sleep(forTimeInterval: 0.15)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "fixture")
        }

        try requirePIDInputTarget(snapshot)
        var presence = SideDiveGesture.UserPresence(live: live)
        if live {
            guard let id = snapshot.targetWindowID, id == windowID,
                  let observationID, !observationID.isEmpty else {
                throw SideDiveInputWithheld("A live key needs an observed window.")
            }
            let pid = snapshot.app.pid
            let binding = try SideDiveSheet.Keyboard.Binding(snapshot, running: sameRunningInstance)
            let destination = try binding?.destination(pid: pid, windowID: id) ?? pid
            let tapReleaseTarget: (() -> Bool)?
            if binding != nil, destination != pid, durationMS == 0,
               snapshot.sheetKeyboard.receiver == destination {
                let keyboard = snapshot.sheetKeyboard, owner = snapshot.app
                tapReleaseTarget = {
                    self.sameRunningInstance(owner) && keyboard.canRelease(to: destination, owner: pid) &&
                        self.sameRunningInstance(owner) && keyboard.stillRunning
                }
            } else {
                tapReleaseTarget = nil
            }
            try SideDiveGesture.liveKey(key, durationMS: durationMS, pid: pid, windowID: id,
                frontmostPID: frontmost.previousPID,
                sameProcess: { binding?.trusted() ?? self.sameRunningInstance(snapshot.app) },
                sameServiceAfterTap: {
                    binding != nil && self.sameRunningInstance(snapshot.app) &&
                        snapshot.sheetKeyboard.permitsSheetRelease(snapshot) && self.sameRunningInstance(snapshot.app)
                }, tapReleaseTarget: tapReleaseTarget,
                checkReleaseBoundary: {
                    try self.lockScreenState().requireUnlocked()
                    try presence.check(pid: pid)
                },
                check: { beforeDown in
                    try self.checkGestureTarget(snapshot, presence: &presence, checkKey: beforeDown || durationMS > 0)
                    try self.checkLiveKeyFocus(snapshot, id: id, initialFrontmost: frontmost.previousPID,
                                               beforeDown: beforeDown, held: durationMS > 0)
                    if beforeDown { try selected?.check(snapshot) }
                    // AX can take time. Recheck the physical boundary and the
                    // live connection after querying the destination.
                    try self.lockScreenState().requireUnlocked()
                    if !beforeDown { try presence.check(pid: pid) }
                }, beforePost: {
                    try presence.check(pid: pid)
                    try clipboard?.check(count: { NSPasteboard.general.changeCount },
                                         types: { NSPasteboard.general.types ?? [] })
                }, post: { $0.postToPid(destination) })
        } else {
            throw SideDiveInputWithheld("This shortcut requires the SideDive worker.")
        }
        let result = try resultAfterDelivery(for: query, snapshot: snapshot, method: "app_post_keyboard")
        guard let clipboard,
              let generation = clipboard.confirmed(count: { NSPasteboard.general.changeCount },
                                                   types: { NSPasteboard.general.types ?? [] }),
              var metadata = result.metadata,
              var native = metadata["memmyComputerUse"] as? [String: Any] else { return result }
        if clipboard.selected {
            // A sent key is never retried. A changed selection or ambiguous
            // pasteboard owner withholds the generation needed for paste.
            guard var selected, !result.isError, native["actionDispatched"] as? Bool == true,
                  native["deliveryMethod"] as? String == "app_post_keyboard",
                  native["pid"] as? Int == Int(selected.pid), native["targetWindowID"] as? Int == Int(selected.id),
                  clipboard.fileGeneration(generation, count: { NSPasteboard.general.changeCount }, formats: {
                      NSPasteboard.general.pasteboardItems?.map(\.types) ?? []
                  }, authorized: {
                      do {
                          try self.checkGestureTarget(snapshot, presence: &presence)
                          try self.checkLiveKeyFocus(snapshot, id: selected.id, initialFrontmost: frontmost.previousPID,
                                                     beforeDown: true, held: false)
                          try selected.check(snapshot)
                          return self.sameRunningInstance(snapshot.app)
                      } catch { return false }
                  }) else { return result }
            native["liveClipboardGeneration"] = generation
            native["liveFileCopy"] = true
        } else if clipboard.imageRegion {
            // The key was already delivered. If a fresh owner, target or
            // user input invalidates the copy, withhold its paste receipt.
            // Never report the key as unsent and never replay it.
            let pid = snapshot.app.pid
            guard !result.isError, let id = snapshot.targetWindowID, id == windowID,
                  native["pid"] as? Int == Int(pid), native["targetWindowID"] as? Int == Int(id),
                  native["actionDispatched"] as? Bool == true,
                  native["deliveryMethod"] as? String == "app_post_keyboard",
                  let bound = clipboard.selectionGeneration(generation, board: .general, authorized: {
                      func current() -> Bool {
                          !Task.isCancelled && self.sameRunningInstance(snapshot.app)
                              && NSWorkspace.shared.frontmostApplication?.processIdentifier == frontmost.previousPID
                      }
                      guard current() else { return false }
                      do {
                          try self.checkGestureTarget(snapshot, presence: &presence)
                          try self.checkLiveKeyFocus(snapshot, id: id, initialFrontmost: frontmost.previousPID,
                                                     beforeDown: true, held: false)
                          try self.lockScreenState().requireUnlocked()
                          try presence.check(pid: pid)
                          return current()
                      } catch { return false }
                  }) else { return result }
            native["liveClipboardGeneration"] = bound
        } else {
            native["liveClipboardGeneration"] = generation
        }
        metadata["memmyComputerUse"] = native
        return ToolCallResult(content: result.content, isError: result.isError, metadata: metadata)
    }

    func sideDiveSetValue(app query: String, windowID: CGWindowID?, observationID: String?, elementIndex: String,
                         value: String) throws -> ToolCallResult {
        let snapshot = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
                                           actionIntent: .element(elementIndex), verifyEditorValue: true)
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)

        if snapshot.mode == .fixture {
            guard let identifier = record.identifier else {
                throw SideDiveInputWithheld("fixture set_value requires an element identifier and a value")
            }

            let cursorTarget = visualCursorTarget(for: record, snapshot: snapshot)
            moveVisualCursor(to: cursorTarget)
            defer { settleVisualCursor(at: cursorTarget) }
            try fixtureCommandPoster(FixtureCommand(kind: "set_value", identifier: identifier, value: value))
            Thread.sleep(forTimeInterval: 0.15)
            return try resultAfterDelivery(for: query, snapshot: snapshot, method: "fixture")
        }

        guard let element = record.element else {
            throw SideDiveInputWithheld("element \(elementIndex) has no backing accessibility object")
        }
        let cursorTarget = visualCursorTarget(for: record, snapshot: snapshot)
        moveVisualCursor(to: cursorTarget)
        defer { settleVisualCursor(at: cursorTarget) }

        if SideDiveNumericValue.handles(record.role,
            live: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1") {
            guard let windowID, windowID > 0, snapshot.targetWindowID == windowID,
                  observationID?.isEmpty == false, snapshot.mode == .accessibility,
                  let owner = snapshot.targetWindowElement, AXWindowIdentity.contains(element, in: owner),
                  let number = record.numericValue?.number(value),
                  try isSettableForSetValue(element: element, attribute: kAXValueAttribute) else {
                throw SideDiveInputWithheld("Choose a writable numeric control and a value within its observed range.")
            }
            try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
            try SideDiveGesture.checkLiveRequest()
            try SideDiveNumericValue.write(number) {
                AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, $0)
            }
            Thread.sleep(forTimeInterval: 0.1)
            let method = SideDiveNumericValue.method
            let after = try SideDiveGesture.observeAfterDispatch(method) {
                try refreshAfterAction(for: query, snapshot: snapshot)
            }
            try SideDiveNumericValue.verify(snapshot, index: record.index, after: after, requested: number)
            return snapshotResult(for: after, style: .actionResult).sideDiveDispatch(method)
        }

        guard try isSettableForSetValue(element: element, attribute: kAXValueAttribute) else {
            throw ComputerUseError.message(nonSettableSetValueErrorMessage)
        }
        let expected = SideDiveFocus.text(in: element).map { SideDiveExpectedValue(previous: $0, wholeValue: value) }
        try requireAXInputTarget(record, in: snapshot)
        try InputSimulation.stopIfUserIsOperatingTarget(pid: snapshot.app.pid)
        try SideDiveGesture.checkLiveRequest()
        let result = SideDiveDispatchClock.accessibility {
            AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
        }
        guard result == .success else {
            throw SideDiveUnconfirmed(message: "The control did not confirm the value.", attemptedMethod: "accessibility_value")
        }
        Thread.sleep(forTimeInterval: 0.1)
        return try liveTextResult(for: query, snapshot: snapshot, method: "accessibility_value", element: element,
                                  expectation: expected, sourceID: observationID, sourceIndex: elementIndex)
    }

    private func currentSnapshot(for query: String, windowID: CGWindowID? = nil, observationID: String? = nil,
                                 actionIntent: ActionObservationIntent = .window,
                                 verifyEditorValue: Bool = false, verifyKeyTarget: Bool = false,
                                 mayReveal: Bool = true) throws -> AppSnapshot {
        try lockScreenState().requireUnlocked()
        let last = snapshotsByApp[query.lowercased()]
        let targetID = windowID ?? last?.targetWindowID
        let app = try last?.app ?? appResolver(query)
        // The command-only development fixture has no CG window identifier.
        // Its internal zero key stays bounded; public window_id never accepts 0.
        let storeID = targetID ?? 0
        let latest = snapshotsByWindow.snapshot(pid: app.pid, windowID: storeID)
        let confirmedRetry = confirmedCoordinateRetry
        confirmedCoordinateRetry = nil
        var preview: SideDiveReveal.Preview?
        func observationChanged(_ checked: AppSnapshot, _ note: String) -> ObservationChanged {
            let fresh = preview?.complete(checked) ?? checked
            retain(fresh, query: query)
            return ObservationChanged(toolResult: snapshotResult(for: fresh.withObservationNote(note),
                style: .fullState, stateChanged: true))
        }
        if let targetID, latest?.targetWindowID != targetID {
            throw observationChanged(try refreshSnapshot(for: query, windowID: targetID, expectedApp: app, retain: false),
                "This window has no retained observation, or its observation was evicted. No action was dispatched. Use this fresh state and observation_id for your next action.")
        }
        guard let cached = observationID.map({
            snapshotsByWindow.snapshot(pid: app.pid, windowID: storeID, observationID: $0)
        }) ?? latest else {
            throw observationChanged(try refreshSnapshot(for: query, windowID: targetID, expectedApp: app, retain: false),
                "The observation used for this request is no longer retained. No action was dispatched. Use this fresh state and observation_id for your next action.")
        }
        // Validate before every mutation, even after the user has left the
        // target app or its five-second input-idle guard has expired. Preserve
        // the observed rendering limits so truncation alone cannot change IDs.
        // The model never sees this read unless the action is withheld, so it
        // must not displace observations that queued actions still refer to.
        if mayReveal, !verifyEditorValue, confirmedRetry == nil {
            preview = SideDiveReveal.Preview(live: ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
                source: cached, windowID: windowID, observationID: observationID, intent: actionIntent, verifyKey: verifyKeyTarget)
        }
        var fresh = try refreshSnapshot(for: query, windowID: targetID, expectedApp: app,
            textLimit: cached.renderTextLimit, treeLimits: cached.renderTreeLimits, retain: false, preview: preview)
        guard SideDiveSheet.same(cached.liveSheet, fresh.liveSheet),
              cached.sheetKeyboard == fresh.sheetKeyboard else {
            throw observationChanged(fresh, "The attached sheet changed. Observe the active form before continuing.")
        }
        if let sheet = fresh.liveSheet {
            guard let windowID, windowID > 0, windowID == fresh.targetWindowID,
                  let observationID, !observationID.isEmpty, observationID == cached.observationID,
                  fresh.windowBounds == cached.windowBounds,
                  let prior = cached.targetWindowElement, let document = fresh.targetWindowElement,
                  CFEqual(prior, document) else {
                throw SideDiveInputWithheld("A sheet needs its observed document and window.")
            }
            switch actionIntent {
            case .focusedInput:
                try sheet.require(fresh.focusedElement, in: fresh)
            case .element: break // requireAXInputTarget checks the resolved element.
            case .coordinate(.click): break // Direct, hit-tested AX press only.
            default: throw SideDiveInputWithheld("Choose a control on the active sheet.")
            }
        }
        if verifyKeyTarget, fresh.mode != .fixture,
           !SideDiveGesture.sameKeyTarget(cached, fresh) {
            throw observationChanged(fresh,
                "The key window, focused element, selection or text changed. No key was sent. Check the current target.")
        }
        let validation = validateActionObservation(observed: cached, fresh: fresh, intent: actionIntent)
        if validation == .changed {
            throw observationChanged(fresh,
                "The requested element is no longer present, or the window was resized, since the observation. No action was dispatched. Use this fresh state and observation_id for your next action.")
        }
        if case .coordinate(let coordinateIntent) = actionIntent,
           fresh.mode != .fixture || cached.screenshotPNGData != nil || fresh.screenshotPNGData != nil {
            let imageValidation = validateScreenshotRegions(observed: ScreenshotPixels.decode(cached.screenshotPNGData),
                fresh: ScreenshotPixels.decode(fresh.screenshotPNGData), intent: coordinateIntent)
            // After one withheld frame, choosing the same target again from the
            // returned state confirms it; an animated target must stay reachable.
            let confirmed = imageValidation == .changed && observationID != nil
                && confirmedRetry?.observationID == observationID
                && confirmedRetry?.intent.isNear(coordinateIntent) == true
            if imageValidation != .unchanged && !confirmed {
                let error = observationChanged(fresh,
                    "Something new now covers the coordinate target, or its screenshot is unavailable or resized. No action was dispatched. Check this fresh state; if the same target is still intended, send it again with this observation_id.")
                if imageValidation == .changed, let freshID = fresh.observationID {
                    confirmedCoordinateRetry = (freshID, coordinateIntent)
                }
                throw error
            }
        }
        if case .element(let requested) = actionIntent, let index = Int(requested),
           case .unchanged(let remapped) = validation, let remapped {
            if ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
               let before = cached.elements[index], let after = fresh.elements[remapped],
               SideDiveMenu.unframedBar(before) != nil || SideDiveMenu.unframedBar(after) != nil,
               !SideDiveMenu.unchangedBar(before, after) {
                throw observationChanged(fresh, "The menu bar changed. Nothing was pressed.")
            }
            if cached.elements[index]?.visibleMenuCommand != nil || fresh.elements[remapped]?.visibleMenuCommand != nil {
                guard let before = cached.elements[index]?.visibleMenuCommand,
                      let after = fresh.elements[remapped]?.visibleMenuCommand, before.matches(after) else {
                    throw observationChanged(fresh, "The visible menu changed. Nothing was pressed. Check the latest commands.")
                }
            }
            // A toggling control can keep its AX identity and position while its
            // value changes. Never reverse a state change from another source.
            if ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
               let before = cached.elements[index], before.toggleState != nil,
               let after = fresh.elements[remapped],
               cached.windowBounds != fresh.windowBounds || !SideDiveGesture.sameToggle(before, after) {
                throw observationChanged(fresh, "The toggle moved or changed state. Nothing was pressed. Inspect the updated control.")
            }
            if verifyEditorValue, let before = cached.elements[index], let after = fresh.elements[remapped],
               before.numericValue != nil || after.numericValue != nil,
               !SideDiveNumericValue.unchanged(before, after) {
                throw observationChanged(fresh, "The numeric control or its range changed. Nothing was sent. Check the latest value.")
            }
            fresh.actionElementIndexRemapping[index] = remapped
        }
        if mayReveal, fresh.liveSheet == nil, let windowID, let observationID,
           ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1",
           fresh.targetWindowID == windowID, cached.windowBounds == fresh.windowBounds {
            var presence = SideDiveGesture.UserPresence(live: true)
            let raised = try SideDiveReveal.reveal(fresh, presence: &presence)
            if raised || preview?.renderDocument != nil {
                // A preview can only authorize a reveal. Even if the cover
                // disappeared or raise was unsupported, repeat the original
                // full validation before giving an action its dispatch state.
                preview = nil
                let next = try currentSnapshot(for: query, windowID: windowID, observationID: observationID,
                    actionIntent: actionIntent, verifyEditorValue: verifyEditorValue,
                    verifyKeyTarget: verifyKeyTarget, mayReveal: false)
                try presence.check(pid: fresh.app.pid)
                return next
            }
        }
        guard preview?.renderDocument == nil else {
            throw SideDiveInputWithheld("The window changed during reveal. Observe again before acting.")
        }
        return fresh
    }

    @discardableResult
    private func refreshSnapshot(
        for query: String,
        windowID: CGWindowID? = nil,
        expectedApp: RunningAppDescriptor? = nil,
        textLimit: SnapshotTextLimit = .defaults,
        treeLimits: AccessibilityTreeLimits = .defaults,
        recoveryPolicy: SnapshotRecoveryPolicy = .readOnly,
        requireScreenshot: Bool = false,
        retain shouldRetain: Bool = true,
        preview: SideDiveReveal.Preview? = nil
    ) throws -> AppSnapshot {
        try lockScreenState().requireUnlocked()
        let app = try expectedApp ?? appResolver(query)
        if let windowID, !appIsRunning(app) {
            throw TargetWindowUnavailable(windowID: windowID, pid: app.pid, availableWindows: [])
        }
        var snapshot = try snapshotLoader(app, windowID, textLimit, treeLimits, recoveryPolicy,
                                          requireScreenshot, shouldRetain ? nil : preview)
        snapshot.observationID = UUID().uuidString
        snapshot.renderTextLimit = textLimit
        snapshot.renderTreeLimits = treeLimits
        if shouldRetain { retain(snapshot, query: query) }
        return snapshot
    }

    private func retain(_ snapshot: AppSnapshot, query: String) {
        liveSelection = nil
        liveButtonObservation = nil
        let app = snapshot.app
        let keys = Set([query.lowercased(), app.name.lowercased(), (app.bundleIdentifier ?? "").lowercased()]
            .filter { !$0.isEmpty })
        for key in keys { snapshotsByApp[key] = (snapshot.app, snapshot.targetWindowID) }
        if let id = snapshot.targetWindowID {
            snapshotsByWindow.store(snapshot, pid: app.pid, windowID: id, observationID: snapshot.observationID)
        } else if snapshot.mode == .fixture {
            snapshotsByWindow.store(snapshot, pid: app.pid, windowID: 0, observationID: snapshot.observationID)
        }
    }

    // These event channels target a PID, not an individual window. Reading a
    // pinned tree does not make those channels safe after another window is key.
    private func requirePIDInputTarget(_ snapshot: AppSnapshot, liveText: Bool = false) throws {
        guard snapshot.mode != .fixture else { return }
        if let sheet = snapshot.liveSheet {
            try sheet.require(snapshot.focusedElement, in: snapshot)
            try snapshot.sheetKeyboard.requireCurrent(snapshot)
            return
        }
        let focusedID = SnapshotBuilder.focusedWindowID(for: snapshot.app)
        guard pidInputMatchesBoundWindow(boundWindowID: snapshot.targetWindowID, focusedWindowID: focusedID) else {
            let error = ComputerUseError.stateUnavailable("The app's key window differs from the observed target. No PID-only input was sent. Observe the desired window with get_app_state(window_id), or use an accessibility/window-targeted action.")
            if liveText {
                throw SideDiveTextFailure(phase: .validation, code: .keyWindowMismatch, delivery: .notSent, underlying: error)
            }
            throw error
        }
    }

    // A short key can open or dismiss a sheet. Only release edges remain.
    // A further key-down always requires a new, fully bound observation.
    private static func ownsOpenedSheet(pid: pid_t, id: CGWindowID, root: AXUIElement, key: AXUIElement) -> Bool {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
              case .attached = SideDiveSheet.capture(application: AXUIElementCreateApplication(pid),
                root: root, owner: pid, id: id, key: key) else { return false }
        return true
    }

    // A keyboard event is addressed to a process. Recheck the observed
    // responder after temporary window focus and before each press. The
    // application may change the selection as a result of the press itself.
    private func checkLiveKeyFocus(_ snapshot: AppSnapshot, id: CGWindowID, initialFrontmost: pid_t?,
                                   beforeDown: Bool, held: Bool) throws {
        let pid = snapshot.app.pid
        guard let root = snapshot.targetWindowElement, let bounds = snapshot.windowBounds,
              onScreenWindowCaptureCandidates(pid: pid).contains(where: { $0.windowID == id && $0.bounds == bounds }),
              let current = AXWindowIdentity.copyElement(AXUIElementCreateApplication(pid), attribute: kAXFocusedWindowAttribute),
              CFEqual(root, current) || snapshot.liveSheet?.current(in: snapshot, key: current) == true ||
                (!beforeDown && !held && Self.ownsOpenedSheet(pid: pid, id: id, root: root, key: current)) else {
            throw SideDiveInputWithheld("The observed key window changed.")
        }
        // A short press can legitimately replace the responder (for
        // example, a view switch). Once the main key has gone down there
        // is only cleanup left. Keep checking the same window, application,
        // physical takeover and cancellation. A hold may still auto-repeat.
        guard beforeDown || held else { return }
        if let sheet = snapshot.liveSheet {
            guard !CFEqual(root, current), let focus = snapshot.focusedElement,
                  sheet.contains(focus, owner: pid) else {
                throw SideDiveInputWithheld("The sheet lost its keyboard destination.")
            }
        }
        // Keep the report origins separate. A nonactivating composer can
        // remain the system responder while the app still owns its key window.
        let appFocus = SideDiveFocus.focusedElement(pid: pid)
        let windowFocus = AXWindowIdentity.copyElement(current, attribute: kAXFocusedUIElementAttribute)
        let systemFocus = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
            ? AXWindowIdentity.copyElement(AXUIElementCreateSystemWide(), attribute: kAXFocusedUIElementAttribute)
            : nil
        let reported = SideDiveGesture.liveKeyReports(destination: snapshot.focusedElement, app: appFocus,
            window: windowFocus, system: systemFocus, equal: { CFEqual($0, $1) }) { system, responder in
                func ownerPID(_ element: AXUIElement) -> pid_t? {
                    var owner: pid_t = 0
                    guard AXUIElementGetPid(element, &owner) == .success, owner > 0 else { return nil }
                    return owner
                }
                guard initialFrontmost == pid, ownerPID(root) == pid, ownerPID(responder) == pid,
                      AXWindowIdentity.windowID(of: root) == id,
                      let panel = AXWindowIdentity.copyElement(system, attribute: kAXWindowAttribute) else {
                    return false
                }
                return SideDiveGesture.livePanelMatches(environment: ProcessInfo.processInfo.environment,
                    targetPID: pid, targetID: id, elementPID: ownerPID(system), windowPID: ownerPID(panel),
                    windowID: AXWindowIdentity.windowID(of: panel),
                    frontmostPID: NSWorkspace.shared.frontmostApplication?.processIdentifier)
            }
        guard let focused = snapshot.focusedElement else {
            // AX-opaque windows may have no reported control. The window
            // identity was checked independently before accepting this case.
            guard reported.isEmpty else {
                throw SideDiveInputWithheld("A control received focus after observation.")
            }
            return
        }
        let selfProof = snapshot.usesSelfReportedTextFocus ? SideDiveFocus.hasSelfReportedFocus(focused) : nil
        guard AXWindowIdentity.contains(focused, in: root),
              SideDiveFocus.focusProofMatches(focused, reported: reported, selfProof: selfProof) else {
            throw SideDiveInputWithheld("The keyboard destination changed.")
        }
        guard beforeDown else { return }
        let range = SideDiveFocus.selectedRange(in: focused)
        guard range?.location == snapshot.focusedTextRange?.location,
              range?.length == snapshot.focusedTextRange?.length else {
            throw SideDiveInputWithheld("The selection changed before the key press.")
        }
        if let revision = snapshot.focusedTextRevision {
            try revision.requireUnchanged(SideDiveFocus.text(in: focused))
        } else if let selected = snapshot.selectedText {
            guard let value = stringValue(of: focused, attribute: kAXSelectedTextAttribute),
                  selected.utf16.elementsEqual(sanitizeText(value, textLimit: snapshot.renderTextLimit).utf16) else {
                throw SideDiveInputWithheld("The selected text changed before the key press.")
            }
        }
    }

    private func checkGestureTarget(_ snapshot: AppSnapshot, presence: inout SideDiveGesture.UserPresence,
                                    checkKey: Bool = true) throws {
        try lockScreenState().requireUnlocked()
        try presence.check(pid: snapshot.app.pid)
        try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        if checkKey { try requirePIDInputTarget(snapshot) }
    }

    private func lookupElement(snapshot: AppSnapshot, index: String, allowMenu: Bool = false) throws -> ElementRecord {
        guard let parsedIndex = Int(index),
              let record = snapshot.elements[snapshot.actionElementIndexRemapping[parsedIndex] ?? parsedIndex] else {
            throw ComputerUseError.invalidArguments("unknown element_index '\(index)'")
        }

        guard allowMenu || record.visibleMenuCommand == nil else {
            throw SideDiveInputWithheld("Use a single click on a visible menu command.")
        }
        try requireAXInputTarget(record, in: snapshot)
        return record
    }

    private func requireAXInputTarget(_ record: ElementRecord, in snapshot: AppSnapshot) throws {
        guard let element = record.element, let root = snapshot.targetWindowElement else { return }
        try snapshot.liveSheet?.require(element, in: snapshot)
        // The app menu bar remains useful in the tree, but its commands act on
        // the app's key window rather than the pinned document's AX root.
        if !AXWindowIdentity.contains(element, in: root) { try requirePIDInputTarget(snapshot) }
    }

    func matchingAction(requested: String, record: ElementRecord) -> String? {
        if let exact = record.rawActions.first(where: { $0.caseInsensitiveCompare(requested) == .orderedSame }) {
            return exact
        }
        let visibleActions = record.role.map { meaningfulRawActions(record.rawActions, role: $0) } ?? record.rawActions
        let matches = visibleActions.filter { rawAction in
            secondaryActionNamesEquivalent(requested, secondaryActionDisplayName(rawAction))
        }
        return matches.count == 1 ? matches[0] : nil
    }

    private func invalidSecondaryActionMessage(action: String, record: ElementRecord) -> String {
        invalidSecondaryActionErrorMessage(action: action, elementIndex: record.index)
    }

    private func performPreferredClick(on record: ElementRecord, button: MouseButtonKind, clickCount: Int) throws -> Bool {
        guard let element = record.element else {
            return false
        }

        switch button {
        case .left:
            if try performAction(named: kAXPressAction as String, on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }

            if try performAction(named: kAXConfirmAction as String, on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }

            // Nearby and descendant fallback must not turn a single live
            // pointer gesture into a different command on another element.
            if ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] != "1",
               try performAction(named: "AXOpen", on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }

            if clickCount <= 1,
               !hasAncestorRole("AXWebArea", of: element),
               try selectContainingListItem(for: element)
            {
                return true
            }
        case .right:
            if try performAction(named: kAXShowMenuAction as String, on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }
        case .middle:
            break
        }

        return false
    }

    private func clickCandidates(at point: CGPoint, in snapshot: AppSnapshot) throws -> [ElementRecord] {
        var candidates: [ElementRecord] = []

        if let bestRecord = bestElement(containing: point, in: snapshot, coordinateClick: true) {
            candidates.append(bestRecord)
        }

        if let hitRecord = try hitTestElement(at: point, in: snapshot),
           clickCandidateMatchesRequestedPoint(role: hitRecord.role, frame: hitRecord.localFrame,
                                              requestedWindowPoint: point) {
            candidates.append(hitRecord)
        }

        return candidates.reduce(into: []) { uniqueCandidates, candidate in
            if !uniqueCandidates.contains(where: { sameElement($0.element, candidate.element) }) {
                uniqueCandidates.append(candidate)
            }
        }
    }

    private func sameElement(_ lhs: AXUIElement?, _ rhs: AXUIElement?) -> Bool {
        guard let lhs, let rhs else {
            return false
        }

        return CFEqual(lhs, rhs)
    }

    private func selectContainingListItem(for element: AXUIElement) throws -> Bool {
        guard let target = selectableListItem(containing: element) else {
            return false
        }

        try SideDiveGesture.checkLiveRequest()
        let result = SideDiveDispatchClock.accessibility {
            AXUIElementSetAttributeValue(target.list, kAXSelectedChildrenAttribute as CFString, [target.item] as CFArray)
        }

        switch result {
        case .success:
            Thread.sleep(forTimeInterval: 0.15)
            return true
        case .cannotComplete:
            throw AccessibilityActionUncertain(action: kAXSelectedChildrenAttribute as String, result: result)
        case .failure, .attributeUnsupported, .actionUnsupported, .noValue, .invalidUIElement, .illegalArgument:
            return false
        default:
            throw ComputerUseError.message("AXUIElementSetAttributeValue(\(kAXSelectedChildrenAttribute)) failed with \(result.rawValue)")
        }
    }

    private func selectableListItem(containing element: AXUIElement) -> (list: AXUIElement, item: AXUIElement)? {
        var current = element
        var directChild = element

        for _ in 0..<8 {
            guard let parent = copyParent(of: current) else {
                return nil
            }

            if stringValue(of: parent, attribute: kAXRoleAttribute) == kAXListRole as String,
               isSettable(element: parent, attribute: kAXSelectedChildrenAttribute)
            {
                return (parent, directChild)
            }

            directChild = parent
            current = parent
        }

        return nil
    }

    private func performAXClickSequence(
        on record: ElementRecord,
        snapshot: AppSnapshot,
        button: MouseButtonKind,
        clickCount: Int,
        includeNearbyHitTesting: Bool,
        allowActivationFallback: Bool,
        requestedWindowPoint: CGPoint? = nil
    ) throws -> Bool {
        guard clickCandidateMatchesRequestedPoint(role: record.role, frame: record.localFrame,
                                                 requestedWindowPoint: requestedWindowPoint) else { return false }
        try requireAXInputTarget(record, in: snapshot)
        let preferContainingWebRowAXClick = shouldPreferContainingWebRowAXClick(record, in: snapshot)
        debugClickDecision("record=\(clickDebugDescription(record)) preferContainingWebRowAXClick=\(preferContainingWebRowAXClick)")

        if preferContainingWebRowAXClick,
           try performContainingWebRowClick(for: record, snapshot: snapshot, button: button, clickCount: clickCount,
                                          requestedWindowPoint: requestedWindowPoint)
        {
            Thread.sleep(forTimeInterval: 0.15)
            return true
        }

        if !preferContainingWebRowAXClick {
            if try performPreferredClick(on: record, button: button, clickCount: clickCount) {
                debugClickDecision("handled by preferred target \(clickDebugDescription(record))")
                Thread.sleep(forTimeInterval: 0.15)
                return true
            }

            if try performFirstPointMatchedClick(
                descendantClickCandidates(for: record, snapshot: snapshot,
                                          requestedWindowPoint: requestedWindowPoint),
                requestedWindowPoint: requestedWindowPoint,
                geometry: { ($0.role, $0.localFrame) }, click: { candidate in
                let handled = try performPreferredClick(on: candidate, button: button, clickCount: clickCount)
                if handled {
                    debugClickDecision("handled by descendant \(clickDebugDescription(candidate))")
                }
                return handled
            }) {
                Thread.sleep(forTimeInterval: 0.15)
                return true
            }

            if includeNearbyHitTesting {
                for localPoint in clickActionPoints(for: record, snapshot: snapshot) {
                    guard let hitRecord = try hitTestElement(at: localPoint, in: snapshot) ?? bestElement(containing: localPoint, in: snapshot) else {
                        continue
                    }
                    if let element = record.element, let hit = hitRecord.element, !hitElement(hit, standsFor: element) {
                        debugClickDecision("skipped covering hit record \(clickDebugDescription(hitRecord))")
                        continue
                    }

                    if !isLikelySyntheticSideAction(hitRecord, in: record),
                       try performPreferredClick(on: hitRecord, button: button, clickCount: clickCount)
                    {
                        debugClickDecision("handled by hit record \(clickDebugDescription(hitRecord))")
                        Thread.sleep(forTimeInterval: 0.15)
                        return true
                    }

                    if shouldScanDescendantsOfHitRecord(
                        originalFrame: clickFrame(for: record, snapshot: snapshot),
                        hitFrame: hitRecord.localFrame
                    ) {
                        for candidate in descendantClickCandidates(
                            for: hitRecord,
                            snapshot: snapshot,
                            sideActionScope: record,
                            requestedWindowPoint: requestedWindowPoint
                        ) {
                            if try performPreferredClick(on: candidate, button: button, clickCount: clickCount) {
                                debugClickDecision("handled by hit descendant \(clickDebugDescription(candidate))")
                                Thread.sleep(forTimeInterval: 0.15)
                                return true
                            }
                        }
                    }
                }
            }
        }

        guard
            allowActivationFallback,
            !record.isSyntheticText,
            button == .left,
            let element = record.element,
            canUseActivationOnlyClickFallback(role: stringValue(of: element, attribute: kAXRoleAttribute))
        else {
            return false
        }

        if try activateClickTarget(element: element, availableActions: record.rawActions) {
            debugClickDecision("handled by activation fallback \(clickDebugDescription(record))")
            Thread.sleep(forTimeInterval: 0.15)
            return true
        }

        return false
    }

    private func performAction(named action: String, on element: AXUIElement, availableActions: [String], repeatCount: Int = 1) throws -> Bool {
        guard availableActions.contains(where: { $0.caseInsensitiveCompare(action) == .orderedSame }) else {
            return false
        }

        return try performAccessibilityActionSequence(action: action, repeatCount: repeatCount,
            perform: { SideDiveDispatchClock.accessibility { AXUIElementPerformAction(element, action as CFString) } })
    }

    private func activateClickTarget(element: AXUIElement, availableActions: [String]) throws -> Bool {
        var activated = false

        if try performAction(named: kAXRaiseAction as String, on: element, availableActions: availableActions) {
            activated = true
        }

        if try setBoolAttribute(named: kAXMainAttribute, on: element) {
            activated = true
        }

        if try setBoolAttribute(named: kAXFocusedAttribute, on: element) {
            activated = true
        }

        return activated
    }

    private func setBoolAttribute(named attribute: String, on element: AXUIElement) throws -> Bool {
        try SideDiveGesture.checkLiveRequest()
        let result = AXUIElementSetAttributeValue(element, attribute as CFString, kCFBooleanTrue)
        switch result {
        case .success:
            return true
        case .failure, .attributeUnsupported, .actionUnsupported, .cannotComplete, .noValue, .invalidUIElement, .illegalArgument:
            return false
        default:
            throw ComputerUseError.message("AXUIElementSetAttributeValue(\(attribute)) failed with \(result.rawValue)")
        }
    }

    private func isSettable(element: AXUIElement, attribute: String) -> Bool {
        var settable: DarwinBoolean = false
        let result = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
        return result == .success && settable.boolValue
    }

    private func isSettableForSetValue(element: AXUIElement, attribute: String) throws -> Bool {
        var settable = DarwinBoolean(false)
        let result = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
        return try setValueAttributeIsSettable(
            result: result,
            settable: settable.boolValue,
            attribute: attribute
        )
    }

    private func bestElement(containing point: CGPoint, in snapshot: AppSnapshot,
                             coordinateClick: Bool = false) -> ElementRecord? {
        snapshot.elements.values
            .filter { $0.localFrame?.contains(point) ?? false }
            .filter { !coordinateClick || clickCandidateMatchesRequestedPoint(role: $0.role, frame: $0.localFrame,
                                                                             requestedWindowPoint: point) }
            .sorted { lhs, rhs in
                // Prefer the precise node under a coordinate over a broad
                // actionable ancestor whose descendants may be unrelated.
                if coordinateClick, frameArea(of: lhs) != frameArea(of: rhs) {
                    return frameArea(of: lhs) < frameArea(of: rhs)
                }
                let lhsPriority = clickPriority(for: lhs)
                let rhsPriority = clickPriority(for: rhs)
                if lhsPriority != rhsPriority {
                    return lhsPriority < rhsPriority
                }

                return frameArea(of: lhs) < frameArea(of: rhs)
            }
            .first
    }

    /// A pointer click at a covered element reaches whatever covers it.
    private func requireUncoveredPointerTarget(_ record: ElementRecord, elementIndex: String,
                                               at windowPoint: CGPoint, in snapshot: AppSnapshot) throws {
        guard snapshot.mode != .fixture, let element = record.element,
              let hit = try hitTestElement(at: windowPoint, in: snapshot), let hitAX = hit.element,
              !hitElement(hitAX, standsFor: element) else { return }
        let label = [kAXTitleAttribute, kAXDescriptionAttribute]
            .compactMap { stringValue(of: hitAX, attribute: $0) }
            .first { !$0.isEmpty }
        let name = [hit.role, label].compactMap { $0 }.joined(separator: " ")
        throw ComputerUseError.stateUnavailable(
            "element_index=\(elementIndex) is covered at its click point by another element (\(name)). No input was sent. Scroll it into view, or click a visible part of it with x and y in screenshot pixels."
        )
    }

    private func hitTestElement(at point: CGPoint, in snapshot: AppSnapshot) throws -> ElementRecord? {
        let appElement = AXUIElementCreateApplication(snapshot.app.pid)
        // Both callers already supply window points. Scaling screenshot pixels
        // here again moves Retina hit testing to a different control.
        let globalPoint = try windowPointToGlobalPoint(snapshot: snapshot, point: point)
        var hitElement: AXUIElement?
        let result = AXUIElementCopyElementAtPosition(appElement, Float(globalPoint.x), Float(globalPoint.y), &hitElement)
        guard result == .success, let hitElement,
              let root = snapshot.targetWindowElement, AXWindowIdentity.contains(hitElement, in: root) else {
            return nil
        }

        let rawActions = copyActions(for: hitElement) ?? []
        return ElementRecord(
            index: -1,
            identifier: nil,
            element: hitElement,
            localFrame: localFrame(of: hitElement, windowBounds: snapshot.windowBounds),
            role: stringValue(of: hitElement, attribute: kAXRoleAttribute),
            rawActions: rawActions,
            prettyActions: rawActions
        )
    }

    private func clickPriority(for record: ElementRecord) -> Int {
        if record.rawActions.contains(where: {
            $0.caseInsensitiveCompare(kAXPressAction as String) == .orderedSame ||
            $0.caseInsensitiveCompare(kAXConfirmAction as String) == .orderedSame ||
            $0.caseInsensitiveCompare(kAXShowMenuAction as String) == .orderedSame ||
            $0.caseInsensitiveCompare(kAXRaiseAction as String) == .orderedSame
        }) {
            return 0
        }

        if let element = record.element,
           isSettable(element: element, attribute: kAXMainAttribute) ||
           isSettable(element: element, attribute: kAXFocusedAttribute) {
            return 1
        }

        return 2
    }

    private func frameArea(of record: ElementRecord) -> CGFloat {
        guard let frame = record.localFrame else {
            return .greatestFiniteMagnitude
        }

        return frame.width * frame.height
    }

    private func localCenter(for record: ElementRecord) -> CGPoint? {
        guard let frame = record.localFrame else {
            return nil
        }

        return CGPoint(x: frame.midX, y: frame.midY)
    }

    private func clickActionPoints(for record: ElementRecord, snapshot: AppSnapshot) -> [CGPoint] {
        guard let frame = clickFrame(for: record, snapshot: snapshot) else {
            return []
        }

        return localClickActionPoints(frame: frame, isSyntheticText: record.isSyntheticText)
    }

    private func descendantClickCandidates(
        for record: ElementRecord,
        snapshot: AppSnapshot,
        sideActionScope: ElementRecord? = nil,
        requestedWindowPoint: CGPoint? = nil
    ) -> [ElementRecord] {
        guard let element = record.element else {
            return []
        }

        let sideActionParent = sideActionScope ?? record
        return descendantClickCandidates(of: element, windowBounds: snapshot.windowBounds)
            .filter { candidate in
                clickCandidateMatchesRequestedPoint(role: candidate.role, frame: candidate.localFrame,
                                                   requestedWindowPoint: requestedWindowPoint)
                    && !isLikelySyntheticSideAction(candidate, in: sideActionParent)
            }
            .sorted { lhs, rhs in
                let lhsPriority = clickPriority(for: lhs)
                let rhsPriority = clickPriority(for: rhs)
                if lhsPriority != rhsPriority {
                    return lhsPriority < rhsPriority
                }

                return frameArea(of: lhs) < frameArea(of: rhs)
            }
    }

    private func descendantClickCandidates(of element: AXUIElement, windowBounds: CGRect?, depth: Int = 0) -> [ElementRecord] {
        guard depth < 3 else {
            return []
        }

        var results: [ElementRecord] = []
        for child in copyChildren(of: element) {
            let rawActions = copyActions(for: child) ?? []
            results.append(
                ElementRecord(
                    index: -1,
                    identifier: nil,
                    element: child,
                    localFrame: localFrame(of: child, windowBounds: windowBounds),
                    role: stringValue(of: child, attribute: kAXRoleAttribute),
                    rawActions: rawActions,
                    prettyActions: rawActions
                )
            )
            results.append(contentsOf: descendantClickCandidates(of: child, windowBounds: windowBounds, depth: depth + 1))
        }

        return results
    }

    private func isLikelySyntheticSideAction(_ candidate: ElementRecord, in parent: ElementRecord) -> Bool {
        isLikelySyntheticSideActionCandidate(
            parentFrame: parent.localFrame,
            candidateFrame: candidate.localFrame,
            hasPrimaryAction: hasPrimaryClickAction(candidate),
            labels: accessibilityLabels(for: candidate.element)
        )
    }

    private func hasPrimaryClickAction(_ record: ElementRecord) -> Bool {
        record.rawActions.contains { action in
            action.caseInsensitiveCompare(kAXPressAction as String) == .orderedSame ||
                action.caseInsensitiveCompare(kAXConfirmAction as String) == .orderedSame ||
                action.caseInsensitiveCompare("AXOpen") == .orderedSame ||
                action.caseInsensitiveCompare(kAXShowMenuAction as String) == .orderedSame
        }
    }

    private func shouldPreferContainingWebRowAXClick(_ record: ElementRecord, in snapshot: AppSnapshot) -> Bool {
        guard
            let element = record.element
        else {
            return false
        }

        return shouldPreferContainingWebRowAXClickCandidate(
            role: stringValue(of: element, attribute: kAXRoleAttribute),
            isSyntheticText: record.isSyntheticText,
            hasWebAreaAncestor: hasAncestorRole("AXWebArea", of: element),
            appName: snapshot.app.name,
            bundleIdentifier: snapshot.app.bundleIdentifier
        )
    }

    private func performContainingWebRowClick(
        for record: ElementRecord,
        snapshot: AppSnapshot,
        button: MouseButtonKind,
        clickCount: Int,
        requestedWindowPoint: CGPoint? = nil
    ) throws -> Bool {
        guard
            button == .left,
            clickCount <= 1,
            let element = record.element,
            let targetFrame = record.localFrame
        else {
            return false
        }

        var current = element

        for _ in 0..<6 {
            guard let parent = copyParent(of: current) else {
                return false
            }

            let rawActions = copyActions(for: parent) ?? []
            let candidate = ElementRecord(
                index: -1,
                identifier: nil,
                element: parent,
                localFrame: localFrame(of: parent, windowBounds: snapshot.windowBounds),
                role: stringValue(of: parent, attribute: kAXRoleAttribute),
                rawActions: rawActions,
                prettyActions: rawActions
            )

            if isLikelyContainingWebRowAction(targetFrame: targetFrame, candidate: candidate),
               clickCandidateMatchesRequestedPoint(role: candidate.role, frame: candidate.localFrame,
                                                  requestedWindowPoint: requestedWindowPoint),
               !isLikelySyntheticSideAction(candidate, in: record),
               try performAction(named: kAXPressAction as String, on: parent, availableActions: rawActions)
            {
                debugClickDecision("handled by containing web row \(clickDebugDescription(candidate))")
                return true
            }

            current = parent
        }

        return false
    }

    private func isLikelyContainingWebRowAction(
        targetFrame: CGRect,
        candidate: ElementRecord
    ) -> Bool {
        isLikelyContainingRowActionFrame(
            targetFrame: targetFrame,
            candidateFrame: candidate.localFrame,
            hasPrimaryAction: hasPrimaryClickAction(candidate)
        )
    }

    private func hasAncestorRole(_ role: String, of element: AXUIElement) -> Bool {
        var current = element

        for _ in 0..<12 {
            guard let parent = copyParent(of: current) else {
                return false
            }

            if stringValue(of: parent, attribute: kAXRoleAttribute) == role {
                return true
            }

            current = parent
        }

        return false
    }

    private func accessibilityLabels(for element: AXUIElement?) -> [String] {
        guard let element else {
            return []
        }

        return [
            kAXTitleAttribute as String,
            kAXDescriptionAttribute as String,
            kAXHelpAttribute as String,
            kAXValueAttribute as String,
            "AXIdentifier"
        ].compactMap { attribute in
            stringValue(of: element, attribute: attribute)
        }
    }

    private func typeTextBySettingFocusedValueIfAvailable(_ text: String, in snapshot: AppSnapshot) throws -> Bool {
        guard let element = snapshot.focusedElement else {
            return false
        }

        guard try isSettableForSetValue(element: element, attribute: kAXValueAttribute) else {
            return false
        }

        let baseValue = editableBaseValue(for: element)
        let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, (baseValue + text) as CFString)
        switch result {
        case .success:
            return true
        case .failure, .attributeUnsupported, .actionUnsupported, .cannotComplete, .noValue, .invalidUIElement, .illegalArgument:
            return false
        default:
            throw ComputerUseError.message("AXUIElementSetAttributeValue failed with \(result.rawValue)")
        }
    }

    private func editableBaseValue(for element: AXUIElement) -> String {
        let childTextValues = editableDescendantTextValues(in: element)
            .filter { !looksLikeEditablePlaceholder($0) }
        if !childTextValues.isEmpty {
            return childTextValues.joined()
        }

        guard let currentValue = stringValue(of: element, attribute: kAXValueAttribute) else {
            return ""
        }

        let normalizedValue = normalizeEditablePlaceholderText(currentValue)
        if normalizedValue.isEmpty || looksLikeEditablePlaceholder(normalizedValue) {
            return ""
        }

        for attribute in ["AXPlaceholderValue", "AXPlaceholder"] {
            guard let placeholder = stringValue(of: element, attribute: attribute) else {
                continue
            }

            if normalizedValue == normalizeEditablePlaceholderText(placeholder) {
                return ""
            }
        }

        return currentValue
    }

    private func editableDescendantTextValues(in element: AXUIElement, depth: Int = 0) -> [String] {
        guard depth < 4 else {
            return []
        }

        var values: [String] = []
        for child in copyChildren(of: element) {
            if stringValue(of: child, attribute: kAXRoleAttribute) == kAXStaticTextRole as String,
               let value = stringValue(of: child, attribute: kAXValueAttribute)
                    ?? stringValue(of: child, attribute: kAXTitleAttribute)
            {
                let normalized = normalizeEditablePlaceholderText(value)
                if !normalized.isEmpty {
                    values.append(normalized)
                }
            }

            values.append(contentsOf: editableDescendantTextValues(in: child, depth: depth + 1))
        }

        return values
    }

    private func looksLikeEditablePlaceholder(_ value: String) -> Bool {
        let normalized = normalizeEditablePlaceholderText(value)
        return normalized == "沟通时请保持“公开可接受”"
    }

    private func normalizeEditablePlaceholderText(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\u{200B}", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func clickFrame(for record: ElementRecord, snapshot: AppSnapshot) -> CGRect? {
        guard let frame = record.localFrame else {
            return nil
        }

        guard
            !record.isSyntheticText,
            let element = record.element,
            stringValue(of: element, attribute: kAXRoleAttribute) == kAXStaticTextRole as String,
            let rowFrame = containingRowFrame(for: element, textFrame: frame, windowBounds: snapshot.windowBounds)
        else {
            return frame
        }

        return rowFrame
    }

    private func containingRowFrame(for element: AXUIElement, textFrame: CGRect, windowBounds: CGRect?) -> CGRect? {
        let textCenter = CGPoint(x: textFrame.midX, y: textFrame.midY)
        var current = element

        for _ in 0..<4 {
            guard let parent = copyParent(of: current) else {
                return nil
            }

            if let frame = localFrame(of: parent, windowBounds: windowBounds),
               frame.insetBy(dx: -2, dy: -2).contains(textCenter),
               frame.width >= textFrame.width + 40,
               frame.height >= textFrame.height,
               frame.height <= max(textFrame.height * 4, 96)
            {
                return frame
            }

            current = parent
        }

        return nil
    }

    private func copyActions(for element: AXUIElement) -> [String]? {
        var actions: CFArray?
        let result = AXUIElementCopyActionNames(element, &actions)
        guard result == .success else {
            return nil
        }

        return actions as? [String]
    }

    private func copyChildren(of element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
        guard result == .success, let value else {
            return []
        }

        return value as? [AXUIElement] ?? []
    }

    private func copyParent(of element: AXUIElement) -> AXUIElement? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, kAXParentAttribute as CFString, &value)
        guard result == .success, let value else {
            return nil
        }

        return (value as! AXUIElement)
    }

    private func stringValue(of element: AXUIElement, attribute: String) -> String? {
        guard AXTextPrivacy.permits(attribute, protected: AXTextPrivacy.protected(element)) else { return nil }
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard result == .success, let value else {
            return nil
        }

        return value as? String
    }

    private func localFrame(of element: AXUIElement, windowBounds: CGRect?) -> CGRect? {
        var positionValue: CFTypeRef?
        var sizeValue: CFTypeRef?
        let positionResult = AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionValue)
        let sizeResult = AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue)

        guard
            positionResult == .success,
            sizeResult == .success,
            let positionValue,
            let sizeValue
        else {
            return nil
        }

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

    private func globalPoint(for record: ElementRecord, snapshot: AppSnapshot) throws -> CGPoint? {
        guard let frame = record.localFrame else {
            return nil
        }

        return try windowPointToGlobalPoint(
            snapshot: snapshot,
            point: CGPoint(x: frame.midX, y: frame.midY)
        )
    }

    private func clickPoint(for record: ElementRecord, snapshot: AppSnapshot) -> CGPoint? {
        clickActionPoints(for: record, snapshot: snapshot).first ?? localCenter(for: record)
    }

    private func screenshotToGlobalPoint(snapshot: AppSnapshot, x: Double, y: Double) throws -> CGPoint {
        try windowPointToGlobalPoint(
            snapshot: snapshot,
            point: screenshotPixelToWindowPointInSnapshot(
                snapshot: snapshot,
                point: CGPoint(x: x, y: y)
            )
        )
    }

    private func screenshotPixelToWindowPointInSnapshot(snapshot: AppSnapshot, point: CGPoint) -> CGPoint {
        screenshotPixelToWindowPoint(
            point,
            screenshotPixelSize: screenshotPixelSize(snapshot: snapshot),
            windowBounds: snapshot.windowBounds
        )
    }

    private func screenshotPixelSize(snapshot: AppSnapshot) -> CGSize? {
        snapshot.screenshotPNGData.flatMap(pngPixelSize)
    }

    private func windowPointToGlobalPoint(snapshot: AppSnapshot, point: CGPoint) throws -> CGPoint {
        guard let windowBounds = snapshot.windowBounds else {
            let appReference = snapshot.app.bundleIdentifier ?? snapshot.app.name
            throw ComputerUseError.stateUnavailable("No window bounds are available for \(appReference). Run get_app_state after bringing the app on screen.")
        }

        return globalPointForWindowPoint(point, windowBounds: windowBounds)
    }

    private func fixtureIdentifier(at point: CGPoint, snapshot: AppSnapshot) throws -> String {
        let candidates = snapshot.elements.values
            .filter { $0.identifier != nil && ($0.localFrame?.contains(point) ?? false) }
            .sorted { lhs, rhs in
                let lhsArea = (lhs.localFrame?.width ?? 0) * (lhs.localFrame?.height ?? 0)
                let rhsArea = (rhs.localFrame?.width ?? 0) * (rhs.localFrame?.height ?? 0)
                return lhsArea < rhsArea
            }

        guard let identifier = candidates.first?.identifier else {
            throw ComputerUseError.invalidArguments("No fixture element contains coordinate (\(Int(point.x)), \(Int(point.y)))")
        }

        return identifier
    }

    private func visualCursorTarget(for record: ElementRecord, snapshot: AppSnapshot) -> VisualCursorTarget? {
        makeVisualCursorTarget(
            localFrame: record.localFrame,
            windowBounds: snapshot.windowBounds,
            targetWindowID: snapshot.targetWindowID,
            targetWindowLayer: snapshot.targetWindowLayer
        )
    }

    private func fixtureVisualCursorTarget(identifier: String, snapshot: AppSnapshot) -> VisualCursorTarget? {
        let record = snapshot.elements.values.first { $0.identifier == identifier }
        return record.flatMap { visualCursorTarget(for: $0, snapshot: snapshot) }
    }

    private func moveVisualCursor(to target: VisualCursorTarget?) {
        guard let target else {
            return
        }

        VisualCursorSupport.performOnMain {
            SoftwareCursorOverlay.moveCursor(to: target.point, in: target.window)
        }
    }

    private func settleVisualCursor(at target: VisualCursorTarget?) {
        guard let target else {
            return
        }

        VisualCursorSupport.performOnMain {
            SoftwareCursorOverlay.settle(at: target.point, in: target.window)
        }
    }

    private func pulseVisualCursor(at target: VisualCursorTarget?, clickCount: Int, mouseButton: MouseButtonKind) {
        guard let target else {
            return
        }

        VisualCursorSupport.performOnMain {
            SoftwareCursorOverlay.pulseClick(
                at: target.point,
                clickCount: clickCount,
                mouseButton: mouseButton,
                in: target.window
            )
        }
    }

    private func debugInputFallback(tool: String, targetDescription: String, snapshot: AppSnapshot) {
        guard inputFallbackDebugEnabled(environment: ProcessInfo.processInfo.environment) else {
            return
        }

        let appReference = snapshot.app.bundleIdentifier ?? snapshot.app.name
        fputs(
            "[memmy-computer-use] global pointer fallback tool=\(tool) app=\(appReference) target=\(targetDescription)\n",
            stderr
        )
    }

    private func debugClickDecision(_ message: @autoclosure () -> String) {
        guard inputFallbackDebugEnabled(environment: ProcessInfo.processInfo.environment) else {
            return
        }

        fputs("[memmy-computer-use] click decision \(message())\n", stderr)
    }

    private func clickDebugDescription(_ record: ElementRecord) -> String {
        let role = record.element.flatMap { stringValue(of: $0, attribute: kAXRoleAttribute) } ?? "nil"
        let actions = record.rawActions.joined(separator: ",")
        let frame = record.localFrame?.standardized.renderedLocalFrame?.replacingOccurrences(of: ",", with: "") ?? "nil"
        return "index=\(record.index) role=\(role) synthetic=\(record.isSyntheticText) actions=[\(actions)] frame=\(frame)"
    }

    private func integralScrollPageCount(_ pages: Double) -> Int? {
        let rounded = pages.rounded(.toNearestOrAwayFromZero)
        guard abs(pages - rounded) < 0.000001 else {
            return nil
        }
        return max(Int(rounded), 1)
    }

    private func performScrollEvent(
        at point: CGPoint,
        direction: String,
        pages: Double,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws {
        if snapshot.mode != .fixture {
            try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        }
        let eventPoint = inputEventPoint(fromScreenStatePoint: point)

        if globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) {
            debugInputFallback(
                tool: "scroll",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.scrollGlobally(at: eventPoint, direction: direction, pages: pages)
            return
        }

        try requirePIDInputTarget(snapshot)
        try InputSimulation.scrollTargeted(at: eventPoint, direction: direction, pages: pages, pid: snapshot.app.pid)
    }

    private func performDragEvent(
        from start: CGPoint,
        to end: CGPoint,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws -> DragDeliveryPath {
        if snapshot.mode != .fixture {
            try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        }
        let eventStart = inputEventPoint(fromScreenStatePoint: start)
        let eventEnd = inputEventPoint(fromScreenStatePoint: end)
        let path = dragDeliveryPath(environment: ProcessInfo.processInfo.environment)

        switch path {
        case .global:
            debugInputFallback(
                tool: "drag",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.dragGlobally(from: eventStart, to: eventEnd)
        case .appPost:
            try requirePIDInputTarget(snapshot)
            try InputSimulation.dragTargeted(from: eventStart, to: eventEnd, pid: snapshot.app.pid)
        }

        return path
    }

    private func performSideDiveScrollEvent(
        at point: CGPoint,
        direction: String,
        pages: Double,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws -> String {
        if snapshot.mode != .fixture {
            try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        }
        let eventPoint = inputEventPoint(fromScreenStatePoint: point)

        if globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) {
            debugInputFallback(
                tool: "scroll",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.scrollGlobally(at: eventPoint, direction: direction, pages: pages)
            return "global_pointer"
        }

        try postBoundScroll(at: eventPoint, direction: direction, pages: pages, snapshot: snapshot)
        return "app_post_pointer"
    }

    private func checkPointerMotion(_ snapshot: AppSnapshot, id: CGWindowID, bounds: CGRect,
                                    presence: inout SideDiveGesture.UserPresence,
                                    from: CGPoint, to: CGPoint? = nil) throws {
        try lockScreenState().requireUnlocked()
        let live = presence.live
        let focusedID = SnapshotBuilder.focusedWindowID(for: snapshot.app)
        let windows = onScreenWindowCaptureCandidates(pid: snapshot.app.pid)
        let destination = to ?? from
        let path = CGRect(x: min(from.x, destination.x), y: min(from.y, destination.y),
                          width: abs(destination.x - from.x) + 1, height: abs(destination.y - from.y) + 1)
        let accessories: [CGRect] = live && focusedID == nil && windows.count > 1
            ? snapshot.elements.values.compactMap { record in
                guard record.role == kAXMenuButtonRole as String, let local = record.localFrame,
                      local.minY >= 0, local.maxY <= 48 else { return nil }
                return local.offsetBy(dx: bounds.minX, dy: bounds.minY)
            } : []
        guard SideDiveGesture.matchesWindow(id: id, bounds: bounds, focused: focusedID,
                                            windows: windows, live: live, accessories: accessories, path: path)
        else { throw SideDiveInputWithheld("The target window closed, moved, resized or lost focus.") }
        try presence.check(pid: snapshot.app.pid)
    }

    private func postBoundScroll(at point: CGPoint, direction: String, pages: Double, snapshot: AppSnapshot,
                                 pixels: (dy: Int32, dx: Int32, flags: CGEventFlags)? = nil) throws {
        guard let id = snapshot.targetWindowID, let bounds = snapshot.windowBounds,
              SkyLightSPI.shared.capability.isAvailable else {
            guard pixels == nil else {
                throw ComputerUseError.stateUnavailable("Pixel scrolling requires a window-targeted gesture.")
            }
            try requirePIDInputTarget(snapshot)
            try InputSimulation.scrollTargeted(at: point, direction: direction, pages: pages, pid: snapshot.app.pid)
            return
        }
        let event = try InputSimulation.windowWheel(at: point, direction: direction, pages: pages, id: id, bounds: bounds, pixels: pixels)
        try Task.checkCancellation()
        var presence = SideDiveGesture.UserPresence()
        try checkPointerMotion(snapshot, id: id, bounds: bounds, presence: &presence, from: point)
        event.timestamp = DispatchTime.now().uptimeNanoseconds
        SideDiveDispatchClock.post { event.postToPid(snapshot.app.pid) }
        Thread.sleep(forTimeInterval: presence.live ? 1.0 / 60 : 0.1)
    }

    private func performDragEvent(
        options: SideDiveGesture.DragOptions,
        from start: CGPoint,
        to end: CGPoint,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws -> DragDeliveryPath {
        if snapshot.mode != .fixture {
            try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        }
        let eventStart = inputEventPoint(fromScreenStatePoint: start)
        let eventEnd = inputEventPoint(fromScreenStatePoint: end)
        let path = dragDeliveryPath(environment: ProcessInfo.processInfo.environment)
        if options.isExtended {
            guard path == .appPost, snapshot.targetWindowID != nil, snapshot.windowBounds != nil,
                  SkyLightSPI.shared.capability.isAvailable else {
                throw ComputerUseError.stateUnavailable("Extended drags require a window-targeted gesture.")
            }
        }

        switch path {
        case .global:
            debugInputFallback(
                tool: "drag",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.dragGlobally(from: eventStart, to: eventEnd)
        case .appPost:
            if let id = snapshot.targetWindowID, let bounds = snapshot.windowBounds,
               SkyLightSPI.shared.capability.isAvailable {
                var presence = SideDiveGesture.UserPresence()
                var gesture = options
                gesture.via = options.via.map { inputEventPoint(fromScreenStatePoint: $0) }
                let area = (gesture.via + [eventEnd]).reduce(CGRect(origin: eventStart, size: .zero)) {
                    $0.union(CGRect(origin: $1, size: .zero))
                }
                try InputSimulation.windowDrag(from: eventStart, to: eventEnd, id: id, bounds: bounds, options: gesture,
                    check: { try self.checkPointerMotion(snapshot, id: id, bounds: bounds, presence: &presence,
                        from: area.origin, to: CGPoint(x: area.maxX, y: area.maxY)) },
                    post: { $0.postToPid(snapshot.app.pid) })
            } else {
                try requirePIDInputTarget(snapshot)
                try InputSimulation.dragTargeted(from: eventStart, to: eventEnd, pid: snapshot.app.pid)
            }
        }

        return path
    }

    private func performNonAXClickFallback(
        at point: CGPoint,
        button: MouseButtonKind,
        clickCount: Int,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws {
        if snapshot.mode != .fixture {
            try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        }
        let eventPoint = inputEventPoint(fromScreenStatePoint: point)

        if button == .left, (1...2).contains(clickCount),
           let windowBounds = snapshot.windowBounds, let windowID = snapshot.targetWindowID {
            let windowPoint = CGPoint(x: eventPoint.x - windowBounds.minX, y: eventPoint.y - windowBounds.minY)
            do {
                try InputSimulation.clickWithSkyLight(
                    at: eventPoint,
                    windowPoint: windowPoint,
                    windowBounds: windowBounds,
                    windowID: windowID,
                    clickCount: clickCount,
                    pid: snapshot.app.pid,
                    includePrimer: ChromiumHostCache.shipsRenderer(snapshot.app)
                )
                return
            } catch let error as InputSimulation.UserInputYield {
                throw error
            } catch let error as SkyClickDispatchFailure {
                // A mouse-down was already sent. Switching channels here can
                // click the newly opened page or close its tab a second time.
                throw error
            } catch {
                debugClickDecision("sky_click fallback failed target=\(targetDescription)")
            }
        }

        if globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) {
            debugInputFallback(
                tool: "click",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.clickGlobally(at: eventPoint, button: button, clickCount: clickCount)
            return
        }

        try requirePIDInputTarget(snapshot)
        do {
            try InputSimulation.clickTargeted(
                at: eventPoint,
                button: button,
                clickCount: clickCount,
                pid: snapshot.app.pid
            )
        } catch let error as InputSimulation.UserInputYield {
            throw error
        } catch {
            guard globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) else {
                throw ComputerUseError.message(
                    "click could not be handled through accessibility, and global pointer fallback is disabled. Set OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 to allow physical-pointer fallback for this process."
                )
            }
        }
    }

    private func performForegroundClick(
        method: ClickMethod,
        at point: CGPoint,
        windowPoint: CGPoint,
        button: MouseButtonKind,
        clickCount: Int,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws -> ForegroundClickHandBack {
        try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        guard let windowBounds = snapshot.windowBounds, let windowID = snapshot.targetWindowID else {
            throw ComputerUseError.stateUnavailable(
                "foreground=true requires a current on-screen target window. Run get_app_state again."
            )
        }
        let eventPoint = inputEventPoint(fromScreenStatePoint: point)
        let session = try ForegroundClickSession.begin(
            targetPID: snapshot.app.pid,
            targetWindowID: windowID,
            targetWindow: snapshot.targetWindowElement,
            observedBounds: windowBounds
        )
        do {
            if method != .appPost, button == .left, (1...2).contains(clickCount) {
                debugClickDecision("requested=foreground executed=skylight_pid_post target=\(targetDescription)")
                try InputSimulation.clickWithSkyLight(
                    at: eventPoint,
                    windowPoint: windowPoint,
                    windowBounds: windowBounds,
                    windowID: windowID,
                    clickCount: clickCount,
                    pid: snapshot.app.pid,
                    beforeFirstMouseDown: session.requireReady
                )
            } else {
                debugClickDecision("requested=foreground executed=pid_post target=\(targetDescription)")
                try session.requireReady()
                try InputSimulation.clickTargeted(
                    at: eventPoint,
                    button: button,
                    clickCount: clickCount,
                    pid: snapshot.app.pid
                )
            }
            session.markClickSent()
        } catch let error as SkyClickDispatchFailure {
            session.markClickSent()
            session.end()
            throw error
        } catch {
            session.end()
            throw error
        }
        return session.end()
    }

    private func performExplicitMouseClick(
        method: ClickMethod,
        at point: CGPoint,
        windowPoint: CGPoint,
        button: MouseButtonKind,
        clickCount: Int,
        targetDescription: String,
        snapshot: AppSnapshot,
        modifierFlags: CGEventFlags = [],
        durationMS: Int = 0
    ) throws {
        if snapshot.mode != .fixture {
            try requireOnScreenTargetWindow(windowID: snapshot.targetWindowID, pid: snapshot.app.pid)
        }
        let eventPoint = inputEventPoint(fromScreenStatePoint: point)

        // A bare PID event can disappear in a background window. Stamp
        // both the native window number and its local point, without a
        // focus change, an accessibility press or a second delivery path.
        let live = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1"
        if live && method == .appPost {
            guard method == .appPost, let id = snapshot.targetWindowID, let bounds = snapshot.windowBounds,
                  CGRect(origin: .zero, size: bounds.size).contains(windowPoint) else {
                throw ComputerUseError.invalidArguments("A window-targeted click requires a live app_post point inside the observed window")
            }
            var presence = SideDiveGesture.UserPresence()
            try SideDiveGesture.click(at: eventPoint,
                                      windowLocation: windowPoint, button: button, windowID: id, flags: modifierFlags,
                                      durationMS: durationMS == 0 ? 30 : durationMS,
                                      clickCount: clickCount, check: {
                                          try self.checkPointerMotion(snapshot, id: id, bounds: bounds, presence: &presence, from: eventPoint)
                                      },
                                      post: { $0.postToPid(snapshot.app.pid) })
            return
        }

        switch method {
        case .appPost:
            debugClickDecision("requested=app_post executed=pid_post target=\(targetDescription)")
            try requirePIDInputTarget(snapshot)
            try InputSimulation.clickTargeted(
                at: eventPoint,
                button: button,
                clickCount: clickCount,
                pid: snapshot.app.pid
            )
        case .skyClick:
            guard let windowBounds = snapshot.windowBounds, let windowID = snapshot.targetWindowID else {
                throw ComputerUseError.stateUnavailable(
                    "click_method 'sky_click' requires a current on-screen target window. Run get_app_state again."
                )
            }
            debugClickDecision("requested=sky_click executed=skylight_pid_post target=\(targetDescription)")
            try InputSimulation.clickWithSkyLight(
                at: eventPoint,
                windowPoint: windowPoint,
                windowBounds: windowBounds,
                windowID: windowID,
                clickCount: clickCount,
                pid: snapshot.app.pid,
                includePrimer: ChromiumHostCache.shipsRenderer(snapshot.app)
            )
        case .global:
            guard globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) else {
                throw ComputerUseError.message(
                    "click_method 'global' requires OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 because it may move the system pointer and change foreground focus"
                )
            }
            debugClickDecision("requested=global executed=global_hid target=\(targetDescription)")
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.clickGlobally(at: eventPoint, button: button, clickCount: clickCount)
        case .auto, .accessibility:
            throw ComputerUseError.message(
                "click_method '\(method.rawValue)' is not a direct mouse event method"
            )
        }
    }

    private func snapshotResult(for snapshot: AppSnapshot, style: SnapshotTextStyle, stateChanged: Bool = false) -> ToolCallResult {
        var content = [ToolResultContentItem.text(snapshot.renderedText(style: style))]
        if let screenshotPNGData = snapshot.screenshotPNGData {
            content.append(.pngImage(screenshotPNGData))
        } else if snapshot.mode == .accessibility && !PermissionDiagnostics.current().screenCaptureGranted {
            content.append(.text("Screenshot omitted: Memmy needs Screen Recording permission for images. The accessibility tree and available actions still work."))
        }
        var stateMetadata: [String: Any] = ["pid": Int(snapshot.app.pid),
            "availableWindows": snapshot.availableWindows.map(\.metadata)]
        if let windowID = snapshot.targetWindowID { stateMetadata["targetWindowID"] = Int(windowID) }
        stateMetadata["relatedWindowIDs"] = Set(snapshot.relatedWindowIDs)
            .filter { $0 != snapshot.targetWindowID && $0 > 0 }.sorted().prefix(64).map { Int($0) }
        if let observationID = snapshot.observationID { stateMetadata["observationID"] = observationID }
        if ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SIDE_DIVE"] == "1", let bounds = snapshot.windowBounds, !bounds.isEmpty, !bounds.isInfinite {
            stateMetadata["windowFrame"] = [bounds.minX, bounds.minY, bounds.width, bounds.height]
            if let editor = liveEditor.observe(snapshot) {
                stateMetadata["liveEditor"] = editor
                // Read only the edited bit of this document's own close button.
                // Do not infer a clean document when the attribute is absent.
                if let window = snapshot.targetWindowElement,
                   let close = AXWindowIdentity.copyElement(window, attribute: kAXCloseButtonAttribute),
                   AXWindowIdentity.contains(close, in: window) {
                    var flag: CFTypeRef?
                    if AXUIElementCopyAttributeValue(close, kAXEditedAttribute as CFString, &flag) == .success,
                       let flag, CFGetTypeID(flag) == CFBooleanGetTypeID(), let edited = flag as? Bool {
                        stateMetadata["liveDocumentEdited"] = edited
                    }
                }
            }
            var scrollBars: [String: [String: Any]] = [:]
            var frames: [String: [CGFloat]] = [:]
            var controls: [String: [String: Any]] = [:]
            for (index, element) in snapshot.elements where index < 2500 {
                if let command = element.visibleMenuCommand {
                    controls[String(index)] = command.control
                    continue
                }
                if let title = SideDiveMenu.unframedBar(element) {
                    controls[String(index)] = ["role": kAXMenuBarItemRole as String, "title": title,
                                               "disabled": false, "press": true]
                    continue
                }
                guard let frame = element.localFrame, !frame.isEmpty, !frame.isInfinite,
                      frame.minX.isFinite, frame.minY.isFinite, frame.width.isFinite, frame.height.isFinite else { continue }
                frames[String(index)] = [frame.minX, frame.minY, frame.width, frame.height]
                if let value = element.scrollValue, scrollBars.count < 32 {
                    var bar: [String: Any] = ["value": value, "vertical": frame.height > frame.width]
                    if let knob = element.scrollThumb {
                        bar["thumb"] = [knob.minX, knob.minY, knob.width, knob.height]
                    }
                    scrollBars[String(index)] = bar
                }
                if let visible = element.visibleText {
                    stateMetadata["visibleText"] = ["index": String(index), "start": visible.start, "end": visible.end,
                                                    "excerpt": visible.excerpt]
                }
                if let role = element.role, let label = element.controlLabel, !label.isEmpty, label.utf8.count <= 256 {
                    controls[String(index)] = ["role": role, "title": label, "disabled": element.controlDisabled,
                                               "press": element.rawActions.contains(kAXPressAction as String)]
                    if let state = element.toggleState { controls[String(index)]?["toggleState"] = state }
                }
            }
            if !scrollBars.isEmpty { stateMetadata["scrollBars"] = scrollBars }
            stateMetadata["elementFrames"] = frames
            stateMetadata["controls"] = controls
            // The host can surrender its own launcher key before planning
            // against a sheet. This hint does not authorize an input.
            if !stateChanged, case .attached(let path) = snapshot.liveSheet,
               let window = snapshot.targetWindowID, path.first?.id == window,
               let observation = snapshot.observationID, !observation.isEmpty,
               snapshot.liveSheet?.current(in: snapshot) == true {
                var attached: [String: Any] = ["pid": Int(snapshot.app.pid), "observationID": observation,
                                               "windows": path.map { Int($0.id) }]
                if let name = snapshot.liveSaveName(controls: controls) { attached["saveNameIndex"] = name }
                stateMetadata["liveSheet"] = attached
            }
            if !stateChanged, let focus = snapshot.liveFocusMetadata(controls: controls) {
                stateMetadata["liveFocus"] = focus
            }
        }
        if stateChanged {
            stateMetadata["stateChanged"] = true
            stateMetadata["noActionDispatched"] = true
        }
        return ToolCallResult(content: content, metadata: ["memmyComputerUse": stateMetadata])
    }
}
