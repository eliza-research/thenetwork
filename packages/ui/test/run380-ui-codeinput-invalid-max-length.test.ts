import { describe, expect, test } from "vitest";
import { codeMaxLengthOf } from "../src/components/CodeInput.tsx";

describe("ui-codeinput-invalid-max-length", () => {
  test("ui-codeinput-invalid-max-length", () => {
    expect(codeMaxLengthOf(0)).toBe(8); expect(codeMaxLengthOf(-1)).toBe(8); expect(codeMaxLengthOf(Number.NaN)).toBe(8); expect(codeMaxLengthOf(6.9)).toBe(6);
    expect(codeMaxLengthOf(8)).toBe(8); expect(codeMaxLengthOf(10)).toBe(10);
  });
});
