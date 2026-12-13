import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { JsonlCapitalStore } from "../src/store.ts";
describe("jsonl capital store append", () => {
  test("append after torn tail starts a new line and dual records refuse", () => {
    const dir = mkdtempSync(join(tmpdir(), "capital-store-"));
    const path = join(dir, "log.jsonl");
    writeFileSync(path, '{"event":{"id":"e1","t":0,"type":"member_activated","member":"m1"}}');
    const store = new JsonlCapitalStore(path);
    store.appendRead({ member: "m1", by: "staff", at: 1, reason: "check" } as never);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(() => JSON.parse(lines[1]!)).not.toThrow();
    writeFileSync(path, '{"event":{"id":"e1"},"read":{"member":"m1"}}\n');
    expect(() => store.load()).toThrow(/neither an event nor a read/);
  });
});
