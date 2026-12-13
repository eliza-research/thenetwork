import { describe, expect, it } from "vitest";
import { formatMediumDensityChoice, formatPartialGroupTwoPersonPivot } from "../src/copy.ts";

describe("pivot/choice copy whitespace", () => {
  it("blank activity/when/venue fall back instead of printing empty slots", () => {
    expect(formatPartialGroupTwoPersonPivot("  ", " ")).toContain("Up for a meetup one-on-one soon at a public spot?");
    expect(formatMediumDensityChoice(" ", "  ")).toContain("For this meetup soon, we have 3 vetted members ready.");
  });
  it("controls: real values are unchanged", () => {
    expect(formatPartialGroupTwoPersonPivot("Thursday", "Blue Bottle", { activity: "chess" }))
      .toContain("Up for chess one-on-one Thursday at Blue Bottle?");
    expect(formatMediumDensityChoice("chess", "Friday")).toContain("For chess Friday, we have 3 vetted members ready.");
  });
});
