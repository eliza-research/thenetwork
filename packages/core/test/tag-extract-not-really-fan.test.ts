import { describe, expect, test } from "vitest";
import { directedTagAffinityPm } from "../src/tags/affinity.ts";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

function tagsOf(text: string) {
  return extractTagsDeterministic(text, { lane: "Friend", isMinor: false }).tags;
}

function tagOf(text: string, tagId: string) {
  return tagsOf(text).find(t => t.tagId === tagId);
}

function bouldering(text: string) {
  return tagOf(text, "interest:bouldering");
}

describe("extractTagsDeterministic negated interest phrases", () => {
  test("not really a fan of reads as avoids, like not a fan of", () => {
    expect(bouldering("I'm not a fan of bouldering")?.polarity).toBe("avoids");
    expect(bouldering("I'm not really a fan of bouldering")?.polarity).toBe("avoids");
    expect(bouldering("I'm not really a fan of bouldering")?.filterMode).toBe("hard");
    expect(bouldering("I am not in any way into bouldering")?.polarity).toBe("avoids");
    expect(bouldering("I'm not really keen on bouldering")?.polarity).toBe("avoids");
  });

  test("positive and distant-negation controls stay has", () => {
    expect(bouldering("I'm really a fan of bouldering")?.polarity).toBe("has");
    expect(bouldering("I am really into bouldering")?.polarity).toBe("has");
    expect(bouldering("I don't like dogs and I really love bouldering")?.polarity).toBe("has");
  });

  test("paired cases: a bare alias joined by or inherits the refusal, a loved second interest does not", () => {
    const bothRefused = "I'm not really a fan of bouldering or pottery";
    expect(bouldering(bothRefused)?.polarity).toBe("avoids");
    expect(tagOf(bothRefused, "interest:ceramics")?.polarity).toBe("avoids");
    expect(tagOf(bothRefused, "interest:ceramics")?.filterMode).toBe("hard");

    const mixed = "I'm not really a fan of bouldering, but I love pottery";
    expect(bouldering(mixed)?.polarity).toBe("avoids");
    expect(tagOf(mixed, "interest:ceramics")?.polarity).toBe("has");

    const newPredicate = "I'm not really a fan of bouldering or I love pottery";
    expect(bouldering(newPredicate)?.polarity).toBe("avoids");
    expect(tagOf(newPredicate, "interest:ceramics")?.polarity).toBe("has");

    const bothLiked = "I'm really a fan of bouldering or pottery";
    expect(bouldering(bothLiked)?.polarity).toBe("has");
    expect(tagOf(bothLiked, "interest:ceramics")?.polarity).toBe("has");
  });

  test("comma stops inheritance, a chained or-list inherits through the list end", () => {
    const comma = "I'm not really a fan of bouldering, or pottery";
    expect(bouldering(comma)?.polarity).toBe("avoids");
    expect(tagOf(comma, "interest:ceramics")?.polarity).toBe("has");

    const chained = "I'm not really a fan of bouldering or pottery or hiking";
    expect(bouldering(chained)?.polarity).toBe("avoids");
    expect(tagOf(chained, "interest:ceramics")?.polarity).toBe("avoids");
    expect(tagOf(chained, "interest:hiking")?.polarity).toBe("avoids");
    expect(tagOf(chained, "interest:hiking")?.filterMode).toBe("hard");
  });

  test("refused interest drops directed affinity to zero instead of matching", () => {
    const boulderingRec = tagsOf("I love bouldering");
    const potteryRec = tagsOf("I love pottery");

    const positive = directedTagAffinityPm(tagsOf("I'm really a fan of bouldering"), boulderingRec, undefined, "Friend");
    expect(positive.scorePm).toBe(1000);
    expect(positive.matchedTags).toContain("interest:bouldering");

    const refused = directedTagAffinityPm(tagsOf("I'm not really a fan of bouldering"), boulderingRec, undefined, "Friend");
    expect(refused.scorePm).toBe(0);
    expect(refused.matchedTags).toEqual([]);

    const mixed = directedTagAffinityPm(
      tagsOf("I'm not really a fan of bouldering, but I love pottery"),
      potteryRec,
      undefined,
      "Friend",
    );
    expect(mixed.scorePm).toBe(1000);
    expect(mixed.matchedTags).toContain("interest:ceramics");

    const bothRefused = directedTagAffinityPm(
      tagsOf("I'm not really a fan of bouldering or pottery"),
      potteryRec,
      undefined,
      "Friend",
    );
    expect(bothRefused.scorePm).toBe(0);
    expect(bothRefused.matchedTags).toEqual([]);
  });
});
