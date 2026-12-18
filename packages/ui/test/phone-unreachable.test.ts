import { afterEach, describe, expect, test, vi } from "vitest";
import { confirmNumberChange, startNumberChange } from "../src/api/phone.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const answerWith = (status: number) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "edge" }), {
    status,
    headers: { "content-type": "application/json" },
  })));
};

describe("phone change gateway answers", () => {
  test("502, 503 and 504 all read as unreachable", async () => {
    for (const status of [502, 503, 504]) {
      answerWith(status);
      expect((await startNumberChange("+15551234567")).answer).toBe("PhoneStartUnreachable");
      expect((await confirmNumberChange("123456")).answer).toBe("PhoneConfirmUnreachable");
    }
  });

  test("a plain server failure still reads as failed", async () => {
    answerWith(500);
    expect((await startNumberChange("+15551234567")).answer).toBe("PhoneStartFailed");
    expect((await confirmNumberChange("123456")).answer).toBe("PhoneConfirmFailed");
  });
});
