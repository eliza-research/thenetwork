import { describe, expect, test } from "vitest";
import { parseExchangeEntityId } from "../src/exchange.ts";

describe("eng-exchange-blank-item", () => {
  test("eng-exchange-blank-item", () => {
    expect(parseExchangeEntityId("ex: :offer")).toBeNull();
    expect(parseExchangeEntityId("ex:item1:offer")).toEqual({ itemId: "item1", role: "offer" });
    expect(parseExchangeEntityId("ex:item1:hold")).toBeNull();
    expect(parseExchangeEntityId("ex:  :seek")).toBeNull();
    expect(parseExchangeEntityId("ex: item1 :offer")).toEqual({ itemId: "item1", role: "offer" });
  });
});
