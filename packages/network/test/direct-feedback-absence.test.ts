import { describe, expect, it } from "vitest";
import { directFeedbackAbsence } from "../src/reports.ts";

describe("direct feedback absence", () => {
  it("reads bare bailed and bailed out as a counterpart no-show", () => {
    expect(directFeedbackAbsence("He bailed.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("He bailed out.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("He bailed out on me.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("Sam bailed.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("They bailed.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("My date bailed out.", ["Sam"])).toBe(true);
  });

  it("keeps bailed on me/us and flaked forms as they were", () => {
    expect(directFeedbackAbsence("He bailed on me.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("She bailed on us.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("He flaked.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("He flaked out on us.", ["Sam"])).toBe(true);
    expect(directFeedbackAbsence("Nobody came.", ["Sam"])).toBe(true);
  });

  it("does not read bailed on someone else or a non-counterpart as an absence", () => {
    expect(directFeedbackAbsence("He bailed on the meeting.", ["Sam"])).toBe(false);
    expect(directFeedbackAbsence("He bailed out on the meeting.", ["Sam"])).toBe(false);
    expect(directFeedbackAbsence("He bailed on him.", ["Sam"])).toBe(false);
    expect(directFeedbackAbsence("He bailed on us all night.", ["Sam"])).toBe(false);
    expect(directFeedbackAbsence("I bailed.", ["Sam"])).toBe(false);
    expect(directFeedbackAbsence("Cy bailed.", ["Sam"])).toBe(false);
  });
});
