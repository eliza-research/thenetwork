import { describe, expect, it } from "vitest";
import { APP_REASONS, appReason, consoleApps, toNetworkReason } from "../src/apps.ts";

describe("console app reasons", () => {
  it("still lists each app with its mapped reasons", () => {
    const apps = consoleApps();
    expect(apps.map(app => app.id)).toEqual(["ntwrk", "slop", "peon", "friends"]);
    expect(apps.every(app => app.reasons.length === 8)).toBe(true);
    expect(toNetworkReason("slop", "preference_mismatch", "not a fit")).toEqual({ reason: "weak_reason", note: "[preference_mismatch] not a fit" });
  });
  it("cannot be rewritten through consoleApps or APP_REASONS", () => {
    const slop = consoleApps().find(app => app.id === "slop")!;
    expect(() => { slop.reasons.push({ code: "invented", label: "Invented", base: "other" }); }).toThrow(TypeError);
    expect(() => { slop.reasons[0]!.label = "Changed"; }).toThrow(TypeError);
    expect(() => { APP_REASONS.slop = []; }).toThrow(TypeError);
    expect(consoleApps().find(app => app.id === "slop")?.reasons).toHaveLength(8);
    expect(appReason("slop", "weak_reason")?.label).toBe("Weak reason");
    expect(appReason("slop", "invented")).toBeUndefined();
  });

});
