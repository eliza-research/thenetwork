import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bare sounds good", () => {
  test("sounds-good is a bare yes and not-today is a bare no", () => {
    expect(bareYesNoAnswer("sounds good")).toBe("yes");
    expect(bareYesNoAnswer("sounds great")).toBe("yes");
    expect(bareYesNoAnswer("not today")).toBe("no");
    expect(bareYesNoAnswer("not tonight")).toBe("no");
    expect(bareYesNoAnswer("yes")).toBe("yes");
    expect(bareYesNoAnswer("maybe")).toBeUndefined();
  });
});
