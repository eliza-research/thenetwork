import { describe, expect, test } from "vitest";
import { answerPhotoCheck } from "../src/api/photosCheck.ts";

describe("ui-check-state-prototype", () => {
  test("ui-check-state-prototype", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ state: "constructor" }), { status: 200 }));
    expect((await answerPhotoCheck("t", 1, { answer: "send" }, [1])).answer.kind).toBe("CheckInvalid");
  });
});
