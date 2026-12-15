import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("net-standing-pause-hash-position", () => {
  test("net-standing-pause-hash-position", () => {
    expect(standingIntentCommand("pause #2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close intent 3")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("pause #0")).toBeUndefined();
  });
});
