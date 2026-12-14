import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-manage-domains-enable-disable-overlap", () => {
  test("mcp-manage-domains-enable-disable-overlap", () => {
    const host = defaultApps().ntwrk; expect(checkArgs("manage_domains", { enable: ["dating"], disable: ["dating"] }, [], host).ok).toBe(false);
    expect(checkArgs("manage_domains", { enable: ["dating"] }, [], host).ok).toBe(true);
  });
});
