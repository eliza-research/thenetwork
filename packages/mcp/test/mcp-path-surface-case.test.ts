import { describe, expect, test } from "vitest";
import { mcpPath, type Surface } from "../src/apps.ts";
import type { AppId } from "../../core/src/types.ts";

const surface = (v: string) => v as Surface;
const app = (v: string) => v as AppId;

describe("mcpPath surface spelling forms", () => {
  test("a capitalised or padded OpenAI surface gets the OpenAI endpoint path", () => {
    expect(mcpPath(app("ntwrk"), app("slop"), surface("OpenAI"))).toBe("/mcp/slop/openai");
    expect(mcpPath(app(" NTWRK "), app("Slop"), surface(" openai "))).toBe("/mcp/slop/openai");
    expect(mcpPath(app("slop"), app("slop"), surface("OPENAI"))).toBe("/mcp/openai");
  });

  test("plain surfaces keep their paths and an unknown surface gets none", () => {
    expect(mcpPath(app("ntwrk"), app("slop"), surface("full"))).toBe("/mcp/slop");
    expect(mcpPath(app("ntwrk"), app("slop"), surface("openai"))).toBe("/mcp/slop/openai");
    expect(mcpPath(app("ntwrk"), app("slop"), surface("chatgpt"))).toBeUndefined();
    expect(mcpPath(app("ntwrk"), app("unknown"), surface("full"))).toBeUndefined();
  });
});
