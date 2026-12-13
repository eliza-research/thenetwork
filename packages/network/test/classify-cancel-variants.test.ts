import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify cancellation variants", () => {
  test("plain cancellation phrasings read as cancel", () => {
    expect(classify("I won't be able to make it Friday").kind).toBe("cancel");
    expect(classify("I have to drop out of Friday").kind).toBe("cancel");
    expect(classify("I need to back out of Friday").kind).toBe("cancel");
    expect(classify("I can't attend Friday").kind).toBe("cancel");
    expect(classify("I can't make it Friday").kind).toBe("cancel");
  });
});
