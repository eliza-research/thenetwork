import { canBeMatched, type Edge, type Facet, type Intent, type Member, type MemberId, type Presence } from "@thenetwork/core";
import { initial, normalJobSeatUsesOpenBudget, remainingOpenings, seatRecordOccupies, step, type SeatLedger } from "../../../../core/src/generated/peonCapacity.ts";
import type { EngineInput } from "../../types.ts";
import { hasBusinessTagPrefix, isBusinessGigDetails, isBusinessJobDetails, isBusinessTagExact, SAFETY, stripBusinessTag, T } from "./schema.ts";

export const SEAT_PREFIX = "job:";
export const seatIdOf = (postingId: string): MemberId => `${SEAT_PREFIX}${postingId}`;
export const isSeatId = (id: MemberId): boolean => id.startsWith(SEAT_PREFIX) && id.slice(SEAT_PREFIX.length).trim().length > 0;
export const postingIdOf = (seat: MemberId): string => seat.slice(SEAT_PREFIX.length);

export const GIG_SEAT_PREFIX = "gig:";
export const gigSeatIdOf = (gigId: string): MemberId => `${GIG_SEAT_PREFIX}${gigId}`;
export const isGigSeatId = (id: MemberId): boolean => id.startsWith(GIG_SEAT_PREFIX) && id.slice(GIG_SEAT_PREFIX.length).trim().length > 0;
export const gigPostingIdOf = (seat: MemberId): string => seat.slice(GIG_SEAT_PREFIX.length);
export const isAnyBusinessSeatId = (id: MemberId): boolean => isSeatId(id) || isGigSeatId(id);

export function seatOwnerOf(m: Member): MemberId | undefined {
  return isAnyBusinessSeatId(m.id) ? (m as Member & { seatOwner?: MemberId }).seatOwner : undefined;
}

const companyFact = (t: string) => hasBusinessTagPrefix(t, "company") || isBusinessTagExact(t, "verified") || t === SAFETY.scam || t === SAFETY.discriminatoryRequest;
const gigOwnerFact = (t: string) => isBusinessTagExact(t, "gigEstablishedTrust") || isBusinessTagExact(t, "gigPhoneVerified") || t === "peon:gig_phone_unverified" || t === "business:gig_phone_unverified" || t === SAFETY.scam || t === SAFETY.discriminatoryRequest;
const isPosting = (i: Intent) => i.category === "professional" && isBusinessJobDetails(i.details);
const isGigPosting = (i: Intent) => i.category === "professional" && isBusinessGigDetails(i.details);

interface SnapshotLike {
  members: Member[]; facets: Facet[]; intents: Intent[]; presence: Presence[]; edges: Edge[];
  reliability?: Record<MemberId, unknown>;
  qualityByMember?: Record<MemberId, unknown>;
  vampireByMember?: Record<MemberId, unknown>;
}

