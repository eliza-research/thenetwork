import { describe, expect, test, vi } from "vitest";

const stepCall = vi.fn();
vi.mock("../src/api/stepPages.ts", () => ({ stepCall: (...args: unknown[]) => stepCall(...args) }));

import { readLanes } from "../src/api/lanes.ts";

const answer = (tags: unknown) => ({
  reached: true,
  status: 200,
  data: { hasAccount: true, held: false, enabledDomains: [], availableDomains: [], tags },
});

describe("lane tags", () => {
  test("the same tag in another case or padding is kept once", async () => {
    stepCall.mockResolvedValue(answer(["Art", " art ", "ART", "music"]));
    const read = await readLanes();
    expect(read.tags).toEqual(["Art", "music"]);
  });

  test("distinct tags keep their order", async () => {
    stepCall.mockResolvedValue(answer(["music", "art"]));
    const read = await readLanes();
    expect(read.tags).toEqual(["music", "art"]);
  });
});
