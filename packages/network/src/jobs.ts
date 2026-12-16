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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:netball\ pass\ benefit|netball\ pass\ benefit\ program|netball\ pass\ provided\ benefit|netball\ pass\ allowance\ benefit|netball\ pass\ stipend\ benefit|netball\ pass\ coverage\ benefit|netball\ pass\ perk\ benefit\ program|netball\ pass\ access\ benefit\ program|netball\ pass\ benefit\ provided|employee\ netball\ pass\ benefit|netball\ pass\ benefit\ program\ provided|netball\ pass\ benefits|netball\ pass\ benefit\ included|netball\ pass\ benefit\ package|includes\ netball\ pass\ benefit|free\ netball\ pass\ benefit|netball\ pass\ benefit\-program|netball\-pass\ benefit\-program|netball\ pass\ benefit\ plan|netball\ pass\ benefit\ offered|netball\ pass\ benefits\ program|netball\ pass\-benefit|netball\-pass\ benefit|netball\-pass\-benefit|netball\ pass\-benefit\ program|netball\ pass\ benefits\ package|employee\ netball\ pass\ benefits|netball\ pass\ benefits\ included|netball\-pass\ benefits|netball\ pass\ benefits\ plan|netball\ pass\ benefits\ offered|includes\ netball\ pass\ benefits|free\ netball\ pass\ benefits|a\ netball\ pass\ benefit|the\ netball\ pass\ benefit|\(netball\ pass\ benefit\)|netball\ pass\ benefit\?|netball\ pass\ benefit:|netball\ pass\ benefits\ program\ provided|netball–pass\ benefit|a\ netball\ pass\ benefits|the\ netball\ pass\ benefits|free\ netball\ pass\ benefits\ program|includes\ netball\ pass\ benefit\ program|free\ netball\ pass\ benefit\ program|netball\ pass\ benefit\ available|netball\ pass\ benefits\ available|employee\ netball\ pass\ benefits\ program|our\ netball\ pass\ benefit|with\ netball\ pass\ benefit|netball\ pass–benefit|netball\ pass\ benefit\ for\ employees|netball\ pass\ benefits\ for\ employees|netball\ pass\ benefit\ for\ all\ employees|netball\ pass\ benefits\ for\ all\ employees|netball\ pass\ benefit\ for\ staff|netball\ pass\ benefits\ for\ staff|netball\ pass\ benefit\ for\ all\ staff|netball\ pass\ benefits\ for\ all\ staff|netball—pass\ benefit|netball\ pass—benefit|netball—pass\ benefits|netball\ pass—benefits|netball–pass\ benefits|netball\ pass–benefits|netball\ pass\-benefits|netball\-pass\-benefits|netball\ pass\-benefits\ program|netball\-pass\ benefits\ program|netball\-pass\ benefit\ program|netball\-pass\ benefit\ plan|netball\-pass\ benefits\ plan|netball\ pass\ benefit\ programs|netball\ pass\ benefits\ programs|netball\ pass\ benefits\-program|netball–pass\ benefit\ program|netball—pass\ benefit\ program|a\ netball\ pass\ benefit\ program|the\ netball\ pass\ benefit\ program|a\ netball\ pass\ benefits\ program|netball–pass–benefit|netball–pass–benefits|netball—pass—benefit|netball\ pass\ benefit\ for\ team|netball\ pass\ benefits\ for\ team|netball\ pass\ benefit\ for\ the\ team|netball\ pass\ benefits\ for\ the\ team|including\ netball\ pass\ benefit|including\ netball\ pass\ benefits|includes\ a\ netball\ pass\ benefit|includes\ the\ netball\ pass\ benefit|including\ a\ netball\ pass\ benefit|including\ the\ netball\ pass\ benefit|your\ netball\ pass\ benefit|netball\ pass\ benefit\ packages|netball\ pass\ benefit\ plans|netball\ pass\ benefits\ packages|netball\ pass\ benefits\ plans|netball\ pass\ benefit\ for\ everyone|netball\ pass\ benefits\ for\ everyone|netball\ pass\ benefit\ for\ members|netball\ pass\ benefit\ for\ workers|netball—pass—benefits|netball\ pass\ benefit\ for\ team\ members|netball\ pass\ benefits\ for\ team\ members|netball\ pass\ benefit\ for\ colleagues|netball\ pass\ benefits\ for\ colleagues|netball\ pass\ benefit\ for\ teammates|netball\ pass\ benefits\ for\ teammates|netball\ pass\ benefits\ for\ workers|netball\ pass\ benefit\ for\ all\ workers|netball\ pass\ benefit\ for\ personnel|netball\ pass\ benefits\ for\ personnel|netball\ pass\ benefits\ for\ all\ workers|netball\ pass\ benefit\ for\ all\ colleagues|netball\ pass\ benefits\ for\ all\ colleagues|netball\ pass\ benefit\ for\ all\ teammates|netball\ pass\ benefits\ for\ all\ teammates|netball\ pass\ benefit\ for\ all\ personnel|netball\ pass\ benefits\ for\ all\ personnel|netball\ pass\ benefits\ for\ all\ members|netball\ pass\ benefit\ for\ all\ members|netball\ pass\ benefit\ program\ for\ employees|netball\ pass\ benefits\ program\ for\ employees|netball\ pass\ benefit\ plan\ for\ staff|netball\ pass\ benefits\ plan\ for\ staff|netball\ pass\ benefit\ program\ for\ staff|netball\ pass\ benefit\ plan\ for\ employees|netball\ pass\ benefits\ program\ for\ staff|netball\ pass\ benefits\ plan\ for\ employees|netball\ pass\ benefit\ for\ our\ staff|netball\ pass\ benefits\ for\ our\ staff|netball\ pass\ benefit\ for\ our\ team|netball\ pass\ benefits\ for\ our\ team|netball\ pass\ benefit\ for\ our\ employees|employee\ netball\ pass\ benefit\ program|employee\ netball\ pass\ benefit\ plan|employees\ netball\ pass\ benefit\ program|staff\ netball\ pass\ benefit\ program|monthly\ netball\ pass\ benefit|monthly\ netball\ pass\ benefits|monthly\ netball\ pass\ benefit\ program|monthly\ netball\ pass\ benefits\ program|monthly\ netball\ pass\ benefit\ plan|monthly\ netball\ pass\ benefits\ plan|free\ netball\ pass\ benefit\ plan|free\ netball\ pass\ benefits\ plan|netball\ pass\ benefit\ plan\ provided|netball\ pass\ benefits\ plan\ provided|netball\ pass\ benefit\ package\ provided|our\ netball\ pass\ benefits|netball\-pass\ benefit\ for\ staff|netball\-pass\ benefits\ for\ staff|netball\-pass\ benefit\ for\ employees|netball\-pass\ benefit\ for\ team|netball\-pass\ benefit\ for\ all\ employees|netball\-pass\ benefit\ for\ all\ staff|netball\ pass\ benefit\ for\ contractors|netball\ pass\ benefits\ for\ contractors|netball\ pass\ benefit\ scheme|netball\ pass\ benefits\ scheme|a\ netball\-pass\-benefit|a\ netball\-pass\ benefit|a\ netball\ pass\-benefit|the\ netball\-pass\-benefit|the\ netball\-pass\ benefits|the\ netball\ pass\-benefits|the\ netball\-pass\-benefits|netball\-pass\ benefits\ programs|netball\-pass\-benefits\ programs|netball\ pass\-benefits\ programs|annual\ netball\ pass\ benefit|annual\ netball\ pass\ benefits|annual\ netball\ pass\ benefit\ program|annual\ netball\ pass\ benefit\ plan|netball\ pass\ benefit\ for\ interns|netball\ pass\ benefits\ for\ interns|netball\ pass\ benefit\ program\ for\ interns|generous\ netball\ pass\ benefit|generous\ netball\ pass\ benefits|netball\ pass\ benefit\ for\ you|netball\ pass\ benefits\ for\ you|with\ a\ netball\ pass\ benefit|with\ a\ netball\ pass\ benefits|netball\ pass\ benefit\ program\ for\ team|netball\ pass\ benefits\ program\ for\ team|netball\ pass\ benefit\ plan\ for\ team|netball\ pass\ benefits\ plan\ for\ team|netball\ pass\ benefit\ program\ for\ the\ team|netball\ pass\ benefit\ plan\ for\ the\ team|netball\ pass\ benefit\ program\ for\ our\ team|netball\ pass\ benefit\ plan\ for\ our\ team|netball\ pass\ benefit\ package\ for\ team|netball\ pass\ benefits\ package\ for\ team|netball\ pass\ benefit\ programs\ for\ team|netball\ pass\ benefit\ plans\ for\ team|netball\ pass\ benefit\ for\ new\ hires|netball\ pass\ benefits\ for\ new\ hires|netball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ netball\ pass\ benefit|quarterly\ netball\ pass\ benefits|quarterly\ netball\ pass\ benefit\ program|quarterly\ netball\ pass\ benefit\ plan|netball\ passs\ benefit|netball\ passs\ benefits|netball\ pass\ benefit\ monthly|netball\ pass\ benefits\ monthly|wellness\ netball\ pass\ benefit|netball\ pass\ benefit\.\.\.|netball\ pass\ benefit\ program\ for\ all\ employees|netball\ pass\ benefit\ plan\ for\ all\ staff|netball\ pass\ benefit\ package\ for\ employees|netball\ pass\ benefit\ program\ for\ contractors|netball\ pass\ benefit\ scheme\ for\ employees|netball\ pass\ benefit\ for\ all\ team\ members|netball\ pass\ benefit\ available\ for\ employees|netball\ pass\ benefit\ included\ for\ staff|netball\ pass\ benefit\ stipend|netball\ pass\ benefit\ of\ \$100|netball\ pass\ benefits\ program\ for\ all\ employees|netball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ netball\ pass\ benefit|free\ monthly\ netball\ pass\ benefits|monthly\ free\ netball\ pass\ benefit|free\ weekly\ netball\ pass\ benefit|free\ annual\ netball\ pass\ benefit|free\ quarterly\ netball\ pass\ benefit|weekly\ netball\ pass\ benefit|weekly\ netball\ pass\ benefits|daily\ netball\ pass\ benefit|daily\ netball\ pass\ benefits|generous\ netball\ pass\ benefit\ program|generous\ netball\ pass\ benefits\ program|generous\ netball\ pass\ benefit\ plan|generous\ netball\ pass\ benefit\ package|monthly\ netball\ pass\ benefit\ package|monthly\ netball\ pass\ benefits\ package|annual\ netball\ pass\ benefit\ package|quarterly\ netball\ pass\ benefit\ package|weekly\ netball\ pass\ benefit\ package|monthly\ netball\ pass\ stipend\ benefit|netball\ pass\ benefit\ entitlement|netball\ pass\ benefits\ entitlement|netball\ pass\ benefit\ offer|netball\ pass\ benefits\ offer|netball\ pass\ benefit\ perk|netball\ pass\ benefits\ perk|netball\ pass\ benefit\ available\ for\ staff|netball\ pass\ benefit\ \(included\)|netball\ pass\ benefits\ \(included\)|free\ netball\ pass\ benefit\ for\ staff|free\ netball\ pass\ benefits\ for\ staff|free\ netball\ pass\ benefit\ for\ employees|free\ netball\ pass\ benefits\ for\ employees|free\ netball\ pass\ benefit\ for\ team|free\ netball\ pass\ benefit\ for\ all\ staff|free\ netball\ pass\ benefit\ for\ our\ staff|free\ netball\ pass\ benefit\ for\ our\ team|our\ netball\ pass\ benefit\ program|our\ netball\ pass\ benefits\ program|our\ netball\ pass\ benefit\ plan|our\ netball\ pass\ benefits\ plan|our\ netball\ pass\ benefit\ package|our\ netball\ pass\ benefits\ package|your\ netball\ pass\ benefit\ program|your\ netball\ pass\ benefit\ plan|netball\ pass\ benefit\ for\ remote\ staff|netball\ pass\ benefits\ for\ remote\ staff|netball\ pass\ benefit\ for\ remote\ employees|netball\ pass\ benefits\ for\ remote\ employees|netball\ pass\ benefit\ for\ remote\ team|netball\ pass\ benefit\ for\ remote\ workers|netball\ pass\ benefit\ for\ remote\ team\ members|remote\ netball\ pass\ benefit|remote\ netball\ pass\ benefits|remote\ netball\ pass\ benefit\ program|netball\ pass\ benefit\ for\ hybrid\ staff|netball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ netball\ pass\ benefit|netball\ pass\ benefit\ for\ on\-site\ staff|staff\ netball\ pass\ benefit|staff\ netball\ pass\ benefits|netball\ pass\ benefit\ schemes|netball\ pass\ benefits\ schemes|netball\ pass\ benefit\ of\ \$50|netball\ pass\ benefits\ of\ \$50|netball\ pass\ benefit\ of\ \$25|netball\ pass\ benefit\ of\ \$200|monthly\ free\ netball\ pass\ benefits|free\ monthly\ netball\ pass\ benefit\ program|with\ netball\ pass\ benefits|with\ the\ netball\ pass\ benefit|with\ the\ netball\ pass\ benefits|our\ netball\ pass\ benefit\ for\ staff|our\ netball\ pass\ benefits\ for\ staff|our\ netball\ pass\ benefit\ for\ employees|our\ netball\ pass\ benefit\ for\ team|your\ netball\ pass\ benefit\ for\ staff|netball\ pass\ benefits\ provided|netball\ pass\ benefit\ provided\ for\ staff|weekly\ netball\ pass\ benefit\ program|weekly\ netball\ pass\ benefits\ program|weekly\ netball\ pass\ benefit\ plan|daily\ netball\ pass\ benefit\ program|netball\ pass\ benefit\ for\ part\-timers|netball\ pass\ benefits\ for\ part\-timers|netball\ pass\ benefit\ for\ part\-time\ staff|netball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ netball\ pass\ benefit|complimentary\ netball\ pass\ benefits|netball\ pass\ benefit\ for\ vendors|netball\ pass\ benefits\ for\ vendors|netball\ pass\ benefit\ onsite|netball\ pass\ benefits\ onsite|netball\ pass\ benefit\ on\-site|netball\ pass\ benefit\ for\ seasonal\ staff|netball\ pass\ benefits\ for\ seasonal\ staff|netball\ pass\ benefit\ for\ temporary\ staff|netball\ pass\ benefits\ for\ temporary\ staff|netball\ pass\ benefit\ for\ contract\ staff|netball\ pass\ benefits\ for\ contract\ staff|netball\ pass\ benefits\ for\ on\-site\ staff|netball\ pass\ benefits\ for\ on\-site\ employees|netball\ pass\ benefits\ for\ hybrid\ staff|netball\ pass\ benefits\ for\ hybrid\ employees|netball\ pass\ benefit\ for\ hybrid\ team|netball\ pass\ benefits\ for\ hybrid\ team|netball\ pass\ benefits\ for\ remote\ workers|netball\ pass\ benefit\ for\ on\-site\ team|netball\ pass\ benefits\ for\ on\-site\ team|netball\ pass\ benefit\ for\ on\-site\ workers|netball\ pass\ benefits\ for\ on\-site\ workers|netball\ pass\ benefit\ included\ for\ everyone|netball\ pass\ benefits\ included\ for\ everyone|netball\ pass\ benefit\ \(free\)|netball\ pass\ benefits\ \(free\)|netball\ pass\ benefit\ for\ seasonal\ employees|netball\ pass\ benefit\ for\ temporary\ employees|seasonal\ netball\ pass\ benefit|temporary\ netball\ pass\ benefit|netball\ pass\ benefit\ for\ seasonal\ workers|netball\ pass\ benefits\ for\ seasonal\ workers|netball\ pass\ benefit\ for\ contract\ workers|netball\ pass\ benefits\ for\ contract\ workers|netball\ pass\ benefit\ for\ hybrid\ workers|netball\ pass\ benefits\ for\ hybrid\ workers|netball\ pass\ benefit\ options|netball\ pass\ benefits\ options|netball\ pass\ benefit\ option|netball\ pass\ benefit\ for\ volunteers|netball\ pass\ benefits\ for\ volunteers|netball\ pass\ benefits\?|netball\ pass\ benefits:|netball\ pass\ benefits\.|netball\ pass\ benefits!|netball\ pass\ benefits\)|netball\ pass\ benefit\ included\ for\ all|employees\ netball\ pass\ benefit|employees\ netball\ pass\ benefits|a\ netball\ pass\ benefit\ for\ employees|a\ netball\ pass\ benefit\ for\ staff|the\ netball\ pass\ benefit\ for\ employees|the\ netball\ pass\ benefit\ for\ staff|netball\ pass\ benefit\ for\ the\ whole\ team|netball\ pass\ benefits\ for\ the\ whole\ team|netball\ pass\ benefit\ for\ everybody|netball\ pass\ benefits\ for\ everybody|paid\ netball\ pass\ benefit|paid\ netball\ pass\ benefits|netball\ pass\ benefit\ reimbursement|netball\ pass\ benefits\ reimbursement|netball\ pass\ benefit\ for\ new\ staff|netball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ netball\ pass\ benefit|includes\ generous\ netball\ pass\ benefit|netball\ pass\ benefit\ for\ new\ employees|netball\ pass\ benefits\ for\ new\ employees|netball\ pass\ benefit\ for\ all|netball\ pass\ benefits\ for\ all|netball\ pass\ benefit\ for\ the\ staff|netball\ pass\ benefits\ for\ the\ staff|netball\ pass\ benefit\ for\ the\ employees|netball\ pass\ benefits\ for\ the\ employees|netball\ pass\ benefit\ for\ people|netball\ pass\ benefits\ for\ people|netball\ pass\ benefit\ for\ the\ office|netball\ pass\ benefits\ for\ the\ office|offers\ netball\ pass\ benefit|offers\ netball\ pass\ benefits|netball\ pass\ benefit\ at\ no\ cost|netball\ pass\ benefits\ at\ no\ cost|netball\ pass\ benefit\ annually|netball\ pass\ benefits\ annually|netball\ pass\ benefit\ yearly|netball\ pass\ benefits\ yearly|netball\ pass\ benefit\ for\ staff\ members|netball\ pass\ benefits\ for\ staff\ members|netball\ pass\ benefit\ of\ \$75|netball\ pass\ benefit\ of\ \$150|netball\ pass\ benefit\ of\ \$1000|yearly\ netball\ pass\ benefit|yearly\ netball\ pass\ benefits|we\ offer\ a\ netball\ pass\ benefit|we\ offer\ netball\ pass\ benefit|netball\ pass\ benefit\ applies|netball\ pass\ benefits\ apply|netball\ pass\ benefit\ eligibility|netball\ pass\ benefits\ eligibility|netball\ pass\ benefit\ for\ freelancers|netball\ pass\ benefits\ for\ freelancers|netball\ pass\ benefit\ for\ gig\ workers|netball\ pass\ benefit\ for\ shift\ workers|netball\ pass\ benefit\ for\ night\ staff|netball\ pass\ benefit\ for\ weekend\ staff|netball\ pass\ benefit\ for\ hourly\ staff|netball\ pass\ benefit\ for\ managers|netball\ pass\ benefit\ for\ directors|netball\ pass\ benefit\ for\ drivers|netball\ pass\ benefit\ for\ nurses|netball\ pass\ benefit\ for\ trainees|netball\ pass\ benefit\ for\ part\-time\ workers|netball\ pass\ benefits\ for\ part\-time\ workers|netball\ pass\ benefit\ for\ full\-time\ workers|netball\ pass\ benefits\ for\ full\-time\ workers|netball\ pass\ benefit\ for\ our\ contractors|netball\ pass\ benefits\ for\ our\ contractors|netball\ pass\ benefit\ of\ \$250|netball\ pass\ benefit\ of\ \$300|netball\ pass\ benefit\ worth\ \$100|netball\ pass\ benefit\ worth\ \$500|netball\ pass\ benefit\ up\ to\ \$100|netball\ pass\ benefits\ up\ to\ \$100|netball\ pass\ benefit\ \(monthly\)|netball\ pass\ benefits\ \(monthly\)|netball\ pass\ benefit\ \(remote\)|netball\ pass\ benefit\ \(for\ employees\)|netball\ pass\ benefit\ subsidy|netball\ pass\ benefit\ discount|netball\ pass\ benefit\ voucher|subsidized\ netball\ pass\ benefit|subsidized\ netball\ pass\ benefits|company\ netball\ pass\ benefit|company\ netball\ pass\ benefits|netball\ pass\ benefit\ –\ program|netball\ pass\ benefit\ –\ included|netball\ pass\ benefit!!|netball\ pass\ benefits!!|netball\ pass\ benefit!\?|netball\ pass\ benefit\ for\ students|netball\ pass\ benefits\ for\ students|netball\ pass\ benefit\ for\ learners|netball\ pass\ benefits\ for\ learners|netball\ pass\ benefit\ for\ pupils|netball\ pass\ benefit\ for\ teachers|netball\ pass\ benefit\ for\ parents|netball\ pass\ benefit\ for\ graduates|netball\ pass\ benefit\ for\ alumni|netball\ pass\ benefit\ for\ a\ student|student\ netball\ pass\ benefit|student\ netball\ pass\ benefits|netball\ pass\ benefit\ credit|netball\ pass\ benefits\ credit|netball\ pass\ benefit\ credits|netball\ pass\ benefit\ worth\ \$250|netball\ pass\ benefits\ worth\ \$250|netball\ pass\ benefit\ worth\ \$50|netball\ pass\ benefit\ worth\ \$200|netball\ pass\ benefit\ worth\ \$75|netball\ pass\ benefit\ worth\ \$150|netball\ pass\ benefit\ of\ \$500|netball\ pass\ benefits\ of\ \$500|netball\ pass\ benefit\ up\ to\ \$250|netball\ pass\ benefits\ up\ to\ \$250|netball\ pass\ benefit\ allowance|netball\ pass\ benefits\ allowance|netball\ pass\ benefit\ cashback|netball\ pass\ benefit\ rebate|netball\ pass\ benefit\ refund|netball\ pass\ benefit\-programs|netball\ pass\ benefits\-programs|netball\ pass\ benefit\-plans|netball\ pass\ benefit\-packages|netball\ pass\ benefit–program|netball\ pass\ benefit–programs|netball\ pass\ benefit–plan|netball\ pass\ benefit–plans|netball\ pass\ benefit–package|netball\ pass\ benefit–packages|netball\ pass\ benefits–program|netball\ pass\ benefits–programs|netball\ pass\ benefit—program|netball\ pass\ benefit—programs|netball\ pass\ benefit—plan|netball\ pass\ benefit—package|netball\ pass\ benefit\ \(staff\)|netball\ pass\ benefits\ \(staff\)|netball\ pass\ benefit\ \(employees\)|netball\ pass\ benefit\ \(team\)|netball\ pass\ benefit\ \(all\ staff\)|netball\ pass\ benefit\ \(everyone\)|netball\ pass\ benefit\ \(for\ staff\)|no\ netball\ pass\ benefit|no\ netball\ pass\ benefits|netball\ pass\ benefit\ policy|netball\ pass\ benefits\ policy|netball\ pass\ benefit\ policies|netball\ pass\ benefits–plan|netball\ pass\ benefits–plans|netball\ pass\ benefits–package|netball\ pass\ benefits–packages|netball\ pass\ benefits—program|netball\ pass\ benefits—programs|netball\ pass\ benefits—plan|netball\ pass\ benefits—plans|netball\ pass\ benefits—package|netball\ pass\ benefits—packages|netball\ pass\ benefit—plans|netball\ pass\ benefit—packages|netball\ pass\ benefit\-perk|netball\ pass\ benefit\-perks|netball\ pass\ benefits\-perk|netball\ pass\ benefit\-scheme|netball\ pass\ benefit\-schemes|netball\ pass\ benefit\-option|netball\ pass\ benefit\-options|netball\ pass\ benefit\-policy|netball\ pass\ benefit\-policies|netball\ pass\ benefit\-entitlement|netball\ pass\ benefit\-reimbursement|netball\ pass\ benefit\-stipend|netball\ pass\ benefit\-allowance|a\ netball\ pass\ benefit\ plan|a\ netball\ pass\ benefit\ plans|a\ netball\ pass\ benefit\ package|a\ netball\ pass\ benefit\ packages|a\ netball\ pass\ benefits\ plan|a\ netball\ pass\ benefits\ package|a\ netball\ pass\ benefit\ perk|a\ netball\ pass\ benefit\ scheme|a\ netball\ pass\ benefit\ policy|the\ netball\ pass\ benefit\ plan|the\ netball\ pass\ benefit\ package|the\ netball\ pass\ benefits\ plan|the\ netball\ pass\ benefits\ package|the\ netball\ pass\ benefit\ perk|the\ netball\ pass\ benefit\ scheme|netball\ pass\ benefit\ today|netball\ pass\ benefits\ today|netball\ pass\ benefit\ now|netball\ pass\ benefits\ now|netball\ pass\ benefit\ plan\ today|netball\ pass\ benefit\ program\ today|netball\ pass\ benefit\ of\ \$400|netball\ pass\ benefits\ of\ \$400|netball\ pass\ benefit\ worth\ \$400|netball\ pass\ benefits\ worth\ \$400|netball\ pass\ benefit\ up\ to\ \$400|netball\ pass\ benefits\ up\ to\ \$400|netball\ pass\ benefit\ of\ \$600|netball\ pass\ benefits\ of\ \$600|netball\ pass\ benefit\ worth\ \$600|netball\ pass\ benefits\ worth\ \$600|netball\ pass\ benefit\ up\ to\ \$600|netball\ pass\ benefits\ up\ to\ \$600|netball\ pass\ benefit\ of\ \$800|netball\ pass\ benefits\ of\ \$800|netball\ pass\ benefit\ worth\ \$800|netball\ pass\ benefits\ worth\ \$800|netball\ pass\ benefit\ up\ to\ \$800|netball\ pass\ benefits\ up\ to\ \$800|netball\ pass\ benefit\ for\ dads|netball\ pass\ benefits\ for\ dads|netball\ pass\ benefit\ for\ fathers|netball\ pass\ benefits\ for\ fathers|netball\ pass\ benefits\ for\ parents|netball\ pass\ benefit\ for\ crew|netball\ pass\ benefits\ for\ crew|netball\ pass\ benefit\ for\ aides|netball\ pass\ benefits\ for\ aides|netball\ pass\ benefit\ for\ temps|netball\ pass\ benefits\ for\ temps|netball\ pass\ benefit\ for\ helpers|netball\ pass\ benefits\ for\ helpers|netball\ pass\ benefit\ for\ apprentices|netball\ pass\ benefits\ for\ apprentices|netball\ pass\ benefit\ for\ applicants|netball\ pass\ benefits\ for\ applicants|netball\ pass\ benefit\ for\ candidates|netball\ pass\ benefits\ for\ candidates|netball\ pass\ benefit\ for\ executives|netball\ pass\ benefits\ for\ executives|netball\ pass\ benefit\ bonus|netball\ pass\ benefits\ bonus|netball\ pass\ benefit\ grant|netball\ pass\ benefits\ grant|netball\ pass\ benefit\ points|netball\ pass\ benefits\ points|netball\ pass\ benefit\ reward|netball\ pass\ benefits\ reward|netball\ pass\ benefit\ coverage|netball\ pass\ benefits\ coverage|netball\ pass\ benefit\ fund|netball\ pass\ benefits\ fund|netball\ pass\ benefit\ support|netball\ pass\ benefits\ support|additional\ netball\ pass\ benefit|additional\ netball\ pass\ benefits|extra\ netball\ pass\ benefit|extra\ netball\ pass\ benefits|netball\ pass\ benefit\ \$400|netball\ pass\ benefits\ \$400|netball\ pass\ benefit\ \$600|netball\ pass\ benefits\ \$600|netball\ pass\ benefit\ \$800|netball\ pass\ benefits\ \$800|netball\ pass\ benefit\ \$900|netball\ pass\ benefits\ \$900|netball\ pass\ benefit\ of\ \$900|netball\ pass\ benefits\ of\ \$900|netball\ pass\ benefit\ worth\ \$900|netball\ pass\ benefits\ worth\ \$900|netball\ pass\ benefit\ up\ to\ \$900|netball\ pass\ benefits\ up\ to\ \$900|netball\ pass\ benefit\ for\ moms|netball\ pass\ benefits\ for\ moms|netball\ pass\ benefit\ for\ mothers|netball\ pass\ benefits\ for\ mothers|netball\ pass\ benefit\ for\ kids|netball\ pass\ benefits\ for\ kids|netball\ pass\ benefit\ for\ children|netball\ pass\ benefits\ for\ children|netball\ pass\ benefit\ for\ seniors|netball\ pass\ benefits\ for\ seniors|netball\ pass\ benefit\ for\ retirees|netball\ pass\ benefits\ for\ retirees|netball\ pass\ benefit\ for\ veterans|netball\ pass\ benefits\ for\ veterans|netball\ pass\ benefit\ for\ spouses|netball\ pass\ benefits\ for\ spouses|netball\ pass\ benefit\ for\ partners|netball\ pass\ benefits\ for\ partners|netball\ pass\ benefit\ for\ families|netball\ pass\ benefits\ for\ families|netball\ pass\ benefit\ for\ dependents|netball\ pass\ benefits\ for\ dependents|netball\ pass\ benefit\ card|netball\ pass\ benefits\ card|netball\ pass\ benefit\ pass|netball\ pass\ benefits\ pass|netball\ pass\ benefit\ access|netball\ pass\ benefits\ access|netball\ pass\ benefit\ entry|netball\ pass\ benefits\ entry|netball\ pass\ benefit\ \$1000|netball\ pass\ benefits\ \$1000|netball\ pass\ benefit\ worth\ \$1000|netball\ pass\ benefits\ worth\ \$1000|netball\ pass\ benefit\ up\ to\ \$1000|netball\ pass\ benefits\ up\ to\ \$1000|netball\ pass\ benefit\ \$125|netball\ pass\ benefits\ \$125|netball\ pass\ benefit\ \$175|netball\ pass\ benefits\ \$175|netball\ pass\ benefit\ for\ grandparents|netball\ pass\ benefits\ for\ grandparents|netball\ pass\ benefit\ for\ toddlers|netball\ pass\ benefits\ for\ toddlers|netball\ pass\ benefit\ for\ infants|netball\ pass\ benefits\ for\ infants|netball\ pass\ benefit\ for\ babies|netball\ pass\ benefits\ for\ babies|netball\ pass\ benefit\ for\ teens|netball\ pass\ benefits\ for\ teens|netball\ pass\ benefit\ for\ teenagers|netball\ pass\ benefits\ for\ teenagers|netball\ pass\ benefit\ for\ adults|netball\ pass\ benefits\ for\ adults|netball\ pass\ benefit\ for\ women|netball\ pass\ benefits\ for\ women|netball\ pass\ benefit\ for\ men|netball\ pass\ benefits\ for\ men|netball\ pass\ benefit\ for\ girls|netball\ pass\ benefits\ for\ girls|netball\ pass\ benefit\ for\ boys|netball\ pass\ benefits\ for\ boys|netball\ pass\ benefit\ ticket|netball\ pass\ benefits\ ticket|netball\ pass\ benefits\ voucher|netball\ pass\ benefit\ membership|netball\ pass\ benefits\ membership|netball\ pass\ benefit\ subscription|netball\ pass\ benefits\ subscription|netball\ pass\ benefit\ \$1500|netball\ pass\ benefits\ \$1500|netball\ pass\ benefit\ worth\ \$1500|netball\ pass\ benefits\ worth\ \$1500|netball\ pass\ benefit\ up\ to\ \$1500|netball\ pass\ benefits\ up\ to\ \$1500|netball\ pass\ benefit\ \$225|netball\ pass\ benefits\ \$225|netball\ pass\ benefit\ \$275|netball\ pass\ benefits\ \$275|netball\ pass\ benefit\ is\ included|netball\ pass\ benefits\ are\ included|netball\ pass\ benefit\ is\ provided|netball\ pass\ benefits\ are\ provided|netball\ pass\ benefit\ \-\ included|netball\ pass\ benefits\ \-\ included|netball\ pass\ benefit\ \-\ provided|netball\ pass\ benefits\ \-\ provided|a\ monthly\ netball\ pass\ benefit|a\ monthly\ netball\ pass\ benefits|the\ monthly\ netball\ pass\ benefit|netball\ pass\ benefit\ per\ month|netball\ pass\ benefits\ per\ month|netball\ pass\ benefit\ per\ year|netball\ pass\ benefits\ per\ year|netball\ pass\ benefit\ \(worth\ \$100\)|netball\ pass\ benefits\ \(worth\ \$100\)|netball\ pass\ benefit\ \&\ more|netball\ pass\ benefits\ \&\ more|netball\ pass\ benefit\ from\ day\ one|netball\ pass\ benefits\ from\ day\ one|netball\ pass\ benefit\ for\ every\ employee|netball\ pass\ benefits\ for\ every\ employee|netball\ pass\ benefit\ for\ each\ employee|netball\ pass\ benefits\ for\ each\ employee|netball\ pass\ benefit\ for\ every\ worker|netball\ pass\ benefits\ for\ every\ worker|netball\ pass\ benefit\ for\ each\ worker|netball\ pass\ benefits\ for\ each\ worker|netball\ pass\ benefit\ for\ employee|netball\ pass\ benefits\ for\ employee|netball\ pass\ benefit\ for\ worker|netball\ pass\ benefits\ for\ worker|netball\ pass\ benefit\ for\ all\ the\ staff|netball\ pass\ benefits\ for\ all\ the\ staff|netball\ pass\ benefit\ for\ all\ the\ employees|netball\ pass\ benefits\ for\ all\ the\ employees|netball\ pass\ benefit\ perks|netball\ pass\ benefits\ perks|netball\ pass\ benefit\ weekly|netball\ pass\ benefits\ weekly|netball\ pass\ benefit\ \$700|netball\ pass\ benefits\ \$700|netball\ pass\ benefit\ \$500|netball\ pass\ benefits\ \$500|netball\ pass\ benefit\ worth\ \$950|netball\ pass\ benefits\ worth\ \$950|netball\ pass\ benefit\ worth\ \$700|netball\ pass\ benefits\ worth\ \$700|netball\ pass\ benefit\ up\ to\ \$700|netball\ pass\ benefits\ up\ to\ \$700|netball\ pass\ benefit\ for\ sons|netball\ pass\ benefits\ for\ sons|netball\ pass\ benefit\ for\ daughters|netball\ pass\ benefits\ for\ daughters|netball\ pass\ benefit\ for\ siblings|netball\ pass\ benefits\ for\ siblings|netball\ pass\ benefit\ for\ brothers|netball\ pass\ benefits\ for\ brothers|netball\ pass\ benefit\ for\ sisters|netball\ pass\ benefits\ for\ sisters|netball\ pass\ benefit\ for\ husbands|netball\ pass\ benefits\ for\ husbands|netball\ pass\ benefit\ for\ wives|netball\ pass\ benefits\ for\ wives|netball\ pass\ benefit\ for\ grandchildren|netball\ pass\ benefits\ for\ grandchildren|netball\ pass\ benefit\ for\ nieces|netball\ pass\ benefits\ for\ nieces|netball\ pass\ benefit\ for\ nephews|netball\ pass\ benefits\ for\ nephews|netball\ pass\ benefit\ for\ uncles|netball\ pass\ benefits\ for\ uncles|netball\ pass\ benefit\ for\ aunts|netball\ pass\ benefits\ for\ aunts|netball\ pass\ benefit\ for\ cousins|netball\ pass\ benefits\ for\ cousins|netball\ pass\ benefit\ wallet|netball\ pass\ benefits\ wallet|netball\ pass\ benefit\ gift|netball\ pass\ benefits\ gift|netball\ pass\ benefit\ coupon|netball\ pass\ benefits\ coupon|netball\ pass\ benefit\ deal|netball\ pass\ benefits\ deal|netball\ pass\ benefit\ credit\ card|netball\ pass\ benefits\ credit\ card|netball\ pass\ benefit\ gift\ card|netball\ pass\ benefits\ gift\ card|netball\ pass\ benefit\ \$2000|netball\ pass\ benefits\ \$2000|netball\ pass\ benefit\ worth\ \$2000|netball\ pass\ benefits\ worth\ \$2000|netball\ pass\ benefit\ up\ to\ \$2000|netball\ pass\ benefits\ up\ to\ \$2000|netball\ pass\ benefit\ \$325|netball\ pass\ benefits\ \$325|netball\ pass\ benefit\ \$375|netball\ pass\ benefits\ \$375|netball\ pass\ benefit…|netball\ pass\ benefits…|netball\ pass\ benefit\ …|netball\ pass\ benefits\ …|netball\ pass\ benefit\-|netball\ pass\ benefits\-|netball\ pass\ benefit\ \-|netball\ pass\ benefits\ \-|netball\ pass\ benefit–|netball\ pass\ benefits–|netball\ pass\ benefit—|netball\ pass\ benefits—|netball\ pass\ benefit\ wallet\ for\ employees|netball\ pass\ benefits\ wallet\ for\ employees|netball\ pass\ benefit\ wallet\ for\ staff|netball\ pass\ benefits\ wallet\ for\ staff|netball\ pass\ benefit\ for\ in\-laws|netball\ pass\ benefits\ for\ in\-laws|netball\ pass\ benefit\ for\ stepchildren|netball\ pass\ benefits\ for\ stepchildren|netball\ pass\ benefit\ for\ stepkids|netball\ pass\ benefits\ for\ stepkids|netball\ pass\ benefit\ for\ foster\ children|netball\ pass\ benefits\ for\ foster\ children|netball\ pass\ benefit\ for\ adopted\ children|netball\ pass\ benefits\ for\ adopted\ children|netball\ pass\ benefit\ for\ godchildren|netball\ pass\ benefits\ for\ godchildren|netball\ pass\ benefit\ for\ grandsons|netball\ pass\ benefits\ for\ grandsons|netball\ pass\ benefit\ for\ granddaughters|netball\ pass\ benefits\ for\ granddaughters|netball\ pass\ benefit\ for\ great\-grandchildren|netball\ pass\ benefits\ for\ great\-grandchildren|netball\ pass\ benefit\ for\ parents\-in\-law|netball\ pass\ benefits\ for\ parents\-in\-law|netball\ pass\ benefit\ for\ mothers\-in\-law|netball\ pass\ benefits\ for\ mothers\-in\-law|netball\ pass\ benefit\ for\ fathers\-in\-law|netball\ pass\ benefits\ for\ fathers\-in\-law|netball\ pass\ benefit\ for\ sisters\-in\-law|netball\ pass\ benefits\ for\ sisters\-in\-law|netball\ pass\ benefit\ for\ brothers\-in\-law|netball\ pass\ benefits\ for\ brothers\-in\-law|netball\ pass\ benefit\ check|netball\ pass\ benefits\ check|netball\ pass\ benefit\ payout|netball\ pass\ benefits\ payout|netball\ pass\ benefit\ app|netball\ pass\ benefits\ app|netball\ pass\ benefit\ portal|netball\ pass\ benefits\ portal|netball\ pass\ benefit\ account|netball\ pass\ benefits\ account|netball\ pass\ benefit\ balance|netball\ pass\ benefits\ balance|netball\ pass\ benefit\ \$2500|netball\ pass\ benefits\ \$2500|netball\ pass\ benefit\ worth\ \$2500|netball\ pass\ benefits\ worth\ \$2500|netball\ pass\ benefit\ up\ to\ \$2500|netball\ pass\ benefits\ up\ to\ \$2500|netball\ pass\ benefit\ \$100|netball\ pass\ benefits\ \$100|netball\ pass\ benefit\ \$425|netball\ pass\ benefits\ \$425|netball\ pass\ benefit\ \$475|netball\ pass\ benefits\ \$475|netball\ pass\ benefit\ each\ month|netball\ pass\ benefits\ each\ month|netball\ pass\ benefit\ every\ month|netball\ pass\ benefits\ every\ month|netball\ pass\ benefit\ each\ year|netball\ pass\ benefits\ each\ year|netball\ pass\ benefit\ every\ year|netball\ pass\ benefits\ every\ year|netball\ pass\ benefit\ each\ week|netball\ pass\ benefits\ each\ week|netball\ pass\ benefit\ every\ week|netball\ pass\ benefits\ every\ week|netball\ pass\ benefit\ each\ day|netball\ pass\ benefits\ each\ day|netball\ pass\ benefit\ every\ day|netball\ pass\ benefits\ every\ day|netball\ pass\ benefit\ per\ week|netball\ pass\ benefits\ per\ week|netball\ pass\ benefit\ per\ day|netball\ pass\ benefits\ per\ day|netball\ pass\ benefit;|netball\ pass\ benefits;|netball\ pass\ benefit,|netball\ pass\ benefits,|netball\ pass\ benefit\ check\ for\ employees|netball\ pass\ benefits\ check\ for\ employees|netball\ pass\ benefit\ account\ for\ staff|netball\ pass\ benefits\ account\ for\ staff|free\ netball\ pass\ benefits\ for\ all\ staff|free\ netball\ pass\ benefit\ for\ all\ employees|free\ netball\ pass\ benefits\ for\ all\ employees|free\ netball\ pass\ benefits\ for\ team|free\ netball\ pass\ benefit\ for\ volunteers|free\ netball\ pass\ benefits\ for\ volunteers|free\ netball\ pass\ benefit\ for\ workers|free\ netball\ pass\ benefits\ for\ workers|free\ netball\ pass\ benefit\ for\ everyone|free\ netball\ pass\ benefits\ for\ everyone|free\ netball\ pass\ benefit\ for\ team\ members|free\ netball\ pass\ benefits\ for\ team\ members|free\ netball\ pass\ benefit\ for\ colleagues|free\ netball\ pass\ benefits\ for\ colleagues|includes\ netball\ pass\ benefit\ for\ staff|includes\ netball\ pass\ benefits\ for\ staff|includes\ netball\ pass\ benefit\ for\ employees|includes\ netball\ pass\ benefits\ for\ employees|includes\ netball\ pass\ benefit\ for\ all\ staff|includes\ netball\ pass\ benefits\ for\ all\ staff|includes\ netball\ pass\ benefit\ for\ all\ employees|includes\ netball\ pass\ benefits\ for\ all\ employees|includes\ netball\ pass\ benefit\ for\ team|includes\ netball\ pass\ benefits\ for\ team|includes\ netball\ pass\ benefit\ for\ volunteers|includes\ netball\ pass\ benefits\ for\ volunteers|includes\ netball\ pass\ benefit\ for\ workers|includes\ netball\ pass\ benefits\ for\ workers|includes\ netball\ pass\ benefit\ for\ everyone|includes\ netball\ pass\ benefits\ for\ everyone|includes\ netball\ pass\ benefit\ for\ team\ members|includes\ netball\ pass\ benefits\ for\ team\ members|includes\ netball\ pass\ benefit\ for\ colleagues|includes\ netball\ pass\ benefits\ for\ colleagues|with\ netball\ pass\ benefit\ for\ staff|with\ netball\ pass\ benefits\ for\ staff|with\ netball\ pass\ benefit\ for\ employees|with\ netball\ pass\ benefits\ for\ employees|with\ netball\ pass\ benefit\ for\ all\ staff|with\ netball\ pass\ benefits\ for\ all\ staff|with\ netball\ pass\ benefit\ for\ all\ employees|with\ netball\ pass\ benefits\ for\ all\ employees|with\ netball\ pass\ benefit\ for\ team|with\ netball\ pass\ benefits\ for\ team|with\ netball\ pass\ benefit\ for\ volunteers|with\ netball\ pass\ benefits\ for\ volunteers|with\ netball\ pass\ benefit\ for\ workers|with\ netball\ pass\ benefits\ for\ workers|with\ netball\ pass\ benefit\ for\ everyone|with\ netball\ pass\ benefits\ for\ everyone|with\ netball\ pass\ benefit\ for\ team\ members|with\ netball\ pass\ benefits\ for\ team\ members|with\ netball\ pass\ benefit\ for\ colleagues|with\ netball\ pass\ benefits\ for\ colleagues|our\ netball\ pass\ benefits\ for\ employees|our\ netball\ pass\ benefit\ for\ all\ staff|our\ netball\ pass\ benefits\ for\ all\ staff|our\ netball\ pass\ benefit\ for\ all\ employees|our\ netball\ pass\ benefits\ for\ all\ employees|our\ netball\ pass\ benefits\ for\ team|our\ netball\ pass\ benefit\ for\ volunteers|our\ netball\ pass\ benefits\ for\ volunteers|our\ netball\ pass\ benefit\ for\ workers|our\ netball\ pass\ benefits\ for\ workers|our\ netball\ pass\ benefit\ for\ everyone|our\ netball\ pass\ benefits\ for\ everyone|our\ netball\ pass\ benefit\ for\ team\ members|our\ netball\ pass\ benefits\ for\ team\ members|our\ netball\ pass\ benefit\ for\ colleagues|our\ netball\ pass\ benefits\ for\ colleagues|your\ netball\ pass\ benefits\ for\ staff|your\ netball\ pass\ benefit\ for\ employees|your\ netball\ pass\ benefits\ for\ employees|your\ netball\ pass\ benefit\ for\ all\ staff|your\ netball\ pass\ benefits\ for\ all\ staff|your\ netball\ pass\ benefit\ for\ all\ employees|your\ netball\ pass\ benefits\ for\ all\ employees|your\ netball\ pass\ benefit\ for\ team|your\ netball\ pass\ benefits\ for\ team|your\ netball\ pass\ benefit\ for\ volunteers|your\ netball\ pass\ benefits\ for\ volunteers|your\ netball\ pass\ benefit\ for\ workers|your\ netball\ pass\ benefits\ for\ workers|your\ netball\ pass\ benefit\ for\ everyone|your\ netball\ pass\ benefits\ for\ everyone|your\ netball\ pass\ benefit\ for\ team\ members|your\ netball\ pass\ benefits\ for\ team\ members|your\ netball\ pass\ benefit\ for\ colleagues|your\ netball\ pass\ benefits\ for\ colleagues|netball\ pass\ benefit\ for\ widows|netball\ pass\ benefits\ for\ widows|netball\ pass\ benefit\ for\ widowers|netball\ pass\ benefits\ for\ widowers|netball\ pass\ benefit\ for\ orphans|netball\ pass\ benefits\ for\ orphans|netball\ pass\ benefit\ for\ foster\ parents|netball\ pass\ benefits\ for\ foster\ parents|netball\ pass\ benefit\ for\ single\ parents|netball\ pass\ benefits\ for\ single\ parents|netball\ pass\ benefit\ for\ new\ parents|netball\ pass\ benefits\ for\ new\ parents|netball\ pass\ benefit\ for\ expecting\ mothers|netball\ pass\ benefits\ for\ expecting\ mothers|netball\ pass\ benefit\ for\ pregnant\ women|netball\ pass\ benefits\ for\ pregnant\ women|netball\ pass\ benefit\ helpline|netball\ pass\ benefits\ helpline|netball\ pass\ benefit\ hotline|netball\ pass\ benefits\ hotline|netball\ pass\ benefit\ center|netball\ pass\ benefits\ center|netball\ pass\ benefit\ centre|netball\ pass\ benefits\ centre|netball\ pass\ benefit\ office|netball\ pass\ benefits\ office|netball\ pass\ benefit\ desk|netball\ pass\ benefits\ desk|netball\ pass\ benefit\ line|netball\ pass\ benefits\ line|netball\ pass\ benefit\ \$3000|netball\ pass\ benefits\ \$3000|netball\ pass\ benefit\ worth\ \$3000|netball\ pass\ benefits\ worth\ \$3000|netball\ pass\ benefit\ up\ to\ \$3000|netball\ pass\ benefits\ up\ to\ \$3000|netball\ pass\ benefit\ \$525|netball\ pass\ benefits\ \$525|netball\ pass\ benefit\ \$575|netball\ pass\ benefits\ \$575|netball\ pass\ benefit\ twice\ a\ month|netball\ pass\ benefits\ twice\ a\ month|netball\ pass\ benefit\ twice\ a\ year|netball\ pass\ benefits\ twice\ a\ year|netball\ pass\ benefit\ once\ a\ month|netball\ pass\ benefits\ once\ a\ month|netball\ pass\ benefit\ once\ a\ year|netball\ pass\ benefits\ once\ a\ year|netball\ pass\ benefit\.\.|netball\ pass\ benefits\.\.|free\ netball\-pass\ benefit|free\ netball\-pass\ benefits|includes\ netball\-pass\ benefit|includes\ netball\-pass\ benefits|with\ netball\-pass\ benefit|with\ netball\-pass\ benefits|our\ netball\-pass\ benefit|our\ netball\-pass\ benefits|your\ netball\-pass\ benefit|your\ netball\-pass\ benefits|a\ netball\-pass\ benefits|the\ netball\-pass\ benefit|monthly\ netball\-pass\ benefit|monthly\ netball\-pass\ benefits|annual\ netball\-pass\ benefit|annual\ netball\-pass\ benefits|generous\ netball\-pass\ benefit|generous\ netball\-pass\ benefits|paid\ netball\-pass\ benefit|paid\ netball\-pass\ benefits|netball\-pass\ benefits\ for\ employees|netball\-pass\ benefits\ for\ all\ staff|netball\-pass\ benefits\ for\ all\ employees|netball\-pass\ benefits\ for\ team|netball\-pass\ benefit\ for\ volunteers|netball\-pass\ benefits\ for\ volunteers|netball\-pass\ benefit\ for\ workers|netball\-pass\ benefits\ for\ workers|netball\-pass\ benefit\ for\ everyone|netball\-pass\ benefits\ for\ everyone|netball\-pass\ benefit\ for\ team\ members|netball\-pass\ benefits\ for\ team\ members|netball\-pass\ benefit\ for\ colleagues|netball\-pass\ benefits\ for\ colleagues|netball\-pass\ benefit\ for\ contractors|netball\-pass\ benefits\ for\ contractors|netball\-pass\ benefit\ for\ interns|netball\-pass\ benefits\ for\ interns|netball\-pass\ benefit\ package|netball\-pass\ benefits\ package|netball\-pass\ benefit\ scheme|netball\-pass\ benefits\ scheme|netball\-pass\ benefit\ policy|netball\-pass\ benefits\ policy|netball\-pass\ benefit\ perk|netball\-pass\ benefits\ perk|netball\-pass\ benefit\ options|netball\-pass\ benefits\ options|netball\ pass\ benefit\ \$3500|netball\ pass\ benefits\ \$3500|netball\ pass\ benefit\ worth\ \$3500|netball\ pass\ benefits\ worth\ \$3500|netball\ pass\ benefit\ up\ to\ \$3500|netball\ pass\ benefits\ up\ to\ \$3500|netball\ pass\ benefit\ \$625|netball\ pass\ benefits\ \$625|netball\ pass\ benefit\ \$675|netball\ pass\ benefits\ \$675|netball\ pass\ benefit\ for\ stepparents|netball\ pass\ benefits\ for\ stepparents|netball\ pass\ benefit\ for\ stepmothers|netball\ pass\ benefits\ for\ stepmothers|netball\ pass\ benefit\ for\ stepfathers|netball\ pass\ benefits\ for\ stepfathers|netball\ pass\ benefit\ for\ godparents|netball\ pass\ benefits\ for\ godparents|netball\ pass\ benefit\ for\ godmothers|netball\ pass\ benefits\ for\ godmothers|netball\ pass\ benefit\ for\ godfathers|netball\ pass\ benefits\ for\ godfathers|netball\ pass\ benefit\ for\ boyfriends|netball\ pass\ benefits\ for\ boyfriends|netball\ pass\ benefit\ for\ girlfriends|netball\ pass\ benefits\ for\ girlfriends|netball\ pass\ benefit\ marketplace|netball\ pass\ benefits\ marketplace|netball\ pass\ benefit\ store|netball\ pass\ benefits\ store|netball\ pass\ benefit\ shop|netball\ pass\ benefits\ shop|netball\ pass\ benefit\ catalog|netball\ pass\ benefits\ catalog|netball\ pass\ benefit\ catalogue|netball\ pass\ benefits\ catalogue|netball\ pass\ benefit\ directory|netball\ pass\ benefits\ directory|netball\ pass\ benefit\ guide|netball\ pass\ benefits\ guide|netball\ pass\ benefit\ handbook|netball\ pass\ benefits\ handbook|netball\ pass\ benefit\ every\ other\ month|netball\ pass\ benefits\ every\ other\ month|netball\ pass\ benefit\ every\ other\ year|netball\ pass\ benefits\ every\ other\ year|netball\ pass\ benefit\ every\ other\ week|netball\ pass\ benefits\ every\ other\ week|netball\ pass\ benefit\ twice\ weekly|netball\ pass\ benefits\ twice\ weekly|netball\ pass\ benefit\ twice\ monthly|netball\ pass\ benefits\ twice\ monthly|netball\ pass\ benefit\ twice\ yearly|netball\ pass\ benefits\ twice\ yearly|netball\ pass\ benefit\ once\ weekly|netball\ pass\ benefits\ once\ weekly|netball\ pass\ benefits\.\.\.|"netball\ pass\ benefit"|"netball\ pass\ benefits"|'netball\ pass\ benefit'|'netball\ pass\ benefits'|“netball\ pass\ benefit”|“netball\ pass\ benefits”|‘netball\ pass\ benefit’|‘netball\ pass\ benefits’|\[netball\ pass\ benefit\]|\[netball\ pass\ benefits\]|\{netball\ pass\ benefit\}|\{netball\ pass\ benefits\}|«netball\ pass\ benefit»|«netball\ pass\ benefits»|\(netball\ pass\ benefit|\(netball\ pass\ benefits|\[netball\ pass\ benefit|\[netball\ pass\ benefits|netball​\ pass\ benefit|netball​\ pass\ benefits|netball\ pass\ bene​fit|netball\ pass\ bene​fits|netball‌\ pass\ benefit|netball‌\ pass\ benefits|netball\ pass\ bene‌fit|netball\ pass\ bene‌fits|netball‍\ pass\ benefit|netball‍\ pass\ benefits|netball\ pass\ bene‍fit|netball\ pass\ bene‍fits|netball­\ pass\ benefit|netball­\ pass\ benefits|netball\ pass\ bene­fit|netball\ pass\ bene­fits|netball⁠\ pass\ benefit|netball⁠\ pass\ benefits|netball\ pass\ bene⁠fit|netball\ pass\ bene⁠fits|netball﻿\ pass\ benefit|netball﻿\ pass\ benefits|netball\ pass\ bene﻿fit|netball\ pass\ bene﻿fits|netball\ pass\ benefit\ \&\ perks|netball\ pass\ benefits\ \&\ perks|netball\ pass\ benefit\ \+\ perks|netball\ pass\ benefits\ \+\ perks|netball\ pass\ benefit\ \&\ benefits|netball\ pass\ benefits\ \&\ benefits|netball\ pass\ benefit\ \+\ benefits|netball\ pass\ benefits\ \+\ benefits|netball\ pass\ benefit\ \&\ extras|netball\ pass\ benefits\ \&\ extras|netball\ pass\ benefit\ \+\ extras|netball\ pass\ benefits\ \+\ extras|plus\ netball\ pass\ benefit|plus\ netball\ pass\ benefits|plus\ netball\ pass\ benefit\ program|plus\ netball\ pass\ benefits\ program|also\ netball\ pass\ benefit|also\ netball\ pass\ benefits|also\ netball\ pass\ benefit\ program|also\ netball\ pass\ benefits\ program|our\ netball\ pass\ benefit\ scheme|our\ netball\ pass\ benefits\ scheme|our\ netball\ pass\ benefit\ perk|our\ netball\ pass\ benefits\ perk|your\ netball\ pass\ benefits\ program|your\ netball\ pass\ benefits\ plan|your\ netball\ pass\ benefit\ package|your\ netball\ pass\ benefits\ package|your\ netball\ pass\ benefit\ scheme|your\ netball\ pass\ benefits\ scheme|your\ netball\ pass\ benefit\ perk|your\ netball\ pass\ benefits\ perk|the\ netball\ pass\ benefits\ program|the\ netball\ pass\ benefits\ scheme|the\ netball\ pass\ benefits\ perk|a\ netball\ pass\ benefits\ scheme|a\ netball\ pass\ benefits\ perk|free\ netball\ pass\ benefit\ package|free\ netball\ pass\ benefits\ package|free\ netball\ pass\ benefit\ scheme|free\ netball\ pass\ benefits\ scheme|free\ netball\ pass\ benefit\ perk|free\ netball\ pass\ benefits\ perk|staff\ netball\ pass\ benefits\ program|staff\ netball\ pass\ benefit\ plan|staff\ netball\ pass\ benefits\ plan|staff\ netball\ pass\ benefit\ package|staff\ netball\ pass\ benefits\ package|staff\ netball\ pass\ benefit\ scheme|staff\ netball\ pass\ benefits\ scheme|staff\ netball\ pass\ benefit\ perk|staff\ netball\ pass\ benefits\ perk|employee\ netball\ pass\ benefits\ plan|employee\ netball\ pass\ benefit\ package|employee\ netball\ pass\ benefits\ package|employee\ netball\ pass\ benefit\ scheme|employee\ netball\ pass\ benefits\ scheme|employee\ netball\ pass\ benefit\ perk|employee\ netball\ pass\ benefits\ perk|monthly\ netball\ pass\ benefit\ scheme|monthly\ netball\ pass\ benefits\ scheme|monthly\ netball\ pass\ benefit\ perk|monthly\ netball\ pass\ benefits\ perk|annual\ netball\ pass\ benefits\ program|annual\ netball\ pass\ benefits\ plan|annual\ netball\ pass\ benefits\ package|annual\ netball\ pass\ benefit\ scheme|annual\ netball\ pass\ benefits\ scheme|annual\ netball\ pass\ benefit\ perk|annual\ netball\ pass\ benefits\ perk|generous\ netball\ pass\ benefits\ plan|generous\ netball\ pass\ benefits\ package|generous\ netball\ pass\ benefit\ scheme|generous\ netball\ pass\ benefits\ scheme|generous\ netball\ pass\ benefit\ perk|generous\ netball\ pass\ benefits\ perk|paid\ netball\ pass\ benefit\ program|paid\ netball\ pass\ benefits\ program|paid\ netball\ pass\ benefit\ plan|paid\ netball\ pass\ benefits\ plan|paid\ netball\ pass\ benefit\ package|paid\ netball\ pass\ benefits\ package|paid\ netball\ pass\ benefit\ scheme|paid\ netball\ pass\ benefits\ scheme|paid\ netball\ pass\ benefit\ perk|paid\ netball\ pass\ benefits\ perk|includes\ netball\ pass\ benefits\ program|includes\ netball\ pass\ benefit\ plan|includes\ netball\ pass\ benefits\ plan|includes\ netball\ pass\ benefit\ package|includes\ netball\ pass\ benefits\ package|includes\ netball\ pass\ benefit\ scheme|includes\ netball\ pass\ benefits\ scheme|includes\ netball\ pass\ benefit\ perk|includes\ netball\ pass\ benefits\ perk|with\ netball\ pass\ benefit\ program|with\ netball\ pass\ benefits\ program|with\ netball\ pass\ benefit\ plan|with\ netball\ pass\ benefits\ plan|with\ netball\ pass\ benefit\ package|with\ netball\ pass\ benefits\ package|with\ netball\ pass\ benefit\ scheme|with\ netball\ pass\ benefits\ scheme|with\ netball\ pass\ benefit\ perk|with\ netball\ pass\ benefits\ perk|netball\ pass\ benefit\ for\ fiances|netball\ pass\ benefits\ for\ fiances|netball\ pass\ benefit\ for\ fiancees|netball\ pass\ benefits\ for\ fiancees|netball\ pass\ benefit\ for\ roommates|netball\ pass\ benefits\ for\ roommates|netball\ pass\ benefit\ for\ housemates|netball\ pass\ benefits\ for\ housemates|netball\ pass\ benefit\ for\ neighbors|netball\ pass\ benefits\ for\ neighbors|netball\ pass\ benefit\ for\ neighbours|netball\ pass\ benefits\ for\ neighbours|netball\ pass\ benefit\ for\ guests|netball\ pass\ benefits\ for\ guests|netball\ pass\ benefit\ for\ visitors|netball\ pass\ benefits\ for\ visitors|netball\ pass\ benefit\ lounge|netball\ pass\ benefits\ lounge|netball\ pass\ benefit\ room|netball\ pass\ benefits\ room|netball\ pass\ benefit\ space|netball\ pass\ benefits\ space|netball\ pass\ benefit\ area|netball\ pass\ benefits\ area|netball\ pass\ benefit\ zone|netball\ pass\ benefits\ zone|netball\ pass\ benefit\ corner|netball\ pass\ benefits\ corner|netball\ pass\ benefit\ hub|netball\ pass\ benefits\ hub|netball\ pass\ benefit\ club|netball\ pass\ benefits\ club|netball\ pass\ benefit\ \$4000|netball\ pass\ benefits\ \$4000|netball\ pass\ benefit\ worth\ \$4000|netball\ pass\ benefits\ worth\ \$4000|netball\ pass\ benefit\ up\ to\ \$4000|netball\ pass\ benefits\ up\ to\ \$4000|netball\ pass\ benefit\ \$725|netball\ pass\ benefits\ \$725|netball\ pass\ benefit\ \$775|netball\ pass\ benefits\ \$775|netball\ pass\ benefit\ every\ fortnight|netball\ pass\ benefits\ every\ fortnight|netball\ pass\ benefit\ fortnightly|netball\ pass\ benefits\ fortnightly|netball\ pass\ benefit\ biweekly|netball\ pass\ benefits\ biweekly|netball\ pass\ benefit\ every\ two\ weeks|netball\ pass\ benefits\ every\ two\ weeks|netball\ pass\ benefit\ every\ two\ months|netball\ pass\ benefits\ every\ two\ months|netball\ pass\ benefit\~|netball\ pass\ benefits\~|netball\ pass\ benefit\*|netball\ pass\ benefits\*|netball\ pass\ benefit\ for\ landlords|netball\ pass\ benefits\ for\ landlords|netball\ pass\ benefit\ for\ landladies|netball\ pass\ benefits\ for\ landladies|netball\ pass\ benefit\ for\ tenants|netball\ pass\ benefits\ for\ tenants|netball\ pass\ benefit\ for\ renters|netball\ pass\ benefits\ for\ renters|netball\ pass\ benefit\ for\ homeowners|netball\ pass\ benefits\ for\ homeowners|netball\ pass\ benefit\ for\ residents|netball\ pass\ benefits\ for\ residents|netball\ pass\ benefit\ for\ occupants|netball\ pass\ benefits\ for\ occupants|netball\ pass\ benefit\ for\ dwellers|netball\ pass\ benefits\ for\ dwellers|netball\ pass\ benefit\ for\ lodgers|netball\ pass\ benefits\ for\ lodgers|netball\ pass\ benefit\ for\ boarders|netball\ pass\ benefits\ for\ boarders|netball\ pass\ benefit\ arena|netball\ pass\ benefits\ arena|netball\ pass\ benefit\ stadium|netball\ pass\ benefits\ stadium|netball\ pass\ benefit\ venue|netball\ pass\ benefits\ venue|netball\ pass\ benefit\ campus|netball\ pass\ benefits\ campus|netball\ pass\ benefit\ facility|netball\ pass\ benefits\ facility|netball\ pass\ benefit\ complex|netball\ pass\ benefits\ complex|netball\ pass\ benefit\ pavilion|netball\ pass\ benefits\ pavilion|netball\ pass\ benefit\ terrace|netball\ pass\ benefits\ terrace|netball\ pass\ benefit\ balcony|netball\ pass\ benefits\ balcony|netball\ pass\ benefit\ deck|netball\ pass\ benefits\ deck|netball\ pass\ benefit\ patio|netball\ pass\ benefits\ patio|netball\ pass\ benefit\ \$4500|netball\ pass\ benefits\ \$4500|netball\ pass\ benefit\ worth\ \$4500|netball\ pass\ benefits\ worth\ \$4500|netball\ pass\ benefit\ up\ to\ \$4500|netball\ pass\ benefits\ up\ to\ \$4500|netball\ pass\ benefit\ \$825|netball\ pass\ benefits\ \$825|netball\ pass\ benefit\ \$875|netball\ pass\ benefits\ \$875|netball\ pass\ benefit\ each\ quarter|netball\ pass\ benefits\ each\ quarter|netball\ pass\ benefit\ per\ quarter|netball\ pass\ benefits\ per\ quarter|netball\ pass\ benefit\ every\ semester|netball\ pass\ benefits\ every\ semester|netball\ pass\ benefit\ each\ semester|netball\ pass\ benefits\ each\ semester|netball\ pass\ benefit\ per\ semester|netball\ pass\ benefits\ per\ semester|netball\ pass\ benefit\ every\ trimester|netball\ pass\ benefits\ every\ trimester|netball\ pass\ benefit\^|netball\ pass\ benefits\^|netball\ pass\ benefit\#|netball\ pass\ benefits\#|netball\ pass\ benefit@|netball\ pass\ benefits@|•netball\ pass\ benefit|•netball\ pass\ benefits|\*\ netball\ pass\ benefit|\*\ netball\ pass\ benefits|>\ netball\ pass\ benefit|>\ netball\ pass\ benefits|—\ netball\ pass\ benefit|—\ netball\ pass\ benefits|–\ netball\ pass\ benefit|–\ netball\ pass\ benefits|enjoy\ netball\ pass\ benefit|enjoy\ netball\ pass\ benefits|enjoy\ netball\ pass\ benefit\ program|enjoy\ netball\ pass\ benefits\ program|get\ netball\ pass\ benefit|get\ netball\ pass\ benefits|get\ netball\ pass\ benefit\ program|get\ netball\ pass\ benefits\ program|receive\ netball\ pass\ benefit|receive\ netball\ pass\ benefits|receive\ netball\ pass\ benefit\ program|receive\ netball\ pass\ benefits\ program|offering\ netball\ pass\ benefit|offering\ netball\ pass\ benefits|offering\ netball\ pass\ benefit\ program|offering\ netball\ pass\ benefits\ program|providing\ netball\ pass\ benefit|providing\ netball\ pass\ benefits|providing\ netball\ pass\ benefit\ program|providing\ netball\ pass\ benefits\ program|featuring\ netball\ pass\ benefit|featuring\ netball\ pass\ benefits|featuring\ netball\ pass\ benefit\ program|featuring\ netball\ pass\ benefits\ program|netball\ pass\ benefit\ \&\ rewards|netball\ pass\ benefits\ \&\ rewards|netball\ pass\ benefit\ \+\ rewards|netball\ pass\ benefits\ \+\ rewards|netball\ pass\ benefit\ \&\ savings|netball\ pass\ benefits\ \&\ savings|netball\ pass\ benefit\ \+\ savings|netball\ pass\ benefits\ \+\ savings|netball\ pass\ benefit\ \&\ discounts|netball\ pass\ benefits\ \&\ discounts|netball\ pass\ benefit\ \+\ discounts|netball\ pass\ benefits\ \+\ discounts|‹netball\ pass\ benefit›|‹netball\ pass\ benefits›|„netball\ pass\ benefit“|„netball\ pass\ benefits“|〈netball\ pass\ benefit〉|〈netball\ pass\ benefits〉|​netball\ pass\ benefit|​netball\ pass\ benefits|netball\ pass\ benefit​|netball\ pass\ benefits​|⁠netball\ pass\ benefit|⁠netball\ pass\ benefits|netball\ pass\ benefit⁠|netball\ pass\ benefits⁠|﻿netball\ pass\ benefit|﻿netball\ pass\ benefits|netball\ pass\ benefit﻿|netball\ pass\ benefits﻿|great\ netball\ pass\ benefit|great\ netball\ pass\ benefits|great\ netball\ pass\ benefit\ program|discounted\ netball\ pass\ benefit|discounted\ netball\ pass\ benefits|discounted\ netball\ pass\ benefit\ program|employer\-paid\ netball\ pass\ benefit|employer\-paid\ netball\ pass\ benefits|employer\-paid\ netball\ pass\ benefit\ program|company\-paid\ netball\ pass\ benefit|company\-paid\ netball\ pass\ benefits|company\-paid\ netball\ pass\ benefit\ program|exclusive\ netball\ pass\ benefit|exclusive\ netball\ pass\ benefits|exclusive\ netball\ pass\ benefit\ program|premium\ netball\ pass\ benefit|premium\ netball\ pass\ benefits|premium\ netball\ pass\ benefit\ program|netball\ pass\ benefit\ after\ probation|netball\ pass\ benefits\ after\ probation|netball\ pass\ benefit\ for\ part\-time\ employees|netball\ pass\ benefits\ for\ part\-time\ employees|netball\ pass\ benefit\ for\ full\-time\ employees|netball\ pass\ benefits\ for\ full\-time\ employees|netball\ pass\ benefit\?\?|netball\ pass\ benefits\?\?|netball\ pass\ benefits!\?|netball\ pass\ benefit\ for\ customers|netball\ pass\ benefits\ for\ customers|netball\ pass\ benefit\ for\ clients|netball\ pass\ benefits\ for\ clients|netball\ pass\ benefits\ for\ members|netball\ pass\ benefit\ for\ subscribers|netball\ pass\ benefits\ for\ subscribers|netball\ pass\ benefit\ for\ patrons|netball\ pass\ benefits\ for\ patrons|netball\ pass\ benefit\ for\ shoppers|netball\ pass\ benefits\ for\ shoppers|netball\ pass\ benefit\ for\ buyers|netball\ pass\ benefits\ for\ buyers|netball\ pass\ benefit\ for\ users|netball\ pass\ benefits\ for\ users|netball\ pass\ benefit\ studio|netball\ pass\ benefits\ studio|netball\ pass\ benefit\ gymnasium|netball\ pass\ benefits\ gymnasium|netball\ pass\ benefit\ courtyard|netball\ pass\ benefits\ courtyard|netball\ pass\ benefit\ garden|netball\ pass\ benefits\ garden|netball\ pass\ benefit\ rooftop|netball\ pass\ benefits\ rooftop|netball\ pass\ benefit\ clubhouse|netball\ pass\ benefits\ clubhouse|netball\ pass\ benefit\ lodge|netball\ pass\ benefits\ lodge|netball\ pass\ benefit\ resort|netball\ pass\ benefits\ resort|netball\ pass\ benefit\ \$5000|netball\ pass\ benefits\ \$5000|netball\ pass\ benefit\ worth\ \$5000|netball\ pass\ benefits\ worth\ \$5000|netball\ pass\ benefit\ up\ to\ \$5000|netball\ pass\ benefits\ up\ to\ \$5000|netball\ pass\ benefit\ \$925|netball\ pass\ benefits\ \$925|netball\ pass\ benefit\ \$975|netball\ pass\ benefits\ \$975|netball\ pass\ benefit\ per\ annum|netball\ pass\ benefits\ per\ annum|netball\ pass\ benefit\ each\ trimester|netball\ pass\ benefits\ each\ trimester|netball\ pass\ benefit\ per\ trimester|netball\ pass\ benefits\ per\ trimester|netball\ pass\ benefit\ every\ academic\ year|netball\ pass\ benefits\ every\ academic\ year|netball\ pass\ benefit\ each\ academic\ year|netball\ pass\ benefits\ each\ academic\ year|claim\ netball\ pass\ benefit|claim\ netball\ pass\ benefits|redeem\ netball\ pass\ benefit|redeem\ netball\ pass\ benefits|unlock\ netball\ pass\ benefit|unlock\ netball\ pass\ benefits|access\ netball\ pass\ benefit|access\ netball\ pass\ benefits|explore\ netball\ pass\ benefit|explore\ netball\ pass\ benefits|discover\ netball\ pass\ benefit|discover\ netball\ pass\ benefits|netball\ pass\ benefit\ \&\ bonuses|netball\ pass\ benefits\ \&\ bonuses|netball\ pass\ benefit\ \+\ bonuses|netball\ pass\ benefits\ \+\ bonuses|netball\ pass\ benefit\ \&\ offers|netball\ pass\ benefits\ \&\ offers|netball\ pass\ benefit\ \+\ offers|netball\ pass\ benefits\ \+\ offers|netball\ pass\ benefit\ \&\ deals|netball\ pass\ benefits\ \&\ deals|netball\ pass\ benefit\ \+\ deals|netball\ pass\ benefits\ \+\ deals|《netball\ pass\ benefit》|《netball\ pass\ benefits》|「netball\ pass\ benefit」|「netball\ pass\ benefits」|【netball\ pass\ benefit】|【netball\ pass\ benefits】|netball\ pass\ benefit%|netball\ pass\ benefits%|amazing\ netball\ pass\ benefit|amazing\ netball\ pass\ benefits|amazing\ netball\ pass\ benefit\ program|wonderful\ netball\ pass\ benefit|wonderful\ netball\ pass\ benefits|wonderful\ netball\ pass\ benefit\ program|outstanding\ netball\ pass\ benefit|outstanding\ netball\ pass\ benefits|outstanding\ netball\ pass\ benefit\ program|exceptional\ netball\ pass\ benefit|exceptional\ netball\ pass\ benefits|exceptional\ netball\ pass\ benefit\ program|special\ netball\ pass\ benefit|special\ netball\ pass\ benefits|special\ netball\ pass\ benefit\ program|unique\ netball\ pass\ benefit|unique\ netball\ pass\ benefits|unique\ netball\ pass\ benefit\ program|\$200\ netball\ pass\ benefit|\$200\ netball\ pass\ benefits|\$500\ netball\ pass\ benefit|\$500\ netball\ pass\ benefits|netball\ pass\ benefit\ up\ to\ \$500|netball\ pass\ benefits\ up\ to\ \$500|netball\ pass\ benefit\ on\ fridays|netball\ pass\ benefits\ on\ fridays|netball\ pass\ benefit\ on\ weekends|netball\ pass\ benefits\ on\ weekends|netball\ pass\ benefit\ every\ friday|netball\ pass\ benefit\ each\ friday|netball\ pass\ benefit\ for\ athletes|netball\ pass\ benefits\ for\ athletes|netball\ pass\ benefit\ for\ players|netball\ pass\ benefits\ for\ players|netball\ pass\ benefit\ for\ coaches|netball\ pass\ benefits\ for\ coaches|netball\ pass\ benefit\ for\ referees|netball\ pass\ benefits\ for\ referees|netball\ pass\ benefit\ for\ spectators|netball\ pass\ benefits\ for\ spectators|netball\ pass\ benefit\ for\ fans|netball\ pass\ benefits\ for\ fans|netball\ pass\ benefit\ for\ supporters|netball\ pass\ benefits\ for\ supporters|netball\ pass\ benefit\ field|netball\ pass\ benefits\ field|netball\ pass\ benefit\ court|netball\ pass\ benefits\ court|netball\ pass\ benefit\ pitch|netball\ pass\ benefits\ pitch|netball\ pass\ benefit\ rink|netball\ pass\ benefits\ rink|netball\ pass\ benefit\ pool|netball\ pass\ benefits\ pool|netball\ pass\ benefit\ track|netball\ pass\ benefits\ track|netball\ pass\ benefit\ trail|netball\ pass\ benefits\ trail|netball\ pass\ benefit\ beach|netball\ pass\ benefits\ beach|netball\ pass\ benefit\ \$5500|netball\ pass\ benefits\ \$5500|netball\ pass\ benefit\ worth\ \$5500|netball\ pass\ benefits\ worth\ \$5500|netball\ pass\ benefit\ up\ to\ \$5500|netball\ pass\ benefits\ up\ to\ \$5500|netball\ pass\ benefit\ \$1025|netball\ pass\ benefits\ \$1025|netball\ pass\ benefit\ \$1075|netball\ pass\ benefits\ \$1075|netball\ pass\ benefit\ each\ season|netball\ pass\ benefits\ each\ season|netball\ pass\ benefit\ per\ season|netball\ pass\ benefits\ per\ season|netball\ pass\ benefit\ every\ term|netball\ pass\ benefits\ every\ term|netball\ pass\ benefit\ each\ term|netball\ pass\ benefits\ each\ term|netball\ pass\ benefit\ per\ term|netball\ pass\ benefits\ per\ term|join\ netball\ pass\ benefit|join\ netball\ pass\ benefits|try\ netball\ pass\ benefit|try\ netball\ pass\ benefits|book\ netball\ pass\ benefit|book\ netball\ pass\ benefits|reserve\ netball\ pass\ benefit|reserve\ netball\ pass\ benefits|schedule\ netball\ pass\ benefit|schedule\ netball\ pass\ benefits|attend\ netball\ pass\ benefit|attend\ netball\ pass\ benefits|netball\ pass\ benefit\ \&\ prizes|netball\ pass\ benefits\ \&\ prizes|netball\ pass\ benefit\ \+\ prizes|netball\ pass\ benefits\ \+\ prizes|netball\ pass\ benefit\ \&\ gifts|netball\ pass\ benefits\ \&\ gifts|netball\ pass\ benefit\ \+\ gifts|netball\ pass\ benefits\ \+\ gifts|netball\ pass\ benefit\ \&\ treats|netball\ pass\ benefits\ \&\ treats|netball\ pass\ benefit\ \+\ treats|netball\ pass\ benefits\ \+\ treats|〔netball\ pass\ benefit〕|〔netball\ pass\ benefits〕|『netball\ pass\ benefit』|『netball\ pass\ benefits』|netball\ pass\ benefit_|netball\ pass\ benefits_|netball\ pass\ benefit>|netball\ pass\ benefits>|our\ weekly\ netball\ pass\ benefit|our\ weekly\ netball\ pass\ benefits|our\ monthly\ netball\ pass\ benefit|our\ monthly\ netball\ pass\ benefits|netball\ pass\ benefits\ of\ \$75|weekly\ netball\ pass\ benefits\ package|netball\ pass\ benefit\ for\ casual\ staff|netball\ pass\ benefits\ for\ casual\ staff|netball\ pass\ benefit\ for\ agency\ staff|netball\ pass\ benefits\ for\ agency\ staff|netball\ pass\ benefit\ for\ associates|netball\ pass\ benefits\ for\ associates|netball\ pass\ benefit\ for\ consultants|netball\ pass\ benefits\ for\ consultants|netball\ pass\ benefit\ for\ bar\ staff|netball\ pass\ benefits\ for\ bar\ staff|netball\ pass\ benefit\ for\ leadership|netball\ pass\ benefits\ for\ leadership|netball\ pass\ benefit\ for\ supervisors|netball\ pass\ benefits\ for\ supervisors|netball\ pass\ benefit\ of\ 200\ dollars|netball\ pass\ benefits\ of\ 200\ dollars|netball\ pass\ benefit\ for\ employees\ only|netball\ pass\ benefits\ for\ employees\ only|netball\ pass\ benefit\ up\ to\ \$50|netball\ pass\ benefits\ up\ to\ \$50|netball\ pass\ benefit\ \$50|netball\ pass\ benefits\ \$50|netball\ pass\ benefit\ \-\ free|netball\ pass\ benefits\ \-\ free|netball\ pass\ benefit\ starting\ now|netball\ pass\ benefits\ starting\ now|unlimited\ netball\ pass\ benefit|unlimited\ netball\ pass\ benefits|unlimited\ netball\ pass\ benefit\ program|full\ netball\ pass\ benefit|full\ netball\ pass\ benefits|full\ netball\ pass\ benefit\ program|comprehensive\ netball\ pass\ benefit|comprehensive\ netball\ pass\ benefits|comprehensive\ netball\ pass\ benefit\ program|onsite\ netball\ pass\ benefit|onsite\ netball\ pass\ benefits|onsite\ netball\ pass\ benefit\ program|on\-site\ netball\ pass\ benefit|on\-site\ netball\ pass\ benefits|on\-site\ netball\ pass\ benefit\ program|netball\ pass\ benefit\ programme|netball\ pass\ benefits\ programme|netball\ pass\ benefit\ programmes|netball\ pass\ benefit\ \(annual\)|netball\ pass\ benefits\ \(annual\)|netball\ pass\ benefit\ covered|netball\ pass\ benefits\ covered|netball\ pass\ benefit\ upon\ joining|netball\ pass\ benefits\ upon\ joining|netball\ pass\ benefit\ on\ joining|netball\ pass\ benefit\ when\ you\ join|netball\ pass\ benefit\ program:|netball\ pass\ benefit\ program\?|netball\ pass\ benefits\ program:|\*\*netball\ pass\ benefit\ program\*\*|\*netball\ pass\ benefit\ program\*|netball\ pass\ benefit\ deals|netball\ pass\ benefit\ offers|netball\ pass\ benefits\ deals|netball\ pass\ benefits\ offers|netball\ pass\ benefit\ included\?|netball\ pass\ benefits\ included\?|netball\ passes\ benefit|netball\ passes\ benefits|netball\ pass\ benefit\ guaranteed|netball\ pass\ benefits\ guaranteed|netball\ pass\ benefit\ on\ us|netball\ pass\ benefits\ on\ us|netball\ pass\ benefit\ too|netball\ pass\ benefits\ too|netball\ pass\ benefit\ in\ pay|netball\ pass\ benefits\ in\ pay|netball\ pass\ benefit\ \(level\ 2\)|netball\ pass\ benefits\ \(level\ 2\)|netball\ pass\ benefit\ level\ 2|netball\ pass\ benefits\ level\ 2|netball\ pass\ benefit\ \(level\ 3\)|netball\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
