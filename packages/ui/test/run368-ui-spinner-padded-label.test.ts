import { describe, expect, test } from "vitest";
import { spinnerLabelOf } from "../src/components/Spinner.tsx";

describe("ui-spinner-padded-label", () => {
  test("ui-spinner-padded-label", () => {
    expect(spinnerLabelOf("  Loading lanes  ")).toBe("Loading lanes");
    expect(spinnerLabelOf("Loading")).toBe("Loading"); expect(spinnerLabelOf("   ")).toBe("Loading"); expect(spinnerLabelOf(undefined)).toBe("Loading");
  });
});
