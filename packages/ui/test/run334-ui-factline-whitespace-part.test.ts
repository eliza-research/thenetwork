import { describe, expect, test } from "vitest";
import { FactLine } from "../src/components/console/FactLine.tsx";

describe("ui-factline-whitespace-part", () => {
  test("ui-factline-whitespace-part", () => {
    expect(FactLine({ parts: ["   ", null, false] })).toBeNull();
    expect(FactLine({ parts: ["  ", "NYC"] })).not.toBeNull();
  });
});
