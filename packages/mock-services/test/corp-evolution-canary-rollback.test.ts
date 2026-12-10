import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp evolution canary rollback", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({ port: 0, seed: 42 });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  it("refuses a second rollback of an already rolled-back canary", async () => {
    const base = `${mock.url}/mock/corp/evolution`;
    const post = async (path: string, body: Record<string, unknown>) => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };

    const proposal = await post("/proposals", {
      title: "Routine improvement",
      changedPaths: ["apps/observatory/src/example.ts"],
    });
    expect(proposal.status).toBe(201);
    const proposalId = String((proposal.json.proposal as Record<string, unknown>).id);

    const gates = await post(`/proposals/${proposalId}/gates`, {
      quint: true,
      dafny: true,
      sim: true,
      security: true,
    });
    expect(gates.status).toBe(200);

    const merged = await post(`/proposals/${proposalId}/merge`, {});
    expect(merged.status).toBe(201);
    const canaryId = String((merged.json.canary as Record<string, unknown>).id);

    const first = await post(`/canaries/${canaryId}/rollback`, { reason: "error spike" });
    expect(first.status).toBe(200);
    expect((first.json.canary as Record<string, unknown>).status).toBe("rolled_back");
    expect((first.json.canary as Record<string, unknown>).rollbackReason).toBe("error spike");

    const second = await post(`/canaries/${canaryId}/rollback`, { reason: "overwrite attempt" });
    expect(second.status).toBe(409);
    expect(second.json.code).toBe("ALREADY_ROLLED_BACK");

    const after = await fetch(`${base}/canaries/${canaryId}`);
    const afterJson = (await after.json()) as Record<string, unknown>;
    expect((afterJson.canary as Record<string, unknown>).rollbackReason).toBe("error spike");
  });
});
