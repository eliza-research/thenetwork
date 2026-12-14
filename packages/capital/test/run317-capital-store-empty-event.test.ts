import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";

describe("capital-store-empty-event", () => {
  test("capital-store-empty-event", () => {
    import { mkdtempSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    const p = join(mkdtempSync(join(tmpdir(), "cap-")), "s.jsonl");
    writeFileSync(p, JSON.stringify({ event: {} }) + "\n");
    expect(() => new JsonlCapitalStore(p).load()).toThrow("neither an event nor a read");
  });
});
