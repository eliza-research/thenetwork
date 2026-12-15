import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("net-bare-yes-thanks", () => {
  test("net-bare-yes-thanks", () => {
    expect(bareYesNoAnswer("yes, thanks so much")).toBe("yes");
    expect(bareYesNoAnswer("yes thank you so much")).toBe("yes");
    expect(bareYesNoAnswer("yes but not that day")).toBeUndefined();
    expect(bareYesNoAnswer("no thanks so much")).toBe("no"); expect(bareYesNoAnswer("no thank you so much")).toBe("no");
  });
});
