import { describe, expect, test } from "vitest";
import { classifyYesNo, SHARED_NEGATIVE_RE } from "../src/replies.ts";

describe("classifyYesNo sure not refusal", () => {
  test('"sure not" declines like "surely not"', () => {
    expect(classifyYesNo("I'm sure not")).toBe("no");
    expect(classifyYesNo("i am sure not")).toBe("no");
    expect(classifyYesNo("sure not")).toBe("no");
    expect(classifyYesNo("sorry, I'm sure not")).toBe("no");
    expect(classifyYesNo("surely not")).toBe("no");
    expect(classifyYesNo("certainly not")).toBe("no");
    expect(SHARED_NEGATIVE_RE.test("i'm sure not")).toBe(true);
  });

  test("spacing variants of the refusal still decline", () => {
    expect(classifyYesNo("I'm sure  not")).toBe("no");
    expect(classifyYesNo("sure\tnot")).toBe("no");
    expect(classifyYesNo("sure\nnot")).toBe("no");
    expect(classifyYesNo("sure-not")).toBe("no");
    expect(classifyYesNo("surely  not")).toBe("no");
    expect(classifyYesNo("certainly-not")).toBe("no");
    expect(SHARED_NEGATIVE_RE.test("i'm sure  not")).toBe(true);
    expect(SHARED_NEGATIVE_RE.test("sure\tnot")).toBe(true);
    expect(SHARED_NEGATIVE_RE.test("sure\nnot")).toBe(true);
    expect(SHARED_NEGATIVE_RE.test("sure-not")).toBe(true);
    expect(classifyYesNo("sure no")).toBe("no");
    expect(classifyYesNo("sure-no")).toBe("no");
    expect(SHARED_NEGATIVE_RE.test("sure no")).toBe(true);
    expect(SHARED_NEGATIVE_RE.test("sure-no")).toBe(true);
  });

  test("sure controls still read as before", () => {
    expect(classifyYesNo("sure")).toBe("yes");
    expect(classifyYesNo("sure, not Thursday")).toBe("yes");
    expect(classifyYesNo("sure not Thursday")).toBe("yes");
    expect(classifyYesNo("sure  not Thursday")).toBe("yes");
    expect(classifyYesNo("sure-not Thursday")).toBe("yes");
    expect(classifyYesNo("sure, no problem")).toBe("yes");
    expect(classifyYesNo("not sure")).toBe("unsure");
  });
});
