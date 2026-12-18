import { describe, expect, it } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bare yes/no idioms", () => {
  it("reads whole-reply idioms as yes or no", () => {
    expect(bareYesNoAnswer("no way")).toBe("no");
    expect(bareYesNoAnswer("Not at all.")).toBe("no");
    expect(bareYesNoAnswer("sure thing")).toBe("yes");
    expect(bareYesNoAnswer("yes please")).toBe("yes");
    expect(bareYesNoAnswer("no thanks")).toBe("no");
    expect(bareYesNoAnswer("maybe tomorrow")).toBeUndefined();
  });

  it("reads a yes or no carrying its emoji, and a lone emoji, as the answer", () => {
    expect(bareYesNoAnswer("yes 👍")).toBe("yes");
    expect(bareYesNoAnswer("yes please 🙌")).toBe("yes");
    expect(bareYesNoAnswer("👍")).toBe("yes");
    expect(bareYesNoAnswer("no 👎")).toBe("no");
    expect(bareYesNoAnswer("👎")).toBe("no");
    expect(bareYesNoAnswer("yes 👎")).toBeUndefined();
    expect(bareYesNoAnswer("no 👍")).toBeUndefined();
    expect(bareYesNoAnswer("maybe 👍")).toBeUndefined();
  });
});
