import { describe, expect, it } from "vitest";
import { ChaosEngine } from "@vibestack/thenetwork/chaos.ts";

describe("ChaosEngine pathPattern matching", () => {
  it("matches the exact path and sub-paths, but not sibling routes sharing a prefix", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule({
      id: "github-latency",
      service: "*",
      pathPattern: "/discovery/github",
      probability: 1,
      fault: { kind: "latency", medianMs: 100 },
      enabled: true,
    });

    const active = (path: string) => chaos.activeRulesFor("stripe", path, 0).map((r) => r.id);

    expect(active("/discovery/github")).toEqual(["github-latency"]);
    expect(active("/discovery/github/repos")).toEqual(["github-latency"]);
    expect(active("/discovery/github-evil")).toEqual([]);
    expect(active("/discovery/githubXYZ")).toEqual([]);
  });

  it("keeps explicit wildcard patterns matching by prefix", () => {
    const chaos = new ChaosEngine();
    chaos.upsertRule({
      id: "web-captcha",
      service: "*",
      pathPattern: "/web/*",
      probability: 1,
      fault: { kind: "captcha_wave", probability: 1 },
      enabled: true,
    });

    expect(chaos.activeRulesFor("stripe", "/web/linkedin/jobs", 0)).toHaveLength(1);
    expect(chaos.activeRulesFor("stripe", "/api/linkedin/jobs", 0)).toHaveLength(0);
  });
});
