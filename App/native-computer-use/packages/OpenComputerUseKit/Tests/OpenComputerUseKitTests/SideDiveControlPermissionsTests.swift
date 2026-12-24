import ApplicationServices
import XCTest
@testable import MemmyComputerUseKit

final class SideDiveControlPermissionsTests: XCTestCase {
    func testLegacySystemsUseOneGeneralCheckForBothStates() {
        for grant in [false, true] {
            for request in [false, true] {
                var prompts: [Bool] = []
                let result = SideDiveControlPermissions.payload(requestAccessibility: request, history: { prompt in
                    prompts.append(prompt)
                    return ["accessibility": grant]
                }, scoped: false, isTrusted: { _ in
                    XCTFail("Older systems have no app-scoped check")
                    return false
                }, canPost: { !grant })
                XCTAssertEqual(prompts, [request])
                XCTAssertEqual(result["accessibility"] as? Bool, grant)
                XCTAssertEqual(result["allApplications"] as? Bool, grant)
                XCTAssertEqual(result["postEventAccess"] as? Bool, !grant)
            }
        }
    }

    func testScopedReadAndRequestUseAllApplicationsWithoutASecondPrompt() throws {
        guard #available(macOS 27.3, *) else { throw XCTSkip("Requires the scoped AX constants") }
        func constant(_ symbol: String) throws -> String {
            let address = try XCTUnwrap(dlsym(UnsafeMutableRawPointer(bitPattern: -2), symbol))
            return address.load(as: Unmanaged<CFString>.self).takeUnretainedValue() as String
        }
        let target = try constant("kAXTrustedCheckOptionTargetBundleIdentifier")
        let all = try constant("kAXTrustedCheckTargetAllApplications")
        let prompt = try constant("kAXTrustedCheckOptionPrompt")
        for request in [false, true] {
            for grant in [false, true] {
                var historyPrompts: [Bool] = []
                var checks = 0
                let result = SideDiveControlPermissions.payload(requestAccessibility: request, history: { ask in
                    historyPrompts.append(ask)
                    return ["accessibility": true, "screenRecording": true, "inputMonitoring": false]
                }, scoped: true, isTrusted: { options in
                    checks += 1
                    let dictionary = options as? [String: Any]
                    XCTAssertEqual(dictionary?[target] as? String, all)
                    XCTAssertEqual(dictionary?[prompt] as? Bool, request)
                    return grant
                }, canPost: { false })
                XCTAssertEqual(historyPrompts, [false])
                XCTAssertEqual(checks, 1)
                XCTAssertEqual(result["accessibility"] as? Bool, true)
                XCTAssertEqual(result["screenRecording"] as? Bool, true)
                XCTAssertEqual(result["inputMonitoring"] as? Bool, false)
                XCTAssertEqual(result["allApplications"] as? Bool, grant)
                XCTAssertEqual(result["postEventAccess"] as? Bool, false)
            }
        }
    }
}
