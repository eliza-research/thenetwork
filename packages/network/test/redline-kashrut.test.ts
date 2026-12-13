import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("'keep kashrut' reads as a kosher red line", () => {
  test("kashrut reads as kosher", () => {
    expect(extractRedLineTags("i keep kashrut")).toContain("kosher");
    expect(extractRedLineTags("i am shomer kashrut")).toContain("kosher");
    expect(extractRedLineTags("i keep kosher")).toContain("kosher");
  });
});
