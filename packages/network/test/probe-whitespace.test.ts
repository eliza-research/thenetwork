import { describe, expect, it } from "vitest";
import { copy } from "../src/copy.ts";

describe("probe copy whitespace slots", () => {
  it("blank detail/why/area fall back instead of printing empty slots", () => {
    const text = copy.probe("social", "  ", "tomorrow", "  ", "  ");
    expect(text).toContain("meeting someone new for a coffee or a walk tomorrow nearby?");
    expect(text).not.toContain("near  ");
    expect(text).not.toContain("(  )");
  });
  it("blank times read as no time options, not 'I could do   .'", () => {
    expect(copy.probe("social", "coffee", "tomorrow", undefined, undefined, "  ")).toContain("Yes or no is all I need");
    expect(copy.plansBuddyProbe("  ", "tomorrow", " ")).toContain("someone nearby is also looking for plans tomorrow. Would you be up for going to the spot together?");
  });
  it("normal inputs are unchanged", () => {
    expect(copy.probe("social", "coffee", "tomorrow", "SoHo", "likes jazz")).toBe(
      "Quick check, no names yet: would you be up for coffee tomorrow near SoHo (likes jazz)? Yes or no is all I need, and no is completely fine.",
    );
  });
});
