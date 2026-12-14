import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlCapitalStore } from "../src/store.ts";

describe("cap-store-jsonl-duplicate-keys", () => {
  test("cap-store-jsonl-duplicate-keys", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-")); const path = join(dir, "log.jsonl");
    writeFileSync(path, JSON.stringify({ event: { id: "e1", t: 0, type: "member_joined", member: "m1", age: 30 } }) + "\n"); expect(new JsonlCapitalStore(path).load().events.length).toBe(1);
    writeFileSync(path, "{\"event\":{\"id\":\"e1\",\"t\":0,\"type\":\"member_joined\",\"member\":\"m1\",\"age\":30},\"event\":{\"id\":\"e2\",\"t\":0,\"type\":\"member_joined\",\"member\":\"m2\",\"age\":30}}\n"); expect(() => new JsonlCapitalStore(path).load()).toThrow(/duplicate/);
  });
});
