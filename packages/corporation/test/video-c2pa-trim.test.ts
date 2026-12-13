import { describe, expect, test } from "vitest";
import { buildC2paProvenance } from "../src/video-outreach.ts";
describe("C2PA provenance trimming", () => {
  test("padded call, provider and badge hash like unpadded", () => {
    const base = { callId: "call1", provider: "tavus", disclosureText: "AI agent", atMs: 1000, badgeLabel: "AI Agent" } as never;
    const padded = { callId: " call1 ", provider: " tavus ", disclosureText: " AI agent ", atMs: 1000, badgeLabel: " AI Agent " } as never;
    expect(buildC2paProvenance(padded)).toEqual(buildC2paProvenance(base));
  });
});
