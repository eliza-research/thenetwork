import { describe, expect, it } from "vitest";
import { canonicalizeTagInput } from "../src/tags/canonicalize.ts";

describe("canonicalizeTagInput fitness/yoga aliases", () => {
  it("maps personal-trainer phrasings to fitness coaching", () => {
    for (const phrase of ["personal trainer", "personal trainers", "personal training", "fitness coach", "fitness trainer"]) {
      expect(canonicalizeTagInput(phrase)?.tagId).toBe("service_type:fitness_coaching");
      expect(canonicalizeTagInput(phrase, "service_type")?.tagId).toBe("service_type:fitness_coaching");
    }
  });
  it("maps yoga instructor/teacher/classes to yoga class", () => {
    for (const phrase of ["yoga instructor", "yoga teacher", "yoga classes"]) {
      expect(canonicalizeTagInput(phrase)?.tagId).toBe("class_type:yoga_class");
      expect(canonicalizeTagInput(phrase, "class_type")?.tagId).toBe("class_type:yoga_class");
    }
  });
  it("keeps bare yoga as the interest", () => {
    expect(canonicalizeTagInput("yoga")?.tagId).toBe("interest:yoga");
  });
});
