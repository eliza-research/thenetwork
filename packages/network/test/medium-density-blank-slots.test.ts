import { describe, expect, it } from "vitest";
import { formatMediumDensityChoice } from "../src/copy.ts";

describe("formatMediumDensityChoice blank slots", () => {
  it("falls back instead of printing blank slots or a NaN count", () => {
    const text = formatMediumDensityChoice(" ", " ", { venue: " ", platforms: " ", networkCount: Number.NaN });
    expect(text).toContain("this meetup soon");
    expect(text).toContain("3 vetted members");
    expect(text).toContain("screened Luma/Meetup spots");
    expect(text).not.toContain("NaN");
    expect(text).not.toContain("at ,");
  });
  it("clamps a negative or fractional count to a whole person count", () => {
    expect(formatMediumDensityChoice("chess", "Friday", { networkCount: -2 })).toContain("1 vetted members");
    expect(formatMediumDensityChoice("chess", "Friday", { networkCount: 2.9 })).toContain("2 vetted members");
  });
  it("controls: real values print as before", () => {
    expect(formatMediumDensityChoice("chess", "Friday", { venue: "Blue Bottle", platforms: "Meetup", networkCount: 4 }))
      .toContain("For chess Friday at Blue Bottle, we have 4 vetted members ready.");
  });
});
