import { describe, expect, test } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("standingIntentCommand my-ordinal positions", () => {
  test("reads a possessive ordinal position like the digit and the-ordinal forms", () => {
    expect(standingIntentCommand("pause my second one")).toEqual({ kind: "PauseIntent", target: { kind: "position", position: 2 } });
    expect(standingIntentCommand("close my first intent")).toEqual({ kind: "CloseIntent", target: { kind: "position", position: 1 } });
    expect(standingIntentCommand("resume my 3rd intent")).toEqual({ kind: "ResumeIntent", target: { kind: "position", position: 3 } });
    expect(standingIntentCommand("keep my second standing intent")).toEqual({ kind: "KeepIntent", target: { kind: "position", position: 2 } });
  });

  test("a wrong ordinal suffix or a non-position tail stays unread", () => {
    expect(standingIntentCommand("pause my 2th")).toBeUndefined();
    expect(standingIntentCommand("pause my second song")).toBeUndefined();
    expect(standingIntentCommand("pause my music")).toBeUndefined();
  });
});
