import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

describe("core-extract-dislike", () => {
  test("core-extract-dislike", () => {
    { expect(extractTagsDeterministic("I dislike climbing", { lane: "Friend", isMinor: false } as never).tags[0]?.polarity).toBe("avoids"); expect(extractTagsDeterministic("I detest yoga", { lane: "Friend", isMinor: false } as never).tags[0]?.polarity).toBe("avoids"); }
    { expect(extractTagsDeterministic("I love climbing", { lane: "Friend", isMinor: false } as never).tags[0]?.polarity).toBe("has"); }
  });
});
