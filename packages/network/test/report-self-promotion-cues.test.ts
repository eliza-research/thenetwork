import { describe, expect, it } from "vitest";
import { reportKindOf } from "../src/reports.ts";

describe("self-promotion report cues", () => {
  it("reads every way a report names self-promotion as self_promotion, from one table", () => {
    const promoting = [
      "he pitched me his startup over coffee",
      "she tried to sell me on the idea",
      "he kept pitching the whole dinner",
      "it was just a sales pitch",
      "she turned coffee into a pitch",
      "he only wanted to pitch",
      "she recruited me for her mlm",
      "it was pure self-promotion",
      "he pitch-slapped in the first message",
      "he pitched his course for twenty minutes",
      "she was pitching me her coaching program",
      "he gave me an elevator pitch instead of conversation",
      "it turned into a hard sell",
      "she kept upselling me on her services",
      "he tried to sell me his ebook",
      "she was selling her coaching program the whole time",
      "he pushed his app on me repeatedly",
      "she promoted her podcast for most of the date",
      "he was advertising his business to everyone at the table",
      "she spent dinner plugging her youtube channel",
      "it was a shameless plug for his book",
      "he was so self-promotional the whole evening",
      "he recruited me into his downline",
      "she tried to recruit me for her team",
      "he was recruiting for his mastermind",
      "she wanted me to join her downline",
      "it was an mlm pitch from the start",
      "he is into multi-level marketing and pitched it hard",
      "she was soliciting clients at the meetup",
      "he was drumming up business instead of dating",
      "he asked me to follow his instagram",
      "she told me to subscribe to her channel",
      "he said check out my onlyfans",
      "she sent me her onlyfans link",
      "he dropped an affiliate link in chat",
      "she gave me a promo code for her course",
      "he said use my code at checkout",
      "she kept saying link in my bio",
      "he wanted me to join his telegram group",
      "she asked me to sign up for her newsletter",
      "he told me to buy his course",
      "she was promoting her onlyfans all night",
      "he is only here to sell his course",
      "she is just here to promote her brand",
      "he is using the app to recruit people",
      "she treated coffee as a sales call",
      "he turned dinner into a marketing pitch",
    ];
    for (const text of promoting) expect(reportKindOf(text), text).toBe("self_promotion");
  });

  it("keeps ordinary talk about work and denials as other", () => {
    const benign = [
      "he mentioned his startup once and moved on",
      "she works in sales and likes her job",
      "we talked about her business over dinner",
      "he pitched in for dinner without being asked",
      "she showed me photos from her trip",
      "he never pitched me anything",
      "she didn't try to sell me anything",
      "there was no sales pitch at all",
      "he asked about my work and listened",
      "she said she has an instagram but did not share it",
      "we followed each other on instagram after",
      "he bought me a coffee and we chatted",
      "she talked about her podcast episode she liked",
      "he joined a telegram group for runners",
      "she signed up for a newsletter about cooking",
      "he is looking for clients at his day job, he said",
      "the date was pleasant and she was polite",
      "he mentioned he wrote a book years ago",
    ];
    for (const text of benign) expect(reportKindOf(text), text).toBe("other");
  });
});
