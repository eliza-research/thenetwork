import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("network-standing-unpause-ordinal", () => {
  test("network-standing-unpause-ordinal", () => {
    expect(standingIntentCommand("unpause the second one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause the first one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("unpause 2")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
  });
});
