// spec/photosMinePage.md, "The open answer decides between the list, the empty list, a closed link and a retry"
import { afterEach, describe, expect, it, vi } from "vitest";
import { openHoldings, takeBackShare } from "../src/api/photosMine.ts";

const answerWith = (data: Record<string, unknown>) => {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    status: 200,
    headers: { get: () => null },
    json: async () => data,
  })));
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("padded holdings readings", () => {
  it("a padded mine purpose still lists the photos", async () => {
    for (const purpose of [" mine ", "\tmine\n", "mine"]) {
      answerWith({ purpose, photos: [] });
      const { answer, photos } = await openHoldings("token");
      expect(answer.kind).toBe("OpenListed");
      expect(photos).toEqual([]);
    }
  });

  it("another, capitalised, blank or non-string purpose is still unavailable", async () => {
    for (const purpose of ["view", "Mine", "mine now", "  ", "", undefined, null, 42]) {
      answerWith({ purpose, photos: [] });
      const { answer } = await openHoldings("token");
      expect(answer.kind).toBe("OpenUnavailable");
    }
  });

  it("a padded take-back state reads as the state it names", async () => {
    answerWith({ state: " taken_back " });
    expect(await takeBackShare("token", "ref")).toBe("TakeBackDone");
    answerWith({ state: "\tnothing_open\n" });
    expect(await takeBackShare("token", "ref")).toBe("TakeBackNothingOpen");
    answerWith({ state: "taken_back" });
    expect(await takeBackShare("token", "ref")).toBe("TakeBackDone");
  });

  it("a capitalised, two-word, blank or non-string state still fails", async () => {
    for (const state of ["Taken_back", "taken back", "  ", "", undefined, null, 42, ["taken_back"]]) {
      answerWith({ state });
      expect(await takeBackShare("token", "ref")).toBe("TakeBackFailed");
    }
  });
});
