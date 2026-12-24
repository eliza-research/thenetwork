import { describe, expect, test } from "vitest";
import { cookieValue } from "../src/util.ts";

describe("cookieValue with a duplicated cookie name", () => {
  test("a malformed first value does not shadow a later readable one", () => {
    expect(cookieValue("session=%E0%A4%A; session=valid-token", "session")).toBe("valid-token");
    expect(cookieValue("session=%E0%A4%A", "session")).toBeUndefined();
    expect(cookieValue("session=first; session=second", "session")).toBe("first");
  });
});
