import { describe, expect, test } from "vitest";
import { slopProbeText } from "../src/packs/dating/copy.ts";

describe("eng-slop-probe-blank-parts", () => {
  test("eng-slop-probe-blank-parts", () => {
    const text = slopProbeText({ when: "Saturday" }, " ... ", " ", "."); expect(text).toContain("coffee, Saturday"); expect(text).not.toContain("They're ."); expect(text).not.toContain("into .");
    expect(slopProbeText({ when: "Saturday" }, "a walk", "jazz", "kind")).toContain("a walk, Saturday");
  });
});
