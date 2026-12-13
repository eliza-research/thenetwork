import { describe, expect, test } from "vitest";
import { datingOptions } from "../src/packs/dating/options.ts";
describe("datingOptions null and array overrides", () => {
  test("null overrides keep defaults and arrays are copied", () => {
    expect(datingOptions({ trust: null } as never).trust.enabled).toBe(true);
    const cues = ["safety:scam_pattern"];
    const opts = datingOptions({ safetyCues: cues });
    cues.push("safety:age_signal");
    expect(opts.safetyCues).toEqual(["safety:scam_pattern"]);
    const plain = datingOptions();
    (plain.safetyCues as string[]).push("mutated");
    expect(datingOptions().safetyCues).not.toContain("mutated");
  });
});
