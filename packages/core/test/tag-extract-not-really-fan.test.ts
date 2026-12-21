import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

function bouldering(text: string) {
  const res = extractTagsDeterministic(text, { lane: "Friend", isMinor: false });
  return res.tags.find(t => t.tagId === "interest:bouldering");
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
});
