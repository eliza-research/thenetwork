import { describe, expect, test } from "vitest";
import { ScopeList } from "../src/components/ScopeList.tsx";

describe("ui-scopelist-duplicate-scope", () => {
  test("ui-scopelist-duplicate-scope", () => {
    const out = JSON.stringify(ScopeList({ scopes: [" apps:read ", "apps:read"] })); expect(out.split("li").length - 1).toBe(1);
    expect(() => ScopeList({ scopes: ["nope:read"] })).toThrow(/cannot describe/);
  });
});
