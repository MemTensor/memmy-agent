import AppKit
import UniformTypeIdentifiers

// Private live-session boundary. Ordinary transfers use metadata only.
// The sole byte comparison is between two fresh formats of a requested
// image selection. Those bytes never leave the native process in a result.
struct SideDiveClipboard {
    enum Kind: String {
        case image, file, text, content

        func accepts(_ types: [NSPasteboard.PasteboardType]) -> Bool {
            let file = types.contains(.fileURL)
            if file { return self == .file || self == .content }
            let image = types.contains { $0 == .png || $0 == .tiff || UTType($0.rawValue)?.conforms(to: .image) == true }
            let text = types.contains { $0 == .string || $0 == .html || $0 == .rtf }
            switch self {
            case .file: return false
            case .image: return image
            case .text: return text
            case .content: return image || text
            }
        }
    }

    let kind: Kind
    let expected: Int?
    let imageRegion: Bool
    let selected: Bool
    private var before: Int?

    init?(_ raw: [String: Any]?, key: String, durationMS: Int, live: Bool) throws {
        guard let raw else { return nil }
        guard live, durationMS == 0, let value = raw["kind"] as? String,
              let kind = Kind(rawValue: value) else {
            throw SideDiveInputWithheld("Invalid clipboard operation.")
        }
        self.kind = kind
        imageRegion = raw["imageRegion"] != nil
        selected = raw["selected"] != nil
        if imageRegion {
            guard kind == .image, key == "cmd+c", raw.count == 2,
                  let value = raw["imageRegion"] as? NSNumber,
                  CFGetTypeID(value) == CFBooleanGetTypeID(), value.boolValue else {
                throw SideDiveInputWithheld("Invalid selection copy.")
            }
            expected = nil
        } else if selected {
            guard kind == .file, key == "cmd+c", raw.count == 2,
                  FileSelectionPolicy.request(raw["selected"], live: live) else {
                throw SideDiveInputWithheld("Invalid single selection.")
            }
            expected = nil
        } else if key == "cmd+c", raw.count == 1 {
            expected = nil
        } else if key == "cmd+v", raw.count == 2, let generation = raw["generation"] as? NSNumber,
                  CFGetTypeID(generation) != CFBooleanGetTypeID(), generation.intValue > 0,
                  generation.doubleValue == Double(generation.intValue) {
            expected = generation.intValue
        } else {
            throw SideDiveInputWithheld("Unbound clipboard operation.")
        }
    }

    // Called again before each key down, after app, focus and input checks.
    mutating func check(count: () -> Int, types: () -> [NSPasteboard.PasteboardType]) throws {
        if let expected {
            guard count() == expected, kind.accepts(types()), count() == expected else {
                throw SideDiveInputWithheld("The clipboard changed before paste.")
            }
        } else {
            let next = count()
            if selected, let before, before != next {
                throw SideDiveInputWithheld("The clipboard changed during the selection.")
            }
            before = next
        }
    }

    // An unchanged generation on paste does not prove the receiver accepted the item.
    func confirmed(count: () -> Int, types: () -> [NSPasteboard.PasteboardType]) -> Int? {
        let value = count()
        if let expected { return value == expected ? value : nil }
        guard let before, before >= 0, value > before, kind.accepts(types()), count() == value else { return nil }
        return value
    }

    func fileGeneration(_ value: Int, count: () -> Int, formats: () -> [[NSPasteboard.PasteboardType]],
                        authorized: () -> Bool) -> Bool {
        guard selected, kind == .file, let before, before >= 0, value > 0, value - 1 == before,
              count() == value else { return false }
        let items = formats()
        return items.count == 1 && items[0].contains(.fileURL) && authorized() && count() == value
    }

    // Require exactly one new owner after the last key-down check. The
    // item reference ties both reads to that owner, even for lazy formats.
    func selectionGeneration(_ generation: Int, count: () -> Int,
                             formats: () -> [[NSPasteboard.PasteboardType]],
                             read: (NSPasteboard.PasteboardType) -> Data?,
                             compare: (Data, Data) -> Data? = SideDiveImageRegion.correctedTIFF,
                             authorized: () -> Bool, replace: (Data, Int) -> Int?) -> Int? {
        guard imageRegion, expected == nil, let before, before >= 0,
              generation > 0, generation - 1 == before else { return nil }
        func current() -> Bool { count() == generation && authorized() && count() == generation }
        guard current() else { return nil }
        let items = formats()
        guard items.count == 1, let types = items.first, kind.accepts(types), count() == generation else { return nil }
        // Preserve ordinary image copies. Never read a mixed or marked item.
        guard types.contains(.tiff), types.contains(.pdf) else { return generation }
        guard Set(types) == [.tiff, .pdf], current(),
              let tiff = read(.tiff), !tiff.isEmpty, tiff.count <= 16 * 1_048_576, current(),
              let pdf = read(.pdf), !pdf.isEmpty, pdf.count <= 32 * 1_048_576, current() else { return nil }
        let corrected = compare(pdf, tiff)
        guard current() else { return nil }
        guard let corrected else { return generation }
        guard !corrected.isEmpty, let updated = replace(corrected, generation),
              updated > generation, count() == updated else { return nil }
        return updated
    }

    func selectionGeneration(_ generation: Int, board: NSPasteboard, authorized: () -> Bool) -> Int? {
        var item: NSPasteboardItem?
        return selectionGeneration(generation, count: { board.changeCount }, formats: {
            let items = board.pasteboardItems ?? []
            if items.count == 1 { item = items.first }
            return items.map(\.types)
        }, read: { item?.data(forType: $0) }, authorized: authorized, replace: { pixels, previous in
            // Publish only selected pixels. The PDF can contain off-selection
            // page content. Do not re-publish it or retry a lost ownership race.
            guard board.changeCount == previous else { return nil }
            let value = board.declareTypes([.tiff], owner: nil)
            guard value > previous, board.changeCount == value,
                  board.setData(pixels, forType: .tiff), board.changeCount == value else { return nil }
            return value
        })
    }
}
