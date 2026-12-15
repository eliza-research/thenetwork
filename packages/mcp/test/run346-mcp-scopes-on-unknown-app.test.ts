import { describe, expect, test } from "vitest";
import { scopesOn } from "../src/store.ts";

describe("mcp-scopes-on-unknown-app", () => {
  test("mcp-scopes-on-unknown-app", () => {
    expect(scopesOn("carrier_pigeon" as never)).toEqual([]);
    expect(scopesOn("ntwrk").length).toBeGreaterThan(0);
  });
});
