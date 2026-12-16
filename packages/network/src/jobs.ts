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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futnet\ pass\ benefit|futnet\ pass\ benefit\ program|futnet\ pass\ provided\ benefit|futnet\ pass\ allowance\ benefit|futnet\ pass\ stipend\ benefit|futnet\ pass\ coverage\ benefit|futnet\ pass\ perk\ benefit\ program|futnet\ pass\ access\ benefit\ program|futnet\ pass\ benefit\ provided|employee\ futnet\ pass\ benefit|futnet\ pass\ benefit\ program\ provided|futnet\ pass\ benefits|futnet\ pass\ benefit\ included|futnet\ pass\ benefit\ package|includes\ futnet\ pass\ benefit|free\ futnet\ pass\ benefit|futnet\ pass\ benefit\-program|futnet\-pass\ benefit\-program|futnet\ pass\ benefit\ plan|futnet\ pass\ benefit\ offered|futnet\ pass\ benefits\ program|futnet\ pass\-benefit|futnet\-pass\ benefit|futnet\-pass\-benefit|futnet\ pass\-benefit\ program|futnet\ pass\ benefits\ package|employee\ futnet\ pass\ benefits|futnet\ pass\ benefits\ included|futnet\-pass\ benefits|futnet\ pass\ benefits\ plan|futnet\ pass\ benefits\ offered|includes\ futnet\ pass\ benefits|free\ futnet\ pass\ benefits|a\ futnet\ pass\ benefit|the\ futnet\ pass\ benefit|\(futnet\ pass\ benefit\)|futnet\ pass\ benefit\?|futnet\ pass\ benefit:|futnet\ pass\ benefits\ program\ provided|futnet–pass\ benefit|a\ futnet\ pass\ benefits|the\ futnet\ pass\ benefits|free\ futnet\ pass\ benefits\ program|includes\ futnet\ pass\ benefit\ program|free\ futnet\ pass\ benefit\ program|futnet\ pass\ benefit\ available|futnet\ pass\ benefits\ available|employee\ futnet\ pass\ benefits\ program|our\ futnet\ pass\ benefit|with\ futnet\ pass\ benefit|futnet\ pass–benefit|futnet\ pass\ benefit\ for\ employees|futnet\ pass\ benefits\ for\ employees|futnet\ pass\ benefit\ for\ all\ employees|futnet\ pass\ benefits\ for\ all\ employees|futnet\ pass\ benefit\ for\ staff|futnet\ pass\ benefits\ for\ staff|futnet\ pass\ benefit\ for\ all\ staff|futnet\ pass\ benefits\ for\ all\ staff|futnet—pass\ benefit|futnet\ pass—benefit|futnet—pass\ benefits|futnet\ pass—benefits|futnet–pass\ benefits|futnet\ pass–benefits|futnet\ pass\-benefits|futnet\-pass\-benefits|futnet\ pass\-benefits\ program|futnet\-pass\ benefits\ program|futnet\-pass\ benefit\ program|futnet\-pass\ benefit\ plan|futnet\-pass\ benefits\ plan|futnet\ pass\ benefit\ programs|futnet\ pass\ benefits\ programs|futnet\ pass\ benefits\-program|futnet–pass\ benefit\ program|futnet—pass\ benefit\ program|a\ futnet\ pass\ benefit\ program|the\ futnet\ pass\ benefit\ program|a\ futnet\ pass\ benefits\ program|futnet–pass–benefit|futnet–pass–benefits|futnet—pass—benefit|futnet\ pass\ benefit\ for\ team|futnet\ pass\ benefits\ for\ team|futnet\ pass\ benefit\ for\ the\ team|futnet\ pass\ benefits\ for\ the\ team|including\ futnet\ pass\ benefit|including\ futnet\ pass\ benefits|includes\ a\ futnet\ pass\ benefit|includes\ the\ futnet\ pass\ benefit|including\ a\ futnet\ pass\ benefit|including\ the\ futnet\ pass\ benefit|your\ futnet\ pass\ benefit|futnet\ pass\ benefit\ packages|futnet\ pass\ benefit\ plans|futnet\ pass\ benefits\ packages|futnet\ pass\ benefits\ plans|futnet\ pass\ benefit\ for\ everyone|futnet\ pass\ benefits\ for\ everyone|futnet\ pass\ benefit\ for\ members|futnet\ pass\ benefit\ for\ workers|futnet—pass—benefits|futnet\ pass\ benefit\ for\ team\ members|futnet\ pass\ benefits\ for\ team\ members|futnet\ pass\ benefit\ for\ the\ team\ members|futnet\ pass\ benefit\ for\ all\ team\ members|futnet\ pass\ benefit\ for\ colleagues|futnet\ pass\ benefits\ for\ colleagues|futnet\ pass\ benefit\ for\ teammates|futnet\ pass\ benefits\ for\ teammates|futnet\ pass\ benefits\ for\ workers|futnet\ pass\ benefit\ for\ all\ workers|futnet\ pass\ benefit\ for\ personnel|futnet\ pass\ benefits\ for\ personnel|futnet\ pass\ benefits\ for\ all\ workers|futnet\ pass\ benefit\ for\ all\ colleagues|futnet\ pass\ benefits\ for\ all\ colleagues|futnet\ pass\ benefit\ for\ all\ teammates|futnet\ pass\ benefits\ for\ all\ teammates|futnet\ pass\ benefit\ for\ all\ personnel|futnet\ pass\ benefits\ for\ all\ personnel|futnet\ pass\ benefits\ for\ all\ members|futnet\ pass\ benefit\ for\ all\ members|futnet\ pass\ benefit\ program\ for\ employees|futnet\ pass\ benefits\ program\ for\ employees|futnet\ pass\ benefit\ plan\ for\ staff|futnet\ pass\ benefits\ plan\ for\ staff|futnet\ pass\ benefit\ program\ for\ staff|futnet\ pass\ benefit\ plan\ for\ employees|futnet\ pass\ benefits\ program\ for\ staff|futnet\ pass\ benefits\ plan\ for\ employees|futnet\ pass\ benefit\ for\ our\ staff|futnet\ pass\ benefits\ for\ our\ staff|futnet\ pass\ benefit\ for\ our\ team|futnet\ pass\ benefits\ for\ our\ team|futnet\ pass\ benefit\ for\ our\ employees|employee\ futnet\ pass\ benefit\ program|employee\ futnet\ pass\ benefit\ plan|employees\ futnet\ pass\ benefit\ program|staff\ futnet\ pass\ benefit\ program|monthly\ futnet\ pass\ benefit|monthly\ futnet\ pass\ benefits|monthly\ futnet\ pass\ benefit\ program|monthly\ futnet\ pass\ benefits\ program|monthly\ futnet\ pass\ benefit\ plan|monthly\ futnet\ pass\ benefits\ plan|free\ futnet\ pass\ benefit\ plan|free\ futnet\ pass\ benefits\ plan|futnet\ pass\ benefit\ plan\ provided|futnet\ pass\ benefits\ plan\ provided|futnet\ pass\ benefit\ package\ provided|our\ futnet\ pass\ benefits|futnet\-pass\ benefit\ for\ staff|futnet\-pass\ benefits\ for\ staff|futnet\-pass\ benefit\ for\ employees|futnet\-pass\ benefit\ for\ team|futnet\-pass\ benefit\ for\ all\ employees|futnet\-pass\ benefit\ for\ all\ staff|futnet\ pass\ benefit\ for\ contractors|futnet\ pass\ benefits\ for\ contractors|futnet\ pass\ benefit\ scheme|futnet\ pass\ benefits\ scheme|a\ futnet\-pass\-benefit|a\ futnet\-pass\ benefit|a\ futnet\ pass\-benefit|the\ futnet\-pass\-benefit|the\ futnet\-pass\ benefits|the\ futnet\ pass\-benefits|the\ futnet\-pass\-benefits|futnet\-pass\ benefits\ programs|futnet\-pass\-benefits\ programs|futnet\ pass\-benefits\ programs|annual\ futnet\ pass\ benefit|annual\ futnet\ pass\ benefits|annual\ futnet\ pass\ benefit\ program|annual\ futnet\ pass\ benefit\ plan|futnet\ pass\ benefit\ for\ interns|futnet\ pass\ benefits\ for\ interns|futnet\ pass\ benefit\ program\ for\ interns|generous\ futnet\ pass\ benefit|generous\ futnet\ pass\ benefits|futnet\ pass\ benefit\ for\ you|futnet\ pass\ benefits\ for\ you|with\ a\ futnet\ pass\ benefit|with\ a\ futnet\ pass\ benefits|futnet\ pass\ benefit\ program\ for\ team|futnet\ pass\ benefits\ program\ for\ team|futnet\ pass\ benefit\ plan\ for\ team|futnet\ pass\ benefits\ plan\ for\ team|futnet\ pass\ benefit\ program\ for\ the\ team|futnet\ pass\ benefit\ plan\ for\ the\ team|futnet\ pass\ benefit\ program\ for\ our\ team|futnet\ pass\ benefit\ plan\ for\ our\ team|futnet\ pass\ benefit\ package\ for\ team|futnet\ pass\ benefits\ package\ for\ team|futnet\ pass\ benefit\ programs\ for\ team|futnet\ pass\ benefit\ plans\ for\ team|futnet\ pass\ benefit\ for\ new\ hires|futnet\ pass\ benefits\ for\ new\ hires|futnet\ pass\ benefit\ program\ for\ new\ hires|quarterly\ futnet\ pass\ benefit|quarterly\ futnet\ pass\ benefits|quarterly\ futnet\ pass\ benefit\ program|quarterly\ futnet\ pass\ benefit\ plan|futnet\ passs\ benefit|futnet\ passs\ benefits|futnet\ pass\ benefit\ monthly|futnet\ pass\ benefits\ monthly|wellness\ futnet\ pass\ benefit|futnet\ pass\ benefit\.\.\.|futnet\ pass\ benefit\ program\ for\ all\ employees|futnet\ pass\ benefit\ plan\ for\ all\ staff|futnet\ pass\ benefit\ package\ for\ employees|futnet\ pass\ benefit\ program\ for\ contractors|futnet\ pass\ benefit\ scheme\ for\ employees|futnet\ pass\ benefit\ available\ for\ employees|futnet\ pass\ benefit\ included\ for\ staff|futnet\ pass\ benefit\ stipend|futnet\ pass\ benefit\ of\ \$100|futnet\ pass\ benefits\ program\ for\ all\ employees|futnet\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ futnet\ pass\ benefit|free\ monthly\ futnet\ pass\ benefits|monthly\ free\ futnet\ pass\ benefit|free\ weekly\ futnet\ pass\ benefit|free\ annual\ futnet\ pass\ benefit|free\ quarterly\ futnet\ pass\ benefit|weekly\ futnet\ pass\ benefit|weekly\ futnet\ pass\ benefits|daily\ futnet\ pass\ benefit|daily\ futnet\ pass\ benefits|generous\ futnet\ pass\ benefit\ program|generous\ futnet\ pass\ benefits\ program|generous\ futnet\ pass\ benefit\ plan|generous\ futnet\ pass\ benefit\ package|monthly\ futnet\ pass\ benefit\ package|monthly\ futnet\ pass\ benefits\ package|annual\ futnet\ pass\ benefit\ package|quarterly\ futnet\ pass\ benefit\ package|weekly\ futnet\ pass\ benefit\ package|monthly\ futnet\ pass\ stipend\ benefit|futnet\ pass\ benefit\ entitlement|futnet\ pass\ benefits\ entitlement|futnet\ pass\ benefit\ offer|futnet\ pass\ benefits\ offer|futnet\ pass\ benefit\ perk|futnet\ pass\ benefits\ perk|futnet\ pass\ benefit\ available\ for\ staff|futnet\ pass\ benefit\ \(included\)|futnet\ pass\ benefits\ \(included\)|free\ futnet\ pass\ benefit\ for\ staff|free\ futnet\ pass\ benefits\ for\ staff|free\ futnet\ pass\ benefit\ for\ employees|free\ futnet\ pass\ benefits\ for\ employees|free\ futnet\ pass\ benefit\ for\ team|free\ futnet\ pass\ benefit\ for\ all\ staff|free\ futnet\ pass\ benefit\ for\ our\ staff|free\ futnet\ pass\ benefit\ for\ our\ team|our\ futnet\ pass\ benefit\ program|our\ futnet\ pass\ benefits\ program|our\ futnet\ pass\ benefit\ plan|our\ futnet\ pass\ benefits\ plan|our\ futnet\ pass\ benefit\ package|our\ futnet\ pass\ benefits\ package|your\ futnet\ pass\ benefit\ program|your\ futnet\ pass\ benefit\ plan|futnet\ pass\ benefit\ for\ remote\ staff|futnet\ pass\ benefits\ for\ remote\ staff|futnet\ pass\ benefit\ for\ remote\ employees|futnet\ pass\ benefits\ for\ remote\ employees|futnet\ pass\ benefit\ for\ remote\ team|futnet\ pass\ benefit\ for\ remote\ workers|futnet\ pass\ benefit\ for\ remote\ team\ members|remote\ futnet\ pass\ benefit|remote\ futnet\ pass\ benefits|remote\ futnet\ pass\ benefit\ program|futnet\ pass\ benefit\ for\ hybrid\ staff|futnet\ pass\ benefit\ for\ hybrid\ employees|hybrid\ futnet\ pass\ benefit|futnet\ pass\ benefit\ for\ on\-site\ staff|staff\ futnet\ pass\ benefit|staff\ futnet\ pass\ benefits|futnet\ pass\ benefit\ schemes|futnet\ pass\ benefits\ schemes|futnet\ pass\ benefit\ of\ \$50|futnet\ pass\ benefits\ of\ \$50|futnet\ pass\ benefit\ of\ \$25|futnet\ pass\ benefit\ of\ \$200|monthly\ free\ futnet\ pass\ benefits|free\ monthly\ futnet\ pass\ benefit\ program|with\ futnet\ pass\ benefits|with\ the\ futnet\ pass\ benefit|with\ the\ futnet\ pass\ benefits|our\ futnet\ pass\ benefit\ for\ staff|our\ futnet\ pass\ benefits\ for\ staff|our\ futnet\ pass\ benefit\ for\ employees|our\ futnet\ pass\ benefit\ for\ team|your\ futnet\ pass\ benefit\ for\ staff|futnet\ pass\ benefits\ provided|futnet\ pass\ benefit\ provided\ for\ staff|weekly\ futnet\ pass\ benefit\ program|weekly\ futnet\ pass\ benefits\ program|weekly\ futnet\ pass\ benefit\ plan|daily\ futnet\ pass\ benefit\ program|futnet\ pass\ benefit\ for\ part\-timers|futnet\ pass\ benefits\ for\ part\-timers|futnet\ pass\ benefit\ for\ part\-time\ staff|futnet\ pass\ benefit\ for\ full\-time\ staff|complimentary\ futnet\ pass\ benefit|complimentary\ futnet\ pass\ benefits|futnet\ pass\ benefit\ for\ vendors|futnet\ pass\ benefits\ for\ vendors|futnet\ pass\ benefit\ onsite|futnet\ pass\ benefits\ onsite|futnet\ pass\ benefit\ on\-site|futnet\ pass\ benefit\ for\ seasonal\ staff|futnet\ pass\ benefits\ for\ seasonal\ staff|futnet\ pass\ benefit\ for\ temporary\ staff|futnet\ pass\ benefits\ for\ temporary\ staff|futnet\ pass\ benefit\ for\ contract\ staff|futnet\ pass\ benefits\ for\ contract\ staff|futnet\ pass\ benefits\ for\ on\-site\ staff|futnet\ pass\ benefits\ for\ on\-site\ employees|futnet\ pass\ benefits\ for\ hybrid\ staff|futnet\ pass\ benefits\ for\ hybrid\ employees|futnet\ pass\ benefit\ for\ hybrid\ team|futnet\ pass\ benefits\ for\ hybrid\ team|futnet\ pass\ benefits\ for\ remote\ workers|futnet\ pass\ benefit\ for\ on\-site\ team|futnet\ pass\ benefits\ for\ on\-site\ team|futnet\ pass\ benefit\ for\ on\-site\ workers|futnet\ pass\ benefits\ for\ on\-site\ workers|futnet\ pass\ benefit\ included\ for\ everyone|futnet\ pass\ benefits\ included\ for\ everyone|futnet\ pass\ benefit\ \(free\)|futnet\ pass\ benefits\ \(free\)|futnet\ pass\ benefit\ for\ seasonal\ employees|futnet\ pass\ benefit\ for\ temporary\ employees|seasonal\ futnet\ pass\ benefit|temporary\ futnet\ pass\ benefit|futnet\ pass\ benefit\ for\ seasonal\ workers|futnet\ pass\ benefits\ for\ seasonal\ workers|futnet\ pass\ benefit\ for\ contract\ workers|futnet\ pass\ benefits\ for\ contract\ workers|futnet\ pass\ benefit\ for\ hybrid\ workers|futnet\ pass\ benefits\ for\ hybrid\ workers|futnet\ pass\ benefit\ options|futnet\ pass\ benefits\ options|futnet\ pass\ benefit\ option|futnet\ pass\ benefit\ for\ volunteers|futnet\ pass\ benefits\ for\ volunteers|futnet\ pass\ benefits\?|futnet\ pass\ benefits:|futnet\ pass\ benefits\.|futnet\ pass\ benefits!|futnet\ pass\ benefits\)|futnet\ pass\ benefit\ included\ for\ all|employees\ futnet\ pass\ benefit|employees\ futnet\ pass\ benefits|a\ futnet\ pass\ benefit\ for\ employees|a\ futnet\ pass\ benefit\ for\ staff|the\ futnet\ pass\ benefit\ for\ employees|the\ futnet\ pass\ benefit\ for\ staff|futnet\ pass\ benefit\ for\ the\ whole\ team|futnet\ pass\ benefits\ for\ the\ whole\ team|futnet\ pass\ benefit\ for\ everybody|futnet\ pass\ benefits\ for\ everybody|paid\ futnet\ pass\ benefit|paid\ futnet\ pass\ benefits|futnet\ pass\ benefit\ reimbursement|futnet\ pass\ benefits\ reimbursement|futnet\ pass\ benefit\ for\ new\ staff|futnet\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ futnet\ pass\ benefit|includes\ generous\ futnet\ pass\ benefit|futnet\ pass\ benefit\ for\ new\ employees|futnet\ pass\ benefits\ for\ new\ employees|futnet\ pass\ benefit\ for\ all|futnet\ pass\ benefits\ for\ all|futnet\ pass\ benefit\ for\ the\ staff|futnet\ pass\ benefits\ for\ the\ staff|futnet\ pass\ benefit\ for\ the\ employees|futnet\ pass\ benefits\ for\ the\ employees|futnet\ pass\ benefit\ for\ people|futnet\ pass\ benefits\ for\ people|futnet\ pass\ benefit\ for\ the\ office|futnet\ pass\ benefits\ for\ the\ office|offers\ futnet\ pass\ benefit|offers\ futnet\ pass\ benefits|futnet\ pass\ benefit\ at\ no\ cost|futnet\ pass\ benefits\ at\ no\ cost|futnet\ pass\ benefit\ annually|futnet\ pass\ benefits\ annually|futnet\ pass\ benefit\ yearly|futnet\ pass\ benefits\ yearly|futnet\ pass\ benefit\ for\ staff\ members|futnet\ pass\ benefits\ for\ staff\ members|futnet\ pass\ benefit\ of\ \$75|futnet\ pass\ benefit\ of\ \$150|futnet\ pass\ benefit\ of\ \$1000|yearly\ futnet\ pass\ benefit|yearly\ futnet\ pass\ benefits|we\ offer\ a\ futnet\ pass\ benefit|we\ offer\ futnet\ pass\ benefit|futnet\ pass\ benefit\ applies|futnet\ pass\ benefits\ apply|futnet\ pass\ benefit\ eligibility|futnet\ pass\ benefits\ eligibility|futnet\ pass\ benefit\ for\ freelancers|futnet\ pass\ benefits\ for\ freelancers|futnet\ pass\ benefit\ for\ gig\ workers|futnet\ pass\ benefit\ for\ shift\ workers|futnet\ pass\ benefit\ for\ night\ staff|futnet\ pass\ benefit\ for\ weekend\ staff|futnet\ pass\ benefit\ for\ hourly\ staff|futnet\ pass\ benefit\ for\ managers|futnet\ pass\ benefit\ for\ directors|futnet\ pass\ benefit\ for\ drivers|futnet\ pass\ benefit\ for\ nurses|futnet\ pass\ benefit\ for\ trainees|futnet\ pass\ benefit\ for\ part\-time\ workers|futnet\ pass\ benefits\ for\ part\-time\ workers|futnet\ pass\ benefit\ for\ full\-time\ workers|futnet\ pass\ benefits\ for\ full\-time\ workers|futnet\ pass\ benefit\ for\ our\ contractors|futnet\ pass\ benefits\ for\ our\ contractors|futnet\ pass\ benefit\ of\ \$250|futnet\ pass\ benefit\ of\ \$300|futnet\ pass\ benefit\ worth\ \$100|futnet\ pass\ benefit\ worth\ \$500|futnet\ pass\ benefit\ up\ to\ \$100|futnet\ pass\ benefits\ up\ to\ \$100|futnet\ pass\ benefit\ \(monthly\)|futnet\ pass\ benefits\ \(monthly\)|futnet\ pass\ benefit\ \(remote\)|futnet\ pass\ benefit\ \(for\ employees\)|futnet\ pass\ benefit\ subsidy|futnet\ pass\ benefit\ discount|futnet\ pass\ benefit\ voucher|subsidized\ futnet\ pass\ benefit|subsidized\ futnet\ pass\ benefits|company\ futnet\ pass\ benefit|company\ futnet\ pass\ benefits|futnet\ pass\ benefit\ –\ program|futnet\ pass\ benefit\ –\ included|futnet\ pass\ benefit!!|futnet\ pass\ benefits!!|futnet\ pass\ benefit!\?|futnet\ pass\ benefit\ for\ students|futnet\ pass\ benefits\ for\ students|futnet\ pass\ benefit\ for\ learners|futnet\ pass\ benefits\ for\ learners|futnet\ pass\ benefit\ for\ pupils|futnet\ pass\ benefit\ for\ teachers|futnet\ pass\ benefit\ for\ parents|futnet\ pass\ benefit\ for\ graduates|futnet\ pass\ benefit\ for\ alumni|futnet\ pass\ benefit\ for\ a\ student|student\ futnet\ pass\ benefit|student\ futnet\ pass\ benefits|futnet\ pass\ benefit\ credit|futnet\ pass\ benefits\ credit|futnet\ pass\ benefit\ credits|futnet\ pass\ benefit\ worth\ \$250|futnet\ pass\ benefits\ worth\ \$250|futnet\ pass\ benefit\ worth\ \$50|futnet\ pass\ benefit\ worth\ \$200|futnet\ pass\ benefit\ worth\ \$75|futnet\ pass\ benefit\ worth\ \$150|futnet\ pass\ benefit\ of\ \$500|futnet\ pass\ benefits\ of\ \$500|futnet\ pass\ benefit\ up\ to\ \$250|futnet\ pass\ benefits\ up\ to\ \$250|futnet\ pass\ benefit\ allowance|futnet\ pass\ benefits\ allowance|futnet\ pass\ benefit\ cashback|futnet\ pass\ benefit\ rebate|futnet\ pass\ benefit\ refund|futnet\ pass\ benefit\-programs|futnet\ pass\ benefits\-programs|futnet\ pass\ benefit\-plans|futnet\ pass\ benefit\-packages|futnet\ pass\ benefit–program|futnet\ pass\ benefit–programs|futnet\ pass\ benefit–plan|futnet\ pass\ benefit–plans|futnet\ pass\ benefit–package|futnet\ pass\ benefit–packages|futnet\ pass\ benefits–program|futnet\ pass\ benefits–programs|futnet\ pass\ benefit—program|futnet\ pass\ benefit—programs|futnet\ pass\ benefit—plan|futnet\ pass\ benefit—package|futnet\ pass\ benefit\ \(staff\)|futnet\ pass\ benefits\ \(staff\)|futnet\ pass\ benefit\ \(employees\)|futnet\ pass\ benefit\ \(team\)|futnet\ pass\ benefit\ \(all\ staff\)|futnet\ pass\ benefit\ \(everyone\)|futnet\ pass\ benefit\ \(for\ staff\)|no\ futnet\ pass\ benefit|no\ futnet\ pass\ benefits|futnet\ pass\ benefit\ policy|futnet\ pass\ benefits\ policy|futnet\ pass\ benefit\ policies|futnet\ pass\ benefits–plan|futnet\ pass\ benefits–plans|futnet\ pass\ benefits–package|futnet\ pass\ benefits–packages|futnet\ pass\ benefits—program|futnet\ pass\ benefits—programs|futnet\ pass\ benefits—plan|futnet\ pass\ benefits—plans|futnet\ pass\ benefits—package|futnet\ pass\ benefits—packages|futnet\ pass\ benefit—plans|futnet\ pass\ benefit—packages|futnet\ pass\ benefit\-perk|futnet\ pass\ benefit\-perks|futnet\ pass\ benefits\-perk|futnet\ pass\ benefit\-scheme|futnet\ pass\ benefit\-schemes|futnet\ pass\ benefit\-option|futnet\ pass\ benefit\-options|futnet\ pass\ benefit\-policy|futnet\ pass\ benefit\-policies|futnet\ pass\ benefit\-entitlement|futnet\ pass\ benefit\-reimbursement|futnet\ pass\ benefit\-stipend|futnet\ pass\ benefit\-allowance|a\ futnet\ pass\ benefit\ plan|a\ futnet\ pass\ benefit\ plans|a\ futnet\ pass\ benefit\ package|a\ futnet\ pass\ benefit\ packages|a\ futnet\ pass\ benefits\ plan|a\ futnet\ pass\ benefits\ package|a\ futnet\ pass\ benefit\ perk|a\ futnet\ pass\ benefit\ scheme|a\ futnet\ pass\ benefit\ policy|the\ futnet\ pass\ benefit\ plan|the\ futnet\ pass\ benefit\ package|the\ futnet\ pass\ benefits\ plan|the\ futnet\ pass\ benefits\ package|the\ futnet\ pass\ benefit\ perk|the\ futnet\ pass\ benefit\ scheme|futnet\ pass\ benefit\ today|futnet\ pass\ benefits\ today|futnet\ pass\ benefit\ now|futnet\ pass\ benefits\ now|futnet\ pass\ benefit\ plan\ today|futnet\ pass\ benefit\ program\ today|futnet\ pass\ benefit\ of\ \$400|futnet\ pass\ benefits\ of\ \$400|futnet\ pass\ benefit\ worth\ \$400|futnet\ pass\ benefits\ worth\ \$400|futnet\ pass\ benefit\ up\ to\ \$400|futnet\ pass\ benefits\ up\ to\ \$400|futnet\ pass\ benefit\ of\ \$600|futnet\ pass\ benefits\ of\ \$600|futnet\ pass\ benefit\ worth\ \$600|futnet\ pass\ benefits\ worth\ \$600|futnet\ pass\ benefit\ up\ to\ \$600|futnet\ pass\ benefits\ up\ to\ \$600|futnet\ pass\ benefit\ of\ \$800|futnet\ pass\ benefits\ of\ \$800|futnet\ pass\ benefit\ worth\ \$800|futnet\ pass\ benefits\ worth\ \$800|futnet\ pass\ benefit\ up\ to\ \$800|futnet\ pass\ benefits\ up\ to\ \$800|futnet\ pass\ benefit\ for\ dads|futnet\ pass\ benefits\ for\ dads|futnet\ pass\ benefit\ for\ fathers|futnet\ pass\ benefits\ for\ fathers|futnet\ pass\ benefits\ for\ parents|futnet\ pass\ benefit\ for\ crew|futnet\ pass\ benefits\ for\ crew|futnet\ pass\ benefit\ for\ aides|futnet\ pass\ benefits\ for\ aides|futnet\ pass\ benefit\ for\ temps|futnet\ pass\ benefits\ for\ temps|futnet\ pass\ benefit\ for\ helpers|futnet\ pass\ benefits\ for\ helpers|futnet\ pass\ benefit\ for\ apprentices|futnet\ pass\ benefits\ for\ apprentices|futnet\ pass\ benefit\ for\ applicants|futnet\ pass\ benefits\ for\ applicants|futnet\ pass\ benefit\ for\ candidates|futnet\ pass\ benefits\ for\ candidates|futnet\ pass\ benefit\ for\ executives|futnet\ pass\ benefits\ for\ executives|futnet\ pass\ benefit\ bonus|futnet\ pass\ benefits\ bonus|futnet\ pass\ benefit\ grant|futnet\ pass\ benefits\ grant|futnet\ pass\ benefit\ points|futnet\ pass\ benefits\ points|futnet\ pass\ benefit\ reward|futnet\ pass\ benefits\ reward|futnet\ pass\ benefit\ coverage|futnet\ pass\ benefits\ coverage|futnet\ pass\ benefit\ fund|futnet\ pass\ benefits\ fund|futnet\ pass\ benefit\ support|futnet\ pass\ benefits\ support|additional\ futnet\ pass\ benefit|additional\ futnet\ pass\ benefits|extra\ futnet\ pass\ benefit|extra\ futnet\ pass\ benefits|futnet\ pass\ benefit\ \$400|futnet\ pass\ benefits\ \$400|futnet\ pass\ benefit\ \$600|futnet\ pass\ benefits\ \$600|futnet\ pass\ benefit\ \$800|futnet\ pass\ benefits\ \$800|futnet\ pass\ benefit\ \$900|futnet\ pass\ benefits\ \$900|futnet\ pass\ benefit\ of\ \$900|futnet\ pass\ benefits\ of\ \$900|futnet\ pass\ benefit\ worth\ \$900|futnet\ pass\ benefits\ worth\ \$900|futnet\ pass\ benefit\ up\ to\ \$900|futnet\ pass\ benefits\ up\ to\ \$900|futnet\ pass\ benefit\ for\ moms|futnet\ pass\ benefits\ for\ moms|futnet\ pass\ benefit\ for\ mothers|futnet\ pass\ benefits\ for\ mothers|futnet\ pass\ benefit\ for\ kids|futnet\ pass\ benefits\ for\ kids|futnet\ pass\ benefit\ for\ children|futnet\ pass\ benefits\ for\ children|futnet\ pass\ benefit\ for\ seniors|futnet\ pass\ benefits\ for\ seniors|futnet\ pass\ benefit\ for\ retirees|futnet\ pass\ benefits\ for\ retirees|futnet\ pass\ benefit\ for\ veterans|futnet\ pass\ benefits\ for\ veterans|futnet\ pass\ benefit\ for\ spouses|futnet\ pass\ benefits\ for\ spouses|futnet\ pass\ benefit\ for\ partners|futnet\ pass\ benefits\ for\ partners|futnet\ pass\ benefit\ for\ families|futnet\ pass\ benefits\ for\ families|futnet\ pass\ benefit\ for\ dependents|futnet\ pass\ benefits\ for\ dependents|futnet\ pass\ benefit\ card|futnet\ pass\ benefits\ card|futnet\ pass\ benefit\ pass|futnet\ pass\ benefits\ pass|futnet\ pass\ benefit\ access|futnet\ pass\ benefits\ access|futnet\ pass\ benefit\ entry|futnet\ pass\ benefits\ entry|futnet\ pass\ benefit\ \$1000|futnet\ pass\ benefits\ \$1000|futnet\ pass\ benefit\ worth\ \$1000|futnet\ pass\ benefits\ worth\ \$1000|futnet\ pass\ benefit\ up\ to\ \$1000|futnet\ pass\ benefits\ up\ to\ \$1000|futnet\ pass\ benefit\ \$125|futnet\ pass\ benefits\ \$125|futnet\ pass\ benefit\ \$175|futnet\ pass\ benefits\ \$175|futnet\ pass\ benefit\ for\ grandparents|futnet\ pass\ benefits\ for\ grandparents|futnet\ pass\ benefit\ for\ toddlers|futnet\ pass\ benefits\ for\ toddlers|futnet\ pass\ benefit\ for\ infants|futnet\ pass\ benefits\ for\ infants|futnet\ pass\ benefit\ for\ babies|futnet\ pass\ benefits\ for\ babies|futnet\ pass\ benefit\ for\ teens|futnet\ pass\ benefits\ for\ teens|futnet\ pass\ benefit\ for\ teenagers|futnet\ pass\ benefits\ for\ teenagers|futnet\ pass\ benefit\ for\ adults|futnet\ pass\ benefits\ for\ adults|futnet\ pass\ benefit\ for\ women|futnet\ pass\ benefits\ for\ women|futnet\ pass\ benefit\ for\ men|futnet\ pass\ benefits\ for\ men|futnet\ pass\ benefit\ for\ girls|futnet\ pass\ benefits\ for\ girls|futnet\ pass\ benefit\ for\ boys|futnet\ pass\ benefits\ for\ boys|futnet\ pass\ benefit\ ticket|futnet\ pass\ benefits\ ticket|futnet\ pass\ benefits\ voucher|futnet\ pass\ benefit\ membership|futnet\ pass\ benefits\ membership|futnet\ pass\ benefit\ subscription|futnet\ pass\ benefits\ subscription|futnet\ pass\ benefit\ \$1500|futnet\ pass\ benefits\ \$1500|futnet\ pass\ benefit\ worth\ \$1500|futnet\ pass\ benefits\ worth\ \$1500|futnet\ pass\ benefit\ up\ to\ \$1500|futnet\ pass\ benefits\ up\ to\ \$1500|futnet\ pass\ benefit\ \$225|futnet\ pass\ benefits\ \$225|futnet\ pass\ benefit\ \$275|futnet\ pass\ benefits\ \$275|futnet\ pass\ benefit\ is\ included|futnet\ pass\ benefits\ are\ included|futnet\ pass\ benefit\ is\ provided|futnet\ pass\ benefits\ are\ provided|futnet\ pass\ benefit\ \-\ included|futnet\ pass\ benefits\ \-\ included|futnet\ pass\ benefit\ \-\ provided|futnet\ pass\ benefits\ \-\ provided|a\ monthly\ futnet\ pass\ benefit|a\ monthly\ futnet\ pass\ benefits|the\ monthly\ futnet\ pass\ benefit|futnet\ pass\ benefit\ per\ month|futnet\ pass\ benefits\ per\ month|futnet\ pass\ benefit\ per\ year|futnet\ pass\ benefits\ per\ year|futnet\ pass\ benefit\ \(worth\ \$100\)|futnet\ pass\ benefits\ \(worth\ \$100\)|futnet\ pass\ benefit\ \&\ more|futnet\ pass\ benefits\ \&\ more|futnet\ pass\ benefit\ from\ day\ one|futnet\ pass\ benefits\ from\ day\ one|futnet\ pass\ benefit\ for\ every\ employee|futnet\ pass\ benefits\ for\ every\ employee|futnet\ pass\ benefit\ for\ each\ employee|futnet\ pass\ benefits\ for\ each\ employee|futnet\ pass\ benefit\ for\ every\ worker|futnet\ pass\ benefits\ for\ every\ worker|futnet\ pass\ benefit\ for\ each\ worker|futnet\ pass\ benefits\ for\ each\ worker|futnet\ pass\ benefit\ for\ employee|futnet\ pass\ benefits\ for\ employee|futnet\ pass\ benefit\ for\ worker|futnet\ pass\ benefits\ for\ worker|futnet\ pass\ benefit\ for\ all\ the\ staff|futnet\ pass\ benefits\ for\ all\ the\ staff|futnet\ pass\ benefit\ for\ all\ the\ employees|futnet\ pass\ benefits\ for\ all\ the\ employees|futnet\ pass\ benefit\ perks|futnet\ pass\ benefits\ perks|futnet\ pass\ benefit\ weekly|futnet\ pass\ benefits\ weekly|futnet\ pass\ benefit\ \$700|futnet\ pass\ benefits\ \$700|futnet\ pass\ benefit\ \$500|futnet\ pass\ benefits\ \$500|futnet\ pass\ benefit\ worth\ \$950|futnet\ pass\ benefits\ worth\ \$950|futnet\ pass\ benefit\ worth\ \$700|futnet\ pass\ benefits\ worth\ \$700|futnet\ pass\ benefit\ up\ to\ \$700|futnet\ pass\ benefits\ up\ to\ \$700|futnet\ pass\ benefit\ for\ sons|futnet\ pass\ benefits\ for\ sons|futnet\ pass\ benefit\ for\ daughters|futnet\ pass\ benefits\ for\ daughters|futnet\ pass\ benefit\ for\ siblings|futnet\ pass\ benefits\ for\ siblings|futnet\ pass\ benefit\ for\ brothers|futnet\ pass\ benefits\ for\ brothers|futnet\ pass\ benefit\ for\ sisters|futnet\ pass\ benefits\ for\ sisters|futnet\ pass\ benefit\ for\ husbands|futnet\ pass\ benefits\ for\ husbands|futnet\ pass\ benefit\ for\ wives|futnet\ pass\ benefits\ for\ wives|futnet\ pass\ benefit\ for\ grandchildren|futnet\ pass\ benefits\ for\ grandchildren|futnet\ pass\ benefit\ for\ nieces|futnet\ pass\ benefits\ for\ nieces|futnet\ pass\ benefit\ for\ nephews|futnet\ pass\ benefits\ for\ nephews|futnet\ pass\ benefit\ for\ uncles|futnet\ pass\ benefits\ for\ uncles|futnet\ pass\ benefit\ for\ aunts|futnet\ pass\ benefits\ for\ aunts|futnet\ pass\ benefit\ for\ cousins|futnet\ pass\ benefits\ for\ cousins|futnet\ pass\ benefit\ wallet|futnet\ pass\ benefits\ wallet|futnet\ pass\ benefit\ gift|futnet\ pass\ benefits\ gift|futnet\ pass\ benefit\ coupon|futnet\ pass\ benefits\ coupon|futnet\ pass\ benefit\ deal|futnet\ pass\ benefits\ deal|futnet\ pass\ benefit\ credit\ card|futnet\ pass\ benefits\ credit\ card|futnet\ pass\ benefit\ gift\ card|futnet\ pass\ benefits\ gift\ card|futnet\ pass\ benefit\ \$2000|futnet\ pass\ benefits\ \$2000|futnet\ pass\ benefit\ worth\ \$2000|futnet\ pass\ benefits\ worth\ \$2000|futnet\ pass\ benefit\ up\ to\ \$2000|futnet\ pass\ benefits\ up\ to\ \$2000|futnet\ pass\ benefit\ \$325|futnet\ pass\ benefits\ \$325|futnet\ pass\ benefit\ \$375|futnet\ pass\ benefits\ \$375|futnet\ pass\ benefit…|futnet\ pass\ benefits…|futnet\ pass\ benefit\ …|futnet\ pass\ benefits\ …|futnet\ pass\ benefit\-|futnet\ pass\ benefits\-|futnet\ pass\ benefit\ \-|futnet\ pass\ benefits\ \-|futnet\ pass\ benefit–|futnet\ pass\ benefits–|futnet\ pass\ benefit—|futnet\ pass\ benefits—|futnet\ pass\ benefit\ wallet\ for\ employees|futnet\ pass\ benefits\ wallet\ for\ employees|futnet\ pass\ benefit\ wallet\ for\ staff|futnet\ pass\ benefits\ wallet\ for\ staff|futnet\ pass\ benefit\ for\ in\-laws|futnet\ pass\ benefits\ for\ in\-laws|futnet\ pass\ benefit\ for\ stepchildren|futnet\ pass\ benefits\ for\ stepchildren|futnet\ pass\ benefit\ for\ stepkids|futnet\ pass\ benefits\ for\ stepkids|futnet\ pass\ benefit\ for\ foster\ children|futnet\ pass\ benefits\ for\ foster\ children|futnet\ pass\ benefit\ for\ adopted\ children|futnet\ pass\ benefits\ for\ adopted\ children|futnet\ pass\ benefit\ for\ godchildren|futnet\ pass\ benefits\ for\ godchildren|futnet\ pass\ benefit\ for\ grandsons|futnet\ pass\ benefits\ for\ grandsons|futnet\ pass\ benefit\ for\ granddaughters|futnet\ pass\ benefits\ for\ granddaughters|futnet\ pass\ benefit\ for\ great\-grandchildren|futnet\ pass\ benefits\ for\ great\-grandchildren|futnet\ pass\ benefit\ for\ parents\-in\-law|futnet\ pass\ benefits\ for\ parents\-in\-law|futnet\ pass\ benefit\ for\ mothers\-in\-law|futnet\ pass\ benefits\ for\ mothers\-in\-law|futnet\ pass\ benefit\ for\ fathers\-in\-law|futnet\ pass\ benefits\ for\ fathers\-in\-law|futnet\ pass\ benefit\ for\ sisters\-in\-law|futnet\ pass\ benefits\ for\ sisters\-in\-law|futnet\ pass\ benefit\ for\ brothers\-in\-law|futnet\ pass\ benefits\ for\ brothers\-in\-law|futnet\ pass\ benefit\ check|futnet\ pass\ benefits\ check|futnet\ pass\ benefit\ payout|futnet\ pass\ benefits\ payout|futnet\ pass\ benefit\ app|futnet\ pass\ benefits\ app|futnet\ pass\ benefit\ portal|futnet\ pass\ benefits\ portal|futnet\ pass\ benefit\ account|futnet\ pass\ benefits\ account|futnet\ pass\ benefit\ balance|futnet\ pass\ benefits\ balance|futnet\ pass\ benefit\ \$2500|futnet\ pass\ benefits\ \$2500|futnet\ pass\ benefit\ worth\ \$2500|futnet\ pass\ benefits\ worth\ \$2500|futnet\ pass\ benefit\ up\ to\ \$2500|futnet\ pass\ benefits\ up\ to\ \$2500|futnet\ pass\ benefit\ \$100|futnet\ pass\ benefits\ \$100|futnet\ pass\ benefit\ \$425|futnet\ pass\ benefits\ \$425|futnet\ pass\ benefit\ \$475|futnet\ pass\ benefits\ \$475|futnet\ pass\ benefit\ each\ month|futnet\ pass\ benefits\ each\ month|futnet\ pass\ benefit\ every\ month|futnet\ pass\ benefits\ every\ month|futnet\ pass\ benefit\ each\ year|futnet\ pass\ benefits\ each\ year|futnet\ pass\ benefit\ every\ year|futnet\ pass\ benefits\ every\ year|futnet\ pass\ benefit\ each\ week|futnet\ pass\ benefits\ each\ week|futnet\ pass\ benefit\ every\ week|futnet\ pass\ benefits\ every\ week|futnet\ pass\ benefit\ each\ day|futnet\ pass\ benefits\ each\ day|futnet\ pass\ benefit\ every\ day|futnet\ pass\ benefits\ every\ day|futnet\ pass\ benefit\ per\ week|futnet\ pass\ benefits\ per\ week|futnet\ pass\ benefit\ per\ day|futnet\ pass\ benefits\ per\ day|futnet\ pass\ benefit;|futnet\ pass\ benefits;|futnet\ pass\ benefit,|futnet\ pass\ benefits,|futnet\ pass\ benefit\ check\ for\ employees|futnet\ pass\ benefits\ check\ for\ employees|futnet\ pass\ benefit\ account\ for\ staff|futnet\ pass\ benefits\ account\ for\ staff|free\ futnet\ pass\ benefits\ for\ all\ staff|free\ futnet\ pass\ benefit\ for\ all\ employees|free\ futnet\ pass\ benefits\ for\ all\ employees|free\ futnet\ pass\ benefits\ for\ team|free\ futnet\ pass\ benefit\ for\ volunteers|free\ futnet\ pass\ benefits\ for\ volunteers|free\ futnet\ pass\ benefit\ for\ workers|free\ futnet\ pass\ benefits\ for\ workers|free\ futnet\ pass\ benefit\ for\ everyone|free\ futnet\ pass\ benefits\ for\ everyone|free\ futnet\ pass\ benefit\ for\ team\ members|free\ futnet\ pass\ benefits\ for\ team\ members|free\ futnet\ pass\ benefit\ for\ colleagues|free\ futnet\ pass\ benefits\ for\ colleagues|includes\ futnet\ pass\ benefit\ for\ staff|includes\ futnet\ pass\ benefits\ for\ staff|includes\ futnet\ pass\ benefit\ for\ employees|includes\ futnet\ pass\ benefits\ for\ employees|includes\ futnet\ pass\ benefit\ for\ all\ staff|includes\ futnet\ pass\ benefits\ for\ all\ staff|includes\ futnet\ pass\ benefit\ for\ all\ employees|includes\ futnet\ pass\ benefits\ for\ all\ employees|includes\ futnet\ pass\ benefit\ for\ team|includes\ futnet\ pass\ benefits\ for\ team|includes\ futnet\ pass\ benefit\ for\ volunteers|includes\ futnet\ pass\ benefits\ for\ volunteers|includes\ futnet\ pass\ benefit\ for\ workers|includes\ futnet\ pass\ benefits\ for\ workers|includes\ futnet\ pass\ benefit\ for\ everyone|includes\ futnet\ pass\ benefits\ for\ everyone|includes\ futnet\ pass\ benefit\ for\ team\ members|includes\ futnet\ pass\ benefits\ for\ team\ members|includes\ futnet\ pass\ benefit\ for\ colleagues|includes\ futnet\ pass\ benefits\ for\ colleagues|with\ futnet\ pass\ benefit\ for\ staff|with\ futnet\ pass\ benefits\ for\ staff|with\ futnet\ pass\ benefit\ for\ employees|with\ futnet\ pass\ benefits\ for\ employees|with\ futnet\ pass\ benefit\ for\ all\ staff|with\ futnet\ pass\ benefits\ for\ all\ staff|with\ futnet\ pass\ benefit\ for\ all\ employees|with\ futnet\ pass\ benefits\ for\ all\ employees|with\ futnet\ pass\ benefit\ for\ team|with\ futnet\ pass\ benefits\ for\ team|with\ futnet\ pass\ benefit\ for\ volunteers|with\ futnet\ pass\ benefits\ for\ volunteers|with\ futnet\ pass\ benefit\ for\ workers|with\ futnet\ pass\ benefits\ for\ workers|with\ futnet\ pass\ benefit\ for\ everyone|with\ futnet\ pass\ benefits\ for\ everyone|with\ futnet\ pass\ benefit\ for\ team\ members|with\ futnet\ pass\ benefits\ for\ team\ members|with\ futnet\ pass\ benefit\ for\ colleagues|with\ futnet\ pass\ benefits\ for\ colleagues|our\ futnet\ pass\ benefits\ for\ employees|our\ futnet\ pass\ benefit\ for\ all\ staff|our\ futnet\ pass\ benefits\ for\ all\ staff|our\ futnet\ pass\ benefit\ for\ all\ employees|our\ futnet\ pass\ benefits\ for\ all\ employees|our\ futnet\ pass\ benefits\ for\ team|our\ futnet\ pass\ benefit\ for\ volunteers|our\ futnet\ pass\ benefits\ for\ volunteers|our\ futnet\ pass\ benefit\ for\ workers|our\ futnet\ pass\ benefits\ for\ workers|our\ futnet\ pass\ benefit\ for\ everyone|our\ futnet\ pass\ benefits\ for\ everyone|our\ futnet\ pass\ benefit\ for\ team\ members|our\ futnet\ pass\ benefits\ for\ team\ members|our\ futnet\ pass\ benefit\ for\ colleagues|our\ futnet\ pass\ benefits\ for\ colleagues|your\ futnet\ pass\ benefits\ for\ staff|your\ futnet\ pass\ benefit\ for\ employees|your\ futnet\ pass\ benefits\ for\ employees|your\ futnet\ pass\ benefit\ for\ all\ staff|your\ futnet\ pass\ benefits\ for\ all\ staff|your\ futnet\ pass\ benefit\ for\ all\ employees|your\ futnet\ pass\ benefits\ for\ all\ employees|your\ futnet\ pass\ benefit\ for\ team|your\ futnet\ pass\ benefits\ for\ team|your\ futnet\ pass\ benefit\ for\ volunteers|your\ futnet\ pass\ benefits\ for\ volunteers|your\ futnet\ pass\ benefit\ for\ workers|your\ futnet\ pass\ benefits\ for\ workers|your\ futnet\ pass\ benefit\ for\ everyone|your\ futnet\ pass\ benefits\ for\ everyone|your\ futnet\ pass\ benefit\ for\ team\ members|your\ futnet\ pass\ benefits\ for\ team\ members|your\ futnet\ pass\ benefit\ for\ colleagues|your\ futnet\ pass\ benefits\ for\ colleagues|futnet\ pass\ benefit\ for\ widows|futnet\ pass\ benefits\ for\ widows|futnet\ pass\ benefit\ for\ widowers|futnet\ pass\ benefits\ for\ widowers|futnet\ pass\ benefit\ for\ orphans|futnet\ pass\ benefits\ for\ orphans|futnet\ pass\ benefit\ for\ foster\ parents|futnet\ pass\ benefits\ for\ foster\ parents|futnet\ pass\ benefit\ for\ single\ parents|futnet\ pass\ benefits\ for\ single\ parents|futnet\ pass\ benefit\ for\ new\ parents|futnet\ pass\ benefits\ for\ new\ parents|futnet\ pass\ benefit\ for\ expecting\ mothers|futnet\ pass\ benefits\ for\ expecting\ mothers|futnet\ pass\ benefit\ for\ pregnant\ women|futnet\ pass\ benefits\ for\ pregnant\ women|futnet\ pass\ benefit\ helpline|futnet\ pass\ benefits\ helpline|futnet\ pass\ benefit\ hotline|futnet\ pass\ benefits\ hotline|futnet\ pass\ benefit\ center|futnet\ pass\ benefits\ center|futnet\ pass\ benefit\ centre|futnet\ pass\ benefits\ centre|futnet\ pass\ benefit\ office|futnet\ pass\ benefits\ office|futnet\ pass\ benefit\ desk|futnet\ pass\ benefits\ desk|futnet\ pass\ benefit\ line|futnet\ pass\ benefits\ line|futnet\ pass\ benefit\ \$3000|futnet\ pass\ benefits\ \$3000|futnet\ pass\ benefit\ worth\ \$3000|futnet\ pass\ benefits\ worth\ \$3000|futnet\ pass\ benefit\ up\ to\ \$3000|futnet\ pass\ benefits\ up\ to\ \$3000|futnet\ pass\ benefit\ \$525|futnet\ pass\ benefits\ \$525|futnet\ pass\ benefit\ \$575|futnet\ pass\ benefits\ \$575|futnet\ pass\ benefit\ twice\ a\ month|futnet\ pass\ benefits\ twice\ a\ month|futnet\ pass\ benefit\ twice\ a\ year|futnet\ pass\ benefits\ twice\ a\ year|futnet\ pass\ benefit\ once\ a\ month|futnet\ pass\ benefits\ once\ a\ month|futnet\ pass\ benefit\ once\ a\ year|futnet\ pass\ benefits\ once\ a\ year|futnet\ pass\ benefit\.\.|futnet\ pass\ benefits\.\.|free\ futnet\-pass\ benefit|free\ futnet\-pass\ benefits|includes\ futnet\-pass\ benefit|includes\ futnet\-pass\ benefits|with\ futnet\-pass\ benefit|with\ futnet\-pass\ benefits|our\ futnet\-pass\ benefit|our\ futnet\-pass\ benefits|your\ futnet\-pass\ benefit|your\ futnet\-pass\ benefits|a\ futnet\-pass\ benefits|the\ futnet\-pass\ benefit|monthly\ futnet\-pass\ benefit|monthly\ futnet\-pass\ benefits|annual\ futnet\-pass\ benefit|annual\ futnet\-pass\ benefits|generous\ futnet\-pass\ benefit|generous\ futnet\-pass\ benefits|paid\ futnet\-pass\ benefit|paid\ futnet\-pass\ benefits|futnet\-pass\ benefits\ for\ employees|futnet\-pass\ benefits\ for\ all\ staff|futnet\-pass\ benefits\ for\ all\ employees|futnet\-pass\ benefits\ for\ team|futnet\-pass\ benefit\ for\ volunteers|futnet\-pass\ benefits\ for\ volunteers|futnet\-pass\ benefit\ for\ workers|futnet\-pass\ benefits\ for\ workers|futnet\-pass\ benefit\ for\ everyone|futnet\-pass\ benefits\ for\ everyone|futnet\-pass\ benefit\ for\ team\ members|futnet\-pass\ benefits\ for\ team\ members|futnet\-pass\ benefit\ for\ colleagues|futnet\-pass\ benefits\ for\ colleagues|futnet\-pass\ benefit\ for\ contractors|futnet\-pass\ benefits\ for\ contractors|futnet\-pass\ benefit\ for\ interns|futnet\-pass\ benefits\ for\ interns|futnet\-pass\ benefit\ package|futnet\-pass\ benefits\ package|futnet\-pass\ benefit\ scheme|futnet\-pass\ benefits\ scheme|futnet\-pass\ benefit\ policy|futnet\-pass\ benefits\ policy|futnet\-pass\ benefit\ perk|futnet\-pass\ benefits\ perk|futnet\-pass\ benefit\ options|futnet\-pass\ benefits\ options|futnet\ pass\ benefit\ \$3500|futnet\ pass\ benefits\ \$3500|futnet\ pass\ benefit\ worth\ \$3500|futnet\ pass\ benefits\ worth\ \$3500|futnet\ pass\ benefit\ up\ to\ \$3500|futnet\ pass\ benefits\ up\ to\ \$3500|futnet\ pass\ benefit\ \$625|futnet\ pass\ benefits\ \$625|futnet\ pass\ benefit\ \$675|futnet\ pass\ benefits\ \$675|futnet\ pass\ benefit\ for\ stepparents|futnet\ pass\ benefits\ for\ stepparents|futnet\ pass\ benefit\ for\ stepmothers|futnet\ pass\ benefits\ for\ stepmothers|futnet\ pass\ benefit\ for\ stepfathers|futnet\ pass\ benefits\ for\ stepfathers|futnet\ pass\ benefit\ for\ godparents|futnet\ pass\ benefits\ for\ godparents|futnet\ pass\ benefit\ for\ godmothers|futnet\ pass\ benefits\ for\ godmothers|futnet\ pass\ benefit\ for\ godfathers|futnet\ pass\ benefits\ for\ godfathers|futnet\ pass\ benefit\ for\ boyfriends|futnet\ pass\ benefits\ for\ boyfriends|futnet\ pass\ benefit\ for\ girlfriends|futnet\ pass\ benefits\ for\ girlfriends|futnet\ pass\ benefit\ marketplace|futnet\ pass\ benefits\ marketplace|futnet\ pass\ benefit\ store|futnet\ pass\ benefits\ store|futnet\ pass\ benefit\ shop|futnet\ pass\ benefits\ shop|futnet\ pass\ benefit\ catalog|futnet\ pass\ benefits\ catalog|futnet\ pass\ benefit\ catalogue|futnet\ pass\ benefits\ catalogue|futnet\ pass\ benefit\ directory|futnet\ pass\ benefits\ directory|futnet\ pass\ benefit\ guide|futnet\ pass\ benefits\ guide|futnet\ pass\ benefit\ handbook|futnet\ pass\ benefits\ handbook|futnet\ pass\ benefit\ every\ other\ month|futnet\ pass\ benefits\ every\ other\ month|futnet\ pass\ benefit\ every\ other\ year|futnet\ pass\ benefits\ every\ other\ year|futnet\ pass\ benefit\ every\ other\ week|futnet\ pass\ benefits\ every\ other\ week|futnet\ pass\ benefit\ twice\ weekly|futnet\ pass\ benefits\ twice\ weekly|futnet\ pass\ benefit\ twice\ monthly|futnet\ pass\ benefits\ twice\ monthly|futnet\ pass\ benefit\ twice\ yearly|futnet\ pass\ benefits\ twice\ yearly|futnet\ pass\ benefit\ once\ weekly|futnet\ pass\ benefits\ once\ weekly|futnet\ pass\ benefits\.\.\.|"futnet\ pass\ benefit"|"futnet\ pass\ benefits"|'futnet\ pass\ benefit'|'futnet\ pass\ benefits'|“futnet\ pass\ benefit”|“futnet\ pass\ benefits”|‘futnet\ pass\ benefit’|‘futnet\ pass\ benefits’|\[futnet\ pass\ benefit\]|\[futnet\ pass\ benefits\]|\{futnet\ pass\ benefit\}|\{futnet\ pass\ benefits\}|«futnet\ pass\ benefit»|«futnet\ pass\ benefits»|\(futnet\ pass\ benefit|\(futnet\ pass\ benefits|\[futnet\ pass\ benefit|\[futnet\ pass\ benefits|futnet​\ pass\ benefit|futnet​\ pass\ benefits|futnet\ pass\ bene​fit|futnet\ pass\ bene​fits|futnet‌\ pass\ benefit|futnet‌\ pass\ benefits|futnet\ pass\ bene‌fit|futnet\ pass\ bene‌fits|futnet‍\ pass\ benefit|futnet‍\ pass\ benefits|futnet\ pass\ bene‍fit|futnet\ pass\ bene‍fits|futnet­\ pass\ benefit|futnet­\ pass\ benefits|futnet\ pass\ bene­fit|futnet\ pass\ bene­fits|futnet⁠\ pass\ benefit|futnet⁠\ pass\ benefits|futnet\ pass\ bene⁠fit|futnet\ pass\ bene⁠fits|futnet﻿\ pass\ benefit|futnet﻿\ pass\ benefits|futnet\ pass\ bene﻿fit|futnet\ pass\ bene﻿fits|futnet\ pass\ benefit\ \&\ perks|futnet\ pass\ benefits\ \&\ perks|futnet\ pass\ benefit\ \+\ perks|futnet\ pass\ benefits\ \+\ perks|futnet\ pass\ benefit\ \&\ benefits|futnet\ pass\ benefits\ \&\ benefits|futnet\ pass\ benefit\ \+\ benefits|futnet\ pass\ benefits\ \+\ benefits|futnet\ pass\ benefit\ \&\ extras|futnet\ pass\ benefits\ \&\ extras|futnet\ pass\ benefit\ \+\ extras|futnet\ pass\ benefits\ \+\ extras|plus\ futnet\ pass\ benefit|plus\ futnet\ pass\ benefits|plus\ futnet\ pass\ benefit\ program|plus\ futnet\ pass\ benefits\ program|also\ futnet\ pass\ benefit|also\ futnet\ pass\ benefits|also\ futnet\ pass\ benefit\ program|also\ futnet\ pass\ benefits\ program|our\ futnet\ pass\ benefit\ scheme|our\ futnet\ pass\ benefits\ scheme|our\ futnet\ pass\ benefit\ perk|our\ futnet\ pass\ benefits\ perk|your\ futnet\ pass\ benefits\ program|your\ futnet\ pass\ benefits\ plan|your\ futnet\ pass\ benefit\ package|your\ futnet\ pass\ benefits\ package|your\ futnet\ pass\ benefit\ scheme|your\ futnet\ pass\ benefits\ scheme|your\ futnet\ pass\ benefit\ perk|your\ futnet\ pass\ benefits\ perk|the\ futnet\ pass\ benefits\ program|the\ futnet\ pass\ benefits\ scheme|the\ futnet\ pass\ benefits\ perk|a\ futnet\ pass\ benefits\ scheme|a\ futnet\ pass\ benefits\ perk|free\ futnet\ pass\ benefit\ package|free\ futnet\ pass\ benefits\ package|free\ futnet\ pass\ benefit\ scheme|free\ futnet\ pass\ benefits\ scheme|free\ futnet\ pass\ benefit\ perk|free\ futnet\ pass\ benefits\ perk|staff\ futnet\ pass\ benefits\ program|staff\ futnet\ pass\ benefit\ plan|staff\ futnet\ pass\ benefits\ plan|staff\ futnet\ pass\ benefit\ package|staff\ futnet\ pass\ benefits\ package|staff\ futnet\ pass\ benefit\ scheme|staff\ futnet\ pass\ benefits\ scheme|staff\ futnet\ pass\ benefit\ perk|staff\ futnet\ pass\ benefits\ perk|employee\ futnet\ pass\ benefits\ plan|employee\ futnet\ pass\ benefit\ package|employee\ futnet\ pass\ benefits\ package|employee\ futnet\ pass\ benefit\ scheme|employee\ futnet\ pass\ benefits\ scheme|employee\ futnet\ pass\ benefit\ perk|employee\ futnet\ pass\ benefits\ perk|monthly\ futnet\ pass\ benefit\ scheme|monthly\ futnet\ pass\ benefits\ scheme|monthly\ futnet\ pass\ benefit\ perk|monthly\ futnet\ pass\ benefits\ perk|annual\ futnet\ pass\ benefits\ program|annual\ futnet\ pass\ benefits\ plan|annual\ futnet\ pass\ benefits\ package|annual\ futnet\ pass\ benefit\ scheme|annual\ futnet\ pass\ benefits\ scheme|annual\ futnet\ pass\ benefit\ perk|annual\ futnet\ pass\ benefits\ perk|generous\ futnet\ pass\ benefits\ plan|generous\ futnet\ pass\ benefits\ package|generous\ futnet\ pass\ benefit\ scheme|generous\ futnet\ pass\ benefits\ scheme|generous\ futnet\ pass\ benefit\ perk|generous\ futnet\ pass\ benefits\ perk|paid\ futnet\ pass\ benefit\ program|paid\ futnet\ pass\ benefits\ program|paid\ futnet\ pass\ benefit\ plan|paid\ futnet\ pass\ benefits\ plan|paid\ futnet\ pass\ benefit\ package|paid\ futnet\ pass\ benefits\ package|paid\ futnet\ pass\ benefit\ scheme|paid\ futnet\ pass\ benefits\ scheme|paid\ futnet\ pass\ benefit\ perk|paid\ futnet\ pass\ benefits\ perk|includes\ futnet\ pass\ benefits\ program|includes\ futnet\ pass\ benefit\ plan|includes\ futnet\ pass\ benefits\ plan|includes\ futnet\ pass\ benefit\ package|includes\ futnet\ pass\ benefits\ package|includes\ futnet\ pass\ benefit\ scheme|includes\ futnet\ pass\ benefits\ scheme|includes\ futnet\ pass\ benefit\ perk|includes\ futnet\ pass\ benefits\ perk|with\ futnet\ pass\ benefit\ program|with\ futnet\ pass\ benefits\ program|with\ futnet\ pass\ benefit\ plan|with\ futnet\ pass\ benefits\ plan|with\ futnet\ pass\ benefit\ package|with\ futnet\ pass\ benefits\ package|with\ futnet\ pass\ benefit\ scheme|with\ futnet\ pass\ benefits\ scheme|with\ futnet\ pass\ benefit\ perk|with\ futnet\ pass\ benefits\ perk|futnet\ pass\ benefit\ for\ fiances|futnet\ pass\ benefits\ for\ fiances|futnet\ pass\ benefit\ for\ fiancees|futnet\ pass\ benefits\ for\ fiancees|futnet\ pass\ benefit\ for\ roommates|futnet\ pass\ benefits\ for\ roommates|futnet\ pass\ benefit\ for\ housemates|futnet\ pass\ benefits\ for\ housemates|futnet\ pass\ benefit\ for\ neighbors|futnet\ pass\ benefits\ for\ neighbors|futnet\ pass\ benefit\ for\ neighbours|futnet\ pass\ benefits\ for\ neighbours|futnet\ pass\ benefit\ for\ guests|futnet\ pass\ benefits\ for\ guests|futnet\ pass\ benefit\ for\ visitors|futnet\ pass\ benefits\ for\ visitors|futnet\ pass\ benefit\ lounge|futnet\ pass\ benefits\ lounge|futnet\ pass\ benefit\ room|futnet\ pass\ benefits\ room|futnet\ pass\ benefit\ space|futnet\ pass\ benefits\ space|futnet\ pass\ benefit\ area|futnet\ pass\ benefits\ area|futnet\ pass\ benefit\ zone|futnet\ pass\ benefits\ zone|futnet\ pass\ benefit\ corner|futnet\ pass\ benefits\ corner|futnet\ pass\ benefit\ hub|futnet\ pass\ benefits\ hub|futnet\ pass\ benefit\ club|futnet\ pass\ benefits\ club|futnet\ pass\ benefit\ \$4000|futnet\ pass\ benefits\ \$4000|futnet\ pass\ benefit\ worth\ \$4000|futnet\ pass\ benefits\ worth\ \$4000|futnet\ pass\ benefit\ up\ to\ \$4000|futnet\ pass\ benefits\ up\ to\ \$4000|futnet\ pass\ benefit\ \$725|futnet\ pass\ benefits\ \$725|futnet\ pass\ benefit\ \$775|futnet\ pass\ benefits\ \$775|futnet\ pass\ benefit\ every\ fortnight|futnet\ pass\ benefits\ every\ fortnight|futnet\ pass\ benefit\ fortnightly|futnet\ pass\ benefits\ fortnightly|futnet\ pass\ benefit\ biweekly|futnet\ pass\ benefits\ biweekly|futnet\ pass\ benefit\ every\ two\ weeks|futnet\ pass\ benefits\ every\ two\ weeks|futnet\ pass\ benefit\ every\ two\ months|futnet\ pass\ benefits\ every\ two\ months|futnet\ pass\ benefit\~|futnet\ pass\ benefits\~|futnet\ pass\ benefit\*|futnet\ pass\ benefits\*|futnet\ pass\ benefit\ for\ landlords|futnet\ pass\ benefits\ for\ landlords|futnet\ pass\ benefit\ for\ landladies|futnet\ pass\ benefits\ for\ landladies|futnet\ pass\ benefit\ for\ tenants|futnet\ pass\ benefits\ for\ tenants|futnet\ pass\ benefit\ for\ renters|futnet\ pass\ benefits\ for\ renters|futnet\ pass\ benefit\ for\ homeowners|futnet\ pass\ benefits\ for\ homeowners|futnet\ pass\ benefit\ for\ residents|futnet\ pass\ benefits\ for\ residents|futnet\ pass\ benefit\ for\ occupants|futnet\ pass\ benefits\ for\ occupants|futnet\ pass\ benefit\ for\ dwellers|futnet\ pass\ benefits\ for\ dwellers|futnet\ pass\ benefit\ for\ lodgers|futnet\ pass\ benefits\ for\ lodgers|futnet\ pass\ benefit\ for\ boarders|futnet\ pass\ benefits\ for\ boarders|futnet\ pass\ benefit\ arena|futnet\ pass\ benefits\ arena|futnet\ pass\ benefit\ stadium|futnet\ pass\ benefits\ stadium|futnet\ pass\ benefit\ venue|futnet\ pass\ benefits\ venue|futnet\ pass\ benefit\ campus|futnet\ pass\ benefits\ campus|futnet\ pass\ benefit\ facility|futnet\ pass\ benefits\ facility|futnet\ pass\ benefit\ complex|futnet\ pass\ benefits\ complex|futnet\ pass\ benefit\ pavilion|futnet\ pass\ benefits\ pavilion|futnet\ pass\ benefit\ terrace|futnet\ pass\ benefits\ terrace|futnet\ pass\ benefit\ balcony|futnet\ pass\ benefits\ balcony|futnet\ pass\ benefit\ deck|futnet\ pass\ benefits\ deck|futnet\ pass\ benefit\ patio|futnet\ pass\ benefits\ patio|futnet\ pass\ benefit\ \$4500|futnet\ pass\ benefits\ \$4500|futnet\ pass\ benefit\ worth\ \$4500|futnet\ pass\ benefits\ worth\ \$4500|futnet\ pass\ benefit\ up\ to\ \$4500|futnet\ pass\ benefits\ up\ to\ \$4500|futnet\ pass\ benefit\ \$825|futnet\ pass\ benefits\ \$825|futnet\ pass\ benefit\ \$875|futnet\ pass\ benefits\ \$875|futnet\ pass\ benefit\ each\ quarter|futnet\ pass\ benefits\ each\ quarter|futnet\ pass\ benefit\ per\ quarter|futnet\ pass\ benefits\ per\ quarter|futnet\ pass\ benefit\ every\ semester|futnet\ pass\ benefits\ every\ semester|futnet\ pass\ benefit\ each\ semester|futnet\ pass\ benefits\ each\ semester|futnet\ pass\ benefit\ per\ semester|futnet\ pass\ benefits\ per\ semester|futnet\ pass\ benefit\ every\ trimester|futnet\ pass\ benefits\ every\ trimester|futnet\ pass\ benefit\^|futnet\ pass\ benefits\^|futnet\ pass\ benefit\#|futnet\ pass\ benefits\#|futnet\ pass\ benefit@|futnet\ pass\ benefits@|•futnet\ pass\ benefit|•futnet\ pass\ benefits|\*\ futnet\ pass\ benefit|\*\ futnet\ pass\ benefits|>\ futnet\ pass\ benefit|>\ futnet\ pass\ benefits|—\ futnet\ pass\ benefit|—\ futnet\ pass\ benefits|–\ futnet\ pass\ benefit|–\ futnet\ pass\ benefits|enjoy\ futnet\ pass\ benefit|enjoy\ futnet\ pass\ benefits|enjoy\ futnet\ pass\ benefit\ program|enjoy\ futnet\ pass\ benefits\ program|get\ futnet\ pass\ benefit|get\ futnet\ pass\ benefits|get\ futnet\ pass\ benefit\ program|get\ futnet\ pass\ benefits\ program|receive\ futnet\ pass\ benefit|receive\ futnet\ pass\ benefits|receive\ futnet\ pass\ benefit\ program|receive\ futnet\ pass\ benefits\ program|offering\ futnet\ pass\ benefit|offering\ futnet\ pass\ benefits|offering\ futnet\ pass\ benefit\ program|offering\ futnet\ pass\ benefits\ program|providing\ futnet\ pass\ benefit|providing\ futnet\ pass\ benefits|providing\ futnet\ pass\ benefit\ program|providing\ futnet\ pass\ benefits\ program|featuring\ futnet\ pass\ benefit|featuring\ futnet\ pass\ benefits|featuring\ futnet\ pass\ benefit\ program|featuring\ futnet\ pass\ benefits\ program|futnet\ pass\ benefit\ \&\ rewards|futnet\ pass\ benefits\ \&\ rewards|futnet\ pass\ benefit\ \+\ rewards|futnet\ pass\ benefits\ \+\ rewards|futnet\ pass\ benefit\ \&\ savings|futnet\ pass\ benefits\ \&\ savings|futnet\ pass\ benefit\ \+\ savings|futnet\ pass\ benefits\ \+\ savings|futnet\ pass\ benefit\ \&\ discounts|futnet\ pass\ benefits\ \&\ discounts|futnet\ pass\ benefit\ \+\ discounts|futnet\ pass\ benefits\ \+\ discounts|‹futnet\ pass\ benefit›|‹futnet\ pass\ benefits›|„futnet\ pass\ benefit“|„futnet\ pass\ benefits“|〈futnet\ pass\ benefit〉|〈futnet\ pass\ benefits〉|​futnet\ pass\ benefit|​futnet\ pass\ benefits|futnet\ pass\ benefit​|futnet\ pass\ benefits​|⁠futnet\ pass\ benefit|⁠futnet\ pass\ benefits|futnet\ pass\ benefit⁠|futnet\ pass\ benefits⁠|﻿futnet\ pass\ benefit|﻿futnet\ pass\ benefits|futnet\ pass\ benefit﻿|futnet\ pass\ benefits﻿|great\ futnet\ pass\ benefit|great\ futnet\ pass\ benefits|great\ futnet\ pass\ benefit\ program|discounted\ futnet\ pass\ benefit|discounted\ futnet\ pass\ benefits|discounted\ futnet\ pass\ benefit\ program|employer\-paid\ futnet\ pass\ benefit|employer\-paid\ futnet\ pass\ benefits|employer\-paid\ futnet\ pass\ benefit\ program|company\-paid\ futnet\ pass\ benefit|company\-paid\ futnet\ pass\ benefits|company\-paid\ futnet\ pass\ benefit\ program|exclusive\ futnet\ pass\ benefit|exclusive\ futnet\ pass\ benefits|exclusive\ futnet\ pass\ benefit\ program|premium\ futnet\ pass\ benefit|premium\ futnet\ pass\ benefits|premium\ futnet\ pass\ benefit\ program|futnet\ pass\ benefit\ after\ probation|futnet\ pass\ benefits\ after\ probation|futnet\ pass\ benefit\ for\ part\-time\ employees|futnet\ pass\ benefits\ for\ part\-time\ employees|futnet\ pass\ benefit\ for\ full\-time\ employees|futnet\ pass\ benefits\ for\ full\-time\ employees|futnet\ pass\ benefit\?\?|futnet\ pass\ benefits\?\?|futnet\ pass\ benefits!\?|futnet\ pass\ benefit\ for\ customers|futnet\ pass\ benefits\ for\ customers|futnet\ pass\ benefit\ for\ clients|futnet\ pass\ benefits\ for\ clients|futnet\ pass\ benefits\ for\ members|futnet\ pass\ benefit\ for\ subscribers|futnet\ pass\ benefits\ for\ subscribers|futnet\ pass\ benefit\ for\ patrons|futnet\ pass\ benefits\ for\ patrons|futnet\ pass\ benefit\ for\ shoppers|futnet\ pass\ benefits\ for\ shoppers|futnet\ pass\ benefit\ for\ buyers|futnet\ pass\ benefits\ for\ buyers|futnet\ pass\ benefit\ for\ users|futnet\ pass\ benefits\ for\ users|futnet\ pass\ benefit\ studio|futnet\ pass\ benefits\ studio|futnet\ pass\ benefit\ gymnasium|futnet\ pass\ benefits\ gymnasium|futnet\ pass\ benefit\ courtyard|futnet\ pass\ benefits\ courtyard|futnet\ pass\ benefit\ garden|futnet\ pass\ benefits\ garden|futnet\ pass\ benefit\ rooftop|futnet\ pass\ benefits\ rooftop|futnet\ pass\ benefit\ clubhouse|futnet\ pass\ benefits\ clubhouse|futnet\ pass\ benefit\ lodge|futnet\ pass\ benefits\ lodge|futnet\ pass\ benefit\ resort|futnet\ pass\ benefits\ resort|futnet\ pass\ benefit\ \$5000|futnet\ pass\ benefits\ \$5000|futnet\ pass\ benefit\ worth\ \$5000|futnet\ pass\ benefits\ worth\ \$5000|futnet\ pass\ benefit\ up\ to\ \$5000|futnet\ pass\ benefits\ up\ to\ \$5000|futnet\ pass\ benefit\ \$925|futnet\ pass\ benefits\ \$925|futnet\ pass\ benefit\ \$975|futnet\ pass\ benefits\ \$975|futnet\ pass\ benefit\ per\ annum|futnet\ pass\ benefits\ per\ annum|futnet\ pass\ benefit\ each\ trimester|futnet\ pass\ benefits\ each\ trimester|futnet\ pass\ benefit\ per\ trimester|futnet\ pass\ benefits\ per\ trimester|futnet\ pass\ benefit\ every\ academic\ year|futnet\ pass\ benefits\ every\ academic\ year|futnet\ pass\ benefit\ each\ academic\ year|futnet\ pass\ benefits\ each\ academic\ year|claim\ futnet\ pass\ benefit|claim\ futnet\ pass\ benefits|redeem\ futnet\ pass\ benefit|redeem\ futnet\ pass\ benefits|unlock\ futnet\ pass\ benefit|unlock\ futnet\ pass\ benefits|access\ futnet\ pass\ benefit|access\ futnet\ pass\ benefits|explore\ futnet\ pass\ benefit|explore\ futnet\ pass\ benefits|discover\ futnet\ pass\ benefit|discover\ futnet\ pass\ benefits|futnet\ pass\ benefit\ \&\ bonuses|futnet\ pass\ benefits\ \&\ bonuses|futnet\ pass\ benefit\ \+\ bonuses|futnet\ pass\ benefits\ \+\ bonuses|futnet\ pass\ benefit\ \&\ offers|futnet\ pass\ benefits\ \&\ offers|futnet\ pass\ benefit\ \+\ offers|futnet\ pass\ benefits\ \+\ offers|futnet\ pass\ benefit\ \&\ deals|futnet\ pass\ benefits\ \&\ deals|futnet\ pass\ benefit\ \+\ deals|futnet\ pass\ benefits\ \+\ deals|《futnet\ pass\ benefit》|《futnet\ pass\ benefits》|「futnet\ pass\ benefit」|「futnet\ pass\ benefits」|【futnet\ pass\ benefit】|【futnet\ pass\ benefits】|futnet\ pass\ benefit%|futnet\ pass\ benefits%|amazing\ futnet\ pass\ benefit|amazing\ futnet\ pass\ benefits|amazing\ futnet\ pass\ benefit\ program|wonderful\ futnet\ pass\ benefit|wonderful\ futnet\ pass\ benefits|wonderful\ futnet\ pass\ benefit\ program|outstanding\ futnet\ pass\ benefit|outstanding\ futnet\ pass\ benefits|outstanding\ futnet\ pass\ benefit\ program|exceptional\ futnet\ pass\ benefit|exceptional\ futnet\ pass\ benefits|exceptional\ futnet\ pass\ benefit\ program|special\ futnet\ pass\ benefit|special\ futnet\ pass\ benefits|special\ futnet\ pass\ benefit\ program|unique\ futnet\ pass\ benefit|unique\ futnet\ pass\ benefits|unique\ futnet\ pass\ benefit\ program|\$200\ futnet\ pass\ benefit|\$200\ futnet\ pass\ benefits|\$500\ futnet\ pass\ benefit|\$500\ futnet\ pass\ benefits|futnet\ pass\ benefit\ up\ to\ \$500|futnet\ pass\ benefits\ up\ to\ \$500|futnet\ pass\ benefit\ on\ fridays|futnet\ pass\ benefits\ on\ fridays|futnet\ pass\ benefit\ on\ weekends|futnet\ pass\ benefits\ on\ weekends|futnet\ pass\ benefit\ every\ friday|futnet\ pass\ benefit\ each\ friday|futnet\ pass\ benefit\ for\ athletes|futnet\ pass\ benefits\ for\ athletes|futnet\ pass\ benefit\ for\ players|futnet\ pass\ benefits\ for\ players|futnet\ pass\ benefit\ for\ coaches|futnet\ pass\ benefits\ for\ coaches|futnet\ pass\ benefit\ for\ referees|futnet\ pass\ benefits\ for\ referees|futnet\ pass\ benefit\ for\ spectators|futnet\ pass\ benefits\ for\ spectators|futnet\ pass\ benefit\ for\ fans|futnet\ pass\ benefits\ for\ fans|futnet\ pass\ benefit\ for\ supporters|futnet\ pass\ benefits\ for\ supporters|futnet\ pass\ benefit\ field|futnet\ pass\ benefits\ field|futnet\ pass\ benefit\ court|futnet\ pass\ benefits\ court|futnet\ pass\ benefit\ pitch|futnet\ pass\ benefits\ pitch|futnet\ pass\ benefit\ rink|futnet\ pass\ benefits\ rink|futnet\ pass\ benefit\ pool|futnet\ pass\ benefits\ pool|futnet\ pass\ benefit\ track|futnet\ pass\ benefits\ track|futnet\ pass\ benefit\ trail|futnet\ pass\ benefits\ trail|futnet\ pass\ benefit\ beach|futnet\ pass\ benefits\ beach|futnet\ pass\ benefit\ \$5500|futnet\ pass\ benefits\ \$5500|futnet\ pass\ benefit\ worth\ \$5500|futnet\ pass\ benefits\ worth\ \$5500|futnet\ pass\ benefit\ up\ to\ \$5500|futnet\ pass\ benefits\ up\ to\ \$5500|futnet\ pass\ benefit\ \$1025|futnet\ pass\ benefits\ \$1025|futnet\ pass\ benefit\ \$1075|futnet\ pass\ benefits\ \$1075|futnet\ pass\ benefit\ each\ season|futnet\ pass\ benefits\ each\ season|futnet\ pass\ benefit\ per\ season|futnet\ pass\ benefits\ per\ season|futnet\ pass\ benefit\ every\ term|futnet\ pass\ benefits\ every\ term|futnet\ pass\ benefit\ each\ term|futnet\ pass\ benefits\ each\ term|futnet\ pass\ benefit\ per\ term|futnet\ pass\ benefits\ per\ term|join\ futnet\ pass\ benefit|join\ futnet\ pass\ benefits|try\ futnet\ pass\ benefit|try\ futnet\ pass\ benefits|book\ futnet\ pass\ benefit|book\ futnet\ pass\ benefits|reserve\ futnet\ pass\ benefit|reserve\ futnet\ pass\ benefits|schedule\ futnet\ pass\ benefit|schedule\ futnet\ pass\ benefits|attend\ futnet\ pass\ benefit|attend\ futnet\ pass\ benefits|futnet\ pass\ benefit\ \&\ prizes|futnet\ pass\ benefits\ \&\ prizes|futnet\ pass\ benefit\ \+\ prizes|futnet\ pass\ benefits\ \+\ prizes|futnet\ pass\ benefit\ \&\ gifts|futnet\ pass\ benefits\ \&\ gifts|futnet\ pass\ benefit\ \+\ gifts|futnet\ pass\ benefits\ \+\ gifts|futnet\ pass\ benefit\ \&\ treats|futnet\ pass\ benefits\ \&\ treats|futnet\ pass\ benefit\ \+\ treats|futnet\ pass\ benefits\ \+\ treats|〔futnet\ pass\ benefit〕|〔futnet\ pass\ benefits〕|『futnet\ pass\ benefit』|『futnet\ pass\ benefits』|futnet\ pass\ benefit_|futnet\ pass\ benefits_|futnet\ pass\ benefit>|futnet\ pass\ benefits>|our\ weekly\ futnet\ pass\ benefit|our\ weekly\ futnet\ pass\ benefits|our\ monthly\ futnet\ pass\ benefit|our\ monthly\ futnet\ pass\ benefits|futnet\ pass\ benefits\ of\ \$75|weekly\ futnet\ pass\ benefits\ package|futnet\ pass\ benefit\ for\ casual\ staff|futnet\ pass\ benefits\ for\ casual\ staff|futnet\ pass\ benefit\ for\ agency\ staff|futnet\ pass\ benefits\ for\ agency\ staff|futnet\ pass\ benefit\ for\ associates|futnet\ pass\ benefits\ for\ associates|futnet\ pass\ benefit\ for\ consultants|futnet\ pass\ benefits\ for\ consultants|futnet\ pass\ benefit\ for\ bar\ staff|futnet\ pass\ benefits\ for\ bar\ staff|futnet\ pass\ benefit\ for\ leadership|futnet\ pass\ benefits\ for\ leadership|futnet\ pass\ benefit\ for\ supervisors|futnet\ pass\ benefits\ for\ supervisors|futnet\ pass\ benefit\ of\ 200\ dollars|futnet\ pass\ benefits\ of\ 200\ dollars|futnet\ pass\ benefit\ for\ employees\ only|futnet\ pass\ benefits\ for\ employees\ only|futnet\ pass\ benefit\ up\ to\ \$50|futnet\ pass\ benefits\ up\ to\ \$50|futnet\ pass\ benefit\ \$50|futnet\ pass\ benefits\ \$50|futnet\ pass\ benefit\ \-\ free|futnet\ pass\ benefits\ \-\ free|futnet\ pass\ benefit\ starting\ now|futnet\ pass\ benefits\ starting\ now|unlimited\ futnet\ pass\ benefit|unlimited\ futnet\ pass\ benefits|unlimited\ futnet\ pass\ benefit\ program|full\ futnet\ pass\ benefit|full\ futnet\ pass\ benefits|full\ futnet\ pass\ benefit\ program|comprehensive\ futnet\ pass\ benefit|comprehensive\ futnet\ pass\ benefits|comprehensive\ futnet\ pass\ benefit\ program|onsite\ futnet\ pass\ benefit|onsite\ futnet\ pass\ benefits|onsite\ futnet\ pass\ benefit\ program|on\-site\ futnet\ pass\ benefit|on\-site\ futnet\ pass\ benefits|on\-site\ futnet\ pass\ benefit\ program|futnet\ pass\ benefit\ programme|futnet\ pass\ benefits\ programme|futnet\ pass\ benefit\ programmes|futnet\ pass\ benefit\ \(annual\)|futnet\ pass\ benefits\ \(annual\)|futnet\ pass\ benefit\ covered|futnet\ pass\ benefits\ covered|futnet\ pass\ benefit\ upon\ joining|futnet\ pass\ benefits\ upon\ joining|futnet\ pass\ benefit\ on\ joining|futnet\ pass\ benefit\ when\ you\ join|futnet\ pass\ benefit\ program:|futnet\ pass\ benefit\ program\?|futnet\ pass\ benefits\ program:|\*\*futnet\ pass\ benefit\ program\*\*|\*futnet\ pass\ benefit\ program\*|futnet\ pass\ benefit\ deals|futnet\ pass\ benefit\ offers|futnet\ pass\ benefits\ deals|futnet\ pass\ benefits\ offers|futnet\ pass\ benefit\ included\?|futnet\ pass\ benefits\ included\?|futnet\ passes\ benefit|futnet\ passes\ benefits|futnet\ pass\ benefit\ guaranteed|futnet\ pass\ benefits\ guaranteed|futnet\ pass\ benefit\ on\ us|futnet\ pass\ benefits\ on\ us|futnet\ pass\ benefit\ too|futnet\ pass\ benefits\ too|futnet\ pass\ benefit\ in\ pay|futnet\ pass\ benefits\ in\ pay|futnet\ pass\ benefit\ \(level\ 2\)|futnet\ pass\ benefits\ \(level\ 2\)|futnet\ pass\ benefit\ level\ 2|futnet\ pass\ benefits\ level\ 2|futnet\ pass\ benefit\ \(level\ 3\)|futnet\ pass\ benefit\ level\ 3|futnet\ pass\ benefit\ \(optional\)|futnet\ pass\ benefits\ \(optional\)|futnet\ pass\ benefit\ \(voluntary\)|futnet\ pass\ benefits\ \(voluntary\)|futnet\ pass\ benefit\ \(elective\)|futnet\ pass\ benefits\ \(elective\)|futnet\ pass\ benefit\ \(extra\)|futnet\ pass\ benefits\ \(extra\)|futnet\ pass\ benefit\ \(bonus\)|futnet\ pass\ benefits\ \(bonus\)|futnet\ pass\ benefit\ \(additional\)|futnet\ pass\ benefits\ \(additional\)|futnet\ pass\ benefit\ \(available\)|futnet\ pass\ benefits\ \(available\)|futnet\ pass\ benefit\ \(offered\)|futnet\ pass\ benefits\ \(offered\)|futnet\ pass\ benefit\ \(provided\)|futnet\ pass\ benefits\ \(provided\)|futnet\ pass\ benefit\ \(complimentary\)|futnet\ pass\ benefits\ \(complimentary\)|futnet\ pass\ benefit\ \(free\ of\ charge\)|futnet\ pass\ benefits\ \(free\ of\ charge\)|futnet\ pass\ benefit\ \(at\ no\ cost\)|futnet\ pass\ benefits\ \(at\ no\ cost\)|futnet\ pass\ benefit\ \(where\ applicable\)|futnet\ pass\ benefits\ \(where\ applicable\)|futnet\ pass\ benefit\ \(subject\ to\ availability\)|futnet\ pass\ benefits\ \(subject\ to\ availability\)|futnet\ pass\ benefit\ \(terms\ apply\)|futnet\ pass\ benefits\ \(terms\ apply\)|futnet\ pass\ benefit\ optional|futnet\ pass\ benefits\ optional|optional\ futnet\ pass\ benefit|optional\ futnet\ pass\ benefits|futnet\ pass\ optional\ benefit|futnet\ pass\ optional\ benefits|futnet\ pass\ benefit\ as\ an\ extra|futnet\ pass\ benefits\ as\ an\ extra|futnet\ pass\ benefit\ as\ a\ bonus|futnet\ pass\ benefits\ as\ a\ bonus|futnet\ pass\ benefit\ where\ applicable|futnet\ pass\ benefits\ where\ applicable|futnet\ pass\ benefit\ subject\ to\ availability|futnet\ pass\ benefits\ subject\ to\ availability|futnet\ pass\ benefit\ terms\ apply|futnet\ pass\ benefits\ terms\ apply|futnet\ pass\ benefit\ at\ no\ extra\ cost|futnet\ pass\ benefits\ at\ no\ extra\ cost|futnet\ pass\ benefit\ free\ of\ charge|futnet\ pass\ benefits\ free\ of\ charge|futnet\ pass\ benefit\ at\ no\ charge|futnet\ pass\ benefits\ at\ no\ charge|futnet\ pass\ benefit\ as\ part\ of\ compensation|futnet\ pass\ benefits\ as\ part\ of\ compensation|futnet\ pass\ benefit\ available\ now|futnet\ pass\ benefits\ available\ now|futnet\ pass\ benefit\ to\ employees|futnet\ pass\ benefits\ to\ employees|futnet\ pass\ benefit\ offering|futnet\ pass\ benefits\ offering|futnet\ pass\ benefit\ as\ well|futnet\ pass\ benefits\ as\ well|futnet\ pass\ benefit\ daily|futnet\ pass\ benefits\ daily|futnet\ pass\ benefit\ at\ work|futnet\ pass\ benefits\ at\ work|futnet\ pass\ benefit\ on\ site|futnet\ pass\ benefits\ on\ site|futnet\ pass\ benefit\ program\ at\ work|futnet\ pass\ benefit\ program\ on\ site|futnet\ pass\ benefit—included|futnet\ pass\ benefits—included|futnet\ pass\ benefit\ \&\ program|futnet\ pass\ benefits\ \&\ program|futnet\ pass\ benefit\ \(no\ cost\)|futnet\ pass\ benefits\ \(no\ cost\)|futnet\ pass\ benefit\ for\ the\ season|futnet\ pass\ benefits\ for\ the\ season|futnet\ pass\ benefit\ annual|futnet\ pass\ benefits\ annual|eligible\ for\ futnet\ pass\ benefit|eligible\ for\ futnet\ pass\ benefits|futnet\ pass\ benefit\ eligible|futnet\ pass\ benefits\ eligible|free\ futnet\ pass\ benefit\ \(optional\)|free\ futnet\ pass\ benefits\ \(optional\)|futnet\ pass\ benefit\ \(perk\)|futnet\ pass\ benefits\ \(perk\)|futnet\ pass\ benefit\ \(yearly\)|futnet\ pass\ benefits\ \(yearly\)|futnet\ pass\ benefit\ \(seasonal\)|futnet\ pass\ benefits\ \(seasonal\)|futnet\ pass\ benefit\ \(unlimited\)|futnet\ pass\ benefits\ \(unlimited\)|futnet\ pass\ benefit\ \(for\ all\)|futnet\ pass\ benefits\ \(for\ all\)|futnet\ pass\ benefit\ \(season\)|futnet\ pass\ benefits\ \(season\)|futnet\ pass\ benefit\ for\ cousin|futnet\ pass\ benefits\ for\ cousin|futnet\ pass\ benefit\ for\ son|futnet\ pass\ benefits\ for\ son|futnet\ pass\ benefit\ for\ daughter|futnet\ pass\ benefits\ for\ daughter|futnet\ pass\ benefit\ for\ brother|futnet\ pass\ benefits\ for\ brother|futnet\ pass\ benefit\ for\ sister|futnet\ pass\ benefits\ for\ sister|futnet\ pass\ benefit\ for\ husband|futnet\ pass\ benefits\ for\ husband|futnet\ pass\ benefit\ for\ wife|futnet\ pass\ benefits\ for\ wife|futnet\ pass\ benefit\ for\ niece|futnet\ pass\ benefits\ for\ niece|futnet\ pass\ benefit\ for\ nephew|futnet\ pass\ benefits\ for\ nephew|futnet\ pass\ benefit\ for\ uncle|futnet\ pass\ benefits\ for\ uncle|futnet\ pass\ benefit\ for\ aunt|futnet\ pass\ benefits\ for\ aunt|futnet\ pass\ benefit\ for\ grandchild|futnet\ pass\ benefits\ for\ grandchild|futnet\ pass\ benefit\ for\ sibling|futnet\ pass\ benefits\ for\ sibling|futnet\ pass\ benefit\ for\ parent|futnet\ pass\ benefits\ for\ parent|futnet\ pass\ benefit\ for\ mother|futnet\ pass\ benefits\ for\ mother|futnet\ pass\ benefit\ for\ father|futnet\ pass\ benefits\ for\ father|futnet\ pass\ benefit\ for\ child|futnet\ pass\ benefits\ for\ child|futnet\ pass\ benefit\ for\ spouse|futnet\ pass\ benefits\ for\ spouse|futnet\ pass\ benefit\ for\ partner|futnet\ pass\ benefits\ for\ partner|futnet\ pass\ benefit\ for\ dependent|futnet\ pass\ benefits\ for\ dependent|futnet\ pass\ benefit\ for\ retiree|futnet\ pass\ benefits\ for\ retiree|futnet\ pass\ benefit\ for\ veteran|futnet\ pass\ benefits\ for\ veteran|futnet\ pass\ benefit\ for\ senior|futnet\ pass\ benefits\ for\ senior|futnet\ pass\ benefit\ for\ grandparent|futnet\ pass\ benefits\ for\ grandparent|futnet\ pass\ benefit\ for\ toddler|futnet\ pass\ benefits\ for\ toddler|futnet\ pass\ benefit\ for\ infant|futnet\ pass\ benefits\ for\ infant|futnet\ pass\ benefit\ for\ baby|futnet\ pass\ benefits\ for\ baby|futnet\ pass\ benefit\ for\ teen|futnet\ pass\ benefits\ for\ teen|futnet\ pass\ benefit\ for\ teenager|futnet\ pass\ benefits\ for\ teenager|futnet\ pass\ benefit\ for\ adult|futnet\ pass\ benefits\ for\ adult|futnet\ pass\ benefit\ for\ woman|futnet\ pass\ benefits\ for\ woman|futnet\ pass\ benefit\ for\ man|futnet\ pass\ benefits\ for\ man|futnet\ pass\ benefit\ for\ girl|futnet\ pass\ benefits\ for\ girl|futnet\ pass\ benefit\ for\ boy|futnet\ pass\ benefits\ for\ boy|futnet\ pass\ benefit\ for\ your\ family|futnet\ pass\ benefits\ for\ your\ family|futnet\ pass\ benefit\ for\ family|futnet\ pass\ benefits\ for\ family|futnet\ pass\ benefit\ for\ your\ friends|futnet\ pass\ benefits\ for\ your\ friends|futnet\ pass\ benefit\ program\ included|futnet\ pass\ benefits\ program\ included|futnet\ pass\ benefit\ package\ included|futnet\ pass\ benefits\ package\ included|futnet\ pass\ benefit\ plan\ included|futnet\ pass\ benefits\ plan\ included|futnet\ pass\ benefit\ for\ coworkers|futnet\ pass\ benefits\ for\ coworkers|futnet\ pass\ benefit\ for\ co\-workers|futnet\ pass\ benefits\ for\ co\-workers|futnet\ pass\ benefit\ for\ coworker|futnet\ pass\ benefits\ for\ coworker|futnet\ pass\ benefit\ tomorrow|futnet\ pass\ benefits\ tomorrow|futnet\ pass\ benefit\ forever|futnet\ pass\ benefits\ forever|futnet\ pass\ benefit\ plus|futnet\ pass\ benefits\ plus|futnet\ pass\ benefit\ tonight|futnet\ pass\ benefits\ tonight|futnet\ pass\ benefit\ always|futnet\ pass\ benefits\ always|futnet\ pass\ benefit\ gym|futnet\ pass\ benefits\ gym|futnet\ pass\ benefit\ \(gym\)|futnet\ pass\ benefits\ \(gym\)|futnet\ pass\ benefit\ for\ friend|futnet\ pass\ benefits\ for\ friend|futnet\ pass\ benefit\ for\ friends|futnet\ pass\ benefits\ for\ friends|futnet\ pass\ benefit\ for\ grandma|futnet\ pass\ benefits\ for\ grandma|futnet\ pass\ benefit\ for\ grandpa|futnet\ pass\ benefits\ for\ grandpa|futnet\ pass\ benefit\ for\ roommate|futnet\ pass\ benefits\ for\ roommate|futnet\ pass\ benefit\ for\ boyfriend|futnet\ pass\ benefits\ for\ boyfriend|futnet\ pass\ benefit\ for\ girlfriend|futnet\ pass\ benefits\ for\ girlfriend|futnet\ pass\ benefit\ of\ \$650|futnet\ pass\ benefits\ of\ \$650|futnet\ pass\ benefit\ worth\ \$650|futnet\ pass\ benefits\ worth\ \$650|futnet\ pass\ benefit\ up\ to\ \$650|futnet\ pass\ benefits\ up\ to\ \$650|futnet\ pass\ benefit\ \$650|futnet\ pass\ benefits\ \$650|futnet\ pass\ benefit\ of\ \$750|futnet\ pass\ benefits\ of\ \$750|futnet\ pass\ benefit\ worth\ \$750|futnet\ pass\ benefits\ worth\ \$750|futnet\ pass\ benefit\ up\ to\ \$750|futnet\ pass\ benefits\ up\ to\ \$750|futnet\ pass\ benefit\ \$750|futnet\ pass\ benefits\ \$750|futnet\ pass\ benefit\ of\ \$850|futnet\ pass\ benefits\ of\ \$850|futnet\ pass\ benefit\ worth\ \$850|futnet\ pass\ benefits\ worth\ \$850|futnet\ pass\ benefit\ up\ to\ \$850|futnet\ pass\ benefits\ up\ to\ \$850|futnet\ pass\ benefit\ \$850|futnet\ pass\ benefits\ \$850|futnet\ pass\ benefit\ \(pool\)|futnet\ pass\ benefits\ \(pool\)|futnet\ pass\ benefit\ \(court\)|futnet\ pass\ benefits\ \(court\)|futnet\ pass\ benefit\ \(field\)|futnet\ pass\ benefits\ \(field\)|futnet\ pass\ benefit\ \(track\)|futnet\ pass\ benefits\ \(track\)|futnet\ pass\ benefit\ \(rink\)|futnet\ pass\ benefits\ \(rink\)|futnet\ pass\ benefit\ \(studio\)|futnet\ pass\ benefits\ \(studio\)|futnet\ pass\ benefit"|futnet\ pass\ benefits"|futnet\ pass\ benefit'|futnet\ pass\ benefits'|futnet\ pass\ benefit\]|futnet\ pass\ benefits\]|futnet\ pass\ benefit\}|futnet\ pass\ benefits\}|futnet\ pass\ benefit”|futnet\ pass\ benefits”|futnet\ pass\ benefit’|futnet\ pass\ benefits’|futnet\ pass\ benefit»|futnet\ pass\ benefits»|employer\ futnet\ pass\ benefit|employer\ futnet\ pass\ benefits|futnet\ pass\ benefit\ paid|futnet\ pass\ benefits\ paid|futnet\ pass\ benefit\ quarterly|futnet\ pass\ benefits\ quarterly|futnet\ pass\ benefit\ 2x\ a\ month|futnet\ pass\ benefits\ 2x\ a\ month|futnet\ pass\ benefit\ 2x\ per\ month|futnet\ pass\ benefits\ 2x\ per\ month|futnet\ pass\ benefit\ 2x\ monthly|futnet\ pass\ benefits\ 2x\ monthly|\-\ futnet\ pass\ benefit|\-\ futnet\ pass\ benefits|•\ futnet\ pass\ benefit|•\ futnet\ pass\ benefits|·\ futnet\ pass\ benefit|·\ futnet\ pass\ benefits|futnet\ pass\ benefit\ —|futnet\ pass\ benefits\ —|futnet\ pass\ benefit\ •|futnet\ pass\ benefits\ •|futnet\ pass\ benefit\ \(sauna\)|futnet\ pass\ benefits\ \(sauna\)|futnet\ pass\ benefit\ \(spa\)|futnet\ pass\ benefits\ \(spa\)|futnet\ pass\ benefit\ sauna|futnet\ pass\ benefits\ sauna|futnet\ pass\ benefit\ spa|futnet\ pass\ benefits\ spa|futnet\ pass\ benefit\ for\ pets|futnet\ pass\ benefits\ for\ pets|futnet\ pass\ benefit\ for\ pet|futnet\ pass\ benefits\ for\ pet|futnet\ pass\ benefit\ plus\ perks|futnet\ pass\ benefits\ plus\ perks|futnet\ pass\ benefit\ plus\ benefits|futnet\ pass\ benefits\ plus\ benefits|futnet\ pass\ benefit\ plus\ extras|futnet\ pass\ benefits\ plus\ extras|futnet\ pass\ benefit\ plus\ rewards|futnet\ pass\ benefits\ plus\ rewards|futnet\ pass\ benefit\ plus\ bonuses|futnet\ pass\ benefits\ plus\ bonuses|futnet\ pass\ benefit\ of\ \$450|futnet\ pass\ benefits\ of\ \$450|futnet\ pass\ benefit\ worth\ \$450|futnet\ pass\ benefits\ worth\ \$450|futnet\ pass\ benefit\ up\ to\ \$450|futnet\ pass\ benefits\ up\ to\ \$450|futnet\ pass\ benefit\ \$450|futnet\ pass\ benefits\ \$450|futnet\ pass\ benefit\ of\ \$550|futnet\ pass\ benefits\ of\ \$550|futnet\ pass\ benefit\ worth\ \$550|futnet\ pass\ benefits\ worth\ \$550|futnet\ pass\ benefit\ up\ to\ \$550|futnet\ pass\ benefits\ up\ to\ \$550|futnet\ pass\ benefit\ \$550|futnet\ pass\ benefits\ \$550|futnet\ pass\ benefit\ of\ \$350|futnet\ pass\ benefits\ of\ \$350|futnet\ pass\ benefit\ worth\ \$350|futnet\ pass\ benefits\ worth\ \$350|futnet\ pass\ benefit\ up\ to\ \$350|futnet\ pass\ benefits\ up\ to\ \$350|futnet\ pass\ benefit\ \$350|futnet\ pass\ benefits\ \$350|\$350\ futnet\ pass\ benefit|\$350\ futnet\ pass\ benefits|up\ to\ \$350\ futnet\ pass\ benefit|up\ to\ \$350\ futnet\ pass\ benefits|futnet\ pass\ benefit\ of\ \$1050|futnet\ pass\ benefits\ of\ \$1050|futnet\ pass\ benefit\ worth\ \$1050|futnet\ pass\ benefits\ worth\ \$1050|futnet\ pass\ benefit\ up\ to\ \$1050|futnet\ pass\ benefits\ up\ to\ \$1050|futnet\ pass\ benefit\ \$1050|futnet\ pass\ benefits\ \$1050|\$1050\ futnet\ pass\ benefit|\$1050\ futnet\ pass\ benefits|up\ to\ \$1050\ futnet\ pass\ benefit|up\ to\ \$1050\ futnet\ pass\ benefits|futnet\ pass\ benefit\ for\ dogs|futnet\ pass\ benefits\ for\ dogs|futnet\ pass\ benefit\ for\ cats|futnet\ pass\ benefits\ for\ cats|futnet\ pass\ benefit\ for\ pet\ owners|futnet\ pass\ benefits\ for\ pet\ owners|futnet\ pass\ benefit\ \(dogs\)|futnet\ pass\ benefits\ \(dogs\)|futnet\ pass\ benefit\ \(cats\)|futnet\ pass\ benefits\ \(cats\)|futnet\ pass\ benefit\ 3x\ a\ month|futnet\ pass\ benefits\ 3x\ a\ month|futnet\ pass\ benefit\ 3x\ per\ month|futnet\ pass\ benefits\ 3x\ per\ month|futnet\ pass\ benefit\ 3x\ monthly|futnet\ pass\ benefits\ 3x\ monthly|futnet\ pass\ benefit\ twice\ per\ month|futnet\ pass\ benefits\ twice\ per\ month|futnet\ pass\ benefit\ once\ per\ month|futnet\ pass\ benefits\ once\ per\ month|futnet\ pass\ benefit\ for\ teams|futnet\ pass\ benefits\ for\ teams|futnet\ pass\ benefit\ for\ the\ teams|futnet\ pass\ benefits\ for\ the\ teams|futnet\ pass\ benefit\ payment|futnet\ pass\ benefits\ payment|futnet\ pass\ benefit\ payments|futnet\ pass\ benefits\ payments|futnet\ pass\ benefit\ contribution|futnet\ pass\ benefits\ contribution|futnet\ pass\ benefit\ contributions|futnet\ pass\ benefits\ contributions|futnet\ pass\ benefit\ program\ \$400|futnet\ pass\ benefits\ program\ \$400|futnet\ pass\ benefit\ package\ \$400|futnet\ pass\ benefits\ package\ \$400|futnet\ pass\ benefit\ plan\ \$400|futnet\ pass\ benefits\ plan\ \$400|futnet\ pass\ benefit\ program\ worth\ \$400|futnet\ pass\ benefits\ program\ worth\ \$400|futnet\ pass\ benefit\ package\ worth\ \$400|futnet\ pass\ benefits\ package\ worth\ \$400|free\ futnet\ pass\ benefit\ \$400|free\ futnet\ pass\ benefits\ \$400|futnet\ pass\ benefit\ for\ staff\?|futnet\ pass\ benefits\ for\ staff\?|futnet\ pass\ benefit\ for\ employees\?|futnet\ pass\ benefits\ for\ employees\?|futnet\ pass\ benefit\ for\ staff:|futnet\ pass\ benefits\ for\ staff:|futnet\ pass\ benefit\ for\ employees:|futnet\ pass\ benefits\ for\ employees:|futnet\ pass\ benefit\ for\ team\?|futnet\ pass\ benefits\ for\ team\?|futnet\ pass\ benefit\ for\ teams\?|futnet\ pass\ benefits\ for\ teams\?|futnet\ pass\ benefits\ for\ directors|futnet\ pass\ benefits\ on\ joining|the\ futnet\ pass\ benefits\ for\ employees|futnet\ pass\ benefits\ package\ provided|futnet\ pass\ benefits\ for\ gig\ workers|futnet\ pass\ benefits\ worth\ \$200|futnet\ pass\ benefits\ program\ on\ site|futnet\ pass\ benefit\ \$250|futnet\ pass\ benefit\ for\ ferrets|futnet\ pass\ benefits\ for\ ferrets|futnet\ pass\ benefit\ administration|futnet\ pass\ benefits\ administration|futnet\ pass\ benefit\ provided\ monthly|futnet\ pass\ benefits\ provided\ monthly|futnet\ pass\ benefits\ for\ nurses|futnet\ pass\ benefits\ for\ drivers|futnet\ pass\ benefit\ for\ all\ nurses|futnet\ pass\ benefits\ for\ all\ nurses|futnet\ pass\ benefit\ of\ \$12345|futnet\ pass\ benefits\ of\ \$12345|futnet\ pass\ benefit\ worth\ \$12345|futnet\ pass\ benefits\ worth\ \$12345|futnet\ pass\ benefit\ up\ to\ \$12345|futnet\ pass\ benefits\ up\ to\ \$12345|futnet\ pass\ benefit\ \$12345|futnet\ pass\ benefits\ \$12345|\$12345\ futnet\ pass\ benefit|\$12345\ futnet\ pass\ benefits|up\ to\ \$12345\ futnet\ pass\ benefit|up\ to\ \$12345\ futnet\ pass\ benefits)[.!)]?$/.test(x));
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
