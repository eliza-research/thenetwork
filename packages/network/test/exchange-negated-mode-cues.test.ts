import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("negated exchange mode cues", () => {
  it("keeps a priced sale paid when the seller says it is not free", () => {
    expect(draft("sell my bike, not free, $50")).toMatchObject({
      mode: "paid_in_person", priceCents: 5000, subCategory: "items_general",
    });
    expect(draft("selling bike $50, it is not free at all")).toMatchObject({
      mode: "paid_in_person", priceCents: 5000,
    });
    expect(draft("post: bike for sale $50, not giving away")).toMatchObject({
      mode: "paid_in_person", priceCents: 5000,
    });
  });

  it("keeps a priced sale paid when the seller refuses a swap or a cost split", () => {
    expect(draft("sell bike $50, not a swap")).toMatchObject({ mode: "paid_in_person", priceCents: 5000 });
    expect(draft("sell bike $50, don't want to swap")).toMatchObject({ mode: "paid_in_person", priceCents: 5000 });
    expect(draft("sell court time $40, not splitting the cost")).toMatchObject({
      mode: "paid_in_person", priceCents: 4000,
    });
  });

  it("keeps genuine free, swap and split listings in their mode", () => {
    expect(draft("free bike, not a swap")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("swap my bike for a scooter")).toMatchObject({ mode: "swap", priceCents: 0 });
    expect(draft("post: split the cost of a tennis court, $40")).toMatchObject({
      mode: "split_cost", priceCents: 4000,
    });
  });
});
