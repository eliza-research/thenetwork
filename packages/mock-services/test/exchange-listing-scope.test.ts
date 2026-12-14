import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

let mock: MockServicesServer;

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 11, 6, 12, 0, 0) });
});

afterAll(async () => {
  await mock.stop(true);
});

beforeEach(async () => {
  await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
});

async function call(path: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(`${mock.url}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function firstListingId(path: string, key: string): Promise<string> {
  const { status, body } = await call(path);
  expect(status).toBe(200);
  const id = body?.[key]?.[0]?.id;
  expect(typeof id).toBe("string");
  return id as string;
}

describe("exchange listing scope", () => {
  test("refuses actions for missing or wrong-site listings on every site", async () => {
    const streetEasyId = await firstListingId("/exchange/streeteasy/v1/listings?city=nyc", "listings");
    const zillowId = await firstListingId("/exchange/zillow/v1/search?city=nyc", "results");
    const creators: Array<[string, Record<string, unknown>, string]> = [
      ["/exchange/streeteasy/v1/inquiries", { message: "hi" }, zillowId],
      ["/exchange/zillow/v1/contact", { message: "hi" }, streetEasyId],
      ["/exchange/spareroom/v1/inquiries", { message: "hi" }, streetEasyId],
      ["/exchange/fb-marketplace/v1/messages", { message: "hi" }, streetEasyId],
      ["/exchange/offerup/v1/offers", { amount: 10 }, streetEasyId],
      ["/exchange/peerspace/v1/bookings", { guests: 2 }, streetEasyId],
    ];
    for (const [path, extra, wrongSiteId] of creators) {
      const missing = await call(path, {
        method: "POST",
        body: JSON.stringify({ ...extra, listingId: "no-such-listing" }),
      });
      expect(missing.status, path).toBe(404);
      expect(missing.body?.error, path).toBe("listing_not_found");
      const wrongSite = await call(path, {
        method: "POST",
        body: JSON.stringify({ ...extra, listingId: wrongSiteId }),
      });
      expect(wrongSite.status, path).toBe(404);
      expect(wrongSite.body?.error, path).toBe("listing_not_found");
    }
    const ok = await call("/exchange/streeteasy/v1/inquiries", {
      method: "POST",
      body: JSON.stringify({ listingId: streetEasyId, message: "hi", name: "Sam" }),
    });
    expect(ok.status).toBe(201);
  });

  test("refuses to update an action through another site", async () => {
    const streetEasyId = await firstListingId("/exchange/streeteasy/v1/listings?city=nyc", "listings");
    const created = await call("/exchange/streeteasy/v1/inquiries", {
      method: "POST",
      body: JSON.stringify({ listingId: streetEasyId, message: "hi", name: "Sam" }),
    });
    expect(created.status).toBe(201);
    const actionId = created.body?.inquiry?.id;
    expect(typeof actionId).toBe("string");
    const wrongSite = await call(`/exchange/zillow/v1/inquiries/${actionId}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "accepted" }),
    });
    expect(wrongSite.status).toBe(404);
    const sameSite = await call(`/exchange/streeteasy/v1/inquiries/${actionId}`, {
      method: "PATCH",
      body: JSON.stringify({ status: "accepted" }),
    });
    expect(sameSite.status).toBe(200);
    expect(sameSite.body?.action?.status).toBe("accepted");
  });
});
