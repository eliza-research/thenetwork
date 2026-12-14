import { describe, expect, test } from "vitest";
import { handleUtilityWeb } from "../src/web/utility.ts";

describe("mock-mail-id-malformed", () => {
  test("mock-mail-id-malformed", () => {
    const res = await handleUtilityWeb(ctx, new Request("http://x/web/mail/%E0%A4%A"), new URL("http://x/web/mail/%E0%A4%A"));
    expect(res!.response.status).toBe(404);
  });
});
