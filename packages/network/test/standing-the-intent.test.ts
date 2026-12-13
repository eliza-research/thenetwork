import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand the intent", () => {
  test("reads the definite-article form like the bare form", () => {
    expect(standingIntentCommand("pause the intent 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close the standing intent 3")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("pause intent 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause the banana 2")).toBeUndefined();
  });
});
