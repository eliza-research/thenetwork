import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("cap-store-bom-line", () => {
  test("cap-store-bom-line", () => {
    const dir = mkdtempSync(join(tmpdir(), "cap-store-"));
    const path = join(dir, "log.jsonl");
    writeFileSync(path, "\uFEFF" + JSON.stringify({ event: { id: "e1", t: 1000, type: "member_activated", member: "a" } }) + "\n");
    expect(new JsonlCapitalStore(path).load().events).toHaveLength(1);
  });
});
