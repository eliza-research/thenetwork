import { expect, test } from "vitest";
import { NetworkService } from "../../network/service/service.ts";
import { createPublicApi } from "../../platform/src/api.ts";
import { APPS } from "../../platform/src/apps.ts";
import { MemoryPeopleStore } from "../../platform/src/store.ts";
import { fullAppMemberUuids } from "../src/fullAppActors.ts";

const twin = { NODE_ENV: "test", PLATFORM_ENV: "dev", SIMULATION_MODE: "1" };
const phone = "+13125550161";
const other = "+13125550162";
const options = () => ({
  env: twin,
  store: new MemoryPeopleStore(),
  now: () => Date.UTC(2026, 9, 8, 12),
  minStartMs: 0,
  minVerifyMs: 0,
  otp: { name: "test", send: async () => ({ code: "536843" }) },
  simulationMemberUuid: fullAppMemberUuids(7),
});

test("full-app IDs replay across invite order, stay distinct by member and app, and rotate on re-enrollment", async () => {
  const first = createPublicApi(options()).accounts;
  const second = createPublicApi(options()).accounts;
  const invitation = (await first.invite(APPS.ntwrk, phone))!;
  const peer = (await first.invite(APPS.ntwrk, other))!;
  const friend = (await first.invite(APPS.friends, phone))!;
  expect((await second.invite(APPS.ntwrk, other))?.memberId).toBe(peer.memberId);
  expect((await second.invite(APPS.ntwrk, phone))?.memberId).toBe(invitation.memberId);
  expect((await first.invite(APPS.ntwrk, phone))?.memberId).toBe(invitation.memberId);
  await first.store.putMembership({ ...invitation, state: "removed" });
  const again = (await first.invite(APPS.ntwrk, phone))!;
  const ids = [invitation, peer, friend, again].map(m => m.memberId.split("_")[1]);
  expect(new Set(ids).size).toBe(4);
  for (const id of ids) expect(id).toMatch(/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
});

test("the public API and the network service refuse an allocator outside the test twin", () => {
  for (const change of [{ PLATFORM_ENV: "production" }, { PLATFORM_ENV: "staging" }, { NODE_ENV: "production" }, { NODE_ENV: "development" }, { SIMULATION_MODE: "0" }]) {
    const env = { ...twin, ...change };
    expect(() => createPublicApi({ ...options(), env })).toThrow(/simulationMemberUuid/);
    expect(() => new NetworkService({ env, url: "postgres://127.0.0.1:54339/local", publicApi: { simulationMemberUuid: fullAppMemberUuids(7) } })).toThrow(/simulationMemberUuid/);
  }
});

test("verified browser join ignores a client-supplied member ID with and without the twin", async () => {
  const join = async (simulate: boolean) => {
    const api = createPublicApi({ ...options(), env: simulate ? twin : { PLATFORM_ENV: "dev" }, simulationMemberUuid: simulate ? fullAppMemberUuids(7) : undefined });
    const post = async (path: string, body: object, cookie = "", expected = 200) => {
      const response = await api.fetch(new Request(`http://localhost:5104/api/${path}`, {
        method: "POST", headers: { host: "localhost:5104", "content-type": "application/json", cookie }, body: JSON.stringify(body),
      }));
      expect(response?.status).toBe(expected);
      return response!;
    };
    await post("auth/otp/start", { phone });
    const verified = await post("auth/otp/verify", { phone, code: "536843" });
    const cookie = verified.headers.get("set-cookie")!.split(";")[0];
    const forged = "friends_23da5999-dddf-48ee-9e4b-2aac24eab925";
    await post("join", {
      firstName: "Jo", age: 23, consent: { sms: true, version: APPS.friends.consent.version },
      memberId: forged, simulationMemberUuid: forged,
    }, cookie);
    await post("me/domains", { enable: ["business"], memberId: forged }, cookie, 400);
    await post("me/domains", { enable: ["business"] }, cookie);
    const person = (await api.accounts.personFor(phone))!;
    const result = (await api.accounts.store.getMembership(person.id, "friends"))!;
    expect(result.memberId).not.toBe(forged);
    const extra = (await api.accounts.store.getMembership(person.id, "peon"))!;
    expect(extra.memberId).toMatch(/^peon_/);
    return [result.memberId, extra.memberId];
  };
  expect(await join(true)).toEqual(await join(true));
  const [member, extra] = await join(false);
  const [otherMember, otherExtra] = await join(false);
  expect(member).not.toEqual(otherMember);
  expect(extra).not.toEqual(otherExtra);
});
