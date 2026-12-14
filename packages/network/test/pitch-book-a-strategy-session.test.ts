import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-strategy-session", () => {
  test("pitch-book-a-strategy-session", () => {
    expect(isPitchSlapMessage("Book a strategy session")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
