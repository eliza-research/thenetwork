import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-keep-my-search", () => {
  test("standing-keep-my-search", () => {
    expect(standingIntentCommand("keep my search")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("keep it")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
  });
});
