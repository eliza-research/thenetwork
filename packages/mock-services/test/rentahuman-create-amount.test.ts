import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.ts";

type JsonBody = { [key: string]: unknown };

let baseUrl = "";
let close: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const started = await startMockServices({ port: 0 });
  baseUrl = started.url;
  close = () => started.stop(true);
});

afterAll(async () => {
  await close?.();
});

async function request(
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: JsonBody }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as JsonBody };
}

async function registerSink(): Promise<string> {
  const { status, body } = await request("POST", "/_mock/webhooks/register", {
    service: "rentahuman",
    url: "https://example.test/rentahuman-create-amount",
  });
  expect(status).toBe(200);
  return String(body.sinkId);
}

async function bountyCreatedCount(sinkId: string): Promise<number> {
  const { status, body } = await request(
    "GET",
    `/_mock/webhooks?service=rentahuman&sinkId=${encodeURIComponent(sinkId)}`,
  );
  expect(status).toBe(200);
  const history = body.history as JsonBody[];
  return history.filter((entry) => entry.type === "bounty.created").length;
}

function createBounty(args: Record<string, unknown>) {
  return request("POST", "/ops/rentahuman/api/mcp", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "create_bounty",
      arguments: { title: "Move a couch", ...args },
    },
  });
}

function chargeAmount(body: JsonBody): unknown {
  const result = body.result as JsonBody;
  const structured = result.structuredContent as JsonBody | undefined;
  const payload =
    structured ??
    (JSON.parse(String((result.content as JsonBody[])[0]?.text)) as JsonBody);
  return (payload.charge as JsonBody).amount;
}

function expectInvalidParams(body: JsonBody) {
  expect((body.error as JsonBody).code).toBe(-32602);
}

describe("RentAHuman create_bounty amount", () => {
  it("rejects a negative pay amount without creating a bounty or webhook", async () => {
    const sinkId = await registerSink();
    const { status, body } = await createBounty({ pay: { amount: -100 } });
    expect(status).toBe(200);
    expectInvalidParams(body);
    expect(await bountyCreatedCount(sinkId)).toBe(0);
  });

  it("rejects zero budget_cents and negative total_escrow_usd", async () => {
    const sinkId = await registerSink();
    for (const args of [{ budget_cents: 0 }, { total_escrow_usd: -10 }]) {
      const { status, body } = await createBounty(args);
      expect(status).toBe(200);
      expectInvalidParams(body);
    }
    expect(await bountyCreatedCount(sinkId)).toBe(0);
  });

  it("rejects a zero pay amount", async () => {
    const sinkId = await registerSink();
    const { status, body } = await createBounty({ pay: { amount: 0 } });
    expect(status).toBe(200);
    expectInvalidParams(body);
    expect(await bountyCreatedCount(sinkId)).toBe(0);
  });

  it("keeps the omitted-amount default and positive amounts unchanged", async () => {
    const omitted = await createBounty({});
    expect(omitted.status).toBe(200);
    expect(omitted.body.error).toBeUndefined();
    expect(chargeAmount(omitted.body)).toBe(5000);

    const pay = await createBounty({ pay: { amount: 100 } });
    expect(pay.status).toBe(200);
    expect(pay.body.error).toBeUndefined();
    expect(chargeAmount(pay.body)).toBe(118);

    const budget = await createBounty({ budget_cents: 11000 });
    expect(budget.status).toBe(200);
    expect(budget.body.error).toBeUndefined();
    expect(chargeAmount(budget.body)).toBe(11000);
  });

  it("rejects a negative REST budget_cents and still defaults when omitted", async () => {
    const sinkId = await registerSink();
    const rejected = await request("POST", "/ops/rentahuman/bounties", {
      title: "Move a couch",
      budget_cents: -500,
    });
    expect(rejected.status).toBe(400);
    expect(await bountyCreatedCount(sinkId)).toBe(0);

    const omitted = await request("POST", "/ops/rentahuman/bounties", {
      title: "Move a couch",
    });
    expect(omitted.status).toBe(201);
    expect((omitted.body.bounty as JsonBody).totalEscrowUsd).toBe(50);
  });
});
