import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMockServices } from "../src/index.ts";

type JsonBody = { [key: string]: unknown };

let baseUrl = "";
let close: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const started = await startMockServices({ port: 0 });
  baseUrl = started.url;
  close = () => started.stop(true);
});

afterAll(async () => {
  await close?.();
});

async function request(
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; body: JsonBody }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as JsonBody };
}

async function registerSink(): Promise<string> {
  const { status, body } = await request("POST", "/_mock/webhooks/register", {
    service: "jobs",
    url: "https://example.test/ats-stage-terminal",
  });
  expect(status).toBe(200);
  return String(body.sinkId);
}

async function stageChangedCount(sinkId: string): Promise<number> {
  const { status, body } = await request(
    "GET",
    `/_mock/webhooks?service=jobs&sinkId=${encodeURIComponent(sinkId)}`,
  );
  expect(status).toBe(200);
  const history = body.history as JsonBody[];
  return history.filter((entry) => entry.type === "application.stage_changed").length;
}

async function createApplication(): Promise<string> {
  const { status, body } = await request(
    "POST",
    "/ats/greenhouse/v1/boards/acme/jobs/job_gh_1/applications",
    { first_name: "Ada", email: "ada@example.test" },
  );
  expect(status).toBe(201);
  expect(body.status).toBe("applied");
  return String(body.id);
}

function setStage(appId: string, status: string) {
  return request("PATCH", `/ats/greenhouse/applications/${appId}/stage`, { status });
}

describe("ATS application stage terminal states", () => {
  it("rejects an unknown status without changing the application or dispatching a webhook", async () => {
    const sinkId = await registerSink();
    const appId = await createApplication();

    const rejected = await setStage(appId, "banana");
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe("invalid_status");
    expect(await stageChangedCount(sinkId)).toBe(0);

    const unchanged = await setStage(appId, "applied");
    expect(unchanged.status).toBe(200);
    expect((unchanged.body.application as JsonBody).status).toBe("applied");
  });

  it("does not let a hired application be rewound, but allows the same terminal status", async () => {
    const sinkId = await registerSink();
    const appId = await createApplication();
    expect((await setStage(appId, "hired")).status).toBe(200);
    const before = await stageChangedCount(sinkId);

    const rewound = await setStage(appId, "applied");
    expect(rewound.status).toBe(409);
    expect(rewound.body.error).toBe("application_already_decided");
    expect(await stageChangedCount(sinkId)).toBe(before);

    const same = await setStage(appId, "hired");
    expect(same.status).toBe(200);
    expect((same.body.application as JsonBody).status).toBe("hired");
  });

  it("does not let a rejected application become interview or hired", async () => {
    const sinkId = await registerSink();
    const appId = await createApplication();
    expect((await setStage(appId, "rejected")).status).toBe(200);
    const before = await stageChangedCount(sinkId);

    for (const status of ["interview", "hired"]) {
      const res = await setStage(appId, status);
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("application_already_decided");
    }
    expect(await stageChangedCount(sinkId)).toBe(before);
  });

  it("still walks applied to screening to interview to hired with one webhook per transition", async () => {
    const sinkId = await registerSink();
    const appId = await createApplication();

    for (const status of ["screening", "interview", "hired"]) {
      const res = await setStage(appId, status);
      expect(res.status).toBe(200);
      expect((res.body.application as JsonBody).status).toBe(status);
    }
    expect(await stageChangedCount(sinkId)).toBe(3);
  });
});
