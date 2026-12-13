import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("spaced free compounds", () => {
  it("does not read a priced smoke/pet/gluten free listing as free", () => {
    expect(draft("list smoke free 1br apartment $2400/mo in Brooklyn"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 240000 });
    expect(draft("selling couch from a pet free home $200"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
    expect(draft("selling gluten free bread $12"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 1200 });
    expect(draft("selling sugar free jam $8"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 800 });
  });

  it("keeps genuine free listings free", () => {
    expect(draft("free couch, pickup in Brooklyn")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("giving away a couch")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("list free parking spot in Brooklyn")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("selling bike $300, free delivery"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 30000 });
  });
});
