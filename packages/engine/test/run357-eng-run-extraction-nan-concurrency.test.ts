import { describe, expect, test } from "vitest";
import { runExtraction } from "../src/packs/dating/clef-fit/features.ts";

describe("eng-run-extraction-nan-concurrency", () => {
  test("eng-run-extraction-nan-concurrency", async () => {
    const plan = { todo: [{ id: "p1", subject: { age: 30, ageVerified: true }, bytes: 3 }], skipped: { "no manifest row": [], "no consent reference": [], "not a verified adult": [], "flagged by a rater": [], cached: [], "over 4 MiB": [] } };
    const written: string[] = [];
    const out = await runExtraction(plan as never, { model: "clef", now: () => "2026-12-16", concurrency: Number.NaN, read: async () => ({ bytes: new Uint8Array([1]), sha256: "abc" }), source: { features: async () => [{ photoId: "p1", x: {}, confidence: 1 }] }, write: async row => { written.push(row.id); } });
    expect(out).toEqual({ done: 1, failed: 0 });
    expect(written).toEqual(["p1"]);
  });
});
