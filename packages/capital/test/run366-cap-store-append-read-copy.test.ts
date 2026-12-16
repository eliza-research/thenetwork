import { describe, expect, test } from "vitest";
import { MemoryCapitalStore } from "../src/store.ts";

describe("cap-store-append-read-copy", () => {
  test("cap-store-append-read-copy", () => {
    const store = new MemoryCapitalStore();
    const read = { t: 1, staff: "s1", role: "admin", reason: "check", member: "a", detail: { note: "original" } };
    store.appendRead(read as never);
    read.detail.note = "rewritten";
    const loaded = store.load() as { reads: { detail: { note: string } }[] };
    expect(loaded.reads[0]!.detail.note).toBe("original");
  });
});
