import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

function priceCents(text: string): number | null | undefined {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.kind !== "create") return undefined;
  return parsed.command.draft.priceCents;
}

describe("malformed exchange prices", () => {
  test("does not truncate a malformed price to its first group", () => {
    expect(priceCents("selling mug $.500")).toBeNull();
    expect(priceCents("selling mug $.5.0")).toBeNull();
    expect(priceCents("list mug $.500, free shipping")).toBeNull();
    expect(priceCents("selling bike $1,5000")).toBeNull();
    expect(priceCents("selling bike $1,50")).toBeNull();
    expect(priceCents("selling bike $20.999")).toBeNull();
    expect(priceCents("selling bike $0,50")).toBeNull();
    expect(priceCents("selling bike $20.999, free shipping")).toBeNull();
  });

  test("still parses well-formed prices", () => {
    expect(priceCents("selling mug $.50")).toBe(50);
    expect(priceCents("selling mug $.5")).toBe(50);
    expect(priceCents("selling mug $0.50")).toBe(50);
    expect(priceCents("selling mug .50 dollars")).toBe(50);
    expect(priceCents("list mug $.50, free shipping")).toBe(50);
    expect(priceCents("selling bike $1,500")).toBe(150000);
    expect(priceCents("selling bike $20.99")).toBe(2099);
    expect(priceCents("selling bike $300, free delivery")).toBe(30000);
  });
});
