import { describe, expect, it } from "vitest";
import { WorkersAIClefRater } from "../src/packs/dating/clef.ts";

const env = (model?: string) => ({
  CLOUDFLARE_AI_TOKEN: "token",
  CLOUDFLARE_ACCOUNT_ID: "account",
  ...(model === undefined ? {} : { CLEF_MODEL: model }),
});

describe("WorkersAIClefRater.fromEnv CLEF_MODEL", () => {
  it("reads the flash model in its usual spellings", () => {
    for (const model of ["clef-flash", " clef-flash ", "CLEF-FLASH", "clef_flash"]) {
      expect(WorkersAIClefRater.fromEnv(env(model)).id).toContain("clef-clef-flash-");
    }
  });

  it("keeps the default when unset and honours an explicit override", () => {
    expect(WorkersAIClefRater.fromEnv(env()).id).toContain("clef-clef-");
    expect(WorkersAIClefRater.fromEnv(env("")).id).toContain("clef-clef-");
    expect(WorkersAIClefRater.fromEnv(env("unknown"), { model: "clef-flash" }).id).toContain("clef-clef-flash-");
  });

  it("refuses an unknown model instead of silently billing the dearer one", () => {
    expect(() => WorkersAIClefRater.fromEnv(env("unknown"))).toThrow(/CLEF_MODEL/);
    expect(() => WorkersAIClefRater.fromEnv(env("clef-flashh"))).toThrow(/CLEF_MODEL/);
  });
});
