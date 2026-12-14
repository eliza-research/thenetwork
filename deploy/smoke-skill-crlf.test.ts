import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { smoke } from "./smoke.ts";

function fetchWithSkill(skillText: string): typeof fetch {
  const digest = `sha256:${createHash("sha256").update(skillText).digest("hex")}`;
  return (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/SKILL.md" || path === "/.well-known/agent-skills/ntwrk-party/SKILL.md") {
      return new Response(skillText, { status: 200, headers: { "content-type": "text/markdown" } });
    }
    if (path === "/.well-known/agent-skills/index.json") {
      return Response.json({ skills: [{ name: "ntwrk-party", digest }] });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

test("a SKILL.md with CRLF line endings still names the site's skill", async () => {
  const checks = await smoke("https://ntwrk.party", "ntwrk", {
    fetchFn: fetchWithSkill("---\r\nname: ntwrk-party\r\n---\r\n"),
  });
  expect(checks.find((c) => c.name === "/SKILL.md names this site's skill")?.ok).toBe(true);
});

test("a SKILL.md naming a different skill still fails", async () => {
  const checks = await smoke("https://ntwrk.party", "ntwrk", {
    fetchFn: fetchWithSkill("---\r\nname: other-skill\r\n---\r\n"),
  });
  expect(checks.find((c) => c.name === "/SKILL.md names this site's skill")?.ok).toBe(false);
});
