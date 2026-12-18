import AgentCore
import AppKit
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

enum ImageAttachment {
  private static func thumbnail(_ data: Data) throws -> CGImage {
    guard data.count <= AttachmentLimits.maximumBytes else { throw AttachmentError.tooLarge }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: 4096,
    ]
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
      let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    else { throw AttachmentError.invalidFile }
    return image
  }

  static func png(_ data: Data) async throws -> Data {
    let image = try thumbnail(data)
    let output = NSMutableData()
    guard
      let destination = CGImageDestinationCreateWithData(
        output, UTType.png.identifier as CFString, 1, nil)
    else {
      throw AttachmentError.invalidFile
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { throw AttachmentError.invalidFile }
    guard output.length <= AttachmentLimits.maximumBytes else { throw AttachmentError.tooLarge }
    return output as Data
  }

  static func preview(at url: URL) async throws -> CGImage {
    guard url.isFileURL else { throw AttachmentError.invalidFile }
    let file = try FileHandle(forReadingFrom: url)
    defer { try? file.close() }
    return try thumbnail(file.read(upToCount: AttachmentLimits.maximumBytes + 1) ?? Data())
  }
}

struct AttachmentView: View {
  let chat: Conversation
  let file: AttachmentRef
  @State private var showing = false
  @State private var saving = false
  private var image: Bool { UTType(mimeType: file.mediaType)?.conforms(to: .image) == true }

  var body: some View {
    Button {
      if image { showing = true } else { save() }
    } label: {
      Label(file.name, systemImage: image ? "photo" : "arrow.down.doc")
        .lineLimit(1).truncationMode(.middle).frame(maxWidth: 230, alignment: .leading)
    }
    .disabled(saving)
    .help(image ? "View \(file.name)" : "Save \(file.name)…")
    .contextMenu { Button("Save As…", action: save) }
    .sheet(isPresented: $showing) { ImageViewer(chat: chat, file: file) }
  }

  private func save() {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = URL(filePath: file.name).lastPathComponent
    guard panel.runModal() == .OK, let url = panel.url else { return }
    saving = true
    Task {
      defer { saving = false }
      do {
        let source = try await chat.preview(file)
        try await Task.detached {
          try Data(contentsOf: source).write(to: url, options: .atomic)
        }.value
      } catch { chat.error = error.localizedDescription }
    }
  }
}

private struct ImageViewer: View {
  let chat: Conversation
  let file: AttachmentRef
  @Environment(\.dismiss) private var dismiss
  @State private var image: CGImage?
  @State private var failure: String?
  @State private var zoom = 1.0

  var body: some View {
    VStack {
      HStack {
        Text(file.name).lineLimit(1).truncationMode(.middle)
        Spacer()
        Slider(value: $zoom, in: 1...5) { Text("Zoom") }.frame(maxWidth: 180)
        Button("Done") { dismiss() }.keyboardShortcut(.cancelAction)
      }.padding()
      GeometryReader { area in
        ScrollView([.horizontal, .vertical]) {
          ZStack {
            if let image {
              Image(image, scale: 1, label: Text(file.name)).resizable().scaledToFit()
            } else if let failure {
              ContentUnavailableView(
                "Image unavailable", systemImage: "photo", description: Text(failure))
            } else {
              ProgressView()
            }
          }.frame(width: area.size.width * zoom, height: area.size.height * zoom)
        }
      }
    }
    .frame(minWidth: 450, idealWidth: 700, minHeight: 350, idealHeight: 540)
    .task {
      do { image = try await ImageAttachment.preview(at: chat.preview(file)) } catch {
        failure = error.localizedDescription
      }
    }
  }
}
