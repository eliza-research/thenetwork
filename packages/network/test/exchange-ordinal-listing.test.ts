import { describe, expect, test } from "vitest";
import { parseExchangeCommand } from "../src/exchange.ts";

const ctx = { age: 29, source: "thread", defaultCity: "nyc" } as const;

describe("exchange ordinal listing positions", () => {
  test("reads an ordinal word position like its digit", () => {
    expect(parseExchangeCommand("pause the second listing", ctx))
      .toEqual({ kind: "command", command: { kind: "pause", index: 2 } });
    expect(parseExchangeCommand("resume my first draft", ctx))
      .toEqual({ kind: "command", command: { kind: "resume", index: 1 } });
    expect(parseExchangeCommand("unpause the twentieth listing", ctx))
      .toEqual({ kind: "command", command: { kind: "resume", index: 20 } });
    expect(parseExchangeCommand("pause 2", ctx))
      .toEqual({ kind: "command", command: { kind: "pause", index: 2 } });
  });

  test("reads a numeric ordinal position", () => {
    expect(parseExchangeCommand("close the 3rd listing", ctx))
      .toEqual({ kind: "command", command: { kind: "close", index: 3 } });
    expect(parseExchangeCommand("keep the 12th post", ctx))
      .toEqual({ kind: "command", command: { kind: "keep", index: 12 } });
  });

  test("the lifecycle guards still apply to an ordinal position", () => {
    expect(parseExchangeCommand("pause the second listing", { ...ctx, age: 17 }))
      .toMatchObject({ kind: "refused", reason: "adults_only" });
  });
});
