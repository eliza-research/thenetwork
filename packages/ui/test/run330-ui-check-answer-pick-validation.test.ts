import { describe, expect, test } from "vitest";
import { answerPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-check-answer-pick-validation", () => {
  test("ui-check-answer-pick-validation", async () => {
    let calls = 0; globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ state: "proposed", proposed: [1], revision: 2 }), { status: 200 }); }) as never; await expect(answerPhotoCheck("token", Number.NaN, { answer: "send" }, [1, 2])).resolves.toMatchObject({ answer: { kind: "CheckInvalid" } }); await expect(answerPhotoCheck("token", 1, { answer: "pick", numbers: [1, 1] }, [1, 2])).resolves.toMatchObject({ answer: { kind: "CheckInvalid" } }); await expect(answerPhotoCheck("token", 1, { answer: "pick", numbers: [9] }, [1, 2])).resolves.toMatchObject({ answer: { kind: "CheckInvalid" } }); expect(calls).toBe(0);
    await expect(answerPhotoCheck("token", 1, { answer: "pick", numbers: [2, 1] }, [1, 2])).resolves.toMatchObject({ answer: { kind: "CheckProposed", proposedCount: 1 }, proposed: [1], revision: 2 }); expect(calls).toBe(1);
  });
});
