import SwiftUI

private let statusLineInset: CGFloat = 14

extension View {
  /// Both system materials follow Reduce Transparency and Increase Contrast.
  @ViewBuilder
  func glassSurface(in shape: some InsettableShape) -> some View {
    if #available(iOS 26.0, macOS 26.0, *) {
      glassEffect(.regular, in: shape)
    } else {
      background(.regularMaterial, in: shape)
        .overlay { shape.strokeBorder(.separator, lineWidth: 0.5) }
    }
  }

  @ViewBuilder
  func glassButtonStyle() -> some View {
    if #available(iOS 26.0, macOS 26.0, *) {
      buttonStyle(.glass)
    } else {
      buttonStyle(.bordered)
    }
  }

  @ViewBuilder
  func concentricBackground(_ style: some ShapeStyle, fallbackRadius: CGFloat) -> some View {
    if #available(iOS 26.0, macOS 26.0, *) {
      background(style, in: ConcentricRectangle(corners: .concentric, isUniform: true))
    } else {
      background(style, in: RoundedRectangle(cornerRadius: fallbackRadius, style: .continuous))
    }
  }

  func statusLine() -> some View {
    font(.footnote)
      .padding(.horizontal, statusLineInset).padding(.vertical, 6)
      .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
  }

  func mainActionButtonStyle() -> some View {
    buttonStyle(.borderedProminent).tint(.primary).foregroundStyle(.background)
  }

  /// Caps Dynamic Type, because the glyph's slot has a fixed size.
  func controlGlyph(_ font: Font) -> some View {
    self.font(font).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
  }

  func statusAction() -> some View {
    buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small)
  }
}

struct StatusCard<Content: View>: View {
  @ViewBuilder let content: Content

  var body: some View {
    Group(subviews: content) { lines in
      if !lines.isEmpty {
        VStack(spacing: 0) {
          ForEach(lines) { line in
            line
            if line.id != lines.last?.id { Divider().padding(.leading, statusLineInset) }
          }
        }
        .glassSurface(in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .padding(.horizontal, 12).padding(.vertical, 3)
        .zIndex(1)
      }
    }
  }
}

/// Blends the edge of scrolled content into the opaque chrome beside it, where the content is
/// laid out next to that chrome and the system draws no scroll edge effect of its own.
struct ScrollEdgeFade: View {
  let fading: VerticalEdge
  static let height: CGFloat = 16

  var body: some View {
    Rectangle().fill(.background)
      .mask {
        LinearGradient(
          colors: [.black, .clear], startPoint: fading == .top ? .top : .bottom,
          endPoint: fading == .top ? .bottom : .top)
      }
      .frame(height: Self.height)
      .allowsHitTesting(false).accessibilityHidden(true)
  }
}

/// Orange that reads as text: dark enough on a light background and light enough on a dark one,
/// and further from the background with Increase Contrast.
struct AttentionStyle: ShapeStyle {
  func resolve(in environment: EnvironmentValues) -> Color {
    let highContrast = environment.colorSchemeContrast == .increased
    return if environment.colorScheme == .dark {
      highContrast
        ? Color(red: 1.0, green: 0.70, blue: 0.42) : Color(red: 0.98, green: 0.57, blue: 0.24)
    } else {
      highContrast
        ? Color(red: 0.58, green: 0.17, blue: 0.0) : Color(red: 0.76, green: 0.25, blue: 0.05)
    }
  }
}

extension ShapeStyle where Self == AttentionStyle {
  static var attention: AttentionStyle { AttentionStyle() }
}

struct TagLabel: View {
  let text: String
  init(_ text: String) { self.text = text }

  var body: some View {
    Text(text)
      .font(.caption2.weight(.semibold))
      .foregroundStyle(.secondary)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(.fill.tertiary, in: Capsule())
      .fixedSize()
  }
}
