import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { JsonlCapitalStore, MemoryCapitalStore } from "../src/store.ts";
describe("capital store load shape", () => {
  test("non-object payloads refuse on load", () => {
    const path = join(mkdtempSync(join(tmpdir(), "capital-blank-")), "log.jsonl");
    writeFileSync(path, '{"read":{"t":1,"staff":"ops","role":"reviewer","reason":"audit","member":"m1"}}\n\n  \n{"event":{"id":"e1"}}\n');
    const loaded = new JsonlCapitalStore(path).load();
    expect(loaded.reads).toHaveLength(1);
    expect(loaded.events).toHaveLength(1);
    writeFileSync(path, '{"event":"x"}\n');
    expect(() => new JsonlCapitalStore(path).load()).toThrow(/neither an event nor a read/);
    const memory = new MemoryCapitalStore();
    const read = { t: 1, staff: "ops", role: "reviewer", reason: "audit", member: "m1" } as never;
    memory.appendRead(read);
    (read as { reason: string }).reason = "mutated";
    expect(memory.load().reads[0]?.reason).toBe("audit");
  });
});
