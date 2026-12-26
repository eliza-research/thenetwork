import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";

describe("classify cancellation forms", () => {
  test("can't attend, won't be able to come and have to miss tonight cancel like can't make it", () => {
    expect(classify("can't make it tonight").kind).toBe("cancel");
    expect(classify("sorry, i can't attend tonight").kind).toBe("cancel");
    expect(classify("i won't be able to come").kind).toBe("cancel");
    expect(classify("i have to miss tonight").kind).toBe("cancel");
  });

  test("attending and missing something else do not cancel", () => {
    expect(classify("i can attend tonight").kind).not.toBe("cancel");
    expect(classify("i have to miss work tomorrow").kind).not.toBe("cancel");
  });
});

test.each([
  "She can't attend tonight", "My friend can't attend tonight", "He won't be able to come",
  "I have to miss this lecture", "I have to miss tonight’s show but I'll still be there",
  "What if I can't attend tonight?", "I can't attend the lecture",
])("another person, event or question does not cancel this booking: %s", text => {
  expect(classify(text).kind).not.toBe("cancel");
});

test("a direct cancellation may name the plan", () => {
  expect(classify("Sorry, I won’t be able to make it tonight.").kind).toBe("cancel");
  expect(classify("I need to miss the dinner").kind).toBe("cancel");
});
