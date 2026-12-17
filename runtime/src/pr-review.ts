import { createHash } from "node:crypto";
import { defineDocFamily, ROOT_CONVERSATION_ID, type Conversation, type Tx } from "@earendil-works/pi-durable";
import type { GitHubNonPrSubject } from "./generated/GitHubNonPrSubject.js";
import type { GitHubReview } from "./generated/GitHubReview.js";
import type { SourceEvent } from "./generated/SourceEvent.js";
import { UserNoticeEntry, type UserNoticeData } from "./transcript.js";

// Persisted originals can predate the native classifier. Accept only known non-PR types.
const ordinarySubjects: Record<GitHubNonPrSubject, true> = {
  Issue: true, Release: true, Commit: true, Discussion: true,
  RepositoryInvitation: true, RepositoryVulnerabilityAlert: true, DependabotAlert: true,
};

export function reviewOnly(event: SourceEvent): boolean {
  if (event.source.provider === "github") {
    const subject = event.github;
    return subject?.kind !== "other" || typeof subject.subject_type !== "string" || !Object.hasOwn(ordinarySubjects, subject.subject_type);
  }
  if (!mirrorProvider(event.source.provider)) return false;
  const fromGitHub = /^From:[^\n]*<(?:notifications@github\.com|[^<>\s]+@notifications\.github\.com)>\s*$/imu.test(event.text);
  const pullLink = /https:\/\/(?:api\.)?github\.com\/(?:repos\/)?[\w.-]+\/[\w.-]+\/pulls?\/\d+/iu.test(event.text);
  if (fromGitHub) {
    if (/\bPR #\d+\b|\bpull request\b|\brun failed:/iu.test(event.title)) return true;
    return pullLink && !/\(Issue #\d+\)\s*$/iu.test(event.title);
  }
  return pullLink && /view it on github|reply to this email directly|github (?:app|bot)|requested (?:your |a )?review|review requested|pull request (?:opened|reopened|closed|merged|reviewed|synchronized)/iu.test(event.text);
}

export function mirrorProvider(provider: string): boolean {
  return provider === "google" || provider === "mail" || provider === "slack" || provider === "messages";
}

const Coverage = defineDocFamily<{ versions: string[] }, null>({
  kind: "agent.github.review_coverage", scope: "session", family: true, version: 1,
  initial: () => ({ versions: [] }), checkpointWhen: () => false,
});

function digest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function singleLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, 280);
}

/** The Main inbox is the outbox. Its write and the source decisions share this transaction. */
export async function publishReviewsIn(tx: Tx, main: Pick<Conversation, "id" | "admit">,
  subjects: readonly SourceEvent[], reviews: readonly GitHubReview[]): Promise<void> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("PR review notices belong to Main");
  for (const review of reviews) {
    const { repository_id, repository, number, head } = review;
    if (!subjects.some(({ github }) => github?.kind === "pull_request" && github.repository_id === repository_id &&
        github.repository === repository && github.number === number)) continue;
    const scope = [repository_id, number, head];
    const coverage = await tx.doc(Coverage, digest(scope), null);
    const seen = new Set(coverage.versions);
    const fresh = new Map<string, string>();
    for (const finding of review.findings) {
      const key = digest([finding.id, finding.version]);
      if (!seen.has(key)) fresh.set(key, singleLine(finding.summary));
    }
    if (!fresh.size) continue;
    const keys = [...fresh.keys()].sort();
    const requestId = "pr-review:" + digest([...scope, keys]);
    const shown = [...fresh.values()].slice(0, 5);
    const text = [
      `${repository}#${number} at ${head} · CI ${singleLine(review.ci)}`,
      ...shown.map(summary => "• " + summary),
      ...(fresh.size > shown.length ? [String(fresh.size - shown.length) + " more findings"] : []),
      `https://github.com/${repository}/pull/${number}`,
      "No work started. To authorize a fix, reply with a separate authenticated coding request for this exact head. Publishing needs separate approval.",
    ].join("\n");
    await main.admit(tx, { type: "write", requestId, entry: { kind: UserNoticeEntry.kind,
      data: { task_id: null, text, review: { repository_id, repository, number, head } } satisfies UserNoticeData } });
    coverage.versions.push(...keys);
  }
}
