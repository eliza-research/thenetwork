import { describe, expect, it } from "vitest";
import { extractCofounderDetails } from "../src/classify.ts";

describe("cofounder weekends/onsite cues", () => {
  it("reads weekends-only and onsite-only", () => {
    expect(extractCofounderDetails("weekends only for now").commitment).toBe("nights_and_weekends");
    expect(extractCofounderDetails("onsite only please").remoteOk).toBe(false);
    expect(extractCofounderDetails("on-site only").remoteOk).toBe(false);
    expect(extractCofounderDetails("nights and weekends").commitment).toBe("nights_and_weekends");
    expect(extractCofounderDetails("remote ok").remoteOk).toBe(true);
  });
});
