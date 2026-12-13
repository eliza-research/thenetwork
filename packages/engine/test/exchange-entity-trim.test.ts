import { describe, expect, test } from "vitest";
import { isExchangeEntityId, parseExchangeEntityId } from "../src/exchange.ts";
describe("exchange entity id whitespace", () => {
  test("padded ids parse clean, bad roles refuse", () => {
    expect(parseExchangeEntityId(" ex:item1:offer ")).toEqual({ itemId: "item1", role: "offer" });
    expect(parseExchangeEntityId("ex: item1 :seek")).toEqual({ itemId: "item1", role: "seek" });
    expect(isExchangeEntityId(" ex:item1:offer ")).toBe(true);
    expect(parseExchangeEntityId("ex:item1:sideways")).toBeNull();
    expect(parseExchangeEntityId("ex: :offer")).toBeNull();
  });
});
