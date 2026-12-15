import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-delegation-agent-uuid", () => {
  test("core-delegation-agent-uuid", () => {
    { const source = readFileSync(new URL("../src/svc/network-delegation.ts", import.meta.url), "utf8"); expect(source).toContain("!uuid(x.agentId.slice(9))"); }
    { expect(source).toContain("parseNetworkDelegation"); }
  });
});
