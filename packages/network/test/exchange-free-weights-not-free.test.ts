import { describe, expect, it } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 30, source: "thread", defaultCity: "nyc" } as const;
const draft = (text: string) => {
  const parsed = parseExchangeCommand(text, ctx);
  return parsed.kind === "command" && parsed.command.kind === "create" ? parsed.command.draft : undefined;
};

describe("free weights and seller free delivery", () => {
  it("does not read a paid sale as a free listing", () => {
    expect(draft("selling free weights for $50")).toMatchObject({ mode: "paid_in_person", priceCents: 5000 });
    expect(draft("selling my couch, free delivery")?.mode).toBe("paid_in_person");
  });

  it("keeps genuine free listings free", () => {
    expect(draft("free couch, free delivery")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("giving away a couch, free delivery")).toMatchObject({ mode: "free", priceCents: 0 });
    expect(draft("selling my couch, free delivery, $50")).toMatchObject({ mode: "paid_in_person", priceCents: 5000 });
  });
});
