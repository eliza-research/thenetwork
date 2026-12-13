import { describe, expect, it } from "vitest";
import { formatSilentPartnerVenueSwap } from "../src/copy.ts";

describe("formatSilentPartnerVenueSwap blank slots", () => {
  it("falls back instead of printing empty slots", () => {
    const text = formatSilentPartnerVenueSwap(" ", "  ");
    expect(text).toContain("soon");
    expect(text).toContain("a public spot");
    expect(text).not.toContain("for :");
  });
  it("controls: real when/venue print as before", () => {
    expect(formatSilentPartnerVenueSwap("Thursday 7pm", "Blue Bottle")).toContain("Thursday 7pm: let's do Blue Bottle");
  });
});
