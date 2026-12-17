import { describe, expect, test } from "vitest";
import { flowNoticeLabelOf } from "../src/components/FlowNotice.tsx";

describe("ui-flownotice-padded-aria-label", () => {
  test("ui-flownotice-padded-aria-label", () => {
    expect(flowNoticeLabelOf("  Sign-in notice  ")).toBe("Sign-in notice");
    expect(flowNoticeLabelOf("   ")).toBeUndefined(); expect(flowNoticeLabelOf(undefined)).toBeUndefined(); expect(flowNoticeLabelOf("Sign-in notice")).toBe("Sign-in notice");
  });
});
