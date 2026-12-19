import { canBeMatched, type Edge, type Facet, type Intent, type Member, type MemberId, type Presence } from "@thenetwork/core";
import { initial, normalJobSeatUsesOpenBudget, remainingOpenings, seatRecordOccupies, step, type SeatLedger } from "../../../../core/src/generated/careerCapacity.ts";
import type { EngineInput, SafetyHold } from "../../types.ts";
import { memberIdResolver } from "../../world.ts";
import { hasCareerTagPrefix, isCareerGigDetails, isCareerJobDetails, isCareerTagExact, SAFETY, stripCareerTag, T } from "./schema.ts";

export const SEAT_PREFIX = "job:";
export const seatIdOf = (postingId: string): MemberId => `${SEAT_PREFIX}${postingId}`;
export const isSeatId = (id: MemberId): boolean => id.startsWith(SEAT_PREFIX);
export const postingIdOf = (seat: MemberId): string => seat.slice(SEAT_PREFIX.length);

export const GIG_SEAT_PREFIX = "gig:";
export const gigSeatIdOf = (gigId: string): MemberId => `${GIG_SEAT_PREFIX}${gigId}`;
export const isGigSeatId = (id: MemberId): boolean => id.startsWith(GIG_SEAT_PREFIX);
export const gigPostingIdOf = (seat: MemberId): string => seat.slice(GIG_SEAT_PREFIX.length);
export const isAnyCareerSeatId = (id: MemberId): boolean => isSeatId(id) || isGigSeatId(id);

export function seatOwnerOf(m: Member): MemberId | undefined {
  return isAnyCareerSeatId(m.id) ? (m as Member & { seatOwner?: MemberId }).seatOwner : undefined;
}

const companyFact = (t: string) => hasCareerTagPrefix(t, "company") || isCareerTagExact(t, "verified") || t === SAFETY.scam || t === SAFETY.discriminatoryRequest;
const gigOwnerFact = (t: string) => isCareerTagExact(t, "gigEstablishedTrust") || isCareerTagExact(t, "gigPhoneVerified") || t === "career:gig_phone_unverified" || t === SAFETY.scam || t === SAFETY.discriminatoryRequest;
const isPosting = (i: Intent) => i.category === "professional" && isCareerJobDetails(i.details);
const isGigPosting = (i: Intent) => i.category === "professional" && isCareerGigDetails(i.details);

interface SnapshotLike {
  members: Member[]; facets: Facet[]; intents: Intent[]; presence: Presence[]; edges: Edge[];
  safetyHolds?: SafetyHold[];
  idAliases?: Record<string, MemberId>;
  reliability?: Record<MemberId, unknown>;
  qualityByMember?: Record<MemberId, unknown>;
  vampireByMember?: Record<MemberId, unknown>;
}

