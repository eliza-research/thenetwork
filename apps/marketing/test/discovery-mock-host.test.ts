import { describe, expect, test } from "vitest";
import { wrapFetchForMockDiscovery } from "../src/discovery.ts";

describe("wrapFetchForMockDiscovery host matching", () => {
  const calls: string[] = [];
  const baseFetch = ((input: string | URL | Request) => {
    calls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    return Promise.resolve(new Response("{}"));
  }) as typeof fetch;
  const wrapped = wrapFetchForMockDiscovery(baseFetch, {
    NODE_ENV: "test",
    MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4311",
  });

  test("maps exact and subdomain hosts", async () => {
    await wrapped("https://oauth.reddit.com/r/nyc");
    await wrapped("https://www.eventbrite.co.uk/d/nyc/events/");
    expect(calls).toEqual([
      "http://127.0.0.1:4311/discovery/reddit/r/nyc",
      "http://127.0.0.1:4311/discovery/eventbrite/d/nyc/events/",
    ]);
  });

  test.each([
    "https://notreddit.com/r/nyc",
    "https://reddit.com.evil.example/r/nyc",
    "https://api.github.com.evil.example/users/x",
    "https://eventbrite.evil.example/d/nyc/events/",
  ])("blocks lookalike host %s", async (url) => {
    await expect(wrapped(url)).rejects.toThrow(/Blocked unmapped external discovery host/);
  });
});
