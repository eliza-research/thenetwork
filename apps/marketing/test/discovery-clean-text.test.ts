import { describe, expect, test } from "vitest";
import { parseArxivAtom, parseHnStories, parseYoutubeRss } from "../src/discovery.ts";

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

describe("discovery XML entity decoding", () => {
  test("arXiv Atom text decodes entities once and keeps encoded angle brackets", () => {
    const leads = parseArxivAtom(
      `<feed><entry><id>http://arxiv.org/abs/2601.00001v1</id>` +
        `<title>Agents &lt;tag&gt; &amp;amp; &#8217;quoted&#x2019;</title>` +
        `<summary>Matching &lt;people&gt; &#8212; safely</summary>` +
        `<author><name>Ada &amp;lt;Lovelace&amp;gt;</name></author></entry></feed>`,
      "2026-12-08T00:00:00.000Z",
    );
    expect(leads).toHaveLength(1);
    expect(leads[0]!.title).toBe("Agents <tag> &amp; ’quoted’");
    expect(leads[0]!.summary).toBe("Matching <people> — safely");
    expect(leads[0]!.rawMeta?.primaryAuthor).toBe("Ada &lt;Lovelace&gt;");
  });

  test("YouTube RSS text decodes entities once and keeps CDATA literal", () => {
    const leads = parseYoutubeRss(
      `<feed><title>NYC &amp;amp; Vox</title><yt:channelId>UC123</yt:channelId><entry>` +
        `<yt:videoId>vid1</yt:videoId><yt:channelId>UC123</yt:channelId>` +
        `<title>Street &lt;interview&gt; &#8212; SoHo</title>` +
        `<link href="https://www.youtube.com/watch?v=vid1&amp;feature=share"/>` +
        `<author><name>Vox &amp;amp; Co</name></author>` +
        `<media:description><![CDATA[Literal &amp;lt; stays]]></media:description>` +
        `<media:statistics views="9000"/></entry></feed>`,
      "2026-12-08T00:00:00.000Z",
    );
    expect(leads).toHaveLength(1);
    expect(leads[0]!.title).toBe("Vox &amp; Co: Street <interview> — SoHo");
    expect(leads[0]!.summary).toBe("Literal &amp;lt; stays");
    expect(leads[0]!.sourceUrl).toBe("https://www.youtube.com/watch?v=vid1&feature=share");
  });
});
