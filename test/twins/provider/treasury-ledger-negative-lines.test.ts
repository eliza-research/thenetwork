import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "@vibestack/thenetwork";

let mock: MockServicesServer;
let base: string;

beforeAll(async () => {
  mock = await startMockServices({ port: 0, seed: 77 });
  base = mock.url;
});
afterAll(async () => {
  await mock.stop(true);
});
beforeEach(async () => {
  await fetch(`${base}/_mock/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ seed: 77 }),
  });
});

async function postEntry(lines: unknown[]) {
  const res = await fetch(`${base}/mock/corp/treasury/ledger/entries`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "settlement", memo: "Negative line check", lines }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function ledger() {
  const res = await fetch(`${base}/mock/corp/treasury/ledger`);
  expect(res.status).toBe(200);
  return (await res.json()) as any;
}

describe("corp treasury ledger negative line amounts", () => {
  it("rejects a negative debitCents line", async () => {
    const entry = await postEntry([
      { account: "operating_surplus", debitCents: -100, creditCents: 100 },
      { account: "patron_pool", debitCents: 100, creditCents: 0 },
    ]);
    expect(entry.status).toBe(400);
    expect(entry.json.code).toBe("INVALID_LEDGER_LINE_AMOUNT");
  });

  it("rejects a negative creditCents line", async () => {
    const entry = await postEntry([
      { account: "operating_surplus", debitCents: 100, creditCents: -100 },
      { account: "patron_pool", debitCents: 0, creditCents: 100 },
    ]);
    expect(entry.status).toBe(400);
    expect(entry.json.code).toBe("INVALID_LEDGER_LINE_AMOUNT");
  });

  it("does not record a rejected entry in the ledger", async () => {
    const before = await ledger();
    const entry = await postEntry([
      { account: "operating_surplus", debitCents: -100, creditCents: 100 },
      { account: "patron_pool", debitCents: 100, creditCents: 0 },
    ]);
    expect(entry.status).toBe(400);
    const after = await ledger();
    expect(after.total).toBe(before.total);
    expect(after.patronPoolBalanceCents).toBe(before.patronPoolBalanceCents);
    expect(after.capitalPoolBalanceCents).toBe(before.capitalPoolBalanceCents);
  });

  it("still accepts a valid entry with zero line amounts", async () => {
    const entry = await postEntry([
      { account: "operating_surplus", debitCents: 100, creditCents: 0 },
      { account: "patron_pool", debitCents: 0, creditCents: 100 },
    ]);
    expect(entry.status).toBe(201);
    expect(entry.json.entry.lines).toEqual([
      { account: "operating_surplus", debitCents: 100, creditCents: 0 },
      { account: "patron_pool", debitCents: 0, creditCents: 100 },
    ]);
  });
});
