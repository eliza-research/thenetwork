import { expect, test } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DAY } from "@thenetwork/core";
import { T } from "../../../packages/engine/src/packs/business/schema.ts";
import { businessTestWorld } from "../../../packages/engine/src/packs/business/testkit.ts";
import { appWiring } from "../../../packages/network/service/packs.ts";
import { createEngine } from "../../../packages/sim/src/engineAdapter.ts";
import { LAB_ARMS } from "../src/lab.ts";
import { createServer, type ObservatoryServer } from "../src/server.ts";
import type { LabRun, ObsState } from "../src/types.ts";

test("the lab engine adapter proposes eligible Peon hires when the world supplies typed jobs", async () => {
  const input = businessTestWorld({ seed: 1, candidates: 90, jobs: 20 });
  const members = new Map(input.members.map(member => [member.id, member]));
  const proposals = await createEngine(appWiring("peon")).propose(input, { city: "nyc", seed: 1 });
  expect(proposals.length).toBeGreaterThan(0);
  for (const proposal of proposals) {
    expect(proposal.category).toBe("professional");
    const job = proposal.participants.find(id => id.startsWith("j"));
    const jobTags = input.facets.filter(facet => facet.memberId === job).flatMap(facet => facet.tags);
    expect(jobTags).toContain(T.verified);
    expect(jobTags.some(tag => tag.startsWith(T.pay))).toBe(true);
    expect(proposal.participants.every(id => (members.get(id)?.age ?? 0) >= 18)).toBe(true);
  }
});

test("game matching remains enabled and lab arms run the selected app pack on the NYC world", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lab-matching-"));
  let server: ObservatoryServer | undefined;
  try {
    const token = "local-matching-lock-0000000000000000";
    server = await createServer({ port: 0, development: false, token, staffRolesUrl: false, peopleUrl: false,
      audit: { dir: join(dir, "audit") }, lab: { dir: join(dir, "server-lab") },
      game: { seed: 1, personas: 80, days: 14, network: "stub", engine: "off", pushMs: 3_600_000, tickMs: 3_600_000 },
      real: { url: undefined, service: false, pollMs: 3_600_000 },
    });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    for (const app of ["peon", "ntwrk"] as const) for (const engine of ["engine-v1", "random", "off"] as const) {
      const control = async (body: unknown) => {
        const res = await fetch(`${server!.url}/api/control?app=${app}`, { method: "POST", headers, body: JSON.stringify(body) });
        const result = await res.json() as { ok: boolean };
        if (res.status !== 200 || !result.ok) throw new Error(`Control failed: ${JSON.stringify(result)}`);
      };
      const state = () => fetch(`${server!.url}/api/state?app=${app}`, { headers }).then(r => r.json()) as Promise<ObsState>;
      await control({ type: "reset", network: "stub", engine });
      await control({ type: "step", ms: (engine === "off" ? 7 : 14) * DAY });
      if (engine === "off") {
        const pair = (await state()).members.filter(m => m.joined && !m.minor && !m.declined && m.state !== "opted_out").slice(0, 2);
        await control({ type: "propose", participants: pair.map(m => m.id) });
        await control({ type: "step", ms: 7 * DAY });
      }
      const s = await state();
      expect(s.stats.invites).toBeGreaterThan(0);
      expect(s.env.matchingLocked).toBeUndefined();
      expect((await (await server.source("game", app)).config()).matchingEnabled).toBe(true);
      expect(s.stats.judge).toMatchObject({ invariants: 0, canaryLeaks: 0, minorContacts: 0 });
    }
    const { lab, url } = server;
    await Promise.all((["peon", "ntwrk"] as const).map(async app => {
      const response = await fetch(`${url}/api/lab/run?app=${app}`, {
        method: "POST", headers, body: JSON.stringify({ app, arms: LAB_ARMS, seeds: [1], days: 7 }),
      });
      expect(response.status).toBe(200);
      const { run } = await response.json() as { run: LabRun };
      expect(run.request.app).toBe(app);
      const deadline = Date.now() + 240_000;
      let done = (await lab.get(run.id))!;
      while ((done.status === "queued" || done.status === "running") && Date.now() < deadline) {
        await sleep(25);
        done = (await lab.get(run.id))!;
      }
      expect({ status: done.status, error: done.error }).toEqual({ status: "done", error: undefined });
      expect(done.results.map(r => r.arm).sort()).toEqual([...LAB_ARMS].sort());
      for (const result of done.results) {
        expect(result).toMatchObject({ app, pack: app, judgeInvariants: 0, canaryLeaks: 0, minorContacts: 0 });
        if (app === "ntwrk") expect(result.meetings).toBeGreaterThan(0);
        else expect(result.meetings).toBe(0);
      }
      expect(JSON.parse(await readFile(done.file, "utf8")).results).toEqual(done.results);
    }));
  } finally {
    await server?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 300_000);
