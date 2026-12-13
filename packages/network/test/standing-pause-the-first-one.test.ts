import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standing pause the first one", () => {
  test("standing pause the first one", () => {
    expect(standingIntentCommand("pause the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("close the second one")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause intent 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });
});
