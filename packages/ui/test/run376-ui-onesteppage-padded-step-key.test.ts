import { describe, expect, test } from "vitest";
import { stepKeyOf } from "../src/components/OneStepPage.tsx";

describe("ui-onesteppage-padded-step-key", () => {
  test("ui-onesteppage-padded-step-key", () => {
    expect(stepKeyOf("  phone  ")).toBe("phone");
    expect(stepKeyOf("phone")).toBe("phone"); expect(stepKeyOf("code")).toBe("code");
  });
});
