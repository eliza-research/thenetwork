import { describe, expect, test } from "vitest";
import { handleWorkersAiRequest } from "../src/services/workers-ai.ts";

async function answers(questions: Record<string, unknown>) {
  let seq = 0;
  const ctx = {
    registry: {
      clock: { now: () => 1_700_000_000_000 },
      nextId: () => `cf_ai_${++seq}`,
    },
    state: { sessionId: "test-session", seed: 7 },
    chaos: {
      checkRateLimit: () => ({
        result: { allowed: true, limit: 240, remaining: 239, retryAfterSec: 0, resetAtSec: 0 },
        chaosRuleId: undefined,
      }),
    },
    webhooks: {},
    baseUrl: "http://mock.local",
  };
  const req = new Request(
    "http://mock.local/cf/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef",
    {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ questions, images: [] }),
    },
  );
  const result = await handleWorkersAiRequest(
    ctx as never,
    req,
    new URL(req.url),
  );
  expect(result?.response.status).toBe(200);
  const body = (await result!.response.json()) as {
    result: { answers: Record<string, { choice?: string; probabilities?: Record<string, number>; score?: number }> };
  };
  return body.result.answers;
}

describe("Workers AI twin choice and score answers", () => {
  test("a single-option choice carries probability 1", async () => {
    const result = await answers({
      body_type: { type: "choice", instructions: "Pick", criteria: { average: "Average" } },
    });
    expect(result.body_type?.choice).toBe("average");
    expect(result.body_type?.probabilities).toEqual({ average: 1 });
  });

  test("choice probabilities sum to 1 with four options", async () => {
    const result = await answers({
      body_type: {
        type: "choice",
        instructions: "Pick",
        criteria: { slim: "Slim", average: "Average", athletic: "Athletic", curvy: "Curvy" },
      },
    });
    const probs = Object.values(result.body_type?.probabilities ?? {});
    expect(probs).toHaveLength(4);
    expect(probs.reduce((sum, p) => sum + p, 0)).toBeCloseTo(1, 10);
  });

  test("a one-level score stays at the only level", async () => {
    const result = await answers({
      quality: { type: "score", instructions: "Rate", criteria: ["only"] },
    });
    expect(result.quality?.score).toBe(0);
  });
});
