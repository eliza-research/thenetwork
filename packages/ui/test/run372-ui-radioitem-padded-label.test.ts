import { describe, expect, test } from "vitest";
import { radioOptionLabelOf } from "../src/components/RadioGroup.tsx";

describe("ui-radioitem-padded-label", () => {
  test("ui-radioitem-padded-label", () => {
    expect(radioOptionLabelOf("  Saturday  ")).toBe("Saturday");
    expect(radioOptionLabelOf("Saturday")).toBe("Saturday"); expect(radioOptionLabelOf("Sunday")).toBe("Sunday");
  });
});
