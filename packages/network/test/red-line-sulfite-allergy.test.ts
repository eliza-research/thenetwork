import { describe, expect, it } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("extractRedLineTags sulfite allergy", () => {
  it("reads a sulfite allergy as a severe allergen, like sesame", () => {
    expect(extractRedLineTags("I have a sulfite allergy")).toEqual(["severe_allergen"]);
    expect(extractRedLineTags("I'm allergic to sulfites")).toEqual(["severe_allergen"]);
    expect(extractRedLineTags("I have a sesame allergy")).toEqual(["severe_allergen"]);
  });
  it("keeps a negated or liked form unread", () => {
    expect(extractRedLineTags("I'm not allergic to sulfites")).toEqual([]);
    expect(extractRedLineTags("I like wine")).toEqual([]);
  });
});
