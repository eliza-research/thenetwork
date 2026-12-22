import { runEngine, seatOwnerOf, type EngineConfigInput, type EngineDeps, type EngineResult } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine/src/types.ts";
import { sha256, stableStringify } from "@thenetwork/engine/src/hash.ts";
import type { NetworkEvent } from "@thenetwork/core";
import { evidenceOwner, preparedItemCommits, preparedRunUsable } from "@thenetwork/core/rules/runtimeUnit";

interface EngineRequest { key: string; input: EngineInput; config: EngineConfigInput; deps: EngineDeps }
export type EngineStep = (request: EngineRequest) => Promise<EngineResult>;

export const inlineEngine: EngineStep = request => runEngine(request.input, request.config, request.deps);

export class EngineRunDue extends Error {
  constructor(readonly request: EngineRequest) { super(`engine run ${request.key} is due`); }
}

export const captureEngine: EngineStep = async request => {
  throw new EngineRunDue({ ...request, input: structuredClone(request.input) });
};

const eventOwner = (id: string) => `event\0${id}`;

function evidence(input: EngineInput, ids: ReadonlySet<string>): { shared: string; owners: Map<string, string> } {
  const parts = new Map<string, string[]>();
  const shared: string[] = [];
  const named = (value: unknown, out: Set<string>) => {
    if (typeof value === "string") { if (ids.has(value)) out.add(value); return; }
    if (Array.isArray(value)) { for (const v of value) named(v, out); return; }
    if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) { if (ids.has(k)) out.add(k); named(v, out); }
  };
  const put = (text: string, publicEvent: string | undefined, members: Set<string>) => {
    const owner = evidenceOwner(publicEvent !== undefined, members.size > 0);
    const keys = owner === "EventEvidence" ? [eventOwner(publicEvent!)] : owner === "MemberEvidence" ? [...members] : [];
    if (!keys.length) { shared.push(text); return; }
    for (const key of keys) { const list = parts.get(key) ?? []; list.push(text); parts.set(key, list); }
  };
  for (const [field, value] of Object.entries(input)) {
    if (field === "events" && Array.isArray(value)) {
      for (const event of value as NetworkEvent[]) put(`${field}:${stableStringify(event)}`, event.id, new Set());
    } else if (Array.isArray(value)) {
      for (const item of value) { const owners = new Set<string>(); named(item, owners); put(`${field}:${stableStringify(item)}`, undefined, owners); }
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) { const owners = new Set<string>(); named(k, owners); named(v, owners); put(`${field}.${k}:${stableStringify(v)}`, undefined, owners); }
    } else shared.push(`${field}:${stableStringify(value)}`);
  }
  const digest = (xs: string[]) => sha256(xs.sort().join("\n"));
  return { shared: digest(shared), owners: new Map([...parts].map(([key, xs]) => [key, digest(xs)])) };
}

export function preparedEngine(prepared: { request: EngineRequest; result: EngineResult }): EngineStep {
  return async current => {
    const ids = new Set<string>([...prepared.request.input.members, ...current.input.members].map(m => m.id));
    const before = evidence(prepared.request.input, ids), now = evidence(current.input, ids);
    const usable = preparedRunUsable(prepared.request.key === current.key,
      stableStringify(prepared.request.config) === stableStringify(current.config), before.shared === now.shared);
    if (!usable) throw new EngineRunDue({ ...current, input: structuredClone(current.input) });
    const changed = [...new Set([...before.owners.keys(), ...now.owners.keys()])].filter(key => before.owners.get(key) !== now.owners.get(key));
    const commits = (named: string[]) => preparedItemCommits(usable, named, changed);
    const { result } = prepared;
    const seatOwners = new Map<string, string>();
    for (const member of [...prepared.request.input.members, ...current.input.members]) {
      const owner = seatOwnerOf(member);
      if (owner) seatOwners.set(member.id, owner);
    }
    const proposals: EngineResult["proposals"] = [];
    const committedMembers = new Set<string>();
    const droppedMembers = new Set<string>();
    for (const p of result.proposals) {
      const namedSeats = [...p.participants, ...p.alternates].flatMap(id => {
        const owner = seatOwners.get(id);
        return owner ? [owner] : [];
      });
      const anchor = p.anchor?.type === "event" ? [eventOwner(p.anchor.id)]
        : p.anchor?.type === "member" ? [p.anchor.id] : [];
      if (commits([...p.participants, ...p.alternates, ...namedSeats, ...(p.via ? [p.via] : []), ...anchor])) {
        proposals.push(p);
        for (const id of p.participants) { committedMembers.add(id); const owner = seatOwners.get(id); if (owner) committedMembers.add(owner); }
      } else {
        for (const id of p.participants) { droppedMembers.add(id); const owner = seatOwners.get(id); if (owner) droppedMembers.add(owner); }
      }
    }
    const revertDebt = new Set(changed);
    for (const id of droppedMembers) if (!committedMembers.has(id)) revertDebt.add(id);
    const exposureDebt = { ...result.runLog.exposureDebt };
    for (const id of revertDebt) {
      const currentDebt = current.input.exposureDebt?.[id as keyof typeof current.input.exposureDebt];
      if (currentDebt === undefined) delete exposureDebt[id as keyof typeof exposureDebt];
      else exposureDebt[id as keyof typeof exposureDebt] = currentDebt;
    }
    return {
      ...result,
      proposals,
      asks: result.asks.filter(a => commits([a.memberId])),
      ...(result.memberStanding ? { memberStanding: result.memberStanding.filter(row => commits([row.memberId])) } : {}),
      runLog: {
        ...result.runLog,
        emptyStates: result.runLog.emptyStates.filter(s => commits([s.memberId])),
        exposureDebt,
      },
    };
  };
}
