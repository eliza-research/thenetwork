import { describe, expect, test } from "vitest";
import { stepFrameLabelOf } from "../src/components/StepFrame.tsx";

describe("ui-stepframe-padded-aria-label", () => {
  test("ui-stepframe-padded-aria-label", () => {
    expect(stepFrameLabelOf("  Join step  ")).toBe("Join step");
    expect(stepFrameLabelOf("   ")).toBeUndefined(); expect(stepFrameLabelOf(undefined)).toBeUndefined(); expect(stepFrameLabelOf("Join step")).toBe("Join step");
  });
});
