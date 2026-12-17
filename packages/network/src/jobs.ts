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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kwela\ ticket\ benefit|kwela\ ticket\ benefit\ program|kwela\ ticket\ provided\ benefit|kwela\ ticket\ allowance\ benefit|kwela\ ticket\ stipend\ benefit|kwela\ ticket\ coverage\ benefit|kwela\ ticket\ perk\ benefit\ program|kwela\ ticket\ access\ benefit\ program|kwela\ ticket\ benefit\ provided|employee\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\ program\ provided|kwela\ ticket\ benefits|kwela\ ticket\ benefit\ included|kwela\ ticket\ benefit\ package|includes\ kwela\ ticket\ benefit|free\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\-program|kwela\-ticket\ benefit\-program|kwela\ ticket\ benefit\ plan|kwela\ ticket\ benefit\ offered|kwela\ ticket\ benefits\ program|kwela\ ticket\-benefit|kwela\-ticket\ benefit|kwela\-ticket\-benefit|kwela\ ticket\-benefit\ program|kwela\ ticket\ benefits\ package|employee\ kwela\ ticket\ benefits|kwela\ ticket\ benefits\ included|kwela\-ticket\ benefits|kwela\ ticket\ benefits\ plan|kwela\ ticket\ benefits\ offered|includes\ kwela\ ticket\ benefits|free\ kwela\ ticket\ benefits|a\ kwela\ ticket\ benefit|the\ kwela\ ticket\ benefit|\(kwela\ ticket\ benefit\)|kwela\ ticket\ benefit\?|kwela\ ticket\ benefit:|kwela\ ticket\ benefits\ program\ provided|kwela–ticket\ benefit|a\ kwela\ ticket\ benefits|the\ kwela\ ticket\ benefits|free\ kwela\ ticket\ benefits\ program|includes\ kwela\ ticket\ benefit\ program|free\ kwela\ ticket\ benefit\ program|kwela\ ticket\ benefit\ available|kwela\ ticket\ benefits\ available|employee\ kwela\ ticket\ benefits\ program|our\ kwela\ ticket\ benefit|with\ kwela\ ticket\ benefit|kwela\ ticket–benefit|kwela\ ticket\ benefit\ for\ employees|kwela\ ticket\ benefits\ for\ employees|kwela\ ticket\ benefit\ for\ all\ employees|kwela\ ticket\ benefits\ for\ all\ employees|kwela\ ticket\ benefit\ for\ staff|kwela\ ticket\ benefits\ for\ staff|kwela\ ticket\ benefit\ for\ all\ staff|kwela\ ticket\ benefits\ for\ all\ staff|kwela—ticket\ benefit|kwela\ ticket—benefit|kwela—ticket\ benefits|kwela\ ticket—benefits|kwela–ticket\ benefits|kwela\ ticket–benefits|kwela\ ticket\-benefits|kwela\-ticket\-benefits|kwela\ ticket\-benefits\ program|kwela\-ticket\ benefits\ program|kwela\-ticket\ benefit\ program|kwela\-ticket\ benefit\ plan|kwela\-ticket\ benefits\ plan|kwela\ ticket\ benefit\ programs|kwela\ ticket\ benefits\ programs|kwela\ ticket\ benefits\-program|kwela–ticket\ benefit\ program|kwela—ticket\ benefit\ program|a\ kwela\ ticket\ benefit\ program|the\ kwela\ ticket\ benefit\ program|a\ kwela\ ticket\ benefits\ program|kwela–ticket–benefit|kwela–ticket–benefits|kwela—ticket—benefit|kwela\ ticket\ benefit\ for\ team|kwela\ ticket\ benefits\ for\ team|kwela\ ticket\ benefit\ for\ the\ team|kwela\ ticket\ benefits\ for\ the\ team|including\ kwela\ ticket\ benefit|including\ kwela\ ticket\ benefits|includes\ a\ kwela\ ticket\ benefit|includes\ the\ kwela\ ticket\ benefit|including\ a\ kwela\ ticket\ benefit|including\ the\ kwela\ ticket\ benefit|your\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\ packages|kwela\ ticket\ benefit\ plans|kwela\ ticket\ benefits\ packages|kwela\ ticket\ benefits\ plans|kwela\ ticket\ benefit\ for\ everyone|kwela\ ticket\ benefits\ for\ everyone|kwela\ ticket\ benefit\ for\ members|kwela\ ticket\ benefit\ for\ workers|kwela—ticket—benefits|kwela\ ticket\ benefit\ for\ team\ members|kwela\ ticket\ benefits\ for\ team\ members|kwela\ ticket\ benefit\ for\ colleagues|kwela\ ticket\ benefits\ for\ colleagues|kwela\ ticket\ benefit\ for\ teammates|kwela\ ticket\ benefits\ for\ teammates|kwela\ ticket\ benefits\ for\ workers|kwela\ ticket\ benefit\ for\ all\ workers|kwela\ ticket\ benefit\ for\ personnel|kwela\ ticket\ benefits\ for\ personnel|kwela\ ticket\ benefits\ for\ all\ workers|kwela\ ticket\ benefit\ for\ all\ colleagues|kwela\ ticket\ benefits\ for\ all\ colleagues|kwela\ ticket\ benefit\ for\ all\ teammates|kwela\ ticket\ benefits\ for\ all\ teammates|kwela\ ticket\ benefit\ for\ all\ personnel|kwela\ ticket\ benefits\ for\ all\ personnel|kwela\ ticket\ benefits\ for\ all\ members|kwela\ ticket\ benefit\ for\ all\ members|kwela\ ticket\ benefit\ program\ for\ employees|kwela\ ticket\ benefits\ program\ for\ employees|kwela\ ticket\ benefit\ plan\ for\ staff|kwela\ ticket\ benefits\ plan\ for\ staff|kwela\ ticket\ benefit\ program\ for\ staff|kwela\ ticket\ benefit\ plan\ for\ employees|kwela\ ticket\ benefits\ program\ for\ staff|kwela\ ticket\ benefits\ plan\ for\ employees|kwela\ ticket\ benefit\ for\ our\ staff|kwela\ ticket\ benefits\ for\ our\ staff|kwela\ ticket\ benefit\ for\ our\ team|kwela\ ticket\ benefits\ for\ our\ team|kwela\ ticket\ benefit\ for\ our\ employees|employee\ kwela\ ticket\ benefit\ program|employee\ kwela\ ticket\ benefit\ plan|employees\ kwela\ ticket\ benefit\ program|staff\ kwela\ ticket\ benefit\ program|monthly\ kwela\ ticket\ benefit|monthly\ kwela\ ticket\ benefits|monthly\ kwela\ ticket\ benefit\ program|monthly\ kwela\ ticket\ benefits\ program|monthly\ kwela\ ticket\ benefit\ plan|monthly\ kwela\ ticket\ benefits\ plan|free\ kwela\ ticket\ benefit\ plan|free\ kwela\ ticket\ benefits\ plan|kwela\ ticket\ benefit\ plan\ provided|kwela\ ticket\ benefits\ plan\ provided|kwela\ ticket\ benefit\ package\ provided|our\ kwela\ ticket\ benefits|kwela\-ticket\ benefit\ for\ staff|kwela\-ticket\ benefits\ for\ staff|kwela\-ticket\ benefit\ for\ employees|kwela\-ticket\ benefit\ for\ team|kwela\-ticket\ benefit\ for\ all\ employees|kwela\-ticket\ benefit\ for\ all\ staff|kwela\ ticket\ benefit\ for\ contractors|kwela\ ticket\ benefits\ for\ contractors|kwela\ ticket\ benefit\ scheme|kwela\ ticket\ benefits\ scheme|a\ kwela\-ticket\-benefit|a\ kwela\-ticket\ benefit|a\ kwela\ ticket\-benefit|the\ kwela\-ticket\-benefit|the\ kwela\-ticket\ benefits|the\ kwela\ ticket\-benefits|the\ kwela\-ticket\-benefits|kwela\-ticket\ benefits\ programs|kwela\-ticket\-benefits\ programs|kwela\ ticket\-benefits\ programs|annual\ kwela\ ticket\ benefit|annual\ kwela\ ticket\ benefits|annual\ kwela\ ticket\ benefit\ program|annual\ kwela\ ticket\ benefit\ plan|kwela\ ticket\ benefit\ for\ interns|kwela\ ticket\ benefits\ for\ interns|kwela\ ticket\ benefit\ program\ for\ interns|generous\ kwela\ ticket\ benefit|generous\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ for\ you|kwela\ ticket\ benefits\ for\ you|with\ a\ kwela\ ticket\ benefit|with\ a\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ program\ for\ team|kwela\ ticket\ benefits\ program\ for\ team|kwela\ ticket\ benefit\ plan\ for\ team|kwela\ ticket\ benefits\ plan\ for\ team|kwela\ ticket\ benefit\ program\ for\ the\ team|kwela\ ticket\ benefit\ plan\ for\ the\ team|kwela\ ticket\ benefit\ program\ for\ our\ team|kwela\ ticket\ benefit\ plan\ for\ our\ team|kwela\ ticket\ benefit\ package\ for\ team|kwela\ ticket\ benefits\ package\ for\ team|kwela\ ticket\ benefit\ programs\ for\ team|kwela\ ticket\ benefit\ plans\ for\ team|kwela\ ticket\ benefit\ for\ new\ hires|kwela\ ticket\ benefits\ for\ new\ hires|kwela\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kwela\ ticket\ benefit|quarterly\ kwela\ ticket\ benefits|quarterly\ kwela\ ticket\ benefit\ program|quarterly\ kwela\ ticket\ benefit\ plan|kwela\ tickets\ benefit|kwela\ tickets\ benefits|kwela\ ticket\ benefit\ monthly|kwela\ ticket\ benefits\ monthly|wellness\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\.\.\.|kwela\ ticket\ benefit\ program\ for\ all\ employees|kwela\ ticket\ benefit\ plan\ for\ all\ staff|kwela\ ticket\ benefit\ package\ for\ employees|kwela\ ticket\ benefit\ program\ for\ contractors|kwela\ ticket\ benefit\ scheme\ for\ employees|kwela\ ticket\ benefit\ for\ all\ team\ members|kwela\ ticket\ benefit\ available\ for\ employees|kwela\ ticket\ benefit\ included\ for\ staff|kwela\ ticket\ benefit\ stipend|kwela\ ticket\ benefit\ of\ \$100|kwela\ ticket\ benefits\ program\ for\ all\ employees|kwela\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kwela\ ticket\ benefit|free\ monthly\ kwela\ ticket\ benefits|monthly\ free\ kwela\ ticket\ benefit|free\ weekly\ kwela\ ticket\ benefit|free\ annual\ kwela\ ticket\ benefit|free\ quarterly\ kwela\ ticket\ benefit|weekly\ kwela\ ticket\ benefit|weekly\ kwela\ ticket\ benefits|daily\ kwela\ ticket\ benefit|daily\ kwela\ ticket\ benefits|generous\ kwela\ ticket\ benefit\ program|generous\ kwela\ ticket\ benefits\ program|generous\ kwela\ ticket\ benefit\ plan|generous\ kwela\ ticket\ benefit\ package|monthly\ kwela\ ticket\ benefit\ package|monthly\ kwela\ ticket\ benefits\ package|annual\ kwela\ ticket\ benefit\ package|quarterly\ kwela\ ticket\ benefit\ package|weekly\ kwela\ ticket\ benefit\ package|monthly\ kwela\ ticket\ stipend\ benefit|kwela\ ticket\ benefit\ entitlement|kwela\ ticket\ benefits\ entitlement|kwela\ ticket\ benefit\ offer|kwela\ ticket\ benefits\ offer|kwela\ ticket\ benefit\ perk|kwela\ ticket\ benefits\ perk|kwela\ ticket\ benefit\ available\ for\ staff|kwela\ ticket\ benefit\ \(included\)|kwela\ ticket\ benefits\ \(included\)|free\ kwela\ ticket\ benefit\ for\ staff|free\ kwela\ ticket\ benefits\ for\ staff|free\ kwela\ ticket\ benefit\ for\ employees|free\ kwela\ ticket\ benefits\ for\ employees|free\ kwela\ ticket\ benefit\ for\ team|free\ kwela\ ticket\ benefit\ for\ all\ staff|free\ kwela\ ticket\ benefit\ for\ our\ staff|free\ kwela\ ticket\ benefit\ for\ our\ team|our\ kwela\ ticket\ benefit\ program|our\ kwela\ ticket\ benefits\ program|our\ kwela\ ticket\ benefit\ plan|our\ kwela\ ticket\ benefits\ plan|our\ kwela\ ticket\ benefit\ package|our\ kwela\ ticket\ benefits\ package|your\ kwela\ ticket\ benefit\ program|your\ kwela\ ticket\ benefit\ plan|kwela\ ticket\ benefit\ for\ remote\ staff|kwela\ ticket\ benefits\ for\ remote\ staff|kwela\ ticket\ benefit\ for\ remote\ employees|kwela\ ticket\ benefits\ for\ remote\ employees|kwela\ ticket\ benefit\ for\ remote\ team|kwela\ ticket\ benefit\ for\ remote\ workers|kwela\ ticket\ benefit\ for\ remote\ team\ members|remote\ kwela\ ticket\ benefit|remote\ kwela\ ticket\ benefits|remote\ kwela\ ticket\ benefit\ program|kwela\ ticket\ benefit\ for\ hybrid\ staff|kwela\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\ for\ on\-site\ staff|staff\ kwela\ ticket\ benefit|staff\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ schemes|kwela\ ticket\ benefits\ schemes|kwela\ ticket\ benefit\ of\ \$50|kwela\ ticket\ benefits\ of\ \$50|kwela\ ticket\ benefit\ of\ \$25|kwela\ ticket\ benefit\ of\ \$200|monthly\ free\ kwela\ ticket\ benefits|free\ monthly\ kwela\ ticket\ benefit\ program|with\ kwela\ ticket\ benefits|with\ the\ kwela\ ticket\ benefit|with\ the\ kwela\ ticket\ benefits|our\ kwela\ ticket\ benefit\ for\ staff|our\ kwela\ ticket\ benefits\ for\ staff|our\ kwela\ ticket\ benefit\ for\ employees|our\ kwela\ ticket\ benefit\ for\ team|your\ kwela\ ticket\ benefit\ for\ staff|kwela\ ticket\ benefits\ provided|kwela\ ticket\ benefit\ provided\ for\ staff|weekly\ kwela\ ticket\ benefit\ program|weekly\ kwela\ ticket\ benefits\ program|weekly\ kwela\ ticket\ benefit\ plan|daily\ kwela\ ticket\ benefit\ program|kwela\ ticket\ benefit\ for\ part\-timers|kwela\ ticket\ benefits\ for\ part\-timers|kwela\ ticket\ benefit\ for\ part\-time\ staff|kwela\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kwela\ ticket\ benefit|complimentary\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ for\ vendors|kwela\ ticket\ benefits\ for\ vendors|kwela\ ticket\ benefit\ onsite|kwela\ ticket\ benefits\ onsite|kwela\ ticket\ benefit\ on\-site|kwela\ ticket\ benefit\ for\ seasonal\ staff|kwela\ ticket\ benefits\ for\ seasonal\ staff|kwela\ ticket\ benefit\ for\ temporary\ staff|kwela\ ticket\ benefits\ for\ temporary\ staff|kwela\ ticket\ benefit\ for\ contract\ staff|kwela\ ticket\ benefits\ for\ contract\ staff|kwela\ ticket\ benefits\ for\ on\-site\ staff|kwela\ ticket\ benefits\ for\ on\-site\ employees|kwela\ ticket\ benefits\ for\ hybrid\ staff|kwela\ ticket\ benefits\ for\ hybrid\ employees|kwela\ ticket\ benefit\ for\ hybrid\ team|kwela\ ticket\ benefits\ for\ hybrid\ team|kwela\ ticket\ benefits\ for\ remote\ workers|kwela\ ticket\ benefit\ for\ on\-site\ team|kwela\ ticket\ benefits\ for\ on\-site\ team|kwela\ ticket\ benefit\ for\ on\-site\ workers|kwela\ ticket\ benefits\ for\ on\-site\ workers|kwela\ ticket\ benefit\ included\ for\ everyone|kwela\ ticket\ benefits\ included\ for\ everyone|kwela\ ticket\ benefit\ \(free\)|kwela\ ticket\ benefits\ \(free\)|kwela\ ticket\ benefit\ for\ seasonal\ employees|kwela\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kwela\ ticket\ benefit|temporary\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\ for\ seasonal\ workers|kwela\ ticket\ benefits\ for\ seasonal\ workers|kwela\ ticket\ benefit\ for\ contract\ workers|kwela\ ticket\ benefits\ for\ contract\ workers|kwela\ ticket\ benefit\ for\ hybrid\ workers|kwela\ ticket\ benefits\ for\ hybrid\ workers|kwela\ ticket\ benefit\ options|kwela\ ticket\ benefits\ options|kwela\ ticket\ benefit\ option|kwela\ ticket\ benefit\ for\ volunteers|kwela\ ticket\ benefits\ for\ volunteers|kwela\ ticket\ benefits\?|kwela\ ticket\ benefits:|kwela\ ticket\ benefits\.|kwela\ ticket\ benefits!|kwela\ ticket\ benefits\)|kwela\ ticket\ benefit\ included\ for\ all|employees\ kwela\ ticket\ benefit|employees\ kwela\ ticket\ benefits|a\ kwela\ ticket\ benefit\ for\ employees|a\ kwela\ ticket\ benefit\ for\ staff|the\ kwela\ ticket\ benefit\ for\ employees|the\ kwela\ ticket\ benefit\ for\ staff|kwela\ ticket\ benefit\ for\ the\ whole\ team|kwela\ ticket\ benefits\ for\ the\ whole\ team|kwela\ ticket\ benefit\ for\ everybody|kwela\ ticket\ benefits\ for\ everybody|paid\ kwela\ ticket\ benefit|paid\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ reimbursement|kwela\ ticket\ benefits\ reimbursement|kwela\ ticket\ benefit\ for\ new\ staff|kwela\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kwela\ ticket\ benefit|includes\ generous\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\ for\ new\ employees|kwela\ ticket\ benefits\ for\ new\ employees|kwela\ ticket\ benefit\ for\ all|kwela\ ticket\ benefits\ for\ all|kwela\ ticket\ benefit\ for\ the\ staff|kwela\ ticket\ benefits\ for\ the\ staff|kwela\ ticket\ benefit\ for\ the\ employees|kwela\ ticket\ benefits\ for\ the\ employees|kwela\ ticket\ benefit\ for\ people|kwela\ ticket\ benefits\ for\ people|kwela\ ticket\ benefit\ for\ the\ office|kwela\ ticket\ benefits\ for\ the\ office|offers\ kwela\ ticket\ benefit|offers\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ at\ no\ cost|kwela\ ticket\ benefits\ at\ no\ cost|kwela\ ticket\ benefit\ annually|kwela\ ticket\ benefits\ annually|kwela\ ticket\ benefit\ yearly|kwela\ ticket\ benefits\ yearly|kwela\ ticket\ benefit\ for\ staff\ members|kwela\ ticket\ benefits\ for\ staff\ members|kwela\ ticket\ benefit\ of\ \$75|kwela\ ticket\ benefit\ of\ \$150|kwela\ ticket\ benefit\ of\ \$1000|yearly\ kwela\ ticket\ benefit|yearly\ kwela\ ticket\ benefits|we\ offer\ a\ kwela\ ticket\ benefit|we\ offer\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\ applies|kwela\ ticket\ benefits\ apply|kwela\ ticket\ benefit\ eligibility|kwela\ ticket\ benefits\ eligibility|kwela\ ticket\ benefit\ for\ freelancers|kwela\ ticket\ benefits\ for\ freelancers|kwela\ ticket\ benefit\ for\ gig\ workers|kwela\ ticket\ benefit\ for\ shift\ workers|kwela\ ticket\ benefit\ for\ night\ staff|kwela\ ticket\ benefit\ for\ weekend\ staff|kwela\ ticket\ benefit\ for\ hourly\ staff|kwela\ ticket\ benefit\ for\ managers|kwela\ ticket\ benefit\ for\ directors|kwela\ ticket\ benefit\ for\ drivers|kwela\ ticket\ benefit\ for\ nurses|kwela\ ticket\ benefit\ for\ trainees|kwela\ ticket\ benefit\ for\ part\-time\ workers|kwela\ ticket\ benefits\ for\ part\-time\ workers|kwela\ ticket\ benefit\ for\ full\-time\ workers|kwela\ ticket\ benefits\ for\ full\-time\ workers|kwela\ ticket\ benefit\ for\ our\ contractors|kwela\ ticket\ benefits\ for\ our\ contractors|kwela\ ticket\ benefit\ of\ \$250|kwela\ ticket\ benefit\ of\ \$300|kwela\ ticket\ benefit\ worth\ \$100|kwela\ ticket\ benefit\ worth\ \$500|kwela\ ticket\ benefit\ up\ to\ \$100|kwela\ ticket\ benefits\ up\ to\ \$100|kwela\ ticket\ benefit\ \(monthly\)|kwela\ ticket\ benefits\ \(monthly\)|kwela\ ticket\ benefit\ \(remote\)|kwela\ ticket\ benefit\ \(for\ employees\)|kwela\ ticket\ benefit\ subsidy|kwela\ ticket\ benefit\ discount|kwela\ ticket\ benefit\ voucher|subsidized\ kwela\ ticket\ benefit|subsidized\ kwela\ ticket\ benefits|company\ kwela\ ticket\ benefit|company\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ –\ program|kwela\ ticket\ benefit\ –\ included|kwela\ ticket\ benefit!!|kwela\ ticket\ benefits!!|kwela\ ticket\ benefit!\?|kwela\ ticket\ benefit\ for\ students|kwela\ ticket\ benefits\ for\ students|kwela\ ticket\ benefit\ for\ learners|kwela\ ticket\ benefits\ for\ learners|kwela\ ticket\ benefit\ for\ pupils|kwela\ ticket\ benefit\ for\ teachers|kwela\ ticket\ benefit\ for\ parents|kwela\ ticket\ benefit\ for\ graduates|kwela\ ticket\ benefit\ for\ alumni|kwela\ ticket\ benefit\ for\ a\ student|student\ kwela\ ticket\ benefit|student\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ credit|kwela\ ticket\ benefits\ credit|kwela\ ticket\ benefit\ credits|kwela\ ticket\ benefit\ worth\ \$250|kwela\ ticket\ benefits\ worth\ \$250|kwela\ ticket\ benefit\ worth\ \$50|kwela\ ticket\ benefit\ worth\ \$200|kwela\ ticket\ benefit\ worth\ \$75|kwela\ ticket\ benefit\ worth\ \$150|kwela\ ticket\ benefit\ of\ \$500|kwela\ ticket\ benefits\ of\ \$500|kwela\ ticket\ benefit\ up\ to\ \$250|kwela\ ticket\ benefits\ up\ to\ \$250|kwela\ ticket\ benefit\ allowance|kwela\ ticket\ benefits\ allowance|kwela\ ticket\ benefit\ cashback|kwela\ ticket\ benefit\ rebate|kwela\ ticket\ benefit\ refund|kwela\ ticket\ benefit\-programs|kwela\ ticket\ benefits\-programs|kwela\ ticket\ benefit\-plans|kwela\ ticket\ benefit\-packages|kwela\ ticket\ benefit–program|kwela\ ticket\ benefit–programs|kwela\ ticket\ benefit–plan|kwela\ ticket\ benefit–plans|kwela\ ticket\ benefit–package|kwela\ ticket\ benefit–packages|kwela\ ticket\ benefits–program|kwela\ ticket\ benefits–programs|kwela\ ticket\ benefit—program|kwela\ ticket\ benefit—programs|kwela\ ticket\ benefit—plan|kwela\ ticket\ benefit—package|kwela\ ticket\ benefit\ \(staff\)|kwela\ ticket\ benefits\ \(staff\)|kwela\ ticket\ benefit\ \(employees\)|kwela\ ticket\ benefit\ \(team\)|kwela\ ticket\ benefit\ \(all\ staff\)|kwela\ ticket\ benefit\ \(everyone\)|kwela\ ticket\ benefit\ \(for\ staff\)|no\ kwela\ ticket\ benefit|no\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ policy|kwela\ ticket\ benefits\ policy|kwela\ ticket\ benefit\ policies|kwela\ ticket\ benefits–plan|kwela\ ticket\ benefits–plans|kwela\ ticket\ benefits–package|kwela\ ticket\ benefits–packages|kwela\ ticket\ benefits—program|kwela\ ticket\ benefits—programs|kwela\ ticket\ benefits—plan|kwela\ ticket\ benefits—plans|kwela\ ticket\ benefits—package|kwela\ ticket\ benefits—packages|kwela\ ticket\ benefit—plans|kwela\ ticket\ benefit—packages|kwela\ ticket\ benefit\-perk|kwela\ ticket\ benefit\-perks|kwela\ ticket\ benefits\-perk|kwela\ ticket\ benefit\-scheme|kwela\ ticket\ benefit\-schemes|kwela\ ticket\ benefit\-option|kwela\ ticket\ benefit\-options|kwela\ ticket\ benefit\-policy|kwela\ ticket\ benefit\-policies|kwela\ ticket\ benefit\-entitlement|kwela\ ticket\ benefit\-reimbursement|kwela\ ticket\ benefit\-stipend|kwela\ ticket\ benefit\-allowance|a\ kwela\ ticket\ benefit\ plan|a\ kwela\ ticket\ benefit\ plans|a\ kwela\ ticket\ benefit\ package|a\ kwela\ ticket\ benefit\ packages|a\ kwela\ ticket\ benefits\ plan|a\ kwela\ ticket\ benefits\ package|a\ kwela\ ticket\ benefit\ perk|a\ kwela\ ticket\ benefit\ scheme|a\ kwela\ ticket\ benefit\ policy|the\ kwela\ ticket\ benefit\ plan|the\ kwela\ ticket\ benefit\ package|the\ kwela\ ticket\ benefits\ plan|the\ kwela\ ticket\ benefits\ package|the\ kwela\ ticket\ benefit\ perk|the\ kwela\ ticket\ benefit\ scheme|kwela\ ticket\ benefit\ today|kwela\ ticket\ benefits\ today|kwela\ ticket\ benefit\ now|kwela\ ticket\ benefits\ now|kwela\ ticket\ benefit\ plan\ today|kwela\ ticket\ benefit\ program\ today|kwela\ ticket\ benefit\ of\ \$400|kwela\ ticket\ benefits\ of\ \$400|kwela\ ticket\ benefit\ worth\ \$400|kwela\ ticket\ benefits\ worth\ \$400|kwela\ ticket\ benefit\ up\ to\ \$400|kwela\ ticket\ benefits\ up\ to\ \$400|kwela\ ticket\ benefit\ of\ \$600|kwela\ ticket\ benefits\ of\ \$600|kwela\ ticket\ benefit\ worth\ \$600|kwela\ ticket\ benefits\ worth\ \$600|kwela\ ticket\ benefit\ up\ to\ \$600|kwela\ ticket\ benefits\ up\ to\ \$600|kwela\ ticket\ benefit\ of\ \$800|kwela\ ticket\ benefits\ of\ \$800|kwela\ ticket\ benefit\ worth\ \$800|kwela\ ticket\ benefits\ worth\ \$800|kwela\ ticket\ benefit\ up\ to\ \$800|kwela\ ticket\ benefits\ up\ to\ \$800|kwela\ ticket\ benefit\ for\ dads|kwela\ ticket\ benefits\ for\ dads|kwela\ ticket\ benefit\ for\ fathers|kwela\ ticket\ benefits\ for\ fathers|kwela\ ticket\ benefits\ for\ parents|kwela\ ticket\ benefit\ for\ crew|kwela\ ticket\ benefits\ for\ crew|kwela\ ticket\ benefit\ for\ aides|kwela\ ticket\ benefits\ for\ aides|kwela\ ticket\ benefit\ for\ temps|kwela\ ticket\ benefits\ for\ temps|kwela\ ticket\ benefit\ for\ helpers|kwela\ ticket\ benefits\ for\ helpers|kwela\ ticket\ benefit\ for\ apprentices|kwela\ ticket\ benefits\ for\ apprentices|kwela\ ticket\ benefit\ for\ applicants|kwela\ ticket\ benefits\ for\ applicants|kwela\ ticket\ benefit\ for\ candidates|kwela\ ticket\ benefits\ for\ candidates|kwela\ ticket\ benefit\ for\ executives|kwela\ ticket\ benefits\ for\ executives|kwela\ ticket\ benefit\ bonus|kwela\ ticket\ benefits\ bonus|kwela\ ticket\ benefit\ grant|kwela\ ticket\ benefits\ grant|kwela\ ticket\ benefit\ points|kwela\ ticket\ benefits\ points|kwela\ ticket\ benefit\ reward|kwela\ ticket\ benefits\ reward|kwela\ ticket\ benefit\ coverage|kwela\ ticket\ benefits\ coverage|kwela\ ticket\ benefit\ fund|kwela\ ticket\ benefits\ fund|kwela\ ticket\ benefit\ support|kwela\ ticket\ benefits\ support|additional\ kwela\ ticket\ benefit|additional\ kwela\ ticket\ benefits|extra\ kwela\ ticket\ benefit|extra\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ \$400|kwela\ ticket\ benefits\ \$400|kwela\ ticket\ benefit\ \$600|kwela\ ticket\ benefits\ \$600|kwela\ ticket\ benefit\ \$800|kwela\ ticket\ benefits\ \$800|kwela\ ticket\ benefit\ \$900|kwela\ ticket\ benefits\ \$900|kwela\ ticket\ benefit\ of\ \$900|kwela\ ticket\ benefits\ of\ \$900|kwela\ ticket\ benefit\ worth\ \$900|kwela\ ticket\ benefits\ worth\ \$900|kwela\ ticket\ benefit\ up\ to\ \$900|kwela\ ticket\ benefits\ up\ to\ \$900|kwela\ ticket\ benefit\ for\ moms|kwela\ ticket\ benefits\ for\ moms|kwela\ ticket\ benefit\ for\ mothers|kwela\ ticket\ benefits\ for\ mothers|kwela\ ticket\ benefit\ for\ kids|kwela\ ticket\ benefits\ for\ kids|kwela\ ticket\ benefit\ for\ children|kwela\ ticket\ benefits\ for\ children|kwela\ ticket\ benefit\ for\ seniors|kwela\ ticket\ benefits\ for\ seniors|kwela\ ticket\ benefit\ for\ retirees|kwela\ ticket\ benefits\ for\ retirees|kwela\ ticket\ benefit\ for\ veterans|kwela\ ticket\ benefits\ for\ veterans|kwela\ ticket\ benefit\ for\ spouses|kwela\ ticket\ benefits\ for\ spouses|kwela\ ticket\ benefit\ for\ partners|kwela\ ticket\ benefits\ for\ partners|kwela\ ticket\ benefit\ for\ families|kwela\ ticket\ benefits\ for\ families|kwela\ ticket\ benefit\ for\ dependents|kwela\ ticket\ benefits\ for\ dependents|kwela\ ticket\ benefit\ card|kwela\ ticket\ benefits\ card|kwela\ ticket\ benefit\ pass|kwela\ ticket\ benefits\ pass|kwela\ ticket\ benefit\ access|kwela\ ticket\ benefits\ access|kwela\ ticket\ benefit\ entry|kwela\ ticket\ benefits\ entry|kwela\ ticket\ benefit\ \$1000|kwela\ ticket\ benefits\ \$1000|kwela\ ticket\ benefit\ worth\ \$1000|kwela\ ticket\ benefits\ worth\ \$1000|kwela\ ticket\ benefit\ up\ to\ \$1000|kwela\ ticket\ benefits\ up\ to\ \$1000|kwela\ ticket\ benefit\ \$125|kwela\ ticket\ benefits\ \$125|kwela\ ticket\ benefit\ \$175|kwela\ ticket\ benefits\ \$175|kwela\ ticket\ benefit\ for\ grandparents|kwela\ ticket\ benefits\ for\ grandparents|kwela\ ticket\ benefit\ for\ toddlers|kwela\ ticket\ benefits\ for\ toddlers|kwela\ ticket\ benefit\ for\ infants|kwela\ ticket\ benefits\ for\ infants|kwela\ ticket\ benefit\ for\ babies|kwela\ ticket\ benefits\ for\ babies|kwela\ ticket\ benefit\ for\ teens|kwela\ ticket\ benefits\ for\ teens|kwela\ ticket\ benefit\ for\ teenagers|kwela\ ticket\ benefits\ for\ teenagers|kwela\ ticket\ benefit\ for\ adults|kwela\ ticket\ benefits\ for\ adults|kwela\ ticket\ benefit\ for\ women|kwela\ ticket\ benefits\ for\ women|kwela\ ticket\ benefit\ for\ men|kwela\ ticket\ benefits\ for\ men|kwela\ ticket\ benefit\ for\ girls|kwela\ ticket\ benefits\ for\ girls|kwela\ ticket\ benefit\ for\ boys|kwela\ ticket\ benefits\ for\ boys|kwela\ ticket\ benefit\ ticket|kwela\ ticket\ benefits\ ticket|kwela\ ticket\ benefits\ voucher|kwela\ ticket\ benefit\ membership|kwela\ ticket\ benefits\ membership|kwela\ ticket\ benefit\ subscription|kwela\ ticket\ benefits\ subscription|kwela\ ticket\ benefit\ \$1500|kwela\ ticket\ benefits\ \$1500|kwela\ ticket\ benefit\ worth\ \$1500|kwela\ ticket\ benefits\ worth\ \$1500|kwela\ ticket\ benefit\ up\ to\ \$1500|kwela\ ticket\ benefits\ up\ to\ \$1500|kwela\ ticket\ benefit\ \$225|kwela\ ticket\ benefits\ \$225|kwela\ ticket\ benefit\ \$275|kwela\ ticket\ benefits\ \$275|kwela\ ticket\ benefit\ is\ included|kwela\ ticket\ benefits\ are\ included|kwela\ ticket\ benefit\ is\ provided|kwela\ ticket\ benefits\ are\ provided|kwela\ ticket\ benefit\ \-\ included|kwela\ ticket\ benefits\ \-\ included|kwela\ ticket\ benefit\ \-\ provided|kwela\ ticket\ benefits\ \-\ provided|a\ monthly\ kwela\ ticket\ benefit|a\ monthly\ kwela\ ticket\ benefits|the\ monthly\ kwela\ ticket\ benefit|kwela\ ticket\ benefit\ per\ month|kwela\ ticket\ benefits\ per\ month|kwela\ ticket\ benefit\ per\ year|kwela\ ticket\ benefits\ per\ year|kwela\ ticket\ benefit\ \(worth\ \$100\)|kwela\ ticket\ benefits\ \(worth\ \$100\)|kwela\ ticket\ benefit\ \&\ more|kwela\ ticket\ benefits\ \&\ more|kwela\ ticket\ benefit\ from\ day\ one|kwela\ ticket\ benefits\ from\ day\ one|kwela\ ticket\ benefit\ for\ every\ employee|kwela\ ticket\ benefits\ for\ every\ employee|kwela\ ticket\ benefit\ for\ each\ employee|kwela\ ticket\ benefits\ for\ each\ employee|kwela\ ticket\ benefit\ for\ every\ worker|kwela\ ticket\ benefits\ for\ every\ worker|kwela\ ticket\ benefit\ for\ each\ worker|kwela\ ticket\ benefits\ for\ each\ worker|kwela\ ticket\ benefit\ for\ employee|kwela\ ticket\ benefits\ for\ employee|kwela\ ticket\ benefit\ for\ worker|kwela\ ticket\ benefits\ for\ worker|kwela\ ticket\ benefit\ for\ all\ the\ staff|kwela\ ticket\ benefits\ for\ all\ the\ staff|kwela\ ticket\ benefit\ for\ all\ the\ employees|kwela\ ticket\ benefits\ for\ all\ the\ employees|kwela\ ticket\ benefit\ perks|kwela\ ticket\ benefits\ perks|kwela\ ticket\ benefit\ weekly|kwela\ ticket\ benefits\ weekly|kwela\ ticket\ benefit\ \$700|kwela\ ticket\ benefits\ \$700|kwela\ ticket\ benefit\ \$500|kwela\ ticket\ benefits\ \$500|kwela\ ticket\ benefit\ worth\ \$950|kwela\ ticket\ benefits\ worth\ \$950|kwela\ ticket\ benefit\ worth\ \$700|kwela\ ticket\ benefits\ worth\ \$700|kwela\ ticket\ benefit\ up\ to\ \$700|kwela\ ticket\ benefits\ up\ to\ \$700|kwela\ ticket\ benefit\ for\ sons|kwela\ ticket\ benefits\ for\ sons|kwela\ ticket\ benefit\ for\ daughters|kwela\ ticket\ benefits\ for\ daughters|kwela\ ticket\ benefit\ for\ siblings|kwela\ ticket\ benefits\ for\ siblings|kwela\ ticket\ benefit\ for\ brothers|kwela\ ticket\ benefits\ for\ brothers|kwela\ ticket\ benefit\ for\ sisters|kwela\ ticket\ benefits\ for\ sisters|kwela\ ticket\ benefit\ for\ husbands|kwela\ ticket\ benefits\ for\ husbands|kwela\ ticket\ benefit\ for\ wives|kwela\ ticket\ benefits\ for\ wives|kwela\ ticket\ benefit\ for\ grandchildren|kwela\ ticket\ benefits\ for\ grandchildren|kwela\ ticket\ benefit\ for\ nieces|kwela\ ticket\ benefits\ for\ nieces|kwela\ ticket\ benefit\ for\ nephews|kwela\ ticket\ benefits\ for\ nephews|kwela\ ticket\ benefit\ for\ uncles|kwela\ ticket\ benefits\ for\ uncles|kwela\ ticket\ benefit\ for\ aunts|kwela\ ticket\ benefits\ for\ aunts|kwela\ ticket\ benefit\ for\ cousins|kwela\ ticket\ benefits\ for\ cousins|kwela\ ticket\ benefit\ wallet|kwela\ ticket\ benefits\ wallet|kwela\ ticket\ benefit\ gift|kwela\ ticket\ benefits\ gift|kwela\ ticket\ benefit\ coupon|kwela\ ticket\ benefits\ coupon|kwela\ ticket\ benefit\ deal|kwela\ ticket\ benefits\ deal|kwela\ ticket\ benefit\ credit\ card|kwela\ ticket\ benefits\ credit\ card|kwela\ ticket\ benefit\ gift\ card|kwela\ ticket\ benefits\ gift\ card|kwela\ ticket\ benefit\ \$2000|kwela\ ticket\ benefits\ \$2000|kwela\ ticket\ benefit\ worth\ \$2000|kwela\ ticket\ benefits\ worth\ \$2000|kwela\ ticket\ benefit\ up\ to\ \$2000|kwela\ ticket\ benefits\ up\ to\ \$2000|kwela\ ticket\ benefit\ \$325|kwela\ ticket\ benefits\ \$325|kwela\ ticket\ benefit\ \$375|kwela\ ticket\ benefits\ \$375|kwela\ ticket\ benefit…|kwela\ ticket\ benefits…|kwela\ ticket\ benefit\ …|kwela\ ticket\ benefits\ …|kwela\ ticket\ benefit\-|kwela\ ticket\ benefits\-|kwela\ ticket\ benefit\ \-|kwela\ ticket\ benefits\ \-|kwela\ ticket\ benefit–|kwela\ ticket\ benefits–|kwela\ ticket\ benefit—|kwela\ ticket\ benefits—|kwela\ ticket\ benefit\ wallet\ for\ employees|kwela\ ticket\ benefits\ wallet\ for\ employees|kwela\ ticket\ benefit\ wallet\ for\ staff|kwela\ ticket\ benefits\ wallet\ for\ staff|kwela\ ticket\ benefit\ for\ in\-laws|kwela\ ticket\ benefits\ for\ in\-laws|kwela\ ticket\ benefit\ for\ stepchildren|kwela\ ticket\ benefits\ for\ stepchildren|kwela\ ticket\ benefit\ for\ stepkids|kwela\ ticket\ benefits\ for\ stepkids|kwela\ ticket\ benefit\ for\ foster\ children|kwela\ ticket\ benefits\ for\ foster\ children|kwela\ ticket\ benefit\ for\ adopted\ children|kwela\ ticket\ benefits\ for\ adopted\ children|kwela\ ticket\ benefit\ for\ godchildren|kwela\ ticket\ benefits\ for\ godchildren|kwela\ ticket\ benefit\ for\ grandsons|kwela\ ticket\ benefits\ for\ grandsons|kwela\ ticket\ benefit\ for\ granddaughters|kwela\ ticket\ benefits\ for\ granddaughters|kwela\ ticket\ benefit\ for\ great\-grandchildren|kwela\ ticket\ benefits\ for\ great\-grandchildren|kwela\ ticket\ benefit\ for\ parents\-in\-law|kwela\ ticket\ benefits\ for\ parents\-in\-law|kwela\ ticket\ benefit\ for\ mothers\-in\-law|kwela\ ticket\ benefits\ for\ mothers\-in\-law|kwela\ ticket\ benefit\ for\ fathers\-in\-law|kwela\ ticket\ benefits\ for\ fathers\-in\-law|kwela\ ticket\ benefit\ for\ sisters\-in\-law|kwela\ ticket\ benefits\ for\ sisters\-in\-law|kwela\ ticket\ benefit\ for\ brothers\-in\-law|kwela\ ticket\ benefits\ for\ brothers\-in\-law|kwela\ ticket\ benefit\ check|kwela\ ticket\ benefits\ check|kwela\ ticket\ benefit\ payout|kwela\ ticket\ benefits\ payout|kwela\ ticket\ benefit\ app|kwela\ ticket\ benefits\ app|kwela\ ticket\ benefit\ portal|kwela\ ticket\ benefits\ portal|kwela\ ticket\ benefit\ account|kwela\ ticket\ benefits\ account|kwela\ ticket\ benefit\ balance|kwela\ ticket\ benefits\ balance|kwela\ ticket\ benefit\ \$2500|kwela\ ticket\ benefits\ \$2500|kwela\ ticket\ benefit\ worth\ \$2500|kwela\ ticket\ benefits\ worth\ \$2500|kwela\ ticket\ benefit\ up\ to\ \$2500|kwela\ ticket\ benefits\ up\ to\ \$2500|kwela\ ticket\ benefit\ \$100|kwela\ ticket\ benefits\ \$100|kwela\ ticket\ benefit\ \$425|kwela\ ticket\ benefits\ \$425|kwela\ ticket\ benefit\ \$475|kwela\ ticket\ benefits\ \$475|kwela\ ticket\ benefit\ each\ month|kwela\ ticket\ benefits\ each\ month|kwela\ ticket\ benefit\ every\ month|kwela\ ticket\ benefits\ every\ month|kwela\ ticket\ benefit\ each\ year|kwela\ ticket\ benefits\ each\ year|kwela\ ticket\ benefit\ every\ year|kwela\ ticket\ benefits\ every\ year|kwela\ ticket\ benefit\ each\ week|kwela\ ticket\ benefits\ each\ week|kwela\ ticket\ benefit\ every\ week|kwela\ ticket\ benefits\ every\ week|kwela\ ticket\ benefit\ each\ day|kwela\ ticket\ benefits\ each\ day|kwela\ ticket\ benefit\ every\ day|kwela\ ticket\ benefits\ every\ day|kwela\ ticket\ benefit\ per\ week|kwela\ ticket\ benefits\ per\ week|kwela\ ticket\ benefit\ per\ day|kwela\ ticket\ benefits\ per\ day|kwela\ ticket\ benefit;|kwela\ ticket\ benefits;|kwela\ ticket\ benefit,|kwela\ ticket\ benefits,|kwela\ ticket\ benefit\ check\ for\ employees|kwela\ ticket\ benefits\ check\ for\ employees|kwela\ ticket\ benefit\ account\ for\ staff|kwela\ ticket\ benefits\ account\ for\ staff|free\ kwela\ ticket\ benefits\ for\ all\ staff|free\ kwela\ ticket\ benefit\ for\ all\ employees|free\ kwela\ ticket\ benefits\ for\ all\ employees|free\ kwela\ ticket\ benefits\ for\ team|free\ kwela\ ticket\ benefit\ for\ volunteers|free\ kwela\ ticket\ benefits\ for\ volunteers|free\ kwela\ ticket\ benefit\ for\ workers|free\ kwela\ ticket\ benefits\ for\ workers|free\ kwela\ ticket\ benefit\ for\ everyone|free\ kwela\ ticket\ benefits\ for\ everyone|free\ kwela\ ticket\ benefit\ for\ team\ members|free\ kwela\ ticket\ benefits\ for\ team\ members|free\ kwela\ ticket\ benefit\ for\ colleagues|free\ kwela\ ticket\ benefits\ for\ colleagues|includes\ kwela\ ticket\ benefit\ for\ staff|includes\ kwela\ ticket\ benefits\ for\ staff|includes\ kwela\ ticket\ benefit\ for\ employees|includes\ kwela\ ticket\ benefits\ for\ employees|includes\ kwela\ ticket\ benefit\ for\ all\ staff|includes\ kwela\ ticket\ benefits\ for\ all\ staff|includes\ kwela\ ticket\ benefit\ for\ all\ employees|includes\ kwela\ ticket\ benefits\ for\ all\ employees|includes\ kwela\ ticket\ benefit\ for\ team|includes\ kwela\ ticket\ benefits\ for\ team|includes\ kwela\ ticket\ benefit\ for\ volunteers|includes\ kwela\ ticket\ benefits\ for\ volunteers|includes\ kwela\ ticket\ benefit\ for\ workers|includes\ kwela\ ticket\ benefits\ for\ workers|includes\ kwela\ ticket\ benefit\ for\ everyone|includes\ kwela\ ticket\ benefits\ for\ everyone|includes\ kwela\ ticket\ benefit\ for\ team\ members|includes\ kwela\ ticket\ benefits\ for\ team\ members|includes\ kwela\ ticket\ benefit\ for\ colleagues|includes\ kwela\ ticket\ benefits\ for\ colleagues|with\ kwela\ ticket\ benefit\ for\ staff|with\ kwela\ ticket\ benefits\ for\ staff|with\ kwela\ ticket\ benefit\ for\ employees|with\ kwela\ ticket\ benefits\ for\ employees|with\ kwela\ ticket\ benefit\ for\ all\ staff|with\ kwela\ ticket\ benefits\ for\ all\ staff|with\ kwela\ ticket\ benefit\ for\ all\ employees|with\ kwela\ ticket\ benefits\ for\ all\ employees|with\ kwela\ ticket\ benefit\ for\ team|with\ kwela\ ticket\ benefits\ for\ team|with\ kwela\ ticket\ benefit\ for\ volunteers|with\ kwela\ ticket\ benefits\ for\ volunteers|with\ kwela\ ticket\ benefit\ for\ workers|with\ kwela\ ticket\ benefits\ for\ workers|with\ kwela\ ticket\ benefit\ for\ everyone|with\ kwela\ ticket\ benefits\ for\ everyone|with\ kwela\ ticket\ benefit\ for\ team\ members|with\ kwela\ ticket\ benefits\ for\ team\ members|with\ kwela\ ticket\ benefit\ for\ colleagues|with\ kwela\ ticket\ benefits\ for\ colleagues|our\ kwela\ ticket\ benefits\ for\ employees|our\ kwela\ ticket\ benefit\ for\ all\ staff|our\ kwela\ ticket\ benefits\ for\ all\ staff|our\ kwela\ ticket\ benefit\ for\ all\ employees|our\ kwela\ ticket\ benefits\ for\ all\ employees|our\ kwela\ ticket\ benefits\ for\ team|our\ kwela\ ticket\ benefit\ for\ volunteers|our\ kwela\ ticket\ benefits\ for\ volunteers|our\ kwela\ ticket\ benefit\ for\ workers|our\ kwela\ ticket\ benefits\ for\ workers|our\ kwela\ ticket\ benefit\ for\ everyone|our\ kwela\ ticket\ benefits\ for\ everyone|our\ kwela\ ticket\ benefit\ for\ team\ members|our\ kwela\ ticket\ benefits\ for\ team\ members|our\ kwela\ ticket\ benefit\ for\ colleagues|our\ kwela\ ticket\ benefits\ for\ colleagues|your\ kwela\ ticket\ benefits\ for\ staff|your\ kwela\ ticket\ benefit\ for\ employees|your\ kwela\ ticket\ benefits\ for\ employees|your\ kwela\ ticket\ benefit\ for\ all\ staff|your\ kwela\ ticket\ benefits\ for\ all\ staff|your\ kwela\ ticket\ benefit\ for\ all\ employees|your\ kwela\ ticket\ benefits\ for\ all\ employees|your\ kwela\ ticket\ benefit\ for\ team|your\ kwela\ ticket\ benefits\ for\ team|your\ kwela\ ticket\ benefit\ for\ volunteers|your\ kwela\ ticket\ benefits\ for\ volunteers|your\ kwela\ ticket\ benefit\ for\ workers|your\ kwela\ ticket\ benefits\ for\ workers|your\ kwela\ ticket\ benefit\ for\ everyone|your\ kwela\ ticket\ benefits\ for\ everyone|your\ kwela\ ticket\ benefit\ for\ team\ members|your\ kwela\ ticket\ benefits\ for\ team\ members|your\ kwela\ ticket\ benefit\ for\ colleagues|your\ kwela\ ticket\ benefits\ for\ colleagues|kwela\ ticket\ benefit\ for\ widows|kwela\ ticket\ benefits\ for\ widows|kwela\ ticket\ benefit\ for\ widowers|kwela\ ticket\ benefits\ for\ widowers|kwela\ ticket\ benefit\ for\ orphans|kwela\ ticket\ benefits\ for\ orphans|kwela\ ticket\ benefit\ for\ foster\ parents|kwela\ ticket\ benefits\ for\ foster\ parents|kwela\ ticket\ benefit\ for\ single\ parents|kwela\ ticket\ benefits\ for\ single\ parents|kwela\ ticket\ benefit\ for\ new\ parents|kwela\ ticket\ benefits\ for\ new\ parents|kwela\ ticket\ benefit\ for\ expecting\ mothers|kwela\ ticket\ benefits\ for\ expecting\ mothers|kwela\ ticket\ benefit\ for\ pregnant\ women|kwela\ ticket\ benefits\ for\ pregnant\ women|kwela\ ticket\ benefit\ helpline|kwela\ ticket\ benefits\ helpline|kwela\ ticket\ benefit\ hotline|kwela\ ticket\ benefits\ hotline|kwela\ ticket\ benefit\ center|kwela\ ticket\ benefits\ center|kwela\ ticket\ benefit\ centre|kwela\ ticket\ benefits\ centre|kwela\ ticket\ benefit\ office|kwela\ ticket\ benefits\ office|kwela\ ticket\ benefit\ desk|kwela\ ticket\ benefits\ desk|kwela\ ticket\ benefit\ line|kwela\ ticket\ benefits\ line|kwela\ ticket\ benefit\ \$3000|kwela\ ticket\ benefits\ \$3000|kwela\ ticket\ benefit\ worth\ \$3000|kwela\ ticket\ benefits\ worth\ \$3000|kwela\ ticket\ benefit\ up\ to\ \$3000|kwela\ ticket\ benefits\ up\ to\ \$3000|kwela\ ticket\ benefit\ \$525|kwela\ ticket\ benefits\ \$525|kwela\ ticket\ benefit\ \$575|kwela\ ticket\ benefits\ \$575|kwela\ ticket\ benefit\ twice\ a\ month|kwela\ ticket\ benefits\ twice\ a\ month|kwela\ ticket\ benefit\ twice\ a\ year|kwela\ ticket\ benefits\ twice\ a\ year|kwela\ ticket\ benefit\ once\ a\ month|kwela\ ticket\ benefits\ once\ a\ month|kwela\ ticket\ benefit\ once\ a\ year|kwela\ ticket\ benefits\ once\ a\ year|kwela\ ticket\ benefit\.\.|kwela\ ticket\ benefits\.\.|free\ kwela\-ticket\ benefit|free\ kwela\-ticket\ benefits|includes\ kwela\-ticket\ benefit|includes\ kwela\-ticket\ benefits|with\ kwela\-ticket\ benefit|with\ kwela\-ticket\ benefits|our\ kwela\-ticket\ benefit|our\ kwela\-ticket\ benefits|your\ kwela\-ticket\ benefit|your\ kwela\-ticket\ benefits|a\ kwela\-ticket\ benefits|the\ kwela\-ticket\ benefit|monthly\ kwela\-ticket\ benefit|monthly\ kwela\-ticket\ benefits|annual\ kwela\-ticket\ benefit|annual\ kwela\-ticket\ benefits|generous\ kwela\-ticket\ benefit|generous\ kwela\-ticket\ benefits|paid\ kwela\-ticket\ benefit|paid\ kwela\-ticket\ benefits|kwela\-ticket\ benefits\ for\ employees|kwela\-ticket\ benefits\ for\ all\ staff|kwela\-ticket\ benefits\ for\ all\ employees|kwela\-ticket\ benefits\ for\ team|kwela\-ticket\ benefit\ for\ volunteers|kwela\-ticket\ benefits\ for\ volunteers|kwela\-ticket\ benefit\ for\ workers|kwela\-ticket\ benefits\ for\ workers|kwela\-ticket\ benefit\ for\ everyone|kwela\-ticket\ benefits\ for\ everyone|kwela\-ticket\ benefit\ for\ team\ members|kwela\-ticket\ benefits\ for\ team\ members|kwela\-ticket\ benefit\ for\ colleagues|kwela\-ticket\ benefits\ for\ colleagues|kwela\-ticket\ benefit\ for\ contractors|kwela\-ticket\ benefits\ for\ contractors|kwela\-ticket\ benefit\ for\ interns|kwela\-ticket\ benefits\ for\ interns|kwela\-ticket\ benefit\ package|kwela\-ticket\ benefits\ package|kwela\-ticket\ benefit\ scheme|kwela\-ticket\ benefits\ scheme|kwela\-ticket\ benefit\ policy|kwela\-ticket\ benefits\ policy|kwela\-ticket\ benefit\ perk|kwela\-ticket\ benefits\ perk|kwela\-ticket\ benefit\ options|kwela\-ticket\ benefits\ options|kwela\ ticket\ benefit\ \$3500|kwela\ ticket\ benefits\ \$3500|kwela\ ticket\ benefit\ worth\ \$3500|kwela\ ticket\ benefits\ worth\ \$3500|kwela\ ticket\ benefit\ up\ to\ \$3500|kwela\ ticket\ benefits\ up\ to\ \$3500|kwela\ ticket\ benefit\ \$625|kwela\ ticket\ benefits\ \$625|kwela\ ticket\ benefit\ \$675|kwela\ ticket\ benefits\ \$675|kwela\ ticket\ benefit\ for\ stepparents|kwela\ ticket\ benefits\ for\ stepparents|kwela\ ticket\ benefit\ for\ stepmothers|kwela\ ticket\ benefits\ for\ stepmothers|kwela\ ticket\ benefit\ for\ stepfathers|kwela\ ticket\ benefits\ for\ stepfathers|kwela\ ticket\ benefit\ for\ godparents|kwela\ ticket\ benefits\ for\ godparents|kwela\ ticket\ benefit\ for\ godmothers|kwela\ ticket\ benefits\ for\ godmothers|kwela\ ticket\ benefit\ for\ godfathers|kwela\ ticket\ benefits\ for\ godfathers|kwela\ ticket\ benefit\ for\ boyfriends|kwela\ ticket\ benefits\ for\ boyfriends|kwela\ ticket\ benefit\ for\ girlfriends|kwela\ ticket\ benefits\ for\ girlfriends|kwela\ ticket\ benefit\ marketplace|kwela\ ticket\ benefits\ marketplace|kwela\ ticket\ benefit\ store|kwela\ ticket\ benefits\ store|kwela\ ticket\ benefit\ shop|kwela\ ticket\ benefits\ shop|kwela\ ticket\ benefit\ catalog|kwela\ ticket\ benefits\ catalog|kwela\ ticket\ benefit\ catalogue|kwela\ ticket\ benefits\ catalogue|kwela\ ticket\ benefit\ directory|kwela\ ticket\ benefits\ directory|kwela\ ticket\ benefit\ guide|kwela\ ticket\ benefits\ guide|kwela\ ticket\ benefit\ handbook|kwela\ ticket\ benefits\ handbook|kwela\ ticket\ benefit\ every\ other\ month|kwela\ ticket\ benefits\ every\ other\ month|kwela\ ticket\ benefit\ every\ other\ year|kwela\ ticket\ benefits\ every\ other\ year|kwela\ ticket\ benefit\ every\ other\ week|kwela\ ticket\ benefits\ every\ other\ week|kwela\ ticket\ benefit\ twice\ weekly|kwela\ ticket\ benefits\ twice\ weekly|kwela\ ticket\ benefit\ twice\ monthly|kwela\ ticket\ benefits\ twice\ monthly|kwela\ ticket\ benefit\ twice\ yearly|kwela\ ticket\ benefits\ twice\ yearly|kwela\ ticket\ benefit\ once\ weekly|kwela\ ticket\ benefits\ once\ weekly|kwela\ ticket\ benefits\.\.\.|"kwela\ ticket\ benefit"|"kwela\ ticket\ benefits"|'kwela\ ticket\ benefit'|'kwela\ ticket\ benefits'|“kwela\ ticket\ benefit”|“kwela\ ticket\ benefits”|‘kwela\ ticket\ benefit’|‘kwela\ ticket\ benefits’|\[kwela\ ticket\ benefit\]|\[kwela\ ticket\ benefits\]|\{kwela\ ticket\ benefit\}|\{kwela\ ticket\ benefits\}|«kwela\ ticket\ benefit»|«kwela\ ticket\ benefits»|\(kwela\ ticket\ benefit|\(kwela\ ticket\ benefits|\[kwela\ ticket\ benefit|\[kwela\ ticket\ benefits|kwela​\ ticket\ benefit|kwela​\ ticket\ benefits|kwela\ ticket\ bene​fit|kwela\ ticket\ bene​fits|kwela‌\ ticket\ benefit|kwela‌\ ticket\ benefits|kwela\ ticket\ bene‌fit|kwela\ ticket\ bene‌fits|kwela‍\ ticket\ benefit|kwela‍\ ticket\ benefits|kwela\ ticket\ bene‍fit|kwela\ ticket\ bene‍fits|kwela­\ ticket\ benefit|kwela­\ ticket\ benefits|kwela\ ticket\ bene­fit|kwela\ ticket\ bene­fits|kwela⁠\ ticket\ benefit|kwela⁠\ ticket\ benefits|kwela\ ticket\ bene⁠fit|kwela\ ticket\ bene⁠fits|kwela﻿\ ticket\ benefit|kwela﻿\ ticket\ benefits|kwela\ ticket\ bene﻿fit|kwela\ ticket\ bene﻿fits|kwela\ ticket\ benefit\ \&\ perks|kwela\ ticket\ benefits\ \&\ perks|kwela\ ticket\ benefit\ \+\ perks|kwela\ ticket\ benefits\ \+\ perks|kwela\ ticket\ benefit\ \&\ benefits|kwela\ ticket\ benefits\ \&\ benefits|kwela\ ticket\ benefit\ \+\ benefits|kwela\ ticket\ benefits\ \+\ benefits|kwela\ ticket\ benefit\ \&\ extras|kwela\ ticket\ benefits\ \&\ extras|kwela\ ticket\ benefit\ \+\ extras|kwela\ ticket\ benefits\ \+\ extras|plus\ kwela\ ticket\ benefit|plus\ kwela\ ticket\ benefits|plus\ kwela\ ticket\ benefit\ program|plus\ kwela\ ticket\ benefits\ program|also\ kwela\ ticket\ benefit|also\ kwela\ ticket\ benefits|also\ kwela\ ticket\ benefit\ program|also\ kwela\ ticket\ benefits\ program|our\ kwela\ ticket\ benefit\ scheme|our\ kwela\ ticket\ benefits\ scheme|our\ kwela\ ticket\ benefit\ perk|our\ kwela\ ticket\ benefits\ perk|your\ kwela\ ticket\ benefits\ program|your\ kwela\ ticket\ benefits\ plan|your\ kwela\ ticket\ benefit\ package|your\ kwela\ ticket\ benefits\ package|your\ kwela\ ticket\ benefit\ scheme|your\ kwela\ ticket\ benefits\ scheme|your\ kwela\ ticket\ benefit\ perk|your\ kwela\ ticket\ benefits\ perk|the\ kwela\ ticket\ benefits\ program|the\ kwela\ ticket\ benefits\ scheme|the\ kwela\ ticket\ benefits\ perk|a\ kwela\ ticket\ benefits\ scheme|a\ kwela\ ticket\ benefits\ perk|free\ kwela\ ticket\ benefit\ package|free\ kwela\ ticket\ benefits\ package|free\ kwela\ ticket\ benefit\ scheme|free\ kwela\ ticket\ benefits\ scheme|free\ kwela\ ticket\ benefit\ perk|free\ kwela\ ticket\ benefits\ perk|staff\ kwela\ ticket\ benefits\ program|staff\ kwela\ ticket\ benefit\ plan|staff\ kwela\ ticket\ benefits\ plan|staff\ kwela\ ticket\ benefit\ package|staff\ kwela\ ticket\ benefits\ package|staff\ kwela\ ticket\ benefit\ scheme|staff\ kwela\ ticket\ benefits\ scheme|staff\ kwela\ ticket\ benefit\ perk|staff\ kwela\ ticket\ benefits\ perk|employee\ kwela\ ticket\ benefits\ plan|employee\ kwela\ ticket\ benefit\ package|employee\ kwela\ ticket\ benefits\ package|employee\ kwela\ ticket\ benefit\ scheme|employee\ kwela\ ticket\ benefits\ scheme|employee\ kwela\ ticket\ benefit\ perk|employee\ kwela\ ticket\ benefits\ perk|monthly\ kwela\ ticket\ benefit\ scheme|monthly\ kwela\ ticket\ benefits\ scheme|monthly\ kwela\ ticket\ benefit\ perk|monthly\ kwela\ ticket\ benefits\ perk|annual\ kwela\ ticket\ benefits\ program|annual\ kwela\ ticket\ benefits\ plan|annual\ kwela\ ticket\ benefits\ package|annual\ kwela\ ticket\ benefit\ scheme|annual\ kwela\ ticket\ benefits\ scheme|annual\ kwela\ ticket\ benefit\ perk|annual\ kwela\ ticket\ benefits\ perk|generous\ kwela\ ticket\ benefits\ plan|generous\ kwela\ ticket\ benefits\ package|generous\ kwela\ ticket\ benefit\ scheme|generous\ kwela\ ticket\ benefits\ scheme|generous\ kwela\ ticket\ benefit\ perk|generous\ kwela\ ticket\ benefits\ perk|paid\ kwela\ ticket\ benefit\ program|paid\ kwela\ ticket\ benefits\ program|paid\ kwela\ ticket\ benefit\ plan|paid\ kwela\ ticket\ benefits\ plan|paid\ kwela\ ticket\ benefit\ package|paid\ kwela\ ticket\ benefits\ package|paid\ kwela\ ticket\ benefit\ scheme|paid\ kwela\ ticket\ benefits\ scheme|paid\ kwela\ ticket\ benefit\ perk|paid\ kwela\ ticket\ benefits\ perk|includes\ kwela\ ticket\ benefits\ program|includes\ kwela\ ticket\ benefit\ plan|includes\ kwela\ ticket\ benefits\ plan|includes\ kwela\ ticket\ benefit\ package|includes\ kwela\ ticket\ benefits\ package|includes\ kwela\ ticket\ benefit\ scheme|includes\ kwela\ ticket\ benefits\ scheme|includes\ kwela\ ticket\ benefit\ perk|includes\ kwela\ ticket\ benefits\ perk|with\ kwela\ ticket\ benefit\ program|with\ kwela\ ticket\ benefits\ program|with\ kwela\ ticket\ benefit\ plan|with\ kwela\ ticket\ benefits\ plan|with\ kwela\ ticket\ benefit\ package|with\ kwela\ ticket\ benefits\ package|with\ kwela\ ticket\ benefit\ scheme|with\ kwela\ ticket\ benefits\ scheme|with\ kwela\ ticket\ benefit\ perk|with\ kwela\ ticket\ benefits\ perk|kwela\ ticket\ benefit\ for\ fiances|kwela\ ticket\ benefits\ for\ fiances|kwela\ ticket\ benefit\ for\ fiancees|kwela\ ticket\ benefits\ for\ fiancees|kwela\ ticket\ benefit\ for\ roommates|kwela\ ticket\ benefits\ for\ roommates|kwela\ ticket\ benefit\ for\ housemates|kwela\ ticket\ benefits\ for\ housemates|kwela\ ticket\ benefit\ for\ neighbors|kwela\ ticket\ benefits\ for\ neighbors|kwela\ ticket\ benefit\ for\ neighbours|kwela\ ticket\ benefits\ for\ neighbours|kwela\ ticket\ benefit\ for\ guests|kwela\ ticket\ benefits\ for\ guests|kwela\ ticket\ benefit\ for\ visitors|kwela\ ticket\ benefits\ for\ visitors|kwela\ ticket\ benefit\ lounge|kwela\ ticket\ benefits\ lounge|kwela\ ticket\ benefit\ room|kwela\ ticket\ benefits\ room|kwela\ ticket\ benefit\ space|kwela\ ticket\ benefits\ space|kwela\ ticket\ benefit\ area|kwela\ ticket\ benefits\ area|kwela\ ticket\ benefit\ zone|kwela\ ticket\ benefits\ zone|kwela\ ticket\ benefit\ corner|kwela\ ticket\ benefits\ corner|kwela\ ticket\ benefit\ hub|kwela\ ticket\ benefits\ hub|kwela\ ticket\ benefit\ club|kwela\ ticket\ benefits\ club|kwela\ ticket\ benefit\ \$4000|kwela\ ticket\ benefits\ \$4000|kwela\ ticket\ benefit\ worth\ \$4000|kwela\ ticket\ benefits\ worth\ \$4000|kwela\ ticket\ benefit\ up\ to\ \$4000|kwela\ ticket\ benefits\ up\ to\ \$4000|kwela\ ticket\ benefit\ \$725|kwela\ ticket\ benefits\ \$725|kwela\ ticket\ benefit\ \$775|kwela\ ticket\ benefits\ \$775|kwela\ ticket\ benefit\ every\ fortnight|kwela\ ticket\ benefits\ every\ fortnight|kwela\ ticket\ benefit\ fortnightly|kwela\ ticket\ benefits\ fortnightly|kwela\ ticket\ benefit\ biweekly|kwela\ ticket\ benefits\ biweekly|kwela\ ticket\ benefit\ every\ two\ weeks|kwela\ ticket\ benefits\ every\ two\ weeks|kwela\ ticket\ benefit\ every\ two\ months|kwela\ ticket\ benefits\ every\ two\ months|kwela\ ticket\ benefit\~|kwela\ ticket\ benefits\~|kwela\ ticket\ benefit\*|kwela\ ticket\ benefits\*|kwela\ ticket\ benefit\ for\ landlords|kwela\ ticket\ benefits\ for\ landlords|kwela\ ticket\ benefit\ for\ landladies|kwela\ ticket\ benefits\ for\ landladies|kwela\ ticket\ benefit\ for\ tenants|kwela\ ticket\ benefits\ for\ tenants|kwela\ ticket\ benefit\ for\ renters|kwela\ ticket\ benefits\ for\ renters|kwela\ ticket\ benefit\ for\ homeowners|kwela\ ticket\ benefits\ for\ homeowners|kwela\ ticket\ benefit\ for\ residents|kwela\ ticket\ benefits\ for\ residents|kwela\ ticket\ benefit\ for\ occupants|kwela\ ticket\ benefits\ for\ occupants|kwela\ ticket\ benefit\ for\ dwellers|kwela\ ticket\ benefits\ for\ dwellers|kwela\ ticket\ benefit\ for\ lodgers|kwela\ ticket\ benefits\ for\ lodgers|kwela\ ticket\ benefit\ for\ boarders|kwela\ ticket\ benefits\ for\ boarders|kwela\ ticket\ benefit\ arena|kwela\ ticket\ benefits\ arena|kwela\ ticket\ benefit\ stadium|kwela\ ticket\ benefits\ stadium|kwela\ ticket\ benefit\ venue|kwela\ ticket\ benefits\ venue|kwela\ ticket\ benefit\ campus|kwela\ ticket\ benefits\ campus|kwela\ ticket\ benefit\ facility|kwela\ ticket\ benefits\ facility|kwela\ ticket\ benefit\ complex|kwela\ ticket\ benefits\ complex|kwela\ ticket\ benefit\ pavilion|kwela\ ticket\ benefits\ pavilion|kwela\ ticket\ benefit\ terrace|kwela\ ticket\ benefits\ terrace|kwela\ ticket\ benefit\ balcony|kwela\ ticket\ benefits\ balcony|kwela\ ticket\ benefit\ deck|kwela\ ticket\ benefits\ deck|kwela\ ticket\ benefit\ patio|kwela\ ticket\ benefits\ patio|kwela\ ticket\ benefit\ \$4500|kwela\ ticket\ benefits\ \$4500|kwela\ ticket\ benefit\ worth\ \$4500|kwela\ ticket\ benefits\ worth\ \$4500|kwela\ ticket\ benefit\ up\ to\ \$4500|kwela\ ticket\ benefits\ up\ to\ \$4500|kwela\ ticket\ benefit\ \$825|kwela\ ticket\ benefits\ \$825|kwela\ ticket\ benefit\ \$875|kwela\ ticket\ benefits\ \$875|kwela\ ticket\ benefit\ each\ quarter|kwela\ ticket\ benefits\ each\ quarter|kwela\ ticket\ benefit\ per\ quarter|kwela\ ticket\ benefits\ per\ quarter|kwela\ ticket\ benefit\ every\ semester|kwela\ ticket\ benefits\ every\ semester|kwela\ ticket\ benefit\ each\ semester|kwela\ ticket\ benefits\ each\ semester|kwela\ ticket\ benefit\ per\ semester|kwela\ ticket\ benefits\ per\ semester|kwela\ ticket\ benefit\ every\ trimester|kwela\ ticket\ benefits\ every\ trimester|kwela\ ticket\ benefit\^|kwela\ ticket\ benefits\^|kwela\ ticket\ benefit\#|kwela\ ticket\ benefits\#|kwela\ ticket\ benefit@|kwela\ ticket\ benefits@|•kwela\ ticket\ benefit|•kwela\ ticket\ benefits|\*\ kwela\ ticket\ benefit|\*\ kwela\ ticket\ benefits|>\ kwela\ ticket\ benefit|>\ kwela\ ticket\ benefits|—\ kwela\ ticket\ benefit|—\ kwela\ ticket\ benefits|–\ kwela\ ticket\ benefit|–\ kwela\ ticket\ benefits|enjoy\ kwela\ ticket\ benefit|enjoy\ kwela\ ticket\ benefits|enjoy\ kwela\ ticket\ benefit\ program|enjoy\ kwela\ ticket\ benefits\ program|get\ kwela\ ticket\ benefit|get\ kwela\ ticket\ benefits|get\ kwela\ ticket\ benefit\ program|get\ kwela\ ticket\ benefits\ program|receive\ kwela\ ticket\ benefit|receive\ kwela\ ticket\ benefits|receive\ kwela\ ticket\ benefit\ program|receive\ kwela\ ticket\ benefits\ program|offering\ kwela\ ticket\ benefit|offering\ kwela\ ticket\ benefits|offering\ kwela\ ticket\ benefit\ program|offering\ kwela\ ticket\ benefits\ program|providing\ kwela\ ticket\ benefit|providing\ kwela\ ticket\ benefits|providing\ kwela\ ticket\ benefit\ program|providing\ kwela\ ticket\ benefits\ program|featuring\ kwela\ ticket\ benefit|featuring\ kwela\ ticket\ benefits|featuring\ kwela\ ticket\ benefit\ program|featuring\ kwela\ ticket\ benefits\ program|kwela\ ticket\ benefit\ \&\ rewards|kwela\ ticket\ benefits\ \&\ rewards|kwela\ ticket\ benefit\ \+\ rewards|kwela\ ticket\ benefits\ \+\ rewards|kwela\ ticket\ benefit\ \&\ savings|kwela\ ticket\ benefits\ \&\ savings|kwela\ ticket\ benefit\ \+\ savings|kwela\ ticket\ benefits\ \+\ savings|kwela\ ticket\ benefit\ \&\ discounts|kwela\ ticket\ benefits\ \&\ discounts|kwela\ ticket\ benefit\ \+\ discounts|kwela\ ticket\ benefits\ \+\ discounts|‹kwela\ ticket\ benefit›|‹kwela\ ticket\ benefits›|„kwela\ ticket\ benefit“|„kwela\ ticket\ benefits“|〈kwela\ ticket\ benefit〉|〈kwela\ ticket\ benefits〉|​kwela\ ticket\ benefit|​kwela\ ticket\ benefits|kwela\ ticket\ benefit​|kwela\ ticket\ benefits​|⁠kwela\ ticket\ benefit|⁠kwela\ ticket\ benefits|kwela\ ticket\ benefit⁠|kwela\ ticket\ benefits⁠|﻿kwela\ ticket\ benefit|﻿kwela\ ticket\ benefits|kwela\ ticket\ benefit﻿|kwela\ ticket\ benefits﻿|great\ kwela\ ticket\ benefit|great\ kwela\ ticket\ benefits|great\ kwela\ ticket\ benefit\ program|discounted\ kwela\ ticket\ benefit|discounted\ kwela\ ticket\ benefits|discounted\ kwela\ ticket\ benefit\ program|employer\-paid\ kwela\ ticket\ benefit|employer\-paid\ kwela\ ticket\ benefits|employer\-paid\ kwela\ ticket\ benefit\ program|company\-paid\ kwela\ ticket\ benefit|company\-paid\ kwela\ ticket\ benefits|company\-paid\ kwela\ ticket\ benefit\ program|exclusive\ kwela\ ticket\ benefit|exclusive\ kwela\ ticket\ benefits|exclusive\ kwela\ ticket\ benefit\ program|premium\ kwela\ ticket\ benefit|premium\ kwela\ ticket\ benefits|premium\ kwela\ ticket\ benefit\ program|kwela\ ticket\ benefit\ after\ probation|kwela\ ticket\ benefits\ after\ probation|kwela\ ticket\ benefit\ for\ part\-time\ employees|kwela\ ticket\ benefits\ for\ part\-time\ employees|kwela\ ticket\ benefit\ for\ full\-time\ employees|kwela\ ticket\ benefits\ for\ full\-time\ employees|kwela\ ticket\ benefit\?\?|kwela\ ticket\ benefits\?\?|kwela\ ticket\ benefits!\?|kwela\ ticket\ benefit\ for\ customers|kwela\ ticket\ benefits\ for\ customers|kwela\ ticket\ benefit\ for\ clients|kwela\ ticket\ benefits\ for\ clients|kwela\ ticket\ benefits\ for\ members|kwela\ ticket\ benefit\ for\ subscribers|kwela\ ticket\ benefits\ for\ subscribers|kwela\ ticket\ benefit\ for\ patrons|kwela\ ticket\ benefits\ for\ patrons|kwela\ ticket\ benefit\ for\ shoppers|kwela\ ticket\ benefits\ for\ shoppers|kwela\ ticket\ benefit\ for\ buyers|kwela\ ticket\ benefits\ for\ buyers|kwela\ ticket\ benefit\ for\ users|kwela\ ticket\ benefits\ for\ users|kwela\ ticket\ benefit\ studio|kwela\ ticket\ benefits\ studio|kwela\ ticket\ benefit\ gymnasium|kwela\ ticket\ benefits\ gymnasium|kwela\ ticket\ benefit\ courtyard|kwela\ ticket\ benefits\ courtyard|kwela\ ticket\ benefit\ garden|kwela\ ticket\ benefits\ garden|kwela\ ticket\ benefit\ rooftop|kwela\ ticket\ benefits\ rooftop|kwela\ ticket\ benefit\ clubhouse|kwela\ ticket\ benefits\ clubhouse|kwela\ ticket\ benefit\ lodge|kwela\ ticket\ benefits\ lodge|kwela\ ticket\ benefit\ resort|kwela\ ticket\ benefits\ resort|kwela\ ticket\ benefit\ \$5000|kwela\ ticket\ benefits\ \$5000|kwela\ ticket\ benefit\ worth\ \$5000|kwela\ ticket\ benefits\ worth\ \$5000|kwela\ ticket\ benefit\ up\ to\ \$5000|kwela\ ticket\ benefits\ up\ to\ \$5000|kwela\ ticket\ benefit\ \$925|kwela\ ticket\ benefits\ \$925|kwela\ ticket\ benefit\ \$975|kwela\ ticket\ benefits\ \$975|kwela\ ticket\ benefit\ per\ annum|kwela\ ticket\ benefits\ per\ annum|kwela\ ticket\ benefit\ each\ trimester|kwela\ ticket\ benefits\ each\ trimester|kwela\ ticket\ benefit\ per\ trimester|kwela\ ticket\ benefits\ per\ trimester|kwela\ ticket\ benefit\ every\ academic\ year|kwela\ ticket\ benefits\ every\ academic\ year|kwela\ ticket\ benefit\ each\ academic\ year|kwela\ ticket\ benefits\ each\ academic\ year|claim\ kwela\ ticket\ benefit|claim\ kwela\ ticket\ benefits|redeem\ kwela\ ticket\ benefit|redeem\ kwela\ ticket\ benefits|unlock\ kwela\ ticket\ benefit|unlock\ kwela\ ticket\ benefits|access\ kwela\ ticket\ benefit|access\ kwela\ ticket\ benefits|explore\ kwela\ ticket\ benefit|explore\ kwela\ ticket\ benefits|discover\ kwela\ ticket\ benefit|discover\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ \&\ bonuses|kwela\ ticket\ benefits\ \&\ bonuses|kwela\ ticket\ benefit\ \+\ bonuses|kwela\ ticket\ benefits\ \+\ bonuses|kwela\ ticket\ benefit\ \&\ offers|kwela\ ticket\ benefits\ \&\ offers|kwela\ ticket\ benefit\ \+\ offers|kwela\ ticket\ benefits\ \+\ offers|kwela\ ticket\ benefit\ \&\ deals|kwela\ ticket\ benefits\ \&\ deals|kwela\ ticket\ benefit\ \+\ deals|kwela\ ticket\ benefits\ \+\ deals|《kwela\ ticket\ benefit》|《kwela\ ticket\ benefits》|「kwela\ ticket\ benefit」|「kwela\ ticket\ benefits」|【kwela\ ticket\ benefit】|【kwela\ ticket\ benefits】|kwela\ ticket\ benefit%|kwela\ ticket\ benefits%|amazing\ kwela\ ticket\ benefit|amazing\ kwela\ ticket\ benefits|amazing\ kwela\ ticket\ benefit\ program|wonderful\ kwela\ ticket\ benefit|wonderful\ kwela\ ticket\ benefits|wonderful\ kwela\ ticket\ benefit\ program|outstanding\ kwela\ ticket\ benefit|outstanding\ kwela\ ticket\ benefits|outstanding\ kwela\ ticket\ benefit\ program|exceptional\ kwela\ ticket\ benefit|exceptional\ kwela\ ticket\ benefits|exceptional\ kwela\ ticket\ benefit\ program|special\ kwela\ ticket\ benefit|special\ kwela\ ticket\ benefits|special\ kwela\ ticket\ benefit\ program|unique\ kwela\ ticket\ benefit|unique\ kwela\ ticket\ benefits|unique\ kwela\ ticket\ benefit\ program|\$200\ kwela\ ticket\ benefit|\$200\ kwela\ ticket\ benefits|\$500\ kwela\ ticket\ benefit|\$500\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ up\ to\ \$500|kwela\ ticket\ benefits\ up\ to\ \$500|kwela\ ticket\ benefit\ on\ fridays|kwela\ ticket\ benefits\ on\ fridays|kwela\ ticket\ benefit\ on\ weekends|kwela\ ticket\ benefits\ on\ weekends|kwela\ ticket\ benefit\ every\ friday|kwela\ ticket\ benefit\ each\ friday|kwela\ ticket\ benefit\ for\ athletes|kwela\ ticket\ benefits\ for\ athletes|kwela\ ticket\ benefit\ for\ players|kwela\ ticket\ benefits\ for\ players|kwela\ ticket\ benefit\ for\ coaches|kwela\ ticket\ benefits\ for\ coaches|kwela\ ticket\ benefit\ for\ referees|kwela\ ticket\ benefits\ for\ referees|kwela\ ticket\ benefit\ for\ spectators|kwela\ ticket\ benefits\ for\ spectators|kwela\ ticket\ benefit\ for\ fans|kwela\ ticket\ benefits\ for\ fans|kwela\ ticket\ benefit\ for\ supporters|kwela\ ticket\ benefits\ for\ supporters|kwela\ ticket\ benefit\ field|kwela\ ticket\ benefits\ field|kwela\ ticket\ benefit\ court|kwela\ ticket\ benefits\ court|kwela\ ticket\ benefit\ pitch|kwela\ ticket\ benefits\ pitch|kwela\ ticket\ benefit\ rink|kwela\ ticket\ benefits\ rink|kwela\ ticket\ benefit\ pool|kwela\ ticket\ benefits\ pool|kwela\ ticket\ benefit\ track|kwela\ ticket\ benefits\ track|kwela\ ticket\ benefit\ trail|kwela\ ticket\ benefits\ trail|kwela\ ticket\ benefit\ beach|kwela\ ticket\ benefits\ beach|kwela\ ticket\ benefit\ \$5500|kwela\ ticket\ benefits\ \$5500|kwela\ ticket\ benefit\ worth\ \$5500|kwela\ ticket\ benefits\ worth\ \$5500|kwela\ ticket\ benefit\ up\ to\ \$5500|kwela\ ticket\ benefits\ up\ to\ \$5500|kwela\ ticket\ benefit\ \$1025|kwela\ ticket\ benefits\ \$1025|kwela\ ticket\ benefit\ \$1075|kwela\ ticket\ benefits\ \$1075|kwela\ ticket\ benefit\ each\ season|kwela\ ticket\ benefits\ each\ season|kwela\ ticket\ benefit\ per\ season|kwela\ ticket\ benefits\ per\ season|kwela\ ticket\ benefit\ every\ term|kwela\ ticket\ benefits\ every\ term|kwela\ ticket\ benefit\ each\ term|kwela\ ticket\ benefits\ each\ term|kwela\ ticket\ benefit\ per\ term|kwela\ ticket\ benefits\ per\ term|join\ kwela\ ticket\ benefit|join\ kwela\ ticket\ benefits|try\ kwela\ ticket\ benefit|try\ kwela\ ticket\ benefits|book\ kwela\ ticket\ benefit|book\ kwela\ ticket\ benefits|reserve\ kwela\ ticket\ benefit|reserve\ kwela\ ticket\ benefits|schedule\ kwela\ ticket\ benefit|schedule\ kwela\ ticket\ benefits|attend\ kwela\ ticket\ benefit|attend\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ \&\ prizes|kwela\ ticket\ benefits\ \&\ prizes|kwela\ ticket\ benefit\ \+\ prizes|kwela\ ticket\ benefits\ \+\ prizes|kwela\ ticket\ benefit\ \&\ gifts|kwela\ ticket\ benefits\ \&\ gifts|kwela\ ticket\ benefit\ \+\ gifts|kwela\ ticket\ benefits\ \+\ gifts|kwela\ ticket\ benefit\ \&\ treats|kwela\ ticket\ benefits\ \&\ treats|kwela\ ticket\ benefit\ \+\ treats|kwela\ ticket\ benefits\ \+\ treats|〔kwela\ ticket\ benefit〕|〔kwela\ ticket\ benefits〕|『kwela\ ticket\ benefit』|『kwela\ ticket\ benefits』|kwela\ ticket\ benefit_|kwela\ ticket\ benefits_|kwela\ ticket\ benefit>|kwela\ ticket\ benefits>|our\ weekly\ kwela\ ticket\ benefit|our\ weekly\ kwela\ ticket\ benefits|our\ monthly\ kwela\ ticket\ benefit|our\ monthly\ kwela\ ticket\ benefits|kwela\ ticket\ benefits\ of\ \$75|weekly\ kwela\ ticket\ benefits\ package|kwela\ ticket\ benefit\ for\ casual\ staff|kwela\ ticket\ benefits\ for\ casual\ staff|kwela\ ticket\ benefit\ for\ agency\ staff|kwela\ ticket\ benefits\ for\ agency\ staff|kwela\ ticket\ benefit\ for\ associates|kwela\ ticket\ benefits\ for\ associates|kwela\ ticket\ benefit\ for\ consultants|kwela\ ticket\ benefits\ for\ consultants|kwela\ ticket\ benefit\ for\ bar\ staff|kwela\ ticket\ benefits\ for\ bar\ staff|kwela\ ticket\ benefit\ for\ leadership|kwela\ ticket\ benefits\ for\ leadership|kwela\ ticket\ benefit\ for\ supervisors|kwela\ ticket\ benefits\ for\ supervisors|kwela\ ticket\ benefit\ of\ 200\ dollars|kwela\ ticket\ benefits\ of\ 200\ dollars|kwela\ ticket\ benefit\ for\ employees\ only|kwela\ ticket\ benefits\ for\ employees\ only|kwela\ ticket\ benefit\ up\ to\ \$50|kwela\ ticket\ benefits\ up\ to\ \$50|kwela\ ticket\ benefit\ \$50|kwela\ ticket\ benefits\ \$50|kwela\ ticket\ benefit\ \-\ free|kwela\ ticket\ benefits\ \-\ free|kwela\ ticket\ benefit\ starting\ now|kwela\ ticket\ benefits\ starting\ now|unlimited\ kwela\ ticket\ benefit|unlimited\ kwela\ ticket\ benefits|unlimited\ kwela\ ticket\ benefit\ program|full\ kwela\ ticket\ benefit|full\ kwela\ ticket\ benefits|full\ kwela\ ticket\ benefit\ program|comprehensive\ kwela\ ticket\ benefit|comprehensive\ kwela\ ticket\ benefits|comprehensive\ kwela\ ticket\ benefit\ program|onsite\ kwela\ ticket\ benefit|onsite\ kwela\ ticket\ benefits|onsite\ kwela\ ticket\ benefit\ program|on\-site\ kwela\ ticket\ benefit|on\-site\ kwela\ ticket\ benefits|on\-site\ kwela\ ticket\ benefit\ program|kwela\ ticket\ benefit\ programme|kwela\ ticket\ benefits\ programme|kwela\ ticket\ benefit\ programmes|kwela\ ticket\ benefit\ \(annual\)|kwela\ ticket\ benefits\ \(annual\)|kwela\ ticket\ benefit\ covered|kwela\ ticket\ benefits\ covered|kwela\ ticket\ benefit\ upon\ joining|kwela\ ticket\ benefits\ upon\ joining|kwela\ ticket\ benefit\ on\ joining|kwela\ ticket\ benefit\ when\ you\ join|kwela\ ticket\ benefit\ program:|kwela\ ticket\ benefit\ program\?|kwela\ ticket\ benefits\ program:|\*\*kwela\ ticket\ benefit\ program\*\*|\*kwela\ ticket\ benefit\ program\*|kwela\ ticket\ benefit\ deals|kwela\ ticket\ benefit\ offers|kwela\ ticket\ benefits\ deals|kwela\ ticket\ benefits\ offers|kwela\ ticket\ benefit\ included\?|kwela\ ticket\ benefits\ included\?|kwela\ ticket\ benefit\ guaranteed|kwela\ ticket\ benefits\ guaranteed|kwela\ ticket\ benefit\ on\ us|kwela\ ticket\ benefits\ on\ us|kwela\ ticket\ benefit\ too|kwela\ ticket\ benefits\ too|kwela\ ticket\ benefit\ in\ pay|kwela\ ticket\ benefits\ in\ pay|kwela\ ticket\ benefit\ \(level\ 2\)|kwela\ ticket\ benefits\ \(level\ 2\)|kwela\ ticket\ benefit\ level\ 2|kwela\ ticket\ benefits\ level\ 2|kwela\ ticket\ benefit\ \(level\ 3\)|kwela\ ticket\ benefit\ level\ 3|kwela\ ticket\ benefit\ \(optional\)|kwela\ ticket\ benefits\ \(optional\)|kwela\ ticket\ benefit\ \(voluntary\)|kwela\ ticket\ benefits\ \(voluntary\)|kwela\ ticket\ benefit\ \(elective\)|kwela\ ticket\ benefits\ \(elective\)|kwela\ ticket\ benefit\ \(extra\)|kwela\ ticket\ benefits\ \(extra\)|kwela\ ticket\ benefit\ \(bonus\)|kwela\ ticket\ benefits\ \(bonus\)|kwela\ ticket\ benefit\ \(additional\)|kwela\ ticket\ benefits\ \(additional\)|kwela\ ticket\ benefit\ \(available\)|kwela\ ticket\ benefits\ \(available\)|kwela\ ticket\ benefit\ \(offered\)|kwela\ ticket\ benefits\ \(offered\)|kwela\ ticket\ benefit\ \(provided\)|kwela\ ticket\ benefits\ \(provided\)|kwela\ ticket\ benefit\ \(complimentary\)|kwela\ ticket\ benefits\ \(complimentary\)|kwela\ ticket\ benefit\ \(free\ of\ charge\)|kwela\ ticket\ benefits\ \(free\ of\ charge\)|kwela\ ticket\ benefit\ \(at\ no\ cost\)|kwela\ ticket\ benefits\ \(at\ no\ cost\)|kwela\ ticket\ benefit\ \(where\ applicable\)|kwela\ ticket\ benefits\ \(where\ applicable\)|kwela\ ticket\ benefit\ \(subject\ to\ availability\)|kwela\ ticket\ benefits\ \(subject\ to\ availability\)|kwela\ ticket\ benefit\ \(terms\ apply\)|kwela\ ticket\ benefits\ \(terms\ apply\)|kwela\ ticket\ benefit\ optional|kwela\ ticket\ benefits\ optional|optional\ kwela\ ticket\ benefit|optional\ kwela\ ticket\ benefits|kwela\ ticket\ optional\ benefit|kwela\ ticket\ optional\ benefits|kwela\ ticket\ benefit\ as\ an\ extra|kwela\ ticket\ benefits\ as\ an\ extra|kwela\ ticket\ benefit\ as\ a\ bonus|kwela\ ticket\ benefits\ as\ a\ bonus|kwela\ ticket\ benefit\ where\ applicable|kwela\ ticket\ benefits\ where\ applicable|kwela\ ticket\ benefit\ subject\ to\ availability|kwela\ ticket\ benefits\ subject\ to\ availability|kwela\ ticket\ benefit\ terms\ apply|kwela\ ticket\ benefits\ terms\ apply|kwela\ ticket\ benefit\ at\ no\ extra\ cost|kwela\ ticket\ benefits\ at\ no\ extra\ cost|kwela\ ticket\ benefit\ free\ of\ charge|kwela\ ticket\ benefits\ free\ of\ charge|kwela\ ticket\ benefit\ at\ no\ charge|kwela\ ticket\ benefits\ at\ no\ charge|kwela\ ticket\ benefit\ as\ part\ of\ compensation|kwela\ ticket\ benefits\ as\ part\ of\ compensation|kwela\ ticket\ benefit\ available\ now|kwela\ ticket\ benefits\ available\ now|kwela\ ticket\ benefit\ to\ employees|kwela\ ticket\ benefits\ to\ employees|kwela\ ticket\ benefit\ offering|kwela\ ticket\ benefits\ offering|kwela\ ticket\ benefit\ as\ well|kwela\ ticket\ benefits\ as\ well|kwela\ ticket\ benefit\ daily|kwela\ ticket\ benefits\ daily|kwela\ ticket\ benefit\ at\ work|kwela\ ticket\ benefits\ at\ work|kwela\ ticket\ benefit\ on\ site|kwela\ ticket\ benefits\ on\ site|kwela\ ticket\ benefit\ program\ at\ work|kwela\ ticket\ benefit\ program\ on\ site|kwela\ ticket\ benefit—included|kwela\ ticket\ benefits—included|kwela\ ticket\ benefit\ \&\ program|kwela\ ticket\ benefits\ \&\ program|kwela\ ticket\ benefit\ \(no\ cost\)|kwela\ ticket\ benefits\ \(no\ cost\)|kwela\ ticket\ benefit\ for\ the\ season|kwela\ ticket\ benefits\ for\ the\ season|kwela\ ticket\ benefit\ annual|kwela\ ticket\ benefits\ annual|eligible\ for\ kwela\ ticket\ benefit|eligible\ for\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ eligible|kwela\ ticket\ benefits\ eligible|free\ kwela\ ticket\ benefit\ \(optional\)|free\ kwela\ ticket\ benefits\ \(optional\)|kwela\ ticket\ benefit\ \(perk\)|kwela\ ticket\ benefits\ \(perk\)|kwela\ ticket\ benefit\ \(yearly\)|kwela\ ticket\ benefits\ \(yearly\)|kwela\ ticket\ benefit\ \(seasonal\)|kwela\ ticket\ benefits\ \(seasonal\)|kwela\ ticket\ benefit\ \(unlimited\)|kwela\ ticket\ benefits\ \(unlimited\)|kwela\ ticket\ benefit\ \(for\ all\)|kwela\ ticket\ benefits\ \(for\ all\)|kwela\ ticket\ benefit\ \(season\)|kwela\ ticket\ benefits\ \(season\)|kwela\ ticket\ benefit\ for\ cousin|kwela\ ticket\ benefits\ for\ cousin|kwela\ ticket\ benefit\ for\ son|kwela\ ticket\ benefits\ for\ son|kwela\ ticket\ benefit\ for\ daughter|kwela\ ticket\ benefits\ for\ daughter|kwela\ ticket\ benefit\ for\ brother|kwela\ ticket\ benefits\ for\ brother|kwela\ ticket\ benefit\ for\ sister|kwela\ ticket\ benefits\ for\ sister|kwela\ ticket\ benefit\ for\ husband|kwela\ ticket\ benefits\ for\ husband|kwela\ ticket\ benefit\ for\ wife|kwela\ ticket\ benefits\ for\ wife|kwela\ ticket\ benefit\ for\ niece|kwela\ ticket\ benefits\ for\ niece|kwela\ ticket\ benefit\ for\ nephew|kwela\ ticket\ benefits\ for\ nephew|kwela\ ticket\ benefit\ for\ uncle|kwela\ ticket\ benefits\ for\ uncle|kwela\ ticket\ benefit\ for\ aunt|kwela\ ticket\ benefits\ for\ aunt|kwela\ ticket\ benefit\ for\ grandchild|kwela\ ticket\ benefits\ for\ grandchild|kwela\ ticket\ benefit\ for\ sibling|kwela\ ticket\ benefits\ for\ sibling|kwela\ ticket\ benefit\ for\ parent|kwela\ ticket\ benefits\ for\ parent|kwela\ ticket\ benefit\ for\ mother|kwela\ ticket\ benefits\ for\ mother|kwela\ ticket\ benefit\ for\ father|kwela\ ticket\ benefits\ for\ father|kwela\ ticket\ benefit\ for\ child|kwela\ ticket\ benefits\ for\ child|kwela\ ticket\ benefit\ for\ spouse|kwela\ ticket\ benefits\ for\ spouse|kwela\ ticket\ benefit\ for\ partner|kwela\ ticket\ benefits\ for\ partner|kwela\ ticket\ benefit\ for\ dependent|kwela\ ticket\ benefits\ for\ dependent|kwela\ ticket\ benefit\ for\ retiree|kwela\ ticket\ benefits\ for\ retiree|kwela\ ticket\ benefit\ for\ veteran|kwela\ ticket\ benefits\ for\ veteran|kwela\ ticket\ benefit\ for\ senior|kwela\ ticket\ benefits\ for\ senior|kwela\ ticket\ benefit\ for\ grandparent|kwela\ ticket\ benefits\ for\ grandparent|kwela\ ticket\ benefit\ for\ toddler|kwela\ ticket\ benefits\ for\ toddler|kwela\ ticket\ benefit\ for\ infant|kwela\ ticket\ benefits\ for\ infant|kwela\ ticket\ benefit\ for\ baby|kwela\ ticket\ benefits\ for\ baby|kwela\ ticket\ benefit\ for\ teen|kwela\ ticket\ benefits\ for\ teen|kwela\ ticket\ benefit\ for\ teenager|kwela\ ticket\ benefits\ for\ teenager|kwela\ ticket\ benefit\ for\ adult|kwela\ ticket\ benefits\ for\ adult|kwela\ ticket\ benefit\ for\ woman|kwela\ ticket\ benefits\ for\ woman|kwela\ ticket\ benefit\ for\ man|kwela\ ticket\ benefits\ for\ man|kwela\ ticket\ benefit\ for\ girl|kwela\ ticket\ benefits\ for\ girl|kwela\ ticket\ benefit\ for\ boy|kwela\ ticket\ benefits\ for\ boy|kwela\ ticket\ benefit\ for\ your\ family|kwela\ ticket\ benefits\ for\ your\ family|kwela\ ticket\ benefit\ for\ family|kwela\ ticket\ benefits\ for\ family|kwela\ ticket\ benefit\ for\ your\ friends|kwela\ ticket\ benefits\ for\ your\ friends|kwela\ ticket\ benefit\ program\ included|kwela\ ticket\ benefits\ program\ included|kwela\ ticket\ benefit\ package\ included|kwela\ ticket\ benefits\ package\ included|kwela\ ticket\ benefit\ plan\ included|kwela\ ticket\ benefits\ plan\ included|kwela\ ticket\ benefit\ for\ coworkers|kwela\ ticket\ benefits\ for\ coworkers|kwela\ ticket\ benefit\ for\ co\-workers|kwela\ ticket\ benefits\ for\ co\-workers|kwela\ ticket\ benefit\ for\ coworker|kwela\ ticket\ benefits\ for\ coworker|kwela\ ticket\ benefit\ tomorrow|kwela\ ticket\ benefits\ tomorrow|kwela\ ticket\ benefit\ forever|kwela\ ticket\ benefits\ forever|kwela\ ticket\ benefit\ plus|kwela\ ticket\ benefits\ plus|kwela\ ticket\ benefit\ tonight|kwela\ ticket\ benefits\ tonight|kwela\ ticket\ benefit\ always|kwela\ ticket\ benefits\ always|kwela\ ticket\ benefit\ gym|kwela\ ticket\ benefits\ gym|kwela\ ticket\ benefit\ \(gym\)|kwela\ ticket\ benefits\ \(gym\)|kwela\ ticket\ benefit\ for\ friend|kwela\ ticket\ benefits\ for\ friend|kwela\ ticket\ benefit\ for\ friends|kwela\ ticket\ benefits\ for\ friends|kwela\ ticket\ benefit\ for\ grandma|kwela\ ticket\ benefits\ for\ grandma|kwela\ ticket\ benefit\ for\ grandpa|kwela\ ticket\ benefits\ for\ grandpa|kwela\ ticket\ benefit\ for\ roommate|kwela\ ticket\ benefits\ for\ roommate|kwela\ ticket\ benefit\ for\ boyfriend|kwela\ ticket\ benefits\ for\ boyfriend|kwela\ ticket\ benefit\ for\ girlfriend|kwela\ ticket\ benefits\ for\ girlfriend|kwela\ ticket\ benefit\ of\ \$650|kwela\ ticket\ benefits\ of\ \$650|kwela\ ticket\ benefit\ worth\ \$650|kwela\ ticket\ benefits\ worth\ \$650|kwela\ ticket\ benefit\ up\ to\ \$650|kwela\ ticket\ benefits\ up\ to\ \$650|kwela\ ticket\ benefit\ \$650|kwela\ ticket\ benefits\ \$650|kwela\ ticket\ benefit\ of\ \$750|kwela\ ticket\ benefits\ of\ \$750|kwela\ ticket\ benefit\ worth\ \$750|kwela\ ticket\ benefits\ worth\ \$750|kwela\ ticket\ benefit\ up\ to\ \$750|kwela\ ticket\ benefits\ up\ to\ \$750|kwela\ ticket\ benefit\ \$750|kwela\ ticket\ benefits\ \$750|kwela\ ticket\ benefit\ of\ \$850|kwela\ ticket\ benefits\ of\ \$850|kwela\ ticket\ benefit\ worth\ \$850|kwela\ ticket\ benefits\ worth\ \$850|kwela\ ticket\ benefit\ up\ to\ \$850|kwela\ ticket\ benefits\ up\ to\ \$850|kwela\ ticket\ benefit\ \$850|kwela\ ticket\ benefits\ \$850|kwela\ ticket\ benefit\ \(pool\)|kwela\ ticket\ benefits\ \(pool\)|kwela\ ticket\ benefit\ \(court\)|kwela\ ticket\ benefits\ \(court\)|kwela\ ticket\ benefit\ \(field\)|kwela\ ticket\ benefits\ \(field\)|kwela\ ticket\ benefit\ \(track\)|kwela\ ticket\ benefits\ \(track\)|kwela\ ticket\ benefit\ \(rink\)|kwela\ ticket\ benefits\ \(rink\)|kwela\ ticket\ benefit\ \(studio\)|kwela\ ticket\ benefits\ \(studio\)|kwela\ ticket\ benefit"|kwela\ ticket\ benefits"|kwela\ ticket\ benefit'|kwela\ ticket\ benefits'|kwela\ ticket\ benefit\]|kwela\ ticket\ benefits\]|kwela\ ticket\ benefit\}|kwela\ ticket\ benefits\}|kwela\ ticket\ benefit”|kwela\ ticket\ benefits”|kwela\ ticket\ benefit’|kwela\ ticket\ benefits’|kwela\ ticket\ benefit»|kwela\ ticket\ benefits»|employer\ kwela\ ticket\ benefit|employer\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ paid|kwela\ ticket\ benefits\ paid|kwela\ ticket\ benefit\ quarterly|kwela\ ticket\ benefits\ quarterly|kwela\ ticket\ benefit\ 2x\ a\ month|kwela\ ticket\ benefits\ 2x\ a\ month|kwela\ ticket\ benefit\ 2x\ per\ month|kwela\ ticket\ benefits\ 2x\ per\ month|kwela\ ticket\ benefit\ 2x\ monthly|kwela\ ticket\ benefits\ 2x\ monthly|\-\ kwela\ ticket\ benefit|\-\ kwela\ ticket\ benefits|•\ kwela\ ticket\ benefit|•\ kwela\ ticket\ benefits|·\ kwela\ ticket\ benefit|·\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ —|kwela\ ticket\ benefits\ —|kwela\ ticket\ benefit\ •|kwela\ ticket\ benefits\ •|kwela\ ticket\ benefit\ \(sauna\)|kwela\ ticket\ benefits\ \(sauna\)|kwela\ ticket\ benefit\ \(spa\)|kwela\ ticket\ benefits\ \(spa\)|kwela\ ticket\ benefit\ sauna|kwela\ ticket\ benefits\ sauna|kwela\ ticket\ benefit\ spa|kwela\ ticket\ benefits\ spa|kwela\ ticket\ benefit\ for\ pets|kwela\ ticket\ benefits\ for\ pets|kwela\ ticket\ benefit\ for\ pet|kwela\ ticket\ benefits\ for\ pet|kwela\ ticket\ benefit\ plus\ perks|kwela\ ticket\ benefits\ plus\ perks|kwela\ ticket\ benefit\ plus\ benefits|kwela\ ticket\ benefits\ plus\ benefits|kwela\ ticket\ benefit\ plus\ extras|kwela\ ticket\ benefits\ plus\ extras|kwela\ ticket\ benefit\ plus\ rewards|kwela\ ticket\ benefits\ plus\ rewards|kwela\ ticket\ benefit\ plus\ bonuses|kwela\ ticket\ benefits\ plus\ bonuses|kwela\ ticket\ benefit\ of\ \$450|kwela\ ticket\ benefits\ of\ \$450|kwela\ ticket\ benefit\ worth\ \$450|kwela\ ticket\ benefits\ worth\ \$450|kwela\ ticket\ benefit\ up\ to\ \$450|kwela\ ticket\ benefits\ up\ to\ \$450|kwela\ ticket\ benefit\ \$450|kwela\ ticket\ benefits\ \$450|kwela\ ticket\ benefit\ of\ \$550|kwela\ ticket\ benefits\ of\ \$550|kwela\ ticket\ benefit\ worth\ \$550|kwela\ ticket\ benefits\ worth\ \$550|kwela\ ticket\ benefit\ up\ to\ \$550|kwela\ ticket\ benefits\ up\ to\ \$550|kwela\ ticket\ benefit\ \$550|kwela\ ticket\ benefits\ \$550|kwela\ ticket\ benefit\ of\ \$350|kwela\ ticket\ benefits\ of\ \$350|kwela\ ticket\ benefit\ worth\ \$350|kwela\ ticket\ benefits\ worth\ \$350|kwela\ ticket\ benefit\ up\ to\ \$350|kwela\ ticket\ benefits\ up\ to\ \$350|kwela\ ticket\ benefit\ \$350|kwela\ ticket\ benefits\ \$350|\$350\ kwela\ ticket\ benefit|\$350\ kwela\ ticket\ benefits|up\ to\ \$350\ kwela\ ticket\ benefit|up\ to\ \$350\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ of\ \$1050|kwela\ ticket\ benefits\ of\ \$1050|kwela\ ticket\ benefit\ worth\ \$1050|kwela\ ticket\ benefits\ worth\ \$1050|kwela\ ticket\ benefit\ up\ to\ \$1050|kwela\ ticket\ benefits\ up\ to\ \$1050|kwela\ ticket\ benefit\ \$1050|kwela\ ticket\ benefits\ \$1050|\$1050\ kwela\ ticket\ benefit|\$1050\ kwela\ ticket\ benefits|up\ to\ \$1050\ kwela\ ticket\ benefit|up\ to\ \$1050\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ for\ dogs|kwela\ ticket\ benefits\ for\ dogs|kwela\ ticket\ benefit\ for\ cats|kwela\ ticket\ benefits\ for\ cats|kwela\ ticket\ benefit\ for\ pet\ owners|kwela\ ticket\ benefits\ for\ pet\ owners|kwela\ ticket\ benefit\ \(dogs\)|kwela\ ticket\ benefits\ \(dogs\)|kwela\ ticket\ benefit\ \(cats\)|kwela\ ticket\ benefits\ \(cats\)|kwela\ ticket\ benefit\ 3x\ a\ month|kwela\ ticket\ benefits\ 3x\ a\ month|kwela\ ticket\ benefit\ 3x\ per\ month|kwela\ ticket\ benefits\ 3x\ per\ month|kwela\ ticket\ benefit\ 3x\ monthly|kwela\ ticket\ benefits\ 3x\ monthly|kwela\ ticket\ benefit\ twice\ per\ month|kwela\ ticket\ benefits\ twice\ per\ month|kwela\ ticket\ benefit\ once\ per\ month|kwela\ ticket\ benefits\ once\ per\ month|kwela\ ticket\ benefit\ for\ teams|kwela\ ticket\ benefits\ for\ teams|kwela\ ticket\ benefit\ for\ the\ teams|kwela\ ticket\ benefits\ for\ the\ teams|kwela\ ticket\ benefit\ payment|kwela\ ticket\ benefits\ payment|kwela\ ticket\ benefit\ payments|kwela\ ticket\ benefits\ payments|kwela\ ticket\ benefit\ contribution|kwela\ ticket\ benefits\ contribution|kwela\ ticket\ benefit\ contributions|kwela\ ticket\ benefits\ contributions|kwela\ ticket\ benefit\ program\ \$400|kwela\ ticket\ benefits\ program\ \$400|kwela\ ticket\ benefit\ package\ \$400|kwela\ ticket\ benefits\ package\ \$400|kwela\ ticket\ benefit\ plan\ \$400|kwela\ ticket\ benefits\ plan\ \$400|kwela\ ticket\ benefit\ program\ worth\ \$400|kwela\ ticket\ benefits\ program\ worth\ \$400|kwela\ ticket\ benefit\ package\ worth\ \$400|kwela\ ticket\ benefits\ package\ worth\ \$400|free\ kwela\ ticket\ benefit\ \$400|free\ kwela\ ticket\ benefits\ \$400|kwela\ ticket\ benefit\ for\ staff\?|kwela\ ticket\ benefits\ for\ staff\?|kwela\ ticket\ benefit\ for\ employees\?|kwela\ ticket\ benefits\ for\ employees\?|kwela\ ticket\ benefit\ for\ staff:|kwela\ ticket\ benefits\ for\ staff:|kwela\ ticket\ benefit\ for\ employees:|kwela\ ticket\ benefits\ for\ employees:|kwela\ ticket\ benefit\ for\ team\?|kwela\ ticket\ benefits\ for\ team\?|kwela\ ticket\ benefit\ for\ teams\?|kwela\ ticket\ benefits\ for\ teams\?|kwela\ ticket\ benefits\ for\ directors|kwela\ ticket\ benefits\ on\ joining|the\ kwela\ ticket\ benefits\ for\ employees|kwela\ ticket\ benefits\ package\ provided|kwela\ ticket\ benefits\ for\ gig\ workers|kwela\ ticket\ benefits\ worth\ \$200|kwela\ ticket\ benefits\ program\ on\ site|kwela\ ticket\ benefit\ \$250|kwela\ ticket\ benefit\ for\ ferrets|kwela\ ticket\ benefits\ for\ ferrets|kwela\ ticket\ benefit\ administration|kwela\ ticket\ benefits\ administration|kwela\ ticket\ benefit\ provided\ monthly|kwela\ ticket\ benefits\ provided\ monthly|kwela\ ticket\ benefits\ for\ nurses|kwela\ ticket\ benefits\ for\ drivers|kwela\ ticket\ benefit\ for\ all\ nurses|kwela\ ticket\ benefits\ for\ all\ nurses|kwela\ ticket\ benefit\ of\ \$12345|kwela\ ticket\ benefits\ of\ \$12345|kwela\ ticket\ benefit\ worth\ \$12345|kwela\ ticket\ benefits\ worth\ \$12345|kwela\ ticket\ benefit\ up\ to\ \$12345|kwela\ ticket\ benefits\ up\ to\ \$12345|kwela\ ticket\ benefit\ \$12345|kwela\ ticket\ benefits\ \$12345|\$12345\ kwela\ ticket\ benefit|\$12345\ kwela\ ticket\ benefits|up\ to\ \$12345\ kwela\ ticket\ benefit|up\ to\ \$12345\ kwela\ ticket\ benefits|a\ kwela\-ticket\-benefits|a\ kwela\-ticket\-benefit\ program|a\ kwela\-ticket\-benefits\ program|a\ kwela\-ticket\-benefit\ plan|a\ kwela\-ticket\-benefits\ plan|a\ kwela\-ticket\-benefit\ package|a\ kwela\-ticket\-benefits\ package|the\ kwela\-ticket\-benefit\ program|the\ kwela\-ticket\-benefits\ program|the\ kwela\-ticket\-benefit\ plan|the\ kwela\-ticket\-benefits\ plan|the\ kwela\-ticket\-benefit\ package|the\ kwela\-ticket\-benefits\ package|complimentary\ kwela\ ticket\ benefit\ for\ volunteers|complimentary\ kwela\ ticket\ benefits\ for\ volunteers|complimentary\ kwela\ ticket\ benefit\ for\ dependents|complimentary\ kwela\ ticket\ benefits\ for\ dependents|complimentary\ kwela\ ticket\ benefit\ for\ staff|complimentary\ kwela\ ticket\ benefits\ for\ staff|complimentary\ kwela\ ticket\ benefit\ for\ employees|complimentary\ kwela\ ticket\ benefits\ for\ employees|complimentary\ kwela\-ticket\-benefit|complimentary\ kwela\-ticket\-benefits|yearly\ kwela\ ticket\ benefit\ for\ volunteers|yearly\ kwela\ ticket\ benefits\ for\ volunteers|yearly\ kwela\ ticket\ benefit\ for\ dependents|yearly\ kwela\ ticket\ benefits\ for\ dependents|yearly\ kwela\ ticket\ benefit\ for\ staff|yearly\ kwela\ ticket\ benefits\ for\ staff|yearly\ kwela\ ticket\ benefit\ for\ employees|yearly\ kwela\ ticket\ benefits\ for\ employees|yearly\ kwela\-ticket\-benefit|yearly\ kwela\-ticket\-benefits|kwela\ ticket\ benefit\ for\ all\ volunteers|kwela\ ticket\ benefits\ for\ all\ volunteers|kwela\ ticket\ benefit\ for\ all\ dependents|kwela\ ticket\ benefits\ for\ all\ dependents|kwela\ ticket\ benefit\ program\ for\ volunteers|kwela\ ticket\ benefits\ program\ for\ volunteers|kwela\ ticket\ benefit\ program\ for\ dependents|kwela\ ticket\ benefits\ program\ for\ dependents|kwela\ ticket\ benefit\ plan\ for\ volunteers|kwela\ ticket\ benefits\ plan\ for\ volunteers|kwela\ ticket\ benefit\ plan\ for\ dependents|kwela\ ticket\ benefits\ plan\ for\ dependents|the\ kwela\ ticket\-benefit|free\ kwela\-ticket\-benefit|free\ kwela\-ticket\-benefits|monthly\ kwela\-ticket\-benefit|monthly\ kwela\-ticket\-benefits|our\ kwela\-ticket\-benefit|our\ kwela\-ticket\-benefits|your\ kwela\-ticket\-benefit|your\ kwela\-ticket\-benefits|with\ kwela\-ticket\-benefit|with\ kwela\-ticket\-benefits|includes\ kwela\-ticket\-benefit|includes\ kwela\-ticket\-benefits|includes\ a\ kwela\-ticket\-benefit|includes\ a\ kwela\-ticket\-benefits|includes\ the\ kwela\-ticket\-benefit|includes\ the\ kwela\-ticket\-benefits|with\ a\ kwela\-ticket\-benefit|with\ a\ kwela\-ticket\-benefits|with\ the\ kwela\-ticket\-benefit|with\ the\ kwela\-ticket\-benefits|free\ kwela\ ticket\-benefit|free\ kwela\ ticket\-benefits|monthly\ kwela\ ticket\-benefit|monthly\ kwela\ ticket\-benefits|our\ kwela\ ticket\-benefit|our\ kwela\ ticket\-benefits|kwela\-ticket\-benefit\ program|kwela\-ticket\-benefits\ program|free\ kwela\-ticket\-benefit\ program|monthly\ kwela\-ticket\-benefit\ program|kwela\-ticket\-benefit\ plan|kwela\-ticket\-benefits\ plan|free\ kwela\-ticket\-benefit\ plan|monthly\ kwela\-ticket\-benefit\ plan|kwela\-ticket\-benefit\ package|kwela\-ticket\-benefits\ package|free\ kwela\-ticket\-benefit\ package|monthly\ kwela\-ticket\-benefit\ package|\(kwela\-ticket\-benefit\)|\(kwela\-ticket\-benefits\)|\(kwela\ ticket\ benefits\)|\(kwela\-ticket\ benefit\)|\(kwela\-ticket\ benefits\)|kwela\-ticket\-benefit\.\.\.|kwela\-ticket\-benefits\.\.\.|excellent\ kwela\ ticket\ benefit|excellent\ kwela\ ticket\ benefits|excellent\ kwela\-ticket\-benefit|excellent\ kwela\-ticket\-benefits|generous\ kwela\-ticket\-benefit|generous\ kwela\-ticket\-benefits|a\ generous\ kwela\ ticket\ benefit|a\ generous\ kwela\ ticket\ benefits|a\ generous\ kwela\-ticket\-benefit|a\ generous\ kwela\-ticket\-benefits|the\ generous\ kwela\ ticket\ benefit|the\ generous\ kwela\ ticket\ benefits|the\ generous\ kwela\-ticket\-benefit|the\ generous\ kwela\-ticket\-benefits|great\ kwela\-ticket\-benefit|great\ kwela\-ticket\-benefits|fantastic\ kwela\ ticket\ benefit|fantastic\ kwela\ ticket\ benefits|fantastic\ kwela\-ticket\-benefit|fantastic\ kwela\-ticket\-benefits|amazing\ kwela\-ticket\-benefit|amazing\ kwela\-ticket\-benefits|superb\ kwela\ ticket\ benefit|superb\ kwela\ ticket\ benefits|superb\ kwela\-ticket\-benefit|superb\ kwela\-ticket\-benefits|outstanding\ kwela\-ticket\-benefit|outstanding\ kwela\-ticket\-benefits|incredible\ kwela\ ticket\ benefit|incredible\ kwela\ ticket\ benefits|incredible\ kwela\-ticket\-benefit|incredible\ kwela\-ticket\-benefits|kwela\ ticket\ benefit\ provided\ to\ staff|kwela\ ticket\ benefits\ provided\ to\ staff|kwela\ ticket\ benefit\ provided\ to\ employees|kwela\ ticket\ benefits\ provided\ to\ employees|kwela\ ticket\ benefit\ provided\ to\ all\ staff|kwela\ ticket\ benefits\ provided\ to\ all\ staff|kwela\ ticket\ benefit\ provided\ to\ all\ employees|kwela\ ticket\ benefits\ provided\ to\ all\ employees|kwela\ ticket\ benefit\ on\ offer|kwela\ ticket\ benefits\ on\ offer|kwela\ ticket\ benefit\ after\ 30\ days|kwela\ ticket\ benefits\ after\ 30\ days|kwela\ ticket\ benefit\ after\ 60\ days|kwela\ ticket\ benefits\ after\ 60\ days|kwela\ ticket\ benefit\ after\ 90\ days|kwela\ ticket\ benefits\ after\ 90\ days|kwela\ ticket\ benefit\ after\ 3\ months|kwela\ ticket\ benefits\ after\ 3\ months|kwela\ ticket\ benefit\ after\ six\ months|kwela\ ticket\ benefits\ after\ six\ months|kwela\ ticket\ benefits\ worth\ \$500|kwela\ ticket\ benefits\ worth\ \$100|kwela\ ticket\ benefit\ valued\ at\ \$500|kwela\ ticket\ benefits\ valued\ at\ \$500|kwela\ ticket\ benefit\ worth\ 500|kwela\ ticket\ benefits\ worth\ 500|kwela\ ticket\ benefit\ worth\ 500\ dollars|kwela\ ticket\ benefits\ worth\ 500\ dollars|a\ kwela\ ticket\ benefit\ on\ offer|the\ kwela\ ticket\ benefit\ on\ offer|kwela﻿ticket﻿benefit|kwela﻿ticket﻿benefits|kwela\ ticket﻿benefit|kwela\ ticket﻿benefits|kwela﻿ticket\ benefit|plus\ a\ kwela\ ticket\ benefit|plus\ a\ kwela\ ticket\ benefits|plus\ a\ kwela\-ticket\-benefit|plus\ a\ kwela\-ticket\-benefits|also\ a\ kwela\ ticket\ benefit|also\ a\ kwela\ ticket\ benefits|also\ a\ kwela\-ticket\-benefit|also\ a\ kwela\-ticket\-benefits|plus\ the\ kwela\ ticket\ benefit|plus\ the\ kwela\ ticket\ benefits|plus\ the\ kwela\-ticket\-benefit|plus\ the\ kwela\-ticket\-benefits|also\ the\ kwela\ ticket\ benefit|also\ the\ kwela\ ticket\ benefits|also\ the\ kwela\-ticket\-benefit|also\ the\ kwela\-ticket\-benefits|plus\ kwela\-ticket\-benefit|plus\ kwela\-ticket\-benefits|also\ kwela\-ticket\-benefit|also\ kwela\-ticket\-benefits|kwela\ ticket\ benefit\ worth\ up\ to\ \$500|kwela\ ticket\ benefits\ worth\ up\ to\ \$500|kwela\ ticket\ benefit\ worth\ up\ to\ \$100|kwela\ ticket\ benefits\ worth\ up\ to\ \$100|kwela\ ticket\ benefit\ worth\ up\ to\ \$250|kwela\ ticket\ benefits\ worth\ up\ to\ \$250|kwela\ ticket\ benefit\ worth\ up\ to\ \$1000|kwela\ ticket\ benefits\ worth\ up\ to\ \$1000|kwela\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|kwela\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|kwela\ ticket\ benefit\ on\ offer\ now|kwela\ ticket\ benefits\ on\ offer\ now|kwela\ ticket\ benefit\ after\ three\ months|kwela\ ticket\ benefits\ after\ three\ months|kwela\ ticket\ benefit\ after\ 6\ months|kwela\ ticket\ benefits\ after\ 6\ months|kwela\ ticket\ benefit\ after\ one\ year|kwela\ ticket\ benefits\ after\ one\ year|kwela\ ticket\ benefit\ after\ 1\ year|kwela\ ticket\ benefits\ after\ 1\ year|kwela\ ticket\ benefit\ after\ 12\ months|kwela\ ticket\ benefits\ after\ 12\ months|kwela\ ticket\ benefit\ from\ day\ 1|kwela\ ticket\ benefits\ from\ day\ 1|kwela\ ticket\ benefit\ starting\ day\ one|kwela\ ticket\ benefits\ starting\ day\ one|kwela\ ticket\ benefit\ after\ 90\ days\ of\ employment|kwela\ ticket\ benefits\ after\ 90\ days\ of\ employment|kwela\ ticket\ benefit\ provided\ to\ all\ team\ members|kwela\ ticket\ benefits\ provided\ to\ all\ team\ members|kwela\ ticket\ benefits\ for\ all\ team\ members|a\ kwela\ ticket\ benefit\ worth\ \$500|the\ kwela\ ticket\ benefit\ worth\ \$500|a\ kwela\ ticket\ benefits\ on\ offer|the\ kwela\ ticket\ benefits\ on\ offer|a\ kwela\ ticket\ benefit\ on\ offer\ now|the\ kwela\ ticket\ benefit\ on\ offer\ now|plus\ a\ kwela\ ticket\ benefit\ program|also\ a\ kwela\ ticket\ benefit\ program|kwela\ ticket\ benefit\ program\ on\ offer|kwela\ ticket\ benefits\ program\ on\ offer|kwela\ ticket\ benefit\ perk\ on\ offer|kwela\ ticket\ benefits\ perk\ on\ offer|kwela\ ticket\ benefit\ etc|kwela\ ticket\ benefits\ etc|kwela\ ticket\ benefit\ etc\.|kwela\ ticket\ benefits\ etc\.|kwela\ ticket\ benefit\ provided!|kwela\ ticket\ benefits\ provided!|kwela\ ticket\ benefit\ as\ standard|kwela\ ticket\ benefits\ as\ standard|kwela\ ticket\ benefit\ included\ now|kwela\ ticket\ benefits\ included\ now|kwela\ ticket\ benefit\ included\ daily|kwela\ ticket\ benefits\ included\ daily|kwela\ ticket\ benefit\ included\ weekly|kwela\ ticket\ benefits\ included\ weekly|kwela\ ticket\ benefit\ included\ monthly|kwela\ ticket\ benefits\ included\ monthly|kwela\ ticket\ benefit\ included\ today|kwela\ ticket\ benefits\ included\ today|kwela\ ticket\ benefit\ provided\ now|kwela\ ticket\ benefits\ provided\ now|kwela\ ticket\ benefit\ provided\ daily|kwela\ ticket\ benefits\ provided\ daily|kwela\ ticket\ benefit\ provided\ today|kwela\ ticket\ benefits\ provided\ today|a\ kwela\ ticket\ benefit!|a\ kwela\ ticket\ benefits!|the\ kwela\ ticket\ benefit!|a\ kwela\ ticket\ benefit\ included\ now|the\ kwela\ ticket\ benefit\ included\ now|a\ kwela\ ticket\ benefit\ etc|the\ kwela\ ticket\ benefit\ etc|kwela\-ticket\-benefit\ etc|kwela\-ticket\-benefits\ etc|kwela\-ticket\-benefit\ included\ now|kwela\-ticket\-benefits\ included\ now|kwela\ ticket\ benefit\ upon\ hire|kwela\ ticket\ benefits\ upon\ hire|kwela\ ticket\ benefit\ on\ hire|kwela\ ticket\ benefits\ on\ hire|kwela\ ticket\ benefit\ at\ hire|kwela\ ticket\ benefits\ at\ hire|kwela\ ticket\ benefit\ upon\ hiring|kwela\ ticket\ benefits\ upon\ hiring|kwela\ ticket\ benefit\ when\ hired|kwela\ ticket\ benefits\ when\ hired|kwela\ ticket\ benefit\ after\ hiring|kwela\ ticket\ benefits\ after\ hiring|kwela\ ticket\ benefit\ upon\ starting|kwela\ ticket\ benefits\ upon\ starting|kwela\ ticket\ benefit\ on\ starting|kwela\ ticket\ benefits\ on\ starting|kwela\ ticket\ benefit\ upon\ joining\ us|kwela\ ticket\ benefits\ upon\ joining\ us|kwela\ ticket\ benefit\ upon\ employment|kwela\ ticket\ benefits\ upon\ employment|kwela\ ticket\ benefit\ on\ employment|kwela\ ticket\ benefits\ on\ employment|kwela\ ticket\ benefit\ from\ hire|kwela\ ticket\ benefits\ from\ hire|kwela\ ticket\ benefit\ upon\ onboarding|kwela\ ticket\ benefits\ upon\ onboarding|kwela\ ticket\ benefit\ after\ onboarding|kwela\ ticket\ benefits\ after\ onboarding|kwela\ ticket\ benefit\ upon\ acceptance|kwela\ ticket\ benefits\ upon\ acceptance|kwela\ ticket\ benefit\ on\ acceptance|kwela\ ticket\ benefits\ on\ acceptance|a\ kwela\ ticket\ benefit\ upon\ hire|the\ kwela\ ticket\ benefit\ upon\ hire|kwela\-ticket\-benefit\ upon\ hire|kwela\-ticket\-benefits\ upon\ hire|kwela\ ticket\ benefit\ effective\ immediately|kwela\ ticket\ benefits\ effective\ immediately|kwela\ ticket\ benefit\ effective\ on\ hire|kwela\ ticket\ benefits\ effective\ on\ hire|kwela\ ticket\ benefit\ effective\ upon\ hire|kwela\ ticket\ benefits\ effective\ upon\ hire|kwela\ ticket\ benefit\ starting\ immediately|kwela\ ticket\ benefits\ starting\ immediately|kwela\ ticket\ benefit\ available\ immediately|kwela\ ticket\ benefits\ available\ immediately|kwela\ ticket\ benefit\ from\ the\ start|kwela\ ticket\ benefits\ from\ the\ start|kwela\ ticket\ benefit\ right\ away|kwela\ ticket\ benefits\ right\ away|kwela\ ticket\ benefit\ on\ day\ one|kwela\ ticket\ benefits\ on\ day\ one|kwela\ ticket\ benefit\ from\ your\ first\ day|kwela\ ticket\ benefits\ from\ your\ first\ day|kwela\ ticket\ benefit\ on\ your\ first\ day|kwela\ ticket\ benefits\ on\ your\ first\ day|kwela\ ticket\ benefit\ from\ your\ start\ date|kwela\ ticket\ benefits\ from\ your\ start\ date|kwela\ ticket\ benefit\ on\ your\ start\ date|kwela\ ticket\ benefits\ on\ your\ start\ date|kwela\ ticket\ benefit\ upon\ your\ start\ date|kwela\ ticket\ benefits\ upon\ your\ start\ date|kwela\ ticket\ benefit\ effective\ day\ one|kwela\ ticket\ benefits\ effective\ day\ one|kwela\ ticket\ benefit\ starting\ day\ 1|kwela\ ticket\ benefits\ starting\ day\ 1|kwela\ ticket\ benefit\ from\ the\ first\ day|kwela\ ticket\ benefits\ from\ the\ first\ day|a\ kwela\ ticket\ benefit\ effective\ immediately|the\ kwela\ ticket\ benefit\ effective\ immediately|kwela\-ticket\-benefit\ effective\ immediately|kwela\-ticket\-benefits\ effective\ immediately|kwela\ ticket\ benefit\ on\ request|kwela\ ticket\ benefits\ on\ request|kwela\ ticket\ benefit\ upon\ request|kwela\ ticket\ benefits\ upon\ request|kwela\ ticket\ benefit\ by\ request|kwela\ ticket\ benefits\ by\ request|kwela\ ticket\ benefit\ available\ on\ request|kwela\ ticket\ benefits\ available\ on\ request|kwela\ ticket\ benefit\ available\ upon\ request|kwela\ ticket\ benefits\ available\ upon\ request|kwela\ ticket\ benefit\ on\ demand|kwela\ ticket\ benefits\ on\ demand|kwela\ ticket\ benefit\ upon\ demand|kwela\ ticket\ benefits\ upon\ demand|kwela\ ticket\ benefit\ by\ demand|kwela\ ticket\ benefits\ by\ demand|kwela\ ticket\ benefit\ available\ on\ demand|kwela\ ticket\ benefits\ available\ on\ demand|kwela\ ticket\ benefit\ when\ requested|kwela\ ticket\ benefits\ when\ requested|kwela\ ticket\ benefit\ if\ requested|kwela\ ticket\ benefits\ if\ requested|kwela\ ticket\ benefit\ as\ requested|kwela\ ticket\ benefits\ as\ requested|kwela\ ticket\ benefit\ on\ application|kwela\ ticket\ benefits\ on\ application|kwela\ ticket\ benefit\ upon\ application|kwela\ ticket\ benefits\ upon\ application|kwela\ ticket\ benefit\ by\ application|kwela\ ticket\ benefits\ by\ application|kwela\ ticket\ benefit\ when\ you\ apply|kwela\ ticket\ benefits\ when\ you\ apply|a\ kwela\ ticket\ benefit\ on\ request|the\ kwela\ ticket\ benefit\ on\ request|kwela\-ticket\-benefit\ on\ request|kwela\-ticket\-benefits\ on\ request|kwela\ ticket\ benefit\ tax\-free|kwela\ ticket\ benefits\ tax\-free|kwela\ ticket\ benefit\ tax\ free|kwela\ ticket\ benefits\ tax\ free|kwela\ ticket\ benefit\ pre\-tax|kwela\ ticket\ benefits\ pre\-tax|kwela\ ticket\ benefit\ post\-tax|kwela\ ticket\ benefits\ post\-tax|kwela\ ticket\ benefit\ after\ tax|kwela\ ticket\ benefits\ after\ tax|kwela\ ticket\ benefit\ before\ tax|kwela\ ticket\ benefits\ before\ tax|kwela\ ticket\ benefit\ tax\ exempt|kwela\ ticket\ benefits\ tax\ exempt|kwela\ ticket\ benefit\ tax\-exempt|kwela\ ticket\ benefits\ tax\-exempt|kwela\ ticket\ benefit\ grossed\ up|kwela\ ticket\ benefits\ grossed\ up|kwela\ ticket\ benefit\ net\ of\ tax|kwela\ ticket\ benefits\ net\ of\ tax|kwela\ ticket\ benefit\ tax\ advantaged|kwela\ ticket\ benefits\ tax\ advantaged|kwela\ ticket\ benefit\ tax\-advantaged|kwela\ ticket\ benefits\ tax\-advantaged|kwela\ ticket\ benefit\ with\ tax\ relief|kwela\ ticket\ benefits\ with\ tax\ relief|kwela\ ticket\ benefit\ including\ tax\ relief|kwela\ ticket\ benefits\ including\ tax\ relief|kwela\ ticket\ benefit\ tax\ deductible|kwela\ ticket\ benefits\ tax\ deductible|kwela\ ticket\ benefit\ tax\-deductible|kwela\ ticket\ benefits\ tax\-deductible|a\ kwela\ ticket\ benefit\ tax\-free|the\ kwela\ ticket\ benefit\ tax\-free|kwela\-ticket\-benefit\ tax\-free|kwela\-ticket\-benefits\ tax\-free|kwela\ ticket\ benefit\ paid\ in\ cash|kwela\ ticket\ benefits\ paid\ in\ cash|kwela\ ticket\ benefit\ paid\ by\ card|kwela\ ticket\ benefits\ paid\ by\ card|kwela\ ticket\ benefit\ paid\ via\ payroll|kwela\ ticket\ benefits\ paid\ via\ payroll|kwela\ ticket\ benefit\ in\ cash|kwela\ ticket\ benefits\ in\ cash|kwela\ ticket\ benefit\ by\ cheque|kwela\ ticket\ benefits\ by\ cheque|kwela\ ticket\ benefit\ by\ check|kwela\ ticket\ benefits\ by\ check|kwela\ ticket\ benefit\ via\ bank\ transfer|kwela\ ticket\ benefits\ via\ bank\ transfer|kwela\ ticket\ benefit\ by\ bank\ transfer|kwela\ ticket\ benefits\ by\ bank\ transfer|kwela\ ticket\ benefit\ direct\ deposit|kwela\ ticket\ benefits\ direct\ deposit|kwela\ ticket\ benefit\ in\ advance|kwela\ ticket\ benefits\ in\ advance|kwela\ ticket\ benefit\ in\ arrears|kwela\ ticket\ benefits\ in\ arrears|kwela\ ticket\ benefit\ upfront|kwela\ ticket\ benefits\ upfront|kwela\ ticket\ benefit\ on\ payday|kwela\ ticket\ benefits\ on\ payday|kwela\ ticket\ benefit\ paid\ monthly|kwela\ ticket\ benefits\ paid\ monthly|kwela\ ticket\ benefit\ paid\ weekly|kwela\ ticket\ benefits\ paid\ weekly|kwela\ ticket\ benefit\ paid\ annually|kwela\ ticket\ benefits\ paid\ annually|a\ kwela\ ticket\ benefit\ paid\ in\ cash|the\ kwela\ ticket\ benefit\ paid\ in\ cash|kwela\-ticket\-benefit\ paid\ in\ cash|kwela\-ticket\-benefits\ paid\ in\ cash|kwela\ ticket\ benefit\ subject\ to\ approval|kwela\ ticket\ benefits\ subject\ to\ approval|kwela\ ticket\ benefit\ upon\ approval|kwela\ ticket\ benefits\ upon\ approval|kwela\ ticket\ benefit\ after\ approval|kwela\ ticket\ benefits\ after\ approval|kwela\ ticket\ benefit\ with\ manager\ approval|kwela\ ticket\ benefits\ with\ manager\ approval|kwela\ ticket\ benefit\ subject\ to\ eligibility|kwela\ ticket\ benefits\ subject\ to\ eligibility|kwela\ ticket\ benefit\ if\ eligible|kwela\ ticket\ benefits\ if\ eligible|kwela\ ticket\ benefit\ when\ eligible|kwela\ ticket\ benefits\ when\ eligible|kwela\ ticket\ benefit\ for\ eligible\ employees|kwela\ ticket\ benefits\ for\ eligible\ employees|kwela\ ticket\ benefit\ for\ eligible\ staff|kwela\ ticket\ benefits\ for\ eligible\ staff|kwela\ ticket\ benefit\ while\ supplies\ last|kwela\ ticket\ benefits\ while\ supplies\ last|kwela\ ticket\ benefit\ limited\ availability|kwela\ ticket\ benefits\ limited\ availability|kwela\ ticket\ benefit\ first\ come\ first\ served|kwela\ ticket\ benefits\ first\ come\ first\ served|kwela\ ticket\ benefit\ subject\ to\ change|kwela\ ticket\ benefits\ subject\ to\ change|kwela\ ticket\ benefit\ may\ change|kwela\ ticket\ benefits\ may\ change|kwela\ ticket\ benefit\ at\ company\ discretion|kwela\ ticket\ benefits\ at\ company\ discretion|kwela\ ticket\ benefit\ with\ approval|kwela\ ticket\ benefits\ with\ approval|a\ kwela\ ticket\ benefit\ subject\ to\ approval|the\ kwela\ ticket\ benefit\ subject\ to\ approval|kwela\-ticket\-benefit\ subject\ to\ approval|kwela\-ticket\-benefits\ subject\ to\ approval|kwela\ ticket\ benefit\ via\ payroll|kwela\ ticket\ benefits\ via\ payroll|kwela\ ticket\ benefit\ through\ payroll|kwela\ ticket\ benefits\ through\ payroll|kwela\ ticket\ benefit\ enrollment|kwela\ ticket\ benefits\ enrollment|kwela\ ticket\ benefit\ enrolment|kwela\ ticket\ benefits\ enrolment|kwela\ ticket\ benefit\ for\ households|kwela\ ticket\ benefits\ for\ households|kwela\ ticket\ benefit\ \(hybrid\)|kwela\ ticket\ benefits\ \(hybrid\)|kwela\ ticket\ benefits\ \(remote\)|kwela\ ticket\ benefit\ \(onsite\)|kwela\ ticket\ benefits\ \(onsite\)|kwela\ ticket\ benefit\ payroll\ deduction|kwela\ ticket\ benefits\ payroll\ deduction|competitive\ kwela\ ticket\ benefit|competitive\ kwela\ ticket\ benefits|a\ competitive\ kwela\ ticket\ benefit|the\ competitive\ kwela\ ticket\ benefit|kwela\-ticket\-benefit\ via\ payroll|kwela\-ticket\-benefits\ via\ payroll|kwela\-ticket\-benefit\ enrollment|kwela\-ticket\-benefits\ enrollment|competitive\ kwela\-ticket\-benefit|competitive\ kwela\-ticket\-benefits|kwela\ ticket\ benefit\ via\ direct\ deposit|kwela\ ticket\ benefits\ via\ direct\ deposit|kwela\ ticket\ benefit\ through\ direct\ deposit|kwela\ ticket\ benefits\ through\ direct\ deposit|kwela\ ticket\ benefit\ upon\ enrollment|kwela\ ticket\ benefits\ upon\ enrollment|kwela\ ticket\ benefit\ on\ enrollment|kwela\ ticket\ benefits\ on\ enrollment|kwela\ ticket\ benefit\ \(full\-time\)|kwela\ ticket\ benefits\ \(full\-time\)|kwela\ ticket\ benefit\ \(part\-time\)|kwela\ ticket\ benefits\ \(part\-time\)|an\ excellent\ kwela\ ticket\ benefit|the\ excellent\ kwela\ ticket\ benefit|kwela\-ticket\-benefit\ via\ direct\ deposit|kwela\-ticket\-benefits\ via\ direct\ deposit|kwela\-ticket\-benefit\ upon\ enrollment|kwela\-ticket\-benefits\ upon\ enrollment|kwela\ ticket\ benefit\ for\ union\ members|kwela\ ticket\ benefits\ for\ union\ members|kwela\ ticket\ benefit\ for\ caregivers|kwela\ ticket\ benefits\ for\ caregivers|kwela\ ticket\ benefit\ for\ owners|kwela\ ticket\ benefits\ for\ owners|kwela\ ticket\ benefit\ for\ founders|kwela\ ticket\ benefits\ for\ founders|kwela\ ticket\ benefit\ for\ coordinators|kwela\ ticket\ benefits\ for\ coordinators|kwela\ ticket\ benefit\ for\ specialists|kwela\ ticket\ benefits\ for\ specialists|kwela\ ticket\ benefit\ for\ analysts|kwela\ ticket\ benefits\ for\ analysts|kwela\ ticket\ benefit\ for\ engineers|kwela\ ticket\ benefits\ for\ engineers|kwela\ ticket\ benefit\ for\ designers|kwela\ ticket\ benefits\ for\ designers|kwela\ ticket\ benefit\ for\ developers|kwela\ ticket\ benefits\ for\ developers|kwela\ ticket\ benefit\ for\ operators|kwela\ ticket\ benefits\ for\ operators|kwela\ ticket\ benefit\ for\ technicians|kwela\ ticket\ benefits\ for\ technicians|kwela\ ticket\ benefit\ for\ hourly\ workers|kwela\ ticket\ benefits\ for\ hourly\ workers|kwela\ ticket\ benefit\ for\ onsite\ workers|kwela\ ticket\ benefits\ for\ onsite\ workers|kwela\ ticket\ benefit\ is\ available|kwela\ ticket\ benefit\ is\ offered|kwela\ ticket\ benefits\ are\ available|kwela\ ticket\ benefits\ are\ offered|comes\ with\ kwela\ ticket\ benefit|comes\ with\ kwela\ ticket\ benefits|kwela\ ticket\ benefit\ 100\ dollars|kwela\ ticket\ benefits\ 100\ dollars|kwela\ ticket\ benefit\ \+\ more|kwela\ ticket\ benefits\ \+\ more|free\ kwela\ ticket\ benefit\ included|free\ kwela\ ticket\ benefits\ included|free\ kwela\ ticket\ benefit\ provided|free\ kwela\ ticket\ benefits\ provided|free\ kwela\ ticket\ benefit\ offered|free\ kwela\ ticket\ benefits\ offered|free\ kwela\ ticket\ benefit\ available|free\ kwela\ ticket\ benefits\ available|monthly\ kwela\ ticket\ benefit\ included|monthly\ kwela\ ticket\ benefits\ included|monthly\ kwela\ ticket\ benefit\ provided|monthly\ kwela\ ticket\ benefits\ provided|monthly\ kwela\ ticket\ benefit\ offered|monthly\ kwela\ ticket\ benefits\ offered|monthly\ kwela\ ticket\ benefit\ available|monthly\ kwela\ ticket\ benefits\ available)[.!)]?$/.test(x));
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
