import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-keep-it-open", () => {
  test("standing-keep-it-open", () => {
    expect(standingIntentCommand("keep it open")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("keep it")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
  });
});
