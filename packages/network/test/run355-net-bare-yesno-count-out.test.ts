import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("net-bare-yesno-count-out", () => {
  test("net-bare-yesno-count-out", () => {
    expect(bareYesNoAnswer("count me out")).toBe("no");
    expect(bareYesNoAnswer("sounds good")).toBe("yes");
    expect(bareYesNoAnswer("yes please")).toBe("yes");
    expect(bareYesNoAnswer("maybe thursday")).toBeUndefined();
  });
});
