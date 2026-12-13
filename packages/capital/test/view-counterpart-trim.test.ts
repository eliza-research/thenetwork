import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";
const entry = (id: string, category: string, provenance: Record<string, unknown>) => ({
  id, member: "m0", t: 0, category, sign: 1, amount: 1, base: 1, multiplier: 1,
  provenance: { eventId: id, eventType: category === "attendance" ? "plan_attended" : "help_given", counterparts: [], confirmedBy: [], outcome: "x", ...provenance },
}) as never;
describe("whatYouBuilt counterpart/plan trimming", () => {
  test("padded and blank ids do not inflate the counts", () => {
    const text = whatYouBuilt([
      entry("e1", "help", { counterparts: [" m1 ", ""] }),
      entry("e2", "help", { counterparts: ["m1"] }),
      entry("e3", "attendance", { planId: " plan1 " }),
      entry("e4", "attendance", { planId: "plan1" }),
      entry("e5", "attendance", {}),
    ]);
    expect(text).toContain("helped a member");
    expect(text).toContain("showed up to a plan");
    expect(text).not.toContain("2 members");
    expect(text).not.toContain("2 plans");
  });
});
