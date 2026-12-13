import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.ts";

let server: Awaited<ReturnType<typeof startMockServices>>;

beforeEach(async () => {
  server = await startMockServices({
    seed: "citizens-duplicate-identity",
    startMs: Date.UTC(2026, 0, 1, 12, 0, 0),
  });
});

afterEach(async () => {
  await server.stop(true);
});

async function createCitizen(body: Record<string, unknown>) {
  const res = await fetch(`${server.url}/__control/citizens`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      firstName: "Shared",
      lastName: "Identity",
      city: "nyc",
      archetype: "enthusiastic_responder",
      ...body,
    }),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function getCitizen(identity: string) {
  const res = await fetch(
    `${server.url}/__control/citizens/${encodeURIComponent(identity)}`,
  );
  return { status: res.status, json: (await res.json()) as any };
}

describe("citizens control duplicate explicit identity", () => {
  it("rejects a duplicate email in a different case and keeps the first citizen resolvable", async () => {
    const first = await createCitizen({
      citizenId: "cit_dup_email_a",
      email: "Shared.Identity@isolated.example",
    });
    expect(first.status).toBe(201);

    const second = await createCitizen({
      citizenId: "cit_dup_email_b",
      email: "shared.identity@isolated.example",
    });
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({
      ok: false,
      error: "citizen_identity_conflict",
      field: "email",
      citizenId: "cit_dup_email_a",
    });

    const resolved = await getCitizen("shared.identity@isolated.example");
    expect(resolved.status).toBe(200);
    expect(resolved.json.citizen.citizenId).toBe("cit_dup_email_a");
  });

  it("rejects a duplicate phone in a different format", async () => {
    const first = await createCitizen({
      citizenId: "cit_dup_phone_a",
      phone: "+1 (212) 555-0147",
    });
    expect(first.status).toBe(201);

    const second = await createCitizen({
      citizenId: "cit_dup_phone_b",
      phone: "+12125550147",
    });
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({
      ok: false,
      error: "citizen_identity_conflict",
      field: "phone",
      citizenId: "cit_dup_phone_a",
    });
  });

  it("rejects a duplicate linkedinHandle", async () => {
    const first = await createCitizen({
      citizenId: "cit_dup_handle_a",
      linkedinHandle: "shared-identity-handle",
    });
    expect(first.status).toBe(201);

    const second = await createCitizen({
      citizenId: "cit_dup_handle_b",
      linkedinHandle: "shared-identity-handle",
    });
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({
      ok: false,
      error: "citizen_identity_conflict",
      field: "linkedinHandle",
      citizenId: "cit_dup_handle_a",
    });
  });

  it("rejects a duplicate apolloPersonId", async () => {
    const first = await createCitizen({
      citizenId: "cit_dup_apollo_a",
      apolloPersonId: "apollo_shared_identity_1",
    });
    expect(first.status).toBe(201);

    const second = await createCitizen({
      citizenId: "cit_dup_apollo_b",
      apolloPersonId: "apollo_shared_identity_1",
    });
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({
      ok: false,
      error: "citizen_identity_conflict",
      field: "apolloPersonId",
      citizenId: "cit_dup_apollo_a",
    });
  });

  it("keeps the old citizen's state intact after a rejected create", async () => {
    const first = await createCitizen({
      citizenId: "cit_dup_state_a",
      email: "state.intact@isolated.example",
    });
    expect(first.status).toBe(201);

    const trigger = await fetch(
      `${server.url}/__control/citizens/cit_dup_state_a/trigger`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reply_positive" }),
      },
    );
    expect(trigger.status).toBe(200);

    const second = await createCitizen({
      citizenId: "cit_dup_state_b",
      email: "state.intact@isolated.example",
    });
    expect(second.status).toBe(409);

    const resolved = await getCitizen("state.intact@isolated.example");
    expect(resolved.status).toBe(200);
    expect(resolved.json.citizen.citizenId).toBe("cit_dup_state_a");
    expect(resolved.json.citizen.state.repliesSent).toBe(1);
  });

  it("still creates citizens with a different email and repeated default creates", async () => {
    const first = await createCitizen({
      citizenId: "cit_dup_control_a",
      email: "control.one@isolated.example",
    });
    expect(first.status).toBe(201);

    const different = await createCitizen({
      citizenId: "cit_dup_control_b",
      email: "control.two@isolated.example",
    });
    expect(different.status).toBe(201);

    const defaultOne = await createCitizen({ citizenId: "cit_dup_default_a" });
    expect(defaultOne.status).toBe(201);

    const defaultTwo = await createCitizen({ citizenId: "cit_dup_default_b" });
    expect(defaultTwo.status).toBe(201);
  });
});
