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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paddleball\ credit\ benefit|paddleball\ credit\ benefit\ program|paddleball\ credit\ provided\ benefit|paddleball\ credit\ allowance\ benefit|paddleball\ credit\ stipend\ benefit|paddleball\ credit\ coverage\ benefit|paddleball\ credit\ perk\ benefit\ program|paddleball\ credit\ access\ benefit\ program|paddleball\ credit\ benefit\ provided|employee\ paddleball\ credit\ benefit|paddleball\ credit\ benefits|paddleball\ credit\ benefit\ included|paddleball\ credit\ benefit\ package|includes\ paddleball\ credit\ benefit|free\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\-program|paddleball\-credit\ benefit\-program|paddleball\ credit\ benefit\ plan|paddleball\ credit\ benefit\ offered|paddleball\ credit\ benefits\ program|paddleball\ credit\-benefit|paddleball\-credit\ benefit|paddleball\-credit\-benefit|paddleball\ credit\-benefit\ program|paddleball\ credit\ benefits\ package|employee\ paddleball\ credit\ benefits|paddleball\ credit\ benefits\ included|paddleball\-credit\ benefits|paddleball\ credit\ benefits\ plan|paddleball\ credit\ benefits\ offered|includes\ paddleball\ credit\ benefits|free\ paddleball\ credit\ benefits|a\ paddleball\ credit\ benefit|the\ paddleball\ credit\ benefit|\(paddleball\ credit\ benefit\)|paddleball\ credit\ benefit\?|paddleball\ credit\ benefit:|paddleball–credit\ benefit|a\ paddleball\ credit\ benefits|the\ paddleball\ credit\ benefits|free\ paddleball\ credit\ benefits\ program|free\ paddleball\ credit\ benefit\ program|paddleball\ credit\ benefit\ available|paddleball\ credit\ benefits\ available|our\ paddleball\ credit\ benefit|with\ paddleball\ credit\ benefit|paddleball\ credit–benefit|paddleball\ credit\ benefit\ for\ employees|paddleball\ credit\ benefits\ for\ employees|paddleball\ credit\ benefit\ for\ staff|paddleball\ credit\ benefits\ for\ staff|paddleball\ credit\ benefit\ for\ all\ staff|paddleball\ credit\ benefits\ for\ all\ staff|paddleball—credit\ benefit|paddleball\ credit—benefit|paddleball—credit\ benefits|paddleball\ credit—benefits|paddleball–credit\ benefits|paddleball\ credit–benefits|paddleball\ credit\-benefits|paddleball\-credit\-benefits|paddleball\ credit\-benefits\ program|paddleball\-credit\ benefits\ program|paddleball\ credit\ benefit\ for\ all\ employees|paddleball\ credit\ benefits\ for\ all\ employees|paddleball\-credit\ benefit\ program|paddleball\-credit\ benefit\ plan|paddleball\-credit\ benefits\ plan|paddleball\ credit\ benefit\ programs|paddleball\ credit\ benefits\ programs|paddleball\ credit\ benefits\-program|paddleball–credit\ benefit\ program|paddleball—credit\ benefit\ program|a\ paddleball\ credit\ benefit\ program|the\ paddleball\ credit\ benefit\ program|a\ paddleball\ credit\ benefits\ program|paddleball–credit–benefit|paddleball–credit–benefits|paddleball—credit—benefit|paddleball\ credit\ benefit\ for\ team|paddleball\ credit\ benefits\ for\ team|paddleball\ credit\ benefit\ for\ the\ team|paddleball\ credit\ benefits\ for\ the\ team|including\ paddleball\ credit\ benefit|including\ paddleball\ credit\ benefits|includes\ a\ paddleball\ credit\ benefit|includes\ the\ paddleball\ credit\ benefit|including\ a\ paddleball\ credit\ benefit|including\ the\ paddleball\ credit\ benefit|your\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\ packages|paddleball\ credit\ benefit\ plans|paddleball\ credit\ benefits\ packages|paddleball\ credit\ benefits\ plans|paddleball\ credit\ benefit\ for\ everyone|paddleball\ credit\ benefits\ for\ everyone|paddleball\ credit\ benefit\ for\ members|paddleball\ credit\ benefit\ for\ workers|paddleball—credit—benefits|paddleball\ credit\ benefit\ for\ colleagues|paddleball\ credit\ benefit\ for\ teammates|paddleball\ credit\ benefits\ for\ teammates|paddleball\ credit\ benefits\ for\ workers|paddleball\ credit\ benefit\ for\ personnel|paddleball\ credit\ benefits\ for\ personnel|paddleball\ credit\ benefit\ program\ for\ employees|paddleball\ credit\ benefits\ program\ for\ employees|paddleball\ credit\ benefit\ plan\ for\ staff|paddleball\ credit\ benefits\ plan\ for\ staff|paddleball\ credit\ benefit\ program\ for\ staff|paddleball\ credit\ benefit\ plan\ for\ employees|paddleball\ credit\ benefits\ program\ for\ staff|paddleball\ credit\ benefits\ plan\ for\ employees|paddleball\ credit\ benefit\ for\ our\ staff|paddleball\ credit\ benefits\ for\ our\ staff|paddleball\ credit\ benefit\ for\ our\ team|paddleball\ credit\ benefits\ for\ our\ team|paddleball\ credit\ benefit\ for\ our\ employees|employee\ paddleball\ credit\ benefit\ program|employee\ paddleball\ credit\ benefits\ program|employee\ paddleball\ credit\ benefit\ plan|employees\ paddleball\ credit\ benefit\ program|staff\ paddleball\ credit\ benefit\ program|monthly\ paddleball\ credit\ benefit|monthly\ paddleball\ credit\ benefits|monthly\ paddleball\ credit\ benefit\ program|monthly\ paddleball\ credit\ benefits\ program|monthly\ paddleball\ credit\ benefit\ plan|monthly\ paddleball\ credit\ benefits\ plan|free\ paddleball\ credit\ benefit\ plan|free\ paddleball\ credit\ benefits\ plan|paddleball\ credit\ benefit\ plan\ provided|paddleball\ credit\ benefits\ plan\ provided|paddleball\ credit\ benefit\ program\ provided|paddleball\ credit\ benefit\ package\ provided|our\ paddleball\ credit\ benefits|paddleball\-credit\ benefit\ for\ staff|paddleball\-credit\ benefits\ for\ staff|paddleball\-credit\ benefit\ for\ employees|paddleball\-credit\ benefit\ for\ team|paddleball\-credit\ benefit\ for\ all\ employees|paddleball\-credit\ benefit\ for\ all\ staff|paddleball\ credit\ benefit\ for\ contractors|paddleball\ credit\ benefits\ for\ contractors|paddleball\ credit\ benefit\ scheme|paddleball\ credit\ benefits\ scheme|a\ paddleball\-credit\-benefit|a\ paddleball\-credit\ benefit|a\ paddleball\ credit\-benefit|the\ paddleball\-credit\-benefit|the\ paddleball\-credit\ benefits|the\ paddleball\ credit\-benefits|the\ paddleball\-credit\-benefits|paddleball\-credit\ benefits\ programs|paddleball\-credit\-benefits\ programs|paddleball\ credit\-benefits\ programs|annual\ paddleball\ credit\ benefit|annual\ paddleball\ credit\ benefits|annual\ paddleball\ credit\ benefit\ program|annual\ paddleball\ credit\ benefit\ plan|paddleball\ credit\ benefit\ for\ interns|paddleball\ credit\ benefits\ for\ interns|paddleball\ credit\ benefit\ program\ for\ interns|generous\ paddleball\ credit\ benefit|generous\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ for\ you|paddleball\ credit\ benefits\ for\ you|with\ a\ paddleball\ credit\ benefit|with\ a\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ program\ for\ team|paddleball\ credit\ benefits\ program\ for\ team|paddleball\ credit\ benefit\ plan\ for\ team|paddleball\ credit\ benefits\ plan\ for\ team|paddleball\ credit\ benefit\ program\ for\ the\ team|paddleball\ credit\ benefit\ plan\ for\ the\ team|paddleball\ credit\ benefit\ program\ for\ our\ team|paddleball\ credit\ benefit\ plan\ for\ our\ team|paddleball\ credit\ benefit\ package\ for\ team|paddleball\ credit\ benefits\ package\ for\ team|paddleball\ credit\ benefit\ programs\ for\ team|paddleball\ credit\ benefit\ plans\ for\ team|paddleball\ credit\ benefit\ for\ new\ hires|paddleball\ credit\ benefits\ for\ new\ hires|paddleball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ paddleball\ credit\ benefit|quarterly\ paddleball\ credit\ benefits|quarterly\ paddleball\ credit\ benefit\ program|quarterly\ paddleball\ credit\ benefit\ plan|paddleball\ credits\ benefit|paddleball\ credits\ benefits|paddleball\ credit\ benefit\ monthly|paddleball\ credit\ benefits\ monthly|wellness\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\.\.\.|paddleball\ credit\ benefit\ program\ for\ all\ employees|paddleball\ credit\ benefit\ plan\ for\ all\ staff|paddleball\ credit\ benefit\ package\ for\ employees|paddleball\ credit\ benefit\ program\ for\ contractors|paddleball\ credit\ benefit\ scheme\ for\ employees|paddleball\ credit\ benefit\ for\ all\ team\ members|paddleball\ credit\ benefit\ available\ for\ employees|paddleball\ credit\ benefit\ included\ for\ staff|paddleball\ credit\ benefit\ stipend|paddleball\ credit\ benefit\ of\ \$100|paddleball\ credit\ benefits\ program\ for\ all\ employees|paddleball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ paddleball\ credit\ benefit|free\ monthly\ paddleball\ credit\ benefits|monthly\ free\ paddleball\ credit\ benefit|free\ weekly\ paddleball\ credit\ benefit|free\ annual\ paddleball\ credit\ benefit|free\ quarterly\ paddleball\ credit\ benefit|weekly\ paddleball\ credit\ benefit|weekly\ paddleball\ credit\ benefits|daily\ paddleball\ credit\ benefit|daily\ paddleball\ credit\ benefits|generous\ paddleball\ credit\ benefit\ program|generous\ paddleball\ credit\ benefits\ program|generous\ paddleball\ credit\ benefit\ plan|generous\ paddleball\ credit\ benefit\ package|monthly\ paddleball\ credit\ benefit\ package|monthly\ paddleball\ credit\ benefits\ package|annual\ paddleball\ credit\ benefit\ package|quarterly\ paddleball\ credit\ benefit\ package|weekly\ paddleball\ credit\ benefit\ package|monthly\ paddleball\ credit\ stipend\ benefit|paddleball\ credit\ benefit\ entitlement|paddleball\ credit\ benefits\ entitlement|paddleball\ credit\ benefit\ offer|paddleball\ credit\ benefits\ offer|paddleball\ credit\ benefit\ perk|paddleball\ credit\ benefits\ perk|paddleball\ credit\ benefit\ available\ for\ staff|paddleball\ credit\ benefit\ \(included\)|paddleball\ credit\ benefits\ \(included\)|free\ paddleball\ credit\ benefit\ for\ staff|free\ paddleball\ credit\ benefits\ for\ staff|free\ paddleball\ credit\ benefit\ for\ employees|free\ paddleball\ credit\ benefits\ for\ employees|free\ paddleball\ credit\ benefit\ for\ team|free\ paddleball\ credit\ benefit\ for\ all\ staff|free\ paddleball\ credit\ benefit\ for\ our\ staff|free\ paddleball\ credit\ benefit\ for\ our\ team|our\ paddleball\ credit\ benefit\ program|our\ paddleball\ credit\ benefits\ program|our\ paddleball\ credit\ benefit\ plan|our\ paddleball\ credit\ benefits\ plan|our\ paddleball\ credit\ benefit\ package|our\ paddleball\ credit\ benefits\ package|your\ paddleball\ credit\ benefit\ program|your\ paddleball\ credit\ benefit\ plan|paddleball\ credit\ benefit\ for\ remote\ staff|paddleball\ credit\ benefits\ for\ remote\ staff|paddleball\ credit\ benefit\ for\ remote\ employees|paddleball\ credit\ benefits\ for\ remote\ employees|paddleball\ credit\ benefit\ for\ remote\ team|paddleball\ credit\ benefit\ for\ remote\ workers|paddleball\ credit\ benefit\ for\ remote\ team\ members|remote\ paddleball\ credit\ benefit|remote\ paddleball\ credit\ benefits|remote\ paddleball\ credit\ benefit\ program|paddleball\ credit\ benefit\ for\ hybrid\ staff|paddleball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\ for\ on\-site\ staff|staff\ paddleball\ credit\ benefit|staff\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ schemes|paddleball\ credit\ benefits\ schemes|paddleball\ credit\ benefit\ of\ \$50|paddleball\ credit\ benefits\ of\ \$50|paddleball\ credit\ benefit\ of\ \$25|paddleball\ credit\ benefit\ of\ \$200|monthly\ free\ paddleball\ credit\ benefits|free\ monthly\ paddleball\ credit\ benefit\ program|with\ paddleball\ credit\ benefits|with\ the\ paddleball\ credit\ benefit|with\ the\ paddleball\ credit\ benefits|our\ paddleball\ credit\ benefit\ for\ staff|our\ paddleball\ credit\ benefits\ for\ staff|our\ paddleball\ credit\ benefit\ for\ employees|our\ paddleball\ credit\ benefit\ for\ team|your\ paddleball\ credit\ benefit\ for\ staff|paddleball\ credit\ benefits\ provided|paddleball\ credit\ benefit\ provided\ for\ staff|weekly\ paddleball\ credit\ benefit\ program|weekly\ paddleball\ credit\ benefits\ program|weekly\ paddleball\ credit\ benefit\ plan|daily\ paddleball\ credit\ benefit\ program|paddleball\ credit\ benefit\ for\ part\-timers|paddleball\ credit\ benefits\ for\ part\-timers|paddleball\ credit\ benefit\ for\ part\-time\ staff|paddleball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ paddleball\ credit\ benefit|complimentary\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ for\ vendors|paddleball\ credit\ benefits\ for\ vendors|paddleball\ credit\ benefit\ onsite|paddleball\ credit\ benefits\ onsite|paddleball\ credit\ benefit\ on\-site|paddleball\ credit\ benefit\ for\ seasonal\ staff|paddleball\ credit\ benefits\ for\ seasonal\ staff|paddleball\ credit\ benefit\ for\ temporary\ staff|paddleball\ credit\ benefits\ for\ temporary\ staff|paddleball\ credit\ benefit\ for\ contract\ staff|paddleball\ credit\ benefits\ for\ contract\ staff|paddleball\ credit\ benefits\ for\ on\-site\ staff|paddleball\ credit\ benefits\ for\ on\-site\ employees|paddleball\ credit\ benefits\ for\ hybrid\ staff|paddleball\ credit\ benefits\ for\ hybrid\ employees|paddleball\ credit\ benefit\ for\ hybrid\ team|paddleball\ credit\ benefits\ for\ hybrid\ team|paddleball\ credit\ benefits\ for\ remote\ workers|paddleball\ credit\ benefit\ for\ on\-site\ team|paddleball\ credit\ benefits\ for\ on\-site\ team|paddleball\ credit\ benefit\ for\ on\-site\ workers|paddleball\ credit\ benefits\ for\ on\-site\ workers|paddleball\ credit\ benefit\ included\ for\ everyone|paddleball\ credit\ benefits\ included\ for\ everyone|paddleball\ credit\ benefit\ \(free\)|paddleball\ credit\ benefits\ \(free\)|paddleball\ credit\ benefit\ for\ seasonal\ employees|paddleball\ credit\ benefit\ for\ temporary\ employees|seasonal\ paddleball\ credit\ benefit|temporary\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\ for\ seasonal\ workers|paddleball\ credit\ benefits\ for\ seasonal\ workers|paddleball\ credit\ benefit\ for\ contract\ workers|paddleball\ credit\ benefits\ for\ contract\ workers|paddleball\ credit\ benefit\ for\ hybrid\ workers|paddleball\ credit\ benefits\ for\ hybrid\ workers|paddleball\ credit\ benefit\ for\ all\ workers|paddleball\ credit\ benefits\ for\ all\ workers|paddleball\ credit\ benefit\ options|paddleball\ credit\ benefits\ options|paddleball\ credit\ benefit\ option|paddleball\ credit\ benefit\ for\ volunteers|paddleball\ credit\ benefits\ for\ volunteers|paddleball\ credit\ benefits\?|paddleball\ credit\ benefits:|paddleball\ credit\ benefits\.|paddleball\ credit\ benefits!|paddleball\ credit\ benefits\)|paddleball\ credit\ benefit\ included\ for\ all|employees\ paddleball\ credit\ benefit|employees\ paddleball\ credit\ benefits|a\ paddleball\ credit\ benefit\ for\ employees|a\ paddleball\ credit\ benefit\ for\ staff|the\ paddleball\ credit\ benefit\ for\ employees|the\ paddleball\ credit\ benefit\ for\ staff|paddleball\ credit\ benefit\ for\ the\ whole\ team|paddleball\ credit\ benefits\ for\ the\ whole\ team|paddleball\ credit\ benefit\ for\ everybody|paddleball\ credit\ benefits\ for\ everybody|paid\ paddleball\ credit\ benefit|paid\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ reimbursement|paddleball\ credit\ benefits\ reimbursement|paddleball\ credit\ benefit\ for\ new\ staff|paddleball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ paddleball\ credit\ benefit|includes\ generous\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\ for\ new\ employees|paddleball\ credit\ benefits\ for\ new\ employees|paddleball\ credit\ benefit\ for\ all|paddleball\ credit\ benefits\ for\ all|paddleball\ credit\ benefit\ for\ the\ staff|paddleball\ credit\ benefits\ for\ the\ staff|paddleball\ credit\ benefit\ for\ the\ employees|paddleball\ credit\ benefits\ for\ the\ employees|paddleball\ credit\ benefit\ for\ people|paddleball\ credit\ benefits\ for\ people|paddleball\ credit\ benefit\ for\ the\ office|paddleball\ credit\ benefits\ for\ the\ office|offers\ paddleball\ credit\ benefit|offers\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ at\ no\ cost|paddleball\ credit\ benefits\ at\ no\ cost|paddleball\ credit\ benefit\ annually|paddleball\ credit\ benefits\ annually|paddleball\ credit\ benefit\ yearly|paddleball\ credit\ benefits\ yearly|paddleball\ credit\ benefit\ for\ staff\ members|paddleball\ credit\ benefits\ for\ staff\ members|paddleball\ credit\ benefit\ of\ \$75|paddleball\ credit\ benefit\ of\ \$150|paddleball\ credit\ benefit\ of\ \$1000|yearly\ paddleball\ credit\ benefit|yearly\ paddleball\ credit\ benefits|we\ offer\ a\ paddleball\ credit\ benefit|we\ offer\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\ applies|paddleball\ credit\ benefits\ apply|paddleball\ credit\ benefit\ eligibility|paddleball\ credit\ benefits\ eligibility|paddleball\ credit\ benefit\ for\ freelancers|paddleball\ credit\ benefits\ for\ freelancers|paddleball\ credit\ benefit\ for\ gig\ workers|paddleball\ credit\ benefit\ for\ shift\ workers|paddleball\ credit\ benefit\ for\ night\ staff|paddleball\ credit\ benefit\ for\ weekend\ staff|paddleball\ credit\ benefit\ for\ hourly\ staff|paddleball\ credit\ benefit\ for\ managers|paddleball\ credit\ benefit\ for\ directors|paddleball\ credit\ benefit\ for\ drivers|paddleball\ credit\ benefit\ for\ nurses|paddleball\ credit\ benefit\ for\ trainees|paddleball\ credit\ benefit\ for\ part\-time\ workers|paddleball\ credit\ benefits\ for\ part\-time\ workers|paddleball\ credit\ benefit\ for\ full\-time\ workers|paddleball\ credit\ benefits\ for\ full\-time\ workers|paddleball\ credit\ benefit\ for\ our\ contractors|paddleball\ credit\ benefits\ for\ our\ contractors|paddleball\ credit\ benefit\ of\ \$250|paddleball\ credit\ benefit\ of\ \$300|paddleball\ credit\ benefit\ worth\ \$100|paddleball\ credit\ benefit\ worth\ \$500|paddleball\ credit\ benefit\ up\ to\ \$100|paddleball\ credit\ benefits\ up\ to\ \$100|paddleball\ credit\ benefit\ \(monthly\)|paddleball\ credit\ benefits\ \(monthly\)|paddleball\ credit\ benefit\ \(remote\)|paddleball\ credit\ benefit\ \(for\ employees\)|paddleball\ credit\ benefit\ subsidy|paddleball\ credit\ benefit\ discount|paddleball\ credit\ benefit\ voucher|subsidized\ paddleball\ credit\ benefit|subsidized\ paddleball\ credit\ benefits|company\ paddleball\ credit\ benefit|company\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ –\ program|paddleball\ credit\ benefit\ –\ included|paddleball\ credit\ benefit!!|paddleball\ credit\ benefits!!|paddleball\ credit\ benefit!\?|paddleball\ credit\ benefit\ for\ students|paddleball\ credit\ benefits\ for\ students|paddleball\ credit\ benefit\ for\ learners|paddleball\ credit\ benefits\ for\ learners|paddleball\ credit\ benefit\ for\ pupils|paddleball\ credit\ benefit\ for\ teachers|paddleball\ credit\ benefit\ for\ parents|paddleball\ credit\ benefit\ for\ graduates|paddleball\ credit\ benefit\ for\ alumni|paddleball\ credit\ benefit\ for\ a\ student|student\ paddleball\ credit\ benefit|student\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ credit|paddleball\ credit\ benefits\ credit|paddleball\ credit\ benefit\ credits|paddleball\ credit\ benefit\ worth\ \$250|paddleball\ credit\ benefits\ worth\ \$250|paddleball\ credit\ benefit\ worth\ \$50|paddleball\ credit\ benefit\ worth\ \$200|paddleball\ credit\ benefit\ worth\ \$75|paddleball\ credit\ benefit\ worth\ \$150|paddleball\ credit\ benefit\ of\ \$500|paddleball\ credit\ benefits\ of\ \$500|paddleball\ credit\ benefit\ up\ to\ \$250|paddleball\ credit\ benefits\ up\ to\ \$250|paddleball\ credit\ benefit\ allowance|paddleball\ credit\ benefits\ allowance|paddleball\ credit\ benefit\ cashback|paddleball\ credit\ benefit\ rebate|paddleball\ credit\ benefit\ refund|paddleball\ credit\ benefit\-programs|paddleball\ credit\ benefits\-programs|paddleball\ credit\ benefit\-plans|paddleball\ credit\ benefit\-packages|paddleball\ credit\ benefit–program|paddleball\ credit\ benefit–programs|paddleball\ credit\ benefit–plan|paddleball\ credit\ benefit–plans|paddleball\ credit\ benefit–package|paddleball\ credit\ benefit–packages|paddleball\ credit\ benefits–program|paddleball\ credit\ benefits–programs|paddleball\ credit\ benefit—program|paddleball\ credit\ benefit—programs|paddleball\ credit\ benefit—plan|paddleball\ credit\ benefit—package|paddleball\ credit\ benefit\ \(staff\)|paddleball\ credit\ benefits\ \(staff\)|paddleball\ credit\ benefit\ \(employees\)|paddleball\ credit\ benefit\ \(team\)|paddleball\ credit\ benefit\ \(all\ staff\)|paddleball\ credit\ benefit\ \(everyone\)|paddleball\ credit\ benefit\ \(for\ staff\)|no\ paddleball\ credit\ benefit|no\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ policy|paddleball\ credit\ benefits\ policy|paddleball\ credit\ benefit\ policies|paddleball\ credit\ benefits\ for\ colleagues|paddleball\ credit\ benefits–plan|paddleball\ credit\ benefits–plans|paddleball\ credit\ benefits–package|paddleball\ credit\ benefits–packages|paddleball\ credit\ benefits—program|paddleball\ credit\ benefits—programs|paddleball\ credit\ benefits—plan|paddleball\ credit\ benefits—plans|paddleball\ credit\ benefits—package|paddleball\ credit\ benefits—packages|paddleball\ credit\ benefit—plans|paddleball\ credit\ benefit—packages|paddleball\ credit\ benefit\-perk|paddleball\ credit\ benefit\-perks|paddleball\ credit\ benefits\-perk|paddleball\ credit\ benefit\-scheme|paddleball\ credit\ benefit\-schemes|paddleball\ credit\ benefit\-option|paddleball\ credit\ benefit\-options|paddleball\ credit\ benefit\-policy|paddleball\ credit\ benefit\-policies|paddleball\ credit\ benefit\-entitlement|paddleball\ credit\ benefit\-reimbursement|paddleball\ credit\ benefit\-stipend|paddleball\ credit\ benefit\-allowance|a\ paddleball\ credit\ benefit\ plan|a\ paddleball\ credit\ benefit\ plans|a\ paddleball\ credit\ benefit\ package|a\ paddleball\ credit\ benefit\ packages|a\ paddleball\ credit\ benefits\ plan|a\ paddleball\ credit\ benefits\ package|a\ paddleball\ credit\ benefit\ perk|a\ paddleball\ credit\ benefit\ scheme|a\ paddleball\ credit\ benefit\ policy|the\ paddleball\ credit\ benefit\ plan|the\ paddleball\ credit\ benefit\ package|the\ paddleball\ credit\ benefits\ plan|the\ paddleball\ credit\ benefits\ package|the\ paddleball\ credit\ benefit\ perk|the\ paddleball\ credit\ benefit\ scheme|paddleball\ credit\ benefit\ today|paddleball\ credit\ benefits\ today|paddleball\ credit\ benefit\ now|paddleball\ credit\ benefits\ now|paddleball\ credit\ benefit\ plan\ today|paddleball\ credit\ benefit\ program\ today|paddleball\ credit\ benefit\ of\ \$400|paddleball\ credit\ benefits\ of\ \$400|paddleball\ credit\ benefit\ worth\ \$400|paddleball\ credit\ benefits\ worth\ \$400|paddleball\ credit\ benefit\ up\ to\ \$400|paddleball\ credit\ benefits\ up\ to\ \$400|paddleball\ credit\ benefit\ of\ \$600|paddleball\ credit\ benefits\ of\ \$600|paddleball\ credit\ benefit\ worth\ \$600|paddleball\ credit\ benefits\ worth\ \$600|paddleball\ credit\ benefit\ up\ to\ \$600|paddleball\ credit\ benefits\ up\ to\ \$600|paddleball\ credit\ benefit\ of\ \$800|paddleball\ credit\ benefits\ of\ \$800|paddleball\ credit\ benefit\ worth\ \$800|paddleball\ credit\ benefits\ worth\ \$800|paddleball\ credit\ benefit\ up\ to\ \$800|paddleball\ credit\ benefits\ up\ to\ \$800|paddleball\ credit\ benefit\ for\ dads|paddleball\ credit\ benefits\ for\ dads|paddleball\ credit\ benefit\ for\ fathers|paddleball\ credit\ benefits\ for\ fathers|paddleball\ credit\ benefits\ for\ parents|paddleball\ credit\ benefit\ for\ crew|paddleball\ credit\ benefits\ for\ crew|paddleball\ credit\ benefit\ for\ aides|paddleball\ credit\ benefits\ for\ aides|paddleball\ credit\ benefit\ for\ temps|paddleball\ credit\ benefits\ for\ temps|paddleball\ credit\ benefit\ for\ helpers|paddleball\ credit\ benefits\ for\ helpers|paddleball\ credit\ benefit\ for\ apprentices|paddleball\ credit\ benefits\ for\ apprentices|paddleball\ credit\ benefit\ for\ applicants|paddleball\ credit\ benefits\ for\ applicants|paddleball\ credit\ benefit\ for\ candidates|paddleball\ credit\ benefits\ for\ candidates|paddleball\ credit\ benefit\ for\ executives|paddleball\ credit\ benefits\ for\ executives|paddleball\ credit\ benefit\ bonus|paddleball\ credit\ benefits\ bonus|paddleball\ credit\ benefit\ grant|paddleball\ credit\ benefits\ grant|paddleball\ credit\ benefit\ points|paddleball\ credit\ benefits\ points|paddleball\ credit\ benefit\ reward|paddleball\ credit\ benefits\ reward|paddleball\ credit\ benefit\ coverage|paddleball\ credit\ benefits\ coverage|paddleball\ credit\ benefit\ fund|paddleball\ credit\ benefits\ fund|paddleball\ credit\ benefit\ support|paddleball\ credit\ benefits\ support|additional\ paddleball\ credit\ benefit|additional\ paddleball\ credit\ benefits|extra\ paddleball\ credit\ benefit|extra\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ \$400|paddleball\ credit\ benefits\ \$400|paddleball\ credit\ benefit\ \$600|paddleball\ credit\ benefits\ \$600|paddleball\ credit\ benefit\ \$800|paddleball\ credit\ benefits\ \$800|paddleball\ credit\ benefit\ \$900|paddleball\ credit\ benefits\ \$900|paddleball\ credit\ benefit\ of\ \$900|paddleball\ credit\ benefits\ of\ \$900|paddleball\ credit\ benefit\ worth\ \$900|paddleball\ credit\ benefits\ worth\ \$900|paddleball\ credit\ benefit\ up\ to\ \$900|paddleball\ credit\ benefits\ up\ to\ \$900|paddleball\ credit\ benefit\ for\ moms|paddleball\ credit\ benefits\ for\ moms|paddleball\ credit\ benefit\ for\ mothers|paddleball\ credit\ benefits\ for\ mothers|paddleball\ credit\ benefit\ for\ kids|paddleball\ credit\ benefits\ for\ kids|paddleball\ credit\ benefit\ for\ children|paddleball\ credit\ benefits\ for\ children|paddleball\ credit\ benefit\ for\ seniors|paddleball\ credit\ benefits\ for\ seniors|paddleball\ credit\ benefit\ for\ retirees|paddleball\ credit\ benefits\ for\ retirees|paddleball\ credit\ benefit\ for\ veterans|paddleball\ credit\ benefits\ for\ veterans|paddleball\ credit\ benefit\ for\ spouses|paddleball\ credit\ benefits\ for\ spouses|paddleball\ credit\ benefit\ for\ partners|paddleball\ credit\ benefits\ for\ partners|paddleball\ credit\ benefit\ for\ families|paddleball\ credit\ benefits\ for\ families|paddleball\ credit\ benefit\ for\ dependents|paddleball\ credit\ benefits\ for\ dependents|paddleball\ credit\ benefit\ card|paddleball\ credit\ benefits\ card|paddleball\ credit\ benefit\ pass|paddleball\ credit\ benefits\ pass|paddleball\ credit\ benefit\ access|paddleball\ credit\ benefits\ access|paddleball\ credit\ benefit\ entry|paddleball\ credit\ benefits\ entry|paddleball\ credit\ benefit\ \$1000|paddleball\ credit\ benefits\ \$1000|paddleball\ credit\ benefit\ worth\ \$1000|paddleball\ credit\ benefits\ worth\ \$1000|paddleball\ credit\ benefit\ up\ to\ \$1000|paddleball\ credit\ benefits\ up\ to\ \$1000|paddleball\ credit\ benefit\ \$125|paddleball\ credit\ benefits\ \$125|paddleball\ credit\ benefit\ \$175|paddleball\ credit\ benefits\ \$175|paddleball\ credit\ benefit\ for\ grandparents|paddleball\ credit\ benefits\ for\ grandparents|paddleball\ credit\ benefit\ for\ toddlers|paddleball\ credit\ benefits\ for\ toddlers|paddleball\ credit\ benefit\ for\ infants|paddleball\ credit\ benefits\ for\ infants|paddleball\ credit\ benefit\ for\ babies|paddleball\ credit\ benefits\ for\ babies|paddleball\ credit\ benefit\ for\ teens|paddleball\ credit\ benefits\ for\ teens|paddleball\ credit\ benefit\ for\ teenagers|paddleball\ credit\ benefits\ for\ teenagers|paddleball\ credit\ benefit\ for\ adults|paddleball\ credit\ benefits\ for\ adults|paddleball\ credit\ benefit\ for\ women|paddleball\ credit\ benefits\ for\ women|paddleball\ credit\ benefit\ for\ men|paddleball\ credit\ benefits\ for\ men|paddleball\ credit\ benefit\ for\ girls|paddleball\ credit\ benefits\ for\ girls|paddleball\ credit\ benefit\ for\ boys|paddleball\ credit\ benefits\ for\ boys|paddleball\ credit\ benefit\ ticket|paddleball\ credit\ benefits\ ticket|paddleball\ credit\ benefits\ voucher|paddleball\ credit\ benefit\ membership|paddleball\ credit\ benefits\ membership|paddleball\ credit\ benefit\ subscription|paddleball\ credit\ benefits\ subscription|paddleball\ credit\ benefit\ \$1500|paddleball\ credit\ benefits\ \$1500|paddleball\ credit\ benefit\ worth\ \$1500|paddleball\ credit\ benefits\ worth\ \$1500|paddleball\ credit\ benefit\ up\ to\ \$1500|paddleball\ credit\ benefits\ up\ to\ \$1500|paddleball\ credit\ benefit\ \$225|paddleball\ credit\ benefits\ \$225|paddleball\ credit\ benefit\ \$275|paddleball\ credit\ benefits\ \$275|paddleball\ credit\ benefit\ is\ included|paddleball\ credit\ benefits\ are\ included|paddleball\ credit\ benefit\ is\ provided|paddleball\ credit\ benefits\ are\ provided|paddleball\ credit\ benefit\ \-\ included|paddleball\ credit\ benefits\ \-\ included|paddleball\ credit\ benefit\ \-\ provided|paddleball\ credit\ benefits\ \-\ provided|a\ monthly\ paddleball\ credit\ benefit|a\ monthly\ paddleball\ credit\ benefits|the\ monthly\ paddleball\ credit\ benefit|paddleball\ credit\ benefit\ per\ month|paddleball\ credit\ benefits\ per\ month|paddleball\ credit\ benefit\ per\ year|paddleball\ credit\ benefits\ per\ year|paddleball\ credit\ benefit\ \(worth\ \$100\)|paddleball\ credit\ benefits\ \(worth\ \$100\)|paddleball\ credit\ benefit\ \&\ more|paddleball\ credit\ benefits\ \&\ more|paddleball\ credit\ benefit\ from\ day\ one|paddleball\ credit\ benefits\ from\ day\ one|paddleball\ credit\ benefit\ for\ every\ employee|paddleball\ credit\ benefits\ for\ every\ employee|paddleball\ credit\ benefit\ for\ each\ employee|paddleball\ credit\ benefits\ for\ each\ employee|paddleball\ credit\ benefit\ for\ every\ worker|paddleball\ credit\ benefits\ for\ every\ worker|paddleball\ credit\ benefit\ for\ each\ worker|paddleball\ credit\ benefits\ for\ each\ worker|paddleball\ credit\ benefit\ for\ employee|paddleball\ credit\ benefits\ for\ employee|paddleball\ credit\ benefit\ for\ worker|paddleball\ credit\ benefits\ for\ worker|paddleball\ credit\ benefit\ for\ all\ the\ staff|paddleball\ credit\ benefits\ for\ all\ the\ staff|paddleball\ credit\ benefit\ for\ all\ the\ employees|paddleball\ credit\ benefits\ for\ all\ the\ employees|paddleball\ credit\ benefit\ perks|paddleball\ credit\ benefits\ perks|paddleball\ credit\ benefit\ weekly|paddleball\ credit\ benefits\ weekly|paddleball\ credit\ benefit\ \$700|paddleball\ credit\ benefits\ \$700|paddleball\ credit\ benefit\ \$500|paddleball\ credit\ benefits\ \$500|paddleball\ credit\ benefit\ worth\ \$950|paddleball\ credit\ benefits\ worth\ \$950|paddleball\ credit\ benefit\ worth\ \$700|paddleball\ credit\ benefits\ worth\ \$700|paddleball\ credit\ benefit\ up\ to\ \$700|paddleball\ credit\ benefits\ up\ to\ \$700|paddleball\ credit\ benefit\ for\ sons|paddleball\ credit\ benefits\ for\ sons|paddleball\ credit\ benefit\ for\ daughters|paddleball\ credit\ benefits\ for\ daughters|paddleball\ credit\ benefit\ for\ siblings|paddleball\ credit\ benefits\ for\ siblings|paddleball\ credit\ benefit\ for\ brothers|paddleball\ credit\ benefits\ for\ brothers|paddleball\ credit\ benefit\ for\ sisters|paddleball\ credit\ benefits\ for\ sisters|paddleball\ credit\ benefit\ for\ husbands|paddleball\ credit\ benefits\ for\ husbands|paddleball\ credit\ benefit\ for\ wives|paddleball\ credit\ benefits\ for\ wives|paddleball\ credit\ benefit\ for\ grandchildren|paddleball\ credit\ benefits\ for\ grandchildren|paddleball\ credit\ benefit\ for\ nieces|paddleball\ credit\ benefits\ for\ nieces|paddleball\ credit\ benefit\ for\ nephews|paddleball\ credit\ benefits\ for\ nephews|paddleball\ credit\ benefit\ for\ uncles|paddleball\ credit\ benefits\ for\ uncles|paddleball\ credit\ benefit\ for\ aunts|paddleball\ credit\ benefits\ for\ aunts|paddleball\ credit\ benefit\ for\ cousins|paddleball\ credit\ benefits\ for\ cousins|paddleball\ credit\ benefit\ wallet|paddleball\ credit\ benefits\ wallet|paddleball\ credit\ benefit\ gift|paddleball\ credit\ benefits\ gift|paddleball\ credit\ benefit\ coupon|paddleball\ credit\ benefits\ coupon|paddleball\ credit\ benefit\ deal|paddleball\ credit\ benefits\ deal|paddleball\ credit\ benefit\ credit\ card|paddleball\ credit\ benefits\ credit\ card|paddleball\ credit\ benefit\ gift\ card|paddleball\ credit\ benefits\ gift\ card|paddleball\ credit\ benefit\ \$2000|paddleball\ credit\ benefits\ \$2000|paddleball\ credit\ benefit\ worth\ \$2000|paddleball\ credit\ benefits\ worth\ \$2000|paddleball\ credit\ benefit\ up\ to\ \$2000|paddleball\ credit\ benefits\ up\ to\ \$2000|paddleball\ credit\ benefit\ \$325|paddleball\ credit\ benefits\ \$325|paddleball\ credit\ benefit\ \$375|paddleball\ credit\ benefits\ \$375|paddleball\ credit\ benefit…|paddleball\ credit\ benefits…|paddleball\ credit\ benefit\ …|paddleball\ credit\ benefits\ …|paddleball\ credit\ benefit\-|paddleball\ credit\ benefits\-|paddleball\ credit\ benefit\ \-|paddleball\ credit\ benefits\ \-|paddleball\ credit\ benefit–|paddleball\ credit\ benefits–|paddleball\ credit\ benefit—|paddleball\ credit\ benefits—|paddleball\ credit\ benefit\ wallet\ for\ employees|paddleball\ credit\ benefits\ wallet\ for\ employees|paddleball\ credit\ benefit\ wallet\ for\ staff|paddleball\ credit\ benefits\ wallet\ for\ staff|paddleball\ credit\ benefit\ for\ in\-laws|paddleball\ credit\ benefits\ for\ in\-laws|paddleball\ credit\ benefit\ for\ stepchildren|paddleball\ credit\ benefits\ for\ stepchildren|paddleball\ credit\ benefit\ for\ stepkids|paddleball\ credit\ benefits\ for\ stepkids|paddleball\ credit\ benefit\ for\ foster\ children|paddleball\ credit\ benefits\ for\ foster\ children|paddleball\ credit\ benefit\ for\ adopted\ children|paddleball\ credit\ benefits\ for\ adopted\ children|paddleball\ credit\ benefit\ for\ godchildren|paddleball\ credit\ benefits\ for\ godchildren|paddleball\ credit\ benefit\ for\ grandsons|paddleball\ credit\ benefits\ for\ grandsons|paddleball\ credit\ benefit\ for\ granddaughters|paddleball\ credit\ benefits\ for\ granddaughters|paddleball\ credit\ benefit\ for\ great\-grandchildren|paddleball\ credit\ benefits\ for\ great\-grandchildren|paddleball\ credit\ benefit\ for\ parents\-in\-law|paddleball\ credit\ benefits\ for\ parents\-in\-law|paddleball\ credit\ benefit\ for\ mothers\-in\-law|paddleball\ credit\ benefits\ for\ mothers\-in\-law|paddleball\ credit\ benefit\ for\ fathers\-in\-law|paddleball\ credit\ benefits\ for\ fathers\-in\-law|paddleball\ credit\ benefit\ for\ sisters\-in\-law|paddleball\ credit\ benefits\ for\ sisters\-in\-law|paddleball\ credit\ benefit\ for\ brothers\-in\-law|paddleball\ credit\ benefits\ for\ brothers\-in\-law|paddleball\ credit\ benefit\ check|paddleball\ credit\ benefits\ check|paddleball\ credit\ benefit\ payout|paddleball\ credit\ benefits\ payout|paddleball\ credit\ benefit\ app|paddleball\ credit\ benefits\ app|paddleball\ credit\ benefit\ portal|paddleball\ credit\ benefits\ portal|paddleball\ credit\ benefit\ account|paddleball\ credit\ benefits\ account|paddleball\ credit\ benefit\ balance|paddleball\ credit\ benefits\ balance|paddleball\ credit\ benefit\ \$2500|paddleball\ credit\ benefits\ \$2500|paddleball\ credit\ benefit\ worth\ \$2500|paddleball\ credit\ benefits\ worth\ \$2500|paddleball\ credit\ benefit\ up\ to\ \$2500|paddleball\ credit\ benefits\ up\ to\ \$2500|paddleball\ credit\ benefit\ \$100|paddleball\ credit\ benefits\ \$100|paddleball\ credit\ benefit\ \$425|paddleball\ credit\ benefits\ \$425|paddleball\ credit\ benefit\ \$475|paddleball\ credit\ benefits\ \$475|paddleball\ credit\ benefit\ each\ month|paddleball\ credit\ benefits\ each\ month|paddleball\ credit\ benefit\ every\ month|paddleball\ credit\ benefits\ every\ month|paddleball\ credit\ benefit\ each\ year|paddleball\ credit\ benefits\ each\ year|paddleball\ credit\ benefit\ every\ year|paddleball\ credit\ benefits\ every\ year|paddleball\ credit\ benefit\ each\ week|paddleball\ credit\ benefits\ each\ week|paddleball\ credit\ benefit\ every\ week|paddleball\ credit\ benefits\ every\ week|paddleball\ credit\ benefit\ each\ day|paddleball\ credit\ benefits\ each\ day|paddleball\ credit\ benefit\ every\ day|paddleball\ credit\ benefits\ every\ day|paddleball\ credit\ benefit\ per\ week|paddleball\ credit\ benefits\ per\ week|paddleball\ credit\ benefit\ per\ day|paddleball\ credit\ benefits\ per\ day|paddleball\ credit\ benefit;|paddleball\ credit\ benefits;|paddleball\ credit\ benefit,|paddleball\ credit\ benefits,|paddleball\ credit\ benefit\ check\ for\ employees|paddleball\ credit\ benefits\ check\ for\ employees|paddleball\ credit\ benefit\ account\ for\ staff|paddleball\ credit\ benefits\ account\ for\ staff|free\ paddleball\ credit\ benefits\ for\ all\ staff|free\ paddleball\ credit\ benefit\ for\ all\ employees|free\ paddleball\ credit\ benefits\ for\ all\ employees|free\ paddleball\ credit\ benefits\ for\ team|free\ paddleball\ credit\ benefit\ for\ volunteers|free\ paddleball\ credit\ benefits\ for\ volunteers|free\ paddleball\ credit\ benefit\ for\ workers|free\ paddleball\ credit\ benefits\ for\ workers|free\ paddleball\ credit\ benefit\ for\ everyone|free\ paddleball\ credit\ benefits\ for\ everyone|free\ paddleball\ credit\ benefit\ for\ team\ members|free\ paddleball\ credit\ benefits\ for\ team\ members|free\ paddleball\ credit\ benefit\ for\ colleagues|free\ paddleball\ credit\ benefits\ for\ colleagues|includes\ paddleball\ credit\ benefit\ for\ staff|includes\ paddleball\ credit\ benefits\ for\ staff|includes\ paddleball\ credit\ benefit\ for\ employees|includes\ paddleball\ credit\ benefits\ for\ employees|includes\ paddleball\ credit\ benefit\ for\ all\ staff|includes\ paddleball\ credit\ benefits\ for\ all\ staff|includes\ paddleball\ credit\ benefit\ for\ all\ employees|includes\ paddleball\ credit\ benefits\ for\ all\ employees|includes\ paddleball\ credit\ benefit\ for\ team|includes\ paddleball\ credit\ benefits\ for\ team|includes\ paddleball\ credit\ benefit\ for\ volunteers|includes\ paddleball\ credit\ benefits\ for\ volunteers|includes\ paddleball\ credit\ benefit\ for\ workers|includes\ paddleball\ credit\ benefits\ for\ workers|includes\ paddleball\ credit\ benefit\ for\ everyone|includes\ paddleball\ credit\ benefits\ for\ everyone|includes\ paddleball\ credit\ benefit\ for\ team\ members|includes\ paddleball\ credit\ benefits\ for\ team\ members|includes\ paddleball\ credit\ benefit\ for\ colleagues|includes\ paddleball\ credit\ benefits\ for\ colleagues|with\ paddleball\ credit\ benefit\ for\ staff|with\ paddleball\ credit\ benefits\ for\ staff|with\ paddleball\ credit\ benefit\ for\ employees|with\ paddleball\ credit\ benefits\ for\ employees|with\ paddleball\ credit\ benefit\ for\ all\ staff|with\ paddleball\ credit\ benefits\ for\ all\ staff|with\ paddleball\ credit\ benefit\ for\ all\ employees|with\ paddleball\ credit\ benefits\ for\ all\ employees|with\ paddleball\ credit\ benefit\ for\ team|with\ paddleball\ credit\ benefits\ for\ team|with\ paddleball\ credit\ benefit\ for\ volunteers|with\ paddleball\ credit\ benefits\ for\ volunteers|with\ paddleball\ credit\ benefit\ for\ workers|with\ paddleball\ credit\ benefits\ for\ workers|with\ paddleball\ credit\ benefit\ for\ everyone|with\ paddleball\ credit\ benefits\ for\ everyone|with\ paddleball\ credit\ benefit\ for\ team\ members|with\ paddleball\ credit\ benefits\ for\ team\ members|with\ paddleball\ credit\ benefit\ for\ colleagues|with\ paddleball\ credit\ benefits\ for\ colleagues|our\ paddleball\ credit\ benefits\ for\ employees|our\ paddleball\ credit\ benefit\ for\ all\ staff|our\ paddleball\ credit\ benefits\ for\ all\ staff|our\ paddleball\ credit\ benefit\ for\ all\ employees|our\ paddleball\ credit\ benefits\ for\ all\ employees|our\ paddleball\ credit\ benefits\ for\ team|our\ paddleball\ credit\ benefit\ for\ volunteers|our\ paddleball\ credit\ benefits\ for\ volunteers|our\ paddleball\ credit\ benefit\ for\ workers|our\ paddleball\ credit\ benefits\ for\ workers|our\ paddleball\ credit\ benefit\ for\ everyone|our\ paddleball\ credit\ benefits\ for\ everyone|our\ paddleball\ credit\ benefit\ for\ team\ members|our\ paddleball\ credit\ benefits\ for\ team\ members|our\ paddleball\ credit\ benefit\ for\ colleagues|our\ paddleball\ credit\ benefits\ for\ colleagues|your\ paddleball\ credit\ benefits\ for\ staff|your\ paddleball\ credit\ benefit\ for\ employees|your\ paddleball\ credit\ benefits\ for\ employees|your\ paddleball\ credit\ benefit\ for\ all\ staff|your\ paddleball\ credit\ benefits\ for\ all\ staff|your\ paddleball\ credit\ benefit\ for\ all\ employees|your\ paddleball\ credit\ benefits\ for\ all\ employees|your\ paddleball\ credit\ benefit\ for\ team|your\ paddleball\ credit\ benefits\ for\ team|your\ paddleball\ credit\ benefit\ for\ volunteers|your\ paddleball\ credit\ benefits\ for\ volunteers|your\ paddleball\ credit\ benefit\ for\ workers|your\ paddleball\ credit\ benefits\ for\ workers|your\ paddleball\ credit\ benefit\ for\ everyone|your\ paddleball\ credit\ benefits\ for\ everyone|your\ paddleball\ credit\ benefit\ for\ team\ members|your\ paddleball\ credit\ benefits\ for\ team\ members|your\ paddleball\ credit\ benefit\ for\ colleagues|your\ paddleball\ credit\ benefits\ for\ colleagues|paddleball\ credit\ benefit\ for\ widows|paddleball\ credit\ benefits\ for\ widows|paddleball\ credit\ benefit\ for\ widowers|paddleball\ credit\ benefits\ for\ widowers|paddleball\ credit\ benefit\ for\ orphans|paddleball\ credit\ benefits\ for\ orphans|paddleball\ credit\ benefit\ for\ foster\ parents|paddleball\ credit\ benefits\ for\ foster\ parents|paddleball\ credit\ benefit\ for\ single\ parents|paddleball\ credit\ benefits\ for\ single\ parents|paddleball\ credit\ benefit\ for\ new\ parents|paddleball\ credit\ benefits\ for\ new\ parents|paddleball\ credit\ benefit\ for\ expecting\ mothers|paddleball\ credit\ benefits\ for\ expecting\ mothers|paddleball\ credit\ benefit\ for\ pregnant\ women|paddleball\ credit\ benefits\ for\ pregnant\ women|paddleball\ credit\ benefit\ helpline|paddleball\ credit\ benefits\ helpline|paddleball\ credit\ benefit\ hotline|paddleball\ credit\ benefits\ hotline|paddleball\ credit\ benefit\ center|paddleball\ credit\ benefits\ center|paddleball\ credit\ benefit\ centre|paddleball\ credit\ benefits\ centre|paddleball\ credit\ benefit\ office|paddleball\ credit\ benefits\ office|paddleball\ credit\ benefit\ desk|paddleball\ credit\ benefits\ desk|paddleball\ credit\ benefit\ line|paddleball\ credit\ benefits\ line|paddleball\ credit\ benefit\ \$3000|paddleball\ credit\ benefits\ \$3000|paddleball\ credit\ benefit\ worth\ \$3000|paddleball\ credit\ benefits\ worth\ \$3000|paddleball\ credit\ benefit\ up\ to\ \$3000|paddleball\ credit\ benefits\ up\ to\ \$3000|paddleball\ credit\ benefit\ \$525|paddleball\ credit\ benefits\ \$525|paddleball\ credit\ benefit\ \$575|paddleball\ credit\ benefits\ \$575|paddleball\ credit\ benefit\ twice\ a\ month|paddleball\ credit\ benefits\ twice\ a\ month|paddleball\ credit\ benefit\ twice\ a\ year|paddleball\ credit\ benefits\ twice\ a\ year|paddleball\ credit\ benefit\ once\ a\ month|paddleball\ credit\ benefits\ once\ a\ month|paddleball\ credit\ benefit\ once\ a\ year|paddleball\ credit\ benefits\ once\ a\ year|paddleball\ credit\ benefit\.\.|paddleball\ credit\ benefits\.\.|free\ paddleball\-credit\ benefit|free\ paddleball\-credit\ benefits|includes\ paddleball\-credit\ benefit|includes\ paddleball\-credit\ benefits|with\ paddleball\-credit\ benefit|with\ paddleball\-credit\ benefits|our\ paddleball\-credit\ benefit|our\ paddleball\-credit\ benefits|your\ paddleball\-credit\ benefit|your\ paddleball\-credit\ benefits|a\ paddleball\-credit\ benefits|the\ paddleball\-credit\ benefit|monthly\ paddleball\-credit\ benefit|monthly\ paddleball\-credit\ benefits|annual\ paddleball\-credit\ benefit|annual\ paddleball\-credit\ benefits|generous\ paddleball\-credit\ benefit|generous\ paddleball\-credit\ benefits|paid\ paddleball\-credit\ benefit|paid\ paddleball\-credit\ benefits|paddleball\-credit\ benefits\ for\ employees|paddleball\-credit\ benefits\ for\ all\ staff|paddleball\-credit\ benefits\ for\ all\ employees|paddleball\-credit\ benefits\ for\ team|paddleball\-credit\ benefit\ for\ volunteers|paddleball\-credit\ benefits\ for\ volunteers|paddleball\-credit\ benefit\ for\ workers|paddleball\-credit\ benefits\ for\ workers|paddleball\-credit\ benefit\ for\ everyone|paddleball\-credit\ benefits\ for\ everyone|paddleball\-credit\ benefit\ for\ team\ members|paddleball\-credit\ benefits\ for\ team\ members|paddleball\-credit\ benefit\ for\ colleagues|paddleball\-credit\ benefits\ for\ colleagues|paddleball\-credit\ benefit\ for\ contractors|paddleball\-credit\ benefits\ for\ contractors|paddleball\-credit\ benefit\ for\ interns|paddleball\-credit\ benefits\ for\ interns|paddleball\-credit\ benefit\ package|paddleball\-credit\ benefits\ package|paddleball\-credit\ benefit\ scheme|paddleball\-credit\ benefits\ scheme|paddleball\-credit\ benefit\ policy|paddleball\-credit\ benefits\ policy|paddleball\-credit\ benefit\ perk|paddleball\-credit\ benefits\ perk|paddleball\-credit\ benefit\ options|paddleball\-credit\ benefits\ options|paddleball\ credit\ benefit\ \$3500|paddleball\ credit\ benefits\ \$3500|paddleball\ credit\ benefit\ worth\ \$3500|paddleball\ credit\ benefits\ worth\ \$3500|paddleball\ credit\ benefit\ up\ to\ \$3500|paddleball\ credit\ benefits\ up\ to\ \$3500|paddleball\ credit\ benefit\ \$625|paddleball\ credit\ benefits\ \$625|paddleball\ credit\ benefit\ \$675|paddleball\ credit\ benefits\ \$675|paddleball\ credit\ benefit\ for\ stepparents|paddleball\ credit\ benefits\ for\ stepparents|paddleball\ credit\ benefit\ for\ stepmothers|paddleball\ credit\ benefits\ for\ stepmothers|paddleball\ credit\ benefit\ for\ stepfathers|paddleball\ credit\ benefits\ for\ stepfathers|paddleball\ credit\ benefit\ for\ godparents|paddleball\ credit\ benefits\ for\ godparents|paddleball\ credit\ benefit\ for\ godmothers|paddleball\ credit\ benefits\ for\ godmothers|paddleball\ credit\ benefit\ for\ godfathers|paddleball\ credit\ benefits\ for\ godfathers|paddleball\ credit\ benefit\ for\ boyfriends|paddleball\ credit\ benefits\ for\ boyfriends|paddleball\ credit\ benefit\ for\ girlfriends|paddleball\ credit\ benefits\ for\ girlfriends|paddleball\ credit\ benefit\ marketplace|paddleball\ credit\ benefits\ marketplace|paddleball\ credit\ benefit\ store|paddleball\ credit\ benefits\ store|paddleball\ credit\ benefit\ shop|paddleball\ credit\ benefits\ shop|paddleball\ credit\ benefit\ catalog|paddleball\ credit\ benefits\ catalog|paddleball\ credit\ benefit\ catalogue|paddleball\ credit\ benefits\ catalogue|paddleball\ credit\ benefit\ directory|paddleball\ credit\ benefits\ directory|paddleball\ credit\ benefit\ guide|paddleball\ credit\ benefits\ guide|paddleball\ credit\ benefit\ handbook|paddleball\ credit\ benefits\ handbook|paddleball\ credit\ benefit\ every\ other\ month|paddleball\ credit\ benefits\ every\ other\ month|paddleball\ credit\ benefit\ every\ other\ year|paddleball\ credit\ benefits\ every\ other\ year|paddleball\ credit\ benefit\ every\ other\ week|paddleball\ credit\ benefits\ every\ other\ week|paddleball\ credit\ benefit\ twice\ weekly|paddleball\ credit\ benefits\ twice\ weekly|paddleball\ credit\ benefit\ twice\ monthly|paddleball\ credit\ benefits\ twice\ monthly|paddleball\ credit\ benefit\ twice\ yearly|paddleball\ credit\ benefits\ twice\ yearly|paddleball\ credit\ benefit\ once\ weekly|paddleball\ credit\ benefits\ once\ weekly|paddleball\ credit\ benefits\.\.\.|"paddleball\ credit\ benefit"|"paddleball\ credit\ benefits"|'paddleball\ credit\ benefit'|'paddleball\ credit\ benefits'|“paddleball\ credit\ benefit”|“paddleball\ credit\ benefits”|‘paddleball\ credit\ benefit’|‘paddleball\ credit\ benefits’|\[paddleball\ credit\ benefit\]|\[paddleball\ credit\ benefits\]|\{paddleball\ credit\ benefit\}|\{paddleball\ credit\ benefits\}|«paddleball\ credit\ benefit»|«paddleball\ credit\ benefits»|\(paddleball\ credit\ benefit|\(paddleball\ credit\ benefits|\[paddleball\ credit\ benefit|\[paddleball\ credit\ benefits|paddleball​\ credit\ benefit|paddleball​\ credit\ benefits|paddleball\ credit\ bene​fit|paddleball\ credit\ bene​fits|paddleball‌\ credit\ benefit|paddleball‌\ credit\ benefits|paddleball\ credit\ bene‌fit|paddleball\ credit\ bene‌fits|paddleball‍\ credit\ benefit|paddleball‍\ credit\ benefits|paddleball\ credit\ bene‍fit|paddleball\ credit\ bene‍fits|paddleball­\ credit\ benefit|paddleball­\ credit\ benefits|paddleball\ credit\ bene­fit|paddleball\ credit\ bene­fits|paddleball⁠\ credit\ benefit|paddleball⁠\ credit\ benefits|paddleball\ credit\ bene⁠fit|paddleball\ credit\ bene⁠fits|paddleball﻿\ credit\ benefit|paddleball﻿\ credit\ benefits|paddleball\ credit\ bene﻿fit|paddleball\ credit\ bene﻿fits|paddleball\ credit\ benefit\ \&\ perks|paddleball\ credit\ benefits\ \&\ perks|paddleball\ credit\ benefit\ \+\ perks|paddleball\ credit\ benefits\ \+\ perks|paddleball\ credit\ benefit\ \&\ benefits|paddleball\ credit\ benefits\ \&\ benefits|paddleball\ credit\ benefit\ \+\ benefits|paddleball\ credit\ benefits\ \+\ benefits|paddleball\ credit\ benefit\ \&\ extras|paddleball\ credit\ benefits\ \&\ extras|paddleball\ credit\ benefit\ \+\ extras|paddleball\ credit\ benefits\ \+\ extras|plus\ paddleball\ credit\ benefit|plus\ paddleball\ credit\ benefits|plus\ paddleball\ credit\ benefit\ program|plus\ paddleball\ credit\ benefits\ program|also\ paddleball\ credit\ benefit|also\ paddleball\ credit\ benefits|also\ paddleball\ credit\ benefit\ program|also\ paddleball\ credit\ benefits\ program|our\ paddleball\ credit\ benefit\ scheme|our\ paddleball\ credit\ benefits\ scheme|our\ paddleball\ credit\ benefit\ perk|our\ paddleball\ credit\ benefits\ perk|your\ paddleball\ credit\ benefits\ program|your\ paddleball\ credit\ benefits\ plan|your\ paddleball\ credit\ benefit\ package|your\ paddleball\ credit\ benefits\ package|your\ paddleball\ credit\ benefit\ scheme|your\ paddleball\ credit\ benefits\ scheme|your\ paddleball\ credit\ benefit\ perk|your\ paddleball\ credit\ benefits\ perk|the\ paddleball\ credit\ benefits\ program|the\ paddleball\ credit\ benefits\ scheme|the\ paddleball\ credit\ benefits\ perk|a\ paddleball\ credit\ benefits\ scheme|a\ paddleball\ credit\ benefits\ perk|free\ paddleball\ credit\ benefit\ package|free\ paddleball\ credit\ benefits\ package|free\ paddleball\ credit\ benefit\ scheme|free\ paddleball\ credit\ benefits\ scheme|free\ paddleball\ credit\ benefit\ perk|free\ paddleball\ credit\ benefits\ perk|staff\ paddleball\ credit\ benefits\ program|staff\ paddleball\ credit\ benefit\ plan|staff\ paddleball\ credit\ benefits\ plan|staff\ paddleball\ credit\ benefit\ package|staff\ paddleball\ credit\ benefits\ package|staff\ paddleball\ credit\ benefit\ scheme|staff\ paddleball\ credit\ benefits\ scheme|staff\ paddleball\ credit\ benefit\ perk|staff\ paddleball\ credit\ benefits\ perk|employee\ paddleball\ credit\ benefits\ plan|employee\ paddleball\ credit\ benefit\ package|employee\ paddleball\ credit\ benefits\ package|employee\ paddleball\ credit\ benefit\ scheme|employee\ paddleball\ credit\ benefits\ scheme|employee\ paddleball\ credit\ benefit\ perk|employee\ paddleball\ credit\ benefits\ perk|monthly\ paddleball\ credit\ benefit\ scheme|monthly\ paddleball\ credit\ benefits\ scheme|monthly\ paddleball\ credit\ benefit\ perk|monthly\ paddleball\ credit\ benefits\ perk|annual\ paddleball\ credit\ benefits\ program|annual\ paddleball\ credit\ benefits\ plan|annual\ paddleball\ credit\ benefits\ package|annual\ paddleball\ credit\ benefit\ scheme|annual\ paddleball\ credit\ benefits\ scheme|annual\ paddleball\ credit\ benefit\ perk|annual\ paddleball\ credit\ benefits\ perk|generous\ paddleball\ credit\ benefits\ plan|generous\ paddleball\ credit\ benefits\ package|generous\ paddleball\ credit\ benefit\ scheme|generous\ paddleball\ credit\ benefits\ scheme|generous\ paddleball\ credit\ benefit\ perk|generous\ paddleball\ credit\ benefits\ perk|paid\ paddleball\ credit\ benefit\ program|paid\ paddleball\ credit\ benefits\ program|paid\ paddleball\ credit\ benefit\ plan|paid\ paddleball\ credit\ benefits\ plan|paid\ paddleball\ credit\ benefit\ package|paid\ paddleball\ credit\ benefits\ package|paid\ paddleball\ credit\ benefit\ scheme|paid\ paddleball\ credit\ benefits\ scheme|paid\ paddleball\ credit\ benefit\ perk|paid\ paddleball\ credit\ benefits\ perk|includes\ paddleball\ credit\ benefit\ program|includes\ paddleball\ credit\ benefits\ program|includes\ paddleball\ credit\ benefit\ plan|includes\ paddleball\ credit\ benefits\ plan|includes\ paddleball\ credit\ benefit\ package|includes\ paddleball\ credit\ benefits\ package|includes\ paddleball\ credit\ benefit\ scheme|includes\ paddleball\ credit\ benefits\ scheme|includes\ paddleball\ credit\ benefit\ perk|includes\ paddleball\ credit\ benefits\ perk|with\ paddleball\ credit\ benefit\ program|with\ paddleball\ credit\ benefits\ program|with\ paddleball\ credit\ benefit\ plan|with\ paddleball\ credit\ benefits\ plan|with\ paddleball\ credit\ benefit\ package|with\ paddleball\ credit\ benefits\ package|with\ paddleball\ credit\ benefit\ scheme|with\ paddleball\ credit\ benefits\ scheme|with\ paddleball\ credit\ benefit\ perk|with\ paddleball\ credit\ benefits\ perk|paddleball\ credit\ benefit\ for\ fiances|paddleball\ credit\ benefits\ for\ fiances|paddleball\ credit\ benefit\ for\ fiancees|paddleball\ credit\ benefits\ for\ fiancees|paddleball\ credit\ benefit\ for\ roommates|paddleball\ credit\ benefits\ for\ roommates|paddleball\ credit\ benefit\ for\ housemates|paddleball\ credit\ benefits\ for\ housemates|paddleball\ credit\ benefit\ for\ neighbors|paddleball\ credit\ benefits\ for\ neighbors|paddleball\ credit\ benefit\ for\ neighbours|paddleball\ credit\ benefits\ for\ neighbours|paddleball\ credit\ benefit\ for\ guests|paddleball\ credit\ benefits\ for\ guests|paddleball\ credit\ benefit\ for\ visitors|paddleball\ credit\ benefits\ for\ visitors|paddleball\ credit\ benefit\ lounge|paddleball\ credit\ benefits\ lounge|paddleball\ credit\ benefit\ room|paddleball\ credit\ benefits\ room|paddleball\ credit\ benefit\ space|paddleball\ credit\ benefits\ space|paddleball\ credit\ benefit\ area|paddleball\ credit\ benefits\ area|paddleball\ credit\ benefit\ zone|paddleball\ credit\ benefits\ zone|paddleball\ credit\ benefit\ corner|paddleball\ credit\ benefits\ corner|paddleball\ credit\ benefit\ hub|paddleball\ credit\ benefits\ hub|paddleball\ credit\ benefit\ club|paddleball\ credit\ benefits\ club|paddleball\ credit\ benefit\ \$4000|paddleball\ credit\ benefits\ \$4000|paddleball\ credit\ benefit\ worth\ \$4000|paddleball\ credit\ benefits\ worth\ \$4000|paddleball\ credit\ benefit\ up\ to\ \$4000|paddleball\ credit\ benefits\ up\ to\ \$4000|paddleball\ credit\ benefit\ \$725|paddleball\ credit\ benefits\ \$725|paddleball\ credit\ benefit\ \$775|paddleball\ credit\ benefits\ \$775|paddleball\ credit\ benefit\ every\ fortnight|paddleball\ credit\ benefits\ every\ fortnight|paddleball\ credit\ benefit\ fortnightly|paddleball\ credit\ benefits\ fortnightly|paddleball\ credit\ benefit\ biweekly|paddleball\ credit\ benefits\ biweekly|paddleball\ credit\ benefit\ every\ two\ weeks|paddleball\ credit\ benefits\ every\ two\ weeks|paddleball\ credit\ benefit\ every\ two\ months|paddleball\ credit\ benefits\ every\ two\ months|paddleball\ credit\ benefit\~|paddleball\ credit\ benefits\~|paddleball\ credit\ benefit\*|paddleball\ credit\ benefits\*|paddleball\ credit\ benefit\ for\ landlords|paddleball\ credit\ benefits\ for\ landlords|paddleball\ credit\ benefit\ for\ landladies|paddleball\ credit\ benefits\ for\ landladies|paddleball\ credit\ benefit\ for\ tenants|paddleball\ credit\ benefits\ for\ tenants|paddleball\ credit\ benefit\ for\ renters|paddleball\ credit\ benefits\ for\ renters|paddleball\ credit\ benefit\ for\ homeowners|paddleball\ credit\ benefits\ for\ homeowners|paddleball\ credit\ benefit\ for\ residents|paddleball\ credit\ benefits\ for\ residents|paddleball\ credit\ benefit\ for\ occupants|paddleball\ credit\ benefits\ for\ occupants|paddleball\ credit\ benefit\ for\ dwellers|paddleball\ credit\ benefits\ for\ dwellers|paddleball\ credit\ benefit\ for\ lodgers|paddleball\ credit\ benefits\ for\ lodgers|paddleball\ credit\ benefit\ for\ boarders|paddleball\ credit\ benefits\ for\ boarders|paddleball\ credit\ benefit\ arena|paddleball\ credit\ benefits\ arena|paddleball\ credit\ benefit\ stadium|paddleball\ credit\ benefits\ stadium|paddleball\ credit\ benefit\ venue|paddleball\ credit\ benefits\ venue|paddleball\ credit\ benefit\ campus|paddleball\ credit\ benefits\ campus|paddleball\ credit\ benefit\ facility|paddleball\ credit\ benefits\ facility|paddleball\ credit\ benefit\ complex|paddleball\ credit\ benefits\ complex|paddleball\ credit\ benefit\ pavilion|paddleball\ credit\ benefits\ pavilion|paddleball\ credit\ benefit\ terrace|paddleball\ credit\ benefits\ terrace|paddleball\ credit\ benefit\ balcony|paddleball\ credit\ benefits\ balcony|paddleball\ credit\ benefit\ deck|paddleball\ credit\ benefits\ deck|paddleball\ credit\ benefit\ patio|paddleball\ credit\ benefits\ patio|paddleball\ credit\ benefit\ \$4500|paddleball\ credit\ benefits\ \$4500|paddleball\ credit\ benefit\ worth\ \$4500|paddleball\ credit\ benefits\ worth\ \$4500|paddleball\ credit\ benefit\ up\ to\ \$4500|paddleball\ credit\ benefits\ up\ to\ \$4500|paddleball\ credit\ benefit\ \$825|paddleball\ credit\ benefits\ \$825|paddleball\ credit\ benefit\ \$875|paddleball\ credit\ benefits\ \$875|paddleball\ credit\ benefit\ each\ quarter|paddleball\ credit\ benefits\ each\ quarter|paddleball\ credit\ benefit\ per\ quarter|paddleball\ credit\ benefits\ per\ quarter|paddleball\ credit\ benefit\ every\ semester|paddleball\ credit\ benefits\ every\ semester|paddleball\ credit\ benefit\ each\ semester|paddleball\ credit\ benefits\ each\ semester|paddleball\ credit\ benefit\ per\ semester|paddleball\ credit\ benefits\ per\ semester|paddleball\ credit\ benefit\ every\ trimester|paddleball\ credit\ benefits\ every\ trimester|paddleball\ credit\ benefit\^|paddleball\ credit\ benefits\^|paddleball\ credit\ benefit\#|paddleball\ credit\ benefits\#|paddleball\ credit\ benefit@|paddleball\ credit\ benefits@|•paddleball\ credit\ benefit|•paddleball\ credit\ benefits|\*\ paddleball\ credit\ benefit|\*\ paddleball\ credit\ benefits|>\ paddleball\ credit\ benefit|>\ paddleball\ credit\ benefits|—\ paddleball\ credit\ benefit|—\ paddleball\ credit\ benefits|–\ paddleball\ credit\ benefit|–\ paddleball\ credit\ benefits|enjoy\ paddleball\ credit\ benefit|enjoy\ paddleball\ credit\ benefits|enjoy\ paddleball\ credit\ benefit\ program|enjoy\ paddleball\ credit\ benefits\ program|get\ paddleball\ credit\ benefit|get\ paddleball\ credit\ benefits|get\ paddleball\ credit\ benefit\ program|get\ paddleball\ credit\ benefits\ program|receive\ paddleball\ credit\ benefit|receive\ paddleball\ credit\ benefits|receive\ paddleball\ credit\ benefit\ program|receive\ paddleball\ credit\ benefits\ program|offering\ paddleball\ credit\ benefit|offering\ paddleball\ credit\ benefits|offering\ paddleball\ credit\ benefit\ program|offering\ paddleball\ credit\ benefits\ program|providing\ paddleball\ credit\ benefit|providing\ paddleball\ credit\ benefits|providing\ paddleball\ credit\ benefit\ program|providing\ paddleball\ credit\ benefits\ program|featuring\ paddleball\ credit\ benefit|featuring\ paddleball\ credit\ benefits|featuring\ paddleball\ credit\ benefit\ program|featuring\ paddleball\ credit\ benefits\ program|paddleball\ credit\ benefit\ \&\ rewards|paddleball\ credit\ benefits\ \&\ rewards|paddleball\ credit\ benefit\ \+\ rewards|paddleball\ credit\ benefits\ \+\ rewards|paddleball\ credit\ benefit\ \&\ savings|paddleball\ credit\ benefits\ \&\ savings|paddleball\ credit\ benefit\ \+\ savings|paddleball\ credit\ benefits\ \+\ savings|paddleball\ credit\ benefit\ \&\ discounts|paddleball\ credit\ benefits\ \&\ discounts|paddleball\ credit\ benefit\ \+\ discounts|paddleball\ credit\ benefits\ \+\ discounts|‹paddleball\ credit\ benefit›|‹paddleball\ credit\ benefits›|„paddleball\ credit\ benefit“|„paddleball\ credit\ benefits“|〈paddleball\ credit\ benefit〉|〈paddleball\ credit\ benefits〉|​paddleball\ credit\ benefit|​paddleball\ credit\ benefits|paddleball\ credit\ benefit​|paddleball\ credit\ benefits​|⁠paddleball\ credit\ benefit|⁠paddleball\ credit\ benefits|paddleball\ credit\ benefit⁠|paddleball\ credit\ benefits⁠|﻿paddleball\ credit\ benefit|﻿paddleball\ credit\ benefits|paddleball\ credit\ benefit﻿|paddleball\ credit\ benefits﻿|great\ paddleball\ credit\ benefit|great\ paddleball\ credit\ benefits|great\ paddleball\ credit\ benefit\ program|discounted\ paddleball\ credit\ benefit|discounted\ paddleball\ credit\ benefits|discounted\ paddleball\ credit\ benefit\ program|employer\-paid\ paddleball\ credit\ benefit|employer\-paid\ paddleball\ credit\ benefits|employer\-paid\ paddleball\ credit\ benefit\ program|company\-paid\ paddleball\ credit\ benefit|company\-paid\ paddleball\ credit\ benefits|company\-paid\ paddleball\ credit\ benefit\ program|exclusive\ paddleball\ credit\ benefit|exclusive\ paddleball\ credit\ benefits|exclusive\ paddleball\ credit\ benefit\ program|premium\ paddleball\ credit\ benefit|premium\ paddleball\ credit\ benefits|premium\ paddleball\ credit\ benefit\ program|paddleball\ credit\ benefit\ after\ probation|paddleball\ credit\ benefits\ after\ probation|paddleball\ credit\ benefit\ for\ part\-time\ employees|paddleball\ credit\ benefits\ for\ part\-time\ employees|paddleball\ credit\ benefit\ for\ full\-time\ employees|paddleball\ credit\ benefits\ for\ full\-time\ employees|paddleball\ credit\ benefit\?\?|paddleball\ credit\ benefits\?\?|paddleball\ credit\ benefits!\?|paddleball\ credit\ benefit\ for\ customers|paddleball\ credit\ benefits\ for\ customers|paddleball\ credit\ benefit\ for\ clients|paddleball\ credit\ benefits\ for\ clients|paddleball\ credit\ benefits\ for\ members|paddleball\ credit\ benefit\ for\ subscribers|paddleball\ credit\ benefits\ for\ subscribers|paddleball\ credit\ benefit\ for\ patrons|paddleball\ credit\ benefits\ for\ patrons|paddleball\ credit\ benefit\ for\ shoppers|paddleball\ credit\ benefits\ for\ shoppers|paddleball\ credit\ benefit\ for\ buyers|paddleball\ credit\ benefits\ for\ buyers|paddleball\ credit\ benefit\ for\ users|paddleball\ credit\ benefits\ for\ users|paddleball\ credit\ benefit\ studio|paddleball\ credit\ benefits\ studio|paddleball\ credit\ benefit\ gymnasium|paddleball\ credit\ benefits\ gymnasium|paddleball\ credit\ benefit\ courtyard|paddleball\ credit\ benefits\ courtyard|paddleball\ credit\ benefit\ garden|paddleball\ credit\ benefits\ garden|paddleball\ credit\ benefit\ rooftop|paddleball\ credit\ benefits\ rooftop|paddleball\ credit\ benefit\ clubhouse|paddleball\ credit\ benefits\ clubhouse|paddleball\ credit\ benefit\ lodge|paddleball\ credit\ benefits\ lodge|paddleball\ credit\ benefit\ resort|paddleball\ credit\ benefits\ resort|paddleball\ credit\ benefit\ \$5000|paddleball\ credit\ benefits\ \$5000|paddleball\ credit\ benefit\ worth\ \$5000|paddleball\ credit\ benefits\ worth\ \$5000|paddleball\ credit\ benefit\ up\ to\ \$5000|paddleball\ credit\ benefits\ up\ to\ \$5000|paddleball\ credit\ benefit\ \$925|paddleball\ credit\ benefits\ \$925|paddleball\ credit\ benefit\ \$975|paddleball\ credit\ benefits\ \$975|paddleball\ credit\ benefit\ per\ annum|paddleball\ credit\ benefits\ per\ annum|paddleball\ credit\ benefit\ each\ trimester|paddleball\ credit\ benefits\ each\ trimester|paddleball\ credit\ benefit\ per\ trimester|paddleball\ credit\ benefits\ per\ trimester|paddleball\ credit\ benefit\ every\ academic\ year|paddleball\ credit\ benefits\ every\ academic\ year|paddleball\ credit\ benefit\ each\ academic\ year|paddleball\ credit\ benefits\ each\ academic\ year|claim\ paddleball\ credit\ benefit|claim\ paddleball\ credit\ benefits|redeem\ paddleball\ credit\ benefit|redeem\ paddleball\ credit\ benefits|unlock\ paddleball\ credit\ benefit|unlock\ paddleball\ credit\ benefits|access\ paddleball\ credit\ benefit|access\ paddleball\ credit\ benefits|explore\ paddleball\ credit\ benefit|explore\ paddleball\ credit\ benefits|discover\ paddleball\ credit\ benefit|discover\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ \&\ bonuses|paddleball\ credit\ benefits\ \&\ bonuses|paddleball\ credit\ benefit\ \+\ bonuses|paddleball\ credit\ benefits\ \+\ bonuses|paddleball\ credit\ benefit\ \&\ offers|paddleball\ credit\ benefits\ \&\ offers|paddleball\ credit\ benefit\ \+\ offers|paddleball\ credit\ benefits\ \+\ offers|paddleball\ credit\ benefit\ \&\ deals|paddleball\ credit\ benefits\ \&\ deals|paddleball\ credit\ benefit\ \+\ deals|paddleball\ credit\ benefits\ \+\ deals|《paddleball\ credit\ benefit》|《paddleball\ credit\ benefits》|「paddleball\ credit\ benefit」|「paddleball\ credit\ benefits」|【paddleball\ credit\ benefit】|【paddleball\ credit\ benefits】|paddleball\ credit\ benefit%|paddleball\ credit\ benefits%|amazing\ paddleball\ credit\ benefit|amazing\ paddleball\ credit\ benefits|amazing\ paddleball\ credit\ benefit\ program|wonderful\ paddleball\ credit\ benefit|wonderful\ paddleball\ credit\ benefits|wonderful\ paddleball\ credit\ benefit\ program|outstanding\ paddleball\ credit\ benefit|outstanding\ paddleball\ credit\ benefits|outstanding\ paddleball\ credit\ benefit\ program|exceptional\ paddleball\ credit\ benefit|exceptional\ paddleball\ credit\ benefits|exceptional\ paddleball\ credit\ benefit\ program|special\ paddleball\ credit\ benefit|special\ paddleball\ credit\ benefits|special\ paddleball\ credit\ benefit\ program|unique\ paddleball\ credit\ benefit|unique\ paddleball\ credit\ benefits|unique\ paddleball\ credit\ benefit\ program|\$200\ paddleball\ credit\ benefit|\$200\ paddleball\ credit\ benefits|\$500\ paddleball\ credit\ benefit|\$500\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ up\ to\ \$500|paddleball\ credit\ benefits\ up\ to\ \$500|paddleball\ credit\ benefit\ on\ fridays|paddleball\ credit\ benefits\ on\ fridays|paddleball\ credit\ benefit\ on\ weekends|paddleball\ credit\ benefits\ on\ weekends|paddleball\ credit\ benefit\ every\ friday|paddleball\ credit\ benefit\ each\ friday|paddleball\ credit\ benefit\ for\ athletes|paddleball\ credit\ benefits\ for\ athletes|paddleball\ credit\ benefit\ for\ players|paddleball\ credit\ benefits\ for\ players|paddleball\ credit\ benefit\ for\ coaches|paddleball\ credit\ benefits\ for\ coaches|paddleball\ credit\ benefit\ for\ referees|paddleball\ credit\ benefits\ for\ referees|paddleball\ credit\ benefit\ for\ spectators|paddleball\ credit\ benefits\ for\ spectators|paddleball\ credit\ benefit\ for\ fans|paddleball\ credit\ benefits\ for\ fans|paddleball\ credit\ benefit\ for\ supporters|paddleball\ credit\ benefits\ for\ supporters|paddleball\ credit\ benefit\ field|paddleball\ credit\ benefits\ field|paddleball\ credit\ benefit\ court|paddleball\ credit\ benefits\ court|paddleball\ credit\ benefit\ pitch|paddleball\ credit\ benefits\ pitch|paddleball\ credit\ benefit\ rink|paddleball\ credit\ benefits\ rink|paddleball\ credit\ benefit\ pool|paddleball\ credit\ benefits\ pool|paddleball\ credit\ benefit\ track|paddleball\ credit\ benefits\ track|paddleball\ credit\ benefit\ trail|paddleball\ credit\ benefits\ trail|paddleball\ credit\ benefit\ beach|paddleball\ credit\ benefits\ beach|paddleball\ credit\ benefit\ \$5500|paddleball\ credit\ benefits\ \$5500|paddleball\ credit\ benefit\ worth\ \$5500|paddleball\ credit\ benefits\ worth\ \$5500|paddleball\ credit\ benefit\ up\ to\ \$5500|paddleball\ credit\ benefits\ up\ to\ \$5500|paddleball\ credit\ benefit\ \$1025|paddleball\ credit\ benefits\ \$1025|paddleball\ credit\ benefit\ \$1075|paddleball\ credit\ benefits\ \$1075|paddleball\ credit\ benefit\ each\ season|paddleball\ credit\ benefits\ each\ season|paddleball\ credit\ benefit\ per\ season|paddleball\ credit\ benefits\ per\ season|paddleball\ credit\ benefit\ every\ term|paddleball\ credit\ benefits\ every\ term|paddleball\ credit\ benefit\ each\ term|paddleball\ credit\ benefits\ each\ term|paddleball\ credit\ benefit\ per\ term|paddleball\ credit\ benefits\ per\ term|join\ paddleball\ credit\ benefit|join\ paddleball\ credit\ benefits|try\ paddleball\ credit\ benefit|try\ paddleball\ credit\ benefits|book\ paddleball\ credit\ benefit|book\ paddleball\ credit\ benefits|reserve\ paddleball\ credit\ benefit|reserve\ paddleball\ credit\ benefits|schedule\ paddleball\ credit\ benefit|schedule\ paddleball\ credit\ benefits|attend\ paddleball\ credit\ benefit|attend\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ \&\ prizes|paddleball\ credit\ benefits\ \&\ prizes|paddleball\ credit\ benefit\ \+\ prizes|paddleball\ credit\ benefits\ \+\ prizes|paddleball\ credit\ benefit\ \&\ gifts|paddleball\ credit\ benefits\ \&\ gifts|paddleball\ credit\ benefit\ \+\ gifts|paddleball\ credit\ benefits\ \+\ gifts|paddleball\ credit\ benefit\ \&\ treats|paddleball\ credit\ benefits\ \&\ treats|paddleball\ credit\ benefit\ \+\ treats|paddleball\ credit\ benefits\ \+\ treats|〔paddleball\ credit\ benefit〕|〔paddleball\ credit\ benefits〕|『paddleball\ credit\ benefit』|『paddleball\ credit\ benefits』|paddleball\ credit\ benefit_|paddleball\ credit\ benefits_|paddleball\ credit\ benefit>|paddleball\ credit\ benefits>|our\ weekly\ paddleball\ credit\ benefit|our\ weekly\ paddleball\ credit\ benefits|our\ monthly\ paddleball\ credit\ benefit|our\ monthly\ paddleball\ credit\ benefits|paddleball\ credit\ benefits\ of\ \$75|weekly\ paddleball\ credit\ benefits\ package|paddleball\ credit\ benefit\ for\ casual\ staff|paddleball\ credit\ benefits\ for\ casual\ staff|paddleball\ credit\ benefit\ for\ agency\ staff|paddleball\ credit\ benefits\ for\ agency\ staff|paddleball\ credit\ benefit\ for\ associates|paddleball\ credit\ benefits\ for\ associates|paddleball\ credit\ benefit\ for\ consultants|paddleball\ credit\ benefits\ for\ consultants|paddleball\ credit\ benefit\ for\ bar\ staff|paddleball\ credit\ benefits\ for\ bar\ staff|paddleball\ credit\ benefit\ for\ leadership|paddleball\ credit\ benefits\ for\ leadership|paddleball\ credit\ benefit\ for\ supervisors|paddleball\ credit\ benefits\ for\ supervisors|paddleball\ credit\ benefit\ of\ 200\ dollars|paddleball\ credit\ benefits\ of\ 200\ dollars|paddleball\ credit\ benefit\ for\ employees\ only|paddleball\ credit\ benefits\ for\ employees\ only|paddleball\ credit\ benefit\ up\ to\ \$50|paddleball\ credit\ benefits\ up\ to\ \$50|paddleball\ credit\ benefit\ \$50|paddleball\ credit\ benefits\ \$50|paddleball\ credit\ benefit\ \-\ free|paddleball\ credit\ benefits\ \-\ free|paddleball\ credit\ benefit\ starting\ now|paddleball\ credit\ benefits\ starting\ now|unlimited\ paddleball\ credit\ benefit|unlimited\ paddleball\ credit\ benefits|unlimited\ paddleball\ credit\ benefit\ program|full\ paddleball\ credit\ benefit|full\ paddleball\ credit\ benefits|full\ paddleball\ credit\ benefit\ program|comprehensive\ paddleball\ credit\ benefit|comprehensive\ paddleball\ credit\ benefits|comprehensive\ paddleball\ credit\ benefit\ program|onsite\ paddleball\ credit\ benefit|onsite\ paddleball\ credit\ benefits|onsite\ paddleball\ credit\ benefit\ program|on\-site\ paddleball\ credit\ benefit|on\-site\ paddleball\ credit\ benefits|on\-site\ paddleball\ credit\ benefit\ program|paddleball\ credit\ benefit\ programme|paddleball\ credit\ benefits\ programme|paddleball\ credit\ benefit\ programmes|paddleball\ credit\ benefit\ \(annual\)|paddleball\ credit\ benefits\ \(annual\)|paddleball\ credit\ benefit\ covered|paddleball\ credit\ benefits\ covered|paddleball\ credit\ benefit\ upon\ joining|paddleball\ credit\ benefits\ upon\ joining|paddleball\ credit\ benefit\ on\ joining|paddleball\ credit\ benefit\ when\ you\ join|paddleball\ credit\ benefit\ program:|paddleball\ credit\ benefit\ program\?|paddleball\ credit\ benefits\ program:|\*\*paddleball\ credit\ benefit\ program\*\*|\*paddleball\ credit\ benefit\ program\*|paddleball\ credit\ benefit\ deals|paddleball\ credit\ benefit\ offers|paddleball\ credit\ benefits\ deals|paddleball\ credit\ benefits\ offers|paddleball\ credit\ benefit\ included\?|paddleball\ credit\ benefits\ included\?|paddleball\ credit\ benefit\ guaranteed|paddleball\ credit\ benefits\ guaranteed|paddleball\ credit\ benefit\ on\ us|paddleball\ credit\ benefits\ on\ us|paddleball\ credit\ benefit\ too|paddleball\ credit\ benefits\ too|paddleball\ credit\ benefit\ in\ pay|paddleball\ credit\ benefits\ in\ pay|paddleball\ credit\ benefit\ \(level\ 2\)|paddleball\ credit\ benefits\ \(level\ 2\)|paddleball\ credit\ benefit\ level\ 2|paddleball\ credit\ benefits\ level\ 2|paddleball\ credit\ benefit\ \(level\ 3\)|paddleball\ credit\ benefit\ level\ 3|paddleball\ credit\ benefit\ \(optional\)|paddleball\ credit\ benefits\ \(optional\)|paddleball\ credit\ benefit\ \(voluntary\)|paddleball\ credit\ benefits\ \(voluntary\)|paddleball\ credit\ benefit\ \(elective\)|paddleball\ credit\ benefits\ \(elective\)|paddleball\ credit\ benefit\ \(extra\)|paddleball\ credit\ benefits\ \(extra\)|paddleball\ credit\ benefit\ \(bonus\)|paddleball\ credit\ benefits\ \(bonus\)|paddleball\ credit\ benefit\ \(additional\)|paddleball\ credit\ benefits\ \(additional\)|paddleball\ credit\ benefit\ \(available\)|paddleball\ credit\ benefits\ \(available\)|paddleball\ credit\ benefit\ \(offered\)|paddleball\ credit\ benefits\ \(offered\)|paddleball\ credit\ benefit\ \(provided\)|paddleball\ credit\ benefits\ \(provided\)|paddleball\ credit\ benefit\ \(complimentary\)|paddleball\ credit\ benefits\ \(complimentary\)|paddleball\ credit\ benefit\ \(free\ of\ charge\)|paddleball\ credit\ benefits\ \(free\ of\ charge\)|paddleball\ credit\ benefit\ \(at\ no\ cost\)|paddleball\ credit\ benefits\ \(at\ no\ cost\)|paddleball\ credit\ benefit\ \(where\ applicable\)|paddleball\ credit\ benefits\ \(where\ applicable\)|paddleball\ credit\ benefit\ \(subject\ to\ availability\)|paddleball\ credit\ benefits\ \(subject\ to\ availability\)|paddleball\ credit\ benefit\ \(terms\ apply\)|paddleball\ credit\ benefits\ \(terms\ apply\)|paddleball\ credit\ benefit\ optional|paddleball\ credit\ benefits\ optional|optional\ paddleball\ credit\ benefit|optional\ paddleball\ credit\ benefits|paddleball\ credit\ optional\ benefit|paddleball\ credit\ optional\ benefits|paddleball\ credit\ benefit\ as\ an\ extra|paddleball\ credit\ benefits\ as\ an\ extra|paddleball\ credit\ benefit\ as\ a\ bonus|paddleball\ credit\ benefits\ as\ a\ bonus|paddleball\ credit\ benefit\ where\ applicable|paddleball\ credit\ benefits\ where\ applicable|paddleball\ credit\ benefit\ subject\ to\ availability|paddleball\ credit\ benefits\ subject\ to\ availability|paddleball\ credit\ benefit\ terms\ apply|paddleball\ credit\ benefits\ terms\ apply|paddleball\ credit\ benefit\ at\ no\ extra\ cost|paddleball\ credit\ benefits\ at\ no\ extra\ cost|paddleball\ credit\ benefit\ free\ of\ charge|paddleball\ credit\ benefits\ free\ of\ charge|paddleball\ credit\ benefit\ at\ no\ charge|paddleball\ credit\ benefits\ at\ no\ charge|paddleball\ credit\ benefit\ as\ part\ of\ compensation|paddleball\ credit\ benefits\ as\ part\ of\ compensation|paddleball\ credit\ benefit\ available\ now|paddleball\ credit\ benefits\ available\ now|paddleball\ credit\ benefit\ to\ employees|paddleball\ credit\ benefits\ to\ employees|paddleball\ credit\ benefit\ offering|paddleball\ credit\ benefits\ offering|paddleball\ credit\ benefit\ as\ well|paddleball\ credit\ benefits\ as\ well|paddleball\ credit\ benefit\ daily|paddleball\ credit\ benefits\ daily|paddleball\ credit\ benefit\ at\ work|paddleball\ credit\ benefits\ at\ work|paddleball\ credit\ benefit\ on\ site|paddleball\ credit\ benefits\ on\ site|paddleball\ credit\ benefit\ program\ at\ work|paddleball\ credit\ benefit\ program\ on\ site|paddleball\ credit\ benefit—included|paddleball\ credit\ benefits—included|paddleball\ credit\ benefit\ \&\ program|paddleball\ credit\ benefits\ \&\ program|paddleball\ credit\ benefit\ \(no\ cost\)|paddleball\ credit\ benefits\ \(no\ cost\)|paddleball\ credit\ benefit\ for\ the\ season|paddleball\ credit\ benefits\ for\ the\ season|paddleball\ credit\ benefit\ annual|paddleball\ credit\ benefits\ annual|eligible\ for\ paddleball\ credit\ benefit|eligible\ for\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ eligible|paddleball\ credit\ benefits\ eligible|free\ paddleball\ credit\ benefit\ \(optional\)|free\ paddleball\ credit\ benefits\ \(optional\)|paddleball\ credit\ benefit\ \(perk\)|paddleball\ credit\ benefits\ \(perk\)|paddleball\ credit\ benefit\ \(yearly\)|paddleball\ credit\ benefits\ \(yearly\)|paddleball\ credit\ benefit\ \(seasonal\)|paddleball\ credit\ benefits\ \(seasonal\)|paddleball\ credit\ benefit\ \(unlimited\)|paddleball\ credit\ benefits\ \(unlimited\)|paddleball\ credit\ benefit\ \(for\ all\)|paddleball\ credit\ benefits\ \(for\ all\)|paddleball\ credit\ benefit\ \(season\)|paddleball\ credit\ benefits\ \(season\)|paddleball\ credit\ benefit\ for\ cousin|paddleball\ credit\ benefits\ for\ cousin|paddleball\ credit\ benefit\ for\ son|paddleball\ credit\ benefits\ for\ son|paddleball\ credit\ benefit\ for\ daughter|paddleball\ credit\ benefits\ for\ daughter|paddleball\ credit\ benefit\ for\ brother|paddleball\ credit\ benefits\ for\ brother|paddleball\ credit\ benefit\ for\ sister|paddleball\ credit\ benefits\ for\ sister|paddleball\ credit\ benefit\ for\ husband|paddleball\ credit\ benefits\ for\ husband|paddleball\ credit\ benefit\ for\ wife|paddleball\ credit\ benefits\ for\ wife|paddleball\ credit\ benefit\ for\ niece|paddleball\ credit\ benefits\ for\ niece|paddleball\ credit\ benefit\ for\ nephew|paddleball\ credit\ benefits\ for\ nephew|paddleball\ credit\ benefit\ for\ uncle|paddleball\ credit\ benefits\ for\ uncle|paddleball\ credit\ benefit\ for\ aunt|paddleball\ credit\ benefits\ for\ aunt|paddleball\ credit\ benefit\ for\ grandchild|paddleball\ credit\ benefits\ for\ grandchild|paddleball\ credit\ benefit\ for\ sibling|paddleball\ credit\ benefits\ for\ sibling|paddleball\ credit\ benefit\ for\ parent|paddleball\ credit\ benefits\ for\ parent|paddleball\ credit\ benefit\ for\ mother|paddleball\ credit\ benefits\ for\ mother|paddleball\ credit\ benefit\ for\ father|paddleball\ credit\ benefits\ for\ father|paddleball\ credit\ benefit\ for\ child|paddleball\ credit\ benefits\ for\ child|paddleball\ credit\ benefit\ for\ spouse|paddleball\ credit\ benefits\ for\ spouse|paddleball\ credit\ benefit\ for\ partner|paddleball\ credit\ benefits\ for\ partner|paddleball\ credit\ benefit\ for\ dependent|paddleball\ credit\ benefits\ for\ dependent|paddleball\ credit\ benefit\ for\ retiree|paddleball\ credit\ benefits\ for\ retiree|paddleball\ credit\ benefit\ for\ veteran|paddleball\ credit\ benefits\ for\ veteran|paddleball\ credit\ benefit\ for\ senior|paddleball\ credit\ benefits\ for\ senior|paddleball\ credit\ benefit\ for\ grandparent|paddleball\ credit\ benefits\ for\ grandparent|paddleball\ credit\ benefit\ for\ toddler|paddleball\ credit\ benefits\ for\ toddler|paddleball\ credit\ benefit\ for\ infant|paddleball\ credit\ benefits\ for\ infant|paddleball\ credit\ benefit\ for\ baby|paddleball\ credit\ benefits\ for\ baby|paddleball\ credit\ benefit\ for\ teen|paddleball\ credit\ benefits\ for\ teen|paddleball\ credit\ benefit\ for\ teenager|paddleball\ credit\ benefits\ for\ teenager|paddleball\ credit\ benefit\ for\ adult|paddleball\ credit\ benefits\ for\ adult|paddleball\ credit\ benefit\ for\ woman|paddleball\ credit\ benefits\ for\ woman|paddleball\ credit\ benefit\ for\ man|paddleball\ credit\ benefits\ for\ man|paddleball\ credit\ benefit\ for\ girl|paddleball\ credit\ benefits\ for\ girl|paddleball\ credit\ benefit\ for\ boy|paddleball\ credit\ benefits\ for\ boy|paddleball\ credit\ benefit\ for\ your\ family|paddleball\ credit\ benefits\ for\ your\ family|paddleball\ credit\ benefit\ for\ family|paddleball\ credit\ benefits\ for\ family|paddleball\ credit\ benefit\ for\ your\ friends|paddleball\ credit\ benefits\ for\ your\ friends|paddleball\ credit\ benefit\ program\ included|paddleball\ credit\ benefits\ program\ included|paddleball\ credit\ benefit\ package\ included|paddleball\ credit\ benefits\ package\ included|paddleball\ credit\ benefit\ plan\ included|paddleball\ credit\ benefits\ plan\ included|paddleball\ credit\ benefit\ for\ coworkers|paddleball\ credit\ benefits\ for\ coworkers|paddleball\ credit\ benefit\ for\ co\-workers|paddleball\ credit\ benefits\ for\ co\-workers|paddleball\ credit\ benefit\ for\ coworker|paddleball\ credit\ benefits\ for\ coworker|paddleball\ credit\ benefit\ tomorrow|paddleball\ credit\ benefits\ tomorrow|paddleball\ credit\ benefit\ forever|paddleball\ credit\ benefits\ forever|paddleball\ credit\ benefit\ plus|paddleball\ credit\ benefits\ plus|paddleball\ credit\ benefit\ tonight|paddleball\ credit\ benefits\ tonight|paddleball\ credit\ benefit\ always|paddleball\ credit\ benefits\ always|paddleball\ credit\ benefit\ gym|paddleball\ credit\ benefits\ gym|paddleball\ credit\ benefit\ \(gym\)|paddleball\ credit\ benefits\ \(gym\)|paddleball\ credit\ benefit\ for\ friend|paddleball\ credit\ benefits\ for\ friend|paddleball\ credit\ benefit\ for\ friends|paddleball\ credit\ benefits\ for\ friends|paddleball\ credit\ benefit\ for\ grandma|paddleball\ credit\ benefits\ for\ grandma|paddleball\ credit\ benefit\ for\ grandpa|paddleball\ credit\ benefits\ for\ grandpa|paddleball\ credit\ benefit\ for\ roommate|paddleball\ credit\ benefits\ for\ roommate|paddleball\ credit\ benefit\ for\ boyfriend|paddleball\ credit\ benefits\ for\ boyfriend|paddleball\ credit\ benefit\ for\ girlfriend|paddleball\ credit\ benefits\ for\ girlfriend|paddleball\ credit\ benefit\ of\ \$650|paddleball\ credit\ benefits\ of\ \$650|paddleball\ credit\ benefit\ worth\ \$650|paddleball\ credit\ benefits\ worth\ \$650|paddleball\ credit\ benefit\ up\ to\ \$650|paddleball\ credit\ benefits\ up\ to\ \$650|paddleball\ credit\ benefit\ \$650|paddleball\ credit\ benefits\ \$650|paddleball\ credit\ benefit\ of\ \$750|paddleball\ credit\ benefits\ of\ \$750|paddleball\ credit\ benefit\ worth\ \$750|paddleball\ credit\ benefits\ worth\ \$750|paddleball\ credit\ benefit\ up\ to\ \$750|paddleball\ credit\ benefits\ up\ to\ \$750|paddleball\ credit\ benefit\ \$750|paddleball\ credit\ benefits\ \$750|paddleball\ credit\ benefit\ of\ \$850|paddleball\ credit\ benefits\ of\ \$850|paddleball\ credit\ benefit\ worth\ \$850|paddleball\ credit\ benefits\ worth\ \$850|paddleball\ credit\ benefit\ up\ to\ \$850|paddleball\ credit\ benefits\ up\ to\ \$850|paddleball\ credit\ benefit\ \$850|paddleball\ credit\ benefits\ \$850|paddleball\ credit\ benefit\ \(pool\)|paddleball\ credit\ benefits\ \(pool\)|paddleball\ credit\ benefit\ \(court\)|paddleball\ credit\ benefits\ \(court\)|paddleball\ credit\ benefit\ \(field\)|paddleball\ credit\ benefits\ \(field\)|paddleball\ credit\ benefit\ \(track\)|paddleball\ credit\ benefits\ \(track\)|paddleball\ credit\ benefit\ \(rink\)|paddleball\ credit\ benefits\ \(rink\)|paddleball\ credit\ benefit\ \(studio\)|paddleball\ credit\ benefits\ \(studio\)|paddleball\ credit\ benefit"|paddleball\ credit\ benefits"|paddleball\ credit\ benefit'|paddleball\ credit\ benefits'|paddleball\ credit\ benefit\]|paddleball\ credit\ benefits\]|paddleball\ credit\ benefit\}|paddleball\ credit\ benefits\}|paddleball\ credit\ benefit”|paddleball\ credit\ benefits”|paddleball\ credit\ benefit’|paddleball\ credit\ benefits’|paddleball\ credit\ benefit»|paddleball\ credit\ benefits»|employer\ paddleball\ credit\ benefit|employer\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ paid|paddleball\ credit\ benefits\ paid|paddleball\ credit\ benefit\ quarterly|paddleball\ credit\ benefits\ quarterly|paddleball\ credit\ benefit\ 2x\ a\ month|paddleball\ credit\ benefits\ 2x\ a\ month|paddleball\ credit\ benefit\ 2x\ per\ month|paddleball\ credit\ benefits\ 2x\ per\ month|paddleball\ credit\ benefit\ 2x\ monthly|paddleball\ credit\ benefits\ 2x\ monthly|\-\ paddleball\ credit\ benefit|\-\ paddleball\ credit\ benefits|•\ paddleball\ credit\ benefit|•\ paddleball\ credit\ benefits|·\ paddleball\ credit\ benefit|·\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ —|paddleball\ credit\ benefits\ —|paddleball\ credit\ benefit\ •|paddleball\ credit\ benefits\ •|paddleball\ credit\ benefit\ \(sauna\)|paddleball\ credit\ benefits\ \(sauna\)|paddleball\ credit\ benefit\ \(spa\)|paddleball\ credit\ benefits\ \(spa\)|paddleball\ credit\ benefit\ sauna|paddleball\ credit\ benefits\ sauna|paddleball\ credit\ benefit\ spa|paddleball\ credit\ benefits\ spa|paddleball\ credit\ benefit\ for\ pets|paddleball\ credit\ benefits\ for\ pets|paddleball\ credit\ benefit\ for\ pet|paddleball\ credit\ benefits\ for\ pet|paddleball\ credit\ benefit\ plus\ perks|paddleball\ credit\ benefits\ plus\ perks|paddleball\ credit\ benefit\ plus\ benefits|paddleball\ credit\ benefits\ plus\ benefits|paddleball\ credit\ benefit\ plus\ extras|paddleball\ credit\ benefits\ plus\ extras|paddleball\ credit\ benefit\ plus\ rewards|paddleball\ credit\ benefits\ plus\ rewards|paddleball\ credit\ benefit\ plus\ bonuses|paddleball\ credit\ benefits\ plus\ bonuses|paddleball\ credit\ benefit\ of\ \$450|paddleball\ credit\ benefits\ of\ \$450|paddleball\ credit\ benefit\ worth\ \$450|paddleball\ credit\ benefits\ worth\ \$450|paddleball\ credit\ benefit\ up\ to\ \$450|paddleball\ credit\ benefits\ up\ to\ \$450|paddleball\ credit\ benefit\ \$450|paddleball\ credit\ benefits\ \$450|paddleball\ credit\ benefit\ of\ \$550|paddleball\ credit\ benefits\ of\ \$550|paddleball\ credit\ benefit\ worth\ \$550|paddleball\ credit\ benefits\ worth\ \$550|paddleball\ credit\ benefit\ up\ to\ \$550|paddleball\ credit\ benefits\ up\ to\ \$550|paddleball\ credit\ benefit\ \$550|paddleball\ credit\ benefits\ \$550|paddleball\ credit\ benefit\ of\ \$350|paddleball\ credit\ benefits\ of\ \$350|paddleball\ credit\ benefit\ worth\ \$350|paddleball\ credit\ benefits\ worth\ \$350|paddleball\ credit\ benefit\ up\ to\ \$350|paddleball\ credit\ benefits\ up\ to\ \$350|paddleball\ credit\ benefit\ \$350|paddleball\ credit\ benefits\ \$350|\$350\ paddleball\ credit\ benefit|\$350\ paddleball\ credit\ benefits|up\ to\ \$350\ paddleball\ credit\ benefit|up\ to\ \$350\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ of\ \$1050|paddleball\ credit\ benefits\ of\ \$1050|paddleball\ credit\ benefit\ worth\ \$1050|paddleball\ credit\ benefits\ worth\ \$1050|paddleball\ credit\ benefit\ up\ to\ \$1050|paddleball\ credit\ benefits\ up\ to\ \$1050|paddleball\ credit\ benefit\ \$1050|paddleball\ credit\ benefits\ \$1050|\$1050\ paddleball\ credit\ benefit|\$1050\ paddleball\ credit\ benefits|up\ to\ \$1050\ paddleball\ credit\ benefit|up\ to\ \$1050\ paddleball\ credit\ benefits|paddleball\ credit\ benefit\ for\ dogs|paddleball\ credit\ benefits\ for\ dogs|paddleball\ credit\ benefit\ for\ cats|paddleball\ credit\ benefits\ for\ cats|paddleball\ credit\ benefit\ for\ pet\ owners|paddleball\ credit\ benefits\ for\ pet\ owners|paddleball\ credit\ benefit\ \(dogs\)|paddleball\ credit\ benefits\ \(dogs\)|paddleball\ credit\ benefit\ \(cats\)|paddleball\ credit\ benefits\ \(cats\)|paddleball\ credit\ benefit\ 3x\ a\ month|paddleball\ credit\ benefits\ 3x\ a\ month|paddleball\ credit\ benefit\ 3x\ per\ month|paddleball\ credit\ benefits\ 3x\ per\ month|paddleball\ credit\ benefit\ 3x\ monthly|paddleball\ credit\ benefits\ 3x\ monthly|paddleball\ credit\ benefit\ twice\ per\ month|paddleball\ credit\ benefits\ twice\ per\ month|paddleball\ credit\ benefit\ once\ per\ month|paddleball\ credit\ benefits\ once\ per\ month|paddleball\ credit\ benefit\ for\ teams|paddleball\ credit\ benefits\ for\ teams|paddleball\ credit\ benefit\ for\ the\ teams|paddleball\ credit\ benefits\ for\ the\ teams|paddleball\ credit\ benefit\ payment|paddleball\ credit\ benefits\ payment|paddleball\ credit\ benefit\ payments|paddleball\ credit\ benefits\ payments|paddleball\ credit\ benefit\ contribution|paddleball\ credit\ benefits\ contribution|paddleball\ credit\ benefit\ contributions|paddleball\ credit\ benefits\ contributions|paddleball\ credit\ benefit\ program\ \$400|paddleball\ credit\ benefits\ program\ \$400|paddleball\ credit\ benefit\ package\ \$400|paddleball\ credit\ benefits\ package\ \$400|paddleball\ credit\ benefit\ plan\ \$400|paddleball\ credit\ benefits\ plan\ \$400|paddleball\ credit\ benefit\ program\ worth\ \$400|paddleball\ credit\ benefits\ program\ worth\ \$400|paddleball\ credit\ benefit\ package\ worth\ \$400|paddleball\ credit\ benefits\ package\ worth\ \$400|free\ paddleball\ credit\ benefit\ \$400|free\ paddleball\ credit\ benefits\ \$400|paddleball\ credit\ benefit\ for\ staff\?|paddleball\ credit\ benefits\ for\ staff\?|paddleball\ credit\ benefit\ for\ employees\?|paddleball\ credit\ benefits\ for\ employees\?|paddleball\ credit\ benefit\ for\ staff:|paddleball\ credit\ benefits\ for\ staff:|paddleball\ credit\ benefit\ for\ employees:|paddleball\ credit\ benefits\ for\ employees:|paddleball\ credit\ benefit\ for\ team\?|paddleball\ credit\ benefits\ for\ team\?|paddleball\ credit\ benefit\ for\ teams\?|paddleball\ credit\ benefits\ for\ teams\?|paddleball\ credit\ benefits\ for\ directors|paddleball\ credit\ benefits\ on\ joining|the\ paddleball\ credit\ benefits\ for\ employees|paddleball\ credit\ benefits\ package\ provided|paddleball\ credit\ benefits\ for\ gig\ workers|paddleball\ credit\ benefits\ worth\ \$200|paddleball\ credit\ benefits\ program\ on\ site|paddleball\ credit\ benefit\ \$250|paddleball\ credit\ benefit\ for\ ferrets|paddleball\ credit\ benefits\ for\ ferrets|paddleball\ credit\ benefit\ administration|paddleball\ credit\ benefits\ administration|paddleball\ credit\ benefit\ provided\ monthly|paddleball\ credit\ benefits\ provided\ monthly|paddleball\ credit\ benefits\ for\ nurses|paddleball\ credit\ benefits\ for\ drivers|paddleball\ credit\ benefit\ for\ all\ nurses|paddleball\ credit\ benefits\ for\ all\ nurses|paddleball\ credit\ benefit\ of\ \$12345|paddleball\ credit\ benefits\ of\ \$12345|paddleball\ credit\ benefit\ worth\ \$12345|paddleball\ credit\ benefits\ worth\ \$12345|paddleball\ credit\ benefit\ up\ to\ \$12345|paddleball\ credit\ benefits\ up\ to\ \$12345|paddleball\ credit\ benefit\ \$12345|paddleball\ credit\ benefits\ \$12345|\$12345\ paddleball\ credit\ benefit|\$12345\ paddleball\ credit\ benefits|up\ to\ \$12345\ paddleball\ credit\ benefit|up\ to\ \$12345\ paddleball\ credit\ benefits|a\ paddleball\-credit\-benefits|a\ paddleball\-credit\-benefit\ program|a\ paddleball\-credit\-benefits\ program|a\ paddleball\-credit\-benefit\ plan|a\ paddleball\-credit\-benefits\ plan|a\ paddleball\-credit\-benefit\ package|a\ paddleball\-credit\-benefits\ package|the\ paddleball\-credit\-benefit\ program|the\ paddleball\-credit\-benefits\ program|the\ paddleball\-credit\-benefit\ plan|the\ paddleball\-credit\-benefits\ plan|the\ paddleball\-credit\-benefit\ package|the\ paddleball\-credit\-benefits\ package|complimentary\ paddleball\ credit\ benefit\ for\ volunteers|complimentary\ paddleball\ credit\ benefits\ for\ volunteers|complimentary\ paddleball\ credit\ benefit\ for\ dependents|complimentary\ paddleball\ credit\ benefits\ for\ dependents|complimentary\ paddleball\ credit\ benefit\ for\ staff|complimentary\ paddleball\ credit\ benefits\ for\ staff|complimentary\ paddleball\ credit\ benefit\ for\ employees|complimentary\ paddleball\ credit\ benefits\ for\ employees|complimentary\ paddleball\-credit\-benefit|complimentary\ paddleball\-credit\-benefits|yearly\ paddleball\ credit\ benefit\ for\ volunteers|yearly\ paddleball\ credit\ benefits\ for\ volunteers|yearly\ paddleball\ credit\ benefit\ for\ dependents|yearly\ paddleball\ credit\ benefits\ for\ dependents|yearly\ paddleball\ credit\ benefit\ for\ staff|yearly\ paddleball\ credit\ benefits\ for\ staff|yearly\ paddleball\ credit\ benefit\ for\ employees|yearly\ paddleball\ credit\ benefits\ for\ employees|yearly\ paddleball\-credit\-benefit|yearly\ paddleball\-credit\-benefits|paddleball\ credit\ benefit\ for\ all\ volunteers|paddleball\ credit\ benefits\ for\ all\ volunteers|paddleball\ credit\ benefit\ for\ all\ dependents|paddleball\ credit\ benefits\ for\ all\ dependents|paddleball\ credit\ benefit\ program\ for\ volunteers|paddleball\ credit\ benefits\ program\ for\ volunteers|paddleball\ credit\ benefit\ program\ for\ dependents|paddleball\ credit\ benefits\ program\ for\ dependents|paddleball\ credit\ benefit\ plan\ for\ volunteers|paddleball\ credit\ benefits\ plan\ for\ volunteers|paddleball\ credit\ benefit\ plan\ for\ dependents|paddleball\ credit\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
