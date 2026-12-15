import { describe, expect, test } from "vitest";
import { whatYouBuilt } from "../src/view.ts";

describe("cap-view-quiz-plural", () => {
  test("cap-view-quiz-plural", () => {
    const entry = (id: string, label: string) => ({ id, member: "a", t: 1, category: "organizing", sign: 1, amount: 4, base: 4, multiplier: 1, provenance: { eventId: id, eventType: "organized", counterparts: [], confirmedBy: [], outcome: "organized", label } }) as never;
    expect(whatYouBuilt([entry("e1", "quiz"), entry("e2", "quiz")])).toContain("2 quizzes");
    expect(whatYouBuilt([entry("e3", "dinner"), entry("e4", "dinner")])).toContain("2 dinners");
  });
});
