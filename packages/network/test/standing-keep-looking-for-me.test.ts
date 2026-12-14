import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-keep-looking-for-me", () => {
  test("standing-keep-looking-for-me", () => {
    expect(standingIntentCommand("keep looking for me")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("keep it")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
  });
});
