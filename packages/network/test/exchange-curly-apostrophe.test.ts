import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("curly apostrophes in exchange commands", () => {
  test("parses a natural offer written with a curly apostrophe", () => {
    const parsed = parseExchangeCommand(
      "I’m a photographer selling portraits",
      ctx,
    );
    expect(parsed.kind).toBe("command");
    if (parsed.kind !== "command" || parsed.command.kind !== "create") return;
    expect(parsed.command.draft.kind).toBe("offering");
    expect(parsed.command.draft.category).toBe("services");
    expect(parsed.command.draft.subCategory).toBe("services_general");
  });

  test("keeps a negated housing cue negated with a curly apostrophe", () => {
    expect(parseExchangeCommand("I don’t have a spare room", ctx).kind).toBe(
      "none",
    );
  });
});
