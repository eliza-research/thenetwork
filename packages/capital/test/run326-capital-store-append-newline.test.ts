import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path"; import { JsonlCapitalStore } from "../src/store.ts";

describe("capital-store-append-newline", () => {
  test("capital-store-append-newline", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-")); const file = join(dir, "log.jsonl"); writeFileSync(file, JSON.stringify({ event: { id: "e1" } }), "utf8"); const store = new JsonlCapitalStore(file); store.appendEvent({ id: "e2" } as never); expect(store.load().events.map(e => (e as { id: string }).id)).toEqual(["e1", "e2"]);
    const dir2 = mkdtempSync(join(tmpdir(), "capital-store-")); const file2 = join(dir2, "log.jsonl"); const store2 = new JsonlCapitalStore(file2); store2.appendEvent({ id: "e1" } as never); store2.appendEvent({ id: "e2" } as never); expect(store2.load().events).toHaveLength(2);
  });
});
