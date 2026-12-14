import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type ExternalCitizen, type MockServicesServer } from "../src/index.ts";

describe("AgentMail inbox identity", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  it("lists outbound and citizen replies under both the bare and full inbox id, and nowhere else", async () => {
    const mock = await startMockServices({ seed: 202 });
    servers.push(mock);
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${mock.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const listMessages = async (inboxId: string) => {
      const res = await fetch(
        `${mock.url}/email/agentmail/v0/inboxes/${encodeURIComponent(inboxId)}/messages`,
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as {
        messages: Array<{ message_id: string; thread_id: string; from: string; direction?: string; subject: string }>;
      };
      return json.messages;
    };

    // Creating an inbox returns the full address as its id.
    const created = await post("/email/agentmail/v0/inboxes", { username: "growth" });
    assert.equal(created.status, 200);
    assert.equal(created.json.inbox_id, "growth@agentmail.to");

    const citizens = (
      (await (await fetch(`${mock.url}/__control/citizens?limit=200`)).json()) as {
        citizens: ExternalCitizen[];
      }
    ).citizens;
    const oooTrap = citizens.find((c) => c.archetype === "out_of_office_auto" && c.oooStopTrap);
    assert.ok(oooTrap, "missing OOO STOP trap citizen");

    // Send from the full id the create call returned, then let the citizen reply.
    const sent = await post(
      `/email/agentmail/v0/inboxes/${encodeURIComponent("growth@agentmail.to")}/messages/send`,
      { to: [oooTrap.identities.email], subject: "Local invite", text: "Would love to introduce you!" },
    );
    assert.equal(sent.status, 200);
    await post("/__control/citizens/tick", { hours: 24 });

    for (const inboxId of ["growth@agentmail.to", "growth"]) {
      const messages = await listMessages(inboxId);
      assert.deepEqual([...new Set(messages.map(m => m.thread_id))], [sent.json.thread_id]);
      assert.ok(
        messages.some((m) => m.subject === "Local invite" && m.direction !== "inbound"),
        `${inboxId} should list the outbound message`,
      );
      assert.ok(
        messages.some((m) => m.from === oooTrap.identities.email && m.direction === "inbound"),
        `${inboxId} should list the citizen reply`,
      );
    }

    // A same-local-part inbox on another domain is a different inbox.
    const otherDomain = await listMessages("growth@other.example");
    assert.equal(otherDomain.length, 0);

    // A Craigslist relay record (agentmail, no inboxId) belongs only to its addressee.
    const listing = await post("/exchange/craigslist/nyc/post", {
      title: "Bike for sale",
      contactEmail: "seller@example.com",
    });
    assert.equal(listing.status, 201);
    const listingId = (listing.json.listing as { id: string }).id;
    const relay = await post(`/exchange/craigslist/reply/${listingId}`, {
      name: "Applicant",
      email: "applicant@ntwrk.local",
      message: "Is the bike still available?",
    });
    assert.equal(relay.status, 201);

    const growthMessages = await listMessages("growth@agentmail.to");
    assert.equal(
      growthMessages.some((m) => m.subject.includes("Bike for sale")),
      false,
      "relay mail must not leak into an unrelated inbox",
    );
    const sellerMessages = await listMessages("seller@example.com");
    const record = sellerMessages.find(m => m.subject.includes("Bike for sale"));
    assert.ok(record);
    const rows = await fetch(`${mock.url}/email/agentmail/v0/inboxes/seller@example.com/threads`);
    const { threads } = await rows.json() as { threads: { thread_id: string }[] };
    assert.deepEqual(threads.map(t => t.thread_id), [record.thread_id]);
    const reply = await post(`/email/agentmail/v0/inboxes/seller@example.com/messages/${record.message_id}/reply`, { text: "Yes" });
    assert.equal(reply.status, 200);
    assert.equal(reply.json.thread_id, record.thread_id);
  });
});
