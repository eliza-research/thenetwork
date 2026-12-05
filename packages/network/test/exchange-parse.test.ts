import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" as const };
const draft = (text: string) => {
  const result = parseExchangeCommand(text, ctx);
  if (result.kind !== "command" || result.command.kind !== "create") throw new Error(JSON.stringify(result));
  return result.command.draft;
};

describe("exchange free-mode parsing", () => {
  test("an incidental 'free' does not zero a priced listing", () => {
    expect(draft("sell smoke-free couch $200")).toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
    expect(draft("list apartment for rent $2000, free parking included")).toMatchObject({ mode: "paid_in_person", priceCents: 200000 });
    expect(draft("sell couch $200, feel free to ask")).toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
    expect(draft("sell couch $200, no charge for delivery")).toMatchObject({
      mode: "paid_in_person",
      priceCents: 20000,
    });
  });
  test("a real giveaway still reads free", () => {
    expect(draft("free couch")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("giving away couch, originally $200")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("free couch, originally $200")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("free desk, retail value $300")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("list couch for free, retail value $300")).toMatchObject({
      mode: "free",
      priceCents: 0,
    });
    expect(draft("offer couch, it's free, $20 if you want delivery")).toMatchObject({
      mode: "free",
      priceCents: 0,
    });
    expect(draft("list couch, it's free, $20 delivery")).toMatchObject({
      mode: "free",
      priceCents: 0,
    });
  });
});
