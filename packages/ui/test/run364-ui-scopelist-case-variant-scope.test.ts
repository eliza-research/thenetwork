import { describe, expect, test } from "vitest";
import { dedupeScopes, scopeDescription } from "../src/components/ScopeList.tsx";

describe("ui-scopelist-case-variant-scope", () => {
  test("ui-scopelist-case-variant-scope", () => {
    expect(scopeDescription("APPS:READ")).toBe(scopeDescription("apps:read"));
    expect(dedupeScopes(["apps:read", "APPS:READ", " apps:read "])).toEqual(["apps:read"]);
    expect(() => scopeDescription("nope:nope")).toThrow();
    expect(dedupeScopes([" APPS:READ ", "apps:read"])).toEqual([" APPS:READ "]);
    expect(dedupeScopes(["apps:read", "profile:read", "APPS:READ"])).toEqual(["apps:read", "profile:read"]);
  });
});
