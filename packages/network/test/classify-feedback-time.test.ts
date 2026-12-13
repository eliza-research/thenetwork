import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify had-a-great-time feedback", () => {
  test("had-a-time feedback reads as feedback_like", () => {
    expect(classify("had a great time yesterday").kind).toBe("feedback_like");
    expect(classify("had a wonderful time yesterday").kind).toBe("feedback_like");
    expect(classify("it was great").kind).toBe("feedback_like");
    expect(classify("had a terrible time yesterday").kind).not.toBe("feedback_like");
  });
});
