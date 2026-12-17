import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServices } from "../src/index.js";

describe("AgentMail list message filters", () => {
  let services: MockServices | undefined;
  afterEach(async () => {
    await services?.close();
    services = undefined;
  });
  async function setup() {
    services = await startMockServices({ port: 0, seed: 42 });
    const inbox = "filters1713@agentmail.to";
    const created = await fetch(services.baseUrl + "/email/agentmail/v0/inboxes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: inbox }),
    });
    assert.equal(created.status, 201);
    const send = async (to: string, subject: string) => {
      const response = await fetch(
        services!.baseUrl + "/email/agentmail/v0/inboxes/" + encodeURIComponent(inbox) + "/messages/send",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: [to], subject, text: "hello" }) },
      );
      assert.equal(response.status, 200);
    };
    await send("alice@example.com", "Invoice March");
    await send("bob@example.com", "Invoice April");
    await send("alice@example.com", "Welcome aboard");
    const list = async (query = "") => {
      const response = await fetch(
        services!.baseUrl + "/email/agentmail/v0/inboxes/" + encodeURIComponent(inbox) + "/messages" + query,
      );
      assert.equal(response.status, 200);
      return (await response.json()) as { count: number; messages: Array<{ subject: string }> };
    };
    return { inbox, list };
  }
  it("filters by subject", async () => {
    const { list } = await setup();
    const invoices = await list("?subject=invoice");
    assert.equal(invoices.count, 2);
    assert.deepEqual(invoices.messages.map((message) => message.subject).sort(), ["Invoice April", "Invoice March"]);
    const welcome = await list("?subject=Welcome");
    assert.equal(welcome.count, 1);
    assert.equal(welcome.messages[0]?.subject, "Welcome aboard");
  });
  it("filters by recipient, alone and combined with subject", async () => {
    const { list } = await setup();
    const alice = await list("?to=alice@example.com");
    assert.equal(alice.count, 2);
    const bobInvoice = await list("?to=bob&subject=invoice");
    assert.equal(bobInvoice.count, 1);
    assert.equal(bobInvoice.messages[0]?.subject, "Invoice April");
  });
  it("lists everything unfiltered and filters by sender", async () => {
    const { inbox, list } = await setup();
    assert.equal((await list()).count, 3);
    assert.equal((await list("?from=" + inbox)).count, 3);
    const nobody = await list("?from=nobody@example.com");
    assert.equal(nobody.count, 0);
    assert.deepEqual(nobody.messages, []);
  });
});
