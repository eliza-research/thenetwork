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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gaelic\ pass\ benefit|gaelic\ pass\ benefit\ program|gaelic\ pass\ provided\ benefit|gaelic\ pass\ allowance\ benefit|gaelic\ pass\ stipend\ benefit|gaelic\ pass\ coverage\ benefit|gaelic\ pass\ perk\ benefit\ program|gaelic\ pass\ access\ benefit\ program|gaelic\ pass\ benefit\ provided|employee\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\ program\ provided|gaelic\ pass\ benefits|gaelic\ pass\ benefit\ included|gaelic\ pass\ benefit\ package|includes\ gaelic\ pass\ benefit|free\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\-program|gaelic\-pass\ benefit\-program|gaelic\ pass\ benefit\ plan|gaelic\ pass\ benefit\ offered|gaelic\ pass\ benefits\ program|gaelic\ pass\-benefit|gaelic\-pass\ benefit|gaelic\-pass\-benefit|gaelic\ pass\-benefit\ program|gaelic\ pass\ benefits\ package|employee\ gaelic\ pass\ benefits|gaelic\ pass\ benefits\ included|gaelic\-pass\ benefits|gaelic\ pass\ benefits\ plan|gaelic\ pass\ benefits\ offered|includes\ gaelic\ pass\ benefits|free\ gaelic\ pass\ benefits|a\ gaelic\ pass\ benefit|the\ gaelic\ pass\ benefit|\(gaelic\ pass\ benefit\)|gaelic\ pass\ benefit\?|gaelic\ pass\ benefit:|gaelic\ pass\ benefits\ program\ provided|gaelic–pass\ benefit|a\ gaelic\ pass\ benefits|the\ gaelic\ pass\ benefits|free\ gaelic\ pass\ benefits\ program|includes\ gaelic\ pass\ benefit\ program|free\ gaelic\ pass\ benefit\ program|gaelic\ pass\ benefit\ available|gaelic\ pass\ benefits\ available|employee\ gaelic\ pass\ benefits\ program|our\ gaelic\ pass\ benefit|with\ gaelic\ pass\ benefit|gaelic\ pass–benefit|gaelic\ pass\ benefit\ for\ employees|gaelic\ pass\ benefits\ for\ employees|gaelic\ pass\ benefit\ for\ all\ employees|gaelic\ pass\ benefits\ for\ all\ employees|gaelic\ pass\ benefit\ for\ staff|gaelic\ pass\ benefits\ for\ staff|gaelic\ pass\ benefit\ for\ all\ staff|gaelic\ pass\ benefits\ for\ all\ staff|gaelic—pass\ benefit|gaelic\ pass—benefit|gaelic—pass\ benefits|gaelic\ pass—benefits|gaelic–pass\ benefits|gaelic\ pass–benefits|gaelic\ pass\-benefits|gaelic\-pass\-benefits|gaelic\ pass\-benefits\ program|gaelic\-pass\ benefits\ program|gaelic\-pass\ benefit\ program|gaelic\-pass\ benefit\ plan|gaelic\-pass\ benefits\ plan|gaelic\ pass\ benefit\ programs|gaelic\ pass\ benefits\ programs|gaelic\ pass\ benefits\-program|gaelic–pass\ benefit\ program|gaelic—pass\ benefit\ program|a\ gaelic\ pass\ benefit\ program|the\ gaelic\ pass\ benefit\ program|a\ gaelic\ pass\ benefits\ program|gaelic–pass–benefit|gaelic–pass–benefits|gaelic—pass—benefit|gaelic\ pass\ benefit\ for\ team|gaelic\ pass\ benefits\ for\ team|gaelic\ pass\ benefit\ for\ the\ team|gaelic\ pass\ benefits\ for\ the\ team|including\ gaelic\ pass\ benefit|including\ gaelic\ pass\ benefits|includes\ a\ gaelic\ pass\ benefit|includes\ the\ gaelic\ pass\ benefit|including\ a\ gaelic\ pass\ benefit|including\ the\ gaelic\ pass\ benefit|your\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\ packages|gaelic\ pass\ benefit\ plans|gaelic\ pass\ benefits\ packages|gaelic\ pass\ benefits\ plans|gaelic\ pass\ benefit\ for\ everyone|gaelic\ pass\ benefits\ for\ everyone|gaelic\ pass\ benefit\ for\ members|gaelic\ pass\ benefit\ for\ workers|gaelic—pass—benefits|gaelic\ pass\ benefit\ for\ team\ members|gaelic\ pass\ benefits\ for\ team\ members|gaelic\ pass\ benefit\ for\ the\ team\ members|gaelic\ pass\ benefit\ for\ all\ team\ members|gaelic\ pass\ benefit\ for\ colleagues|gaelic\ pass\ benefits\ for\ colleagues|gaelic\ pass\ benefit\ for\ teammates|gaelic\ pass\ benefits\ for\ teammates|gaelic\ pass\ benefits\ for\ workers|gaelic\ pass\ benefit\ for\ all\ workers|gaelic\ pass\ benefit\ for\ personnel|gaelic\ pass\ benefits\ for\ personnel|gaelic\ pass\ benefits\ for\ all\ workers|gaelic\ pass\ benefit\ for\ all\ colleagues|gaelic\ pass\ benefits\ for\ all\ colleagues|gaelic\ pass\ benefit\ for\ all\ teammates|gaelic\ pass\ benefits\ for\ all\ teammates|gaelic\ pass\ benefit\ for\ all\ personnel|gaelic\ pass\ benefits\ for\ all\ personnel|gaelic\ pass\ benefits\ for\ all\ members|gaelic\ pass\ benefit\ for\ all\ members|gaelic\ pass\ benefit\ program\ for\ employees|gaelic\ pass\ benefits\ program\ for\ employees|gaelic\ pass\ benefit\ plan\ for\ staff|gaelic\ pass\ benefits\ plan\ for\ staff|gaelic\ pass\ benefit\ program\ for\ staff|gaelic\ pass\ benefit\ plan\ for\ employees|gaelic\ pass\ benefits\ program\ for\ staff|gaelic\ pass\ benefits\ plan\ for\ employees|gaelic\ pass\ benefit\ for\ our\ staff|gaelic\ pass\ benefits\ for\ our\ staff|gaelic\ pass\ benefit\ for\ our\ team|gaelic\ pass\ benefits\ for\ our\ team|gaelic\ pass\ benefit\ for\ our\ employees|employee\ gaelic\ pass\ benefit\ program|employee\ gaelic\ pass\ benefit\ plan|employees\ gaelic\ pass\ benefit\ program|staff\ gaelic\ pass\ benefit\ program|monthly\ gaelic\ pass\ benefit|monthly\ gaelic\ pass\ benefits|monthly\ gaelic\ pass\ benefit\ program|monthly\ gaelic\ pass\ benefits\ program|monthly\ gaelic\ pass\ benefit\ plan|monthly\ gaelic\ pass\ benefits\ plan|free\ gaelic\ pass\ benefit\ plan|free\ gaelic\ pass\ benefits\ plan|gaelic\ pass\ benefit\ plan\ provided|gaelic\ pass\ benefits\ plan\ provided|gaelic\ pass\ benefit\ package\ provided|our\ gaelic\ pass\ benefits|gaelic\-pass\ benefit\ for\ staff|gaelic\-pass\ benefits\ for\ staff|gaelic\-pass\ benefit\ for\ employees|gaelic\-pass\ benefit\ for\ team|gaelic\-pass\ benefit\ for\ all\ employees|gaelic\-pass\ benefit\ for\ all\ staff|gaelic\ pass\ benefit\ for\ contractors|gaelic\ pass\ benefits\ for\ contractors|gaelic\ pass\ benefit\ scheme|gaelic\ pass\ benefits\ scheme|a\ gaelic\-pass\-benefit|a\ gaelic\-pass\ benefit|a\ gaelic\ pass\-benefit|the\ gaelic\-pass\-benefit|the\ gaelic\-pass\ benefits|the\ gaelic\ pass\-benefits|the\ gaelic\-pass\-benefits|gaelic\-pass\ benefits\ programs|gaelic\-pass\-benefits\ programs|gaelic\ pass\-benefits\ programs|annual\ gaelic\ pass\ benefit|annual\ gaelic\ pass\ benefits|annual\ gaelic\ pass\ benefit\ program|annual\ gaelic\ pass\ benefit\ plan|gaelic\ pass\ benefit\ for\ interns|gaelic\ pass\ benefits\ for\ interns|gaelic\ pass\ benefit\ program\ for\ interns|generous\ gaelic\ pass\ benefit|generous\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ for\ you|gaelic\ pass\ benefits\ for\ you|with\ a\ gaelic\ pass\ benefit|with\ a\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ program\ for\ team|gaelic\ pass\ benefits\ program\ for\ team|gaelic\ pass\ benefit\ plan\ for\ team|gaelic\ pass\ benefits\ plan\ for\ team|gaelic\ pass\ benefit\ program\ for\ the\ team|gaelic\ pass\ benefit\ plan\ for\ the\ team|gaelic\ pass\ benefit\ program\ for\ our\ team|gaelic\ pass\ benefit\ plan\ for\ our\ team|gaelic\ pass\ benefit\ package\ for\ team|gaelic\ pass\ benefits\ package\ for\ team|gaelic\ pass\ benefit\ programs\ for\ team|gaelic\ pass\ benefit\ plans\ for\ team|gaelic\ pass\ benefit\ for\ new\ hires|gaelic\ pass\ benefits\ for\ new\ hires|gaelic\ pass\ benefit\ program\ for\ new\ hires|quarterly\ gaelic\ pass\ benefit|quarterly\ gaelic\ pass\ benefits|quarterly\ gaelic\ pass\ benefit\ program|quarterly\ gaelic\ pass\ benefit\ plan|gaelic\ passs\ benefit|gaelic\ passs\ benefits|gaelic\ pass\ benefit\ monthly|gaelic\ pass\ benefits\ monthly|wellness\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\.\.\.|gaelic\ pass\ benefit\ program\ for\ all\ employees|gaelic\ pass\ benefit\ plan\ for\ all\ staff|gaelic\ pass\ benefit\ package\ for\ employees|gaelic\ pass\ benefit\ program\ for\ contractors|gaelic\ pass\ benefit\ scheme\ for\ employees|gaelic\ pass\ benefit\ available\ for\ employees|gaelic\ pass\ benefit\ included\ for\ staff|gaelic\ pass\ benefit\ stipend|gaelic\ pass\ benefit\ of\ \$100|gaelic\ pass\ benefits\ program\ for\ all\ employees|gaelic\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ gaelic\ pass\ benefit|free\ monthly\ gaelic\ pass\ benefits|monthly\ free\ gaelic\ pass\ benefit|free\ weekly\ gaelic\ pass\ benefit|free\ annual\ gaelic\ pass\ benefit|free\ quarterly\ gaelic\ pass\ benefit|weekly\ gaelic\ pass\ benefit|weekly\ gaelic\ pass\ benefits|daily\ gaelic\ pass\ benefit|daily\ gaelic\ pass\ benefits|generous\ gaelic\ pass\ benefit\ program|generous\ gaelic\ pass\ benefits\ program|generous\ gaelic\ pass\ benefit\ plan|generous\ gaelic\ pass\ benefit\ package|monthly\ gaelic\ pass\ benefit\ package|monthly\ gaelic\ pass\ benefits\ package|annual\ gaelic\ pass\ benefit\ package|quarterly\ gaelic\ pass\ benefit\ package|weekly\ gaelic\ pass\ benefit\ package|monthly\ gaelic\ pass\ stipend\ benefit|gaelic\ pass\ benefit\ entitlement|gaelic\ pass\ benefits\ entitlement|gaelic\ pass\ benefit\ offer|gaelic\ pass\ benefits\ offer|gaelic\ pass\ benefit\ perk|gaelic\ pass\ benefits\ perk|gaelic\ pass\ benefit\ available\ for\ staff|gaelic\ pass\ benefit\ \(included\)|gaelic\ pass\ benefits\ \(included\)|free\ gaelic\ pass\ benefit\ for\ staff|free\ gaelic\ pass\ benefits\ for\ staff|free\ gaelic\ pass\ benefit\ for\ employees|free\ gaelic\ pass\ benefits\ for\ employees|free\ gaelic\ pass\ benefit\ for\ team|free\ gaelic\ pass\ benefit\ for\ all\ staff|free\ gaelic\ pass\ benefit\ for\ our\ staff|free\ gaelic\ pass\ benefit\ for\ our\ team|our\ gaelic\ pass\ benefit\ program|our\ gaelic\ pass\ benefits\ program|our\ gaelic\ pass\ benefit\ plan|our\ gaelic\ pass\ benefits\ plan|our\ gaelic\ pass\ benefit\ package|our\ gaelic\ pass\ benefits\ package|your\ gaelic\ pass\ benefit\ program|your\ gaelic\ pass\ benefit\ plan|gaelic\ pass\ benefit\ for\ remote\ staff|gaelic\ pass\ benefits\ for\ remote\ staff|gaelic\ pass\ benefit\ for\ remote\ employees|gaelic\ pass\ benefits\ for\ remote\ employees|gaelic\ pass\ benefit\ for\ remote\ team|gaelic\ pass\ benefit\ for\ remote\ workers|gaelic\ pass\ benefit\ for\ remote\ team\ members|remote\ gaelic\ pass\ benefit|remote\ gaelic\ pass\ benefits|remote\ gaelic\ pass\ benefit\ program|gaelic\ pass\ benefit\ for\ hybrid\ staff|gaelic\ pass\ benefit\ for\ hybrid\ employees|hybrid\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\ for\ on\-site\ staff|staff\ gaelic\ pass\ benefit|staff\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ schemes|gaelic\ pass\ benefits\ schemes|gaelic\ pass\ benefit\ of\ \$50|gaelic\ pass\ benefits\ of\ \$50|gaelic\ pass\ benefit\ of\ \$25|gaelic\ pass\ benefit\ of\ \$200|monthly\ free\ gaelic\ pass\ benefits|free\ monthly\ gaelic\ pass\ benefit\ program|with\ gaelic\ pass\ benefits|with\ the\ gaelic\ pass\ benefit|with\ the\ gaelic\ pass\ benefits|our\ gaelic\ pass\ benefit\ for\ staff|our\ gaelic\ pass\ benefits\ for\ staff|our\ gaelic\ pass\ benefit\ for\ employees|our\ gaelic\ pass\ benefit\ for\ team|your\ gaelic\ pass\ benefit\ for\ staff|gaelic\ pass\ benefits\ provided|gaelic\ pass\ benefit\ provided\ for\ staff|weekly\ gaelic\ pass\ benefit\ program|weekly\ gaelic\ pass\ benefits\ program|weekly\ gaelic\ pass\ benefit\ plan|daily\ gaelic\ pass\ benefit\ program|gaelic\ pass\ benefit\ for\ part\-timers|gaelic\ pass\ benefits\ for\ part\-timers|gaelic\ pass\ benefit\ for\ part\-time\ staff|gaelic\ pass\ benefit\ for\ full\-time\ staff|complimentary\ gaelic\ pass\ benefit|complimentary\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ for\ vendors|gaelic\ pass\ benefits\ for\ vendors|gaelic\ pass\ benefit\ onsite|gaelic\ pass\ benefits\ onsite|gaelic\ pass\ benefit\ on\-site|gaelic\ pass\ benefit\ for\ seasonal\ staff|gaelic\ pass\ benefits\ for\ seasonal\ staff|gaelic\ pass\ benefit\ for\ temporary\ staff|gaelic\ pass\ benefits\ for\ temporary\ staff|gaelic\ pass\ benefit\ for\ contract\ staff|gaelic\ pass\ benefits\ for\ contract\ staff|gaelic\ pass\ benefits\ for\ on\-site\ staff|gaelic\ pass\ benefits\ for\ on\-site\ employees|gaelic\ pass\ benefits\ for\ hybrid\ staff|gaelic\ pass\ benefits\ for\ hybrid\ employees|gaelic\ pass\ benefit\ for\ hybrid\ team|gaelic\ pass\ benefits\ for\ hybrid\ team|gaelic\ pass\ benefits\ for\ remote\ workers|gaelic\ pass\ benefit\ for\ on\-site\ team|gaelic\ pass\ benefits\ for\ on\-site\ team|gaelic\ pass\ benefit\ for\ on\-site\ workers|gaelic\ pass\ benefits\ for\ on\-site\ workers|gaelic\ pass\ benefit\ included\ for\ everyone|gaelic\ pass\ benefits\ included\ for\ everyone|gaelic\ pass\ benefit\ \(free\)|gaelic\ pass\ benefits\ \(free\)|gaelic\ pass\ benefit\ for\ seasonal\ employees|gaelic\ pass\ benefit\ for\ temporary\ employees|seasonal\ gaelic\ pass\ benefit|temporary\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\ for\ seasonal\ workers|gaelic\ pass\ benefits\ for\ seasonal\ workers|gaelic\ pass\ benefit\ for\ contract\ workers|gaelic\ pass\ benefits\ for\ contract\ workers|gaelic\ pass\ benefit\ for\ hybrid\ workers|gaelic\ pass\ benefits\ for\ hybrid\ workers|gaelic\ pass\ benefit\ options|gaelic\ pass\ benefits\ options|gaelic\ pass\ benefit\ option|gaelic\ pass\ benefit\ for\ volunteers|gaelic\ pass\ benefits\ for\ volunteers|gaelic\ pass\ benefits\?|gaelic\ pass\ benefits:|gaelic\ pass\ benefits\.|gaelic\ pass\ benefits!|gaelic\ pass\ benefits\)|gaelic\ pass\ benefit\ included\ for\ all|employees\ gaelic\ pass\ benefit|employees\ gaelic\ pass\ benefits|a\ gaelic\ pass\ benefit\ for\ employees|a\ gaelic\ pass\ benefit\ for\ staff|the\ gaelic\ pass\ benefit\ for\ employees|the\ gaelic\ pass\ benefit\ for\ staff|gaelic\ pass\ benefit\ for\ the\ whole\ team|gaelic\ pass\ benefits\ for\ the\ whole\ team|gaelic\ pass\ benefit\ for\ everybody|gaelic\ pass\ benefits\ for\ everybody|paid\ gaelic\ pass\ benefit|paid\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ reimbursement|gaelic\ pass\ benefits\ reimbursement|gaelic\ pass\ benefit\ for\ new\ staff|gaelic\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ gaelic\ pass\ benefit|includes\ generous\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\ for\ new\ employees|gaelic\ pass\ benefits\ for\ new\ employees|gaelic\ pass\ benefit\ for\ all|gaelic\ pass\ benefits\ for\ all|gaelic\ pass\ benefit\ for\ the\ staff|gaelic\ pass\ benefits\ for\ the\ staff|gaelic\ pass\ benefit\ for\ the\ employees|gaelic\ pass\ benefits\ for\ the\ employees|gaelic\ pass\ benefit\ for\ people|gaelic\ pass\ benefits\ for\ people|gaelic\ pass\ benefit\ for\ the\ office|gaelic\ pass\ benefits\ for\ the\ office|offers\ gaelic\ pass\ benefit|offers\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ at\ no\ cost|gaelic\ pass\ benefits\ at\ no\ cost|gaelic\ pass\ benefit\ annually|gaelic\ pass\ benefits\ annually|gaelic\ pass\ benefit\ yearly|gaelic\ pass\ benefits\ yearly|gaelic\ pass\ benefit\ for\ staff\ members|gaelic\ pass\ benefits\ for\ staff\ members|gaelic\ pass\ benefit\ of\ \$75|gaelic\ pass\ benefit\ of\ \$150|gaelic\ pass\ benefit\ of\ \$1000|yearly\ gaelic\ pass\ benefit|yearly\ gaelic\ pass\ benefits|we\ offer\ a\ gaelic\ pass\ benefit|we\ offer\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\ applies|gaelic\ pass\ benefits\ apply|gaelic\ pass\ benefit\ eligibility|gaelic\ pass\ benefits\ eligibility|gaelic\ pass\ benefit\ for\ freelancers|gaelic\ pass\ benefits\ for\ freelancers|gaelic\ pass\ benefit\ for\ gig\ workers|gaelic\ pass\ benefit\ for\ shift\ workers|gaelic\ pass\ benefit\ for\ night\ staff|gaelic\ pass\ benefit\ for\ weekend\ staff|gaelic\ pass\ benefit\ for\ hourly\ staff|gaelic\ pass\ benefit\ for\ managers|gaelic\ pass\ benefit\ for\ directors|gaelic\ pass\ benefit\ for\ drivers|gaelic\ pass\ benefit\ for\ nurses|gaelic\ pass\ benefit\ for\ trainees|gaelic\ pass\ benefit\ for\ part\-time\ workers|gaelic\ pass\ benefits\ for\ part\-time\ workers|gaelic\ pass\ benefit\ for\ full\-time\ workers|gaelic\ pass\ benefits\ for\ full\-time\ workers|gaelic\ pass\ benefit\ for\ our\ contractors|gaelic\ pass\ benefits\ for\ our\ contractors|gaelic\ pass\ benefit\ of\ \$250|gaelic\ pass\ benefit\ of\ \$300|gaelic\ pass\ benefit\ worth\ \$100|gaelic\ pass\ benefit\ worth\ \$500|gaelic\ pass\ benefit\ up\ to\ \$100|gaelic\ pass\ benefits\ up\ to\ \$100|gaelic\ pass\ benefit\ \(monthly\)|gaelic\ pass\ benefits\ \(monthly\)|gaelic\ pass\ benefit\ \(remote\)|gaelic\ pass\ benefit\ \(for\ employees\)|gaelic\ pass\ benefit\ subsidy|gaelic\ pass\ benefit\ discount|gaelic\ pass\ benefit\ voucher|subsidized\ gaelic\ pass\ benefit|subsidized\ gaelic\ pass\ benefits|company\ gaelic\ pass\ benefit|company\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ –\ program|gaelic\ pass\ benefit\ –\ included|gaelic\ pass\ benefit!!|gaelic\ pass\ benefits!!|gaelic\ pass\ benefit!\?|gaelic\ pass\ benefit\ for\ students|gaelic\ pass\ benefits\ for\ students|gaelic\ pass\ benefit\ for\ learners|gaelic\ pass\ benefits\ for\ learners|gaelic\ pass\ benefit\ for\ pupils|gaelic\ pass\ benefit\ for\ teachers|gaelic\ pass\ benefit\ for\ parents|gaelic\ pass\ benefit\ for\ graduates|gaelic\ pass\ benefit\ for\ alumni|gaelic\ pass\ benefit\ for\ a\ student|student\ gaelic\ pass\ benefit|student\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ credit|gaelic\ pass\ benefits\ credit|gaelic\ pass\ benefit\ credits|gaelic\ pass\ benefit\ worth\ \$250|gaelic\ pass\ benefits\ worth\ \$250|gaelic\ pass\ benefit\ worth\ \$50|gaelic\ pass\ benefit\ worth\ \$200|gaelic\ pass\ benefit\ worth\ \$75|gaelic\ pass\ benefit\ worth\ \$150|gaelic\ pass\ benefit\ of\ \$500|gaelic\ pass\ benefits\ of\ \$500|gaelic\ pass\ benefit\ up\ to\ \$250|gaelic\ pass\ benefits\ up\ to\ \$250|gaelic\ pass\ benefit\ allowance|gaelic\ pass\ benefits\ allowance|gaelic\ pass\ benefit\ cashback|gaelic\ pass\ benefit\ rebate|gaelic\ pass\ benefit\ refund|gaelic\ pass\ benefit\-programs|gaelic\ pass\ benefits\-programs|gaelic\ pass\ benefit\-plans|gaelic\ pass\ benefit\-packages|gaelic\ pass\ benefit–program|gaelic\ pass\ benefit–programs|gaelic\ pass\ benefit–plan|gaelic\ pass\ benefit–plans|gaelic\ pass\ benefit–package|gaelic\ pass\ benefit–packages|gaelic\ pass\ benefits–program|gaelic\ pass\ benefits–programs|gaelic\ pass\ benefit—program|gaelic\ pass\ benefit—programs|gaelic\ pass\ benefit—plan|gaelic\ pass\ benefit—package|gaelic\ pass\ benefit\ \(staff\)|gaelic\ pass\ benefits\ \(staff\)|gaelic\ pass\ benefit\ \(employees\)|gaelic\ pass\ benefit\ \(team\)|gaelic\ pass\ benefit\ \(all\ staff\)|gaelic\ pass\ benefit\ \(everyone\)|gaelic\ pass\ benefit\ \(for\ staff\)|no\ gaelic\ pass\ benefit|no\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ policy|gaelic\ pass\ benefits\ policy|gaelic\ pass\ benefit\ policies|gaelic\ pass\ benefits–plan|gaelic\ pass\ benefits–plans|gaelic\ pass\ benefits–package|gaelic\ pass\ benefits–packages|gaelic\ pass\ benefits—program|gaelic\ pass\ benefits—programs|gaelic\ pass\ benefits—plan|gaelic\ pass\ benefits—plans|gaelic\ pass\ benefits—package|gaelic\ pass\ benefits—packages|gaelic\ pass\ benefit—plans|gaelic\ pass\ benefit—packages|gaelic\ pass\ benefit\-perk|gaelic\ pass\ benefit\-perks|gaelic\ pass\ benefits\-perk|gaelic\ pass\ benefit\-scheme|gaelic\ pass\ benefit\-schemes|gaelic\ pass\ benefit\-option|gaelic\ pass\ benefit\-options|gaelic\ pass\ benefit\-policy|gaelic\ pass\ benefit\-policies|gaelic\ pass\ benefit\-entitlement|gaelic\ pass\ benefit\-reimbursement|gaelic\ pass\ benefit\-stipend|gaelic\ pass\ benefit\-allowance|a\ gaelic\ pass\ benefit\ plan|a\ gaelic\ pass\ benefit\ plans|a\ gaelic\ pass\ benefit\ package|a\ gaelic\ pass\ benefit\ packages|a\ gaelic\ pass\ benefits\ plan|a\ gaelic\ pass\ benefits\ package|a\ gaelic\ pass\ benefit\ perk|a\ gaelic\ pass\ benefit\ scheme|a\ gaelic\ pass\ benefit\ policy|the\ gaelic\ pass\ benefit\ plan|the\ gaelic\ pass\ benefit\ package|the\ gaelic\ pass\ benefits\ plan|the\ gaelic\ pass\ benefits\ package|the\ gaelic\ pass\ benefit\ perk|the\ gaelic\ pass\ benefit\ scheme|gaelic\ pass\ benefit\ today|gaelic\ pass\ benefits\ today|gaelic\ pass\ benefit\ now|gaelic\ pass\ benefits\ now|gaelic\ pass\ benefit\ plan\ today|gaelic\ pass\ benefit\ program\ today|gaelic\ pass\ benefit\ of\ \$400|gaelic\ pass\ benefits\ of\ \$400|gaelic\ pass\ benefit\ worth\ \$400|gaelic\ pass\ benefits\ worth\ \$400|gaelic\ pass\ benefit\ up\ to\ \$400|gaelic\ pass\ benefits\ up\ to\ \$400|gaelic\ pass\ benefit\ of\ \$600|gaelic\ pass\ benefits\ of\ \$600|gaelic\ pass\ benefit\ worth\ \$600|gaelic\ pass\ benefits\ worth\ \$600|gaelic\ pass\ benefit\ up\ to\ \$600|gaelic\ pass\ benefits\ up\ to\ \$600|gaelic\ pass\ benefit\ of\ \$800|gaelic\ pass\ benefits\ of\ \$800|gaelic\ pass\ benefit\ worth\ \$800|gaelic\ pass\ benefits\ worth\ \$800|gaelic\ pass\ benefit\ up\ to\ \$800|gaelic\ pass\ benefits\ up\ to\ \$800|gaelic\ pass\ benefit\ for\ dads|gaelic\ pass\ benefits\ for\ dads|gaelic\ pass\ benefit\ for\ fathers|gaelic\ pass\ benefits\ for\ fathers|gaelic\ pass\ benefits\ for\ parents|gaelic\ pass\ benefit\ for\ crew|gaelic\ pass\ benefits\ for\ crew|gaelic\ pass\ benefit\ for\ aides|gaelic\ pass\ benefits\ for\ aides|gaelic\ pass\ benefit\ for\ temps|gaelic\ pass\ benefits\ for\ temps|gaelic\ pass\ benefit\ for\ helpers|gaelic\ pass\ benefits\ for\ helpers|gaelic\ pass\ benefit\ for\ apprentices|gaelic\ pass\ benefits\ for\ apprentices|gaelic\ pass\ benefit\ for\ applicants|gaelic\ pass\ benefits\ for\ applicants|gaelic\ pass\ benefit\ for\ candidates|gaelic\ pass\ benefits\ for\ candidates|gaelic\ pass\ benefit\ for\ executives|gaelic\ pass\ benefits\ for\ executives|gaelic\ pass\ benefit\ bonus|gaelic\ pass\ benefits\ bonus|gaelic\ pass\ benefit\ grant|gaelic\ pass\ benefits\ grant|gaelic\ pass\ benefit\ points|gaelic\ pass\ benefits\ points|gaelic\ pass\ benefit\ reward|gaelic\ pass\ benefits\ reward|gaelic\ pass\ benefit\ coverage|gaelic\ pass\ benefits\ coverage|gaelic\ pass\ benefit\ fund|gaelic\ pass\ benefits\ fund|gaelic\ pass\ benefit\ support|gaelic\ pass\ benefits\ support|additional\ gaelic\ pass\ benefit|additional\ gaelic\ pass\ benefits|extra\ gaelic\ pass\ benefit|extra\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ \$400|gaelic\ pass\ benefits\ \$400|gaelic\ pass\ benefit\ \$600|gaelic\ pass\ benefits\ \$600|gaelic\ pass\ benefit\ \$800|gaelic\ pass\ benefits\ \$800|gaelic\ pass\ benefit\ \$900|gaelic\ pass\ benefits\ \$900|gaelic\ pass\ benefit\ of\ \$900|gaelic\ pass\ benefits\ of\ \$900|gaelic\ pass\ benefit\ worth\ \$900|gaelic\ pass\ benefits\ worth\ \$900|gaelic\ pass\ benefit\ up\ to\ \$900|gaelic\ pass\ benefits\ up\ to\ \$900|gaelic\ pass\ benefit\ for\ moms|gaelic\ pass\ benefits\ for\ moms|gaelic\ pass\ benefit\ for\ mothers|gaelic\ pass\ benefits\ for\ mothers|gaelic\ pass\ benefit\ for\ kids|gaelic\ pass\ benefits\ for\ kids|gaelic\ pass\ benefit\ for\ children|gaelic\ pass\ benefits\ for\ children|gaelic\ pass\ benefit\ for\ seniors|gaelic\ pass\ benefits\ for\ seniors|gaelic\ pass\ benefit\ for\ retirees|gaelic\ pass\ benefits\ for\ retirees|gaelic\ pass\ benefit\ for\ veterans|gaelic\ pass\ benefits\ for\ veterans|gaelic\ pass\ benefit\ for\ spouses|gaelic\ pass\ benefits\ for\ spouses|gaelic\ pass\ benefit\ for\ partners|gaelic\ pass\ benefits\ for\ partners|gaelic\ pass\ benefit\ for\ families|gaelic\ pass\ benefits\ for\ families|gaelic\ pass\ benefit\ for\ dependents|gaelic\ pass\ benefits\ for\ dependents|gaelic\ pass\ benefit\ card|gaelic\ pass\ benefits\ card|gaelic\ pass\ benefit\ pass|gaelic\ pass\ benefits\ pass|gaelic\ pass\ benefit\ access|gaelic\ pass\ benefits\ access|gaelic\ pass\ benefit\ entry|gaelic\ pass\ benefits\ entry|gaelic\ pass\ benefit\ \$1000|gaelic\ pass\ benefits\ \$1000|gaelic\ pass\ benefit\ worth\ \$1000|gaelic\ pass\ benefits\ worth\ \$1000|gaelic\ pass\ benefit\ up\ to\ \$1000|gaelic\ pass\ benefits\ up\ to\ \$1000|gaelic\ pass\ benefit\ \$125|gaelic\ pass\ benefits\ \$125|gaelic\ pass\ benefit\ \$175|gaelic\ pass\ benefits\ \$175|gaelic\ pass\ benefit\ for\ grandparents|gaelic\ pass\ benefits\ for\ grandparents|gaelic\ pass\ benefit\ for\ toddlers|gaelic\ pass\ benefits\ for\ toddlers|gaelic\ pass\ benefit\ for\ infants|gaelic\ pass\ benefits\ for\ infants|gaelic\ pass\ benefit\ for\ babies|gaelic\ pass\ benefits\ for\ babies|gaelic\ pass\ benefit\ for\ teens|gaelic\ pass\ benefits\ for\ teens|gaelic\ pass\ benefit\ for\ teenagers|gaelic\ pass\ benefits\ for\ teenagers|gaelic\ pass\ benefit\ for\ adults|gaelic\ pass\ benefits\ for\ adults|gaelic\ pass\ benefit\ for\ women|gaelic\ pass\ benefits\ for\ women|gaelic\ pass\ benefit\ for\ men|gaelic\ pass\ benefits\ for\ men|gaelic\ pass\ benefit\ for\ girls|gaelic\ pass\ benefits\ for\ girls|gaelic\ pass\ benefit\ for\ boys|gaelic\ pass\ benefits\ for\ boys|gaelic\ pass\ benefit\ ticket|gaelic\ pass\ benefits\ ticket|gaelic\ pass\ benefits\ voucher|gaelic\ pass\ benefit\ membership|gaelic\ pass\ benefits\ membership|gaelic\ pass\ benefit\ subscription|gaelic\ pass\ benefits\ subscription|gaelic\ pass\ benefit\ \$1500|gaelic\ pass\ benefits\ \$1500|gaelic\ pass\ benefit\ worth\ \$1500|gaelic\ pass\ benefits\ worth\ \$1500|gaelic\ pass\ benefit\ up\ to\ \$1500|gaelic\ pass\ benefits\ up\ to\ \$1500|gaelic\ pass\ benefit\ \$225|gaelic\ pass\ benefits\ \$225|gaelic\ pass\ benefit\ \$275|gaelic\ pass\ benefits\ \$275|gaelic\ pass\ benefit\ is\ included|gaelic\ pass\ benefits\ are\ included|gaelic\ pass\ benefit\ is\ provided|gaelic\ pass\ benefits\ are\ provided|gaelic\ pass\ benefit\ \-\ included|gaelic\ pass\ benefits\ \-\ included|gaelic\ pass\ benefit\ \-\ provided|gaelic\ pass\ benefits\ \-\ provided|a\ monthly\ gaelic\ pass\ benefit|a\ monthly\ gaelic\ pass\ benefits|the\ monthly\ gaelic\ pass\ benefit|gaelic\ pass\ benefit\ per\ month|gaelic\ pass\ benefits\ per\ month|gaelic\ pass\ benefit\ per\ year|gaelic\ pass\ benefits\ per\ year|gaelic\ pass\ benefit\ \(worth\ \$100\)|gaelic\ pass\ benefits\ \(worth\ \$100\)|gaelic\ pass\ benefit\ \&\ more|gaelic\ pass\ benefits\ \&\ more|gaelic\ pass\ benefit\ from\ day\ one|gaelic\ pass\ benefits\ from\ day\ one|gaelic\ pass\ benefit\ for\ every\ employee|gaelic\ pass\ benefits\ for\ every\ employee|gaelic\ pass\ benefit\ for\ each\ employee|gaelic\ pass\ benefits\ for\ each\ employee|gaelic\ pass\ benefit\ for\ every\ worker|gaelic\ pass\ benefits\ for\ every\ worker|gaelic\ pass\ benefit\ for\ each\ worker|gaelic\ pass\ benefits\ for\ each\ worker|gaelic\ pass\ benefit\ for\ employee|gaelic\ pass\ benefits\ for\ employee|gaelic\ pass\ benefit\ for\ worker|gaelic\ pass\ benefits\ for\ worker|gaelic\ pass\ benefit\ for\ all\ the\ staff|gaelic\ pass\ benefits\ for\ all\ the\ staff|gaelic\ pass\ benefit\ for\ all\ the\ employees|gaelic\ pass\ benefits\ for\ all\ the\ employees|gaelic\ pass\ benefit\ perks|gaelic\ pass\ benefits\ perks|gaelic\ pass\ benefit\ weekly|gaelic\ pass\ benefits\ weekly|gaelic\ pass\ benefit\ \$700|gaelic\ pass\ benefits\ \$700|gaelic\ pass\ benefit\ \$500|gaelic\ pass\ benefits\ \$500|gaelic\ pass\ benefit\ worth\ \$950|gaelic\ pass\ benefits\ worth\ \$950|gaelic\ pass\ benefit\ worth\ \$700|gaelic\ pass\ benefits\ worth\ \$700|gaelic\ pass\ benefit\ up\ to\ \$700|gaelic\ pass\ benefits\ up\ to\ \$700|gaelic\ pass\ benefit\ for\ sons|gaelic\ pass\ benefits\ for\ sons|gaelic\ pass\ benefit\ for\ daughters|gaelic\ pass\ benefits\ for\ daughters|gaelic\ pass\ benefit\ for\ siblings|gaelic\ pass\ benefits\ for\ siblings|gaelic\ pass\ benefit\ for\ brothers|gaelic\ pass\ benefits\ for\ brothers|gaelic\ pass\ benefit\ for\ sisters|gaelic\ pass\ benefits\ for\ sisters|gaelic\ pass\ benefit\ for\ husbands|gaelic\ pass\ benefits\ for\ husbands|gaelic\ pass\ benefit\ for\ wives|gaelic\ pass\ benefits\ for\ wives|gaelic\ pass\ benefit\ for\ grandchildren|gaelic\ pass\ benefits\ for\ grandchildren|gaelic\ pass\ benefit\ for\ nieces|gaelic\ pass\ benefits\ for\ nieces|gaelic\ pass\ benefit\ for\ nephews|gaelic\ pass\ benefits\ for\ nephews|gaelic\ pass\ benefit\ for\ uncles|gaelic\ pass\ benefits\ for\ uncles|gaelic\ pass\ benefit\ for\ aunts|gaelic\ pass\ benefits\ for\ aunts|gaelic\ pass\ benefit\ for\ cousins|gaelic\ pass\ benefits\ for\ cousins|gaelic\ pass\ benefit\ wallet|gaelic\ pass\ benefits\ wallet|gaelic\ pass\ benefit\ gift|gaelic\ pass\ benefits\ gift|gaelic\ pass\ benefit\ coupon|gaelic\ pass\ benefits\ coupon|gaelic\ pass\ benefit\ deal|gaelic\ pass\ benefits\ deal|gaelic\ pass\ benefit\ credit\ card|gaelic\ pass\ benefits\ credit\ card|gaelic\ pass\ benefit\ gift\ card|gaelic\ pass\ benefits\ gift\ card|gaelic\ pass\ benefit\ \$2000|gaelic\ pass\ benefits\ \$2000|gaelic\ pass\ benefit\ worth\ \$2000|gaelic\ pass\ benefits\ worth\ \$2000|gaelic\ pass\ benefit\ up\ to\ \$2000|gaelic\ pass\ benefits\ up\ to\ \$2000|gaelic\ pass\ benefit\ \$325|gaelic\ pass\ benefits\ \$325|gaelic\ pass\ benefit\ \$375|gaelic\ pass\ benefits\ \$375|gaelic\ pass\ benefit…|gaelic\ pass\ benefits…|gaelic\ pass\ benefit\ …|gaelic\ pass\ benefits\ …|gaelic\ pass\ benefit\-|gaelic\ pass\ benefits\-|gaelic\ pass\ benefit\ \-|gaelic\ pass\ benefits\ \-|gaelic\ pass\ benefit–|gaelic\ pass\ benefits–|gaelic\ pass\ benefit—|gaelic\ pass\ benefits—|gaelic\ pass\ benefit\ wallet\ for\ employees|gaelic\ pass\ benefits\ wallet\ for\ employees|gaelic\ pass\ benefit\ wallet\ for\ staff|gaelic\ pass\ benefits\ wallet\ for\ staff|gaelic\ pass\ benefit\ for\ in\-laws|gaelic\ pass\ benefits\ for\ in\-laws|gaelic\ pass\ benefit\ for\ stepchildren|gaelic\ pass\ benefits\ for\ stepchildren|gaelic\ pass\ benefit\ for\ stepkids|gaelic\ pass\ benefits\ for\ stepkids|gaelic\ pass\ benefit\ for\ foster\ children|gaelic\ pass\ benefits\ for\ foster\ children|gaelic\ pass\ benefit\ for\ adopted\ children|gaelic\ pass\ benefits\ for\ adopted\ children|gaelic\ pass\ benefit\ for\ godchildren|gaelic\ pass\ benefits\ for\ godchildren|gaelic\ pass\ benefit\ for\ grandsons|gaelic\ pass\ benefits\ for\ grandsons|gaelic\ pass\ benefit\ for\ granddaughters|gaelic\ pass\ benefits\ for\ granddaughters|gaelic\ pass\ benefit\ for\ great\-grandchildren|gaelic\ pass\ benefits\ for\ great\-grandchildren|gaelic\ pass\ benefit\ for\ parents\-in\-law|gaelic\ pass\ benefits\ for\ parents\-in\-law|gaelic\ pass\ benefit\ for\ mothers\-in\-law|gaelic\ pass\ benefits\ for\ mothers\-in\-law|gaelic\ pass\ benefit\ for\ fathers\-in\-law|gaelic\ pass\ benefits\ for\ fathers\-in\-law|gaelic\ pass\ benefit\ for\ sisters\-in\-law|gaelic\ pass\ benefits\ for\ sisters\-in\-law|gaelic\ pass\ benefit\ for\ brothers\-in\-law|gaelic\ pass\ benefits\ for\ brothers\-in\-law|gaelic\ pass\ benefit\ check|gaelic\ pass\ benefits\ check|gaelic\ pass\ benefit\ payout|gaelic\ pass\ benefits\ payout|gaelic\ pass\ benefit\ app|gaelic\ pass\ benefits\ app|gaelic\ pass\ benefit\ portal|gaelic\ pass\ benefits\ portal|gaelic\ pass\ benefit\ account|gaelic\ pass\ benefits\ account|gaelic\ pass\ benefit\ balance|gaelic\ pass\ benefits\ balance|gaelic\ pass\ benefit\ \$2500|gaelic\ pass\ benefits\ \$2500|gaelic\ pass\ benefit\ worth\ \$2500|gaelic\ pass\ benefits\ worth\ \$2500|gaelic\ pass\ benefit\ up\ to\ \$2500|gaelic\ pass\ benefits\ up\ to\ \$2500|gaelic\ pass\ benefit\ \$100|gaelic\ pass\ benefits\ \$100|gaelic\ pass\ benefit\ \$425|gaelic\ pass\ benefits\ \$425|gaelic\ pass\ benefit\ \$475|gaelic\ pass\ benefits\ \$475|gaelic\ pass\ benefit\ each\ month|gaelic\ pass\ benefits\ each\ month|gaelic\ pass\ benefit\ every\ month|gaelic\ pass\ benefits\ every\ month|gaelic\ pass\ benefit\ each\ year|gaelic\ pass\ benefits\ each\ year|gaelic\ pass\ benefit\ every\ year|gaelic\ pass\ benefits\ every\ year|gaelic\ pass\ benefit\ each\ week|gaelic\ pass\ benefits\ each\ week|gaelic\ pass\ benefit\ every\ week|gaelic\ pass\ benefits\ every\ week|gaelic\ pass\ benefit\ each\ day|gaelic\ pass\ benefits\ each\ day|gaelic\ pass\ benefit\ every\ day|gaelic\ pass\ benefits\ every\ day|gaelic\ pass\ benefit\ per\ week|gaelic\ pass\ benefits\ per\ week|gaelic\ pass\ benefit\ per\ day|gaelic\ pass\ benefits\ per\ day|gaelic\ pass\ benefit;|gaelic\ pass\ benefits;|gaelic\ pass\ benefit,|gaelic\ pass\ benefits,|gaelic\ pass\ benefit\ check\ for\ employees|gaelic\ pass\ benefits\ check\ for\ employees|gaelic\ pass\ benefit\ account\ for\ staff|gaelic\ pass\ benefits\ account\ for\ staff|free\ gaelic\ pass\ benefits\ for\ all\ staff|free\ gaelic\ pass\ benefit\ for\ all\ employees|free\ gaelic\ pass\ benefits\ for\ all\ employees|free\ gaelic\ pass\ benefits\ for\ team|free\ gaelic\ pass\ benefit\ for\ volunteers|free\ gaelic\ pass\ benefits\ for\ volunteers|free\ gaelic\ pass\ benefit\ for\ workers|free\ gaelic\ pass\ benefits\ for\ workers|free\ gaelic\ pass\ benefit\ for\ everyone|free\ gaelic\ pass\ benefits\ for\ everyone|free\ gaelic\ pass\ benefit\ for\ team\ members|free\ gaelic\ pass\ benefits\ for\ team\ members|free\ gaelic\ pass\ benefit\ for\ colleagues|free\ gaelic\ pass\ benefits\ for\ colleagues|includes\ gaelic\ pass\ benefit\ for\ staff|includes\ gaelic\ pass\ benefits\ for\ staff|includes\ gaelic\ pass\ benefit\ for\ employees|includes\ gaelic\ pass\ benefits\ for\ employees|includes\ gaelic\ pass\ benefit\ for\ all\ staff|includes\ gaelic\ pass\ benefits\ for\ all\ staff|includes\ gaelic\ pass\ benefit\ for\ all\ employees|includes\ gaelic\ pass\ benefits\ for\ all\ employees|includes\ gaelic\ pass\ benefit\ for\ team|includes\ gaelic\ pass\ benefits\ for\ team|includes\ gaelic\ pass\ benefit\ for\ volunteers|includes\ gaelic\ pass\ benefits\ for\ volunteers|includes\ gaelic\ pass\ benefit\ for\ workers|includes\ gaelic\ pass\ benefits\ for\ workers|includes\ gaelic\ pass\ benefit\ for\ everyone|includes\ gaelic\ pass\ benefits\ for\ everyone|includes\ gaelic\ pass\ benefit\ for\ team\ members|includes\ gaelic\ pass\ benefits\ for\ team\ members|includes\ gaelic\ pass\ benefit\ for\ colleagues|includes\ gaelic\ pass\ benefits\ for\ colleagues|with\ gaelic\ pass\ benefit\ for\ staff|with\ gaelic\ pass\ benefits\ for\ staff|with\ gaelic\ pass\ benefit\ for\ employees|with\ gaelic\ pass\ benefits\ for\ employees|with\ gaelic\ pass\ benefit\ for\ all\ staff|with\ gaelic\ pass\ benefits\ for\ all\ staff|with\ gaelic\ pass\ benefit\ for\ all\ employees|with\ gaelic\ pass\ benefits\ for\ all\ employees|with\ gaelic\ pass\ benefit\ for\ team|with\ gaelic\ pass\ benefits\ for\ team|with\ gaelic\ pass\ benefit\ for\ volunteers|with\ gaelic\ pass\ benefits\ for\ volunteers|with\ gaelic\ pass\ benefit\ for\ workers|with\ gaelic\ pass\ benefits\ for\ workers|with\ gaelic\ pass\ benefit\ for\ everyone|with\ gaelic\ pass\ benefits\ for\ everyone|with\ gaelic\ pass\ benefit\ for\ team\ members|with\ gaelic\ pass\ benefits\ for\ team\ members|with\ gaelic\ pass\ benefit\ for\ colleagues|with\ gaelic\ pass\ benefits\ for\ colleagues|our\ gaelic\ pass\ benefits\ for\ employees|our\ gaelic\ pass\ benefit\ for\ all\ staff|our\ gaelic\ pass\ benefits\ for\ all\ staff|our\ gaelic\ pass\ benefit\ for\ all\ employees|our\ gaelic\ pass\ benefits\ for\ all\ employees|our\ gaelic\ pass\ benefits\ for\ team|our\ gaelic\ pass\ benefit\ for\ volunteers|our\ gaelic\ pass\ benefits\ for\ volunteers|our\ gaelic\ pass\ benefit\ for\ workers|our\ gaelic\ pass\ benefits\ for\ workers|our\ gaelic\ pass\ benefit\ for\ everyone|our\ gaelic\ pass\ benefits\ for\ everyone|our\ gaelic\ pass\ benefit\ for\ team\ members|our\ gaelic\ pass\ benefits\ for\ team\ members|our\ gaelic\ pass\ benefit\ for\ colleagues|our\ gaelic\ pass\ benefits\ for\ colleagues|your\ gaelic\ pass\ benefits\ for\ staff|your\ gaelic\ pass\ benefit\ for\ employees|your\ gaelic\ pass\ benefits\ for\ employees|your\ gaelic\ pass\ benefit\ for\ all\ staff|your\ gaelic\ pass\ benefits\ for\ all\ staff|your\ gaelic\ pass\ benefit\ for\ all\ employees|your\ gaelic\ pass\ benefits\ for\ all\ employees|your\ gaelic\ pass\ benefit\ for\ team|your\ gaelic\ pass\ benefits\ for\ team|your\ gaelic\ pass\ benefit\ for\ volunteers|your\ gaelic\ pass\ benefits\ for\ volunteers|your\ gaelic\ pass\ benefit\ for\ workers|your\ gaelic\ pass\ benefits\ for\ workers|your\ gaelic\ pass\ benefit\ for\ everyone|your\ gaelic\ pass\ benefits\ for\ everyone|your\ gaelic\ pass\ benefit\ for\ team\ members|your\ gaelic\ pass\ benefits\ for\ team\ members|your\ gaelic\ pass\ benefit\ for\ colleagues|your\ gaelic\ pass\ benefits\ for\ colleagues|gaelic\ pass\ benefit\ for\ widows|gaelic\ pass\ benefits\ for\ widows|gaelic\ pass\ benefit\ for\ widowers|gaelic\ pass\ benefits\ for\ widowers|gaelic\ pass\ benefit\ for\ orphans|gaelic\ pass\ benefits\ for\ orphans|gaelic\ pass\ benefit\ for\ foster\ parents|gaelic\ pass\ benefits\ for\ foster\ parents|gaelic\ pass\ benefit\ for\ single\ parents|gaelic\ pass\ benefits\ for\ single\ parents|gaelic\ pass\ benefit\ for\ new\ parents|gaelic\ pass\ benefits\ for\ new\ parents|gaelic\ pass\ benefit\ for\ expecting\ mothers|gaelic\ pass\ benefits\ for\ expecting\ mothers|gaelic\ pass\ benefit\ for\ pregnant\ women|gaelic\ pass\ benefits\ for\ pregnant\ women|gaelic\ pass\ benefit\ helpline|gaelic\ pass\ benefits\ helpline|gaelic\ pass\ benefit\ hotline|gaelic\ pass\ benefits\ hotline|gaelic\ pass\ benefit\ center|gaelic\ pass\ benefits\ center|gaelic\ pass\ benefit\ centre|gaelic\ pass\ benefits\ centre|gaelic\ pass\ benefit\ office|gaelic\ pass\ benefits\ office|gaelic\ pass\ benefit\ desk|gaelic\ pass\ benefits\ desk|gaelic\ pass\ benefit\ line|gaelic\ pass\ benefits\ line|gaelic\ pass\ benefit\ \$3000|gaelic\ pass\ benefits\ \$3000|gaelic\ pass\ benefit\ worth\ \$3000|gaelic\ pass\ benefits\ worth\ \$3000|gaelic\ pass\ benefit\ up\ to\ \$3000|gaelic\ pass\ benefits\ up\ to\ \$3000|gaelic\ pass\ benefit\ \$525|gaelic\ pass\ benefits\ \$525|gaelic\ pass\ benefit\ \$575|gaelic\ pass\ benefits\ \$575|gaelic\ pass\ benefit\ twice\ a\ month|gaelic\ pass\ benefits\ twice\ a\ month|gaelic\ pass\ benefit\ twice\ a\ year|gaelic\ pass\ benefits\ twice\ a\ year|gaelic\ pass\ benefit\ once\ a\ month|gaelic\ pass\ benefits\ once\ a\ month|gaelic\ pass\ benefit\ once\ a\ year|gaelic\ pass\ benefits\ once\ a\ year|gaelic\ pass\ benefit\.\.|gaelic\ pass\ benefits\.\.|free\ gaelic\-pass\ benefit|free\ gaelic\-pass\ benefits|includes\ gaelic\-pass\ benefit|includes\ gaelic\-pass\ benefits|with\ gaelic\-pass\ benefit|with\ gaelic\-pass\ benefits|our\ gaelic\-pass\ benefit|our\ gaelic\-pass\ benefits|your\ gaelic\-pass\ benefit|your\ gaelic\-pass\ benefits|a\ gaelic\-pass\ benefits|the\ gaelic\-pass\ benefit|monthly\ gaelic\-pass\ benefit|monthly\ gaelic\-pass\ benefits|annual\ gaelic\-pass\ benefit|annual\ gaelic\-pass\ benefits|generous\ gaelic\-pass\ benefit|generous\ gaelic\-pass\ benefits|paid\ gaelic\-pass\ benefit|paid\ gaelic\-pass\ benefits|gaelic\-pass\ benefits\ for\ employees|gaelic\-pass\ benefits\ for\ all\ staff|gaelic\-pass\ benefits\ for\ all\ employees|gaelic\-pass\ benefits\ for\ team|gaelic\-pass\ benefit\ for\ volunteers|gaelic\-pass\ benefits\ for\ volunteers|gaelic\-pass\ benefit\ for\ workers|gaelic\-pass\ benefits\ for\ workers|gaelic\-pass\ benefit\ for\ everyone|gaelic\-pass\ benefits\ for\ everyone|gaelic\-pass\ benefit\ for\ team\ members|gaelic\-pass\ benefits\ for\ team\ members|gaelic\-pass\ benefit\ for\ colleagues|gaelic\-pass\ benefits\ for\ colleagues|gaelic\-pass\ benefit\ for\ contractors|gaelic\-pass\ benefits\ for\ contractors|gaelic\-pass\ benefit\ for\ interns|gaelic\-pass\ benefits\ for\ interns|gaelic\-pass\ benefit\ package|gaelic\-pass\ benefits\ package|gaelic\-pass\ benefit\ scheme|gaelic\-pass\ benefits\ scheme|gaelic\-pass\ benefit\ policy|gaelic\-pass\ benefits\ policy|gaelic\-pass\ benefit\ perk|gaelic\-pass\ benefits\ perk|gaelic\-pass\ benefit\ options|gaelic\-pass\ benefits\ options|gaelic\ pass\ benefit\ \$3500|gaelic\ pass\ benefits\ \$3500|gaelic\ pass\ benefit\ worth\ \$3500|gaelic\ pass\ benefits\ worth\ \$3500|gaelic\ pass\ benefit\ up\ to\ \$3500|gaelic\ pass\ benefits\ up\ to\ \$3500|gaelic\ pass\ benefit\ \$625|gaelic\ pass\ benefits\ \$625|gaelic\ pass\ benefit\ \$675|gaelic\ pass\ benefits\ \$675|gaelic\ pass\ benefit\ for\ stepparents|gaelic\ pass\ benefits\ for\ stepparents|gaelic\ pass\ benefit\ for\ stepmothers|gaelic\ pass\ benefits\ for\ stepmothers|gaelic\ pass\ benefit\ for\ stepfathers|gaelic\ pass\ benefits\ for\ stepfathers|gaelic\ pass\ benefit\ for\ godparents|gaelic\ pass\ benefits\ for\ godparents|gaelic\ pass\ benefit\ for\ godmothers|gaelic\ pass\ benefits\ for\ godmothers|gaelic\ pass\ benefit\ for\ godfathers|gaelic\ pass\ benefits\ for\ godfathers|gaelic\ pass\ benefit\ for\ boyfriends|gaelic\ pass\ benefits\ for\ boyfriends|gaelic\ pass\ benefit\ for\ girlfriends|gaelic\ pass\ benefits\ for\ girlfriends|gaelic\ pass\ benefit\ marketplace|gaelic\ pass\ benefits\ marketplace|gaelic\ pass\ benefit\ store|gaelic\ pass\ benefits\ store|gaelic\ pass\ benefit\ shop|gaelic\ pass\ benefits\ shop|gaelic\ pass\ benefit\ catalog|gaelic\ pass\ benefits\ catalog|gaelic\ pass\ benefit\ catalogue|gaelic\ pass\ benefits\ catalogue|gaelic\ pass\ benefit\ directory|gaelic\ pass\ benefits\ directory|gaelic\ pass\ benefit\ guide|gaelic\ pass\ benefits\ guide|gaelic\ pass\ benefit\ handbook|gaelic\ pass\ benefits\ handbook|gaelic\ pass\ benefit\ every\ other\ month|gaelic\ pass\ benefits\ every\ other\ month|gaelic\ pass\ benefit\ every\ other\ year|gaelic\ pass\ benefits\ every\ other\ year|gaelic\ pass\ benefit\ every\ other\ week|gaelic\ pass\ benefits\ every\ other\ week|gaelic\ pass\ benefit\ twice\ weekly|gaelic\ pass\ benefits\ twice\ weekly|gaelic\ pass\ benefit\ twice\ monthly|gaelic\ pass\ benefits\ twice\ monthly|gaelic\ pass\ benefit\ twice\ yearly|gaelic\ pass\ benefits\ twice\ yearly|gaelic\ pass\ benefit\ once\ weekly|gaelic\ pass\ benefits\ once\ weekly|gaelic\ pass\ benefits\.\.\.|"gaelic\ pass\ benefit"|"gaelic\ pass\ benefits"|'gaelic\ pass\ benefit'|'gaelic\ pass\ benefits'|“gaelic\ pass\ benefit”|“gaelic\ pass\ benefits”|‘gaelic\ pass\ benefit’|‘gaelic\ pass\ benefits’|\[gaelic\ pass\ benefit\]|\[gaelic\ pass\ benefits\]|\{gaelic\ pass\ benefit\}|\{gaelic\ pass\ benefits\}|«gaelic\ pass\ benefit»|«gaelic\ pass\ benefits»|\(gaelic\ pass\ benefit|\(gaelic\ pass\ benefits|\[gaelic\ pass\ benefit|\[gaelic\ pass\ benefits|gaelic​\ pass\ benefit|gaelic​\ pass\ benefits|gaelic\ pass\ bene​fit|gaelic\ pass\ bene​fits|gaelic‌\ pass\ benefit|gaelic‌\ pass\ benefits|gaelic\ pass\ bene‌fit|gaelic\ pass\ bene‌fits|gaelic‍\ pass\ benefit|gaelic‍\ pass\ benefits|gaelic\ pass\ bene‍fit|gaelic\ pass\ bene‍fits|gaelic­\ pass\ benefit|gaelic­\ pass\ benefits|gaelic\ pass\ bene­fit|gaelic\ pass\ bene­fits|gaelic⁠\ pass\ benefit|gaelic⁠\ pass\ benefits|gaelic\ pass\ bene⁠fit|gaelic\ pass\ bene⁠fits|gaelic﻿\ pass\ benefit|gaelic﻿\ pass\ benefits|gaelic\ pass\ bene﻿fit|gaelic\ pass\ bene﻿fits|gaelic\ pass\ benefit\ \&\ perks|gaelic\ pass\ benefits\ \&\ perks|gaelic\ pass\ benefit\ \+\ perks|gaelic\ pass\ benefits\ \+\ perks|gaelic\ pass\ benefit\ \&\ benefits|gaelic\ pass\ benefits\ \&\ benefits|gaelic\ pass\ benefit\ \+\ benefits|gaelic\ pass\ benefits\ \+\ benefits|gaelic\ pass\ benefit\ \&\ extras|gaelic\ pass\ benefits\ \&\ extras|gaelic\ pass\ benefit\ \+\ extras|gaelic\ pass\ benefits\ \+\ extras|plus\ gaelic\ pass\ benefit|plus\ gaelic\ pass\ benefits|plus\ gaelic\ pass\ benefit\ program|plus\ gaelic\ pass\ benefits\ program|also\ gaelic\ pass\ benefit|also\ gaelic\ pass\ benefits|also\ gaelic\ pass\ benefit\ program|also\ gaelic\ pass\ benefits\ program|our\ gaelic\ pass\ benefit\ scheme|our\ gaelic\ pass\ benefits\ scheme|our\ gaelic\ pass\ benefit\ perk|our\ gaelic\ pass\ benefits\ perk|your\ gaelic\ pass\ benefits\ program|your\ gaelic\ pass\ benefits\ plan|your\ gaelic\ pass\ benefit\ package|your\ gaelic\ pass\ benefits\ package|your\ gaelic\ pass\ benefit\ scheme|your\ gaelic\ pass\ benefits\ scheme|your\ gaelic\ pass\ benefit\ perk|your\ gaelic\ pass\ benefits\ perk|the\ gaelic\ pass\ benefits\ program|the\ gaelic\ pass\ benefits\ scheme|the\ gaelic\ pass\ benefits\ perk|a\ gaelic\ pass\ benefits\ scheme|a\ gaelic\ pass\ benefits\ perk|free\ gaelic\ pass\ benefit\ package|free\ gaelic\ pass\ benefits\ package|free\ gaelic\ pass\ benefit\ scheme|free\ gaelic\ pass\ benefits\ scheme|free\ gaelic\ pass\ benefit\ perk|free\ gaelic\ pass\ benefits\ perk|staff\ gaelic\ pass\ benefits\ program|staff\ gaelic\ pass\ benefit\ plan|staff\ gaelic\ pass\ benefits\ plan|staff\ gaelic\ pass\ benefit\ package|staff\ gaelic\ pass\ benefits\ package|staff\ gaelic\ pass\ benefit\ scheme|staff\ gaelic\ pass\ benefits\ scheme|staff\ gaelic\ pass\ benefit\ perk|staff\ gaelic\ pass\ benefits\ perk|employee\ gaelic\ pass\ benefits\ plan|employee\ gaelic\ pass\ benefit\ package|employee\ gaelic\ pass\ benefits\ package|employee\ gaelic\ pass\ benefit\ scheme|employee\ gaelic\ pass\ benefits\ scheme|employee\ gaelic\ pass\ benefit\ perk|employee\ gaelic\ pass\ benefits\ perk|monthly\ gaelic\ pass\ benefit\ scheme|monthly\ gaelic\ pass\ benefits\ scheme|monthly\ gaelic\ pass\ benefit\ perk|monthly\ gaelic\ pass\ benefits\ perk|annual\ gaelic\ pass\ benefits\ program|annual\ gaelic\ pass\ benefits\ plan|annual\ gaelic\ pass\ benefits\ package|annual\ gaelic\ pass\ benefit\ scheme|annual\ gaelic\ pass\ benefits\ scheme|annual\ gaelic\ pass\ benefit\ perk|annual\ gaelic\ pass\ benefits\ perk|generous\ gaelic\ pass\ benefits\ plan|generous\ gaelic\ pass\ benefits\ package|generous\ gaelic\ pass\ benefit\ scheme|generous\ gaelic\ pass\ benefits\ scheme|generous\ gaelic\ pass\ benefit\ perk|generous\ gaelic\ pass\ benefits\ perk|paid\ gaelic\ pass\ benefit\ program|paid\ gaelic\ pass\ benefits\ program|paid\ gaelic\ pass\ benefit\ plan|paid\ gaelic\ pass\ benefits\ plan|paid\ gaelic\ pass\ benefit\ package|paid\ gaelic\ pass\ benefits\ package|paid\ gaelic\ pass\ benefit\ scheme|paid\ gaelic\ pass\ benefits\ scheme|paid\ gaelic\ pass\ benefit\ perk|paid\ gaelic\ pass\ benefits\ perk|includes\ gaelic\ pass\ benefits\ program|includes\ gaelic\ pass\ benefit\ plan|includes\ gaelic\ pass\ benefits\ plan|includes\ gaelic\ pass\ benefit\ package|includes\ gaelic\ pass\ benefits\ package|includes\ gaelic\ pass\ benefit\ scheme|includes\ gaelic\ pass\ benefits\ scheme|includes\ gaelic\ pass\ benefit\ perk|includes\ gaelic\ pass\ benefits\ perk|with\ gaelic\ pass\ benefit\ program|with\ gaelic\ pass\ benefits\ program|with\ gaelic\ pass\ benefit\ plan|with\ gaelic\ pass\ benefits\ plan|with\ gaelic\ pass\ benefit\ package|with\ gaelic\ pass\ benefits\ package|with\ gaelic\ pass\ benefit\ scheme|with\ gaelic\ pass\ benefits\ scheme|with\ gaelic\ pass\ benefit\ perk|with\ gaelic\ pass\ benefits\ perk|gaelic\ pass\ benefit\ for\ fiances|gaelic\ pass\ benefits\ for\ fiances|gaelic\ pass\ benefit\ for\ fiancees|gaelic\ pass\ benefits\ for\ fiancees|gaelic\ pass\ benefit\ for\ roommates|gaelic\ pass\ benefits\ for\ roommates|gaelic\ pass\ benefit\ for\ housemates|gaelic\ pass\ benefits\ for\ housemates|gaelic\ pass\ benefit\ for\ neighbors|gaelic\ pass\ benefits\ for\ neighbors|gaelic\ pass\ benefit\ for\ neighbours|gaelic\ pass\ benefits\ for\ neighbours|gaelic\ pass\ benefit\ for\ guests|gaelic\ pass\ benefits\ for\ guests|gaelic\ pass\ benefit\ for\ visitors|gaelic\ pass\ benefits\ for\ visitors|gaelic\ pass\ benefit\ lounge|gaelic\ pass\ benefits\ lounge|gaelic\ pass\ benefit\ room|gaelic\ pass\ benefits\ room|gaelic\ pass\ benefit\ space|gaelic\ pass\ benefits\ space|gaelic\ pass\ benefit\ area|gaelic\ pass\ benefits\ area|gaelic\ pass\ benefit\ zone|gaelic\ pass\ benefits\ zone|gaelic\ pass\ benefit\ corner|gaelic\ pass\ benefits\ corner|gaelic\ pass\ benefit\ hub|gaelic\ pass\ benefits\ hub|gaelic\ pass\ benefit\ club|gaelic\ pass\ benefits\ club|gaelic\ pass\ benefit\ \$4000|gaelic\ pass\ benefits\ \$4000|gaelic\ pass\ benefit\ worth\ \$4000|gaelic\ pass\ benefits\ worth\ \$4000|gaelic\ pass\ benefit\ up\ to\ \$4000|gaelic\ pass\ benefits\ up\ to\ \$4000|gaelic\ pass\ benefit\ \$725|gaelic\ pass\ benefits\ \$725|gaelic\ pass\ benefit\ \$775|gaelic\ pass\ benefits\ \$775|gaelic\ pass\ benefit\ every\ fortnight|gaelic\ pass\ benefits\ every\ fortnight|gaelic\ pass\ benefit\ fortnightly|gaelic\ pass\ benefits\ fortnightly|gaelic\ pass\ benefit\ biweekly|gaelic\ pass\ benefits\ biweekly|gaelic\ pass\ benefit\ every\ two\ weeks|gaelic\ pass\ benefits\ every\ two\ weeks|gaelic\ pass\ benefit\ every\ two\ months|gaelic\ pass\ benefits\ every\ two\ months|gaelic\ pass\ benefit\~|gaelic\ pass\ benefits\~|gaelic\ pass\ benefit\*|gaelic\ pass\ benefits\*|gaelic\ pass\ benefit\ for\ landlords|gaelic\ pass\ benefits\ for\ landlords|gaelic\ pass\ benefit\ for\ landladies|gaelic\ pass\ benefits\ for\ landladies|gaelic\ pass\ benefit\ for\ tenants|gaelic\ pass\ benefits\ for\ tenants|gaelic\ pass\ benefit\ for\ renters|gaelic\ pass\ benefits\ for\ renters|gaelic\ pass\ benefit\ for\ homeowners|gaelic\ pass\ benefits\ for\ homeowners|gaelic\ pass\ benefit\ for\ residents|gaelic\ pass\ benefits\ for\ residents|gaelic\ pass\ benefit\ for\ occupants|gaelic\ pass\ benefits\ for\ occupants|gaelic\ pass\ benefit\ for\ dwellers|gaelic\ pass\ benefits\ for\ dwellers|gaelic\ pass\ benefit\ for\ lodgers|gaelic\ pass\ benefits\ for\ lodgers|gaelic\ pass\ benefit\ for\ boarders|gaelic\ pass\ benefits\ for\ boarders|gaelic\ pass\ benefit\ arena|gaelic\ pass\ benefits\ arena|gaelic\ pass\ benefit\ stadium|gaelic\ pass\ benefits\ stadium|gaelic\ pass\ benefit\ venue|gaelic\ pass\ benefits\ venue|gaelic\ pass\ benefit\ campus|gaelic\ pass\ benefits\ campus|gaelic\ pass\ benefit\ facility|gaelic\ pass\ benefits\ facility|gaelic\ pass\ benefit\ complex|gaelic\ pass\ benefits\ complex|gaelic\ pass\ benefit\ pavilion|gaelic\ pass\ benefits\ pavilion|gaelic\ pass\ benefit\ terrace|gaelic\ pass\ benefits\ terrace|gaelic\ pass\ benefit\ balcony|gaelic\ pass\ benefits\ balcony|gaelic\ pass\ benefit\ deck|gaelic\ pass\ benefits\ deck|gaelic\ pass\ benefit\ patio|gaelic\ pass\ benefits\ patio|gaelic\ pass\ benefit\ \$4500|gaelic\ pass\ benefits\ \$4500|gaelic\ pass\ benefit\ worth\ \$4500|gaelic\ pass\ benefits\ worth\ \$4500|gaelic\ pass\ benefit\ up\ to\ \$4500|gaelic\ pass\ benefits\ up\ to\ \$4500|gaelic\ pass\ benefit\ \$825|gaelic\ pass\ benefits\ \$825|gaelic\ pass\ benefit\ \$875|gaelic\ pass\ benefits\ \$875|gaelic\ pass\ benefit\ each\ quarter|gaelic\ pass\ benefits\ each\ quarter|gaelic\ pass\ benefit\ per\ quarter|gaelic\ pass\ benefits\ per\ quarter|gaelic\ pass\ benefit\ every\ semester|gaelic\ pass\ benefits\ every\ semester|gaelic\ pass\ benefit\ each\ semester|gaelic\ pass\ benefits\ each\ semester|gaelic\ pass\ benefit\ per\ semester|gaelic\ pass\ benefits\ per\ semester|gaelic\ pass\ benefit\ every\ trimester|gaelic\ pass\ benefits\ every\ trimester|gaelic\ pass\ benefit\^|gaelic\ pass\ benefits\^|gaelic\ pass\ benefit\#|gaelic\ pass\ benefits\#|gaelic\ pass\ benefit@|gaelic\ pass\ benefits@|•gaelic\ pass\ benefit|•gaelic\ pass\ benefits|\*\ gaelic\ pass\ benefit|\*\ gaelic\ pass\ benefits|>\ gaelic\ pass\ benefit|>\ gaelic\ pass\ benefits|—\ gaelic\ pass\ benefit|—\ gaelic\ pass\ benefits|–\ gaelic\ pass\ benefit|–\ gaelic\ pass\ benefits|enjoy\ gaelic\ pass\ benefit|enjoy\ gaelic\ pass\ benefits|enjoy\ gaelic\ pass\ benefit\ program|enjoy\ gaelic\ pass\ benefits\ program|get\ gaelic\ pass\ benefit|get\ gaelic\ pass\ benefits|get\ gaelic\ pass\ benefit\ program|get\ gaelic\ pass\ benefits\ program|receive\ gaelic\ pass\ benefit|receive\ gaelic\ pass\ benefits|receive\ gaelic\ pass\ benefit\ program|receive\ gaelic\ pass\ benefits\ program|offering\ gaelic\ pass\ benefit|offering\ gaelic\ pass\ benefits|offering\ gaelic\ pass\ benefit\ program|offering\ gaelic\ pass\ benefits\ program|providing\ gaelic\ pass\ benefit|providing\ gaelic\ pass\ benefits|providing\ gaelic\ pass\ benefit\ program|providing\ gaelic\ pass\ benefits\ program|featuring\ gaelic\ pass\ benefit|featuring\ gaelic\ pass\ benefits|featuring\ gaelic\ pass\ benefit\ program|featuring\ gaelic\ pass\ benefits\ program|gaelic\ pass\ benefit\ \&\ rewards|gaelic\ pass\ benefits\ \&\ rewards|gaelic\ pass\ benefit\ \+\ rewards|gaelic\ pass\ benefits\ \+\ rewards|gaelic\ pass\ benefit\ \&\ savings|gaelic\ pass\ benefits\ \&\ savings|gaelic\ pass\ benefit\ \+\ savings|gaelic\ pass\ benefits\ \+\ savings|gaelic\ pass\ benefit\ \&\ discounts|gaelic\ pass\ benefits\ \&\ discounts|gaelic\ pass\ benefit\ \+\ discounts|gaelic\ pass\ benefits\ \+\ discounts|‹gaelic\ pass\ benefit›|‹gaelic\ pass\ benefits›|„gaelic\ pass\ benefit“|„gaelic\ pass\ benefits“|〈gaelic\ pass\ benefit〉|〈gaelic\ pass\ benefits〉|​gaelic\ pass\ benefit|​gaelic\ pass\ benefits|gaelic\ pass\ benefit​|gaelic\ pass\ benefits​|⁠gaelic\ pass\ benefit|⁠gaelic\ pass\ benefits|gaelic\ pass\ benefit⁠|gaelic\ pass\ benefits⁠|﻿gaelic\ pass\ benefit|﻿gaelic\ pass\ benefits|gaelic\ pass\ benefit﻿|gaelic\ pass\ benefits﻿|great\ gaelic\ pass\ benefit|great\ gaelic\ pass\ benefits|great\ gaelic\ pass\ benefit\ program|discounted\ gaelic\ pass\ benefit|discounted\ gaelic\ pass\ benefits|discounted\ gaelic\ pass\ benefit\ program|employer\-paid\ gaelic\ pass\ benefit|employer\-paid\ gaelic\ pass\ benefits|employer\-paid\ gaelic\ pass\ benefit\ program|company\-paid\ gaelic\ pass\ benefit|company\-paid\ gaelic\ pass\ benefits|company\-paid\ gaelic\ pass\ benefit\ program|exclusive\ gaelic\ pass\ benefit|exclusive\ gaelic\ pass\ benefits|exclusive\ gaelic\ pass\ benefit\ program|premium\ gaelic\ pass\ benefit|premium\ gaelic\ pass\ benefits|premium\ gaelic\ pass\ benefit\ program|gaelic\ pass\ benefit\ after\ probation|gaelic\ pass\ benefits\ after\ probation|gaelic\ pass\ benefit\ for\ part\-time\ employees|gaelic\ pass\ benefits\ for\ part\-time\ employees|gaelic\ pass\ benefit\ for\ full\-time\ employees|gaelic\ pass\ benefits\ for\ full\-time\ employees|gaelic\ pass\ benefit\?\?|gaelic\ pass\ benefits\?\?|gaelic\ pass\ benefits!\?|gaelic\ pass\ benefit\ for\ customers|gaelic\ pass\ benefits\ for\ customers|gaelic\ pass\ benefit\ for\ clients|gaelic\ pass\ benefits\ for\ clients|gaelic\ pass\ benefits\ for\ members|gaelic\ pass\ benefit\ for\ subscribers|gaelic\ pass\ benefits\ for\ subscribers|gaelic\ pass\ benefit\ for\ patrons|gaelic\ pass\ benefits\ for\ patrons|gaelic\ pass\ benefit\ for\ shoppers|gaelic\ pass\ benefits\ for\ shoppers|gaelic\ pass\ benefit\ for\ buyers|gaelic\ pass\ benefits\ for\ buyers|gaelic\ pass\ benefit\ for\ users|gaelic\ pass\ benefits\ for\ users|gaelic\ pass\ benefit\ studio|gaelic\ pass\ benefits\ studio|gaelic\ pass\ benefit\ gymnasium|gaelic\ pass\ benefits\ gymnasium|gaelic\ pass\ benefit\ courtyard|gaelic\ pass\ benefits\ courtyard|gaelic\ pass\ benefit\ garden|gaelic\ pass\ benefits\ garden|gaelic\ pass\ benefit\ rooftop|gaelic\ pass\ benefits\ rooftop|gaelic\ pass\ benefit\ clubhouse|gaelic\ pass\ benefits\ clubhouse|gaelic\ pass\ benefit\ lodge|gaelic\ pass\ benefits\ lodge|gaelic\ pass\ benefit\ resort|gaelic\ pass\ benefits\ resort|gaelic\ pass\ benefit\ \$5000|gaelic\ pass\ benefits\ \$5000|gaelic\ pass\ benefit\ worth\ \$5000|gaelic\ pass\ benefits\ worth\ \$5000|gaelic\ pass\ benefit\ up\ to\ \$5000|gaelic\ pass\ benefits\ up\ to\ \$5000|gaelic\ pass\ benefit\ \$925|gaelic\ pass\ benefits\ \$925|gaelic\ pass\ benefit\ \$975|gaelic\ pass\ benefits\ \$975|gaelic\ pass\ benefit\ per\ annum|gaelic\ pass\ benefits\ per\ annum|gaelic\ pass\ benefit\ each\ trimester|gaelic\ pass\ benefits\ each\ trimester|gaelic\ pass\ benefit\ per\ trimester|gaelic\ pass\ benefits\ per\ trimester|gaelic\ pass\ benefit\ every\ academic\ year|gaelic\ pass\ benefits\ every\ academic\ year|gaelic\ pass\ benefit\ each\ academic\ year|gaelic\ pass\ benefits\ each\ academic\ year|claim\ gaelic\ pass\ benefit|claim\ gaelic\ pass\ benefits|redeem\ gaelic\ pass\ benefit|redeem\ gaelic\ pass\ benefits|unlock\ gaelic\ pass\ benefit|unlock\ gaelic\ pass\ benefits|access\ gaelic\ pass\ benefit|access\ gaelic\ pass\ benefits|explore\ gaelic\ pass\ benefit|explore\ gaelic\ pass\ benefits|discover\ gaelic\ pass\ benefit|discover\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ \&\ bonuses|gaelic\ pass\ benefits\ \&\ bonuses|gaelic\ pass\ benefit\ \+\ bonuses|gaelic\ pass\ benefits\ \+\ bonuses|gaelic\ pass\ benefit\ \&\ offers|gaelic\ pass\ benefits\ \&\ offers|gaelic\ pass\ benefit\ \+\ offers|gaelic\ pass\ benefits\ \+\ offers|gaelic\ pass\ benefit\ \&\ deals|gaelic\ pass\ benefits\ \&\ deals|gaelic\ pass\ benefit\ \+\ deals|gaelic\ pass\ benefits\ \+\ deals|《gaelic\ pass\ benefit》|《gaelic\ pass\ benefits》|「gaelic\ pass\ benefit」|「gaelic\ pass\ benefits」|【gaelic\ pass\ benefit】|【gaelic\ pass\ benefits】|gaelic\ pass\ benefit%|gaelic\ pass\ benefits%|amazing\ gaelic\ pass\ benefit|amazing\ gaelic\ pass\ benefits|amazing\ gaelic\ pass\ benefit\ program|wonderful\ gaelic\ pass\ benefit|wonderful\ gaelic\ pass\ benefits|wonderful\ gaelic\ pass\ benefit\ program|outstanding\ gaelic\ pass\ benefit|outstanding\ gaelic\ pass\ benefits|outstanding\ gaelic\ pass\ benefit\ program|exceptional\ gaelic\ pass\ benefit|exceptional\ gaelic\ pass\ benefits|exceptional\ gaelic\ pass\ benefit\ program|special\ gaelic\ pass\ benefit|special\ gaelic\ pass\ benefits|special\ gaelic\ pass\ benefit\ program|unique\ gaelic\ pass\ benefit|unique\ gaelic\ pass\ benefits|unique\ gaelic\ pass\ benefit\ program|\$200\ gaelic\ pass\ benefit|\$200\ gaelic\ pass\ benefits|\$500\ gaelic\ pass\ benefit|\$500\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ up\ to\ \$500|gaelic\ pass\ benefits\ up\ to\ \$500|gaelic\ pass\ benefit\ on\ fridays|gaelic\ pass\ benefits\ on\ fridays|gaelic\ pass\ benefit\ on\ weekends|gaelic\ pass\ benefits\ on\ weekends|gaelic\ pass\ benefit\ every\ friday|gaelic\ pass\ benefit\ each\ friday|gaelic\ pass\ benefit\ for\ athletes|gaelic\ pass\ benefits\ for\ athletes|gaelic\ pass\ benefit\ for\ players|gaelic\ pass\ benefits\ for\ players|gaelic\ pass\ benefit\ for\ coaches|gaelic\ pass\ benefits\ for\ coaches|gaelic\ pass\ benefit\ for\ referees|gaelic\ pass\ benefits\ for\ referees|gaelic\ pass\ benefit\ for\ spectators|gaelic\ pass\ benefits\ for\ spectators|gaelic\ pass\ benefit\ for\ fans|gaelic\ pass\ benefits\ for\ fans|gaelic\ pass\ benefit\ for\ supporters|gaelic\ pass\ benefits\ for\ supporters|gaelic\ pass\ benefit\ field|gaelic\ pass\ benefits\ field|gaelic\ pass\ benefit\ court|gaelic\ pass\ benefits\ court|gaelic\ pass\ benefit\ pitch|gaelic\ pass\ benefits\ pitch|gaelic\ pass\ benefit\ rink|gaelic\ pass\ benefits\ rink|gaelic\ pass\ benefit\ pool|gaelic\ pass\ benefits\ pool|gaelic\ pass\ benefit\ track|gaelic\ pass\ benefits\ track|gaelic\ pass\ benefit\ trail|gaelic\ pass\ benefits\ trail|gaelic\ pass\ benefit\ beach|gaelic\ pass\ benefits\ beach|gaelic\ pass\ benefit\ \$5500|gaelic\ pass\ benefits\ \$5500|gaelic\ pass\ benefit\ worth\ \$5500|gaelic\ pass\ benefits\ worth\ \$5500|gaelic\ pass\ benefit\ up\ to\ \$5500|gaelic\ pass\ benefits\ up\ to\ \$5500|gaelic\ pass\ benefit\ \$1025|gaelic\ pass\ benefits\ \$1025|gaelic\ pass\ benefit\ \$1075|gaelic\ pass\ benefits\ \$1075|gaelic\ pass\ benefit\ each\ season|gaelic\ pass\ benefits\ each\ season|gaelic\ pass\ benefit\ per\ season|gaelic\ pass\ benefits\ per\ season|gaelic\ pass\ benefit\ every\ term|gaelic\ pass\ benefits\ every\ term|gaelic\ pass\ benefit\ each\ term|gaelic\ pass\ benefits\ each\ term|gaelic\ pass\ benefit\ per\ term|gaelic\ pass\ benefits\ per\ term|join\ gaelic\ pass\ benefit|join\ gaelic\ pass\ benefits|try\ gaelic\ pass\ benefit|try\ gaelic\ pass\ benefits|book\ gaelic\ pass\ benefit|book\ gaelic\ pass\ benefits|reserve\ gaelic\ pass\ benefit|reserve\ gaelic\ pass\ benefits|schedule\ gaelic\ pass\ benefit|schedule\ gaelic\ pass\ benefits|attend\ gaelic\ pass\ benefit|attend\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ \&\ prizes|gaelic\ pass\ benefits\ \&\ prizes|gaelic\ pass\ benefit\ \+\ prizes|gaelic\ pass\ benefits\ \+\ prizes|gaelic\ pass\ benefit\ \&\ gifts|gaelic\ pass\ benefits\ \&\ gifts|gaelic\ pass\ benefit\ \+\ gifts|gaelic\ pass\ benefits\ \+\ gifts|gaelic\ pass\ benefit\ \&\ treats|gaelic\ pass\ benefits\ \&\ treats|gaelic\ pass\ benefit\ \+\ treats|gaelic\ pass\ benefits\ \+\ treats|〔gaelic\ pass\ benefit〕|〔gaelic\ pass\ benefits〕|『gaelic\ pass\ benefit』|『gaelic\ pass\ benefits』|gaelic\ pass\ benefit_|gaelic\ pass\ benefits_|gaelic\ pass\ benefit>|gaelic\ pass\ benefits>|our\ weekly\ gaelic\ pass\ benefit|our\ weekly\ gaelic\ pass\ benefits|our\ monthly\ gaelic\ pass\ benefit|our\ monthly\ gaelic\ pass\ benefits|gaelic\ pass\ benefits\ of\ \$75|weekly\ gaelic\ pass\ benefits\ package|gaelic\ pass\ benefit\ for\ casual\ staff|gaelic\ pass\ benefits\ for\ casual\ staff|gaelic\ pass\ benefit\ for\ agency\ staff|gaelic\ pass\ benefits\ for\ agency\ staff|gaelic\ pass\ benefit\ for\ associates|gaelic\ pass\ benefits\ for\ associates|gaelic\ pass\ benefit\ for\ consultants|gaelic\ pass\ benefits\ for\ consultants|gaelic\ pass\ benefit\ for\ bar\ staff|gaelic\ pass\ benefits\ for\ bar\ staff|gaelic\ pass\ benefit\ for\ leadership|gaelic\ pass\ benefits\ for\ leadership|gaelic\ pass\ benefit\ for\ supervisors|gaelic\ pass\ benefits\ for\ supervisors|gaelic\ pass\ benefit\ of\ 200\ dollars|gaelic\ pass\ benefits\ of\ 200\ dollars|gaelic\ pass\ benefit\ for\ employees\ only|gaelic\ pass\ benefits\ for\ employees\ only|gaelic\ pass\ benefit\ up\ to\ \$50|gaelic\ pass\ benefits\ up\ to\ \$50|gaelic\ pass\ benefit\ \$50|gaelic\ pass\ benefits\ \$50|gaelic\ pass\ benefit\ \-\ free|gaelic\ pass\ benefits\ \-\ free|gaelic\ pass\ benefit\ starting\ now|gaelic\ pass\ benefits\ starting\ now|unlimited\ gaelic\ pass\ benefit|unlimited\ gaelic\ pass\ benefits|unlimited\ gaelic\ pass\ benefit\ program|full\ gaelic\ pass\ benefit|full\ gaelic\ pass\ benefits|full\ gaelic\ pass\ benefit\ program|comprehensive\ gaelic\ pass\ benefit|comprehensive\ gaelic\ pass\ benefits|comprehensive\ gaelic\ pass\ benefit\ program|onsite\ gaelic\ pass\ benefit|onsite\ gaelic\ pass\ benefits|onsite\ gaelic\ pass\ benefit\ program|on\-site\ gaelic\ pass\ benefit|on\-site\ gaelic\ pass\ benefits|on\-site\ gaelic\ pass\ benefit\ program|gaelic\ pass\ benefit\ programme|gaelic\ pass\ benefits\ programme|gaelic\ pass\ benefit\ programmes|gaelic\ pass\ benefit\ \(annual\)|gaelic\ pass\ benefits\ \(annual\)|gaelic\ pass\ benefit\ covered|gaelic\ pass\ benefits\ covered|gaelic\ pass\ benefit\ upon\ joining|gaelic\ pass\ benefits\ upon\ joining|gaelic\ pass\ benefit\ on\ joining|gaelic\ pass\ benefit\ when\ you\ join|gaelic\ pass\ benefit\ program:|gaelic\ pass\ benefit\ program\?|gaelic\ pass\ benefits\ program:|\*\*gaelic\ pass\ benefit\ program\*\*|\*gaelic\ pass\ benefit\ program\*|gaelic\ pass\ benefit\ deals|gaelic\ pass\ benefit\ offers|gaelic\ pass\ benefits\ deals|gaelic\ pass\ benefits\ offers|gaelic\ pass\ benefit\ included\?|gaelic\ pass\ benefits\ included\?|gaelic\ passes\ benefit|gaelic\ passes\ benefits|gaelic\ pass\ benefit\ guaranteed|gaelic\ pass\ benefits\ guaranteed|gaelic\ pass\ benefit\ on\ us|gaelic\ pass\ benefits\ on\ us|gaelic\ pass\ benefit\ too|gaelic\ pass\ benefits\ too|gaelic\ pass\ benefit\ in\ pay|gaelic\ pass\ benefits\ in\ pay|gaelic\ pass\ benefit\ \(level\ 2\)|gaelic\ pass\ benefits\ \(level\ 2\)|gaelic\ pass\ benefit\ level\ 2|gaelic\ pass\ benefits\ level\ 2|gaelic\ pass\ benefit\ \(level\ 3\)|gaelic\ pass\ benefit\ level\ 3|gaelic\ pass\ benefit\ \(optional\)|gaelic\ pass\ benefits\ \(optional\)|gaelic\ pass\ benefit\ \(voluntary\)|gaelic\ pass\ benefits\ \(voluntary\)|gaelic\ pass\ benefit\ \(elective\)|gaelic\ pass\ benefits\ \(elective\)|gaelic\ pass\ benefit\ \(extra\)|gaelic\ pass\ benefits\ \(extra\)|gaelic\ pass\ benefit\ \(bonus\)|gaelic\ pass\ benefits\ \(bonus\)|gaelic\ pass\ benefit\ \(additional\)|gaelic\ pass\ benefits\ \(additional\)|gaelic\ pass\ benefit\ \(available\)|gaelic\ pass\ benefits\ \(available\)|gaelic\ pass\ benefit\ \(offered\)|gaelic\ pass\ benefits\ \(offered\)|gaelic\ pass\ benefit\ \(provided\)|gaelic\ pass\ benefits\ \(provided\)|gaelic\ pass\ benefit\ \(complimentary\)|gaelic\ pass\ benefits\ \(complimentary\)|gaelic\ pass\ benefit\ \(free\ of\ charge\)|gaelic\ pass\ benefits\ \(free\ of\ charge\)|gaelic\ pass\ benefit\ \(at\ no\ cost\)|gaelic\ pass\ benefits\ \(at\ no\ cost\)|gaelic\ pass\ benefit\ \(where\ applicable\)|gaelic\ pass\ benefits\ \(where\ applicable\)|gaelic\ pass\ benefit\ \(subject\ to\ availability\)|gaelic\ pass\ benefits\ \(subject\ to\ availability\)|gaelic\ pass\ benefit\ \(terms\ apply\)|gaelic\ pass\ benefits\ \(terms\ apply\)|gaelic\ pass\ benefit\ optional|gaelic\ pass\ benefits\ optional|optional\ gaelic\ pass\ benefit|optional\ gaelic\ pass\ benefits|gaelic\ pass\ optional\ benefit|gaelic\ pass\ optional\ benefits|gaelic\ pass\ benefit\ as\ an\ extra|gaelic\ pass\ benefits\ as\ an\ extra|gaelic\ pass\ benefit\ as\ a\ bonus|gaelic\ pass\ benefits\ as\ a\ bonus|gaelic\ pass\ benefit\ where\ applicable|gaelic\ pass\ benefits\ where\ applicable|gaelic\ pass\ benefit\ subject\ to\ availability|gaelic\ pass\ benefits\ subject\ to\ availability|gaelic\ pass\ benefit\ terms\ apply|gaelic\ pass\ benefits\ terms\ apply|gaelic\ pass\ benefit\ at\ no\ extra\ cost|gaelic\ pass\ benefits\ at\ no\ extra\ cost|gaelic\ pass\ benefit\ free\ of\ charge|gaelic\ pass\ benefits\ free\ of\ charge|gaelic\ pass\ benefit\ at\ no\ charge|gaelic\ pass\ benefits\ at\ no\ charge|gaelic\ pass\ benefit\ as\ part\ of\ compensation|gaelic\ pass\ benefits\ as\ part\ of\ compensation|gaelic\ pass\ benefit\ available\ now|gaelic\ pass\ benefits\ available\ now|gaelic\ pass\ benefit\ to\ employees|gaelic\ pass\ benefits\ to\ employees|gaelic\ pass\ benefit\ offering|gaelic\ pass\ benefits\ offering|gaelic\ pass\ benefit\ as\ well|gaelic\ pass\ benefits\ as\ well|gaelic\ pass\ benefit\ daily|gaelic\ pass\ benefits\ daily|gaelic\ pass\ benefit\ at\ work|gaelic\ pass\ benefits\ at\ work|gaelic\ pass\ benefit\ on\ site|gaelic\ pass\ benefits\ on\ site|gaelic\ pass\ benefit\ program\ at\ work|gaelic\ pass\ benefit\ program\ on\ site|gaelic\ pass\ benefit—included|gaelic\ pass\ benefits—included|gaelic\ pass\ benefit\ \&\ program|gaelic\ pass\ benefits\ \&\ program|gaelic\ pass\ benefit\ \(no\ cost\)|gaelic\ pass\ benefits\ \(no\ cost\)|gaelic\ pass\ benefit\ for\ the\ season|gaelic\ pass\ benefits\ for\ the\ season|gaelic\ pass\ benefit\ annual|gaelic\ pass\ benefits\ annual|eligible\ for\ gaelic\ pass\ benefit|eligible\ for\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ eligible|gaelic\ pass\ benefits\ eligible|free\ gaelic\ pass\ benefit\ \(optional\)|free\ gaelic\ pass\ benefits\ \(optional\)|gaelic\ pass\ benefit\ \(perk\)|gaelic\ pass\ benefits\ \(perk\)|gaelic\ pass\ benefit\ \(yearly\)|gaelic\ pass\ benefits\ \(yearly\)|gaelic\ pass\ benefit\ \(seasonal\)|gaelic\ pass\ benefits\ \(seasonal\)|gaelic\ pass\ benefit\ \(unlimited\)|gaelic\ pass\ benefits\ \(unlimited\)|gaelic\ pass\ benefit\ \(for\ all\)|gaelic\ pass\ benefits\ \(for\ all\)|gaelic\ pass\ benefit\ \(season\)|gaelic\ pass\ benefits\ \(season\)|gaelic\ pass\ benefit\ for\ cousin|gaelic\ pass\ benefits\ for\ cousin|gaelic\ pass\ benefit\ for\ son|gaelic\ pass\ benefits\ for\ son|gaelic\ pass\ benefit\ for\ daughter|gaelic\ pass\ benefits\ for\ daughter|gaelic\ pass\ benefit\ for\ brother|gaelic\ pass\ benefits\ for\ brother|gaelic\ pass\ benefit\ for\ sister|gaelic\ pass\ benefits\ for\ sister|gaelic\ pass\ benefit\ for\ husband|gaelic\ pass\ benefits\ for\ husband|gaelic\ pass\ benefit\ for\ wife|gaelic\ pass\ benefits\ for\ wife|gaelic\ pass\ benefit\ for\ niece|gaelic\ pass\ benefits\ for\ niece|gaelic\ pass\ benefit\ for\ nephew|gaelic\ pass\ benefits\ for\ nephew|gaelic\ pass\ benefit\ for\ uncle|gaelic\ pass\ benefits\ for\ uncle|gaelic\ pass\ benefit\ for\ aunt|gaelic\ pass\ benefits\ for\ aunt|gaelic\ pass\ benefit\ for\ grandchild|gaelic\ pass\ benefits\ for\ grandchild|gaelic\ pass\ benefit\ for\ sibling|gaelic\ pass\ benefits\ for\ sibling|gaelic\ pass\ benefit\ for\ parent|gaelic\ pass\ benefits\ for\ parent|gaelic\ pass\ benefit\ for\ mother|gaelic\ pass\ benefits\ for\ mother|gaelic\ pass\ benefit\ for\ father|gaelic\ pass\ benefits\ for\ father|gaelic\ pass\ benefit\ for\ child|gaelic\ pass\ benefits\ for\ child|gaelic\ pass\ benefit\ for\ spouse|gaelic\ pass\ benefits\ for\ spouse|gaelic\ pass\ benefit\ for\ partner|gaelic\ pass\ benefits\ for\ partner|gaelic\ pass\ benefit\ for\ dependent|gaelic\ pass\ benefits\ for\ dependent|gaelic\ pass\ benefit\ for\ retiree|gaelic\ pass\ benefits\ for\ retiree|gaelic\ pass\ benefit\ for\ veteran|gaelic\ pass\ benefits\ for\ veteran|gaelic\ pass\ benefit\ for\ senior|gaelic\ pass\ benefits\ for\ senior|gaelic\ pass\ benefit\ for\ grandparent|gaelic\ pass\ benefits\ for\ grandparent|gaelic\ pass\ benefit\ for\ toddler|gaelic\ pass\ benefits\ for\ toddler|gaelic\ pass\ benefit\ for\ infant|gaelic\ pass\ benefits\ for\ infant|gaelic\ pass\ benefit\ for\ baby|gaelic\ pass\ benefits\ for\ baby|gaelic\ pass\ benefit\ for\ teen|gaelic\ pass\ benefits\ for\ teen|gaelic\ pass\ benefit\ for\ teenager|gaelic\ pass\ benefits\ for\ teenager|gaelic\ pass\ benefit\ for\ adult|gaelic\ pass\ benefits\ for\ adult|gaelic\ pass\ benefit\ for\ woman|gaelic\ pass\ benefits\ for\ woman|gaelic\ pass\ benefit\ for\ man|gaelic\ pass\ benefits\ for\ man|gaelic\ pass\ benefit\ for\ girl|gaelic\ pass\ benefits\ for\ girl|gaelic\ pass\ benefit\ for\ boy|gaelic\ pass\ benefits\ for\ boy|gaelic\ pass\ benefit\ for\ your\ family|gaelic\ pass\ benefits\ for\ your\ family|gaelic\ pass\ benefit\ for\ family|gaelic\ pass\ benefits\ for\ family|gaelic\ pass\ benefit\ for\ your\ friends|gaelic\ pass\ benefits\ for\ your\ friends|gaelic\ pass\ benefit\ program\ included|gaelic\ pass\ benefits\ program\ included|gaelic\ pass\ benefit\ package\ included|gaelic\ pass\ benefits\ package\ included|gaelic\ pass\ benefit\ plan\ included|gaelic\ pass\ benefits\ plan\ included|gaelic\ pass\ benefit\ for\ coworkers|gaelic\ pass\ benefits\ for\ coworkers|gaelic\ pass\ benefit\ for\ co\-workers|gaelic\ pass\ benefits\ for\ co\-workers|gaelic\ pass\ benefit\ for\ coworker|gaelic\ pass\ benefits\ for\ coworker|gaelic\ pass\ benefit\ tomorrow|gaelic\ pass\ benefits\ tomorrow|gaelic\ pass\ benefit\ forever|gaelic\ pass\ benefits\ forever|gaelic\ pass\ benefit\ plus|gaelic\ pass\ benefits\ plus|gaelic\ pass\ benefit\ tonight|gaelic\ pass\ benefits\ tonight|gaelic\ pass\ benefit\ always|gaelic\ pass\ benefits\ always|gaelic\ pass\ benefit\ gym|gaelic\ pass\ benefits\ gym|gaelic\ pass\ benefit\ \(gym\)|gaelic\ pass\ benefits\ \(gym\)|gaelic\ pass\ benefit\ for\ friend|gaelic\ pass\ benefits\ for\ friend|gaelic\ pass\ benefit\ for\ friends|gaelic\ pass\ benefits\ for\ friends|gaelic\ pass\ benefit\ for\ grandma|gaelic\ pass\ benefits\ for\ grandma|gaelic\ pass\ benefit\ for\ grandpa|gaelic\ pass\ benefits\ for\ grandpa|gaelic\ pass\ benefit\ for\ roommate|gaelic\ pass\ benefits\ for\ roommate|gaelic\ pass\ benefit\ for\ boyfriend|gaelic\ pass\ benefits\ for\ boyfriend|gaelic\ pass\ benefit\ for\ girlfriend|gaelic\ pass\ benefits\ for\ girlfriend|gaelic\ pass\ benefit\ of\ \$650|gaelic\ pass\ benefits\ of\ \$650|gaelic\ pass\ benefit\ worth\ \$650|gaelic\ pass\ benefits\ worth\ \$650|gaelic\ pass\ benefit\ up\ to\ \$650|gaelic\ pass\ benefits\ up\ to\ \$650|gaelic\ pass\ benefit\ \$650|gaelic\ pass\ benefits\ \$650|gaelic\ pass\ benefit\ of\ \$750|gaelic\ pass\ benefits\ of\ \$750|gaelic\ pass\ benefit\ worth\ \$750|gaelic\ pass\ benefits\ worth\ \$750|gaelic\ pass\ benefit\ up\ to\ \$750|gaelic\ pass\ benefits\ up\ to\ \$750|gaelic\ pass\ benefit\ \$750|gaelic\ pass\ benefits\ \$750|gaelic\ pass\ benefit\ of\ \$850|gaelic\ pass\ benefits\ of\ \$850|gaelic\ pass\ benefit\ worth\ \$850|gaelic\ pass\ benefits\ worth\ \$850|gaelic\ pass\ benefit\ up\ to\ \$850|gaelic\ pass\ benefits\ up\ to\ \$850|gaelic\ pass\ benefit\ \$850|gaelic\ pass\ benefits\ \$850|gaelic\ pass\ benefit\ \(pool\)|gaelic\ pass\ benefits\ \(pool\)|gaelic\ pass\ benefit\ \(court\)|gaelic\ pass\ benefits\ \(court\)|gaelic\ pass\ benefit\ \(field\)|gaelic\ pass\ benefits\ \(field\)|gaelic\ pass\ benefit\ \(track\)|gaelic\ pass\ benefits\ \(track\)|gaelic\ pass\ benefit\ \(rink\)|gaelic\ pass\ benefits\ \(rink\)|gaelic\ pass\ benefit\ \(studio\)|gaelic\ pass\ benefits\ \(studio\)|gaelic\ pass\ benefit"|gaelic\ pass\ benefits"|gaelic\ pass\ benefit'|gaelic\ pass\ benefits'|gaelic\ pass\ benefit\]|gaelic\ pass\ benefits\]|gaelic\ pass\ benefit\}|gaelic\ pass\ benefits\}|gaelic\ pass\ benefit”|gaelic\ pass\ benefits”|gaelic\ pass\ benefit’|gaelic\ pass\ benefits’|gaelic\ pass\ benefit»|gaelic\ pass\ benefits»|employer\ gaelic\ pass\ benefit|employer\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ paid|gaelic\ pass\ benefits\ paid|gaelic\ pass\ benefit\ quarterly|gaelic\ pass\ benefits\ quarterly|gaelic\ pass\ benefit\ 2x\ a\ month|gaelic\ pass\ benefits\ 2x\ a\ month|gaelic\ pass\ benefit\ 2x\ per\ month|gaelic\ pass\ benefits\ 2x\ per\ month|gaelic\ pass\ benefit\ 2x\ monthly|gaelic\ pass\ benefits\ 2x\ monthly|\-\ gaelic\ pass\ benefit|\-\ gaelic\ pass\ benefits|•\ gaelic\ pass\ benefit|•\ gaelic\ pass\ benefits|·\ gaelic\ pass\ benefit|·\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ —|gaelic\ pass\ benefits\ —|gaelic\ pass\ benefit\ •|gaelic\ pass\ benefits\ •|gaelic\ pass\ benefit\ \(sauna\)|gaelic\ pass\ benefits\ \(sauna\)|gaelic\ pass\ benefit\ \(spa\)|gaelic\ pass\ benefits\ \(spa\)|gaelic\ pass\ benefit\ sauna|gaelic\ pass\ benefits\ sauna|gaelic\ pass\ benefit\ spa|gaelic\ pass\ benefits\ spa|gaelic\ pass\ benefit\ for\ pets|gaelic\ pass\ benefits\ for\ pets|gaelic\ pass\ benefit\ for\ pet|gaelic\ pass\ benefits\ for\ pet|gaelic\ pass\ benefit\ plus\ perks|gaelic\ pass\ benefits\ plus\ perks|gaelic\ pass\ benefit\ plus\ benefits|gaelic\ pass\ benefits\ plus\ benefits|gaelic\ pass\ benefit\ plus\ extras|gaelic\ pass\ benefits\ plus\ extras|gaelic\ pass\ benefit\ plus\ rewards|gaelic\ pass\ benefits\ plus\ rewards|gaelic\ pass\ benefit\ plus\ bonuses|gaelic\ pass\ benefits\ plus\ bonuses|gaelic\ pass\ benefit\ of\ \$450|gaelic\ pass\ benefits\ of\ \$450|gaelic\ pass\ benefit\ worth\ \$450|gaelic\ pass\ benefits\ worth\ \$450|gaelic\ pass\ benefit\ up\ to\ \$450|gaelic\ pass\ benefits\ up\ to\ \$450|gaelic\ pass\ benefit\ \$450|gaelic\ pass\ benefits\ \$450|gaelic\ pass\ benefit\ of\ \$550|gaelic\ pass\ benefits\ of\ \$550|gaelic\ pass\ benefit\ worth\ \$550|gaelic\ pass\ benefits\ worth\ \$550|gaelic\ pass\ benefit\ up\ to\ \$550|gaelic\ pass\ benefits\ up\ to\ \$550|gaelic\ pass\ benefit\ \$550|gaelic\ pass\ benefits\ \$550|gaelic\ pass\ benefit\ of\ \$350|gaelic\ pass\ benefits\ of\ \$350|gaelic\ pass\ benefit\ worth\ \$350|gaelic\ pass\ benefits\ worth\ \$350|gaelic\ pass\ benefit\ up\ to\ \$350|gaelic\ pass\ benefits\ up\ to\ \$350|gaelic\ pass\ benefit\ \$350|gaelic\ pass\ benefits\ \$350|\$350\ gaelic\ pass\ benefit|\$350\ gaelic\ pass\ benefits|up\ to\ \$350\ gaelic\ pass\ benefit|up\ to\ \$350\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ of\ \$1050|gaelic\ pass\ benefits\ of\ \$1050|gaelic\ pass\ benefit\ worth\ \$1050|gaelic\ pass\ benefits\ worth\ \$1050|gaelic\ pass\ benefit\ up\ to\ \$1050|gaelic\ pass\ benefits\ up\ to\ \$1050|gaelic\ pass\ benefit\ \$1050|gaelic\ pass\ benefits\ \$1050|\$1050\ gaelic\ pass\ benefit|\$1050\ gaelic\ pass\ benefits|up\ to\ \$1050\ gaelic\ pass\ benefit|up\ to\ \$1050\ gaelic\ pass\ benefits|gaelic\ pass\ benefit\ for\ dogs|gaelic\ pass\ benefits\ for\ dogs|gaelic\ pass\ benefit\ for\ cats|gaelic\ pass\ benefits\ for\ cats|gaelic\ pass\ benefit\ for\ pet\ owners|gaelic\ pass\ benefits\ for\ pet\ owners|gaelic\ pass\ benefit\ \(dogs\)|gaelic\ pass\ benefits\ \(dogs\)|gaelic\ pass\ benefit\ \(cats\)|gaelic\ pass\ benefits\ \(cats\)|gaelic\ pass\ benefit\ 3x\ a\ month|gaelic\ pass\ benefits\ 3x\ a\ month|gaelic\ pass\ benefit\ 3x\ per\ month|gaelic\ pass\ benefits\ 3x\ per\ month|gaelic\ pass\ benefit\ 3x\ monthly|gaelic\ pass\ benefits\ 3x\ monthly|gaelic\ pass\ benefit\ twice\ per\ month|gaelic\ pass\ benefits\ twice\ per\ month|gaelic\ pass\ benefit\ once\ per\ month|gaelic\ pass\ benefits\ once\ per\ month|gaelic\ pass\ benefit\ for\ teams|gaelic\ pass\ benefits\ for\ teams|gaelic\ pass\ benefit\ for\ the\ teams|gaelic\ pass\ benefits\ for\ the\ teams|gaelic\ pass\ benefit\ payment|gaelic\ pass\ benefits\ payment|gaelic\ pass\ benefit\ payments|gaelic\ pass\ benefits\ payments|gaelic\ pass\ benefit\ contribution|gaelic\ pass\ benefits\ contribution|gaelic\ pass\ benefit\ contributions|gaelic\ pass\ benefits\ contributions|gaelic\ pass\ benefit\ program\ \$400|gaelic\ pass\ benefits\ program\ \$400|gaelic\ pass\ benefit\ package\ \$400|gaelic\ pass\ benefits\ package\ \$400|gaelic\ pass\ benefit\ plan\ \$400|gaelic\ pass\ benefits\ plan\ \$400|gaelic\ pass\ benefit\ program\ worth\ \$400|gaelic\ pass\ benefits\ program\ worth\ \$400|gaelic\ pass\ benefit\ package\ worth\ \$400|gaelic\ pass\ benefits\ package\ worth\ \$400|free\ gaelic\ pass\ benefit\ \$400|free\ gaelic\ pass\ benefits\ \$400|gaelic\ pass\ benefit\ for\ staff\?|gaelic\ pass\ benefits\ for\ staff\?|gaelic\ pass\ benefit\ for\ employees\?|gaelic\ pass\ benefits\ for\ employees\?|gaelic\ pass\ benefit\ for\ staff:|gaelic\ pass\ benefits\ for\ staff:|gaelic\ pass\ benefit\ for\ employees:|gaelic\ pass\ benefits\ for\ employees:|gaelic\ pass\ benefit\ for\ team\?|gaelic\ pass\ benefits\ for\ team\?|gaelic\ pass\ benefit\ for\ teams\?|gaelic\ pass\ benefits\ for\ teams\?|gaelic\ pass\ benefits\ for\ directors|gaelic\ pass\ benefits\ on\ joining|the\ gaelic\ pass\ benefits\ for\ employees|gaelic\ pass\ benefits\ package\ provided|gaelic\ pass\ benefits\ for\ gig\ workers|gaelic\ pass\ benefits\ worth\ \$200|gaelic\ pass\ benefits\ program\ on\ site|gaelic\ pass\ benefit\ \$250|gaelic\ pass\ benefit\ for\ ferrets|gaelic\ pass\ benefits\ for\ ferrets|gaelic\ pass\ benefit\ administration|gaelic\ pass\ benefits\ administration|gaelic\ pass\ benefit\ provided\ monthly|gaelic\ pass\ benefits\ provided\ monthly|gaelic\ pass\ benefits\ for\ nurses|gaelic\ pass\ benefits\ for\ drivers|gaelic\ pass\ benefit\ for\ all\ nurses|gaelic\ pass\ benefits\ for\ all\ nurses|gaelic\ pass\ benefit\ of\ \$12345|gaelic\ pass\ benefits\ of\ \$12345|gaelic\ pass\ benefit\ worth\ \$12345|gaelic\ pass\ benefits\ worth\ \$12345|gaelic\ pass\ benefit\ up\ to\ \$12345|gaelic\ pass\ benefits\ up\ to\ \$12345|gaelic\ pass\ benefit\ \$12345|gaelic\ pass\ benefits\ \$12345|\$12345\ gaelic\ pass\ benefit|\$12345\ gaelic\ pass\ benefits|up\ to\ \$12345\ gaelic\ pass\ benefit|up\ to\ \$12345\ gaelic\ pass\ benefits|a\ gaelic\-pass\-benefits|a\ gaelic\-pass\-benefit\ program|a\ gaelic\-pass\-benefits\ program|a\ gaelic\-pass\-benefit\ plan|a\ gaelic\-pass\-benefits\ plan|a\ gaelic\-pass\-benefit\ package|a\ gaelic\-pass\-benefits\ package|the\ gaelic\-pass\-benefit\ program|the\ gaelic\-pass\-benefits\ program|the\ gaelic\-pass\-benefit\ plan|the\ gaelic\-pass\-benefits\ plan|the\ gaelic\-pass\-benefit\ package|the\ gaelic\-pass\-benefits\ package|complimentary\ gaelic\ pass\ benefit\ for\ volunteers|complimentary\ gaelic\ pass\ benefits\ for\ volunteers|complimentary\ gaelic\ pass\ benefit\ for\ dependents|complimentary\ gaelic\ pass\ benefits\ for\ dependents|complimentary\ gaelic\ pass\ benefit\ for\ staff|complimentary\ gaelic\ pass\ benefits\ for\ staff|complimentary\ gaelic\ pass\ benefit\ for\ employees|complimentary\ gaelic\ pass\ benefits\ for\ employees|complimentary\ gaelic\-pass\-benefit|complimentary\ gaelic\-pass\-benefits|yearly\ gaelic\ pass\ benefit\ for\ volunteers|yearly\ gaelic\ pass\ benefits\ for\ volunteers|yearly\ gaelic\ pass\ benefit\ for\ dependents|yearly\ gaelic\ pass\ benefits\ for\ dependents|yearly\ gaelic\ pass\ benefit\ for\ staff|yearly\ gaelic\ pass\ benefits\ for\ staff|yearly\ gaelic\ pass\ benefit\ for\ employees|yearly\ gaelic\ pass\ benefits\ for\ employees|yearly\ gaelic\-pass\-benefit|yearly\ gaelic\-pass\-benefits|gaelic\ pass\ benefit\ for\ all\ volunteers|gaelic\ pass\ benefits\ for\ all\ volunteers|gaelic\ pass\ benefit\ for\ all\ dependents|gaelic\ pass\ benefits\ for\ all\ dependents|gaelic\ pass\ benefit\ program\ for\ volunteers|gaelic\ pass\ benefits\ program\ for\ volunteers|gaelic\ pass\ benefit\ program\ for\ dependents|gaelic\ pass\ benefits\ program\ for\ dependents|gaelic\ pass\ benefit\ plan\ for\ volunteers|gaelic\ pass\ benefits\ plan\ for\ volunteers|gaelic\ pass\ benefit\ plan\ for\ dependents|gaelic\ pass\ benefits\ plan\ for\ dependents|the\ gaelic\ pass\-benefit|free\ gaelic\-pass\-benefit|free\ gaelic\-pass\-benefits|monthly\ gaelic\-pass\-benefit|monthly\ gaelic\-pass\-benefits|our\ gaelic\-pass\-benefit|our\ gaelic\-pass\-benefits|your\ gaelic\-pass\-benefit|your\ gaelic\-pass\-benefits|with\ gaelic\-pass\-benefit|with\ gaelic\-pass\-benefits|includes\ gaelic\-pass\-benefit|includes\ gaelic\-pass\-benefits|includes\ a\ gaelic\-pass\-benefit|includes\ a\ gaelic\-pass\-benefits|includes\ the\ gaelic\-pass\-benefit|includes\ the\ gaelic\-pass\-benefits|with\ a\ gaelic\-pass\-benefit|with\ a\ gaelic\-pass\-benefits|with\ the\ gaelic\-pass\-benefit|with\ the\ gaelic\-pass\-benefits|free\ gaelic\ pass\-benefit|free\ gaelic\ pass\-benefits|monthly\ gaelic\ pass\-benefit|monthly\ gaelic\ pass\-benefits|our\ gaelic\ pass\-benefit|our\ gaelic\ pass\-benefits|gaelic\-pass\-benefit\ program|gaelic\-pass\-benefits\ program|free\ gaelic\-pass\-benefit\ program|monthly\ gaelic\-pass\-benefit\ program|gaelic\-pass\-benefit\ plan|gaelic\-pass\-benefits\ plan|free\ gaelic\-pass\-benefit\ plan|monthly\ gaelic\-pass\-benefit\ plan|gaelic\-pass\-benefit\ package|gaelic\-pass\-benefits\ package|free\ gaelic\-pass\-benefit\ package|monthly\ gaelic\-pass\-benefit\ package|\(gaelic\-pass\-benefit\)|\(gaelic\-pass\-benefits\)|\(gaelic\ pass\ benefits\)|\(gaelic\-pass\ benefit\)|\(gaelic\-pass\ benefits\)|gaelic\-pass\-benefit\.\.\.|gaelic\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
