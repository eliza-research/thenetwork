import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-extend-my-search", () => {
  test("standing-extend-my-search", () => {
    expect(standingIntentCommand("extend my search")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
