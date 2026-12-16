import { describe, expect, test } from "vitest";
import { shownScopes } from "../src/components/ScopeList.tsx";

describe("ui-scopelist-padded-scope", () => {
  test("ui-scopelist-padded-scope", () => {
    expect(shownScopes([" read", "read"])).toEqual(["read"]);
    expect(shownScopes(["  ", ""])).toEqual([]);
    expect(shownScopes([" apps:read ", "profile:read", "apps:read"])).toEqual(["apps:read", "profile:read"]);
    expect(shownScopes([])).toEqual([]);
  });
});
