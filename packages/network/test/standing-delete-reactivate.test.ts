import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand delete/reactivate", () => {
  test("delete closes and reactivate resumes by position", () => {
    expect(standingIntentCommand("delete intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("reactivate intent 3")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("close intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("delete the banana 2")).toBeUndefined();
  });
});
