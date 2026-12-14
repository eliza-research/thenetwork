import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts"; import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";

describe("cap-store-jsonl-read-shape", () => {
  test("cap-store-jsonl-read-shape", () => {
    const dir = mkdtempSync(join(tmpdir(), "cap-")); const p = join(dir, "log.jsonl"); writeFileSync(p, JSON.stringify({ read: { t: 1, staff: "s" } }) + "\n"); expect(() => new JsonlCapitalStore(p).load()).toThrow(/malformed staff read/);
    writeFileSync(p, JSON.stringify({ read: { t: 1, staff: "s", role: "audit", reason: "check", member: "m" } }) + "\n"); expect(new JsonlCapitalStore(p).load().reads).toHaveLength(1);
  });
});
