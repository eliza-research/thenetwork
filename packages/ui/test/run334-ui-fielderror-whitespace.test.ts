import { describe, expect, test } from "vitest";
import { FieldError } from "../src/components/FieldError.tsx";

describe("ui-fielderror-whitespace", () => {
  test("ui-fielderror-whitespace", () => {
    expect(FieldError({ children: "   " })).toBeNull();
    expect(FieldError({ children: "Required" })).not.toBeNull();
  });
});
