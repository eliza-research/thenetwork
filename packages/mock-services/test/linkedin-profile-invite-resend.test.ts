import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { startMockServices } from "../src/index.ts";

type Mock = Awaited<ReturnType<typeof startMockServices>>;

let mock: Mock;
let baseUrl: string;

async function postJson(path: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function chicagoHandle() {
  const res = await fetch(`${baseUrl}/_mock/world/people?city=chicago&limit=1`);
  expect(res.status).toBe(200);
  const json = (await res.json()) as { people: Array<{ linkedin: { handle: string } }> };
  expect(json.people.length).toBeGreaterThanOrEqual(1);
  return json.people[0]!.linkedin.handle;
}

async function connect(handle: string) {
  const res = await fetch(`${baseUrl}/web/linkedin/in/${handle}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ message: "Would love to connect in Chicago!" }).toString(),
  });
  expect(res.status).toBe(200);
  return res.text();
}

type Invitation = { id: string; handle: string; status: string };

async function invitations(handle: string): Promise<Invitation[]> {
  const res = await fetch(
    `${baseUrl}/social/linkedin/v2/invitations?handle=${encodeURIComponent(handle)}`,
  );
  expect(res.status).toBe(200);
  const json = (await res.json()) as { elements?: Invitation[]; invitations?: Invitation[] };
  return json.elements ?? json.invitations ?? [];
}

describe("linkedin profile invite resend", () => {
  beforeAll(async () => {
    mock = await startMockServices({ port: 0 });
    baseUrl = mock.baseUrl;
  });

  afterAll(async () => {
    await mock.close();
  });

  beforeEach(async () => {
    await postJson("/_mock/reset", {});
  });

  test("a first profile invite creates exactly one pending invitation", async () => {
    const handle = await chicagoHandle();
    const html = await connect(handle);
    expect(html).toContain("Connection request sent");
    const invs = await invitations(handle);
    expect(invs).toHaveLength(1);
    expect(invs[0]!.status).toBe("pending");
  });

  test("resending reuses the pending invitation", async () => {
    const handle = await chicagoHandle();
    await connect(handle);
    const first = await invitations(handle);
    expect(first).toHaveLength(1);
    const html = await connect(handle);
    expect(html).toContain("Connection request re-sent");
    const invs = await invitations(handle);
    expect(invs).toHaveLength(1);
    expect(invs[0]!.id).toBe(first[0]!.id);
    expect(invs[0]!.status).toBe("pending");
  });

  test("an accepted connection is not invited again", async () => {
    const handle = await chicagoHandle();
    await connect(handle);
    const pending = await invitations(handle);
    expect(pending).toHaveLength(1);
    const accept = await postJson(
      `/social/linkedin/v2/invitations/${pending[0]!.id}/accept`,
      {},
    );
    expect(accept.status).toBe(200);
    const html = await connect(handle);
    expect(html).toContain("Already connected");
    const invs = await invitations(handle);
    expect(invs).toHaveLength(1);
    expect(invs[0]!.status).toBe("accepted");
  });
});
