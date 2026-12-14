import { describe, expect, it } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

const entry = (id: string, label: string) => ({
  id, member: "m1", t: 1, category: "organizing", sign: 1, amount: 1,
  provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], label },
}) as never;

describe("whatYouBuilt organizing labels", () => {
  it("counts the same label once however it is spaced or capitalised", () => {
    const text = whatYouBuilt([entry("1", "Dinner  Party"), entry("2", " dinner party "), entry("3", "DINNER\tPARTY")]);
    expect(text).toContain("3 dinner partys");
    expect(text).not.toContain("a Dinner");
  });
});
