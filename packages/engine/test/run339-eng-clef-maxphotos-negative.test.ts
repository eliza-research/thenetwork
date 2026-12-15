import { describe, expect, test } from "vitest";
import { WorkersAIClefRater } from "../src/packs/dating/clef.ts";

describe("eng-clef-maxphotos-negative", () => {
  test("eng-clef-maxphotos-negative", async () => {
    const fetch = async () => ({ ok: true, status: 200, json: async () => ({ success: true, result: { answers: {} } }) });
    const photos = [{ id: "a", bytes: new Uint8Array([1]) }, { id: "b", bytes: new Uint8Array([2]) }] as never[];
    const neg = new WorkersAIClefRater({ token: "t", accountId: "a", maxPhotos: -1, fetch: fetch as never });
    expect(await neg.features({ age: 30 }, photos)).toEqual([]);
    const nan = new WorkersAIClefRater({ token: "t", accountId: "a", maxPhotos: NaN, fetch: fetch as never });
    expect((await nan.features({ age: 30 }, photos)).length).toBe(2);
  });
});
