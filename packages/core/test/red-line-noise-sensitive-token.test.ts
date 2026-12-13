import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines noise-sensitive token", () => {
  it("reads noise_sensitive like quiet_only", () => {
    expect(extractMemberRedLines([], ["noise_sensitive"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["noise-sensitive"]).lowNoiseRequired).toBe(true);
    expect(extractMemberRedLines([], ["quiet_only"]).lowNoiseRequired).toBe(true);
  });
  it("controls: unrelated tokens stay clear", () => {
    expect(extractMemberRedLines([], ["live_music"]).lowNoiseRequired).toBe(false);
  });
});
