import { describe, expect, test } from "vitest";
import { toCoreWorkIntroChannel } from "../src/sources/real.ts";

describe("toCoreWorkIntroChannel separator spellings", () => {
  test("hyphen, space and dot spellings map like underscore and squashed forms", () => {
    expect(toCoreWorkIntroChannel("warm-email")).toBe("WarmEmail");
    expect(toCoreWorkIntroChannel("Warm Email")).toBe("WarmEmail");
    expect(toCoreWorkIntroChannel("scheduled.video")).toBe("ScheduledVideo");
    expect(toCoreWorkIntroChannel("relay--share")).toBe("RelayShare");
    expect(toCoreWorkIntroChannel(" no channel ")).toBe("NoChannel");
  });
  test("canonical and unknown values are unchanged", () => {
    expect(toCoreWorkIntroChannel("warm_email")).toBe("WarmEmail");
    expect(toCoreWorkIntroChannel("warmemail")).toBe("WarmEmail");
    expect(toCoreWorkIntroChannel("carrier_pigeon")).toBeUndefined();
    expect(toCoreWorkIntroChannel(null)).toBeUndefined();
    expect(toCoreWorkIntroChannel(undefined)).toBeUndefined();
  });
});
