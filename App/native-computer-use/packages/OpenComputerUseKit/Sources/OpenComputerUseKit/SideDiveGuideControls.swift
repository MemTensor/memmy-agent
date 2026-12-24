import Foundation

/// Only the stage, a verified target and an optional complete set of acknowledgements
/// cross the process boundary. A completed sheet is not a permission check.
package struct SideDiveGuideHint: Encodable, Equatable, Sendable {
    package let step: String
    package let target: [String: Int]?
    package let checked: [Bool]?

    package init(step: String, frame: CGRect? = nil, checked: [Bool]? = nil) {
        self.step = step
        self.checked = checked
        if let frame, frame.minX.isFinite, frame.minY.isFinite, frame.width >= 6, frame.height >= 6,
           frame.width <= 520, frame.height <= 110 {
            target = ["x": Int(frame.minX.rounded()), "y": Int(frame.minY.rounded()),
                      "width": Int(frame.width.rounded()), "height": Int(frame.height.rounded())]
        } else {
            target = nil
        }
    }
}

package struct SideDiveGuideControl: Sendable {
    package let label: String
    package let frame: CGRect
    package let enabled: Bool?
    let toggle: Bool?

    package init(_ label: String, _ frame: CGRect, enabled: Bool? = nil, toggle: Bool? = nil) {
        self.label = Self.normalize(label)
        self.frame = frame
        self.enabled = enabled
        self.toggle = toggle
    }

    package static func normalize(_ text: String) -> String {
        text.lowercased().filter { !$0.isWhitespace && $0 != "…" && $0 != "." }
    }

    package var isMemmy: Bool { label == "memmy" || label == "memmyapp" }

    // A bare name in a list behind another app's sheet must never qualify.
    package static func isRequest(_ label: String) -> Bool {
        // OCR can mix straight and curly quotes on the same line.
        let normal = String(label.map { "“”「」".contains($0) ? Character("\"") : $0 })
        let quoted = normal.contains("\"memmy\"") || normal.contains("\"memmyapp\"")
        let named = label.hasPrefix("memmy请求") || label.hasPrefix("memmyapp请求")
        return (quoted || named) && ["保护","protect","control","访问","access","控制"].contains(where: label.contains)
    }

    package static func isControlPane(_ title: String) -> Bool {
        ["系统与app保护覆盖", "system&appprotectionoverride", "systemandappprotectionoverride"].contains(normalize(title))
    }

    /// Highlight the leading part of the list row, including its icon and status.
    package static func existingRow(name: CGRect, row: CGRect? = nil, in pane: CGRect) -> SideDiveGuideHint {
        // Vision sees the name but not the enclosing row. On the 27.3 pane its
        // title is inset by about 40 points and starts above the status line.
        let row = row ?? CGRect(x: name.minX - 38, y: name.minY - 12, width: 280, height: 49)
        let leading = CGRect(x: row.minX, y: row.minY, width: min(row.width, 280), height: row.height)
        return SideDiveGuideHint(step: "existing", frame: leading.intersection(pane))
    }

    package static func visibleControls(_ labels: [Self], isPane: Bool, bounds: CGRect) -> SideDiveGuideHint? {
        let named = labels.contains { isRequest($0.label) }
        if let result = sheet(labels, requester: named, textOnly: true) { return result }
        let names = labels.filter(\.isMemmy)
        let choose = labels.filter { ["选取app","chooseapp","chooseapps"].contains($0.label) }
        if choose.count == 1, !named,
           labels.contains(where: { $0.label == "最近请求" || $0.label == "recentlyrequested" }) {
            if names.count == 1 { return SideDiveGuideHint(step: "recent", frame: names[0].frame) }
            return SideDiveGuideHint(step: "browse", frame: choose[0].frame)
        }
        guard isPane, !named, choose.isEmpty, names.count == 1,
              labels.contains(where: { isControlPane($0.label) }),
              !labels.contains(where: { $0.label == "取消" || $0.label == "cancel" }) else { return nil }
        return existingRow(name: names[0].frame, in: bounds)
    }

    private var acknowledgement: Bool? {
        if ["撤销","undo","取消确认","已确认","acknowledged","取消认可","unacknowledge"].contains(label) { return true }
        if ["好","ok","确认","acknowledge"].contains(label) { return toggle ?? (enabled == false ? nil : false) }
        return nil
    }

    package static func sheet(_ controls: [Self], requester: Bool, textOnly: Bool = false) -> SideDiveGuideHint? {
        guard requester else { return nil }
        let allowLabels = ["允许系统与app保护覆盖","allowsystemandappprotectionoverride","allowsystem&appprotectionoverride"]
        let allow = controls.filter { allowLabels.contains($0.label) }
        if let button = allow.first, allow.count == 1 {
            let incomplete = SideDiveGuideHint(step: "review")
            let rows = controls.filter { $0.acknowledgement != nil && $0.frame.midY < button.frame.minY }
                .sorted { $0.frame.midY < $1.frame.midY }
            guard rows.count == 5, zip(rows, rows.dropFirst()).allSatisfy({
                $0.frame.maxY < $1.frame.minY && abs($0.frame.midX - $1.frame.midX) < 15
            }) else { return incomplete }
            let checked = rows.compactMap(\.acknowledgement)
            let next = checked.firstIndex(of: false)
            if let enabled = button.enabled, enabled != (next == nil) { return incomplete }
            let target = next.map { rows[$0] } ?? button
            var frame = target.frame
            if textOnly, next != nil {
                // The OCR rectangle measures the word inside the system button.
                frame = frame.insetBy(dx: -max(0, 46 - frame.width) / 2, dy: -max(0, 22 - frame.height) / 2)
            }
            return SideDiveGuideHint(step: "review", frame: target.enabled == false ? nil : frame, checked: checked)
        }
        let scope = controls.filter { ["覆盖系统保护","overridesystemprotection"].contains($0.label) }
        guard scope.count == 1, let override = scope.first, override.enabled != false,
              controls.contains(where: { ["选取app","chooseapps","chooseapp","selectapps"].contains($0.label) }) else { return nil }
        return SideDiveGuideHint(step: "scope", frame: override.frame)
    }
}
