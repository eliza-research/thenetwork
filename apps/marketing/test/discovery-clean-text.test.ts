import { describe, expect, test } from "vitest";
import { parseHnStories, parseProPublicaNonprofits } from "../src/discovery.ts";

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

describe("discovery ProPublica EIN normalization", () => {
  test("keeps the canonical nine-digit EIN when the API integer drops leading zeros", () => {
    const leads = parseProPublicaNonprofits(
      {
        organizations: [
          {
            ein: 10165097,
            strein: "01-0165097",
            name: "Leading Zero Foundation",
            city: "New York",
            state: "NY",
          },
          {
            ein: 1234567,
            name: "Integer Only Foundation",
            city: "New York",
            state: "NY",
          },
          {
            ein: 131710957,
            strein: "13-1710957",
            name: "Ordinary Foundation",
            city: "New York",
            state: "NY",
          },
        ],
      },
      "2026-12-14T00:00:00.000Z",
    );
    expect(leads.map((lead) => lead.dedupeKey)).toEqual([
      "irs_990:010165097",
      "irs_990:001234567",
      "irs_990:131710957",
    ]);
    expect(leads.map((lead) => lead.contactHint)).toEqual([
      "ein:010165097",
      "ein:001234567",
      "ein:131710957",
    ]);
    expect(leads[0]?.sourceUrl).toBe(
      "https://projects.propublica.org/nonprofits/organizations/010165097",
    );
  });
});
