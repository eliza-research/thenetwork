import { describe, expect, test } from "vitest";
import { opposesRepeat } from "../src/replies.ts";

describe("core-replies-opposes-repeat-case", () => {
  test("core-replies-opposes-repeat-case", () => {
    expect(opposesRepeat("Against doing it again")).toBe(true);
    expect(opposesRepeat("i'm against it")).toBe(true);
    expect(opposesRepeat("yes, again please")).toBe(false);
  });
});
