import { describe, expect, test } from "vitest";
import { formatPreArrivalBrief } from "../src/copy.ts";

describe("formatPreArrivalBrief blank opts", () => {
  test("real opts print as before", () => {
    const out = formatPreArrivalBrief("Thursday 7pm", "Blue Bottle", { partner: "Maya", address: "1 Main St", landmark: "the door" });
    expect(out).toContain("with Maya at Blue Bottle (1 Main St)");
    expect(out).toContain("Easy spot to meet: the door.");
  });
  test("whitespace-only opts are omitted", () => {
    const out = formatPreArrivalBrief("Thursday 7pm", "Blue Bottle", { partner: "   ", address: "  ", landmark: " " });
    expect(out).toContain("Heads up for Thursday 7pm at Blue Bottle.");
    expect(out).not.toContain("()");
    expect(out).not.toContain("Easy spot to meet: .");
  });
});
