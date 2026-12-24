import ApplicationServices
import Foundation

// The existing set_value wire argument is a string. Preserve text editors'
// string semantics; an AX range control can instead require a CFNumber.
struct SideDiveNumericValue: Equatable {
    static let method = "accessibility_number"
    let value: Double
    let minimum: Double
    let maximum: Double
    let writable: Bool

    static func handles(_ role: String?, live: Bool) -> Bool {
        live && (role == "AXSlider" || role == "AXValueIndicator" || role == "AXIncrementor")
    }

    static func scalar(_ raw: CFTypeRef?) -> Double? {
        guard let raw, CFGetTypeID(raw) == CFNumberGetTypeID(),
              let n = raw as? NSNumber, n.doubleValue.isFinite,
              n.isEqual(to: NSNumber(value: n.doubleValue)) else { return nil }
        return n.doubleValue
    }

    init?(raw: CFTypeRef?, minimum: CFTypeRef?, maximum: CFTypeRef?, writable: Bool) {
        guard let value = Self.scalar(raw), let low = Self.scalar(minimum), let high = Self.scalar(maximum),
              low < high, (low...high).contains(value) else { return nil }
        self.value = value
        self.minimum = low
        self.maximum = high
        self.writable = writable
    }

    var rangeText: String {
        " Numeric range: \(minimum)...\(maximum) (\(writable ? "writable" : "read-only"))"
    }

    func number(_ string: String) -> NSNumber? {
        // Exclude dates, timecodes, percentages, locale-dependent separators,
        // booleans, loss of significant digits and silent range clipping.
        guard writable, string.utf8.count <= 64,
              string.range(of: #"\A[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]{1,3})?\z"#,
                           options: .regularExpression) != nil,
              let n = Double(string), n.isFinite, (minimum...maximum).contains(n) else { return nil }
        let locale = Locale(identifier: "en_US_POSIX")
        guard let exact = Decimal(string: string, locale: locale),
              exact == Decimal(string: String(n), locale: locale) else { return nil }
        return NSNumber(value: n)
    }

    static func unchanged(_ before: ElementRecord, _ fresh: ElementRecord) -> Bool {
        !before.controlDisabled && !fresh.controlDisabled && before.role == fresh.role &&
        before.controlLabel == fresh.controlLabel && before.identifier == fresh.identifier &&
        before.numericValue?.writable == true && before.numericValue == fresh.numericValue
    }

    // Resolve the pre-dispatch index by native identity in the refreshed
    // window. The thumb's frame and index can move as its value changes.
    static func verify(_ before: AppSnapshot, index: Int, after: AppSnapshot, requested: NSNumber) throws {
        guard case .unchanged(let mapped) = validateActionObservation(observed: before, fresh: after,
                  intent: .element(String(index))), let mapped, let target = before.elements[index],
              let fresh = after.elements[mapped], !fresh.controlDisabled, target.controlLabel == fresh.controlLabel,
              target.identifier == fresh.identifier, let old = target.numericValue, old.writable,
              let read = fresh.numericValue, old.minimum == read.minimum, old.maximum == read.maximum,
              read.value == scalar(requested) else {
            throw SideDiveUnconfirmed(message: "The numeric change was sent but could not be verified. Check the target before continuing.",
                                       attemptedMethod: method, dispatched: true)
        }
    }

    static func write(_ number: NSNumber, send: (NSNumber) -> AXError) throws {
        let status = SideDiveDispatchClock.accessibility { send(number) }
        guard status == .success else {
            throw SideDiveUnconfirmed(message: "The numeric value could not be confirmed. Check the control before continuing.",
                                       attemptedMethod: method)
        }
    }
}
