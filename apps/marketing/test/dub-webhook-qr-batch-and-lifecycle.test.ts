import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "../../../packages/core/src/clock.ts";
import { dropDb, migratedDb, pgAvailable } from "../../../packages/platform/test/pg.ts";
import { startMockServices, type MockServicesServer } from "../../../packages/mock-services/src/index.ts";
import { createMarketingServer } from "../src/server.ts";
import { MemoryMarketingStore, PgMarketingStore, type MarketingStore } from "../src/store.ts";

const BASE_MS = Date.UTC(2026, 11, 13, 0, 0, 0);
const DUB_SECRET = "test-dub-webhook-secret-32bytes-minimum";
const ADMIN_TOKEN = "tok-admin-dub-wh-1";
const HASH_KEY = "test-platform-hash-key-32bytes-min";

function signDubHeader(rawBody: string, secret = DUB_SECRET): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

describe('spec/marketingPolicy.md, "BD physical kit shipping and live venue activation require DTMF callback verification, signed contract, and contact safety" via POST /api/webhooks/dub', () => {
  let mockServer: MockServicesServer;
  let server: Awaited<ReturnType<typeof createMarketingServer>>;
  let store: MarketingStore;
  let pgStore: PgMarketingStore | null = null;
  let dbUrl: string | null = null;

  beforeAll(async () => {
    if (process.env.REQUIRE_PG === "1") {
      expect(pgAvailable).toBe(true);
    }
    const clock = new SimClock(BASE_MS);
    mockServer = await startMockServices({ hostname: "127.0.0.1", port: 0, seed: 468, clock });
    const env = {
      MARKETING_ENV: "dev",
      MARKETING_MOCK_BASE_URL: mockServer.url,
      PLATFORM_HASH_KEY: HASH_KEY,
      MARKETING_API_TOKEN: ADMIN_TOKEN,
      DUB_WEBHOOK_SECRET: DUB_SECRET,
      DUB_API_KEY: "mock-dub-key",
    };
    if (pgAvailable) {
      dbUrl = await migratedDb("dub_webhook_qr_batch");
      pgStore = new PgMarketingStore(dbUrl, { clock, hashKey: HASH_KEY });
      store = pgStore;
    } else {
      store = new MemoryMarketingStore({ clock, hashKey: HASH_KEY });
    }
    server = await createMarketingServer({ store, clock, port: 0, env });
    const regRes = await fetch(`${mockServer.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "wh-mkt-dub-test",
        service: "dub",
        url: `${server.url}/api/webhooks/dub`,
        secret: DUB_SECRET,
      }),
    });
    expect(regRes.status).toBe(201);
  });

  afterAll(async () => {
    await server?.stop();
    await mockServer?.stop(true);
    await pgStore?.close();
    if (dbUrl) {
      await dropDb(dbUrl);
    }
  });

  async function postDub(payload: Record<string, unknown>, secret = DUB_SECRET) {
    const raw = JSON.stringify(payload);
    return fetch(`${server.url}/api/webhooks/dub`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "dub-signature": signDubHeader(raw, secret),
      },
      body: raw,
    });
  }

  test("attributes real Dub link.clicked scans to BD kit QR batches whose Dub externalId is an adapter idempotency key", async () => {
    await store.createCampaign({
      slug: "nyc-default-active",
      name: "NYC Default Active",
      city: "nyc",
      appId: "ntwrk",
      desireLane: "co_founders",
      monthlyBudgetCents: 50_000,
    });
    const sfCampaign = await store.createCampaign({
      slug: "sf-bd-standees",
      name: "SF BD Standees",
      city: "sf",
      appId: "friends",
      desireLane: "ideal_friends",
      monthlyBudgetCents: 80_000,
    });

    const deal = await store.createBdDeal({
      campaignId: sfCampaign.id,
      city: "sf",
      venueName: "Blue Bottle Hayes",
      vertical: "friends",
      contactEmail: "manager@bluebottlehayes.example.com",
      offeredCents: 10_000,
      stage: "contracted",
    });
    await store.updateBdDeal(deal.id, {
      phoneCallbackVerified: true,
      contractHash: "sha256:bd-contract-signed-blue-bottle-sf-001",
    });

    const shipRes = await fetch(`${server.url}/api/bd/${encodeURIComponent(deal.id)}/ship-kit`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ printQty: 100 }),
    });
    expect(shipRes.status).toBe(200);
    const shipped = (await shipRes.json()) as {
      qrBatch: { id: string; batchCode: string; scans: number };
      dubDispatch?: { ok: boolean };
    };
    expect(shipped.dubDispatch?.ok).toBe(true);
    expect(shipped.qrBatch.scans).toBe(0);

    const scanRes = await fetch(
      `${mockServer.url}/go/${encodeURIComponent(shipped.qrBatch.batchCode)}`,
      { redirect: "manual" },
    );
    expect(scanRes.status).toBe(302);

    const updatedBatch = await store.getQrBatchByCode(shipped.qrBatch.batchCode);
    expect(updatedBatch?.scans).toBe(1);

    const sfAttr = await store.listAttributionEvents({ campaignId: sfCampaign.id });
    expect(sfAttr).toHaveLength(1);
    expect(sfAttr[0]).toMatchObject({
      campaignId: sfCampaign.id,
      eventKind: "qr_scan",
      qrBatchCode: shipped.qrBatch.batchCode,
      city: "sf",
    });
  });

  test("rejects invalid Dub-Signature with 401 and ignores link.created, link.updated, and link.deleted lifecycle webhooks", async () => {
    const campaign = await store.createCampaign({
      slug: "nyc-dub-lifecycle",
      name: "NYC Dub Lifecycle",
      city: "nyc",
      appId: "friends",
      desireLane: "ideal_friends",
      monthlyBudgetCents: 40_000,
    });
    const batch = await store.createQrBatch({
      campaignId: campaign.id,
      city: "nyc",
      batchCode: "NYC-DUB-LIFE-001",
      destinationUrl: "https://friends.help/?ref=life001",
      printQty: 50,
    });

    const badSigRes = await postDub(
      {
        id: "dub_evt_badsig",
        event: "link.clicked",
        data: { link: { key: batch.batchCode }, click: { id: "clk_badsig", city: "nyc" } },
      },
      "wrong-dub-webhook-secret-32bytes",
    );
    expect(badSigRes.status).toBe(401);

    const lifecycleBodies: Record<string, unknown>[] = [];
    for (const lifecycleEvent of ["link.created", "link.updated", "link.deleted"] as const) {
      const res = await postDub({
        id: `dub_evt_${lifecycleEvent}`,
        event: lifecycleEvent,
        createdAt: new Date(BASE_MS).toISOString(),
        data: {
          id: "dub_link_life_1",
          domain: "go.ntwrk.party",
          key: batch.batchCode.toLowerCase(),
          externalId: batch.batchCode,
          url: batch.destinationUrl,
          shortLink: `https://go.ntwrk.party/${batch.batchCode.toLowerCase()}`,
        },
      });
      expect(res.status).toBe(200);
      lifecycleBodies.push((await res.json()) as Record<string, unknown>);
    }

    expect((await store.getQrBatchByCode(batch.batchCode))?.scans).toBe(0);
    expect(await store.listAttributionEvents({ campaignId: campaign.id })).toHaveLength(0);
    for (const body of lifecycleBodies) {
      expect(body).toMatchObject({ ok: true, ignored: true, reason: "non_click_event" });
    }

    const clickPayload = {
      id: "dub_evt_real_click_1",
      event: "link.clicked",
      createdAt: new Date(BASE_MS).toISOString(),
      data: {
        link: {
          id: "dub_link_life_1",
          domain: "go.ntwrk.party",
          key: batch.batchCode.toLowerCase(),
          externalId: `bd:deal_life_1:${batch.batchCode}`,
          url: batch.destinationUrl,
          shortLink: `https://go.ntwrk.party/${batch.batchCode.toLowerCase()}`,
        },
        click: {
          id: "clk_real_1",
          timestamp: new Date(BASE_MS).toISOString(),
          country: "US",
          city: "New York",
        },
      },
    };
    const clickRes = await postDub(clickPayload);
    expect(clickRes.status).toBe(200);
    expect(await clickRes.json()).toMatchObject({
      ok: true,
      batchCode: batch.batchCode,
      city: "nyc",
    });
    expect((await store.getQrBatchByCode(batch.batchCode))?.scans).toBe(1);

    const replayRes = await postDub(clickPayload);
    expect(replayRes.status).toBe(200);
    expect(await replayRes.json()).toMatchObject({ ok: true, replayed: true });
    expect((await store.getQrBatchByCode(batch.batchCode))?.scans).toBe(1);
  });
});
