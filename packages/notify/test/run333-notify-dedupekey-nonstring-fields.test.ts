import { describe, expect, test } from "vitest";
import { dedupeKey } from "../src/store.ts";

describe("notify-dedupekey-nonstring-fields", () => {
  test("notify-dedupekey-nonstring-fields", () => {
    expect(() => dedupeKey({ personId: null, app: "friends", eventType: "intro", subjectId: "s1" } as never)).toThrow(/strings/); expect(() => dedupeKey({ personId: "p1", app: "friends", eventType: "intro", subjectId: 42 } as never)).toThrow(/strings/);
    expect(dedupeKey({ personId: "p1", app: "friends", eventType: "intro", subjectId: "s1" })).toBe("p1|friends|intro|s1");
  });
});
