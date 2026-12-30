import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serveSite } from "./dev.ts";
import { SITES } from "./sites.ts";

describe("apps/site/dev hardening", () => {
  const dirs: string[] = [];
  const servers: Array<{ stop(): void | Promise<void> }> = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) await srv.stop();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("serves static files when outdir has trailing slash, rejects NUL bytes with 404, blocks backslash open redirects, and omits body on HEAD", async () => {
    const dir = mkdtempSync(join(tmpdir(), "site-dev-harden-"));
    dirs.push(dir);
    writeFileSync(join(dir, "index.html"), "<!doctype html><h1>Home</h1>", "utf8");
    writeFileSync(join(dir, "about.html"), "<!doctype html><h1>About</h1>", "utf8");

    const site = SITES[0]!;
    const srv = await serveSite(site, {
      port: 0,
      apiOrigin: "http://127.0.0.1:9",
      outdir: dir + sep, // trailing slash previously broke full.startsWith(outdir + sep)
    });
    servers.push(srv);
    const origin = `http://127.0.0.1:${srv.port}`;

    // Trailing slash outdir still serves index and pages
    const homeRes = await fetch(`${origin}/`);
    expect(homeRes.status).toBe(200);
    expect(await homeRes.text()).toContain("Home");

    // HEAD request returns 200 with empty body
    const headRes = await fetch(`${origin}/about`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");

    // NUL byte path returns clean 404 instead of 500 ERR_INVALID_ARG_VALUE
    const nulRes = await fetch(`${origin}/about%00.html`);
    expect(nulRes.status).toBe(404);

    // Backslash-prefixed trailing-slash path cannot emit a protocol-relative /\evil.example Location
    const redirRes = await fetch(`${origin}/%5Cevil.example/`, { redirect: "manual" });
    if (redirRes.status === 308) {
      const loc = redirRes.headers.get("location") ?? "";
      expect(loc.startsWith("/\\")).toBe(false);
      expect(loc.startsWith("//")).toBe(false);
    }

    const rawBackslashRes = await fetch(`${origin}/\\evil.example/`, { redirect: "manual" });
    if (rawBackslashRes.status === 308) {
      const loc = rawBackslashRes.headers.get("location") ?? "";
      expect(loc.startsWith("/\\")).toBe(false);
      expect(loc.startsWith("//")).toBe(false);
      expect(loc).toBe("/evil.example");
    }
  });
});
