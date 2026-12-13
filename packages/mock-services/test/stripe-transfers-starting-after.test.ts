import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function createTransfer(mock: MockServicesServer, amount: number, destination = "acct_mock"): Promise<string> {
  const res = await fetch(`${mock.url}/ops/stripe/v1/transfers`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ amount: String(amount), currency: "usd", destination }).toString(),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { id: string };
  return json.id;
}

async function listTransfers(
  mock: MockServicesServer,
  params: Record<string, string> = {},
): Promise<{ status: number; json: { object: string; data: Array<{ id: string }>; has_more: boolean } }> {
  const query = new URLSearchParams(params).toString();
  const res = await fetch(`${mock.url}/ops/stripe/v1/transfers${query ? `?${query}` : ""}`);
  return { status: res.status, json: (await res.json()) as { object: string; data: Array<{ id: string }>; has_more: boolean } };
}

describe("stripe transfers list starting_after pagination", () => {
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

  test("second page via starting_after returns the remaining transfers", async () => {
    const ids = [await createTransfer(mock, 100), await createTransfer(mock, 200), await createTransfer(mock, 300)];
    const first = await listTransfers(mock, { limit: "2" });
    expect(first.status).toBe(200);
    expect(first.json.data.map((t) => t.id)).toEqual([ids[2], ids[1]]);
    expect(first.json.has_more).toBe(true);
    const second = await listTransfers(mock, { limit: "2", starting_after: ids[1]! });
    expect(second.status).toBe(200);
    expect(second.json.data.map((t) => t.id)).toEqual([ids[0]]);
    expect(second.json.has_more).toBe(false);
  });

  test("walking page by page collects every transfer exactly once", async () => {
    const ids = [await createTransfer(mock, 100), await createTransfer(mock, 200), await createTransfer(mock, 300)];
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let step = 0; step < 5; step++) {
      const page = await listTransfers(mock, cursor ? { limit: "1", starting_after: cursor } : { limit: "1" });
      expect(page.status).toBe(200);
      expect(page.json.data).toHaveLength(1);
      seen.push(page.json.data[0]!.id);
      cursor = page.json.data[0]!.id;
      if (!page.json.has_more) break;
    }
    expect(seen).toEqual(ids.reverse());
  });

  test("the previous filtered page stops at its anchor and excludes other destinations", async () => {
    const ids: string[] = [];
    for (let i = 1; i <= 12; i++) {
      mock.registry.clock.advance(1000);
      const id = await createTransfer(mock, i * 100, i % 2 ? "acct_a" : "acct_b");
      if (i % 2) ids.unshift(id);
    }
    const first = await listTransfers(mock);
    expect(first.json.data).toHaveLength(10);
    expect(first.json.has_more).toBe(true);
    const query = { destination: "acct_a", limit: "2" };
    const middle = await listTransfers(mock, { ...query, ending_before: ids[4]! });
    expect(middle.json.data.map(t => t.id)).toEqual(ids.slice(2, 4));
    expect(middle.json.has_more).toBe(true);
    const latest = await listTransfers(mock, { ...query, ending_before: ids[2]! });
    expect(latest.json.data.map(t => t.id)).toEqual(ids.slice(0, 2));
    expect(latest.json.has_more).toBe(false);
    expect((await listTransfers(mock, { starting_after: ids[0]!, ending_before: ids[4]! })).status).toBe(400);
  });

  test("unknown starting_after is rejected", async () => {
    await createTransfer(mock, 100);
    const page = await listTransfers(mock, { starting_after: "tr_does_not_exist" });
    expect(page.status).toBe(400);
    expect((page.json as unknown as { error: { code: string } }).error.code).toBe("resource_missing");
  });
});
