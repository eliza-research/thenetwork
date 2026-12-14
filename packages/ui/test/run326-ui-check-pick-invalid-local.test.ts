import { describe, expect, test } from "vitest";
import { answerPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-check-pick-invalid-local", () => {
  test("ui-check-pick-invalid-local", async () => {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ state: "proposed", proposed: [2], revision: 3 }), { status: 200 }); }) as never;
    await expect(answerPhotoCheck("token", 2, { answer: "pick", numbers: [9] }, [1, 2])).resolves.toMatchObject({ answer: { kind: "CheckInvalid" } });
    expect(calls).toBe(0);
    await expect(answerPhotoCheck("token", 2, { answer: "pick", numbers: [2, 2] }, [1, 2])).resolves.toMatchObject({ answer: { kind: "CheckInvalid" } });
    expect(calls).toBe(0);
    await expect(answerPhotoCheck("token", 2, { answer: "pick", numbers: [2] }, [1, 2])).resolves.toMatchObject({ answer: { kind: "CheckProposed" }, proposed: [2] });
    expect(calls).toBe(1);
  });
});
