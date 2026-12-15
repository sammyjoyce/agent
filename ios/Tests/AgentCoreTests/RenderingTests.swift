#if os(macOS) || AGENT_APP_HOST
  import CoreGraphics
  import SwiftUI
  import Testing

  @testable import AgentCore
  @testable import AgentUI

  #if os(iOS)
    import ImageIO
    import Network
    import UIKit
    import UniformTypeIdentifiers
  #else
    import AppKit
  #endif

  // Hosted captures share one scene and must own its key window serially.
  @Suite(.serialized) struct NativeRenderingTests {
    #if os(iOS)
      @Test @MainActor
      func nativeComposerCopiesAndClearsWithoutWaitingForAnotherRunLoop() async throws {
        let editor = ComposerEditor()
        var draft = "A restored unsent note"
        var focused = false
        let content = ComposerTextView(
          text: Binding(get: { draft }, set: { draft = $0 }),
          focused: Binding(get: { focused }, set: { focused = $0 }),
          enabled: true, editor: editor)
        let host = UIHostingController(rootView: content)
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          window.rootViewController = nil
          previous?.makeKey()
        }
        window.layoutIfNeeded()
        let view = try #require(editor.view)
        #expect(view.text == draft)
        #expect(view.becomeFirstResponder())
        let text = "An uncommitted parcel note"
        view.selectedRange = NSRange(location: 0, length: view.text.utf16.count)
        view.setMarkedText(text, selectedRange: NSRange(location: text.utf16.count, length: 0))
        #expect(view.markedTextRange != nil)
        var submitted: String?
        #expect(
          editor.submit {
            submitted = $0
            draft = ""
            return true
          })
        // No await, layout pass or focus change may be needed to clear glyphs.
        #expect(submitted == text)
        #expect(view.text.isEmpty)
        #expect(view.markedTextRange == nil)
        #expect(view.isFirstResponder)
        view.insertText(text)
        #expect(view.text == text)
        #expect(draft == text)
        #expect(!editor.submit { _ in false })
        #expect(view.text == text)
        #expect(view.isFirstResponder)
        #expect(
          editor.submit { _ in
            draft = ""
            return true
          })
        // A local rejection may restore the identical copy before SwiftUI's
        // next update. It must still reach the already-cleared native view.
        host.rootView = ComposerTextView(
          text: .constant(text), focused: .constant(true), enabled: true, editor: editor)
        try await Task.sleep(for: .milliseconds(100))
        #expect(editor.view === view)
        #expect(view.text == text)
        #expect(view.isFirstResponder)
      }

      @Test(arguments: [false, true]) @MainActor
      func sendingClearsNativeMarkedTextWithoutDismissingTheKeyboard(stopping: Bool) async throws {
        let entered = AsyncStream<Void>.makeStream()
        let admission = AsyncStream<Bool>.makeStream()
        defer { admission.continuation.finish() }
        let model = ChatModel(admit: { _ in
          entered.continuation.yield(())
          for await result in admission.stream { return result }
          return false
        })
        try await withConnectedCoordinator(model) { _, directory in
          let host = UIHostingController(rootView: MainChatView(model: model))
          let scene = try #require(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
          let previous = scene.windows.first(where: \.isKeyWindow)
          let window = UIWindow(windowScene: scene)
          window.rootViewController = host
          window.makeKeyAndVisible()
          defer {
            window.isHidden = true
            window.rootViewController = nil
            previous?.makeKey()
          }
          window.layoutIfNeeded()
          try await Task.sleep(for: .milliseconds(100))
          @MainActor func input(in view: UIView) -> (UIView & UITextInput)? {
            if let input = view as? (UIView & UITextInput) { return input }
            for child in view.subviews {
              if let input = input(in: child) { return input }
            }
            return nil
          }
          let editor = try #require(input(in: host.view))
          #expect(editor.becomeFirstResponder())
          let text = "The test parcel is ready"
          editor.setMarkedText(text, selectedRange: NSRange(location: text.utf16.count, length: 0))
          #expect(model.draft == text)
          #expect(editor.markedTextRange != nil)
          let sending = Task { await model.send() }
          for await _ in entered.stream { break }
          try await Task.sleep(for: .milliseconds(100))
          let range = try #require(
            editor.textRange(from: editor.beginningOfDocument, to: editor.endOfDocument))
          #expect(editor.text(in: range) == "", "Sent text must leave the actual native editor")
          #expect(editor.isFirstResponder)
          #expect(model.draft.isEmpty)
          if stopping {
            await model.detach(directory.profile)
          } else {
            editor.insertText("The next parcel")
            try await Task.sleep(for: .milliseconds(100))
            #expect(model.draft == "The next parcel")
          }
          admission.continuation.yield(true)
          await sending.value
          try await Task.sleep(for: .milliseconds(100))
          let expected = stopping ? "" : "The next parcel"
          let next = try #require(
            editor.textRange(from: editor.beginningOfDocument, to: editor.endOfDocument))
          #expect(editor.text(in: next) == expected)
          #expect(editor.isFirstResponder)
          #expect(model.draft == expected)
        }
      }
    #endif

    @MainActor private func renderRows(
      _ rows: [ChatRow], size: DynamicTypeSize = .large, scheme: ColorScheme = .light,
      expandedActivity: Bool = false, inspection: ToolDetailsAvailable? = nil
    ) async throws -> CGImage {
      let models = rows.map(RowModel.init)
      let content = VStack(alignment: .leading, spacing: 22) {
        if expandedActivity {
          ForEach(TranscriptItem.grouped(models)) { item in
            switch item {
            case .activity(let group):
              ActivityGroupView(
                group: group,
                expansion: .constant(
                  ActivityExpansion(groups: [group.id], items: Set(group.rows.map(\.id)))),
                details: { row in .unavailable(.init(callId: row.tool?.callId ?? "")) })
            case .message(let model):
              MessageRow(model: model, retry: { _ in }, restore: { _ in }, discard: { _ in })
            }
          }
        } else {
          ForEach(models) { model in
            MessageRow(model: model, retry: { _ in }, restore: { _ in }, discard: { _ in })
          }
        }
        if let inspection {
          ToolContent(
            title: "Output", content: inspection.output, name: inspection.name,
            preview: rows.first?.presentation == nil ? nil : rows.first?.text)
        }
      }
      .padding(16)
      .frame(width: 390)
      .environment(\.dynamicTypeSize, size)
      .environment(\.colorScheme, scheme)
      .background(.background)
      // Capture the native hierarchy: ImageRenderer omits platform-backed
      // controls and scroll views, which contain the code blocks and tables.
      #if os(iOS)
        let host = UIHostingController(rootView: content)
        let dimensions = host.sizeThatFits(
          in: CGSize(width: 390, height: CGFloat.greatestFiniteMagnitude))
        #expect(dimensions.width == 390)
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
        // A scene resizes its root view to the device. Keep the measured view
        // as a fixed-size child so narrow captures retain their leading edge.
        let container = UIViewController()
        window.rootViewController = container
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          host.willMove(toParent: nil)
          host.view.removeFromSuperview()
          host.removeFromParent()
          window.rootViewController = nil
          previousWindow?.makeKey()
        }
        window.layoutIfNeeded()
        container.addChild(host)
        let viewport = UIView(
          frame: CGRect(
            origin: .zero,
            size: CGSize(
              width: dimensions.width, height: min(dimensions.height, container.view.bounds.height))
          ))
        viewport.clipsToBounds = true
        let scroll = UIScrollView(frame: viewport.bounds)
        scroll.showsVerticalScrollIndicator = false
        scroll.contentSize = dimensions
        viewport.addSubview(scroll)
        container.view.addSubview(viewport)
        scroll.addSubview(host.view)
        host.view.frame = CGRect(origin: .zero, size: dimensions)
        host.didMove(toParent: container)
        host.view.layoutIfNeeded()
        #expect(host.view.bounds.size == dimensions)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.preferredRange = .standard
        var frames: [(CGFloat, UIImage)] = []
        let pageHeight = try #require(viewport.bounds.height > 0 ? viewport.bounds.height : nil)
        // Capture only attached, visible native surfaces, then assemble the gallery.
        // This UIKit scroll view owns its content; the app's lazy SwiftUI scroll
        // view is never moved through UIKit.
        for index in 0..<Int(ceil(dimensions.height / pageHeight)) {
          let offset = min(CGFloat(index) * pageHeight, max(0, dimensions.height - pageHeight))
          scroll.setContentOffset(CGPoint(x: 0, y: offset), animated: false)
          try await Task.sleep(for: .milliseconds(50))
          viewport.layoutIfNeeded()
          let frame = UIGraphicsImageRenderer(size: viewport.bounds.size, format: format).image {
            _ in
            #expect(viewport.drawHierarchy(in: viewport.bounds, afterScreenUpdates: true))
          }
          frames.append((offset, frame))
        }
        let image = UIGraphicsImageRenderer(size: dimensions, format: format).image { context in
          (scheme == .dark ? UIColor.black : UIColor.white).setFill()
          context.fill(CGRect(origin: .zero, size: dimensions))
          for (offset, frame) in frames {
            frame.draw(in: CGRect(x: 0, y: offset, width: dimensions.width, height: pageHeight))
          }
        }
        let pixels = try #require(image.cgImage)
        try requireVisibleContent(pixels)
        return pixels
      #else
        let view = NSHostingView(rootView: content)
        view.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        view.setFrameSize(view.fittingSize)
        #expect(view.frame.width == 390)
        view.layoutSubtreeIfNeeded()
        let bitmap = try #require(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.effectiveAppearance.performAsCurrentDrawingAppearance {
          view.cacheDisplay(in: view.bounds, to: bitmap)
        }
        return try #require(bitmap.cgImage)
      #endif
    }

    @MainActor @Test func typedActivityRendersWithoutPrivateDetailsInLightAndDark() async throws {
      var transcript = Transcript()
      for (index, presentation, body) in [
        (
          0,
          MessagePresentation.command(
            .init(command: "printf 'literal output'", durationMs: 12, exitCode: 7)),
          "Literal **stdout**\nA second output line"
        ),
        (
          1, .fileChanges(.init(changes: [.init(operation: .update, path: "example.rs")])),
          "+new line\n-old line"
        ),
        (
          2,
          .agentCoordination(
            .init(
              action: .followup, agents: [.init(state: .completed, threadId: "child")],
              receiverThreadIds: ["child"])), ""
        ),
        (3, .plan, "1. **Keep** the existing conversation."),
      ] {
        transcript.message(
          .init(
            continuation: false, entryId: "typed-\(index)", finalChunk: true,
            presentation: presentation, role: index == 3 ? .assistant : .tool, text: body,
            tool: index < 3
              ? .init(
                callId: "typed-\(index)", name: "exec", status: index == 0 ? .failed : .finished)
              : nil))
      }
      for scheme in [ColorScheme.light, .dark] {
        let image = try await renderRows(transcript.rows, scheme: scheme, expandedActivity: true)
        #expect(image.width >= 390)
        #expect(image.height > 400)
        Attachment.record(image, named: "typed-activity-\(scheme)", as: .png)
      }
    }

    @MainActor @Test func richerLazyOutputRendersBeyondANonemptyTypedPreview() async throws {
      let preview = "Bounded preview\n[Output preview truncated]"
      var transcript = Transcript()
      transcript.message(
        .init(
          continuation: false, entryId: "retained", finalChunk: true,
          presentation: .tool(.init(namespace: "fixture")), role: .tool, text: preview,
          tool: .init(callId: "retained", name: "inspect", status: .finished)))
      let original = (0..<24).map { "Additional retained output line \($0)" }.joined(
        separator: "\n")
      let same = ToolDetailsAvailable(
        callId: "retained", input: .unavailable(.init(reason: .notRecorded)), name: "inspect",
        output: .text(.init(text: preview, truncated: false)), status: .finished)
      var richer = same
      richer.output = .text(.init(text: preview + "\n" + original, truncated: false))
      let collapsed = try await renderRows(transcript.rows, inspection: same)
      let expanded = try await renderRows(transcript.rows, inspection: richer)
      #expect(expanded.height > collapsed.height + 120)
      Attachment.record(expanded, named: "richer-retained-tool-output", as: .png)
    }

    @MainActor @Test func supportedMessageRowsRenderInLightAndDarkAppearance() async throws {
      var transcript = Transcript()
      let roles: [HistoryRole] = [
        .user, .assistant, .commentary, .partialAnswer, .final, .notice, .thinking,
      ]
      let file = AttachmentRef(
        id: "11111111-1111-4111-8111-111111111111", mediaType: "application/pdf",
        name: "Design notes.pdf",
        sha256: String(repeating: "a", count: 64), sizeBytes: 24576)
      for role in roles {
        transcript.message(
          .init(
            attachments: role == .user ? [file] : nil, continuation: false, entryId: role.rawValue,
            finalChunk: true,
            role: role,
            text: "A **useful** message with `inline code` and a [link](https://example.invalid).",
            tool: nil))
      }
      for status in [ToolStatus.running, .finished, .failed, .declined, .interrupted, .unknown] {
        transcript.message(
          .init(
            attachments: nil, continuation: false, entryId: "tool-\(status.rawValue)",
            finalChunk: true, role: .tool,
            text: "Build the native client",
            tool: .init(callId: status.rawValue, name: "build", status: status)))
      }
      transcript.message(
        .init(
          attachments: nil, continuation: false, entryId: "rich-answer", finalChunk: true,
          role: .final,
          text: """
            # Native rendering
            ## Second level
            ### Third level
            #### Fourth level
            ##### Fifth level
            ###### Sixth level

            Plain, *emphasis*, **strong**, ***both***, ~~struck through~~, `inline code`,
            and a [link](https://example.invalid).

            Unicode: café, 日本語, العربية, 🦀, and a combined accent: é.

            > A quoted update.

            - Unordered item
              - Nested item with a longer sentence that wraps onto another line.
            - Another item

            3. Ordered item

               A continuation paragraph stays indented without another number.

            4. Another item

            - [x] Completed task
            - [ ] Open task

            ~~~swift
            let message = "Hello 🦀"
            let deliberatelyWideLine = "Code remains on one line and scrolls horizontally at the phone's available width."
            ~~~

            ````markdown
            ```swift
            let nestedFence = "Preserved as code"
            ```
            ````

            | Check | Result | A deliberately wide third column |
            | --- | --- | --- |
            | Build | Passed | Code and tables can scroll horizontally |
            | Left\\|right | `inline code` | Escaped pipes stay in their cell |
            | - | : | Data that resembles a delimiter remains visible |
            | | An empty first cell | |

            ```swift
            let streaming = "An unfinished fence stays readable"
            """, tool: nil))
      for delivery in [Delivery.uncertain, .rejected] {
        transcript.pending(
          .init(
            attachments: nil, inputId: UUID().uuidString, mode: .steer,
            text: "Keep this original message"),
          delivery: delivery)
      }
      for scheme in [ColorScheme.light, .dark] {
        let image = try await renderRows(transcript.rows, scheme: scheme)
        #expect(image.width >= 390)
        #expect(image.height > 600)
        Attachment.record(image, named: "message-rows-\(scheme)", as: .png)
      }
      // Bound native offscreen surfaces while retaining every row at large text sizes.
      for start in stride(from: 0, to: transcript.rows.count, by: 4) {
        let rows = Array(transcript.rows[start..<min(start + 4, transcript.rows.count)])
        let accessible = try await renderRows(rows, size: .accessibility3)
        #expect(accessible.width >= 390)
        Attachment.record(
          accessible, named: "message-rows-accessibility-\(start / 4 + 1)", as: .png)
      }
    }

    @MainActor @Test func flatProseCompactActivityAndLiteralExpandedOutputKeepTheirNativeHierarchy()
      async throws
    {
      var transcript = Transcript()
      transcript.pending(
        .init(
          inputId: "native-example", mode: .steer, origin: .ios,
          text: "Check the saved request without changing its owner."), delivery: .saved)
      transcript.message(
        .init(
          continuation: false, entryId: "explanation", finalChunk: true,
          role: .assistant,
          text: """
            The saved request and the current connection can be inspected independently. Neither observation should submit another message.

            Keep the original input identifier while the coordinator reconnects. A receipt confirms storage, not completion of the work.

            Tool activity stays compact until it is opened. The answer remains ordinary readable prose, not a terminal transcript.
            """))
      transcript.message(
        .init(
          continuation: false, entryId: "command", finalChunk: true,
          presentation: .command(.init(command: "inspect-example --read-only", exitCode: 0)),
          role: .tool, text: "A bounded diagnostic result",
          tool: .init(callId: "read-only", name: "exec", status: .finished)))
      let output = ToolDetailsAvailable(
        callId: "read-only", input: .unavailable(.init(reason: .notRecorded)),
        name: "exec",
        output: .text(
          .init(
            text: """
              1: **literal output**, not Markdown emphasis
              2: let diagnostic = "a deliberately long line that remains horizontal native output rather than forcing the entire conversation wider";
              3: <result status="saved">unchanged</result>
              """, truncated: false)), status: .finished)
      for scheme in [ColorScheme.light, .dark] {
        let compact = try await renderRows(transcript.rows, scheme: scheme)
        let expanded = try await renderRows(
          transcript.rows, scheme: scheme, expandedActivity: true, inspection: output)
        #expect(compact.width >= 390)
        #expect(expanded.width == compact.width)
        #expect(expanded.height > compact.height)
        Attachment.record(compact, named: "native-reference-hierarchy-\(scheme)", as: .png)
        Attachment.record(expanded, named: "native-reference-literal-output-\(scheme)", as: .png)
      }
    }

    @MainActor @Test func nonSuccessToolStatesHaveDistinctNativeIconsAndCollapsedSummaries()
      async throws
    {
      func row(_ status: ToolStatus) throws -> ChatRow {
        var transcript = Transcript()
        transcript.message(
          .init(
            continuation: false, entryId: "tool-entry", finalChunk: true, role: .tool,
            text: "Check the requested result",
            tool: .init(callId: "tool-call", name: "verify_result", status: status)))
        return try #require(transcript.rows.first)
      }
      let finished = try await renderRows([row(.finished)])
      let finishedPixels = try #require(finished.dataProvider?.data) as Data
      for status in [ToolStatus.declined, .interrupted, .unknown] {
        let item = try row(status)
        let image = try await renderRows([item])
        let pixels = try #require(image.dataProvider?.data) as Data
        #expect(finishedPixels != pixels, "\(status.rawValue) must not render as success")
        let group = ActivityGroup(id: "activity:tool-entry", rows: [RowModel(item)])
        #expect(group.summary.contains(status.rawValue))
        Attachment.record(image, named: "tool-state-\(status.rawValue)", as: .png)
      }
    }

    #if os(iOS)
      private func requireVisibleContent(_ image: CGImage, region: CGRect? = nil) throws {
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try pixels.withUnsafeMutableBytes { buffer in
          let context = try #require(
            CGContext(
              data: buffer.baseAddress, width: image.width, height: image.height,
              bitsPerComponent: 8, bytesPerRow: image.width * 4,
              space: CGColorSpaceCreateDeviceRGB(),
              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
                | CGBitmapInfo.byteOrder32Big.rawValue))
          let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
          context.setFillColor(CGColor(gray: 1, alpha: 1))
          context.fill(bounds)
          context.draw(image, in: bounds)
          let area = (region ?? bounds).intersection(bounds).integral
          let bytes = try #require(buffer.bindMemory(to: UInt8.self).baseAddress)
          let first = Int(area.minY) * image.width * 4 + Int(area.minX) * 4
          var different = 0
          for y in Int(area.minY)..<Int(area.maxY) {
            for x in Int(area.minX)..<Int(area.maxX) {
              let offset = (y * image.width + x) * 4
              if (0..<3).contains(where: { bytes[offset + $0] != bytes[first + $0] }) {
                different += 1
              }
            }
          }
          #expect(
            different > Int(area.width * area.height) / 100, "Native transcript capture is blank")
        }
      }

      @MainActor private final class ConversationFixture {
        let model = ChatModel()
        private var details: [String: ToolDetails] = [:]
        private(set) var requests: Set<String> = []

        init() throws {
          var transcript = Transcript()
          transcript.message(
            .init(
              continuation: false, entryId: "request", finalChunk: true, role: .user,
              text: "Check the worker’s allocation logs and explain why its path is stale."))
          transcript.message(
            .init(
              continuation: false, entryId: "preamble", finalChunk: true, role: .commentary,
              text: "The saved allocation and live worker can be compared before changing anything."
            ))
          let commands: [(String, [String])] = [
            ("rg", ["-n", "allocation", "Sources/"]), ("tail", ["-n", "40", "logs/worker.log"]),
            ("ps", ["-o", "pid,comm", "-p", "42"]), ("cat", ["config/worker.json"]),
            ("ls", ["logs/"]), ("test", ["-d", "logs/current"]),
            ("readlink", ["logs/current"]), ("rg", ["-n", "pending", "logs/worker.log"]),
          ]
          for (index, command) in commands.enumerated() {
            if index.isMultiple(of: 3) {
              transcript.message(
                .init(
                  continuation: false, entryId: "thought-\(index)", finalChunk: true,
                  role: .thinking,
                  text: """
                    ### Check the saved allocation

                    The saved allocation and live process agree. The next check is whether the worker still reads an old path.

                    - Compare the recorded identifier.
                    - Inspect `logs/current` without changing the allocation.

                    The final answer should explain the smallest repair and preserve the existing work.
                    """))
            }
            let status: ToolStatus = index == 7 ? .running : index == 5 ? .failed : .finished
            let callID = "command-\(index)"
            transcript.message(
              .init(
                continuation: false, entryId: "tool-entry-\(index)", finalChunk: true, role: .tool,
                text: command.0,
                tool: .init(callId: callID, name: "exec", status: status)))
            let input = try JSONEncoder().encode(
              FixtureCommand(program: command.0, args: command.1, cwd: "/workspace/project"))
            let output = try JSONEncoder().encode(
              FixtureProcess(
                exitCode: status == .failed ? 1 : 0,
                stdout: status == .failed
                  ? "" : "The recorded allocation matches the running worker.\n",
                stderr: status == .failed ? "The current log directory does not exist.\n" : ""))
            details[callID] = .available(
              .init(
                callId: callID,
                input: .text(.init(text: String(decoding: input, as: UTF8.self), truncated: false)),
                name: "exec",
                output: status == .running
                  ? .unavailable(.init(reason: .pending))
                  : .text(.init(text: String(decoding: output, as: UTF8.self), truncated: false)),
                status: status))
          }
          transcript.message(
            .init(
              continuation: false, entryId: "steer", finalChunk: true, role: .user,
              text: "Keep the allocation. Explain the fix."))
          transcript.message(
            .init(
              continuation: false, entryId: "answer", finalChunk: true, role: .final,
              text: """
                ### What changed

                The allocation is intact. The worker was reading an old path.

                - Keep the allocation.
                - Point the worker at `logs/current`.
                - Restart only that worker.
                """))
          model.rows = transcript.rows.map(RowModel.init)
          model.connection = .connected
          model.model = "openai/gpt-6.1-sol · high"
          model.busy = true
        }

        func loadDetails(_ row: ChatRow) async throws -> ToolDetails {
          let id = row.tool?.callId ?? ""
          requests.insert(id)
          return details[id] ?? .unavailable(.init(callId: id))
        }

        func expansion() -> ActivityExpansion {
          var result = ActivityExpansion()
          for item in TranscriptItem.grouped(model.rows) {
            if case .activity(let group) = item { result.groups.insert(group.id) }
          }
          if let thought = model.rows.first(where: { $0.row.role == .thinking }) {
            result.items.insert(thought.id)
          }
          if let failed = model.rows.first(where: { $0.row.tool?.status == .failed }) {
            result.items.insert(failed.id)
          }
          if let command = model.rows.first(where: { $0.row.tool != nil }) {
            result.items.insert(command.id)
          }
          return result
        }
      }

      private struct FixtureCommand: Encodable {
        let program: String
        let args: [String]
        let cwd: String
      }

      private struct FixtureProcess: Encodable {
        let type = "process"
        let exitCode: Int
        let stdout: String
        let stderr: String
        let truncated = false
        enum CodingKeys: String, CodingKey {
          case type, stdout, stderr, truncated
          case exitCode = "exit_code"
        }
      }

      private enum ConversationFocus { case collapsed, latest, reasoning }

      @MainActor private func renderConversation(
        _ fixture: ConversationFixture, focus: ConversationFocus, size: DynamicTypeSize,
        scheme: ColorScheme, dimensions: CGSize
      ) async throws -> CGImage {
        let expanded = focus != .collapsed
        let content = MainChatView(
          model: fixture.model, expansion: expanded ? fixture.expansion() : ActivityExpansion(),
          details: fixture.loadDetails,
          initialScrollTarget: focus == .reasoning ? fixture.expansion().groups.first : nil
        )
        .environment(\.dynamicTypeSize, size).environment(\.colorScheme, scheme)
        let host = UIHostingController(rootView: content)
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
        let container = UIViewController()
        window.rootViewController = container
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          host.willMove(toParent: nil)
          host.view.removeFromSuperview()
          host.removeFromParent()
          window.rootViewController = nil
          previousWindow?.makeKey()
        }
        window.layoutIfNeeded()
        container.addChild(host)
        container.view.addSubview(host.view)
        host.view.frame = CGRect(origin: .zero, size: dimensions)
        host.didMove(toParent: container)
        host.view.layoutIfNeeded()
        // Allow native navigation/scroll layout to settle. The latest viewport
        // can virtualize the expanded detail rows; only the focused reasoning
        // capture promises that those rows are mounted and request their data.
        try await Task.sleep(for: .milliseconds(100))
        host.view.layoutIfNeeded()
        if !expanded { #expect(fixture.requests.isEmpty) }
        if focus == .reasoning && !size.isAccessibilitySize {
          let deadline = ContinuousClock.now + .seconds(3)
          while fixture.requests.isEmpty && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
            host.view.layoutIfNeeded()
          }
          #expect(!fixture.requests.isEmpty, "Expanded tool details must request their data")
        }
        #expect(fixture.requests.isSubset(of: Set((0..<8).map { "command-\($0)" })))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.preferredRange = .standard
        let image = UIGraphicsImageRenderer(size: dimensions, format: format).image { _ in
          #expect(host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true))
        }
        let pixels = try #require(image.cgImage)
        try requireVisibleContent(
          pixels,
          region: CGRect(
            x: 16, y: 100, width: dimensions.width - 32, height: dimensions.height - 244))
        return pixels
      }

      @MainActor @Test func fullConversationRendersCompactAndExpandedActivity() async throws {
        for (name, scheme, size, width, height, focus) in [
          (
            "light", ColorScheme.light, DynamicTypeSize.large, 390, 844, ConversationFocus.collapsed
          ),
          ("dark", .dark, .large, 390, 844, .collapsed),
          ("large-text", .light, .accessibility3, 390, 844, .collapsed),
          ("small-phone", .light, .large, 320, 568, .collapsed),
          ("expanded-light", .light, .large, 390, 844, .latest),
          ("expanded-dark", .dark, .large, 390, 844, .latest),
          ("reasoning-and-command-light", .light, .large, 390, 844, .reasoning),
          ("reasoning-and-command-dark", .dark, .large, 390, 844, .reasoning),
          ("expanded-large-text", .light, .accessibility3, 390, 844, .reasoning),
        ] {
          let fixture = try ConversationFixture()
          let image = try await renderConversation(
            fixture, focus: focus, size: size, scheme: scheme,
            dimensions: CGSize(width: width, height: height))
          #expect(image.width == width)
          #expect(image.height == height)
          Attachment.record(image, named: "full-chat-\(name)", as: .png)
        }
      }

      /// How many pixels are within `tolerance` of `color` on every channel.
      private func pixels(near color: (Double, Double, Double), in image: CGImage) throws -> Int {
        var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try bytes.withUnsafeMutableBytes { buffer in
          let context = try #require(
            CGContext(
              data: buffer.baseAddress, width: image.width, height: image.height,
              bitsPerComponent: 8, bytesPerRow: image.width * 4,
              space: CGColorSpaceCreateDeviceRGB(),
              bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
                | CGBitmapInfo.byteOrder32Big.rawValue))
          context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        let target = [color.0, color.1, color.2].map { $0 * 255 }
        return stride(from: 0, to: bytes.count, by: 4).filter { offset in
          (0..<3).allSatisfy { abs(Double(bytes[offset + $0]) - target[$0]) < 16 }
        }.count
      }

      @MainActor @Test func twoCoordinatorFeedNamesEachCoordinatorAndFoldsABroadcast() async throws
      {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let work = CoordinatorProfile(
          name: try TagName("Work"), address: try CoordinatorAddress(host: "100.64.1.2", port: 4001)
        )
        let personal = CoordinatorProfile(
          name: try TagName("Personal"),
          address: try CoordinatorAddress(host: "100.64.1.2", port: 4002))
        let model = ChatModel()
        model.profiles = [work, personal]
        // Sessions that never connect stand in for the paired coordinators.
        for profile in [work, personal] {
          let directory = ProfileDirectory(profile.id, applicationSupport: root, caches: root)
          model.attach(
            Lane(
              id: profile.id,
              session: CoordinatorSession(
                directory: directory, address: profile.address, pin: CoordinatorID(UUID()),
                stamps: StampSource())))
        }
        func message(_ id: String, _ role: HistoryRole, _ text: String, tool: ToolHistory? = nil)
          -> HistoryMessage
        {
          .init(
            continuation: false, entryId: id, finalChunk: true, role: role, text: text, tool: tool)
        }
        func stamped(_ rows: [ChatRow], _ times: [TimeInterval], sends: [Int: String]) -> [ChatRow]
        {
          zip(rows.indices, zip(rows, times)).map { index, pair in
            var row = pair.0
            row.receivedAt = Date(timeIntervalSince1970: pair.1)
            row.sendID = sends[index]
            return row
          }
        }
        let broadcast = "Flying to Lisbon, offline until 6"
        var workTranscript = Transcript()
        for item in [
          message("w1", .final, "The nightly build finished. Two flaky tests were retried."),
          message("w2", .user, "Rotate the staging deploy key"),
          message(
            "w3", .tool, "rotate-key staging",
            tool: .init(callId: "rotate", name: "exec", status: .finished)),
          message("w4", .final, "Rotated. The old key is revoked."),
          message("w5", .user, broadcast),
          message("w6", .final, "Noted. I'll hold the release review."),
        ] {
          workTranscript.message(item)
        }
        var fromWork = ChatSnapshot()
        fromWork.connection = .connected
        fromWork.rows = stamped(workTranscript.rows, [1, 3, 4, 5, 6, 8], sends: [1: "A", 4: "B"])
        fromWork.sends = [
          "A": .init(recipients: [work.id], progress: .placed),
          "B": .init(recipients: [work.id, personal.id], progress: .placed),
        ]
        var personalTranscript = Transcript()
        personalTranscript.message(
          message("p1", .final, "Your 9:40 flight to Lisbon moved to gate B12."))
        personalTranscript.pending(
          .init(inputId: "personal-lisbon", mode: .steer, text: broadcast), delivery: .uncertain)
        personalTranscript.message(
          message("p2", .final, "Safe flight. Your boarding pass is in Wallet."))
        var fromPersonal = ChatSnapshot()
        fromPersonal.connection = .connected
        fromPersonal.rows = stamped(personalTranscript.rows, [2, 6.001, 9], sends: [1: "B"])
        fromPersonal.sends = [
          "B": .init(recipients: [work.id, personal.id], progress: .pending(.uncertain))
        ]
        model.apply(fromWork, lane: work.id)
        model.apply(fromPersonal, lane: personal.id)
        model.setChip(work.id)
        model.draft = "Check the release checklist"

        #expect(
          model.rows.first { $0.id == "send:B" }?.receipts == [
            Receipt(lane: work.id, status: .placed),
            Receipt(lane: personal.id, status: .pending(.uncertain, inputID: "personal-lisbon")),
          ])
        #expect(model.rows.first { $0.id == "send:A" }?.receipts.count == 1)
        #expect(model.rows.filter { $0.row.text == broadcast }.count == 1, "The broadcast folds")
        #expect(TranscriptItem.runStarts(model.transcriptItems).count == 5)
        #expect(model.recipientLine == "To Work")
        func render(_ scheme: ColorScheme, size: DynamicTypeSize = .large) async throws -> CGImage {
          let dimensions = CGSize(width: 390, height: 844)
          let host = UIHostingController(
            rootView: MainChatView(model: model).environment(\.colorScheme, scheme)
              .environment(\.dynamicTypeSize, size))
          let scene = try #require(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
          let previousWindow = scene.windows.first(where: \.isKeyWindow)
          let window = UIWindow(windowScene: scene)
          window.overrideUserInterfaceStyle = scheme == .dark ? .dark : .light
          let container = UIViewController()
          window.rootViewController = container
          window.makeKeyAndVisible()
          defer {
            window.isHidden = true
            host.willMove(toParent: nil)
            host.view.removeFromSuperview()
            host.removeFromParent()
            window.rootViewController = nil
            previousWindow?.makeKey()
          }
          window.layoutIfNeeded()
          container.addChild(host)
          container.view.addSubview(host.view)
          host.view.frame = CGRect(origin: .zero, size: dimensions)
          host.didMove(toParent: container)
          host.view.layoutIfNeeded()
          try await Task.sleep(for: .milliseconds(100))
          host.view.layoutIfNeeded()
          let format = UIGraphicsImageRendererFormat()
          format.scale = 1
          format.preferredRange = .standard
          return try #require(
            UIGraphicsImageRenderer(size: dimensions, format: format).image { _ in
              #expect(host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true))
            }.cgImage)
        }
        for scheme in [ColorScheme.light, .dark] {
          let image = try await render(scheme)
          try requireVisibleContent(image)
          if scheme == .light {
            #expect(try pixels(near: (0.11, 0.31, 0.85), in: image) > 20, "Work's blue label")
            #expect(try pixels(near: (0.76, 0.25, 0.05), in: image) > 20, "Personal's orange label")
          }
          Attachment.record(image, named: "two-coordinator-feed-\(scheme)", as: .png)
        }

        model.show(.one(work.id))
        for (name, scheme, size) in [
          ("light", ColorScheme.light, DynamicTypeSize.large),
          ("dark", .dark, .large),
          ("large-text", .light, .accessibility3),
        ] {
          let image = try await render(scheme, size: size)
          try requireVisibleContent(image)
          Attachment.record(image, named: "scoped-full-chat-\(name)", as: .png)
        }
        model.show(.all)
        let systemRed = (1.0, 0.23, 0.19)
        model.removeChip()
        model.draft = "@"
        #expect(model.recipientLine == "Choose a coordinator" && !model.pickerMatches.isEmpty)
        let picking = try await render(.light)
        Attachment.record(picking, named: "two-coordinator-picker-hint", as: .png)
        #expect(try pixels(near: systemRed, in: picking) == 0, "An open picker is not an error")
        model.draft = "@Nobody check the invented report"
        let unknown = try await render(.light)
        #expect(try pixels(near: systemRed, in: unknown) > 0, "An unknown tag is an error")
      }

      /// The chip stays on the draft's first line, one line tall, however long its name or large
      /// the text. Its frame is all a tap can hit, so no line of the draft reaches into it: text
      /// beside it starts after it, and wrapped lines start under it at the field's leading edge.
      @MainActor @Test func theChipStaysInsideTheDraftsFirstLineAtEveryTextSize() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let draft =
          "Synthetic draft wraps under its recipient chip and remains readable. Second sentence ends here."
        let sizes: [UIContentSizeCategory] = [
          .extraSmall, .small, .medium, .large, .extraLarge, .extraExtraLarge,
          .extraExtraExtraLarge, .accessibilityMedium, .accessibilityLarge,
          .accessibilityExtraLarge, .accessibilityExtraExtraLarge,
          .accessibilityExtraExtraExtraLarge,
        ]
        let cases = sizes.map { ("Personal", $0) } + [(String(repeating: "W", count: 32), .large)]
        for (name, size) in cases {
          let chosen = CoordinatorProfile(
            name: try TagName(name), address: try CoordinatorAddress(host: "100.64.1.2"))
          let other = CoordinatorProfile(
            name: try TagName("Other"), address: try CoordinatorAddress(host: "100.64.1.3"))
          let model = ChatModel()
          model.profiles = [chosen, other]
          for profile in model.profiles {
            let directory = ProfileDirectory(profile.id, applicationSupport: root, caches: root)
            model.attach(
              Lane(
                id: profile.id,
                session: CoordinatorSession(
                  directory: directory, address: profile.address, pin: CoordinatorID(UUID()),
                  stamps: StampSource())))
          }
          model.setChip(chosen.id)
          model.draft = draft
          let host = UIHostingController(rootView: MainChatView(model: model))
          host.traitOverrides.preferredContentSizeCategory = size
          let scene = try #require(
            UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
          let previousWindow = scene.windows.first(where: \.isKeyWindow)
          let window = UIWindow(windowScene: scene)
          window.rootViewController = host
          window.makeKeyAndVisible()
          defer {
            window.isHidden = true
            window.rootViewController = nil
            previousWindow?.makeKey()
          }
          window.layoutIfNeeded()
          try await Task.sleep(for: .milliseconds(300))
          host.view.layoutIfNeeded()
          func boxes(_ view: UIView) -> [ComposerField.DraftBox] {
            (view as? ComposerField.DraftBox).map { [$0] } ?? view.subviews.flatMap(boxes)
          }
          let box = try #require(boxes(host.view).first)
          let chip = try #require(box.subviews.compactMap { $0 as? UIButton }.first)
          let field = box.draft
          let inset = ComposerField.inset
          let label = "\(name) at \(size.rawValue)"
          // Each line of the draft where TextKit places a tap, in the field's coordinates.
          var lines: [CGRect] = []
          let layout = try #require(field.textLayoutManager)
          layout.enumerateTextLayoutFragments(
            from: layout.documentRange.location, options: [.ensuresLayout]
          ) { fragment in
            for line in fragment.textLineFragments {
              lines.append(
                line.typographicBounds.offsetBy(
                  dx: field.textContainerInset.left + fragment.layoutFragmentFrame.minX,
                  dy: field.textContainerInset.top + fragment.layoutFragmentFrame.minY))
            }
            return true
          }
          let font = try #require(field.font)
          #expect(chip.frame.minY == inset.top, "\(label): the chip starts on the first line")
          #expect(chip.frame.height == font.lineHeight, "\(label): the chip is one line tall")
          #expect(
            try #require(chip.titleLabel).frame.height <= chip.frame.height + 0.5,
            "\(label): the chip's name takes one line")
          #expect(
            chip.frame.maxX <= box.bounds.width - inset.right, "\(label): a long name truncates")
          #expect(
            lines.allSatisfy { $0.minX >= chip.frame.maxX || $0.minY >= chip.frame.maxY },
            "\(label): no line reaches into the chip")
          let under = try #require(
            lines.first { $0.minY >= chip.frame.maxY }, "\(label): the draft wraps")
          #expect(
            abs(under.minX - inset.left) < 0.5,
            "\(label): wrapped lines start under the chip at the field's leading edge")
          #expect(
            under.minY - chip.frame.maxY < font.lineHeight / 2,
            "\(label): the line under the chip is the next one")
          let image = UIGraphicsImageRenderer(size: host.view.bounds.size).image { _ in
            host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true)
          }
          Attachment.record(
            try #require(image.cgImage), named: "chip-\(name.prefix(8))-\(size.rawValue)", as: .png)
        }
      }

      /// VoiceOver reads the chip, then the draft, while all of the chip shows. Scrolled out of the
      /// field, the chip is not an element, so VoiceOver cannot find it over the feed, and the
      /// draft's own action still removes the recipient.
      @MainActor @Test func voiceOverReachesTheChipOnlyWhileItShowsAndTheDraftCanRemoveIt()
        async throws
      {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let work = CoordinatorProfile(
          name: try TagName("Work"), address: try CoordinatorAddress(host: "100.64.1.2"))
        let personal = CoordinatorProfile(
          name: try TagName("Personal"), address: try CoordinatorAddress(host: "100.64.1.3"))
        let model = ChatModel()
        model.profiles = [work, personal]
        for profile in model.profiles {
          let directory = ProfileDirectory(profile.id, applicationSupport: root, caches: root)
          model.attach(
            Lane(
              id: profile.id,
              session: CoordinatorSession(
                directory: directory, address: profile.address, pin: CoordinatorID(UUID()),
                stamps: StampSource())))
        }
        model.setChip(work.id)
        model.draft = (1...10).map { "Invented line \($0) for Work only" }.joined(separator: "\n")
        let host = UIHostingController(rootView: MainChatView(model: model))
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          window.rootViewController = nil
          previousWindow?.makeKey()
        }
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(300))
        host.view.layoutIfNeeded()
        func boxes(_ view: UIView) -> [ComposerField.DraftBox] {
          (view as? ComposerField.DraftBox).map { [$0] } ?? view.subviews.flatMap(boxes)
        }
        let box = try #require(boxes(host.view).first)
        let chip = try #require(box.subviews.compactMap { $0 as? UIButton }.first)
        let field = box.draft
        func elements() -> [AnyObject] { (box.accessibilityElements ?? []).map { $0 as AnyObject } }
        #expect(elements().count == 2 && elements().first === chip && elements().last === field)
        #expect(chip.accessibilityLabel == "To Work")
        field.setContentOffset(
          CGPoint(x: 0, y: field.contentSize.height - field.bounds.height), animated: false)
        box.layoutIfNeeded()
        #expect(chip.frame.maxY <= 0, "The chip scrolled out with the first line")
        #expect(elements().count == 1 && elements().first === field)
        let action = try #require(
          field.accessibilityCustomActions?.first { $0.name == "Remove recipient" })
        #expect(action.actionHandler?(action) == true)
        #expect(model.destination.chip == nil)
      }

      @MainActor @Test(.timeLimit(.minutes(1)))
      func aQuietCoordinatorShownAloneGetsNoBannerWhileAnotherPairs() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let defaults = TestPreferences()
        defer {
          try? FileManager.default.removeItem(at: root)
        }
        let workPeer = FixtureCoordinator()
        let personalPeer = FixtureCoordinator()
        let (workListener, workEndpoint) = try await listen(workPeer)
        let (personalListener, personalEndpoint) = try await listen(personalPeer)
        defer {
          workListener.cancel()
          personalListener.cancel()
        }
        let workAddress = try CoordinatorAddress(host: "100.64.1.2")
        let personalAddress = try CoordinatorAddress(host: "100.64.1.3")
        var work = CoordinatorProfile(name: try TagName("Work"), address: workAddress)
        let personal = CoordinatorProfile(name: try TagName("Personal"), address: personalAddress)
        work.pin = workPeer.id
        try writePrivately(
          JSONEncoder().encode(Coordinators.SavedProfiles(profiles: [work, personal])),
          to: root.appending(path: "Agent/profiles.json"))
        let reply = NativeEventHistory(
          messages: [
            .init(
              continuation: false, entryId: "work-reply", finalChunk: true, role: .final,
              text: "An invented Work reply")
          ], nextCursor: nil, pageComplete: true)
        await workPeer.replyToHistory(initial: reply, pages: [:])
        await workPeer.replyToLatest(reply)
        await personalPeer.holdNextIdentity()
        let transport = CoordinatorTransport { address in
          let endpoint = address == workAddress ? workEndpoint : personalEndpoint
          return LineConnection(connection: NWConnection(to: endpoint, using: .tcp))
        }
        let notifications = AppNotifications(
          defaults: defaults, applicationSupport: root, caches: root, transport: transport)
        let coordinators = notifications.coordinators
        let chat = coordinators.chat
        await coordinators.setActive(true)
        for _ in 0..<100 {
          if chat.snapshots[work.id]?.connection == .connected, await personalPeer.identityHeld {
            break
          }
          try await Task.sleep(for: .milliseconds(50))
        }
        chat.show(.one(work.id))
        let host = UIHostingController(rootView: MainChatView(notifications: notifications))
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          window.rootViewController = nil
          previousWindow?.makeKey()
        }
        func views<Kind: UIView>(_ kind: Kind.Type, in view: UIView) -> [Kind] {
          (view as? Kind).map { [$0] } ?? view.subviews.flatMap { views(kind, in: $0) }
        }
        for _ in 0..<100 {
          host.view.layoutIfNeeded()
          if chat.rows.contains(where: { $0.row.text == "An invented Work reply" }),
            views(UIScrollView.self, in: host.view).contains(where: { $0.contentSize.height > 0 })
          {
            break
          }
          try await Task.sleep(for: .milliseconds(50))
        }
        try await Task.sleep(for: .milliseconds(500))
        host.view.layoutIfNeeded()
        #expect(chat.scope == .one(work.id))
        #expect(chat.snapshots[work.id]?.connection == .connected)
        #expect(coordinators.profiles.first { $0.id == personal.id }?.pin == nil)
        #expect(coordinators.pairingError[personal.id] == nil)
        #expect(await personalPeer.identityHeld, "Personal's pairing is not in flight")
        let transcript = try #require(
          views(UIScrollView.self, in: host.view).first { $0.contentSize.height > 0 })
        let titleBar = try #require(views(UINavigationBar.self, in: host.view).first)
        let feedTop =
          transcript.convert(transcript.bounds, to: nil).minY + transcript.adjustedContentInset.top
        let titleBarBottom = titleBar.convert(titleBar.bounds, to: nil).maxY
        let format = UIGraphicsImageRendererFormat()
        format.scale = 2
        let image = UIGraphicsImageRenderer(size: host.view.bounds.size, format: format).image {
          _ in
          #expect(host.view.drawHierarchy(in: host.view.bounds, afterScreenUpdates: true))
        }
        Attachment.record(
          try #require(image.cgImage), named: "one-scope-while-another-pairs", as: .png)
        #expect(
          abs(feedTop - titleBarBottom) < 1,
          "The feed starts \(feedTop - titleBarBottom) points under the title bar, behind a banner")
        await coordinators.setActive(false)
        await personalPeer.releaseIdentity()
      }

      @MainActor @Test(.timeLimit(.minutes(1)))
      func aColdLaunchTapIsSeen() async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        let defaults = TestPreferences()
        defer {
          try? FileManager.default.removeItem(at: root)
        }
        let workPeer = FixtureCoordinator()
        let personalPeer = FixtureCoordinator()
        let (workListener, workEndpoint) = try await listen(workPeer)
        let (personalListener, personalEndpoint) = try await listen(personalPeer)
        defer {
          workListener.cancel()
          personalListener.cancel()
        }
        let workAddress = try CoordinatorAddress(host: "100.64.1.2")
        let personalAddress = try CoordinatorAddress(host: "100.64.1.3")
        var work = CoordinatorProfile(name: try TagName("Work"), address: workAddress)
        var personal = CoordinatorProfile(name: try TagName("Personal"), address: personalAddress)
        work.pin = workPeer.id
        personal.pin = personalPeer.id
        try writePrivately(
          JSONEncoder().encode(Coordinators.SavedProfiles(profiles: [work, personal])),
          to: root.appending(path: "Agent/profiles.json"))
        let old = NativeEventHistory(
          messages: [
            .init(
              continuation: false, entryId: "old", finalChunk: true, role: .final,
              text: "An older Personal reply")
          ], nextCursor: nil, pageComplete: true)
        let latest = NativeEventHistory(
          messages: [
            .init(
              continuation: false, entryId: "latest", finalChunk: true, role: .final,
              text: "The latest Personal reply")
          ], nextCursor: nil, pageComplete: true)
        await personalPeer.replyToHistory(initial: old, pages: [:])
        await personalPeer.replyToLatest(latest)
        let transport = CoordinatorTransport { address in
          let endpoint = address == workAddress ? workEndpoint : personalEndpoint
          return LineConnection(connection: NWConnection(to: endpoint, using: .tcp))
        }
        let notifications = AppNotifications(
          defaults: defaults, applicationSupport: root, caches: root, transport: transport)
        await notifications.coordinators.setActive(true)
        for _ in 0..<100 where notifications.coordinators.chat.connection != .connected {
          try await Task.sleep(for: .milliseconds(50))
        }
        notifications.open(.named(personal.id))
        let host = UIHostingController(rootView: MainChatView(notifications: notifications))
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          window.rootViewController = nil
          previousWindow?.makeKey()
        }
        for _ in 0..<100 {
          if notifications.coordinators.chat.rows.contains(where: {
            $0.row.text == "The latest Personal reply"
          }) {
            break
          }
          try await Task.sleep(for: .milliseconds(50))
        }
        #expect(notifications.coordinators.chat.scope == .one(personal.id))
        #expect(await personalPeer.historyRequests().contains("<latest>"))
        #expect(notifications.coordinators.chat.rows.last?.row.text == "The latest Personal reply")
        func scrolls(_ view: UIView) -> [UIScrollView] {
          (view as? UIScrollView).map { [$0] } ?? view.subviews.flatMap(scrolls)
        }
        host.view.layoutIfNeeded()
        let transcript = try #require(scrolls(host.view).first { $0.contentSize.height > 0 })
        #expect(
          transcript.contentOffset.y + transcript.bounds.height
            + transcript.adjustedContentInset.bottom
            >= transcript.contentSize.height - 2)
        await notifications.coordinators.setActive(false)
      }

      @MainActor @Test(arguments: ["words", "nothing"])
      func dictatingOverASelectionLeavesNoTextDimmed(_ lands: String) async throws {
        var script = ScriptedSpeech.Script()
        if lands == "nothing" { script.takes = [""] }
        let speech = ScriptedSpeech(script)
        let dictation = try await readyDictation(speech)
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Before after")
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 7, length: 5)
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          speech.hear("Invented live")
          try await Task.sleep(for: .milliseconds(300))
          try await tapMic(dictation, target)
          let dimmed = UIColor.secondaryLabel.resolvedColor(with: field.traitCollection)
          @MainActor func color(of words: String) -> UIColor? {
            let range = (field.text as NSString).range(of: words)
            guard range.location != NSNotFound else { return nil }
            let attributes = field.textStorage.attributes(at: range.location, effectiveRange: nil)
            let color = attributes[.foregroundColor] as? UIColor
            return color?.resolvedColor(with: field.traitCollection)
          }
          if lands == "words" {
            #expect(model.draft == "Before Invented dictated words")
            #expect(color(of: "Invented dictated words") != dimmed, "The final text is the draft's")
          } else {
            #expect(model.draft == "Before after")
            #expect(color(of: "after") != dimmed, "The selected text comes back undimmed")
          }
        }
      }

      /// The feed and composer of a model with Work and Personal saved, in a key window, with the
      /// composer's field focused.
      @MainActor private func withComposer(
        dictation: Dictation? = nil, size: UIContentSizeCategory? = nil,
        _ body:
          @MainActor (ChatModel, ComposerField.DraftBox, CoordinatorProfile)
          async throws -> Void
      ) async throws {
        let work = CoordinatorProfile(
          name: try TagName("Work"), address: try CoordinatorAddress(host: "100.64.1.2"))
        let personal = CoordinatorProfile(
          name: try TagName("Personal"), address: try CoordinatorAddress(host: "100.64.1.3"))
        let model = ChatModel()
        model.profiles = [work, personal]
        for profile in model.profiles {
          model.attach(Lane(id: profile.id, session: nil))
        }
        let defaults = TestPreferences()
        defaults.set(AppAppearance.light.rawValue, forKey: AppAppearance.preferenceKey)
        let host = UIHostingController(
          rootView: MainChatView(model: model, dictation: dictation).defaultAppStorage(defaults))
        if let size { host.traitOverrides.preferredContentSizeCategory = size }
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previousWindow = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          window.rootViewController = nil
          previousWindow?.makeKey()
        }
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(300))
        host.view.layoutIfNeeded()
        func boxes(_ view: UIView) -> [ComposerField.DraftBox] {
          (view as? ComposerField.DraftBox).map { [$0] } ?? view.subviews.flatMap(boxes)
        }
        let box = try #require(boxes(host.view).first)
        box.draft.becomeFirstResponder()
        try await Task.sleep(for: .milliseconds(200))
        try await body(model, box, work)
      }

      /// A bounded layout parity check against SwiftUI's own HStack in each direction.
      /// The interaction tests above exercise the production editor and controls separately.
      @MainActor @Test(arguments: [false, true])
      func composerLayoutKeepsHStackDirectionAndControlAnchors(rightToLeft: Bool) async throws {
        var frames: [Int: CGRect] = [:]
        let line = ComposerField.singleLineHeight(at: .large)
        func row(_ layout: AnyLayout, id: Int, text: String) -> some View {
          func control(_ index: Int) -> some View {
            Color.gray.frame(width: 44, height: 44)
              .onGeometryChange(for: CGRect.self) {
                $0.frame(in: .global)
              } action: {
                frames[id + index] = $0
              }
          }
          return layout {
            control(0)
            control(1)
            Text(text).font(.body).padding(.vertical, 11).padding(.horizontal, 2)
              .frame(maxWidth: .infinity)
              .onGeometryChange(for: CGRect.self) {
                $0.frame(in: .global)
              } action: {
                frames[id + 2] = $0
              }
              // Match production: the key belongs to the complete editor expression.
              .layoutValue(key: ComposerEditorLayoutKey.self, value: true)
            control(3)
          }
          .frame(width: 320)
        }
        let content = VStack {
          row(AnyLayout(HStackLayout(alignment: .bottom, spacing: 4)), id: 0, text: "Hi")
          row(AnyLayout(ComposerLayout(singleLineHeight: line)), id: 10, text: "Hi")
          row(
            AnyLayout(ComposerLayout(singleLineHeight: line)), id: 20,
            text: "Invented draft wrapping over multiple lines without moving controls.")
        }
        .environment(\.layoutDirection, rightToLeft ? .rightToLeft : .leftToRight)
        .environment(\.dynamicTypeSize, .large)
        let host = UIHostingController(rootView: content)
        let scene = try #require(
          UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let previous = scene.windows.first(where: \.isKeyWindow)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
          window.isHidden = true
          window.rootViewController = nil
          previous?.makeKey()
        }
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(400))
        host.view.layoutIfNeeded()
        for index in 0..<4 {
          let reference = try #require(frames[index])
          let compact = try #require(frames[10 + index])
          #expect(abs(reference.minX - compact.minX) < 1)
          #expect(abs(reference.width - compact.width) < 1)
          if index != 2 {
            let expanded = try #require(frames[20 + index])
            #expect(abs(expanded.minX - compact.minX) < 1, "Control anchors match HStack")
          }
        }
        let menu = try #require(frames[20])
        let send = try #require(frames[23])
        let editor = try #require(frames[22])
        #expect((menu.minX > send.minX) == rightToLeft)
        #expect(editor.minX <= min(menu.minX, send.minX) + 1)
        #expect(editor.maxX >= max(menu.maxX, send.maxX) - 1)
        #expect(editor.maxY <= menu.minY + 1)
      }

      @MainActor @Test
      func composerReflowKeepsTheNativeEditorSelectionAndComposition() async throws {
        try await withComposer(size: .large) { model, box, _ in
          let field = box.draft
          field.insertText("Invented note")
          try await Task.sleep(for: .milliseconds(300))
          let compactWidth = box.bounds.width
          let selection = NSRange(location: 3, length: 4)
          field.selectedRange = selection
          let window = try #require(box.window)
          let host = try #require(window.rootViewController)
          host.traitOverrides.preferredContentSizeCategory = .accessibilityExtraExtraExtraLarge
          try await Task.sleep(for: .milliseconds(400))
          window.layoutIfNeeded()
          #expect(box.bounds.width > compactWidth, "The same draft reflows above its controls")
          #expect(field.isFirstResponder && field.selectedRange == selection)
          #expect(box.draft === field && field.window === window)
          #expect(field.text == "Invented note" && model.draft == field.text)

          // Choose CJK provisional text using the actual huge font/compact width: it must wrap
          // there yet fit at normal size. This checks a transition WHILE marked, not merely
          // a trait change while a long committed draft stays stacked in both sizes.
          field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
          field.deleteBackward()
          let hugeFont = try #require(field.font)
          let glyphWidth = ("界" as NSString).size(withAttributes: [.font: hugeFont]).width
          let provisional = String(
            repeating: "界", count: max(3, Int(ceil(compactWidth / glyphWidth)) + 1))
          field.setMarkedText(provisional, selectedRange: NSRange(location: 1, length: 2))
          try await Task.sleep(for: .milliseconds(400))
          window.layoutIfNeeded()
          let marked = try #require(field.markedTextRange)
          let composing = field.text(in: marked)
          let selected = field.selectedRange
          let stackedWidth = box.bounds.width
          #expect(
            stackedWidth > compactWidth + 1, "Marked text actually occupies the stacked width")
          #expect(field.isFirstResponder && composing == provisional)
          host.traitOverrides.preferredContentSizeCategory = .large
          try await Task.sleep(for: .milliseconds(400))
          window.layoutIfNeeded()
          #expect(
            box.bounds.width < stackedWidth - 1,
            "The marked draft actually collapsed from stacked to compact")
          #expect(abs(box.bounds.width - compactWidth) < 1)
          #expect(field.isFirstResponder && field.selectedRange == selected)
          #expect(field.text(in: try #require(field.markedTextRange)) == composing)
          #expect(box.draft === field && field.window === window)
          field.unmarkText()
        }
      }

      @MainActor private func dictationTarget(_ model: ChatModel, _ field: UITextView)
        -> DictationTarget
      {
        let editor = ComposerEditor()
        editor.view = field
        return DictationTarget(
          chat: model, reserve: editor.reserve, insert: editor.insert, unlock: editor.unlock)
      }

      @MainActor private func readyDictation(_ speech: ScriptedSpeech = ScriptedSpeech())
        async throws -> Dictation
      {
        let dictation = Dictation(engine: speech.engine)
        dictation.setForeground(true)
        let deadline = ContinuousClock.now + .seconds(5)
        while dictation.model != .ready {
          try #require(ContinuousClock.now < deadline, "The scripted model is read")
          try await Task.sleep(for: .milliseconds(10))
        }
        return dictation
      }

      @MainActor private func tapMic(_ dictation: Dictation, _ target: DictationTarget)
        async throws
      {
        let open = dictation.take != nil
        dictation.mic(.down, in: target)
        dictation.mic(.up(onMic: true), in: target)
        let deadline = ContinuousClock.now + .seconds(5)
        while open ? dictation.take != nil : dictation.take?.stage != .listening(.toggled) {
          try #require(ContinuousClock.now < deadline, "The tap took effect")
          try await Task.sleep(for: .milliseconds(10))
        }
        try await Task.sleep(for: .milliseconds(100))
      }

      @MainActor @Test func dictatedWordsLandAtTheReservedCaretAsOneUndoStep() async throws {
        let dictation = try await readyDictation()
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Before after")
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 7, length: 0)
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          field.selectedRange = NSRange(location: 0, length: 0)
          try await tapMic(dictation, target)
          #expect(model.draft == "Before Invented dictated words after")
          #expect(field.text == model.draft && model.committed == model.draft)
          #expect(field.selectedRange == NSRange(location: 31, length: 0))
          let undo = try #require(field.undoManager)
          undo.undo()
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Before after", "Undo takes back only the dictation")
        }
      }

      @MainActor @Test func theMicCommitsTheKeyboardsCompositionWhenItOpens() async throws {
        let dictation = try await readyDictation()
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Invented ")
          field.setMarkedText("かな", selectedRange: NSRange(location: 2, length: 0))
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.committed == "Invented " && model.draft == "Invented かな")
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          #expect(field.markedTextRange == nil && model.committed == "Invented かな")
          try await tapMic(dictation, target)
          #expect(model.draft == "Invented かな Invented dictated words")
        }
      }

      @MainActor @Test func theFieldTakesNoEditDuringATake() async throws {
        let dictation = try await readyDictation()
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Kept")
          try await Task.sleep(for: .milliseconds(200))
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          field.insertText(" typed")
          field.deleteBackward()
          field.setMarkedText("か", selectedRange: NSRange(location: 1, length: 0))
          try await Task.sleep(for: .milliseconds(200))
          #expect(field.text == "Kept" && model.draft == "Kept")
          #expect(field.isFirstResponder, "The keyboard stays, so the composer does not move")
          try await tapMic(dictation, target)
          #expect(model.draft == "Kept Invented dictated words")
          field.insertText("!")
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Kept Invented dictated words!")
        }
      }

      @MainActor @Test func liveWordsShowDimmedAtTheCaretUntilTheFinalTextReplacesThem()
        async throws
      {
        let speech = ScriptedSpeech()
        let dictation = try await readyDictation(speech)
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Before after")
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 7, length: 0)
          let mark = model.draftMark
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          speech.hear("Invented live")
          try await Task.sleep(for: .milliseconds(300))
          #expect(field.text == "Before Invented live after")
          #expect(model.draft == "Before after" && model.committed == "Before after")
          #expect(model.draftMark == mark, "Live words are never saved")
          #expect(field.accessibilityValue == "Before after")
          @MainActor func color(of words: String) -> UIColor? {
            let range = (field.text as NSString).range(of: words)
            guard range.location != NSNotFound else { return nil }
            let attributes = field.textStorage.attributes(at: range.location, effectiveRange: nil)
            let color = attributes[.foregroundColor] as? UIColor
            return color?.resolvedColor(with: field.traitCollection)
          }
          let dimmed = UIColor.secondaryLabel.resolvedColor(with: field.traitCollection)
          #expect(color(of: "Invented live") == dimmed, "The live words are dimmed")
          #expect(color(of: "Before") != dimmed)
          let window = try #require(field.window)
          let image = UIGraphicsImageRenderer(size: window.bounds.size).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
          }
          Attachment.record(try #require(image.cgImage), named: "dictation-live-words", as: .png)
          try await tapMic(dictation, target)
          #expect(model.draft == "Before Invented dictated words after")
          #expect(field.text == model.draft)
          #expect(color(of: "Invented dictated words") != dimmed, "The final text is the draft's")
          let undo = try #require(field.undoManager)
          undo.undo()
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Before after" && field.text == "Before after")
        }
      }

      @MainActor @Test func undoDuringATakeLeavesTheDraftAndItsLiveWordsAlone() async throws {
        let speech = ScriptedSpeech()
        let dictation = try await readyDictation(speech)
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Before after")
          try await Task.sleep(for: .milliseconds(200))
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          speech.hear("Invented live")
          try await Task.sleep(for: .milliseconds(300))
          let undo = try #require(field.undoManager)
          #expect(!undo.canUndo, "Nothing typed before the take can be undone during it")
          undo.undo()
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Before after" && field.text == "Before after Invented live")
          try await tapMic(dictation, target)
          #expect(model.draft == "Before after Invented dictated words")
          #expect(field.text == model.draft)
        }
      }

      @MainActor @Test(arguments: ["nothing heard", "the model failed"])
      func aTakeThatLandsNothingClearsItsLiveWords(_ ending: String) async throws {
        var script = ScriptedSpeech.Script()
        if ending == "nothing heard" { script.takes = [""] }
        let speech = ScriptedSpeech(script)
        if ending == "the model failed" { speech.fail() }
        let dictation = try await readyDictation(speech)
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Kept")
          try await Task.sleep(for: .milliseconds(200))
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          speech.hear("Invented live")
          try await Task.sleep(for: .milliseconds(300))
          #expect(field.text == "Kept Invented live" && model.draft == "Kept")
          try await tapMic(dictation, target)
          #expect(field.text == "Kept" && model.draft == "Kept", "\(ending)")
          #expect(dictation.notice != nil, "The status line says why nothing landed")
          field.insertText("!")
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Kept!", "The field takes typing again")
        }
      }

      @MainActor @Test func wordsDictatedIntoAnEmptyDraftAndTypingAfterThemShowInTheLabelColor()
        async throws
      {
        let speech = ScriptedSpeech()
        let dictation = try await readyDictation(speech)
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.resignFirstResponder()
          let target = dictationTarget(model, field)
          try await tapMic(dictation, target)
          speech.hear("Invented live")
          try await Task.sleep(for: .milliseconds(300))
          #expect(field.text == "Invented live" && model.draft.isEmpty)
          try await tapMic(dictation, target)
          field.becomeFirstResponder()
          field.insertText("!")
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Invented dictated words!" && field.text == model.draft)
          @MainActor func color(of words: String) -> UIColor? {
            let range = (field.text as NSString).range(of: words)
            guard range.location != NSNotFound else { return nil }
            let attributes = field.textStorage.attributes(at: range.location, effectiveRange: nil)
            let color = attributes[.foregroundColor] as? UIColor
            return color?.resolvedColor(with: field.traitCollection)
          }
          let ink = UIColor.label.resolvedColor(with: field.traitCollection)
          #expect(color(of: "Invented dictated words") == ink, "The final text is the draft's")
          #expect(color(of: "!") == ink, "Typing after the final text is the draft's")
        }
      }

      @MainActor @Test func liveWordsStayOutOfAFieldThatDoesNotHoldTheTake() async throws {
        let speech = ScriptedSpeech()
        let dictation = try await readyDictation(speech)
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          field.insertText("Kept")
          try await Task.sleep(for: .milliseconds(200))
          let reserved = DictationReservation(range: NSRange(location: 4, length: 0), text: "Kept")
          let elsewhere = DictationTarget(chat: model, reserve: { reserved })
          try await tapMic(dictation, elsewhere)
          speech.hear("Invented live")
          try await Task.sleep(for: .milliseconds(300))
          #expect(
            field.text == "Kept" && model.draft == "Kept",
            "Live words stay in the field that holds the take")
          field.insertText("!")
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Kept!", "Typing here never commits another window's live words")
          try await tapMic(dictation, elsewhere)
          #expect(model.draft == "Kept! Invented dictated words")
          #expect(field.text == model.draft)
        }
      }

      @MainActor @Test func theComposerRowFitsTheMicAtTheLargestTextSize() async throws {
        let dictation = try await readyDictation()
        try await withComposer(dictation: dictation, size: .accessibilityExtraExtraExtraLarge) {
          _, box, _ in
          let window = try #require(box.window)
          let frame = box.convert(box.bounds, to: window)
          #expect(frame.width >= 100, "The field keeps room to edit: \(frame)")
          #expect(frame.minX >= 0 && frame.maxX + 88 <= window.bounds.width, "\(frame)")
          let image = UIGraphicsImageRenderer(size: window.bounds.size).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
          }
          Attachment.record(try #require(image.cgImage), named: "dictation-row-AX5", as: .png)
        }
      }

      /// "@Work " typed before an existing draft becomes the chip, and the caret stays at the edit,
      /// moved back by the tag the text lost, so the next word lands where the user was typing.
      @MainActor @Test func aTagTypedBeforeTheDraftLeavesTheCaretAtTheEdit() async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          model.draft = "Existing invented note"
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 0, length: 0)
          field.insertText("@Work ")
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF7-V2[caret] after the tag: text=\(field.text.debugDescription) selection=\(field.selectedRange) recipient=\(model.destination.chip.map(model.name) ?? "nil")"
          )
          #expect(model.destination.chip == work.id && field.text == "Existing invented note")
          #expect(field.selectedRange == NSRange(location: 0, length: 0))
          field.insertText("Prefix ")
          try await Task.sleep(for: .milliseconds(200))
          print("IF7-V2[caret] next edit=\(model.draft.debugDescription)")
          #expect(model.draft == "Prefix Existing invented note")
        }
      }

      /// The draft's text already starts with "@Work", and the user types "@Work " before it. The
      /// typed tag becomes the chip, and the caret moves back by exactly the tag the draft lost, so
      /// it stays before the old "@Work" and the next key lands where the user typed.
      @MainActor @Test func aTagTypedBeforeTheSameTagLeavesTheCaretAtTheEdit() async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          let original = "@Work invented quotation"
          model.setChip(work.id)
          model.draft = original
          try await Task.sleep(for: .milliseconds(250))
          model.removeChip()
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 0, length: 0)
          field.insertText("@Work ")
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF8-W4 after the tag: text=\(field.text.debugDescription) selection=\(field.selectedRange) chip=\(model.destination.chip.map(model.name) ?? "none")"
          )
          #expect(model.destination.chip == work.id && field.text == original)
          #expect(field.selectedRange == NSRange(location: 0, length: 0))
          field.insertText("Prefix ")
          try await Task.sleep(for: .milliseconds(200))
          print("IF8-W4 next key: \(model.draft.debugDescription)")
          #expect(model.draft == "Prefix " + original)
        }
      }

      /// "@Work " typed before an existing draft becomes the chip. Undo then never removes text the
      /// user did not just insert, so the draft stays whole, and Undo and Redo keep working for what
      /// the user types next.
      @MainActor @Test func undoAfterATagBecomesTheChipKeepsTheDraft() async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          field.insertText("Existing invented note")
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 0, length: 0)
          field.insertText("@Work ")
          try await Task.sleep(for: .milliseconds(300))
          let undo = try #require(field.undoManager)
          print(
            "IF8-W3 after the tag: canUndo=\(undo.canUndo) text=\(model.draft.debugDescription) chip=\(model.destination.chip.map(model.name) ?? "none")"
          )
          undo.undo()
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF8-W3 undone: text=\(model.draft.debugDescription) chip=\(model.destination.chip.map(model.name) ?? "none")"
          )
          #expect(model.draft == "Existing invented note")
          undo.redo()
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF8-W3 redone: text=\(model.draft.debugDescription) chip=\(model.destination.chip.map(model.name) ?? "none")"
          )
          #expect(model.draft == "Existing invented note" && model.destination.chip == work.id)
          field.selectedRange = NSRange(location: field.text.utf16.count, length: 0)
          field.insertText(" today")
          try await Task.sleep(for: .milliseconds(200))
          undo.undo()
          try await Task.sleep(for: .milliseconds(200))
          let undone = model.draft
          undo.redo()
          try await Task.sleep(for: .milliseconds(200))
          print(
            "IF8-W3 typed next: undone=\(undone.debugDescription) redone=\(model.draft.debugDescription)"
          )
          #expect(undone == "Existing invented note", "Undo of what the user typed next")
          #expect(model.draft == "Existing invented note today", "Redo of what the user typed next")
        }
      }

      /// Ordinary Undo and Redo work in the field, and text an input method is still composing
      /// survives an update of the model.
      @MainActor @Test func ordinaryUndoAndMarkedTextSurviveModelUpdates() async throws {
        try await withComposer { model, box, _ in
          let field = box.draft
          field.insertText("Invented")
          try await Task.sleep(for: .milliseconds(200))
          let undo = try #require(field.undoManager)
          undo.undo()
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft.isEmpty)
          undo.redo()
          try await Task.sleep(for: .milliseconds(200))
          #expect(model.draft == "Invented")
          field.selectedRange = NSRange(location: field.text.utf16.count, length: 0)
          field.setMarkedText("\u{4EEE}", selectedRange: NSRange(location: 1, length: 0))
          try await Task.sleep(for: .milliseconds(200))
          print(
            "IF8-W3 input method: text=\(model.draft.debugDescription) marked=\(field.markedTextRange != nil)"
          )
          #expect(field.markedTextRange != nil)
          field.unmarkText()
          #expect(model.draft == "Invented\u{4EEE}")
        }
      }

      /// The composer of `withComposer` with Work and Personal each paired to its own loopback
      /// coordinator and connected, so a Send reaches the wire. `root` holds their profiles.
      @MainActor private func withLiveComposer(
        _ body:
          @MainActor (
            ChatModel, ComposerField.DraftBox, FixtureCoordinator, FixtureCoordinator, URL
          ) async throws -> Void
      ) async throws {
        try await withComposer { model, box, _ in
          let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
          defer { try? FileManager.default.removeItem(at: root) }
          let work = FixtureCoordinator()
          let personal = FixtureCoordinator()
          let (workListener, workPort) = try await listen(work)
          defer { workListener.cancel() }
          let (personalListener, personalPort) = try await listen(personal)
          defer { personalListener.cancel() }
          let stamps = StampSource()
          for (profile, (fixture, port)) in zip(
            model.profiles, [(work, workPort), (personal, personalPort)])
          {
            let directory = ProfileDirectory(profile.id, applicationSupport: root, caches: root)
            let session = CoordinatorSession(
              directory: directory, address: profile.address, pin: fixture.id, stamps: stamps,
              transport: loopback(port))
            model.attach(Lane(id: profile.id, session: session))
          }
          await model.setActive(true)
          do {
            let deadline = ContinuousClock.now + .seconds(15)
            while model.snapshots.values.filter({ $0.connection == .connected }).count != 2 {
              try #require(ContinuousClock.now < deadline, "Work and Personal connect")
              try await Task.sleep(for: .milliseconds(10))
            }
            try await body(model, box, work, personal, root)
          } catch {
            await model.setActive(false)
            await work.stop()
            await personal.stop()
            throw error
          }
          await model.setActive(false)
          await work.stop()
          await personal.stop()
        }
      }

      /// An input method composes "@Work " from an empty field, or "Work " after a typed "@", and has
      /// not committed it. Its text picks no recipient, the picker stays as the committed text left
      /// it, and the composition stays in the field. The input method then replaces its composition
      /// with "@Personal …" and commits it. Only committed text is read for tags, so Personal becomes
      /// the chip, and Send gives Personal alone the text after the tag.
      @MainActor @Test(arguments: ["from an empty field", "after a typed @"])
      func aTagAnInputMethodComposesPicksNoRecipientUntilItIsCommitted(_ start: String)
        async throws
      {
        try await withLiveComposer { model, box, work, personal, root in
          let field = box.draft
          let typed = start == "after a typed @" ? "@" : ""
          if !typed.isEmpty { field.insertText(typed) }
          try await Task.sleep(for: .milliseconds(200))
          let pickerBefore = model.pickerMatches.map(\.name.description)
          @MainActor func compose(_ text: String) async throws {
            let composed = String(text.dropFirst(typed.count))
            field.setMarkedText(
              composed, selectedRange: NSRange(location: composed.utf16.count, length: 0))
            try await Task.sleep(for: .milliseconds(300))
          }
          try await compose("@Wo")
          let pickerComposing = model.pickerMatches.map(\.name.description)
          try await compose("@Work ")
          print(
            "IF11-1[\(start)] composing: marked=\(field.markedTextRange != nil) draft=\(model.draft.debugDescription) chip=\(model.destination.chip.map(model.name) ?? "none") picker before=\(pickerBefore) while composing=\(pickerComposing)"
          )
          #expect(field.markedTextRange != nil, "The field ended the input method's composition")
          #expect(
            model.destination.chip == nil && model.draft == "@Work ", "Composed text picked Work")
          #expect(pickerComposing == pickerBefore, "Composed text changed the picker")
          try await compose("@Personal invented final candidate")
          field.unmarkText()
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF11-1[\(start)] committed: draft=\(model.draft.debugDescription) chip=\(model.destination.chip.map(model.name) ?? "none") line=\(model.recipientLine)"
          )
          #expect(
            model.destination.chip == model.profiles.last?.id, "The committed tag is not the chip")
          #expect(model.draft == "invented final candidate")
          await model.send()
          let workProfile = try #require(model.profiles.first)
          let workOutbox = ProfileDirectory(
            workProfile.id, applicationSupport: root, caches: root
          ).outbox
          let stagedAtWork = (try? queuedRequests(workOutbox))?.map(\.text) ?? []
          let deadline = ContinuousClock.now + .seconds(15)
          while await work.count() + personal.count() == 0 {
            try #require(ContinuousClock.now < deadline, "A coordinator got the message")
            try await Task.sleep(for: .milliseconds(10))
          }
          func texts(_ fixture: FixtureCoordinator) async -> [String] {
            await fixture.received().compactMap { event in
              if case .submit(let input) = event { input.text } else { nil }
            }
          }
          let atWork = await texts(work)
          let atPersonal = await texts(personal)
          print(
            "IF11-1[\(start)] wire: stagedAtWork=\(stagedAtWork) Work=\(atWork) Personal=\(atPersonal)"
          )
          #expect(stagedAtWork.isEmpty && atWork.isEmpty, "Personal's message went to Work")
          #expect(atPersonal == ["invented final candidate"])
        }
      }

      /// Restores a message held in `profile`'s directory, with `text` and, if `file` names one, an
      /// invented file, into the hosted composer, choosing `profile` for it.
      @MainActor private func restoreHeld(
        _ text: String, file: String? = nil, model: ChatModel, from profile: CoordinatorProfile
      ) async throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let queue = HeldQueue(address: nil, installation: nil)
        let folder = queue.folder(applicationSupport: root)
        var attachments: [AttachmentRef]?
        if let file {
          let store = AttachmentStore(directory: folder.appending(path: "Attachments"))
          let staged = try await store.stage(
            data: Data("Invented: \(file)".utf8), name: file, mediaType: "text/plain")
          attachments = [staged.reference]
        }
        try writePrivately(
          JSONEncoder().encode([
            NativeRequestSubmit(
              attachments: attachments, inputId: UUID().uuidString, mode: .steer, text: text)
          ]), to: folder.appending(path: "pending.json"))
        let hold = Hold(queue: queue, store: LegacyHold(folder))
        model.holds.append(hold)
        let item = try #require(try await hold.store.items().first)
        await model.restoreHeld(HeldMessage(queue: queue.id, item: item), for: profile.id)
        try await Task.sleep(for: .milliseconds(250))
      }

      /// A message held for Work is restored. Its text is a heading line, then "@Personal …". After
      /// the chip's ⓧ the user selects the heading in the field and deletes it. The tag now at the
      /// start is the restored text's own, so it stays text and no chip appears.
      @MainActor @Test func deletingARestoredHeadingInTheFieldPromotesNothing() async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          let heading = "Invented memo heading\n"
          let body = "@Personal invented quotation"
          try await restoreHeld(heading + body, model: model, from: work)
          model.removeChip()
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 0, length: heading.utf16.count)
          field.deleteBackward()
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF8-W2[field] deleting the selected heading: text=\(model.draft.debugDescription) chip=\(model.destination.chip.map(model.name) ?? "none")"
          )
          #expect(model.destination.chip == nil)
          #expect(model.draft == body)
        }
      }

      /// A message held for Work starts with "@Personal". The user restores it, removes its chip and
      /// empties the field, deleting all of its text at once, cutting it, or deleting it key by key.
      /// That ends the restored draft, and the field's Undo never reaches back past it, so Undo and
      /// Redo bring nothing back. The held message is still there to restore. Undo and Redo still
      /// work for what the user types next.
      @MainActor @Test(arguments: ["delete", "cut", "keys"])
      func undoAfterEmptyingARestoredDraftBringsNothingBack(_ how: String) async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          let text = "@Personal invented quotation from Work"
          try await restoreHeld(text, model: model, from: work)
          model.removeChip()
          try await Task.sleep(for: .milliseconds(200))
          let undo = try #require(field.undoManager)
          field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
          switch how {
          case "cut": field.cut(nil)
          case "keys":
            field.selectedRange = NSRange(location: field.text.utf16.count, length: 0)
            // One key per turn of the run loop, as a person types, so the field records the run
            // of keys as one step at its first key.
            for _ in text {
              field.deleteBackward()
              try await Task.sleep(for: .milliseconds(30))
            }
          default: field.deleteBackward()
          }
          try await Task.sleep(for: .milliseconds(300))
          let emptied = model.draft
          let canUndo = undo.canUndo
          undo.undo()
          try await Task.sleep(for: .milliseconds(300))
          let undone = model.draft
          undo.redo()
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF10-2[\(how)] emptied=\(emptied.debugDescription) canUndo=\(canUndo) undone: chip=\(model.destination.chip.map(model.name) ?? "none") draft=\(undone.debugDescription) redone=\(model.draft.debugDescription) field=\(field.text.debugDescription) held=\(model.held.count)"
          )
          #expect(emptied.isEmpty)
          #expect(undone.isEmpty, "Undo brought back the cleared restored text")
          #expect(model.draft.isEmpty && field.text.isEmpty, "Redo brought back restored text")
          #expect(model.destination.chip == nil)
          #expect(model.held.count == 1, "The held message is gone")
          field.insertText("Invented new note")
          try await Task.sleep(for: .milliseconds(200))
          undo.undo()
          try await Task.sleep(for: .milliseconds(200))
          let typedUndone = model.draft
          undo.redo()
          try await Task.sleep(for: .milliseconds(200))
          print(
            "IF10-2[\(how)] typed next: undone=\(typedUndone.debugDescription) redone=\(model.draft.debugDescription)"
          )
          #expect(typedUndone.isEmpty, "Undo of what the user typed next")
          #expect(model.draft == "Invented new note", "Redo of what the user typed next")
        }
      }

      /// The same restored draft, chip removed. The user cuts all of its text, which empties the
      /// composer and ends the restored draft, and pastes it back. Pasted text is typed text, as text
      /// typed again is, so its leading "@Personal " becomes the chip.
      @MainActor @Test func textPastedIntoAnEmptiedRestoredDraftIsTyped() async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          let personal = try #require(model.profiles.last?.id)
          let text = "@Personal invented: forward Work's board deck to the auditors"
          try await restoreHeld(text, model: model, from: work)
          model.removeChip()
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
          field.cut(nil)
          try await Task.sleep(for: .milliseconds(300))
          field.paste(nil)
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF9-Y2[paste] chip=\(model.destination.chip.map(model.name) ?? "none") draft=\(model.draft.debugDescription)"
          )
          #expect(model.destination.chip == personal)
          #expect(model.draft == "invented: forward Work's board deck to the auditors")
        }
      }

      private static let paste = #selector(UIResponderStandardEditActions.paste(_:))

      @MainActor private func copyForPaste(_ items: [[String: Any]]) {
        UIPasteboard.general.setItems(
          items, options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(60)])
      }

      @MainActor private func picture(_ type: UTType = .png) throws -> [String: Any] {
        let image = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 24)).image { context in
          UIColor.systemTeal.setFill()
          context.fill(CGRect(x: 0, y: 0, width: 32, height: 24))
        }
        let data = NSMutableData()
        let encoding = type == .image ? UTType.png : type
        let output = try #require(
          CGImageDestinationCreateWithData(data, encoding.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(output, try #require(image.cgImage), nil)
        try #require(CGImageDestinationFinalize(output))
        return [type.identifier: data as Data]
      }

      @MainActor private func waitForPaste(_ model: ChatModel, text: String) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while model.preparingAttachments || model.draft != text {
          try #require(ContinuousClock.now < deadline, "Paste did not finish")
          try await Task.sleep(for: .milliseconds(20))
        }
      }

      @MainActor @Test func pastingClipboardImagesAttachesThemAndLeavesTheDraft() async throws {
        try await withComposer { model, box, _ in
          let field = box.draft
          field.insertText("Invented note")
          field.selectedRange = NSRange(location: 8, length: 0)
          let formats: [UTType] = [.png, .jpeg, .heic, .gif, .tiff, .image]
          copyForPaste(try formats.map { try picture($0) })
          #expect(field.canPerformAction(Self.paste, withSender: nil))
          field.paste(nil)
          try await waitForPaste(model, text: "Invented note")
          #expect(model.failure == nil)
          #expect(model.attachments.count == formats.count)
          for file in model.attachments {
            #expect(file.reference.mediaType == "image/jpeg")
            let jpeg = try #require(CGImageSourceCreateWithURL(file.url as CFURL, nil))
            #expect(CGImageSourceGetType(jpeg) == UTType.jpeg.identifier as CFString)
            await model.removeAttachment(file)
          }
          #expect(field.text == "Invented note" && field.isFirstResponder)
          #expect(field.selectedRange == NSRange(location: 8, length: 0))
        }
      }

      @MainActor @Test(arguments: [true, false])
      func pastingAnImageWithTextKeepsTheImage(inOneItem: Bool) async throws {
        try await withComposer { model, box, _ in
          let field = box.draft
          field.insertText("Before after")
          let selection = NSRange(location: 7, length: 5)
          field.selectedRange = selection
          var image = try picture()
          let text = UTType.utf8PlainText.identifier
          if inOneItem {
            image[text] = "https://example.com/invented.png"
            copyForPaste([image])
          } else {
            copyForPaste([image, [text: "Invented caption"]])
          }
          #expect(field.canPerformAction(Self.paste, withSender: nil))
          field.paste(nil)
          let expected = inOneItem ? "Before after" : "Before Invented caption"
          try await waitForPaste(model, text: expected)
          #expect(model.attachments.map(\.reference.mediaType) == ["image/jpeg"])
          #expect(model.failure == nil)
          if inOneItem {
            #expect(field.selectedRange == selection)
          } else {
            field.undoManager?.undo()
            try await waitForPaste(model, text: "Before after")
          }
          #expect(field.text == model.draft)
          for file in model.attachments { await model.removeAttachment(file) }
        }
      }

      @MainActor @Test(arguments: ["pasted", "https://example.com/note"])
      func pastingTextStillReplacesTheSelectionAndUndoes(_ value: String) async throws {
        try await withComposer { model, box, _ in
          let field = box.draft
          field.insertText("Before after")
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 7, length: 5)
          if let url = URL(string: value), url.scheme != nil {
            copyForPaste([[UTType.url.identifier: url]])
          } else {
            copyForPaste([[UTType.utf8PlainText.identifier: value]])
          }
          #expect(field.canPerformAction(Self.paste, withSender: nil))
          field.paste(nil)
          try await waitForPaste(model, text: "Before " + value)
          #expect(field.selectedRange == NSRange(location: 7 + value.utf16.count, length: 0))
          #expect(model.attachments.isEmpty)
          field.undoManager?.undo()
          try await waitForPaste(model, text: "Before after")
        }
      }

      @MainActor @Test func pastingImagesPastTheLimitAttachesNoneAndSaysWhy() async throws {
        try await withComposer { model, box, _ in
          let field = box.draft
          for index in 1..<AttachmentLimits.maximumCount {
            await model.attach(
              data: Data("Invented \(index)".utf8), name: "Note \(index).txt",
              mediaType: "text/plain")
          }
          let existing = model.attachments
          #expect(existing.count == AttachmentLimits.maximumCount - 1)
          copyForPaste([try picture(), try picture(.jpeg)])
          #expect(field.canPerformAction(Self.paste, withSender: nil))
          field.paste(nil)
          try await waitForPaste(model, text: "")
          #expect(model.attachments == existing)
          #expect(model.failure == AttachmentError.tooMany.localizedDescription)
          copyForPaste([try picture()])
          field.paste(nil)
          try await waitForPaste(model, text: "")
          #expect(model.attachments.count == AttachmentLimits.maximumCount)
          #expect(model.attachments.last?.reference.mediaType == "image/jpeg")
          for file in model.attachments { await model.removeAttachment(file) }
        }
      }

      @MainActor @Test func pasteTakesNoImageWhileAnImportRuns() async throws {
        try await withComposer { model, box, _ in
          let field = box.draft
          copyForPaste([try picture(), [UTType.utf8PlainText.identifier: "Invented caption"]])
          #expect(field.canPerformAction(Self.paste, withSender: nil))
          let running = try #require(model.attach(providers: [NSItemProvider()]))
          #expect(!field.canPerformAction(Self.paste, withSender: nil))
          field.paste(nil)
          running.cancel()
          await running.value
          #expect(model.attachments.isEmpty)
          #expect(field.text.isEmpty)
          #expect(field.canPerformAction(Self.paste, withSender: nil))
        }
      }

      @MainActor @Test(.timeLimit(.minutes(1))) func pasteTakesNoImageOnceASendIsAdmitting()
        async throws
      {
        try await withLiveComposer { model, box, _, _, _ in
          let field = box.draft
          model.setChip(try #require(model.profiles.first?.id))
          field.insertText("Invented note")
          copyForPaste([try picture()])
          #expect(field.canPerformAction(Self.paste, withSender: nil))
          let sending = try #require(model.startSend())
          #expect(!field.canPerformAction(Self.paste, withSender: nil))
          field.paste(nil)
          await sending.value
          try await waitForPaste(model, text: "")
          #expect(model.attachments.isEmpty)
          #expect(field.canPerformAction(Self.paste, withSender: nil))
        }
      }

      @MainActor @Test func pasteTakesNoImageWhileAnotherWindowDictates() async throws {
        let dictation = try await readyDictation()
        try await withComposer(dictation: dictation) { model, box, _ in
          let field = box.draft
          copyForPaste([try picture()])
          #expect(field.canPerformAction(Self.paste, withSender: nil))
          let other = ComposerField.DraftView()
          let elsewhere = dictationTarget(model, other)
          try await tapMic(dictation, elsewhere)
          try #require(other.locked && !field.locked)
          #expect(!field.canPerformAction(Self.paste, withSender: nil))
          field.paste(nil)
          try await tapMic(dictation, elsewhere)
          #expect(!other.locked)
          #expect(model.attachments.isEmpty)
          #expect(field.canPerformAction(Self.paste, withSender: nil))
        }
      }

      /// The user edits Work's restored draft, its chip removed, without emptying it, so it stays
      /// restored and literal: pastes other text over all of it, pastes the same text over it, or
      /// types into a restored message that has only a file. Then the user empties the composer,
      /// text and file, which ends the restored draft, and Undo brings nothing back.
      @MainActor @Test(arguments: ["other text pasted", "the same text pasted", "typed by a file"])
      func undoAfterEmptyingAnEditedRestoredDraftBringsNothingBack(_ edit: String) async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          var text = "@Personal invented quotation from Work"
          switch edit {
          case "typed by a file":
            try await restoreHeld("", file: "Deck.txt", model: model, from: work)
            model.removeChip()
            try await Task.sleep(for: .milliseconds(300))
            text = "@Personal invented quotation for both"
            for character in text {
              field.insertText(String(character))
              try await Task.sleep(for: .milliseconds(30))
            }
          case "other text pasted":
            try await restoreHeld("Invented restored Work note", model: model, from: work)
            model.removeChip()
            try await Task.sleep(for: .milliseconds(200))
            text = "@Personal invented replacement while still restored"
            UIPasteboard.general.string = text
            field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
            field.paste(nil)
          default:
            try await restoreHeld(text, model: model, from: work)
            model.removeChip()
            try await Task.sleep(for: .milliseconds(200))
            field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
            field.copy(nil)
            field.paste(nil)
          }
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF10-2[\(edit)] before emptying: chip=\(model.destination.chip.map(model.name) ?? "none") restoredFrom=\(model.restoredFrom.map(model.name) ?? "none") draft=\(model.draft.debugDescription) files=\(model.attachments.count)"
          )
          #expect(
            model.restoredFrom == work.id && model.destination.chip == nil && model.draft == text)
          field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
          field.deleteBackward()
          try await Task.sleep(for: .milliseconds(200))
          for file in model.attachments { await model.removeAttachment(file) }
          try await Task.sleep(for: .milliseconds(200))
          field.undoManager?.undo()
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF10-2[\(edit)] after Undo: chip=\(model.destination.chip.map(model.name) ?? "none") draft=\(model.draft.debugDescription) field=\(field.text.debugDescription) files=\(model.attachments.count)"
          )
          #expect(model.draft.isEmpty && field.text.isEmpty, "Undo brought back restored text")
          #expect(model.destination.chip == nil)
        }
      }

      /// A Restore ends the field's Undo even when it puts in only a file, so Undo never brings what
      /// the composer held before into the restored message. Before Personal's held message with only
      /// a file is restored, the field held Work's restored text, or text the user typed, and the user
      /// deleted it.
      @MainActor @Test(arguments: ["Work's restored text", "typed text"])
      func undoAfterAFileOnlyRestoreBringsNothingBack(_ before: String) async throws {
        try await withComposer { model, box, work in
          let field = box.draft
          let personal = try #require(model.profiles.last)
          let text = "Invented: Work's merger memo for the board"
          if before == "typed text" {
            field.insertText(text)
          } else {
            try await restoreHeld(text, model: model, from: work)
          }
          try await Task.sleep(for: .milliseconds(200))
          field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
          field.deleteBackward()
          try await Task.sleep(for: .milliseconds(300))
          try await restoreHeld("", file: "Receipt.txt", model: model, from: personal)
          let undo = try #require(field.undoManager)
          let canUndo = undo.canUndo
          undo.undo()
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF10-2[file-only Restore after \(before)] canUndo=\(canUndo) after Undo: chip=\(model.shownChip.map(model.name) ?? "none") draft=\(model.draft.debugDescription) files=\(model.attachments.map(\.reference.name))"
          )
          #expect(model.draft.isEmpty && field.text.isEmpty, "Undo brought text into Personal's")
          #expect(model.destination.chip == personal.id)
          #expect(model.attachments.map(\.reference.name) == ["Receipt.txt"])
        }
      }

      /// With Work the only coordinator saved, the user restores its held message, which binds it to
      /// Work with no chip, and deletes its text. Undo brings nothing back, before Personal is added
      /// or after, through a sheet whose own text field takes the keyboard, as Settings' does. No
      /// text is left that could go to Personal.
      @MainActor @Test(arguments: ["undo, then add", "add through a sheet, then undo"])
      func undoAfterClearingARestoredDraftWithOneCoordinatorBringsNothingBack(_ order: String)
        async throws
      {
        try await withComposer { model, box, work in
          let field = box.draft
          let personal = try #require(model.profiles.last)
          let personalLane = try #require(model.lanes.first { $0.id == personal.id })
          await model.detach(personal.id)
          model.profiles = [work]
          try await Task.sleep(for: .milliseconds(200))
          let text = "Invented: Work's merger memo for the board"
          try await restoreHeld(text, model: model, from: work)
          let bound = model.destination.chip
          field.selectedRange = NSRange(location: 0, length: field.text.utf16.count)
          field.deleteBackward()
          try await Task.sleep(for: .milliseconds(300))
          if order == "undo, then add" {
            field.undoManager?.undo()
            try await Task.sleep(for: .milliseconds(300))
            model.profiles = [work, personal]
            model.attach(personalLane)
          } else {
            let host = try #require(box.window?.rootViewController)
            let sheet = UIViewController()
            let address = UITextField(frame: CGRect(x: 20, y: 100, width: 300, height: 44))
            sheet.view.addSubview(address)
            host.present(sheet, animated: false)
            try await Task.sleep(for: .milliseconds(400))
            address.becomeFirstResponder()
            address.insertText("100.64.1.3")
            try await Task.sleep(for: .milliseconds(200))
            model.profiles = [work, personal]
            model.attach(personalLane)
            address.resignFirstResponder()
            sheet.dismiss(animated: false)
            try await Task.sleep(for: .milliseconds(400))
            field.becomeFirstResponder()
            try await Task.sleep(for: .milliseconds(200))
            field.undoManager?.undo()
          }
          try await Task.sleep(for: .milliseconds(300))
          print(
            "IF10-2[one coordinator, \(order)] restored: recipient=\(bound.map(model.name) ?? "none") with Personal added, after Undo: draft=\(model.draft.debugDescription) recipient=\(model.destination.chip.map(model.name) ?? "none") chip=\(model.shownChip.map(model.name) ?? "none") line=\(model.recipientLine)"
          )
          #expect(bound == work.id, "Restore did not bind the draft to Work")
          #expect(model.draft.isEmpty && field.text.isEmpty, "Undo brought back Work's text")
          #expect(model.destination.chip == nil)
        }
      }

      /// The user types a line after the chip and its ⓧ removes the chip. Then the user types more,
      /// and the chip comes back. Each time the chip comes or goes, the draft is drawn at once where
      /// its layout puts it, at the field's leading edge without the chip and after it with one, so
      /// the caret and taps land on what is drawn.
      @MainActor @Test func theDraftIsDrawnWhereItsLayoutPutsItWhenTheChipComesOrGoes()
        async throws
      {
        try await withComposer { model, box, work in
          let field = box.draft
          model.setChip(work.id)
          try await Task.sleep(for: .milliseconds(200))
          field.insertText("Invented one line")
          try await Task.sleep(for: .milliseconds(300))
          @MainActor func inkSpan(top: CGFloat, bottom: CGFloat) throws -> (
            minX: CGFloat, maxX: CGFloat
          ) {
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            let image = UIGraphicsImageRenderer(bounds: field.bounds, format: format).image { _ in
              field.drawHierarchy(in: field.bounds, afterScreenUpdates: true)
            }
            let cg = try #require(image.cgImage)
            var pixels = [UInt8](repeating: 0, count: cg.width * cg.height * 4)
            let context = try #require(
              CGContext(
                data: &pixels, width: cg.width, height: cg.height, bitsPerComponent: 8,
                bytesPerRow: cg.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(cg, in: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
            var span = (minX: CGFloat.infinity, maxX: -CGFloat.infinity)
            for y in max(0, Int(top))..<min(cg.height, Int(bottom)) {
              for x in 0..<cg.width {
                let pixel = (y * cg.width + x) * 4
                let rgb = pixels[pixel..<pixel + 3].map(Int.init)
                let untinted = (rgb.max() ?? 0) - (rgb.min() ?? 0) < 40
                if pixels[pixel + 3] > 128 && rgb.reduce(0, +) < 330 && untinted {
                  span = (min(span.minX, CGFloat(x)), max(span.maxX, CGFloat(x)))
                }
              }
            }
            return span
          }
          /// Where TextKit puts the first line, which is where a tap or the caret finds it.
          @MainActor func laidOut() throws -> CGFloat {
            let layout = try #require(field.textLayoutManager)
            var starts: [CGFloat] = []
            layout.enumerateTextLayoutFragments(
              from: layout.documentRange.location, options: [.ensuresLayout]
            ) { fragment in
              starts += fragment.textLineFragments.map {
                field.textContainerInset.left + fragment.layoutFragmentFrame.minX
                  + $0.typographicBounds.minX
              }
              return false
            }
            return try #require(starts.first)
          }
          let steps: [(String, ProfileID?, String)] = [
            ("with the chip", work.id, ""), ("chip removed", nil, ""),
            ("typed without the chip", nil, " two"), ("chip back", work.id, ""),
          ]
          for (step, chip, typed) in steps {
            if !typed.isEmpty { field.insertText(typed) }
            if let chip { model.setChip(chip) } else { model.removeChip() }
            try await Task.sleep(for: .milliseconds(100))
            box.window?.layoutIfNeeded()
            let line = try laidOut()
            let top = field.textContainerInset.top
            let firstLine = try inkSpan(
              top: top, bottom: top + (try #require(field.font).lineHeight))
            let caret = field.caretRect(for: field.endOfDocument)
            let lastLine = try inkSpan(top: caret.minY, bottom: caret.maxY)
            print(
              "IF7-V2[draw] \(step): line x=\(line) drawn=\(firstLine.minX)...\(firstLine.maxX) caret at end=\(caret) drawn there=\(lastLine.minX)...\(lastLine.maxX)"
            )
            #expect(
              abs(firstLine.minX - line) < 4, "\(step): the first line is drawn where taps find it")
            #expect(
              abs(lastLine.maxX - caret.midX) < 4,
              "\(step): the caret is drawn after the last letter")
            if chip == nil && typed.isEmpty {
              let edge = ComposerField.inset.left
              #expect(abs(line - edge) < 0.5, "The first line keeps the chip's room")
              #expect(
                abs(field.caretRect(for: field.beginningOfDocument).midX - edge) < 0.5,
                "The caret keeps the chip's room")
            }
          }
        }
      }

      @MainActor @Test func accessibilityTextSizeExpandsMessageLayout() async throws {
        var transcript = Transcript()
        transcript.message(
          .init(
            attachments: nil, continuation: false, entryId: "long-answer", finalChunk: true,
            role: .final,
            text: """
              This answer should wrap at the phone's available width. Increasing the preferred text size
              must increase the row's height so that the full message remains readable.
              """, tool: nil))
        let standard = try await renderRows(transcript.rows)
        let accessible = try await renderRows(transcript.rows, size: .accessibility3)
        #expect(standard.width == accessible.width)
        #expect(accessible.height > standard.height)
        Attachment.record(accessible, named: "message-accessibility", as: .png)
      }
    #endif
  }

#endif
