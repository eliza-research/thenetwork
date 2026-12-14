import { describe, expect, test } from "vitest";
import { verifyCode } from "../src/api/join.ts";

describe("ui-verify-code-fullwidth", () => {
  test("ui-verify-code-fullwidth", async () => {
    let sent = "";
    globalThis.fetch = (async (_url: string, init: { body: string }) => { sent = init.body; return new Response(JSON.stringify({ ok: true }), { status: 200 }); }) as never;
    await expect(verifyCode("+12125550102", "\uff11\uff12\uff13 \uff14\uff15\uff16")).resolves.toEqual({ result: "Verified" });
    expect(JSON.parse(sent)).toEqual({ phone: "+12125550102", code: "123456" });
  });
});
