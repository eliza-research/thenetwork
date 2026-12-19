import { describe, expect, test } from "vitest";
import { parseMunicipalOpenDataRows } from "../src/external-recs/municipal.ts";

const START_MS = Date.UTC(2026, 10, 15, 14, 0, 0);
const urlFor = (link: unknown) => parseMunicipalOpenDataRows([{
  event_id: "nyc-1",
  event_name: "Chess Morning",
  description: "Free public event.",
  location: "Riverside Park",
  start_time: "2026-11-17T15:00:00Z",
  link,
}], "nyc", START_MS, 10)[0]!.url;

describe("municipal row links", () => {
  test("a credentialed or malformed https link falls back to the city page", () => {
    expect(urlFor("https://user:pass@evil.example/x")).toBe("https://www.nycgovparks.org/events");
    expect(urlFor("https://exa mple.example/x")).toBe("https://www.nycgovparks.org/events");
    expect(urlFor({ url: "https://user@evil.example/x" })).toBe("https://www.nycgovparks.org/events");
  });

  test("a well-formed https link passes, and the parks http link keeps its query", () => {
    expect(urlFor("https://example.org/events/1")).toBe("https://example.org/events/1");
    expect(urlFor({ url: "http://nycgovparks.org/events?date=2026-11-17" }))
      .toBe("https://www.nycgovparks.org/events?date=2026-11-17");
    expect(urlFor("http://nycgovparks.org/events?date=2026-11-17"))
      .toBe("https://www.nycgovparks.org/events?date=2026-11-17");
  });
});
