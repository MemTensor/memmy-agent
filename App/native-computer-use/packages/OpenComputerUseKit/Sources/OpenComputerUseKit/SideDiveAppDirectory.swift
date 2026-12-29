import Darwin
import Foundation

// URL resource values and Bundle may stay cached after an app upgrade. Read
// file identities directly, including the change clock for in-place edits.
private struct Stamp: Equatable {
    let device: dev_t
    let inode: ino_t
    let size: off_t
    let seconds: Int
    let nanos: Int

    static func read(_ path: String) throws -> Self? {
        var info = stat()
        guard stat(path, &info) == 0 else {
            if errno == ENOENT || errno == ENOTDIR { return nil }
            throw CocoaError(.fileReadUnknown)
        }
        return Stamp(device: info.st_dev, inode: info.st_ino, size: info.st_size,
                     seconds: info.st_ctimespec.tv_sec, nanos: info.st_ctimespec.tv_nsec)
    }
}

private struct BundleRecord {
    let app: InstalledAppIdentity?
    let files: [(String, Stamp?)]

    func unchanged() throws -> Bool {
        for (path, before) in files where try Stamp.read(path) != before { return false }
        return true
    }

    init(_ url: URL) throws {
        let contents = url.path + "/Contents"
        let plist = contents + "/Info.plist"
        let resources = contents + "/Resources"
        var checks: [(String, Stamp?)] = []
        func track(_ path: String) throws -> Bool {
            let stamp = try Stamp.read(path)
            checks.append((path, stamp))
            return stamp != nil
        }
        _ = try track(url.path)
        guard try track(plist),
              let dictionary = try PropertyListSerialization.propertyList(
                  from: Data(contentsOf: URL(fileURLWithPath: plist)), format: nil) as? [String: Any],
              let appId = dictionary["CFBundleIdentifier"] as? String,
              appId.range(of: #"^[A-Za-z0-9_.!-]{1,256}$"#, options: .regularExpression) != nil,
              dictionary["LSBackgroundOnly"] as? Bool != true, dictionary["LSUIElement"] as? Bool != true else {
            files = checks
            app = nil
            return
        }
        let base = url.deletingPathExtension().lastPathComponent
        var names = [base] + InstalledAppIdentityLookup.nameValues(in: dictionary)
        if let file = dictionary["CFBundleExecutable"] as? String, !file.contains("/"), !file.contains("\0") {
            names.append(file)
            _ = try track(contents + "/MacOS/" + file)
        }
        // The directory stamp detects newly added languages. Track even a
        // missing strings file, since its parent language may already exist.
        if try track(resources) {
            let table = resources + "/InfoPlist.loctable"
            if try track(table), let entries = InstalledAppIdentityLookup.metadataDictionary(at: URL(fileURLWithPath: table)),
               entries.count <= 256 {
                for case let entry as [String: Any] in entries.values {
                    names += InstalledAppIdentityLookup.nameValues(in: entry)
                }
            }
            let languages = try FileManager.default.contentsOfDirectory(atPath: resources).filter { $0.hasSuffix(".lproj") }
            guard languages.count <= 256 else { throw CocoaError(.fileReadTooLarge) }
            for language in languages {
                let path = resources + "/" + language + "/InfoPlist.strings"
                if try track(path), let entry = InstalledAppIdentityLookup.metadataDictionary(at: URL(fileURLWithPath: path)) {
                    names += InstalledAppIdentityLookup.nameValues(in: entry)
                }
            }
        }
        files = checks
        let displayName = InstalledAppIdentityLookup.nameValues(in: dictionary).first ?? base
        app = InstalledAppIdentity(url: url, appId: appId, displayName: displayName,
                                   names: Set(names.map(InstalledAppIdentityLookup.normalized).filter { !$0.isEmpty }))
    }
}

// Owned by a single watch process. Serial isolation guarantees that the
// initial build runs once. A caller never sees a partially scanned directory.
public actor SideDiveAppDirectory {
    private let roots: [URL]
    private let limit: Int
    private var cache: [String: BundleRecord] = [:]
    private var ready = false

    public init() {
        roots = InstalledAppIdentityLookup.desktopRoots
        limit = 100_000
    }

    init(roots: [URL], limit: Int = 100_000) {
        self.roots = roots
        self.limit = limit
    }

    public typealias Metrics = [String: Int]

    public func warm(progress: @Sendable (Int) -> Void) -> Metrics {
        guard !ready else { return [:] }
        return refresh(progress: progress)
    }

    private func refresh(progress: (Int) -> Void) -> Metrics {
        let start = ProcessInfo.processInfo.systemUptime
        var next: [String: BundleRecord] = [:]
        var entries = 0, reused = 0, changed = 0
        var complete = false
        do {
            complete = try InstalledAppIdentityLookup.scan(roots: roots, maxVisitedEntries: limit, proceed: {
                entries += 1
                if entries.isMultiple(of: 128) {
                    progress(entries)
                    sched_yield()
                }
                return !Task.isCancelled
            }, visit: { url in
                let path = url.path
                if let record = cache[path], try record.unchanged() {
                    next[path] = record
                    reused += 1
                } else {
                    if cache[path] != nil { changed += 1 }
                    next[path] = try BundleRecord(url)
                }
            })
        } catch { complete = false }
        let removed = cache.keys.reduce(0) { $0 + (next[$1] == nil ? 1 : 0) }
        ready = complete && !Task.isCancelled
        if ready { cache = next }
        return ["complete": ready ? 1 : 0, "entries": entries, "apps": next.values.count { $0.app != nil },
                "reused": reused, "parsed": next.count - reused, "changed": changed, "removed": ready ? removed : 0,
                "scanMs": Int((ProcessInfo.processInfo.systemUptime - start) * 1000)]
    }

    // Always revisit the roots before matching, even for a previously unique
    // name. The only result that crosses the pipe is the requested identity.
    public func resolve(_ name: String) -> (json: String?, metrics: Metrics) {
        var metrics = refresh(progress: { _ in })
        guard ready else { return (nil, metrics) }
        let start = ProcessInfo.processInfo.systemUptime
        let result = InstalledAppIdentityLookup.match(name, spokenName: true, apps: cache.values.compactMap(\.app))
        let matched = ProcessInfo.processInfo.systemUptime
        let json = try? result.jsonText(forDesktopControl: true)
        metrics["matchUs"] = Int((matched - start) * 1_000_000)
        metrics["verifyUs"] = Int((ProcessInfo.processInfo.systemUptime - matched) * 1_000_000)
        return (json, metrics)
    }
}
