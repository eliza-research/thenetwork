import { describe, expect, test } from "vitest";
import { composeThreadText } from "../src/compose.ts";
const item = (id: string, summary: string) => ({
  id, personId: "per_1", app: "friends", eventType: "plan", subjectId: "sub_1",
  dedupeKey: id, urgency: "requested" as const, summary, createdAt: 1_760_000_000_000,
});
describe("compose thread text duplicates", () => {
  test("a repeated item prints once", () => {
    expect(composeThreadText([item("inb_1", "Dinner"), item("inb_1", "Dinner"), item("inb_2", "Walk")])).toBe("Dinner\nWalk");
  });
});
