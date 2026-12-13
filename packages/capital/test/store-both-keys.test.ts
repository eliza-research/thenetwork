import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";
describe("JsonlCapitalStore both-keys records", () => {
  test("a line with both event and read throws instead of dropping the read", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-"));
    const file = join(dir, "ledger.jsonl");
    writeFileSync(file, `${JSON.stringify({ event: { id: "e1" }, read: { staff: "s1" } })}\n`);
    expect(() => new JsonlCapitalStore(file).load()).toThrow(/both an event and a read/);
    writeFileSync(file, `${JSON.stringify({ read: { staff: "s1" } })}\n`);
    expect(new JsonlCapitalStore(file).load().reads).toHaveLength(1);
  });
});
