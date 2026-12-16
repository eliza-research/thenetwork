import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";

describe("JsonlCapitalStore blank lines", () => {
  it("loads records around blank lines and still rejects bad lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-blank-"));
    try {
      const file = join(dir, "ledger.jsonl");
      const read = JSON.stringify({ read: { t: 1, staff: "ops", role: "reviewer", reason: "audit", member: "m1" } });
      writeFileSync(file, `\n${read}\n\n  \n${read}\n\n`, "utf8");
      expect(new JsonlCapitalStore(file).load().reads).toHaveLength(2);
      writeFileSync(file, `${read}\nnot json\n`, "utf8");
      expect(() => new JsonlCapitalStore(file).load()).toThrow(/bad line 2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
