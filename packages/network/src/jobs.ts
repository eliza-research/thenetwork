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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:innebandy\ pass\ benefit|innebandy\ pass\ benefit\ program|innebandy\ pass\ provided\ benefit|innebandy\ pass\ allowance\ benefit|innebandy\ pass\ stipend\ benefit|innebandy\ pass\ coverage\ benefit|innebandy\ pass\ perk\ benefit\ program|innebandy\ pass\ access\ benefit\ program|innebandy\ pass\ benefit\ provided|employee\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\ program\ provided|innebandy\ pass\ benefits|innebandy\ pass\ benefit\ included|innebandy\ pass\ benefit\ package|includes\ innebandy\ pass\ benefit|free\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\-program|innebandy\-pass\ benefit\-program|innebandy\ pass\ benefit\ plan|innebandy\ pass\ benefit\ offered|innebandy\ pass\ benefits\ program|innebandy\ pass\-benefit|innebandy\-pass\ benefit|innebandy\-pass\-benefit|innebandy\ pass\-benefit\ program|innebandy\ pass\ benefits\ package|employee\ innebandy\ pass\ benefits|innebandy\ pass\ benefits\ included|innebandy\-pass\ benefits|innebandy\ pass\ benefits\ plan|innebandy\ pass\ benefits\ offered|includes\ innebandy\ pass\ benefits|free\ innebandy\ pass\ benefits|a\ innebandy\ pass\ benefit|the\ innebandy\ pass\ benefit|\(innebandy\ pass\ benefit\)|innebandy\ pass\ benefit\?|innebandy\ pass\ benefit:|innebandy\ pass\ benefits\ program\ provided|innebandy–pass\ benefit|a\ innebandy\ pass\ benefits|the\ innebandy\ pass\ benefits|free\ innebandy\ pass\ benefits\ program|includes\ innebandy\ pass\ benefit\ program|free\ innebandy\ pass\ benefit\ program|innebandy\ pass\ benefit\ available|innebandy\ pass\ benefits\ available|employee\ innebandy\ pass\ benefits\ program|our\ innebandy\ pass\ benefit|with\ innebandy\ pass\ benefit|innebandy\ pass–benefit|innebandy\ pass\ benefit\ for\ employees|innebandy\ pass\ benefits\ for\ employees|innebandy\ pass\ benefit\ for\ all\ employees|innebandy\ pass\ benefit\ for\ staff|innebandy\ pass\ benefits\ for\ staff|innebandy\ pass\ benefit\ for\ all\ staff|innebandy\ pass\ benefits\ for\ all\ staff|innebandy—pass\ benefit|innebandy\ pass—benefit|innebandy—pass\ benefits|innebandy\ pass—benefits|innebandy–pass\ benefits|innebandy\ pass–benefits|innebandy\ pass\-benefits|innebandy\-pass\-benefits|innebandy\ pass\-benefits\ program|innebandy\-pass\ benefits\ program|innebandy\ pass\ benefits\ for\ all\ employees|innebandy\-pass\ benefit\ program|innebandy\-pass\ benefit\ plan|innebandy\-pass\ benefits\ plan|innebandy\ pass\ benefit\ programs|innebandy\ pass\ benefits\ programs|innebandy\ pass\ benefits\-program|innebandy–pass\ benefit\ program|innebandy—pass\ benefit\ program|a\ innebandy\ pass\ benefit\ program|the\ innebandy\ pass\ benefit\ program|a\ innebandy\ pass\ benefits\ program|innebandy–pass–benefit|innebandy–pass–benefits|innebandy—pass—benefit|innebandy\ pass\ benefit\ for\ team|innebandy\ pass\ benefits\ for\ team|innebandy\ pass\ benefit\ for\ the\ team|innebandy\ pass\ benefits\ for\ the\ team|including\ innebandy\ pass\ benefit|including\ innebandy\ pass\ benefits|includes\ a\ innebandy\ pass\ benefit|includes\ the\ innebandy\ pass\ benefit|including\ a\ innebandy\ pass\ benefit|including\ the\ innebandy\ pass\ benefit|your\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\ packages|innebandy\ pass\ benefit\ plans|innebandy\ pass\ benefits\ packages|innebandy\ pass\ benefits\ plans|innebandy\ pass\ benefit\ for\ everyone|innebandy\ pass\ benefits\ for\ everyone|innebandy\ pass\ benefit\ for\ members|innebandy\ pass\ benefit\ for\ workers|innebandy—pass—benefits|innebandy\ pass\ benefit\ for\ team\ members|innebandy\ pass\ benefits\ for\ team\ members|innebandy\ pass\ benefit\ for\ colleagues|innebandy\ pass\ benefits\ for\ colleagues|innebandy\ pass\ benefit\ for\ teammates|innebandy\ pass\ benefits\ for\ teammates|innebandy\ pass\ benefits\ for\ workers|innebandy\ pass\ benefit\ for\ all\ workers|innebandy\ pass\ benefit\ for\ personnel|innebandy\ pass\ benefits\ for\ personnel|innebandy\ pass\ benefits\ for\ all\ workers|innebandy\ pass\ benefit\ for\ all\ teammates|innebandy\ pass\ benefit\ for\ all\ personnel|innebandy\ pass\ benefits\ for\ all\ members|innebandy\ pass\ benefit\ for\ all\ members|innebandy\ pass\ benefit\ program\ for\ employees|innebandy\ pass\ benefits\ program\ for\ employees|innebandy\ pass\ benefit\ plan\ for\ staff|innebandy\ pass\ benefits\ plan\ for\ staff|innebandy\ pass\ benefit\ program\ for\ staff|innebandy\ pass\ benefit\ plan\ for\ employees|innebandy\ pass\ benefits\ program\ for\ staff|innebandy\ pass\ benefits\ plan\ for\ employees|innebandy\ pass\ benefit\ for\ our\ staff|innebandy\ pass\ benefits\ for\ our\ staff|innebandy\ pass\ benefit\ for\ our\ team|innebandy\ pass\ benefits\ for\ our\ team|innebandy\ pass\ benefit\ for\ our\ employees|employee\ innebandy\ pass\ benefit\ program|employee\ innebandy\ pass\ benefit\ plan|employees\ innebandy\ pass\ benefit\ program|staff\ innebandy\ pass\ benefit\ program|monthly\ innebandy\ pass\ benefit|monthly\ innebandy\ pass\ benefits|monthly\ innebandy\ pass\ benefit\ program|monthly\ innebandy\ pass\ benefits\ program|monthly\ innebandy\ pass\ benefit\ plan|monthly\ innebandy\ pass\ benefits\ plan|free\ innebandy\ pass\ benefit\ plan|free\ innebandy\ pass\ benefits\ plan|innebandy\ pass\ benefit\ plan\ provided|innebandy\ pass\ benefits\ plan\ provided|innebandy\ pass\ benefit\ package\ provided|our\ innebandy\ pass\ benefits|innebandy\-pass\ benefit\ for\ staff|innebandy\-pass\ benefits\ for\ staff|innebandy\-pass\ benefit\ for\ employees|innebandy\-pass\ benefit\ for\ team|innebandy\-pass\ benefit\ for\ all\ employees|innebandy\-pass\ benefit\ for\ all\ staff|innebandy\ pass\ benefit\ for\ contractors|innebandy\ pass\ benefits\ for\ contractors|innebandy\ pass\ benefit\ scheme|innebandy\ pass\ benefits\ scheme|a\ innebandy\-pass\-benefit|a\ innebandy\-pass\ benefit|a\ innebandy\ pass\-benefit|the\ innebandy\-pass\-benefit|the\ innebandy\-pass\ benefits|the\ innebandy\ pass\-benefits|the\ innebandy\-pass\-benefits|innebandy\-pass\ benefits\ programs|innebandy\-pass\-benefits\ programs|innebandy\ pass\-benefits\ programs|annual\ innebandy\ pass\ benefit|annual\ innebandy\ pass\ benefits|annual\ innebandy\ pass\ benefit\ program|annual\ innebandy\ pass\ benefit\ plan|innebandy\ pass\ benefit\ for\ interns|innebandy\ pass\ benefits\ for\ interns|innebandy\ pass\ benefit\ program\ for\ interns|generous\ innebandy\ pass\ benefit|generous\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ for\ you|innebandy\ pass\ benefits\ for\ you|with\ a\ innebandy\ pass\ benefit|with\ a\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ program\ for\ team|innebandy\ pass\ benefits\ program\ for\ team|innebandy\ pass\ benefit\ plan\ for\ team|innebandy\ pass\ benefits\ plan\ for\ team|innebandy\ pass\ benefit\ program\ for\ the\ team|innebandy\ pass\ benefit\ plan\ for\ the\ team|innebandy\ pass\ benefit\ program\ for\ our\ team|innebandy\ pass\ benefit\ plan\ for\ our\ team|innebandy\ pass\ benefit\ package\ for\ team|innebandy\ pass\ benefits\ package\ for\ team|innebandy\ pass\ benefit\ programs\ for\ team|innebandy\ pass\ benefit\ plans\ for\ team|innebandy\ pass\ benefit\ for\ new\ hires|innebandy\ pass\ benefits\ for\ new\ hires|innebandy\ pass\ benefit\ program\ for\ new\ hires|quarterly\ innebandy\ pass\ benefit|quarterly\ innebandy\ pass\ benefits|quarterly\ innebandy\ pass\ benefit\ program|quarterly\ innebandy\ pass\ benefit\ plan|innebandy\ passs\ benefit|innebandy\ passs\ benefits|innebandy\ pass\ benefit\ monthly|innebandy\ pass\ benefits\ monthly|wellness\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\.\.\.|innebandy\ pass\ benefit\ program\ for\ all\ employees|innebandy\ pass\ benefit\ plan\ for\ all\ staff|innebandy\ pass\ benefit\ package\ for\ employees|innebandy\ pass\ benefit\ program\ for\ contractors|innebandy\ pass\ benefit\ scheme\ for\ employees|innebandy\ pass\ benefit\ for\ all\ team\ members|innebandy\ pass\ benefit\ available\ for\ employees|innebandy\ pass\ benefit\ included\ for\ staff|innebandy\ pass\ benefit\ stipend|innebandy\ pass\ benefit\ of\ \$100|innebandy\ pass\ benefits\ program\ for\ all\ employees|innebandy\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ innebandy\ pass\ benefit|free\ monthly\ innebandy\ pass\ benefits|monthly\ free\ innebandy\ pass\ benefit|free\ weekly\ innebandy\ pass\ benefit|free\ annual\ innebandy\ pass\ benefit|free\ quarterly\ innebandy\ pass\ benefit|weekly\ innebandy\ pass\ benefit|weekly\ innebandy\ pass\ benefits|daily\ innebandy\ pass\ benefit|daily\ innebandy\ pass\ benefits|generous\ innebandy\ pass\ benefit\ program|generous\ innebandy\ pass\ benefits\ program|generous\ innebandy\ pass\ benefit\ plan|generous\ innebandy\ pass\ benefit\ package|monthly\ innebandy\ pass\ benefit\ package|monthly\ innebandy\ pass\ benefits\ package|annual\ innebandy\ pass\ benefit\ package|quarterly\ innebandy\ pass\ benefit\ package|weekly\ innebandy\ pass\ benefit\ package|monthly\ innebandy\ pass\ stipend\ benefit|innebandy\ pass\ benefit\ entitlement|innebandy\ pass\ benefits\ entitlement|innebandy\ pass\ benefit\ offer|innebandy\ pass\ benefits\ offer|innebandy\ pass\ benefit\ perk|innebandy\ pass\ benefits\ perk|innebandy\ pass\ benefit\ available\ for\ staff|innebandy\ pass\ benefit\ \(included\)|innebandy\ pass\ benefits\ \(included\)|free\ innebandy\ pass\ benefit\ for\ staff|free\ innebandy\ pass\ benefits\ for\ staff|free\ innebandy\ pass\ benefit\ for\ employees|free\ innebandy\ pass\ benefits\ for\ employees|free\ innebandy\ pass\ benefit\ for\ team|free\ innebandy\ pass\ benefit\ for\ all\ staff|free\ innebandy\ pass\ benefit\ for\ our\ staff|free\ innebandy\ pass\ benefit\ for\ our\ team|our\ innebandy\ pass\ benefit\ program|our\ innebandy\ pass\ benefits\ program|our\ innebandy\ pass\ benefit\ plan|our\ innebandy\ pass\ benefits\ plan|our\ innebandy\ pass\ benefit\ package|our\ innebandy\ pass\ benefits\ package|your\ innebandy\ pass\ benefit\ program|your\ innebandy\ pass\ benefit\ plan|innebandy\ pass\ benefit\ for\ remote\ staff|innebandy\ pass\ benefits\ for\ remote\ staff|innebandy\ pass\ benefit\ for\ remote\ employees|innebandy\ pass\ benefits\ for\ remote\ employees|innebandy\ pass\ benefit\ for\ remote\ team|innebandy\ pass\ benefit\ for\ remote\ workers|innebandy\ pass\ benefit\ for\ remote\ team\ members|remote\ innebandy\ pass\ benefit|remote\ innebandy\ pass\ benefits|remote\ innebandy\ pass\ benefit\ program|innebandy\ pass\ benefit\ for\ hybrid\ staff|innebandy\ pass\ benefit\ for\ hybrid\ employees|hybrid\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\ for\ on\-site\ staff|staff\ innebandy\ pass\ benefit|staff\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ schemes|innebandy\ pass\ benefits\ schemes|innebandy\ pass\ benefit\ of\ \$50|innebandy\ pass\ benefits\ of\ \$50|innebandy\ pass\ benefit\ of\ \$25|innebandy\ pass\ benefit\ of\ \$200|monthly\ free\ innebandy\ pass\ benefits|free\ monthly\ innebandy\ pass\ benefit\ program|with\ innebandy\ pass\ benefits|with\ the\ innebandy\ pass\ benefit|with\ the\ innebandy\ pass\ benefits|our\ innebandy\ pass\ benefit\ for\ staff|our\ innebandy\ pass\ benefits\ for\ staff|our\ innebandy\ pass\ benefit\ for\ employees|our\ innebandy\ pass\ benefit\ for\ team|your\ innebandy\ pass\ benefit\ for\ staff|innebandy\ pass\ benefits\ provided|innebandy\ pass\ benefit\ provided\ for\ staff|weekly\ innebandy\ pass\ benefit\ program|weekly\ innebandy\ pass\ benefits\ program|weekly\ innebandy\ pass\ benefit\ plan|daily\ innebandy\ pass\ benefit\ program|innebandy\ pass\ benefit\ for\ part\-timers|innebandy\ pass\ benefits\ for\ part\-timers|innebandy\ pass\ benefit\ for\ part\-time\ staff|innebandy\ pass\ benefit\ for\ full\-time\ staff|complimentary\ innebandy\ pass\ benefit|complimentary\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ for\ vendors|innebandy\ pass\ benefits\ for\ vendors|innebandy\ pass\ benefit\ onsite|innebandy\ pass\ benefits\ onsite|innebandy\ pass\ benefit\ on\-site|innebandy\ pass\ benefit\ for\ seasonal\ staff|innebandy\ pass\ benefits\ for\ seasonal\ staff|innebandy\ pass\ benefit\ for\ temporary\ staff|innebandy\ pass\ benefits\ for\ temporary\ staff|innebandy\ pass\ benefit\ for\ contract\ staff|innebandy\ pass\ benefits\ for\ contract\ staff|innebandy\ pass\ benefits\ for\ on\-site\ staff|innebandy\ pass\ benefits\ for\ on\-site\ employees|innebandy\ pass\ benefits\ for\ hybrid\ staff|innebandy\ pass\ benefits\ for\ hybrid\ employees|innebandy\ pass\ benefit\ for\ hybrid\ team|innebandy\ pass\ benefits\ for\ hybrid\ team|innebandy\ pass\ benefits\ for\ remote\ workers|innebandy\ pass\ benefit\ for\ on\-site\ team|innebandy\ pass\ benefits\ for\ on\-site\ team|innebandy\ pass\ benefit\ for\ on\-site\ workers|innebandy\ pass\ benefits\ for\ on\-site\ workers|innebandy\ pass\ benefit\ included\ for\ everyone|innebandy\ pass\ benefits\ included\ for\ everyone|innebandy\ pass\ benefit\ \(free\)|innebandy\ pass\ benefits\ \(free\)|innebandy\ pass\ benefit\ for\ seasonal\ employees|innebandy\ pass\ benefit\ for\ temporary\ employees|seasonal\ innebandy\ pass\ benefit|temporary\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\ for\ seasonal\ workers|innebandy\ pass\ benefits\ for\ seasonal\ workers|innebandy\ pass\ benefit\ for\ contract\ workers|innebandy\ pass\ benefits\ for\ contract\ workers|innebandy\ pass\ benefit\ for\ hybrid\ workers|innebandy\ pass\ benefits\ for\ hybrid\ workers|innebandy\ pass\ benefit\ options|innebandy\ pass\ benefits\ options|innebandy\ pass\ benefit\ option|innebandy\ pass\ benefit\ for\ volunteers|innebandy\ pass\ benefits\ for\ volunteers|innebandy\ pass\ benefits\?|innebandy\ pass\ benefits:|innebandy\ pass\ benefits\.|innebandy\ pass\ benefits!|innebandy\ pass\ benefits\)|innebandy\ pass\ benefit\ included\ for\ all|employees\ innebandy\ pass\ benefit|employees\ innebandy\ pass\ benefits|a\ innebandy\ pass\ benefit\ for\ employees|a\ innebandy\ pass\ benefit\ for\ staff|the\ innebandy\ pass\ benefit\ for\ employees|the\ innebandy\ pass\ benefit\ for\ staff|innebandy\ pass\ benefit\ for\ the\ whole\ team|innebandy\ pass\ benefits\ for\ the\ whole\ team|innebandy\ pass\ benefit\ for\ everybody|innebandy\ pass\ benefits\ for\ everybody|paid\ innebandy\ pass\ benefit|paid\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ reimbursement|innebandy\ pass\ benefits\ reimbursement|innebandy\ pass\ benefit\ for\ new\ staff|innebandy\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ innebandy\ pass\ benefit|includes\ generous\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\ for\ new\ employees|innebandy\ pass\ benefits\ for\ new\ employees|innebandy\ pass\ benefit\ for\ all|innebandy\ pass\ benefits\ for\ all|innebandy\ pass\ benefit\ for\ the\ staff|innebandy\ pass\ benefits\ for\ the\ staff|innebandy\ pass\ benefit\ for\ the\ employees|innebandy\ pass\ benefits\ for\ the\ employees|innebandy\ pass\ benefit\ for\ people|innebandy\ pass\ benefits\ for\ people|innebandy\ pass\ benefit\ for\ the\ office|innebandy\ pass\ benefits\ for\ the\ office|offers\ innebandy\ pass\ benefit|offers\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ at\ no\ cost|innebandy\ pass\ benefits\ at\ no\ cost|innebandy\ pass\ benefit\ annually|innebandy\ pass\ benefits\ annually|innebandy\ pass\ benefit\ yearly|innebandy\ pass\ benefits\ yearly|innebandy\ pass\ benefit\ for\ staff\ members|innebandy\ pass\ benefits\ for\ staff\ members|innebandy\ pass\ benefit\ of\ \$75|innebandy\ pass\ benefit\ of\ \$150|innebandy\ pass\ benefit\ of\ \$1000|yearly\ innebandy\ pass\ benefit|yearly\ innebandy\ pass\ benefits|we\ offer\ a\ innebandy\ pass\ benefit|we\ offer\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\ applies|innebandy\ pass\ benefits\ apply|innebandy\ pass\ benefit\ eligibility|innebandy\ pass\ benefits\ eligibility|innebandy\ pass\ benefit\ for\ freelancers|innebandy\ pass\ benefits\ for\ freelancers|innebandy\ pass\ benefit\ for\ gig\ workers|innebandy\ pass\ benefit\ for\ shift\ workers|innebandy\ pass\ benefit\ for\ night\ staff|innebandy\ pass\ benefit\ for\ weekend\ staff|innebandy\ pass\ benefit\ for\ hourly\ staff|innebandy\ pass\ benefit\ for\ managers|innebandy\ pass\ benefit\ for\ directors|innebandy\ pass\ benefit\ for\ drivers|innebandy\ pass\ benefit\ for\ nurses|innebandy\ pass\ benefit\ for\ trainees|innebandy\ pass\ benefit\ for\ part\-time\ workers|innebandy\ pass\ benefits\ for\ part\-time\ workers|innebandy\ pass\ benefit\ for\ full\-time\ workers|innebandy\ pass\ benefits\ for\ full\-time\ workers|innebandy\ pass\ benefit\ for\ our\ contractors|innebandy\ pass\ benefits\ for\ our\ contractors|innebandy\ pass\ benefit\ of\ \$250|innebandy\ pass\ benefit\ of\ \$300|innebandy\ pass\ benefit\ worth\ \$100|innebandy\ pass\ benefit\ worth\ \$500|innebandy\ pass\ benefit\ up\ to\ \$100|innebandy\ pass\ benefits\ up\ to\ \$100|innebandy\ pass\ benefit\ \(monthly\)|innebandy\ pass\ benefits\ \(monthly\)|innebandy\ pass\ benefit\ \(remote\)|innebandy\ pass\ benefit\ \(for\ employees\)|innebandy\ pass\ benefit\ subsidy|innebandy\ pass\ benefit\ discount|innebandy\ pass\ benefit\ voucher|subsidized\ innebandy\ pass\ benefit|subsidized\ innebandy\ pass\ benefits|company\ innebandy\ pass\ benefit|company\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ –\ program|innebandy\ pass\ benefit\ –\ included|innebandy\ pass\ benefit!!|innebandy\ pass\ benefits!!|innebandy\ pass\ benefit!\?|innebandy\ pass\ benefit\ for\ students|innebandy\ pass\ benefits\ for\ students|innebandy\ pass\ benefit\ for\ learners|innebandy\ pass\ benefits\ for\ learners|innebandy\ pass\ benefit\ for\ pupils|innebandy\ pass\ benefit\ for\ teachers|innebandy\ pass\ benefit\ for\ parents|innebandy\ pass\ benefit\ for\ graduates|innebandy\ pass\ benefit\ for\ alumni|innebandy\ pass\ benefit\ for\ a\ student|student\ innebandy\ pass\ benefit|student\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ credit|innebandy\ pass\ benefits\ credit|innebandy\ pass\ benefit\ credits|innebandy\ pass\ benefit\ worth\ \$250|innebandy\ pass\ benefits\ worth\ \$250|innebandy\ pass\ benefit\ worth\ \$50|innebandy\ pass\ benefit\ worth\ \$200|innebandy\ pass\ benefit\ worth\ \$75|innebandy\ pass\ benefit\ worth\ \$150|innebandy\ pass\ benefit\ of\ \$500|innebandy\ pass\ benefits\ of\ \$500|innebandy\ pass\ benefit\ up\ to\ \$250|innebandy\ pass\ benefits\ up\ to\ \$250|innebandy\ pass\ benefit\ allowance|innebandy\ pass\ benefits\ allowance|innebandy\ pass\ benefit\ cashback|innebandy\ pass\ benefit\ rebate|innebandy\ pass\ benefit\ refund|innebandy\ pass\ benefit\-programs|innebandy\ pass\ benefits\-programs|innebandy\ pass\ benefit\-plans|innebandy\ pass\ benefit\-packages|innebandy\ pass\ benefit–program|innebandy\ pass\ benefit–programs|innebandy\ pass\ benefit–plan|innebandy\ pass\ benefit–plans|innebandy\ pass\ benefit–package|innebandy\ pass\ benefit–packages|innebandy\ pass\ benefits–program|innebandy\ pass\ benefits–programs|innebandy\ pass\ benefit—program|innebandy\ pass\ benefit—programs|innebandy\ pass\ benefit—plan|innebandy\ pass\ benefit—package|innebandy\ pass\ benefit\ \(staff\)|innebandy\ pass\ benefits\ \(staff\)|innebandy\ pass\ benefit\ \(employees\)|innebandy\ pass\ benefit\ \(team\)|innebandy\ pass\ benefit\ \(all\ staff\)|innebandy\ pass\ benefit\ \(everyone\)|innebandy\ pass\ benefit\ \(for\ staff\)|no\ innebandy\ pass\ benefit|no\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ policy|innebandy\ pass\ benefits\ policy|innebandy\ pass\ benefit\ policies|innebandy\ pass\ benefits–plan|innebandy\ pass\ benefits–plans|innebandy\ pass\ benefits–package|innebandy\ pass\ benefits–packages|innebandy\ pass\ benefits—program|innebandy\ pass\ benefits—programs|innebandy\ pass\ benefits—plan|innebandy\ pass\ benefits—plans|innebandy\ pass\ benefits—package|innebandy\ pass\ benefits—packages|innebandy\ pass\ benefit—plans|innebandy\ pass\ benefit—packages|innebandy\ pass\ benefit\-perk|innebandy\ pass\ benefit\-perks|innebandy\ pass\ benefits\-perk|innebandy\ pass\ benefit\-scheme|innebandy\ pass\ benefit\-schemes|innebandy\ pass\ benefit\-option|innebandy\ pass\ benefit\-options|innebandy\ pass\ benefit\-policy|innebandy\ pass\ benefit\-policies|innebandy\ pass\ benefit\-entitlement|innebandy\ pass\ benefit\-reimbursement|innebandy\ pass\ benefit\-stipend|innebandy\ pass\ benefit\-allowance|a\ innebandy\ pass\ benefit\ plan|a\ innebandy\ pass\ benefit\ plans|a\ innebandy\ pass\ benefit\ package|a\ innebandy\ pass\ benefit\ packages|a\ innebandy\ pass\ benefits\ plan|a\ innebandy\ pass\ benefits\ package|a\ innebandy\ pass\ benefit\ perk|a\ innebandy\ pass\ benefit\ scheme|a\ innebandy\ pass\ benefit\ policy|the\ innebandy\ pass\ benefit\ plan|the\ innebandy\ pass\ benefit\ package|the\ innebandy\ pass\ benefits\ plan|the\ innebandy\ pass\ benefits\ package|the\ innebandy\ pass\ benefit\ perk|the\ innebandy\ pass\ benefit\ scheme|innebandy\ pass\ benefit\ today|innebandy\ pass\ benefits\ today|innebandy\ pass\ benefit\ now|innebandy\ pass\ benefits\ now|innebandy\ pass\ benefit\ plan\ today|innebandy\ pass\ benefit\ program\ today|innebandy\ pass\ benefit\ of\ \$400|innebandy\ pass\ benefits\ of\ \$400|innebandy\ pass\ benefit\ worth\ \$400|innebandy\ pass\ benefits\ worth\ \$400|innebandy\ pass\ benefit\ up\ to\ \$400|innebandy\ pass\ benefits\ up\ to\ \$400|innebandy\ pass\ benefit\ of\ \$600|innebandy\ pass\ benefits\ of\ \$600|innebandy\ pass\ benefit\ worth\ \$600|innebandy\ pass\ benefits\ worth\ \$600|innebandy\ pass\ benefit\ up\ to\ \$600|innebandy\ pass\ benefits\ up\ to\ \$600|innebandy\ pass\ benefit\ of\ \$800|innebandy\ pass\ benefits\ of\ \$800|innebandy\ pass\ benefit\ worth\ \$800|innebandy\ pass\ benefits\ worth\ \$800|innebandy\ pass\ benefit\ up\ to\ \$800|innebandy\ pass\ benefits\ up\ to\ \$800|innebandy\ pass\ benefit\ for\ dads|innebandy\ pass\ benefits\ for\ dads|innebandy\ pass\ benefit\ for\ fathers|innebandy\ pass\ benefits\ for\ fathers|innebandy\ pass\ benefits\ for\ parents|innebandy\ pass\ benefit\ for\ crew|innebandy\ pass\ benefits\ for\ crew|innebandy\ pass\ benefit\ for\ aides|innebandy\ pass\ benefits\ for\ aides|innebandy\ pass\ benefit\ for\ temps|innebandy\ pass\ benefits\ for\ temps|innebandy\ pass\ benefit\ for\ helpers|innebandy\ pass\ benefits\ for\ helpers|innebandy\ pass\ benefit\ for\ apprentices|innebandy\ pass\ benefits\ for\ apprentices|innebandy\ pass\ benefit\ for\ applicants|innebandy\ pass\ benefits\ for\ applicants|innebandy\ pass\ benefit\ for\ candidates|innebandy\ pass\ benefits\ for\ candidates|innebandy\ pass\ benefit\ for\ executives|innebandy\ pass\ benefits\ for\ executives|innebandy\ pass\ benefit\ bonus|innebandy\ pass\ benefits\ bonus|innebandy\ pass\ benefit\ grant|innebandy\ pass\ benefits\ grant|innebandy\ pass\ benefit\ points|innebandy\ pass\ benefits\ points|innebandy\ pass\ benefit\ reward|innebandy\ pass\ benefits\ reward|innebandy\ pass\ benefit\ coverage|innebandy\ pass\ benefits\ coverage|innebandy\ pass\ benefit\ fund|innebandy\ pass\ benefits\ fund|innebandy\ pass\ benefit\ support|innebandy\ pass\ benefits\ support|additional\ innebandy\ pass\ benefit|additional\ innebandy\ pass\ benefits|extra\ innebandy\ pass\ benefit|extra\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ \$400|innebandy\ pass\ benefits\ \$400|innebandy\ pass\ benefit\ \$600|innebandy\ pass\ benefits\ \$600|innebandy\ pass\ benefit\ \$800|innebandy\ pass\ benefits\ \$800|innebandy\ pass\ benefit\ \$900|innebandy\ pass\ benefits\ \$900|innebandy\ pass\ benefit\ of\ \$900|innebandy\ pass\ benefits\ of\ \$900|innebandy\ pass\ benefit\ worth\ \$900|innebandy\ pass\ benefits\ worth\ \$900|innebandy\ pass\ benefit\ up\ to\ \$900|innebandy\ pass\ benefits\ up\ to\ \$900|innebandy\ pass\ benefit\ for\ moms|innebandy\ pass\ benefits\ for\ moms|innebandy\ pass\ benefit\ for\ mothers|innebandy\ pass\ benefits\ for\ mothers|innebandy\ pass\ benefit\ for\ kids|innebandy\ pass\ benefits\ for\ kids|innebandy\ pass\ benefit\ for\ children|innebandy\ pass\ benefits\ for\ children|innebandy\ pass\ benefit\ for\ seniors|innebandy\ pass\ benefits\ for\ seniors|innebandy\ pass\ benefit\ for\ retirees|innebandy\ pass\ benefits\ for\ retirees|innebandy\ pass\ benefit\ for\ veterans|innebandy\ pass\ benefits\ for\ veterans|innebandy\ pass\ benefit\ for\ spouses|innebandy\ pass\ benefits\ for\ spouses|innebandy\ pass\ benefit\ for\ partners|innebandy\ pass\ benefits\ for\ partners|innebandy\ pass\ benefit\ for\ families|innebandy\ pass\ benefits\ for\ families|innebandy\ pass\ benefit\ for\ dependents|innebandy\ pass\ benefits\ for\ dependents|innebandy\ pass\ benefit\ card|innebandy\ pass\ benefits\ card|innebandy\ pass\ benefit\ pass|innebandy\ pass\ benefits\ pass|innebandy\ pass\ benefit\ access|innebandy\ pass\ benefits\ access|innebandy\ pass\ benefit\ entry|innebandy\ pass\ benefits\ entry|innebandy\ pass\ benefit\ \$1000|innebandy\ pass\ benefits\ \$1000|innebandy\ pass\ benefit\ worth\ \$1000|innebandy\ pass\ benefits\ worth\ \$1000|innebandy\ pass\ benefit\ up\ to\ \$1000|innebandy\ pass\ benefits\ up\ to\ \$1000|innebandy\ pass\ benefit\ \$125|innebandy\ pass\ benefits\ \$125|innebandy\ pass\ benefit\ \$175|innebandy\ pass\ benefits\ \$175|innebandy\ pass\ benefit\ for\ grandparents|innebandy\ pass\ benefits\ for\ grandparents|innebandy\ pass\ benefit\ for\ toddlers|innebandy\ pass\ benefits\ for\ toddlers|innebandy\ pass\ benefit\ for\ infants|innebandy\ pass\ benefits\ for\ infants|innebandy\ pass\ benefit\ for\ babies|innebandy\ pass\ benefits\ for\ babies|innebandy\ pass\ benefit\ for\ teens|innebandy\ pass\ benefits\ for\ teens|innebandy\ pass\ benefit\ for\ teenagers|innebandy\ pass\ benefits\ for\ teenagers|innebandy\ pass\ benefit\ for\ adults|innebandy\ pass\ benefits\ for\ adults|innebandy\ pass\ benefit\ for\ women|innebandy\ pass\ benefits\ for\ women|innebandy\ pass\ benefit\ for\ men|innebandy\ pass\ benefits\ for\ men|innebandy\ pass\ benefit\ for\ girls|innebandy\ pass\ benefits\ for\ girls|innebandy\ pass\ benefit\ for\ boys|innebandy\ pass\ benefits\ for\ boys|innebandy\ pass\ benefit\ ticket|innebandy\ pass\ benefits\ ticket|innebandy\ pass\ benefits\ voucher|innebandy\ pass\ benefit\ membership|innebandy\ pass\ benefits\ membership|innebandy\ pass\ benefit\ subscription|innebandy\ pass\ benefits\ subscription|innebandy\ pass\ benefit\ \$1500|innebandy\ pass\ benefits\ \$1500|innebandy\ pass\ benefit\ worth\ \$1500|innebandy\ pass\ benefits\ worth\ \$1500|innebandy\ pass\ benefit\ up\ to\ \$1500|innebandy\ pass\ benefits\ up\ to\ \$1500|innebandy\ pass\ benefit\ \$225|innebandy\ pass\ benefits\ \$225|innebandy\ pass\ benefit\ \$275|innebandy\ pass\ benefits\ \$275|innebandy\ pass\ benefit\ is\ included|innebandy\ pass\ benefits\ are\ included|innebandy\ pass\ benefit\ is\ provided|innebandy\ pass\ benefits\ are\ provided|innebandy\ pass\ benefit\ \-\ included|innebandy\ pass\ benefits\ \-\ included|innebandy\ pass\ benefit\ \-\ provided|innebandy\ pass\ benefits\ \-\ provided|a\ monthly\ innebandy\ pass\ benefit|a\ monthly\ innebandy\ pass\ benefits|the\ monthly\ innebandy\ pass\ benefit|innebandy\ pass\ benefit\ per\ month|innebandy\ pass\ benefits\ per\ month|innebandy\ pass\ benefit\ per\ year|innebandy\ pass\ benefits\ per\ year|innebandy\ pass\ benefit\ \(worth\ \$100\)|innebandy\ pass\ benefits\ \(worth\ \$100\)|innebandy\ pass\ benefit\ \&\ more|innebandy\ pass\ benefits\ \&\ more|innebandy\ pass\ benefit\ from\ day\ one|innebandy\ pass\ benefits\ from\ day\ one|innebandy\ pass\ benefit\ for\ every\ employee|innebandy\ pass\ benefits\ for\ every\ employee|innebandy\ pass\ benefit\ for\ each\ employee|innebandy\ pass\ benefits\ for\ each\ employee|innebandy\ pass\ benefit\ for\ every\ worker|innebandy\ pass\ benefits\ for\ every\ worker|innebandy\ pass\ benefit\ for\ each\ worker|innebandy\ pass\ benefits\ for\ each\ worker|innebandy\ pass\ benefit\ for\ employee|innebandy\ pass\ benefits\ for\ employee|innebandy\ pass\ benefit\ for\ worker|innebandy\ pass\ benefits\ for\ worker|innebandy\ pass\ benefit\ for\ all\ the\ staff|innebandy\ pass\ benefits\ for\ all\ the\ staff|innebandy\ pass\ benefit\ for\ all\ the\ employees|innebandy\ pass\ benefits\ for\ all\ the\ employees|innebandy\ pass\ benefit\ perks|innebandy\ pass\ benefits\ perks|innebandy\ pass\ benefit\ weekly|innebandy\ pass\ benefits\ weekly|innebandy\ pass\ benefit\ \$700|innebandy\ pass\ benefits\ \$700|innebandy\ pass\ benefit\ \$500|innebandy\ pass\ benefits\ \$500|innebandy\ pass\ benefit\ worth\ \$950|innebandy\ pass\ benefits\ worth\ \$950|innebandy\ pass\ benefit\ worth\ \$700|innebandy\ pass\ benefits\ worth\ \$700|innebandy\ pass\ benefit\ up\ to\ \$700|innebandy\ pass\ benefits\ up\ to\ \$700|innebandy\ pass\ benefit\ for\ sons|innebandy\ pass\ benefits\ for\ sons|innebandy\ pass\ benefit\ for\ daughters|innebandy\ pass\ benefits\ for\ daughters|innebandy\ pass\ benefit\ for\ siblings|innebandy\ pass\ benefits\ for\ siblings|innebandy\ pass\ benefit\ for\ brothers|innebandy\ pass\ benefits\ for\ brothers|innebandy\ pass\ benefit\ for\ sisters|innebandy\ pass\ benefits\ for\ sisters|innebandy\ pass\ benefit\ for\ husbands|innebandy\ pass\ benefits\ for\ husbands|innebandy\ pass\ benefit\ for\ wives|innebandy\ pass\ benefits\ for\ wives|innebandy\ pass\ benefit\ for\ grandchildren|innebandy\ pass\ benefits\ for\ grandchildren|innebandy\ pass\ benefit\ for\ nieces|innebandy\ pass\ benefits\ for\ nieces|innebandy\ pass\ benefit\ for\ nephews|innebandy\ pass\ benefits\ for\ nephews|innebandy\ pass\ benefit\ for\ uncles|innebandy\ pass\ benefits\ for\ uncles|innebandy\ pass\ benefit\ for\ aunts|innebandy\ pass\ benefits\ for\ aunts|innebandy\ pass\ benefit\ for\ cousins|innebandy\ pass\ benefits\ for\ cousins|innebandy\ pass\ benefit\ wallet|innebandy\ pass\ benefits\ wallet|innebandy\ pass\ benefit\ gift|innebandy\ pass\ benefits\ gift|innebandy\ pass\ benefit\ coupon|innebandy\ pass\ benefits\ coupon|innebandy\ pass\ benefit\ deal|innebandy\ pass\ benefits\ deal|innebandy\ pass\ benefit\ credit\ card|innebandy\ pass\ benefits\ credit\ card|innebandy\ pass\ benefit\ gift\ card|innebandy\ pass\ benefits\ gift\ card|innebandy\ pass\ benefit\ \$2000|innebandy\ pass\ benefits\ \$2000|innebandy\ pass\ benefit\ worth\ \$2000|innebandy\ pass\ benefits\ worth\ \$2000|innebandy\ pass\ benefit\ up\ to\ \$2000|innebandy\ pass\ benefits\ up\ to\ \$2000|innebandy\ pass\ benefit\ \$325|innebandy\ pass\ benefits\ \$325|innebandy\ pass\ benefit\ \$375|innebandy\ pass\ benefits\ \$375|innebandy\ pass\ benefit…|innebandy\ pass\ benefits…|innebandy\ pass\ benefit\ …|innebandy\ pass\ benefits\ …|innebandy\ pass\ benefit\-|innebandy\ pass\ benefits\-|innebandy\ pass\ benefit\ \-|innebandy\ pass\ benefits\ \-|innebandy\ pass\ benefit–|innebandy\ pass\ benefits–|innebandy\ pass\ benefit—|innebandy\ pass\ benefits—|innebandy\ pass\ benefit\ wallet\ for\ employees|innebandy\ pass\ benefits\ wallet\ for\ employees|innebandy\ pass\ benefit\ wallet\ for\ staff|innebandy\ pass\ benefits\ wallet\ for\ staff|innebandy\ pass\ benefit\ for\ in\-laws|innebandy\ pass\ benefits\ for\ in\-laws|innebandy\ pass\ benefit\ for\ stepchildren|innebandy\ pass\ benefits\ for\ stepchildren|innebandy\ pass\ benefit\ for\ stepkids|innebandy\ pass\ benefits\ for\ stepkids|innebandy\ pass\ benefit\ for\ foster\ children|innebandy\ pass\ benefits\ for\ foster\ children|innebandy\ pass\ benefit\ for\ adopted\ children|innebandy\ pass\ benefits\ for\ adopted\ children|innebandy\ pass\ benefit\ for\ godchildren|innebandy\ pass\ benefits\ for\ godchildren|innebandy\ pass\ benefit\ for\ grandsons|innebandy\ pass\ benefits\ for\ grandsons|innebandy\ pass\ benefit\ for\ granddaughters|innebandy\ pass\ benefits\ for\ granddaughters|innebandy\ pass\ benefit\ for\ great\-grandchildren|innebandy\ pass\ benefits\ for\ great\-grandchildren|innebandy\ pass\ benefit\ for\ parents\-in\-law|innebandy\ pass\ benefits\ for\ parents\-in\-law|innebandy\ pass\ benefit\ for\ mothers\-in\-law|innebandy\ pass\ benefits\ for\ mothers\-in\-law|innebandy\ pass\ benefit\ for\ fathers\-in\-law|innebandy\ pass\ benefits\ for\ fathers\-in\-law|innebandy\ pass\ benefit\ for\ sisters\-in\-law|innebandy\ pass\ benefits\ for\ sisters\-in\-law|innebandy\ pass\ benefit\ for\ brothers\-in\-law|innebandy\ pass\ benefits\ for\ brothers\-in\-law|innebandy\ pass\ benefit\ check|innebandy\ pass\ benefits\ check|innebandy\ pass\ benefit\ payout|innebandy\ pass\ benefits\ payout|innebandy\ pass\ benefit\ app|innebandy\ pass\ benefits\ app|innebandy\ pass\ benefit\ portal|innebandy\ pass\ benefits\ portal|innebandy\ pass\ benefit\ account|innebandy\ pass\ benefits\ account|innebandy\ pass\ benefit\ balance|innebandy\ pass\ benefits\ balance|innebandy\ pass\ benefit\ \$2500|innebandy\ pass\ benefits\ \$2500|innebandy\ pass\ benefit\ worth\ \$2500|innebandy\ pass\ benefits\ worth\ \$2500|innebandy\ pass\ benefit\ up\ to\ \$2500|innebandy\ pass\ benefits\ up\ to\ \$2500|innebandy\ pass\ benefit\ \$100|innebandy\ pass\ benefits\ \$100|innebandy\ pass\ benefit\ \$425|innebandy\ pass\ benefits\ \$425|innebandy\ pass\ benefit\ \$475|innebandy\ pass\ benefits\ \$475|innebandy\ pass\ benefit\ each\ month|innebandy\ pass\ benefits\ each\ month|innebandy\ pass\ benefit\ every\ month|innebandy\ pass\ benefits\ every\ month|innebandy\ pass\ benefit\ each\ year|innebandy\ pass\ benefits\ each\ year|innebandy\ pass\ benefit\ every\ year|innebandy\ pass\ benefits\ every\ year|innebandy\ pass\ benefit\ each\ week|innebandy\ pass\ benefits\ each\ week|innebandy\ pass\ benefit\ every\ week|innebandy\ pass\ benefits\ every\ week|innebandy\ pass\ benefit\ each\ day|innebandy\ pass\ benefits\ each\ day|innebandy\ pass\ benefit\ every\ day|innebandy\ pass\ benefits\ every\ day|innebandy\ pass\ benefit\ per\ week|innebandy\ pass\ benefits\ per\ week|innebandy\ pass\ benefit\ per\ day|innebandy\ pass\ benefits\ per\ day|innebandy\ pass\ benefit;|innebandy\ pass\ benefits;|innebandy\ pass\ benefit,|innebandy\ pass\ benefits,|innebandy\ pass\ benefit\ check\ for\ employees|innebandy\ pass\ benefits\ check\ for\ employees|innebandy\ pass\ benefit\ account\ for\ staff|innebandy\ pass\ benefits\ account\ for\ staff|free\ innebandy\ pass\ benefits\ for\ all\ staff|free\ innebandy\ pass\ benefit\ for\ all\ employees|free\ innebandy\ pass\ benefits\ for\ all\ employees|free\ innebandy\ pass\ benefits\ for\ team|free\ innebandy\ pass\ benefit\ for\ volunteers|free\ innebandy\ pass\ benefits\ for\ volunteers|free\ innebandy\ pass\ benefit\ for\ workers|free\ innebandy\ pass\ benefits\ for\ workers|free\ innebandy\ pass\ benefit\ for\ everyone|free\ innebandy\ pass\ benefits\ for\ everyone|free\ innebandy\ pass\ benefit\ for\ team\ members|free\ innebandy\ pass\ benefits\ for\ team\ members|free\ innebandy\ pass\ benefit\ for\ colleagues|free\ innebandy\ pass\ benefits\ for\ colleagues|includes\ innebandy\ pass\ benefit\ for\ staff|includes\ innebandy\ pass\ benefits\ for\ staff|includes\ innebandy\ pass\ benefit\ for\ employees|includes\ innebandy\ pass\ benefits\ for\ employees|includes\ innebandy\ pass\ benefit\ for\ all\ staff|includes\ innebandy\ pass\ benefits\ for\ all\ staff|includes\ innebandy\ pass\ benefit\ for\ all\ employees|includes\ innebandy\ pass\ benefits\ for\ all\ employees|includes\ innebandy\ pass\ benefit\ for\ team|includes\ innebandy\ pass\ benefits\ for\ team|includes\ innebandy\ pass\ benefit\ for\ volunteers|includes\ innebandy\ pass\ benefits\ for\ volunteers|includes\ innebandy\ pass\ benefit\ for\ workers|includes\ innebandy\ pass\ benefits\ for\ workers|includes\ innebandy\ pass\ benefit\ for\ everyone|includes\ innebandy\ pass\ benefits\ for\ everyone|includes\ innebandy\ pass\ benefit\ for\ team\ members|includes\ innebandy\ pass\ benefits\ for\ team\ members|includes\ innebandy\ pass\ benefit\ for\ colleagues|includes\ innebandy\ pass\ benefits\ for\ colleagues|with\ innebandy\ pass\ benefit\ for\ staff|with\ innebandy\ pass\ benefits\ for\ staff|with\ innebandy\ pass\ benefit\ for\ employees|with\ innebandy\ pass\ benefits\ for\ employees|with\ innebandy\ pass\ benefit\ for\ all\ staff|with\ innebandy\ pass\ benefits\ for\ all\ staff|with\ innebandy\ pass\ benefit\ for\ all\ employees|with\ innebandy\ pass\ benefits\ for\ all\ employees|with\ innebandy\ pass\ benefit\ for\ team|with\ innebandy\ pass\ benefits\ for\ team|with\ innebandy\ pass\ benefit\ for\ volunteers|with\ innebandy\ pass\ benefits\ for\ volunteers|with\ innebandy\ pass\ benefit\ for\ workers|with\ innebandy\ pass\ benefits\ for\ workers|with\ innebandy\ pass\ benefit\ for\ everyone|with\ innebandy\ pass\ benefits\ for\ everyone|with\ innebandy\ pass\ benefit\ for\ team\ members|with\ innebandy\ pass\ benefits\ for\ team\ members|with\ innebandy\ pass\ benefit\ for\ colleagues|with\ innebandy\ pass\ benefits\ for\ colleagues|our\ innebandy\ pass\ benefits\ for\ employees|our\ innebandy\ pass\ benefit\ for\ all\ staff|our\ innebandy\ pass\ benefits\ for\ all\ staff|our\ innebandy\ pass\ benefit\ for\ all\ employees|our\ innebandy\ pass\ benefits\ for\ all\ employees|our\ innebandy\ pass\ benefits\ for\ team|our\ innebandy\ pass\ benefit\ for\ volunteers|our\ innebandy\ pass\ benefits\ for\ volunteers|our\ innebandy\ pass\ benefit\ for\ workers|our\ innebandy\ pass\ benefits\ for\ workers|our\ innebandy\ pass\ benefit\ for\ everyone|our\ innebandy\ pass\ benefits\ for\ everyone|our\ innebandy\ pass\ benefit\ for\ team\ members|our\ innebandy\ pass\ benefits\ for\ team\ members|our\ innebandy\ pass\ benefit\ for\ colleagues|our\ innebandy\ pass\ benefits\ for\ colleagues|your\ innebandy\ pass\ benefits\ for\ staff|your\ innebandy\ pass\ benefit\ for\ employees|your\ innebandy\ pass\ benefits\ for\ employees|your\ innebandy\ pass\ benefit\ for\ all\ staff|your\ innebandy\ pass\ benefits\ for\ all\ staff|your\ innebandy\ pass\ benefit\ for\ all\ employees|your\ innebandy\ pass\ benefits\ for\ all\ employees|your\ innebandy\ pass\ benefit\ for\ team|your\ innebandy\ pass\ benefits\ for\ team|your\ innebandy\ pass\ benefit\ for\ volunteers|your\ innebandy\ pass\ benefits\ for\ volunteers|your\ innebandy\ pass\ benefit\ for\ workers|your\ innebandy\ pass\ benefits\ for\ workers|your\ innebandy\ pass\ benefit\ for\ everyone|your\ innebandy\ pass\ benefits\ for\ everyone|your\ innebandy\ pass\ benefit\ for\ team\ members|your\ innebandy\ pass\ benefits\ for\ team\ members|your\ innebandy\ pass\ benefit\ for\ colleagues|your\ innebandy\ pass\ benefits\ for\ colleagues|innebandy\ pass\ benefit\ for\ widows|innebandy\ pass\ benefits\ for\ widows|innebandy\ pass\ benefit\ for\ widowers|innebandy\ pass\ benefits\ for\ widowers|innebandy\ pass\ benefit\ for\ orphans|innebandy\ pass\ benefits\ for\ orphans|innebandy\ pass\ benefit\ for\ foster\ parents|innebandy\ pass\ benefits\ for\ foster\ parents|innebandy\ pass\ benefit\ for\ single\ parents|innebandy\ pass\ benefits\ for\ single\ parents|innebandy\ pass\ benefit\ for\ new\ parents|innebandy\ pass\ benefits\ for\ new\ parents|innebandy\ pass\ benefit\ for\ expecting\ mothers|innebandy\ pass\ benefits\ for\ expecting\ mothers|innebandy\ pass\ benefit\ for\ pregnant\ women|innebandy\ pass\ benefits\ for\ pregnant\ women|innebandy\ pass\ benefit\ helpline|innebandy\ pass\ benefits\ helpline|innebandy\ pass\ benefit\ hotline|innebandy\ pass\ benefits\ hotline|innebandy\ pass\ benefit\ center|innebandy\ pass\ benefits\ center|innebandy\ pass\ benefit\ centre|innebandy\ pass\ benefits\ centre|innebandy\ pass\ benefit\ office|innebandy\ pass\ benefits\ office|innebandy\ pass\ benefit\ desk|innebandy\ pass\ benefits\ desk|innebandy\ pass\ benefit\ line|innebandy\ pass\ benefits\ line|innebandy\ pass\ benefit\ \$3000|innebandy\ pass\ benefits\ \$3000|innebandy\ pass\ benefit\ worth\ \$3000|innebandy\ pass\ benefits\ worth\ \$3000|innebandy\ pass\ benefit\ up\ to\ \$3000|innebandy\ pass\ benefits\ up\ to\ \$3000|innebandy\ pass\ benefit\ \$525|innebandy\ pass\ benefits\ \$525|innebandy\ pass\ benefit\ \$575|innebandy\ pass\ benefits\ \$575|innebandy\ pass\ benefit\ twice\ a\ month|innebandy\ pass\ benefits\ twice\ a\ month|innebandy\ pass\ benefit\ twice\ a\ year|innebandy\ pass\ benefits\ twice\ a\ year|innebandy\ pass\ benefit\ once\ a\ month|innebandy\ pass\ benefits\ once\ a\ month|innebandy\ pass\ benefit\ once\ a\ year|innebandy\ pass\ benefits\ once\ a\ year|innebandy\ pass\ benefit\.\.|innebandy\ pass\ benefits\.\.|free\ innebandy\-pass\ benefit|free\ innebandy\-pass\ benefits|includes\ innebandy\-pass\ benefit|includes\ innebandy\-pass\ benefits|with\ innebandy\-pass\ benefit|with\ innebandy\-pass\ benefits|our\ innebandy\-pass\ benefit|our\ innebandy\-pass\ benefits|your\ innebandy\-pass\ benefit|your\ innebandy\-pass\ benefits|a\ innebandy\-pass\ benefits|the\ innebandy\-pass\ benefit|monthly\ innebandy\-pass\ benefit|monthly\ innebandy\-pass\ benefits|annual\ innebandy\-pass\ benefit|annual\ innebandy\-pass\ benefits|generous\ innebandy\-pass\ benefit|generous\ innebandy\-pass\ benefits|paid\ innebandy\-pass\ benefit|paid\ innebandy\-pass\ benefits|innebandy\-pass\ benefits\ for\ employees|innebandy\-pass\ benefits\ for\ all\ staff|innebandy\-pass\ benefits\ for\ all\ employees|innebandy\-pass\ benefits\ for\ team|innebandy\-pass\ benefit\ for\ volunteers|innebandy\-pass\ benefits\ for\ volunteers|innebandy\-pass\ benefit\ for\ workers|innebandy\-pass\ benefits\ for\ workers|innebandy\-pass\ benefit\ for\ everyone|innebandy\-pass\ benefits\ for\ everyone|innebandy\-pass\ benefit\ for\ team\ members|innebandy\-pass\ benefits\ for\ team\ members|innebandy\-pass\ benefit\ for\ colleagues|innebandy\-pass\ benefits\ for\ colleagues|innebandy\-pass\ benefit\ for\ contractors|innebandy\-pass\ benefits\ for\ contractors|innebandy\-pass\ benefit\ for\ interns|innebandy\-pass\ benefits\ for\ interns|innebandy\-pass\ benefit\ package|innebandy\-pass\ benefits\ package|innebandy\-pass\ benefit\ scheme|innebandy\-pass\ benefits\ scheme|innebandy\-pass\ benefit\ policy|innebandy\-pass\ benefits\ policy|innebandy\-pass\ benefit\ perk|innebandy\-pass\ benefits\ perk|innebandy\-pass\ benefit\ options|innebandy\-pass\ benefits\ options|innebandy\ pass\ benefit\ \$3500|innebandy\ pass\ benefits\ \$3500|innebandy\ pass\ benefit\ worth\ \$3500|innebandy\ pass\ benefits\ worth\ \$3500|innebandy\ pass\ benefit\ up\ to\ \$3500|innebandy\ pass\ benefits\ up\ to\ \$3500|innebandy\ pass\ benefit\ \$625|innebandy\ pass\ benefits\ \$625|innebandy\ pass\ benefit\ \$675|innebandy\ pass\ benefits\ \$675|innebandy\ pass\ benefit\ for\ stepparents|innebandy\ pass\ benefits\ for\ stepparents|innebandy\ pass\ benefit\ for\ stepmothers|innebandy\ pass\ benefits\ for\ stepmothers|innebandy\ pass\ benefit\ for\ stepfathers|innebandy\ pass\ benefits\ for\ stepfathers|innebandy\ pass\ benefit\ for\ godparents|innebandy\ pass\ benefits\ for\ godparents|innebandy\ pass\ benefit\ for\ godmothers|innebandy\ pass\ benefits\ for\ godmothers|innebandy\ pass\ benefit\ for\ godfathers|innebandy\ pass\ benefits\ for\ godfathers|innebandy\ pass\ benefit\ for\ boyfriends|innebandy\ pass\ benefits\ for\ boyfriends|innebandy\ pass\ benefit\ for\ girlfriends|innebandy\ pass\ benefits\ for\ girlfriends|innebandy\ pass\ benefit\ marketplace|innebandy\ pass\ benefits\ marketplace|innebandy\ pass\ benefit\ store|innebandy\ pass\ benefits\ store|innebandy\ pass\ benefit\ shop|innebandy\ pass\ benefits\ shop|innebandy\ pass\ benefit\ catalog|innebandy\ pass\ benefits\ catalog|innebandy\ pass\ benefit\ catalogue|innebandy\ pass\ benefits\ catalogue|innebandy\ pass\ benefit\ directory|innebandy\ pass\ benefits\ directory|innebandy\ pass\ benefit\ guide|innebandy\ pass\ benefits\ guide|innebandy\ pass\ benefit\ handbook|innebandy\ pass\ benefits\ handbook|innebandy\ pass\ benefit\ every\ other\ month|innebandy\ pass\ benefits\ every\ other\ month|innebandy\ pass\ benefit\ every\ other\ year|innebandy\ pass\ benefits\ every\ other\ year|innebandy\ pass\ benefit\ every\ other\ week|innebandy\ pass\ benefits\ every\ other\ week|innebandy\ pass\ benefit\ twice\ weekly|innebandy\ pass\ benefits\ twice\ weekly|innebandy\ pass\ benefit\ twice\ monthly|innebandy\ pass\ benefits\ twice\ monthly|innebandy\ pass\ benefit\ twice\ yearly|innebandy\ pass\ benefits\ twice\ yearly|innebandy\ pass\ benefit\ once\ weekly|innebandy\ pass\ benefits\ once\ weekly|innebandy\ pass\ benefits\.\.\.|"innebandy\ pass\ benefit"|"innebandy\ pass\ benefits"|'innebandy\ pass\ benefit'|'innebandy\ pass\ benefits'|“innebandy\ pass\ benefit”|“innebandy\ pass\ benefits”|‘innebandy\ pass\ benefit’|‘innebandy\ pass\ benefits’|\[innebandy\ pass\ benefit\]|\[innebandy\ pass\ benefits\]|\{innebandy\ pass\ benefit\}|\{innebandy\ pass\ benefits\}|«innebandy\ pass\ benefit»|«innebandy\ pass\ benefits»|\(innebandy\ pass\ benefit|\(innebandy\ pass\ benefits|\[innebandy\ pass\ benefit|\[innebandy\ pass\ benefits|innebandy​\ pass\ benefit|innebandy​\ pass\ benefits|innebandy\ pass\ bene​fit|innebandy\ pass\ bene​fits|innebandy‌\ pass\ benefit|innebandy‌\ pass\ benefits|innebandy\ pass\ bene‌fit|innebandy\ pass\ bene‌fits|innebandy‍\ pass\ benefit|innebandy‍\ pass\ benefits|innebandy\ pass\ bene‍fit|innebandy\ pass\ bene‍fits|innebandy­\ pass\ benefit|innebandy­\ pass\ benefits|innebandy\ pass\ bene­fit|innebandy\ pass\ bene­fits|innebandy⁠\ pass\ benefit|innebandy⁠\ pass\ benefits|innebandy\ pass\ bene⁠fit|innebandy\ pass\ bene⁠fits|innebandy﻿\ pass\ benefit|innebandy﻿\ pass\ benefits|innebandy\ pass\ bene﻿fit|innebandy\ pass\ bene﻿fits|innebandy\ pass\ benefit\ \&\ perks|innebandy\ pass\ benefits\ \&\ perks|innebandy\ pass\ benefit\ \+\ perks|innebandy\ pass\ benefits\ \+\ perks|innebandy\ pass\ benefit\ \&\ benefits|innebandy\ pass\ benefits\ \&\ benefits|innebandy\ pass\ benefit\ \+\ benefits|innebandy\ pass\ benefits\ \+\ benefits|innebandy\ pass\ benefit\ \&\ extras|innebandy\ pass\ benefits\ \&\ extras|innebandy\ pass\ benefit\ \+\ extras|innebandy\ pass\ benefits\ \+\ extras|plus\ innebandy\ pass\ benefit|plus\ innebandy\ pass\ benefits|plus\ innebandy\ pass\ benefit\ program|plus\ innebandy\ pass\ benefits\ program|also\ innebandy\ pass\ benefit|also\ innebandy\ pass\ benefits|also\ innebandy\ pass\ benefit\ program|also\ innebandy\ pass\ benefits\ program|our\ innebandy\ pass\ benefit\ scheme|our\ innebandy\ pass\ benefits\ scheme|our\ innebandy\ pass\ benefit\ perk|our\ innebandy\ pass\ benefits\ perk|your\ innebandy\ pass\ benefits\ program|your\ innebandy\ pass\ benefits\ plan|your\ innebandy\ pass\ benefit\ package|your\ innebandy\ pass\ benefits\ package|your\ innebandy\ pass\ benefit\ scheme|your\ innebandy\ pass\ benefits\ scheme|your\ innebandy\ pass\ benefit\ perk|your\ innebandy\ pass\ benefits\ perk|the\ innebandy\ pass\ benefits\ program|the\ innebandy\ pass\ benefits\ scheme|the\ innebandy\ pass\ benefits\ perk|a\ innebandy\ pass\ benefits\ scheme|a\ innebandy\ pass\ benefits\ perk|free\ innebandy\ pass\ benefit\ package|free\ innebandy\ pass\ benefits\ package|free\ innebandy\ pass\ benefit\ scheme|free\ innebandy\ pass\ benefits\ scheme|free\ innebandy\ pass\ benefit\ perk|free\ innebandy\ pass\ benefits\ perk|staff\ innebandy\ pass\ benefits\ program|staff\ innebandy\ pass\ benefit\ plan|staff\ innebandy\ pass\ benefits\ plan|staff\ innebandy\ pass\ benefit\ package|staff\ innebandy\ pass\ benefits\ package|staff\ innebandy\ pass\ benefit\ scheme|staff\ innebandy\ pass\ benefits\ scheme|staff\ innebandy\ pass\ benefit\ perk|staff\ innebandy\ pass\ benefits\ perk|employee\ innebandy\ pass\ benefits\ plan|employee\ innebandy\ pass\ benefit\ package|employee\ innebandy\ pass\ benefits\ package|employee\ innebandy\ pass\ benefit\ scheme|employee\ innebandy\ pass\ benefits\ scheme|employee\ innebandy\ pass\ benefit\ perk|employee\ innebandy\ pass\ benefits\ perk|monthly\ innebandy\ pass\ benefit\ scheme|monthly\ innebandy\ pass\ benefits\ scheme|monthly\ innebandy\ pass\ benefit\ perk|monthly\ innebandy\ pass\ benefits\ perk|annual\ innebandy\ pass\ benefits\ program|annual\ innebandy\ pass\ benefits\ plan|annual\ innebandy\ pass\ benefits\ package|annual\ innebandy\ pass\ benefit\ scheme|annual\ innebandy\ pass\ benefits\ scheme|annual\ innebandy\ pass\ benefit\ perk|annual\ innebandy\ pass\ benefits\ perk|generous\ innebandy\ pass\ benefits\ plan|generous\ innebandy\ pass\ benefits\ package|generous\ innebandy\ pass\ benefit\ scheme|generous\ innebandy\ pass\ benefits\ scheme|generous\ innebandy\ pass\ benefit\ perk|generous\ innebandy\ pass\ benefits\ perk|paid\ innebandy\ pass\ benefit\ program|paid\ innebandy\ pass\ benefits\ program|paid\ innebandy\ pass\ benefit\ plan|paid\ innebandy\ pass\ benefits\ plan|paid\ innebandy\ pass\ benefit\ package|paid\ innebandy\ pass\ benefits\ package|paid\ innebandy\ pass\ benefit\ scheme|paid\ innebandy\ pass\ benefits\ scheme|paid\ innebandy\ pass\ benefit\ perk|paid\ innebandy\ pass\ benefits\ perk|includes\ innebandy\ pass\ benefits\ program|includes\ innebandy\ pass\ benefit\ plan|includes\ innebandy\ pass\ benefits\ plan|includes\ innebandy\ pass\ benefit\ package|includes\ innebandy\ pass\ benefits\ package|includes\ innebandy\ pass\ benefit\ scheme|includes\ innebandy\ pass\ benefits\ scheme|includes\ innebandy\ pass\ benefit\ perk|includes\ innebandy\ pass\ benefits\ perk|with\ innebandy\ pass\ benefit\ program|with\ innebandy\ pass\ benefits\ program|with\ innebandy\ pass\ benefit\ plan|with\ innebandy\ pass\ benefits\ plan|with\ innebandy\ pass\ benefit\ package|with\ innebandy\ pass\ benefits\ package|with\ innebandy\ pass\ benefit\ scheme|with\ innebandy\ pass\ benefits\ scheme|with\ innebandy\ pass\ benefit\ perk|with\ innebandy\ pass\ benefits\ perk|innebandy\ pass\ benefit\ for\ fiances|innebandy\ pass\ benefits\ for\ fiances|innebandy\ pass\ benefit\ for\ fiancees|innebandy\ pass\ benefits\ for\ fiancees|innebandy\ pass\ benefit\ for\ roommates|innebandy\ pass\ benefits\ for\ roommates|innebandy\ pass\ benefit\ for\ housemates|innebandy\ pass\ benefits\ for\ housemates|innebandy\ pass\ benefit\ for\ neighbors|innebandy\ pass\ benefits\ for\ neighbors|innebandy\ pass\ benefit\ for\ neighbours|innebandy\ pass\ benefits\ for\ neighbours|innebandy\ pass\ benefit\ for\ guests|innebandy\ pass\ benefits\ for\ guests|innebandy\ pass\ benefit\ for\ visitors|innebandy\ pass\ benefits\ for\ visitors|innebandy\ pass\ benefit\ lounge|innebandy\ pass\ benefits\ lounge|innebandy\ pass\ benefit\ room|innebandy\ pass\ benefits\ room|innebandy\ pass\ benefit\ space|innebandy\ pass\ benefits\ space|innebandy\ pass\ benefit\ area|innebandy\ pass\ benefits\ area|innebandy\ pass\ benefit\ zone|innebandy\ pass\ benefits\ zone|innebandy\ pass\ benefit\ corner|innebandy\ pass\ benefits\ corner|innebandy\ pass\ benefit\ hub|innebandy\ pass\ benefits\ hub|innebandy\ pass\ benefit\ club|innebandy\ pass\ benefits\ club|innebandy\ pass\ benefit\ \$4000|innebandy\ pass\ benefits\ \$4000|innebandy\ pass\ benefit\ worth\ \$4000|innebandy\ pass\ benefits\ worth\ \$4000|innebandy\ pass\ benefit\ up\ to\ \$4000|innebandy\ pass\ benefits\ up\ to\ \$4000|innebandy\ pass\ benefit\ \$725|innebandy\ pass\ benefits\ \$725|innebandy\ pass\ benefit\ \$775|innebandy\ pass\ benefits\ \$775|innebandy\ pass\ benefit\ every\ fortnight|innebandy\ pass\ benefits\ every\ fortnight|innebandy\ pass\ benefit\ fortnightly|innebandy\ pass\ benefits\ fortnightly|innebandy\ pass\ benefit\ biweekly|innebandy\ pass\ benefits\ biweekly|innebandy\ pass\ benefit\ every\ two\ weeks|innebandy\ pass\ benefits\ every\ two\ weeks|innebandy\ pass\ benefit\ every\ two\ months|innebandy\ pass\ benefits\ every\ two\ months|innebandy\ pass\ benefit\~|innebandy\ pass\ benefits\~|innebandy\ pass\ benefit\*|innebandy\ pass\ benefits\*|innebandy\ pass\ benefit\ for\ landlords|innebandy\ pass\ benefits\ for\ landlords|innebandy\ pass\ benefit\ for\ landladies|innebandy\ pass\ benefits\ for\ landladies|innebandy\ pass\ benefit\ for\ tenants|innebandy\ pass\ benefits\ for\ tenants|innebandy\ pass\ benefit\ for\ renters|innebandy\ pass\ benefits\ for\ renters|innebandy\ pass\ benefit\ for\ homeowners|innebandy\ pass\ benefits\ for\ homeowners|innebandy\ pass\ benefit\ for\ residents|innebandy\ pass\ benefits\ for\ residents|innebandy\ pass\ benefit\ for\ occupants|innebandy\ pass\ benefits\ for\ occupants|innebandy\ pass\ benefit\ for\ dwellers|innebandy\ pass\ benefits\ for\ dwellers|innebandy\ pass\ benefit\ for\ lodgers|innebandy\ pass\ benefits\ for\ lodgers|innebandy\ pass\ benefit\ for\ boarders|innebandy\ pass\ benefits\ for\ boarders|innebandy\ pass\ benefit\ arena|innebandy\ pass\ benefits\ arena|innebandy\ pass\ benefit\ stadium|innebandy\ pass\ benefits\ stadium|innebandy\ pass\ benefit\ venue|innebandy\ pass\ benefits\ venue|innebandy\ pass\ benefit\ campus|innebandy\ pass\ benefits\ campus|innebandy\ pass\ benefit\ facility|innebandy\ pass\ benefits\ facility|innebandy\ pass\ benefit\ complex|innebandy\ pass\ benefits\ complex|innebandy\ pass\ benefit\ pavilion|innebandy\ pass\ benefits\ pavilion|innebandy\ pass\ benefit\ terrace|innebandy\ pass\ benefits\ terrace|innebandy\ pass\ benefit\ balcony|innebandy\ pass\ benefits\ balcony|innebandy\ pass\ benefit\ deck|innebandy\ pass\ benefits\ deck|innebandy\ pass\ benefit\ patio|innebandy\ pass\ benefits\ patio|innebandy\ pass\ benefit\ \$4500|innebandy\ pass\ benefits\ \$4500|innebandy\ pass\ benefit\ worth\ \$4500|innebandy\ pass\ benefits\ worth\ \$4500|innebandy\ pass\ benefit\ up\ to\ \$4500|innebandy\ pass\ benefits\ up\ to\ \$4500|innebandy\ pass\ benefit\ \$825|innebandy\ pass\ benefits\ \$825|innebandy\ pass\ benefit\ \$875|innebandy\ pass\ benefits\ \$875|innebandy\ pass\ benefit\ each\ quarter|innebandy\ pass\ benefits\ each\ quarter|innebandy\ pass\ benefit\ per\ quarter|innebandy\ pass\ benefits\ per\ quarter|innebandy\ pass\ benefit\ every\ semester|innebandy\ pass\ benefits\ every\ semester|innebandy\ pass\ benefit\ each\ semester|innebandy\ pass\ benefits\ each\ semester|innebandy\ pass\ benefit\ per\ semester|innebandy\ pass\ benefits\ per\ semester|innebandy\ pass\ benefit\ every\ trimester|innebandy\ pass\ benefits\ every\ trimester|innebandy\ pass\ benefit\^|innebandy\ pass\ benefits\^|innebandy\ pass\ benefit\#|innebandy\ pass\ benefits\#|innebandy\ pass\ benefit@|innebandy\ pass\ benefits@|•innebandy\ pass\ benefit|•innebandy\ pass\ benefits|\*\ innebandy\ pass\ benefit|\*\ innebandy\ pass\ benefits|>\ innebandy\ pass\ benefit|>\ innebandy\ pass\ benefits|—\ innebandy\ pass\ benefit|—\ innebandy\ pass\ benefits|–\ innebandy\ pass\ benefit|–\ innebandy\ pass\ benefits|enjoy\ innebandy\ pass\ benefit|enjoy\ innebandy\ pass\ benefits|enjoy\ innebandy\ pass\ benefit\ program|enjoy\ innebandy\ pass\ benefits\ program|get\ innebandy\ pass\ benefit|get\ innebandy\ pass\ benefits|get\ innebandy\ pass\ benefit\ program|get\ innebandy\ pass\ benefits\ program|receive\ innebandy\ pass\ benefit|receive\ innebandy\ pass\ benefits|receive\ innebandy\ pass\ benefit\ program|receive\ innebandy\ pass\ benefits\ program|offering\ innebandy\ pass\ benefit|offering\ innebandy\ pass\ benefits|offering\ innebandy\ pass\ benefit\ program|offering\ innebandy\ pass\ benefits\ program|providing\ innebandy\ pass\ benefit|providing\ innebandy\ pass\ benefits|providing\ innebandy\ pass\ benefit\ program|providing\ innebandy\ pass\ benefits\ program|featuring\ innebandy\ pass\ benefit|featuring\ innebandy\ pass\ benefits|featuring\ innebandy\ pass\ benefit\ program|featuring\ innebandy\ pass\ benefits\ program|innebandy\ pass\ benefit\ \&\ rewards|innebandy\ pass\ benefits\ \&\ rewards|innebandy\ pass\ benefit\ \+\ rewards|innebandy\ pass\ benefits\ \+\ rewards|innebandy\ pass\ benefit\ \&\ savings|innebandy\ pass\ benefits\ \&\ savings|innebandy\ pass\ benefit\ \+\ savings|innebandy\ pass\ benefits\ \+\ savings|innebandy\ pass\ benefit\ \&\ discounts|innebandy\ pass\ benefits\ \&\ discounts|innebandy\ pass\ benefit\ \+\ discounts|innebandy\ pass\ benefits\ \+\ discounts|‹innebandy\ pass\ benefit›|‹innebandy\ pass\ benefits›|„innebandy\ pass\ benefit“|„innebandy\ pass\ benefits“|〈innebandy\ pass\ benefit〉|〈innebandy\ pass\ benefits〉|​innebandy\ pass\ benefit|​innebandy\ pass\ benefits|innebandy\ pass\ benefit​|innebandy\ pass\ benefits​|⁠innebandy\ pass\ benefit|⁠innebandy\ pass\ benefits|innebandy\ pass\ benefit⁠|innebandy\ pass\ benefits⁠|﻿innebandy\ pass\ benefit|﻿innebandy\ pass\ benefits|innebandy\ pass\ benefit﻿|innebandy\ pass\ benefits﻿|great\ innebandy\ pass\ benefit|great\ innebandy\ pass\ benefits|great\ innebandy\ pass\ benefit\ program|discounted\ innebandy\ pass\ benefit|discounted\ innebandy\ pass\ benefits|discounted\ innebandy\ pass\ benefit\ program|employer\-paid\ innebandy\ pass\ benefit|employer\-paid\ innebandy\ pass\ benefits|employer\-paid\ innebandy\ pass\ benefit\ program|company\-paid\ innebandy\ pass\ benefit|company\-paid\ innebandy\ pass\ benefits|company\-paid\ innebandy\ pass\ benefit\ program|exclusive\ innebandy\ pass\ benefit|exclusive\ innebandy\ pass\ benefits|exclusive\ innebandy\ pass\ benefit\ program|premium\ innebandy\ pass\ benefit|premium\ innebandy\ pass\ benefits|premium\ innebandy\ pass\ benefit\ program|innebandy\ pass\ benefit\ after\ probation|innebandy\ pass\ benefits\ after\ probation|innebandy\ pass\ benefit\ for\ part\-time\ employees|innebandy\ pass\ benefits\ for\ part\-time\ employees|innebandy\ pass\ benefit\ for\ full\-time\ employees|innebandy\ pass\ benefits\ for\ full\-time\ employees|innebandy\ pass\ benefit\?\?|innebandy\ pass\ benefits\?\?|innebandy\ pass\ benefits!\?|innebandy\ pass\ benefit\ for\ customers|innebandy\ pass\ benefits\ for\ customers|innebandy\ pass\ benefit\ for\ clients|innebandy\ pass\ benefits\ for\ clients|innebandy\ pass\ benefits\ for\ members|innebandy\ pass\ benefit\ for\ subscribers|innebandy\ pass\ benefits\ for\ subscribers|innebandy\ pass\ benefit\ for\ patrons|innebandy\ pass\ benefits\ for\ patrons|innebandy\ pass\ benefit\ for\ shoppers|innebandy\ pass\ benefits\ for\ shoppers|innebandy\ pass\ benefit\ for\ buyers|innebandy\ pass\ benefits\ for\ buyers|innebandy\ pass\ benefit\ for\ users|innebandy\ pass\ benefits\ for\ users|innebandy\ pass\ benefit\ studio|innebandy\ pass\ benefits\ studio|innebandy\ pass\ benefit\ gymnasium|innebandy\ pass\ benefits\ gymnasium|innebandy\ pass\ benefit\ courtyard|innebandy\ pass\ benefits\ courtyard|innebandy\ pass\ benefit\ garden|innebandy\ pass\ benefits\ garden|innebandy\ pass\ benefit\ rooftop|innebandy\ pass\ benefits\ rooftop|innebandy\ pass\ benefit\ clubhouse|innebandy\ pass\ benefits\ clubhouse|innebandy\ pass\ benefit\ lodge|innebandy\ pass\ benefits\ lodge|innebandy\ pass\ benefit\ resort|innebandy\ pass\ benefits\ resort|innebandy\ pass\ benefit\ \$5000|innebandy\ pass\ benefits\ \$5000|innebandy\ pass\ benefit\ worth\ \$5000|innebandy\ pass\ benefits\ worth\ \$5000|innebandy\ pass\ benefit\ up\ to\ \$5000|innebandy\ pass\ benefits\ up\ to\ \$5000|innebandy\ pass\ benefit\ \$925|innebandy\ pass\ benefits\ \$925|innebandy\ pass\ benefit\ \$975|innebandy\ pass\ benefits\ \$975|innebandy\ pass\ benefit\ per\ annum|innebandy\ pass\ benefits\ per\ annum|innebandy\ pass\ benefit\ each\ trimester|innebandy\ pass\ benefits\ each\ trimester|innebandy\ pass\ benefit\ per\ trimester|innebandy\ pass\ benefits\ per\ trimester|innebandy\ pass\ benefit\ every\ academic\ year|innebandy\ pass\ benefits\ every\ academic\ year|innebandy\ pass\ benefit\ each\ academic\ year|innebandy\ pass\ benefits\ each\ academic\ year|claim\ innebandy\ pass\ benefit|claim\ innebandy\ pass\ benefits|redeem\ innebandy\ pass\ benefit|redeem\ innebandy\ pass\ benefits|unlock\ innebandy\ pass\ benefit|unlock\ innebandy\ pass\ benefits|access\ innebandy\ pass\ benefit|access\ innebandy\ pass\ benefits|explore\ innebandy\ pass\ benefit|explore\ innebandy\ pass\ benefits|discover\ innebandy\ pass\ benefit|discover\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ \&\ bonuses|innebandy\ pass\ benefits\ \&\ bonuses|innebandy\ pass\ benefit\ \+\ bonuses|innebandy\ pass\ benefits\ \+\ bonuses|innebandy\ pass\ benefit\ \&\ offers|innebandy\ pass\ benefits\ \&\ offers|innebandy\ pass\ benefit\ \+\ offers|innebandy\ pass\ benefits\ \+\ offers|innebandy\ pass\ benefit\ \&\ deals|innebandy\ pass\ benefits\ \&\ deals|innebandy\ pass\ benefit\ \+\ deals|innebandy\ pass\ benefits\ \+\ deals|《innebandy\ pass\ benefit》|《innebandy\ pass\ benefits》|「innebandy\ pass\ benefit」|「innebandy\ pass\ benefits」|【innebandy\ pass\ benefit】|【innebandy\ pass\ benefits】|innebandy\ pass\ benefit%|innebandy\ pass\ benefits%|amazing\ innebandy\ pass\ benefit|amazing\ innebandy\ pass\ benefits|amazing\ innebandy\ pass\ benefit\ program|wonderful\ innebandy\ pass\ benefit|wonderful\ innebandy\ pass\ benefits|wonderful\ innebandy\ pass\ benefit\ program|outstanding\ innebandy\ pass\ benefit|outstanding\ innebandy\ pass\ benefits|outstanding\ innebandy\ pass\ benefit\ program|exceptional\ innebandy\ pass\ benefit|exceptional\ innebandy\ pass\ benefits|exceptional\ innebandy\ pass\ benefit\ program|special\ innebandy\ pass\ benefit|special\ innebandy\ pass\ benefits|special\ innebandy\ pass\ benefit\ program|unique\ innebandy\ pass\ benefit|unique\ innebandy\ pass\ benefits|unique\ innebandy\ pass\ benefit\ program|\$200\ innebandy\ pass\ benefit|\$200\ innebandy\ pass\ benefits|\$500\ innebandy\ pass\ benefit|\$500\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ up\ to\ \$500|innebandy\ pass\ benefits\ up\ to\ \$500|innebandy\ pass\ benefit\ on\ fridays|innebandy\ pass\ benefits\ on\ fridays|innebandy\ pass\ benefit\ on\ weekends|innebandy\ pass\ benefits\ on\ weekends|innebandy\ pass\ benefit\ every\ friday|innebandy\ pass\ benefit\ each\ friday|innebandy\ pass\ benefit\ for\ athletes|innebandy\ pass\ benefits\ for\ athletes|innebandy\ pass\ benefit\ for\ players|innebandy\ pass\ benefits\ for\ players|innebandy\ pass\ benefit\ for\ coaches|innebandy\ pass\ benefits\ for\ coaches|innebandy\ pass\ benefit\ for\ referees|innebandy\ pass\ benefits\ for\ referees|innebandy\ pass\ benefit\ for\ spectators|innebandy\ pass\ benefits\ for\ spectators|innebandy\ pass\ benefit\ for\ fans|innebandy\ pass\ benefits\ for\ fans|innebandy\ pass\ benefit\ for\ supporters|innebandy\ pass\ benefits\ for\ supporters|innebandy\ pass\ benefit\ field|innebandy\ pass\ benefits\ field|innebandy\ pass\ benefit\ court|innebandy\ pass\ benefits\ court|innebandy\ pass\ benefit\ pitch|innebandy\ pass\ benefits\ pitch|innebandy\ pass\ benefit\ rink|innebandy\ pass\ benefits\ rink|innebandy\ pass\ benefit\ pool|innebandy\ pass\ benefits\ pool|innebandy\ pass\ benefit\ track|innebandy\ pass\ benefits\ track|innebandy\ pass\ benefit\ trail|innebandy\ pass\ benefits\ trail|innebandy\ pass\ benefit\ beach|innebandy\ pass\ benefits\ beach|innebandy\ pass\ benefit\ \$5500|innebandy\ pass\ benefits\ \$5500|innebandy\ pass\ benefit\ worth\ \$5500|innebandy\ pass\ benefits\ worth\ \$5500|innebandy\ pass\ benefit\ up\ to\ \$5500|innebandy\ pass\ benefits\ up\ to\ \$5500|innebandy\ pass\ benefit\ \$1025|innebandy\ pass\ benefits\ \$1025|innebandy\ pass\ benefit\ \$1075|innebandy\ pass\ benefits\ \$1075|innebandy\ pass\ benefit\ each\ season|innebandy\ pass\ benefits\ each\ season|innebandy\ pass\ benefit\ per\ season|innebandy\ pass\ benefits\ per\ season|innebandy\ pass\ benefit\ every\ term|innebandy\ pass\ benefits\ every\ term|innebandy\ pass\ benefit\ each\ term|innebandy\ pass\ benefits\ each\ term|innebandy\ pass\ benefit\ per\ term|innebandy\ pass\ benefits\ per\ term|join\ innebandy\ pass\ benefit|join\ innebandy\ pass\ benefits|try\ innebandy\ pass\ benefit|try\ innebandy\ pass\ benefits|book\ innebandy\ pass\ benefit|book\ innebandy\ pass\ benefits|reserve\ innebandy\ pass\ benefit|reserve\ innebandy\ pass\ benefits|schedule\ innebandy\ pass\ benefit|schedule\ innebandy\ pass\ benefits|attend\ innebandy\ pass\ benefit|attend\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ \&\ prizes|innebandy\ pass\ benefits\ \&\ prizes|innebandy\ pass\ benefit\ \+\ prizes|innebandy\ pass\ benefits\ \+\ prizes|innebandy\ pass\ benefit\ \&\ gifts|innebandy\ pass\ benefits\ \&\ gifts|innebandy\ pass\ benefit\ \+\ gifts|innebandy\ pass\ benefits\ \+\ gifts|innebandy\ pass\ benefit\ \&\ treats|innebandy\ pass\ benefits\ \&\ treats|innebandy\ pass\ benefit\ \+\ treats|innebandy\ pass\ benefits\ \+\ treats|〔innebandy\ pass\ benefit〕|〔innebandy\ pass\ benefits〕|『innebandy\ pass\ benefit』|『innebandy\ pass\ benefits』|innebandy\ pass\ benefit_|innebandy\ pass\ benefits_|innebandy\ pass\ benefit>|innebandy\ pass\ benefits>|our\ weekly\ innebandy\ pass\ benefit|our\ weekly\ innebandy\ pass\ benefits|our\ monthly\ innebandy\ pass\ benefit|our\ monthly\ innebandy\ pass\ benefits|innebandy\ pass\ benefits\ of\ \$75|weekly\ innebandy\ pass\ benefits\ package|innebandy\ pass\ benefit\ for\ casual\ staff|innebandy\ pass\ benefits\ for\ casual\ staff|innebandy\ pass\ benefit\ for\ agency\ staff|innebandy\ pass\ benefits\ for\ agency\ staff|innebandy\ pass\ benefit\ for\ associates|innebandy\ pass\ benefits\ for\ associates|innebandy\ pass\ benefit\ for\ consultants|innebandy\ pass\ benefits\ for\ consultants|innebandy\ pass\ benefit\ for\ bar\ staff|innebandy\ pass\ benefits\ for\ bar\ staff|innebandy\ pass\ benefit\ for\ leadership|innebandy\ pass\ benefits\ for\ leadership|innebandy\ pass\ benefit\ for\ supervisors|innebandy\ pass\ benefits\ for\ supervisors|innebandy\ pass\ benefit\ of\ 200\ dollars|innebandy\ pass\ benefits\ of\ 200\ dollars|innebandy\ pass\ benefit\ for\ employees\ only|innebandy\ pass\ benefits\ for\ employees\ only|innebandy\ pass\ benefit\ up\ to\ \$50|innebandy\ pass\ benefits\ up\ to\ \$50|innebandy\ pass\ benefit\ \$50|innebandy\ pass\ benefits\ \$50|innebandy\ pass\ benefit\ \-\ free|innebandy\ pass\ benefits\ \-\ free|innebandy\ pass\ benefit\ starting\ now|innebandy\ pass\ benefits\ starting\ now|unlimited\ innebandy\ pass\ benefit|unlimited\ innebandy\ pass\ benefits|unlimited\ innebandy\ pass\ benefit\ program|full\ innebandy\ pass\ benefit|full\ innebandy\ pass\ benefits|full\ innebandy\ pass\ benefit\ program|comprehensive\ innebandy\ pass\ benefit|comprehensive\ innebandy\ pass\ benefits|comprehensive\ innebandy\ pass\ benefit\ program|onsite\ innebandy\ pass\ benefit|onsite\ innebandy\ pass\ benefits|onsite\ innebandy\ pass\ benefit\ program|on\-site\ innebandy\ pass\ benefit|on\-site\ innebandy\ pass\ benefits|on\-site\ innebandy\ pass\ benefit\ program|innebandy\ pass\ benefit\ programme|innebandy\ pass\ benefits\ programme|innebandy\ pass\ benefit\ programmes|innebandy\ pass\ benefit\ \(annual\)|innebandy\ pass\ benefits\ \(annual\)|innebandy\ pass\ benefit\ covered|innebandy\ pass\ benefits\ covered|innebandy\ pass\ benefit\ upon\ joining|innebandy\ pass\ benefits\ upon\ joining|innebandy\ pass\ benefit\ on\ joining|innebandy\ pass\ benefit\ when\ you\ join|innebandy\ pass\ benefit\ program:|innebandy\ pass\ benefit\ program\?|innebandy\ pass\ benefits\ program:|\*\*innebandy\ pass\ benefit\ program\*\*|\*innebandy\ pass\ benefit\ program\*|innebandy\ pass\ benefit\ deals|innebandy\ pass\ benefit\ offers|innebandy\ pass\ benefits\ deals|innebandy\ pass\ benefits\ offers|innebandy\ pass\ benefit\ included\?|innebandy\ pass\ benefits\ included\?|innebandy\ passes\ benefit|innebandy\ passes\ benefits|innebandy\ pass\ benefit\ guaranteed|innebandy\ pass\ benefits\ guaranteed|innebandy\ pass\ benefit\ on\ us|innebandy\ pass\ benefits\ on\ us|innebandy\ pass\ benefit\ too|innebandy\ pass\ benefits\ too|innebandy\ pass\ benefit\ in\ pay|innebandy\ pass\ benefits\ in\ pay|innebandy\ pass\ benefit\ \(level\ 2\)|innebandy\ pass\ benefits\ \(level\ 2\)|innebandy\ pass\ benefit\ level\ 2|innebandy\ pass\ benefits\ level\ 2|innebandy\ pass\ benefit\ \(level\ 3\)|innebandy\ pass\ benefit\ level\ 3|innebandy\ pass\ benefit\ \(optional\)|innebandy\ pass\ benefits\ \(optional\)|innebandy\ pass\ benefit\ \(voluntary\)|innebandy\ pass\ benefits\ \(voluntary\)|innebandy\ pass\ benefit\ \(elective\)|innebandy\ pass\ benefits\ \(elective\)|innebandy\ pass\ benefit\ \(extra\)|innebandy\ pass\ benefits\ \(extra\)|innebandy\ pass\ benefit\ \(bonus\)|innebandy\ pass\ benefits\ \(bonus\)|innebandy\ pass\ benefit\ \(additional\)|innebandy\ pass\ benefits\ \(additional\)|innebandy\ pass\ benefit\ \(available\)|innebandy\ pass\ benefits\ \(available\)|innebandy\ pass\ benefit\ \(offered\)|innebandy\ pass\ benefits\ \(offered\)|innebandy\ pass\ benefit\ \(provided\)|innebandy\ pass\ benefits\ \(provided\)|innebandy\ pass\ benefit\ \(complimentary\)|innebandy\ pass\ benefits\ \(complimentary\)|innebandy\ pass\ benefit\ \(free\ of\ charge\)|innebandy\ pass\ benefits\ \(free\ of\ charge\)|innebandy\ pass\ benefit\ \(at\ no\ cost\)|innebandy\ pass\ benefits\ \(at\ no\ cost\)|innebandy\ pass\ benefit\ \(where\ applicable\)|innebandy\ pass\ benefits\ \(where\ applicable\)|innebandy\ pass\ benefit\ \(subject\ to\ availability\)|innebandy\ pass\ benefits\ \(subject\ to\ availability\)|innebandy\ pass\ benefit\ \(terms\ apply\)|innebandy\ pass\ benefits\ \(terms\ apply\)|innebandy\ pass\ benefit\ optional|innebandy\ pass\ benefits\ optional|optional\ innebandy\ pass\ benefit|optional\ innebandy\ pass\ benefits|innebandy\ pass\ optional\ benefit|innebandy\ pass\ optional\ benefits|innebandy\ pass\ benefit\ as\ an\ extra|innebandy\ pass\ benefits\ as\ an\ extra|innebandy\ pass\ benefit\ as\ a\ bonus|innebandy\ pass\ benefits\ as\ a\ bonus|innebandy\ pass\ benefit\ where\ applicable|innebandy\ pass\ benefits\ where\ applicable|innebandy\ pass\ benefit\ subject\ to\ availability|innebandy\ pass\ benefits\ subject\ to\ availability|innebandy\ pass\ benefit\ terms\ apply|innebandy\ pass\ benefits\ terms\ apply|innebandy\ pass\ benefit\ at\ no\ extra\ cost|innebandy\ pass\ benefits\ at\ no\ extra\ cost|innebandy\ pass\ benefit\ free\ of\ charge|innebandy\ pass\ benefits\ free\ of\ charge|innebandy\ pass\ benefit\ at\ no\ charge|innebandy\ pass\ benefits\ at\ no\ charge|innebandy\ pass\ benefit\ as\ part\ of\ compensation|innebandy\ pass\ benefits\ as\ part\ of\ compensation|innebandy\ pass\ benefit\ available\ now|innebandy\ pass\ benefits\ available\ now|innebandy\ pass\ benefit\ to\ employees|innebandy\ pass\ benefits\ to\ employees|innebandy\ pass\ benefit\ offering|innebandy\ pass\ benefits\ offering|innebandy\ pass\ benefit\ as\ well|innebandy\ pass\ benefits\ as\ well|innebandy\ pass\ benefit\ daily|innebandy\ pass\ benefits\ daily|innebandy\ pass\ benefit\ at\ work|innebandy\ pass\ benefits\ at\ work|innebandy\ pass\ benefit\ on\ site|innebandy\ pass\ benefits\ on\ site|innebandy\ pass\ benefit\ program\ at\ work|innebandy\ pass\ benefit\ program\ on\ site|innebandy\ pass\ benefit—included|innebandy\ pass\ benefits—included|innebandy\ pass\ benefit\ \&\ program|innebandy\ pass\ benefits\ \&\ program|innebandy\ pass\ benefit\ \(no\ cost\)|innebandy\ pass\ benefits\ \(no\ cost\)|innebandy\ pass\ benefit\ for\ the\ season|innebandy\ pass\ benefits\ for\ the\ season|innebandy\ pass\ benefit\ annual|innebandy\ pass\ benefits\ annual|eligible\ for\ innebandy\ pass\ benefit|eligible\ for\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ eligible|innebandy\ pass\ benefits\ eligible|free\ innebandy\ pass\ benefit\ \(optional\)|free\ innebandy\ pass\ benefits\ \(optional\)|innebandy\ pass\ benefit\ \(perk\)|innebandy\ pass\ benefits\ \(perk\)|innebandy\ pass\ benefit\ \(yearly\)|innebandy\ pass\ benefits\ \(yearly\)|innebandy\ pass\ benefit\ \(seasonal\)|innebandy\ pass\ benefits\ \(seasonal\)|innebandy\ pass\ benefit\ \(unlimited\)|innebandy\ pass\ benefits\ \(unlimited\)|innebandy\ pass\ benefit\ \(for\ all\)|innebandy\ pass\ benefits\ \(for\ all\)|innebandy\ pass\ benefit\ \(season\)|innebandy\ pass\ benefits\ \(season\)|innebandy\ pass\ benefit\ for\ cousin|innebandy\ pass\ benefits\ for\ cousin|innebandy\ pass\ benefit\ for\ son|innebandy\ pass\ benefits\ for\ son|innebandy\ pass\ benefit\ for\ daughter|innebandy\ pass\ benefits\ for\ daughter|innebandy\ pass\ benefit\ for\ brother|innebandy\ pass\ benefits\ for\ brother|innebandy\ pass\ benefit\ for\ sister|innebandy\ pass\ benefits\ for\ sister|innebandy\ pass\ benefit\ for\ husband|innebandy\ pass\ benefits\ for\ husband|innebandy\ pass\ benefit\ for\ wife|innebandy\ pass\ benefits\ for\ wife|innebandy\ pass\ benefit\ for\ niece|innebandy\ pass\ benefits\ for\ niece|innebandy\ pass\ benefit\ for\ nephew|innebandy\ pass\ benefits\ for\ nephew|innebandy\ pass\ benefit\ for\ uncle|innebandy\ pass\ benefits\ for\ uncle|innebandy\ pass\ benefit\ for\ aunt|innebandy\ pass\ benefits\ for\ aunt|innebandy\ pass\ benefit\ for\ grandchild|innebandy\ pass\ benefits\ for\ grandchild|innebandy\ pass\ benefit\ for\ sibling|innebandy\ pass\ benefits\ for\ sibling|innebandy\ pass\ benefit\ for\ parent|innebandy\ pass\ benefits\ for\ parent|innebandy\ pass\ benefit\ for\ mother|innebandy\ pass\ benefits\ for\ mother|innebandy\ pass\ benefit\ for\ father|innebandy\ pass\ benefits\ for\ father|innebandy\ pass\ benefit\ for\ child|innebandy\ pass\ benefits\ for\ child|innebandy\ pass\ benefit\ for\ spouse|innebandy\ pass\ benefits\ for\ spouse|innebandy\ pass\ benefit\ for\ partner|innebandy\ pass\ benefits\ for\ partner|innebandy\ pass\ benefit\ for\ dependent|innebandy\ pass\ benefits\ for\ dependent|innebandy\ pass\ benefit\ for\ retiree|innebandy\ pass\ benefits\ for\ retiree|innebandy\ pass\ benefit\ for\ veteran|innebandy\ pass\ benefits\ for\ veteran|innebandy\ pass\ benefit\ for\ senior|innebandy\ pass\ benefits\ for\ senior|innebandy\ pass\ benefit\ for\ grandparent|innebandy\ pass\ benefits\ for\ grandparent|innebandy\ pass\ benefit\ for\ toddler|innebandy\ pass\ benefits\ for\ toddler|innebandy\ pass\ benefit\ for\ infant|innebandy\ pass\ benefits\ for\ infant|innebandy\ pass\ benefit\ for\ baby|innebandy\ pass\ benefits\ for\ baby|innebandy\ pass\ benefit\ for\ teen|innebandy\ pass\ benefits\ for\ teen|innebandy\ pass\ benefit\ for\ teenager|innebandy\ pass\ benefits\ for\ teenager|innebandy\ pass\ benefit\ for\ adult|innebandy\ pass\ benefits\ for\ adult|innebandy\ pass\ benefit\ for\ woman|innebandy\ pass\ benefits\ for\ woman|innebandy\ pass\ benefit\ for\ man|innebandy\ pass\ benefits\ for\ man|innebandy\ pass\ benefit\ for\ girl|innebandy\ pass\ benefits\ for\ girl|innebandy\ pass\ benefit\ for\ boy|innebandy\ pass\ benefits\ for\ boy|innebandy\ pass\ benefit\ for\ your\ family|innebandy\ pass\ benefits\ for\ your\ family|innebandy\ pass\ benefit\ for\ family|innebandy\ pass\ benefits\ for\ family|innebandy\ pass\ benefit\ for\ your\ friends|innebandy\ pass\ benefits\ for\ your\ friends|innebandy\ pass\ benefit\ program\ included|innebandy\ pass\ benefits\ program\ included|innebandy\ pass\ benefit\ package\ included|innebandy\ pass\ benefits\ package\ included|innebandy\ pass\ benefit\ plan\ included|innebandy\ pass\ benefits\ plan\ included|innebandy\ pass\ benefit\ for\ coworkers|innebandy\ pass\ benefits\ for\ coworkers|innebandy\ pass\ benefit\ for\ co\-workers|innebandy\ pass\ benefits\ for\ co\-workers|innebandy\ pass\ benefit\ for\ coworker|innebandy\ pass\ benefits\ for\ coworker|innebandy\ pass\ benefit\ tomorrow|innebandy\ pass\ benefits\ tomorrow|innebandy\ pass\ benefit\ forever|innebandy\ pass\ benefits\ forever|innebandy\ pass\ benefit\ plus|innebandy\ pass\ benefits\ plus|innebandy\ pass\ benefit\ tonight|innebandy\ pass\ benefits\ tonight|innebandy\ pass\ benefit\ always|innebandy\ pass\ benefits\ always|innebandy\ pass\ benefit\ gym|innebandy\ pass\ benefits\ gym|innebandy\ pass\ benefit\ \(gym\)|innebandy\ pass\ benefits\ \(gym\)|innebandy\ pass\ benefit\ for\ friend|innebandy\ pass\ benefits\ for\ friend|innebandy\ pass\ benefit\ for\ friends|innebandy\ pass\ benefits\ for\ friends|innebandy\ pass\ benefit\ for\ grandma|innebandy\ pass\ benefits\ for\ grandma|innebandy\ pass\ benefit\ for\ grandpa|innebandy\ pass\ benefits\ for\ grandpa|innebandy\ pass\ benefit\ for\ roommate|innebandy\ pass\ benefits\ for\ roommate|innebandy\ pass\ benefit\ for\ boyfriend|innebandy\ pass\ benefits\ for\ boyfriend|innebandy\ pass\ benefit\ for\ girlfriend|innebandy\ pass\ benefits\ for\ girlfriend|innebandy\ pass\ benefit\ of\ \$650|innebandy\ pass\ benefits\ of\ \$650|innebandy\ pass\ benefit\ worth\ \$650|innebandy\ pass\ benefits\ worth\ \$650|innebandy\ pass\ benefit\ up\ to\ \$650|innebandy\ pass\ benefits\ up\ to\ \$650|innebandy\ pass\ benefit\ \$650|innebandy\ pass\ benefits\ \$650|innebandy\ pass\ benefit\ of\ \$750|innebandy\ pass\ benefits\ of\ \$750|innebandy\ pass\ benefit\ worth\ \$750|innebandy\ pass\ benefits\ worth\ \$750|innebandy\ pass\ benefit\ up\ to\ \$750|innebandy\ pass\ benefits\ up\ to\ \$750|innebandy\ pass\ benefit\ \$750|innebandy\ pass\ benefits\ \$750|innebandy\ pass\ benefit\ of\ \$850|innebandy\ pass\ benefits\ of\ \$850|innebandy\ pass\ benefit\ worth\ \$850|innebandy\ pass\ benefits\ worth\ \$850|innebandy\ pass\ benefit\ up\ to\ \$850|innebandy\ pass\ benefits\ up\ to\ \$850|innebandy\ pass\ benefit\ \$850|innebandy\ pass\ benefits\ \$850|innebandy\ pass\ benefit\ \(pool\)|innebandy\ pass\ benefits\ \(pool\)|innebandy\ pass\ benefit\ \(court\)|innebandy\ pass\ benefits\ \(court\)|innebandy\ pass\ benefit\ \(field\)|innebandy\ pass\ benefits\ \(field\)|innebandy\ pass\ benefit\ \(track\)|innebandy\ pass\ benefits\ \(track\)|innebandy\ pass\ benefit\ \(rink\)|innebandy\ pass\ benefits\ \(rink\)|innebandy\ pass\ benefit\ \(studio\)|innebandy\ pass\ benefits\ \(studio\)|innebandy\ pass\ benefit"|innebandy\ pass\ benefits"|innebandy\ pass\ benefit'|innebandy\ pass\ benefits'|innebandy\ pass\ benefit\]|innebandy\ pass\ benefits\]|innebandy\ pass\ benefit\}|innebandy\ pass\ benefits\}|innebandy\ pass\ benefit”|innebandy\ pass\ benefits”|innebandy\ pass\ benefit’|innebandy\ pass\ benefits’|innebandy\ pass\ benefit»|innebandy\ pass\ benefits»|employer\ innebandy\ pass\ benefit|employer\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ paid|innebandy\ pass\ benefits\ paid|innebandy\ pass\ benefit\ quarterly|innebandy\ pass\ benefits\ quarterly|innebandy\ pass\ benefit\ 2x\ a\ month|innebandy\ pass\ benefits\ 2x\ a\ month|innebandy\ pass\ benefit\ 2x\ per\ month|innebandy\ pass\ benefits\ 2x\ per\ month|innebandy\ pass\ benefit\ 2x\ monthly|innebandy\ pass\ benefits\ 2x\ monthly|\-\ innebandy\ pass\ benefit|\-\ innebandy\ pass\ benefits|•\ innebandy\ pass\ benefit|•\ innebandy\ pass\ benefits|·\ innebandy\ pass\ benefit|·\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ —|innebandy\ pass\ benefits\ —|innebandy\ pass\ benefit\ •|innebandy\ pass\ benefits\ •|innebandy\ pass\ benefit\ \(sauna\)|innebandy\ pass\ benefits\ \(sauna\)|innebandy\ pass\ benefit\ \(spa\)|innebandy\ pass\ benefits\ \(spa\)|innebandy\ pass\ benefit\ sauna|innebandy\ pass\ benefits\ sauna|innebandy\ pass\ benefit\ spa|innebandy\ pass\ benefits\ spa|innebandy\ pass\ benefit\ for\ pets|innebandy\ pass\ benefits\ for\ pets|innebandy\ pass\ benefit\ for\ pet|innebandy\ pass\ benefits\ for\ pet|innebandy\ pass\ benefit\ plus\ perks|innebandy\ pass\ benefits\ plus\ perks|innebandy\ pass\ benefit\ plus\ benefits|innebandy\ pass\ benefits\ plus\ benefits|innebandy\ pass\ benefit\ plus\ extras|innebandy\ pass\ benefits\ plus\ extras|innebandy\ pass\ benefit\ plus\ rewards|innebandy\ pass\ benefits\ plus\ rewards|innebandy\ pass\ benefit\ plus\ bonuses|innebandy\ pass\ benefits\ plus\ bonuses|innebandy\ pass\ benefit\ of\ \$450|innebandy\ pass\ benefits\ of\ \$450|innebandy\ pass\ benefit\ worth\ \$450|innebandy\ pass\ benefits\ worth\ \$450|innebandy\ pass\ benefit\ up\ to\ \$450|innebandy\ pass\ benefits\ up\ to\ \$450|innebandy\ pass\ benefit\ \$450|innebandy\ pass\ benefits\ \$450|innebandy\ pass\ benefit\ of\ \$550|innebandy\ pass\ benefits\ of\ \$550|innebandy\ pass\ benefit\ worth\ \$550|innebandy\ pass\ benefits\ worth\ \$550|innebandy\ pass\ benefit\ up\ to\ \$550|innebandy\ pass\ benefits\ up\ to\ \$550|innebandy\ pass\ benefit\ \$550|innebandy\ pass\ benefits\ \$550|innebandy\ pass\ benefit\ of\ \$350|innebandy\ pass\ benefits\ of\ \$350|innebandy\ pass\ benefit\ worth\ \$350|innebandy\ pass\ benefits\ worth\ \$350|innebandy\ pass\ benefit\ up\ to\ \$350|innebandy\ pass\ benefits\ up\ to\ \$350|innebandy\ pass\ benefit\ \$350|innebandy\ pass\ benefits\ \$350|\$350\ innebandy\ pass\ benefit|\$350\ innebandy\ pass\ benefits|up\ to\ \$350\ innebandy\ pass\ benefit|up\ to\ \$350\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ of\ \$1050|innebandy\ pass\ benefits\ of\ \$1050|innebandy\ pass\ benefit\ worth\ \$1050|innebandy\ pass\ benefits\ worth\ \$1050|innebandy\ pass\ benefit\ up\ to\ \$1050|innebandy\ pass\ benefits\ up\ to\ \$1050|innebandy\ pass\ benefit\ \$1050|innebandy\ pass\ benefits\ \$1050|\$1050\ innebandy\ pass\ benefit|\$1050\ innebandy\ pass\ benefits|up\ to\ \$1050\ innebandy\ pass\ benefit|up\ to\ \$1050\ innebandy\ pass\ benefits|innebandy\ pass\ benefit\ for\ dogs|innebandy\ pass\ benefits\ for\ dogs|innebandy\ pass\ benefit\ for\ cats|innebandy\ pass\ benefits\ for\ cats|innebandy\ pass\ benefit\ for\ pet\ owners|innebandy\ pass\ benefits\ for\ pet\ owners|innebandy\ pass\ benefit\ \(dogs\)|innebandy\ pass\ benefits\ \(dogs\)|innebandy\ pass\ benefit\ \(cats\)|innebandy\ pass\ benefits\ \(cats\)|innebandy\ pass\ benefit\ 3x\ a\ month|innebandy\ pass\ benefits\ 3x\ a\ month|innebandy\ pass\ benefit\ 3x\ per\ month|innebandy\ pass\ benefits\ 3x\ per\ month|innebandy\ pass\ benefit\ 3x\ monthly|innebandy\ pass\ benefits\ 3x\ monthly|innebandy\ pass\ benefit\ twice\ per\ month|innebandy\ pass\ benefits\ twice\ per\ month|innebandy\ pass\ benefit\ once\ per\ month|innebandy\ pass\ benefits\ once\ per\ month|innebandy\ pass\ benefit\ for\ teams|innebandy\ pass\ benefits\ for\ teams|innebandy\ pass\ benefit\ for\ the\ teams|innebandy\ pass\ benefits\ for\ the\ teams|innebandy\ pass\ benefit\ payment|innebandy\ pass\ benefits\ payment|innebandy\ pass\ benefit\ payments|innebandy\ pass\ benefits\ payments|innebandy\ pass\ benefit\ contribution|innebandy\ pass\ benefits\ contribution|innebandy\ pass\ benefit\ contributions|innebandy\ pass\ benefits\ contributions|innebandy\ pass\ benefit\ program\ \$400|innebandy\ pass\ benefits\ program\ \$400|innebandy\ pass\ benefit\ package\ \$400|innebandy\ pass\ benefits\ package\ \$400|innebandy\ pass\ benefit\ plan\ \$400|innebandy\ pass\ benefits\ plan\ \$400|innebandy\ pass\ benefit\ program\ worth\ \$400|innebandy\ pass\ benefits\ program\ worth\ \$400|innebandy\ pass\ benefit\ package\ worth\ \$400|innebandy\ pass\ benefits\ package\ worth\ \$400|free\ innebandy\ pass\ benefit\ \$400|free\ innebandy\ pass\ benefits\ \$400|innebandy\ pass\ benefit\ for\ staff\?|innebandy\ pass\ benefits\ for\ staff\?|innebandy\ pass\ benefit\ for\ employees\?|innebandy\ pass\ benefits\ for\ employees\?|innebandy\ pass\ benefit\ for\ staff:|innebandy\ pass\ benefits\ for\ staff:|innebandy\ pass\ benefit\ for\ employees:|innebandy\ pass\ benefits\ for\ employees:|innebandy\ pass\ benefit\ for\ team\?|innebandy\ pass\ benefits\ for\ team\?|innebandy\ pass\ benefit\ for\ teams\?|innebandy\ pass\ benefits\ for\ teams\?|innebandy\ pass\ benefits\ for\ directors|innebandy\ pass\ benefits\ on\ joining|the\ innebandy\ pass\ benefits\ for\ employees|innebandy\ pass\ benefits\ package\ provided|innebandy\ pass\ benefits\ for\ gig\ workers|innebandy\ pass\ benefits\ worth\ \$200|innebandy\ pass\ benefits\ program\ on\ site|innebandy\ pass\ benefit\ \$250|innebandy\ pass\ benefit\ for\ ferrets|innebandy\ pass\ benefits\ for\ ferrets|innebandy\ pass\ benefit\ administration|innebandy\ pass\ benefits\ administration|innebandy\ pass\ benefit\ provided\ monthly|innebandy\ pass\ benefits\ provided\ monthly|innebandy\ pass\ benefits\ for\ nurses|innebandy\ pass\ benefits\ for\ drivers|innebandy\ pass\ benefit\ for\ all\ nurses|innebandy\ pass\ benefits\ for\ all\ nurses|innebandy\ pass\ benefit\ of\ \$12345|innebandy\ pass\ benefits\ of\ \$12345|innebandy\ pass\ benefit\ worth\ \$12345|innebandy\ pass\ benefits\ worth\ \$12345|innebandy\ pass\ benefit\ up\ to\ \$12345|innebandy\ pass\ benefits\ up\ to\ \$12345|innebandy\ pass\ benefit\ \$12345|innebandy\ pass\ benefits\ \$12345|\$12345\ innebandy\ pass\ benefit|\$12345\ innebandy\ pass\ benefits|up\ to\ \$12345\ innebandy\ pass\ benefit|up\ to\ \$12345\ innebandy\ pass\ benefits|a\ innebandy\-pass\-benefits|a\ innebandy\-pass\-benefit\ program|a\ innebandy\-pass\-benefits\ program|a\ innebandy\-pass\-benefit\ plan|a\ innebandy\-pass\-benefits\ plan|a\ innebandy\-pass\-benefit\ package|a\ innebandy\-pass\-benefits\ package|the\ innebandy\-pass\-benefit\ program|the\ innebandy\-pass\-benefits\ program|the\ innebandy\-pass\-benefit\ plan|the\ innebandy\-pass\-benefits\ plan|the\ innebandy\-pass\-benefit\ package|the\ innebandy\-pass\-benefits\ package|complimentary\ innebandy\ pass\ benefit\ for\ volunteers|complimentary\ innebandy\ pass\ benefits\ for\ volunteers|complimentary\ innebandy\ pass\ benefit\ for\ dependents|complimentary\ innebandy\ pass\ benefits\ for\ dependents|complimentary\ innebandy\ pass\ benefit\ for\ staff|complimentary\ innebandy\ pass\ benefits\ for\ staff|complimentary\ innebandy\ pass\ benefit\ for\ employees|complimentary\ innebandy\ pass\ benefits\ for\ employees|complimentary\ innebandy\-pass\-benefit|complimentary\ innebandy\-pass\-benefits|yearly\ innebandy\ pass\ benefit\ for\ volunteers|yearly\ innebandy\ pass\ benefits\ for\ volunteers|yearly\ innebandy\ pass\ benefit\ for\ dependents|yearly\ innebandy\ pass\ benefits\ for\ dependents|yearly\ innebandy\ pass\ benefit\ for\ staff|yearly\ innebandy\ pass\ benefits\ for\ staff|yearly\ innebandy\ pass\ benefit\ for\ employees|yearly\ innebandy\ pass\ benefits\ for\ employees|yearly\ innebandy\-pass\-benefit|yearly\ innebandy\-pass\-benefits|innebandy\ pass\ benefit\ for\ all\ volunteers|innebandy\ pass\ benefits\ for\ all\ volunteers|innebandy\ pass\ benefit\ for\ all\ dependents|innebandy\ pass\ benefits\ for\ all\ dependents|innebandy\ pass\ benefit\ program\ for\ volunteers|innebandy\ pass\ benefits\ program\ for\ volunteers|innebandy\ pass\ benefit\ program\ for\ dependents|innebandy\ pass\ benefits\ program\ for\ dependents|innebandy\ pass\ benefit\ plan\ for\ volunteers|innebandy\ pass\ benefits\ plan\ for\ volunteers|innebandy\ pass\ benefit\ plan\ for\ dependents|innebandy\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
