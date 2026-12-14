import { describe, expect, test } from "vitest";
import { hashSubjectId } from "../src/age-assurance.ts";

describe("platform-hashsubject-blank", () => {
  test("platform-hashsubject-blank", () => {
    expect(() => hashSubjectId("   ")).toThrow(/blank/);
    expect(hashSubjectId(" subject-1 ")).toBe(hashSubjectId("subject-1"));
  });
});
