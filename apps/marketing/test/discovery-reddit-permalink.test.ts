import { describe, expect, test } from "vitest";
import { parseRedditFeed } from "../src/discovery.ts";

function leadWithPermalink(permalink: string) {
  const leads = parseRedditFeed(
    {
      data: {
        children: [
          {
            data: {
              id: "abc",
              subreddit: "nyc",
              title: "NYC meetup this weekend",
              permalink,
              author: "someone",
              score: 10,
              num_comments: 2,
            },
          },
        ],
      },
    },
    "2026-12-14T00:00:00.000Z",
  );
  expect(leads).toHaveLength(1);
  return leads[0]!;
}

describe("parseRedditFeed permalink", () => {
  test("a normal permalink path stays on reddit.com", () => {
    expect(leadWithPermalink("/r/nyc/comments/abc/nyc_meetup/").sourceUrl).toBe(
      "https://www.reddit.com/r/nyc/comments/abc/nyc_meetup/",
    );
  });

  test("a permalink that would rewrite the authority falls back to the subreddit", () => {
    // "@host" turns www.reddit.com into userinfo; ".host" turns it into a
    // subdomain of the attacker's host; a bare host glues onto the origin.
    for (const permalink of ["@evil.example/x", ".evil.example/x", "evil.example/x"]) {
      expect(leadWithPermalink(permalink).sourceUrl).toBe("https://www.reddit.com/r/nyc");
    }
  });
});
