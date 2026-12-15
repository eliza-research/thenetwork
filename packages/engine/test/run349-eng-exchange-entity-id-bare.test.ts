import { describe, expect, test } from "vitest";
import { isExchangeEntityId, parseExchangeEntityId } from "../src/exchange.ts";

describe("eng-exchange-entity-id-bare", () => {
  test("eng-exchange-entity-id-bare", () => {
    expect(isExchangeEntityId("ex:")).toBe(false);
    expect(isExchangeEntityId("ex:item-1")).toBe(false);
    expect(isExchangeEntityId("ex:item-1:offer")).toBe(true);
    expect(parseExchangeEntityId("ex:item-1:offer")?.role).toBe("offer");
  });
});
