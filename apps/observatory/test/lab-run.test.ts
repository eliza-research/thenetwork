// The simulation lab's run states (observatory lab-run, section 2.21 of
// docs/research/state-machines/observatory.md): queued, running, done, failed. Stand-in child scripts;
// no Postgres.
import { afterAll, beforeAll, expect, test } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lab } from "../src/lab.ts";
import type { LabRun } from "../src/types.ts";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "obs-lab-run-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

const until = async (ok: () => boolean, ms: number) => {
  const deadline = Date.now() + ms;
  while (!ok() && Date.now() < deadline) await sleep(20);
};

test("saved Lab runs hide unattested non-Network results and retain the original files", async () => {
  const runs = join(dir, "saved-provenance");
  await mkdir(runs);
  const result = { arm: "consent", seed: 1, everyoneYes: 0, accept: 0, meetings: 0, judgeInvariants: 0, canaryLeaks: 0, minorContacts: 0 };
  const fixtures = [
    { id: "old-career", app: "career", results: [result], status: "failed" },
    { id: "old-love", app: "love", results: [result], status: "failed" },
    { id: "old-friendship", app: "friendship", results: [result], status: "failed" },
    { id: "old-default", app: undefined, results: [result], status: "done" },
    { id: "attested-career", app: "career", results: [{ ...result, app: "career", pack: "career" }], status: "done" },
  ] as const;
  for (const fixture of fixtures) {
    const file = join(runs, `${fixture.id}.json`);
    const run: LabRun = {
      id: fixture.id, file, request: { app: fixture.app, arms: ["consent"], seeds: [1], days: 1 },
      requestedBy: "fixture", status: "done", createdAt: 1, progress: { done: 1, total: 1 }, results: [...fixture.results],
    };
    await writeFile(file, JSON.stringify(run));
  }
  const lab = new Lab({ dir: runs });
  try {
    for (const fixture of fixtures) {
      const run = await lab.get(fixture.id);
      expect(run?.status).toBe(fixture.status);
      expect(run?.results).toEqual(fixture.status === "done" ? fixture.results : []);
      if (fixture.status === "failed") expect(run?.error).toContain("app and pack could not be verified");
      const saved = JSON.parse(await readFile(run!.file, "utf8"));
      expect(saved).toMatchObject({ status: "done", results: fixture.results });
    }
  } finally { await lab.dispose(); }
});

// SD-502 (observatory D24): the save of the "running" status was outside the try. When it failed, exec
// rejected with no catch, the seed was never counted and the run stayed "running" for ever (LB3).
test("a run whose save fails ends as failed, not running", async () => {
  const script = join(dir, "short-arm.mts");
  await writeFile(script, `import { setTimeout as sleep } from "node:timers/promises"; await sleep(300); console.log(JSON.stringify({ results: [{ arm: "consent", app: "ntwrk", pack: "ntwrk", meetingsHeld: 1 }] }));`);
  const lab = new Lab({ dir: join(dir, "lab-save"), script, concurrency: 1 });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const first = await lab.start({ arms: ["consent"], seeds: [1], days: 1 }, "tester");
    const second = await lab.start({ arms: ["consent"], seeds: [1], days: 1 }, "tester");
    // The second run waits in the queue (its "queued" save is on disk). A directory at its temporary
    // file path makes each later save of that run fail (EISDIR).
    await mkdir(`${second.file}.tmp`);
    await until(() => lab.running === 0 && lab.queued === 0, 30_000);
    await sleep(100);
    expect((await lab.get(first.id))!.status).toBe("done");
    const r = (await lab.get(second.id))!;
    expect(r.status).toBe("failed");
    expect(r.progress.done).toBe(1);
    expect(r.error).toContain("EISDIR");
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    lab.dispose();
  }
}, 60_000);
