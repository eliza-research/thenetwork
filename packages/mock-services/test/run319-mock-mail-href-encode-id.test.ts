import { describe, expect, test } from "vitest";
import { handleUtilityWeb } from "../src/web/utility.ts";

describe("mock-mail-href-encode-id", () => {
  test("mock-mail-href-encode-id", () => {
    // ctx.state.emailMessages with one message id "a/b?x=1"
    const r = await handleUtilityWeb(ctx as never, new Request("http://x/web/mail"), new URL("http://x/web/mail"));
    expect(await r!.response.text()).toContain("/web/mail/a%2Fb%3Fx%3D1");
  });
});
