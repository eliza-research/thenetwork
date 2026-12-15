import { describe, expect, test } from "vitest";
import { timeZoneLabel } from "../src/smsCopy.ts";

describe("core-sms-timezone-atlantic-alaska", () => {
  test("core-sms-timezone-atlantic-alaska", () => {
    { expect(timeZoneLabel("America/Juneau")).toBe("Alaska time"); expect(timeZoneLabel("America/Halifax")).toBe("Atlantic time"); expect(timeZoneLabel("America/Puerto_Rico")).toBe("Atlantic time"); expect(timeZoneLabel("America/St_Johns")).toBe("Newfoundland time"); expect(timeZoneLabel("Pacific/Pago_Pago")).toBe("Samoa time"); expect(timeZoneLabel("America/Kentucky/Louisville")).toBe("Eastern time"); expect(timeZoneLabel("America/Menominee")).toBe("Central time"); }
    { expect(timeZoneLabel("America/New_York")).toBe("Eastern time"); expect(timeZoneLabel("America/Anchorage")).toBe("Alaska time"); }
  });
});
