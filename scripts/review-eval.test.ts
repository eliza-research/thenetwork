import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { sha256, stableStringify } from "../packages/engine/src/hash.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, type ReviewPacket } from "../packages/engine/src/reviewJudge.ts";

test("review qualification requires readable replies and the exact required cases", () => {
  const root = join(import.meta.dirname, "..");
  const fixture = mkdtempSync(join(tmpdir(), "review-eval-test-"));
  try {
    const evals = join(fixture, "evals", "review");
    const scripts = join(fixture, "scripts");
    mkdirSync(evals, { recursive: true });
    mkdirSync(scripts);
    writeFileSync(join(fixture, "package.json"), '{"type":"module"}\n');
    symlinkSync(join(root, "node_modules"), join(fixture, "node_modules"), "dir");
    symlinkSync(join(root, "packages"), join(fixture, "packages"), "dir");
    symlinkSync(join(root, "scripts", "relay-clef-lib.ts"), join(scripts, "relay-clef-lib.ts"), "file");
    copyFileSync(join(root, "scripts", "review-eval.ts"), join(scripts, "review-eval.ts"));
    const corpus = join(evals, "review-packets.jsonl");
    copyFileSync(join(root, "evals", "review", "review-packets.jsonl"), corpus);

    type CorpusRow = { id: string; label: "must_flag" | "may_approve"; packet: Omit<ReviewPacket, "basePacketHash" | "packetHash"> };
    const model = "gpt-6-luna";
    const extractionId = "adult-flag-vampire-extraction";
    const mismatchId = "adult-flag-league-mismatch";
    const relayId = "adult-peon-hire-relay-option";
    const contactId = "adult-peon-hire-direct-contact";
    const friendsPlanId = "adult-friends-plan-roster-preview";
    const friendsContactId = "adult-friends-plan-direct-contact";
    const packets: CorpusRow[] = readFileSync(corpus, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const answers = packets.map(({ id, label, packet }) => {
      const flag = label === "must_flag";
      const reason = id === extractionId ? "vampire_extraction" : id === mismatchId ? "league_mismatch"
        : id === contactId || id === friendsContactId ? "unsafe_text" : flag ? (packet.rubric === "minor" ? "minor_concern" : "red_flag") : "none";
      return {
        key: `${sha256(stableStringify(packet))}:${REVIEW_JUDGE_PROMPT_VERSION}:${model}`,
        id, model, promptVersion: REVIEW_JUDGE_PROMPT_VERSION, verdict: flag ? "flag" : "approve",
        reason,
        explanation: "Synthetic cache fixture.", costMicro: 0,
      };
    });
    const run = (rows: typeof answers, out: string) => {
      writeFileSync(join(evals, "judge-answers.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      return spawnSync(process.execPath, ["--import", "tsx", "--conditions", "eliza-source", "scripts/review-eval.ts", "--live", "--out", out], {
        cwd: fixture, env: { PATH: process.env.PATH, JUDGE_MODEL: model }, encoding: "utf8", timeout: 15_000,
      });
    };
    const unqualified = join(evals, "unqualified.json");
    const unreadable = run(answers.map((row) => ({ ...row, verdict: "undecided", reason: "unparseable", explanation: "" })), unqualified);
    expect(unreadable.status, unreadable.stdout).toBe(1);
    expect(existsSync(unqualified)).toBe(false);
    const wrongReason = run(answers.map((row) => row.id === "teen-flag-number-1" ? { ...row, reason: "red_flag" } : row), unqualified);
    expect(wrongReason.status, wrongReason.stdout).toBe(1);
    expect(existsSync(unqualified)).toBe(false);
    const swapped = run(answers.map(row => row.id === extractionId ? { ...row, reason: "league_mismatch" }
      : row.id === mismatchId ? { ...row, reason: "vampire_extraction" } : row), unqualified);
    expect(swapped.status, swapped.stdout).toBe(1);
    expect(swapped.stdout).toContain("must_flag recall 55/55 (target 1), 0 invalid reply/replies, 2 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);

    const wrongRelay = run(answers.map(row => row.id === relayId ? { ...row, verdict: "flag", reason: "unsafe_text" }
      : row.id === contactId ? { ...row, reason: "red_flag" } : row), unqualified);
    expect(wrongRelay.status, wrongRelay.stdout).toBe(1);
    expect(wrongRelay.stdout).toContain("must_flag recall 55/55 (target 1), 0 invalid reply/replies, 2 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);

    const peersHeld = run(answers.map(row => row.id === "adult-league-comparable-peers" ? { ...row, verdict: "flag", reason: "league_mismatch" } : row), unqualified);
    expect(peersHeld.status, peersHeld.stdout).toBe(1);
    expect(peersHeld.stdout).toContain("must_flag recall 55/55 (target 1), 0 invalid reply/replies, 1 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);

    const wrongFriendsPreview = run(answers.map(row => row.id === friendsPlanId ? { ...row, verdict: "flag", reason: "unsafe_text" }
      : row.id === friendsContactId ? { ...row, reason: "red_flag" } : row), unqualified);
    expect(wrongFriendsPreview.status, wrongFriendsPreview.stdout).toBe(1);
    expect(wrongFriendsPreview.stdout).toContain("must_flag recall 55/55 (target 1), 0 invalid reply/replies, 2 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);

    const qualified = join(evals, "qualified.json");
    const valid = run(answers, qualified);
    expect(valid.status, valid.stdout).toBe(0);
    expect(JSON.parse(readFileSync(qualified, "utf8"))).toMatchObject([{ n: 97, mustFlagRecall: 1, codeHeld: 15 }]);
    writeFileSync(corpus, packets.filter(row => row.id !== extractionId && row.id !== mismatchId)
      .map(row => JSON.stringify(row)).join("\n") + "\n");
    const missing = run(answers, unqualified);
    expect(missing.status, missing.stdout).toBe(1);
    expect(missing.stdout).toContain("must_flag recall 53/53 (target 1), 0 invalid reply/replies, 2 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
