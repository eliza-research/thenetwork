import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("core-sms-timezone-city-zones", () => {
  test("core-sms-timezone-city-zones", () => {
    { expect(timeZoneLabel("America/Seattle")).toBe("Pacific time"); expect(timeZoneLabel("America/Atlanta")).toBe("Eastern time"); expect(timeZoneLabel("America/Boise")).toBe("Mountain time"); expect(timeZoneLabel("America/Minneapolis")).toBe("Central time"); expect(timeZoneLabel("America/Las_Vegas")).toBe("Pacific time"); }
    { expect(timeZoneLabel("America/New_York")).toBe("Eastern time"); expect(timeZoneLabel("America/Los_Angeles")).toBe("Pacific time"); }
  });
});
