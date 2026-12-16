import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CodingPublication } from "../../src/generated/CodingPublication.js";
import type { CodingPublicationReceipt } from "../../src/generated/CodingPublicationReceipt.js";
import type { PublicationChallenge, PublisherAccess, PublisherView } from "../../src/coding/publisher.js";
import { codingDigest } from "../../src/coding/records.js";

export function localForge(directory: string, now: () => number, action: CodingPublication["action"]["type"]) {
  const repository = join(directory, "forge.git");
  const env = { PATH: process.env.PATH, HOME: directory, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "author@example.invalid", GIT_COMMITTER_NAME: "Forge", GIT_COMMITTER_EMAIL: "forge@example.invalid" };
  function git(args: string[], input?: string) {
    return execFileSync("git", args, { cwd: repository, env, encoding: "utf8", input }).trim();
  }
  execFileSync("git", ["init", "--bare", "--quiet", "--initial-branch=main", repository], { env });
  function commit(message: string, ...parents: string[]) {
    const blob = git(["hash-object", "-w", "--stdin"], message);
    const tree = git(["mktree"], "100644 blob " + blob + "\tfile\n");
    return git(["commit-tree", tree, ...parents.flatMap(id => ["-p", id]), "-m", message]);
  }
  const base = commit("base"), head = commit("candidate", base), different = commit("independent", base);
  const history = (ref: string) => git(["rev-parse", "--verify", ref]);
  const update = (ref: string, id: string) => git(["update-ref", ref, id]);
  const trunk = "refs/heads/main", branch = "refs/heads/feature", pull = "refs/forge/open/12";
  update(trunk, base);
  update(branch, action === "push" ? base : head);
  if (action === "mergePull") update(pull, head);
  const evidence = (id: string) => codingDigest(git(["rev-parse", id + "^{tree}"]));
  const review = { head, base, pullNumber: 12, approvalDigest: codingDigest("approval"),
    checks: [{ name: "regression", passed: true, steps: 3, runDigest: codingDigest("actual-run") }] };
  const bodyDigest = codingDigest("specific pull contents");
  const selection: CodingPublication["action"] = action === "mergePull" ? { type: action, pullNumber: 12,
    checksDigest: codingDigest(review.checks), approvalDigest: review.approvalDigest } : action === "push" ?
    { type: action, expectedHead: base } : { type: action, bodyDigest };
  const events: string[] = [], consumed: string[] = [];
  const controls = { connected: true, hide: false, lost: false, mismatch: "", challengeMs: 5_000,
    onApply: (): void | Promise<void> => {}, onPrepare: () => {} };
  function receiver(subject: CodingPublication) {
    const subjectDigest = codingDigest(subject);
    const grant = { publisher: "independent-publisher", grantRef: "separate-authorization", budgetRef: "private-budget", subjectDigest,
      epoch: "7", receiverBoot: randomUUID(), channelId: randomUUID(), observedAt: now(), expiresAt: now() + 30_000 };
    const view: PublisherView = { grant, head: history(branch), base, branchWritable: true,
      pull: action === "mergePull" ? { type: "open", review } : { type: "absent" } };
    let challenge: PublicationChallenge | undefined;
    let ack: { key: string; challengeDigest: string } | undefined;
    const host: Pick<PublisherAccess, "current" | "prepare" | "apply" | "inspect"> = {
      current: () => controls.connected ? view : undefined,
      async prepare(key, approved) {
        events.push("prepare");
        if (codingDigest(grant) !== codingDigest(approved)) return;
        challenge = { key, nonce: codingDigest(randomUUID()), subjectDigest, grantDigest: codingDigest(grant), expiresAt: now() + controls.challengeMs };
        controls.onPrepare();
        return challenge;
      },
      async apply(take) {
        events.push("apply");
        await controls.onApply();
        const frame = take();
        assert.equal(take(), undefined);
        if (!frame) return;
        assert.deepEqual(frame, challenge);
        challenge = undefined;
        consumed.push(frame.key);
        const commands = ["start"];
        if (action === "push") commands.push("verify " + trunk + " " + base, "update " + branch + " " + head + " " + base);
        if (action === "openPull") commands.push("verify " + trunk + " " + base, "verify " + branch + " " + head, "create " + pull + " " + head);
        if (action === "mergePull") commands.push("verify " + branch + " " + head, "delete " + pull + " " + head,
          "update " + trunk + " " + head + " " + base);
        git(["update-ref", "--stdin"], [...commands, "prepare", "commit", ""].join("\n"));
        ack = { key: frame.key, challengeDigest: codingDigest(frame) };
        if (controls.lost) throw new Error("Synthetic reply loss");
      },
      async inspect(key, challengeDigest) {
        events.push("inspect");
        if (controls.hide || !ack || ack.key !== key || ack.challengeDigest !== challengeDigest || history(branch) !== head) return;
        const integrated = history(trunk);
        if (integrated !== (action === "mergePull" ? head : base) || (action === "openPull" && history(pull) !== head)) return;
        const outcome: CodingPublicationReceipt["outcome"] = action === "push" ? { type: "pushed" } : action === "openPull" ?
          { type: "opened", pullNumber: 12, bodyDigest } : { type: "merged", pullNumber: 12, integratedRevision: integrated, artifactDigest: evidence(integrated) };
        const receipt = { subjectDigest, challengeDigest, observedAt: now(), head, base, outcome, evidenceDigest: codingDigest([key, outcome, integrated]) };
        if (controls.mismatch === "artifact" && outcome.type === "merged") outcome.artifactDigest = evidence(different);
        if (controls.mismatch === "base") receipt.base = different;
        if (controls.mismatch === "receiver") receipt.challengeDigest = codingDigest("other");
        if (controls.mismatch === "malformed") receipt.evidenceDigest = "";
        return receipt;
      },
    };
    return { host, view };
  }
  function inspectCandidate() {
    const paths = git(["diff", "--name-only", base, head]);
    const content = git(["show", head + ":file"]);
    assert.equal(paths, "file");
    assert.equal(content, "candidate");
    return Buffer.from(JSON.stringify({ head, base, paths, content }));
  }
  return { base, head, different, evidence, inspectCandidate, selection, receiver, events, consumed, controls, review,
    moveBase: () => update(trunk, different), moveHead: () => update(branch, different),
    main: () => history(trunk), feature: () => history(branch), pull: () => history(pull) };
}
