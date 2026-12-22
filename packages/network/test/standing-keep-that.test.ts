import { describe, expect, it } from "vitest";
import { standingIntentCommand } from "../src/standing-intents.ts";

describe("keep that standing intent", () => {
  it("reads keep that like close that", () => {
    expect(standingIntentCommand("keep that")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("close that")).toEqual({ kind: "CloseIntent", target: { kind: "pending" } });
    expect(standingIntentCommand("keep it")).toEqual({ kind: "KeepIntent", target: { kind: "pending" } });
  });
});
