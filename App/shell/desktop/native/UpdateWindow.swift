import AppKit
import Darwin

// This process only displays update status. The existing installer owns the lock,
// verifies the new bundle, replaces the app, and decides whether to reopen it.
private func color(_ rgb: UInt32) -> NSColor {
    NSColor(srgbRed: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: 1)
}

private final class PixelProgressView: NSView {
    var position = 0 { didSet { needsDisplay = true } }

    override func draw(_ dirtyRect: NSRect) {
        color(0x7b7064).setFill()
        bounds.fill()
        let width = (bounds.width - 17) / 16
        for column in 0..<16 {
            color((column - position + 16) % 16 < 4 ? 0xa4cda0 : 0xf4ead6).setFill()
            NSRect(x: 1 + CGFloat(column) * (width + 1), y: 1, width: width, height: bounds.height - 2).fill()
        }
    }
}

private final class UpdatePanel: NSPanel {
    override var canBecomeKey: Bool { true }
}

private final class UpdateWindow: NSObject, NSApplicationDelegate {
    private let panel = UpdatePanel(contentRect: NSRect(x: 0, y: 0, width: 390, height: 222),
                                styleMask: .borderless, backing: .buffered, defer: false)
    private let progress = PixelProgressView(frame: NSRect(x: 57, y: 22, width: 276, height: 12))
    private let language: String
    private let lockPath: String
    private let installer: pid_t
    private let artwork: NSImage?
    private var lockDescriptor: Int32 = -1
    private var session: String?
    private var handedOff = false
    private var timer: Timer?
    private var timeout: Timer?

    init(language: String, lockPath: String, installer: pid_t, artwork: NSImage?) {
        self.language = language
        self.lockPath = lockPath
        self.installer = installer
        self.artwork = artwork
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        panel.title = "Memmy"
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.isReleasedWhenClosed = false
        let content = NSView(frame: panel.frame)
        content.wantsLayer = true
        content.layer?.backgroundColor = color(0xfbf7f1).cgColor
        content.layer?.cornerRadius = 12
        content.layer?.borderColor = color(0xada79f).cgColor
        content.layer?.borderWidth = 1
        content.layer?.masksToBounds = true
        panel.contentView = content

        if lockPath.isEmpty {
            showFailure()
            return
        }

        let illustration = NSImageView(frame: NSRect(x: 30, y: 104, width: 330, height: 91))
        illustration.image = artwork
        illustration.imageScaling = .scaleProportionallyUpOrDown
        illustration.setAccessibilityElement(false)
        content.addSubview(illustration)
        let chinese = language == "zh-CN"
        let title = chinese ? "Memmy 正在安装更新" : "Memmy is installing an update"
        addLabel(title, y: 61, height: 27, size: 19, weight: .semibold, ink: 0x261e18)
        addLabel(chinese ? "完成后会自动打开 Memmy" : "Memmy will reopen when the update is complete.",
                 y: 39, height: 20, size: 13, weight: .regular, ink: 0x62584f)
        progress.setAccessibilityElement(true)
        progress.setAccessibilityRole(.progressIndicator)
        progress.setAccessibilityLabel(title)
        content.addSubview(progress)
        panel.center()

        // A pre-existing lock has no known owner PID. Bound that fallback
        // just like the desktop splash so a stale directory cannot pin the panel.
        if installer == 0 {
            timeout = Timer.scheduledTimer(withTimeInterval: 60, repeats: false) { [weak self] _ in self?.finish() }
        }
        timer = Timer.scheduledTimer(withTimeInterval: 0.16, repeats: true) { [weak self] _ in self?.tick() }
        tick()
    }

    private func addLabel(_ text: String, y: CGFloat, height: CGFloat, size: CGFloat, weight: NSFont.Weight, ink: UInt32) {
        let label = NSTextField(labelWithString: text)
        label.frame = NSRect(x: 18, y: y, width: 354, height: height)
        label.font = .systemFont(ofSize: size, weight: weight)
        label.textColor = color(ink)
        label.alignment = .center
        panel.contentView?.addSubview(label)
    }

