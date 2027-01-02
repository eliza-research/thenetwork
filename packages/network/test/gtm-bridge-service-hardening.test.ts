import { describe, expect, test } from "vitest";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import {
  GTM_BRIDGE_PATHS,
  GTM_K_ANONYMITY_FLOOR,
  signGtmBridgeHeaders,
} from "@thenetwork/core/svc/gtm-bridge";
import {
  handleGtmBridgeRequest,
  ingestGtmSuppressions,
  queryGtmAttributionSummary,
  queryGtmSupplyDeficits,
} from "../service/gtm-bridge.ts";

const NOW = Date.UTC(2026, 11, 22, 2, 0, 0);
const NOW_S = Math.floor(NOW / 1000);
const SECRET = "gtm-bridge-hardening-secret-0123456789abcdef";

function emptySql(): SQL {
  const fn = Object.assign(
    async () => [],
    {
      begin: async <T>(cb: (tx: unknown) => Promise<T>) => cb(fn),
      array: (x: unknown[]) => x,
    },
  );
  return fn as unknown as SQL;
}

describe("service/gtm-bridge hardening", () => {
  test("queryGtmSupplyDeficits enforces k-anonymity floor when minK is NaN or Infinity", async () => {
    const res = await queryGtmSupplyDeficits(emptySql(), {
      minK: Number.NaN,
      nowMs: NOW,
      recentSupplyGapSignals: [
        {
          appId: "love",
          city: "nyc",
          domain: "love",
          tags: ["coffee"],
          distinctAdults: 1,
          engagementCount: 2,
          observedAt: NOW - 1_000,
        },
        {
          appId: "love",
          city: "sf",
          domain: "love",
          tags: ["hiking"],
          distinctAdults: GTM_K_ANONYMITY_FLOOR,
          engagementCount: 6,
          observedAt: NOW - 1_000,
        },
      ],
    });
    expect(res.kFloor).toBe(GTM_K_ANONYMITY_FLOOR);
    expect(res.supplyGapSignals.map(s => s.city)).toEqual(["sf"]);
  });

  test("ingestGtmSuppressions rejects non-string or unparseable item.at instead of throwing or silently rewriting", async () => {
    const digest = "a".repeat(64);
    const nonString = await ingestGtmSuppressions(
      emptySql(),
      { PLATFORM_ENV: "dev" },
      {
        digestScheme: "sha256",
        items: [{ digest, channel: "email", reason: "opt_out", at: 12345 as unknown as string }],
      },
      { nowMs: NOW },
    );
    expect(nonString).toEqual({ ok: false, status: 400, error: "invalid_at" });

    const invalidIso = await ingestGtmSuppressions(
      emptySql(),
      { PLATFORM_ENV: "dev" },
      {
        digestScheme: "sha256",
        items: [{ digest, channel: "email", reason: "opt_out", at: "not-a-timestamp" }],
      },
      { nowMs: NOW },
    );
    expect(invalidIso).toEqual({ ok: false, status: 400, error: "invalid_at" });
  });

  test("rejects reversed since > until attribution ranges in HTTP handler and returns empty buckets consistently", async () => {
    const path = `${GTM_BRIDGE_PATHS.attributionSummary}?since=2026-12-20T18:00:00Z&until=2026-12-20T09:00:00Z`;
    const headers = signGtmBridgeHeaders(SECRET, {
      method: "GET",
      path,
      id: "req-range-1",
      body: "",
      nowS: NOW_S,
    });
    const res = await handleGtmBridgeRequest(
      { sql: emptySql(), env: { GTM_BRIDGE_SECRET: SECRET }, now: () => NOW },
      new Request(`https://api.example.test${path}`, { headers }),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "invalid_range" });

    const direct = await queryGtmAttributionSummary(emptySql(), {
      since: "2026-12-20T18:00:00Z",
      until: "2026-12-20T09:00:00Z",
      minK: Number.NaN,
      nowMs: NOW,
    });
    expect(direct.kFloor).toBe(GTM_K_ANONYMITY_FLOOR);
    expect(direct.signups).toEqual([]);
    expect(direct.funnelEvents).toEqual([]);
  });
});
