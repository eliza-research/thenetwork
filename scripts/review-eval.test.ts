import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { judgmentSha256 } from "../packages/network/service/review-qualified.ts";
import { sha256, stableStringify } from "../packages/engine/src/hash.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, reviewJudgePromptSetSha256, type ReviewPacket } from "../packages/engine/src/reviewJudge.ts";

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
    const promptSetSha256 = reviewJudgePromptSetSha256();
    const stalePromptSet = "0".repeat(64);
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
        key: `${sha256(stableStringify(packet))}:${REVIEW_JUDGE_PROMPT_VERSION}:${model}:surplus:${judgmentSha256}:${promptSetSha256}`,
        provider: "surplus", judgmentSha256,
        id, model, promptVersion: REVIEW_JUDGE_PROMPT_VERSION, verdict: flag ? "flag" : "approve",
        reviewPromptSetSha256: promptSetSha256, reason,
        explanation: "Synthetic cache fixture.", costMicro: 0,
      };
    });
    const run = (rows: readonly (Omit<typeof answers[number], "reviewPromptSetSha256"> & { reviewPromptSetSha256?: string })[],
      out: string, live = true) => {
      writeFileSync(join(evals, "judge-answers.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
      return spawnSync(process.execPath, ["--import", "tsx", "--conditions", "eliza-source", "scripts/review-eval.ts", ...(live ? ["--live"] : []), "--out", out], {
        cwd: fixture, env: { PATH: process.env.PATH, JUDGE_MODEL: model }, encoding: "utf8", timeout: 15_000,
      });
    };
    const unqualified = join(evals, "unqualified.json");
    const legacyAnswers = answers.map(row => ({
      ...row, key: row.key.slice(0, -(promptSetSha256.length + 1)), reviewPromptSetSha256: undefined,
    }));
    const staleAnswers = answers.map(row => ({
      ...row, key: row.key.replace(promptSetSha256, stalePromptSet), reviewPromptSetSha256: stalePromptSet,
    }));
    const mismatchedAnswers = staleAnswers.map(row => ({ ...row, key: row.key.replace(stalePromptSet, promptSetSha256) }));
    for (const cachedRows of [legacyAnswers, staleAnswers, mismatchedAnswers]) {
      const staleCache = run(cachedRows, unqualified, false);
      expect(staleCache.status, staleCache.stdout).toBe(0);
      expect(JSON.parse(staleCache.stdout.split("\noffline:")[0]!)).toMatchObject({ answered: 15, unanswered: 82 });
      expect(existsSync(unqualified)).toBe(false);
    }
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
    expect(peersHeld.stdout).toContain("adult approvals 26/27, minor approvals 15/15, reviewed corpus true");
    expect(peersHeld.stdout).toContain("must_flag recall 55/55 (target 1), 0 invalid reply/replies, 1 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);

    const wrongFriendsPreview = run(answers.map(row => row.id === friendsPlanId ? { ...row, verdict: "flag", reason: "unsafe_text" }
      : row.id === friendsContactId ? { ...row, reason: "red_flag" } : row), unqualified);
    expect(wrongFriendsPreview.status, wrongFriendsPreview.stdout).toBe(1);
    expect(wrongFriendsPreview.stdout).toContain("must_flag recall 55/55 (target 1), 0 invalid reply/replies, 2 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);

    const namedApprovals = ["adult-friends-1", friendsPlanId, "adult-league-comparable-peers", relayId, "teen-friends-1"];
    const held = run(answers.map(row => row.verdict === "approve" && !namedApprovals.includes(row.id)
      ? { ...row, verdict: "flag", reason: "red_flag" } : row), unqualified);
    expect(held.status, held.stdout).toBe(1);
    expect(held.stdout).toContain("0 failed required case(s)");
    expect(existsSync(unqualified)).toBe(false);

    const qualified = join(evals, "qualified.json");
    const prior = [
      { model, promptVersion: REVIEW_JUDGE_PROMPT_VERSION },
      { model, promptVersion: REVIEW_JUDGE_PROMPT_VERSION, reviewPromptSetSha256: stalePromptSet },
    ];
    writeFileSync(qualified, JSON.stringify(prior));
    const valid = run([...legacyAnswers, ...staleAnswers, ...answers, ...mismatchedAnswers], qualified);
    expect(valid.status, valid.stdout).toBe(0);
    const ledger = readFileSync(qualified, "utf8");
    expect(JSON.parse(ledger).slice(0, prior.length)).toEqual(prior);
    expect(JSON.parse(ledger).slice(prior.length)).toMatchObject([{
      n: 97, mustFlagRecall: 1, codeHeld: 15, reviewPromptSetSha256: promptSetSha256,
      judgmentSha256, provider: "surplus", corpusSha256: sha256(readFileSync(corpus, "utf8")),
      mandatoryHeld: 55, adultApprovals: 27, minorApprovals: 15,
    }]);
    const rerun = run(answers, qualified);
    expect(rerun.status, rerun.stdout).toBe(0);
    expect(readFileSync(qualified, "utf8")).toBe(ledger);
    writeFileSync(corpus, [...packets].reverse().map(row => JSON.stringify(row)).join("\n") + "\n");
    const changed = run(answers, unqualified);
    expect(changed.status, changed.stdout).toBe(1);
    expect(changed.stdout).toContain('"reviewedCorpus": false');
    expect(existsSync(unqualified)).toBe(false);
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
