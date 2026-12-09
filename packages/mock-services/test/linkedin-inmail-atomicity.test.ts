import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

describe("LinkedIn multi-recipient InMail atomicity", () => {
  const servers: MockServicesServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.stop(true);
    }
  });

  it("does not persist earlier DMs or spend InMail credits when a later recipient is blocked", async () => {
    const mock = await startMockServices({ port: 0, seed: 42 });
    servers.push(mock);

    const searchRes = await fetch(
      `${mock.url}/social/linkedin/v2/people?city=nyc&archetype=enthusiastic_responder&limit=5`,
    );
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as {
      elements: Array<{ handle: string; linkedinConnection: string }>;
    };
    assert.ok(searchJson.elements.length >= 2);
    const reachable = searchJson.elements[0]!;
    const blocked = searchJson.elements[1]!;
    assert.equal(reachable.linkedinConnection, "none");

    const blockRes = await fetch(`${mock.url}/social/linkedin/block`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetHandle: blocked.handle }),
    });
    assert.equal(blockRes.status, 200);

    const meBefore = (await (await fetch(`${mock.url}/social/linkedin/v2/me`)).json()) as {
      inmailCredits: number;
    };

    const sendRes = await fetch(`${mock.url}/social/linkedin/v2/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        recipients: [reachable.handle, blocked.handle],
        body: "Batch InMail intro",
        inmail: true,
      }),
    });
    assert.equal(sendRes.status, 403);
    const sendBody = (await sendRes.json()) as { error: string };
    assert.equal(sendBody.error, "recipient_blocked");

    const dms = (await (
      await fetch(`${mock.url}/social/linkedin/v2/messages?with=${encodeURIComponent(reachable.handle)}`)
    ).json()) as { elements: unknown[] };
    assert.equal(dms.elements.length, 0);

    const meAfter = (await (await fetch(`${mock.url}/social/linkedin/v2/me`)).json()) as {
      inmailCredits: number;
    };
    assert.equal(meAfter.inmailCredits, meBefore.inmailCredits);

    const okRes = await fetch(`${mock.url}/social/linkedin/v2/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ recipients: [reachable.handle], body: "Solo InMail intro", inmail: true }),
    });
    assert.equal(okRes.status, 201);
    const okBody = (await okRes.json()) as { inmailCreditsRemaining: number };
    assert.equal(okBody.inmailCreditsRemaining, meBefore.inmailCredits - 1);
  });
});
