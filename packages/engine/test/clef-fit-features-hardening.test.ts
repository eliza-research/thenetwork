import { describe, expect, test } from "vitest";
import {
  CLEF_TOKENS_PER_PHOTO,
  estimateCost,
  planExtraction,
  runExtraction,
  type ManifestRow,
} from "../src/packs/love/clef-fit/features.ts";

describe("clef-fit features hardening", () => {
  test("CLEF_TOKENS_PER_PHOTO and its image tuple are frozen", () => {
    expect(Object.isFrozen(CLEF_TOKENS_PER_PHOTO)).toBe(true);
    expect(Object.isFrozen(CLEF_TOKENS_PER_PHOTO.image)).toBe(true);
  });

  test("estimateCost rejects negative, non-integer, NaN photos and unknown/prototype models", () => {
    expect(() => estimateCost(-1, "clef")).toThrow(RangeError);
    expect(() => estimateCost(Number.NaN, "clef")).toThrow(RangeError);
    expect(() => estimateCost(1.5, "clef")).toThrow(RangeError);
    expect(() => estimateCost(10, "toString" as never)).toThrow(RangeError);
    expect(estimateCost(0, "clef").usd).toEqual([0, 0]);
  });

  test("planExtraction separates invalid/zero/NaN byte sizes from over-4-MiB files and deduplicates duplicate photo ids", () => {
    const manifest = new Map<string, ManifestRow>([
      ["p_zero", { photo: "p_zero", subject: "s0", age: 26, ageVerified: true, consent: "c-0" }],
      ["p_nan", { photo: "p_nan", subject: "s1", age: 26, ageVerified: true, consent: "c-1" }],
      ["p_neg", { photo: "p_neg", subject: "s2", age: 26, ageVerified: true, consent: "c-2" }],
      ["p_big", { photo: "p_big", subject: "s4", age: 26, ageVerified: true, consent: "c-4" }],
      ["p_dup", { photo: "p_dup", subject: "s3", age: 26, ageVerified: true, consent: "c-3" }],
    ]);
    const plan = planExtraction(
      [
        { id: "p_zero", bytes: 0 },
        { id: "p_nan", bytes: Number.NaN },
        { id: "p_neg", bytes: -10 },
        { id: "p_big", bytes: 4 * 1024 * 1024 + 1 },
        { id: "p_dup", bytes: 1024 },
        { id: "p_dup", bytes: 1024 },
      ],
      manifest,
      { model: "clef" },
    );
    expect(plan.todo.map(t => t.id)).toEqual(["p_dup"]);
    expect(plan.skipped["invalid size"].sort()).toEqual(["p_nan", "p_neg", "p_zero"]);
    expect(plan.skipped["over 4 MiB"]).toEqual(["p_big"]);
  });

  test("runExtraction handles NaN/Infinity concurrency, enforces actual read byte limit, and verifies photoId match", async () => {
    const written: string[] = [];
    const plan = {
      todo: [
        { id: "p_ok", subject: { age: 25, ageVerified: true }, bytes: 100 },
        { id: "p_big", subject: { age: 25, ageVerified: true }, bytes: 100 },
        { id: "p_mismatch", subject: { age: 25, ageVerified: true }, bytes: 100 },
        { id: "p_minor", subject: { age: 17, ageVerified: true }, bytes: 100 },
      ],
      skipped: { "no manifest row": [], "no consent reference": [], "not a verified adult": [], "flagged by a rater": [], cached: [], "invalid size": [], "over 4 MiB": [] },
    };
    const res = await runExtraction(plan, {
      model: "clef",
      concurrency: Number.NaN,
      now: () => "2026-12-21T00:00:00Z",
      read: async (id) => ({
        bytes: id === "p_big" ? new Uint8Array(4 * 1024 * 1024 + 1) : new Uint8Array(16),
        sha256: `sha_${id}`,
      }),
      source: {
        features: async (_subject, photos) => {
          const pid = photos[0]!.id;
          return [{ photoId: pid === "p_mismatch" ? "wrong_id" : pid, x: { a: 1 }, confidence: 0.9 }];
        },
      },
      write: async (row) => { written.push(row.id); },
    });
    expect(written).toEqual(["p_ok"]);
    expect(res).toEqual({ done: 1, failed: 3 });

    // Infinity concurrency must not throw RangeError
    const resInf = await runExtraction(
      { ...plan, todo: [plan.todo[0]!] },
      {
        model: "clef",
        concurrency: Number.POSITIVE_INFINITY,
        now: () => "2026-12-21T00:00:00Z",
        read: async () => ({ bytes: new Uint8Array(16), sha256: "sha_ok" }),
        source: { features: async () => [{ photoId: "p_ok", x: { a: 1 }, confidence: 0.9 }] },
        write: async () => {},
      },
    );
    expect(resInf).toEqual({ done: 1, failed: 0 });
  });
});
