import { describe, expect, test } from "vitest";
import type { Clock } from "@thenetwork/core";
import {
  UpworkGigProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const fixedClock: Clock = { now: () => NOW };

const FILLER =
  "We run a small studio and need help shipping a customer portal. " +
  "You will pair with our designer, join a short daily standup, " +
  "and write clear updates in our shared tracker every evening. " +
  "We value calm communication, small pull requests, and tests. ";

function ctx(fetchImpl: ExternalRecFetchContext["fetchImpl"]): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999" },
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 256 * 1024,
    allowLiveNetwork: false,
    fetchImpl,
  };
}

const QUERY = {
  city: "nyc",
  domain: "career",
  kind: "ExtJobOrGig",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 5,
} as const;

describe("UpworkGigProvider reads the full description, not the display snippet", () => {
  test("uses a late summary budget ahead of supply costs and keeps structured pay first", async () => {
    const job = {
      title: "Build customer portal",
      summary: `${FILLER} Budget: $400. Stack: Postgres and distributed systems.`,
      description: "Supplies cost $40 - $60.",
    };
    const res = await new UpworkGigProvider().fetchCandidates(QUERY, ctx(async () =>
      Response.json({ jobs: [{ ...job, id: "summary" }, { ...job, id: "structured", budgetCents: 50000 }] }),
    ));
    expect(res.candidates.map(c => c.priceCents)).toEqual([40000, 50000]);
    expect(res.candidates[0]?.tags).toContain("skill:backend_postgres");
  });

  test("parses budget and stack tags past char 220 when no structured amount is present", async () => {
    const description =
      `${FILLER}` +
      "Stack: Postgres and distributed systems. Budget: $4,000 - $6,000 for the milestone.";
    expect(description.indexOf("$4,000")).toBeGreaterThan(220);

    const fetchImpl: ExternalRecFetchContext["fetchImpl"] = async () =>
      new Response(
        JSON.stringify({
          jobs: [
            {
              id: "upw_full_1",
              title: "Build customer portal",
              description,
              clientName: "Acme Labs",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const res = await new UpworkGigProvider().fetchCandidates(QUERY, ctx(fetchImpl));

    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.priceCents).toBe(500_000);
    expect(res.candidates[0]!.tags).toContain("skill:backend_postgres");
    expect(res.candidates[0]!.summary.length).toBeLessThanOrEqual(220);
  });

  test("prefers the full description over a short summary when both are present", async () => {
    const description =
      `${FILLER}` +
      "Stack: Postgres and distributed systems. Budget: $4,000 - $6,000 for the milestone.";
    const fetchImpl: ExternalRecFetchContext["fetchImpl"] = async () =>
      new Response(
        JSON.stringify({
          jobs: [
            {
              id: "upw_full_2",
              title: "Build customer portal",
              summary: "Short summary without budget or stack details.",
              description,
              clientName: "Acme Labs",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const res = await new UpworkGigProvider().fetchCandidates(QUERY, ctx(fetchImpl));

    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.priceCents).toBe(500_000);
    expect(res.candidates[0]!.tags).toContain("skill:backend_postgres");
    expect(res.candidates[0]!.summary).toBe(
      "Short summary without budget or stack details.",
    );
  });

  test("falls back to the summary when description is an empty string", async () => {
    const fetchImpl: ExternalRecFetchContext["fetchImpl"] = async () =>
      new Response(
        JSON.stringify({
          jobs: [{ id: "upw_full_3", title: "Build customer portal",
            summary: "Stack: Postgres. Budget: $4,000 - $6,000 for the milestone.",
            description: "", clientName: "Acme Labs" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const res = await new UpworkGigProvider().fetchCandidates(QUERY, ctx(fetchImpl));
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.priceCents).toBe(500_000);
    expect(res.candidates[0]!.tags).toContain("skill:backend_postgres");
  });
});
