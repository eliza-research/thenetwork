import { describe, expect, test } from "vitest";
import { installOfflineFirewall, type OfflineFirewallRouteLike } from "./offline-firewall.ts";

describe("offline firewall blocked list", () => {
  test("mutating the returned list does not erase blocked evidence", async () => {
    let handler: ((route: OfflineFirewallRouteLike) => Promise<void> | void) | undefined;
    const handle = await installOfflineFirewall({
      route: async (_url, h) => { handler = h; },
    });
    await handler!({
      request: () => ({ url: () => "https://example.com/x", method: () => "GET" }),
      continue: async () => {},
      abort: async () => {},
    });
    expect(handle.blocked).toHaveLength(1);
    (handle.blocked as unknown[]).length = 0;
    expect(handle.blocked).toHaveLength(1);
    expect(() => handle.assertZeroExternalRequests()).toThrow(/blocked 1/);
    handle.reset();
    expect(handle.blocked).toHaveLength(0);
  });
});
