import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("'zabiha' reads as a halal red line", () => {
  test("zabiha reads as halal", () => {
    expect(extractRedLineTags("i eat zabiha only")).toContain("halal");
    expect(extractRedLineTags("i keep halal")).toContain("halal");
  });
});
