import { describe, expect, test } from "vitest";
import { selectItemLabelOf } from "../src/components/Select.tsx";

describe("ui-selectitem-padded-label", () => {
  test("ui-selectitem-padded-label", () => {
    expect(selectItemLabelOf("  Saturday  ")).toBe("Saturday");
    expect(selectItemLabelOf("Saturday")).toBe("Saturday"); expect(selectItemLabelOf("Sunday")).toBe("Sunday");
  });
});
