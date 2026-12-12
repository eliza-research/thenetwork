import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function priceCents(text: string): number | null | undefined {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.kind !== "create") return undefined;
  return parsed.command.draft.priceCents;
}

describe("sub-dollar exchange prices", () => {
  test("a price with no leading zero reads as its cents", () => {
    expect(priceCents("selling mug $.50")).toBe(50);
    expect(priceCents("selling mug $.5")).toBe(50);
    expect(priceCents("selling mug $0.50")).toBe(50);
  });

  test("malformed sub-dollar prices still do not parse", () => {
    expect(priceCents("selling mug $.500")).toBeNull();
    expect(priceCents("selling bike $20.999")).toBeNull();
  });
});
