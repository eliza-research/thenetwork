import { describe, expect, test } from "vitest";
import { composeThreadText } from "../src/compose.ts";

const item = (id: string, summary: string) => ({ id, summary }) as never;

describe("thread update text", () => {
  test("the same inbox item repeated is written once", () => {
    expect(composeThreadText([item("i1", "Sam accepted"), item("i1", "Sam accepted"), item("i2", "Jo replied")]))
      .toBe("Sam accepted\nJo replied");
  });
  test("distinct items keep their order and wording", () => {
    expect(composeThreadText([item("i1", "  Sam   accepted "), item("i2", "Sam accepted")]))
      .toBe("Sam accepted\nSam accepted");
  });
});
