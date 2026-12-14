import { describe, expect, it } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("unpause standing intent", () => {
  it("reads unpause with a target like resume", () => {
    expect(standingIntentCommand("unpause 2")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("unpause my intent 2")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("resume 2")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });

  it("reads unpause with an ordinal position like resume", () => {
    expect(standingIntentCommand("unpause the second one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("unpause the 3rd intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("unpause second")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("unpause the music")).toBeUndefined();
    expect(standingIntentCommand("unpause 2th")).toBeUndefined();
  });

  it("keeps a bare unpause unread, like bare pause and resume", () => {
    expect(standingIntentCommand("unpause")).toBeUndefined();
  });
});
