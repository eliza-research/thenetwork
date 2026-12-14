import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp treasury 1099-NEC scope", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42, startMs: Date.UTC(2026, 10, 1, 14, 0, 0) });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  beforeEach(async () => {
    await fetch(`${mock.url}/_mock/reset`, { method: "POST" });
  });

  async function transfer(body: Record<string, unknown>): Promise<number> {
    const res = await fetch(`${mock.url}/mock/corp/treasury/transfers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rail: "ach", ...body }),
    });
    return res.status;
  }

  async function filings(): Promise<Array<{ recipientId: string; totalCents: number }>> {
    const res = await fetch(`${mock.url}/mock/corp/treasury/tax/1099-nec`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { filings: Array<{ recipientId: string; totalCents: number }> };
    return json.filings;
  }

  test("only US contractors appear in the 1099-NEC report", async () => {
    expect(
      await transfer({ recipientId: "oss_dev_de", recipientKind: "contractor", recipientCountry: "DE", amountCents: 75_000 }),
    ).toBe(201);
    expect(
      await transfer({ recipientId: "us_vendor_1", recipientKind: "vendor", recipientCountry: "US", amountCents: 75_000 }),
    ).toBe(201);
    const w9 = await fetch(`${mock.url}/mock/corp/treasury/tax/w9`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipientId: "us_contractor_1", legalName: "Jane Builder LLC", tinLast4: "4321" }),
    });
    expect(w9.status).toBe(201);
    expect(
      await transfer({ recipientId: "us_contractor_1", recipientKind: "contractor", recipientCountry: "US", amountCents: 75_000 }),
    ).toBe(201);

    expect(await filings()).toEqual([
      expect.objectContaining({ recipientId: "us_contractor_1", totalCents: 75_000 }),
    ]);
  });

  test("non-reportable payments to the same recipient do not trip the W-9 gate", async () => {
    expect(
      await transfer({ recipientId: "mixed_1", recipientKind: "vendor", recipientCountry: "US", amountCents: 50_000 }),
    ).toBe(201);
    // Reportable total is 0 + 50_000 < 60_000, so no W-9 is required yet.
    expect(
      await transfer({ recipientId: "mixed_1", recipientKind: "contractor", recipientCountry: "US", amountCents: 50_000 }),
    ).toBe(201);
    expect(await filings()).toEqual([]);
  });
});
