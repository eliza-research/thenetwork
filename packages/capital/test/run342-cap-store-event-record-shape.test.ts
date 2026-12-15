import { describe, expect, test } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlCapitalStore } from "../src/store.ts";

describe("cap-store-event-record-shape", () => {
  test("cap-store-event-record-shape", () => {
    const dir = mkdtempSync(join(tmpdir(), "cap-store-"));
    const path = join(dir, "log.jsonl");
    writeFileSync(path, JSON.stringify({ event: { id: "e1" } }) + "\n");
    expect(() => new JsonlCapitalStore(path).load()).toThrow("neither an event nor a read");
    writeFileSync(path, JSON.stringify({ event: { id: "e1", type: "member_activated", member: "m1", t: 1 } }) + "\n");
    expect(new JsonlCapitalStore(path).load().events).toHaveLength(1);
    writeFileSync(path, JSON.stringify({ event: { id: "e1", type: "member_activated", t: 1 } }) + "\n");
    expect(() => new JsonlCapitalStore(path).load()).toThrow("neither an event nor a read");
    writeFileSync(path, JSON.stringify({ event: { id: "e1", type: "bogus", member: "m1", t: 1 } }) + "\n");
    expect(() => new JsonlCapitalStore(path).load()).toThrow("neither an event nor a read");
  });
});
