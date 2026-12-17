import { describe, expect, test } from "vitest";
import { revealMinutesLeftOf, revealReasonOf } from "../src/components/console/RevealControl.tsx";

describe("ui-revealcontrol-invalid-minutes-left", () => {
  test("ui-revealcontrol-invalid-minutes-left", () => {
    expect(revealMinutesLeftOf(Number.NaN)).toBe("expired"); expect(revealMinutesLeftOf(2.2)).toBe("3m left"); expect(revealReasonOf("  safety check  ")).toBe("Revealed: safety check");
    expect(revealMinutesLeftOf(undefined)).toBe(""); expect(revealMinutesLeftOf(0)).toBe("expired"); expect(revealReasonOf("   ")).toBeUndefined();
  });
});
