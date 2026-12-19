import { describe, expect, it } from "vitest";
import { extractRedLineTags } from "../src/classify.ts";

describe("extractRedLineTags celery allergy", () => {
  it("reads a celery allergy as a severe allergen, like sesame", () => {
    expect(extractRedLineTags("I have a celery allergy")).toContain("severe_allergen");
    expect(extractRedLineTags("I'm allergic to celery")).toContain("severe_allergen");
    expect(extractRedLineTags("I have a sesame allergy")).toContain("severe_allergen");
  });
  it("does not read a negated or liked celery as an allergy", () => {
    expect(extractRedLineTags("I'm not allergic to celery")).toEqual([]);
    expect(extractRedLineTags("I like celery")).toEqual([]);
  });
});
