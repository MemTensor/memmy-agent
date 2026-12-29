import Foundation

// Foundation may reuse a Bundle after an update at the same path. Check the
// on-disk identity as well, both at lookup and when authorizing a launch.
public func sideDiveMatchesInstallation(_ url: URL, id: String, executable: URL) -> Bool {
    guard let bytes = try? Data(contentsOf: url.appendingPathComponent("Contents/Info.plist")),
          let info = try? PropertyListSerialization.propertyList(from: bytes, format: nil) as? [String: Any],
          info["CFBundleIdentifier"] as? String == id,
          let name = info["CFBundleExecutable"] as? String, !name.isEmpty, !name.contains("/"), !name.contains("\0")
    else { return false }
    let file = url.appendingPathComponent("Contents/MacOS").appendingPathComponent(name)
        .resolvingSymlinksInPath().standardizedFileURL
    return file.path == executable.path && file.path.hasPrefix(url.path + "/Contents/MacOS/")
}

struct InstalledAppIdentity {
    let url: URL
    let appId: String
    let displayName: String
    let names: Set<String>
}

struct InstalledAppIdentityResolution {
    enum Status: String { case resolved, notFound = "not-found", ambiguous, blocked, unavailable }
    let status: Status
    let app: InstalledAppIdentity?

    func jsonText(forDesktopControl: Bool = false) throws -> String {
        var object: [String: Any] = ["platform": "darwin", "status": status.rawValue]
        if let app, status == .resolved {
            var identity = ["appId": app.appId, "displayName": app.displayName]
            if forDesktopControl {
                // Bind the observation to this installation. The watch process
                // independently checks the bundle, executable and running instance.
                guard let bundle = Bundle(url: app.url), bundle.bundleIdentifier == app.appId,
                      let file = bundle.executableURL?.resolvingSymlinksInPath().standardizedFileURL,
                      sideDiveMatchesInstallation(app.url, id: app.appId, executable: file),
                      (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true,
                      FileManager.default.isExecutableFile(atPath: file.path) else {
                    return try InstalledAppIdentityResolution(status: .unavailable, app: nil).jsonText()
                }
                identity["executablePath"] = file.path
            }
            object["app"] = identity
        }
        let data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }
}

/// Display control resolves the same OS identity and validates the actual
/// receiver at dispatch. A metadata lookup does not authorize an input.
public func sideDiveInstalledAppIdentityJSON(_ query: String) throws -> String {
    try InstalledAppIdentityLookup.lookup(query, spokenName: true, roots: InstalledAppIdentityLookup.desktopRoots)
        .jsonText(forDesktopControl: true)
}

/// This scan reads installed bundles only. It never queries AX/TCC, launches an
/// app, or depends on Spotlight's recent-use catalog.
enum InstalledAppIdentityLookup {
    // Enumerate the system location directly. Do not follow arbitrary aliases outside a root.
    static let desktopRoots = AppDiscovery.standardApplicationSearchRoots + [
        URL(fileURLWithPath: "/System/Cryptexes/App/System/Applications", isDirectory: true)
    ]

    static func resolve(_ query: String, roots: [URL] = AppDiscovery.standardApplicationSearchRoots,
                        maxVisitedEntries: Int = 100_000, maxDuration: TimeInterval = 3,
                        clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) -> InstalledAppIdentityResolution {
        let result = lookup(query, roots: roots, maxVisitedEntries: maxVisitedEntries,
                            maxDuration: maxDuration, clock: clock)
        if let app = result.app, AppSafetyPolicy.isBlocked(bundleIdentifier: app.appId) {
            return InstalledAppIdentityResolution(status: .blocked, app: nil)
        }
        return result
    }

    fileprivate static func lookup(_ query: String, spokenName: Bool = false, roots: [URL] = AppDiscovery.standardApplicationSearchRoots,
                                   maxVisitedEntries: Int = 100_000, maxDuration: TimeInterval = 3,
                                   clock: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) -> InstalledAppIdentityResolution {
        guard !normalized(query).isEmpty, query.count <= 256, !query.contains("\0") else {
            return InstalledAppIdentityResolution(status: .notFound, app: nil)
        }
        let start = clock()
        var apps: [InstalledAppIdentity] = []
        guard scan(roots: roots, maxVisitedEntries: maxVisitedEntries, proceed: { clock() - start < maxDuration },
                   visit: { if let app = identity(at: $0) { apps.append(app) } }) else {
            return InstalledAppIdentityResolution(status: .unavailable, app: nil)
        }
        return match(query, spokenName: spokenName, apps: apps)
    }

