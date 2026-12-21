import { describe, expect, it } from "vitest";
import { RelayDesk, type RelayHost, type RelayMatch, type RelayMember } from "../src/relay.ts";
import type { RelayClassifierHook } from "../../engine/src/relay.ts";

function makeFixture() {
  const sent: Array<{ to: string; body: string; key: string; contact?: string }> = [];
  const members: Record<string, RelayMember> = {
    ari: { id: "ari", firstName: "Ari", age: 28, optedOut: false, held: false, markedMinor: false },
    bo: { id: "bo", firstName: "Bo", age: 29, optedOut: false, held: false, markedMinor: false },
  };
  const match: RelayMatch = {
    id: "m1",
    participants: ["ari", "bo"],
    acceptedBy: ["ari", "bo"],
    status: "mutual",
    negativeFeedback: false,
    at: 1_000,
  };
  const host: RelayHost = {
    app: "friendship",
    now: () => 2_000,
    member: id => members[id],
    matchesOf: id => (id === "ari" || id === "bo" ? [match] : []),
    blocked: () => false,
    privateFacts: () => ({ forbidden: [], canaries: [] }),
    ratesPhotos: false,
    send(to, body, o) {
      sent.push({ to, body, key: o.key, ...(o.contact ? { contact: o.contact } : {}) });
      return "sent";
    },
    minorSignal: () => {},
    severeBlock: () => {},
    classifierFailed: () => {},
  };
  return { desk: new RelayDesk(host), sent };
}

describe("RelayDesk panic recheck and swap withdrawal race safety", () => {
  it("refuses an in-flight text message if panic exit triggers while classification is pending", async () => {
    const { desk, sent } = makeFixture();
    let release!: () => void;
    let hookEntered = false;
    const hook: RelayClassifierHook = async () => {
      hookEntered = true;
      await new Promise<void>(r => { release = r; });
      return { flags: [], block: [] };
    };

    const pending = desk.request({ itemId: "t1", from: "ari", kind: "text", text: "Running five minutes late" }, { hook });
    expect(hookEntered).toBe(true);
    desk.triggerPanicExit("bo", "m1");
    release();

    const outcome = await pending;
    expect(outcome.decision).toBe("refused");
    expect(sent).toEqual([]);
  });

  it("refuses an in-flight swap invitation if panic exit triggers before swap invitation send", async () => {
    const { desk, sent } = makeFixture();
    const hook: RelayClassifierHook = async () => ({ flags: [], block: [] });

    const pending = desk.request(
      { itemId: "s1", from: "ari", kind: "contact_share" },
      { hook, contactOf: id => `${id}-555-0100` },
    );
    desk.triggerPanicExit("bo", "m1");

    const outcome = await pending;
    expect(outcome.decision).toBe("refused");
    expect(sent).toEqual([]);
    expect(desk.exportState().swaps).toEqual([]);
  });

  it("refuses contact delivery if the first party cancels their pending swap while mutual acceptance is in flight", async () => {
    const { desk, sent } = makeFixture();
    desk.importState({
      threads: [],
      log: [],
      swaps: [{ itemId: "s-first", matchId: "m1", from: "ari", to: "bo", at: 1_500 }],
    });
    const hook: RelayClassifierHook = async () => ({ flags: [], block: [] });

    const pending = desk.request(
      { itemId: "s-second", from: "bo", kind: "contact_share" },
      { hook, contactOf: id => `${id}-555-0100` },
    );
    expect(desk.cancelSwaps("ari", "m1")).toBe(1);

    const outcome = await pending;
    expect(outcome.decision).toBe("refused");
    expect(sent).toEqual([]);
    expect(desk.exportState().swaps).toEqual([]);
  });
});
