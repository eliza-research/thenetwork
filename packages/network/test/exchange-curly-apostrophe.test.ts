import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("curly apostrophes in exchange commands", () => {
  test("parses a natural offer written with a curly apostrophe", () => {
    const text = "I’m a photographer selling portraits";
    expect(parseExchangeCommand(text, ctx)).toMatchObject({
      kind: "command",
      command: {
        kind: "create",
        draft: { side: "offering", category: "services", subCategory: "services_general", title: text, summary: text },
      },
    });
    expect(parseExchangeCommand(text, { ...ctx, age: 17 })).toMatchObject({ kind: "refused", reason: "adults_only" });
  });

  test("keeps a negated housing cue negated with a curly apostrophe", () => {
    expect(parseExchangeCommand("I don’t have a spare room", ctx).kind).toBe(
      "none",
    );
  });
});
