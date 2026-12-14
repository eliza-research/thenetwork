import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { appendJsonlRotated } from "../lock.ts";

it("rotation keeping no lines empties the log instead of keeping every line", async () => {
  for (const keepLines of [0, -2, Number.NaN]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-jsonl-"));
    try {
      const file = path.join(dir, "runs.jsonl");
      fs.writeFileSync(file, '{"n":1}\n{"n":2}\n');
      await appendJsonlRotated(file, { n: 3 }, path.join(dir, "runs.lock"), 1, keepLines);
      expect(fs.readFileSync(file, "utf8")).toBe("");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

it("rotation keeping two lines keeps the newest two", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vsr-jsonl-"));
  try {
    const file = path.join(dir, "runs.jsonl");
    fs.writeFileSync(file, '{"n":1}\n{"n":2}\n');
    await appendJsonlRotated(file, { n: 3 }, path.join(dir, "runs.lock"), 1, 2);
    expect(fs.readFileSync(file, "utf8")).toBe('{"n":2}\n{"n":3}\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
