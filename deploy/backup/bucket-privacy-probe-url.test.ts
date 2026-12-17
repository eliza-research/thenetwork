import { describe, expect, test } from "vitest";
import { assertBucketPrivate } from "./lib.ts";
import { fakeBucket } from "./test-fixture.ts";

describe("backup bucket privacy probe URL", () => {
  test("the probe GETs the exact probe object even when the base or prefix carries URL-reserved characters", async () => {
    const b = await fakeBucket("ntwrk-backups-probe-url");
    try {
      const seen: string[] = [];
      const fakeFetch: typeof fetch = async (input) => {
        seen.push(String(input));
        return new Response("refused", { status: 403 });
      };
      const env = {
        ...b.env,
        BACKUP_PUBLIC_PROBE_URLS: "https://pub.example.r2.dev/base?token=abc#section",
      };
      await assertBucketPrivate({ prefix: "postgres/production #1", env, fetch: fakeFetch });

      expect(seen).toHaveLength(2);
      const [s3Probe, publicProbe] = seen.map((url) => new URL(url));
      // A fragment or query in the spelling must not swallow the probe key:
      // a GET of some other URL answers 404, which the check reads as private.
      for (const probe of [s3Probe!, publicProbe!]) {
        expect(probe.search).toBe("");
        expect(probe.hash).toBe("");
        expect(decodeURIComponent(probe.pathname)).toMatch(
          /\/postgres\/production #1\/privacy-probe-[0-9a-f]+\.txt$/,
        );
      }
      expect(decodeURIComponent(s3Probe!.pathname)).toContain("/ntwrk-backups-probe-url/postgres/");
      expect(decodeURIComponent(publicProbe!.pathname)).toContain("/base/postgres/");
      expect([...b.objects.keys()]).toEqual([]);
    } finally {
      await b.stop();
    }
  });
});
