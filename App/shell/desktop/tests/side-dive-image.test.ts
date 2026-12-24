import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

// Use the live implementation with an in-memory BGRA buffer. No display,
// user window, model or screen recording access is required.
it.runIf(process.platform === "darwin")("preserves sRGB colours and scales inspections within the native pixel budget", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../../../native-computer-use/apps/OpenComputerUse/Sources/OpenComputerUse/SideDiveWatch.swift"), "utf8");
  const part = (name: string) => {
    const at = source.indexOf("private enum " + name + " {");
    const end = source.indexOf("\n}\n", at);
    expect(at).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(at);
    return source.slice(at, end + 2);
  };
  const dir = mkdtempSync(join(tmpdir(), "side-dive-colour-"));
  try {
    const script = join(dir, "Probe.swift");
    const binary = join(dir, "probe");
    const checks = `@main private enum Probe {
    static func main() {
        typealias Budget = SideDiveInspectionSize
        func size(_ w: CGFloat, _ h: CGFloat, _ scale: Float) -> Budget.Layout? {
            Budget.proposed(contentSize: CGSize(width: w, height: h), pointPixelScale: scale)
        }
        precondition(size(0, 99, 1) == nil && size(.infinity, 1, 2) == nil && size(1, 1, .nan) == nil)
        precondition(size(2560, 1440, 2)?.size == CGSize(width: 1920, height: 1080))
        precondition(size(1024, 576, 2)!.size.width < 1280)
        func live(_ w: CGFloat, _ h: CGFloat, _ scale: Float) -> CGSize? {
            Budget.regular(contentSize: CGSize(width: w, height: h), pointPixelScale: scale)
        }
        precondition(live(0, 99, 1) == nil && live(.infinity, 1, 2) == nil && live(2, 2, .nan) == nil)
        // The ordinary and explicit inspection budgets can overlap. In that
        // case the stream must not advertise an upscaled or narrower sample.
        for (w,h,scale,normal,detail) in [
            (CGFloat(1024), CGFloat(576), Float(2), CGSize(width: 1024, height: 576), false),
            (1113, 839, 2, CGSize(width: 1018, height: 768), false),
            (1280, 728, 2, CGSize(width: 1024, height: 582), false),
            (1512, 982, 2, CGSize(width: 1024, height: 664), true),
            (2560, 1440, 2, CGSize(width: 1056, height: 594), true),
            (3840, 2160, 1, CGSize(width: 1152, height: 648), true),
            (2048, 2048, 2, CGSize(width: 864, height: 864), true),
            (333, 777, 1.5, CGSize(width: 438, height: 1024), false),
            (199, 101, 1, CGSize(width: 198, height: 100), false)
        ] {
            precondition(live(w, h, scale) == normal)
            precondition(live(h, w, scale) == CGSize(width: normal.height, height: normal.width))
            let i = size(w, h, scale)!.size
            precondition((i.width > normal.width && i.height > normal.height) == detail)
        }
        for w in [54, 1023, 1536, 2560, 4096, 5001] {
            for h in [80, 605, 980, 1501, 2011] {
                for scale: Float in [1, 1.5, 2] {
                    let b = size(CGFloat(w), CGFloat(h), scale)!
                    let s = live(CGFloat(w), CGFloat(h), scale)!
                    precondition(s.width <= b.physical.width && s.height <= b.physical.height)
                    precondition(Int(s.width) % 2 == 0 && Int(s.height) % 2 == 0)
                    precondition(ceil(s.width / 32) * ceil(s.height / 32) <= 768)
                    precondition(b.size.width <= b.physical.width && b.size.height <= b.physical.height)
                    precondition(Int(b.size.width) % 2 == 0 && Int(b.size.height) % 2 == 0)
                    precondition(b.blocks > 0 && b.blocks <= 2048)
                }
            }
        }
        print("geometry")
        if #available(macOS 14.0, *) {
            let config = SCStreamConfiguration()
            SideDiveImage.configure(config)
            precondition(config.colorSpaceName == CGColorSpace.sRGB && config.pixelFormat == kCVPixelFormatType_32BGRA)
        }
        let rgb = CGColorSpace(name: CGColorSpace.sRGB)!
        let colours: [[UInt8]] = [[65, 212, 130], [33, 128, 235], [229, 64, 26], [12, 28, 45]]
        let width = 256, height = 64
        var tmp: CVPixelBuffer?
        let status = CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA,
                                        nil, &tmp)
        precondition(status == kCVReturnSuccess)
        let buffer = tmp!
        CVBufferSetAttachment(buffer, kCVImageBufferCGColorSpaceKey, rgb, .shouldPropagate)
        CVPixelBufferLockBaseAddress(buffer, [])
        let ptr = CVPixelBufferGetBaseAddress(buffer)!.assumingMemoryBound(to: UInt8.self)
        for y in 0..<height {
            for x in 0..<width {
                let c = colours[x/64], base = y * CVPixelBufferGetBytesPerRow(buffer) + x * 4
                ptr[base] = c[2]; ptr[base+1] = c[1]; ptr[base+2] = c[0]; ptr[base+3] = 255
            }
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        let ci = CIContext(options: [.useSoftwareRenderer: true])
        let bytes = SideDiveImage.jpeg(buffer, using: ci)!
        let sample = CGImageSourceCreateWithData(bytes as CFData, nil)!
        let image = CGImageSourceCreateImageAtIndex(sample, 0, nil)!
        precondition(image.width == width && image.height == height && image.colorSpace?.name == CGColorSpace.sRGB)
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                bytesPerRow: width * 4, space: rgb, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        let output = context.data!.assumingMemoryBound(to: UInt8.self)
        for (i, colour) in colours.enumerated() {
            for j in 0...2 {
                let value = output[(width * 32 + i * 64 + 32) * 4 + j]
                precondition(abs(Int(value) - Int(colour[j])) < 5)
            }
        }
        print("colours")
    }
}
`;
    const imports = "import Foundation\nimport CoreImage\nimport CoreMedia\nimport ImageIO\n@preconcurrency import ScreenCaptureKit\n";
    writeFileSync(script, [imports, part("SideDiveImage"), part("SideDiveInspectionSize"), checks].join("\n"));
    execFileSync("xcrun", ["--sdk", "macosx", "swiftc", "-swift-version", "6", "-parse-as-library", script, "-o", binary],
      { timeout: 75_000, stdio: "pipe" });
    expect(execFileSync(binary, { encoding: "utf8", timeout: 10_000 }).trim().split("\n"))
      .toEqual(["geometry", "colours"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
