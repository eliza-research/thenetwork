import { describe, expect, test } from "vitest";
import { startStepCode } from "../src/api/stepPages.ts";

describe("ui-stepcode-turnstile-whitespace", () => {
  test("ui-stepcode-turnstile-whitespace", async () => {
    let sent = ""; globalThis.fetch = (async (_url: string, init: { body: string }) => { sent = init.body; return new Response(JSON.stringify({}), { status: 200 }); }) as never; await startStepCode("+14155550132", "   "); expect(JSON.parse(sent)).toEqual({ phone: "+14155550132" });
    await startStepCode("+14155550132", " token1 "); expect(JSON.parse(sent)).toEqual({ phone: "+14155550132", turnstileToken: "token1" });
  });
});
