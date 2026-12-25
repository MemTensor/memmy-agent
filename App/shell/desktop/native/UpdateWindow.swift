import AppKit
import Darwin

// This process only displays progress. The existing installer owns the lock,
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

private final class UpdateWindow: NSObject, NSApplicationDelegate {
    private let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 390, height: 222),
                                styleMask: .borderless, backing: .buffered, defer: false)
    private let progress = PixelProgressView(frame: NSRect(x: 57, y: 22, width: 276, height: 12))
    private let language: String
    private let lockPath: String
    private let installer: pid_t
    private let artwork: NSImage
    private var lockDescriptor: Int32 = -1
    private var startupMarker: String?
    private var timer: Timer?

    init(language: String, lockPath: String, installer: pid_t, artwork: NSImage) {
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
            Timer.scheduledTimer(withTimeInterval: 60, repeats: false) { [weak self] _ in self?.finish() }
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
            // v1.3.2 keeps the lock until the new main window is ready.
            // Hand off to its startup splash as soon as it begins loading data.
            if let session = try? FileManager.default.contentsOfDirectory(atPath: lockPath)
                .first(where: { $0.hasPrefix("session-") }) {
                startupMarker = "\(lockPath)/\(session)/data-started"
            }
        }
        if let marker = startupMarker, FileManager.default.fileExists(atPath: marker) { finish(); return }
        if !panel.isVisible { panel.orderFrontRegardless() }
        var original = stat(), current = stat()
        guard fstat(lockDescriptor, &original) == 0, lstat(lockPath, &current) == 0,
              original.st_ino == current.st_ino, original.st_dev == current.st_dev else { finish(); return }
        if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            progress.position = (progress.position + 1) % 16
        }
    }

    private func finish() {
        timer?.invalidate()
        if lockDescriptor >= 0 { close(lockDescriptor) }
        NSApp.terminate(nil)
    }
}

private let args = CommandLine.arguments
guard args.count == 4, let pid = pid_t(args[3]), pid >= 0 else { exit(1) }
// Read all bytes before the old app is moved or removed.
private let imageURL = URL(fileURLWithPath: args[0]).deletingLastPathComponent().appendingPathComponent("update-window-artwork.png")
guard let data = try? Data(contentsOf: imageURL), let image = NSImage(data: data) else { exit(1) }
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let controller = UpdateWindow(language: args[1], lockPath: args[2], installer: pid, artwork: image)
app.delegate = controller
app.run()
