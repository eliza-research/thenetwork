import { describe, expect, test } from "vitest";
import { routeLabel } from "./backend.ts";

describe("routeLabel", () => {
  test("an id or token segment under /api or /webhooks is masked in the log label", () => {
    expect(routeLabel("/api/auth/otp/start")).toBe("/api/auth/otp");
    expect(routeLabel("/api/photos/page/secret-token-123")).toBe("/api/photos/page");
    expect(routeLabel("/api/members/m_123456/photos")).toBe("/api/members/:id");
    expect(routeLabel("/webhooks/blooio/slop")).toBe("/webhooks/blooio/slop");
    expect(routeLabel("/webhooks/relay/pri_abc123")).toBe("/webhooks/relay/:id");
  });
});