    static func match(_ query: String, spokenName: Bool, apps: [InstalledAppIdentity]) -> InstalledAppIdentityResolution {
        let wanted = normalized(query)
        guard !wanted.isEmpty, query.count <= 256, !query.contains("\0") else {
            return InstalledAppIdentityResolution(status: .notFound, app: nil)
        }
        let wantedName = wanted.hasSuffix(".app") ? String(wanted.dropLast(4)) : wanted
        // ASR can space the letters of an initialism. Accept only an entire
        // uppercase product token printed in the installed display name.
        // Do not guess initials from words, prefixes or bundle identifiers.
        // A conflicting installed identity always makes lookup ambiguous.
        let words = query.split(whereSeparator: { $0.isWhitespace })
        let letters = words.joined()
        let spelled = spokenName && (words.count == 1 || words.allSatisfy { $0.count == 1 })
            && letters.utf8.count >= 2 && letters.utf8.allSatisfy { (65...90).contains($0) || (97...122).contains($0) }
            ? letters.uppercased() : nil
        let matches = apps.filter { app in
            let printed = spelled.map { token in
                app.displayName.split(whereSeparator: { $0.isWhitespace }).first == Substring(token)
            } ?? false
            return normalized(app.appId) == wanted || app.names.contains(wantedName) || printed
        }
        guard matches.count == 1, let app = matches.first else {
            return InstalledAppIdentityResolution(status: matches.isEmpty ? .notFound : .ambiguous, app: nil)
        }
        if spokenName && apps.contains(where: { $0.url != app.url && normalized($0.appId) == normalized(app.appId) }) {
            return InstalledAppIdentityResolution(status: .ambiguous, app: nil)
        }
        return InstalledAppIdentityResolution(status: .resolved, app: app)
    }

    static func scan(roots: [URL], maxVisitedEntries: Int, proceed: () -> Bool,
                     visit: (URL) throws -> Void) rethrows -> Bool {
        var visited = 0
        var seenPaths: Set<String> = []
        let manager = FileManager.default
        for root in roots {
            let rootPath = root.resolvingSymlinksInPath().standardizedFileURL.path
            var isDirectory: ObjCBool = false
            guard manager.fileExists(atPath: root.path, isDirectory: &isDirectory), isDirectory.boolValue else { continue }
            var scanFailed = false
            guard let enumerator = manager.enumerator(at: root,
                includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
                options: [.skipsHiddenFiles, .skipsPackageDescendants],
                errorHandler: { _, _ in scanFailed = true; return false }) else {
                return false
            }
            for case let url as URL in enumerator {
                visited += 1
                guard visited <= maxVisitedEntries, proceed() else { return false }
                if url.pathExtension.caseInsensitiveCompare("app") == .orderedSame {
                    // Do not inspect nested helper bundles inside an application.
                    enumerator.skipDescendants()
                    let canonical = url.resolvingSymlinksInPath().standardizedFileURL
                    guard canonical.path.hasPrefix(rootPath + "/"), seenPaths.insert(canonical.path).inserted else { continue }
                    try visit(canonical)
                } else if (try? url.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == true {
                    enumerator.skipDescendants()
                }
            }
            // An incomplete scan must not turn a partial match into a unique identity.
            if scanFailed { return false }
        }
        return true
    }

    static func normalized(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    private static func identity(at url: URL) -> InstalledAppIdentity? {
        guard let bundle = Bundle(url: url),
              let appId = bundle.bundleIdentifier,
              appId.range(of: #"^[A-Za-z0-9_.!-]{1,256}$"#, options: .regularExpression) != nil,
              bundle.object(forInfoDictionaryKey: "LSBackgroundOnly") as? Bool != true,
              bundle.object(forInfoDictionaryKey: "LSUIElement") as? Bool != true else { return nil }
        let fileName = url.deletingPathExtension().lastPathComponent
        let displayName = AppDiscovery.bundleDisplayName(bundle) ?? fileName
        guard !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              displayName.count <= 256 else { return nil }
        var names = [fileName, displayName]
        if let name = bundle.object(forInfoDictionaryKey: "CFBundleName") as? String { names.append(name) }
        for key in ["CFBundleName", "CFBundleDisplayName"] {
            if let name = bundle.infoDictionary?[key] as? String { names.append(name) }
        }
        names.append(contentsOf: localizedNames(in: bundle))
        // The bundle's executable name is read from metadata; no process starts.
        if let name = bundle.object(forInfoDictionaryKey: "CFBundleExecutable") as? String { names.append(name) }
        return InstalledAppIdentity(url: url, appId: appId, displayName: displayName,
                                    names: Set(names.map(normalized).filter { !$0.isEmpty }))
    }

    private static func localizedNames(in bundle: Bundle) -> [String] {
        guard let resources = bundle.resourceURL else { return [] }
        var names: [String] = []
        let table = resources.appendingPathComponent("InfoPlist.loctable")
        if let languages = metadataDictionary(at: table), languages.count <= 256 {
            for case let entry as [String: Any] in languages.values {
                names.append(contentsOf: nameValues(in: entry))
            }
        }
        // Older bundles store the same metadata in per-language InfoPlist.strings.
        for language in bundle.localizations.prefix(256) {
            guard !language.contains("/"), language != ".", language != ".." else { continue }
            let file = resources.appendingPathComponent(language + ".lproj", isDirectory: true)
                .appendingPathComponent("InfoPlist.strings")
            if let entry = metadataDictionary(at: file) { names.append(contentsOf: nameValues(in: entry)) }
        }
        return names
    }

    static func metadataDictionary(at url: URL) -> [String: Any]? {
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 128 * 1024,
              let data = try? Data(contentsOf: url),
              let value = try? PropertyListSerialization.propertyList(from: data, format: nil) else { return nil }
        return value as? [String: Any]
    }

    static func nameValues(in dictionary: [String: Any]) -> [String] {
        ["CFBundleDisplayName", "CFBundleName"].compactMap { key in
            guard let name = dictionary[key] as? String, !name.isEmpty, name.count <= 256 else { return nil }
            return name
        }
    }
}

public func resolveInstalledAppIdentityJSON(query: String) throws -> String {
    try InstalledAppIdentityLookup.resolve(query).jsonText()
}
