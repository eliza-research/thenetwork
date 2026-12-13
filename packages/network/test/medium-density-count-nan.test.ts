import { describe, expect, test } from "vitest";
import { formatMediumDensityChoice } from "../src/copy.ts";

describe("formatMediumDensityChoice count sanitisation", () => {
  test("a broken count falls back to the default instead of printing verbatim", () => {
    expect(formatMediumDensityChoice("chess", "Friday", { networkCount: Number.NaN })).toContain("we have 3 vetted members");
    expect(formatMediumDensityChoice("chess", "Friday", { networkCount: -2 })).toContain("3-person hangout");
    expect(formatMediumDensityChoice("chess", "Friday", { networkCount: 2.5 })).toContain("we have 3 vetted members");
  });
  test("whitespace venue/platforms omit or fall back; real values print", () => {
    const blank = formatMediumDensityChoice("chess", "Friday", { venue: " ", platforms: " " });
    expect(blank).not.toContain("at ,");
    expect(blank).toContain("screened Luma/Meetup spots");
    const real = formatMediumDensityChoice("chess", "Friday", { venue: "Cafe", platforms: "Luma", networkCount: 4 });
    expect(real).toContain("at Cafe");
    expect(real).toContain("we have 4 vetted members");
  });
});
