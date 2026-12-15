import { fsyncSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fsyncSync: vi.fn(actual.fsyncSync) };
});

describe("JsonlCapitalStore append durability", () => {
  it("fsyncs an appended record before returning, so it is on disk before the ledger applies it", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-"));
    try {
      const store = new JsonlCapitalStore(join(dir, "ledger.jsonl"));
      vi.mocked(fsyncSync).mockClear();

      store.appendEvent({ id: "e1", t: 0, type: "member_joined", member: "m1", age: 30 });

      // appendFileSync alone only reaches the OS page cache; without an fsync a power
      // loss after appendEvent returns would drop an event the ledger already applied.
      expect(vi.mocked(fsyncSync)).toHaveBeenCalled();
      expect(store.load().events).toEqual([
        { id: "e1", t: 0, type: "member_joined", member: "m1", age: 30 },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
