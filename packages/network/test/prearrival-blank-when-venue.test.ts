import { describe, expect, it } from "vitest";
import { formatPreArrivalBrief } from "../src/copy.ts";

describe("formatPreArrivalBrief blank when/venue", () => {
  it("falls back instead of printing empty slots", () => {
    const text = formatPreArrivalBrief(" ", "  ");
    expect(text).toContain("soon");
    expect(text).toContain("a public spot");
    expect(text).not.toContain("for  at .");
  });
  it("controls: real when/venue print as before", () => {
    expect(formatPreArrivalBrief("Thursday 7pm", "Blue Bottle")).toContain("Thursday 7pm at Blue Bottle");
  });
});
