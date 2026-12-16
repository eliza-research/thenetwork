import { describe, expect, test } from "vitest";
import { profileErrorOf } from "../src/components/ProfileStep.tsx";

describe("ui-profilestep-padded-error", () => {
  test("ui-profilestep-padded-error", () => {
    expect(profileErrorOf("  That profile did not save  ")).toBe("That profile did not save");
    expect(profileErrorOf("   ")).toBeUndefined(); expect(profileErrorOf(undefined)).toBeUndefined(); expect(profileErrorOf("That profile did not save")).toBe("That profile did not save");
  });
});
