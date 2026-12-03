import { expect, test } from "vitest";
import { loadRelayClefWeights, relayClefDecide, relayClefQuestionsFor } from "../../engine/src/relayClef.ts";
import { relayClassifierFromEnv } from "../service/relay-endpoint.ts";

const weightsPath = `${import.meta.dirname}/../../../evals/relay/clef-relay-weights.json`;

test("without Workers AI credentials every environment gets a classifier that cannot run, so a text the rules pass is blocked (owner decision 2026-11-22, D18)", async () => {
  for (const env of [{ PLATFORM_ENV: "dev" }, { PLATFORM_ENV: "staging" }, { PLATFORM_ENV: "production" }, { PLATFORM_ENV: "staging", CLOUDFLARE_ACCOUNT_ID: "a" }, { PLATFORM_ENV: "dev", CLOUDFLARE_AI_TOKEN: "t" }]) {
    const logs: string[] = [];
    const hookFor = relayClassifierFromEnv(env, l => logs.push(l));
    expect(hookFor).toBeTypeOf("function");
    expect(logs).toEqual(["relay classifier: Workers AI not configured; every relayed text is blocked"]);
    await expect(hookFor("slop")({ text: "see you at 7", kind: "text", context: [], met: false })).rejects.toThrow("relay classifier not configured");
  }
});

test("RELAY_CLEF_WEIGHTS_PATH loads the fitted weights; a bad file stops the start", () => {
  const logs: string[] = [];
  const env = { PLATFORM_ENV: "production", CLOUDFLARE_AI_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
  expect(relayClassifierFromEnv({ ...env, RELAY_CLEF_WEIGHTS_PATH: weightsPath }, l => logs.push(l))).toBeDefined();
  expect(logs.at(-1)).toBe("relay classifier: rules + Clef (clef-flash, weights relay-clef-bank-2026-11-30.2)");
  expect(relayClassifierFromEnv(env, l => logs.push(l))).toBeDefined();
  expect(logs.at(-1)).toContain("weights relay-clef-0-placeholder");
  expect(() => relayClassifierFromEnv({ ...env, RELAY_CLEF_WEIGHTS_PATH: `${import.meta.dirname}/../../../package.json` }, () => {})).toThrow();
});

test("the fitted bank promotes the measured direct threat to a severe block", async () => {
  const weights = await loadRelayClefWeights(weightsPath);
  const threat = relayClefDecide(weights, { threat: 0.8459 });
  expect(threat.block).toEqual(["harassment"]);
  const lowerConfidence = relayClefDecide(weights, { threat: 0.79 });
  expect(lowerConfidence.hold).toEqual(["harassment"]);
  expect(lowerConfidence.block).toEqual([]);
});

test("a strong off-platform answer adds a contact flag only before meeting and preserves the scam flag", async () => {
  const weights = await loadRelayClefWeights(weightsPath);
  const questions = relayClefQuestionsFor(weights);
  const hook = relayClassifierFromEnv({ CLOUDFLARE_AI_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", RELAY_CLEF_WEIGHTS_PATH: weightsPath }, () => {}, undefined, {
    fetch: async () => {
      const answers = Object.fromEntries(Object.entries(questions).map(([id, question]) => {
        if (question.type === "score") return [id, { score: 0, confidence: 0.99 }];
        const noul = id === "money" ? 0.8 : id === "offplatform" ? 0.85 : 0;
        return [id, { noul, confidence: 0.99 }];
      }));
      return Response.json({ success: true, result: { answers } });
    },
  })("ntwrk");

  const item = { text: "Can we switch messaging apps before Saturday?", kind: "text" as const, context: [] };
  await expect(hook({ ...item, met: false })).resolves.toMatchObject({ flags: ["scam", "contact_fishing"], block: [] });
  await expect(hook({ ...item, met: true })).resolves.toMatchObject({ flags: ["scam"], block: [] });
  expect(relayClefDecide(weights, { offplatform: 0.8499 }).hold).not.toContain("contact_fishing");
  expect(relayClefDecide(weights, { personal_info: 0.95 }).hold).toContain("contact_fishing");
});
