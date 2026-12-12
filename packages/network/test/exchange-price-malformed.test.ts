import { describe, expect, test } from "bun:test";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread" as const, defaultCity: "nyc" };

function priceCents(text: string): number | null | undefined {
  const parsed = parseExchangeCommand(text, ctx);
  if (parsed.kind !== "command" || parsed.command.action !== "create") return undefined;
  return parsed.command.draft.priceCents;
}

describe("malformed exchange prices", () => {
  test("does not truncate a malformed price to its first group", () => {
    expect(priceCents("selling bike $1,5000")).toBeNull();
    expect(priceCents("selling bike $1,50")).toBeNull();
    expect(priceCents("selling bike $20.999")).toBeNull();
  });

  test("still parses well-formed prices", () => {
    expect(priceCents("selling bike $1,500")).toBe(150000);
    expect(priceCents("selling bike $20.99")).toBe(2099);
    expect(priceCents("selling bike $300, free delivery")).toBe(30000);
  });
});
