import { describe, expect, test } from "vitest";
import { dialogTitleOf } from "../src/components/Dialog.tsx";

describe("ui-dialogtitle-padded-text", () => {
  test("ui-dialogtitle-padded-text", () => {
    expect(dialogTitleOf("  Members  ")).toBe("Members");
    expect(dialogTitleOf("Members")).toBe("Members"); expect(dialogTitleOf("Cases")).toBe("Cases");
  });
});
