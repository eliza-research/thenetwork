import { describe, expect, test } from "vitest";
import { clefFeatures, WorkersAIClefRater, type ClefFetch } from "../src/packs/dating/clef.ts";

const ADULT = { age: 30, ageVerified: true };
const PHOTO = [{ id: "p1", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }];
const score = (n: number) => ({ score: n, confidence: 0.8 });

function raterAnswering(answers: Record<string, unknown>) {
  const fetch: ClefFetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ success: true, result: { answers } }),
  });
  return new WorkersAIClefRater({ token: "t", accountId: "a", fetch });
}

describe("Clef photo gates fail closed", () => {
  test("a response with no gate answers rates nothing", async () => {
    const rater = raterAnswering({
      "rate.face": score(5), "rate.body": score(5), "rate.overall": score(5),
    });
    expect(await rater.rate(ADULT, PHOTO)).toBeNull();
  });

  test("a missing body_visible gate does not count as visible", () => {
    const { x } = clefFeatures({
      "gate.one_adult": { noul: 0.97 },
      "gate.face_visible": { noul: 0.9 },
      "rate.face": score(5), "rate.body": score(5), "rate.overall": score(5),
      "body.type": { choice: "athletic", probabilities: { athletic: 0.9, unclear: 0.1 } },
    });
    expect(x["gate.body_visible"]).toBe(0);
    expect(x["gate.one_adult"]).toBeCloseTo(0.97);
  });

  test("a genuine gate answer at the threshold still rates", async () => {
    const rater = raterAnswering({
      "gate.one_adult": { noul: 0.5 }, "gate.face_visible": { noul: 0.9 }, "gate.body_visible": { noul: 0.2 },
      "rate.face": score(5), "rate.body": score(5), "rate.overall": score(5),
    });
    expect(await rater.rate(ADULT, PHOTO)).not.toBeNull();
  });
});
