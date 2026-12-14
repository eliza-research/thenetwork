import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";

const EVENT = { id: "e1", kind: "deposit", amount: 5 };
const READ = { id: "r1", staffId: "s1", at: 1 };

function withStore(contents: string, run: (path: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "capital-store-bom-"));
  try {
    const path = join(dir, "ledger.jsonl");
    writeFileSync(path, contents);
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("JsonlCapitalStore load", () => {
  test("a byte-order mark at the head of the log still replays every line", () => {
    withStore(`\uFEFF${JSON.stringify({ event: EVENT })}\n${JSON.stringify({ read: READ })}\n`, (path) => {
      const loaded = new JsonlCapitalStore(path).load();
      expect(loaded.events).toEqual([EVENT]);
      expect(loaded.reads).toEqual([READ]);
    });
    withStore(`\uFEFF${JSON.stringify({ event: EVENT })}\n{"event":{"id":"torn"`, (path) => {
      const loaded = new JsonlCapitalStore(path).load();
      expect(loaded.events).toEqual([EVENT]);
      expect(readFileSync(path, "utf8")).toBe(`\uFEFF${JSON.stringify({ event: EVENT })}\n`);
    });
  });

  test("a log without the mark replays as before", () => {
    withStore(`${JSON.stringify({ event: EVENT })}\n`, (path) => {
      expect(new JsonlCapitalStore(path).load().events).toEqual([EVENT]);
    });
  });
});
