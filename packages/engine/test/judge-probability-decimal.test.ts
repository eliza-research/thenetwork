import { describe, expect, test } from "vitest";
import { prob, ReplyFields } from "../src/judgeCommon.ts";

describe("judge probability decimal forms", () => {
  test("hex, binary and octal strings are not probabilities or scores", () => {
    expect(prob("0x1")).toBeUndefined();
    expect(prob("0b1")).toBeUndefined();
    expect(prob("0o1")).toBeUndefined();
    const fields = new ReplyFields({ fit: "0x5" }, "not an object");
    expect(fields.score("0x5", "fit")).toBeUndefined();
    expect(fields.errs).toEqual(["fit"]);
  });

  test("decimal probability and score strings still parse", () => {
    expect(prob("0.7")).toBe(0.7);
    expect(prob("70")).toBe(0.7);
    expect(prob("7e1")).toBe(0.7);
    expect(prob(0.7)).toBe(0.7);
    const fields = new ReplyFields({ fit: "5" }, "not an object");
    expect(fields.score("5", "fit")).toBe(5);
    expect(fields.errs).toEqual([]);
  });
});
