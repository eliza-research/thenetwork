import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SimClock } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("corp github completed check run is terminal", () => {
  let mock: MockServicesServer;

  beforeAll(async () => {
    mock = await startMockServices({
      port: 0,
      clock: new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)),
      seed: 42,
    });
  });

  afterAll(async () => {
    await mock.stop(true);
  });

  async function call(
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`${mock.url}/mock/corp/github${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  }

  it("refuses to flip a completed failure to success, so the merge gate stays shut", async () => {
    const prRes = await call("POST", "/repos/thenetwork/core/pulls", {
      title: "Feature work",
      changedPaths: ["packages/corporation/src/feature.ts"],
    });
    expect(prRes.status).toBe(201);
    const pr = prRes.json.pull_request as Record<string, unknown>;
    const prNum = Number(pr.number);
    const headSha = String(pr.headSha);

    const chk = await call("POST", "/repos/thenetwork/core/check-runs", {
      head_sha: headSha,
      name: "formal-gates",
      status: "in_progress",
    });
    expect(chk.status).toBe(201);
    const chkId = String((chk.json.check_run as Record<string, unknown>).id);

    const complete = await call("PATCH", `/repos/thenetwork/core/check-runs/${chkId}`, {
      status: "completed",
      conclusion: "failure",
    });
    expect(complete.status).toBe(200);
    expect((complete.json.check_run as Record<string, unknown>).conclusion).toBe("failure");

    const blocked = await call("PUT", `/repos/thenetwork/core/pulls/${prNum}/merge`, {});
    expect(blocked.status).toBe(412);
    expect(blocked.json.code).toBe("CHECKS_FAILED");

    const flip = await call("PATCH", `/repos/thenetwork/core/check-runs/${chkId}`, {
      status: "completed",
      conclusion: "success",
    });
    expect(flip.status).toBe(409);
    expect(flip.json.code).toBe("CHECK_RUN_ALREADY_COMPLETED");

    const stillBlocked = await call("PUT", `/repos/thenetwork/core/pulls/${prNum}/merge`, {});
    expect(stillBlocked.status).toBe(412);
    expect(stillBlocked.json.code).toBe("CHECKS_FAILED");
  });

  it("refuses to reopen a completed success back to queued", async () => {
    const chk = await call("POST", "/repos/thenetwork/core/check-runs", {
      head_sha: "sha_terminal_success",
      name: "formal-gates",
      status: "completed",
      conclusion: "success",
    });
    expect(chk.status).toBe(201);
    const chkId = String((chk.json.check_run as Record<string, unknown>).id);

    const reopen = await call("PATCH", `/repos/thenetwork/core/check-runs/${chkId}`, {
      status: "queued",
      conclusion: "failure",
    });
    expect(reopen.status).toBe(409);
    expect(reopen.json.code).toBe("CHECK_RUN_ALREADY_COMPLETED");
  });
});
