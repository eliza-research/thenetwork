import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("extractRedLineTags stairs", () => {
  test("stated stair limits read as wheelchair red lines", () => {
    expect(extractRedLineTags("I can't do stairs")).toContain("wheelchair");
    expect(extractRedLineTags("stairs are a problem for me")).toContain("wheelchair");
    expect(extractRedLineTags("no stairs please")).toContain("wheelchair");
    expect(extractRedLineTags("stairs are fine for me")).not.toContain("wheelchair");
  });
});
