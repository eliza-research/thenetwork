import { describe, expect, test } from "vitest";
import { CodeInput } from "../src/components/CodeInput.tsx";

describe("ui-codeinput-maxlength-invalid", () => {
  test("ui-codeinput-maxlength-invalid", () => {
    { expect(JSON.stringify(CodeInput({ maxLength: 0 }))).toContain("\"maxLength\":8"); expect(JSON.stringify(CodeInput({ maxLength: Number.NaN }))).toContain("\"maxLength\":8"); }
    { expect(JSON.stringify(CodeInput({ maxLength: 6.9 }))).toContain("\"maxLength\":6"); }
  });
});
