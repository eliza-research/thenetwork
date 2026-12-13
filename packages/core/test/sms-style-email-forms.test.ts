import { describe, expect, it } from "vitest";
import { styleViolations } from "../src/smsCopy.ts";

describe("styleViolations email forms", () => {
  it("flags a dotless and an at/dot-spelled email as contact_details", () => {
    expect(styleViolations("Reach me at maya@gmail anytime")).toContain("contact_details");
    expect(styleViolations("Reach me at maya at gmail dot com")).toContain("contact_details");
    expect(styleViolations("Reach me at maya@gmail.com")).toContain("contact_details");
  });
  it("controls: a handle and ordinary copy stay clean", () => {
    expect(styleViolations("Ask @maya about it")).not.toContain("contact_details");
    expect(styleViolations("Meet at the cafe dot the map later")).not.toContain("contact_details");
    expect(styleViolations("See you Thursday at Blue Bottle")).toEqual([]);
  });
});
