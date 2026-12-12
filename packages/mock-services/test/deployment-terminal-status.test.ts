import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type DeploymentPayload = {
  ok: boolean;
  code?: string;
  deployment?: {
    id: string;
    state: string;
    trafficPct: number;
    statuses: Array<{ state: string; trafficPct: number }>;
  };
};

async function postDeployment(
  server: MockServicesServer,
  body: Record<string, unknown>,
): Promise<{ status: number; json: DeploymentPayload }> {
  const res = await fetch(`${server.url}/mock/corp/github/repos/thenetwork/core/deployments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as DeploymentPayload };
}

async function getDeployment(
  server: MockServicesServer,
  deploymentId: string,
): Promise<DeploymentPayload["deployment"]> {
  const res = await fetch(`${server.url}/mock/corp/github/repos/thenetwork/core/deployments`);
  expect(res.status).toBe(200);
  const list = (await res.json()) as { deployments: Array<NonNullable<DeploymentPayload["deployment"]>> };
  return list.deployments.find((d) => d.id === deploymentId);
}

async function postDeploymentStatus(
  server: MockServicesServer,
  deploymentId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; json: DeploymentPayload }> {
  const res = await fetch(
    `${server.url}/mock/corp/github/repos/thenetwork/core/deployments/${deploymentId}/statuses`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
  return { status: res.status, json: (await res.json()) as DeploymentPayload };
}

describe("deployment terminal status guard", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("rejects a status that rewinds a successful deployment", async () => {
    const created = await postDeployment(server, { ref: "develop", trafficPct: 1 });
    expect(created.status).toBe(201);
    const deploymentId = created.json.deployment!.id;
    const succeeded = await postDeploymentStatus(server, deploymentId, { state: "success", trafficPct: 100 });
    expect(succeeded.status).toBe(201);
    expect(succeeded.json.deployment!.state).toBe("success");
    const rewound = await postDeploymentStatus(server, deploymentId, { state: "in_progress", trafficPct: 50 });
    expect(rewound.status).toBe(409);
    expect(rewound.json.ok).toBe(false);
    expect(rewound.json.code).toBe("DEPLOYMENT_ALREADY_RESOLVED");
    const unchanged = await getDeployment(server, deploymentId);
    expect(unchanged!.state).toBe("success");
    expect(unchanged!.trafficPct).toBe(100);
    expect(unchanged!.statuses.length).toBe(1);
  });

  test("rejects a status that rewinds a failed deployment", async () => {
    const created = await postDeployment(server, { ref: "develop", trafficPct: 10 });
    expect(created.status).toBe(201);
    const deploymentId = created.json.deployment!.id;
    const failed = await postDeploymentStatus(server, deploymentId, { state: "failure", trafficPct: 0 });
    expect(failed.status).toBe(201);
    expect(failed.json.deployment!.state).toBe("failure");
    const rewound = await postDeploymentStatus(server, deploymentId, { state: "success", trafficPct: 100 });
    expect(rewound.status).toBe(409);
    expect(rewound.json.code).toBe("DEPLOYMENT_ALREADY_RESOLVED");
    const unchanged = await getDeployment(server, deploymentId);
    expect(unchanged!.state).toBe("failure");
    expect(unchanged!.trafficPct).toBe(0);
    expect(unchanged!.statuses.length).toBe(1);
  });

  test("still allows the pending to in_progress to success walk", async () => {
    const created = await postDeployment(server, { ref: "develop", trafficPct: 1 });
    expect(created.status).toBe(201);
    const deploymentId = created.json.deployment!.id;
    const started = await postDeploymentStatus(server, deploymentId, { state: "in_progress", trafficPct: 25 });
    expect(started.status).toBe(201);
    expect(started.json.deployment!.state).toBe("in_progress");
    const succeeded = await postDeploymentStatus(server, deploymentId, { state: "success", trafficPct: 100 });
    expect(succeeded.status).toBe(201);
    expect(succeeded.json.deployment!.state).toBe("success");
    expect(succeeded.json.deployment!.statuses.length).toBe(2);
  });
});
