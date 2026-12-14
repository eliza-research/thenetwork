import { describe, expect, test } from "vitest";
import { allergyRetracted } from "../src/classify.ts";

describe("allergyRetracted at all", () => {
  test("the at-all tail reads like the bare retraction", () => {
    expect(allergyRetracted("no allergies")).toBe(true);
    expect(allergyRetracted("no allergies at all")).toBe(true);
    expect(allergyRetracted("I have no allergies at all")).toBe(true);
    expect(allergyRetracted("no dietary restrictions at all")).toBe(true);
  });

  test("an exception, a question, or a third person stays unread", () => {
    expect(allergyRetracted("no allergies except peanuts")).toBe(false);
    expect(allergyRetracted("no allergies at all?")).toBe(false);
    expect(allergyRetracted("my brother has no allergies at all")).toBe(false);
  });
});
