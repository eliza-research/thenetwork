import { describe, expect, test } from "vitest";
import type { Clock, SanitizedExternalQuery } from "@thenetwork/core";
import {
  YcCofounderAndStartupProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 13, 0, 0);
const fixedClock: Clock = { now: () => NOW };

function makeCtx(fetchImpl: typeof fetch): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: "http://127.0.0.1:4999" },
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 512 * 1024,
    allowLiveNetwork: false,
    fetchImpl,
  };
}

const query: SanitizedExternalQuery = {
  city: "nyc",
  domain: "business",
  kind: "ExtJobOrGig",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 6,
};

describe("YcCofounderAndStartupProvider full description parsing", () => {
  test("parses salary and tags stated past the 220-char summary snippet", async () => {
    const pitch =
      "We are a small team working together in an office near the river. ".repeat(5);
    expect(pitch.length).toBeGreaterThan(220);
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cofounders")) {
        return new Response(JSON.stringify({ cofounders: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: "waas-42",
              title: "Builder wanted",
              company: "Orbit",
              summary: "Join our team in NYC.",
              description:
                pitch +
                "You will build machine learning systems with PyTorch. Salary $180k - $220k.",
              location: "New York, NY",
            },
          ],
        }),
        { status: 200 },
      );
    };

    const res = await new YcCofounderAndStartupProvider().fetchCandidates(
      query,
      makeCtx(fetchMock),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    const c = res.candidates[0]!;
    // $180k-$220k annual midpoint, converted to monthly cents.
    expect(c.priceCents).toBe(1_666_667);
    expect(c.tags).toContain("skill:ml_engineering");
    expect(c.summary).toBe("Join our team in NYC.");
  });

  test("extracts cofounder tags from the full description, not the short summary", async () => {
    const pitch =
      "We are a small team working together in an office near the river. ".repeat(5);
    expect(pitch.length).toBeGreaterThan(220);
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cofounders")) {
        return new Response(
          JSON.stringify({
            cofounders: [
              {
                id: "cf-42",
                title: "Technical partner wanted",
                summary: "Building something new in NYC.",
                description:
                  pitch + "The product is machine learning tooling built with PyTorch.",
                location: "New York, NY",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    };

    const res = await new YcCofounderAndStartupProvider().fetchCandidates(
      query,
      makeCtx(fetchMock),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    const c = res.candidates[0]!;
    expect(c.tags).toContain("skill:ml_engineering");
    expect(c.summary).toBe("Building something new in NYC.");
  });

  test("falls back to the summary for salary and tags when the description is generic", async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cofounders")) {
        return new Response(JSON.stringify({ cofounders: [] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          jobs: [
            {
              id: "waas-43",
              title: "Builder wanted",
              company: "Orbit",
              summary: "Machine learning role. Salary $180k - $220k.",
              description: "Join a small team.",
              location: "New York, NY",
            },
          ],
        }),
        { status: 200 },
      );
    };

    const res = await new YcCofounderAndStartupProvider().fetchCandidates(
      query,
      makeCtx(fetchMock),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    const c = res.candidates[0]!;
    expect(c.priceCents).toBe(1_666_667);
    expect(c.tags).toContain("skill:ml_engineering");
    expect(c.summary).toBe("Machine learning role. Salary $180k - $220k.");
  });

  test("keeps cofounder summary tags when the description is generic or empty", async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/cofounders")) {
        return new Response(
          JSON.stringify({
            cofounders: [
              {
                id: "cf-43",
                title: "Technical partner wanted",
                summary: "Seeking a machine learning partner.",
                description: "Join a small team.",
                location: "New York, NY",
              },
              {
                id: "cf-44",
                title: "Technical partner wanted",
                summary: "Seeking a machine learning partner.",
                description: "",
                location: "New York, NY",
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
    };

    const res = await new YcCofounderAndStartupProvider().fetchCandidates(
      query,
      makeCtx(fetchMock),
    );
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(2);
    for (const c of res.candidates) {
      expect(c.tags).toContain("skill:ml_engineering");
      expect(c.summary).toBe("Seeking a machine learning partner.");
    }
  });
});
