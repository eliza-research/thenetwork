import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type MeetupKeyword = { data: { keywordSearch: { edges: unknown[] } } };
type MeetupEvent = { data: { eventSearch: { edges: unknown[] } } };

describe("Meetup discovery GraphQL first", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  async function postMeetup(session: string, body: Record<string, unknown>): Promise<unknown> {
    const res = await fetch(`${server.url}/discovery/meetup?city=nyc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mock-session": session },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
    return res.json();
  }

  test("keywordSearch honors variables.first", async () => {
    const json = (await postMeetup("meetup-first-kw", {
      query: "query SearchPublicEvents($first: Int!) { keywordSearch(filter: { source: EVENTS }, input: { first: $first }) { edges { node { result { id } } } } }",
      variables: { query: "New York", lat: 40.7128, lon: -74.006, first: 1 },
    })) as MeetupKeyword;
    expect(json.data.keywordSearch.edges).toHaveLength(1);
  });

  test("eventSearch honors variables.input.first", async () => {
    const json = (await postMeetup("meetup-first-ev", {
      query: "query { eventSearch { edges { node { id } } } }",
      variables: { input: { first: 2 } },
    })) as MeetupEvent;
    expect(json.data.eventSearch.edges).toHaveLength(2);
  });

  test("without first the default page is unchanged", async () => {
    const json = (await postMeetup("meetup-first-default", {
      query: "query { keywordSearch { edges { node { result { id } } } } }",
    })) as MeetupKeyword;
    expect(json.data.keywordSearch.edges).toHaveLength(3);
  });
});
