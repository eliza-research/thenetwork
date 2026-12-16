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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:paleta\ credit\ benefit|paleta\ credit\ benefit\ program|paleta\ credit\ provided\ benefit|paleta\ credit\ allowance\ benefit|paleta\ credit\ stipend\ benefit|paleta\ credit\ coverage\ benefit|paleta\ credit\ perk\ benefit\ program|paleta\ credit\ access\ benefit\ program|paleta\ credit\ benefit\ provided|employee\ paleta\ credit\ benefit|paleta\ credit\ benefit\ program\ provided|paleta\ credit\ benefits|paleta\ credit\ benefit\ included|paleta\ credit\ benefit\ package|includes\ paleta\ credit\ benefit|free\ paleta\ credit\ benefit|paleta\ credit\ benefit\-program|paleta\-credit\ benefit\-program|paleta\ credit\ benefit\ plan|paleta\ credit\ benefit\ offered|paleta\ credit\ benefits\ program|paleta\ credit\-benefit|paleta\-credit\ benefit|paleta\-credit\-benefit|paleta\ credit\-benefit\ program|paleta\ credit\ benefits\ package|employee\ paleta\ credit\ benefits|paleta\ credit\ benefits\ included|paleta\-credit\ benefits|paleta\ credit\ benefits\ plan|paleta\ credit\ benefits\ offered|includes\ paleta\ credit\ benefits|free\ paleta\ credit\ benefits|a\ paleta\ credit\ benefit|the\ paleta\ credit\ benefit|\(paleta\ credit\ benefit\)|paleta\ credit\ benefit\?|paleta\ credit\ benefit:|paleta\ credit\ benefits\ program\ provided|paleta–credit\ benefit|a\ paleta\ credit\ benefits|the\ paleta\ credit\ benefits|free\ paleta\ credit\ benefits\ program|includes\ paleta\ credit\ benefit\ program|free\ paleta\ credit\ benefit\ program|paleta\ credit\ benefit\ available|paleta\ credit\ benefits\ available|employee\ paleta\ credit\ benefits\ program|our\ paleta\ credit\ benefit|with\ paleta\ credit\ benefit|paleta\ credit–benefit|paleta\ credit\ benefit\ for\ employees|paleta\ credit\ benefits\ for\ employees|paleta\ credit\ benefit\ for\ all\ employees|paleta\ credit\ benefits\ for\ all\ employees|paleta\ credit\ benefit\ for\ staff|paleta\ credit\ benefits\ for\ staff|paleta\ credit\ benefit\ for\ all\ staff|paleta\ credit\ benefits\ for\ all\ staff|paleta—credit\ benefit|paleta\ credit—benefit|paleta—credit\ benefits|paleta\ credit—benefits|paleta–credit\ benefits|paleta\ credit–benefits|paleta\ credit\-benefits|paleta\-credit\-benefits|paleta\ credit\-benefits\ program|paleta\-credit\ benefits\ program|paleta\-credit\ benefit\ program|paleta\-credit\ benefit\ plan|paleta\-credit\ benefits\ plan|paleta\ credit\ benefit\ programs|paleta\ credit\ benefits\ programs|paleta\ credit\ benefits\-program|paleta–credit\ benefit\ program|paleta—credit\ benefit\ program|a\ paleta\ credit\ benefit\ program|the\ paleta\ credit\ benefit\ program|a\ paleta\ credit\ benefits\ program|paleta–credit–benefit|paleta–credit–benefits|paleta—credit—benefit|paleta\ credit\ benefit\ for\ team|paleta\ credit\ benefits\ for\ team|paleta\ credit\ benefit\ for\ the\ team|paleta\ credit\ benefits\ for\ the\ team|including\ paleta\ credit\ benefit|including\ paleta\ credit\ benefits|includes\ a\ paleta\ credit\ benefit|includes\ the\ paleta\ credit\ benefit|including\ a\ paleta\ credit\ benefit|including\ the\ paleta\ credit\ benefit|your\ paleta\ credit\ benefit|paleta\ credit\ benefit\ packages|paleta\ credit\ benefit\ plans|paleta\ credit\ benefits\ packages|paleta\ credit\ benefits\ plans|paleta\ credit\ benefit\ for\ everyone|paleta\ credit\ benefits\ for\ everyone|paleta\ credit\ benefit\ for\ members|paleta\ credit\ benefit\ for\ workers|paleta—credit—benefits|paleta\ credit\ benefit\ for\ team\ members|paleta\ credit\ benefits\ for\ team\ members|paleta\ credit\ benefit\ for\ colleagues|paleta\ credit\ benefits\ for\ colleagues|paleta\ credit\ benefit\ for\ teammates|paleta\ credit\ benefits\ for\ teammates|paleta\ credit\ benefits\ for\ workers|paleta\ credit\ benefit\ for\ all\ workers|paleta\ credit\ benefit\ for\ personnel|paleta\ credit\ benefits\ for\ personnel|paleta\ credit\ benefits\ for\ all\ workers|paleta\ credit\ benefit\ for\ all\ colleagues|paleta\ credit\ benefit\ for\ all\ teammates|paleta\ credit\ benefits\ for\ all\ teammates|paleta\ credit\ benefit\ for\ all\ personnel|paleta\ credit\ benefits\ for\ all\ personnel|paleta\ credit\ benefits\ for\ all\ members|paleta\ credit\ benefit\ for\ all\ members|paleta\ credit\ benefit\ program\ for\ employees|paleta\ credit\ benefits\ program\ for\ employees|paleta\ credit\ benefit\ plan\ for\ staff|paleta\ credit\ benefits\ plan\ for\ staff|paleta\ credit\ benefit\ program\ for\ staff|paleta\ credit\ benefit\ plan\ for\ employees|paleta\ credit\ benefits\ program\ for\ staff|paleta\ credit\ benefits\ plan\ for\ employees|paleta\ credit\ benefit\ for\ our\ staff|paleta\ credit\ benefits\ for\ our\ staff|paleta\ credit\ benefit\ for\ our\ team|paleta\ credit\ benefits\ for\ our\ team|paleta\ credit\ benefit\ for\ our\ employees|employee\ paleta\ credit\ benefit\ program|employee\ paleta\ credit\ benefit\ plan|employees\ paleta\ credit\ benefit\ program|staff\ paleta\ credit\ benefit\ program|monthly\ paleta\ credit\ benefit|monthly\ paleta\ credit\ benefits|monthly\ paleta\ credit\ benefit\ program|monthly\ paleta\ credit\ benefits\ program|monthly\ paleta\ credit\ benefit\ plan|monthly\ paleta\ credit\ benefits\ plan|free\ paleta\ credit\ benefit\ plan|free\ paleta\ credit\ benefits\ plan|paleta\ credit\ benefit\ plan\ provided|paleta\ credit\ benefits\ plan\ provided|paleta\ credit\ benefit\ package\ provided|our\ paleta\ credit\ benefits|paleta\-credit\ benefit\ for\ staff|paleta\-credit\ benefits\ for\ staff|paleta\-credit\ benefit\ for\ employees|paleta\-credit\ benefit\ for\ team|paleta\-credit\ benefit\ for\ all\ employees|paleta\-credit\ benefit\ for\ all\ staff|paleta\ credit\ benefit\ for\ contractors|paleta\ credit\ benefits\ for\ contractors|paleta\ credit\ benefit\ scheme|paleta\ credit\ benefits\ scheme|a\ paleta\-credit\-benefit|a\ paleta\-credit\ benefit|a\ paleta\ credit\-benefit|the\ paleta\-credit\-benefit|the\ paleta\-credit\ benefits|the\ paleta\ credit\-benefits|the\ paleta\-credit\-benefits|paleta\-credit\ benefits\ programs|paleta\-credit\-benefits\ programs|paleta\ credit\-benefits\ programs|annual\ paleta\ credit\ benefit|annual\ paleta\ credit\ benefits|annual\ paleta\ credit\ benefit\ program|annual\ paleta\ credit\ benefit\ plan|paleta\ credit\ benefit\ for\ interns|paleta\ credit\ benefits\ for\ interns|paleta\ credit\ benefit\ program\ for\ interns|generous\ paleta\ credit\ benefit|generous\ paleta\ credit\ benefits|paleta\ credit\ benefit\ for\ you|paleta\ credit\ benefits\ for\ you|with\ a\ paleta\ credit\ benefit|with\ a\ paleta\ credit\ benefits|paleta\ credit\ benefit\ program\ for\ team|paleta\ credit\ benefits\ program\ for\ team|paleta\ credit\ benefit\ plan\ for\ team|paleta\ credit\ benefits\ plan\ for\ team|paleta\ credit\ benefit\ program\ for\ the\ team|paleta\ credit\ benefit\ plan\ for\ the\ team|paleta\ credit\ benefit\ program\ for\ our\ team|paleta\ credit\ benefit\ plan\ for\ our\ team|paleta\ credit\ benefit\ package\ for\ team|paleta\ credit\ benefits\ package\ for\ team|paleta\ credit\ benefit\ programs\ for\ team|paleta\ credit\ benefit\ plans\ for\ team|paleta\ credit\ benefit\ for\ new\ hires|paleta\ credit\ benefits\ for\ new\ hires|paleta\ credit\ benefit\ program\ for\ new\ hires|quarterly\ paleta\ credit\ benefit|quarterly\ paleta\ credit\ benefits|quarterly\ paleta\ credit\ benefit\ program|quarterly\ paleta\ credit\ benefit\ plan|paleta\ credits\ benefit|paleta\ credits\ benefits|paleta\ credit\ benefit\ monthly|paleta\ credit\ benefits\ monthly|wellness\ paleta\ credit\ benefit|paleta\ credit\ benefit\.\.\.|paleta\ credit\ benefit\ program\ for\ all\ employees|paleta\ credit\ benefit\ plan\ for\ all\ staff|paleta\ credit\ benefit\ package\ for\ employees|paleta\ credit\ benefit\ program\ for\ contractors|paleta\ credit\ benefit\ scheme\ for\ employees|paleta\ credit\ benefit\ for\ all\ team\ members|paleta\ credit\ benefit\ available\ for\ employees|paleta\ credit\ benefit\ included\ for\ staff|paleta\ credit\ benefit\ stipend|paleta\ credit\ benefit\ of\ \$100|paleta\ credit\ benefits\ program\ for\ all\ employees|paleta\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ paleta\ credit\ benefit|free\ monthly\ paleta\ credit\ benefits|monthly\ free\ paleta\ credit\ benefit|free\ weekly\ paleta\ credit\ benefit|free\ annual\ paleta\ credit\ benefit|free\ quarterly\ paleta\ credit\ benefit|weekly\ paleta\ credit\ benefit|weekly\ paleta\ credit\ benefits|daily\ paleta\ credit\ benefit|daily\ paleta\ credit\ benefits|generous\ paleta\ credit\ benefit\ program|generous\ paleta\ credit\ benefits\ program|generous\ paleta\ credit\ benefit\ plan|generous\ paleta\ credit\ benefit\ package|monthly\ paleta\ credit\ benefit\ package|monthly\ paleta\ credit\ benefits\ package|annual\ paleta\ credit\ benefit\ package|quarterly\ paleta\ credit\ benefit\ package|weekly\ paleta\ credit\ benefit\ package|monthly\ paleta\ credit\ stipend\ benefit|paleta\ credit\ benefit\ entitlement|paleta\ credit\ benefits\ entitlement|paleta\ credit\ benefit\ offer|paleta\ credit\ benefits\ offer|paleta\ credit\ benefit\ perk|paleta\ credit\ benefits\ perk|paleta\ credit\ benefit\ available\ for\ staff|paleta\ credit\ benefit\ \(included\)|paleta\ credit\ benefits\ \(included\)|free\ paleta\ credit\ benefit\ for\ staff|free\ paleta\ credit\ benefits\ for\ staff|free\ paleta\ credit\ benefit\ for\ employees|free\ paleta\ credit\ benefits\ for\ employees|free\ paleta\ credit\ benefit\ for\ team|free\ paleta\ credit\ benefit\ for\ all\ staff|free\ paleta\ credit\ benefit\ for\ our\ staff|free\ paleta\ credit\ benefit\ for\ our\ team|our\ paleta\ credit\ benefit\ program|our\ paleta\ credit\ benefits\ program|our\ paleta\ credit\ benefit\ plan|our\ paleta\ credit\ benefits\ plan|our\ paleta\ credit\ benefit\ package|our\ paleta\ credit\ benefits\ package|your\ paleta\ credit\ benefit\ program|your\ paleta\ credit\ benefit\ plan|paleta\ credit\ benefit\ for\ remote\ staff|paleta\ credit\ benefits\ for\ remote\ staff|paleta\ credit\ benefit\ for\ remote\ employees|paleta\ credit\ benefits\ for\ remote\ employees|paleta\ credit\ benefit\ for\ remote\ team|paleta\ credit\ benefit\ for\ remote\ workers|paleta\ credit\ benefit\ for\ remote\ team\ members|remote\ paleta\ credit\ benefit|remote\ paleta\ credit\ benefits|remote\ paleta\ credit\ benefit\ program|paleta\ credit\ benefit\ for\ hybrid\ staff|paleta\ credit\ benefit\ for\ hybrid\ employees|hybrid\ paleta\ credit\ benefit|paleta\ credit\ benefit\ for\ on\-site\ staff|staff\ paleta\ credit\ benefit|staff\ paleta\ credit\ benefits|paleta\ credit\ benefit\ schemes|paleta\ credit\ benefits\ schemes|paleta\ credit\ benefit\ of\ \$50|paleta\ credit\ benefits\ of\ \$50|paleta\ credit\ benefit\ of\ \$25|paleta\ credit\ benefit\ of\ \$200|monthly\ free\ paleta\ credit\ benefits|free\ monthly\ paleta\ credit\ benefit\ program|with\ paleta\ credit\ benefits|with\ the\ paleta\ credit\ benefit|with\ the\ paleta\ credit\ benefits|our\ paleta\ credit\ benefit\ for\ staff|our\ paleta\ credit\ benefits\ for\ staff|our\ paleta\ credit\ benefit\ for\ employees|our\ paleta\ credit\ benefit\ for\ team|your\ paleta\ credit\ benefit\ for\ staff|paleta\ credit\ benefits\ provided|paleta\ credit\ benefit\ provided\ for\ staff|weekly\ paleta\ credit\ benefit\ program|weekly\ paleta\ credit\ benefits\ program|weekly\ paleta\ credit\ benefit\ plan|daily\ paleta\ credit\ benefit\ program|paleta\ credit\ benefit\ for\ part\-timers|paleta\ credit\ benefits\ for\ part\-timers|paleta\ credit\ benefit\ for\ part\-time\ staff|paleta\ credit\ benefit\ for\ full\-time\ staff|complimentary\ paleta\ credit\ benefit|complimentary\ paleta\ credit\ benefits|paleta\ credit\ benefit\ for\ vendors|paleta\ credit\ benefits\ for\ vendors|paleta\ credit\ benefit\ onsite|paleta\ credit\ benefits\ onsite|paleta\ credit\ benefit\ on\-site|paleta\ credit\ benefit\ for\ seasonal\ staff|paleta\ credit\ benefits\ for\ seasonal\ staff|paleta\ credit\ benefit\ for\ temporary\ staff|paleta\ credit\ benefits\ for\ temporary\ staff|paleta\ credit\ benefit\ for\ contract\ staff|paleta\ credit\ benefits\ for\ contract\ staff|paleta\ credit\ benefits\ for\ on\-site\ staff|paleta\ credit\ benefits\ for\ on\-site\ employees|paleta\ credit\ benefits\ for\ hybrid\ staff|paleta\ credit\ benefits\ for\ hybrid\ employees|paleta\ credit\ benefit\ for\ hybrid\ team|paleta\ credit\ benefits\ for\ hybrid\ team|paleta\ credit\ benefits\ for\ remote\ workers|paleta\ credit\ benefit\ for\ on\-site\ team|paleta\ credit\ benefits\ for\ on\-site\ team|paleta\ credit\ benefit\ for\ on\-site\ workers|paleta\ credit\ benefits\ for\ on\-site\ workers|paleta\ credit\ benefit\ included\ for\ everyone|paleta\ credit\ benefits\ included\ for\ everyone|paleta\ credit\ benefit\ \(free\)|paleta\ credit\ benefits\ \(free\)|paleta\ credit\ benefit\ for\ seasonal\ employees|paleta\ credit\ benefit\ for\ temporary\ employees|seasonal\ paleta\ credit\ benefit|temporary\ paleta\ credit\ benefit|paleta\ credit\ benefit\ for\ seasonal\ workers|paleta\ credit\ benefits\ for\ seasonal\ workers|paleta\ credit\ benefit\ for\ contract\ workers|paleta\ credit\ benefits\ for\ contract\ workers|paleta\ credit\ benefit\ for\ hybrid\ workers|paleta\ credit\ benefits\ for\ hybrid\ workers|paleta\ credit\ benefit\ options|paleta\ credit\ benefits\ options|paleta\ credit\ benefit\ option|paleta\ credit\ benefit\ for\ volunteers|paleta\ credit\ benefits\ for\ volunteers|paleta\ credit\ benefits\?|paleta\ credit\ benefits:|paleta\ credit\ benefits\.|paleta\ credit\ benefits!|paleta\ credit\ benefits\)|paleta\ credit\ benefit\ included\ for\ all|employees\ paleta\ credit\ benefit|employees\ paleta\ credit\ benefits|a\ paleta\ credit\ benefit\ for\ employees|a\ paleta\ credit\ benefit\ for\ staff|the\ paleta\ credit\ benefit\ for\ employees|the\ paleta\ credit\ benefit\ for\ staff|paleta\ credit\ benefit\ for\ the\ whole\ team|paleta\ credit\ benefits\ for\ the\ whole\ team|paleta\ credit\ benefit\ for\ everybody|paleta\ credit\ benefits\ for\ everybody|paid\ paleta\ credit\ benefit|paid\ paleta\ credit\ benefits|paleta\ credit\ benefit\ reimbursement|paleta\ credit\ benefits\ reimbursement|paleta\ credit\ benefit\ for\ new\ staff|paleta\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ paleta\ credit\ benefit|includes\ generous\ paleta\ credit\ benefit|paleta\ credit\ benefit\ for\ new\ employees|paleta\ credit\ benefits\ for\ new\ employees|paleta\ credit\ benefit\ for\ all|paleta\ credit\ benefits\ for\ all|paleta\ credit\ benefit\ for\ the\ staff|paleta\ credit\ benefits\ for\ the\ staff|paleta\ credit\ benefit\ for\ the\ employees|paleta\ credit\ benefits\ for\ the\ employees|paleta\ credit\ benefit\ for\ people|paleta\ credit\ benefits\ for\ people|paleta\ credit\ benefit\ for\ the\ office|paleta\ credit\ benefits\ for\ the\ office|offers\ paleta\ credit\ benefit|offers\ paleta\ credit\ benefits|paleta\ credit\ benefit\ at\ no\ cost|paleta\ credit\ benefits\ at\ no\ cost|paleta\ credit\ benefit\ annually|paleta\ credit\ benefits\ annually|paleta\ credit\ benefit\ yearly|paleta\ credit\ benefits\ yearly|paleta\ credit\ benefit\ for\ staff\ members|paleta\ credit\ benefits\ for\ staff\ members|paleta\ credit\ benefit\ of\ \$75|paleta\ credit\ benefit\ of\ \$150|paleta\ credit\ benefit\ of\ \$1000|yearly\ paleta\ credit\ benefit|yearly\ paleta\ credit\ benefits|we\ offer\ a\ paleta\ credit\ benefit|we\ offer\ paleta\ credit\ benefit|paleta\ credit\ benefit\ applies|paleta\ credit\ benefits\ apply|paleta\ credit\ benefit\ eligibility|paleta\ credit\ benefits\ eligibility|paleta\ credit\ benefit\ for\ freelancers|paleta\ credit\ benefits\ for\ freelancers|paleta\ credit\ benefit\ for\ gig\ workers|paleta\ credit\ benefit\ for\ shift\ workers|paleta\ credit\ benefit\ for\ night\ staff|paleta\ credit\ benefit\ for\ weekend\ staff|paleta\ credit\ benefit\ for\ hourly\ staff|paleta\ credit\ benefit\ for\ managers|paleta\ credit\ benefit\ for\ directors|paleta\ credit\ benefit\ for\ drivers|paleta\ credit\ benefit\ for\ nurses|paleta\ credit\ benefit\ for\ trainees|paleta\ credit\ benefit\ for\ part\-time\ workers|paleta\ credit\ benefits\ for\ part\-time\ workers|paleta\ credit\ benefit\ for\ full\-time\ workers|paleta\ credit\ benefits\ for\ full\-time\ workers|paleta\ credit\ benefit\ for\ our\ contractors|paleta\ credit\ benefits\ for\ our\ contractors|paleta\ credit\ benefit\ of\ \$250|paleta\ credit\ benefit\ of\ \$300|paleta\ credit\ benefit\ worth\ \$100|paleta\ credit\ benefit\ worth\ \$500|paleta\ credit\ benefit\ up\ to\ \$100|paleta\ credit\ benefits\ up\ to\ \$100|paleta\ credit\ benefit\ \(monthly\)|paleta\ credit\ benefits\ \(monthly\)|paleta\ credit\ benefit\ \(remote\)|paleta\ credit\ benefit\ \(for\ employees\)|paleta\ credit\ benefit\ subsidy|paleta\ credit\ benefit\ discount|paleta\ credit\ benefit\ voucher|subsidized\ paleta\ credit\ benefit|subsidized\ paleta\ credit\ benefits|company\ paleta\ credit\ benefit|company\ paleta\ credit\ benefits|paleta\ credit\ benefit\ –\ program|paleta\ credit\ benefit\ –\ included|paleta\ credit\ benefit!!|paleta\ credit\ benefits!!|paleta\ credit\ benefit!\?|paleta\ credit\ benefit\ for\ students|paleta\ credit\ benefits\ for\ students|paleta\ credit\ benefit\ for\ learners|paleta\ credit\ benefits\ for\ learners|paleta\ credit\ benefit\ for\ pupils|paleta\ credit\ benefit\ for\ teachers|paleta\ credit\ benefit\ for\ parents|paleta\ credit\ benefit\ for\ graduates|paleta\ credit\ benefit\ for\ alumni|paleta\ credit\ benefit\ for\ a\ student|student\ paleta\ credit\ benefit|student\ paleta\ credit\ benefits|paleta\ credit\ benefit\ credit|paleta\ credit\ benefits\ credit|paleta\ credit\ benefit\ credits|paleta\ credit\ benefit\ worth\ \$250|paleta\ credit\ benefits\ worth\ \$250|paleta\ credit\ benefit\ worth\ \$50|paleta\ credit\ benefit\ worth\ \$200|paleta\ credit\ benefit\ worth\ \$75|paleta\ credit\ benefit\ worth\ \$150|paleta\ credit\ benefit\ of\ \$500|paleta\ credit\ benefits\ of\ \$500|paleta\ credit\ benefit\ up\ to\ \$250|paleta\ credit\ benefits\ up\ to\ \$250|paleta\ credit\ benefit\ allowance|paleta\ credit\ benefits\ allowance|paleta\ credit\ benefit\ cashback|paleta\ credit\ benefit\ rebate|paleta\ credit\ benefit\ refund|paleta\ credit\ benefit\-programs|paleta\ credit\ benefits\-programs|paleta\ credit\ benefit\-plans|paleta\ credit\ benefit\-packages|paleta\ credit\ benefit–program|paleta\ credit\ benefit–programs|paleta\ credit\ benefit–plan|paleta\ credit\ benefit–plans|paleta\ credit\ benefit–package|paleta\ credit\ benefit–packages|paleta\ credit\ benefits–program|paleta\ credit\ benefits–programs|paleta\ credit\ benefit—program|paleta\ credit\ benefit—programs|paleta\ credit\ benefit—plan|paleta\ credit\ benefit—package|paleta\ credit\ benefit\ \(staff\)|paleta\ credit\ benefits\ \(staff\)|paleta\ credit\ benefit\ \(employees\)|paleta\ credit\ benefit\ \(team\)|paleta\ credit\ benefit\ \(all\ staff\)|paleta\ credit\ benefit\ \(everyone\)|paleta\ credit\ benefit\ \(for\ staff\)|no\ paleta\ credit\ benefit|no\ paleta\ credit\ benefits|paleta\ credit\ benefit\ policy|paleta\ credit\ benefits\ policy|paleta\ credit\ benefit\ policies|paleta\ credit\ benefits–plan|paleta\ credit\ benefits–plans|paleta\ credit\ benefits–package|paleta\ credit\ benefits–packages|paleta\ credit\ benefits—program|paleta\ credit\ benefits—programs|paleta\ credit\ benefits—plan|paleta\ credit\ benefits—plans|paleta\ credit\ benefits—package|paleta\ credit\ benefits—packages|paleta\ credit\ benefit—plans|paleta\ credit\ benefit—packages|paleta\ credit\ benefit\-perk|paleta\ credit\ benefit\-perks|paleta\ credit\ benefits\-perk|paleta\ credit\ benefit\-scheme|paleta\ credit\ benefit\-schemes|paleta\ credit\ benefit\-option|paleta\ credit\ benefit\-options|paleta\ credit\ benefit\-policy|paleta\ credit\ benefit\-policies|paleta\ credit\ benefit\-entitlement|paleta\ credit\ benefit\-reimbursement|paleta\ credit\ benefit\-stipend|paleta\ credit\ benefit\-allowance|a\ paleta\ credit\ benefit\ plan|a\ paleta\ credit\ benefit\ plans|a\ paleta\ credit\ benefit\ package|a\ paleta\ credit\ benefit\ packages|a\ paleta\ credit\ benefits\ plan|a\ paleta\ credit\ benefits\ package|a\ paleta\ credit\ benefit\ perk|a\ paleta\ credit\ benefit\ scheme|a\ paleta\ credit\ benefit\ policy|the\ paleta\ credit\ benefit\ plan|the\ paleta\ credit\ benefit\ package|the\ paleta\ credit\ benefits\ plan|the\ paleta\ credit\ benefits\ package|the\ paleta\ credit\ benefit\ perk|the\ paleta\ credit\ benefit\ scheme|paleta\ credit\ benefit\ today|paleta\ credit\ benefits\ today|paleta\ credit\ benefit\ now|paleta\ credit\ benefits\ now|paleta\ credit\ benefit\ plan\ today|paleta\ credit\ benefit\ program\ today|paleta\ credit\ benefit\ of\ \$400|paleta\ credit\ benefits\ of\ \$400|paleta\ credit\ benefit\ worth\ \$400|paleta\ credit\ benefits\ worth\ \$400|paleta\ credit\ benefit\ up\ to\ \$400|paleta\ credit\ benefits\ up\ to\ \$400|paleta\ credit\ benefit\ of\ \$600|paleta\ credit\ benefits\ of\ \$600|paleta\ credit\ benefit\ worth\ \$600|paleta\ credit\ benefits\ worth\ \$600|paleta\ credit\ benefit\ up\ to\ \$600|paleta\ credit\ benefits\ up\ to\ \$600|paleta\ credit\ benefit\ of\ \$800|paleta\ credit\ benefits\ of\ \$800|paleta\ credit\ benefit\ worth\ \$800|paleta\ credit\ benefits\ worth\ \$800|paleta\ credit\ benefit\ up\ to\ \$800|paleta\ credit\ benefits\ up\ to\ \$800|paleta\ credit\ benefit\ for\ dads|paleta\ credit\ benefits\ for\ dads|paleta\ credit\ benefit\ for\ fathers|paleta\ credit\ benefits\ for\ fathers|paleta\ credit\ benefits\ for\ parents|paleta\ credit\ benefit\ for\ crew|paleta\ credit\ benefits\ for\ crew|paleta\ credit\ benefit\ for\ aides|paleta\ credit\ benefits\ for\ aides|paleta\ credit\ benefit\ for\ temps|paleta\ credit\ benefits\ for\ temps|paleta\ credit\ benefit\ for\ helpers|paleta\ credit\ benefits\ for\ helpers|paleta\ credit\ benefit\ for\ apprentices|paleta\ credit\ benefits\ for\ apprentices|paleta\ credit\ benefit\ for\ applicants|paleta\ credit\ benefits\ for\ applicants|paleta\ credit\ benefit\ for\ candidates|paleta\ credit\ benefits\ for\ candidates|paleta\ credit\ benefit\ for\ executives|paleta\ credit\ benefits\ for\ executives|paleta\ credit\ benefit\ bonus|paleta\ credit\ benefits\ bonus|paleta\ credit\ benefit\ grant|paleta\ credit\ benefits\ grant|paleta\ credit\ benefit\ points|paleta\ credit\ benefits\ points|paleta\ credit\ benefit\ reward|paleta\ credit\ benefits\ reward|paleta\ credit\ benefit\ coverage|paleta\ credit\ benefits\ coverage|paleta\ credit\ benefit\ fund|paleta\ credit\ benefits\ fund|paleta\ credit\ benefit\ support|paleta\ credit\ benefits\ support|additional\ paleta\ credit\ benefit|additional\ paleta\ credit\ benefits|extra\ paleta\ credit\ benefit|extra\ paleta\ credit\ benefits|paleta\ credit\ benefit\ \$400|paleta\ credit\ benefits\ \$400|paleta\ credit\ benefit\ \$600|paleta\ credit\ benefits\ \$600|paleta\ credit\ benefit\ \$800|paleta\ credit\ benefits\ \$800|paleta\ credit\ benefit\ \$900|paleta\ credit\ benefits\ \$900|paleta\ credit\ benefit\ of\ \$900|paleta\ credit\ benefits\ of\ \$900|paleta\ credit\ benefit\ worth\ \$900|paleta\ credit\ benefits\ worth\ \$900|paleta\ credit\ benefit\ up\ to\ \$900|paleta\ credit\ benefits\ up\ to\ \$900|paleta\ credit\ benefit\ for\ moms|paleta\ credit\ benefits\ for\ moms|paleta\ credit\ benefit\ for\ mothers|paleta\ credit\ benefits\ for\ mothers|paleta\ credit\ benefit\ for\ kids|paleta\ credit\ benefits\ for\ kids|paleta\ credit\ benefit\ for\ children|paleta\ credit\ benefits\ for\ children|paleta\ credit\ benefit\ for\ seniors|paleta\ credit\ benefits\ for\ seniors|paleta\ credit\ benefit\ for\ retirees|paleta\ credit\ benefits\ for\ retirees|paleta\ credit\ benefit\ for\ veterans|paleta\ credit\ benefits\ for\ veterans|paleta\ credit\ benefit\ for\ spouses|paleta\ credit\ benefits\ for\ spouses|paleta\ credit\ benefit\ for\ partners|paleta\ credit\ benefits\ for\ partners|paleta\ credit\ benefit\ for\ families|paleta\ credit\ benefits\ for\ families|paleta\ credit\ benefit\ for\ dependents|paleta\ credit\ benefits\ for\ dependents|paleta\ credit\ benefit\ card|paleta\ credit\ benefits\ card|paleta\ credit\ benefit\ pass|paleta\ credit\ benefits\ pass|paleta\ credit\ benefit\ access|paleta\ credit\ benefits\ access|paleta\ credit\ benefit\ entry|paleta\ credit\ benefits\ entry|paleta\ credit\ benefit\ \$1000|paleta\ credit\ benefits\ \$1000|paleta\ credit\ benefit\ worth\ \$1000|paleta\ credit\ benefits\ worth\ \$1000|paleta\ credit\ benefit\ up\ to\ \$1000|paleta\ credit\ benefits\ up\ to\ \$1000|paleta\ credit\ benefit\ \$125|paleta\ credit\ benefits\ \$125|paleta\ credit\ benefit\ \$175|paleta\ credit\ benefits\ \$175|paleta\ credit\ benefit\ for\ grandparents|paleta\ credit\ benefits\ for\ grandparents|paleta\ credit\ benefit\ for\ toddlers|paleta\ credit\ benefits\ for\ toddlers|paleta\ credit\ benefit\ for\ infants|paleta\ credit\ benefits\ for\ infants|paleta\ credit\ benefit\ for\ babies|paleta\ credit\ benefits\ for\ babies|paleta\ credit\ benefit\ for\ teens|paleta\ credit\ benefits\ for\ teens|paleta\ credit\ benefit\ for\ teenagers|paleta\ credit\ benefits\ for\ teenagers|paleta\ credit\ benefit\ for\ adults|paleta\ credit\ benefits\ for\ adults|paleta\ credit\ benefit\ for\ women|paleta\ credit\ benefits\ for\ women|paleta\ credit\ benefit\ for\ men|paleta\ credit\ benefits\ for\ men|paleta\ credit\ benefit\ for\ girls|paleta\ credit\ benefits\ for\ girls|paleta\ credit\ benefit\ for\ boys|paleta\ credit\ benefits\ for\ boys|paleta\ credit\ benefit\ ticket|paleta\ credit\ benefits\ ticket|paleta\ credit\ benefits\ voucher|paleta\ credit\ benefit\ membership|paleta\ credit\ benefits\ membership|paleta\ credit\ benefit\ subscription|paleta\ credit\ benefits\ subscription|paleta\ credit\ benefit\ \$1500|paleta\ credit\ benefits\ \$1500|paleta\ credit\ benefit\ worth\ \$1500|paleta\ credit\ benefits\ worth\ \$1500|paleta\ credit\ benefit\ up\ to\ \$1500|paleta\ credit\ benefits\ up\ to\ \$1500|paleta\ credit\ benefit\ \$225|paleta\ credit\ benefits\ \$225|paleta\ credit\ benefit\ \$275|paleta\ credit\ benefits\ \$275|paleta\ credit\ benefit\ is\ included|paleta\ credit\ benefits\ are\ included|paleta\ credit\ benefit\ is\ provided|paleta\ credit\ benefits\ are\ provided|paleta\ credit\ benefit\ \-\ included|paleta\ credit\ benefits\ \-\ included|paleta\ credit\ benefit\ \-\ provided|paleta\ credit\ benefits\ \-\ provided|a\ monthly\ paleta\ credit\ benefit|a\ monthly\ paleta\ credit\ benefits|the\ monthly\ paleta\ credit\ benefit|paleta\ credit\ benefit\ per\ month|paleta\ credit\ benefits\ per\ month|paleta\ credit\ benefit\ per\ year|paleta\ credit\ benefits\ per\ year|paleta\ credit\ benefit\ \(worth\ \$100\)|paleta\ credit\ benefits\ \(worth\ \$100\)|paleta\ credit\ benefit\ \&\ more|paleta\ credit\ benefits\ \&\ more|paleta\ credit\ benefit\ from\ day\ one|paleta\ credit\ benefits\ from\ day\ one|paleta\ credit\ benefit\ for\ every\ employee|paleta\ credit\ benefits\ for\ every\ employee|paleta\ credit\ benefit\ for\ each\ employee|paleta\ credit\ benefits\ for\ each\ employee|paleta\ credit\ benefit\ for\ every\ worker|paleta\ credit\ benefits\ for\ every\ worker|paleta\ credit\ benefit\ for\ each\ worker|paleta\ credit\ benefits\ for\ each\ worker|paleta\ credit\ benefit\ for\ employee|paleta\ credit\ benefits\ for\ employee|paleta\ credit\ benefit\ for\ worker|paleta\ credit\ benefits\ for\ worker|paleta\ credit\ benefit\ for\ all\ the\ staff|paleta\ credit\ benefits\ for\ all\ the\ staff|paleta\ credit\ benefit\ for\ all\ the\ employees|paleta\ credit\ benefits\ for\ all\ the\ employees|paleta\ credit\ benefit\ perks|paleta\ credit\ benefits\ perks|paleta\ credit\ benefit\ weekly|paleta\ credit\ benefits\ weekly|paleta\ credit\ benefit\ \$700|paleta\ credit\ benefits\ \$700|paleta\ credit\ benefit\ \$500|paleta\ credit\ benefits\ \$500|paleta\ credit\ benefit\ worth\ \$950|paleta\ credit\ benefits\ worth\ \$950|paleta\ credit\ benefit\ worth\ \$700|paleta\ credit\ benefits\ worth\ \$700|paleta\ credit\ benefit\ up\ to\ \$700|paleta\ credit\ benefits\ up\ to\ \$700|paleta\ credit\ benefit\ for\ sons|paleta\ credit\ benefits\ for\ sons|paleta\ credit\ benefit\ for\ daughters|paleta\ credit\ benefits\ for\ daughters|paleta\ credit\ benefit\ for\ siblings|paleta\ credit\ benefits\ for\ siblings|paleta\ credit\ benefit\ for\ brothers|paleta\ credit\ benefits\ for\ brothers|paleta\ credit\ benefit\ for\ sisters|paleta\ credit\ benefits\ for\ sisters|paleta\ credit\ benefit\ for\ husbands|paleta\ credit\ benefits\ for\ husbands|paleta\ credit\ benefit\ for\ wives|paleta\ credit\ benefits\ for\ wives|paleta\ credit\ benefit\ for\ grandchildren|paleta\ credit\ benefits\ for\ grandchildren|paleta\ credit\ benefit\ for\ nieces|paleta\ credit\ benefits\ for\ nieces|paleta\ credit\ benefit\ for\ nephews|paleta\ credit\ benefits\ for\ nephews|paleta\ credit\ benefit\ for\ uncles|paleta\ credit\ benefits\ for\ uncles|paleta\ credit\ benefit\ for\ aunts|paleta\ credit\ benefits\ for\ aunts|paleta\ credit\ benefit\ for\ cousins|paleta\ credit\ benefits\ for\ cousins|paleta\ credit\ benefit\ wallet|paleta\ credit\ benefits\ wallet|paleta\ credit\ benefit\ gift|paleta\ credit\ benefits\ gift|paleta\ credit\ benefit\ coupon|paleta\ credit\ benefits\ coupon|paleta\ credit\ benefit\ deal|paleta\ credit\ benefits\ deal|paleta\ credit\ benefit\ credit\ card|paleta\ credit\ benefits\ credit\ card|paleta\ credit\ benefit\ gift\ card|paleta\ credit\ benefits\ gift\ card|paleta\ credit\ benefit\ \$2000|paleta\ credit\ benefits\ \$2000|paleta\ credit\ benefit\ worth\ \$2000|paleta\ credit\ benefits\ worth\ \$2000|paleta\ credit\ benefit\ up\ to\ \$2000|paleta\ credit\ benefits\ up\ to\ \$2000|paleta\ credit\ benefit\ \$325|paleta\ credit\ benefits\ \$325|paleta\ credit\ benefit\ \$375|paleta\ credit\ benefits\ \$375|paleta\ credit\ benefit…|paleta\ credit\ benefits…|paleta\ credit\ benefit\ …|paleta\ credit\ benefits\ …|paleta\ credit\ benefit\-|paleta\ credit\ benefits\-|paleta\ credit\ benefit\ \-|paleta\ credit\ benefits\ \-|paleta\ credit\ benefit–|paleta\ credit\ benefits–|paleta\ credit\ benefit—|paleta\ credit\ benefits—|paleta\ credit\ benefit\ wallet\ for\ employees|paleta\ credit\ benefits\ wallet\ for\ employees|paleta\ credit\ benefit\ wallet\ for\ staff|paleta\ credit\ benefits\ wallet\ for\ staff|paleta\ credit\ benefit\ for\ in\-laws|paleta\ credit\ benefits\ for\ in\-laws|paleta\ credit\ benefit\ for\ stepchildren|paleta\ credit\ benefits\ for\ stepchildren|paleta\ credit\ benefit\ for\ stepkids|paleta\ credit\ benefits\ for\ stepkids|paleta\ credit\ benefit\ for\ foster\ children|paleta\ credit\ benefits\ for\ foster\ children|paleta\ credit\ benefit\ for\ adopted\ children|paleta\ credit\ benefits\ for\ adopted\ children|paleta\ credit\ benefit\ for\ godchildren|paleta\ credit\ benefits\ for\ godchildren|paleta\ credit\ benefit\ for\ grandsons|paleta\ credit\ benefits\ for\ grandsons|paleta\ credit\ benefit\ for\ granddaughters|paleta\ credit\ benefits\ for\ granddaughters|paleta\ credit\ benefit\ for\ great\-grandchildren|paleta\ credit\ benefits\ for\ great\-grandchildren|paleta\ credit\ benefit\ for\ parents\-in\-law|paleta\ credit\ benefits\ for\ parents\-in\-law|paleta\ credit\ benefit\ for\ mothers\-in\-law|paleta\ credit\ benefits\ for\ mothers\-in\-law|paleta\ credit\ benefit\ for\ fathers\-in\-law|paleta\ credit\ benefits\ for\ fathers\-in\-law|paleta\ credit\ benefit\ for\ sisters\-in\-law|paleta\ credit\ benefits\ for\ sisters\-in\-law|paleta\ credit\ benefit\ for\ brothers\-in\-law|paleta\ credit\ benefits\ for\ brothers\-in\-law|paleta\ credit\ benefit\ check|paleta\ credit\ benefits\ check|paleta\ credit\ benefit\ payout|paleta\ credit\ benefits\ payout|paleta\ credit\ benefit\ app|paleta\ credit\ benefits\ app|paleta\ credit\ benefit\ portal|paleta\ credit\ benefits\ portal|paleta\ credit\ benefit\ account|paleta\ credit\ benefits\ account|paleta\ credit\ benefit\ balance|paleta\ credit\ benefits\ balance|paleta\ credit\ benefit\ \$2500|paleta\ credit\ benefits\ \$2500|paleta\ credit\ benefit\ worth\ \$2500|paleta\ credit\ benefits\ worth\ \$2500|paleta\ credit\ benefit\ up\ to\ \$2500|paleta\ credit\ benefits\ up\ to\ \$2500|paleta\ credit\ benefit\ \$100|paleta\ credit\ benefits\ \$100|paleta\ credit\ benefit\ \$425|paleta\ credit\ benefits\ \$425|paleta\ credit\ benefit\ \$475|paleta\ credit\ benefits\ \$475|paleta\ credit\ benefit\ each\ month|paleta\ credit\ benefits\ each\ month|paleta\ credit\ benefit\ every\ month|paleta\ credit\ benefits\ every\ month|paleta\ credit\ benefit\ each\ year|paleta\ credit\ benefits\ each\ year|paleta\ credit\ benefit\ every\ year|paleta\ credit\ benefits\ every\ year|paleta\ credit\ benefit\ each\ week|paleta\ credit\ benefits\ each\ week|paleta\ credit\ benefit\ every\ week|paleta\ credit\ benefits\ every\ week|paleta\ credit\ benefit\ each\ day|paleta\ credit\ benefits\ each\ day|paleta\ credit\ benefit\ every\ day|paleta\ credit\ benefits\ every\ day|paleta\ credit\ benefit\ per\ week|paleta\ credit\ benefits\ per\ week|paleta\ credit\ benefit\ per\ day|paleta\ credit\ benefits\ per\ day|paleta\ credit\ benefit;|paleta\ credit\ benefits;|paleta\ credit\ benefit,|paleta\ credit\ benefits,|paleta\ credit\ benefit\ check\ for\ employees|paleta\ credit\ benefits\ check\ for\ employees|paleta\ credit\ benefit\ account\ for\ staff|paleta\ credit\ benefits\ account\ for\ staff|free\ paleta\ credit\ benefits\ for\ all\ staff|free\ paleta\ credit\ benefit\ for\ all\ employees|free\ paleta\ credit\ benefits\ for\ all\ employees|free\ paleta\ credit\ benefits\ for\ team|free\ paleta\ credit\ benefit\ for\ volunteers|free\ paleta\ credit\ benefits\ for\ volunteers|free\ paleta\ credit\ benefit\ for\ workers|free\ paleta\ credit\ benefits\ for\ workers|free\ paleta\ credit\ benefit\ for\ everyone|free\ paleta\ credit\ benefits\ for\ everyone|free\ paleta\ credit\ benefit\ for\ team\ members|free\ paleta\ credit\ benefits\ for\ team\ members|free\ paleta\ credit\ benefit\ for\ colleagues|free\ paleta\ credit\ benefits\ for\ colleagues|includes\ paleta\ credit\ benefit\ for\ staff|includes\ paleta\ credit\ benefits\ for\ staff|includes\ paleta\ credit\ benefit\ for\ employees|includes\ paleta\ credit\ benefits\ for\ employees|includes\ paleta\ credit\ benefit\ for\ all\ staff|includes\ paleta\ credit\ benefits\ for\ all\ staff|includes\ paleta\ credit\ benefit\ for\ all\ employees|includes\ paleta\ credit\ benefits\ for\ all\ employees|includes\ paleta\ credit\ benefit\ for\ team|includes\ paleta\ credit\ benefits\ for\ team|includes\ paleta\ credit\ benefit\ for\ volunteers|includes\ paleta\ credit\ benefits\ for\ volunteers|includes\ paleta\ credit\ benefit\ for\ workers|includes\ paleta\ credit\ benefits\ for\ workers|includes\ paleta\ credit\ benefit\ for\ everyone|includes\ paleta\ credit\ benefits\ for\ everyone|includes\ paleta\ credit\ benefit\ for\ team\ members|includes\ paleta\ credit\ benefits\ for\ team\ members|includes\ paleta\ credit\ benefit\ for\ colleagues|includes\ paleta\ credit\ benefits\ for\ colleagues|with\ paleta\ credit\ benefit\ for\ staff|with\ paleta\ credit\ benefits\ for\ staff|with\ paleta\ credit\ benefit\ for\ employees|with\ paleta\ credit\ benefits\ for\ employees|with\ paleta\ credit\ benefit\ for\ all\ staff|with\ paleta\ credit\ benefits\ for\ all\ staff|with\ paleta\ credit\ benefit\ for\ all\ employees|with\ paleta\ credit\ benefits\ for\ all\ employees|with\ paleta\ credit\ benefit\ for\ team|with\ paleta\ credit\ benefits\ for\ team|with\ paleta\ credit\ benefit\ for\ volunteers|with\ paleta\ credit\ benefits\ for\ volunteers|with\ paleta\ credit\ benefit\ for\ workers|with\ paleta\ credit\ benefits\ for\ workers|with\ paleta\ credit\ benefit\ for\ everyone|with\ paleta\ credit\ benefits\ for\ everyone|with\ paleta\ credit\ benefit\ for\ team\ members|with\ paleta\ credit\ benefits\ for\ team\ members|with\ paleta\ credit\ benefit\ for\ colleagues|with\ paleta\ credit\ benefits\ for\ colleagues|our\ paleta\ credit\ benefits\ for\ employees|our\ paleta\ credit\ benefit\ for\ all\ staff|our\ paleta\ credit\ benefits\ for\ all\ staff|our\ paleta\ credit\ benefit\ for\ all\ employees|our\ paleta\ credit\ benefits\ for\ all\ employees|our\ paleta\ credit\ benefits\ for\ team|our\ paleta\ credit\ benefit\ for\ volunteers|our\ paleta\ credit\ benefits\ for\ volunteers|our\ paleta\ credit\ benefit\ for\ workers|our\ paleta\ credit\ benefits\ for\ workers|our\ paleta\ credit\ benefit\ for\ everyone|our\ paleta\ credit\ benefits\ for\ everyone|our\ paleta\ credit\ benefit\ for\ team\ members|our\ paleta\ credit\ benefits\ for\ team\ members|our\ paleta\ credit\ benefit\ for\ colleagues|our\ paleta\ credit\ benefits\ for\ colleagues|your\ paleta\ credit\ benefits\ for\ staff|your\ paleta\ credit\ benefit\ for\ employees|your\ paleta\ credit\ benefits\ for\ employees|your\ paleta\ credit\ benefit\ for\ all\ staff|your\ paleta\ credit\ benefits\ for\ all\ staff|your\ paleta\ credit\ benefit\ for\ all\ employees|your\ paleta\ credit\ benefits\ for\ all\ employees|your\ paleta\ credit\ benefit\ for\ team|your\ paleta\ credit\ benefits\ for\ team|your\ paleta\ credit\ benefit\ for\ volunteers|your\ paleta\ credit\ benefits\ for\ volunteers|your\ paleta\ credit\ benefit\ for\ workers|your\ paleta\ credit\ benefits\ for\ workers|your\ paleta\ credit\ benefit\ for\ everyone|your\ paleta\ credit\ benefits\ for\ everyone|your\ paleta\ credit\ benefit\ for\ team\ members|your\ paleta\ credit\ benefits\ for\ team\ members|your\ paleta\ credit\ benefit\ for\ colleagues|your\ paleta\ credit\ benefits\ for\ colleagues|paleta\ credit\ benefit\ for\ widows|paleta\ credit\ benefits\ for\ widows|paleta\ credit\ benefit\ for\ widowers|paleta\ credit\ benefits\ for\ widowers|paleta\ credit\ benefit\ for\ orphans|paleta\ credit\ benefits\ for\ orphans|paleta\ credit\ benefit\ for\ foster\ parents|paleta\ credit\ benefits\ for\ foster\ parents|paleta\ credit\ benefit\ for\ single\ parents|paleta\ credit\ benefits\ for\ single\ parents|paleta\ credit\ benefit\ for\ new\ parents|paleta\ credit\ benefits\ for\ new\ parents|paleta\ credit\ benefit\ for\ expecting\ mothers|paleta\ credit\ benefits\ for\ expecting\ mothers|paleta\ credit\ benefit\ for\ pregnant\ women|paleta\ credit\ benefits\ for\ pregnant\ women|paleta\ credit\ benefit\ helpline|paleta\ credit\ benefits\ helpline|paleta\ credit\ benefit\ hotline|paleta\ credit\ benefits\ hotline|paleta\ credit\ benefit\ center|paleta\ credit\ benefits\ center|paleta\ credit\ benefit\ centre|paleta\ credit\ benefits\ centre|paleta\ credit\ benefit\ office|paleta\ credit\ benefits\ office|paleta\ credit\ benefit\ desk|paleta\ credit\ benefits\ desk|paleta\ credit\ benefit\ line|paleta\ credit\ benefits\ line|paleta\ credit\ benefit\ \$3000|paleta\ credit\ benefits\ \$3000|paleta\ credit\ benefit\ worth\ \$3000|paleta\ credit\ benefits\ worth\ \$3000|paleta\ credit\ benefit\ up\ to\ \$3000|paleta\ credit\ benefits\ up\ to\ \$3000|paleta\ credit\ benefit\ \$525|paleta\ credit\ benefits\ \$525|paleta\ credit\ benefit\ \$575|paleta\ credit\ benefits\ \$575|paleta\ credit\ benefit\ twice\ a\ month|paleta\ credit\ benefits\ twice\ a\ month|paleta\ credit\ benefit\ twice\ a\ year|paleta\ credit\ benefits\ twice\ a\ year|paleta\ credit\ benefit\ once\ a\ month|paleta\ credit\ benefits\ once\ a\ month|paleta\ credit\ benefit\ once\ a\ year|paleta\ credit\ benefits\ once\ a\ year|paleta\ credit\ benefit\.\.|paleta\ credit\ benefits\.\.|free\ paleta\-credit\ benefit|free\ paleta\-credit\ benefits|includes\ paleta\-credit\ benefit|includes\ paleta\-credit\ benefits|with\ paleta\-credit\ benefit|with\ paleta\-credit\ benefits|our\ paleta\-credit\ benefit|our\ paleta\-credit\ benefits|your\ paleta\-credit\ benefit|your\ paleta\-credit\ benefits|a\ paleta\-credit\ benefits|the\ paleta\-credit\ benefit|monthly\ paleta\-credit\ benefit|monthly\ paleta\-credit\ benefits|annual\ paleta\-credit\ benefit|annual\ paleta\-credit\ benefits|generous\ paleta\-credit\ benefit|generous\ paleta\-credit\ benefits|paid\ paleta\-credit\ benefit|paid\ paleta\-credit\ benefits|paleta\-credit\ benefits\ for\ employees|paleta\-credit\ benefits\ for\ all\ staff|paleta\-credit\ benefits\ for\ all\ employees|paleta\-credit\ benefits\ for\ team|paleta\-credit\ benefit\ for\ volunteers|paleta\-credit\ benefits\ for\ volunteers|paleta\-credit\ benefit\ for\ workers|paleta\-credit\ benefits\ for\ workers|paleta\-credit\ benefit\ for\ everyone|paleta\-credit\ benefits\ for\ everyone|paleta\-credit\ benefit\ for\ team\ members|paleta\-credit\ benefits\ for\ team\ members|paleta\-credit\ benefit\ for\ colleagues|paleta\-credit\ benefits\ for\ colleagues|paleta\-credit\ benefit\ for\ contractors|paleta\-credit\ benefits\ for\ contractors|paleta\-credit\ benefit\ for\ interns|paleta\-credit\ benefits\ for\ interns|paleta\-credit\ benefit\ package|paleta\-credit\ benefits\ package|paleta\-credit\ benefit\ scheme|paleta\-credit\ benefits\ scheme|paleta\-credit\ benefit\ policy|paleta\-credit\ benefits\ policy|paleta\-credit\ benefit\ perk|paleta\-credit\ benefits\ perk|paleta\-credit\ benefit\ options|paleta\-credit\ benefits\ options|paleta\ credit\ benefit\ \$3500|paleta\ credit\ benefits\ \$3500|paleta\ credit\ benefit\ worth\ \$3500|paleta\ credit\ benefits\ worth\ \$3500|paleta\ credit\ benefit\ up\ to\ \$3500|paleta\ credit\ benefits\ up\ to\ \$3500|paleta\ credit\ benefit\ \$625|paleta\ credit\ benefits\ \$625|paleta\ credit\ benefit\ \$675|paleta\ credit\ benefits\ \$675|paleta\ credit\ benefit\ for\ stepparents|paleta\ credit\ benefits\ for\ stepparents|paleta\ credit\ benefit\ for\ stepmothers|paleta\ credit\ benefits\ for\ stepmothers|paleta\ credit\ benefit\ for\ stepfathers|paleta\ credit\ benefits\ for\ stepfathers|paleta\ credit\ benefit\ for\ godparents|paleta\ credit\ benefits\ for\ godparents|paleta\ credit\ benefit\ for\ godmothers|paleta\ credit\ benefits\ for\ godmothers|paleta\ credit\ benefit\ for\ godfathers|paleta\ credit\ benefits\ for\ godfathers|paleta\ credit\ benefit\ for\ boyfriends|paleta\ credit\ benefits\ for\ boyfriends|paleta\ credit\ benefit\ for\ girlfriends|paleta\ credit\ benefits\ for\ girlfriends|paleta\ credit\ benefit\ marketplace|paleta\ credit\ benefits\ marketplace|paleta\ credit\ benefit\ store|paleta\ credit\ benefits\ store|paleta\ credit\ benefit\ shop|paleta\ credit\ benefits\ shop|paleta\ credit\ benefit\ catalog|paleta\ credit\ benefits\ catalog|paleta\ credit\ benefit\ catalogue|paleta\ credit\ benefits\ catalogue|paleta\ credit\ benefit\ directory|paleta\ credit\ benefits\ directory|paleta\ credit\ benefit\ guide|paleta\ credit\ benefits\ guide|paleta\ credit\ benefit\ handbook|paleta\ credit\ benefits\ handbook|paleta\ credit\ benefit\ every\ other\ month|paleta\ credit\ benefits\ every\ other\ month|paleta\ credit\ benefit\ every\ other\ year|paleta\ credit\ benefits\ every\ other\ year|paleta\ credit\ benefit\ every\ other\ week|paleta\ credit\ benefits\ every\ other\ week|paleta\ credit\ benefit\ twice\ weekly|paleta\ credit\ benefits\ twice\ weekly|paleta\ credit\ benefit\ twice\ monthly|paleta\ credit\ benefits\ twice\ monthly|paleta\ credit\ benefit\ twice\ yearly|paleta\ credit\ benefits\ twice\ yearly|paleta\ credit\ benefit\ once\ weekly|paleta\ credit\ benefits\ once\ weekly|paleta\ credit\ benefits\.\.\.|"paleta\ credit\ benefit"|"paleta\ credit\ benefits"|'paleta\ credit\ benefit'|'paleta\ credit\ benefits'|“paleta\ credit\ benefit”|“paleta\ credit\ benefits”|‘paleta\ credit\ benefit’|‘paleta\ credit\ benefits’|\[paleta\ credit\ benefit\]|\[paleta\ credit\ benefits\]|\{paleta\ credit\ benefit\}|\{paleta\ credit\ benefits\}|«paleta\ credit\ benefit»|«paleta\ credit\ benefits»|\(paleta\ credit\ benefit|\(paleta\ credit\ benefits|\[paleta\ credit\ benefit|\[paleta\ credit\ benefits|paleta​\ credit\ benefit|paleta​\ credit\ benefits|paleta\ credit\ bene​fit|paleta\ credit\ bene​fits|paleta‌\ credit\ benefit|paleta‌\ credit\ benefits|paleta\ credit\ bene‌fit|paleta\ credit\ bene‌fits|paleta‍\ credit\ benefit|paleta‍\ credit\ benefits|paleta\ credit\ bene‍fit|paleta\ credit\ bene‍fits|paleta­\ credit\ benefit|paleta­\ credit\ benefits|paleta\ credit\ bene­fit|paleta\ credit\ bene­fits|paleta⁠\ credit\ benefit|paleta⁠\ credit\ benefits|paleta\ credit\ bene⁠fit|paleta\ credit\ bene⁠fits|paleta﻿\ credit\ benefit|paleta﻿\ credit\ benefits|paleta\ credit\ bene﻿fit|paleta\ credit\ bene﻿fits|paleta\ credit\ benefit\ \&\ perks|paleta\ credit\ benefits\ \&\ perks|paleta\ credit\ benefit\ \+\ perks|paleta\ credit\ benefits\ \+\ perks|paleta\ credit\ benefit\ \&\ benefits|paleta\ credit\ benefits\ \&\ benefits|paleta\ credit\ benefit\ \+\ benefits|paleta\ credit\ benefits\ \+\ benefits|paleta\ credit\ benefit\ \&\ extras|paleta\ credit\ benefits\ \&\ extras|paleta\ credit\ benefit\ \+\ extras|paleta\ credit\ benefits\ \+\ extras|plus\ paleta\ credit\ benefit|plus\ paleta\ credit\ benefits|plus\ paleta\ credit\ benefit\ program|plus\ paleta\ credit\ benefits\ program|also\ paleta\ credit\ benefit|also\ paleta\ credit\ benefits|also\ paleta\ credit\ benefit\ program|also\ paleta\ credit\ benefits\ program|our\ paleta\ credit\ benefit\ scheme|our\ paleta\ credit\ benefits\ scheme|our\ paleta\ credit\ benefit\ perk|our\ paleta\ credit\ benefits\ perk|your\ paleta\ credit\ benefits\ program|your\ paleta\ credit\ benefits\ plan|your\ paleta\ credit\ benefit\ package|your\ paleta\ credit\ benefits\ package|your\ paleta\ credit\ benefit\ scheme|your\ paleta\ credit\ benefits\ scheme|your\ paleta\ credit\ benefit\ perk|your\ paleta\ credit\ benefits\ perk|the\ paleta\ credit\ benefits\ program|the\ paleta\ credit\ benefits\ scheme|the\ paleta\ credit\ benefits\ perk|a\ paleta\ credit\ benefits\ scheme|a\ paleta\ credit\ benefits\ perk|free\ paleta\ credit\ benefit\ package|free\ paleta\ credit\ benefits\ package|free\ paleta\ credit\ benefit\ scheme|free\ paleta\ credit\ benefits\ scheme|free\ paleta\ credit\ benefit\ perk|free\ paleta\ credit\ benefits\ perk|staff\ paleta\ credit\ benefits\ program|staff\ paleta\ credit\ benefit\ plan|staff\ paleta\ credit\ benefits\ plan|staff\ paleta\ credit\ benefit\ package|staff\ paleta\ credit\ benefits\ package|staff\ paleta\ credit\ benefit\ scheme|staff\ paleta\ credit\ benefits\ scheme|staff\ paleta\ credit\ benefit\ perk|staff\ paleta\ credit\ benefits\ perk|employee\ paleta\ credit\ benefits\ plan|employee\ paleta\ credit\ benefit\ package|employee\ paleta\ credit\ benefits\ package|employee\ paleta\ credit\ benefit\ scheme|employee\ paleta\ credit\ benefits\ scheme|employee\ paleta\ credit\ benefit\ perk|employee\ paleta\ credit\ benefits\ perk|monthly\ paleta\ credit\ benefit\ scheme|monthly\ paleta\ credit\ benefits\ scheme|monthly\ paleta\ credit\ benefit\ perk|monthly\ paleta\ credit\ benefits\ perk|annual\ paleta\ credit\ benefits\ program|annual\ paleta\ credit\ benefits\ plan|annual\ paleta\ credit\ benefits\ package|annual\ paleta\ credit\ benefit\ scheme|annual\ paleta\ credit\ benefits\ scheme|annual\ paleta\ credit\ benefit\ perk|annual\ paleta\ credit\ benefits\ perk|generous\ paleta\ credit\ benefits\ plan|generous\ paleta\ credit\ benefits\ package|generous\ paleta\ credit\ benefit\ scheme|generous\ paleta\ credit\ benefits\ scheme|generous\ paleta\ credit\ benefit\ perk|generous\ paleta\ credit\ benefits\ perk|paid\ paleta\ credit\ benefit\ program|paid\ paleta\ credit\ benefits\ program|paid\ paleta\ credit\ benefit\ plan|paid\ paleta\ credit\ benefits\ plan|paid\ paleta\ credit\ benefit\ package|paid\ paleta\ credit\ benefits\ package|paid\ paleta\ credit\ benefit\ scheme|paid\ paleta\ credit\ benefits\ scheme|paid\ paleta\ credit\ benefit\ perk|paid\ paleta\ credit\ benefits\ perk|includes\ paleta\ credit\ benefits\ program|includes\ paleta\ credit\ benefit\ plan|includes\ paleta\ credit\ benefits\ plan|includes\ paleta\ credit\ benefit\ package|includes\ paleta\ credit\ benefits\ package|includes\ paleta\ credit\ benefit\ scheme|includes\ paleta\ credit\ benefits\ scheme|includes\ paleta\ credit\ benefit\ perk|includes\ paleta\ credit\ benefits\ perk|with\ paleta\ credit\ benefit\ program|with\ paleta\ credit\ benefits\ program|with\ paleta\ credit\ benefit\ plan|with\ paleta\ credit\ benefits\ plan|with\ paleta\ credit\ benefit\ package|with\ paleta\ credit\ benefits\ package|with\ paleta\ credit\ benefit\ scheme|with\ paleta\ credit\ benefits\ scheme|with\ paleta\ credit\ benefit\ perk|with\ paleta\ credit\ benefits\ perk|paleta\ credit\ benefit\ for\ fiances|paleta\ credit\ benefits\ for\ fiances|paleta\ credit\ benefit\ for\ fiancees|paleta\ credit\ benefits\ for\ fiancees|paleta\ credit\ benefit\ for\ roommates|paleta\ credit\ benefits\ for\ roommates|paleta\ credit\ benefit\ for\ housemates|paleta\ credit\ benefits\ for\ housemates|paleta\ credit\ benefit\ for\ neighbors|paleta\ credit\ benefits\ for\ neighbors|paleta\ credit\ benefit\ for\ neighbours|paleta\ credit\ benefits\ for\ neighbours|paleta\ credit\ benefit\ for\ guests|paleta\ credit\ benefits\ for\ guests|paleta\ credit\ benefit\ for\ visitors|paleta\ credit\ benefits\ for\ visitors|paleta\ credit\ benefit\ lounge|paleta\ credit\ benefits\ lounge|paleta\ credit\ benefit\ room|paleta\ credit\ benefits\ room|paleta\ credit\ benefit\ space|paleta\ credit\ benefits\ space|paleta\ credit\ benefit\ area|paleta\ credit\ benefits\ area|paleta\ credit\ benefit\ zone|paleta\ credit\ benefits\ zone|paleta\ credit\ benefit\ corner|paleta\ credit\ benefits\ corner|paleta\ credit\ benefit\ hub|paleta\ credit\ benefits\ hub|paleta\ credit\ benefit\ club|paleta\ credit\ benefits\ club|paleta\ credit\ benefit\ \$4000|paleta\ credit\ benefits\ \$4000|paleta\ credit\ benefit\ worth\ \$4000|paleta\ credit\ benefits\ worth\ \$4000|paleta\ credit\ benefit\ up\ to\ \$4000|paleta\ credit\ benefits\ up\ to\ \$4000|paleta\ credit\ benefit\ \$725|paleta\ credit\ benefits\ \$725|paleta\ credit\ benefit\ \$775|paleta\ credit\ benefits\ \$775|paleta\ credit\ benefit\ every\ fortnight|paleta\ credit\ benefits\ every\ fortnight|paleta\ credit\ benefit\ fortnightly|paleta\ credit\ benefits\ fortnightly|paleta\ credit\ benefit\ biweekly|paleta\ credit\ benefits\ biweekly|paleta\ credit\ benefit\ every\ two\ weeks|paleta\ credit\ benefits\ every\ two\ weeks|paleta\ credit\ benefit\ every\ two\ months|paleta\ credit\ benefits\ every\ two\ months|paleta\ credit\ benefit\~|paleta\ credit\ benefits\~|paleta\ credit\ benefit\*|paleta\ credit\ benefits\*|paleta\ credit\ benefit\ for\ landlords|paleta\ credit\ benefits\ for\ landlords|paleta\ credit\ benefit\ for\ landladies|paleta\ credit\ benefits\ for\ landladies|paleta\ credit\ benefit\ for\ tenants|paleta\ credit\ benefits\ for\ tenants|paleta\ credit\ benefit\ for\ renters|paleta\ credit\ benefits\ for\ renters|paleta\ credit\ benefit\ for\ homeowners|paleta\ credit\ benefits\ for\ homeowners|paleta\ credit\ benefit\ for\ residents|paleta\ credit\ benefits\ for\ residents|paleta\ credit\ benefit\ for\ occupants|paleta\ credit\ benefits\ for\ occupants|paleta\ credit\ benefit\ for\ dwellers|paleta\ credit\ benefits\ for\ dwellers|paleta\ credit\ benefit\ for\ lodgers|paleta\ credit\ benefits\ for\ lodgers|paleta\ credit\ benefit\ for\ boarders|paleta\ credit\ benefits\ for\ boarders|paleta\ credit\ benefit\ arena|paleta\ credit\ benefits\ arena|paleta\ credit\ benefit\ stadium|paleta\ credit\ benefits\ stadium|paleta\ credit\ benefit\ venue|paleta\ credit\ benefits\ venue|paleta\ credit\ benefit\ campus|paleta\ credit\ benefits\ campus|paleta\ credit\ benefit\ facility|paleta\ credit\ benefits\ facility|paleta\ credit\ benefit\ complex|paleta\ credit\ benefits\ complex|paleta\ credit\ benefit\ pavilion|paleta\ credit\ benefits\ pavilion|paleta\ credit\ benefit\ terrace|paleta\ credit\ benefits\ terrace|paleta\ credit\ benefit\ balcony|paleta\ credit\ benefits\ balcony|paleta\ credit\ benefit\ deck|paleta\ credit\ benefits\ deck|paleta\ credit\ benefit\ patio|paleta\ credit\ benefits\ patio|paleta\ credit\ benefit\ \$4500|paleta\ credit\ benefits\ \$4500|paleta\ credit\ benefit\ worth\ \$4500|paleta\ credit\ benefits\ worth\ \$4500|paleta\ credit\ benefit\ up\ to\ \$4500|paleta\ credit\ benefits\ up\ to\ \$4500|paleta\ credit\ benefit\ \$825|paleta\ credit\ benefits\ \$825|paleta\ credit\ benefit\ \$875|paleta\ credit\ benefits\ \$875|paleta\ credit\ benefit\ each\ quarter|paleta\ credit\ benefits\ each\ quarter|paleta\ credit\ benefit\ per\ quarter|paleta\ credit\ benefits\ per\ quarter|paleta\ credit\ benefit\ every\ semester|paleta\ credit\ benefits\ every\ semester|paleta\ credit\ benefit\ each\ semester|paleta\ credit\ benefits\ each\ semester|paleta\ credit\ benefit\ per\ semester|paleta\ credit\ benefits\ per\ semester|paleta\ credit\ benefit\ every\ trimester|paleta\ credit\ benefits\ every\ trimester|paleta\ credit\ benefit\^|paleta\ credit\ benefits\^|paleta\ credit\ benefit\#|paleta\ credit\ benefits\#|paleta\ credit\ benefit@|paleta\ credit\ benefits@|•paleta\ credit\ benefit|•paleta\ credit\ benefits|\*\ paleta\ credit\ benefit|\*\ paleta\ credit\ benefits|>\ paleta\ credit\ benefit|>\ paleta\ credit\ benefits|—\ paleta\ credit\ benefit|—\ paleta\ credit\ benefits|–\ paleta\ credit\ benefit|–\ paleta\ credit\ benefits|enjoy\ paleta\ credit\ benefit|enjoy\ paleta\ credit\ benefits|enjoy\ paleta\ credit\ benefit\ program|enjoy\ paleta\ credit\ benefits\ program|get\ paleta\ credit\ benefit|get\ paleta\ credit\ benefits|get\ paleta\ credit\ benefit\ program|get\ paleta\ credit\ benefits\ program|receive\ paleta\ credit\ benefit|receive\ paleta\ credit\ benefits|receive\ paleta\ credit\ benefit\ program|receive\ paleta\ credit\ benefits\ program|offering\ paleta\ credit\ benefit|offering\ paleta\ credit\ benefits|offering\ paleta\ credit\ benefit\ program|offering\ paleta\ credit\ benefits\ program|providing\ paleta\ credit\ benefit|providing\ paleta\ credit\ benefits|providing\ paleta\ credit\ benefit\ program|providing\ paleta\ credit\ benefits\ program|featuring\ paleta\ credit\ benefit|featuring\ paleta\ credit\ benefits|featuring\ paleta\ credit\ benefit\ program|featuring\ paleta\ credit\ benefits\ program|paleta\ credit\ benefit\ \&\ rewards|paleta\ credit\ benefits\ \&\ rewards|paleta\ credit\ benefit\ \+\ rewards|paleta\ credit\ benefits\ \+\ rewards|paleta\ credit\ benefit\ \&\ savings|paleta\ credit\ benefits\ \&\ savings|paleta\ credit\ benefit\ \+\ savings|paleta\ credit\ benefits\ \+\ savings|paleta\ credit\ benefit\ \&\ discounts|paleta\ credit\ benefits\ \&\ discounts|paleta\ credit\ benefit\ \+\ discounts|paleta\ credit\ benefits\ \+\ discounts|‹paleta\ credit\ benefit›|‹paleta\ credit\ benefits›|„paleta\ credit\ benefit“|„paleta\ credit\ benefits“|〈paleta\ credit\ benefit〉|〈paleta\ credit\ benefits〉|​paleta\ credit\ benefit|​paleta\ credit\ benefits|paleta\ credit\ benefit​|paleta\ credit\ benefits​|⁠paleta\ credit\ benefit|⁠paleta\ credit\ benefits|paleta\ credit\ benefit⁠|paleta\ credit\ benefits⁠|﻿paleta\ credit\ benefit|﻿paleta\ credit\ benefits|paleta\ credit\ benefit﻿|paleta\ credit\ benefits﻿|great\ paleta\ credit\ benefit|great\ paleta\ credit\ benefits|great\ paleta\ credit\ benefit\ program|discounted\ paleta\ credit\ benefit|discounted\ paleta\ credit\ benefits|discounted\ paleta\ credit\ benefit\ program|employer\-paid\ paleta\ credit\ benefit|employer\-paid\ paleta\ credit\ benefits|employer\-paid\ paleta\ credit\ benefit\ program|company\-paid\ paleta\ credit\ benefit|company\-paid\ paleta\ credit\ benefits|company\-paid\ paleta\ credit\ benefit\ program|exclusive\ paleta\ credit\ benefit|exclusive\ paleta\ credit\ benefits|exclusive\ paleta\ credit\ benefit\ program|premium\ paleta\ credit\ benefit|premium\ paleta\ credit\ benefits|premium\ paleta\ credit\ benefit\ program|paleta\ credit\ benefit\ after\ probation|paleta\ credit\ benefits\ after\ probation|paleta\ credit\ benefit\ for\ part\-time\ employees|paleta\ credit\ benefits\ for\ part\-time\ employees|paleta\ credit\ benefit\ for\ full\-time\ employees|paleta\ credit\ benefits\ for\ full\-time\ employees|paleta\ credit\ benefit\?\?|paleta\ credit\ benefits\?\?|paleta\ credit\ benefits!\?|paleta\ credit\ benefit\ for\ customers|paleta\ credit\ benefits\ for\ customers|paleta\ credit\ benefit\ for\ clients|paleta\ credit\ benefits\ for\ clients|paleta\ credit\ benefits\ for\ members|paleta\ credit\ benefit\ for\ subscribers|paleta\ credit\ benefits\ for\ subscribers|paleta\ credit\ benefit\ for\ patrons|paleta\ credit\ benefits\ for\ patrons|paleta\ credit\ benefit\ for\ shoppers|paleta\ credit\ benefits\ for\ shoppers|paleta\ credit\ benefit\ for\ buyers|paleta\ credit\ benefits\ for\ buyers|paleta\ credit\ benefit\ for\ users|paleta\ credit\ benefits\ for\ users|paleta\ credit\ benefit\ studio|paleta\ credit\ benefits\ studio|paleta\ credit\ benefit\ gymnasium|paleta\ credit\ benefits\ gymnasium|paleta\ credit\ benefit\ courtyard|paleta\ credit\ benefits\ courtyard|paleta\ credit\ benefit\ garden|paleta\ credit\ benefits\ garden|paleta\ credit\ benefit\ rooftop|paleta\ credit\ benefits\ rooftop|paleta\ credit\ benefit\ clubhouse|paleta\ credit\ benefits\ clubhouse|paleta\ credit\ benefit\ lodge|paleta\ credit\ benefits\ lodge|paleta\ credit\ benefit\ resort|paleta\ credit\ benefits\ resort|paleta\ credit\ benefit\ \$5000|paleta\ credit\ benefits\ \$5000|paleta\ credit\ benefit\ worth\ \$5000|paleta\ credit\ benefits\ worth\ \$5000|paleta\ credit\ benefit\ up\ to\ \$5000|paleta\ credit\ benefits\ up\ to\ \$5000|paleta\ credit\ benefit\ \$925|paleta\ credit\ benefits\ \$925|paleta\ credit\ benefit\ \$975|paleta\ credit\ benefits\ \$975|paleta\ credit\ benefit\ per\ annum|paleta\ credit\ benefits\ per\ annum|paleta\ credit\ benefit\ each\ trimester|paleta\ credit\ benefits\ each\ trimester|paleta\ credit\ benefit\ per\ trimester|paleta\ credit\ benefits\ per\ trimester|paleta\ credit\ benefit\ every\ academic\ year|paleta\ credit\ benefits\ every\ academic\ year|paleta\ credit\ benefit\ each\ academic\ year|paleta\ credit\ benefits\ each\ academic\ year|claim\ paleta\ credit\ benefit|claim\ paleta\ credit\ benefits|redeem\ paleta\ credit\ benefit|redeem\ paleta\ credit\ benefits|unlock\ paleta\ credit\ benefit|unlock\ paleta\ credit\ benefits|access\ paleta\ credit\ benefit|access\ paleta\ credit\ benefits|explore\ paleta\ credit\ benefit|explore\ paleta\ credit\ benefits|discover\ paleta\ credit\ benefit|discover\ paleta\ credit\ benefits|paleta\ credit\ benefit\ \&\ bonuses|paleta\ credit\ benefits\ \&\ bonuses|paleta\ credit\ benefit\ \+\ bonuses|paleta\ credit\ benefits\ \+\ bonuses|paleta\ credit\ benefit\ \&\ offers|paleta\ credit\ benefits\ \&\ offers|paleta\ credit\ benefit\ \+\ offers|paleta\ credit\ benefits\ \+\ offers|paleta\ credit\ benefit\ \&\ deals|paleta\ credit\ benefits\ \&\ deals|paleta\ credit\ benefit\ \+\ deals|paleta\ credit\ benefits\ \+\ deals|《paleta\ credit\ benefit》|《paleta\ credit\ benefits》|「paleta\ credit\ benefit」|「paleta\ credit\ benefits」|【paleta\ credit\ benefit】|【paleta\ credit\ benefits】|paleta\ credit\ benefit%|paleta\ credit\ benefits%|amazing\ paleta\ credit\ benefit|amazing\ paleta\ credit\ benefits|amazing\ paleta\ credit\ benefit\ program|wonderful\ paleta\ credit\ benefit|wonderful\ paleta\ credit\ benefits|wonderful\ paleta\ credit\ benefit\ program|outstanding\ paleta\ credit\ benefit|outstanding\ paleta\ credit\ benefits|outstanding\ paleta\ credit\ benefit\ program|exceptional\ paleta\ credit\ benefit|exceptional\ paleta\ credit\ benefits|exceptional\ paleta\ credit\ benefit\ program|special\ paleta\ credit\ benefit|special\ paleta\ credit\ benefits|special\ paleta\ credit\ benefit\ program|unique\ paleta\ credit\ benefit|unique\ paleta\ credit\ benefits|unique\ paleta\ credit\ benefit\ program|\$200\ paleta\ credit\ benefit|\$200\ paleta\ credit\ benefits|\$500\ paleta\ credit\ benefit|\$500\ paleta\ credit\ benefits|paleta\ credit\ benefit\ up\ to\ \$500|paleta\ credit\ benefits\ up\ to\ \$500|paleta\ credit\ benefit\ on\ fridays|paleta\ credit\ benefits\ on\ fridays|paleta\ credit\ benefit\ on\ weekends|paleta\ credit\ benefits\ on\ weekends|paleta\ credit\ benefit\ every\ friday|paleta\ credit\ benefit\ each\ friday|paleta\ credit\ benefit\ for\ athletes|paleta\ credit\ benefits\ for\ athletes|paleta\ credit\ benefit\ for\ players|paleta\ credit\ benefits\ for\ players|paleta\ credit\ benefit\ for\ coaches|paleta\ credit\ benefits\ for\ coaches|paleta\ credit\ benefit\ for\ referees|paleta\ credit\ benefits\ for\ referees|paleta\ credit\ benefit\ for\ spectators|paleta\ credit\ benefits\ for\ spectators|paleta\ credit\ benefit\ for\ fans|paleta\ credit\ benefits\ for\ fans|paleta\ credit\ benefit\ for\ supporters|paleta\ credit\ benefits\ for\ supporters|paleta\ credit\ benefit\ field|paleta\ credit\ benefits\ field|paleta\ credit\ benefit\ court|paleta\ credit\ benefits\ court|paleta\ credit\ benefit\ pitch|paleta\ credit\ benefits\ pitch|paleta\ credit\ benefit\ rink|paleta\ credit\ benefits\ rink|paleta\ credit\ benefit\ pool|paleta\ credit\ benefits\ pool|paleta\ credit\ benefit\ track|paleta\ credit\ benefits\ track|paleta\ credit\ benefit\ trail|paleta\ credit\ benefits\ trail|paleta\ credit\ benefit\ beach|paleta\ credit\ benefits\ beach|paleta\ credit\ benefit\ \$5500|paleta\ credit\ benefits\ \$5500|paleta\ credit\ benefit\ worth\ \$5500|paleta\ credit\ benefits\ worth\ \$5500|paleta\ credit\ benefit\ up\ to\ \$5500|paleta\ credit\ benefits\ up\ to\ \$5500|paleta\ credit\ benefit\ \$1025|paleta\ credit\ benefits\ \$1025|paleta\ credit\ benefit\ \$1075|paleta\ credit\ benefits\ \$1075|paleta\ credit\ benefit\ each\ season|paleta\ credit\ benefits\ each\ season|paleta\ credit\ benefit\ per\ season|paleta\ credit\ benefits\ per\ season|paleta\ credit\ benefit\ every\ term|paleta\ credit\ benefits\ every\ term|paleta\ credit\ benefit\ each\ term|paleta\ credit\ benefits\ each\ term|paleta\ credit\ benefit\ per\ term|paleta\ credit\ benefits\ per\ term|join\ paleta\ credit\ benefit|join\ paleta\ credit\ benefits|try\ paleta\ credit\ benefit|try\ paleta\ credit\ benefits|book\ paleta\ credit\ benefit|book\ paleta\ credit\ benefits|reserve\ paleta\ credit\ benefit|reserve\ paleta\ credit\ benefits|schedule\ paleta\ credit\ benefit|schedule\ paleta\ credit\ benefits|attend\ paleta\ credit\ benefit|attend\ paleta\ credit\ benefits|paleta\ credit\ benefit\ \&\ prizes|paleta\ credit\ benefits\ \&\ prizes|paleta\ credit\ benefit\ \+\ prizes|paleta\ credit\ benefits\ \+\ prizes|paleta\ credit\ benefit\ \&\ gifts|paleta\ credit\ benefits\ \&\ gifts|paleta\ credit\ benefit\ \+\ gifts|paleta\ credit\ benefits\ \+\ gifts|paleta\ credit\ benefit\ \&\ treats|paleta\ credit\ benefits\ \&\ treats|paleta\ credit\ benefit\ \+\ treats|paleta\ credit\ benefits\ \+\ treats|〔paleta\ credit\ benefit〕|〔paleta\ credit\ benefits〕|『paleta\ credit\ benefit』|『paleta\ credit\ benefits』|paleta\ credit\ benefit_|paleta\ credit\ benefits_|paleta\ credit\ benefit>|paleta\ credit\ benefits>|our\ weekly\ paleta\ credit\ benefit|our\ weekly\ paleta\ credit\ benefits|our\ monthly\ paleta\ credit\ benefit|our\ monthly\ paleta\ credit\ benefits|paleta\ credit\ benefits\ of\ \$75|weekly\ paleta\ credit\ benefits\ package|paleta\ credit\ benefit\ for\ casual\ staff|paleta\ credit\ benefits\ for\ casual\ staff|paleta\ credit\ benefit\ for\ agency\ staff|paleta\ credit\ benefits\ for\ agency\ staff|paleta\ credit\ benefit\ for\ associates|paleta\ credit\ benefits\ for\ associates|paleta\ credit\ benefit\ for\ consultants|paleta\ credit\ benefits\ for\ consultants|paleta\ credit\ benefit\ for\ bar\ staff|paleta\ credit\ benefits\ for\ bar\ staff|paleta\ credit\ benefit\ for\ leadership|paleta\ credit\ benefits\ for\ leadership|paleta\ credit\ benefit\ for\ supervisors|paleta\ credit\ benefits\ for\ supervisors|paleta\ credit\ benefit\ of\ 200\ dollars|paleta\ credit\ benefits\ of\ 200\ dollars|paleta\ credit\ benefit\ for\ employees\ only|paleta\ credit\ benefits\ for\ employees\ only|paleta\ credit\ benefit\ up\ to\ \$50|paleta\ credit\ benefits\ up\ to\ \$50|paleta\ credit\ benefit\ \$50|paleta\ credit\ benefits\ \$50|paleta\ credit\ benefit\ \-\ free|paleta\ credit\ benefits\ \-\ free|paleta\ credit\ benefit\ starting\ now|paleta\ credit\ benefits\ starting\ now|unlimited\ paleta\ credit\ benefit|unlimited\ paleta\ credit\ benefits|unlimited\ paleta\ credit\ benefit\ program|full\ paleta\ credit\ benefit|full\ paleta\ credit\ benefits|full\ paleta\ credit\ benefit\ program|comprehensive\ paleta\ credit\ benefit|comprehensive\ paleta\ credit\ benefits|comprehensive\ paleta\ credit\ benefit\ program|onsite\ paleta\ credit\ benefit|onsite\ paleta\ credit\ benefits|onsite\ paleta\ credit\ benefit\ program|on\-site\ paleta\ credit\ benefit|on\-site\ paleta\ credit\ benefits|on\-site\ paleta\ credit\ benefit\ program|paleta\ credit\ benefit\ programme|paleta\ credit\ benefits\ programme|paleta\ credit\ benefit\ programmes|paleta\ credit\ benefit\ \(annual\)|paleta\ credit\ benefits\ \(annual\)|paleta\ credit\ benefit\ covered|paleta\ credit\ benefits\ covered|paleta\ credit\ benefit\ upon\ joining|paleta\ credit\ benefits\ upon\ joining|paleta\ credit\ benefit\ on\ joining|paleta\ credit\ benefit\ when\ you\ join|paleta\ credit\ benefit\ program:|paleta\ credit\ benefit\ program\?|paleta\ credit\ benefits\ program:|\*\*paleta\ credit\ benefit\ program\*\*|\*paleta\ credit\ benefit\ program\*|paleta\ credit\ benefit\ deals|paleta\ credit\ benefit\ offers|paleta\ credit\ benefits\ deals|paleta\ credit\ benefits\ offers|paleta\ credit\ benefit\ included\?|paleta\ credit\ benefits\ included\?|paleta\ credit\ benefit\ guaranteed|paleta\ credit\ benefits\ guaranteed|paleta\ credit\ benefit\ on\ us|paleta\ credit\ benefits\ on\ us|paleta\ credit\ benefit\ too|paleta\ credit\ benefits\ too|paleta\ credit\ benefit\ in\ pay|paleta\ credit\ benefits\ in\ pay|paleta\ credit\ benefit\ \(level\ 2\)|paleta\ credit\ benefits\ \(level\ 2\)|paleta\ credit\ benefit\ level\ 2|paleta\ credit\ benefits\ level\ 2|paleta\ credit\ benefit\ \(level\ 3\)|paleta\ credit\ benefit\ level\ 3|paleta\ credit\ benefit\ \(optional\)|paleta\ credit\ benefits\ \(optional\)|paleta\ credit\ benefit\ \(voluntary\)|paleta\ credit\ benefits\ \(voluntary\)|paleta\ credit\ benefit\ \(elective\)|paleta\ credit\ benefits\ \(elective\)|paleta\ credit\ benefit\ \(extra\)|paleta\ credit\ benefits\ \(extra\)|paleta\ credit\ benefit\ \(bonus\)|paleta\ credit\ benefits\ \(bonus\)|paleta\ credit\ benefit\ \(additional\)|paleta\ credit\ benefits\ \(additional\)|paleta\ credit\ benefit\ \(available\)|paleta\ credit\ benefits\ \(available\)|paleta\ credit\ benefit\ \(offered\)|paleta\ credit\ benefits\ \(offered\)|paleta\ credit\ benefit\ \(provided\)|paleta\ credit\ benefits\ \(provided\)|paleta\ credit\ benefit\ \(complimentary\)|paleta\ credit\ benefits\ \(complimentary\)|paleta\ credit\ benefit\ \(free\ of\ charge\)|paleta\ credit\ benefits\ \(free\ of\ charge\)|paleta\ credit\ benefit\ \(at\ no\ cost\)|paleta\ credit\ benefits\ \(at\ no\ cost\)|paleta\ credit\ benefit\ \(where\ applicable\)|paleta\ credit\ benefits\ \(where\ applicable\)|paleta\ credit\ benefit\ \(subject\ to\ availability\)|paleta\ credit\ benefits\ \(subject\ to\ availability\)|paleta\ credit\ benefit\ \(terms\ apply\)|paleta\ credit\ benefits\ \(terms\ apply\)|paleta\ credit\ benefit\ optional|paleta\ credit\ benefits\ optional|optional\ paleta\ credit\ benefit|optional\ paleta\ credit\ benefits|paleta\ credit\ optional\ benefit|paleta\ credit\ optional\ benefits|paleta\ credit\ benefit\ as\ an\ extra|paleta\ credit\ benefits\ as\ an\ extra|paleta\ credit\ benefit\ as\ a\ bonus|paleta\ credit\ benefits\ as\ a\ bonus|paleta\ credit\ benefit\ where\ applicable|paleta\ credit\ benefits\ where\ applicable|paleta\ credit\ benefit\ subject\ to\ availability|paleta\ credit\ benefits\ subject\ to\ availability|paleta\ credit\ benefit\ terms\ apply|paleta\ credit\ benefits\ terms\ apply|paleta\ credit\ benefit\ at\ no\ extra\ cost|paleta\ credit\ benefits\ at\ no\ extra\ cost|paleta\ credit\ benefit\ free\ of\ charge|paleta\ credit\ benefits\ free\ of\ charge|paleta\ credit\ benefit\ at\ no\ charge|paleta\ credit\ benefits\ at\ no\ charge|paleta\ credit\ benefit\ as\ part\ of\ compensation|paleta\ credit\ benefits\ as\ part\ of\ compensation|paleta\ credit\ benefit\ available\ now|paleta\ credit\ benefits\ available\ now|paleta\ credit\ benefit\ to\ employees|paleta\ credit\ benefits\ to\ employees|paleta\ credit\ benefit\ offering|paleta\ credit\ benefits\ offering|paleta\ credit\ benefit\ as\ well|paleta\ credit\ benefits\ as\ well|paleta\ credit\ benefit\ daily|paleta\ credit\ benefits\ daily|paleta\ credit\ benefit\ at\ work|paleta\ credit\ benefits\ at\ work|paleta\ credit\ benefit\ on\ site|paleta\ credit\ benefits\ on\ site|paleta\ credit\ benefit\ program\ at\ work|paleta\ credit\ benefit\ program\ on\ site|paleta\ credit\ benefit—included|paleta\ credit\ benefits—included|paleta\ credit\ benefit\ \&\ program|paleta\ credit\ benefits\ \&\ program|paleta\ credit\ benefit\ \(no\ cost\)|paleta\ credit\ benefits\ \(no\ cost\)|paleta\ credit\ benefit\ for\ the\ season|paleta\ credit\ benefits\ for\ the\ season|paleta\ credit\ benefit\ annual|paleta\ credit\ benefits\ annual|eligible\ for\ paleta\ credit\ benefit|eligible\ for\ paleta\ credit\ benefits|paleta\ credit\ benefit\ eligible|paleta\ credit\ benefits\ eligible|free\ paleta\ credit\ benefit\ \(optional\)|free\ paleta\ credit\ benefits\ \(optional\)|paleta\ credit\ benefit\ \(perk\)|paleta\ credit\ benefits\ \(perk\)|paleta\ credit\ benefit\ \(yearly\)|paleta\ credit\ benefits\ \(yearly\)|paleta\ credit\ benefit\ \(seasonal\)|paleta\ credit\ benefits\ \(seasonal\)|paleta\ credit\ benefit\ \(unlimited\)|paleta\ credit\ benefits\ \(unlimited\)|paleta\ credit\ benefit\ \(for\ all\)|paleta\ credit\ benefits\ \(for\ all\)|paleta\ credit\ benefit\ \(season\)|paleta\ credit\ benefits\ \(season\)|paleta\ credit\ benefit\ for\ cousin|paleta\ credit\ benefits\ for\ cousin|paleta\ credit\ benefit\ for\ son|paleta\ credit\ benefits\ for\ son|paleta\ credit\ benefit\ for\ daughter|paleta\ credit\ benefits\ for\ daughter|paleta\ credit\ benefit\ for\ brother|paleta\ credit\ benefits\ for\ brother|paleta\ credit\ benefit\ for\ sister|paleta\ credit\ benefits\ for\ sister|paleta\ credit\ benefit\ for\ husband|paleta\ credit\ benefits\ for\ husband|paleta\ credit\ benefit\ for\ wife|paleta\ credit\ benefits\ for\ wife|paleta\ credit\ benefit\ for\ niece|paleta\ credit\ benefits\ for\ niece|paleta\ credit\ benefit\ for\ nephew|paleta\ credit\ benefits\ for\ nephew|paleta\ credit\ benefit\ for\ uncle|paleta\ credit\ benefits\ for\ uncle|paleta\ credit\ benefit\ for\ aunt|paleta\ credit\ benefits\ for\ aunt|paleta\ credit\ benefit\ for\ grandchild|paleta\ credit\ benefits\ for\ grandchild|paleta\ credit\ benefit\ for\ sibling|paleta\ credit\ benefits\ for\ sibling|paleta\ credit\ benefit\ for\ parent|paleta\ credit\ benefits\ for\ parent|paleta\ credit\ benefit\ for\ mother|paleta\ credit\ benefits\ for\ mother|paleta\ credit\ benefit\ for\ father|paleta\ credit\ benefits\ for\ father|paleta\ credit\ benefit\ for\ child|paleta\ credit\ benefits\ for\ child|paleta\ credit\ benefit\ for\ spouse|paleta\ credit\ benefits\ for\ spouse|paleta\ credit\ benefit\ for\ partner|paleta\ credit\ benefits\ for\ partner|paleta\ credit\ benefit\ for\ dependent|paleta\ credit\ benefits\ for\ dependent|paleta\ credit\ benefit\ for\ retiree|paleta\ credit\ benefits\ for\ retiree|paleta\ credit\ benefit\ for\ veteran|paleta\ credit\ benefits\ for\ veteran|paleta\ credit\ benefit\ for\ senior|paleta\ credit\ benefits\ for\ senior|paleta\ credit\ benefit\ for\ grandparent|paleta\ credit\ benefits\ for\ grandparent|paleta\ credit\ benefit\ for\ toddler|paleta\ credit\ benefits\ for\ toddler|paleta\ credit\ benefit\ for\ infant|paleta\ credit\ benefits\ for\ infant|paleta\ credit\ benefit\ for\ baby|paleta\ credit\ benefits\ for\ baby|paleta\ credit\ benefit\ for\ teen|paleta\ credit\ benefits\ for\ teen|paleta\ credit\ benefit\ for\ teenager|paleta\ credit\ benefits\ for\ teenager|paleta\ credit\ benefit\ for\ adult|paleta\ credit\ benefits\ for\ adult|paleta\ credit\ benefit\ for\ woman|paleta\ credit\ benefits\ for\ woman|paleta\ credit\ benefit\ for\ man|paleta\ credit\ benefits\ for\ man|paleta\ credit\ benefit\ for\ girl|paleta\ credit\ benefits\ for\ girl|paleta\ credit\ benefit\ for\ boy|paleta\ credit\ benefits\ for\ boy|paleta\ credit\ benefit\ for\ your\ family|paleta\ credit\ benefits\ for\ your\ family|paleta\ credit\ benefit\ for\ family|paleta\ credit\ benefits\ for\ family|paleta\ credit\ benefit\ for\ your\ friends|paleta\ credit\ benefits\ for\ your\ friends|paleta\ credit\ benefit\ program\ included|paleta\ credit\ benefits\ program\ included|paleta\ credit\ benefit\ package\ included|paleta\ credit\ benefits\ package\ included|paleta\ credit\ benefit\ plan\ included|paleta\ credit\ benefits\ plan\ included|paleta\ credit\ benefit\ for\ coworkers|paleta\ credit\ benefits\ for\ coworkers|paleta\ credit\ benefit\ for\ co\-workers|paleta\ credit\ benefits\ for\ co\-workers|paleta\ credit\ benefit\ for\ coworker|paleta\ credit\ benefits\ for\ coworker|paleta\ credit\ benefit\ tomorrow|paleta\ credit\ benefits\ tomorrow|paleta\ credit\ benefit\ forever|paleta\ credit\ benefits\ forever|paleta\ credit\ benefit\ plus|paleta\ credit\ benefits\ plus|paleta\ credit\ benefit\ tonight|paleta\ credit\ benefits\ tonight|paleta\ credit\ benefit\ always|paleta\ credit\ benefits\ always|paleta\ credit\ benefit\ gym|paleta\ credit\ benefits\ gym|paleta\ credit\ benefit\ \(gym\)|paleta\ credit\ benefits\ \(gym\)|paleta\ credit\ benefit\ for\ friend|paleta\ credit\ benefits\ for\ friend|paleta\ credit\ benefit\ for\ friends|paleta\ credit\ benefits\ for\ friends|paleta\ credit\ benefit\ for\ grandma|paleta\ credit\ benefits\ for\ grandma|paleta\ credit\ benefit\ for\ grandpa|paleta\ credit\ benefits\ for\ grandpa|paleta\ credit\ benefit\ for\ roommate|paleta\ credit\ benefits\ for\ roommate|paleta\ credit\ benefit\ for\ boyfriend|paleta\ credit\ benefits\ for\ boyfriend|paleta\ credit\ benefit\ for\ girlfriend|paleta\ credit\ benefits\ for\ girlfriend|paleta\ credit\ benefit\ of\ \$650|paleta\ credit\ benefits\ of\ \$650|paleta\ credit\ benefit\ worth\ \$650|paleta\ credit\ benefits\ worth\ \$650|paleta\ credit\ benefit\ up\ to\ \$650|paleta\ credit\ benefits\ up\ to\ \$650|paleta\ credit\ benefit\ \$650|paleta\ credit\ benefits\ \$650|paleta\ credit\ benefit\ of\ \$750|paleta\ credit\ benefits\ of\ \$750|paleta\ credit\ benefit\ worth\ \$750|paleta\ credit\ benefits\ worth\ \$750|paleta\ credit\ benefit\ up\ to\ \$750|paleta\ credit\ benefits\ up\ to\ \$750|paleta\ credit\ benefit\ \$750|paleta\ credit\ benefits\ \$750|paleta\ credit\ benefit\ of\ \$850|paleta\ credit\ benefits\ of\ \$850|paleta\ credit\ benefit\ worth\ \$850|paleta\ credit\ benefits\ worth\ \$850|paleta\ credit\ benefit\ up\ to\ \$850|paleta\ credit\ benefits\ up\ to\ \$850|paleta\ credit\ benefit\ \$850|paleta\ credit\ benefits\ \$850|paleta\ credit\ benefit\ \(pool\)|paleta\ credit\ benefits\ \(pool\)|paleta\ credit\ benefit\ \(court\)|paleta\ credit\ benefits\ \(court\)|paleta\ credit\ benefit\ \(field\)|paleta\ credit\ benefits\ \(field\)|paleta\ credit\ benefit\ \(track\)|paleta\ credit\ benefits\ \(track\)|paleta\ credit\ benefit\ \(rink\)|paleta\ credit\ benefits\ \(rink\)|paleta\ credit\ benefit\ \(studio\)|paleta\ credit\ benefits\ \(studio\)|paleta\ credit\ benefit"|paleta\ credit\ benefits"|paleta\ credit\ benefit'|paleta\ credit\ benefits'|paleta\ credit\ benefit\]|paleta\ credit\ benefits\]|paleta\ credit\ benefit\}|paleta\ credit\ benefits\}|paleta\ credit\ benefit”|paleta\ credit\ benefits”|paleta\ credit\ benefit’|paleta\ credit\ benefits’|paleta\ credit\ benefit»|paleta\ credit\ benefits»|employer\ paleta\ credit\ benefit|employer\ paleta\ credit\ benefits|paleta\ credit\ benefit\ paid|paleta\ credit\ benefits\ paid|paleta\ credit\ benefit\ quarterly|paleta\ credit\ benefits\ quarterly|paleta\ credit\ benefit\ 2x\ a\ month|paleta\ credit\ benefits\ 2x\ a\ month|paleta\ credit\ benefit\ 2x\ per\ month|paleta\ credit\ benefits\ 2x\ per\ month|paleta\ credit\ benefit\ 2x\ monthly|paleta\ credit\ benefits\ 2x\ monthly|\-\ paleta\ credit\ benefit|\-\ paleta\ credit\ benefits|•\ paleta\ credit\ benefit|•\ paleta\ credit\ benefits|·\ paleta\ credit\ benefit|·\ paleta\ credit\ benefits|paleta\ credit\ benefit\ —|paleta\ credit\ benefits\ —|paleta\ credit\ benefit\ •|paleta\ credit\ benefits\ •|paleta\ credit\ benefit\ \(sauna\)|paleta\ credit\ benefits\ \(sauna\)|paleta\ credit\ benefit\ \(spa\)|paleta\ credit\ benefits\ \(spa\)|paleta\ credit\ benefit\ sauna|paleta\ credit\ benefits\ sauna|paleta\ credit\ benefit\ spa|paleta\ credit\ benefits\ spa|paleta\ credit\ benefit\ for\ pets|paleta\ credit\ benefits\ for\ pets|paleta\ credit\ benefit\ for\ pet|paleta\ credit\ benefits\ for\ pet|paleta\ credit\ benefit\ plus\ perks|paleta\ credit\ benefits\ plus\ perks|paleta\ credit\ benefit\ plus\ benefits|paleta\ credit\ benefits\ plus\ benefits|paleta\ credit\ benefit\ plus\ extras|paleta\ credit\ benefits\ plus\ extras|paleta\ credit\ benefit\ plus\ rewards|paleta\ credit\ benefits\ plus\ rewards|paleta\ credit\ benefit\ plus\ bonuses|paleta\ credit\ benefits\ plus\ bonuses|paleta\ credit\ benefit\ of\ \$450|paleta\ credit\ benefits\ of\ \$450|paleta\ credit\ benefit\ worth\ \$450|paleta\ credit\ benefits\ worth\ \$450|paleta\ credit\ benefit\ up\ to\ \$450|paleta\ credit\ benefits\ up\ to\ \$450|paleta\ credit\ benefit\ \$450|paleta\ credit\ benefits\ \$450|paleta\ credit\ benefit\ of\ \$550|paleta\ credit\ benefits\ of\ \$550|paleta\ credit\ benefit\ worth\ \$550|paleta\ credit\ benefits\ worth\ \$550|paleta\ credit\ benefit\ up\ to\ \$550|paleta\ credit\ benefits\ up\ to\ \$550|paleta\ credit\ benefit\ \$550|paleta\ credit\ benefits\ \$550)[.!)]?$/.test(x));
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
