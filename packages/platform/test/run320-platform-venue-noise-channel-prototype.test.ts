import { describe, expect, test } from "vitest";
import { noiseLevelFromDb, workIntroChannelToDb } from "../src/venue-store.ts";

describe("platform-venue-noise-channel-prototype", () => {
  test("platform-venue-noise-channel-prototype", () => {
    expect(noiseLevelFromDb("constructor")).toBe("conversational");
    expect(noiseLevelFromDb(" Loud ")).toBe("loud");
    expect(workIntroChannelToDb("constructor" as never)).toBeUndefined();
    expect(workIntroChannelToDb("WarmEmail" as never)).toBe("warm_email");
  });
});
