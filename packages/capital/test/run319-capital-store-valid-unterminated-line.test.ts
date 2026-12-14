import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";

describe("capital-store-valid-unterminated-line", () => {
  test("capital-store-valid-unterminated-line", () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs"); const { tmpdir } = await import("node:os"); const { join } = await import("node:path");
    const path = join(mkdtempSync(join(tmpdir(), "cap-")), "log.jsonl");
    writeFileSync(path, JSON.stringify({ event: { id: "e1", t: 1, type: "help_asked", member: "m1" } }));
    expect(new JsonlCapitalStore(path).load().events).toHaveLength(1);
  });
});
