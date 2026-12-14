import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-consultation-call", () => {
  test("pitch-book-a-consultation-call", () => {
    expect(isPitchSlapMessage("Book a consultation call")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
