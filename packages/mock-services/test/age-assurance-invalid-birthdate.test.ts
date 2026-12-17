import { describe, expect, test } from "vitest";
import { handleAgeAssuranceRequest } from "../src/services/age-assurance.ts";

function ctx() {
  let seq = 0;
  return {
    registry: {
      clock: { now: () => Date.UTC(2026, 11, 18) },
      nextId: (_state: unknown, prefix: string) => `${prefix}-${++seq}`,
    },
    state: {
      ageAssurance: {
        attestations: new Map(),
        consumedNonces: new Set(),
        rejectedBiometricPayloads: 0,
      },
    },
  } as never;
}

async function attest(body: Record<string, unknown>) {
  const req = new Request("http://mock/mock/age-assurance/attest", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await handleAgeAssuranceRequest(ctx(), req, new URL(req.url));
  return { status: result!.response.status, body: await result!.response.json() as Record<string, unknown> };
}

describe("age assurance attest birth date", () => {
  test("an invalid claimed birth date does not fall back to the claimed band", async () => {
    const r = await attest({ subjectId: "s1", claimedBirthDate: "2026-02-30", claimedAgeBand: "adult_18_plus" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_AGE_INPUT");
  });
  test("a valid birth date and a band-only claim still attest", async () => {
    expect((await attest({ subjectId: "s1", claimedBirthDate: "2000-01-01" })).status).toBe(201);
    expect((await attest({ subjectId: "s1", claimedAgeBand: "adult_18_plus" })).status).toBe(201);
  });
});
