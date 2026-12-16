import { describe, expect, test } from "vitest";
import { signInNoteOf, signInTextOf } from "../src/components/StepSignInView.tsx";

describe("ui-stepsignin-padded-title-lead-note", () => {
  test("ui-stepsignin-padded-title-lead-note", () => {
    expect(signInTextOf("  Confirm your number  ")).toBe("Confirm your number"); expect(signInNoteOf("  Email us for help  ")).toBe("Email us for help");
    expect(signInNoteOf("   ")).toBeUndefined(); expect(signInTextOf("Confirm your number")).toBe("Confirm your number");
  });
});
