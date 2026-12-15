import { describe, expect, test } from "vitest";
import { checkFhaCompliance } from "../src/exchange.ts";

describe("core-exchange-young-professionals-fha", () => {
  test("core-exchange-young-professionals-fha", () => {
    { expect(checkFhaCompliance("young professionals only", "room" as never).ok).toBe(false); expect(checkFhaCompliance("no roommates over 40", "room" as never).ok).toBe(false); expect(checkFhaCompliance("no retirees", "room" as never).ok).toBe(false); }
    { expect(checkFhaCompliance("sunny room near the park", "room" as never).ok).toBe(true); expect(checkFhaCompliance("no children", "room" as never).ok).toBe(false); }
  });
});
