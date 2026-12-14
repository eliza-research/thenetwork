import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("net-standing-unpause-ordinal", () => {
  test("net-standing-unpause-ordinal", () => {
    expect(standingIntentCommand("unpause the second one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("unpause 2")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } }); expect(standingIntentCommand("pause the second one")?.kind).toBe("PauseIntent");
  });
});
