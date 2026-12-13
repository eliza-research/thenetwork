import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("refused swap", () => {
  it("does not read a priced sale that refuses a swap as a swap listing", () => {
    expect(draft("selling couch $200, no swap"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
    expect(draft("selling couch $200, not looking to swap"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
    expect(draft("selling couch $200, swap not available"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
    expect(draft("selling couch $200, won't trade my couch"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
  });

  it("keeps genuine swaps as swaps", () => {
    expect(draft("swap my bike for a couch")).toMatchObject({ mode: "swap", priceCents: 0 });
    expect(draft("barter my tutoring for guitar lessons")).toMatchObject({ mode: "swap", priceCents: 0 });
    expect(draft("selling couch $200 in Brooklyn"))
      .toMatchObject({ mode: "paid_in_person", priceCents: 20000 });
  });
});
