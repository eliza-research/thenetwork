import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bareYesNoAnswer hell and hard forms", () => {
  test("reads a whole-reply hell/hard/big yes as yes", () => {
    expect(bareYesNoAnswer("Hell yes")).toBe("yes");
    expect(bareYesNoAnswer("Hard yes!")).toBe("yes");
    expect(bareYesNoAnswer("Big yes")).toBe("yes");
    expect(bareYesNoAnswer("Yes please")).toBe("yes");
  });

  test("reads a whole-reply hell/hard/big no as no", () => {
    expect(bareYesNoAnswer("Hell no")).toBe("no");
    expect(bareYesNoAnswer("Hard no.")).toBe("no");
    expect(bareYesNoAnswer("Big no")).toBe("no");
  });

  test("hell or hard without a yes/no word is not an answer", () => {
    expect(bareYesNoAnswer("Hell maybe")).toBeUndefined();
    expect(bareYesNoAnswer("Hard to say")).toBeUndefined();
  });
});
