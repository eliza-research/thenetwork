import { describe, expect, it } from "vitest";
import { resolveStateBackendConfig } from "./alchemy-sites.ts";

const prefix = "alchemy/thenetwork-sites/";

describe("resolveStateBackendConfig environment spelling", () => {
  it("reads the state store and local-state flag case-insensitively", () => {
    for (const value of ["cloudflare", "Cloudflare", "CLOUDFLARE", " cloudflare "]) {
      expect(resolveStateBackendConfig("production", prefix, {
        ALCHEMY_STATE_STORE: value,
        CLOUDFLARE_ACCOUNT_ID: "acc-123",
      })).toEqual({ kind: "cloudflare", accountId: "acc-123" });
    }

    for (const value of ["1", "true", "TRUE", "yes", "YES"]) {
      expect(resolveStateBackendConfig("production", prefix, {
        ALCHEMY_ALLOW_LOCAL_STATE: value,
      })).toEqual({ kind: "local" });
    }
  });

  it("still refuses unknown stores and false local-state values", () => {
    for (const env of [
      { ALCHEMY_STATE_STORE: "local" },
      { ALCHEMY_STATE_STORE: "r2" },
      { ALCHEMY_ALLOW_LOCAL_STATE: "false" },
      { ALCHEMY_ALLOW_LOCAL_STATE: "no" },
      { ALCHEMY_ALLOW_LOCAL_STATE: "0" },
      { ALCHEMY_ALLOW_LOCAL_STATE: "2" },
    ]) {
      expect(() => resolveStateBackendConfig("production", prefix, env))
        .toThrow(/requires durable Alchemy state/);
    }
  });
});
