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
