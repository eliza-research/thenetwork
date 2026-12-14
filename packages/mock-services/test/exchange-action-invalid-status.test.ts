import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function jsonRequest(method: string, url: string, body: unknown = {}) {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

describe("exchange action invalid status", () => {
  let mock: MockServicesServer;
  const startMs = Date.UTC(2026, 10, 18, 15, 0, 0);

  beforeAll(async () => {
    mock = await startMockServices({ seed: 42, clock: new SimClock(startMs) });
  });

  afterAll(async () => {
    await mock.stop();
  });

  beforeEach(async () => {
    await jsonRequest("POST", `${mock.url}/_mock/reset`, { seed: 42, startMs });
  });

  async function createInquiry() {
    const { status, data } = await jsonRequest(
      "POST",
      `${mock.url}/exchange/streeteasy/v1/inquiries`,
      {
        listingId: "se_probe_01",
        name: "Renter",
        email: "renter@example.test",
        message: "Interested in scheduling a tour.",
      },
    );
    expect(status).toBe(201);
    return data.inquiry;
  }

  async function readActionStatus(id: string) {
    const { status, data } = await jsonRequest(
      "PATCH",
      `${mock.url}/exchange/streeteasy/v1/actions/${id}`,
      {},
    );
    expect(status).toBe(200);
    return data.action?.status ?? data.status;
  }

  async function updateAction(id: string, body: unknown, verb?: string) {
    return jsonRequest(
      "PATCH",
      `${mock.url}/exchange/streeteasy/v1/actions/${id}${verb ? `/${verb}` : ""}`,
      body,
    );
  }

  it("rejects an unknown string status and leaves the action unchanged", async () => {
    const inquiry = await createInquiry();

    const result = await updateAction(inquiry.id, { status: "banana" });

    expect(result.status).toBe(400);
    expect(result.data).toEqual({ error: "invalid_status", status: "banana" });
    expect(await readActionStatus(inquiry.id)).toBe("sent");
  });

  it("rejects an unknown status on the reply verb and leaves the action unchanged", async () => {
    const inquiry = await createInquiry();

    const result = await updateAction(inquiry.id, { status: "banana" }, "reply");

    expect(result.status).toBe(400);
    expect(result.data).toEqual({ error: "invalid_status", status: "banana" });
    expect(await readActionStatus(inquiry.id)).toBe("sent");
  });

  it("rejects a non-string status and leaves the action unchanged", async () => {
    const inquiry = await createInquiry();

    const result = await updateAction(inquiry.id, { status: 5 });

    expect(result.status).toBe(400);
    expect(result.data).toEqual({ error: "invalid_status" });
    expect(await readActionStatus(inquiry.id)).toBe("sent");
  });

  it("accepts a valid status and lets a path verb win over body status", async () => {
    const inquiry = await createInquiry();

    const accepted = await updateAction(inquiry.id, { status: "accepted" });
    expect(accepted.status).toBe(200);
    expect(await readActionStatus(inquiry.id)).toBe("accepted");

    const cancelled = await updateAction(inquiry.id, { status: "banana" }, "cancel");
    expect(cancelled.status).toBe(200);
    expect(await readActionStatus(inquiry.id)).toBe("cancelled");
  });
});
