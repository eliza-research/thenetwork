import { afterAll, beforeAll, expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const secret = "career-posting-duty-colleagues-signed-fixture";
const clock = new SimClock(Date.UTC(2026, 10, 12, 17));
let url: string, db: SQL, service: NetworkService;
let turnId = 0;

async function turn(from: string, text: string) {
  const messageId = `duty-${++turnId}`;
  const payload: TurnRequest = { messageId, from, text, receivedAt: clock.now(), channel: "blooio", to: null, transport: "sms" };
  const body = JSON.stringify(payload);
  const res = await service.fetch(new Request(`http://127.0.0.1${TURN_PATH}`, { method: "POST", body, headers: {
    "content-type": "application/json",
    ...await svcSign(secret, { method: "POST", path: TURN_PATH, id: messageId, body, nowS: Math.floor(clock.now() / 1000) }),
  } }));
  expect(res.status).toBe(200);
  clock.advance(MINUTE);
  return (await res.json() as { replies: string[] }).replies;
}
const staff = (path: string, body?: object) => service.fetch(new Request(`http://127.0.0.1/apps/career${path}`, {
  method: body ? "POST" : "GET", headers: { authorization: "Bearer adm-tok", ...(body ? { "content-type": "application/json" } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
}));

beforeAll(async () => {
  if (!pgAvailable) return;
  url = await testDb();
  db = new SQL({ url, max: 2 });
  service = new NetworkService({ url, clock, instance: "career-posting-duty-colleagues", log: () => {}, photoStorage: null, notify: false,
    tokens: "admin:adm-tok", env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "career:nyc" }], adapter: () => new DryRunAdapter(() => {}) });
  await service.start();
  expect((await staff("/matching", { on: true })).status).toBe(200);
}, 120_000);

afterAll(async () => {
  await service?.close();
  await db?.close();
  await dropTestDb();
});

async function join(phone: string, line: string) {
  await turn(phone, `join career\n${line}`);
  return (await service.memberApps(phone))[0]!.memberId as string;
}
async function saveSearch(phone: string, type?: string) {
  const draft = await turn(phone, `CAREER JOB SEARCH data analyst; level 2; minimum $85,000; mode remote; skills sql=4${type ? `; type ${type}` : ""}`);
  const proof = /CONFIRM CAREER JOB SEARCH search_[a-p]{16}/.exec(draft[0] ?? "")?.[0];
  expect(proof).toBeDefined();
  expect(await turn(phone, proof!)).toEqual(["I saved your Career job search. I'll ask you before any introduction."]);
}

test.skipIf(!pgAvailable)("freelancers the new hire will coordinate do not turn a full-time job post into a contract post", async () => {
  const employerPhone = "+12125550301";
  const employer = await join(employerPhone, "My name is Sam. I am 36 years old.");
  const readBack = await turn(employerPhone,
    "We're hiring a data analyst, level 2, 3 openings, $90k-$125k, remote. You'll coordinate our freelance researchers. Full-time. Must have SQL level 2");
  expect(readBack[0]).toMatch(/^Here's your job post: Data analyst, 3 openings, \$90k-\$125k a year, remote\..*Reply yes to post it/);
  expect((await turn(employerPhone, "yes"))[0]).toMatch(/^Posted: data analyst\./);
  expect(await (await staff(`/employers/${employer}/verify`, { company: "Acme", note: "Verified by a staff reviewer." })).json()).toEqual({ ok: true });
  const tags = (await db`select tags from network.facets where app_id='career' and member_id=${employer}`).flatMap(row => row.tags as string[]);
  expect(tags.filter(tag => tag.startsWith("career:job_type:"))).toEqual(["career:job_type:full_time"]);

  const seekers = [
    { phone: "+12125550302", name: "Rae", type: "full_time" },
    { phone: "+12125550303", name: "Uma", type: undefined },
    { phone: "+12125550304", name: "Kai", type: "contract" },
  ] as const;
  const ids: string[] = [];
  for (const seeker of seekers) {
    ids.push(await join(seeker.phone, `My name is ${seeker.name}. I am 29 years old.`));
    await saveSearch(seeker.phone, seeker.type);
  }

  const day = Math.floor((clock.now() + 24 * HOUR) / (24 * HOUR)) * 24 * HOUR + 19 * HOUR;
  clock.advance((day >= clock.now() + 24 * HOUR ? day : day + 24 * HOUR) - clock.now());
  await service.runtimeFor("career")!.tick();
  for (let run = 0; run < 3; run++) await service.reviewJudgeTick();
  const items = (await (await staff("/review")).json()).items as { proposal: { participants: string[] } }[];
  const paired = (id: string) => items.some(item => item.proposal.participants.includes(id) && item.proposal.participants.includes(employer));
  expect(ids.map(paired)).toEqual([true, true, false]);
}, 300_000);
