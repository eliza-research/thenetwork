import { describe, expect, it } from "vitest";
import { extractRedLineTags, redLineAdditionStated } from "../src/classify.ts";

describe("compound red-line negation", () => {
  it("does not store the second item of a refused dietary list", () => {
    expect(extractRedLineTags("I'm not vegan or vegetarian")).toEqual([]);
    expect(extractRedLineTags("I don't keep halal or kosher")).toEqual([]);
    expect(extractRedLineTags("I'm not halal, kosher or vegan")).toEqual([]);
    expect(redLineAdditionStated("I'm not vegan or vegetarian")).toBe(false);
  });

  it("keeps affirmed red lines next to a refused list", () => {
    expect(extractRedLineTags("I'm vegan and vegetarian")).toEqual(expect.arrayContaining(["vegan", "vegetarian"]));
    expect(extractRedLineTags("not vegan, but vegetarian")).toContain("vegetarian");
    expect(extractRedLineTags("I'm not vegan or vegetarian, but I keep halal")).toEqual(["halal"]);
  });
});
