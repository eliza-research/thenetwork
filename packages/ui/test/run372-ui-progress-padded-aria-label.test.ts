import { describe, expect, test } from "vitest";
import { progressLabelOf } from "../src/components/Progress.tsx";

describe("ui-progress-padded-aria-label", () => {
  test("ui-progress-padded-aria-label", () => {
    expect(progressLabelOf("  Uploading  ")).toBe("Uploading");
    expect(progressLabelOf("Uploading")).toBe("Uploading"); expect(progressLabelOf("   ")).toBe("Progress"); expect(progressLabelOf(undefined)).toBe("Progress");
  });
});
