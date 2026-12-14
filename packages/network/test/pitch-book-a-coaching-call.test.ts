import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-coaching-call", () => {
  test("pitch-book-a-coaching-call", () => {
    expect(isPitchSlapMessage("Book a coaching call")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
