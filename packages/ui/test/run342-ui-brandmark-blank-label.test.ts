import { describe, expect, test } from "vitest";
import { BrandMark } from "../src/components/BrandMark.tsx";

describe("ui-brandmark-blank-label", () => {
  test("ui-brandmark-blank-label", () => {
    { const out = JSON.stringify(BrandMark({ logo: "HeartMark", "aria-label": "   " })); expect(out).toContain("\"aria-hidden\":true"); expect(out).not.toContain("\"role\":\"img\""); }
    { expect(JSON.stringify(BrandMark({ logo: "HeartMark", "aria-label": " Slop " }))).toContain("\"aria-label\":\"Slop\""); }
  });
});
