import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("'loud places overwhelm me' reads as a low-noise red line", () => {
  test("loud places overwhelm me reads as low-noise", () => {
    expect(extractRedLineTags("loud places overwhelm me")).toContain("low_noise");
    expect(extractRedLineTags("noise overwhelms me")).toContain("low_noise");
    expect(extractRedLineTags("somewhere quiet please")).toContain("low_noise");
  });
});
