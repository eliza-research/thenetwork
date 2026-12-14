import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

describe("platform-municipal-link-http-string", () => {
  test("platform-municipal-link-http-string", () => {
    const now = Date.UTC(2026, 11, 14); const row = { guid: "e1", title: "Chess in the Park", location: "Bryant Park", link: "http://www.nycgovparks.org/events/chess", starttime: new Date(now + 86400000).toISOString() }; expect(parseMunicipalOpenDataRows([row], "nyc" as never, now, 10)[0]?.url).toBe("https://www.nycgovparks.org/events/chess");
    const row2 = { ...row, guid: "e2", link: "HTTPS://example.com/event" }; expect(parseMunicipalOpenDataRows([row2], "nyc" as never, now, 10)[0]?.url).toBe("HTTPS://example.com/event");
  });
});
