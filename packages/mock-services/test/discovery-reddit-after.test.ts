import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type RedditListing = {
  kind: string;
  data: {
    children: Array<{ kind: string; data: { id: string; subreddit: string; title: string } }>;
    after: string | null;
    before: string | null;
    dist: number;
  };
};

async function getRedditNew(
  server: MockServicesServer,
  session: string,
  query: string,
): Promise<RedditListing> {
  const res = await fetch(`${server.url}/discovery/reddit/r/nycmeetups/new.json${query}`, {
    headers: { "x-mock-session": session },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as RedditListing;
}

describe("Reddit discovery listing paging", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("page 1 returns the first slice with an after cursor", async () => {
    const page = await getRedditNew(server, "reddit-after-first", "?limit=2");
    expect(page.kind).toBe("Listing");
    expect(page.data.children).toHaveLength(2);
    expect(page.data.children.map((c) => c.data.id)).toEqual(["disc_rd_42_1", "disc_rd_42_2"]);
    expect(page.data.after).toBe("t3_disc_rd_42_2");
    expect(page.data.before).toBeNull();
    expect(page.data.dist).toBe(2);
  });

  test("after walks the whole listing once and then stops", async () => {
    const session = "reddit-after-walk";
    const seen = new Set<string>();
    let query = "?limit=2";
    let pages = 0;
    while (pages < 4) {
      const page = await getRedditNew(server, session, query);
      expect(page.data.children.length).toBeGreaterThan(0);
      expect(page.data.children.length).toBeLessThanOrEqual(2);
      expect(page.data.dist).toBe(page.data.children.length);
      for (const child of page.data.children) {
        expect(seen.has(child.data.id)).toBe(false);
        seen.add(child.data.id);
      }
      pages += 1;
      if (!page.data.after) break;
      query = `?limit=2&after=${encodeURIComponent(page.data.after)}`;
    }
    expect(pages).toBe(2);
    expect(seen.size).toBe(4);
    expect([...seen].sort()).toEqual(["disc_rd_42_1", "disc_rd_42_2", "disc_rd_42_3", "disc_rd_42_4"]);
  });

  test("the last page links back to the first one", async () => {
    const first = await getRedditNew(server, "reddit-after-last", "?limit=2");
    const second = await getRedditNew(
      server,
      "reddit-after-last",
      `?limit=2&after=${encodeURIComponent(first.data.after!)}`,
    );
    expect(second.data.children.map((c) => c.data.id)).toEqual(["disc_rd_42_3", "disc_rd_42_4"]);
    expect(second.data.after).toBeNull();
    expect(second.data.before).toBe("t3_disc_rd_42_3");
    const previous = await getRedditNew(server, "reddit-after-last", `?limit=2&before=${second.data.before}`);
    expect(previous.data).toEqual(first.data);
  });

  test("a middle page can be retrieved in either direction", async () => {
    const session = "reddit-roundtrip";
    const first = await getRedditNew(server, session, "?limit=1");
    const second = await getRedditNew(server, session, `?limit=1&after=${first.data.after}`);
    const third = await getRedditNew(server, session, `?limit=1&after=${second.data.after}`);
    const back = await getRedditNew(server, session, `?limit=1&before=${third.data.before}`);
    expect(back.data).toEqual(second.data);
  });

  test("an unknown after cursor restarts from the first page", async () => {
    const page = await getRedditNew(server, "reddit-after-unknown", "?limit=2&after=t3_nope_99");
    expect(page.data.children.map((c) => c.data.id)).toEqual(["disc_rd_42_1", "disc_rd_42_2"]);
    expect(page.data.after).toBe("t3_disc_rd_42_2");
  });

  test("a bare id after cursor advances the same way", async () => {
    const page = await getRedditNew(server, "reddit-after-bare", "?limit=2&after=disc_rd_42_2");
    expect(page.data.children.map((c) => c.data.id)).toEqual(["disc_rd_42_3", "disc_rd_42_4"]);
    expect(page.data.after).toBeNull();
  });
});
