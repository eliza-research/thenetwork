import { describe, expect, test } from "vitest";
import { checkArgs } from "../src/tools.ts";
import { defaultApps } from "../src/apps.ts";

describe("mcp-checkargs-app-padded", () => {
  test("mcp-checkargs-app-padded", () => {
    const host = defaultApps().slop;
    const result = checkArgs("submit_profile", { app: " Slop ", about: "I like quiet weekends and long walks." }, ["slop"], host);
    expect(result.ok).toBe(true);
    expect(checkArgs("submit_profile", { app: "peon", about: "I like quiet weekends and long walks." }, ["slop"], host).ok).toBe(false);
    const args = { app: " Slop ", about: "I like quiet weekends and long walks." }; expect(checkArgs("submit_profile", args, ["slop"], host).ok).toBe(true); expect(args.app).toBe(" Slop ");
    expect(checkArgs("submit_profile", { app: "   ", about: "I like quiet weekends and long walks." }, ["slop"], host).ok).toBe(false);
  });
});
