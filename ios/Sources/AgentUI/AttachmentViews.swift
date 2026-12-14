import AgentCore
import SwiftUI

struct AttachmentLabel: View {
  let reference: AttachmentRef
  var body: some View {
    Label {
      VStack(alignment: .leading, spacing: 2) {
        Text(reference.name).font(.callout).lineLimit(2).truncationMode(.middle)
        Text(
          ByteCountFormatter.string(fromByteCount: Int64(reference.sizeBytes), countStyle: .file)
        )
        .font(.caption).monospacedDigit().foregroundStyle(.supportingText)
      }
    } icon: {
      Image(systemName: symbol).font(.title3).symbolRenderingMode(.hierarchical)
        .foregroundStyle(.secondary)
    }
    .padding(.horizontal, 12).padding(.vertical, 10)
    .background(.fill.quaternary, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
  }

  private var symbol: String {
    let type = reference.mediaType
    if type.hasPrefix("image/") { return "photo" }
    if type.hasPrefix("text/") { return "doc.text" }
    return type == "application/pdf" ? "doc.richtext" : "doc"
  }
}

#if os(iOS)
  import ImageIO
  import CoreTransferable
  import UIKit
  import UniformTypeIdentifiers

  struct ImportedPhoto: Transferable, Sendable {
    let data: Data
    static var transferRepresentation: some TransferRepresentation {
      FileRepresentation(importedContentType: .image) { received in
        guard let source = CGImageSourceCreateWithURL(received.file as CFURL, nil) else {
          throw AttachmentError.invalidFile
        }
        return ImportedPhoto(data: try jpeg(source))
      }
    }
    // Pi accepts JPEG/PNG images. Decode a bounded thumbnail rather than the full photo.
    private static func jpeg(_ source: CGImageSource) throws -> Data {
      guard
        let image = CGImageSourceCreateThumbnailAtIndex(
          source, 0,
          [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 3072,
            kCGImageSourceShouldCacheImmediately: true,
          ] as CFDictionary),
        let encoded = UIImage(cgImage: image).jpegData(compressionQuality: 0.9)
      else { throw AttachmentError.invalidFile }
      guard encoded.count <= AttachmentLimits.maximumBytes else { throw AttachmentError.tooLarge }
      return encoded
    }
  }
#endif
