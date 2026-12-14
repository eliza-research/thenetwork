import { describe, expect, test } from "vitest";
import { friendsProbeText } from "../src/packs/friendship/copy.ts";

describe("eng-friends-probe-blank-parts", () => {
  test("eng-friends-probe-blank-parts", () => {
    const ctx = { lane: "friends", kind: "group", when: "Saturday", othersCount: 1 }; const text = friendsProbeText(ctx, " ", " ", " "); expect(text).toContain("hang out"); expect(text).not.toContain("into ."); expect(text).not.toContain("near ?");
    expect(friendsProbeText(ctx, "coffee", "chess", "Brooklyn")).toContain("coffee"); expect(friendsProbeText(ctx, "coffee", "chess", "Brooklyn")).toContain("near Brooklyn");
  });
});
