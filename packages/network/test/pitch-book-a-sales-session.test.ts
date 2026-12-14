import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-sales-session", () => {
  test("pitch-book-a-sales-session", () => {
    expect(isPitchSlapMessage("Book a sales session")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
