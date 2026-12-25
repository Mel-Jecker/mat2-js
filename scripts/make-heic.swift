// Generates the HEIC fixtures. Only works on macOS: swift scripts/make-heic.swift tests/data
import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

let folder = URL(fileURLWithPath: CommandLine.arguments[1])

/// A gradient with a few rectangles, to be able to tell a missing or misplaced tile
func picture(_ width: Int, _ height: Int, alpha: Bool) -> CGImage {
  let info: CGImageAlphaInfo = alpha ? .premultipliedLast : .noneSkipLast
  let context = CGContext(
    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
    space: CGColorSpace(name: CGColorSpace.displayP3)!, bitmapInfo: info.rawValue)!
  if !alpha {
    context.setFillColor(red: 0.2, green: 0.4, blue: 0.6, alpha: 1)
    context.fill(CGRect(x: 0, y: 0, width: width, height: height))
  }
  for i in 0..<12 {
    let step = Double(i) / 12
    context.setFillColor(red: step, green: 1 - step, blue: 0.5, alpha: alpha ? 0.5 : 1)
    context.fill(CGRect(x: Double(width) * step, y: Double(height) * step, width: Double(width) / 9, height: Double(height) / 5))
  }
  return context.makeImage()!
}

func write(_ name: String, _ image: CGImage, _ properties: [CFString: Any], auxiliary: [CFString: [CFString: Any]] = [:]) {
  let out = CGImageDestinationCreateWithURL(folder.appendingPathComponent(name) as CFURL, UTType.heic.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(out, image, properties as CFDictionary)
  for (type, data) in auxiliary { CGImageDestinationAddAuxiliaryDataInfo(out, type, data as CFDictionary) }
  precondition(CGImageDestinationFinalize(out))
}

/// A depth map or an HDR gain map
func map(_ width: Int, _ height: Int, _ format: OSType) -> [CFString: Any] {
  let data = Data((0..<width * height).map { UInt8($0 % width * 255 / width) })
  return [
    kCGImageAuxiliaryDataInfoData: data,
    kCGImageAuxiliaryDataInfoDataDescription: ["Width": width, "Height": height, "BytesPerRow": width, "PixelFormat": format] as [String: Any],
  ]
}

// A photo taken with a phone, held vertically, in portrait mode
write(
  "dirty.heic", picture(1200, 900, alpha: false),
  [
    kCGImagePropertyOrientation: 6,
    kCGImageDestinationEmbedThumbnail: true,
    kCGImageDestinationLossyCompressionQuality: 0.4,
    kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFMake: "Apple", kCGImagePropertyTIFFModel: "iPhone 15"],
    kCGImagePropertyExifDictionary: [kCGImagePropertyExifDateTimeOriginal: "2024:01:02 03:04:05"],
    kCGImagePropertyGPSDictionary: [
      kCGImagePropertyGPSLatitude: 46.5191, kCGImagePropertyGPSLatitudeRef: "N",
      kCGImagePropertyGPSLongitude: 6.5668, kCGImagePropertyGPSLongitudeRef: "W",
    ],
    kCGImagePropertyIPTCDictionary: [kCGImagePropertyIPTCByline: ["John Doe"]],
  ],
  auxiliary: [
    kCGImageAuxiliaryDataTypePortraitEffectsMatte: map(600, 448, kCVPixelFormatType_OneComponent8),
    kCGImageAuxiliaryDataTypeHDRGainMap: map(600, 448, kCVPixelFormatType_OneComponent8),
  ])
write(
  "transparent.heic", picture(160, 120, alpha: true),
  [kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFSoftware: "Secret"]])
