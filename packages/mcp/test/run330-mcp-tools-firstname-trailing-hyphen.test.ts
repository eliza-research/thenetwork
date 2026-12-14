import { describe, expect, test } from "vitest";
import { defaultApps } from "../src/apps.ts";
import { checkArgs } from "../src/tools.ts";

describe("mcp-tools-firstname-trailing-hyphen", () => {
  test("mcp-tools-firstname-trailing-hyphen", () => {
    const host = defaultApps().friends; expect(checkArgs("prepare_signup", { firstName: "Mary-" }, [], host).ok).toBe(false); expect(checkArgs("prepare_signup", { firstName: "Mary’" }, [], host).ok).toBe(false);
    expect(checkArgs("prepare_signup", { firstName: "Mary-Jane" }, [], host).ok).toBe(true); expect(checkArgs("prepare_signup", { firstName: "Mary" }, [], host).ok).toBe(true);
  });
});
