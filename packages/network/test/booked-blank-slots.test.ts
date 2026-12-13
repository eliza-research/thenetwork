import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("booked copy blank slots", () => {
  it("blank names/reason are dropped instead of printed empty", () => {
    expect(copy.booked(["  "], "  ", "Blue Bottle", "tomorrow")).toBe(
      "You're in, tomorrow at Blue Bottle. Reply if your plans change.",
    );
    expect(copy.booked([" Sam ", ""], "You both like jazz", "Blue Bottle", "tomorrow")).toContain("meet Sam, tomorrow");
    expect(copy.planBooked("  ", [" ", "Sam"], "Blue Bottle", "tomorrow")).toContain("You're in: a plan, tomorrow at Blue Bottle, with Sam.");
    expect(copy.planBooked("trivia", [" "], "Blue Bottle", "tomorrow")).toContain("at Blue Bottle. Everyone pays");
  });
  it("normal inputs are unchanged", () => {
    expect(copy.booked(["Sam"], "You both like jazz", "Blue Bottle", "tomorrow")).toBe(
      "You're both in: meet Sam, tomorrow at Blue Bottle. You both like jazz. Reply if your plans change.",
    );
    expect(copy.planBooked("trivia", ["Sam", "Jo"], "Blue Bottle", "tomorrow")).toContain("with Sam, Jo.");
  });
});
