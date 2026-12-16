import { afterEach, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("age-assurance zero retention", () => {
  const servers: MockServicesServer[] = [];
  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!.stop(true);
  });

  it("the signed token carries the age band, never the exact birthdate", async () => {
    const mock = await startMockServices({ seed: 7 });
    servers.push(mock);
    const post = (path: string, body: Record<string, unknown>) =>
      fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const attest = await post("/mock/age-assurance/attest", {
      subjectId: "member-1",
      claimedBirthDate: "1990-01-01",
    });
    expect(attest.status).toBe(201);
    const { token } = (await attest.json()) as { token: Record<string, unknown> };
    expect(token.ageBand).toBe("adult_18_plus");
    expect(token).not.toHaveProperty("birthDateExact");
    expect(JSON.stringify(token)).not.toContain("1990-01-01");

    const verify = await post("/mock/age-assurance/verify", { token });
    expect(verify.status).toBe(200);
    expect(((await verify.json()) as { verified: boolean }).verified).toBe(true);
  });
});
