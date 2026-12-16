import { describe, expect, test } from "vitest";
import { buttonLabelOf } from "../src/components/Button.tsx";

describe("ui-button-padded-label", () => {
  test("ui-button-padded-label", () => {
    expect(buttonLabelOf("  Join  ")).toBe("Join");
    expect(buttonLabelOf("Join")).toBe("Join"); expect(buttonLabelOf("Leave")).toBe("Leave");
  });
});
