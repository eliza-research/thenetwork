import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-discovery-meeting", () => {
  test("pitch-book-a-discovery-meeting", () => {
    expect(isPitchSlapMessage("Book a discovery meeting")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
