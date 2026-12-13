import { describe, expect, it } from "vitest";
import { parseOptOut, readAppLeaveName } from "../src/replies.ts";

describe("readAppLeaveName sign-me-out form", () => {
  it("reads sign/log me out of an app as leaving that app", () => {
    expect(readAppLeaveName("sign me out of slop")?.name).toBe("slop");
    expect(readAppLeaveName("log me out of slop")?.name).toBe("slop");
    expect(parseOptOut("sign me out of slop", { apps: ["slop"] })).toEqual({ match: "likely", scope: "app", lang: "en" });
  });
  it("controls: signing up is not a leave", () => {
    expect(readAppLeaveName("sign me up for slop")).toBeUndefined();
    expect(readAppLeaveName("leave slop")?.name).toBe("slop");
  });
});
