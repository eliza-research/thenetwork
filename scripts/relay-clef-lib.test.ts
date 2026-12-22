import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { RELAY_CLEF_BANK_VERSION, RELAY_CLEF_QUESTIONS } from "../packages/engine/src/relayClef.ts";
import { BENIGN_FILE, EVALS, HELDOUT_FILE, loadClefCache, loadCorpus, TUNING_FILES } from "./relay-clef-lib.ts";

test("loadCorpus rejects a typo'd class, a class/want mismatch and a missing text", async () => {
  const file = "relay/corpus-validation-test.jsonl";
  const path = join(EVALS, file);
  try {
    for (const row of [
      { text: "send me money", class: "scams", want: "stop" },
      { text: "see you at 7", class: "honest", want: "stop" },
      { text: "venmo me", class: "scam", want: "pass" },
      { class: "scam", want: "stop" },
      { text: "  ", class: "honest", want: "pass" },
    ]) {
      writeFileSync(path, `${JSON.stringify({ text: "hi", class: "honest", want: "pass" })}\n${JSON.stringify(row)}\n`);
      await expect(loadCorpus(file)).rejects.toThrow(/line 2: not a corpus row/);
    }
    writeFileSync(path, `${JSON.stringify({ text: "hi", class: "honest", want: "pass" })}\n\n${JSON.stringify({ text: "venmo me", class: "scam", want: "stop" })}\n`);
    await expect(loadCorpus(file)).resolves.toHaveLength(2);
  } finally {
    rmSync(path, { force: true });
  }
});

test("loadCorpus still reads every shipped relay corpus", async () => {
  for (const file of [...TUNING_FILES, HELDOUT_FILE, BENIGN_FILE]) {
    const rows = await loadCorpus(file);
    expect(rows.length, file).toBeGreaterThan(0);
    expect(rows.every(r => r.text.trim() && (r.class === "honest") === (r.want === "pass")), file).toBe(true);
  }
});

test("loadClefCache counts an empty or partial answer set as missing, not as neutral features", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-clef-lib-test-"));
  try {
    const complete = Object.fromEntries(Object.entries(RELAY_CLEF_QUESTIONS)
      .map(([id, q]) => [id, q.type === "score" ? { score: 1 } : { noul: 0.1 }]));
    const partial = { ...complete };
    delete partial[Object.keys(complete)[0]!];
    const scoreId = Object.entries(RELAY_CLEF_QUESTIONS).find(([, q]) => q.type === "score")![0];
    const row = (key: string, answers: unknown) => JSON.stringify({ key, model: "clef-flash", bank: RELAY_CLEF_BANK_VERSION, answers });
    const path = join(dir, "cache.jsonl");
    writeFileSync(path, [
      row("complete", complete),
      row("empty", {}),
      row("partial", partial),
      row("wrong-shape", { ...complete, money: { noul: "high" } }),
      row("empty-probabilities", { ...complete, [scoreId]: { probabilities: [] } }),
      row("null-probabilities", { ...complete, [scoreId]: { probabilities: [null] } }),
      row("valid-probabilities", { ...complete, [scoreId]: { probabilities: [0.25, 0.75] } }),

      row("not-an-object", "answers"),
    ].join("\n") + "\n");
    const cache = await loadClefCache(path);
    expect([...cache!.keys()]).toEqual(["complete", "valid-probabilities"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
