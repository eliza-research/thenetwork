import { describe, expect, test } from "vitest";
import { FactLine, factPartOf } from "../src/components/console/FactLine.tsx";

describe("ui-factline-padded-part", () => {
  test("ui-factline-padded-part", () => {
    expect(factPartOf("  Open  ")).toBe("Open");
    expect(factPartOf("Open")).toBe("Open"); expect(factPartOf("12 merged")).toBe("12 merged");
    expect(factPartOf("   ")).toBe(""); expect(factPartOf(12)).toBe(12);
    expect(FactLine({ parts: ["   "] })).toBeNull();
    expect(FactLine({ parts: [null, false, ""] })).toBeNull();
    expect(FactLine({ parts: ["  Open  ", "  "] })?.props.children).toHaveLength(1);
    expect(FactLine({ parts: ["Open", 12] })?.props.children).toHaveLength(2);
  });
});
