import CoreGraphics
import Foundation
import ImageIO

// The caller must bind both representations to the same approved image copy.
// This code only interprets the supplied bytes. It never opens an annotation.
enum SideDiveImageRegion {
    static func correctedTIFF(pdf: Data, tiff: Data) -> Data? {
        guard pdf.count <= 32 * 1_048_576, tiff.count <= 16 * 1_048_576,
              pdf.starts(with: "%PDF-".utf8), pdf.suffix(64).range(of: Data("%%EOF".utf8)) != nil,
              tiff.starts(with: [73, 73, 42, 0]) || tiff.starts(with: [77, 77, 0, 42]),
              let provider = CGDataProvider(data: pdf as CFData),
              let document = CGPDFDocument(provider), !document.isEncrypted, document.allowsCopying,
              document.numberOfPages == 1, let page = document.page(at: 1),
              let crop = selection(page) else { return nil }

        // The affected representation uses one pixel per PDF point, truncated.
        // Reject scaling, orientation changes and multiple images before decoding.
        let w = Int(crop.width), h = Int(crop.height)
        guard w >= 16, h >= 16, w <= 4096, h <= 4096, w * h <= 2_097_152,
              let source = CGImageSourceCreateWithData(tiff as CFData, nil),
              CGImageSourceGetType(source) as String? == "public.tiff",
              CGImageSourceGetCount(source) == 1, CGImageSourceGetStatus(source) == .statusComplete,
              let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              info[kCGImagePropertyPixelWidth] as? Int == w, info[kCGImagePropertyPixelHeight] as? Int == h,
              info[kCGImagePropertyDepth] as? Int == 8,
              info[kCGImagePropertyOrientation] == nil || info[kCGImagePropertyOrientation] as? Int == 1,
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil),
              image.width == w, image.height == h, image.bitsPerComponent == 8, image.colorSpace?.model == .rgb,
              let supplied = pixels(w, h, draw: { $0.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h)) }),
              CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete,
              let origin = render(page, w, h, .zero), matches(supplied, origin),
              let target = render(page, w, h, crop.origin), differs(supplied, target)
        else { return nil }
        return rgbTIFF(target, w, h)
    }

    // Read the explicit box as well as the effective box. Some PDF readers
    // silently normalise reversed coordinates or intersect them with MediaBox.
    private static func selection(_ page: CGPDFPage) -> CGRect? {
        let media = page.getBoxRect(.mediaBox), crop = page.getBoxRect(.cropBox)
        var raw: CGPDFArrayRef?
        guard page.rotationAngle == 0, media.origin == .zero,
              media.width <= 8192, media.height <= 8192, media.width * media.height <= 16_777_216,
              !crop.isEmpty, media.contains(crop), max(crop.minX, crop.minY) >= 1,
              let dictionary = page.dictionary, CGPDFDictionaryGetArray(dictionary, "CropBox", &raw),
              let raw, CGPDFArrayGetCount(raw) == 4 else { return nil }
        var unit: CGPDFReal = 1
        if CGPDFDictionaryGetNumber(dictionary, "UserUnit", &unit), unit != 1 { return nil }
        for (i, expected) in [crop.minX, crop.minY, crop.maxX, crop.maxY].enumerated() {
            var value: CGPDFReal = 0
            guard CGPDFArrayGetNumber(raw, i, &value), value.isFinite, abs(value - expected) < 0.000001 else { return nil }
        }
        return crop
    }

    private typealias Pixel = SIMD4<UInt8>

    private static func pixels(_ w: Int, _ h: Int, draw: (CGContext) -> Void) -> [Pixel]? {
        var result = [Pixel](repeating: .zero, count: w * h)
        let ok = result.withUnsafeMutableBytes { bytes -> Bool in
            guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                  let context = CGContext(data: bytes.baseAddress, width: w, height: h, bitsPerComponent: 8,
                                          bytesPerRow: w * 4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            else { return false }
            draw(context)
            return true
        }
        return ok ? result : nil
    }

    private static func render(_ page: CGPDFPage, _ w: Int, _ h: Int, _ point: CGPoint) -> [Pixel]? {
        pixels(w, h) { context in
            context.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
            context.fill(CGRect(x: 0, y: 0, width: w, height: h))
            context.translateBy(x: -point.x, y: -point.y)
            context.drawPDFPage(page)
        }
    }

    // Require close agreement in every colour channel, without a systematic
    // tint, transparent pixels, large local changes or near-empty content.
    private static func matches(_ a: [Pixel], _ b: [Pixel]) -> Bool {
        let n = a.count
        var total = SIMD3<Int>.zero, drift = SIMD3<Int>.zero, outliers = 0
        for i in a.indices {
            guard a[i].w == 255 else { return false }
            let d = SIMD3(Int(a[i].x) - Int(b[i].x), Int(a[i].y) - Int(b[i].y), Int(a[i].z) - Int(b[i].z))
            let error = SIMD3(abs(d.x), abs(d.y), abs(d.z))
            guard error.max() <= 32 else { return false }
            if error.max() > 16 { outliers += 1 }
            total &+= error
            drift &+= d
        }
        return total.max() <= 2 * n && max(abs(drift.x), abs(drift.y), abs(drift.z)) * 2 < n &&
            outliers * 500 <= n && hasDetail(a)
    }

    private static func differs(_ a: [Pixel], _ b: [Pixel]) -> Bool {
        var changed = 0
        for i in a.indices {
            if max(abs(Int(a[i].x) - Int(b[i].x)), abs(Int(a[i].y) - Int(b[i].y)),
                   abs(Int(a[i].z) - Int(b[i].z))) > 32 { changed += 1 }
        }
        return changed * 20 > a.count && hasDetail(b)
    }

    private static func hasDetail(_ pixels: [Pixel]) -> Bool {
        var sum = 0, squares = 0
        for p in pixels {
            let level = (Int(p.x) + Int(p.y) + Int(p.z)) / 3
            sum += level
            squares += level * level
        }
        let n = pixels.count
        return squares * n - sum * sum > 64 * n * n
    }

    // One uncompressed RGB strip. Only the pixel layout is described. No
    // inherited TIFF tags, profiles, thumbnails, paths or additional pages.
    private static func rgbTIFF(_ pixels: [Pixel], _ w: Int, _ h: Int) -> Data {
        let tags = 10, bits = 8 + 2 + tags * 12 + 4, start = bits + 6
        var data = Data([73, 73, 42, 0, 8, 0, 0, 0])
        func u16(_ v: Int) {
            data.append(UInt8(truncatingIfNeeded: v))
            data.append(UInt8(truncatingIfNeeded: v >> 8))
        }
        func u32(_ v: Int) { u16(v); u16(v >> 16) }
        func entry(_ tag: Int, _ type: Int, _ value: Int, count: Int = 1) {
            u16(tag); u16(type); u32(count); u32(value)
        }
        u16(tags)
        entry(256, 4, w); entry(257, 4, h); entry(258, 3, bits, count: 3)
        entry(259, 3, 1); entry(262, 3, 2); entry(273, 4, start)
        entry(277, 3, 3); entry(278, 4, h); entry(279, 4, 3 * w * h); entry(284, 3, 1)
        u32(0); u16(8); u16(8); u16(8)
        data.count = start + 3 * w * h
        data.withUnsafeMutableBytes { (out: UnsafeMutableRawBufferPointer) in
            for i in pixels.indices {
                out[start + 3 * i] = pixels[i].x
                out[start + 3 * i + 1] = pixels[i].y
                out[start + 3 * i + 2] = pixels[i].z
            }
        }
        return data
    }
}
