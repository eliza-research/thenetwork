import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { startMockServices, type MockServicesServer } from "../src/index.ts";

async function postJson(server: MockServicesServer, path: string, body: unknown) {
  const res = await fetch(`${server.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as Record<string, any>;
  return { res, json };
}

async function getCitizen(server: MockServicesServer, citizenId: string) {
  const res = await fetch(`${server.url}/__control/citizens/${encodeURIComponent(citizenId)}`);
  const json = (await res.json()) as Record<string, any>;
  return { res, json };
}

describe("citizens control create duplicate citizenId", () => {
  test("rejects a second create with the same explicit citizenId", async () => {
    const server = await startMockServices({ seed: 42 });
    try {
      const first = await postJson(server, "/__control/citizens", {
        citizenId: "cit_dup_1",
        firstName: "First",
        lastName: "One",
        city: "nyc",
        archetype: "enthusiastic_responder",
      });
      assert.equal(first.res.status, 201);

      const second = await postJson(server, "/__control/citizens", {
        citizenId: "cit_dup_1",
        firstName: "Second",
        lastName: "One",
        city: "nyc",
        archetype: "enthusiastic_responder",
      });
      assert.equal(second.res.status, 409);
      assert.equal(second.json.ok, false);
      assert.equal(second.json.error, "citizen_already_exists");
    } finally {
      await server.stop(true);
    }
  });

  test("leaves the existing citizen and its state untouched on a duplicate create", async () => {
    const server = await startMockServices({ seed: 42 });
    try {
      const created = await postJson(server, "/__control/citizens", {
        citizenId: "cit_dup_2",
        firstName: "First",
        lastName: "Two",
        city: "nyc",
        archetype: "enthusiastic_responder",
      });
      assert.equal(created.res.status, 201);

      const trigger = await postJson(server, "/__control/citizens/cit_dup_2/trigger", {
        action: "reply_positive",
      });
      assert.equal(trigger.res.status, 200);

      const before = await getCitizen(server, "cit_dup_2");
      assert.equal(before.res.status, 200);
      assert.equal(before.json.citizen.name, "First Two");
      assert.ok(before.json.citizen.state.repliesSent >= 1);
      const timelineLength = before.json.citizen.state.timeline.length;
      const repliesSent = before.json.citizen.state.repliesSent;

      const duplicate = await postJson(server, "/__control/citizens", {
        citizenId: "cit_dup_2",
        firstName: "Second",
        lastName: "Two",
        city: "nyc",
        archetype: "enthusiastic_responder",
      });
      assert.equal(duplicate.res.status, 409);
      assert.equal(duplicate.json.error, "citizen_already_exists");

      const after = await getCitizen(server, "cit_dup_2");
      assert.equal(after.res.status, 200);
      assert.equal(after.json.citizen.name, "First Two");
      assert.equal(after.json.citizen.state.repliesSent, repliesSent);
      assert.equal(after.json.citizen.state.timeline.length, timelineLength);
    } finally {
      await server.stop(true);
    }
  });

  test("still auto-generates a citizenId when none is supplied", async () => {
    const server = await startMockServices({ seed: 42 });
    try {
      const created = await postJson(server, "/__control/citizens", {
        firstName: "Auto",
        lastName: "Generated",
        city: "nyc",
        archetype: "enthusiastic_responder",
      });
      assert.equal(created.res.status, 201);
      assert.ok(String(created.json.citizen.citizenId).startsWith("cit_nyc_"));
    } finally {
      await server.stop(true);
    }
  });
});
