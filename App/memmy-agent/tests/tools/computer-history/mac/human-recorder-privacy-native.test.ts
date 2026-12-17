import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { recorderSource as source } from "./native-privacy-fixture.js";

const swiftModuleCache = fs.mkdtempSync(path.join(os.tmpdir(), "recorder-privacy-swift-cache-"));
afterAll(() => fs.rmSync(swiftModuleCache, { recursive: true, force: true }));
function production(from: string, until: string): string {
  return source.slice(source.indexOf(from), source.indexOf(until, source.indexOf(from)));
}
function runSwift(body: string): Record<string, any> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "recorder-privacy-native-"));
  try {
    const script = path.join(directory, "privacy.swift");
    fs.writeFileSync(script, `import Foundation\nimport Dispatch\nimport CoreFoundation\n${body}`);
    return JSON.parse(execFileSync("swift", ["-module-cache-path",
      swiftModuleCache, script], { encoding: "utf8", timeout: 60_000 }));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// All AX objects and calls below are synthetic. These fixtures execute the
// production Swift functions without loading an app, installing a tap, or
// requesting permissions. No live browser/user content is used.
const axFixture = `
typealias CFString = String
typealias CFTypeRef = Any
let kAXTitleAttribute = "title", kAXDescriptionAttribute = "description", kAXRoleAttribute = "role"
let kAXSubroleAttribute = "subrole", kAXIdentifierAttribute = "identifier", kAXChildrenAttribute = "children"
let kAXWindowAttribute = "window", kAXParentAttribute = "parent", kAXValueAttribute = "value"
let kAXFocusedWindowAttribute = "focusedWindow", kAXMainWindowAttribute = "mainWindow"
let kAXSelectedTextAttribute = "selectedText", kAXSelectedTextRangeAttribute = "selectedRange"
enum AXResult { case success, attributeUnsupported, noValue, cannotComplete }
final class AXUIElement {
  var fields: [String: Any]
  var pid: pid_t
  var childrenError: AXResult?
  var idError: AXResult?
  var childrenDelay: TimeInterval = 0
  init(_ role: String, title: String? = nil, children: [AXUIElement] = [], pid: pid_t = 1) {
    self.pid = pid; fields = ["role": role, "children": children]
    if let title { fields["title"] = title }
  }
}
func CFEqual(_ lhs: AXUIElement, _ rhs: AXUIElement) -> Bool { lhs === rhs }
func axElement(_ value: Any?) -> AXUIElement? { value as? AXUIElement }
func AXUIElementSetMessagingTimeout(_ element: AXUIElement, _ timeout: Double) {}
var labelReads = 0, selectedReads = 0
var trackedLabelReads = 0
var mutateLabel: (() -> Void)?
var mutateSelection: (() -> Void)?
func accessibilityString(_ element: AXUIElement, _ attribute: String, maxCharacters: Int = 240) -> String? {
  if attribute == kAXTitleAttribute || attribute == kAXDescriptionAttribute {
    labelReads += 1
    if element.fields["tracked"] as? Bool == true {
      trackedLabelReads += 1
      if let mutation = mutateLabel { mutateLabel = nil; mutation() }
    }
  }
  if attribute == kAXSelectedTextAttribute {
    selectedReads += 1
    if let mutateSelection { mutateSelection(); selfClearSelectionMutation() }
  }
  return (element.fields[attribute] as? String).map { String($0.prefix(maxCharacters)) }
}
func selfClearSelectionMutation() { mutateSelection = nil }
func accessibilityValueString(_ element: AXUIElement) -> String? { element.fields["value"] as? String }
func AXUIElementCopyAttributeValue(_ element: AXUIElement, _ attribute: String, _ value: inout Any?) -> AXResult {
  if attribute == "AXDOMIdentifier", let error = element.idError { return error }
  if attribute == kAXChildrenAttribute, element.childrenDelay > 0 { Thread.sleep(forTimeInterval: element.childrenDelay) }
  if attribute == kAXChildrenAttribute, let error = element.childrenError { return error }
  value = element.fields[attribute]
  return value == nil ? .attributeUnsupported : .success
}
func copyAXAttribute(_ element: AXUIElement, _ attribute: String, _ value: inout Any?) -> AXResult { AXUIElementCopyAttributeValue(element, attribute, &value) }
func prepareAXQuery(_ element: AXUIElement, timeout: TimeInterval = 0.05) -> Bool { true }
func emitRecorderDiagnostic(code: String, count: Int? = nil, minimumInterval: TimeInterval = 10) {}
let historyWorkSessionKey = "FixtureWorkSession"
var lastTreeKey: String?, lastTreeAt: Date?
func resetAXSamplingCache() { lastTreeKey = nil; lastTreeAt = nil }
func AXUIElementGetPid(_ element: AXUIElement, _ pid: inout pid_t) -> AXResult { pid = element.pid; return .success }
var current = AXUIElement("AXWindow", title: "Public page")
var frontPid: pid_t = 1
var frontBundle = "com.google.Chrome"
var focusedWindowAvailable = true
final class RunningApplication { var processIdentifier: pid_t { frontPid } }
final class NSWorkspace {
  static let shared = NSWorkspace()
  var frontmostApplication: RunningApplication? { RunningApplication() }
}
func applicationPayload() -> [String: Any] { ["pid": frontPid, "bundleId": frontBundle] }
func AXUIElementCreateApplication(_ pid: pid_t) -> AXUIElement {
  let app = AXUIElement("AXApplication", pid: pid)
  if focusedWindowAvailable { app.fields["focusedWindow"] = current }
  app.fields["mainWindow"] = current
  return app
}
let browserBundleIds: Set<String> = ["com.google.Chrome", "com.microsoft.edgemac", "com.apple.Safari"]
var pageUrl: String? = "https://public.example/"
func browserPage(window: AXUIElement) -> (url: String?, title: String?) { (pageUrl, nil) }
func quickPageUrl(_ window: AXUIElement) -> String? { nil }
func address() -> AXUIElement { AXUIElement("AXTextField", title: "地址和搜索栏") }
func normalToolbar() -> AXUIElement { AXUIElement("AXToolbar", children: [address(), AXUIElement("AXButton", title: "您")]) }
`;

const browserFixture = `${axFixture}
${production("let privateWindowTitleMarkers", "struct FocusSnapshot")}
${production("func currentWindow(", "func refreshFocusedElement(")}
`;

test.runIf(process.platform === "darwin")("shared recorder requires matching native browser controls and a normal window", () => {
  const result = runSwift(`${browserFixture}
// Chrome and Edge 159 expose the same respective control IDs in regular and private windows.
func control(_ role: String, _ id: String, _ title: String = "", _ children: [AXUIElement] = []) -> AXUIElement {
  let element = AXUIElement(role, title: title, children: children)
  element.fields["AXDOMIdentifier"] = id
  if role == "AXButton" { element.fields["AXPopupValue"] = "menu" }
  return element
}
func toolbar(_ children: [AXUIElement]) -> AXUIElement { control("AXToolbar", "view_1000", "", children) }
let chromeAddress = AXUIElement("AXGroup", children: [control("AXTextField", "view_1012", "地址和搜索栏")])
let edgeAddress = AXUIElement("AXGroup", children: [control("AXTextField", "view_1017", "地址和搜索栏")])
let work = control("AXButton", "view_1018", "Work")
let profile = control("AXButton", "view_1009", "用户配置 1 个人资料，请登录")
let chrome = toolbar([chromeAddress, work])
let edge = toolbar([edgeAddress, profile])
var captured: [String: Bool] = [:]
func check(_ name: String, _ children: [AXUIElement], edge: Bool = false, title: String? = nil, isPrivate: Bool = false) {
  current = AXUIElement("AXWindow", title: title ?? (edge ? "Demo - Microsoft Edge" : "Demo - Google Chrome"), children: children)
  let payload = currentWindow(pid: 1, bundleId: edge ? "com.microsoft.edgemac" : "com.google.Chrome").payload
  if isPrivate { precondition(payload["privateBrowsing"] as? Bool == true, name) }
  captured[name] = payload["browser"] as? Bool == true && payload["privateBrowsing"] == nil && payload["privateBrowsingUnknown"] == nil
}
let you = control("AXButton", "view_1018", "您")
let primary = toolbar([chromeAddress, you])
check("default", [primary])
check("legacy", [normalToolbar()])
check("unexpectedSuffix", [primary], title: "Page - Google Chrome (Gast)")
check("legacyUnexpectedSuffix", [normalToolbar()], title: "Page - Google Chrome (Gast)")
check("wrongDefaultID", [toolbar([chromeAddress, control("AXButton", "view_1001", "You")])])
check("wrongDefaultAddress", [toolbar([edgeAddress, you])])
check("wrongToolbar", [control("AXToolbar", "view_999", "", [chromeAddress, you])])
check("partialIDs", [AXUIElement("AXToolbar", children: [address(), you])])
let oldProfile = AXUIElement("AXButton", title: "You")
let oldControls = AXUIElement("AXToolbar", children: [address(), oldProfile])
oldProfile.idError = .cannotComplete
check("readError", [oldControls])
oldProfile.idError = .noValue
check("noValue", [oldControls])
oldProfile.idError = nil
oldControls.idError = .cannotComplete
check("toolbarError", [oldControls])
you.fields.removeValue(forKey: "AXPopupValue")
check("noMenu", [primary])
you.fields["AXPopupValue"] = "menu"
check("named", [chrome])
check("edge", [edge], edge: true)
check("privateCloud", [chrome], title: "Private Cloud - Google Chrome")
check("anonymousSurvey", [edge], edge: true, title: "Anonymous Survey - Microsoft Edge")
check("privateCloudNoAvatar", [toolbar([chromeAddress])], title: "Private Cloud - Google Chrome")
check("surveyUnknownMode", [edge], edge: true, title: "Anonymous Survey - Microsoft Edge (Other)")
check("explicitPrivate", [chrome], title: "Private Cloud [Private] - Google Chrome", isPrivate: true)
check("explicitBrowsing", [edge], edge: true, title: "Private Browsing - Microsoft Edge", isPrivate: true)
check("privateCloudIncognito", [chrome], title: "Private Cloud - Google Chrome (Incognito)", isPrivate: true)
check("surveyInPrivate", [edge], edge: true, title: "Anonymous Survey - Microsoft Edge (InPrivate)", isPrivate: true)
check("surveyGuest", [edge], edge: true, title: "Anonymous Survey - Microsoft Edge (Guest)", isPrivate: true)
let otherBrowser = AXUIElement("AXWindow", title: "Private Cloud - Google Chrome", children: [normalToolbar()])
precondition(frontWindowIsPrivate(window: otherBrowser, bundleId: "com.apple.Safari") == true)
check("guestPage", [primary], title: "Calendar (Guest) - Google Chrome")
check("guestPageCN", [edge], edge: true, title: "会议（访客） - Microsoft Edge")
check("guestName", [toolbar([chromeAddress, control("AXButton", "view_1018", "Guest Relations")])])
check("unrelatedButton", [toolbar([chromeAddress, work, control("AXButton", "view_1020", "Guest")])])
check("incognitoTitle", [chrome], title: "Demo - Google Chrome（无痕）")
check("inPrivateTitle", [edge], edge: true, title: "Demo - Microsoft Edge (InPrivate)")
check("incognitoButton", [toolbar([chromeAddress, control("AXButton", "view_1018", "无痕模式")])])
check("inPrivateButton", [toolbar([edgeAddress, control("AXButton", "view_1009", "InPrivate 浏览")])], edge: true)
check("guest", [chrome], title: "Demo - Google Chrome（访客）", isPrivate: true)
check("edgeGuest", [edge], edge: true, title: "Demo - Microsoft Edge (来宾)", isPrivate: true)
check("guestWithStaleProfile", [normalToolbar()], title: "Demo - Google Chrome (Guest)", isPrivate: true)
check("guestButton", [toolbar([edgeAddress, control("AXButton", "view_1009", "来宾个人资料")])], edge: true, isPrivate: true)
check("guestButtonCN", [toolbar([chromeAddress, control("AXButton", "view_1018", "访客")])], isPrivate: true)
let suffix = " - Google Chrome"
let prefix = String(repeating: "A", count: 240 - suffix.count) + suffix
check("truncated", [chrome], title: prefix + "（无痕）")
check("missing", [toolbar([chromeAddress])])
check("wrongButton", [toolbar([chromeAddress, control("AXButton", "view_1001", "Work")])])
check("wrongAddress", [toolbar([edgeAddress, work])])
check("nested", [toolbar([chromeAddress, AXUIElement("AXGroup", children: [work])])])
check("page", [AXUIElement("AXWebArea", children: [chrome])])
check("separate", [toolbar([chromeAddress]), toolbar([work])])
let unreadable = AXUIElement("AXGroup")
unreadable.childrenError = .cannotComplete
check("partial", [toolbar([chromeAddress, work, unreadable])])
print(String(data: try JSONSerialization.data(withJSONObject: captured), encoding: .utf8)!)
`);
  assert.deepEqual(result, {
    default: true, legacy: true, named: true, edge: true,
    privateCloud: true, anonymousSurvey: true, privateCloudNoAvatar: false, surveyUnknownMode: false,
    explicitPrivate: false, explicitBrowsing: false, privateCloudIncognito: false, surveyInPrivate: false, surveyGuest: false,
    unexpectedSuffix: false, legacyUnexpectedSuffix: false, wrongDefaultID: false, wrongDefaultAddress: false,
    wrongToolbar: false, partialIDs: false, readError: false, noValue: false, toolbarError: false, noMenu: false,
    guestPage: true, guestPageCN: true, guestName: true, unrelatedButton: true,
    incognitoTitle: false, inPrivateTitle: false, incognitoButton: false, inPrivateButton: false,
    guest: false, edgeGuest: false, guestWithStaleProfile: false, guestButton: false, guestButtonCN: false,
    truncated: false, missing: false, wrongButton: false, wrongAddress: false,
    nested: false, page: false, separate: false, partial: false,
  });
}, 65_000);

test.runIf(process.platform === "darwin")("private and unfocused browser windows cannot authorize capture", () => {
  const result = runSwift(`${browserFixture}
var outcomes: [String: Any] = [:]
current = AXUIElement("AXWindow", title: "Page (Incognito)", children: [AXUIElement("AXToolbar", children: [address(), AXUIElement("AXButton", title: "无痕模式")])])
outcomes["privateLooking"] = currentWindow(pid: 1, bundleId: "com.google.Chrome").payload
focusedWindowAvailable = false
let fallback = currentWindow(pid: 1, bundleId: "com.google.Chrome")
outcomes["focusedUnavailable"] = fallback.payload
outcomes["focusedUnavailableHasWindow"] = fallback.element != nil
focusedWindowAvailable = true
outcomes["nativeApp"] = currentWindow(pid: 1, bundleId: "com.example.Editor").payload
print(String(data: try JSONSerialization.data(withJSONObject: outcomes), encoding: .utf8)!)
`);
  assert.equal(result.privateLooking.privateBrowsing, true);
  assert.deepEqual(result.focusedUnavailable, { browser: true, privateBrowsingUnknown: true });
  assert.equal(result.focusedUnavailableHasWindow, false);
  assert.deepEqual(result.nativeApp, { title: "Page (Incognito)" });
}, 65_000);

test.runIf(process.platform === "darwin")("queued browser keyboard input never borrows another same-app window's field", () => {
  const result = runSwift(`${browserFixture}
${production("func nodePayload(", "let interactiveFocusRoles:")}
${production("let keyNames:", "func characters(")}
let axStateLock = NSLock()
var observedPid: pid_t? = 1
var focusedElementCache: AXUIElement?
var focusedElementGeneration: UInt64 = 0
var focusedNotificationsAvailable = true
${production("struct FocusSnapshot", "func applicationEnvelope(")}
struct CGPoint { var x: Double; var y: Double }
enum EventType { case leftMouseDown, rightMouseDown, leftMouseUp, keyDown, scrollWheel, tapDisabledByTimeout, tapDisabledByUserInput, other }
enum EventField { case mouseEventClickState, keyboardEventKeycode }
final class CGEvent {
  let timestamp = DispatchTime.now().uptimeNanoseconds
  let location = CGPoint(x: 0, y: 0)
  let text: String
  init(_ text: String) { self.text = text }
  func getIntegerValueField(_ field: EventField) -> Int64 { 0 }
  static func tapEnable(tap: Int, enable: Bool) {}
}
typealias CGEventTapCallBack = (Int, EventType, CGEvent, Any?) -> Unmanaged<CGEvent>?
func AXUIElementCreateSystemWide() -> AXUIElement { AXUIElement("AXApplication") }
func AXUIElementCopyElementAtPosition(_ system: AXUIElement, _ x: Float, _ y: Float, _ element: inout AXUIElement?) -> AXResult { .noValue }
func modifierList(_ event: CGEvent) -> [String] { [] }
func requestScrollSample(application: [String: Any], occurredAt: Date = Date()) {}
func characters(from event: CGEvent) -> String { event.text }
func secureInputActive() -> Bool { false }
let separatelyAuthorizedSourceBundleIds: Set<String> = []
func weChatRecipients() -> [String: String] { [:] }
func excludesUnconsentedWeChat(_ app: [String: Any]) -> Bool { false }
func isSeparatelyAuthorizedSource(_ app: [String: Any]) -> Bool { false }
let emitLock = NSLock()
var historySessionId: UInt64 = 1
let enrichmentQueue = DispatchQueue(label: "native-keyboard-fixture")
func enqueueEnrichment(key: String? = nil, _ work: @escaping () -> Void) { enrichmentQueue.async(execute: work) }
let enrichmentQueueKey = DispatchSpecificKey<Bool>()
enrichmentQueue.setSpecific(key: enrichmentQueueKey, value: true)
var eventTap: Int?
var dragOrigin: (occurredAt: Date, point: CGPoint, target: [String: Any], pid: pid_t, window: AXUIElement, url: String?)?
var emitted: [[String: Any]] = []
func timestamp() -> String { "2026-10-09T00:00:00Z" }
func nextEventId() -> String { "synthetic-event" }
func applicationEnvelope(_ app: [String: Any]) -> [String: Any] { app }
func emit(_ payload: [String: Any], expectedSession: UInt64? = nil) { emitted.append(payload) }
${production("enum AXSnapshotAttempt", "// A throttled call")}
func axSnapshot(window: AXUIElement, windowKey: String, eventId: String, deduplicate: Bool = false) -> AXSnapshotAttempt? { nil }
${production("func emitEvent(", "func currentWindow(")}
${production("func resolveTarget(", "func modifierList(")}
${production("let callback:", "// MARK: - Entry point")}
let firstWindow = AXUIElement("AXWindow", title: "First page - Google Chrome", children: [normalToolbar()])
let otherWindow = AXUIElement("AXWindow", title: "Other page")
let firstField = AXUIElement("AXTextField", title: "Search")
firstField.fields["window"] = firstWindow; firstField.fields["tracked"] = true
let otherField = AXUIElement("AXTextField", title: "OTHER_WINDOW_FIELD")
otherField.fields["window"] = otherWindow; otherField.fields["tracked"] = true
current = otherWindow; focusedElementCache = otherField
let entered = DispatchSemaphore(value: 0), release = DispatchSemaphore(value: 0)
enrichmentQueue.async { entered.signal(); release.wait() }; entered.wait()
_ = callback(0, .keyDown, CGEvent("typed before the switch"), nil)
current = firstWindow
// The browser PID and focus generation are unchanged: its delayed focus
// notification has not arrived yet. The other window's field must not label it.
release.signal(); enrichmentQueue.sync {}
var outcomes: [String: Any] = ["staleFocusInput": emitted, "staleFieldReads": trackedLabelReads]
emitted.removeAll(); focusedElementCache = firstField
_ = callback(0, .keyDown, CGEvent("query"), nil); enrichmentQueue.sync {}
outcomes["normalKeyboard"] = emitted
emitted.removeAll(); focusedElementCache = nil
_ = callback(0, .keyDown, CGEvent("browser input"), nil); enrichmentQueue.sync {}
outcomes["unknownBrowserFocus"] = emitted
emitted.removeAll(); focusedElementCache = firstField
mutateLabel = { current = otherWindow }
_ = callback(0, .keyDown, CGEvent("SWITCHED_DURING_TARGET_READ"), nil); enrichmentQueue.sync {}
outcomes["switchDuringTargetRead"] = emitted
emitted.removeAll(); current = firstWindow; frontBundle = "com.example.Editor"; focusedElementCache = nil
_ = callback(0, .keyDown, CGEvent("ordinary editor input"), nil); enrichmentQueue.sync {}
outcomes["ordinaryEditorUnknownFocus"] = emitted
print(String(data: try JSONSerialization.data(withJSONObject: outcomes), encoding: .utf8)!)
`);
  assert.deepEqual(result.staleFocusInput, []);
  assert.equal(result.staleFieldReads, 0);
  assert.equal(result.normalKeyboard.length, 1);
  assert.equal(result.normalKeyboard[0].keyboard.text, "query");
  assert.equal(result.normalKeyboard[0].keyboard.target.title, "Search");
  assert.deepEqual(result.unknownBrowserFocus, []);
  assert.deepEqual(result.switchDuringTargetRead, []);
  assert.equal(result.ordinaryEditorUnknownFocus.length, 1);
  assert.deepEqual(result.ordinaryEditorUnknownFocus[0].keyboard.target, { role: "AXUnknown" });
}, 65_000);

test.runIf(process.platform === "darwin")("native hits and selections verify actual app/window ownership before reading labels or text", () => {
  const result = runSwift(`${browserFixture}
${production("func nodePayload(", "let interactiveFocusRoles:")}
struct CGPoint { var x: Double; var y: Double }
var hit: AXUIElement?
func AXUIElementCreateSystemWide() -> AXUIElement { AXUIElement("AXApplication") }
func AXUIElementCopyElementAtPosition(_ system: AXUIElement, _ x: Float, _ y: Float, _ element: inout AXUIElement?) -> AXResult {
  element = hit; return hit == nil ? .noValue : .success
}
typealias AXValue = AXUIElement
enum AXValueType { case cfRange }
func CFGetTypeID(_ value: Any) -> Int { 0 }
func AXValueGetTypeID() -> Int { 1 }
func AXValueGetValue(_ value: AXValue, _ kind: AXValueType, _ range: inout CFRange) -> Bool { false }
let enrichmentQueue = DispatchQueue(label: "native-selection-fixture")
func enqueueEnrichment(key: String? = nil, _ work: @escaping () -> Void) { enrichmentQueue.async(execute: work) }
var secure = false
func secureInputActive() -> Bool { secure }
let separatelyAuthorizedSourceBundleIds: Set<String> = []
func weChatRecipients() -> [String: String] { [:] }
func excludesUnconsentedWeChat(_ app: [String: Any]) -> Bool { false }
var emitted: [[String: Any]] = []
func emitEvent(kind: String, occurredAt: Date = Date(), application: [String: Any]? = nil, expectedWindow: AXUIElement? = nil, expectedUrl: String? = nil, extra: [String: Any]) {
  var event = extra; event["kind"] = kind; emitted.append(event)
}
${production("func emitSelectionChanged(", "// MARK: - Accessibility tree snapshots")}
frontBundle = "com.example.Editor"
let window = AXUIElement("AXWindow", title: "Public document")
current = window
let field = AXUIElement("AXTextField", title: "Public field")
field.fields["window"] = window; field.fields["selectedText"] = "Permitted selection"
let otherWindow = AXUIElement("AXWindow", title: "PRIVATE_OTHER_WINDOW_TITLE")
let otherField = AXUIElement("AXTextField", title: "PRIVATE_OTHER_WINDOW_FIELD")
otherField.fields["window"] = otherWindow; otherField.fields["selectedText"] = "PRIVATE_OTHER_WINDOW_SELECTION"
let foreign = AXUIElement("AXTextField", title: "PRIVATE_OTHER_APP_FIELD", pid: 2)
foreign.fields["window"] = window; foreign.fields["selectedText"] = "PRIVATE_OTHER_APP_SELECTION"
let dock = AXUIElement("AXDockItem", title: "PRIVATE_MINIMIZED_WINDOW_TITLE")
dock.fields["subrole"] = "AXMinimizedWindowDockItem"; dock.fields["window"] = window
var outcomes: [String: Any] = [:]
for (name, candidate) in [("foreign", foreign), ("backgroundWindow", otherField), ("dock", dock)] {
  hit = candidate; labelReads = 0
  let result = accessibilityHit(at: CGPoint(x: 1, y: 1), expectedPid: 1, expectedWindow: window)
  outcomes[name] = ["accepted": result != nil, "labelReads": labelReads]
}
hit = field
outcomes["normalHit"] = accessibilityHit(at: CGPoint(x: 1, y: 1), expectedPid: 1, expectedWindow: window)?.payload as Any? ?? NSNull()
selectedReads = 0
emitSelectionChanged(foreign); emitSelectionChanged(otherField); enrichmentQueue.sync {}
outcomes["rejectedSelectionsRead"] = selectedReads
emitSelectionChanged(field); enrichmentQueue.sync {}
outcomes["permittedSelection"] = emitted
emitted.removeAll()
field.fields["selectedText"] = String(repeating: "a", count: 500)
emitSelectionChanged(field); enrichmentQueue.sync {}
outcomes["longSelectionLength"] = (emitted.last?["selection"] as? [String: Any])?["selectedText"] as? String ?? ""
emitted.removeAll()
let passwordField = AXUIElement("AXSecureTextField", title: "PASSWORD_FIELD_TITLE")
passwordField.fields["window"] = window; passwordField.fields["selectedText"] = "PASSWORD_SELECTION"
selectedReads = 0
emitSelectionChanged(passwordField); enrichmentQueue.sync {}
outcomes["passwordSelectionRead"] = selectedReads
mutateSelection = { current = otherWindow }
emitSelectionChanged(field); enrichmentQueue.sync {}
outcomes["changedDuringRead"] = emitted
current = window; secure = true
selectedReads = 0
emitSelectionChanged(field); enrichmentQueue.sync {}
outcomes["secureSelectionRead"] = selectedReads
secure = false; frontBundle = "com.google.Chrome"; field.fields["selectedText"] = "Browser selection"
window.fields["title"] = "Public document - Google Chrome"
window.fields["children"] = [normalToolbar()]
selectedReads = 0; emitted.removeAll()
emitSelectionChanged(field); enrichmentQueue.sync {}
outcomes["browserSelectionRead"] = selectedReads
outcomes["browserSelection"] = emitted
print(String(data: try JSONSerialization.data(withJSONObject: outcomes), encoding: .utf8)!)
`);
  for (const name of ["foreign", "backgroundWindow", "dock"]) {
    assert.deepEqual(result[name], { accepted: false, labelReads: 0 }, name);
  }
  assert.equal(result.normalHit.title, "Public field");
  assert.equal(result.rejectedSelectionsRead, 0);
  assert.equal(result.permittedSelection.length, 1);
  assert.equal(result.permittedSelection[0].selection.selectedText, "Permitted selection");
  assert.equal(result.longSelectionLength.length, 500);
  assert.equal(result.passwordSelectionRead, 0);
  assert.deepEqual(result.changedDuringRead, []);
  assert.equal(result.secureSelectionRead, 0);
  assert.equal(result.browserSelectionRead, 1);
  assert.equal(result.browserSelection.length, 1);
  assert.equal(result.browserSelection[0].selection.selectedText, "Browser selection");
}, 65_000);

test.runIf(process.platform === "darwin")("native event emission discards snapshots after same-app window or URL changes", () => {
  const result = runSwift(`${axFixture}
let emitLock = NSLock()
var historySessionId: UInt64 = 1
let enrichmentQueue = DispatchQueue(label: "native-emission-fixture")
func enqueueEnrichment(key: String? = nil, _ work: @escaping () -> Void) { enrichmentQueue.async(execute: work) }
let enrichmentQueueKey = DispatchSpecificKey<Bool>()
enrichmentQueue.setSpecific(key: enrichmentQueueKey, value: true)
var emitted: [[String: Any]] = []
var snapshotReads = 0
var switchAppDuringSnapshot = false
func timestamp() -> String { "2026-10-09T00:00:00Z" }
func nextEventId() -> String { "synthetic-event" }
let separatelyAuthorizedSourceBundleIds: Set<String> = []
func weChatRecipients() -> [String: String] { [:] }
func excludesUnconsentedWeChat(_ app: [String: Any]) -> Bool { false }
func applicationEnvelope(_ app: [String: Any]) -> [String: Any] { app }
func emit(_ payload: [String: Any], expectedSession: UInt64? = nil) { emitted.append(payload) }
${production("enum AXSnapshotAttempt", "// A throttled call")}
func axSnapshot(window: AXUIElement, windowKey: String, eventId: String, deduplicate: Bool = false) -> AXSnapshotAttempt? {
  snapshotReads += 1; lastTreeKey = windowKey; lastTreeAt = Date()
  if switchAppDuringSnapshot { frontPid = 2 }
  return .snapshot(["mode": "fullTree", "text": "SYNTHETIC_TREE"])
}
typealias Context = (payload: [String: Any], element: AXUIElement?)
var contexts: [Context] = []
func currentWindow(pid: pid_t, bundleId: String) -> Context { contexts.count > 1 ? contexts.removeFirst() : contexts[0] }
${production("func emitEvent(", "func currentWindow(")}
let a = AXUIElement("AXWindow"), b = AXUIElement("AXWindow")
let normal: [String: Any] = ["browser": true, "url": "https://public.example/"]
var outcomes: [String: Any] = [:]
func scenario(_ name: String, first: Context, latest: Context, switchApp: Bool = false) {
  contexts = [first, latest]; emitted.removeAll(); frontPid = 1
  snapshotReads = 0; switchAppDuringSnapshot = switchApp
  lastTreeKey = "previous"; lastTreeAt = Date()
  enrichmentQueue.sync { emitEvent(kind: "mouse.click", extra: [:]) }
  outcomes[name] = ["emitted": emitted.count, "snapshotReads": snapshotReads, "baselineCleared": lastTreeKey == nil && lastTreeAt == nil]
}
scenario("normal", first: (normal, a), latest: (normal, a))
for flag in ["privateBrowsing", "privateBrowsingUnknown"] {
  let blocked: [String: Any] = ["browser": true, "url": "https://public.example/", flag: true]
  scenario(flag, first: (blocked, a), latest: (normal, a))
  scenario(flag + "DuringRead", first: (normal, a), latest: (blocked, a))
  let unclassified: [String: Any] = ["url": "https://public.example/", flag: true]
  scenario(flag + "WithoutBrowserMarker", first: (normal, a), latest: (unclassified, a))
}
scenario("samePidOtherWindow", first: (normal, a), latest: (normal, b))
scenario("navigation", first: (normal, a), latest: (["browser": true, "url": "https://other.example/"], a))
scenario("appSwitchDuringRead", first: (normal, a), latest: (normal, a), switchApp: true)
print(String(data: try JSONSerialization.data(withJSONObject: outcomes), encoding: .utf8)!)
`);
  assert.equal(result.normal.emitted, 1);
  assert.equal(result.normal.snapshotReads, 1);
  for (const flag of ["privateBrowsing", "privateBrowsingUnknown"]) {
    assert.deepEqual(result[flag], { emitted: 0, snapshotReads: 0, baselineCleared: true });
    assert.deepEqual(result[flag + "DuringRead"], { emitted: 0, snapshotReads: 1, baselineCleared: true });
    assert.deepEqual(result[flag + "WithoutBrowserMarker"], { emitted: 0, snapshotReads: 1, baselineCleared: true });
  }
  for (const name of ["samePidOtherWindow", "navigation", "appSwitchDuringRead"]) {
    assert.equal(result[name].emitted, 0, name);
    assert.equal(result[name].baselineCleared, true, name);
  }
}, 65_000);

test.runIf(process.platform === "darwin")("admits foreground WeChat only for a bound, recording Teach manifest", () => {
  const policy = production("private let foregroundScopeLock", "func timestamp()")
    .replaceAll("fm.homeDirectoryForCurrentUser", "fixtureHome")
    .replaceAll("FileManager.default.homeDirectoryForCurrentUser", "fixtureHome");
  const result = runSwift(`
let fixtureHome = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let emitLock = NSLock()
var historyNativeSessionId = UUID().uuidString
let separatelyAuthorizedSourceBundleIds: Set<String> = ["com.tencent.xinwechat"]
${policy}
let app: [String: Any] = ["bundleId": "com.tencent.xinWeChat"]
let id = UUID().uuidString.lowercased()
let fm = FileManager.default
let folder = fixtureHome.appendingPathComponent(id)
let streams = fixtureHome.appendingPathComponent(".memmy/computer-history/foreground-streams")
try fm.createDirectory(at: folder, withIntermediateDirectories: true)
try fm.createDirectory(at: streams, withIntermediateDirectories: true)
func put(_ value: Data, _ file: URL) throws {
  try value.write(to: file)
  try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
}
func manifest(_ state: String) throws {
  let data = try JSONSerialization.data(withJSONObject: ["pluginId": "teach-mode", "id": id, "state": state, "endedAt": NSNull()])
  try put(data, folder.appendingPathComponent("session.json"))
}
setHistoryForegroundScope(history: false, teach: id)
try manifest("recording")
let noBinding = excludesUnconsentedWeChat(app)
try put(Data(folder.path.utf8), streams.appendingPathComponent(historyNativeSessionId))
try manifest("starting")
let preflight = excludesUnconsentedWeChat(app)
try manifest("recording")
let recipients = weChatRecipients()
try manifest("finalizing")
let stopped = excludesUnconsentedWeChat(app)
try manifest("recording")
historyNativeSessionId = UUID().uuidString
let restarted = excludesUnconsentedWeChat(app)
let result: [String: Any] = ["noBinding": noBinding, "preflight": preflight, "onlyTeach": recipients == ["weChatTeachSession": id],
  "stopped": stopped, "restarted": restarted, "ordinary": !excludesUnconsentedWeChat(["bundleId": "com.apple.Notes"])]
print(String(data: try JSONSerialization.data(withJSONObject: result), encoding: .utf8)!)
`);
  assert.deepEqual(result, { noBinding: true, preflight: true, onlyTeach: true, stopped: true, restarted: true, ordinary: true });
}, 65_000);
