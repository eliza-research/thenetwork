import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";
describe("cookieValue duplicates", () => {
  test("a duplicated name is ambiguous and a single cookie still reads", () => {
    expect(cookieValue("session=first; session=second", "session")).toBeUndefined();
    expect(cookieValue("other=1; session=ok", "session")).toBe("ok");
  });
});
