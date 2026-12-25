import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bareYesNoAnswer fullwidth forms", () => {
  test("fullwidth letters and punctuation read as the same answer", () => {
    expect(bareYesNoAnswer("ｙｅｓ！")).toBe("yes");
    expect(bareYesNoAnswer("ｎｏ")).toBe("no");
    expect(bareYesNoAnswer("ｎｏ　ｔｈａｎｋｓ")).toBe("no");
    expect(bareYesNoAnswer("ｙes please")).toBe("yes");
  });

  test("plain answers and non-answers keep their reading", () => {
    expect(bareYesNoAnswer("Yes please")).toBe("yes");
    expect(bareYesNoAnswer("no thanks")).toBe("no");
    expect(bareYesNoAnswer("maybe tomorrow")).toBeUndefined();
    expect(bareYesNoAnswer("yes no")).toBeUndefined();
  });
});
