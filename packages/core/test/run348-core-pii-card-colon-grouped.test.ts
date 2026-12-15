import { describe, expect, test } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("core-pii-card-colon-grouped", () => {
  test("core-pii-card-colon-grouped", () => {
    { expect(maskPii("card 4111:1111:1111:1111 end")).not.toContain("4111:1111:1111:1111"); }
    { expect(maskPii("at 12:30 today")).toContain("12:30"); expect(maskPii("zip 10001")).toContain("10001"); }
  });
});
