import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-strategy-call", () => {
  test("pitch-book-a-strategy-call", () => {
    expect(isPitchSlapMessage("Book a strategy call")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
