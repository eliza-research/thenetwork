import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("extract-area-blank", () => {
  test("extract-area-blank", () => {
    expect(validateUnderstood({ area: "  " }).area).toBeUndefined();
    expect(() => validateUnderstood({ area: "Nowhereville" })).toThrow("bad_area");
  });
});
