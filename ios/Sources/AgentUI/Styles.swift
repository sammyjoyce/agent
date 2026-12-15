import SwiftUI

private let statusLineInset: CGFloat = 14

// Respond: accept target -> reveal context under the sheet -> dismiss -> focus onDismiss.
// Dictate: touch down -> follow the live level -> transcribe -> return to the editor.
@MainActor enum ChatMotion {
  static let control = Animation.snappy(duration: 0.22)
  static let context = Animation.spring(duration: 0.3, bounce: 0.08)
  static let scroll = Animation.smooth(duration: 0.34)
  static let contextEntrance = AnyTransition.offset(y: 6).combined(with: .opacity).animation(
    context)
}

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

  /// A bar pinned under scrolling content. From iOS 26 the system blends the content's edge into
  /// it. Earlier systems draw the bar material behind it.
  @ViewBuilder
  func pinnedBottomBar(@ViewBuilder _ bar: () -> some View) -> some View {
    if #available(iOS 26.0, macOS 26.0, *) {
      safeAreaBar(edge: .bottom) { bar() }
    } else {
      safeAreaInset(edge: .bottom) { bar().background(.bar) }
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

extension ShapeStyle where Self == Color {
  static var supportingText: Color { .primary.opacity(0.7) }
}

struct HorizontalBlock<Content: View>: View {
  @ViewBuilder let content: Content
  @State private var overflow: Edge.Set = []

  var body: some View {
    ScrollView(.horizontal) { content }
      .onScrollGeometryChange(for: Edge.Set.self) { geometry in
        var edges: Edge.Set = []
        if geometry.visibleRect.minX > 1 { edges.insert(.leading) }
        if geometry.visibleRect.maxX < geometry.contentSize.width - 1 { edges.insert(.trailing) }
        return edges
      } action: { _, edges in
        overflow = edges
      }
      .mask {
        HStack(spacing: 0) {
          if overflow.contains(.leading) { fade(from: .trailing, to: .leading) }
          Rectangle()
          if overflow.contains(.trailing) { fade(from: .leading, to: .trailing) }
        }
      }
  }

  private func fade(from start: UnitPoint, to end: UnitPoint) -> some View {
    LinearGradient(colors: [.black, .clear], startPoint: start, endPoint: end)
      .frame(width: 20)
  }
}

struct TagLabel: View {
  let text: String
  init(_ text: String) { self.text = text }

  var body: some View {
    Text(text)
      .font(.caption2.weight(.semibold))
      .foregroundStyle(.primary)
      .padding(.horizontal, 6)
      .padding(.vertical, 2)
      .background(.fill.tertiary, in: Capsule())
      .fixedSize()
  }
}
