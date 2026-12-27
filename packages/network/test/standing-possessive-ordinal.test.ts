import { describe, expect, it } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand possessive ordinal targets", () => {
  it("reads possessive ordinal targets like their plain forms", () => {
    expect(standingIntentCommand("pause my second one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close my first intent")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("resume my 3rd intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("keep my second standing intent")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause my 2nd")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("unpause my second one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
  });

  it("still reads the plain forms", () => {
    expect(standingIntentCommand("pause the second one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("resume 3")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
  });
});
