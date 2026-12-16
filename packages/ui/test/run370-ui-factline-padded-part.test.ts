import { describe, expect, test } from "vitest";
import { factPartOf } from "../src/components/console/FactLine.tsx";

describe("ui-factline-padded-part", () => {
  test("ui-factline-padded-part", () => {
    expect(factPartOf("  Open  ")).toBe("Open");
    expect(factPartOf("Open")).toBe("Open"); expect(factPartOf("12 merged")).toBe("12 merged");
  });
});
