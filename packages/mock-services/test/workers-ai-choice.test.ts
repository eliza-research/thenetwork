import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

type ClefAnswer = {
  type?: string;
  choice?: string;
  probabilities?: Record<string, number>;
};

type ClefPayload = {
  success: boolean;
  result: { answers: Record<string, ClefAnswer> };
};

async function runClef(
  server: MockServicesServer,
  questions: Record<string, unknown>,
): Promise<ClefPayload> {
  const res = await fetch(
    `${server.url}/cf/client/v4/accounts/acct_1/ai/run/@cf/cloudflare/clef`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer test-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ questions, images: [] }),
    },
  );
  expect(res.status).toBe(200);
  return (await res.json()) as ClefPayload;
}

function probSum(probs: Record<string, number> | undefined): number {
  return Object.values(probs ?? {}).reduce((t, p) => t + p, 0);
}

describe("workers-ai clef choice answers", () => {
  let server: MockServicesServer;

  beforeAll(async () => {
    server = await startMockServices({ seed: 42, startMs: Date.UTC(2026, 10, 18, 15, 0, 0) });
  });

  afterAll(async () => {
    await server?.stop(true);
  });

  test("a choice question with array criteria answers with one of the offered options", async () => {
    const payload = await runClef(server, {
      "aux.verdict": {
        type: "choice",
        instructions: "Pick one.",
        criteria: ["yes", "no"],
      },
    });
    const answer = payload.result.answers["aux.verdict"]!;
    expect(["yes", "no"]).toContain(answer.choice);
    expect(Object.keys(answer.probabilities ?? {}).sort()).toEqual(["no", "yes"]);
    expect(probSum(answer.probabilities)).toBeCloseTo(1, 4);
  });

  test("a choice question with a single option reports probability 1 for that option", async () => {
    const payload = await runClef(server, {
      "aux.only": {
        type: "choice",
        instructions: "Only one option.",
        criteria: { only: "the only option" },
      },
    });
    const answer = payload.result.answers["aux.only"]!;
    expect(answer.choice).toBe("only");
    expect(answer.probabilities).toEqual({ only: 1 });
  });

  test("a choice question without criteria reports probability 1 for the default option", async () => {
    const payload = await runClef(server, {
      "aux.default": { type: "choice", instructions: "No criteria given." },
    });
    const answer = payload.result.answers["aux.default"]!;
    expect(answer.choice).toBe("average");
    expect(answer.probabilities).toEqual({ average: 1 });
  });

  test("a choice question with several options still sums its probabilities to 1", async () => {
    const payload = await runClef(server, {
      "body.type": {
        type: "choice",
        instructions: "Which body type?",
        criteria: {
          slim: "slim",
          athletic: "athletic",
          average: "average",
          curvy: "curvy",
          plus_size: "plus-size",
          unclear: "unclear",
        },
      },
    });
    const answer = payload.result.answers["body.type"]!;
    expect(Object.keys(answer.probabilities ?? {}).sort()).toEqual([
      "athletic",
      "average",
      "curvy",
      "plus_size",
      "slim",
      "unclear",
    ]);
    expect(probSum(answer.probabilities)).toBeCloseTo(1, 4);
  });
});
