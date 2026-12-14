import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing-delete-my-search", () => {
  test("standing-delete-my-search", () => {
    expect(standingIntentCommand("delete my search")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close it")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
  });
});
