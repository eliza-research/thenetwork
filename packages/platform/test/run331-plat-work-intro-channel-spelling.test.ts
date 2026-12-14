import { describe, expect, test } from "vitest";
import { workIntroChannelToDb } from "../src/venue-store.ts";

describe("plat-work-intro-channel-spelling", () => {
  test("plat-work-intro-channel-spelling", () => {
    expect(workIntroChannelToDb("warm-email" as never)).toBe("warm_email"); expect(workIntroChannelToDb("Scheduled Video" as never)).toBe("scheduled_video"); expect(() => workIntroChannelToDb("constructor" as never)).toThrow(RangeError);
    expect(workIntroChannelToDb("WarmEmail")).toBe("warm_email");
  });
});
