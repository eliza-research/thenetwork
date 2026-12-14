import { describe, expect, test } from "vitest";
import { parseExchangeEntityId } from "../src/exchange.ts";

describe("engine-exchange-entity-role-case", () => {
  test("engine-exchange-entity-role-case", () => {
    expect(parseExchangeEntityId("ex:item1:Offer")).toEqual({ itemId: "item1", role: "offer" });
    expect(parseExchangeEntityId("ex:item1: seek ")).toEqual({ itemId: "item1", role: "seek" });
    expect(parseExchangeEntityId("ex:item1:offer")).toEqual({ itemId: "item1", role: "offer" });
    expect(parseExchangeEntityId("ex:item1:both")).toBeNull();
  });
});
