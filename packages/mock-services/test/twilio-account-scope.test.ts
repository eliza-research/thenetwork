import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("Twilio message and call account scoping", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  it("returns 404 for a message or call read under another account", async () => {
    const mock = await startMockServices({ seed: 1828 });
    servers.push(mock);
    const form = { "content-type": "application/x-www-form-urlencoded" };

    const msgRes = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACowner/Messages.json`, {
      method: "POST",
      headers: form,
      body: new URLSearchParams({ To: "+12125550199", From: "+14155550100", Body: "hello" }),
    });
    assert.equal(msgRes.status, 201);
    const msg = (await msgRes.json()) as { sid: string };

    const ownMsg = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACowner/Messages/${msg.sid}.json`);
    assert.equal(ownMsg.status, 200);
    const otherMsg = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACother/Messages/${msg.sid}.json`);
    assert.equal(otherMsg.status, 404);
    // A malformed percent-encoding in the account (or SID) segment is a
    // not-found, not a URIError out of the route handler.
    const malformedMsg = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/%E0%A4%A/Messages/${msg.sid}.json`);
    assert.equal(malformedMsg.status, 404);
    const malformedSidMsg = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACowner/Messages/%E0%A4%A.json`);
    assert.equal(malformedSidMsg.status, 404);

    const callRes = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACowner/Calls.json`, {
      method: "POST",
      headers: form,
      body: new URLSearchParams({ To: "+12125550199", From: "+14155550100" }),
    });
    assert.equal(callRes.status, 201);
    const call = (await callRes.json()) as { sid: string };

    const ownCall = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACowner/Calls/${call.sid}.json`);
    assert.equal(ownCall.status, 200);
    const otherCall = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACother/Calls/${call.sid}.json`);
    assert.equal(otherCall.status, 404);
    const malformedCall = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/%E0%A4%A/Calls/${call.sid}.json`);
    assert.equal(malformedCall.status, 404);
    const malformedSidCall = await fetch(`${mock.url}/twilio/2010-04-01/Accounts/ACowner/Calls/%E0%A4%A.json`);
    assert.equal(malformedSidCall.status, 404);
  });
});
