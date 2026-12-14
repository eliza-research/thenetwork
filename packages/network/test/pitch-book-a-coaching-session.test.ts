import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-coaching-session", () => {
  test("pitch-book-a-coaching-session", () => {
    expect(isPitchSlapMessage("Book a coaching session")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
