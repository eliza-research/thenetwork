import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-card-colon-grouped", () => {
  test("core-pii-card-colon-grouped", () => {
    { expect(maskPii("card 4111:1111:1111:1111 end")).not.toContain("4111:1111:1111:1111"); }
    { expect(maskPii("at 12:30 today")).toContain("12:30"); expect(maskPii("zip 10001")).toContain("10001"); }
  });
  test("run349 follow-up", () => {
    expect(maskPii("at 2026:12:15:10:24:06 today")).not.toContain("2026:12:15:10:24:06");
    expect(maskPii("ratio 1:2:3 end")).toContain("1:2:3");
    expect(maskPii("card 4111-1111:1111 1111 end")).not.toContain("4111-1111:1111 1111");
  });
});