    private func tick() {
        if installer > 0 && kill(installer, 0) != 0 { finish(); return }
        if lockDescriptor < 0 {
            // The shell may still be acquiring the directory. Never create it here.
            lockDescriptor = open(lockPath, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
            if lockDescriptor < 0 {
                if installer == 0 || errno != ENOENT { finish() }
                return
            }
            // Advisory only, for other progress windows. The installer uses mkdir/rmdir.
            guard flock(lockDescriptor, LOCK_EX | LOCK_NB) == 0 else { finish(); return }
        }
        var original = stat(), current = stat()
        guard fstat(lockDescriptor, &original) == 0, lstat(lockPath, &current) == 0,
              original.st_ino == current.st_ino, original.st_dev == current.st_dev else { finish(); return }
        if session == nil, let name = try? FileManager.default.contentsOfDirectory(atPath: lockPath)
            .first(where: { $0.hasPrefix("session-") }) {
            session = "\(lockPath)/\(name)"
        }
        if let session {
            // Claim only this attempt's warning. The installer withdraws an unclaimed
            // offer before falling back to the system alert.
            if rename("\(session)/show-failure", "\(session)/failure-shown") == 0 {
                showFailure()
                return
            }
            // Keep observing for late failures, but never bring the animation
            // back over the startup splash after handing off.
            let request = "\(session)/splash-ready"
            if FileManager.default.fileExists(atPath: request) {
                panel.orderOut(nil)
                handedOff = true
                try? FileManager.default.removeItem(atPath: request)
            }
            if handedOff { return }
        }
        if !panel.isVisible {
            // A late observer can start after the replacement already began booting.
            if let session, FileManager.default.fileExists(atPath: "\(session)/data-started") { return }
            panel.orderFrontRegardless()
            if let session, panel.isVisible {
                try? Data().write(to: URL(fileURLWithPath: "\(session)/progress-visible"), options: .withoutOverwriting)
            }
        }
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            progress.position = (progress.position + 1) % 16
        }
    }

    private func stopObserving() {
        timer?.invalidate()
        timeout?.invalidate()
        if lockDescriptor >= 0 {
            close(lockDescriptor)
            lockDescriptor = -1
        }
    }

    private func showFailure() {
        stopObserving()
        let chinese = language == "zh-CN"
        panel.contentView?.subviews.forEach { $0.removeFromSuperview() }
        panel.setContentSize(NSSize(width: 390, height: 132))
        panel.center()
        let title = chinese ? "更新未完成" : "Update incomplete"
        panel.title = title
        addLabel(title, y: 65, height: 27, size: 19, weight: .semibold, ink: 0x261e18)
        addLabel(chinese ? "请手动退出重启，再次尝试安装更新" : "Quit and reopen Memmy, then try the update again.",
                 y: 36, height: 20, size: 13, weight: .regular, ink: 0x62584f)
        let button = NSButton(title: "×", target: self, action: #selector(finish))
        button.frame = NSRect(x: 354, y: 99, width: 24, height: 24)
        button.isBordered = false
        button.font = .systemFont(ofSize: 20)
        button.setAccessibilityLabel(chinese ? "关闭" : "Close")
        button.keyEquivalent = "\u{1b}"
        panel.contentView?.addSubview(button)
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func finish() {
        stopObserving()
        panel.orderOut(nil)
        NSApp.terminate(nil)
    }
}

private let args = CommandLine.arguments
private let failed = args.count == 3 && args[2] == "--failed"
guard failed || (args.count == 4 && !args[2].isEmpty) else { exit(1) }
guard let pid = pid_t(failed ? "0" : args[3]), pid >= 0 else { exit(1) }
// Read all bytes before the old app is moved or removed.
private let imageURL = URL(fileURLWithPath: args[0]).deletingLastPathComponent().appendingPathComponent("update-window-artwork.png")
private let image = failed ? nil : (try? Data(contentsOf: imageURL)).flatMap { NSImage(data: $0) }
guard failed || image != nil else { exit(1) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let controller = UpdateWindow(language: args[1], lockPath: failed ? "" : args[2], installer: pid, artwork: image)
app.delegate = controller
app.run()
