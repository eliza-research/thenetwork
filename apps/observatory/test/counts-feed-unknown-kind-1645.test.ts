import { expect, test } from "vitest";
import { shapeDelta } from "../src/shape.ts";
import type { ObsFeedItem } from "../src/types.ts";

test("a counts feed item of an unknown kind reads as generic activity, not undefined", () => {
  const item = { seq: 1, t: 0, kind: "brand_new_kind", text: "Maya did a private thing", members: ["m1", "m2"] } as unknown as ObsFeedItem;
  const shaped = shapeDelta({ feed: [item] } as never, "counts", false);
  expect(shaped.feed?.[0]?.text).toBe("Network activity (2 members)");
  const single = shapeDelta({ feed: [{ ...item, members: ["m1"] }] } as never, "counts", false);
  expect(single.feed?.[0]?.text).toBe("Network activity");
});
