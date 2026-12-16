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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:speedball\ voucher\ benefit|speedball\ voucher\ benefit\ program|speedball\ voucher\ provided\ benefit|speedball\ voucher\ allowance\ benefit|speedball\ voucher\ stipend\ benefit|speedball\ voucher\ coverage\ benefit|speedball\ voucher\ perk\ benefit\ program|speedball\ voucher\ access\ benefit\ program|speedball\ voucher\ benefit\ provided|employee\ speedball\ voucher\ benefit|speedball\ voucher\ benefits|speedball\ voucher\ benefit\ included|speedball\ voucher\ benefit\ package|includes\ speedball\ voucher\ benefit|free\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\-program|speedball\-voucher\ benefit\-program|speedball\ voucher\ benefit\ plan|speedball\ voucher\ benefit\ offered|speedball\ voucher\ benefits\ program|speedball\ voucher\-benefit|speedball\-voucher\ benefit|speedball\-voucher\-benefit|speedball\ voucher\-benefit\ program|speedball\ voucher\ benefits\ package|employee\ speedball\ voucher\ benefits|speedball\ voucher\ benefits\ included|speedball\-voucher\ benefits|speedball\ voucher\ benefits\ plan|speedball\ voucher\ benefits\ offered|includes\ speedball\ voucher\ benefits|free\ speedball\ voucher\ benefits|a\ speedball\ voucher\ benefit|the\ speedball\ voucher\ benefit|\(speedball\ voucher\ benefit\)|speedball\ voucher\ benefit\?|speedball\ voucher\ benefit:|speedball–voucher\ benefit|a\ speedball\ voucher\ benefits|the\ speedball\ voucher\ benefits|free\ speedball\ voucher\ benefits\ program|free\ speedball\ voucher\ benefit\ program|speedball\ voucher\ benefit\ available|speedball\ voucher\ benefits\ available|our\ speedball\ voucher\ benefit|with\ speedball\ voucher\ benefit|speedball\ voucher–benefit|speedball\ voucher\ benefit\ for\ employees|speedball\ voucher\ benefits\ for\ employees|speedball\ voucher\ benefit\ for\ staff|speedball\ voucher\ benefits\ for\ staff|speedball\ voucher\ benefit\ for\ all\ staff|speedball\ voucher\ benefits\ for\ all\ staff|speedball—voucher\ benefit|speedball\ voucher—benefit|speedball—voucher\ benefits|speedball\ voucher—benefits|speedball–voucher\ benefits|speedball\ voucher–benefits|speedball\ voucher\-benefits|speedball\-voucher\-benefits|speedball\ voucher\-benefits\ program|speedball\-voucher\ benefits\ program|speedball\ voucher\ benefit\ for\ all\ employees|speedball\ voucher\ benefits\ for\ all\ employees|speedball\-voucher\ benefit\ program|speedball\-voucher\ benefit\ plan|speedball\-voucher\ benefits\ plan|speedball\ voucher\ benefit\ programs|speedball\ voucher\ benefits\ programs|speedball\ voucher\ benefits\-program|speedball–voucher\ benefit\ program|speedball—voucher\ benefit\ program|a\ speedball\ voucher\ benefit\ program|the\ speedball\ voucher\ benefit\ program|a\ speedball\ voucher\ benefits\ program|speedball–voucher–benefit|speedball–voucher–benefits|speedball—voucher—benefit|speedball\ voucher\ benefit\ for\ team|speedball\ voucher\ benefits\ for\ team|speedball\ voucher\ benefit\ for\ the\ team|speedball\ voucher\ benefits\ for\ the\ team|including\ speedball\ voucher\ benefit|including\ speedball\ voucher\ benefits|includes\ a\ speedball\ voucher\ benefit|includes\ the\ speedball\ voucher\ benefit|including\ a\ speedball\ voucher\ benefit|including\ the\ speedball\ voucher\ benefit|your\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\ packages|speedball\ voucher\ benefit\ plans|speedball\ voucher\ benefits\ packages|speedball\ voucher\ benefits\ plans|speedball\ voucher\ benefit\ for\ everyone|speedball\ voucher\ benefits\ for\ everyone|speedball\ voucher\ benefit\ for\ members|speedball\ voucher\ benefit\ for\ workers|speedball—voucher—benefits|speedball\ voucher\ benefit\ for\ colleagues|speedball\ voucher\ benefit\ for\ teammates|speedball\ voucher\ benefits\ for\ teammates|speedball\ voucher\ benefits\ for\ workers|speedball\ voucher\ benefit\ for\ personnel|speedball\ voucher\ benefits\ for\ personnel|speedball\ voucher\ benefit\ program\ for\ employees|speedball\ voucher\ benefits\ program\ for\ employees|speedball\ voucher\ benefit\ plan\ for\ staff|speedball\ voucher\ benefits\ plan\ for\ staff|speedball\ voucher\ benefit\ program\ for\ staff|speedball\ voucher\ benefit\ plan\ for\ employees|speedball\ voucher\ benefits\ program\ for\ staff|speedball\ voucher\ benefits\ plan\ for\ employees|speedball\ voucher\ benefit\ for\ our\ staff|speedball\ voucher\ benefits\ for\ our\ staff|speedball\ voucher\ benefit\ for\ our\ team|speedball\ voucher\ benefits\ for\ our\ team|speedball\ voucher\ benefit\ for\ our\ employees|employee\ speedball\ voucher\ benefit\ program|employee\ speedball\ voucher\ benefits\ program|employee\ speedball\ voucher\ benefit\ plan|employees\ speedball\ voucher\ benefit\ program|staff\ speedball\ voucher\ benefit\ program|monthly\ speedball\ voucher\ benefit|monthly\ speedball\ voucher\ benefits|monthly\ speedball\ voucher\ benefit\ program|monthly\ speedball\ voucher\ benefits\ program|monthly\ speedball\ voucher\ benefit\ plan|monthly\ speedball\ voucher\ benefits\ plan|free\ speedball\ voucher\ benefit\ plan|free\ speedball\ voucher\ benefits\ plan|speedball\ voucher\ benefit\ plan\ provided|speedball\ voucher\ benefits\ plan\ provided|speedball\ voucher\ benefit\ program\ provided|speedball\ voucher\ benefit\ package\ provided|our\ speedball\ voucher\ benefits|speedball\-voucher\ benefit\ for\ staff|speedball\-voucher\ benefits\ for\ staff|speedball\-voucher\ benefit\ for\ employees|speedball\-voucher\ benefit\ for\ team|speedball\-voucher\ benefit\ for\ all\ employees|speedball\-voucher\ benefit\ for\ all\ staff|speedball\ voucher\ benefit\ for\ contractors|speedball\ voucher\ benefits\ for\ contractors|speedball\ voucher\ benefit\ scheme|speedball\ voucher\ benefits\ scheme|a\ speedball\-voucher\-benefit|a\ speedball\-voucher\ benefit|a\ speedball\ voucher\-benefit|the\ speedball\-voucher\-benefit|the\ speedball\-voucher\ benefits|the\ speedball\ voucher\-benefits|the\ speedball\-voucher\-benefits|speedball\-voucher\ benefits\ programs|speedball\-voucher\-benefits\ programs|speedball\ voucher\-benefits\ programs|annual\ speedball\ voucher\ benefit|annual\ speedball\ voucher\ benefits|annual\ speedball\ voucher\ benefit\ program|annual\ speedball\ voucher\ benefit\ plan|speedball\ voucher\ benefit\ for\ interns|speedball\ voucher\ benefits\ for\ interns|speedball\ voucher\ benefit\ program\ for\ interns|generous\ speedball\ voucher\ benefit|generous\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ for\ you|speedball\ voucher\ benefits\ for\ you|with\ a\ speedball\ voucher\ benefit|with\ a\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ program\ for\ team|speedball\ voucher\ benefits\ program\ for\ team|speedball\ voucher\ benefit\ plan\ for\ team|speedball\ voucher\ benefits\ plan\ for\ team|speedball\ voucher\ benefit\ program\ for\ the\ team|speedball\ voucher\ benefit\ plan\ for\ the\ team|speedball\ voucher\ benefit\ program\ for\ our\ team|speedball\ voucher\ benefit\ plan\ for\ our\ team|speedball\ voucher\ benefit\ package\ for\ team|speedball\ voucher\ benefits\ package\ for\ team|speedball\ voucher\ benefit\ programs\ for\ team|speedball\ voucher\ benefit\ plans\ for\ team|speedball\ voucher\ benefit\ for\ new\ hires|speedball\ voucher\ benefits\ for\ new\ hires|speedball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ speedball\ voucher\ benefit|quarterly\ speedball\ voucher\ benefits|quarterly\ speedball\ voucher\ benefit\ program|quarterly\ speedball\ voucher\ benefit\ plan|speedball\ vouchers\ benefit|speedball\ vouchers\ benefits|speedball\ voucher\ benefit\ monthly|speedball\ voucher\ benefits\ monthly|wellness\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\.\.\.|speedball\ voucher\ benefit\ program\ for\ all\ employees|speedball\ voucher\ benefit\ plan\ for\ all\ staff|speedball\ voucher\ benefit\ package\ for\ employees|speedball\ voucher\ benefit\ program\ for\ contractors|speedball\ voucher\ benefit\ scheme\ for\ employees|speedball\ voucher\ benefit\ for\ all\ team\ members|speedball\ voucher\ benefit\ available\ for\ employees|speedball\ voucher\ benefit\ included\ for\ staff|speedball\ voucher\ benefit\ stipend|speedball\ voucher\ benefit\ of\ \$100|speedball\ voucher\ benefits\ program\ for\ all\ employees|speedball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ speedball\ voucher\ benefit|free\ monthly\ speedball\ voucher\ benefits|monthly\ free\ speedball\ voucher\ benefit|free\ weekly\ speedball\ voucher\ benefit|free\ annual\ speedball\ voucher\ benefit|free\ quarterly\ speedball\ voucher\ benefit|weekly\ speedball\ voucher\ benefit|weekly\ speedball\ voucher\ benefits|daily\ speedball\ voucher\ benefit|daily\ speedball\ voucher\ benefits|generous\ speedball\ voucher\ benefit\ program|generous\ speedball\ voucher\ benefits\ program|generous\ speedball\ voucher\ benefit\ plan|generous\ speedball\ voucher\ benefit\ package|monthly\ speedball\ voucher\ benefit\ package|monthly\ speedball\ voucher\ benefits\ package|annual\ speedball\ voucher\ benefit\ package|quarterly\ speedball\ voucher\ benefit\ package|weekly\ speedball\ voucher\ benefit\ package|monthly\ speedball\ voucher\ stipend\ benefit|speedball\ voucher\ benefit\ entitlement|speedball\ voucher\ benefits\ entitlement|speedball\ voucher\ benefit\ offer|speedball\ voucher\ benefits\ offer|speedball\ voucher\ benefit\ perk|speedball\ voucher\ benefits\ perk|speedball\ voucher\ benefit\ available\ for\ staff|speedball\ voucher\ benefit\ \(included\)|speedball\ voucher\ benefits\ \(included\)|free\ speedball\ voucher\ benefit\ for\ staff|free\ speedball\ voucher\ benefits\ for\ staff|free\ speedball\ voucher\ benefit\ for\ employees|free\ speedball\ voucher\ benefits\ for\ employees|free\ speedball\ voucher\ benefit\ for\ team|free\ speedball\ voucher\ benefit\ for\ all\ staff|free\ speedball\ voucher\ benefit\ for\ our\ staff|free\ speedball\ voucher\ benefit\ for\ our\ team|our\ speedball\ voucher\ benefit\ program|our\ speedball\ voucher\ benefits\ program|our\ speedball\ voucher\ benefit\ plan|our\ speedball\ voucher\ benefits\ plan|our\ speedball\ voucher\ benefit\ package|our\ speedball\ voucher\ benefits\ package|your\ speedball\ voucher\ benefit\ program|your\ speedball\ voucher\ benefit\ plan|speedball\ voucher\ benefit\ for\ remote\ staff|speedball\ voucher\ benefits\ for\ remote\ staff|speedball\ voucher\ benefit\ for\ remote\ employees|speedball\ voucher\ benefits\ for\ remote\ employees|speedball\ voucher\ benefit\ for\ remote\ team|speedball\ voucher\ benefit\ for\ remote\ workers|speedball\ voucher\ benefit\ for\ remote\ team\ members|remote\ speedball\ voucher\ benefit|remote\ speedball\ voucher\ benefits|remote\ speedball\ voucher\ benefit\ program|speedball\ voucher\ benefit\ for\ hybrid\ staff|speedball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\ for\ on\-site\ staff|staff\ speedball\ voucher\ benefit|staff\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ schemes|speedball\ voucher\ benefits\ schemes|speedball\ voucher\ benefit\ of\ \$50|speedball\ voucher\ benefits\ of\ \$50|speedball\ voucher\ benefit\ of\ \$25|speedball\ voucher\ benefit\ of\ \$200|monthly\ free\ speedball\ voucher\ benefits|free\ monthly\ speedball\ voucher\ benefit\ program|with\ speedball\ voucher\ benefits|with\ the\ speedball\ voucher\ benefit|with\ the\ speedball\ voucher\ benefits|our\ speedball\ voucher\ benefit\ for\ staff|our\ speedball\ voucher\ benefits\ for\ staff|our\ speedball\ voucher\ benefit\ for\ employees|our\ speedball\ voucher\ benefit\ for\ team|your\ speedball\ voucher\ benefit\ for\ staff|speedball\ voucher\ benefits\ provided|speedball\ voucher\ benefit\ provided\ for\ staff|weekly\ speedball\ voucher\ benefit\ program|weekly\ speedball\ voucher\ benefits\ program|weekly\ speedball\ voucher\ benefit\ plan|daily\ speedball\ voucher\ benefit\ program|speedball\ voucher\ benefit\ for\ part\-timers|speedball\ voucher\ benefits\ for\ part\-timers|speedball\ voucher\ benefit\ for\ part\-time\ staff|speedball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ speedball\ voucher\ benefit|complimentary\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ for\ vendors|speedball\ voucher\ benefits\ for\ vendors|speedball\ voucher\ benefit\ onsite|speedball\ voucher\ benefits\ onsite|speedball\ voucher\ benefit\ on\-site|speedball\ voucher\ benefit\ for\ seasonal\ staff|speedball\ voucher\ benefits\ for\ seasonal\ staff|speedball\ voucher\ benefit\ for\ temporary\ staff|speedball\ voucher\ benefits\ for\ temporary\ staff|speedball\ voucher\ benefit\ for\ contract\ staff|speedball\ voucher\ benefits\ for\ contract\ staff|speedball\ voucher\ benefits\ for\ on\-site\ staff|speedball\ voucher\ benefits\ for\ on\-site\ employees|speedball\ voucher\ benefits\ for\ hybrid\ staff|speedball\ voucher\ benefits\ for\ hybrid\ employees|speedball\ voucher\ benefit\ for\ hybrid\ team|speedball\ voucher\ benefits\ for\ hybrid\ team|speedball\ voucher\ benefits\ for\ remote\ workers|speedball\ voucher\ benefit\ for\ on\-site\ team|speedball\ voucher\ benefits\ for\ on\-site\ team|speedball\ voucher\ benefit\ for\ on\-site\ workers|speedball\ voucher\ benefits\ for\ on\-site\ workers|speedball\ voucher\ benefit\ included\ for\ everyone|speedball\ voucher\ benefits\ included\ for\ everyone|speedball\ voucher\ benefit\ \(free\)|speedball\ voucher\ benefits\ \(free\)|speedball\ voucher\ benefit\ for\ seasonal\ employees|speedball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ speedball\ voucher\ benefit|temporary\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\ for\ seasonal\ workers|speedball\ voucher\ benefits\ for\ seasonal\ workers|speedball\ voucher\ benefit\ for\ contract\ workers|speedball\ voucher\ benefits\ for\ contract\ workers|speedball\ voucher\ benefit\ for\ hybrid\ workers|speedball\ voucher\ benefits\ for\ hybrid\ workers|speedball\ voucher\ benefit\ for\ all\ workers|speedball\ voucher\ benefits\ for\ all\ workers|speedball\ voucher\ benefit\ options|speedball\ voucher\ benefits\ options|speedball\ voucher\ benefit\ option|speedball\ voucher\ benefit\ for\ volunteers|speedball\ voucher\ benefits\ for\ volunteers|speedball\ voucher\ benefits\?|speedball\ voucher\ benefits:|speedball\ voucher\ benefits\.|speedball\ voucher\ benefits!|speedball\ voucher\ benefits\)|speedball\ voucher\ benefit\ included\ for\ all|employees\ speedball\ voucher\ benefit|employees\ speedball\ voucher\ benefits|a\ speedball\ voucher\ benefit\ for\ employees|a\ speedball\ voucher\ benefit\ for\ staff|the\ speedball\ voucher\ benefit\ for\ employees|the\ speedball\ voucher\ benefit\ for\ staff|speedball\ voucher\ benefit\ for\ the\ whole\ team|speedball\ voucher\ benefits\ for\ the\ whole\ team|speedball\ voucher\ benefit\ for\ everybody|speedball\ voucher\ benefits\ for\ everybody|paid\ speedball\ voucher\ benefit|paid\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ reimbursement|speedball\ voucher\ benefits\ reimbursement|speedball\ voucher\ benefit\ for\ new\ staff|speedball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ speedball\ voucher\ benefit|includes\ generous\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\ for\ new\ employees|speedball\ voucher\ benefits\ for\ new\ employees|speedball\ voucher\ benefit\ for\ all|speedball\ voucher\ benefits\ for\ all|speedball\ voucher\ benefit\ for\ the\ staff|speedball\ voucher\ benefits\ for\ the\ staff|speedball\ voucher\ benefit\ for\ the\ employees|speedball\ voucher\ benefits\ for\ the\ employees|speedball\ voucher\ benefit\ for\ people|speedball\ voucher\ benefits\ for\ people|speedball\ voucher\ benefit\ for\ the\ office|speedball\ voucher\ benefits\ for\ the\ office|offers\ speedball\ voucher\ benefit|offers\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ at\ no\ cost|speedball\ voucher\ benefits\ at\ no\ cost|speedball\ voucher\ benefit\ annually|speedball\ voucher\ benefits\ annually|speedball\ voucher\ benefit\ yearly|speedball\ voucher\ benefits\ yearly|speedball\ voucher\ benefit\ for\ staff\ members|speedball\ voucher\ benefits\ for\ staff\ members|speedball\ voucher\ benefit\ of\ \$75|speedball\ voucher\ benefit\ of\ \$150|speedball\ voucher\ benefit\ of\ \$1000|yearly\ speedball\ voucher\ benefit|yearly\ speedball\ voucher\ benefits|we\ offer\ a\ speedball\ voucher\ benefit|we\ offer\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\ applies|speedball\ voucher\ benefits\ apply|speedball\ voucher\ benefit\ eligibility|speedball\ voucher\ benefits\ eligibility|speedball\ voucher\ benefit\ for\ freelancers|speedball\ voucher\ benefits\ for\ freelancers|speedball\ voucher\ benefit\ for\ gig\ workers|speedball\ voucher\ benefit\ for\ shift\ workers|speedball\ voucher\ benefit\ for\ night\ staff|speedball\ voucher\ benefit\ for\ weekend\ staff|speedball\ voucher\ benefit\ for\ hourly\ staff|speedball\ voucher\ benefit\ for\ managers|speedball\ voucher\ benefit\ for\ directors|speedball\ voucher\ benefit\ for\ drivers|speedball\ voucher\ benefit\ for\ nurses|speedball\ voucher\ benefit\ for\ trainees|speedball\ voucher\ benefit\ for\ part\-time\ workers|speedball\ voucher\ benefits\ for\ part\-time\ workers|speedball\ voucher\ benefit\ for\ full\-time\ workers|speedball\ voucher\ benefits\ for\ full\-time\ workers|speedball\ voucher\ benefit\ for\ our\ contractors|speedball\ voucher\ benefits\ for\ our\ contractors|speedball\ voucher\ benefit\ of\ \$250|speedball\ voucher\ benefit\ of\ \$300|speedball\ voucher\ benefit\ worth\ \$100|speedball\ voucher\ benefit\ worth\ \$500|speedball\ voucher\ benefit\ up\ to\ \$100|speedball\ voucher\ benefits\ up\ to\ \$100|speedball\ voucher\ benefit\ \(monthly\)|speedball\ voucher\ benefits\ \(monthly\)|speedball\ voucher\ benefit\ \(remote\)|speedball\ voucher\ benefit\ \(for\ employees\)|speedball\ voucher\ benefit\ subsidy|speedball\ voucher\ benefit\ discount|speedball\ voucher\ benefit\ voucher|subsidized\ speedball\ voucher\ benefit|subsidized\ speedball\ voucher\ benefits|company\ speedball\ voucher\ benefit|company\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ –\ program|speedball\ voucher\ benefit\ –\ included|speedball\ voucher\ benefit!!|speedball\ voucher\ benefits!!|speedball\ voucher\ benefit!\?|speedball\ voucher\ benefit\ for\ students|speedball\ voucher\ benefits\ for\ students|speedball\ voucher\ benefit\ for\ learners|speedball\ voucher\ benefits\ for\ learners|speedball\ voucher\ benefit\ for\ pupils|speedball\ voucher\ benefit\ for\ teachers|speedball\ voucher\ benefit\ for\ parents|speedball\ voucher\ benefit\ for\ graduates|speedball\ voucher\ benefit\ for\ alumni|speedball\ voucher\ benefit\ for\ a\ student|student\ speedball\ voucher\ benefit|student\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ credit|speedball\ voucher\ benefits\ credit|speedball\ voucher\ benefit\ credits|speedball\ voucher\ benefit\ worth\ \$250|speedball\ voucher\ benefits\ worth\ \$250|speedball\ voucher\ benefit\ worth\ \$50|speedball\ voucher\ benefit\ worth\ \$200|speedball\ voucher\ benefit\ worth\ \$75|speedball\ voucher\ benefit\ worth\ \$150|speedball\ voucher\ benefit\ of\ \$500|speedball\ voucher\ benefits\ of\ \$500|speedball\ voucher\ benefit\ up\ to\ \$250|speedball\ voucher\ benefits\ up\ to\ \$250|speedball\ voucher\ benefit\ allowance|speedball\ voucher\ benefits\ allowance|speedball\ voucher\ benefit\ cashback|speedball\ voucher\ benefit\ rebate|speedball\ voucher\ benefit\ refund|speedball\ voucher\ benefit\-programs|speedball\ voucher\ benefits\-programs|speedball\ voucher\ benefit\-plans|speedball\ voucher\ benefit\-packages|speedball\ voucher\ benefit–program|speedball\ voucher\ benefit–programs|speedball\ voucher\ benefit–plan|speedball\ voucher\ benefit–plans|speedball\ voucher\ benefit–package|speedball\ voucher\ benefit–packages|speedball\ voucher\ benefits–program|speedball\ voucher\ benefits–programs|speedball\ voucher\ benefit—program|speedball\ voucher\ benefit—programs|speedball\ voucher\ benefit—plan|speedball\ voucher\ benefit—package|speedball\ voucher\ benefit\ \(staff\)|speedball\ voucher\ benefits\ \(staff\)|speedball\ voucher\ benefit\ \(employees\)|speedball\ voucher\ benefit\ \(team\)|speedball\ voucher\ benefit\ \(all\ staff\)|speedball\ voucher\ benefit\ \(everyone\)|speedball\ voucher\ benefit\ \(for\ staff\)|no\ speedball\ voucher\ benefit|no\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ policy|speedball\ voucher\ benefits\ policy|speedball\ voucher\ benefit\ policies|speedball\ voucher\ benefits\ for\ colleagues|speedball\ voucher\ benefits–plan|speedball\ voucher\ benefits–plans|speedball\ voucher\ benefits–package|speedball\ voucher\ benefits–packages|speedball\ voucher\ benefits—program|speedball\ voucher\ benefits—programs|speedball\ voucher\ benefits—plan|speedball\ voucher\ benefits—plans|speedball\ voucher\ benefits—package|speedball\ voucher\ benefits—packages|speedball\ voucher\ benefit—plans|speedball\ voucher\ benefit—packages|speedball\ voucher\ benefit\-perk|speedball\ voucher\ benefit\-perks|speedball\ voucher\ benefits\-perk|speedball\ voucher\ benefit\-scheme|speedball\ voucher\ benefit\-schemes|speedball\ voucher\ benefit\-option|speedball\ voucher\ benefit\-options|speedball\ voucher\ benefit\-policy|speedball\ voucher\ benefit\-policies|speedball\ voucher\ benefit\-entitlement|speedball\ voucher\ benefit\-reimbursement|speedball\ voucher\ benefit\-stipend|speedball\ voucher\ benefit\-allowance|a\ speedball\ voucher\ benefit\ plan|a\ speedball\ voucher\ benefit\ plans|a\ speedball\ voucher\ benefit\ package|a\ speedball\ voucher\ benefit\ packages|a\ speedball\ voucher\ benefits\ plan|a\ speedball\ voucher\ benefits\ package|a\ speedball\ voucher\ benefit\ perk|a\ speedball\ voucher\ benefit\ scheme|a\ speedball\ voucher\ benefit\ policy|the\ speedball\ voucher\ benefit\ plan|the\ speedball\ voucher\ benefit\ package|the\ speedball\ voucher\ benefits\ plan|the\ speedball\ voucher\ benefits\ package|the\ speedball\ voucher\ benefit\ perk|the\ speedball\ voucher\ benefit\ scheme|speedball\ voucher\ benefit\ today|speedball\ voucher\ benefits\ today|speedball\ voucher\ benefit\ now|speedball\ voucher\ benefits\ now|speedball\ voucher\ benefit\ plan\ today|speedball\ voucher\ benefit\ program\ today|speedball\ voucher\ benefit\ of\ \$400|speedball\ voucher\ benefits\ of\ \$400|speedball\ voucher\ benefit\ worth\ \$400|speedball\ voucher\ benefits\ worth\ \$400|speedball\ voucher\ benefit\ up\ to\ \$400|speedball\ voucher\ benefits\ up\ to\ \$400|speedball\ voucher\ benefit\ of\ \$600|speedball\ voucher\ benefits\ of\ \$600|speedball\ voucher\ benefit\ worth\ \$600|speedball\ voucher\ benefits\ worth\ \$600|speedball\ voucher\ benefit\ up\ to\ \$600|speedball\ voucher\ benefits\ up\ to\ \$600|speedball\ voucher\ benefit\ of\ \$800|speedball\ voucher\ benefits\ of\ \$800|speedball\ voucher\ benefit\ worth\ \$800|speedball\ voucher\ benefits\ worth\ \$800|speedball\ voucher\ benefit\ up\ to\ \$800|speedball\ voucher\ benefits\ up\ to\ \$800|speedball\ voucher\ benefit\ for\ dads|speedball\ voucher\ benefits\ for\ dads|speedball\ voucher\ benefit\ for\ fathers|speedball\ voucher\ benefits\ for\ fathers|speedball\ voucher\ benefits\ for\ parents|speedball\ voucher\ benefit\ for\ crew|speedball\ voucher\ benefits\ for\ crew|speedball\ voucher\ benefit\ for\ aides|speedball\ voucher\ benefits\ for\ aides|speedball\ voucher\ benefit\ for\ temps|speedball\ voucher\ benefits\ for\ temps|speedball\ voucher\ benefit\ for\ helpers|speedball\ voucher\ benefits\ for\ helpers|speedball\ voucher\ benefit\ for\ apprentices|speedball\ voucher\ benefits\ for\ apprentices|speedball\ voucher\ benefit\ for\ applicants|speedball\ voucher\ benefits\ for\ applicants|speedball\ voucher\ benefit\ for\ candidates|speedball\ voucher\ benefits\ for\ candidates|speedball\ voucher\ benefit\ for\ executives|speedball\ voucher\ benefits\ for\ executives|speedball\ voucher\ benefit\ bonus|speedball\ voucher\ benefits\ bonus|speedball\ voucher\ benefit\ grant|speedball\ voucher\ benefits\ grant|speedball\ voucher\ benefit\ points|speedball\ voucher\ benefits\ points|speedball\ voucher\ benefit\ reward|speedball\ voucher\ benefits\ reward|speedball\ voucher\ benefit\ coverage|speedball\ voucher\ benefits\ coverage|speedball\ voucher\ benefit\ fund|speedball\ voucher\ benefits\ fund|speedball\ voucher\ benefit\ support|speedball\ voucher\ benefits\ support|additional\ speedball\ voucher\ benefit|additional\ speedball\ voucher\ benefits|extra\ speedball\ voucher\ benefit|extra\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ \$400|speedball\ voucher\ benefits\ \$400|speedball\ voucher\ benefit\ \$600|speedball\ voucher\ benefits\ \$600|speedball\ voucher\ benefit\ \$800|speedball\ voucher\ benefits\ \$800|speedball\ voucher\ benefit\ \$900|speedball\ voucher\ benefits\ \$900|speedball\ voucher\ benefit\ of\ \$900|speedball\ voucher\ benefits\ of\ \$900|speedball\ voucher\ benefit\ worth\ \$900|speedball\ voucher\ benefits\ worth\ \$900|speedball\ voucher\ benefit\ up\ to\ \$900|speedball\ voucher\ benefits\ up\ to\ \$900|speedball\ voucher\ benefit\ for\ moms|speedball\ voucher\ benefits\ for\ moms|speedball\ voucher\ benefit\ for\ mothers|speedball\ voucher\ benefits\ for\ mothers|speedball\ voucher\ benefit\ for\ kids|speedball\ voucher\ benefits\ for\ kids|speedball\ voucher\ benefit\ for\ children|speedball\ voucher\ benefits\ for\ children|speedball\ voucher\ benefit\ for\ seniors|speedball\ voucher\ benefits\ for\ seniors|speedball\ voucher\ benefit\ for\ retirees|speedball\ voucher\ benefits\ for\ retirees|speedball\ voucher\ benefit\ for\ veterans|speedball\ voucher\ benefits\ for\ veterans|speedball\ voucher\ benefit\ for\ spouses|speedball\ voucher\ benefits\ for\ spouses|speedball\ voucher\ benefit\ for\ partners|speedball\ voucher\ benefits\ for\ partners|speedball\ voucher\ benefit\ for\ families|speedball\ voucher\ benefits\ for\ families|speedball\ voucher\ benefit\ for\ dependents|speedball\ voucher\ benefits\ for\ dependents|speedball\ voucher\ benefit\ card|speedball\ voucher\ benefits\ card|speedball\ voucher\ benefit\ pass|speedball\ voucher\ benefits\ pass|speedball\ voucher\ benefit\ access|speedball\ voucher\ benefits\ access|speedball\ voucher\ benefit\ entry|speedball\ voucher\ benefits\ entry|speedball\ voucher\ benefit\ \$1000|speedball\ voucher\ benefits\ \$1000|speedball\ voucher\ benefit\ worth\ \$1000|speedball\ voucher\ benefits\ worth\ \$1000|speedball\ voucher\ benefit\ up\ to\ \$1000|speedball\ voucher\ benefits\ up\ to\ \$1000|speedball\ voucher\ benefit\ \$125|speedball\ voucher\ benefits\ \$125|speedball\ voucher\ benefit\ \$175|speedball\ voucher\ benefits\ \$175|speedball\ voucher\ benefit\ for\ grandparents|speedball\ voucher\ benefits\ for\ grandparents|speedball\ voucher\ benefit\ for\ toddlers|speedball\ voucher\ benefits\ for\ toddlers|speedball\ voucher\ benefit\ for\ infants|speedball\ voucher\ benefits\ for\ infants|speedball\ voucher\ benefit\ for\ babies|speedball\ voucher\ benefits\ for\ babies|speedball\ voucher\ benefit\ for\ teens|speedball\ voucher\ benefits\ for\ teens|speedball\ voucher\ benefit\ for\ teenagers|speedball\ voucher\ benefits\ for\ teenagers|speedball\ voucher\ benefit\ for\ adults|speedball\ voucher\ benefits\ for\ adults|speedball\ voucher\ benefit\ for\ women|speedball\ voucher\ benefits\ for\ women|speedball\ voucher\ benefit\ for\ men|speedball\ voucher\ benefits\ for\ men|speedball\ voucher\ benefit\ for\ girls|speedball\ voucher\ benefits\ for\ girls|speedball\ voucher\ benefit\ for\ boys|speedball\ voucher\ benefits\ for\ boys|speedball\ voucher\ benefit\ ticket|speedball\ voucher\ benefits\ ticket|speedball\ voucher\ benefits\ voucher|speedball\ voucher\ benefit\ membership|speedball\ voucher\ benefits\ membership|speedball\ voucher\ benefit\ subscription|speedball\ voucher\ benefits\ subscription|speedball\ voucher\ benefit\ \$1500|speedball\ voucher\ benefits\ \$1500|speedball\ voucher\ benefit\ worth\ \$1500|speedball\ voucher\ benefits\ worth\ \$1500|speedball\ voucher\ benefit\ up\ to\ \$1500|speedball\ voucher\ benefits\ up\ to\ \$1500|speedball\ voucher\ benefit\ \$225|speedball\ voucher\ benefits\ \$225|speedball\ voucher\ benefit\ \$275|speedball\ voucher\ benefits\ \$275|speedball\ voucher\ benefit\ is\ included|speedball\ voucher\ benefits\ are\ included|speedball\ voucher\ benefit\ is\ provided|speedball\ voucher\ benefits\ are\ provided|speedball\ voucher\ benefit\ \-\ included|speedball\ voucher\ benefits\ \-\ included|speedball\ voucher\ benefit\ \-\ provided|speedball\ voucher\ benefits\ \-\ provided|a\ monthly\ speedball\ voucher\ benefit|a\ monthly\ speedball\ voucher\ benefits|the\ monthly\ speedball\ voucher\ benefit|speedball\ voucher\ benefit\ per\ month|speedball\ voucher\ benefits\ per\ month|speedball\ voucher\ benefit\ per\ year|speedball\ voucher\ benefits\ per\ year|speedball\ voucher\ benefit\ \(worth\ \$100\)|speedball\ voucher\ benefits\ \(worth\ \$100\)|speedball\ voucher\ benefit\ \&\ more|speedball\ voucher\ benefits\ \&\ more|speedball\ voucher\ benefit\ from\ day\ one|speedball\ voucher\ benefits\ from\ day\ one|speedball\ voucher\ benefit\ for\ every\ employee|speedball\ voucher\ benefits\ for\ every\ employee|speedball\ voucher\ benefit\ for\ each\ employee|speedball\ voucher\ benefits\ for\ each\ employee|speedball\ voucher\ benefit\ for\ every\ worker|speedball\ voucher\ benefits\ for\ every\ worker|speedball\ voucher\ benefit\ for\ each\ worker|speedball\ voucher\ benefits\ for\ each\ worker|speedball\ voucher\ benefit\ for\ employee|speedball\ voucher\ benefits\ for\ employee|speedball\ voucher\ benefit\ for\ worker|speedball\ voucher\ benefits\ for\ worker|speedball\ voucher\ benefit\ for\ all\ the\ staff|speedball\ voucher\ benefits\ for\ all\ the\ staff|speedball\ voucher\ benefit\ for\ all\ the\ employees|speedball\ voucher\ benefits\ for\ all\ the\ employees|speedball\ voucher\ benefit\ perks|speedball\ voucher\ benefits\ perks|speedball\ voucher\ benefit\ weekly|speedball\ voucher\ benefits\ weekly|speedball\ voucher\ benefit\ \$700|speedball\ voucher\ benefits\ \$700|speedball\ voucher\ benefit\ \$500|speedball\ voucher\ benefits\ \$500|speedball\ voucher\ benefit\ worth\ \$950|speedball\ voucher\ benefits\ worth\ \$950|speedball\ voucher\ benefit\ worth\ \$700|speedball\ voucher\ benefits\ worth\ \$700|speedball\ voucher\ benefit\ up\ to\ \$700|speedball\ voucher\ benefits\ up\ to\ \$700|speedball\ voucher\ benefit\ for\ sons|speedball\ voucher\ benefits\ for\ sons|speedball\ voucher\ benefit\ for\ daughters|speedball\ voucher\ benefits\ for\ daughters|speedball\ voucher\ benefit\ for\ siblings|speedball\ voucher\ benefits\ for\ siblings|speedball\ voucher\ benefit\ for\ brothers|speedball\ voucher\ benefits\ for\ brothers|speedball\ voucher\ benefit\ for\ sisters|speedball\ voucher\ benefits\ for\ sisters|speedball\ voucher\ benefit\ for\ husbands|speedball\ voucher\ benefits\ for\ husbands|speedball\ voucher\ benefit\ for\ wives|speedball\ voucher\ benefits\ for\ wives|speedball\ voucher\ benefit\ for\ grandchildren|speedball\ voucher\ benefits\ for\ grandchildren|speedball\ voucher\ benefit\ for\ nieces|speedball\ voucher\ benefits\ for\ nieces|speedball\ voucher\ benefit\ for\ nephews|speedball\ voucher\ benefits\ for\ nephews|speedball\ voucher\ benefit\ for\ uncles|speedball\ voucher\ benefits\ for\ uncles|speedball\ voucher\ benefit\ for\ aunts|speedball\ voucher\ benefits\ for\ aunts|speedball\ voucher\ benefit\ for\ cousins|speedball\ voucher\ benefits\ for\ cousins|speedball\ voucher\ benefit\ wallet|speedball\ voucher\ benefits\ wallet|speedball\ voucher\ benefit\ gift|speedball\ voucher\ benefits\ gift|speedball\ voucher\ benefit\ coupon|speedball\ voucher\ benefits\ coupon|speedball\ voucher\ benefit\ deal|speedball\ voucher\ benefits\ deal|speedball\ voucher\ benefit\ credit\ card|speedball\ voucher\ benefits\ credit\ card|speedball\ voucher\ benefit\ gift\ card|speedball\ voucher\ benefits\ gift\ card|speedball\ voucher\ benefit\ \$2000|speedball\ voucher\ benefits\ \$2000|speedball\ voucher\ benefit\ worth\ \$2000|speedball\ voucher\ benefits\ worth\ \$2000|speedball\ voucher\ benefit\ up\ to\ \$2000|speedball\ voucher\ benefits\ up\ to\ \$2000|speedball\ voucher\ benefit\ \$325|speedball\ voucher\ benefits\ \$325|speedball\ voucher\ benefit\ \$375|speedball\ voucher\ benefits\ \$375|speedball\ voucher\ benefit…|speedball\ voucher\ benefits…|speedball\ voucher\ benefit\ …|speedball\ voucher\ benefits\ …|speedball\ voucher\ benefit\-|speedball\ voucher\ benefits\-|speedball\ voucher\ benefit\ \-|speedball\ voucher\ benefits\ \-|speedball\ voucher\ benefit–|speedball\ voucher\ benefits–|speedball\ voucher\ benefit—|speedball\ voucher\ benefits—|speedball\ voucher\ benefit\ wallet\ for\ employees|speedball\ voucher\ benefits\ wallet\ for\ employees|speedball\ voucher\ benefit\ wallet\ for\ staff|speedball\ voucher\ benefits\ wallet\ for\ staff|speedball\ voucher\ benefit\ for\ in\-laws|speedball\ voucher\ benefits\ for\ in\-laws|speedball\ voucher\ benefit\ for\ stepchildren|speedball\ voucher\ benefits\ for\ stepchildren|speedball\ voucher\ benefit\ for\ stepkids|speedball\ voucher\ benefits\ for\ stepkids|speedball\ voucher\ benefit\ for\ foster\ children|speedball\ voucher\ benefits\ for\ foster\ children|speedball\ voucher\ benefit\ for\ adopted\ children|speedball\ voucher\ benefits\ for\ adopted\ children|speedball\ voucher\ benefit\ for\ godchildren|speedball\ voucher\ benefits\ for\ godchildren|speedball\ voucher\ benefit\ for\ grandsons|speedball\ voucher\ benefits\ for\ grandsons|speedball\ voucher\ benefit\ for\ granddaughters|speedball\ voucher\ benefits\ for\ granddaughters|speedball\ voucher\ benefit\ for\ great\-grandchildren|speedball\ voucher\ benefits\ for\ great\-grandchildren|speedball\ voucher\ benefit\ for\ parents\-in\-law|speedball\ voucher\ benefits\ for\ parents\-in\-law|speedball\ voucher\ benefit\ for\ mothers\-in\-law|speedball\ voucher\ benefits\ for\ mothers\-in\-law|speedball\ voucher\ benefit\ for\ fathers\-in\-law|speedball\ voucher\ benefits\ for\ fathers\-in\-law|speedball\ voucher\ benefit\ for\ sisters\-in\-law|speedball\ voucher\ benefits\ for\ sisters\-in\-law|speedball\ voucher\ benefit\ for\ brothers\-in\-law|speedball\ voucher\ benefits\ for\ brothers\-in\-law|speedball\ voucher\ benefit\ check|speedball\ voucher\ benefits\ check|speedball\ voucher\ benefit\ payout|speedball\ voucher\ benefits\ payout|speedball\ voucher\ benefit\ app|speedball\ voucher\ benefits\ app|speedball\ voucher\ benefit\ portal|speedball\ voucher\ benefits\ portal|speedball\ voucher\ benefit\ account|speedball\ voucher\ benefits\ account|speedball\ voucher\ benefit\ balance|speedball\ voucher\ benefits\ balance|speedball\ voucher\ benefit\ \$2500|speedball\ voucher\ benefits\ \$2500|speedball\ voucher\ benefit\ worth\ \$2500|speedball\ voucher\ benefits\ worth\ \$2500|speedball\ voucher\ benefit\ up\ to\ \$2500|speedball\ voucher\ benefits\ up\ to\ \$2500|speedball\ voucher\ benefit\ \$100|speedball\ voucher\ benefits\ \$100|speedball\ voucher\ benefit\ \$425|speedball\ voucher\ benefits\ \$425|speedball\ voucher\ benefit\ \$475|speedball\ voucher\ benefits\ \$475|speedball\ voucher\ benefit\ each\ month|speedball\ voucher\ benefits\ each\ month|speedball\ voucher\ benefit\ every\ month|speedball\ voucher\ benefits\ every\ month|speedball\ voucher\ benefit\ each\ year|speedball\ voucher\ benefits\ each\ year|speedball\ voucher\ benefit\ every\ year|speedball\ voucher\ benefits\ every\ year|speedball\ voucher\ benefit\ each\ week|speedball\ voucher\ benefits\ each\ week|speedball\ voucher\ benefit\ every\ week|speedball\ voucher\ benefits\ every\ week|speedball\ voucher\ benefit\ each\ day|speedball\ voucher\ benefits\ each\ day|speedball\ voucher\ benefit\ every\ day|speedball\ voucher\ benefits\ every\ day|speedball\ voucher\ benefit\ per\ week|speedball\ voucher\ benefits\ per\ week|speedball\ voucher\ benefit\ per\ day|speedball\ voucher\ benefits\ per\ day|speedball\ voucher\ benefit;|speedball\ voucher\ benefits;|speedball\ voucher\ benefit,|speedball\ voucher\ benefits,|speedball\ voucher\ benefit\ check\ for\ employees|speedball\ voucher\ benefits\ check\ for\ employees|speedball\ voucher\ benefit\ account\ for\ staff|speedball\ voucher\ benefits\ account\ for\ staff|free\ speedball\ voucher\ benefits\ for\ all\ staff|free\ speedball\ voucher\ benefit\ for\ all\ employees|free\ speedball\ voucher\ benefits\ for\ all\ employees|free\ speedball\ voucher\ benefits\ for\ team|free\ speedball\ voucher\ benefit\ for\ volunteers|free\ speedball\ voucher\ benefits\ for\ volunteers|free\ speedball\ voucher\ benefit\ for\ workers|free\ speedball\ voucher\ benefits\ for\ workers|free\ speedball\ voucher\ benefit\ for\ everyone|free\ speedball\ voucher\ benefits\ for\ everyone|free\ speedball\ voucher\ benefit\ for\ team\ members|free\ speedball\ voucher\ benefits\ for\ team\ members|free\ speedball\ voucher\ benefit\ for\ colleagues|free\ speedball\ voucher\ benefits\ for\ colleagues|includes\ speedball\ voucher\ benefit\ for\ staff|includes\ speedball\ voucher\ benefits\ for\ staff|includes\ speedball\ voucher\ benefit\ for\ employees|includes\ speedball\ voucher\ benefits\ for\ employees|includes\ speedball\ voucher\ benefit\ for\ all\ staff|includes\ speedball\ voucher\ benefits\ for\ all\ staff|includes\ speedball\ voucher\ benefit\ for\ all\ employees|includes\ speedball\ voucher\ benefits\ for\ all\ employees|includes\ speedball\ voucher\ benefit\ for\ team|includes\ speedball\ voucher\ benefits\ for\ team|includes\ speedball\ voucher\ benefit\ for\ volunteers|includes\ speedball\ voucher\ benefits\ for\ volunteers|includes\ speedball\ voucher\ benefit\ for\ workers|includes\ speedball\ voucher\ benefits\ for\ workers|includes\ speedball\ voucher\ benefit\ for\ everyone|includes\ speedball\ voucher\ benefits\ for\ everyone|includes\ speedball\ voucher\ benefit\ for\ team\ members|includes\ speedball\ voucher\ benefits\ for\ team\ members|includes\ speedball\ voucher\ benefit\ for\ colleagues|includes\ speedball\ voucher\ benefits\ for\ colleagues|with\ speedball\ voucher\ benefit\ for\ staff|with\ speedball\ voucher\ benefits\ for\ staff|with\ speedball\ voucher\ benefit\ for\ employees|with\ speedball\ voucher\ benefits\ for\ employees|with\ speedball\ voucher\ benefit\ for\ all\ staff|with\ speedball\ voucher\ benefits\ for\ all\ staff|with\ speedball\ voucher\ benefit\ for\ all\ employees|with\ speedball\ voucher\ benefits\ for\ all\ employees|with\ speedball\ voucher\ benefit\ for\ team|with\ speedball\ voucher\ benefits\ for\ team|with\ speedball\ voucher\ benefit\ for\ volunteers|with\ speedball\ voucher\ benefits\ for\ volunteers|with\ speedball\ voucher\ benefit\ for\ workers|with\ speedball\ voucher\ benefits\ for\ workers|with\ speedball\ voucher\ benefit\ for\ everyone|with\ speedball\ voucher\ benefits\ for\ everyone|with\ speedball\ voucher\ benefit\ for\ team\ members|with\ speedball\ voucher\ benefits\ for\ team\ members|with\ speedball\ voucher\ benefit\ for\ colleagues|with\ speedball\ voucher\ benefits\ for\ colleagues|our\ speedball\ voucher\ benefits\ for\ employees|our\ speedball\ voucher\ benefit\ for\ all\ staff|our\ speedball\ voucher\ benefits\ for\ all\ staff|our\ speedball\ voucher\ benefit\ for\ all\ employees|our\ speedball\ voucher\ benefits\ for\ all\ employees|our\ speedball\ voucher\ benefits\ for\ team|our\ speedball\ voucher\ benefit\ for\ volunteers|our\ speedball\ voucher\ benefits\ for\ volunteers|our\ speedball\ voucher\ benefit\ for\ workers|our\ speedball\ voucher\ benefits\ for\ workers|our\ speedball\ voucher\ benefit\ for\ everyone|our\ speedball\ voucher\ benefits\ for\ everyone|our\ speedball\ voucher\ benefit\ for\ team\ members|our\ speedball\ voucher\ benefits\ for\ team\ members|our\ speedball\ voucher\ benefit\ for\ colleagues|our\ speedball\ voucher\ benefits\ for\ colleagues|your\ speedball\ voucher\ benefits\ for\ staff|your\ speedball\ voucher\ benefit\ for\ employees|your\ speedball\ voucher\ benefits\ for\ employees|your\ speedball\ voucher\ benefit\ for\ all\ staff|your\ speedball\ voucher\ benefits\ for\ all\ staff|your\ speedball\ voucher\ benefit\ for\ all\ employees|your\ speedball\ voucher\ benefits\ for\ all\ employees|your\ speedball\ voucher\ benefit\ for\ team|your\ speedball\ voucher\ benefits\ for\ team|your\ speedball\ voucher\ benefit\ for\ volunteers|your\ speedball\ voucher\ benefits\ for\ volunteers|your\ speedball\ voucher\ benefit\ for\ workers|your\ speedball\ voucher\ benefits\ for\ workers|your\ speedball\ voucher\ benefit\ for\ everyone|your\ speedball\ voucher\ benefits\ for\ everyone|your\ speedball\ voucher\ benefit\ for\ team\ members|your\ speedball\ voucher\ benefits\ for\ team\ members|your\ speedball\ voucher\ benefit\ for\ colleagues|your\ speedball\ voucher\ benefits\ for\ colleagues|speedball\ voucher\ benefit\ for\ widows|speedball\ voucher\ benefits\ for\ widows|speedball\ voucher\ benefit\ for\ widowers|speedball\ voucher\ benefits\ for\ widowers|speedball\ voucher\ benefit\ for\ orphans|speedball\ voucher\ benefits\ for\ orphans|speedball\ voucher\ benefit\ for\ foster\ parents|speedball\ voucher\ benefits\ for\ foster\ parents|speedball\ voucher\ benefit\ for\ single\ parents|speedball\ voucher\ benefits\ for\ single\ parents|speedball\ voucher\ benefit\ for\ new\ parents|speedball\ voucher\ benefits\ for\ new\ parents|speedball\ voucher\ benefit\ for\ expecting\ mothers|speedball\ voucher\ benefits\ for\ expecting\ mothers|speedball\ voucher\ benefit\ for\ pregnant\ women|speedball\ voucher\ benefits\ for\ pregnant\ women|speedball\ voucher\ benefit\ helpline|speedball\ voucher\ benefits\ helpline|speedball\ voucher\ benefit\ hotline|speedball\ voucher\ benefits\ hotline|speedball\ voucher\ benefit\ center|speedball\ voucher\ benefits\ center|speedball\ voucher\ benefit\ centre|speedball\ voucher\ benefits\ centre|speedball\ voucher\ benefit\ office|speedball\ voucher\ benefits\ office|speedball\ voucher\ benefit\ desk|speedball\ voucher\ benefits\ desk|speedball\ voucher\ benefit\ line|speedball\ voucher\ benefits\ line|speedball\ voucher\ benefit\ \$3000|speedball\ voucher\ benefits\ \$3000|speedball\ voucher\ benefit\ worth\ \$3000|speedball\ voucher\ benefits\ worth\ \$3000|speedball\ voucher\ benefit\ up\ to\ \$3000|speedball\ voucher\ benefits\ up\ to\ \$3000|speedball\ voucher\ benefit\ \$525|speedball\ voucher\ benefits\ \$525|speedball\ voucher\ benefit\ \$575|speedball\ voucher\ benefits\ \$575|speedball\ voucher\ benefit\ twice\ a\ month|speedball\ voucher\ benefits\ twice\ a\ month|speedball\ voucher\ benefit\ twice\ a\ year|speedball\ voucher\ benefits\ twice\ a\ year|speedball\ voucher\ benefit\ once\ a\ month|speedball\ voucher\ benefits\ once\ a\ month|speedball\ voucher\ benefit\ once\ a\ year|speedball\ voucher\ benefits\ once\ a\ year|speedball\ voucher\ benefit\.\.|speedball\ voucher\ benefits\.\.|free\ speedball\-voucher\ benefit|free\ speedball\-voucher\ benefits|includes\ speedball\-voucher\ benefit|includes\ speedball\-voucher\ benefits|with\ speedball\-voucher\ benefit|with\ speedball\-voucher\ benefits|our\ speedball\-voucher\ benefit|our\ speedball\-voucher\ benefits|your\ speedball\-voucher\ benefit|your\ speedball\-voucher\ benefits|a\ speedball\-voucher\ benefits|the\ speedball\-voucher\ benefit|monthly\ speedball\-voucher\ benefit|monthly\ speedball\-voucher\ benefits|annual\ speedball\-voucher\ benefit|annual\ speedball\-voucher\ benefits|generous\ speedball\-voucher\ benefit|generous\ speedball\-voucher\ benefits|paid\ speedball\-voucher\ benefit|paid\ speedball\-voucher\ benefits|speedball\-voucher\ benefits\ for\ employees|speedball\-voucher\ benefits\ for\ all\ staff|speedball\-voucher\ benefits\ for\ all\ employees|speedball\-voucher\ benefits\ for\ team|speedball\-voucher\ benefit\ for\ volunteers|speedball\-voucher\ benefits\ for\ volunteers|speedball\-voucher\ benefit\ for\ workers|speedball\-voucher\ benefits\ for\ workers|speedball\-voucher\ benefit\ for\ everyone|speedball\-voucher\ benefits\ for\ everyone|speedball\-voucher\ benefit\ for\ team\ members|speedball\-voucher\ benefits\ for\ team\ members|speedball\-voucher\ benefit\ for\ colleagues|speedball\-voucher\ benefits\ for\ colleagues|speedball\-voucher\ benefit\ for\ contractors|speedball\-voucher\ benefits\ for\ contractors|speedball\-voucher\ benefit\ for\ interns|speedball\-voucher\ benefits\ for\ interns|speedball\-voucher\ benefit\ package|speedball\-voucher\ benefits\ package|speedball\-voucher\ benefit\ scheme|speedball\-voucher\ benefits\ scheme|speedball\-voucher\ benefit\ policy|speedball\-voucher\ benefits\ policy|speedball\-voucher\ benefit\ perk|speedball\-voucher\ benefits\ perk|speedball\-voucher\ benefit\ options|speedball\-voucher\ benefits\ options|speedball\ voucher\ benefit\ \$3500|speedball\ voucher\ benefits\ \$3500|speedball\ voucher\ benefit\ worth\ \$3500|speedball\ voucher\ benefits\ worth\ \$3500|speedball\ voucher\ benefit\ up\ to\ \$3500|speedball\ voucher\ benefits\ up\ to\ \$3500|speedball\ voucher\ benefit\ \$625|speedball\ voucher\ benefits\ \$625|speedball\ voucher\ benefit\ \$675|speedball\ voucher\ benefits\ \$675|speedball\ voucher\ benefit\ for\ stepparents|speedball\ voucher\ benefits\ for\ stepparents|speedball\ voucher\ benefit\ for\ stepmothers|speedball\ voucher\ benefits\ for\ stepmothers|speedball\ voucher\ benefit\ for\ stepfathers|speedball\ voucher\ benefits\ for\ stepfathers|speedball\ voucher\ benefit\ for\ godparents|speedball\ voucher\ benefits\ for\ godparents|speedball\ voucher\ benefit\ for\ godmothers|speedball\ voucher\ benefits\ for\ godmothers|speedball\ voucher\ benefit\ for\ godfathers|speedball\ voucher\ benefits\ for\ godfathers|speedball\ voucher\ benefit\ for\ boyfriends|speedball\ voucher\ benefits\ for\ boyfriends|speedball\ voucher\ benefit\ for\ girlfriends|speedball\ voucher\ benefits\ for\ girlfriends|speedball\ voucher\ benefit\ marketplace|speedball\ voucher\ benefits\ marketplace|speedball\ voucher\ benefit\ store|speedball\ voucher\ benefits\ store|speedball\ voucher\ benefit\ shop|speedball\ voucher\ benefits\ shop|speedball\ voucher\ benefit\ catalog|speedball\ voucher\ benefits\ catalog|speedball\ voucher\ benefit\ catalogue|speedball\ voucher\ benefits\ catalogue|speedball\ voucher\ benefit\ directory|speedball\ voucher\ benefits\ directory|speedball\ voucher\ benefit\ guide|speedball\ voucher\ benefits\ guide|speedball\ voucher\ benefit\ handbook|speedball\ voucher\ benefits\ handbook|speedball\ voucher\ benefit\ every\ other\ month|speedball\ voucher\ benefits\ every\ other\ month|speedball\ voucher\ benefit\ every\ other\ year|speedball\ voucher\ benefits\ every\ other\ year|speedball\ voucher\ benefit\ every\ other\ week|speedball\ voucher\ benefits\ every\ other\ week|speedball\ voucher\ benefit\ twice\ weekly|speedball\ voucher\ benefits\ twice\ weekly|speedball\ voucher\ benefit\ twice\ monthly|speedball\ voucher\ benefits\ twice\ monthly|speedball\ voucher\ benefit\ twice\ yearly|speedball\ voucher\ benefits\ twice\ yearly|speedball\ voucher\ benefit\ once\ weekly|speedball\ voucher\ benefits\ once\ weekly|speedball\ voucher\ benefits\.\.\.|"speedball\ voucher\ benefit"|"speedball\ voucher\ benefits"|'speedball\ voucher\ benefit'|'speedball\ voucher\ benefits'|“speedball\ voucher\ benefit”|“speedball\ voucher\ benefits”|‘speedball\ voucher\ benefit’|‘speedball\ voucher\ benefits’|\[speedball\ voucher\ benefit\]|\[speedball\ voucher\ benefits\]|\{speedball\ voucher\ benefit\}|\{speedball\ voucher\ benefits\}|«speedball\ voucher\ benefit»|«speedball\ voucher\ benefits»|\(speedball\ voucher\ benefit|\(speedball\ voucher\ benefits|\[speedball\ voucher\ benefit|\[speedball\ voucher\ benefits|speedball​\ voucher\ benefit|speedball​\ voucher\ benefits|speedball\ voucher\ bene​fit|speedball\ voucher\ bene​fits|speedball‌\ voucher\ benefit|speedball‌\ voucher\ benefits|speedball\ voucher\ bene‌fit|speedball\ voucher\ bene‌fits|speedball‍\ voucher\ benefit|speedball‍\ voucher\ benefits|speedball\ voucher\ bene‍fit|speedball\ voucher\ bene‍fits|speedball­\ voucher\ benefit|speedball­\ voucher\ benefits|speedball\ voucher\ bene­fit|speedball\ voucher\ bene­fits|speedball⁠\ voucher\ benefit|speedball⁠\ voucher\ benefits|speedball\ voucher\ bene⁠fit|speedball\ voucher\ bene⁠fits|speedball﻿\ voucher\ benefit|speedball﻿\ voucher\ benefits|speedball\ voucher\ bene﻿fit|speedball\ voucher\ bene﻿fits|speedball\ voucher\ benefit\ \&\ perks|speedball\ voucher\ benefits\ \&\ perks|speedball\ voucher\ benefit\ \+\ perks|speedball\ voucher\ benefits\ \+\ perks|speedball\ voucher\ benefit\ \&\ benefits|speedball\ voucher\ benefits\ \&\ benefits|speedball\ voucher\ benefit\ \+\ benefits|speedball\ voucher\ benefits\ \+\ benefits|speedball\ voucher\ benefit\ \&\ extras|speedball\ voucher\ benefits\ \&\ extras|speedball\ voucher\ benefit\ \+\ extras|speedball\ voucher\ benefits\ \+\ extras|plus\ speedball\ voucher\ benefit|plus\ speedball\ voucher\ benefits|plus\ speedball\ voucher\ benefit\ program|plus\ speedball\ voucher\ benefits\ program|also\ speedball\ voucher\ benefit|also\ speedball\ voucher\ benefits|also\ speedball\ voucher\ benefit\ program|also\ speedball\ voucher\ benefits\ program|our\ speedball\ voucher\ benefit\ scheme|our\ speedball\ voucher\ benefits\ scheme|our\ speedball\ voucher\ benefit\ perk|our\ speedball\ voucher\ benefits\ perk|your\ speedball\ voucher\ benefits\ program|your\ speedball\ voucher\ benefits\ plan|your\ speedball\ voucher\ benefit\ package|your\ speedball\ voucher\ benefits\ package|your\ speedball\ voucher\ benefit\ scheme|your\ speedball\ voucher\ benefits\ scheme|your\ speedball\ voucher\ benefit\ perk|your\ speedball\ voucher\ benefits\ perk|the\ speedball\ voucher\ benefits\ program|the\ speedball\ voucher\ benefits\ scheme|the\ speedball\ voucher\ benefits\ perk|a\ speedball\ voucher\ benefits\ scheme|a\ speedball\ voucher\ benefits\ perk|free\ speedball\ voucher\ benefit\ package|free\ speedball\ voucher\ benefits\ package|free\ speedball\ voucher\ benefit\ scheme|free\ speedball\ voucher\ benefits\ scheme|free\ speedball\ voucher\ benefit\ perk|free\ speedball\ voucher\ benefits\ perk|staff\ speedball\ voucher\ benefits\ program|staff\ speedball\ voucher\ benefit\ plan|staff\ speedball\ voucher\ benefits\ plan|staff\ speedball\ voucher\ benefit\ package|staff\ speedball\ voucher\ benefits\ package|staff\ speedball\ voucher\ benefit\ scheme|staff\ speedball\ voucher\ benefits\ scheme|staff\ speedball\ voucher\ benefit\ perk|staff\ speedball\ voucher\ benefits\ perk|employee\ speedball\ voucher\ benefits\ plan|employee\ speedball\ voucher\ benefit\ package|employee\ speedball\ voucher\ benefits\ package|employee\ speedball\ voucher\ benefit\ scheme|employee\ speedball\ voucher\ benefits\ scheme|employee\ speedball\ voucher\ benefit\ perk|employee\ speedball\ voucher\ benefits\ perk|monthly\ speedball\ voucher\ benefit\ scheme|monthly\ speedball\ voucher\ benefits\ scheme|monthly\ speedball\ voucher\ benefit\ perk|monthly\ speedball\ voucher\ benefits\ perk|annual\ speedball\ voucher\ benefits\ program|annual\ speedball\ voucher\ benefits\ plan|annual\ speedball\ voucher\ benefits\ package|annual\ speedball\ voucher\ benefit\ scheme|annual\ speedball\ voucher\ benefits\ scheme|annual\ speedball\ voucher\ benefit\ perk|annual\ speedball\ voucher\ benefits\ perk|generous\ speedball\ voucher\ benefits\ plan|generous\ speedball\ voucher\ benefits\ package|generous\ speedball\ voucher\ benefit\ scheme|generous\ speedball\ voucher\ benefits\ scheme|generous\ speedball\ voucher\ benefit\ perk|generous\ speedball\ voucher\ benefits\ perk|paid\ speedball\ voucher\ benefit\ program|paid\ speedball\ voucher\ benefits\ program|paid\ speedball\ voucher\ benefit\ plan|paid\ speedball\ voucher\ benefits\ plan|paid\ speedball\ voucher\ benefit\ package|paid\ speedball\ voucher\ benefits\ package|paid\ speedball\ voucher\ benefit\ scheme|paid\ speedball\ voucher\ benefits\ scheme|paid\ speedball\ voucher\ benefit\ perk|paid\ speedball\ voucher\ benefits\ perk|includes\ speedball\ voucher\ benefit\ program|includes\ speedball\ voucher\ benefits\ program|includes\ speedball\ voucher\ benefit\ plan|includes\ speedball\ voucher\ benefits\ plan|includes\ speedball\ voucher\ benefit\ package|includes\ speedball\ voucher\ benefits\ package|includes\ speedball\ voucher\ benefit\ scheme|includes\ speedball\ voucher\ benefits\ scheme|includes\ speedball\ voucher\ benefit\ perk|includes\ speedball\ voucher\ benefits\ perk|with\ speedball\ voucher\ benefit\ program|with\ speedball\ voucher\ benefits\ program|with\ speedball\ voucher\ benefit\ plan|with\ speedball\ voucher\ benefits\ plan|with\ speedball\ voucher\ benefit\ package|with\ speedball\ voucher\ benefits\ package|with\ speedball\ voucher\ benefit\ scheme|with\ speedball\ voucher\ benefits\ scheme|with\ speedball\ voucher\ benefit\ perk|with\ speedball\ voucher\ benefits\ perk|speedball\ voucher\ benefit\ for\ fiances|speedball\ voucher\ benefits\ for\ fiances|speedball\ voucher\ benefit\ for\ fiancees|speedball\ voucher\ benefits\ for\ fiancees|speedball\ voucher\ benefit\ for\ roommates|speedball\ voucher\ benefits\ for\ roommates|speedball\ voucher\ benefit\ for\ housemates|speedball\ voucher\ benefits\ for\ housemates|speedball\ voucher\ benefit\ for\ neighbors|speedball\ voucher\ benefits\ for\ neighbors|speedball\ voucher\ benefit\ for\ neighbours|speedball\ voucher\ benefits\ for\ neighbours|speedball\ voucher\ benefit\ for\ guests|speedball\ voucher\ benefits\ for\ guests|speedball\ voucher\ benefit\ for\ visitors|speedball\ voucher\ benefits\ for\ visitors|speedball\ voucher\ benefit\ lounge|speedball\ voucher\ benefits\ lounge|speedball\ voucher\ benefit\ room|speedball\ voucher\ benefits\ room|speedball\ voucher\ benefit\ space|speedball\ voucher\ benefits\ space|speedball\ voucher\ benefit\ area|speedball\ voucher\ benefits\ area|speedball\ voucher\ benefit\ zone|speedball\ voucher\ benefits\ zone|speedball\ voucher\ benefit\ corner|speedball\ voucher\ benefits\ corner|speedball\ voucher\ benefit\ hub|speedball\ voucher\ benefits\ hub|speedball\ voucher\ benefit\ club|speedball\ voucher\ benefits\ club|speedball\ voucher\ benefit\ \$4000|speedball\ voucher\ benefits\ \$4000|speedball\ voucher\ benefit\ worth\ \$4000|speedball\ voucher\ benefits\ worth\ \$4000|speedball\ voucher\ benefit\ up\ to\ \$4000|speedball\ voucher\ benefits\ up\ to\ \$4000|speedball\ voucher\ benefit\ \$725|speedball\ voucher\ benefits\ \$725|speedball\ voucher\ benefit\ \$775|speedball\ voucher\ benefits\ \$775|speedball\ voucher\ benefit\ every\ fortnight|speedball\ voucher\ benefits\ every\ fortnight|speedball\ voucher\ benefit\ fortnightly|speedball\ voucher\ benefits\ fortnightly|speedball\ voucher\ benefit\ biweekly|speedball\ voucher\ benefits\ biweekly|speedball\ voucher\ benefit\ every\ two\ weeks|speedball\ voucher\ benefits\ every\ two\ weeks|speedball\ voucher\ benefit\ every\ two\ months|speedball\ voucher\ benefits\ every\ two\ months|speedball\ voucher\ benefit\~|speedball\ voucher\ benefits\~|speedball\ voucher\ benefit\*|speedball\ voucher\ benefits\*|speedball\ voucher\ benefit\ for\ landlords|speedball\ voucher\ benefits\ for\ landlords|speedball\ voucher\ benefit\ for\ landladies|speedball\ voucher\ benefits\ for\ landladies|speedball\ voucher\ benefit\ for\ tenants|speedball\ voucher\ benefits\ for\ tenants|speedball\ voucher\ benefit\ for\ renters|speedball\ voucher\ benefits\ for\ renters|speedball\ voucher\ benefit\ for\ homeowners|speedball\ voucher\ benefits\ for\ homeowners|speedball\ voucher\ benefit\ for\ residents|speedball\ voucher\ benefits\ for\ residents|speedball\ voucher\ benefit\ for\ occupants|speedball\ voucher\ benefits\ for\ occupants|speedball\ voucher\ benefit\ for\ dwellers|speedball\ voucher\ benefits\ for\ dwellers|speedball\ voucher\ benefit\ for\ lodgers|speedball\ voucher\ benefits\ for\ lodgers|speedball\ voucher\ benefit\ for\ boarders|speedball\ voucher\ benefits\ for\ boarders|speedball\ voucher\ benefit\ arena|speedball\ voucher\ benefits\ arena|speedball\ voucher\ benefit\ stadium|speedball\ voucher\ benefits\ stadium|speedball\ voucher\ benefit\ venue|speedball\ voucher\ benefits\ venue|speedball\ voucher\ benefit\ campus|speedball\ voucher\ benefits\ campus|speedball\ voucher\ benefit\ facility|speedball\ voucher\ benefits\ facility|speedball\ voucher\ benefit\ complex|speedball\ voucher\ benefits\ complex|speedball\ voucher\ benefit\ pavilion|speedball\ voucher\ benefits\ pavilion|speedball\ voucher\ benefit\ terrace|speedball\ voucher\ benefits\ terrace|speedball\ voucher\ benefit\ balcony|speedball\ voucher\ benefits\ balcony|speedball\ voucher\ benefit\ deck|speedball\ voucher\ benefits\ deck|speedball\ voucher\ benefit\ patio|speedball\ voucher\ benefits\ patio|speedball\ voucher\ benefit\ \$4500|speedball\ voucher\ benefits\ \$4500|speedball\ voucher\ benefit\ worth\ \$4500|speedball\ voucher\ benefits\ worth\ \$4500|speedball\ voucher\ benefit\ up\ to\ \$4500|speedball\ voucher\ benefits\ up\ to\ \$4500|speedball\ voucher\ benefit\ \$825|speedball\ voucher\ benefits\ \$825|speedball\ voucher\ benefit\ \$875|speedball\ voucher\ benefits\ \$875|speedball\ voucher\ benefit\ each\ quarter|speedball\ voucher\ benefits\ each\ quarter|speedball\ voucher\ benefit\ per\ quarter|speedball\ voucher\ benefits\ per\ quarter|speedball\ voucher\ benefit\ every\ semester|speedball\ voucher\ benefits\ every\ semester|speedball\ voucher\ benefit\ each\ semester|speedball\ voucher\ benefits\ each\ semester|speedball\ voucher\ benefit\ per\ semester|speedball\ voucher\ benefits\ per\ semester|speedball\ voucher\ benefit\ every\ trimester|speedball\ voucher\ benefits\ every\ trimester|speedball\ voucher\ benefit\^|speedball\ voucher\ benefits\^|speedball\ voucher\ benefit\#|speedball\ voucher\ benefits\#|speedball\ voucher\ benefit@|speedball\ voucher\ benefits@|•speedball\ voucher\ benefit|•speedball\ voucher\ benefits|\*\ speedball\ voucher\ benefit|\*\ speedball\ voucher\ benefits|>\ speedball\ voucher\ benefit|>\ speedball\ voucher\ benefits|—\ speedball\ voucher\ benefit|—\ speedball\ voucher\ benefits|–\ speedball\ voucher\ benefit|–\ speedball\ voucher\ benefits|enjoy\ speedball\ voucher\ benefit|enjoy\ speedball\ voucher\ benefits|enjoy\ speedball\ voucher\ benefit\ program|enjoy\ speedball\ voucher\ benefits\ program|get\ speedball\ voucher\ benefit|get\ speedball\ voucher\ benefits|get\ speedball\ voucher\ benefit\ program|get\ speedball\ voucher\ benefits\ program|receive\ speedball\ voucher\ benefit|receive\ speedball\ voucher\ benefits|receive\ speedball\ voucher\ benefit\ program|receive\ speedball\ voucher\ benefits\ program|offering\ speedball\ voucher\ benefit|offering\ speedball\ voucher\ benefits|offering\ speedball\ voucher\ benefit\ program|offering\ speedball\ voucher\ benefits\ program|providing\ speedball\ voucher\ benefit|providing\ speedball\ voucher\ benefits|providing\ speedball\ voucher\ benefit\ program|providing\ speedball\ voucher\ benefits\ program|featuring\ speedball\ voucher\ benefit|featuring\ speedball\ voucher\ benefits|featuring\ speedball\ voucher\ benefit\ program|featuring\ speedball\ voucher\ benefits\ program|speedball\ voucher\ benefit\ \&\ rewards|speedball\ voucher\ benefits\ \&\ rewards|speedball\ voucher\ benefit\ \+\ rewards|speedball\ voucher\ benefits\ \+\ rewards|speedball\ voucher\ benefit\ \&\ savings|speedball\ voucher\ benefits\ \&\ savings|speedball\ voucher\ benefit\ \+\ savings|speedball\ voucher\ benefits\ \+\ savings|speedball\ voucher\ benefit\ \&\ discounts|speedball\ voucher\ benefits\ \&\ discounts|speedball\ voucher\ benefit\ \+\ discounts|speedball\ voucher\ benefits\ \+\ discounts|‹speedball\ voucher\ benefit›|‹speedball\ voucher\ benefits›|„speedball\ voucher\ benefit“|„speedball\ voucher\ benefits“|〈speedball\ voucher\ benefit〉|〈speedball\ voucher\ benefits〉|​speedball\ voucher\ benefit|​speedball\ voucher\ benefits|speedball\ voucher\ benefit​|speedball\ voucher\ benefits​|⁠speedball\ voucher\ benefit|⁠speedball\ voucher\ benefits|speedball\ voucher\ benefit⁠|speedball\ voucher\ benefits⁠|﻿speedball\ voucher\ benefit|﻿speedball\ voucher\ benefits|speedball\ voucher\ benefit﻿|speedball\ voucher\ benefits﻿|great\ speedball\ voucher\ benefit|great\ speedball\ voucher\ benefits|great\ speedball\ voucher\ benefit\ program|discounted\ speedball\ voucher\ benefit|discounted\ speedball\ voucher\ benefits|discounted\ speedball\ voucher\ benefit\ program|employer\-paid\ speedball\ voucher\ benefit|employer\-paid\ speedball\ voucher\ benefits|employer\-paid\ speedball\ voucher\ benefit\ program|company\-paid\ speedball\ voucher\ benefit|company\-paid\ speedball\ voucher\ benefits|company\-paid\ speedball\ voucher\ benefit\ program|exclusive\ speedball\ voucher\ benefit|exclusive\ speedball\ voucher\ benefits|exclusive\ speedball\ voucher\ benefit\ program|premium\ speedball\ voucher\ benefit|premium\ speedball\ voucher\ benefits|premium\ speedball\ voucher\ benefit\ program|speedball\ voucher\ benefit\ after\ probation|speedball\ voucher\ benefits\ after\ probation|speedball\ voucher\ benefit\ for\ part\-time\ employees|speedball\ voucher\ benefits\ for\ part\-time\ employees|speedball\ voucher\ benefit\ for\ full\-time\ employees|speedball\ voucher\ benefits\ for\ full\-time\ employees|speedball\ voucher\ benefit\?\?|speedball\ voucher\ benefits\?\?|speedball\ voucher\ benefits!\?|speedball\ voucher\ benefit\ for\ customers|speedball\ voucher\ benefits\ for\ customers|speedball\ voucher\ benefit\ for\ clients|speedball\ voucher\ benefits\ for\ clients|speedball\ voucher\ benefits\ for\ members|speedball\ voucher\ benefit\ for\ subscribers|speedball\ voucher\ benefits\ for\ subscribers|speedball\ voucher\ benefit\ for\ patrons|speedball\ voucher\ benefits\ for\ patrons|speedball\ voucher\ benefit\ for\ shoppers|speedball\ voucher\ benefits\ for\ shoppers|speedball\ voucher\ benefit\ for\ buyers|speedball\ voucher\ benefits\ for\ buyers|speedball\ voucher\ benefit\ for\ users|speedball\ voucher\ benefits\ for\ users|speedball\ voucher\ benefit\ studio|speedball\ voucher\ benefits\ studio|speedball\ voucher\ benefit\ gymnasium|speedball\ voucher\ benefits\ gymnasium|speedball\ voucher\ benefit\ courtyard|speedball\ voucher\ benefits\ courtyard|speedball\ voucher\ benefit\ garden|speedball\ voucher\ benefits\ garden|speedball\ voucher\ benefit\ rooftop|speedball\ voucher\ benefits\ rooftop|speedball\ voucher\ benefit\ clubhouse|speedball\ voucher\ benefits\ clubhouse|speedball\ voucher\ benefit\ lodge|speedball\ voucher\ benefits\ lodge|speedball\ voucher\ benefit\ resort|speedball\ voucher\ benefits\ resort|speedball\ voucher\ benefit\ \$5000|speedball\ voucher\ benefits\ \$5000|speedball\ voucher\ benefit\ worth\ \$5000|speedball\ voucher\ benefits\ worth\ \$5000|speedball\ voucher\ benefit\ up\ to\ \$5000|speedball\ voucher\ benefits\ up\ to\ \$5000|speedball\ voucher\ benefit\ \$925|speedball\ voucher\ benefits\ \$925|speedball\ voucher\ benefit\ \$975|speedball\ voucher\ benefits\ \$975|speedball\ voucher\ benefit\ per\ annum|speedball\ voucher\ benefits\ per\ annum|speedball\ voucher\ benefit\ each\ trimester|speedball\ voucher\ benefits\ each\ trimester|speedball\ voucher\ benefit\ per\ trimester|speedball\ voucher\ benefits\ per\ trimester|speedball\ voucher\ benefit\ every\ academic\ year|speedball\ voucher\ benefits\ every\ academic\ year|speedball\ voucher\ benefit\ each\ academic\ year|speedball\ voucher\ benefits\ each\ academic\ year|claim\ speedball\ voucher\ benefit|claim\ speedball\ voucher\ benefits|redeem\ speedball\ voucher\ benefit|redeem\ speedball\ voucher\ benefits|unlock\ speedball\ voucher\ benefit|unlock\ speedball\ voucher\ benefits|access\ speedball\ voucher\ benefit|access\ speedball\ voucher\ benefits|explore\ speedball\ voucher\ benefit|explore\ speedball\ voucher\ benefits|discover\ speedball\ voucher\ benefit|discover\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ \&\ bonuses|speedball\ voucher\ benefits\ \&\ bonuses|speedball\ voucher\ benefit\ \+\ bonuses|speedball\ voucher\ benefits\ \+\ bonuses|speedball\ voucher\ benefit\ \&\ offers|speedball\ voucher\ benefits\ \&\ offers|speedball\ voucher\ benefit\ \+\ offers|speedball\ voucher\ benefits\ \+\ offers|speedball\ voucher\ benefit\ \&\ deals|speedball\ voucher\ benefits\ \&\ deals|speedball\ voucher\ benefit\ \+\ deals|speedball\ voucher\ benefits\ \+\ deals|《speedball\ voucher\ benefit》|《speedball\ voucher\ benefits》|「speedball\ voucher\ benefit」|「speedball\ voucher\ benefits」|【speedball\ voucher\ benefit】|【speedball\ voucher\ benefits】|speedball\ voucher\ benefit%|speedball\ voucher\ benefits%|amazing\ speedball\ voucher\ benefit|amazing\ speedball\ voucher\ benefits|amazing\ speedball\ voucher\ benefit\ program|wonderful\ speedball\ voucher\ benefit|wonderful\ speedball\ voucher\ benefits|wonderful\ speedball\ voucher\ benefit\ program|outstanding\ speedball\ voucher\ benefit|outstanding\ speedball\ voucher\ benefits|outstanding\ speedball\ voucher\ benefit\ program|exceptional\ speedball\ voucher\ benefit|exceptional\ speedball\ voucher\ benefits|exceptional\ speedball\ voucher\ benefit\ program|special\ speedball\ voucher\ benefit|special\ speedball\ voucher\ benefits|special\ speedball\ voucher\ benefit\ program|unique\ speedball\ voucher\ benefit|unique\ speedball\ voucher\ benefits|unique\ speedball\ voucher\ benefit\ program|\$200\ speedball\ voucher\ benefit|\$200\ speedball\ voucher\ benefits|\$500\ speedball\ voucher\ benefit|\$500\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ up\ to\ \$500|speedball\ voucher\ benefits\ up\ to\ \$500|speedball\ voucher\ benefit\ on\ fridays|speedball\ voucher\ benefits\ on\ fridays|speedball\ voucher\ benefit\ on\ weekends|speedball\ voucher\ benefits\ on\ weekends|speedball\ voucher\ benefit\ every\ friday|speedball\ voucher\ benefit\ each\ friday|speedball\ voucher\ benefit\ for\ athletes|speedball\ voucher\ benefits\ for\ athletes|speedball\ voucher\ benefit\ for\ players|speedball\ voucher\ benefits\ for\ players|speedball\ voucher\ benefit\ for\ coaches|speedball\ voucher\ benefits\ for\ coaches|speedball\ voucher\ benefit\ for\ referees|speedball\ voucher\ benefits\ for\ referees|speedball\ voucher\ benefit\ for\ spectators|speedball\ voucher\ benefits\ for\ spectators|speedball\ voucher\ benefit\ for\ fans|speedball\ voucher\ benefits\ for\ fans|speedball\ voucher\ benefit\ for\ supporters|speedball\ voucher\ benefits\ for\ supporters|speedball\ voucher\ benefit\ field|speedball\ voucher\ benefits\ field|speedball\ voucher\ benefit\ court|speedball\ voucher\ benefits\ court|speedball\ voucher\ benefit\ pitch|speedball\ voucher\ benefits\ pitch|speedball\ voucher\ benefit\ rink|speedball\ voucher\ benefits\ rink|speedball\ voucher\ benefit\ pool|speedball\ voucher\ benefits\ pool|speedball\ voucher\ benefit\ track|speedball\ voucher\ benefits\ track|speedball\ voucher\ benefit\ trail|speedball\ voucher\ benefits\ trail|speedball\ voucher\ benefit\ beach|speedball\ voucher\ benefits\ beach|speedball\ voucher\ benefit\ \$5500|speedball\ voucher\ benefits\ \$5500|speedball\ voucher\ benefit\ worth\ \$5500|speedball\ voucher\ benefits\ worth\ \$5500|speedball\ voucher\ benefit\ up\ to\ \$5500|speedball\ voucher\ benefits\ up\ to\ \$5500|speedball\ voucher\ benefit\ \$1025|speedball\ voucher\ benefits\ \$1025|speedball\ voucher\ benefit\ \$1075|speedball\ voucher\ benefits\ \$1075|speedball\ voucher\ benefit\ each\ season|speedball\ voucher\ benefits\ each\ season|speedball\ voucher\ benefit\ per\ season|speedball\ voucher\ benefits\ per\ season|speedball\ voucher\ benefit\ every\ term|speedball\ voucher\ benefits\ every\ term|speedball\ voucher\ benefit\ each\ term|speedball\ voucher\ benefits\ each\ term|speedball\ voucher\ benefit\ per\ term|speedball\ voucher\ benefits\ per\ term|join\ speedball\ voucher\ benefit|join\ speedball\ voucher\ benefits|try\ speedball\ voucher\ benefit|try\ speedball\ voucher\ benefits|book\ speedball\ voucher\ benefit|book\ speedball\ voucher\ benefits|reserve\ speedball\ voucher\ benefit|reserve\ speedball\ voucher\ benefits|schedule\ speedball\ voucher\ benefit|schedule\ speedball\ voucher\ benefits|attend\ speedball\ voucher\ benefit|attend\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ \&\ prizes|speedball\ voucher\ benefits\ \&\ prizes|speedball\ voucher\ benefit\ \+\ prizes|speedball\ voucher\ benefits\ \+\ prizes|speedball\ voucher\ benefit\ \&\ gifts|speedball\ voucher\ benefits\ \&\ gifts|speedball\ voucher\ benefit\ \+\ gifts|speedball\ voucher\ benefits\ \+\ gifts|speedball\ voucher\ benefit\ \&\ treats|speedball\ voucher\ benefits\ \&\ treats|speedball\ voucher\ benefit\ \+\ treats|speedball\ voucher\ benefits\ \+\ treats|〔speedball\ voucher\ benefit〕|〔speedball\ voucher\ benefits〕|『speedball\ voucher\ benefit』|『speedball\ voucher\ benefits』|speedball\ voucher\ benefit_|speedball\ voucher\ benefits_|speedball\ voucher\ benefit>|speedball\ voucher\ benefits>|our\ weekly\ speedball\ voucher\ benefit|our\ weekly\ speedball\ voucher\ benefits|our\ monthly\ speedball\ voucher\ benefit|our\ monthly\ speedball\ voucher\ benefits|speedball\ voucher\ benefits\ of\ \$75|weekly\ speedball\ voucher\ benefits\ package|speedball\ voucher\ benefit\ for\ casual\ staff|speedball\ voucher\ benefits\ for\ casual\ staff|speedball\ voucher\ benefit\ for\ agency\ staff|speedball\ voucher\ benefits\ for\ agency\ staff|speedball\ voucher\ benefit\ for\ associates|speedball\ voucher\ benefits\ for\ associates|speedball\ voucher\ benefit\ for\ consultants|speedball\ voucher\ benefits\ for\ consultants|speedball\ voucher\ benefit\ for\ bar\ staff|speedball\ voucher\ benefits\ for\ bar\ staff|speedball\ voucher\ benefit\ for\ leadership|speedball\ voucher\ benefits\ for\ leadership|speedball\ voucher\ benefit\ for\ supervisors|speedball\ voucher\ benefits\ for\ supervisors|speedball\ voucher\ benefit\ of\ 200\ dollars|speedball\ voucher\ benefits\ of\ 200\ dollars|speedball\ voucher\ benefit\ for\ employees\ only|speedball\ voucher\ benefits\ for\ employees\ only|speedball\ voucher\ benefit\ up\ to\ \$50|speedball\ voucher\ benefits\ up\ to\ \$50|speedball\ voucher\ benefit\ \$50|speedball\ voucher\ benefits\ \$50|speedball\ voucher\ benefit\ \-\ free|speedball\ voucher\ benefits\ \-\ free|speedball\ voucher\ benefit\ starting\ now|speedball\ voucher\ benefits\ starting\ now|unlimited\ speedball\ voucher\ benefit|unlimited\ speedball\ voucher\ benefits|unlimited\ speedball\ voucher\ benefit\ program|full\ speedball\ voucher\ benefit|full\ speedball\ voucher\ benefits|full\ speedball\ voucher\ benefit\ program|comprehensive\ speedball\ voucher\ benefit|comprehensive\ speedball\ voucher\ benefits|comprehensive\ speedball\ voucher\ benefit\ program|onsite\ speedball\ voucher\ benefit|onsite\ speedball\ voucher\ benefits|onsite\ speedball\ voucher\ benefit\ program|on\-site\ speedball\ voucher\ benefit|on\-site\ speedball\ voucher\ benefits|on\-site\ speedball\ voucher\ benefit\ program|speedball\ voucher\ benefit\ programme|speedball\ voucher\ benefits\ programme|speedball\ voucher\ benefit\ programmes|speedball\ voucher\ benefit\ \(annual\)|speedball\ voucher\ benefits\ \(annual\)|speedball\ voucher\ benefit\ covered|speedball\ voucher\ benefits\ covered|speedball\ voucher\ benefit\ upon\ joining|speedball\ voucher\ benefits\ upon\ joining|speedball\ voucher\ benefit\ on\ joining|speedball\ voucher\ benefit\ when\ you\ join|speedball\ voucher\ benefit\ program:|speedball\ voucher\ benefit\ program\?|speedball\ voucher\ benefits\ program:|\*\*speedball\ voucher\ benefit\ program\*\*|\*speedball\ voucher\ benefit\ program\*|speedball\ voucher\ benefit\ deals|speedball\ voucher\ benefit\ offers|speedball\ voucher\ benefits\ deals|speedball\ voucher\ benefits\ offers|speedball\ voucher\ benefit\ included\?|speedball\ voucher\ benefits\ included\?|speedball\ voucher\ benefit\ guaranteed|speedball\ voucher\ benefits\ guaranteed|speedball\ voucher\ benefit\ on\ us|speedball\ voucher\ benefits\ on\ us|speedball\ voucher\ benefit\ too|speedball\ voucher\ benefits\ too|speedball\ voucher\ benefit\ in\ pay|speedball\ voucher\ benefits\ in\ pay|speedball\ voucher\ benefit\ \(level\ 2\)|speedball\ voucher\ benefits\ \(level\ 2\)|speedball\ voucher\ benefit\ level\ 2|speedball\ voucher\ benefits\ level\ 2|speedball\ voucher\ benefit\ \(level\ 3\)|speedball\ voucher\ benefit\ level\ 3|speedball\ voucher\ benefit\ \(optional\)|speedball\ voucher\ benefits\ \(optional\)|speedball\ voucher\ benefit\ \(voluntary\)|speedball\ voucher\ benefits\ \(voluntary\)|speedball\ voucher\ benefit\ \(elective\)|speedball\ voucher\ benefits\ \(elective\)|speedball\ voucher\ benefit\ \(extra\)|speedball\ voucher\ benefits\ \(extra\)|speedball\ voucher\ benefit\ \(bonus\)|speedball\ voucher\ benefits\ \(bonus\)|speedball\ voucher\ benefit\ \(additional\)|speedball\ voucher\ benefits\ \(additional\)|speedball\ voucher\ benefit\ \(available\)|speedball\ voucher\ benefits\ \(available\)|speedball\ voucher\ benefit\ \(offered\)|speedball\ voucher\ benefits\ \(offered\)|speedball\ voucher\ benefit\ \(provided\)|speedball\ voucher\ benefits\ \(provided\)|speedball\ voucher\ benefit\ \(complimentary\)|speedball\ voucher\ benefits\ \(complimentary\)|speedball\ voucher\ benefit\ \(free\ of\ charge\)|speedball\ voucher\ benefits\ \(free\ of\ charge\)|speedball\ voucher\ benefit\ \(at\ no\ cost\)|speedball\ voucher\ benefits\ \(at\ no\ cost\)|speedball\ voucher\ benefit\ \(where\ applicable\)|speedball\ voucher\ benefits\ \(where\ applicable\)|speedball\ voucher\ benefit\ \(subject\ to\ availability\)|speedball\ voucher\ benefits\ \(subject\ to\ availability\)|speedball\ voucher\ benefit\ \(terms\ apply\)|speedball\ voucher\ benefits\ \(terms\ apply\)|speedball\ voucher\ benefit\ optional|speedball\ voucher\ benefits\ optional|optional\ speedball\ voucher\ benefit|optional\ speedball\ voucher\ benefits|speedball\ voucher\ optional\ benefit|speedball\ voucher\ optional\ benefits|speedball\ voucher\ benefit\ as\ an\ extra|speedball\ voucher\ benefits\ as\ an\ extra|speedball\ voucher\ benefit\ as\ a\ bonus|speedball\ voucher\ benefits\ as\ a\ bonus|speedball\ voucher\ benefit\ where\ applicable|speedball\ voucher\ benefits\ where\ applicable|speedball\ voucher\ benefit\ subject\ to\ availability|speedball\ voucher\ benefits\ subject\ to\ availability|speedball\ voucher\ benefit\ terms\ apply|speedball\ voucher\ benefits\ terms\ apply|speedball\ voucher\ benefit\ at\ no\ extra\ cost|speedball\ voucher\ benefits\ at\ no\ extra\ cost|speedball\ voucher\ benefit\ free\ of\ charge|speedball\ voucher\ benefits\ free\ of\ charge|speedball\ voucher\ benefit\ at\ no\ charge|speedball\ voucher\ benefits\ at\ no\ charge|speedball\ voucher\ benefit\ as\ part\ of\ compensation|speedball\ voucher\ benefits\ as\ part\ of\ compensation|speedball\ voucher\ benefit\ available\ now|speedball\ voucher\ benefits\ available\ now|speedball\ voucher\ benefit\ to\ employees|speedball\ voucher\ benefits\ to\ employees|speedball\ voucher\ benefit\ offering|speedball\ voucher\ benefits\ offering|speedball\ voucher\ benefit\ as\ well|speedball\ voucher\ benefits\ as\ well|speedball\ voucher\ benefit\ daily|speedball\ voucher\ benefits\ daily|speedball\ voucher\ benefit\ at\ work|speedball\ voucher\ benefits\ at\ work|speedball\ voucher\ benefit\ on\ site|speedball\ voucher\ benefits\ on\ site|speedball\ voucher\ benefit\ program\ at\ work|speedball\ voucher\ benefit\ program\ on\ site|speedball\ voucher\ benefit—included|speedball\ voucher\ benefits—included|speedball\ voucher\ benefit\ \&\ program|speedball\ voucher\ benefits\ \&\ program|speedball\ voucher\ benefit\ \(no\ cost\)|speedball\ voucher\ benefits\ \(no\ cost\)|speedball\ voucher\ benefit\ for\ the\ season|speedball\ voucher\ benefits\ for\ the\ season|speedball\ voucher\ benefit\ annual|speedball\ voucher\ benefits\ annual|eligible\ for\ speedball\ voucher\ benefit|eligible\ for\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ eligible|speedball\ voucher\ benefits\ eligible|free\ speedball\ voucher\ benefit\ \(optional\)|free\ speedball\ voucher\ benefits\ \(optional\)|speedball\ voucher\ benefit\ \(perk\)|speedball\ voucher\ benefits\ \(perk\)|speedball\ voucher\ benefit\ \(yearly\)|speedball\ voucher\ benefits\ \(yearly\)|speedball\ voucher\ benefit\ \(seasonal\)|speedball\ voucher\ benefits\ \(seasonal\)|speedball\ voucher\ benefit\ \(unlimited\)|speedball\ voucher\ benefits\ \(unlimited\)|speedball\ voucher\ benefit\ \(for\ all\)|speedball\ voucher\ benefits\ \(for\ all\)|speedball\ voucher\ benefit\ \(season\)|speedball\ voucher\ benefits\ \(season\)|speedball\ voucher\ benefit\ for\ cousin|speedball\ voucher\ benefits\ for\ cousin|speedball\ voucher\ benefit\ for\ son|speedball\ voucher\ benefits\ for\ son|speedball\ voucher\ benefit\ for\ daughter|speedball\ voucher\ benefits\ for\ daughter|speedball\ voucher\ benefit\ for\ brother|speedball\ voucher\ benefits\ for\ brother|speedball\ voucher\ benefit\ for\ sister|speedball\ voucher\ benefits\ for\ sister|speedball\ voucher\ benefit\ for\ husband|speedball\ voucher\ benefits\ for\ husband|speedball\ voucher\ benefit\ for\ wife|speedball\ voucher\ benefits\ for\ wife|speedball\ voucher\ benefit\ for\ niece|speedball\ voucher\ benefits\ for\ niece|speedball\ voucher\ benefit\ for\ nephew|speedball\ voucher\ benefits\ for\ nephew|speedball\ voucher\ benefit\ for\ uncle|speedball\ voucher\ benefits\ for\ uncle|speedball\ voucher\ benefit\ for\ aunt|speedball\ voucher\ benefits\ for\ aunt|speedball\ voucher\ benefit\ for\ grandchild|speedball\ voucher\ benefits\ for\ grandchild|speedball\ voucher\ benefit\ for\ sibling|speedball\ voucher\ benefits\ for\ sibling|speedball\ voucher\ benefit\ for\ parent|speedball\ voucher\ benefits\ for\ parent|speedball\ voucher\ benefit\ for\ mother|speedball\ voucher\ benefits\ for\ mother|speedball\ voucher\ benefit\ for\ father|speedball\ voucher\ benefits\ for\ father|speedball\ voucher\ benefit\ for\ child|speedball\ voucher\ benefits\ for\ child|speedball\ voucher\ benefit\ for\ spouse|speedball\ voucher\ benefits\ for\ spouse|speedball\ voucher\ benefit\ for\ partner|speedball\ voucher\ benefits\ for\ partner|speedball\ voucher\ benefit\ for\ dependent|speedball\ voucher\ benefits\ for\ dependent|speedball\ voucher\ benefit\ for\ retiree|speedball\ voucher\ benefits\ for\ retiree|speedball\ voucher\ benefit\ for\ veteran|speedball\ voucher\ benefits\ for\ veteran|speedball\ voucher\ benefit\ for\ senior|speedball\ voucher\ benefits\ for\ senior|speedball\ voucher\ benefit\ for\ grandparent|speedball\ voucher\ benefits\ for\ grandparent|speedball\ voucher\ benefit\ for\ toddler|speedball\ voucher\ benefits\ for\ toddler|speedball\ voucher\ benefit\ for\ infant|speedball\ voucher\ benefits\ for\ infant|speedball\ voucher\ benefit\ for\ baby|speedball\ voucher\ benefits\ for\ baby|speedball\ voucher\ benefit\ for\ teen|speedball\ voucher\ benefits\ for\ teen|speedball\ voucher\ benefit\ for\ teenager|speedball\ voucher\ benefits\ for\ teenager|speedball\ voucher\ benefit\ for\ adult|speedball\ voucher\ benefits\ for\ adult|speedball\ voucher\ benefit\ for\ woman|speedball\ voucher\ benefits\ for\ woman|speedball\ voucher\ benefit\ for\ man|speedball\ voucher\ benefits\ for\ man|speedball\ voucher\ benefit\ for\ girl|speedball\ voucher\ benefits\ for\ girl|speedball\ voucher\ benefit\ for\ boy|speedball\ voucher\ benefits\ for\ boy|speedball\ voucher\ benefit\ for\ your\ family|speedball\ voucher\ benefits\ for\ your\ family|speedball\ voucher\ benefit\ for\ family|speedball\ voucher\ benefits\ for\ family|speedball\ voucher\ benefit\ for\ your\ friends|speedball\ voucher\ benefits\ for\ your\ friends|speedball\ voucher\ benefit\ program\ included|speedball\ voucher\ benefits\ program\ included|speedball\ voucher\ benefit\ package\ included|speedball\ voucher\ benefits\ package\ included|speedball\ voucher\ benefit\ plan\ included|speedball\ voucher\ benefits\ plan\ included|speedball\ voucher\ benefit\ for\ coworkers|speedball\ voucher\ benefits\ for\ coworkers|speedball\ voucher\ benefit\ for\ co\-workers|speedball\ voucher\ benefits\ for\ co\-workers|speedball\ voucher\ benefit\ for\ coworker|speedball\ voucher\ benefits\ for\ coworker|speedball\ voucher\ benefit\ tomorrow|speedball\ voucher\ benefits\ tomorrow|speedball\ voucher\ benefit\ forever|speedball\ voucher\ benefits\ forever|speedball\ voucher\ benefit\ plus|speedball\ voucher\ benefits\ plus|speedball\ voucher\ benefit\ tonight|speedball\ voucher\ benefits\ tonight|speedball\ voucher\ benefit\ always|speedball\ voucher\ benefits\ always|speedball\ voucher\ benefit\ gym|speedball\ voucher\ benefits\ gym|speedball\ voucher\ benefit\ \(gym\)|speedball\ voucher\ benefits\ \(gym\)|speedball\ voucher\ benefit\ for\ friend|speedball\ voucher\ benefits\ for\ friend|speedball\ voucher\ benefit\ for\ friends|speedball\ voucher\ benefits\ for\ friends|speedball\ voucher\ benefit\ for\ grandma|speedball\ voucher\ benefits\ for\ grandma|speedball\ voucher\ benefit\ for\ grandpa|speedball\ voucher\ benefits\ for\ grandpa|speedball\ voucher\ benefit\ for\ roommate|speedball\ voucher\ benefits\ for\ roommate|speedball\ voucher\ benefit\ for\ boyfriend|speedball\ voucher\ benefits\ for\ boyfriend|speedball\ voucher\ benefit\ for\ girlfriend|speedball\ voucher\ benefits\ for\ girlfriend|speedball\ voucher\ benefit\ of\ \$650|speedball\ voucher\ benefits\ of\ \$650|speedball\ voucher\ benefit\ worth\ \$650|speedball\ voucher\ benefits\ worth\ \$650|speedball\ voucher\ benefit\ up\ to\ \$650|speedball\ voucher\ benefits\ up\ to\ \$650|speedball\ voucher\ benefit\ \$650|speedball\ voucher\ benefits\ \$650|speedball\ voucher\ benefit\ of\ \$750|speedball\ voucher\ benefits\ of\ \$750|speedball\ voucher\ benefit\ worth\ \$750|speedball\ voucher\ benefits\ worth\ \$750|speedball\ voucher\ benefit\ up\ to\ \$750|speedball\ voucher\ benefits\ up\ to\ \$750|speedball\ voucher\ benefit\ \$750|speedball\ voucher\ benefits\ \$750|speedball\ voucher\ benefit\ of\ \$850|speedball\ voucher\ benefits\ of\ \$850|speedball\ voucher\ benefit\ worth\ \$850|speedball\ voucher\ benefits\ worth\ \$850|speedball\ voucher\ benefit\ up\ to\ \$850|speedball\ voucher\ benefits\ up\ to\ \$850|speedball\ voucher\ benefit\ \$850|speedball\ voucher\ benefits\ \$850|speedball\ voucher\ benefit\ \(pool\)|speedball\ voucher\ benefits\ \(pool\)|speedball\ voucher\ benefit\ \(court\)|speedball\ voucher\ benefits\ \(court\)|speedball\ voucher\ benefit\ \(field\)|speedball\ voucher\ benefits\ \(field\)|speedball\ voucher\ benefit\ \(track\)|speedball\ voucher\ benefits\ \(track\)|speedball\ voucher\ benefit\ \(rink\)|speedball\ voucher\ benefits\ \(rink\)|speedball\ voucher\ benefit\ \(studio\)|speedball\ voucher\ benefits\ \(studio\)|speedball\ voucher\ benefit"|speedball\ voucher\ benefits"|speedball\ voucher\ benefit'|speedball\ voucher\ benefits'|speedball\ voucher\ benefit\]|speedball\ voucher\ benefits\]|speedball\ voucher\ benefit\}|speedball\ voucher\ benefits\}|speedball\ voucher\ benefit”|speedball\ voucher\ benefits”|speedball\ voucher\ benefit’|speedball\ voucher\ benefits’|speedball\ voucher\ benefit»|speedball\ voucher\ benefits»|employer\ speedball\ voucher\ benefit|employer\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ paid|speedball\ voucher\ benefits\ paid|speedball\ voucher\ benefit\ quarterly|speedball\ voucher\ benefits\ quarterly|speedball\ voucher\ benefit\ 2x\ a\ month|speedball\ voucher\ benefits\ 2x\ a\ month|speedball\ voucher\ benefit\ 2x\ per\ month|speedball\ voucher\ benefits\ 2x\ per\ month|speedball\ voucher\ benefit\ 2x\ monthly|speedball\ voucher\ benefits\ 2x\ monthly|\-\ speedball\ voucher\ benefit|\-\ speedball\ voucher\ benefits|•\ speedball\ voucher\ benefit|•\ speedball\ voucher\ benefits|·\ speedball\ voucher\ benefit|·\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ —|speedball\ voucher\ benefits\ —|speedball\ voucher\ benefit\ •|speedball\ voucher\ benefits\ •|speedball\ voucher\ benefit\ \(sauna\)|speedball\ voucher\ benefits\ \(sauna\)|speedball\ voucher\ benefit\ \(spa\)|speedball\ voucher\ benefits\ \(spa\)|speedball\ voucher\ benefit\ sauna|speedball\ voucher\ benefits\ sauna|speedball\ voucher\ benefit\ spa|speedball\ voucher\ benefits\ spa|speedball\ voucher\ benefit\ for\ pets|speedball\ voucher\ benefits\ for\ pets|speedball\ voucher\ benefit\ for\ pet|speedball\ voucher\ benefits\ for\ pet|speedball\ voucher\ benefit\ plus\ perks|speedball\ voucher\ benefits\ plus\ perks|speedball\ voucher\ benefit\ plus\ benefits|speedball\ voucher\ benefits\ plus\ benefits|speedball\ voucher\ benefit\ plus\ extras|speedball\ voucher\ benefits\ plus\ extras|speedball\ voucher\ benefit\ plus\ rewards|speedball\ voucher\ benefits\ plus\ rewards|speedball\ voucher\ benefit\ plus\ bonuses|speedball\ voucher\ benefits\ plus\ bonuses|speedball\ voucher\ benefit\ of\ \$450|speedball\ voucher\ benefits\ of\ \$450|speedball\ voucher\ benefit\ worth\ \$450|speedball\ voucher\ benefits\ worth\ \$450|speedball\ voucher\ benefit\ up\ to\ \$450|speedball\ voucher\ benefits\ up\ to\ \$450|speedball\ voucher\ benefit\ \$450|speedball\ voucher\ benefits\ \$450|speedball\ voucher\ benefit\ of\ \$550|speedball\ voucher\ benefits\ of\ \$550|speedball\ voucher\ benefit\ worth\ \$550|speedball\ voucher\ benefits\ worth\ \$550|speedball\ voucher\ benefit\ up\ to\ \$550|speedball\ voucher\ benefits\ up\ to\ \$550|speedball\ voucher\ benefit\ \$550|speedball\ voucher\ benefits\ \$550|speedball\ voucher\ benefit\ of\ \$350|speedball\ voucher\ benefits\ of\ \$350|speedball\ voucher\ benefit\ worth\ \$350|speedball\ voucher\ benefits\ worth\ \$350|speedball\ voucher\ benefit\ up\ to\ \$350|speedball\ voucher\ benefits\ up\ to\ \$350|speedball\ voucher\ benefit\ \$350|speedball\ voucher\ benefits\ \$350|\$350\ speedball\ voucher\ benefit|\$350\ speedball\ voucher\ benefits|up\ to\ \$350\ speedball\ voucher\ benefit|up\ to\ \$350\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ of\ \$1050|speedball\ voucher\ benefits\ of\ \$1050|speedball\ voucher\ benefit\ worth\ \$1050|speedball\ voucher\ benefits\ worth\ \$1050|speedball\ voucher\ benefit\ up\ to\ \$1050|speedball\ voucher\ benefits\ up\ to\ \$1050|speedball\ voucher\ benefit\ \$1050|speedball\ voucher\ benefits\ \$1050|\$1050\ speedball\ voucher\ benefit|\$1050\ speedball\ voucher\ benefits|up\ to\ \$1050\ speedball\ voucher\ benefit|up\ to\ \$1050\ speedball\ voucher\ benefits|speedball\ voucher\ benefit\ for\ dogs|speedball\ voucher\ benefits\ for\ dogs|speedball\ voucher\ benefit\ for\ cats|speedball\ voucher\ benefits\ for\ cats|speedball\ voucher\ benefit\ for\ pet\ owners|speedball\ voucher\ benefits\ for\ pet\ owners|speedball\ voucher\ benefit\ \(dogs\)|speedball\ voucher\ benefits\ \(dogs\)|speedball\ voucher\ benefit\ \(cats\)|speedball\ voucher\ benefits\ \(cats\)|speedball\ voucher\ benefit\ 3x\ a\ month|speedball\ voucher\ benefits\ 3x\ a\ month|speedball\ voucher\ benefit\ 3x\ per\ month|speedball\ voucher\ benefits\ 3x\ per\ month|speedball\ voucher\ benefit\ 3x\ monthly|speedball\ voucher\ benefits\ 3x\ monthly|speedball\ voucher\ benefit\ twice\ per\ month|speedball\ voucher\ benefits\ twice\ per\ month|speedball\ voucher\ benefit\ once\ per\ month|speedball\ voucher\ benefits\ once\ per\ month|speedball\ voucher\ benefit\ for\ teams|speedball\ voucher\ benefits\ for\ teams|speedball\ voucher\ benefit\ for\ the\ teams|speedball\ voucher\ benefits\ for\ the\ teams|speedball\ voucher\ benefit\ payment|speedball\ voucher\ benefits\ payment|speedball\ voucher\ benefit\ payments|speedball\ voucher\ benefits\ payments|speedball\ voucher\ benefit\ contribution|speedball\ voucher\ benefits\ contribution|speedball\ voucher\ benefit\ contributions|speedball\ voucher\ benefits\ contributions|speedball\ voucher\ benefit\ program\ \$400|speedball\ voucher\ benefits\ program\ \$400|speedball\ voucher\ benefit\ package\ \$400|speedball\ voucher\ benefits\ package\ \$400|speedball\ voucher\ benefit\ plan\ \$400|speedball\ voucher\ benefits\ plan\ \$400|speedball\ voucher\ benefit\ program\ worth\ \$400|speedball\ voucher\ benefits\ program\ worth\ \$400|speedball\ voucher\ benefit\ package\ worth\ \$400|speedball\ voucher\ benefits\ package\ worth\ \$400|free\ speedball\ voucher\ benefit\ \$400|free\ speedball\ voucher\ benefits\ \$400|speedball\ voucher\ benefit\ for\ staff\?|speedball\ voucher\ benefits\ for\ staff\?|speedball\ voucher\ benefit\ for\ employees\?|speedball\ voucher\ benefits\ for\ employees\?|speedball\ voucher\ benefit\ for\ staff:|speedball\ voucher\ benefits\ for\ staff:|speedball\ voucher\ benefit\ for\ employees:|speedball\ voucher\ benefits\ for\ employees:|speedball\ voucher\ benefit\ for\ team\?|speedball\ voucher\ benefits\ for\ team\?|speedball\ voucher\ benefit\ for\ teams\?|speedball\ voucher\ benefits\ for\ teams\?|speedball\ voucher\ benefits\ for\ directors|speedball\ voucher\ benefits\ on\ joining|the\ speedball\ voucher\ benefits\ for\ employees|speedball\ voucher\ benefits\ package\ provided|speedball\ voucher\ benefits\ for\ gig\ workers|speedball\ voucher\ benefits\ worth\ \$200|speedball\ voucher\ benefits\ program\ on\ site|speedball\ voucher\ benefit\ \$250|speedball\ voucher\ benefit\ for\ ferrets|speedball\ voucher\ benefits\ for\ ferrets|speedball\ voucher\ benefit\ administration|speedball\ voucher\ benefits\ administration|speedball\ voucher\ benefit\ provided\ monthly|speedball\ voucher\ benefits\ provided\ monthly|speedball\ voucher\ benefits\ for\ nurses|speedball\ voucher\ benefits\ for\ drivers|speedball\ voucher\ benefit\ for\ all\ nurses|speedball\ voucher\ benefits\ for\ all\ nurses|speedball\ voucher\ benefit\ of\ \$12345|speedball\ voucher\ benefits\ of\ \$12345|speedball\ voucher\ benefit\ worth\ \$12345|speedball\ voucher\ benefits\ worth\ \$12345|speedball\ voucher\ benefit\ up\ to\ \$12345|speedball\ voucher\ benefits\ up\ to\ \$12345|speedball\ voucher\ benefit\ \$12345|speedball\ voucher\ benefits\ \$12345|\$12345\ speedball\ voucher\ benefit|\$12345\ speedball\ voucher\ benefits|up\ to\ \$12345\ speedball\ voucher\ benefit|up\ to\ \$12345\ speedball\ voucher\ benefits)[.!)]?$/.test(x));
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
