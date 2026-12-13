import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";
describe("JsonlCapitalStore BOM", () => {
  it("loads a BOM-prefixed file", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-bom-"));
    try {
      const file = join(dir, "ledger.jsonl");
      const read = JSON.stringify({ read: { t: 1, staff: "ops", role: "reviewer", reason: "audit", member: "m1" } });
      writeFileSync(file, `\uFEFF${read}\n`, "utf8");
      expect(new JsonlCapitalStore(file).load().reads).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
