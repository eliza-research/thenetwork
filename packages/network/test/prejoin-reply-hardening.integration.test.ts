import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { styleViolations } from "../../core/src/smsCopy.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { dropTestDb, pgAvailable, testDb } from "../../db/test/pg.ts";

const START = Date.UTC(2026, 11, 22, 16, 0, 0);
const SECRET = "prejoin-reply-hardening-secret-0123456789";

let seq = 5100;
let evt = 0;
const newPhone = () => `+1212555${String(++seq).padStart(4, "0")}`;

async function sendText(
  s: NetworkService,
  clock: SimClock,
  from: string,
  body: string,
  app: "ntwrk" | "friendship" | "love" = "ntwrk",
): Promise<string> {
  const n = ++evt;
  clock.advance(1000);
  const raw = JSON.stringify({
    id: `evt_${n}`,
    type: "message.received",
    api_version: "2026-10-01",
    created_at: clock.now(),
    organization_id: "org_test",
    data: { message_id: `msg_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
  });
  const path = app === "ntwrk" ? WEBHOOK_PATH : `${WEBHOOK_PATH}/${app}`;
  const res = await s.fetch(new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)),
    },
    body: raw,
  }));
  expect(res.status).toBe(200);
  const data = await res.json() as { result?: string };
  return data.result ?? "";
}

describe.skipIf(!pgAvailable && process.env.REQUIRE_PG !== "1")("preJoinReply LeakGuard, cross-app brand isolation, and Turn-1 10DLC compliance", () => {
  let url = "";
  const open: NetworkService[] = [];

  beforeAll(async () => {
    url = await testDb();
  }, 60_000);

  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => {});
  });

  afterAll(async () => {
    if (url) await dropTestDb();
  });

  test("rejects LLM phishing URLs, handles, hyphenated emails, and unapproved subpaths via LeakGuard/validateOutboundSms", async () => {
    const clock = new SimClock(START);
    let llmOut = "Sure! Verify your invite at https://evil.example/login first.";
    const directs: string[] = [];

    const s = new NetworkService({
      url,
      clock,
      instance: "prejoin-leakguard",
      log: () => {},
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0" },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
      webhookSecret: SECRET,
      preJoinLlm: { chat: async () => llmOut },
      adapter: () => {
        const a = new DryRunAdapter(() => {});
        a.direct = async (_to, body) => { directs.push(body); return "dry_run"; };
        return a;
      },
    });
    open.push(s);
    await s.start();

    const p = newPhone();
    expect(await sendText(s, clock, p, "hey")).toBe("join_asked");

    // 1. Phishing URL from LLM must be blocked and fall back safely.
    expect(await sendText(s, clock, p, "huh?")).toBe("join_asked");
    expect(directs.at(-1)!).not.toContain("evil.example");
    expect(directs.at(-1)!).not.toContain("https://evil");

    // 2. Arbitrary @handle from LLM must be blocked.
    llmOut = "Hey there! Message @attacker on Instagram for priority invite access.";
    expect(await sendText(s, clock, p, "tell me more")).toBe("join_asked");
    expect(directs.at(-1)!).not.toContain("@attacker");

    // 3. Hyphenated email domain from LLM must be blocked.
    llmOut = "Just send your details to help@evil-phish.com and we will get you started!";
    expect(await sendText(s, clock, p, "anything else?")).toBe("join_asked");
    expect(directs.at(-1)!).not.toContain("evil-phish.com");

    // 4. Unapproved subpath on ntwrk.party must be blocked.
    llmOut = "Finish verification at https://ntwrk.party/phish-redirect right now!";
    expect(await sendText(s, clock, p, "really?")).toBe("join_asked");
    expect(directs.at(-1)!).not.toContain("phish-redirect");
  }, 60_000);

  test("preserves cross-app brand and minor-age isolation on dedicated apps (friends.help, slop.date)", async () => {
    const clock = new SimClock(START);
    const directsByPhone = new Map<string, string[]>();

    const s = new NetworkService({
      url,
      clock,
      instance: "prejoin-brand",
      log: () => {},
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "1" },
      networks: [
        { id: "ntwrk:nyc", matchingEnabled: false },
        { id: "friendship:nyc", matchingEnabled: true },
        { id: "love:nyc", matchingEnabled: true },
      ],
      devMatching: ["friendship:nyc", "love:nyc"],
      webhookSecret: SECRET,
      webhookSecrets: { friendship: SECRET, love: SECRET },
      adapter: () => {
        const a = new DryRunAdapter(() => {});
        a.direct = async (to, body) => {
          const list = directsByPhone.get(to) ?? [];
          list.push(body);
          directsByPhone.set(to, list);
          return "dry_run";
        };
        return a;
      },
    });
    open.push(s);
    await s.start();

    const pFriend = newPhone();
    expect(await sendText(s, clock, pFriend, "how does this work?", "friendship")).toBe("join_asked");
    const fHow = directsByPhone.get(pFriend)?.at(-1)!;
    expect(fHow.toLowerCase()).not.toContain("dating");
    expect(fHow.toLowerCase()).not.toContain("work");
    expect(fHow).not.toContain("18+");
    expect(styleViolations(fHow, { firstContact: true })).toEqual([]);

    expect(await sendText(s, clock, pFriend, "who is this?", "friendship")).toBe("join_asked");
    const fWho = directsByPhone.get(pFriend)?.at(-1)!;
    expect(fWho).not.toContain("I'm Eliza");

    const pLove = newPhone();
    expect(await sendText(s, clock, pLove, "is it free?", "love")).toBe("join_asked");
    const lFree = directsByPhone.get(pLove)?.at(-1)!;
    expect(styleViolations(lFree, { firstContact: true })).toEqual([]);
    expect(lFree.toLowerCase()).not.toContain("friends, dating, or work");
  }, 60_000);

  test("preserves Turn-1 10DLC SMS disclosure when first inbound SMS is a direct pre-join question or skeptical probe", async () => {
    const clock = new SimClock(START);
    const directs: string[] = [];

    const s = new NetworkService({
      url,
      clock,
      instance: "prejoin-10dlc",
      log: () => {},
      env: { PLATFORM_ENV: "dev", NETWORK_ALLOW_MINORS: "0" },
      networks: [{ id: "ntwrk:nyc", matchingEnabled: false }, { id: "friendship:nyc", matchingEnabled: true }],
      devMatching: ["friendship:nyc"],
      webhookSecret: SECRET,
      adapter: () => {
        const a = new DryRunAdapter(() => {});
        a.direct = async (_to, body) => { directs.push(body); return "dry_run"; };
        return a;
      },
    });
    open.push(s);
    await s.start();

    for (const firstMsg of ["is it free?", "what cities are you in?", "how does this work?", "who is this?"]) {
      const p = newPhone();
      expect(await sendText(s, clock, p, firstMsg, "ntwrk")).toBe("join_asked");
      const reply = directs.at(-1)!;
      expect(styleViolations(reply, { firstContact: true })).toEqual([]);
      expect(reply).toMatch(/STOP/);
      expect(reply).toMatch(/HELP/);
      expect(reply).toMatch(/rates/i);
    }
  }, 60_000);
});
