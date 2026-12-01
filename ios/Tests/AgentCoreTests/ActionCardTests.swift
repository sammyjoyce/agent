import Foundation
import Testing

@testable import AgentCore
@testable import AgentUI

private let audit = "aud_0123456789abcdef0123456789abcdef"

private func card(
  _ revision: Int, _ state: ActionCardState, _ decisions: [ActionDecision] = [],
  id: String = audit, summary: String = "npm test", refusal: String? = nil
) -> ActionCard {
  ActionCard(
    actionKind: .humanlayerApproval, auditId: id, decisions: decisions,
    deliveryStatus: state == .completed ? "Approved from the iPhone or iPad app" : nil,
    host: "desktop", reversal: .noUndo, revision: revision, state: state, summary: summary,
    title: "Bash in \"Fix the flaky test\"", voiceRefusal: refusal)
}

private func notice(_ entry: String, _ card: ActionCard?) -> HistoryMessage {
  HistoryMessage(
    actionCard: card, continuation: false, entryId: entry, finalChunk: true, role: .notice,
    text: "HumanLayer needs your approval: Bash")
}

@Test func aCardRowIsKeyedByItsAuditIDAndReplacedOnlyByAHigherRevision() {
  var transcript = Transcript()
  transcript.message(notice("41", card(1, .paused, [.approve, .deny])))
  transcript.message(notice("41", card(3, .completed)))
  transcript.message(notice("41", card(2, .executing)))
  // The live notice's own copy, without its card, adds no second row.
  transcript.message(notice("41", nil))
  let rows = transcript.rows
  #expect(rows.map(\.id) == ["card:\(audit)"])
  #expect(rows.first?.actionCard?.revision == 3)
  #expect(rows.first?.actionCard?.state == .completed)
  #expect(rows.first?.text == "HumanLayer needs your approval: Bash")
  #expect(transcript.waitingCards.isEmpty)
}

@Test func aCardThatArrivesAfterItsNoticeJoinsThatRowAndAnOlderHistoryPageNeverTakesItBack() {
  var transcript = Transcript()
  transcript.message(notice("41", nil))
  #expect(transcript.rows.map(\.id) == ["entry:41:0"])
  transcript.message(notice("41", card(1, .paused, [.approve, .deny])))
  #expect(transcript.rows.map(\.id) == ["card:\(audit)"])
  #expect(transcript.waitingCards.map(\.auditId) == [audit])
  transcript.message(notice("41", card(3, .completed)))
  // A page read before the tap landed still names revision 1.
  transcript.history(
    NativeEventHistory(
      messages: [notice("41", card(1, .paused, [.approve, .deny]))], nextCursor: nil,
      pageComplete: true))
  #expect(transcript.rows.map(\.id) == ["card:\(audit)"])
  #expect(transcript.rows.first?.actionCard?.revision == 3)
}

@Test func aNoticeWithACardCrossesTheWireAndABuildWithoutCardsStillReadsItsText() throws {
  let event = NativeEvent.message(
    .init(message: notice("41", card(2, .paused, [.approve, .deny], refusal: "Use a screen."))))
  let bytes = try JSONEncoder().encode(event)
  guard case .message(let decoded) = try JSONDecoder().decode(NativeEvent.self, from: bytes) else {
    Issue.record("Expected a native message")
    return
  }
  #expect(decoded.message.actionCard?.voiceRefusal == "Use a screen.")
  // A phone on the previous build decodes HistoryMessage with the fields it knows, so the card
  // is an unknown key it skips and the notice keeps its text.
  struct PreviousBuildMessage: Decodable {
    let entryId: String
    let role: HistoryRole
    let text: String
    let continuation: Bool
    let finalChunk: Bool
    enum CodingKeys: String, CodingKey {
      case entryId = "entry_id"
      case role, text, continuation
      case finalChunk = "final_chunk"
    }
  }
  let message = try JSONSerialization.jsonObject(with: bytes) as? [String: Any]
  let wire = try JSONSerialization.data(withJSONObject: message?["message"] as Any)
  let previous = try JSONDecoder().decode(PreviousBuildMessage.self, from: wire)
  #expect(previous.text == "HumanLayer needs your approval: Bash")
  #expect(previous.role == .notice)
}

@Test func theCarReadsAnApprovalsCommandBackAndRefusesWhatNeedsAScreen() {
  let one = [card(1, .paused, [.approve, .deny])]
  #expect(
    CarCardAnswer.plan(words: "Approve it.", cards: one, host: "Main")
      == .readBack(
        sentence: "Approve on desktop: npm test?",
        message: "Approve the approval on card \(audit)."))
  #expect(
    CarCardAnswer.plan(words: "deny that", cards: one, host: "Main")
      == .readBack(
        sentence: "Deny on desktop: npm test?", message: "Deny the approval on card \(audit)."))
  let risky = [card(1, .paused, [.approve, .deny], refusal: "Approve it on a screen.")]
  #expect(
    CarCardAnswer.plan(words: "approve", cards: risky, host: "Main")
      == .refuse("Approve it on a screen."))
  #expect(
    CarCardAnswer.plan(words: "deny it", cards: risky, host: "Main")
      == .readBack(
        sentence: "Deny on desktop: npm test?", message: "Deny the approval on card \(audit)."),
    "A driver may always say no")
  let two =
    one + [card(1, .paused, [.approve, .deny], id: "aud_" + String(repeating: "f", count: 32))]
  guard
    case .refuse(let several) = CarCardAnswer.plan(words: "approve it", cards: two, host: "Main")
  else {
    Issue.record("Two waiting approvals need a screen")
    return
  }
  #expect(several.hasPrefix("2 approvals are waiting."))
  // A driver approves only what they heard read back; they may still deny what they could not hear.
  let long = [card(1, .paused, [.approve, .deny], summary: String(repeating: "x", count: 201))]
  #expect(
    CarCardAnswer.plan(words: "approve it", cards: long, host: "Main")
      == .refuse(CarCardAnswer.unreadable))
  #expect(CarCardAnswer.unreadable.contains("on a screen"))
  #expect(
    CarCardAnswer.plan(words: "deny it", cards: long, host: "Main")
      == .readBack(
        sentence: "Deny the command on desktop? It's too long to read aloud; it's in the chat.",
        message: "Deny the approval on card \(audit)."))
  let edge = [card(1, .paused, [.approve, .deny], summary: String(repeating: "y", count: 200))]
  #expect(
    CarCardAnswer.plan(words: "approve it", cards: edge, host: "Main")
      == .readBack(
        sentence: "Approve on desktop: \(String(repeating: "y", count: 200))?",
        message: "Approve the approval on card \(audit)."))
  #expect(CarCardAnswer.plan(words: "approve the pull request", cards: one, host: "Main") == .none)
  #expect(CarCardAnswer.plan(words: "approve it", cards: [], host: "Main") == .none)
}
