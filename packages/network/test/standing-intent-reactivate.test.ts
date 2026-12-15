import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand reactivate", () => {
  test("reactivate reads like resume for a numbered and an ordinal intent", () => {
    expect(standingIntentCommand("resume intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reactivate intent 1")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("reactivate the first one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 1 } });
  });

  test("reactivate without an intent target opens nothing", () => {
    expect(standingIntentCommand("reactivate my photos")).toBeUndefined();
    expect(standingIntentCommand("reactivate intent")).toBeUndefined();
  });
});
