import { describe, expect, test } from "vitest";
import { attendanceRefusal, classify } from "../src/classify.ts";

describe("unable to attend refusal", () => {
  test("an unable-to-attend refusal reads like a can't-attend refusal", () => {
    expect(attendanceRefusal("I can't attend")).toEqual({});
    expect(attendanceRefusal("I'm unable to attend")).toEqual({});
    expect(attendanceRefusal("I am unable to make it tonight")).toEqual({ day: "tonight" });
    expect(attendanceRefusal("unable to attend tomorrow")).toEqual({ day: "tomorrow" });
    expect(classify("I'm unable to attend").kind).toBe("cancel");
  });

  test("an able or third-person statement is not the sender's refusal", () => {
    expect(attendanceRefusal("I'm able to attend")).toBeUndefined();
    expect(attendanceRefusal("she is unable to attend")).toBeUndefined();
  });
});
