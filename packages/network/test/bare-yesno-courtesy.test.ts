import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";
describe("bareYesNoAnswer courtesy tails", () => {
  test("courtesy-tailed yes phrases still read as yes", () => {
    expect(bareYesNoAnswer("count me in please")).toBe("yes");
    expect(bareYesNoAnswer("of course please")).toBe("yes");
    expect(bareYesNoAnswer("count me in")).toBe("yes");
    expect(bareYesNoAnswer("yes please")).toBe("yes");
    expect(bareYesNoAnswer("count me out please")).toBeUndefined();
  });
});
