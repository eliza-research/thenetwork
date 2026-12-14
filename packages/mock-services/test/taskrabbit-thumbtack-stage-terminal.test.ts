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
    url: "https://example.test/taskrabbit-thumbtack-stage-terminal",
  });
  expect(status).toBe(201);
  return String((body.subscription as JsonBody).id);
}

async function webhookCount(sinkId: string, prefix: string): Promise<number> {
  const { status, body } = await request("GET", "/_mock/webhooks");
  expect(status).toBe(200);
  const history = body.history as JsonBody[];
  return history.filter(
    (entry) =>
      entry.subscriptionId === sinkId &&
      typeof entry.eventType === "string" &&
      entry.eventType.startsWith(prefix),
  ).length;
}

async function createTask(): Promise<string> {
  const { status, body } = await request("POST", "/exchange/taskrabbit/v1/tasks", {
    taskerId: "tr_1",
    description: "Assemble a shelf",
  });
  expect(status).toBe(201);
  const task = body.task as JsonBody;
  expect(task.status).toBe("requested");
  return String(task.id);
}

async function createQuote(): Promise<string> {
  const { status, body } = await request("POST", "/exchange/thumbtack/v2/quotes", {
    proId: "pro_1",
    message: "Fix a sink",
    price: 120,
  });
  expect(status).toBe(201);
  const quote = body.quote as JsonBody;
  expect(quote.status).toBe("sent");
  return String(quote.id);
}

describe("TaskRabbit and Thumbtack stage terminal states", () => {
  it("rejects an unknown TaskRabbit status without changing the task or dispatching a webhook", async () => {
    const sinkId = await registerSink();
    const taskId = await createTask();
    const before = await webhookCount(sinkId, "task.");

    const rejected = await request("PATCH", `/exchange/taskrabbit/v1/tasks/${taskId}`, {
      status: "banana",
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe("invalid_status");
    expect(await webhookCount(sinkId, "task.")).toBe(before);

    const unchanged = await request("PATCH", `/exchange/taskrabbit/v1/tasks/${taskId}`, {
      status: "requested",
    });
    expect(unchanged.status).toBe(200);
    expect((unchanged.body.task as JsonBody).status).toBe("requested");
  });

  it("does not let a completed task be rewound, allows the same status, and keeps verb paths working", async () => {
    const sinkId = await registerSink();
    const taskId = await createTask();

    const accepted = await request("POST", `/exchange/taskrabbit/v1/tasks/${taskId}/accept`, {});
    expect(accepted.status).toBe(200);
    expect((accepted.body.task as JsonBody).status).toBe("accepted");
    const completed = await request("POST", `/exchange/taskrabbit/v1/tasks/${taskId}/complete`, {});
    expect(completed.status).toBe(200);
    expect((completed.body.task as JsonBody).status).toBe("completed");
    const before = await webhookCount(sinkId, "task.");

    const rewound = await request("PATCH", `/exchange/taskrabbit/v1/tasks/${taskId}`, {
      status: "accepted",
    });
    expect(rewound.status).toBe(409);
    expect(rewound.body.error).toBe("task_already_finished");
    expect(await webhookCount(sinkId, "task.")).toBe(before);

    const same = await request("PATCH", `/exchange/taskrabbit/v1/tasks/${taskId}`, {
      status: "completed",
    });
    expect(same.status).toBe(200);
    expect((same.body.task as JsonBody).status).toBe("completed");
    expect(await webhookCount(sinkId, "task.")).toBe(before);

    const retried = await request("POST", `/exchange/taskrabbit/v1/tasks/${taskId}/complete`, {});
    expect(retried.status).toBe(200);
    expect((retried.body.task as JsonBody).status).toBe("completed");
    expect(await webhookCount(sinkId, "task.")).toBe(before);

    const otherId = await createTask();
    const cancelled = await request("POST", `/exchange/taskrabbit/v1/tasks/${otherId}/cancel`, {});
    expect(cancelled.status).toBe(200);
    expect((cancelled.body.task as JsonBody).status).toBe("cancelled");
  });

  it("rejects an unknown Thumbtack status without storing replyText or dispatching a webhook", async () => {
    const sinkId = await registerSink();
    const quoteId = await createQuote();
    const before = await webhookCount(sinkId, "quote.");

    const rejected = await request("PATCH", `/exchange/thumbtack/v2/quotes/${quoteId}`, {
      status: "banana",
      replyText: "Thanks for asking",
    });
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe("invalid_status");
    expect(await webhookCount(sinkId, "quote.")).toBe(before);

    const unchanged = await request("PATCH", `/exchange/thumbtack/v2/quotes/${quoteId}`, {
      status: "sent",
    });
    expect(unchanged.status).toBe(200);
    expect((unchanged.body.quote as JsonBody).status).toBe("sent");
    expect((unchanged.body.quote as JsonBody).replyText).not.toBe("Thanks for asking");
  });

  it("does not let a cancelled quote become accepted", async () => {
    const sinkId = await registerSink();
    const quoteId = await createQuote();
    const cancelled = await request("PATCH", `/exchange/thumbtack/v2/quotes/${quoteId}`, {
      status: "cancelled",
      replyText: "Sorry, cannot do it",
    });
    expect(cancelled.status).toBe(200);
    const before = await webhookCount(sinkId, "quote.");

    const rewound = await request("PATCH", `/exchange/thumbtack/v2/quotes/${quoteId}`, {
      status: "accepted",
    });
    expect(rewound.status).toBe(409);
    expect(rewound.body.error).toBe("quote_already_finished");
    expect(await webhookCount(sinkId, "quote.")).toBe(before);

    const same = await request("PATCH", `/exchange/thumbtack/v2/quotes/${quoteId}`, {
      status: "cancelled",
      replyText: "Changed my mind",
    });
    expect(same.status).toBe(200);
    expect((same.body.quote as JsonBody).status).toBe("cancelled");
    expect((same.body.quote as JsonBody).replyText).toBe("Sorry, cannot do it");
    expect(await webhookCount(sinkId, "quote.")).toBe(before);
  });
});
