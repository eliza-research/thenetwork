import { describe, expect, test } from "vitest";
import { last4Of } from "../src/components/AuthCodeView.tsx";

describe("ui-authcode-padded-last4", () => {
  test("ui-authcode-padded-last4", () => {
    expect(last4Of("  0100  ")).toBe("0100");
    expect(last4Of("0100")).toBe("0100"); expect(last4Of("1234")).toBe("1234");
  });
});
