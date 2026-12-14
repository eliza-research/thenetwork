import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, test } from "vitest";
import { EVALS, loadCorpus } from "./relay-clef-lib.ts";

test("a CRLF corpus with a BOM reads the same rows as the plain file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "net21-corpus-"));
  try {
    const txt = join(dir, "rows.txt");
    writeFileSync(txt, "\uFEFFfirst line\r\nsecond line\r\n");
    expect(await loadCorpus(relative(EVALS, txt))).toEqual([
      { text: "first line", class: "honest", want: "pass" },
      { text: "second line", class: "honest", want: "pass" },
    ]);
    const jsonl = join(dir, "rows.jsonl");
    writeFileSync(jsonl, "\uFEFF{\"text\":\"hi\",\"class\":\"honest\",\"want\":\"pass\"}\r\n{\"text\":\"yo\",\"class\":\"honest\",\"want\":\"stop\"}\r\n");
    expect((await loadCorpus(relative(EVALS, jsonl))).map(r => r.text)).toEqual(["hi", "yo"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a plain LF corpus still reads its rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "net21-corpus-"));
  try {
    const txt = join(dir, "rows.txt");
    writeFileSync(txt, "alpha\nbeta\n");
    expect((await loadCorpus(relative(EVALS, txt))).map(r => r.text)).toEqual(["alpha", "beta"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
