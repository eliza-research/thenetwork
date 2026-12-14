import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("plural spare seat offers parse as ticket listings", () => {
  test("spare and extra seats or tickets in the plural create a listing", () => {
    for (const text of [
      "I have two spare seats for Friday",
      "spare tickets for the concert on Saturday",
      "two extra seats for Friday night",
      "extra tickets available for Saturday",
      "face value tickets for the show on Friday",
    ]) {
      expect(parseExchangeCommand(text, ctx)).toMatchObject({
        kind: "command",
        command: {
          kind: "create",
          draft: { side: "offering", category: "items", subCategory: "items_tickets" },
        },
      });
    }
  });

  test("singular offers still parse and plain questions do not", () => {
    expect(parseExchangeCommand("I have a spare seat for Friday", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { subCategory: "items_tickets" } },
    });
    expect(parseExchangeCommand("extra ticket for Saturday", ctx)).toMatchObject({
      kind: "command",
      command: { kind: "create", draft: { subCategory: "items_tickets" } },
    });
    expect(parseExchangeCommand("where are our seats for Friday?", ctx).kind).toBe("none");
    expect(parseExchangeCommand("the seats were great last night", ctx).kind).toBe("none");
  });
});
