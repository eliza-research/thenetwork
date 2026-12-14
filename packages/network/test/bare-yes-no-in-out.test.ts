import { describe, expect, it } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bare yes/no in and out idioms", () => {
  it("reads the in and out forms as yes or no", () => {
    expect(bareYesNoAnswer("count me in")).toBe("yes");
    expect(bareYesNoAnswer("I'm in")).toBe("yes");
    expect(bareYesNoAnswer("count me out")).toBe("no");
    expect(bareYesNoAnswer("I'm out")).toBe("no");
  });

  it("keeps a longer statement unread", () => {
    expect(bareYesNoAnswer("I'm in trouble")).toBeUndefined();
    expect(bareYesNoAnswer("I'm out of town")).toBeUndefined();
  });
});
