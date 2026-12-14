import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { smoke } from "../smoke.ts";

const skillText = "name: ntwrk-party\n";
const digest = `sha256:${createHash("sha256").update(skillText).digest("hex")}`;

function fetchWithSkills(skills: unknown): typeof fetch {
  return (async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/") {
      return new Response("<html></html>", {
        headers: {
          "content-type": "text/html",
          "content-security-policy": "frame-ancestors 'none'",
          "strict-transport-security": "max-age=31536000; includeSubDomains",
          "x-frame-options": "DENY",
          "x-content-type-options": "nosniff",
        },
      });
    }
    if (path === "/SKILL.md" || path === "/.well-known/agent-skills/ntwrk-party/SKILL.md") {
      return new Response(skillText, { headers: { "content-type": "text/markdown" } });
    }
    if (path === "/.well-known/agent-skills/index.json") {
      return Response.json({ skills });
    }
    if (path === "/privacy" || path === "/terms") return new Response("ok");
    if (path === "/join") return new Response(null, { status: 302, headers: { location: "/" } });
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
}

async function skillChecks(skills: unknown) {
  const checks = await smoke("https://example.invalid", "ntwrk", { fetchFn: fetchWithSkills(skills) });
  return checks.filter((check) => check.name.startsWith("skills index"));
}

describe("smoke skills index", () => {
  test("a second entry for the same skill fails both skills checks", async () => {
    const checks = await skillChecks([
      { name: "ntwrk-party", digest },
      { name: "ntwrk-party", digest: "sha256:stale" },
    ]);
    expect(checks.map((check) => check.ok)).toEqual([false, false]);
  });

  test("one entry with the matching digest passes both skills checks", async () => {
    const checks = await skillChecks([{ name: "ntwrk-party", digest }]);
    expect(checks.map((check) => check.ok)).toEqual([true, true]);
  });
});
