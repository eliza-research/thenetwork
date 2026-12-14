import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlCapitalStore } from "../src/store.ts";

describe("cap-store-jsonl-bom", () => {
  test("cap-store-jsonl-bom", () => {
    const path = join(mkdtempSync(join(tmpdir(), "cap-")), "log.jsonl");
    writeFileSync(path, "\uFEFF" + JSON.stringify({ event: { id: "e1", t: 0, type: "help_asked", member: "m1" } }) + "\n");
    expect(new JsonlCapitalStore(path).load().events).toHaveLength(1);
    expect(new JsonlCapitalStore(path).load().events[0]?.id).toBe("e1");
  });
});
