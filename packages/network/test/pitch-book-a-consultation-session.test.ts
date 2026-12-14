import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-consultation-session", () => {
  test("pitch-book-a-consultation-session", () => {
    expect(isPitchSlapMessage("Book a consultation session")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