export function businessSeats<S extends SnapshotLike>(snap: S): S {
  const byId = new Map(snap.members.map(m => [m.id, m]));
  const jobPostings = snap.intents.filter(i => isPosting(i) && byId.has(i.memberId) && !isAnyBusinessSeatId(i.memberId));
  const gigPostings = snap.intents.filter(i => isGigPosting(i) && byId.has(i.memberId) && !isAnyBusinessSeatId(i.memberId));
  if (!jobPostings.length && !gigPostings.length) return snap;
  const allPostings = [...jobPostings, ...gigPostings];
  const postingIds = new Set(allPostings.map(p => p.id));
  const postingOf = (f: Facet) => f.tags.map(t => stripBusinessTag(t, "posting")).find(v => v !== undefined);
  const members: Member[] = [...snap.members];
  const facets: Facet[] = snap.facets.filter(f => { const p = postingOf(f); return !p || !postingIds.has(p); });
  const intents: Intent[] = snap.intents.filter(i => !postingIds.has(i.id));
  const presence: Presence[] = [...snap.presence];
  const edges: Edge[] = [...snap.edges];
  const reliability = snap.reliability ? { ...snap.reliability } : undefined;
  const qualityByMember = snap.qualityByMember ? { ...snap.qualityByMember } : undefined;
  const vampireByMember = snap.vampireByMember ? { ...snap.vampireByMember } : undefined;
  const projectList = (list: Intent[], kind: "job" | "gig") => {
    for (const p of [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const owner = byId.get(p.memberId)!;
      if (!canBeMatched(owner.age) || !Number.isInteger(owner.age)) continue;
      const id = kind === "gig" ? gigSeatIdOf(p.id) : seatIdOf(p.id);
      if (byId.has(id)) continue;
      members.push({
        ...owner, id, state: normalJobSeatUsesOpenBudget(owner.state) ? "open" : owner.state,
        age: 18, joinedAt: p.createdAt, seatOwner: owner.id,
      } as Member);
      // The seat stands in for its owner in the pack gates, so the owner's
      // reliability, quality, and vampire entries apply to the seat too.
      if (reliability && reliability[owner.id] !== undefined) reliability[id] = reliability[owner.id];
      if (qualityByMember && qualityByMember[owner.id] !== undefined) qualityByMember[id] = qualityByMember[owner.id];
      if (vampireByMember && vampireByMember[owner.id] !== undefined) vampireByMember[id] = vampireByMember[owner.id];
      edges.push({ from: owner.id, to: id, type: "avoid", strength: 1, explicit: false, createdAt: p.createdAt });
      let posted: number | undefined;
      const ownerFilter = kind === "gig" ? gigOwnerFact : companyFact;
      for (const f of snap.facets) {
        if (f.memberId !== owner.id) continue;
        if (postingOf(f) === p.id) {
          const tags = f.tags.filter(t => {
            const raw = stripBusinessTag(t, "openings");
            if (raw === undefined) return true;
            const n = Number(raw);
            if (Number.isInteger(n) && n >= 0) posted = Math.max(posted ?? 0, n);
            return false;
          });
          facets.push({ ...f, id: `${f.id}@${id}`, memberId: id, tags });
        } else if (!postingOf(f) && f.tags.some(ownerFilter)) {
          facets.push({ ...f, id: `${f.id}@${id}`, memberId: id, tags: f.tags.filter(ownerFilter) });
        }
      }
      const openings = p.status === "active" ? posted ?? 1 : 0;
      facets.push(
        { id: `${id}:entity`, memberId: id, kind: "fact", value: kind === "gig" ? "Gig posting" : "Hiring role", tags: [`${T.entity}${kind}`], scope: "matchable", provenance: "said", confidence: 1, validFrom: p.createdAt },
        { id: `${id}:openings`, memberId: id, kind: "fact", value: `Openings: ${openings}`, tags: [`${T.openings}${openings}`], scope: "matchable", provenance: "said", confidence: 1, validFrom: p.createdAt },
      );
      intents.push({ ...p, memberId: id });
      for (const x of snap.presence) if (x.memberId === owner.id) presence.push({ ...x, memberId: id, areas: [...x.areas] });
      for (const e of snap.edges) {
        if (e.type !== "blocked" && e.type !== "avoid") continue;
        if (e.from === owner.id) edges.push({ ...e, from: id });
        if (e.to === owner.id) edges.push({ ...e, to: id });
      }
    }
  };
  projectList(jobPostings, "job");
  projectList(gigPostings, "gig");
  return {
    ...snap, members, facets, intents, presence, edges,
    ...(reliability ? { reliability } : {}),
    ...(qualityByMember ? { qualityByMember } : {}),
    ...(vampireByMember ? { vampireByMember } : {}),
  };
}
export const peonSeats = businessSeats;

export function seatFills(input: Pick<EngineInput, "interactions" | "openOpportunities">): Map<MemberId, Set<MemberId>> {
  const ledgers = new Map<MemberId, SeatLedger>();
  const observe = (participants: readonly MemberId[]) => {
    const seat = participants.find(isAnyBusinessSeatId);
    if (!seat) return;
    let ledger = ledgers.get(seat) ?? initial;
    for (const candidate of participants) if (candidate !== seat) {
      ledger = step(ledger, { type: "observeCandidate", candidate, occupies: true });
    }
    ledgers.set(seat, ledger);
  };
  for (const r of input.interactions ?? []) if (seatRecordOccupies(false, r.outcome)) observe(r.participants);
  for (const o of input.openOpportunities ?? []) if (seatRecordOccupies(true, "")) observe(o.participants);
  return new Map([...ledgers].map(([seat, ledger]) => [seat, new Set(step(ledger, { type: "publishLedger" }).occupied)]));
}

export function businessSeatCapacity(input: EngineInput): EngineInput {
  if (!input.members.some(m => isAnyBusinessSeatId(m.id))) return input;
  const fills = seatFills(input);
  const facets = input.facets.map(f => {
    if (!isAnyBusinessSeatId(f.memberId) || f.id !== `${f.memberId}:openings`) return f;
    const posted = Number(f.tags.map(t => stripBusinessTag(t, "openings")).find(v => v !== undefined) ?? 0);
    const left = remainingOpenings(posted, fills.get(f.memberId)?.size ?? 0);
    return { ...f, value: `Openings: ${left} of ${posted}`, tags: [`${T.openings}${left}`, `${T.seatCap}${left}`] };
  });
  return { ...input, facets };
}
export const peonSeatCapacity = businessSeatCapacity;
