import { describe, expect, test } from "vitest";
import { bareYesNoAnswer } from "../src/classify.ts";

describe("bareYesNoAnswer certainly", () => {
  test("certainly reads like absolutely, certainly not like definitely not", () => {
    expect(bareYesNoAnswer("absolutely")).toBe("yes");
    expect(bareYesNoAnswer("certainly")).toBe("yes");
    expect(bareYesNoAnswer("certainly yes")).toBe("yes");
    expect(bareYesNoAnswer("definitely not")).toBe("no");
    expect(bareYesNoAnswer("certainly not")).toBe("no");
  });
  test("a hedged certainly stays unclear", () => {
    expect(bareYesNoAnswer("not certainly")).toBeUndefined();
  });
});
