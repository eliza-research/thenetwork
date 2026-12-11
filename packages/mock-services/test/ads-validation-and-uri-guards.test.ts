import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices } from "../src/index.js";

describe("Ads twin campaign validation and safe URI decoding", () => {
  const running: Awaited<ReturnType<typeof startMockServices>>[] = [];

  afterEach(async () => {
    while (running.length > 0) {
      const s = running.pop();
      if (s) await s.stop(true);
    }
  });

  it("rejects invalid daily_budget and unsupported status on campaign updates without mutating state", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    const metaCreate = await fetch(`${mock.url}/ads/meta/v21.0/act_1/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Launch", daily_budget: 2500 }),
    });
    assert.equal(metaCreate.status, 200);
    const meta = (await metaCreate.json()) as { id: string };

    const badBudget = await fetch(`${mock.url}/ads/meta/v21.0/${meta.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ daily_budget: 0, status: "PAUSED" }),
    });
    assert.equal(badBudget.status, 400);

    const badStatus = await fetch(`${mock.url}/ads/meta/v21.0/${meta.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "DELETED" }),
    });
    assert.equal(badStatus.status, 400);

    const nonStringMeta = await fetch(`${mock.url}/ads/meta/v21.0/${meta.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: 123 }),
    });
    assert.equal(nonStringMeta.status, 400);

    const state = mock.registry.session().adCampaigns.get(meta.id)!;
    assert.equal(state.dailyBudgetCents, 2500);
    assert.equal(state.status, "ACTIVE");

    const redditCreate = await fetch(`${mock.url}/ads/reddit/api/v3/ad_accounts/ra_1/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: { name: "Reddit Launch", daily_budget_cents: 2500 } }),
    });
    assert.equal(redditCreate.status, 201);
    const reddit = (await redditCreate.json()) as { data: { id: string } };

    const badReddit = await fetch(`${mock.url}/ads/reddit/api/v3/ad_accounts/ra_1/campaigns/${reddit.data.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: { configured_status: "ARCHIVED" } }),
    });
    assert.equal(badReddit.status, 400);

    const xCreate = await fetch(`${mock.url}/ads/x/12/accounts/xa_1/campaigns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "X Launch", daily_budget_cents: 2500 }),
    });
    assert.equal(xCreate.status, 201);
    const xAd = (await xCreate.json()) as { data: { id: string } };

    const badX = await fetch(`${mock.url}/ads/x/12/accounts/xa_1/campaigns/${xAd.data.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entity_status: "DELETED" }),
    });
    assert.equal(badX.status, 400);
  });

  it("returns 400 for malformed percent-encoding in campaign update routes", async () => {
    const mock = await startMockServices({ port: 0 });
    running.push(mock);

    for (const [method, path] of [
      ["POST", "/ads/meta/v21.0/%E0%A4%A"],
      ["PATCH", "/ads/reddit/api/v3/ad_accounts/ra_1/campaigns/%E0%A4%A"],
      ["PUT", "/ads/x/12/accounts/xa_1/campaigns/%E0%A4%A"],
    ] as const) {
      const res = await fetch(`${mock.url}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 400);
    }
  });
});
