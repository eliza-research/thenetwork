import { describe, expect, test } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";
describe("'quit drinking' and 'stopped drinking' read as non-drinker red lines", () => {
  test("quit/stopped drinking reads as non-drinker", () => {
    expect(extractRedLineTags("i quit drinking")).toContain("non_drinker");
    expect(extractRedLineTags("i stopped drinking last year")).toContain("non_drinker");
    expect(extractRedLineTags("i don't drink")).toContain("non_drinker");
  });
});
