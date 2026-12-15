import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-no-gay-couples-fha", () => {
  test("core-exchange-no-gay-couples-fha", () => {
    { expect(checkFhaCompliance("no gay couples", "room" as never).ok).toBe(false); expect(checkFhaCompliance("heterosexual only", "room" as never).ok).toBe(false); expect(checkFhaCompliance("no lesbians", "room" as never).ok).toBe(false); }
    { expect(checkFhaCompliance("sunny room near the park", "room" as never).ok).toBe(true); expect(checkFhaCompliance("no children", "room" as never).ok).toBe(false); }
  });
});
