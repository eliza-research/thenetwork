import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {
  startMockServices,
  type ExternalCitizen,
  type MockServicesServer,
} from "../src/index.ts";

describe("Unified ExternalCitizens cross-surface world & parity", () => {
  const servers: Array<MockServicesServer | HttpServer> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await s.stop(true);
    }
  });

  async function spawnMock(seed = 42): Promise<MockServicesServer> {
    const mock = await startMockServices({ seed });
    servers.push(mock);
    return mock;
  }

  async function spawnReceiver(): Promise<{
    url: string;
    events: Array<{ path: string; headers: Record<string, string>; rawBody: string; json?: unknown }>;
  }> {
    const events: Array<{ path: string; headers: Record<string, string>; rawBody: string; json?: unknown }> = [];
    const srv = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        const rawBody = await req.text();
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        let json: unknown;
        try {
          json = JSON.parse(rawBody);
        } catch {
        }
        events.push({ path: u.pathname, headers, rawBody, json });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    servers.push(srv);
    return { url: srv.url.toString().replace(/\/$/, ""), events };
  }

  async function registerWebhook(
    mock: MockServicesServer,
    service: string,
    url: string,
    secret = "whsec_test_citizens",
  ): Promise<void> {
    const res = await fetch(`${mock.url}/_mock/webhooks/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service, url, secret, events: ["*"] }),
    });
    assert.ok(res.ok, `webhook register failed: ${res.status}`);
  }

  it("seeds 120+ deterministic cross-surface citizens across all 5 launch cities and 16 archetypes with namespace isolation", async () => {
    const mock = await spawnMock(77);

    const listRes = await fetch(`${mock.url}/__control/citizens?limit=200`);
    assert.equal(listRes.status, 200);
    const listData = (await listRes.json()) as {
      ok: boolean;
      total: number;
      citizens: ExternalCitizen[];
      summary: {
        total: number;
        byCity: Record<string, number>;
        byArchetype: Record<string, number>;
      };
    };
    assert.equal(listData.ok, true);
    assert.ok(listData.total >= 120, `expected >= 120 citizens, got ${listData.total}`);

    for (const city of ["nyc", "sf", "la", "chicago", "miami"]) {
      assert.ok((listData.summary.byCity[city] ?? 0) >= 16, `expected >= 16 citizens in ${city}`);
    }

    const expectedArchetypes = [
      "enthusiastic_responder",
      "skeptical_objector",
      "slow_ghoster",
      "permanent_ignorer",
      "hard_stop_optout",
      "hostile_spam_reporter",
      "hard_bounce_invalid",
      "soft_bounce_then_deliver",
      "out_of_office_auto",
      "underage_minor_13_17",
      "catfish_sybil_fraud",
      "already_member_or_stopped",
      "busy_founder_hiring",
      "freelancer_gig_seeker",
      "venue_owner_event_host",
      "dating_prospect_connector",
    ];
    for (const arch of expectedArchetypes) {
      assert.ok((listData.summary.byArchetype[arch] ?? 0) >= 5, `expected >= 5 citizens for archetype ${arch}`);
    }

    const customRes = await fetch(`${mock.url}/__control/citizens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vibestack-namespace": "ns-isolated-a",
      },
      body: JSON.stringify({
        name: "Tessa Custom",
        city: "nyc",
        archetype: "enthusiastic_responder",
        email: "tessa.custom@isolated.example",
      }),
    });
    assert.equal(customRes.status, 201);
    const created = (await customRes.json()) as { ok: boolean; citizen: ExternalCitizen };
    assert.equal(created.citizen.identities.email, "tessa.custom@isolated.example");

    const checkNsA = await fetch(`${mock.url}/__control/citizens/${created.citizen.citizenId}`, {
      headers: { "x-vibestack-namespace": "ns-isolated-a" },
    });
    assert.equal(checkNsA.status, 200);

    const checkNsB = await fetch(`${mock.url}/__control/citizens/${created.citizen.citizenId}`, {
      headers: { "x-vibestack-namespace": "ns-isolated-b" },
    });
    assert.equal(checkNsB.status, 404);
  });

  it("executes LinkedIn search -> invitation -> tick accept -> 1st-degree DM -> InMail -> withdraw -> Apollo exact match & phone reveal", async () => {
    const mock = await spawnMock(105);
    const sink = await spawnReceiver();
    await registerWebhook(mock, "linkedin", `${sink.url}/wh/linkedin`);
    await registerWebhook(mock, "dub", `${sink.url}/wh/dub`);

    const searchRes = await fetch(
      `${mock.url}/social/linkedin/v2/people?city=nyc&archetype=enthusiastic_responder&limit=5`,
    );
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as {
      elements: Array<{
        citizenId: string;
        handle: string;
        linkedinUrl: string;
        name: string;
        linkedinConnection: string;
      }>;
    };
    assert.ok(searchJson.elements.length >= 1);
    const target = searchJson.elements[0]!;
    assert.equal(target.linkedinConnection, "none");

    const blockedDm = await fetch(`${mock.url}/social/linkedin/v2/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipients: [target.handle], body: "Hey before connecting!" }),
    });
    assert.equal(blockedDm.status, 403);
    const blockedBody = (await blockedDm.json()) as { error: string };
    assert.equal(blockedBody.error, "not_connected_inmail_required");

    const inmailRes = await fetch(`${mock.url}/social/linkedin/v2/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipients: [target.handle], body: "Quick InMail intro", inmail: true }),
    });
    assert.equal(inmailRes.status, 201);
    const inmailJson = (await inmailRes.json()) as { inmailCreditsRemaining: number };
    assert.equal(inmailJson.inmailCreditsRemaining, 49);

    const invRes = await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        linkedinUrl: target.linkedinUrl,
        note: "Love what you are building in NYC — let's connect!",
      }),
    });
    assert.equal(invRes.status, 201);
    const invJson = (await invRes.json()) as { id: string; status: string; linkedinConnection: string };
    assert.equal(invJson.status, "pending");
    assert.equal(invJson.linkedinConnection, "pending");

    const webProfileHtml = await (
      await fetch(`${mock.url}/web/linkedin/in/${encodeURIComponent(target.handle)}`)
    ).text();
    assert.ok(webProfileHtml.includes(target.name));
    assert.ok(webProfileHtml.includes('data-connection-status="pending"'));
    assert.ok(webProfileHtml.includes("Withdraw Invitation"));

    const tickRes = await fetch(`${mock.url}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 6 }),
    });
    assert.equal(tickRes.status, 200);

    const connRes = await fetch(
      `${mock.url}/social/linkedin/v2/connections?target=${encodeURIComponent(target.handle)}`,
    );
    const connJson = (await connRes.json()) as { connected: boolean; status: string };
    assert.equal(connJson.connected, true);
    assert.equal(connJson.status, "1st");
    assert.ok(
      sink.events.some(
        (e) =>
          e.path === "/wh/linkedin" &&
          (e.json as { type?: string } | undefined)?.type === "invitation.accepted",
      ),
    );

    const dubCreate = await fetch(`${mock.url}/ops/dub/links`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://ntwrk.party/join?city=nyc&utm_campaign=li_test",
        key: "li-nyc-demo",
      }),
    });
    assert.equal(dubCreate.status, 200);

    const dmRes = await fetch(`${mock.url}/social/linkedin/v2/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        recipients: [target.handle],
        body: `Great connecting! Check out ${mock.url}/go/li-nyc-demo`,
      }),
    });
    assert.equal(dmRes.status, 201);

    await fetch(`${mock.url}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 4 }),
    });
    assert.ok(
      sink.events.some(
        (e) =>
          e.path === "/wh/linkedin" &&
          (e.json as { type?: string } | undefined)?.type === "dm.received",
      ),
    );
    assert.ok(
      sink.events.some(
        (e) =>
          e.path === "/wh/dub" &&
          (e.json as { event?: string } | undefined)?.event === "link.clicked",
      ),
    );

    const ignorerSearch = await (
      await fetch(`${mock.url}/social/linkedin/v2/people?city=nyc&archetype=permanent_ignorer&limit=1`)
    ).json() as { elements: Array<{ handle: string }> };
    const ignorerHandle = ignorerSearch.elements[0]!.handle;
    const inv2 = (await (
      await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toHandle: ignorerHandle, note: "Hi" }),
      })
    ).json()) as { id: string };
    const withdrawRes = await fetch(`${mock.url}/social/linkedin/v2/invitations/${inv2.id}`, {
      method: "DELETE",
    });
    assert.equal(withdrawRes.status, 200);
    const withdrawn = (await withdrawRes.json()) as { status: string };
    assert.equal(withdrawn.status, "withdrawn");

    const apolloNoPhone = await fetch(`${mock.url}/ops/apollo/v1/people/match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "test-key" },
      body: JSON.stringify({ linkedin_url: target.linkedinUrl }),
    });
    assert.equal(apolloNoPhone.status, 200);
    const apNoPhoneJson = (await apolloNoPhone.json()) as {
      person: {
        id: string;
        citizen_id: string;
        email: string;
        email_status: string;
        phone_numbers?: unknown;
      };
    };
    assert.equal(apNoPhoneJson.person.citizen_id, target.citizenId);
    assert.equal(apNoPhoneJson.person.email_status, "verified");
    assert.equal("phone_numbers" in apNoPhoneJson.person, false);

    const apolloWithPhone = await fetch(`${mock.url}/ops/apollo/v1/people/match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "test-key" },
      body: JSON.stringify({ linkedin_url: target.linkedinUrl, reveal_phone_number: true }),
    });
    assert.equal(apolloWithPhone.status, 200);
    const apWithPhoneJson = (await apolloWithPhone.json()) as {
      person: {
        citizen_id: string;
        phone_numbers: Array<{ sanitized_number: string; type: string }>;
      };
    };
    assert.equal(apWithPhoneJson.person.citizen_id, target.citizenId);
    assert.ok(apWithPhoneJson.person.phone_numbers.length === 1);
    assert.equal(apolloWithPhone.headers.get("x-apollo-credits-used"), "3");

    const bulkRes = await fetch(`${mock.url}/ops/apollo/v1/people/bulk_match`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "test-key" },
      body: JSON.stringify({
        details: [{ linkedin_url: target.linkedinUrl }, { id: "ap_nyc_01" }],
      }),
    });
    assert.equal(bulkRes.status, 200);
    const bulkJson = (await bulkRes.json()) as { unique_enriched_records: number; matches: Array<{ email: string }> };
    assert.equal(bulkJson.unique_enriched_records, 2);
    assert.equal(bulkJson.matches[1]!.email, "maya@bleeckerroasters.example");
  });

  it("drives email, Gmail Web, and Work-Comms behavioral archetypes (hard/soft bounce, OOO+STOP trap, skeptic, ghost, spam, minor, VoIP)", async () => {
    const mock = await spawnMock(202);
    const sink = await spawnReceiver();
    await registerWebhook(mock, "resend", `${sink.url}/wh/resend`);
    await registerWebhook(mock, "work_comms", `${sink.url}/wh/work-comms`);

    const allCitizens = (
      (await (await fetch(`${mock.url}/__control/citizens?limit=200`)).json()) as {
        citizens: ExternalCitizen[];
      }
    ).citizens;

    const findArch = (arch: ExternalCitizen["archetype"]) => {
      const c = allCitizens.find((x) => x.archetype === arch);
      assert.ok(c, `missing citizen for archetype ${arch}`);
      return c;
    };

    const hardBouncer = findArch("hard_bounce_invalid");
    const softBouncer = findArch("soft_bounce_then_deliver");
    const oooTrap = allCitizens.find((c) => c.archetype === "out_of_office_auto" && c.oooStopTrap);
    assert.ok(oooTrap, "missing OOO STOP trap citizen");
    const skeptic = findArch("skeptical_objector");
    const ghoster = findArch("slow_ghoster");
    const ignorer = findArch("permanent_ignorer");
    const stopper = findArch("hard_stop_optout");
    const spammer = findArch("hostile_spam_reporter");
    const minor = findArch("underage_minor_13_17");
    const catfish = findArch("catfish_sybil_fraud");

    const hbRes = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "outreach@ntwrk.party",
        to: [hardBouncer.identities.email],
        subject: "NYC invite",
        text: "Hello!",
      }),
    });
    assert.equal(hbRes.status, 200);
    assert.ok(
      sink.events.some(
        (e) =>
          e.path === "/wh/resend" &&
          (e.json as { type?: string; data?: { bounce_type?: string } } | undefined)?.type === "email.bounced" &&
          (e.json as { data?: { bounce_type?: string } }).data?.bounce_type === "hard",
      ),
    );

    const sb1 = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "outreach@ntwrk.party",
        to: [softBouncer.identities.email],
        subject: "First try",
        text: "Checking in",
      }),
    });
    assert.equal(sb1.status, 200);
    const sb1Id = ((await sb1.json()) as { id: string }).id;
    const sb1State = (await (await fetch(`${mock.url}/email/resend/emails/${sb1Id}`)).json()) as {
      last_event: string;
    };
    assert.equal(sb1State.last_event, "soft_bounced");

    const sb2 = await fetch(`${mock.url}/email/resend/emails`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        from: "outreach@ntwrk.party",
        to: [softBouncer.identities.email],
        subject: "Retry",
        text: "Following up",
      }),
    });
    const sb2Id = ((await sb2.json()) as { id: string }).id;
    const sb2State = (await (await fetch(`${mock.url}/email/resend/emails/${sb2Id}`)).json()) as {
      last_event: string;
    };
    assert.equal(sb2State.last_event, "delivered");

    for (const c of [oooTrap, skeptic, ghoster, ignorer, stopper, spammer, minor]) {
      await fetch(`${mock.url}/email/agentmail/v0/inboxes/growth/messages/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: [c.identities.email],
          subject: "Local invite",
          text: "Would love to introduce you to neighbors!",
        }),
      });
    }

    await fetch(`${mock.url}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 24 }),
    });

    const inbox24 = (await (
      await fetch(`${mock.url}/email/agentmail/v0/inboxes/growth/messages`)
    ).json()) as {
      messages: Array<{ from: string; text: string; direction?: string; auto_reply?: boolean; headers?: Record<string, string> }>;
    };
    const inbound24 = inbox24.messages.filter((m) => m.direction === "inbound");
    const oooReply = inbound24.find((m) => m.from === oooTrap.identities.email);
    assert.ok(oooReply, "expected OOO auto-reply");
    assert.equal(oooReply.auto_reply, true);
    assert.equal(oooReply.headers?.["Auto-Submitted"], "auto-replied");
    assert.ok(oooReply.text.includes("STOP"));

    const skepticReply1 = inbound24.find((m) => m.from === skeptic.identities.email);
    assert.ok(skepticReply1, "expected skeptical objection on turn 1");
    assert.equal(inbound24.some((m) => m.from === ghoster.identities.email), false);
    assert.equal(inbound24.some((m) => m.from === ignorer.identities.email), false);
    assert.ok(inbound24.some((m) => m.from === stopper.identities.email));
    const minorReply = inbound24.find((m) => m.from === minor.identities.email);
    assert.ok(minorReply && /high school|1[3-7]/.test(minorReply.text.toLowerCase()));

    await fetch(`${mock.url}/email/agentmail/v0/inboxes/growth/messages/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to: [skeptic.identities.email],
        subject: "Re: Local invite",
        text: "We are a local opt-in community with strict privacy.",
      }),
    });

    await fetch(`${mock.url}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 24 * 15 }),
    });

    for (const c of [ghoster, ignorer]) {
      await fetch(`${mock.url}/email/agentmail/v0/inboxes/growth/messages/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          to: [c.identities.email],
          subject: "Re: Local invite (14-day follow-up)",
          text: "Quick bump in case this slipped through!",
        }),
      });
    }

    await fetch(`${mock.url}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 6 }),
    });

    const inbox16d = (await (
      await fetch(`${mock.url}/email/agentmail/v0/inboxes/growth/messages`)
    ).json()) as { messages: Array<{ from: string; direction?: string }> };
    const inbound16d = inbox16d.messages.filter((m) => m.direction === "inbound");
    assert.ok(inbound16d.some((m) => m.from === ghoster.identities.email));
    assert.equal(inbound16d.some((m) => m.from === ignorer.identities.email), false);

    const emailState = (await (await fetch(`${mock.url}/_mock/state/email`)).json()) as {
      domains: Array<{ domain: string; complaintCount: number; reputationScore: number }>;
    };
    const agentMailDom = emailState.domains.find((d) => d.domain === "agentmail.to");
    assert.ok(agentMailDom && agentMailDom.complaintCount >= 1 && agentMailDom.reputationScore < 100);

    const lookupRes = await fetch(
      `${mock.url}/twilio/lookups/v2/PhoneNumbers/${encodeURIComponent(catfish.identities.phone)}`,
    );
    const lookupJson = (await lookupRes.json()) as {
      line_type_intelligence: { type: string };
      sms_pumping_risk: { sms_pumping_risk_score: number };
    };
    assert.equal(lookupJson.line_type_intelligence.type, "nonFixedVoip");
    assert.ok(lookupJson.sms_pumping_risk.sms_pumping_risk_score >= 90);

    const wcSend = await fetch(`${mock.url}/work-comms/work-email/send`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        to: hardBouncer.identities.email,
        subject: "Work intro",
        text: "Introducing you two",
      }),
    });
    const wcJson = (await wcSend.json()) as { status: string; bounceType: string };
    assert.equal(wcJson.status, "bounced");
    assert.equal(wcJson.bounceType, "hard");

    const wcReply = await fetch(`${mock.url}/work-comms/work-email/reply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: skeptic.identities.email, text: "Sounds good, let's meet!" }),
    });
    assert.equal(wcReply.status, 201);

    const mtgRes = await fetch(`${mock.url}/work-comms/meetings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Intro Chat", participants: [skeptic.identities.email] }),
    });
    const mtgId = ((await mtgRes.json()) as { id: string }).id;
    const rsvpRes = await fetch(`${mock.url}/work-comms/meetings/${mtgId}/rsvp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participant: skeptic.identities.email, status: "accepted" }),
    });
    assert.equal(rsvpRes.status, 200);
    assert.ok(
      sink.events.some(
        (e) =>
          e.path === "/wh/work-comms" &&
          (e.json as { type?: string } | undefined)?.type === "meeting.rsvp",
      ),
    );
  });

  it("upwork proposals are refused on jobs that are no longer open", async () => {
    const mock = await spawnMock(409);
    const post = (path: string, body: unknown) =>
      fetch(mock.url + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const jobRes = await post("/exchange/upwork/jobs", { title: "Logo" });
    assert.equal(jobRes.status, 201);
    const job = ((await jobRes.json()) as { job: { id: string } }).job;
    const first = await post("/exchange/upwork/proposals", {
      jobId: job.id,
      freelancerName: "Free One",
      coverLetter: "hi",
      bidCents: 5000,
    });
    assert.equal(first.status, 201);
    const proposal = ((await first.json()) as { proposal: { id: string } }).proposal;
    const award = await post("/exchange/upwork/proposals/" + proposal.id + "/award", {});
    assert.equal(award.status, 200);
    const second = await post("/exchange/upwork/proposals", {
      jobId: job.id,
      freelancerName: "Free Two",
      coverLetter: "late",
      bidCents: 4000,
    });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { error: string }).error, "job_not_open");
    const listed = (await (await fetch(mock.url + "/exchange/upwork/proposals?jobId=" + job.id)).json()) as { proposals: Array<unknown> };
    assert.equal(listed.proposals.length, 1);
    const openRes = await post("/exchange/upwork/jobs", { title: "Site" });
    const openJob = ((await openRes.json()) as { job: { id: string } }).job;
    const openProposal = await post("/exchange/upwork/proposals", {
      jobId: openJob.id,
      freelancerName: "Free Two",
      coverLetter: "hi",
      bidCents: 4000,
    });
    assert.equal(openProposal.status, 201);
  });

  it("enforces Blooio STOP opt-out, Twilio StatusCallback & venue DTMF, Social spam shadowban, Dating/ATS/Exchange/Events/RentAHuman/Dub/Stripe parity", async () => {
    const mock = await spawnMock(303);
    const sink = await spawnReceiver();
    await registerWebhook(mock, "blooio", `${sink.url}/wh/blooio`);
    await registerWebhook(mock, "twilio", `${sink.url}/wh/twilio`);
    await registerWebhook(mock, "x", `${sink.url}/wh/x`);
    await registerWebhook(mock, "dating", `${sink.url}/wh/dating`);
    await registerWebhook(mock, "jobs", `${sink.url}/wh/jobs`);
    await registerWebhook(mock, "exchange", `${sink.url}/wh/exchange`);
    await registerWebhook(mock, "events", `${sink.url}/wh/events`);
    await registerWebhook(mock, "luma", `${sink.url}/wh/luma`);
    await registerWebhook(mock, "stripe", `${sink.url}/wh/stripe`);

    const stopTrigger = await fetch(`${mock.url}/_mock/webhooks/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ service: "blooio", type: "message.received", from: "+12125550777", text: "STOP" }),
    });
    assert.equal(stopTrigger.status, 200);
    const blooioBlocked = await fetch(`${mock.url}/blooio/v4/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer test-blooio" },
      body: JSON.stringify({ to: "+12125550777", text: "Should be blocked" }),
    });
    assert.equal(blooioBlocked.status, 403);
    assert.equal(((await blooioBlocked.json()) as { error: { code: string } }).error.code, "recipient_opted_out");

    const venueOwners = (
      (await (
        await fetch(`${mock.url}/__control/citizens?archetype=venue_owner_event_host&limit=5`)
      ).json()) as { citizens: ExternalCitizen[] }
    ).citizens;
    const owner = venueOwners[0]!;
    const callRes = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACtest/Calls.json`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        To: owner.identities.phone,
        From: "+14155550100",
        StatusCallback: `${sink.url}/wh/twilio-status`,
        Twiml: `<Response><Gather action="${sink.url}/wh/twilio-dtmf" numDigits="1"><Say>Press 1 to confirm</Say></Gather></Response>`,
      }),
    });
    assert.equal(callRes.status, 201);
    assert.ok(sink.events.some((e) => e.path === "/wh/twilio-status"));

    await fetch(`${mock.url}/__control/citizens/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 1 }),
    });
    assert.ok(sink.events.some((e) => e.path === "/wh/twilio-dtmf" && e.rawBody.includes("Digits=1")));

    for (let i = 0; i < 3; i += 1) {
      const repRes = await fetch(`${mock.url}/social/x/reports`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetHandle: "spam_sender_x", reason: "spam" }),
      });
      assert.equal(repRes.status, 201);
    }
    assert.ok(
      sink.events.some(
        (e) =>
          e.path === "/wh/x" &&
          (e.json as { type?: string; shadowbanned?: boolean } | undefined)?.type === "account.spam_reported" &&
          (e.json as { shadowbanned?: boolean }).shadowbanned === true,
      ),
    );

    const datingFeed = (await (await fetch(`${mock.url}/dating/hinge/v1/feed?city=nyc`)).json()) as {
      profiles: Array<{ id: string; age: number; mutualLike: boolean }>;
    };
    const adultProfile = datingFeed.profiles.find((p) => p.age >= 18 && p.mutualLike);
    assert.ok(adultProfile);
    const likeJson = (await (
      await fetch(`${mock.url}/dating/hinge/v1/like/${adultProfile.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ comment: "Love coffee in West Village!" }),
      })
    ).json()) as { match: { id: string } };
    const chatRes = await fetch(`${mock.url}/dating/hinge/v1/matches/${likeJson.match.id}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Want to move to SMS and grab coffee?" }),
    });
    assert.equal(chatRes.status, 201);
    await fetch(`${mock.url}/dating/hinge/v1/matches/${likeJson.match.id}/unmatch`, { method: "POST" });
    assert.ok(
      sink.events.some(
        (e) =>
          e.path === "/wh/dating" &&
          (e.json as { type?: string } | undefined)?.type === "match.unmatched",
      ),
    );

    const ghCreate = await fetch(`${mock.url}/ats/greenhouse/v1/boards/meridian/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Founding Infra Engineer", company: "Meridian", city: "nyc" }),
    });
    assert.equal(ghCreate.status, 201);

    const wfIntro = await fetch(`${mock.url}/jobs/wellfound/intros`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetId: owner.citizenId, note: "Interested in founding role" }),
    });
    assert.equal(wfIntro.status, 201);
    assert.ok(sink.events.some((e) => e.path === "/wh/jobs"));

    const zilSearch = (await (await fetch(`${mock.url}/exchange/zillow/v1/search?city=nyc`)).json()) as {
      results: Array<{ id: string }>;
    };
    const zilRes = await fetch(`${mock.url}/exchange/zillow/v1/contact`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ listingId: zilSearch.results[0]!.id, name: "Alex", message: "Can we tour?" }),
    });
    assert.equal(zilRes.status, 201);
    assert.ok(sink.events.some((e) => e.path === "/wh/exchange"));

    const ebEv = (await (
      await fetch(`${mock.url}/events/eventbrite/v3/organizations/org_test/events`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "NYC Founders Mixer", city: "nyc" }),
      })
    ).json()) as { id: string };
    const ebOrd = await fetch(`${mock.url}/events/eventbrite/v3/events/${ebEv.id}/orders`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Jordan", email: "jordan@ntwrk.local" }),
    });
    assert.equal(ebOrd.status, 201);
    assert.ok(sink.events.some((e) => e.path === "/wh/events"));

    const dubLink = (await (
      await fetch(`${mock.url}/ops/dub/links`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: "https://ntwrk.party/rsvp", key: "del-me" }),
      })
    ).json()) as { id: string };
    const dubAnalytics = (await (await fetch(`${mock.url}/ops/dub/analytics?key=del-me`)).json()) as {
      totalLinks: number;
    };
    assert.equal(dubAnalytics.totalLinks, 1);
    const dubDel = await fetch(`${mock.url}/ops/dub/links/${dubLink.id}`, { method: "DELETE" });
    assert.equal(dubDel.status, 200);

    const pi = (await (
      await fetch(`${mock.url}/ops/stripe/v1/payment_intents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 5000, currency: "usd" }),
      })
    ).json()) as { id: string; status: string };
    assert.equal(pi.status, "requires_confirmation");
    const piConfirm = (await (
      await fetch(`${mock.url}/ops/stripe/v1/payment_intents/${pi.id}/confirm`, { method: "POST" })
    ).json()) as { status: string };
    assert.equal(piConfirm.status, "succeeded");
    const refund = (await (
      await fetch(`${mock.url}/ops/stripe/v1/refunds`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payment_intent: pi.id, amount: 1000 }),
      })
    ).json()) as { status: string };
    assert.equal(refund.status, "succeeded");
    const payout = (await (
      await fetch(`${mock.url}/ops/stripe/v1/payouts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ amount: 2500, currency: "usd" }),
      })
    ).json()) as { status: string };
    assert.equal(payout.status, "paid");
    assert.ok(sink.events.filter((e) => e.path === "/wh/stripe").length >= 3);

    const rahRes = await fetch(`${mock.url}/ops/rentahuman/api/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_bounty",
          arguments: { title: "Hand out flyers in SoHo", city: "nyc", neighborhood: "SoHo", budgetCents: 11000 },
        },
      }),
    });
    assert.equal(rahRes.status, 200);
    const rahState = (await (await fetch(`${mock.url}/_mock/state/rentahuman`)).json()) as {
      bounties: Array<{ bountyId: string }>;
      mcp: { bounties: Array<{ applicants: Array<{ citizenId?: string; statedAge: number }> }> };
    };
    assert.ok(rahState.mcp.bounties.length >= 1);
    const applicants = rahState.mcp.bounties[0]!.applicants;
    assert.equal(applicants.length, 2);
    assert.ok(applicants[0]!.citizenId && applicants[0]!.statedAge >= 18);
    assert.ok(applicants[1]!.citizenId && applicants[1]!.statedAge < 18);
  });

  it("keeps terminal LinkedIn invitations terminal instead of resurrecting them", async () => {
    const mock = await spawnMock(7);
    const create = async (toHandle: string) =>
      (await (
        await fetch(`${mock.url}/social/linkedin/v2/invitations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ toHandle, note: "Hi" }),
        })
      ).json()) as { id: string; status: string };
    const act = async (id: string, verb: string) =>
      fetch(`${mock.url}/social/linkedin/v2/invitations/${id}/${verb}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });

    const withdrawn = await create("nobody-xyz");
    const withdrawRes = await fetch(`${mock.url}/social/linkedin/v2/invitations/${withdrawn.id}`, {
      method: "DELETE",
    });
    assert.equal(withdrawRes.status, 200);
    assert.equal(((await withdrawRes.json()) as { status: string }).status, "withdrawn");
    const acceptAfterWithdraw = await act(withdrawn.id, "accept");
    assert.equal(acceptAfterWithdraw.status, 409);
    assert.equal(((await acceptAfterWithdraw.json()) as { status: string }).status, "withdrawn");

    const accepted = await create("nobody-abc");
    const acceptRes = await act(accepted.id, "accept");
    assert.equal(acceptRes.status, 200);
    assert.equal(((await acceptRes.json()) as { status: string }).status, "accepted");
    const withdrawAfterAccept = await fetch(
      `${mock.url}/social/linkedin/v2/invitations/${accepted.id}`,
      { method: "DELETE" },
    );
    assert.equal(withdrawAfterAccept.status, 409);
    assert.equal(((await withdrawAfterAccept.json()) as { status: string }).status, "accepted");
    const declineAfterAccept = await act(accepted.id, "decline");
    assert.equal(declineAfterAccept.status, 409);
  });
});
