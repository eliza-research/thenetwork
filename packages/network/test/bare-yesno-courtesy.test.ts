import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bareYesNoAnswer courtesy length", () => {
  test("a courteous whole reply still reads as its answer", () => {
    expect(bareYesNoAnswer("no thank you please")).toBe("no");
    expect(bareYesNoAnswer("yes thank you so much")).toBe("yes");
    expect(bareYesNoAnswer("yes please")).toBe("yes");
    expect(bareYesNoAnswer("yes but only on Friday")).toBeUndefined();
  });
});
