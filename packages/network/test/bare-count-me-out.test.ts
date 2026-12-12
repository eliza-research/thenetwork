import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bareYesNoAnswer count-out and sign-up forms", () => {
  test("reads count me out as a bare no, mirroring count me in", () => {
    expect(bareYesNoAnswer("count me out")).toBe("no");
    expect(bareYesNoAnswer("Count me out.")).toBe("no");
    expect(bareYesNoAnswer("count me in")).toBe("yes");
  });

  test("reads sign me up and i'm in as a bare yes", () => {
    expect(bareYesNoAnswer("sign me up")).toBe("yes");
    expect(bareYesNoAnswer("i'm in")).toBe("yes");
    expect(bareYesNoAnswer("I am in")).toBe("yes");
  });

  test("the same words about someone else or a place are not a bare answer", () => {
    expect(bareYesNoAnswer("count her out")).toBeUndefined();
    expect(bareYesNoAnswer("sign her up")).toBeUndefined();
    expect(bareYesNoAnswer("i'm in town")).toBeUndefined();
  });
});
