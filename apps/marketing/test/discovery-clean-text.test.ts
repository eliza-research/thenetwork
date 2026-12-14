import { describe, expect, test } from "vitest";
import { parseEventbriteEvents, parseHnStories } from "../src/discovery.ts";

describe("discovery cleanText entity decoding", () => {
  test("double-encoded entities decode once, not twice", () => {
    const leads = parseHnStories(
      {
        hits: [
          {
            objectID: "1",
            title: "NYC &amp;lt;tag&amp;gt; &amp;amp; more",
            author: "someone",
            points: 0,
            num_comments: 0,
          },
          {
            objectID: "2",
            title: "NYC a &lt; b &amp; c",
            author: "someone",
            points: 0,
            num_comments: 0,
          },
        ],
      },
      "2026-12-08T00:00:00.000Z",
    );
    expect(leads.map((lead) => lead.title)).toEqual([
      "NYC &lt;tag&gt; &amp; more",
      "NYC a < b & c",
    ]);
  });
});

describe("discovery Eventbrite API event shape", () => {
  test("reads the start datetime-tz object and expanded venue object", () => {
    const leads = parseEventbriteEvents(
      JSON.stringify({
        events: [
          {
            id: "123",
            name: { text: "Brooklyn Founders Salon", html: "Brooklyn Founders Salon" },
            url: "https://www.eventbrite.com/e/brooklyn-founders-salon-tickets-123",
            start: {
              timezone: "America/New_York",
              local: "2026-12-20T19:00:00",
              utc: "2026-12-21T00:00:00Z",
            },
            venue: {
              name: "Brooklyn Expo Center",
              address: { city: "Brooklyn", localized_address_display: "72 Noble St, Brooklyn, NY" },
            },
          },
          {
            id: "124",
            name: "Plain String Event",
            url: "https://www.eventbrite.com/e/plain-string-event-tickets-124",
            start: "2026-12-22T19:00:00",
            venue: "Queens Hall",
          },
        ],
      }),
      "2026-12-14T00:00:00.000Z",
    );
    expect(leads).toHaveLength(2);
    expect(leads[0]?.summary).toBe("Brooklyn Expo Center (2026-12-21T00:00:00Z)");
    expect(leads[0]?.rawMeta?.venue).toBe("Brooklyn Expo Center");
    expect(leads[1]?.summary).toBe("Queens Hall (2026-12-22T19:00:00)");
  });
});
