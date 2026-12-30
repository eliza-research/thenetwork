import { APP_TO_DOMAIN, canBeMatched, canonicalizeLegacyTag, canonicalizeTagInput, type MemberId } from "@thenetwork/core";
import { INTERESTS, SKILLS } from "@thenetwork/engine/src/packs/network/vocabulary.ts";
import { groupLearnsWords, type SharedGroup, type SharedWords } from "@thenetwork/core/rules/lineRouting";
import type { Accounts } from "@thenetwork/platform/accounts";
import type { AppId, AppInfo } from "@thenetwork/platform/apps";
import type { PeopleStore } from "@thenetwork/platform/store";
import { extractProfile } from "../src/classify.ts";
import type { SharedSentence } from "../src/shared-words.ts";
import type { NetworkRuntime } from "./runtime.ts";

export type GroupApp = "friendship" | "love" | "career";
export const GROUP_APPS: readonly GroupApp[] = ["friendship", "love", "career"];
const GROUP_OF: Record<GroupApp, SharedGroup> = { friendship: "SharedFriends", love: "SharedDating", career: "SharedWork" };
const HOME_WORDS: Partial<Record<AppId, SharedWords>> = { love: "DatingWords", career: "WorkWords" };
export const homeWords = (app: AppId): SharedWords => HOME_WORDS[app] ?? "GeneralWords";

export interface SharedGroupDeps {
  accounts: Accounts;
  people: PeopleStore;
  apps: Record<AppId, AppInfo>;
  runtimeOfMember(app: AppId, memberId: string): Promise<NetworkRuntime | undefined>;
  now(): number;
  log(message: string): void;
}

export const sharedFactTags = (value: string): string[] => {
  const read = extractProfile(value.replace(/_/g, " "));
  return [...read.interests, ...read.skills];
};

/** The person's membership of a group they joined and kept on, or undefined. */
export async function joinedGroup(d: SharedGroupDeps, e164: string, app: GroupApp): Promise<{ memberId: MemberId; personId: string } | undefined> {
  const own = await d.accounts.activeMembership(d.apps[app], { e164, personId: null });
  const domain = APP_TO_DOMAIN[app];
  if (!own || !domain || !(await d.accounts.memberDomains(own.person.id, e164)).enabledDomains.includes(domain)) return undefined;
  return { memberId: own.membership.memberId as MemberId, personId: own.person.id };
}

/** The words about nothing that the member made private in this app. */
async function notPrivate(rt: NetworkRuntime, memberId: string, words: readonly SharedSentence[]): Promise<SharedSentence[]> {
  const rows = await rt.scoped(tx => tx<{ value: string; tags: string[] }[]>`select value, tags from network.facets
    where app_id = ${rt.app.id} and member_id = ${memberId} and kind in ('interest', 'skill') and privacy_scope = 'agent_private'`);
  const hidden = new Set(rows.flatMap(row => [...row.tags, ...sharedFactTags(row.value), row.value.trim().toLowerCase().replace(/[\s-]+/g, "_")]));
  return words.filter(w => !sharedFactTags(w.text).some(tag => hidden.has(tag)));
}

/** General interests become facts of The Network, so the member can see and edit them and a group joined later starts with them. */
async function rememberInterests(hub: NetworkRuntime, memberId: string, words: readonly SharedSentence[], now: number): Promise<void> {
  const interests = new Set(words.filter(w => w.topic === "GeneralWords").flatMap(w => extractProfile(w.text).interests));
  if (!interests.size) return;
  await hub.scoped(async tx => {
    for (const tag of interests) {
      await tx`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from, observed_at)
        values ('ntwrk', ${`${memberId}:said:${tag}`}, ${memberId}, 'interest', ${tag.replace(/_/g, " ")}, ${tx.array([tag], "TEXT")}, 'matchable', 'said', 'chat', 0.85, 'confirmed', ${new Date(now)}, ${new Date(now)})
        on conflict (id) do nothing`;
    }
  });
}

/** spec/lineRouting.md, "A joined group learns only the words that belong to it" */
export async function shareWordsWithGroups(d: SharedGroupDeps, e164: string, sentences: readonly SharedSentence[]): Promise<void> {
  if (!sentences.length) return;
  const network = await d.accounts.activeMembership(d.apps.ntwrk, { e164, personId: null });
  const hub = network && await d.runtimeOfMember("ntwrk", network.membership.memberId);
  if (!network || !hub) return;
  const { person, membership } = network;
  const adult = canBeMatched(await d.accounts.lowestAge(e164, person)) && !(await d.people.minorSignalOpen(person.id));
  const held = await d.accounts.hasActiveSafetyHoldOrQuarantine(person.id);
  if (!adult || held) return;
  const words = await notPrivate(hub, membership.memberId, sentences);
  await rememberInterests(hub, membership.memberId, words, d.now());
  for (const app of GROUP_APPS) {
    const own = await joinedGroup(d, e164, app);
    const lane = own && await d.runtimeOfMember(app, own.memberId);
    if (!own || !lane) continue;
    const facts = { networkMember: true, joined: true, adult, held, stopped: false, withheld: false };
    const text = (await notPrivate(lane, own.memberId, words)).filter(w => groupLearnsWords(facts, w.topic, GROUP_OF[app])).map(w => w.text).join(" ");
    if (text) await lane.unitOfWork(n => { n.learnShared(own.memberId, text); }).catch(e => d.log(`[groups] words not learned (${lane.id}): ${(e as Error).message}`));
  }
}

const spoken = (tag: string) => canonicalizeTagInput(tag.replace(/_/g, " "))?.tagId;
/** One interest or skill under each of its names: the word that the Network learns and the id in the tag list. */
function everyName(tags: readonly string[]): string[] {
  const named = new Set(tags);
  const known = [...INTERESTS, ...SKILLS].map(x => x.tag).filter(tag => [tag, canonicalizeLegacyTag(tag), spoken(tag)].some(name => !!name && named.has(name)));
  return [...new Set([...tags, ...known.flatMap(tag => [tag, canonicalizeLegacyTag(tag) ?? tag])])];
}

/** The person removed a tag or a fact, or made it private: every app of a member of The Network drops it. `keep`: the app that made the edit itself. */
export async function dropSharedTags(d: SharedGroupDeps, personId: string, tags: readonly string[], keep?: AppId): Promise<void> {
  const memberships = (await d.people.memberships(personId)).filter(m => m.state !== "removed" && m.state !== "invited");
  if (!tags.length || !memberships.some(m => m.app === "ntwrk")) return;
  const names = everyName(tags);
  const values = names.map(name => name.replace(/_/g, " "));
  for (const m of memberships) {
    const rt = m.app === keep ? undefined : await d.runtimeOfMember(m.app, m.memberId);
    if (!rt) continue;
    await rt.unitOfWork(n => {
      n.unlearn(m.memberId as MemberId, names);
      rt.unit.memberCommand = async tx => {
        await tx`delete from network.entity_tags where app_id = ${m.app} and member_id = ${m.memberId} and entity_type = 'member' and tag_id = any(${tx.array(names, "TEXT")})`;
        await tx`delete from network.facets where app_id = ${m.app} and member_id = ${m.memberId} and kind in ('interest', 'skill') and provenance = 'said' and lower(value) = any(${tx.array(values, "TEXT")})`;
        for (const name of names) await rt.clearMemberTagProjections(tx, m.memberId as MemberId, name);
      };
    }).catch(e => d.log(`[groups] fact not removed (${rt.id}): ${(e as Error).message}`));
  }
}
