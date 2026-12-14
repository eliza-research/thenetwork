import { describe, expect, test } from "vitest";
import { isPitchSlapMessage } from "../src/classify.ts";

describe("pitch-book-a-discovery-session", () => {
  test("pitch-book-a-discovery-session", () => {
    expect(isPitchSlapMessage("Book a discovery session")).toBe(true);
    expect(isPitchSlapMessage("Book a demo")).toBe(true);
  });
});
