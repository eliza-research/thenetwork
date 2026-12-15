import { describe, expect, test } from "vitest";
import { hasWorkIntroChannel, inferDomain } from "../src/apps.ts";

describe("inferDomain work-intro channel", () => {
  test("NoChannel says there is no channel, so it does not make a domain business", () => {
    expect(inferDomain({ app: "friends", category: "social", workIntroChannel: "NoChannel" })).toBe("friendship");
    expect(inferDomain({ app: "ntwrk", workIntroChannel: "no_channel" })).toBe("friendship");
    expect(inferDomain({ workIntroChannel: null })).toBe("friendship");
    expect(inferDomain({ workIntroChannel: "" })).toBe("friendship");
    expect(inferDomain({ workIntroChannel: "  " })).toBe("friendship");
  });

  test("a stated channel still makes a domain business", () => {
    expect(inferDomain({ workIntroChannel: "WarmEmail" })).toBe("business");
    expect(inferDomain({ workIntroChannel: "scheduled_video" })).toBe("business");
    expect(inferDomain({ workIntroChannel: "RelayShare" })).toBe("business");
    expect(hasWorkIntroChannel("WarmEmail")).toBe(true);
    expect(hasWorkIntroChannel("NoChannel")).toBe(false);
    expect(hasWorkIntroChannel(undefined)).toBe(false);
  });
});
