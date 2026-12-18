// spec/localExchange.md, "Story: Exchange housing, items, rentals, and local services safely among adults"
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "vitest";
import { serveHttp } from "../packages/core/src/runtime/http.ts";
import { startWebsiteServer, websiteSearchQuery } from "./test-browser-agents.ts";

const script = join(import.meta.dirname, "test-browser-agents.ts");

test.each([
  ["  - status: Results 0 for orchid 12345aef", "orchid 12345aef"],
  ["  - status: Results 1 – 20 of 22 for solar\n  - button \"Advanced search:\"", "solar"],
  ["- status: Results 0 for orchid 12345678", "orchid 12345678"],
  ["- status: No results for “orchid 12345aef”", "orchid 12345aef"],
  ["- status: 2 results for “solar”", "solar"],
  ["- status: solar 2", "solar"],
  ["- text: Results 1 – 20 of 22 for solar", ""],
  ["- status: Results 1 – 20 of for solar", ""],
])("read only the submitted query from the search status %s", (tree, query) => {
  expect(websiteSearchQuery(tree)).toBe(query);
});

test("start a website server from the agent when there is no compiled server file", async () => {
  const service = await startWebsiteServer(import.meta.dirname, async ({ port }) => {
    expect(port).toBe(0);
    const server = await serveHttp({ port, hostname: "127.0.0.1", fetch: () => new Response("ready") });
    return { origin: server.url.origin, close: () => server.stop() };
  });
  try {
    expect(await (await fetch(service.origin)).text()).toBe("ready");
  } finally {
    await service.close();
  }
  await expect(startWebsiteServer(import.meta.dirname)).rejects.toThrow("Update vibestack-emulators");
});

const refusals: [args: string[], mode: string | undefined, reason: string][] = [
  [["--websites"], "approve-local", "Practice requires --websites --browse"],
  [["--browse"], "approve-local", "Use --browse with --websites"],
  [["--websites", "--browse"], undefined, "Set VIBESTACK_TWINS_PRACTICE"],
  [["--websites", "--browse"], "yes", "Set VIBESTACK_TWINS_PRACTICE"],
  [["--websites", "--browse"], "read-only", "Update vibestack-emulators"],
];

test.each(refusals)("refuse incomplete local browser practice %j with mode %s", (args, mode, reason) => {
  const run = spawnSync(process.execPath, ["--import", "tsx", script, ...args, "craigslist"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, VIBESTACK_EMULATORS_DIR: import.meta.dirname, VIBESTACK_TWINS_PRACTICE: mode },
  });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain(reason);
  expect(run.stdout).not.toContain('"ok":true');
});
