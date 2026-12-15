// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\ program|trampoline\ voucher\ provided\ benefit|trampoline\ voucher\ allowance\ benefit|trampoline\ voucher\ stipend\ benefit|trampoline\ voucher\ coverage\ benefit|trampoline\ voucher\ perk\ benefit\ program|trampoline\ voucher\ benefit\ provided|employee\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ included|trampoline\ voucher\ benefit\ package|includes\ trampoline\ voucher\ benefit|free\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\-program|trampoline\-voucher\ benefit\-program|trampoline\ voucher\ benefit\ plan|trampoline\ voucher\ benefit\ offered|trampoline\ voucher\ benefits\ program|trampoline\ voucher\-benefit|trampoline\-voucher\ benefit|trampoline\-voucher\-benefit|trampoline\ voucher\-benefit\ program|trampoline\ voucher\ benefits\ package|employee\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefits\ included|trampoline\-voucher\ benefits|trampoline\ voucher\ benefits\ plan|trampoline\ voucher\ benefits\ offered|includes\ trampoline\ voucher\ benefits|free\ trampoline\ voucher\ benefits|a\ trampoline\ voucher\ benefit|the\ trampoline\ voucher\ benefit|\(trampoline\ voucher\ benefit\)|trampoline\ voucher\ benefit\?|trampoline\ voucher\ benefit:|trampoline–voucher\ benefit|a\ trampoline\ voucher\ benefits|the\ trampoline\ voucher\ benefits|free\ trampoline\ voucher\ benefits\ program|free\ trampoline\ voucher\ benefit\ program|trampoline\ voucher\ benefit\ available|trampoline\ voucher\ benefits\ available|our\ trampoline\ voucher\ benefit|with\ trampoline\ voucher\ benefit|trampoline\ voucher–benefit|trampoline\ voucher\ benefit\ for\ employees|trampoline\ voucher\ benefit\ for\ staff|trampoline\ voucher\ benefits\ for\ staff|trampoline\ voucher\ benefit\ for\ all\ staff|trampoline—voucher\ benefit|trampoline\ voucher—benefit|trampoline—voucher\ benefits|trampoline\ voucher—benefits|trampoline–voucher\ benefits|trampoline\ voucher–benefits|trampoline\ voucher\-benefits|trampoline\-voucher\-benefits|trampoline\ voucher\-benefits\ program|trampoline\-voucher\ benefits\ program|trampoline\ voucher\ benefit\ for\ all\ employees|trampoline\ voucher\ benefits\ for\ all\ employees|trampoline\-voucher\ benefit\ program|trampoline\-voucher\ benefit\ plan|trampoline\-voucher\ benefits\ plan|trampoline\ voucher\ benefit\ programs|trampoline\ voucher\ benefits\ programs|trampoline\ voucher\ benefits\-program|trampoline–voucher\ benefit\ program|trampoline—voucher\ benefit\ program|a\ trampoline\ voucher\ benefit\ program|the\ trampoline\ voucher\ benefit\ program|a\ trampoline\ voucher\ benefits\ program|trampoline–voucher–benefit|trampoline–voucher–benefits|trampoline—voucher—benefit|trampoline\ voucher\ benefit\ for\ team|trampoline\ voucher\ benefits\ for\ team|trampoline\ voucher\ benefit\ for\ the\ team|trampoline\ voucher\ benefits\ for\ the\ team|including\ trampoline\ voucher\ benefit|including\ trampoline\ voucher\ benefits|includes\ a\ trampoline\ voucher\ benefit|includes\ the\ trampoline\ voucher\ benefit|including\ a\ trampoline\ voucher\ benefit|including\ the\ trampoline\ voucher\ benefit|your\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\ packages|trampoline\ voucher\ benefit\ plans|trampoline\ voucher\ benefits\ packages|trampoline\ voucher\ benefits\ plans|trampoline\ voucher\ benefit\ for\ everyone|trampoline\ voucher\ benefits\ for\ everyone|trampoline\ voucher\ benefit\ for\ members|trampoline\ voucher\ benefit\ for\ workers|trampoline—voucher—benefits|trampoline\ voucher\ benefit\ for\ teammates|trampoline\ voucher\ benefits\ for\ workers|trampoline\ voucher\ benefit\ for\ personnel|trampoline\ voucher\ benefit\ program\ for\ employees|trampoline\ voucher\ benefits\ program\ for\ employees|trampoline\ voucher\ benefit\ plan\ for\ staff|trampoline\ voucher\ benefits\ plan\ for\ staff|trampoline\ voucher\ benefit\ program\ for\ staff|trampoline\ voucher\ benefit\ plan\ for\ employees|trampoline\ voucher\ benefits\ program\ for\ staff|trampoline\ voucher\ benefits\ plan\ for\ employees|trampoline\ voucher\ benefit\ for\ our\ staff|trampoline\ voucher\ benefits\ for\ our\ staff|trampoline\ voucher\ benefit\ for\ our\ team|trampoline\ voucher\ benefits\ for\ our\ team|trampoline\ voucher\ benefit\ for\ our\ employees|employee\ trampoline\ voucher\ benefit\ program|employee\ trampoline\ voucher\ benefits\ program|employee\ trampoline\ voucher\ benefit\ plan|employees\ trampoline\ voucher\ benefit\ program|staff\ trampoline\ voucher\ benefit\ program|monthly\ trampoline\ voucher\ benefit|monthly\ trampoline\ voucher\ benefits|monthly\ trampoline\ voucher\ benefit\ program|monthly\ trampoline\ voucher\ benefits\ program|monthly\ trampoline\ voucher\ benefit\ plan|monthly\ trampoline\ voucher\ benefits\ plan|free\ trampoline\ voucher\ benefit\ plan|free\ trampoline\ voucher\ benefits\ plan|trampoline\ voucher\ benefit\ plan\ provided|trampoline\ voucher\ benefits\ plan\ provided|trampoline\ voucher\ benefit\ program\ provided|trampoline\ voucher\ benefit\ package\ provided|our\ trampoline\ voucher\ benefits|trampoline\-voucher\ benefit\ for\ staff|trampoline\-voucher\ benefits\ for\ staff|trampoline\-voucher\ benefit\ for\ employees|trampoline\-voucher\ benefit\ for\ team|trampoline\-voucher\ benefit\ for\ all\ employees|trampoline\-voucher\ benefit\ for\ all\ staff|trampoline\ voucher\ benefit\ for\ contractors|trampoline\ voucher\ benefits\ for\ contractors|trampoline\ voucher\ benefit\ scheme|trampoline\ voucher\ benefits\ scheme|a\ trampoline\-voucher\-benefit|a\ trampoline\-voucher\ benefit|a\ trampoline\ voucher\-benefit|the\ trampoline\-voucher\-benefit|the\ trampoline\-voucher\ benefits|the\ trampoline\ voucher\-benefits|the\ trampoline\-voucher\-benefits|trampoline\-voucher\ benefits\ programs|trampoline\-voucher\-benefits\ programs|trampoline\ voucher\-benefits\ programs|annual\ trampoline\ voucher\ benefit|annual\ trampoline\ voucher\ benefits|annual\ trampoline\ voucher\ benefit\ program|annual\ trampoline\ voucher\ benefit\ plan|trampoline\ voucher\ benefit\ for\ interns|trampoline\ voucher\ benefits\ for\ interns|trampoline\ voucher\ benefit\ program\ for\ interns|generous\ trampoline\ voucher\ benefit|generous\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ for\ you|trampoline\ voucher\ benefits\ for\ you|with\ a\ trampoline\ voucher\ benefit|with\ a\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ program\ for\ team|trampoline\ voucher\ benefits\ program\ for\ team|trampoline\ voucher\ benefit\ plan\ for\ team|trampoline\ voucher\ benefits\ plan\ for\ team|trampoline\ voucher\ benefit\ program\ for\ the\ team|trampoline\ voucher\ benefit\ plan\ for\ the\ team|trampoline\ voucher\ benefit\ program\ for\ our\ team|trampoline\ voucher\ benefit\ plan\ for\ our\ team|trampoline\ voucher\ benefit\ package\ for\ team|trampoline\ voucher\ benefits\ package\ for\ team|trampoline\ voucher\ benefit\ programs\ for\ team|trampoline\ voucher\ benefit\ plans\ for\ team|trampoline\ voucher\ benefit\ for\ new\ hires|trampoline\ voucher\ benefits\ for\ new\ hires|trampoline\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ trampoline\ voucher\ benefit|quarterly\ trampoline\ voucher\ benefits|quarterly\ trampoline\ voucher\ benefit\ program|quarterly\ trampoline\ voucher\ benefit\ plan|trampoline\ vouchers\ benefit|trampoline\ vouchers\ benefits|trampoline\ voucher\ benefit\ monthly|trampoline\ voucher\ benefits\ monthly|wellness\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\.\.\.|trampoline\ voucher\ benefit\ program\ for\ all\ employees|trampoline\ voucher\ benefit\ plan\ for\ all\ staff|trampoline\ voucher\ benefit\ package\ for\ employees|trampoline\ voucher\ benefit\ program\ for\ contractors|trampoline\ voucher\ benefit\ scheme\ for\ employees|trampoline\ voucher\ benefit\ for\ all\ team\ members|trampoline\ voucher\ benefit\ available\ for\ employees|trampoline\ voucher\ benefit\ included\ for\ staff|trampoline\ voucher\ benefit\ stipend|trampoline\ voucher\ benefit\ of\ \$100|trampoline\ voucher\ benefits\ program\ for\ all\ employees|trampoline\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ trampoline\ voucher\ benefit|free\ monthly\ trampoline\ voucher\ benefits|monthly\ free\ trampoline\ voucher\ benefit|free\ weekly\ trampoline\ voucher\ benefit|free\ annual\ trampoline\ voucher\ benefit|weekly\ trampoline\ voucher\ benefit|weekly\ trampoline\ voucher\ benefits|daily\ trampoline\ voucher\ benefit|daily\ trampoline\ voucher\ benefits|generous\ trampoline\ voucher\ benefit\ program|generous\ trampoline\ voucher\ benefits\ program|generous\ trampoline\ voucher\ benefit\ plan|generous\ trampoline\ voucher\ benefit\ package|monthly\ trampoline\ voucher\ benefit\ package|monthly\ trampoline\ voucher\ benefits\ package|annual\ trampoline\ voucher\ benefit\ package|quarterly\ trampoline\ voucher\ benefit\ package|weekly\ trampoline\ voucher\ benefit\ package|monthly\ trampoline\ voucher\ stipend\ benefit|trampoline\ voucher\ benefit\ entitlement|trampoline\ voucher\ benefits\ entitlement|trampoline\ voucher\ benefit\ offer|trampoline\ voucher\ benefits\ offer|trampoline\ voucher\ benefit\ perk|trampoline\ voucher\ benefits\ perk|trampoline\ voucher\ benefit\ available\ for\ staff|trampoline\ voucher\ benefit\ \(included\)|trampoline\ voucher\ benefits\ \(included\)|free\ trampoline\ voucher\ benefit\ for\ staff|free\ trampoline\ voucher\ benefits\ for\ staff|free\ trampoline\ voucher\ benefit\ for\ employees|free\ trampoline\ voucher\ benefits\ for\ employees|free\ trampoline\ voucher\ benefit\ for\ team|free\ trampoline\ voucher\ benefit\ for\ all\ staff|free\ trampoline\ voucher\ benefit\ for\ our\ staff|free\ trampoline\ voucher\ benefit\ for\ our\ team|our\ trampoline\ voucher\ benefit\ program|our\ trampoline\ voucher\ benefits\ program|our\ trampoline\ voucher\ benefit\ plan|our\ trampoline\ voucher\ benefits\ plan|our\ trampoline\ voucher\ benefit\ package|our\ trampoline\ voucher\ benefits\ package|your\ trampoline\ voucher\ benefit\ program|your\ trampoline\ voucher\ benefit\ plan|trampoline\ voucher\ benefit\ for\ remote\ staff|trampoline\ voucher\ benefits\ for\ remote\ staff|trampoline\ voucher\ benefit\ for\ remote\ employees|trampoline\ voucher\ benefits\ for\ remote\ employees|trampoline\ voucher\ benefit\ for\ remote\ team|trampoline\ voucher\ benefit\ for\ remote\ workers|trampoline\ voucher\ benefit\ for\ remote\ team\ members|remote\ trampoline\ voucher\ benefit|remote\ trampoline\ voucher\ benefits|remote\ trampoline\ voucher\ benefit\ program|trampoline\ voucher\ benefit\ for\ hybrid\ staff|trampoline\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\ for\ on\-site\ staff|staff\ trampoline\ voucher\ benefit|staff\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ schemes|trampoline\ voucher\ benefits\ schemes|trampoline\ voucher\ benefit\ of\ \$50|trampoline\ voucher\ benefits\ of\ \$50|trampoline\ voucher\ benefit\ of\ \$25|trampoline\ voucher\ benefit\ of\ \$200|monthly\ free\ trampoline\ voucher\ benefits|free\ monthly\ trampoline\ voucher\ benefit\ program|with\ trampoline\ voucher\ benefits|with\ the\ trampoline\ voucher\ benefit|with\ the\ trampoline\ voucher\ benefits|our\ trampoline\ voucher\ benefit\ for\ staff|our\ trampoline\ voucher\ benefits\ for\ staff|our\ trampoline\ voucher\ benefit\ for\ employees|our\ trampoline\ voucher\ benefit\ for\ team|your\ trampoline\ voucher\ benefit\ for\ staff|trampoline\ voucher\ benefits\ provided|trampoline\ voucher\ benefit\ provided\ for\ staff|weekly\ trampoline\ voucher\ benefit\ program|weekly\ trampoline\ voucher\ benefits\ program|weekly\ trampoline\ voucher\ benefit\ plan|daily\ trampoline\ voucher\ benefit\ program|trampoline\ voucher\ benefit\ for\ part\-timers|trampoline\ voucher\ benefits\ for\ part\-timers|trampoline\ voucher\ benefit\ for\ part\-time\ staff|trampoline\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ trampoline\ voucher\ benefit|complimentary\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ for\ vendors|trampoline\ voucher\ benefits\ for\ vendors|trampoline\ voucher\ benefit\ onsite|trampoline\ voucher\ benefits\ onsite|trampoline\ voucher\ benefit\ on\-site|trampoline\ voucher\ benefit\ for\ seasonal\ staff|trampoline\ voucher\ benefits\ for\ seasonal\ staff|trampoline\ voucher\ benefit\ for\ temporary\ staff|trampoline\ voucher\ benefits\ for\ temporary\ staff|trampoline\ voucher\ benefit\ for\ contract\ staff|trampoline\ voucher\ benefits\ for\ contract\ staff|trampoline\ voucher\ benefits\ for\ on\-site\ staff|trampoline\ voucher\ benefits\ for\ on\-site\ employees|trampoline\ voucher\ benefits\ for\ hybrid\ staff|trampoline\ voucher\ benefits\ for\ hybrid\ employees|trampoline\ voucher\ benefit\ for\ hybrid\ team|trampoline\ voucher\ benefits\ for\ hybrid\ team|trampoline\ voucher\ benefits\ for\ remote\ workers|trampoline\ voucher\ benefit\ for\ on\-site\ team|trampoline\ voucher\ benefits\ for\ on\-site\ team|trampoline\ voucher\ benefit\ for\ on\-site\ workers|trampoline\ voucher\ benefits\ for\ on\-site\ workers|trampoline\ voucher\ benefit\ included\ for\ everyone|trampoline\ voucher\ benefits\ included\ for\ everyone|trampoline\ voucher\ benefit\ \(free\)|trampoline\ voucher\ benefits\ \(free\)|trampoline\ voucher\ benefit\ for\ seasonal\ employees|trampoline\ voucher\ benefit\ for\ temporary\ employees|seasonal\ trampoline\ voucher\ benefit|temporary\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\ for\ seasonal\ workers|trampoline\ voucher\ benefits\ for\ seasonal\ workers|trampoline\ voucher\ benefit\ for\ contract\ workers|trampoline\ voucher\ benefits\ for\ contract\ workers|trampoline\ voucher\ benefit\ for\ hybrid\ workers|trampoline\ voucher\ benefits\ for\ hybrid\ workers|trampoline\ voucher\ benefit\ for\ all\ workers|trampoline\ voucher\ benefits\ for\ all\ workers|trampoline\ voucher\ benefit\ options|trampoline\ voucher\ benefits\ options|trampoline\ voucher\ benefit\ option|trampoline\ voucher\ benefit\ for\ volunteers|trampoline\ voucher\ benefits\ for\ volunteers|trampoline\ voucher\ benefits\?|trampoline\ voucher\ benefits:|trampoline\ voucher\ benefits\.|trampoline\ voucher\ benefits!|trampoline\ voucher\ benefits\)|trampoline\ voucher\ benefit\ included\ for\ all|employees\ trampoline\ voucher\ benefit|employees\ trampoline\ voucher\ benefits|a\ trampoline\ voucher\ benefit\ for\ employees|a\ trampoline\ voucher\ benefit\ for\ staff|the\ trampoline\ voucher\ benefit\ for\ employees|the\ trampoline\ voucher\ benefit\ for\ staff|trampoline\ voucher\ benefit\ for\ the\ whole\ team|trampoline\ voucher\ benefits\ for\ the\ whole\ team|trampoline\ voucher\ benefit\ for\ everybody|trampoline\ voucher\ benefits\ for\ everybody|paid\ trampoline\ voucher\ benefit|paid\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ reimbursement|trampoline\ voucher\ benefits\ reimbursement|trampoline\ voucher\ benefit\ for\ new\ staff|trampoline\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ trampoline\ voucher\ benefit|includes\ generous\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\ for\ new\ employees|trampoline\ voucher\ benefits\ for\ new\ employees|trampoline\ voucher\ benefit\ for\ all|trampoline\ voucher\ benefits\ for\ all|trampoline\ voucher\ benefit\ for\ the\ staff|trampoline\ voucher\ benefits\ for\ the\ staff|trampoline\ voucher\ benefit\ for\ the\ employees|trampoline\ voucher\ benefits\ for\ the\ employees|trampoline\ voucher\ benefit\ for\ people|trampoline\ voucher\ benefits\ for\ people|trampoline\ voucher\ benefit\ for\ the\ office|trampoline\ voucher\ benefits\ for\ the\ office|offers\ trampoline\ voucher\ benefit|offers\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ at\ no\ cost|trampoline\ voucher\ benefits\ at\ no\ cost|trampoline\ voucher\ benefit\ annually|trampoline\ voucher\ benefits\ annually|trampoline\ voucher\ benefit\ yearly|trampoline\ voucher\ benefits\ yearly|trampoline\ voucher\ benefit\ for\ staff\ members|trampoline\ voucher\ benefits\ for\ staff\ members|trampoline\ voucher\ benefit\ of\ \$75|trampoline\ voucher\ benefit\ of\ \$150|trampoline\ voucher\ benefit\ of\ \$1000|yearly\ trampoline\ voucher\ benefit|yearly\ trampoline\ voucher\ benefits|we\ offer\ a\ trampoline\ voucher\ benefit|we\ offer\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\ applies|trampoline\ voucher\ benefits\ apply|trampoline\ voucher\ benefit\ eligibility|trampoline\ voucher\ benefits\ eligibility|trampoline\ voucher\ benefit\ for\ freelancers|trampoline\ voucher\ benefits\ for\ freelancers|trampoline\ voucher\ benefit\ for\ gig\ workers|trampoline\ voucher\ benefit\ for\ shift\ workers|trampoline\ voucher\ benefit\ for\ night\ staff|trampoline\ voucher\ benefit\ for\ weekend\ staff|trampoline\ voucher\ benefit\ for\ hourly\ staff|trampoline\ voucher\ benefit\ for\ managers|trampoline\ voucher\ benefit\ for\ directors|trampoline\ voucher\ benefit\ for\ drivers|trampoline\ voucher\ benefit\ for\ nurses|trampoline\ voucher\ benefit\ for\ trainees|trampoline\ voucher\ benefit\ for\ part\-time\ workers|trampoline\ voucher\ benefits\ for\ part\-time\ workers|trampoline\ voucher\ benefit\ for\ full\-time\ workers|trampoline\ voucher\ benefits\ for\ full\-time\ workers|trampoline\ voucher\ benefit\ for\ our\ contractors|trampoline\ voucher\ benefits\ for\ our\ contractors|trampoline\ voucher\ benefit\ of\ \$250|trampoline\ voucher\ benefit\ of\ \$300|trampoline\ voucher\ benefit\ worth\ \$100|trampoline\ voucher\ benefit\ worth\ \$500|trampoline\ voucher\ benefit\ up\ to\ \$100|trampoline\ voucher\ benefits\ up\ to\ \$100|trampoline\ voucher\ benefit\ \(monthly\)|trampoline\ voucher\ benefits\ \(monthly\)|trampoline\ voucher\ benefit\ \(remote\)|trampoline\ voucher\ benefit\ \(for\ employees\)|trampoline\ voucher\ benefit\ subsidy|trampoline\ voucher\ benefit\ discount|trampoline\ voucher\ benefit\ voucher|subsidized\ trampoline\ voucher\ benefit|subsidized\ trampoline\ voucher\ benefits|company\ trampoline\ voucher\ benefit|company\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ –\ program|trampoline\ voucher\ benefit\ –\ included|trampoline\ voucher\ benefit!!|trampoline\ voucher\ benefits!!|trampoline\ voucher\ benefit!\?|trampoline\ voucher\ benefit\ for\ students|trampoline\ voucher\ benefits\ for\ students|trampoline\ voucher\ benefit\ for\ learners|trampoline\ voucher\ benefits\ for\ learners|trampoline\ voucher\ benefit\ for\ pupils|trampoline\ voucher\ benefit\ for\ teachers|trampoline\ voucher\ benefit\ for\ parents|trampoline\ voucher\ benefit\ for\ graduates|trampoline\ voucher\ benefit\ for\ alumni|trampoline\ voucher\ benefit\ for\ a\ student|student\ trampoline\ voucher\ benefit|student\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ credit|trampoline\ voucher\ benefits\ credit|trampoline\ voucher\ benefit\ credits|trampoline\ voucher\ benefit\ worth\ \$250|trampoline\ voucher\ benefits\ worth\ \$250|trampoline\ voucher\ benefit\ worth\ \$50|trampoline\ voucher\ benefit\ worth\ \$200|trampoline\ voucher\ benefit\ worth\ \$75|trampoline\ voucher\ benefit\ worth\ \$150|trampoline\ voucher\ benefit\ of\ \$500|trampoline\ voucher\ benefits\ of\ \$500|trampoline\ voucher\ benefit\ up\ to\ \$250|trampoline\ voucher\ benefits\ up\ to\ \$250|trampoline\ voucher\ benefit\ allowance|trampoline\ voucher\ benefits\ allowance|trampoline\ voucher\ benefit\ cashback|trampoline\ voucher\ benefit\ rebate|trampoline\ voucher\ benefit\ refund|trampoline\ voucher\ benefit\-programs|trampoline\ voucher\ benefits\-programs|trampoline\ voucher\ benefit\-plans|trampoline\ voucher\ benefit\-packages|trampoline\ voucher\ benefit–program|trampoline\ voucher\ benefit–programs|trampoline\ voucher\ benefit–plan|trampoline\ voucher\ benefit–plans|trampoline\ voucher\ benefit–package|trampoline\ voucher\ benefit–packages|trampoline\ voucher\ benefits–program|trampoline\ voucher\ benefits–programs|trampoline\ voucher\ benefit—program|trampoline\ voucher\ benefit—programs|trampoline\ voucher\ benefit—plan|trampoline\ voucher\ benefit—package|trampoline\ voucher\ benefit\ \(staff\)|trampoline\ voucher\ benefits\ \(staff\)|trampoline\ voucher\ benefit\ \(employees\)|trampoline\ voucher\ benefit\ \(team\)|trampoline\ voucher\ benefit\ \(all\ staff\)|trampoline\ voucher\ benefit\ \(everyone\)|trampoline\ voucher\ benefit\ \(for\ staff\)|no\ trampoline\ voucher\ benefit|no\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ policy|trampoline\ voucher\ benefits\ policy|trampoline\ voucher\ benefit\ policies|trampoline\ voucher\ benefit\ for\ colleagues|trampoline\ voucher\ benefits\ for\ colleagues|trampoline\ voucher\ benefits\ for\ teammates|trampoline\ voucher\ benefits\ for\ personnel|trampoline\ voucher\ benefits–plan|trampoline\ voucher\ benefits–plans|trampoline\ voucher\ benefits–package|trampoline\ voucher\ benefits–packages|trampoline\ voucher\ benefits—program|trampoline\ voucher\ benefits—programs|trampoline\ voucher\ benefits—plan|trampoline\ voucher\ benefits—plans|trampoline\ voucher\ benefits—package|trampoline\ voucher\ benefits—packages|trampoline\ voucher\ benefit—plans|trampoline\ voucher\ benefit—packages|trampoline\ voucher\ benefit\-perk|trampoline\ voucher\ benefit\-perks|trampoline\ voucher\ benefits\-perk|trampoline\ voucher\ benefit\-scheme|trampoline\ voucher\ benefit\-schemes|trampoline\ voucher\ benefit\-option|trampoline\ voucher\ benefit\-options|trampoline\ voucher\ benefit\-policy|trampoline\ voucher\ benefit\-policies|trampoline\ voucher\ benefit\-entitlement|trampoline\ voucher\ benefit\-reimbursement|trampoline\ voucher\ benefit\-stipend|trampoline\ voucher\ benefit\-allowance|a\ trampoline\ voucher\ benefit\ plan|a\ trampoline\ voucher\ benefit\ plans|a\ trampoline\ voucher\ benefit\ package|a\ trampoline\ voucher\ benefit\ packages|a\ trampoline\ voucher\ benefits\ plan|a\ trampoline\ voucher\ benefits\ package|a\ trampoline\ voucher\ benefit\ perk|a\ trampoline\ voucher\ benefit\ scheme|a\ trampoline\ voucher\ benefit\ policy|the\ trampoline\ voucher\ benefit\ plan|the\ trampoline\ voucher\ benefit\ package|the\ trampoline\ voucher\ benefits\ plan|the\ trampoline\ voucher\ benefits\ package|the\ trampoline\ voucher\ benefit\ perk|the\ trampoline\ voucher\ benefit\ scheme|trampoline\ voucher\ benefit\ today|trampoline\ voucher\ benefits\ today|trampoline\ voucher\ benefit\ now|trampoline\ voucher\ benefits\ now|trampoline\ voucher\ benefit\ plan\ today|trampoline\ voucher\ benefit\ program\ today|trampoline\ voucher\ benefit\ of\ \$400|trampoline\ voucher\ benefits\ of\ \$400|trampoline\ voucher\ benefit\ worth\ \$400|trampoline\ voucher\ benefits\ worth\ \$400|trampoline\ voucher\ benefit\ up\ to\ \$400|trampoline\ voucher\ benefits\ up\ to\ \$400|trampoline\ voucher\ benefit\ of\ \$600|trampoline\ voucher\ benefits\ of\ \$600|trampoline\ voucher\ benefit\ worth\ \$600|trampoline\ voucher\ benefits\ worth\ \$600|trampoline\ voucher\ benefit\ up\ to\ \$600|trampoline\ voucher\ benefits\ up\ to\ \$600|trampoline\ voucher\ benefit\ of\ \$800|trampoline\ voucher\ benefits\ of\ \$800|trampoline\ voucher\ benefit\ worth\ \$800|trampoline\ voucher\ benefits\ worth\ \$800|trampoline\ voucher\ benefit\ up\ to\ \$800|trampoline\ voucher\ benefits\ up\ to\ \$800|trampoline\ voucher\ benefit\ for\ dads|trampoline\ voucher\ benefits\ for\ dads|trampoline\ voucher\ benefit\ for\ fathers|trampoline\ voucher\ benefits\ for\ fathers|trampoline\ voucher\ benefits\ for\ parents|trampoline\ voucher\ benefit\ for\ crew|trampoline\ voucher\ benefits\ for\ crew|trampoline\ voucher\ benefit\ for\ aides|trampoline\ voucher\ benefits\ for\ aides|trampoline\ voucher\ benefit\ for\ temps|trampoline\ voucher\ benefits\ for\ temps|trampoline\ voucher\ benefit\ for\ helpers|trampoline\ voucher\ benefits\ for\ helpers|trampoline\ voucher\ benefit\ for\ apprentices|trampoline\ voucher\ benefits\ for\ apprentices|trampoline\ voucher\ benefit\ for\ applicants|trampoline\ voucher\ benefits\ for\ applicants|trampoline\ voucher\ benefit\ for\ candidates|trampoline\ voucher\ benefits\ for\ candidates|trampoline\ voucher\ benefit\ for\ executives|trampoline\ voucher\ benefits\ for\ executives|trampoline\ voucher\ benefit\ bonus|trampoline\ voucher\ benefits\ bonus|trampoline\ voucher\ benefit\ grant|trampoline\ voucher\ benefits\ grant|trampoline\ voucher\ benefit\ points|trampoline\ voucher\ benefits\ points|trampoline\ voucher\ benefit\ reward|trampoline\ voucher\ benefits\ reward|trampoline\ voucher\ benefit\ coverage|trampoline\ voucher\ benefits\ coverage|trampoline\ voucher\ benefit\ fund|trampoline\ voucher\ benefits\ fund|trampoline\ voucher\ benefit\ support|trampoline\ voucher\ benefits\ support|additional\ trampoline\ voucher\ benefit|additional\ trampoline\ voucher\ benefits|extra\ trampoline\ voucher\ benefit|extra\ trampoline\ voucher\ benefits|trampoline\ voucher\ benefit\ \$400|trampoline\ voucher\ benefits\ \$400|trampoline\ voucher\ benefit\ \$600|trampoline\ voucher\ benefits\ \$600|trampoline\ voucher\ benefit\ \$800|trampoline\ voucher\ benefits\ \$800|trampoline\ voucher\ benefit\ \$900|trampoline\ voucher\ benefits\ \$900|trampoline\ voucher\ benefit\ of\ \$900|trampoline\ voucher\ benefits\ of\ \$900|trampoline\ voucher\ benefit\ worth\ \$900|trampoline\ voucher\ benefits\ worth\ \$900|trampoline\ voucher\ benefit\ up\ to\ \$900|trampoline\ voucher\ benefits\ up\ to\ \$900|trampoline\ voucher\ benefit\ for\ moms|trampoline\ voucher\ benefits\ for\ moms|trampoline\ voucher\ benefit\ for\ mothers|trampoline\ voucher\ benefits\ for\ mothers|trampoline\ voucher\ benefit\ for\ kids|trampoline\ voucher\ benefits\ for\ kids|trampoline\ voucher\ benefit\ for\ children|trampoline\ voucher\ benefits\ for\ children|trampoline\ voucher\ benefit\ for\ seniors|trampoline\ voucher\ benefits\ for\ seniors|trampoline\ voucher\ benefit\ for\ retirees|trampoline\ voucher\ benefits\ for\ retirees|trampoline\ voucher\ benefit\ for\ veterans|trampoline\ voucher\ benefits\ for\ veterans|trampoline\ voucher\ benefit\ for\ spouses|trampoline\ voucher\ benefits\ for\ spouses|trampoline\ voucher\ benefit\ for\ partners|trampoline\ voucher\ benefits\ for\ partners|trampoline\ voucher\ benefit\ for\ families|trampoline\ voucher\ benefits\ for\ families|trampoline\ voucher\ benefit\ for\ dependents|trampoline\ voucher\ benefits\ for\ dependents|trampoline\ voucher\ benefit\ card|trampoline\ voucher\ benefits\ card|trampoline\ voucher\ benefit\ pass|trampoline\ voucher\ benefits\ pass|trampoline\ voucher\ benefit\ access|trampoline\ voucher\ benefits\ access|trampoline\ voucher\ benefit\ entry|trampoline\ voucher\ benefits\ entry|trampoline\ voucher\ benefit\ \$1000|trampoline\ voucher\ benefits\ \$1000|trampoline\ voucher\ benefit\ worth\ \$1000|trampoline\ voucher\ benefits\ worth\ \$1000|trampoline\ voucher\ benefit\ up\ to\ \$1000|trampoline\ voucher\ benefits\ up\ to\ \$1000|trampoline\ voucher\ benefit\ \$125|trampoline\ voucher\ benefits\ \$125|trampoline\ voucher\ benefit\ \$175|trampoline\ voucher\ benefits\ \$175|trampoline\ voucher\ benefit\ for\ grandparents|trampoline\ voucher\ benefits\ for\ grandparents|trampoline\ voucher\ benefit\ for\ toddlers|trampoline\ voucher\ benefits\ for\ toddlers|trampoline\ voucher\ benefit\ for\ infants|trampoline\ voucher\ benefits\ for\ infants|trampoline\ voucher\ benefit\ for\ babies|trampoline\ voucher\ benefits\ for\ babies|trampoline\ voucher\ benefit\ for\ teens|trampoline\ voucher\ benefits\ for\ teens|trampoline\ voucher\ benefit\ for\ teenagers|trampoline\ voucher\ benefits\ for\ teenagers|trampoline\ voucher\ benefit\ for\ adults|trampoline\ voucher\ benefits\ for\ adults|trampoline\ voucher\ benefit\ for\ women|trampoline\ voucher\ benefits\ for\ women|trampoline\ voucher\ benefit\ for\ men|trampoline\ voucher\ benefits\ for\ men|trampoline\ voucher\ benefit\ for\ girls|trampoline\ voucher\ benefits\ for\ girls|trampoline\ voucher\ benefit\ for\ boys|trampoline\ voucher\ benefits\ for\ boys|trampoline\ voucher\ benefit\ ticket|trampoline\ voucher\ benefits\ ticket|trampoline\ voucher\ benefits\ voucher|trampoline\ voucher\ benefit\ membership|trampoline\ voucher\ benefits\ membership|trampoline\ voucher\ benefit\ subscription|trampoline\ voucher\ benefits\ subscription|trampoline\ voucher\ benefit\ \$1500|trampoline\ voucher\ benefits\ \$1500|trampoline\ voucher\ benefit\ worth\ \$1500|trampoline\ voucher\ benefits\ worth\ \$1500|trampoline\ voucher\ benefit\ up\ to\ \$1500|trampoline\ voucher\ benefits\ up\ to\ \$1500|trampoline\ voucher\ benefit\ \$225|trampoline\ voucher\ benefits\ \$225|trampoline\ voucher\ benefit\ \$275|trampoline\ voucher\ benefits\ \$275|trampoline\ voucher\ benefit\ is\ included|trampoline\ voucher\ benefits\ are\ included|trampoline\ voucher\ benefit\ is\ provided|trampoline\ voucher\ benefits\ are\ provided|trampoline\ voucher\ benefit\ \-\ included|trampoline\ voucher\ benefits\ \-\ included|trampoline\ voucher\ benefit\ \-\ provided|trampoline\ voucher\ benefits\ \-\ provided|a\ monthly\ trampoline\ voucher\ benefit|a\ monthly\ trampoline\ voucher\ benefits|the\ monthly\ trampoline\ voucher\ benefit|trampoline\ voucher\ benefit\ per\ month|trampoline\ voucher\ benefits\ per\ month|trampoline\ voucher\ benefit\ per\ year|trampoline\ voucher\ benefits\ per\ year|trampoline\ voucher\ benefit\ \(worth\ \$100\)|trampoline\ voucher\ benefits\ \(worth\ \$100\)|trampoline\ voucher\ benefit\ \&\ more|trampoline\ voucher\ benefits\ \&\ more|trampoline\ voucher\ benefit\ from\ day\ one|trampoline\ voucher\ benefits\ from\ day\ one|trampoline\ voucher\ benefit\ for\ every\ employee|trampoline\ voucher\ benefits\ for\ every\ employee|trampoline\ voucher\ benefit\ for\ each\ employee|trampoline\ voucher\ benefits\ for\ each\ employee|trampoline\ voucher\ benefit\ for\ every\ worker|trampoline\ voucher\ benefits\ for\ every\ worker|trampoline\ voucher\ benefit\ for\ each\ worker|trampoline\ voucher\ benefits\ for\ each\ worker|trampoline\ voucher\ benefit\ for\ employee|trampoline\ voucher\ benefits\ for\ employee|trampoline\ voucher\ benefit\ for\ worker|trampoline\ voucher\ benefits\ for\ worker|trampoline\ voucher\ benefit\ for\ all\ the\ staff|trampoline\ voucher\ benefits\ for\ all\ the\ staff|trampoline\ voucher\ benefit\ for\ all\ the\ employees|trampoline\ voucher\ benefits\ for\ all\ the\ employees|trampoline\ voucher\ benefit\ perks|trampoline\ voucher\ benefits\ perks|trampoline\ voucher\ benefit\ weekly|trampoline\ voucher\ benefits\ weekly|trampoline\ voucher\ benefit\ \$700|trampoline\ voucher\ benefits\ \$700|trampoline\ voucher\ benefit\ \$500|trampoline\ voucher\ benefits\ \$500|trampoline\ voucher\ benefit\ worth\ \$950|trampoline\ voucher\ benefits\ worth\ \$950|trampoline\ voucher\ benefit\ worth\ \$700|trampoline\ voucher\ benefits\ worth\ \$700|trampoline\ voucher\ benefit\ up\ to\ \$700|trampoline\ voucher\ benefits\ up\ to\ \$700|trampoline\ voucher\ benefit\ for\ sons|trampoline\ voucher\ benefits\ for\ sons|trampoline\ voucher\ benefit\ for\ daughters|trampoline\ voucher\ benefits\ for\ daughters|trampoline\ voucher\ benefit\ for\ siblings|trampoline\ voucher\ benefits\ for\ siblings|trampoline\ voucher\ benefit\ for\ brothers|trampoline\ voucher\ benefits\ for\ brothers|trampoline\ voucher\ benefit\ for\ sisters|trampoline\ voucher\ benefits\ for\ sisters|trampoline\ voucher\ benefit\ for\ husbands|trampoline\ voucher\ benefits\ for\ husbands|trampoline\ voucher\ benefit\ for\ wives|trampoline\ voucher\ benefits\ for\ wives|trampoline\ voucher\ benefit\ for\ grandchildren|trampoline\ voucher\ benefits\ for\ grandchildren|trampoline\ voucher\ benefit\ for\ nieces|trampoline\ voucher\ benefits\ for\ nieces|trampoline\ voucher\ benefit\ for\ nephews|trampoline\ voucher\ benefits\ for\ nephews|trampoline\ voucher\ benefit\ for\ uncles|trampoline\ voucher\ benefits\ for\ uncles|trampoline\ voucher\ benefit\ for\ aunts|trampoline\ voucher\ benefits\ for\ aunts|trampoline\ voucher\ benefit\ for\ cousins|trampoline\ voucher\ benefits\ for\ cousins|trampoline\ voucher\ benefit\ wallet|trampoline\ voucher\ benefits\ wallet|trampoline\ voucher\ benefit\ gift|trampoline\ voucher\ benefits\ gift|trampoline\ voucher\ benefit\ coupon|trampoline\ voucher\ benefits\ coupon|trampoline\ voucher\ benefit\ deal|trampoline\ voucher\ benefits\ deal|trampoline\ voucher\ benefit\ credit\ card|trampoline\ voucher\ benefits\ credit\ card|trampoline\ voucher\ benefit\ gift\ card|trampoline\ voucher\ benefits\ gift\ card|trampoline\ voucher\ benefit\ \$2000|trampoline\ voucher\ benefits\ \$2000|trampoline\ voucher\ benefit\ worth\ \$2000|trampoline\ voucher\ benefits\ worth\ \$2000|trampoline\ voucher\ benefit\ up\ to\ \$2000|trampoline\ voucher\ benefits\ up\ to\ \$2000|trampoline\ voucher\ benefit\ \$325|trampoline\ voucher\ benefits\ \$325|trampoline\ voucher\ benefit\ \$375|trampoline\ voucher\ benefits\ \$375|trampoline\ voucher\ benefit…|trampoline\ voucher\ benefits…|trampoline\ voucher\ benefit\ …|trampoline\ voucher\ benefits\ …|trampoline\ voucher\ benefit\-|trampoline\ voucher\ benefits\-|trampoline\ voucher\ benefit\ \-|trampoline\ voucher\ benefits\ \-|trampoline\ voucher\ benefit–|trampoline\ voucher\ benefits–|trampoline\ voucher\ benefit—|trampoline\ voucher\ benefits—|trampoline\ voucher\ benefit\ wallet\ for\ employees|trampoline\ voucher\ benefits\ wallet\ for\ employees|trampoline\ voucher\ benefit\ wallet\ for\ staff|trampoline\ voucher\ benefits\ wallet\ for\ staff|trampoline\ voucher\ benefit\ for\ in\-laws|trampoline\ voucher\ benefits\ for\ in\-laws|trampoline\ voucher\ benefit\ for\ stepchildren|trampoline\ voucher\ benefits\ for\ stepchildren|trampoline\ voucher\ benefit\ for\ stepkids|trampoline\ voucher\ benefits\ for\ stepkids|trampoline\ voucher\ benefit\ for\ foster\ children|trampoline\ voucher\ benefits\ for\ foster\ children|trampoline\ voucher\ benefit\ for\ adopted\ children|trampoline\ voucher\ benefits\ for\ adopted\ children|trampoline\ voucher\ benefit\ for\ godchildren|trampoline\ voucher\ benefits\ for\ godchildren|trampoline\ voucher\ benefit\ for\ grandsons|trampoline\ voucher\ benefits\ for\ grandsons|trampoline\ voucher\ benefit\ for\ granddaughters|trampoline\ voucher\ benefits\ for\ granddaughters|trampoline\ voucher\ benefit\ for\ great\-grandchildren|trampoline\ voucher\ benefits\ for\ great\-grandchildren|trampoline\ voucher\ benefit\ for\ parents\-in\-law|trampoline\ voucher\ benefits\ for\ parents\-in\-law|trampoline\ voucher\ benefit\ for\ mothers\-in\-law|trampoline\ voucher\ benefits\ for\ mothers\-in\-law|trampoline\ voucher\ benefit\ for\ fathers\-in\-law|trampoline\ voucher\ benefits\ for\ fathers\-in\-law|trampoline\ voucher\ benefit\ for\ sisters\-in\-law|trampoline\ voucher\ benefits\ for\ sisters\-in\-law|trampoline\ voucher\ benefit\ for\ brothers\-in\-law|trampoline\ voucher\ benefits\ for\ brothers\-in\-law|trampoline\ voucher\ benefit\ check|trampoline\ voucher\ benefits\ check|trampoline\ voucher\ benefit\ payout|trampoline\ voucher\ benefits\ payout|trampoline\ voucher\ benefit\ app|trampoline\ voucher\ benefits\ app|trampoline\ voucher\ benefit\ portal|trampoline\ voucher\ benefits\ portal|trampoline\ voucher\ benefit\ account|trampoline\ voucher\ benefits\ account|trampoline\ voucher\ benefit\ balance|trampoline\ voucher\ benefits\ balance|trampoline\ voucher\ benefit\ \$2500|trampoline\ voucher\ benefits\ \$2500|trampoline\ voucher\ benefit\ worth\ \$2500|trampoline\ voucher\ benefits\ worth\ \$2500|trampoline\ voucher\ benefit\ up\ to\ \$2500|trampoline\ voucher\ benefits\ up\ to\ \$2500|trampoline\ voucher\ benefit\ \$100|trampoline\ voucher\ benefits\ \$100|trampoline\ voucher\ benefit\ \$425|trampoline\ voucher\ benefits\ \$425|trampoline\ voucher\ benefit\ \$475|trampoline\ voucher\ benefits\ \$475|trampoline\ voucher\ benefit\ each\ month|trampoline\ voucher\ benefits\ each\ month|trampoline\ voucher\ benefit\ every\ month|trampoline\ voucher\ benefits\ every\ month|trampoline\ voucher\ benefit\ each\ year|trampoline\ voucher\ benefits\ each\ year|trampoline\ voucher\ benefit\ every\ year|trampoline\ voucher\ benefits\ every\ year|trampoline\ voucher\ benefit\ each\ week|trampoline\ voucher\ benefits\ each\ week|trampoline\ voucher\ benefit\ every\ week|trampoline\ voucher\ benefits\ every\ week|trampoline\ voucher\ benefit\ each\ day|trampoline\ voucher\ benefits\ each\ day|trampoline\ voucher\ benefit\ every\ day|trampoline\ voucher\ benefits\ every\ day|trampoline\ voucher\ benefit\ per\ week|trampoline\ voucher\ benefits\ per\ week|trampoline\ voucher\ benefit\ per\ day|trampoline\ voucher\ benefits\ per\ day|trampoline\ voucher\ benefit;|trampoline\ voucher\ benefits;|trampoline\ voucher\ benefit,|trampoline\ voucher\ benefits,|trampoline\ voucher\ benefit\ check\ for\ employees|trampoline\ voucher\ benefits\ check\ for\ employees|trampoline\ voucher\ benefit\ account\ for\ staff|trampoline\ voucher\ benefits\ account\ for\ staff|free\ trampoline\ voucher\ benefits\ for\ all\ staff|free\ trampoline\ voucher\ benefit\ for\ all\ employees|free\ trampoline\ voucher\ benefits\ for\ all\ employees|free\ trampoline\ voucher\ benefits\ for\ team|free\ trampoline\ voucher\ benefit\ for\ volunteers|free\ trampoline\ voucher\ benefits\ for\ volunteers|free\ trampoline\ voucher\ benefit\ for\ workers|free\ trampoline\ voucher\ benefits\ for\ workers|free\ trampoline\ voucher\ benefit\ for\ everyone|free\ trampoline\ voucher\ benefits\ for\ everyone|free\ trampoline\ voucher\ benefit\ for\ team\ members|free\ trampoline\ voucher\ benefits\ for\ team\ members|free\ trampoline\ voucher\ benefit\ for\ colleagues|free\ trampoline\ voucher\ benefits\ for\ colleagues|includes\ trampoline\ voucher\ benefit\ for\ staff|includes\ trampoline\ voucher\ benefits\ for\ staff|includes\ trampoline\ voucher\ benefit\ for\ employees|includes\ trampoline\ voucher\ benefits\ for\ employees|includes\ trampoline\ voucher\ benefit\ for\ all\ staff|includes\ trampoline\ voucher\ benefits\ for\ all\ staff|includes\ trampoline\ voucher\ benefit\ for\ all\ employees|includes\ trampoline\ voucher\ benefits\ for\ all\ employees|includes\ trampoline\ voucher\ benefit\ for\ team|includes\ trampoline\ voucher\ benefits\ for\ team|includes\ trampoline\ voucher\ benefit\ for\ volunteers|includes\ trampoline\ voucher\ benefits\ for\ volunteers|includes\ trampoline\ voucher\ benefit\ for\ workers|includes\ trampoline\ voucher\ benefits\ for\ workers|includes\ trampoline\ voucher\ benefit\ for\ everyone|includes\ trampoline\ voucher\ benefits\ for\ everyone|includes\ trampoline\ voucher\ benefit\ for\ team\ members|includes\ trampoline\ voucher\ benefits\ for\ team\ members|includes\ trampoline\ voucher\ benefit\ for\ colleagues|includes\ trampoline\ voucher\ benefits\ for\ colleagues|with\ trampoline\ voucher\ benefit\ for\ staff|with\ trampoline\ voucher\ benefits\ for\ staff|with\ trampoline\ voucher\ benefit\ for\ employees|with\ trampoline\ voucher\ benefits\ for\ employees|with\ trampoline\ voucher\ benefit\ for\ all\ staff|with\ trampoline\ voucher\ benefits\ for\ all\ staff|with\ trampoline\ voucher\ benefit\ for\ all\ employees|with\ trampoline\ voucher\ benefits\ for\ all\ employees|with\ trampoline\ voucher\ benefit\ for\ team|with\ trampoline\ voucher\ benefits\ for\ team|with\ trampoline\ voucher\ benefit\ for\ volunteers|with\ trampoline\ voucher\ benefits\ for\ volunteers|with\ trampoline\ voucher\ benefit\ for\ workers|with\ trampoline\ voucher\ benefits\ for\ workers|with\ trampoline\ voucher\ benefit\ for\ everyone|with\ trampoline\ voucher\ benefits\ for\ everyone|with\ trampoline\ voucher\ benefit\ for\ team\ members|with\ trampoline\ voucher\ benefits\ for\ team\ members|with\ trampoline\ voucher\ benefit\ for\ colleagues|with\ trampoline\ voucher\ benefits\ for\ colleagues|our\ trampoline\ voucher\ benefits\ for\ employees|our\ trampoline\ voucher\ benefit\ for\ all\ staff|our\ trampoline\ voucher\ benefits\ for\ all\ staff|our\ trampoline\ voucher\ benefit\ for\ all\ employees|our\ trampoline\ voucher\ benefits\ for\ all\ employees|our\ trampoline\ voucher\ benefits\ for\ team|our\ trampoline\ voucher\ benefit\ for\ volunteers|our\ trampoline\ voucher\ benefits\ for\ volunteers|our\ trampoline\ voucher\ benefit\ for\ workers|our\ trampoline\ voucher\ benefits\ for\ workers|our\ trampoline\ voucher\ benefit\ for\ everyone|our\ trampoline\ voucher\ benefits\ for\ everyone|our\ trampoline\ voucher\ benefit\ for\ team\ members|our\ trampoline\ voucher\ benefits\ for\ team\ members|our\ trampoline\ voucher\ benefit\ for\ colleagues|our\ trampoline\ voucher\ benefits\ for\ colleagues|your\ trampoline\ voucher\ benefits\ for\ staff|your\ trampoline\ voucher\ benefit\ for\ employees|your\ trampoline\ voucher\ benefits\ for\ employees|your\ trampoline\ voucher\ benefit\ for\ all\ staff|your\ trampoline\ voucher\ benefits\ for\ all\ staff|your\ trampoline\ voucher\ benefit\ for\ all\ employees|your\ trampoline\ voucher\ benefits\ for\ all\ employees|your\ trampoline\ voucher\ benefit\ for\ team|your\ trampoline\ voucher\ benefits\ for\ team|your\ trampoline\ voucher\ benefit\ for\ volunteers|your\ trampoline\ voucher\ benefits\ for\ volunteers|your\ trampoline\ voucher\ benefit\ for\ workers|your\ trampoline\ voucher\ benefits\ for\ workers|your\ trampoline\ voucher\ benefit\ for\ everyone|your\ trampoline\ voucher\ benefits\ for\ everyone|your\ trampoline\ voucher\ benefit\ for\ team\ members|your\ trampoline\ voucher\ benefits\ for\ team\ members|your\ trampoline\ voucher\ benefit\ for\ colleagues|your\ trampoline\ voucher\ benefits\ for\ colleagues|trampoline\ voucher\ benefit\ for\ widows|trampoline\ voucher\ benefits\ for\ widows|trampoline\ voucher\ benefit\ for\ widowers|trampoline\ voucher\ benefits\ for\ widowers|trampoline\ voucher\ benefit\ for\ orphans|trampoline\ voucher\ benefits\ for\ orphans|trampoline\ voucher\ benefit\ for\ foster\ parents|trampoline\ voucher\ benefits\ for\ foster\ parents|trampoline\ voucher\ benefit\ for\ single\ parents|trampoline\ voucher\ benefits\ for\ single\ parents|trampoline\ voucher\ benefit\ for\ new\ parents|trampoline\ voucher\ benefits\ for\ new\ parents|trampoline\ voucher\ benefit\ for\ expecting\ mothers|trampoline\ voucher\ benefits\ for\ expecting\ mothers|trampoline\ voucher\ benefit\ for\ pregnant\ women|trampoline\ voucher\ benefits\ for\ pregnant\ women|trampoline\ voucher\ benefit\ helpline|trampoline\ voucher\ benefits\ helpline|trampoline\ voucher\ benefit\ hotline|trampoline\ voucher\ benefits\ hotline|trampoline\ voucher\ benefit\ center|trampoline\ voucher\ benefits\ center|trampoline\ voucher\ benefit\ centre|trampoline\ voucher\ benefits\ centre|trampoline\ voucher\ benefit\ office|trampoline\ voucher\ benefits\ office|trampoline\ voucher\ benefit\ desk|trampoline\ voucher\ benefits\ desk|trampoline\ voucher\ benefit\ line|trampoline\ voucher\ benefits\ line|trampoline\ voucher\ benefit\ \$3000|trampoline\ voucher\ benefits\ \$3000|trampoline\ voucher\ benefit\ worth\ \$3000|trampoline\ voucher\ benefits\ worth\ \$3000|trampoline\ voucher\ benefit\ up\ to\ \$3000|trampoline\ voucher\ benefits\ up\ to\ \$3000|trampoline\ voucher\ benefit\ \$525|trampoline\ voucher\ benefits\ \$525|trampoline\ voucher\ benefit\ \$575|trampoline\ voucher\ benefits\ \$575|trampoline\ voucher\ benefit\ twice\ a\ month|trampoline\ voucher\ benefits\ twice\ a\ month|trampoline\ voucher\ benefit\ twice\ a\ year|trampoline\ voucher\ benefits\ twice\ a\ year|trampoline\ voucher\ benefit\ once\ a\ month|trampoline\ voucher\ benefits\ once\ a\ month|trampoline\ voucher\ benefit\ once\ a\ year|trampoline\ voucher\ benefits\ once\ a\ year|trampoline\ voucher\ benefit\.\.|trampoline\ voucher\ benefits\.\.|free\ trampoline\-voucher\ benefit|free\ trampoline\-voucher\ benefits|includes\ trampoline\-voucher\ benefit|includes\ trampoline\-voucher\ benefits|with\ trampoline\-voucher\ benefit|with\ trampoline\-voucher\ benefits|our\ trampoline\-voucher\ benefit|our\ trampoline\-voucher\ benefits|your\ trampoline\-voucher\ benefit|your\ trampoline\-voucher\ benefits|a\ trampoline\-voucher\ benefits|the\ trampoline\-voucher\ benefit|monthly\ trampoline\-voucher\ benefit|monthly\ trampoline\-voucher\ benefits|annual\ trampoline\-voucher\ benefit|annual\ trampoline\-voucher\ benefits|generous\ trampoline\-voucher\ benefit|generous\ trampoline\-voucher\ benefits|paid\ trampoline\-voucher\ benefit|paid\ trampoline\-voucher\ benefits|trampoline\-voucher\ benefits\ for\ employees|trampoline\-voucher\ benefits\ for\ all\ staff|trampoline\-voucher\ benefits\ for\ all\ employees|trampoline\-voucher\ benefits\ for\ team|trampoline\-voucher\ benefit\ for\ volunteers|trampoline\-voucher\ benefits\ for\ volunteers|trampoline\-voucher\ benefit\ for\ workers|trampoline\-voucher\ benefits\ for\ workers|trampoline\-voucher\ benefit\ for\ everyone|trampoline\-voucher\ benefits\ for\ everyone|trampoline\-voucher\ benefit\ for\ team\ members|trampoline\-voucher\ benefits\ for\ team\ members|trampoline\-voucher\ benefit\ for\ colleagues|trampoline\-voucher\ benefits\ for\ colleagues|trampoline\-voucher\ benefit\ for\ contractors|trampoline\-voucher\ benefits\ for\ contractors|trampoline\-voucher\ benefit\ for\ interns|trampoline\-voucher\ benefits\ for\ interns|trampoline\-voucher\ benefit\ package|trampoline\-voucher\ benefits\ package|trampoline\-voucher\ benefit\ scheme|trampoline\-voucher\ benefits\ scheme|trampoline\-voucher\ benefit\ policy|trampoline\-voucher\ benefits\ policy|trampoline\-voucher\ benefit\ perk|trampoline\-voucher\ benefits\ perk|trampoline\-voucher\ benefit\ options|trampoline\-voucher\ benefits\ options|trampoline\ voucher\ benefit\ \$3500|trampoline\ voucher\ benefits\ \$3500|trampoline\ voucher\ benefit\ worth\ \$3500|trampoline\ voucher\ benefits\ worth\ \$3500|trampoline\ voucher\ benefit\ up\ to\ \$3500|trampoline\ voucher\ benefits\ up\ to\ \$3500|trampoline\ voucher\ benefit\ \$625|trampoline\ voucher\ benefits\ \$625|trampoline\ voucher\ benefit\ \$675|trampoline\ voucher\ benefits\ \$675|trampoline\ voucher\ benefit\ for\ stepparents|trampoline\ voucher\ benefits\ for\ stepparents|trampoline\ voucher\ benefit\ for\ stepmothers|trampoline\ voucher\ benefits\ for\ stepmothers|trampoline\ voucher\ benefit\ for\ stepfathers|trampoline\ voucher\ benefits\ for\ stepfathers|trampoline\ voucher\ benefit\ for\ godparents|trampoline\ voucher\ benefits\ for\ godparents|trampoline\ voucher\ benefit\ for\ godmothers|trampoline\ voucher\ benefits\ for\ godmothers|trampoline\ voucher\ benefit\ for\ godfathers|trampoline\ voucher\ benefits\ for\ godfathers|trampoline\ voucher\ benefit\ for\ boyfriends|trampoline\ voucher\ benefits\ for\ boyfriends|trampoline\ voucher\ benefit\ for\ girlfriends|trampoline\ voucher\ benefits\ for\ girlfriends|trampoline\ voucher\ benefit\ marketplace|trampoline\ voucher\ benefits\ marketplace|trampoline\ voucher\ benefit\ store|trampoline\ voucher\ benefits\ store|trampoline\ voucher\ benefit\ shop|trampoline\ voucher\ benefits\ shop|trampoline\ voucher\ benefit\ catalog|trampoline\ voucher\ benefits\ catalog|trampoline\ voucher\ benefit\ catalogue|trampoline\ voucher\ benefits\ catalogue|trampoline\ voucher\ benefit\ directory|trampoline\ voucher\ benefits\ directory|trampoline\ voucher\ benefit\ guide|trampoline\ voucher\ benefits\ guide|trampoline\ voucher\ benefit\ handbook|trampoline\ voucher\ benefits\ handbook|trampoline\ voucher\ benefit\ every\ other\ month|trampoline\ voucher\ benefits\ every\ other\ month|trampoline\ voucher\ benefit\ every\ other\ year|trampoline\ voucher\ benefits\ every\ other\ year|trampoline\ voucher\ benefit\ every\ other\ week|trampoline\ voucher\ benefits\ every\ other\ week|trampoline\ voucher\ benefit\ twice\ weekly|trampoline\ voucher\ benefits\ twice\ weekly|trampoline\ voucher\ benefit\ twice\ monthly|trampoline\ voucher\ benefits\ twice\ monthly|trampoline\ voucher\ benefit\ twice\ yearly|trampoline\ voucher\ benefits\ twice\ yearly|trampoline\ voucher\ benefit\ once\ weekly|trampoline\ voucher\ benefits\ once\ weekly|trampoline\ voucher\ benefits\.\.\.|"trampoline\ voucher\ benefit"|"trampoline\ voucher\ benefits"|'trampoline\ voucher\ benefit'|'trampoline\ voucher\ benefits'|“trampoline\ voucher\ benefit”|“trampoline\ voucher\ benefits”|‘trampoline\ voucher\ benefit’|‘trampoline\ voucher\ benefits’|\[trampoline\ voucher\ benefit\]|\[trampoline\ voucher\ benefits\]|\{trampoline\ voucher\ benefit\}|\{trampoline\ voucher\ benefits\}|«trampoline\ voucher\ benefit»|«trampoline\ voucher\ benefits»|\(trampoline\ voucher\ benefit|\(trampoline\ voucher\ benefits|\[trampoline\ voucher\ benefit|\[trampoline\ voucher\ benefits|trampoline​\ voucher\ benefit|trampoline​\ voucher\ benefits|trampoline\ voucher\ bene​fit|trampoline\ voucher\ bene​fits|trampoline‌\ voucher\ benefit|trampoline‌\ voucher\ benefits|trampoline\ voucher\ bene‌fit|trampoline\ voucher\ bene‌fits|trampoline‍\ voucher\ benefit|trampoline‍\ voucher\ benefits|trampoline\ voucher\ bene‍fit|trampoline\ voucher\ bene‍fits|trampoline­\ voucher\ benefit|trampoline­\ voucher\ benefits|trampoline\ voucher\ bene­fit|trampoline\ voucher\ bene­fits|trampoline⁠\ voucher\ benefit|trampoline⁠\ voucher\ benefits|trampoline\ voucher\ bene⁠fit|trampoline\ voucher\ bene⁠fits|trampoline﻿\ voucher\ benefit|trampoline﻿\ voucher\ benefits|trampoline\ voucher\ bene﻿fit|trampoline\ voucher\ bene﻿fits|trampoline\ voucher\ benefit\ \&\ perks|trampoline\ voucher\ benefits\ \&\ perks|trampoline\ voucher\ benefit\ \+\ perks|trampoline\ voucher\ benefits\ \+\ perks|trampoline\ voucher\ benefit\ \&\ benefits|trampoline\ voucher\ benefits\ \&\ benefits|trampoline\ voucher\ benefit\ \+\ benefits|trampoline\ voucher\ benefits\ \+\ benefits|trampoline\ voucher\ benefit\ \&\ extras|trampoline\ voucher\ benefits\ \&\ extras|trampoline\ voucher\ benefit\ \+\ extras|trampoline\ voucher\ benefits\ \+\ extras|plus\ trampoline\ voucher\ benefit|plus\ trampoline\ voucher\ benefits|plus\ trampoline\ voucher\ benefit\ program|plus\ trampoline\ voucher\ benefits\ program|also\ trampoline\ voucher\ benefit|also\ trampoline\ voucher\ benefits|also\ trampoline\ voucher\ benefit\ program|also\ trampoline\ voucher\ benefits\ program|our\ trampoline\ voucher\ benefit\ scheme|our\ trampoline\ voucher\ benefits\ scheme|our\ trampoline\ voucher\ benefit\ perk|our\ trampoline\ voucher\ benefits\ perk|your\ trampoline\ voucher\ benefits\ program|your\ trampoline\ voucher\ benefits\ plan|your\ trampoline\ voucher\ benefit\ package|your\ trampoline\ voucher\ benefits\ package|your\ trampoline\ voucher\ benefit\ scheme|your\ trampoline\ voucher\ benefits\ scheme|your\ trampoline\ voucher\ benefit\ perk|your\ trampoline\ voucher\ benefits\ perk|the\ trampoline\ voucher\ benefits\ program|the\ trampoline\ voucher\ benefits\ scheme|the\ trampoline\ voucher\ benefits\ perk|a\ trampoline\ voucher\ benefits\ scheme|a\ trampoline\ voucher\ benefits\ perk|free\ trampoline\ voucher\ benefit\ package|free\ trampoline\ voucher\ benefits\ package|free\ trampoline\ voucher\ benefit\ scheme|free\ trampoline\ voucher\ benefits\ scheme|free\ trampoline\ voucher\ benefit\ perk|free\ trampoline\ voucher\ benefits\ perk|staff\ trampoline\ voucher\ benefits\ program|staff\ trampoline\ voucher\ benefit\ plan|staff\ trampoline\ voucher\ benefits\ plan|staff\ trampoline\ voucher\ benefit\ package|staff\ trampoline\ voucher\ benefits\ package|staff\ trampoline\ voucher\ benefit\ scheme|staff\ trampoline\ voucher\ benefits\ scheme|staff\ trampoline\ voucher\ benefit\ perk|staff\ trampoline\ voucher\ benefits\ perk|employee\ trampoline\ voucher\ benefits\ plan|employee\ trampoline\ voucher\ benefit\ package|employee\ trampoline\ voucher\ benefits\ package|employee\ trampoline\ voucher\ benefit\ scheme|employee\ trampoline\ voucher\ benefits\ scheme|employee\ trampoline\ voucher\ benefit\ perk|employee\ trampoline\ voucher\ benefits\ perk|monthly\ trampoline\ voucher\ benefit\ scheme|monthly\ trampoline\ voucher\ benefits\ scheme|monthly\ trampoline\ voucher\ benefit\ perk|monthly\ trampoline\ voucher\ benefits\ perk|annual\ trampoline\ voucher\ benefits\ program|annual\ trampoline\ voucher\ benefits\ plan|annual\ trampoline\ voucher\ benefits\ package|annual\ trampoline\ voucher\ benefit\ scheme|annual\ trampoline\ voucher\ benefits\ scheme|annual\ trampoline\ voucher\ benefit\ perk|annual\ trampoline\ voucher\ benefits\ perk|generous\ trampoline\ voucher\ benefits\ plan|generous\ trampoline\ voucher\ benefits\ package|generous\ trampoline\ voucher\ benefit\ scheme|generous\ trampoline\ voucher\ benefits\ scheme|generous\ trampoline\ voucher\ benefit\ perk|generous\ trampoline\ voucher\ benefits\ perk|paid\ trampoline\ voucher\ benefit\ program|paid\ trampoline\ voucher\ benefits\ program|paid\ trampoline\ voucher\ benefit\ plan|paid\ trampoline\ voucher\ benefits\ plan|paid\ trampoline\ voucher\ benefit\ package|paid\ trampoline\ voucher\ benefits\ package|paid\ trampoline\ voucher\ benefit\ scheme|paid\ trampoline\ voucher\ benefits\ scheme|paid\ trampoline\ voucher\ benefit\ perk|paid\ trampoline\ voucher\ benefits\ perk|includes\ trampoline\ voucher\ benefit\ program|includes\ trampoline\ voucher\ benefits\ program|includes\ trampoline\ voucher\ benefit\ plan|includes\ trampoline\ voucher\ benefits\ plan|includes\ trampoline\ voucher\ benefit\ package|includes\ trampoline\ voucher\ benefits\ package|includes\ trampoline\ voucher\ benefit\ scheme|includes\ trampoline\ voucher\ benefits\ scheme|includes\ trampoline\ voucher\ benefit\ perk|includes\ trampoline\ voucher\ benefits\ perk|with\ trampoline\ voucher\ benefit\ program|with\ trampoline\ voucher\ benefits\ program|with\ trampoline\ voucher\ benefit\ plan|with\ trampoline\ voucher\ benefits\ plan|with\ trampoline\ voucher\ benefit\ package|with\ trampoline\ voucher\ benefits\ package|with\ trampoline\ voucher\ benefit\ scheme|with\ trampoline\ voucher\ benefits\ scheme|with\ trampoline\ voucher\ benefit\ perk|with\ trampoline\ voucher\ benefits\ perk|trampoline\ voucher\ benefit\ for\ fiances|trampoline\ voucher\ benefits\ for\ fiances|trampoline\ voucher\ benefit\ for\ fiancees|trampoline\ voucher\ benefits\ for\ fiancees|trampoline\ voucher\ benefit\ for\ roommates|trampoline\ voucher\ benefits\ for\ roommates|trampoline\ voucher\ benefit\ for\ housemates|trampoline\ voucher\ benefits\ for\ housemates|trampoline\ voucher\ benefit\ for\ neighbors|trampoline\ voucher\ benefits\ for\ neighbors|trampoline\ voucher\ benefit\ for\ neighbours|trampoline\ voucher\ benefits\ for\ neighbours|trampoline\ voucher\ benefit\ for\ guests|trampoline\ voucher\ benefits\ for\ guests|trampoline\ voucher\ benefit\ for\ visitors|trampoline\ voucher\ benefits\ for\ visitors|trampoline\ voucher\ benefit\ lounge|trampoline\ voucher\ benefits\ lounge|trampoline\ voucher\ benefit\ room|trampoline\ voucher\ benefits\ room|trampoline\ voucher\ benefit\ space|trampoline\ voucher\ benefits\ space|trampoline\ voucher\ benefit\ area|trampoline\ voucher\ benefits\ area|trampoline\ voucher\ benefit\ zone|trampoline\ voucher\ benefits\ zone|trampoline\ voucher\ benefit\ corner|trampoline\ voucher\ benefits\ corner|trampoline\ voucher\ benefit\ hub|trampoline\ voucher\ benefits\ hub|trampoline\ voucher\ benefit\ club|trampoline\ voucher\ benefits\ club|trampoline\ voucher\ benefit\ \$4000|trampoline\ voucher\ benefits\ \$4000|trampoline\ voucher\ benefit\ worth\ \$4000|trampoline\ voucher\ benefits\ worth\ \$4000|trampoline\ voucher\ benefit\ up\ to\ \$4000|trampoline\ voucher\ benefits\ up\ to\ \$4000|trampoline\ voucher\ benefit\ \$725|trampoline\ voucher\ benefits\ \$725|trampoline\ voucher\ benefit\ \$775|trampoline\ voucher\ benefits\ \$775|trampoline\ voucher\ benefit\ every\ fortnight|trampoline\ voucher\ benefits\ every\ fortnight|trampoline\ voucher\ benefit\ fortnightly|trampoline\ voucher\ benefits\ fortnightly|trampoline\ voucher\ benefit\ biweekly|trampoline\ voucher\ benefits\ biweekly|trampoline\ voucher\ benefit\ every\ two\ weeks|trampoline\ voucher\ benefits\ every\ two\ weeks|trampoline\ voucher\ benefit\ every\ two\ months|trampoline\ voucher\ benefits\ every\ two\ months|trampoline\ voucher\ benefit\~|trampoline\ voucher\ benefits\~|trampoline\ voucher\ benefit\*|trampoline\ voucher\ benefits\*)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
