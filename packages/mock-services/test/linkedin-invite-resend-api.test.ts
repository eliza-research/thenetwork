import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type Citizen = {
  citizenId: string;
  identities: { linkedinHandle: string; linkedinUrl?: string };
  state: { linkedinConnection: string };
};

type Invitation = { id: string; status: string };

describe("linkedin invite resend does not duplicate a pending invitation", () => {
  let mock: MockServicesServer;
  let citizens: Citizen[] = [];

  beforeAll(async () => {
    mock = await startMockServices({ seed: 7 });
    const enabled = await fetch(`${mock.url}/_mock/world/enable`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "accelerated", webhookTargets: [] }),
    });
    expect(enabled.status).toBe(200);
    const res = await fetch(`${mock.url}/__control/citizens?limit=200`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { citizens: Citizen[] };
    citizens = json.citizens.filter(
      (citizen) =>
        citizen.state.linkedinConnection === "none" && Boolean(citizen.identities.linkedinHandle),
    );
    expect(citizens.length).toBeGreaterThanOrEqual(3);
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function apiInvite(citizen: Citizen) {
    const linkedinUrl =
      citizen.identities.linkedinUrl ??
      `https://www.linkedin.com/in/${citizen.identities.linkedinHandle}`;
    const res = await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ linkedinUrl, note: "Hello from the resend probe" }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  }

  async function webConnect(citizen: Citizen) {
    const res = await fetch(
      `${mock.url}/web/linkedin/in/${encodeURIComponent(citizen.identities.linkedinHandle)}/connect`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ action: "connect", note: "Hello from the resend probe" }),
      },
    );
    return { status: res.status, text: await res.text() };
  }

  async function invitationsFor(citizen: Citizen): Promise<Invitation[]> {
    const res = await fetch(
      `${mock.url}/social/linkedin/v2/invitations?handle=${encodeURIComponent(citizen.identities.linkedinHandle)}`,
    );
    expect(res.status).toBe(200);
    const json = (await res.json()) as { elements: Invitation[] };
    return json.elements;
  }

  it("reuses the pending invitation on an API resend", async () => {
    const citizen = citizens[0] as Citizen;
    const first = await apiInvite(citizen);
    expect(first.status).toBe(201);
    expect(first.json.status).toBe("pending");
    const second = await apiInvite(citizen);
    expect(second.status).toBe(200);
    expect(second.json.id).toBe(first.json.id);
    expect(second.json.status).toBe("pending");
    const invitations = await invitationsFor(citizen);
    expect(invitations).toHaveLength(1);
    expect(invitations[0]?.status).toBe("pending");
  });

  it("reuses the pending invitation on a web /connect resend", async () => {
    const citizen = citizens[1] as Citizen;
    const first = await webConnect(citizen);
    expect(first.status).toBe(200);
    const second = await webConnect(citizen);
    expect(second.status).toBe(200);
    const invitations = await invitationsFor(citizen);
    expect(invitations).toHaveLength(1);
    expect(invitations[0]?.status).toBe("pending");
  });

  it("still creates a first invitation for a fresh recipient", async () => {
    const citizen = citizens[2] as Citizen;
    const first = await apiInvite(citizen);
    expect(first.status).toBe(201);
    expect(first.json.status).toBe("pending");
    const invitations = await invitationsFor(citizen);
    expect(invitations).toHaveLength(1);
    expect(invitations[0]?.status).toBe("pending");
  });
});