export function careerSeats<S extends SnapshotLike>(snap: S): S {
  const byId = new Map(snap.members.map(m => [m.id, m]));
  const canonical = memberIdResolver(snap, new Set(byId.keys()));
  const jobPostings = snap.intents.filter(i => { const ownerId = canonical(i.memberId); return isPosting(i) && byId.has(ownerId) && !isAnyCareerSeatId(ownerId); });
  const gigPostings = snap.intents.filter(i => { const ownerId = canonical(i.memberId); return isGigPosting(i) && byId.has(ownerId) && !isAnyCareerSeatId(ownerId); });
  if (!jobPostings.length && !gigPostings.length) return snap;
  const allPostings = [...jobPostings, ...gigPostings];
  const postingIds = new Set(allPostings.map(p => p.id));
  const postingOf = (f: Facet) => f.tags.map(t => stripCareerTag(t, "posting")).find(v => v !== undefined);
  const members: Member[] = [...snap.members];
  const facets: Facet[] = snap.facets.filter(f => { const p = postingOf(f); return !p || !postingIds.has(p); });
  const intents: Intent[] = snap.intents.filter(i => !postingIds.has(i.id));
  const presence: Presence[] = [...snap.presence];
  const edges: Edge[] = [...snap.edges];
  const safetyHolds: SafetyHold[] | undefined = snap.safetyHolds ? [...snap.safetyHolds] : undefined;
  const reliability = snap.reliability ? { ...snap.reliability } : undefined;
  const qualityByMember = snap.qualityByMember ? { ...snap.qualityByMember } : undefined;
  const vampireByMember = snap.vampireByMember ? { ...snap.vampireByMember } : undefined;
  const byOwner = (map: Record<MemberId, unknown> | undefined) => {
    if (!map) return undefined;
    const resolved = new Map<MemberId, unknown>();
    for (const [key, value] of Object.entries(map)) {
      if (value === undefined) continue;
      const cid = canonical(key);
      if (key === cid || !resolved.has(cid)) resolved.set(cid, value);
    }
    return resolved;
  };
  const reliabilityByOwner = byOwner(snap.reliability);
  const qualityByOwner = byOwner(snap.qualityByMember);
  const vampireByOwner = byOwner(snap.vampireByMember);
  const projectList = (list: Intent[], kind: "job" | "gig") => {
    for (const p of [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      const owner = byId.get(canonical(p.memberId))!;
      if (!canBeMatched(owner.age) || !Number.isInteger(owner.age)) continue;
      const id = kind === "gig" ? gigSeatIdOf(p.id) : seatIdOf(p.id);
      if (byId.has(id)) continue;
      members.push({
        ...owner, id, state: normalJobSeatUsesOpenBudget(owner.state) ? "open" : owner.state,
        age: 18, joinedAt: p.createdAt, seatOwner: owner.id,
      } as Member);
      // The seat stands in for its owner in the pack gates, so the owner's
      // reliability, quality, and vampire entries apply to the seat too.
      if (reliability && reliabilityByOwner?.has(owner.id)) reliability[id] = reliabilityByOwner.get(owner.id);
      if (qualityByMember && qualityByOwner?.has(owner.id)) qualityByMember[id] = qualityByOwner.get(owner.id);
      if (vampireByMember && vampireByOwner?.has(owner.id)) vampireByMember[id] = vampireByOwner.get(owner.id);
      if (safetyHolds) {
        for (const h of snap.safetyHolds!) {
          if (canonical(h.memberId) === owner.id) safetyHolds.push({ ...h, memberId: id });
        }
      }
      edges.push({ from: owner.id, to: id, type: "avoid", strength: 1, explicit: false, createdAt: p.createdAt });
      let posted: number | undefined;
      const ownerFilter = kind === "gig" ? gigOwnerFact : companyFact;
      for (const f of snap.facets) {
        if (canonical(f.memberId) !== owner.id) continue;
        if (postingOf(f) === p.id) {
          const tags = f.tags.filter(t => {
            const raw = stripCareerTag(t, "openings");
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
      for (const x of snap.presence) if (canonical(x.memberId) === owner.id) presence.push({ ...x, memberId: id, areas: [...x.areas] });
      for (const e of snap.edges) {
        if (e.type !== "blocked" && e.type !== "avoid") continue;
        const from = canonical(e.from), to = canonical(e.to);
        if (from === owner.id && to !== owner.id) edges.push({ ...e, from: id, to });
        if (to === owner.id && from !== owner.id) edges.push({ ...e, from, to: id });
      }
    }
  };
  projectList(jobPostings, "job");
  projectList(gigPostings, "gig");
  return {
    ...snap, members, facets, intents, presence, edges,
    ...(safetyHolds ? { safetyHolds } : {}),
    ...(reliability ? { reliability } : {}),
    ...(qualityByMember ? { qualityByMember } : {}),
    ...(vampireByMember ? { vampireByMember } : {}),
  };
}

export function seatFills(input: Pick<EngineInput, "interactions" | "openOpportunities"> & Partial<Pick<EngineInput, "members" | "idAliases">>): Map<MemberId, Set<MemberId>> {
  const canonical = memberIdResolver({ members: input.members ?? [], idAliases: input.idAliases });
  const ledgers = new Map<MemberId, SeatLedger>();
  const observe = (participants: readonly MemberId[]) => {
    const resolved = participants.map(canonical);
    const seat = resolved.find(isAnyCareerSeatId);
    if (!seat) return;
    let ledger = ledgers.get(seat) ?? initial;
    for (const candidate of resolved) if (candidate !== seat) {
      ledger = step(ledger, { type: "observeCandidate", candidate, occupies: true });
    }
    ledgers.set(seat, ledger);
  };
  for (const r of input.interactions ?? []) if (seatRecordOccupies(false, r.outcome)) observe(r.participants);
  for (const o of input.openOpportunities ?? []) if (seatRecordOccupies(true, "")) observe(o.participants);
  return new Map([...ledgers].map(([seat, ledger]) => [seat, new Set(step(ledger, { type: "publishLedger" }).occupied)]));
}

export function careerSeatCapacity(input: EngineInput): EngineInput {
  if (!input.members.some(m => isAnyCareerSeatId(m.id))) return input;
  const fills = seatFills(input);
  const facets = input.facets.map(f => {
    if (!isAnyCareerSeatId(f.memberId) || f.id !== `${f.memberId}:openings`) return f;
    const posted = Number(f.tags.map(t => stripCareerTag(t, "openings")).find(v => v !== undefined) ?? 0);
    const left = remainingOpenings(posted, fills.get(f.memberId)?.size ?? 0);
    return { ...f, value: `Openings: ${left} of ${posted}`, tags: [`${T.openings}${left}`, `${T.seatCap}${left}`] };
  });
  return { ...input, facets };
}
