import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-sales-meeting", () => {
  test("pitch-book-a-sales-meeting", () => {
    expect(isPitchSlapMessage("Book a sales meeting")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
