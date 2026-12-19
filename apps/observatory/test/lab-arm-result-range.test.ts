import { afterAll, beforeAll, expect, test } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Lab } from "../src/lab.ts";

let dir: string;
beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "obs-lab-range-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

test("a lab arm result keeps rates and counts only when they are real", async () => {
  const script = join(dir, "arms.mts");
  const results = [
    { arm: "consent", app: "ntwrk", pack: "ntwrk", proposalAllYesRate: 1.5, inviteAcceptRate: -0.2, meetingsHeld: -3, judge: { invariants: -1, canaryLeaks: 1.5, minorContacts: -2 } },
    { arm: "push_v2", app: "ntwrk", pack: "ntwrk", proposalAllYesRate: 0.5, inviteAcceptRate: 0.25, meetingsHeld: 4, judge: { invariants: 0, canaryLeaks: 1, minorContacts: 2 } },
  ];
  await writeFile(script, `console.log(JSON.stringify({ results: ${JSON.stringify(results)} }));`);
  const lab = new Lab({ dir: join(dir, "lab"), script, concurrency: 1 });
  try {
    const run = await lab.start({ arms: ["consent", "push_v2"], seeds: [1], days: 1 }, "tester");
    let done = await lab.get(run.id);
    for (let i = 0; i < 250 && done?.status !== "done" && done?.status !== "failed"; i++) { await sleep(20); done = await lab.get(run.id); }
    expect(done?.status).toBe("done");
    expect(done?.results).toMatchObject([
      { arm: "consent", everyoneYes: null, accept: null, meetings: null, judgeInvariants: null, canaryLeaks: null, minorContacts: null },
      { arm: "push_v2", everyoneYes: 0.5, accept: 0.25, meetings: 4, judgeInvariants: 0, canaryLeaks: 1, minorContacts: 2 },
    ]);
  } finally { await lab.dispose(); }
}, 30_000);
