import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

const body = (firstName: string) => ({
  firstName, age: 30, consent: { sms: true, wording: "Text me about plans." },
});

describe("parseJoin name length", () => {
  test("astral characters count once toward the limit", () => {
    const name = "\u{10348}".repeat(50);
    expect(parseJoin(body(name))?.firstName).toBe(name);
    expect(parseJoin(body("\u{10348}".repeat(51)))).toBeUndefined();
  });

  test("other fields keep their code-unit limits", () => {
    const interest = "\u{10348}".repeat(20);
    expect(parseJoin({ ...body("Sam"), interests: [interest] })?.interests).toEqual([interest]);
    expect(parseJoin({ ...body("Sam"), interests: ["\u{10348}".repeat(21)] })).toBeUndefined();
  });

  test("plain names keep the same limit", () => {
    expect(parseJoin(body("A".repeat(50)))?.firstName).toBe("A".repeat(50));
    expect(parseJoin(body("A".repeat(51)))).toBeUndefined();
    expect(parseJoin(body("Sam"))?.firstName).toBe("Sam");
  });
});
