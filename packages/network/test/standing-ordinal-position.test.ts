import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand ordinal positions", () => {
  test("reads an ordinal word position like its digit", () => {
    expect(standingIntentCommand("pause the second one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close the first")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("resume the third intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("pause 2")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });

  test("reads a numeric ordinal position and page", () => {
    expect(standingIntentCommand("close 2nd")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("keep the 3rd")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("list intents page second")).toEqual({ kind: "ListIntents", page: 2 });
    expect(standingIntentCommand("list my intents 2nd")).toEqual({ kind: "ListIntents", page: 2 });
  });

  test("reads possessive ordinal targets across pause, close, resume, unpause, and keep", () => {
    expect(standingIntentCommand("pause my second one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close my first intent")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("resume my 3rd intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("unpause my second one")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("keep my second standing intent")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause my 2nd")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close the first standing intent")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
  });

  test("reads possessive ordinal 'standing one' targets", () => {
    expect(standingIntentCommand("keep my second standing one")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("pause my second standing one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
  });

  test("reads a three-digit possessive ordinal standing intent", () => {
    expect(standingIntentCommand("unpause my 112th standing intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 112 } });
  });

  test("a wrong ordinal suffix or a non-position tail stays unread", () => {
    expect(standingIntentCommand("pause 2th")).toBeUndefined();
    expect(standingIntentCommand("pause my 2th intent")).toBeUndefined();
    expect(standingIntentCommand("pause the music")).toBeUndefined();
    expect(standingIntentCommand("pause the second song")).toBeUndefined();
    expect(standingIntentCommand("pause my second song")).toBeUndefined();
    expect(standingIntentCommand("pause my second standing")).toBeUndefined();
    expect(standingIntentCommand("keep my second standing song")).toBeUndefined();
    expect(standingIntentCommand("pause the my second one")).toBeUndefined();
  });
});
