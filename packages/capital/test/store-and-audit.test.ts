import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CapitalLedger } from "../src/ledger.ts";
import { JsonlCapitalStore } from "../src/store.ts";

describe("CapitalLedger staff read timestamps and JsonlCapitalStore.load", () => {
  it("records a finite StaffRead.t on an empty ledger so JsonlCapitalStore round-trips identically", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-"));
    try {
      const store = new JsonlCapitalStore(join(dir, "ledger.jsonl"));
      const ledger = new CapitalLedger({}, { store });

      ledger.entriesFor({ staff: "ops-1", role: "reviewer", reason: "initial audit" }, "m1");

      const beforeReload = ledger.audit();
      expect(beforeReload).toHaveLength(1);
      expect(Number.isFinite(beforeReload[0]!.t)).toBe(true);

      const reloaded = new CapitalLedger({}, { store });
      expect(reloaded.audit()).toEqual(beforeReload);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a contextual store error instead of TypeError when a JSONL line is null or non-object", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-"));
    try {
      const file = join(dir, "corrupt.jsonl");
      writeFileSync(file, "null\n", "utf8");
      const store = new JsonlCapitalStore(file);

      expect(() => store.load()).toThrow(/capital store .*: line 1 is neither an event nor a read/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
