import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-consultation", () => {
  test("pitch-book-a-consultation", () => {
    expect(isPitchSlapMessage("Book a consultation")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
