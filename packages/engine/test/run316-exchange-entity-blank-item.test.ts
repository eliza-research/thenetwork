import { describe, expect, test } from "vitest";
import { parseExchangeEntityId } from "../src/exchange.ts";

describe("exchange-entity-blank-item", () => {
  test("exchange-entity-blank-item", () => {
    expect(parseExchangeEntityId("ex: :offer")).toBeNull();
    expect(parseExchangeEntityId("ex:item1:offer")).toEqual({ itemId: "item1", role: "offer" });
  });
});
