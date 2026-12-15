import { describe, expect, test } from "vitest";
import { composeText } from "../src/compose.ts";

describe("notify-compose-deeplink-unknown-assistant", () => {
  test("notify-compose-deeplink-unknown-assistant", () => {
    { const items = [{ ...{ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, id: "inb_1", dedupeKey: "k", createdAt: 1000 }]; expect(() => composeText(items as never, { mode: "deeplink", assistant: "bogus", reason: "x" } as never, "T-7F3K9Q")).toThrow(/real assistant/); }
    { const items2 = [{ ...{ personId: "p1", app: "ntwrk", eventType: "update", subjectId: "s1", urgency: "normal" as const, summary: "hi" }, id: "inb_1", dedupeKey: "k", createdAt: 1000 }]; expect(composeText(items2 as never, { mode: "thread", reason: "x" })).toContain("hi"); }
  });
});
