import { describe, expect, test } from "vitest";
import { AuthMessageView } from "../src/components/AuthMessageView.tsx";

describe("ui-authmessage-retry-backslash", () => {
  test("ui-authmessage-retry-backslash", () => {
    { const out = JSON.stringify(AuthMessageView({ app: "Friends", view: "PleaseRetryView", retryHref: "/\\evil.example" } as never)); expect(out).not.toContain("evil.example"); const blank = JSON.stringify(AuthMessageView({ app: "Friends", view: "PleaseRetryView", text: "  " } as never)); expect(blank).toContain("check your connection"); }
    { const out = JSON.stringify(AuthMessageView({ app: "Friends", view: "PleaseRetryView", retryHref: "/oauth/consents" } as never)); expect(out).toContain("/oauth/consents"); }
  });
});
