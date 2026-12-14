import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-prepare-empty-domains", () => {
  test("mcp-tools-prepare-empty-domains", () => {
    const host = { id: "ntwrk", name: "ntwrk" } as never; expect(checkArgs("prepare_signup", { firstName: "Ada", domains: [] }, [], host).ok).toBe(false);
    const host2 = { id: "ntwrk", name: "ntwrk" } as never; expect(checkArgs("prepare_signup", { firstName: "Ada" }, [], host2).ok).toBe(true);
  });
});
