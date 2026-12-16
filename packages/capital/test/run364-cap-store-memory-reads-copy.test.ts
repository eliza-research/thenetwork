import { describe, expect, test } from "vitest";
import { MemoryCapitalStore } from "../src/store.ts";

describe("cap-store-memory-reads-copy", () => {
  test("cap-store-memory-reads-copy", () => {
    const store = new MemoryCapitalStore();
    store.appendRead({ t: 1, staff: "s1", role: "admin", reason: "check", member: "a", detail: { note: "original" } } as never);
    const loaded = store.load() as { reads: { detail: { note: string } }[] };
    loaded.reads[0]!.detail.note = "rewritten";
    const again = store.load() as { reads: { detail: { note: string } }[] };
    expect(again.reads[0]!.detail.note).toBe("original");
  });
});
