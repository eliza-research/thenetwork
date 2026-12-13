import { describe, expect, it } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand cancel/restart verbs", () => {
  it("reads cancel/end/delete as close and restart/reopen as resume", () => {
    expect(standingIntentCommand("cancel intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("end my intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("delete intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("restart intent 2")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("reopen intent 2")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
  });
  it("controls: existing verbs and non-commands are unchanged", () => {
    expect(standingIntentCommand("close intent 2")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("cancel my plans")).toBeUndefined();
  });
});
