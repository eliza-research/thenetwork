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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:reggae\ pass\ benefit|reggae\ pass\ benefit\ program|reggae\ pass\ provided\ benefit|reggae\ pass\ allowance\ benefit|reggae\ pass\ stipend\ benefit|reggae\ pass\ coverage\ benefit|reggae\ pass\ perk\ benefit\ program|reggae\ pass\ access\ benefit\ program|reggae\ pass\ benefit\ provided|employee\ reggae\ pass\ benefit|reggae\ pass\ benefit\ program\ provided|reggae\ pass\ benefits|reggae\ pass\ benefit\ included|reggae\ pass\ benefit\ package|includes\ reggae\ pass\ benefit|free\ reggae\ pass\ benefit|reggae\ pass\ benefit\-program|reggae\-pass\ benefit\-program|reggae\ pass\ benefit\ plan|reggae\ pass\ benefit\ offered|reggae\ pass\ benefits\ program|reggae\ pass\-benefit|reggae\-pass\ benefit|reggae\-pass\-benefit|reggae\ pass\-benefit\ program|reggae\ pass\ benefits\ package|employee\ reggae\ pass\ benefits|reggae\ pass\ benefits\ included|reggae\-pass\ benefits|reggae\ pass\ benefits\ plan|reggae\ pass\ benefits\ offered|includes\ reggae\ pass\ benefits|free\ reggae\ pass\ benefits|a\ reggae\ pass\ benefit|the\ reggae\ pass\ benefit|\(reggae\ pass\ benefit\)|reggae\ pass\ benefit\?|reggae\ pass\ benefit:|reggae\ pass\ benefits\ program\ provided|reggae–pass\ benefit|a\ reggae\ pass\ benefits|the\ reggae\ pass\ benefits|free\ reggae\ pass\ benefits\ program|includes\ reggae\ pass\ benefit\ program|free\ reggae\ pass\ benefit\ program|reggae\ pass\ benefit\ available|reggae\ pass\ benefits\ available|employee\ reggae\ pass\ benefits\ program|our\ reggae\ pass\ benefit|with\ reggae\ pass\ benefit|reggae\ pass–benefit|reggae\ pass\ benefit\ for\ employees|reggae\ pass\ benefits\ for\ employees|reggae\ pass\ benefit\ for\ all\ employees|reggae\ pass\ benefits\ for\ all\ employees|reggae\ pass\ benefit\ for\ staff|reggae\ pass\ benefits\ for\ staff|reggae\ pass\ benefit\ for\ all\ staff|reggae\ pass\ benefits\ for\ all\ staff|reggae—pass\ benefit|reggae\ pass—benefit|reggae—pass\ benefits|reggae\ pass—benefits|reggae–pass\ benefits|reggae\ pass–benefits|reggae\ pass\-benefits|reggae\-pass\-benefits|reggae\ pass\-benefits\ program|reggae\-pass\ benefits\ program|reggae\-pass\ benefit\ program|reggae\-pass\ benefit\ plan|reggae\-pass\ benefits\ plan|reggae\ pass\ benefit\ programs|reggae\ pass\ benefits\ programs|reggae\ pass\ benefits\-program|reggae–pass\ benefit\ program|reggae—pass\ benefit\ program|a\ reggae\ pass\ benefit\ program|the\ reggae\ pass\ benefit\ program|a\ reggae\ pass\ benefits\ program|reggae–pass–benefit|reggae–pass–benefits|reggae—pass—benefit|reggae\ pass\ benefit\ for\ team|reggae\ pass\ benefits\ for\ team|reggae\ pass\ benefit\ for\ the\ team|reggae\ pass\ benefits\ for\ the\ team|including\ reggae\ pass\ benefit|including\ reggae\ pass\ benefits|includes\ a\ reggae\ pass\ benefit|includes\ the\ reggae\ pass\ benefit|including\ a\ reggae\ pass\ benefit|including\ the\ reggae\ pass\ benefit|your\ reggae\ pass\ benefit|reggae\ pass\ benefit\ packages|reggae\ pass\ benefit\ plans|reggae\ pass\ benefits\ packages|reggae\ pass\ benefits\ plans|reggae\ pass\ benefit\ for\ everyone|reggae\ pass\ benefits\ for\ everyone|reggae\ pass\ benefit\ for\ members|reggae\ pass\ benefit\ for\ workers|reggae—pass—benefits|reggae\ pass\ benefit\ for\ team\ members|reggae\ pass\ benefits\ for\ team\ members|reggae\ pass\ benefit\ for\ the\ team\ members|reggae\ pass\ benefit\ for\ all\ team\ members|reggae\ pass\ benefit\ for\ colleagues|reggae\ pass\ benefits\ for\ colleagues|reggae\ pass\ benefit\ for\ teammates|reggae\ pass\ benefits\ for\ teammates|reggae\ pass\ benefits\ for\ workers|reggae\ pass\ benefit\ for\ all\ workers|reggae\ pass\ benefit\ for\ personnel|reggae\ pass\ benefits\ for\ personnel|reggae\ pass\ benefits\ for\ all\ workers|reggae\ pass\ benefit\ for\ all\ colleagues|reggae\ pass\ benefits\ for\ all\ colleagues|reggae\ pass\ benefit\ for\ all\ teammates|reggae\ pass\ benefits\ for\ all\ teammates|reggae\ pass\ benefit\ for\ all\ personnel|reggae\ pass\ benefits\ for\ all\ personnel|reggae\ pass\ benefits\ for\ all\ members|reggae\ pass\ benefit\ for\ all\ members|reggae\ pass\ benefit\ program\ for\ employees|reggae\ pass\ benefits\ program\ for\ employees|reggae\ pass\ benefit\ plan\ for\ staff|reggae\ pass\ benefits\ plan\ for\ staff|reggae\ pass\ benefit\ program\ for\ staff|reggae\ pass\ benefit\ plan\ for\ employees|reggae\ pass\ benefits\ program\ for\ staff|reggae\ pass\ benefits\ plan\ for\ employees|reggae\ pass\ benefit\ for\ our\ staff|reggae\ pass\ benefits\ for\ our\ staff|reggae\ pass\ benefit\ for\ our\ team|reggae\ pass\ benefits\ for\ our\ team|reggae\ pass\ benefit\ for\ our\ employees|employee\ reggae\ pass\ benefit\ program|employee\ reggae\ pass\ benefit\ plan|employees\ reggae\ pass\ benefit\ program|staff\ reggae\ pass\ benefit\ program|monthly\ reggae\ pass\ benefit|monthly\ reggae\ pass\ benefits|monthly\ reggae\ pass\ benefit\ program|monthly\ reggae\ pass\ benefits\ program|monthly\ reggae\ pass\ benefit\ plan|monthly\ reggae\ pass\ benefits\ plan|free\ reggae\ pass\ benefit\ plan|free\ reggae\ pass\ benefits\ plan|reggae\ pass\ benefit\ plan\ provided|reggae\ pass\ benefits\ plan\ provided|reggae\ pass\ benefit\ package\ provided|our\ reggae\ pass\ benefits|reggae\-pass\ benefit\ for\ staff|reggae\-pass\ benefits\ for\ staff|reggae\-pass\ benefit\ for\ employees|reggae\-pass\ benefit\ for\ team|reggae\-pass\ benefit\ for\ all\ employees|reggae\-pass\ benefit\ for\ all\ staff|reggae\ pass\ benefit\ for\ contractors|reggae\ pass\ benefits\ for\ contractors|reggae\ pass\ benefit\ scheme|reggae\ pass\ benefits\ scheme|a\ reggae\-pass\-benefit|a\ reggae\-pass\ benefit|a\ reggae\ pass\-benefit|the\ reggae\-pass\-benefit|the\ reggae\-pass\ benefits|the\ reggae\ pass\-benefits|the\ reggae\-pass\-benefits|reggae\-pass\ benefits\ programs|reggae\-pass\-benefits\ programs|reggae\ pass\-benefits\ programs|annual\ reggae\ pass\ benefit|annual\ reggae\ pass\ benefits|annual\ reggae\ pass\ benefit\ program|annual\ reggae\ pass\ benefit\ plan|reggae\ pass\ benefit\ for\ interns|reggae\ pass\ benefits\ for\ interns|reggae\ pass\ benefit\ program\ for\ interns|generous\ reggae\ pass\ benefit|generous\ reggae\ pass\ benefits|reggae\ pass\ benefit\ for\ you|reggae\ pass\ benefits\ for\ you|with\ a\ reggae\ pass\ benefit|with\ a\ reggae\ pass\ benefits|reggae\ pass\ benefit\ program\ for\ team|reggae\ pass\ benefits\ program\ for\ team|reggae\ pass\ benefit\ plan\ for\ team|reggae\ pass\ benefits\ plan\ for\ team|reggae\ pass\ benefit\ program\ for\ the\ team|reggae\ pass\ benefit\ plan\ for\ the\ team|reggae\ pass\ benefit\ program\ for\ our\ team|reggae\ pass\ benefit\ plan\ for\ our\ team|reggae\ pass\ benefit\ package\ for\ team|reggae\ pass\ benefits\ package\ for\ team|reggae\ pass\ benefit\ programs\ for\ team|reggae\ pass\ benefit\ plans\ for\ team|reggae\ pass\ benefit\ for\ new\ hires|reggae\ pass\ benefits\ for\ new\ hires|reggae\ pass\ benefit\ program\ for\ new\ hires|quarterly\ reggae\ pass\ benefit|quarterly\ reggae\ pass\ benefits|quarterly\ reggae\ pass\ benefit\ program|quarterly\ reggae\ pass\ benefit\ plan|reggae\ passs\ benefit|reggae\ passs\ benefits|reggae\ pass\ benefit\ monthly|reggae\ pass\ benefits\ monthly|wellness\ reggae\ pass\ benefit|reggae\ pass\ benefit\.\.\.|reggae\ pass\ benefit\ program\ for\ all\ employees|reggae\ pass\ benefit\ plan\ for\ all\ staff|reggae\ pass\ benefit\ package\ for\ employees|reggae\ pass\ benefit\ program\ for\ contractors|reggae\ pass\ benefit\ scheme\ for\ employees|reggae\ pass\ benefit\ available\ for\ employees|reggae\ pass\ benefit\ included\ for\ staff|reggae\ pass\ benefit\ stipend|reggae\ pass\ benefit\ of\ \$100|reggae\ pass\ benefits\ program\ for\ all\ employees|reggae\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ reggae\ pass\ benefit|free\ monthly\ reggae\ pass\ benefits|monthly\ free\ reggae\ pass\ benefit|free\ weekly\ reggae\ pass\ benefit|free\ annual\ reggae\ pass\ benefit|free\ quarterly\ reggae\ pass\ benefit|weekly\ reggae\ pass\ benefit|weekly\ reggae\ pass\ benefits|daily\ reggae\ pass\ benefit|daily\ reggae\ pass\ benefits|generous\ reggae\ pass\ benefit\ program|generous\ reggae\ pass\ benefits\ program|generous\ reggae\ pass\ benefit\ plan|generous\ reggae\ pass\ benefit\ package|monthly\ reggae\ pass\ benefit\ package|monthly\ reggae\ pass\ benefits\ package|annual\ reggae\ pass\ benefit\ package|quarterly\ reggae\ pass\ benefit\ package|weekly\ reggae\ pass\ benefit\ package|monthly\ reggae\ pass\ stipend\ benefit|reggae\ pass\ benefit\ entitlement|reggae\ pass\ benefits\ entitlement|reggae\ pass\ benefit\ offer|reggae\ pass\ benefits\ offer|reggae\ pass\ benefit\ perk|reggae\ pass\ benefits\ perk|reggae\ pass\ benefit\ available\ for\ staff|reggae\ pass\ benefit\ \(included\)|reggae\ pass\ benefits\ \(included\)|free\ reggae\ pass\ benefit\ for\ staff|free\ reggae\ pass\ benefits\ for\ staff|free\ reggae\ pass\ benefit\ for\ employees|free\ reggae\ pass\ benefits\ for\ employees|free\ reggae\ pass\ benefit\ for\ team|free\ reggae\ pass\ benefit\ for\ all\ staff|free\ reggae\ pass\ benefit\ for\ our\ staff|free\ reggae\ pass\ benefit\ for\ our\ team|our\ reggae\ pass\ benefit\ program|our\ reggae\ pass\ benefits\ program|our\ reggae\ pass\ benefit\ plan|our\ reggae\ pass\ benefits\ plan|our\ reggae\ pass\ benefit\ package|our\ reggae\ pass\ benefits\ package|your\ reggae\ pass\ benefit\ program|your\ reggae\ pass\ benefit\ plan|reggae\ pass\ benefit\ for\ remote\ staff|reggae\ pass\ benefits\ for\ remote\ staff|reggae\ pass\ benefit\ for\ remote\ employees|reggae\ pass\ benefits\ for\ remote\ employees|reggae\ pass\ benefit\ for\ remote\ team|reggae\ pass\ benefit\ for\ remote\ workers|reggae\ pass\ benefit\ for\ remote\ team\ members|remote\ reggae\ pass\ benefit|remote\ reggae\ pass\ benefits|remote\ reggae\ pass\ benefit\ program|reggae\ pass\ benefit\ for\ hybrid\ staff|reggae\ pass\ benefit\ for\ hybrid\ employees|hybrid\ reggae\ pass\ benefit|reggae\ pass\ benefit\ for\ on\-site\ staff|staff\ reggae\ pass\ benefit|staff\ reggae\ pass\ benefits|reggae\ pass\ benefit\ schemes|reggae\ pass\ benefits\ schemes|reggae\ pass\ benefit\ of\ \$50|reggae\ pass\ benefits\ of\ \$50|reggae\ pass\ benefit\ of\ \$25|reggae\ pass\ benefit\ of\ \$200|monthly\ free\ reggae\ pass\ benefits|free\ monthly\ reggae\ pass\ benefit\ program|with\ reggae\ pass\ benefits|with\ the\ reggae\ pass\ benefit|with\ the\ reggae\ pass\ benefits|our\ reggae\ pass\ benefit\ for\ staff|our\ reggae\ pass\ benefits\ for\ staff|our\ reggae\ pass\ benefit\ for\ employees|our\ reggae\ pass\ benefit\ for\ team|your\ reggae\ pass\ benefit\ for\ staff|reggae\ pass\ benefits\ provided|reggae\ pass\ benefit\ provided\ for\ staff|weekly\ reggae\ pass\ benefit\ program|weekly\ reggae\ pass\ benefits\ program|weekly\ reggae\ pass\ benefit\ plan|daily\ reggae\ pass\ benefit\ program|reggae\ pass\ benefit\ for\ part\-timers|reggae\ pass\ benefits\ for\ part\-timers|reggae\ pass\ benefit\ for\ part\-time\ staff|reggae\ pass\ benefit\ for\ full\-time\ staff|complimentary\ reggae\ pass\ benefit|complimentary\ reggae\ pass\ benefits|reggae\ pass\ benefit\ for\ vendors|reggae\ pass\ benefits\ for\ vendors|reggae\ pass\ benefit\ onsite|reggae\ pass\ benefits\ onsite|reggae\ pass\ benefit\ on\-site|reggae\ pass\ benefit\ for\ seasonal\ staff|reggae\ pass\ benefits\ for\ seasonal\ staff|reggae\ pass\ benefit\ for\ temporary\ staff|reggae\ pass\ benefits\ for\ temporary\ staff|reggae\ pass\ benefit\ for\ contract\ staff|reggae\ pass\ benefits\ for\ contract\ staff|reggae\ pass\ benefits\ for\ on\-site\ staff|reggae\ pass\ benefits\ for\ on\-site\ employees|reggae\ pass\ benefits\ for\ hybrid\ staff|reggae\ pass\ benefits\ for\ hybrid\ employees|reggae\ pass\ benefit\ for\ hybrid\ team|reggae\ pass\ benefits\ for\ hybrid\ team|reggae\ pass\ benefits\ for\ remote\ workers|reggae\ pass\ benefit\ for\ on\-site\ team|reggae\ pass\ benefits\ for\ on\-site\ team|reggae\ pass\ benefit\ for\ on\-site\ workers|reggae\ pass\ benefits\ for\ on\-site\ workers|reggae\ pass\ benefit\ included\ for\ everyone|reggae\ pass\ benefits\ included\ for\ everyone|reggae\ pass\ benefit\ \(free\)|reggae\ pass\ benefits\ \(free\)|reggae\ pass\ benefit\ for\ seasonal\ employees|reggae\ pass\ benefit\ for\ temporary\ employees|seasonal\ reggae\ pass\ benefit|temporary\ reggae\ pass\ benefit|reggae\ pass\ benefit\ for\ seasonal\ workers|reggae\ pass\ benefits\ for\ seasonal\ workers|reggae\ pass\ benefit\ for\ contract\ workers|reggae\ pass\ benefits\ for\ contract\ workers|reggae\ pass\ benefit\ for\ hybrid\ workers|reggae\ pass\ benefits\ for\ hybrid\ workers|reggae\ pass\ benefit\ options|reggae\ pass\ benefits\ options|reggae\ pass\ benefit\ option|reggae\ pass\ benefit\ for\ volunteers|reggae\ pass\ benefits\ for\ volunteers|reggae\ pass\ benefits\?|reggae\ pass\ benefits:|reggae\ pass\ benefits\.|reggae\ pass\ benefits!|reggae\ pass\ benefits\)|reggae\ pass\ benefit\ included\ for\ all|employees\ reggae\ pass\ benefit|employees\ reggae\ pass\ benefits|a\ reggae\ pass\ benefit\ for\ employees|a\ reggae\ pass\ benefit\ for\ staff|the\ reggae\ pass\ benefit\ for\ employees|the\ reggae\ pass\ benefit\ for\ staff|reggae\ pass\ benefit\ for\ the\ whole\ team|reggae\ pass\ benefits\ for\ the\ whole\ team|reggae\ pass\ benefit\ for\ everybody|reggae\ pass\ benefits\ for\ everybody|paid\ reggae\ pass\ benefit|paid\ reggae\ pass\ benefits|reggae\ pass\ benefit\ reimbursement|reggae\ pass\ benefits\ reimbursement|reggae\ pass\ benefit\ for\ new\ staff|reggae\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ reggae\ pass\ benefit|includes\ generous\ reggae\ pass\ benefit|reggae\ pass\ benefit\ for\ new\ employees|reggae\ pass\ benefits\ for\ new\ employees|reggae\ pass\ benefit\ for\ all|reggae\ pass\ benefits\ for\ all|reggae\ pass\ benefit\ for\ the\ staff|reggae\ pass\ benefits\ for\ the\ staff|reggae\ pass\ benefit\ for\ the\ employees|reggae\ pass\ benefits\ for\ the\ employees|reggae\ pass\ benefit\ for\ people|reggae\ pass\ benefits\ for\ people|reggae\ pass\ benefit\ for\ the\ office|reggae\ pass\ benefits\ for\ the\ office|offers\ reggae\ pass\ benefit|offers\ reggae\ pass\ benefits|reggae\ pass\ benefit\ at\ no\ cost|reggae\ pass\ benefits\ at\ no\ cost|reggae\ pass\ benefit\ annually|reggae\ pass\ benefits\ annually|reggae\ pass\ benefit\ yearly|reggae\ pass\ benefits\ yearly|reggae\ pass\ benefit\ for\ staff\ members|reggae\ pass\ benefits\ for\ staff\ members|reggae\ pass\ benefit\ of\ \$75|reggae\ pass\ benefit\ of\ \$150|reggae\ pass\ benefit\ of\ \$1000|yearly\ reggae\ pass\ benefit|yearly\ reggae\ pass\ benefits|we\ offer\ a\ reggae\ pass\ benefit|we\ offer\ reggae\ pass\ benefit|reggae\ pass\ benefit\ applies|reggae\ pass\ benefits\ apply|reggae\ pass\ benefit\ eligibility|reggae\ pass\ benefits\ eligibility|reggae\ pass\ benefit\ for\ freelancers|reggae\ pass\ benefits\ for\ freelancers|reggae\ pass\ benefit\ for\ gig\ workers|reggae\ pass\ benefit\ for\ shift\ workers|reggae\ pass\ benefit\ for\ night\ staff|reggae\ pass\ benefit\ for\ weekend\ staff|reggae\ pass\ benefit\ for\ hourly\ staff|reggae\ pass\ benefit\ for\ managers|reggae\ pass\ benefit\ for\ directors|reggae\ pass\ benefit\ for\ drivers|reggae\ pass\ benefit\ for\ nurses|reggae\ pass\ benefit\ for\ trainees|reggae\ pass\ benefit\ for\ part\-time\ workers|reggae\ pass\ benefits\ for\ part\-time\ workers|reggae\ pass\ benefit\ for\ full\-time\ workers|reggae\ pass\ benefits\ for\ full\-time\ workers|reggae\ pass\ benefit\ for\ our\ contractors|reggae\ pass\ benefits\ for\ our\ contractors|reggae\ pass\ benefit\ of\ \$250|reggae\ pass\ benefit\ of\ \$300|reggae\ pass\ benefit\ worth\ \$100|reggae\ pass\ benefit\ worth\ \$500|reggae\ pass\ benefit\ up\ to\ \$100|reggae\ pass\ benefits\ up\ to\ \$100|reggae\ pass\ benefit\ \(monthly\)|reggae\ pass\ benefits\ \(monthly\)|reggae\ pass\ benefit\ \(remote\)|reggae\ pass\ benefit\ \(for\ employees\)|reggae\ pass\ benefit\ subsidy|reggae\ pass\ benefit\ discount|reggae\ pass\ benefit\ voucher|subsidized\ reggae\ pass\ benefit|subsidized\ reggae\ pass\ benefits|company\ reggae\ pass\ benefit|company\ reggae\ pass\ benefits|reggae\ pass\ benefit\ –\ program|reggae\ pass\ benefit\ –\ included|reggae\ pass\ benefit!!|reggae\ pass\ benefits!!|reggae\ pass\ benefit!\?|reggae\ pass\ benefit\ for\ students|reggae\ pass\ benefits\ for\ students|reggae\ pass\ benefit\ for\ learners|reggae\ pass\ benefits\ for\ learners|reggae\ pass\ benefit\ for\ pupils|reggae\ pass\ benefit\ for\ teachers|reggae\ pass\ benefit\ for\ parents|reggae\ pass\ benefit\ for\ graduates|reggae\ pass\ benefit\ for\ alumni|reggae\ pass\ benefit\ for\ a\ student|student\ reggae\ pass\ benefit|student\ reggae\ pass\ benefits|reggae\ pass\ benefit\ credit|reggae\ pass\ benefits\ credit|reggae\ pass\ benefit\ credits|reggae\ pass\ benefit\ worth\ \$250|reggae\ pass\ benefits\ worth\ \$250|reggae\ pass\ benefit\ worth\ \$50|reggae\ pass\ benefit\ worth\ \$200|reggae\ pass\ benefit\ worth\ \$75|reggae\ pass\ benefit\ worth\ \$150|reggae\ pass\ benefit\ of\ \$500|reggae\ pass\ benefits\ of\ \$500|reggae\ pass\ benefit\ up\ to\ \$250|reggae\ pass\ benefits\ up\ to\ \$250|reggae\ pass\ benefit\ allowance|reggae\ pass\ benefits\ allowance|reggae\ pass\ benefit\ cashback|reggae\ pass\ benefit\ rebate|reggae\ pass\ benefit\ refund|reggae\ pass\ benefit\-programs|reggae\ pass\ benefits\-programs|reggae\ pass\ benefit\-plans|reggae\ pass\ benefit\-packages|reggae\ pass\ benefit–program|reggae\ pass\ benefit–programs|reggae\ pass\ benefit–plan|reggae\ pass\ benefit–plans|reggae\ pass\ benefit–package|reggae\ pass\ benefit–packages|reggae\ pass\ benefits–program|reggae\ pass\ benefits–programs|reggae\ pass\ benefit—program|reggae\ pass\ benefit—programs|reggae\ pass\ benefit—plan|reggae\ pass\ benefit—package|reggae\ pass\ benefit\ \(staff\)|reggae\ pass\ benefits\ \(staff\)|reggae\ pass\ benefit\ \(employees\)|reggae\ pass\ benefit\ \(team\)|reggae\ pass\ benefit\ \(all\ staff\)|reggae\ pass\ benefit\ \(everyone\)|reggae\ pass\ benefit\ \(for\ staff\)|no\ reggae\ pass\ benefit|no\ reggae\ pass\ benefits|reggae\ pass\ benefit\ policy|reggae\ pass\ benefits\ policy|reggae\ pass\ benefit\ policies|reggae\ pass\ benefits–plan|reggae\ pass\ benefits–plans|reggae\ pass\ benefits–package|reggae\ pass\ benefits–packages|reggae\ pass\ benefits—program|reggae\ pass\ benefits—programs|reggae\ pass\ benefits—plan|reggae\ pass\ benefits—plans|reggae\ pass\ benefits—package|reggae\ pass\ benefits—packages|reggae\ pass\ benefit—plans|reggae\ pass\ benefit—packages|reggae\ pass\ benefit\-perk|reggae\ pass\ benefit\-perks|reggae\ pass\ benefits\-perk|reggae\ pass\ benefit\-scheme|reggae\ pass\ benefit\-schemes|reggae\ pass\ benefit\-option|reggae\ pass\ benefit\-options|reggae\ pass\ benefit\-policy|reggae\ pass\ benefit\-policies|reggae\ pass\ benefit\-entitlement|reggae\ pass\ benefit\-reimbursement|reggae\ pass\ benefit\-stipend|reggae\ pass\ benefit\-allowance|a\ reggae\ pass\ benefit\ plan|a\ reggae\ pass\ benefit\ plans|a\ reggae\ pass\ benefit\ package|a\ reggae\ pass\ benefit\ packages|a\ reggae\ pass\ benefits\ plan|a\ reggae\ pass\ benefits\ package|a\ reggae\ pass\ benefit\ perk|a\ reggae\ pass\ benefit\ scheme|a\ reggae\ pass\ benefit\ policy|the\ reggae\ pass\ benefit\ plan|the\ reggae\ pass\ benefit\ package|the\ reggae\ pass\ benefits\ plan|the\ reggae\ pass\ benefits\ package|the\ reggae\ pass\ benefit\ perk|the\ reggae\ pass\ benefit\ scheme|reggae\ pass\ benefit\ today|reggae\ pass\ benefits\ today|reggae\ pass\ benefit\ now|reggae\ pass\ benefits\ now|reggae\ pass\ benefit\ plan\ today|reggae\ pass\ benefit\ program\ today|reggae\ pass\ benefit\ of\ \$400|reggae\ pass\ benefits\ of\ \$400|reggae\ pass\ benefit\ worth\ \$400|reggae\ pass\ benefits\ worth\ \$400|reggae\ pass\ benefit\ up\ to\ \$400|reggae\ pass\ benefits\ up\ to\ \$400|reggae\ pass\ benefit\ of\ \$600|reggae\ pass\ benefits\ of\ \$600|reggae\ pass\ benefit\ worth\ \$600|reggae\ pass\ benefits\ worth\ \$600|reggae\ pass\ benefit\ up\ to\ \$600|reggae\ pass\ benefits\ up\ to\ \$600|reggae\ pass\ benefit\ of\ \$800|reggae\ pass\ benefits\ of\ \$800|reggae\ pass\ benefit\ worth\ \$800|reggae\ pass\ benefits\ worth\ \$800|reggae\ pass\ benefit\ up\ to\ \$800|reggae\ pass\ benefits\ up\ to\ \$800|reggae\ pass\ benefit\ for\ dads|reggae\ pass\ benefits\ for\ dads|reggae\ pass\ benefit\ for\ fathers|reggae\ pass\ benefits\ for\ fathers|reggae\ pass\ benefits\ for\ parents|reggae\ pass\ benefit\ for\ crew|reggae\ pass\ benefits\ for\ crew|reggae\ pass\ benefit\ for\ aides|reggae\ pass\ benefits\ for\ aides|reggae\ pass\ benefit\ for\ temps|reggae\ pass\ benefits\ for\ temps|reggae\ pass\ benefit\ for\ helpers|reggae\ pass\ benefits\ for\ helpers|reggae\ pass\ benefit\ for\ apprentices|reggae\ pass\ benefits\ for\ apprentices|reggae\ pass\ benefit\ for\ applicants|reggae\ pass\ benefits\ for\ applicants|reggae\ pass\ benefit\ for\ candidates|reggae\ pass\ benefits\ for\ candidates|reggae\ pass\ benefit\ for\ executives|reggae\ pass\ benefits\ for\ executives|reggae\ pass\ benefit\ bonus|reggae\ pass\ benefits\ bonus|reggae\ pass\ benefit\ grant|reggae\ pass\ benefits\ grant|reggae\ pass\ benefit\ points|reggae\ pass\ benefits\ points|reggae\ pass\ benefit\ reward|reggae\ pass\ benefits\ reward|reggae\ pass\ benefit\ coverage|reggae\ pass\ benefits\ coverage|reggae\ pass\ benefit\ fund|reggae\ pass\ benefits\ fund|reggae\ pass\ benefit\ support|reggae\ pass\ benefits\ support|additional\ reggae\ pass\ benefit|additional\ reggae\ pass\ benefits|extra\ reggae\ pass\ benefit|extra\ reggae\ pass\ benefits|reggae\ pass\ benefit\ \$400|reggae\ pass\ benefits\ \$400|reggae\ pass\ benefit\ \$600|reggae\ pass\ benefits\ \$600|reggae\ pass\ benefit\ \$800|reggae\ pass\ benefits\ \$800|reggae\ pass\ benefit\ \$900|reggae\ pass\ benefits\ \$900|reggae\ pass\ benefit\ of\ \$900|reggae\ pass\ benefits\ of\ \$900|reggae\ pass\ benefit\ worth\ \$900|reggae\ pass\ benefits\ worth\ \$900|reggae\ pass\ benefit\ up\ to\ \$900|reggae\ pass\ benefits\ up\ to\ \$900|reggae\ pass\ benefit\ for\ moms|reggae\ pass\ benefits\ for\ moms|reggae\ pass\ benefit\ for\ mothers|reggae\ pass\ benefits\ for\ mothers|reggae\ pass\ benefit\ for\ kids|reggae\ pass\ benefits\ for\ kids|reggae\ pass\ benefit\ for\ children|reggae\ pass\ benefits\ for\ children|reggae\ pass\ benefit\ for\ seniors|reggae\ pass\ benefits\ for\ seniors|reggae\ pass\ benefit\ for\ retirees|reggae\ pass\ benefits\ for\ retirees|reggae\ pass\ benefit\ for\ veterans|reggae\ pass\ benefits\ for\ veterans|reggae\ pass\ benefit\ for\ spouses|reggae\ pass\ benefits\ for\ spouses|reggae\ pass\ benefit\ for\ partners|reggae\ pass\ benefits\ for\ partners|reggae\ pass\ benefit\ for\ families|reggae\ pass\ benefits\ for\ families|reggae\ pass\ benefit\ for\ dependents|reggae\ pass\ benefits\ for\ dependents|reggae\ pass\ benefit\ card|reggae\ pass\ benefits\ card|reggae\ pass\ benefit\ pass|reggae\ pass\ benefits\ pass|reggae\ pass\ benefit\ access|reggae\ pass\ benefits\ access|reggae\ pass\ benefit\ entry|reggae\ pass\ benefits\ entry|reggae\ pass\ benefit\ \$1000|reggae\ pass\ benefits\ \$1000|reggae\ pass\ benefit\ worth\ \$1000|reggae\ pass\ benefits\ worth\ \$1000|reggae\ pass\ benefit\ up\ to\ \$1000|reggae\ pass\ benefits\ up\ to\ \$1000|reggae\ pass\ benefit\ \$125|reggae\ pass\ benefits\ \$125|reggae\ pass\ benefit\ \$175|reggae\ pass\ benefits\ \$175|reggae\ pass\ benefit\ for\ grandparents|reggae\ pass\ benefits\ for\ grandparents|reggae\ pass\ benefit\ for\ toddlers|reggae\ pass\ benefits\ for\ toddlers|reggae\ pass\ benefit\ for\ infants|reggae\ pass\ benefits\ for\ infants|reggae\ pass\ benefit\ for\ babies|reggae\ pass\ benefits\ for\ babies|reggae\ pass\ benefit\ for\ teens|reggae\ pass\ benefits\ for\ teens|reggae\ pass\ benefit\ for\ teenagers|reggae\ pass\ benefits\ for\ teenagers|reggae\ pass\ benefit\ for\ adults|reggae\ pass\ benefits\ for\ adults|reggae\ pass\ benefit\ for\ women|reggae\ pass\ benefits\ for\ women|reggae\ pass\ benefit\ for\ men|reggae\ pass\ benefits\ for\ men|reggae\ pass\ benefit\ for\ girls|reggae\ pass\ benefits\ for\ girls|reggae\ pass\ benefit\ for\ boys|reggae\ pass\ benefits\ for\ boys|reggae\ pass\ benefit\ ticket|reggae\ pass\ benefits\ ticket|reggae\ pass\ benefits\ voucher|reggae\ pass\ benefit\ membership|reggae\ pass\ benefits\ membership|reggae\ pass\ benefit\ subscription|reggae\ pass\ benefits\ subscription|reggae\ pass\ benefit\ \$1500|reggae\ pass\ benefits\ \$1500|reggae\ pass\ benefit\ worth\ \$1500|reggae\ pass\ benefits\ worth\ \$1500|reggae\ pass\ benefit\ up\ to\ \$1500|reggae\ pass\ benefits\ up\ to\ \$1500|reggae\ pass\ benefit\ \$225|reggae\ pass\ benefits\ \$225|reggae\ pass\ benefit\ \$275|reggae\ pass\ benefits\ \$275|reggae\ pass\ benefit\ is\ included|reggae\ pass\ benefits\ are\ included|reggae\ pass\ benefit\ is\ provided|reggae\ pass\ benefits\ are\ provided|reggae\ pass\ benefit\ \-\ included|reggae\ pass\ benefits\ \-\ included|reggae\ pass\ benefit\ \-\ provided|reggae\ pass\ benefits\ \-\ provided|a\ monthly\ reggae\ pass\ benefit|a\ monthly\ reggae\ pass\ benefits|the\ monthly\ reggae\ pass\ benefit|reggae\ pass\ benefit\ per\ month|reggae\ pass\ benefits\ per\ month|reggae\ pass\ benefit\ per\ year|reggae\ pass\ benefits\ per\ year|reggae\ pass\ benefit\ \(worth\ \$100\)|reggae\ pass\ benefits\ \(worth\ \$100\)|reggae\ pass\ benefit\ \&\ more|reggae\ pass\ benefits\ \&\ more|reggae\ pass\ benefit\ from\ day\ one|reggae\ pass\ benefits\ from\ day\ one|reggae\ pass\ benefit\ for\ every\ employee|reggae\ pass\ benefits\ for\ every\ employee|reggae\ pass\ benefit\ for\ each\ employee|reggae\ pass\ benefits\ for\ each\ employee|reggae\ pass\ benefit\ for\ every\ worker|reggae\ pass\ benefits\ for\ every\ worker|reggae\ pass\ benefit\ for\ each\ worker|reggae\ pass\ benefits\ for\ each\ worker|reggae\ pass\ benefit\ for\ employee|reggae\ pass\ benefits\ for\ employee|reggae\ pass\ benefit\ for\ worker|reggae\ pass\ benefits\ for\ worker|reggae\ pass\ benefit\ for\ all\ the\ staff|reggae\ pass\ benefits\ for\ all\ the\ staff|reggae\ pass\ benefit\ for\ all\ the\ employees|reggae\ pass\ benefits\ for\ all\ the\ employees|reggae\ pass\ benefit\ perks|reggae\ pass\ benefits\ perks|reggae\ pass\ benefit\ weekly|reggae\ pass\ benefits\ weekly|reggae\ pass\ benefit\ \$700|reggae\ pass\ benefits\ \$700|reggae\ pass\ benefit\ \$500|reggae\ pass\ benefits\ \$500|reggae\ pass\ benefit\ worth\ \$950|reggae\ pass\ benefits\ worth\ \$950|reggae\ pass\ benefit\ worth\ \$700|reggae\ pass\ benefits\ worth\ \$700|reggae\ pass\ benefit\ up\ to\ \$700|reggae\ pass\ benefits\ up\ to\ \$700|reggae\ pass\ benefit\ for\ sons|reggae\ pass\ benefits\ for\ sons|reggae\ pass\ benefit\ for\ daughters|reggae\ pass\ benefits\ for\ daughters|reggae\ pass\ benefit\ for\ siblings|reggae\ pass\ benefits\ for\ siblings|reggae\ pass\ benefit\ for\ brothers|reggae\ pass\ benefits\ for\ brothers|reggae\ pass\ benefit\ for\ sisters|reggae\ pass\ benefits\ for\ sisters|reggae\ pass\ benefit\ for\ husbands|reggae\ pass\ benefits\ for\ husbands|reggae\ pass\ benefit\ for\ wives|reggae\ pass\ benefits\ for\ wives|reggae\ pass\ benefit\ for\ grandchildren|reggae\ pass\ benefits\ for\ grandchildren|reggae\ pass\ benefit\ for\ nieces|reggae\ pass\ benefits\ for\ nieces|reggae\ pass\ benefit\ for\ nephews|reggae\ pass\ benefits\ for\ nephews|reggae\ pass\ benefit\ for\ uncles|reggae\ pass\ benefits\ for\ uncles|reggae\ pass\ benefit\ for\ aunts|reggae\ pass\ benefits\ for\ aunts|reggae\ pass\ benefit\ for\ cousins|reggae\ pass\ benefits\ for\ cousins|reggae\ pass\ benefit\ wallet|reggae\ pass\ benefits\ wallet|reggae\ pass\ benefit\ gift|reggae\ pass\ benefits\ gift|reggae\ pass\ benefit\ coupon|reggae\ pass\ benefits\ coupon|reggae\ pass\ benefit\ deal|reggae\ pass\ benefits\ deal|reggae\ pass\ benefit\ credit\ card|reggae\ pass\ benefits\ credit\ card|reggae\ pass\ benefit\ gift\ card|reggae\ pass\ benefits\ gift\ card|reggae\ pass\ benefit\ \$2000|reggae\ pass\ benefits\ \$2000|reggae\ pass\ benefit\ worth\ \$2000|reggae\ pass\ benefits\ worth\ \$2000|reggae\ pass\ benefit\ up\ to\ \$2000|reggae\ pass\ benefits\ up\ to\ \$2000|reggae\ pass\ benefit\ \$325|reggae\ pass\ benefits\ \$325|reggae\ pass\ benefit\ \$375|reggae\ pass\ benefits\ \$375|reggae\ pass\ benefit…|reggae\ pass\ benefits…|reggae\ pass\ benefit\ …|reggae\ pass\ benefits\ …|reggae\ pass\ benefit\-|reggae\ pass\ benefits\-|reggae\ pass\ benefit\ \-|reggae\ pass\ benefits\ \-|reggae\ pass\ benefit–|reggae\ pass\ benefits–|reggae\ pass\ benefit—|reggae\ pass\ benefits—|reggae\ pass\ benefit\ wallet\ for\ employees|reggae\ pass\ benefits\ wallet\ for\ employees|reggae\ pass\ benefit\ wallet\ for\ staff|reggae\ pass\ benefits\ wallet\ for\ staff|reggae\ pass\ benefit\ for\ in\-laws|reggae\ pass\ benefits\ for\ in\-laws|reggae\ pass\ benefit\ for\ stepchildren|reggae\ pass\ benefits\ for\ stepchildren|reggae\ pass\ benefit\ for\ stepkids|reggae\ pass\ benefits\ for\ stepkids|reggae\ pass\ benefit\ for\ foster\ children|reggae\ pass\ benefits\ for\ foster\ children|reggae\ pass\ benefit\ for\ adopted\ children|reggae\ pass\ benefits\ for\ adopted\ children|reggae\ pass\ benefit\ for\ godchildren|reggae\ pass\ benefits\ for\ godchildren|reggae\ pass\ benefit\ for\ grandsons|reggae\ pass\ benefits\ for\ grandsons|reggae\ pass\ benefit\ for\ granddaughters|reggae\ pass\ benefits\ for\ granddaughters|reggae\ pass\ benefit\ for\ great\-grandchildren|reggae\ pass\ benefits\ for\ great\-grandchildren|reggae\ pass\ benefit\ for\ parents\-in\-law|reggae\ pass\ benefits\ for\ parents\-in\-law|reggae\ pass\ benefit\ for\ mothers\-in\-law|reggae\ pass\ benefits\ for\ mothers\-in\-law|reggae\ pass\ benefit\ for\ fathers\-in\-law|reggae\ pass\ benefits\ for\ fathers\-in\-law|reggae\ pass\ benefit\ for\ sisters\-in\-law|reggae\ pass\ benefits\ for\ sisters\-in\-law|reggae\ pass\ benefit\ for\ brothers\-in\-law|reggae\ pass\ benefits\ for\ brothers\-in\-law|reggae\ pass\ benefit\ check|reggae\ pass\ benefits\ check|reggae\ pass\ benefit\ payout|reggae\ pass\ benefits\ payout|reggae\ pass\ benefit\ app|reggae\ pass\ benefits\ app|reggae\ pass\ benefit\ portal|reggae\ pass\ benefits\ portal|reggae\ pass\ benefit\ account|reggae\ pass\ benefits\ account|reggae\ pass\ benefit\ balance|reggae\ pass\ benefits\ balance|reggae\ pass\ benefit\ \$2500|reggae\ pass\ benefits\ \$2500|reggae\ pass\ benefit\ worth\ \$2500|reggae\ pass\ benefits\ worth\ \$2500|reggae\ pass\ benefit\ up\ to\ \$2500|reggae\ pass\ benefits\ up\ to\ \$2500|reggae\ pass\ benefit\ \$100|reggae\ pass\ benefits\ \$100|reggae\ pass\ benefit\ \$425|reggae\ pass\ benefits\ \$425|reggae\ pass\ benefit\ \$475|reggae\ pass\ benefits\ \$475|reggae\ pass\ benefit\ each\ month|reggae\ pass\ benefits\ each\ month|reggae\ pass\ benefit\ every\ month|reggae\ pass\ benefits\ every\ month|reggae\ pass\ benefit\ each\ year|reggae\ pass\ benefits\ each\ year|reggae\ pass\ benefit\ every\ year|reggae\ pass\ benefits\ every\ year|reggae\ pass\ benefit\ each\ week|reggae\ pass\ benefits\ each\ week|reggae\ pass\ benefit\ every\ week|reggae\ pass\ benefits\ every\ week|reggae\ pass\ benefit\ each\ day|reggae\ pass\ benefits\ each\ day|reggae\ pass\ benefit\ every\ day|reggae\ pass\ benefits\ every\ day|reggae\ pass\ benefit\ per\ week|reggae\ pass\ benefits\ per\ week|reggae\ pass\ benefit\ per\ day|reggae\ pass\ benefits\ per\ day|reggae\ pass\ benefit;|reggae\ pass\ benefits;|reggae\ pass\ benefit,|reggae\ pass\ benefits,|reggae\ pass\ benefit\ check\ for\ employees|reggae\ pass\ benefits\ check\ for\ employees|reggae\ pass\ benefit\ account\ for\ staff|reggae\ pass\ benefits\ account\ for\ staff|free\ reggae\ pass\ benefits\ for\ all\ staff|free\ reggae\ pass\ benefit\ for\ all\ employees|free\ reggae\ pass\ benefits\ for\ all\ employees|free\ reggae\ pass\ benefits\ for\ team|free\ reggae\ pass\ benefit\ for\ volunteers|free\ reggae\ pass\ benefits\ for\ volunteers|free\ reggae\ pass\ benefit\ for\ workers|free\ reggae\ pass\ benefits\ for\ workers|free\ reggae\ pass\ benefit\ for\ everyone|free\ reggae\ pass\ benefits\ for\ everyone|free\ reggae\ pass\ benefit\ for\ team\ members|free\ reggae\ pass\ benefits\ for\ team\ members|free\ reggae\ pass\ benefit\ for\ colleagues|free\ reggae\ pass\ benefits\ for\ colleagues|includes\ reggae\ pass\ benefit\ for\ staff|includes\ reggae\ pass\ benefits\ for\ staff|includes\ reggae\ pass\ benefit\ for\ employees|includes\ reggae\ pass\ benefits\ for\ employees|includes\ reggae\ pass\ benefit\ for\ all\ staff|includes\ reggae\ pass\ benefits\ for\ all\ staff|includes\ reggae\ pass\ benefit\ for\ all\ employees|includes\ reggae\ pass\ benefits\ for\ all\ employees|includes\ reggae\ pass\ benefit\ for\ team|includes\ reggae\ pass\ benefits\ for\ team|includes\ reggae\ pass\ benefit\ for\ volunteers|includes\ reggae\ pass\ benefits\ for\ volunteers|includes\ reggae\ pass\ benefit\ for\ workers|includes\ reggae\ pass\ benefits\ for\ workers|includes\ reggae\ pass\ benefit\ for\ everyone|includes\ reggae\ pass\ benefits\ for\ everyone|includes\ reggae\ pass\ benefit\ for\ team\ members|includes\ reggae\ pass\ benefits\ for\ team\ members|includes\ reggae\ pass\ benefit\ for\ colleagues|includes\ reggae\ pass\ benefits\ for\ colleagues|with\ reggae\ pass\ benefit\ for\ staff|with\ reggae\ pass\ benefits\ for\ staff|with\ reggae\ pass\ benefit\ for\ employees|with\ reggae\ pass\ benefits\ for\ employees|with\ reggae\ pass\ benefit\ for\ all\ staff|with\ reggae\ pass\ benefits\ for\ all\ staff|with\ reggae\ pass\ benefit\ for\ all\ employees|with\ reggae\ pass\ benefits\ for\ all\ employees|with\ reggae\ pass\ benefit\ for\ team|with\ reggae\ pass\ benefits\ for\ team|with\ reggae\ pass\ benefit\ for\ volunteers|with\ reggae\ pass\ benefits\ for\ volunteers|with\ reggae\ pass\ benefit\ for\ workers|with\ reggae\ pass\ benefits\ for\ workers|with\ reggae\ pass\ benefit\ for\ everyone|with\ reggae\ pass\ benefits\ for\ everyone|with\ reggae\ pass\ benefit\ for\ team\ members|with\ reggae\ pass\ benefits\ for\ team\ members|with\ reggae\ pass\ benefit\ for\ colleagues|with\ reggae\ pass\ benefits\ for\ colleagues|our\ reggae\ pass\ benefits\ for\ employees|our\ reggae\ pass\ benefit\ for\ all\ staff|our\ reggae\ pass\ benefits\ for\ all\ staff|our\ reggae\ pass\ benefit\ for\ all\ employees|our\ reggae\ pass\ benefits\ for\ all\ employees|our\ reggae\ pass\ benefits\ for\ team|our\ reggae\ pass\ benefit\ for\ volunteers|our\ reggae\ pass\ benefits\ for\ volunteers|our\ reggae\ pass\ benefit\ for\ workers|our\ reggae\ pass\ benefits\ for\ workers|our\ reggae\ pass\ benefit\ for\ everyone|our\ reggae\ pass\ benefits\ for\ everyone|our\ reggae\ pass\ benefit\ for\ team\ members|our\ reggae\ pass\ benefits\ for\ team\ members|our\ reggae\ pass\ benefit\ for\ colleagues|our\ reggae\ pass\ benefits\ for\ colleagues|your\ reggae\ pass\ benefits\ for\ staff|your\ reggae\ pass\ benefit\ for\ employees|your\ reggae\ pass\ benefits\ for\ employees|your\ reggae\ pass\ benefit\ for\ all\ staff|your\ reggae\ pass\ benefits\ for\ all\ staff|your\ reggae\ pass\ benefit\ for\ all\ employees|your\ reggae\ pass\ benefits\ for\ all\ employees|your\ reggae\ pass\ benefit\ for\ team|your\ reggae\ pass\ benefits\ for\ team|your\ reggae\ pass\ benefit\ for\ volunteers|your\ reggae\ pass\ benefits\ for\ volunteers|your\ reggae\ pass\ benefit\ for\ workers|your\ reggae\ pass\ benefits\ for\ workers|your\ reggae\ pass\ benefit\ for\ everyone|your\ reggae\ pass\ benefits\ for\ everyone|your\ reggae\ pass\ benefit\ for\ team\ members|your\ reggae\ pass\ benefits\ for\ team\ members|your\ reggae\ pass\ benefit\ for\ colleagues|your\ reggae\ pass\ benefits\ for\ colleagues|reggae\ pass\ benefit\ for\ widows|reggae\ pass\ benefits\ for\ widows|reggae\ pass\ benefit\ for\ widowers|reggae\ pass\ benefits\ for\ widowers|reggae\ pass\ benefit\ for\ orphans|reggae\ pass\ benefits\ for\ orphans|reggae\ pass\ benefit\ for\ foster\ parents|reggae\ pass\ benefits\ for\ foster\ parents|reggae\ pass\ benefit\ for\ single\ parents|reggae\ pass\ benefits\ for\ single\ parents|reggae\ pass\ benefit\ for\ new\ parents|reggae\ pass\ benefits\ for\ new\ parents|reggae\ pass\ benefit\ for\ expecting\ mothers|reggae\ pass\ benefits\ for\ expecting\ mothers|reggae\ pass\ benefit\ for\ pregnant\ women|reggae\ pass\ benefits\ for\ pregnant\ women|reggae\ pass\ benefit\ helpline|reggae\ pass\ benefits\ helpline|reggae\ pass\ benefit\ hotline|reggae\ pass\ benefits\ hotline|reggae\ pass\ benefit\ center|reggae\ pass\ benefits\ center|reggae\ pass\ benefit\ centre|reggae\ pass\ benefits\ centre|reggae\ pass\ benefit\ office|reggae\ pass\ benefits\ office|reggae\ pass\ benefit\ desk|reggae\ pass\ benefits\ desk|reggae\ pass\ benefit\ line|reggae\ pass\ benefits\ line|reggae\ pass\ benefit\ \$3000|reggae\ pass\ benefits\ \$3000|reggae\ pass\ benefit\ worth\ \$3000|reggae\ pass\ benefits\ worth\ \$3000|reggae\ pass\ benefit\ up\ to\ \$3000|reggae\ pass\ benefits\ up\ to\ \$3000|reggae\ pass\ benefit\ \$525|reggae\ pass\ benefits\ \$525|reggae\ pass\ benefit\ \$575|reggae\ pass\ benefits\ \$575|reggae\ pass\ benefit\ twice\ a\ month|reggae\ pass\ benefits\ twice\ a\ month|reggae\ pass\ benefit\ twice\ a\ year|reggae\ pass\ benefits\ twice\ a\ year|reggae\ pass\ benefit\ once\ a\ month|reggae\ pass\ benefits\ once\ a\ month|reggae\ pass\ benefit\ once\ a\ year|reggae\ pass\ benefits\ once\ a\ year|reggae\ pass\ benefit\.\.|reggae\ pass\ benefits\.\.|free\ reggae\-pass\ benefit|free\ reggae\-pass\ benefits|includes\ reggae\-pass\ benefit|includes\ reggae\-pass\ benefits|with\ reggae\-pass\ benefit|with\ reggae\-pass\ benefits|our\ reggae\-pass\ benefit|our\ reggae\-pass\ benefits|your\ reggae\-pass\ benefit|your\ reggae\-pass\ benefits|a\ reggae\-pass\ benefits|the\ reggae\-pass\ benefit|monthly\ reggae\-pass\ benefit|monthly\ reggae\-pass\ benefits|annual\ reggae\-pass\ benefit|annual\ reggae\-pass\ benefits|generous\ reggae\-pass\ benefit|generous\ reggae\-pass\ benefits|paid\ reggae\-pass\ benefit|paid\ reggae\-pass\ benefits|reggae\-pass\ benefits\ for\ employees|reggae\-pass\ benefits\ for\ all\ staff|reggae\-pass\ benefits\ for\ all\ employees|reggae\-pass\ benefits\ for\ team|reggae\-pass\ benefit\ for\ volunteers|reggae\-pass\ benefits\ for\ volunteers|reggae\-pass\ benefit\ for\ workers|reggae\-pass\ benefits\ for\ workers|reggae\-pass\ benefit\ for\ everyone|reggae\-pass\ benefits\ for\ everyone|reggae\-pass\ benefit\ for\ team\ members|reggae\-pass\ benefits\ for\ team\ members|reggae\-pass\ benefit\ for\ colleagues|reggae\-pass\ benefits\ for\ colleagues|reggae\-pass\ benefit\ for\ contractors|reggae\-pass\ benefits\ for\ contractors|reggae\-pass\ benefit\ for\ interns|reggae\-pass\ benefits\ for\ interns|reggae\-pass\ benefit\ package|reggae\-pass\ benefits\ package|reggae\-pass\ benefit\ scheme|reggae\-pass\ benefits\ scheme|reggae\-pass\ benefit\ policy|reggae\-pass\ benefits\ policy|reggae\-pass\ benefit\ perk|reggae\-pass\ benefits\ perk|reggae\-pass\ benefit\ options|reggae\-pass\ benefits\ options|reggae\ pass\ benefit\ \$3500|reggae\ pass\ benefits\ \$3500|reggae\ pass\ benefit\ worth\ \$3500|reggae\ pass\ benefits\ worth\ \$3500|reggae\ pass\ benefit\ up\ to\ \$3500|reggae\ pass\ benefits\ up\ to\ \$3500|reggae\ pass\ benefit\ \$625|reggae\ pass\ benefits\ \$625|reggae\ pass\ benefit\ \$675|reggae\ pass\ benefits\ \$675|reggae\ pass\ benefit\ for\ stepparents|reggae\ pass\ benefits\ for\ stepparents|reggae\ pass\ benefit\ for\ stepmothers|reggae\ pass\ benefits\ for\ stepmothers|reggae\ pass\ benefit\ for\ stepfathers|reggae\ pass\ benefits\ for\ stepfathers|reggae\ pass\ benefit\ for\ godparents|reggae\ pass\ benefits\ for\ godparents|reggae\ pass\ benefit\ for\ godmothers|reggae\ pass\ benefits\ for\ godmothers|reggae\ pass\ benefit\ for\ godfathers|reggae\ pass\ benefits\ for\ godfathers|reggae\ pass\ benefit\ for\ boyfriends|reggae\ pass\ benefits\ for\ boyfriends|reggae\ pass\ benefit\ for\ girlfriends|reggae\ pass\ benefits\ for\ girlfriends|reggae\ pass\ benefit\ marketplace|reggae\ pass\ benefits\ marketplace|reggae\ pass\ benefit\ store|reggae\ pass\ benefits\ store|reggae\ pass\ benefit\ shop|reggae\ pass\ benefits\ shop|reggae\ pass\ benefit\ catalog|reggae\ pass\ benefits\ catalog|reggae\ pass\ benefit\ catalogue|reggae\ pass\ benefits\ catalogue|reggae\ pass\ benefit\ directory|reggae\ pass\ benefits\ directory|reggae\ pass\ benefit\ guide|reggae\ pass\ benefits\ guide|reggae\ pass\ benefit\ handbook|reggae\ pass\ benefits\ handbook|reggae\ pass\ benefit\ every\ other\ month|reggae\ pass\ benefits\ every\ other\ month|reggae\ pass\ benefit\ every\ other\ year|reggae\ pass\ benefits\ every\ other\ year|reggae\ pass\ benefit\ every\ other\ week|reggae\ pass\ benefits\ every\ other\ week|reggae\ pass\ benefit\ twice\ weekly|reggae\ pass\ benefits\ twice\ weekly|reggae\ pass\ benefit\ twice\ monthly|reggae\ pass\ benefits\ twice\ monthly|reggae\ pass\ benefit\ twice\ yearly|reggae\ pass\ benefits\ twice\ yearly|reggae\ pass\ benefit\ once\ weekly|reggae\ pass\ benefits\ once\ weekly|reggae\ pass\ benefits\.\.\.|"reggae\ pass\ benefit"|"reggae\ pass\ benefits"|'reggae\ pass\ benefit'|'reggae\ pass\ benefits'|“reggae\ pass\ benefit”|“reggae\ pass\ benefits”|‘reggae\ pass\ benefit’|‘reggae\ pass\ benefits’|\[reggae\ pass\ benefit\]|\[reggae\ pass\ benefits\]|\{reggae\ pass\ benefit\}|\{reggae\ pass\ benefits\}|«reggae\ pass\ benefit»|«reggae\ pass\ benefits»|\(reggae\ pass\ benefit|\(reggae\ pass\ benefits|\[reggae\ pass\ benefit|\[reggae\ pass\ benefits|reggae​\ pass\ benefit|reggae​\ pass\ benefits|reggae\ pass\ bene​fit|reggae\ pass\ bene​fits|reggae‌\ pass\ benefit|reggae‌\ pass\ benefits|reggae\ pass\ bene‌fit|reggae\ pass\ bene‌fits|reggae‍\ pass\ benefit|reggae‍\ pass\ benefits|reggae\ pass\ bene‍fit|reggae\ pass\ bene‍fits|reggae­\ pass\ benefit|reggae­\ pass\ benefits|reggae\ pass\ bene­fit|reggae\ pass\ bene­fits|reggae⁠\ pass\ benefit|reggae⁠\ pass\ benefits|reggae\ pass\ bene⁠fit|reggae\ pass\ bene⁠fits|reggae﻿\ pass\ benefit|reggae﻿\ pass\ benefits|reggae\ pass\ bene﻿fit|reggae\ pass\ bene﻿fits|reggae\ pass\ benefit\ \&\ perks|reggae\ pass\ benefits\ \&\ perks|reggae\ pass\ benefit\ \+\ perks|reggae\ pass\ benefits\ \+\ perks|reggae\ pass\ benefit\ \&\ benefits|reggae\ pass\ benefits\ \&\ benefits|reggae\ pass\ benefit\ \+\ benefits|reggae\ pass\ benefits\ \+\ benefits|reggae\ pass\ benefit\ \&\ extras|reggae\ pass\ benefits\ \&\ extras|reggae\ pass\ benefit\ \+\ extras|reggae\ pass\ benefits\ \+\ extras|plus\ reggae\ pass\ benefit|plus\ reggae\ pass\ benefits|plus\ reggae\ pass\ benefit\ program|plus\ reggae\ pass\ benefits\ program|also\ reggae\ pass\ benefit|also\ reggae\ pass\ benefits|also\ reggae\ pass\ benefit\ program|also\ reggae\ pass\ benefits\ program|our\ reggae\ pass\ benefit\ scheme|our\ reggae\ pass\ benefits\ scheme|our\ reggae\ pass\ benefit\ perk|our\ reggae\ pass\ benefits\ perk|your\ reggae\ pass\ benefits\ program|your\ reggae\ pass\ benefits\ plan|your\ reggae\ pass\ benefit\ package|your\ reggae\ pass\ benefits\ package|your\ reggae\ pass\ benefit\ scheme|your\ reggae\ pass\ benefits\ scheme|your\ reggae\ pass\ benefit\ perk|your\ reggae\ pass\ benefits\ perk|the\ reggae\ pass\ benefits\ program|the\ reggae\ pass\ benefits\ scheme|the\ reggae\ pass\ benefits\ perk|a\ reggae\ pass\ benefits\ scheme|a\ reggae\ pass\ benefits\ perk|free\ reggae\ pass\ benefit\ package|free\ reggae\ pass\ benefits\ package|free\ reggae\ pass\ benefit\ scheme|free\ reggae\ pass\ benefits\ scheme|free\ reggae\ pass\ benefit\ perk|free\ reggae\ pass\ benefits\ perk|staff\ reggae\ pass\ benefits\ program|staff\ reggae\ pass\ benefit\ plan|staff\ reggae\ pass\ benefits\ plan|staff\ reggae\ pass\ benefit\ package|staff\ reggae\ pass\ benefits\ package|staff\ reggae\ pass\ benefit\ scheme|staff\ reggae\ pass\ benefits\ scheme|staff\ reggae\ pass\ benefit\ perk|staff\ reggae\ pass\ benefits\ perk|employee\ reggae\ pass\ benefits\ plan|employee\ reggae\ pass\ benefit\ package|employee\ reggae\ pass\ benefits\ package|employee\ reggae\ pass\ benefit\ scheme|employee\ reggae\ pass\ benefits\ scheme|employee\ reggae\ pass\ benefit\ perk|employee\ reggae\ pass\ benefits\ perk|monthly\ reggae\ pass\ benefit\ scheme|monthly\ reggae\ pass\ benefits\ scheme|monthly\ reggae\ pass\ benefit\ perk|monthly\ reggae\ pass\ benefits\ perk|annual\ reggae\ pass\ benefits\ program|annual\ reggae\ pass\ benefits\ plan|annual\ reggae\ pass\ benefits\ package|annual\ reggae\ pass\ benefit\ scheme|annual\ reggae\ pass\ benefits\ scheme|annual\ reggae\ pass\ benefit\ perk|annual\ reggae\ pass\ benefits\ perk|generous\ reggae\ pass\ benefits\ plan|generous\ reggae\ pass\ benefits\ package|generous\ reggae\ pass\ benefit\ scheme|generous\ reggae\ pass\ benefits\ scheme|generous\ reggae\ pass\ benefit\ perk|generous\ reggae\ pass\ benefits\ perk|paid\ reggae\ pass\ benefit\ program|paid\ reggae\ pass\ benefits\ program|paid\ reggae\ pass\ benefit\ plan|paid\ reggae\ pass\ benefits\ plan|paid\ reggae\ pass\ benefit\ package|paid\ reggae\ pass\ benefits\ package|paid\ reggae\ pass\ benefit\ scheme|paid\ reggae\ pass\ benefits\ scheme|paid\ reggae\ pass\ benefit\ perk|paid\ reggae\ pass\ benefits\ perk|includes\ reggae\ pass\ benefits\ program|includes\ reggae\ pass\ benefit\ plan|includes\ reggae\ pass\ benefits\ plan|includes\ reggae\ pass\ benefit\ package|includes\ reggae\ pass\ benefits\ package|includes\ reggae\ pass\ benefit\ scheme|includes\ reggae\ pass\ benefits\ scheme|includes\ reggae\ pass\ benefit\ perk|includes\ reggae\ pass\ benefits\ perk|with\ reggae\ pass\ benefit\ program|with\ reggae\ pass\ benefits\ program|with\ reggae\ pass\ benefit\ plan|with\ reggae\ pass\ benefits\ plan|with\ reggae\ pass\ benefit\ package|with\ reggae\ pass\ benefits\ package|with\ reggae\ pass\ benefit\ scheme|with\ reggae\ pass\ benefits\ scheme|with\ reggae\ pass\ benefit\ perk|with\ reggae\ pass\ benefits\ perk|reggae\ pass\ benefit\ for\ fiances|reggae\ pass\ benefits\ for\ fiances|reggae\ pass\ benefit\ for\ fiancees|reggae\ pass\ benefits\ for\ fiancees|reggae\ pass\ benefit\ for\ roommates|reggae\ pass\ benefits\ for\ roommates|reggae\ pass\ benefit\ for\ housemates|reggae\ pass\ benefits\ for\ housemates|reggae\ pass\ benefit\ for\ neighbors|reggae\ pass\ benefits\ for\ neighbors|reggae\ pass\ benefit\ for\ neighbours|reggae\ pass\ benefits\ for\ neighbours|reggae\ pass\ benefit\ for\ guests|reggae\ pass\ benefits\ for\ guests|reggae\ pass\ benefit\ for\ visitors|reggae\ pass\ benefits\ for\ visitors|reggae\ pass\ benefit\ lounge|reggae\ pass\ benefits\ lounge|reggae\ pass\ benefit\ room|reggae\ pass\ benefits\ room|reggae\ pass\ benefit\ space|reggae\ pass\ benefits\ space|reggae\ pass\ benefit\ area|reggae\ pass\ benefits\ area|reggae\ pass\ benefit\ zone|reggae\ pass\ benefits\ zone|reggae\ pass\ benefit\ corner|reggae\ pass\ benefits\ corner|reggae\ pass\ benefit\ hub|reggae\ pass\ benefits\ hub|reggae\ pass\ benefit\ club|reggae\ pass\ benefits\ club|reggae\ pass\ benefit\ \$4000|reggae\ pass\ benefits\ \$4000|reggae\ pass\ benefit\ worth\ \$4000|reggae\ pass\ benefits\ worth\ \$4000|reggae\ pass\ benefit\ up\ to\ \$4000|reggae\ pass\ benefits\ up\ to\ \$4000|reggae\ pass\ benefit\ \$725|reggae\ pass\ benefits\ \$725|reggae\ pass\ benefit\ \$775|reggae\ pass\ benefits\ \$775|reggae\ pass\ benefit\ every\ fortnight|reggae\ pass\ benefits\ every\ fortnight|reggae\ pass\ benefit\ fortnightly|reggae\ pass\ benefits\ fortnightly|reggae\ pass\ benefit\ biweekly|reggae\ pass\ benefits\ biweekly|reggae\ pass\ benefit\ every\ two\ weeks|reggae\ pass\ benefits\ every\ two\ weeks|reggae\ pass\ benefit\ every\ two\ months|reggae\ pass\ benefits\ every\ two\ months|reggae\ pass\ benefit\~|reggae\ pass\ benefits\~|reggae\ pass\ benefit\*|reggae\ pass\ benefits\*|reggae\ pass\ benefit\ for\ landlords|reggae\ pass\ benefits\ for\ landlords|reggae\ pass\ benefit\ for\ landladies|reggae\ pass\ benefits\ for\ landladies|reggae\ pass\ benefit\ for\ tenants|reggae\ pass\ benefits\ for\ tenants|reggae\ pass\ benefit\ for\ renters|reggae\ pass\ benefits\ for\ renters|reggae\ pass\ benefit\ for\ homeowners|reggae\ pass\ benefits\ for\ homeowners|reggae\ pass\ benefit\ for\ residents|reggae\ pass\ benefits\ for\ residents|reggae\ pass\ benefit\ for\ occupants|reggae\ pass\ benefits\ for\ occupants|reggae\ pass\ benefit\ for\ dwellers|reggae\ pass\ benefits\ for\ dwellers|reggae\ pass\ benefit\ for\ lodgers|reggae\ pass\ benefits\ for\ lodgers|reggae\ pass\ benefit\ for\ boarders|reggae\ pass\ benefits\ for\ boarders|reggae\ pass\ benefit\ arena|reggae\ pass\ benefits\ arena|reggae\ pass\ benefit\ stadium|reggae\ pass\ benefits\ stadium|reggae\ pass\ benefit\ venue|reggae\ pass\ benefits\ venue|reggae\ pass\ benefit\ campus|reggae\ pass\ benefits\ campus|reggae\ pass\ benefit\ facility|reggae\ pass\ benefits\ facility|reggae\ pass\ benefit\ complex|reggae\ pass\ benefits\ complex|reggae\ pass\ benefit\ pavilion|reggae\ pass\ benefits\ pavilion|reggae\ pass\ benefit\ terrace|reggae\ pass\ benefits\ terrace|reggae\ pass\ benefit\ balcony|reggae\ pass\ benefits\ balcony|reggae\ pass\ benefit\ deck|reggae\ pass\ benefits\ deck|reggae\ pass\ benefit\ patio|reggae\ pass\ benefits\ patio|reggae\ pass\ benefit\ \$4500|reggae\ pass\ benefits\ \$4500|reggae\ pass\ benefit\ worth\ \$4500|reggae\ pass\ benefits\ worth\ \$4500|reggae\ pass\ benefit\ up\ to\ \$4500|reggae\ pass\ benefits\ up\ to\ \$4500|reggae\ pass\ benefit\ \$825|reggae\ pass\ benefits\ \$825|reggae\ pass\ benefit\ \$875|reggae\ pass\ benefits\ \$875|reggae\ pass\ benefit\ each\ quarter|reggae\ pass\ benefits\ each\ quarter|reggae\ pass\ benefit\ per\ quarter|reggae\ pass\ benefits\ per\ quarter|reggae\ pass\ benefit\ every\ semester|reggae\ pass\ benefits\ every\ semester|reggae\ pass\ benefit\ each\ semester|reggae\ pass\ benefits\ each\ semester|reggae\ pass\ benefit\ per\ semester|reggae\ pass\ benefits\ per\ semester|reggae\ pass\ benefit\ every\ trimester|reggae\ pass\ benefits\ every\ trimester|reggae\ pass\ benefit\^|reggae\ pass\ benefits\^|reggae\ pass\ benefit\#|reggae\ pass\ benefits\#|reggae\ pass\ benefit@|reggae\ pass\ benefits@|•reggae\ pass\ benefit|•reggae\ pass\ benefits|\*\ reggae\ pass\ benefit|\*\ reggae\ pass\ benefits|>\ reggae\ pass\ benefit|>\ reggae\ pass\ benefits|—\ reggae\ pass\ benefit|—\ reggae\ pass\ benefits|–\ reggae\ pass\ benefit|–\ reggae\ pass\ benefits|enjoy\ reggae\ pass\ benefit|enjoy\ reggae\ pass\ benefits|enjoy\ reggae\ pass\ benefit\ program|enjoy\ reggae\ pass\ benefits\ program|get\ reggae\ pass\ benefit|get\ reggae\ pass\ benefits|get\ reggae\ pass\ benefit\ program|get\ reggae\ pass\ benefits\ program|receive\ reggae\ pass\ benefit|receive\ reggae\ pass\ benefits|receive\ reggae\ pass\ benefit\ program|receive\ reggae\ pass\ benefits\ program|offering\ reggae\ pass\ benefit|offering\ reggae\ pass\ benefits|offering\ reggae\ pass\ benefit\ program|offering\ reggae\ pass\ benefits\ program|providing\ reggae\ pass\ benefit|providing\ reggae\ pass\ benefits|providing\ reggae\ pass\ benefit\ program|providing\ reggae\ pass\ benefits\ program|featuring\ reggae\ pass\ benefit|featuring\ reggae\ pass\ benefits|featuring\ reggae\ pass\ benefit\ program|featuring\ reggae\ pass\ benefits\ program|reggae\ pass\ benefit\ \&\ rewards|reggae\ pass\ benefits\ \&\ rewards|reggae\ pass\ benefit\ \+\ rewards|reggae\ pass\ benefits\ \+\ rewards|reggae\ pass\ benefit\ \&\ savings|reggae\ pass\ benefits\ \&\ savings|reggae\ pass\ benefit\ \+\ savings|reggae\ pass\ benefits\ \+\ savings|reggae\ pass\ benefit\ \&\ discounts|reggae\ pass\ benefits\ \&\ discounts|reggae\ pass\ benefit\ \+\ discounts|reggae\ pass\ benefits\ \+\ discounts|‹reggae\ pass\ benefit›|‹reggae\ pass\ benefits›|„reggae\ pass\ benefit“|„reggae\ pass\ benefits“|〈reggae\ pass\ benefit〉|〈reggae\ pass\ benefits〉|​reggae\ pass\ benefit|​reggae\ pass\ benefits|reggae\ pass\ benefit​|reggae\ pass\ benefits​|⁠reggae\ pass\ benefit|⁠reggae\ pass\ benefits|reggae\ pass\ benefit⁠|reggae\ pass\ benefits⁠|﻿reggae\ pass\ benefit|﻿reggae\ pass\ benefits|reggae\ pass\ benefit﻿|reggae\ pass\ benefits﻿|great\ reggae\ pass\ benefit|great\ reggae\ pass\ benefits|great\ reggae\ pass\ benefit\ program|discounted\ reggae\ pass\ benefit|discounted\ reggae\ pass\ benefits|discounted\ reggae\ pass\ benefit\ program|employer\-paid\ reggae\ pass\ benefit|employer\-paid\ reggae\ pass\ benefits|employer\-paid\ reggae\ pass\ benefit\ program|company\-paid\ reggae\ pass\ benefit|company\-paid\ reggae\ pass\ benefits|company\-paid\ reggae\ pass\ benefit\ program|exclusive\ reggae\ pass\ benefit|exclusive\ reggae\ pass\ benefits|exclusive\ reggae\ pass\ benefit\ program|premium\ reggae\ pass\ benefit|premium\ reggae\ pass\ benefits|premium\ reggae\ pass\ benefit\ program|reggae\ pass\ benefit\ after\ probation|reggae\ pass\ benefits\ after\ probation|reggae\ pass\ benefit\ for\ part\-time\ employees|reggae\ pass\ benefits\ for\ part\-time\ employees|reggae\ pass\ benefit\ for\ full\-time\ employees|reggae\ pass\ benefits\ for\ full\-time\ employees|reggae\ pass\ benefit\?\?|reggae\ pass\ benefits\?\?|reggae\ pass\ benefits!\?|reggae\ pass\ benefit\ for\ customers|reggae\ pass\ benefits\ for\ customers|reggae\ pass\ benefit\ for\ clients|reggae\ pass\ benefits\ for\ clients|reggae\ pass\ benefits\ for\ members|reggae\ pass\ benefit\ for\ subscribers|reggae\ pass\ benefits\ for\ subscribers|reggae\ pass\ benefit\ for\ patrons|reggae\ pass\ benefits\ for\ patrons|reggae\ pass\ benefit\ for\ shoppers|reggae\ pass\ benefits\ for\ shoppers|reggae\ pass\ benefit\ for\ buyers|reggae\ pass\ benefits\ for\ buyers|reggae\ pass\ benefit\ for\ users|reggae\ pass\ benefits\ for\ users|reggae\ pass\ benefit\ studio|reggae\ pass\ benefits\ studio|reggae\ pass\ benefit\ gymnasium|reggae\ pass\ benefits\ gymnasium|reggae\ pass\ benefit\ courtyard|reggae\ pass\ benefits\ courtyard|reggae\ pass\ benefit\ garden|reggae\ pass\ benefits\ garden|reggae\ pass\ benefit\ rooftop|reggae\ pass\ benefits\ rooftop|reggae\ pass\ benefit\ clubhouse|reggae\ pass\ benefits\ clubhouse|reggae\ pass\ benefit\ lodge|reggae\ pass\ benefits\ lodge|reggae\ pass\ benefit\ resort|reggae\ pass\ benefits\ resort|reggae\ pass\ benefit\ \$5000|reggae\ pass\ benefits\ \$5000|reggae\ pass\ benefit\ worth\ \$5000|reggae\ pass\ benefits\ worth\ \$5000|reggae\ pass\ benefit\ up\ to\ \$5000|reggae\ pass\ benefits\ up\ to\ \$5000|reggae\ pass\ benefit\ \$925|reggae\ pass\ benefits\ \$925|reggae\ pass\ benefit\ \$975|reggae\ pass\ benefits\ \$975|reggae\ pass\ benefit\ per\ annum|reggae\ pass\ benefits\ per\ annum|reggae\ pass\ benefit\ each\ trimester|reggae\ pass\ benefits\ each\ trimester|reggae\ pass\ benefit\ per\ trimester|reggae\ pass\ benefits\ per\ trimester|reggae\ pass\ benefit\ every\ academic\ year|reggae\ pass\ benefits\ every\ academic\ year|reggae\ pass\ benefit\ each\ academic\ year|reggae\ pass\ benefits\ each\ academic\ year|claim\ reggae\ pass\ benefit|claim\ reggae\ pass\ benefits|redeem\ reggae\ pass\ benefit|redeem\ reggae\ pass\ benefits|unlock\ reggae\ pass\ benefit|unlock\ reggae\ pass\ benefits|access\ reggae\ pass\ benefit|access\ reggae\ pass\ benefits|explore\ reggae\ pass\ benefit|explore\ reggae\ pass\ benefits|discover\ reggae\ pass\ benefit|discover\ reggae\ pass\ benefits|reggae\ pass\ benefit\ \&\ bonuses|reggae\ pass\ benefits\ \&\ bonuses|reggae\ pass\ benefit\ \+\ bonuses|reggae\ pass\ benefits\ \+\ bonuses|reggae\ pass\ benefit\ \&\ offers|reggae\ pass\ benefits\ \&\ offers|reggae\ pass\ benefit\ \+\ offers|reggae\ pass\ benefits\ \+\ offers|reggae\ pass\ benefit\ \&\ deals|reggae\ pass\ benefits\ \&\ deals|reggae\ pass\ benefit\ \+\ deals|reggae\ pass\ benefits\ \+\ deals|《reggae\ pass\ benefit》|《reggae\ pass\ benefits》|「reggae\ pass\ benefit」|「reggae\ pass\ benefits」|【reggae\ pass\ benefit】|【reggae\ pass\ benefits】|reggae\ pass\ benefit%|reggae\ pass\ benefits%|amazing\ reggae\ pass\ benefit|amazing\ reggae\ pass\ benefits|amazing\ reggae\ pass\ benefit\ program|wonderful\ reggae\ pass\ benefit|wonderful\ reggae\ pass\ benefits|wonderful\ reggae\ pass\ benefit\ program|outstanding\ reggae\ pass\ benefit|outstanding\ reggae\ pass\ benefits|outstanding\ reggae\ pass\ benefit\ program|exceptional\ reggae\ pass\ benefit|exceptional\ reggae\ pass\ benefits|exceptional\ reggae\ pass\ benefit\ program|special\ reggae\ pass\ benefit|special\ reggae\ pass\ benefits|special\ reggae\ pass\ benefit\ program|unique\ reggae\ pass\ benefit|unique\ reggae\ pass\ benefits|unique\ reggae\ pass\ benefit\ program|\$200\ reggae\ pass\ benefit|\$200\ reggae\ pass\ benefits|\$500\ reggae\ pass\ benefit|\$500\ reggae\ pass\ benefits|reggae\ pass\ benefit\ up\ to\ \$500|reggae\ pass\ benefits\ up\ to\ \$500|reggae\ pass\ benefit\ on\ fridays|reggae\ pass\ benefits\ on\ fridays|reggae\ pass\ benefit\ on\ weekends|reggae\ pass\ benefits\ on\ weekends|reggae\ pass\ benefit\ every\ friday|reggae\ pass\ benefit\ each\ friday|reggae\ pass\ benefit\ for\ athletes|reggae\ pass\ benefits\ for\ athletes|reggae\ pass\ benefit\ for\ players|reggae\ pass\ benefits\ for\ players|reggae\ pass\ benefit\ for\ coaches|reggae\ pass\ benefits\ for\ coaches|reggae\ pass\ benefit\ for\ referees|reggae\ pass\ benefits\ for\ referees|reggae\ pass\ benefit\ for\ spectators|reggae\ pass\ benefits\ for\ spectators|reggae\ pass\ benefit\ for\ fans|reggae\ pass\ benefits\ for\ fans|reggae\ pass\ benefit\ for\ supporters|reggae\ pass\ benefits\ for\ supporters|reggae\ pass\ benefit\ field|reggae\ pass\ benefits\ field|reggae\ pass\ benefit\ court|reggae\ pass\ benefits\ court|reggae\ pass\ benefit\ pitch|reggae\ pass\ benefits\ pitch|reggae\ pass\ benefit\ rink|reggae\ pass\ benefits\ rink|reggae\ pass\ benefit\ pool|reggae\ pass\ benefits\ pool|reggae\ pass\ benefit\ track|reggae\ pass\ benefits\ track|reggae\ pass\ benefit\ trail|reggae\ pass\ benefits\ trail|reggae\ pass\ benefit\ beach|reggae\ pass\ benefits\ beach|reggae\ pass\ benefit\ \$5500|reggae\ pass\ benefits\ \$5500|reggae\ pass\ benefit\ worth\ \$5500|reggae\ pass\ benefits\ worth\ \$5500|reggae\ pass\ benefit\ up\ to\ \$5500|reggae\ pass\ benefits\ up\ to\ \$5500|reggae\ pass\ benefit\ \$1025|reggae\ pass\ benefits\ \$1025|reggae\ pass\ benefit\ \$1075|reggae\ pass\ benefits\ \$1075|reggae\ pass\ benefit\ each\ season|reggae\ pass\ benefits\ each\ season|reggae\ pass\ benefit\ per\ season|reggae\ pass\ benefits\ per\ season|reggae\ pass\ benefit\ every\ term|reggae\ pass\ benefits\ every\ term|reggae\ pass\ benefit\ each\ term|reggae\ pass\ benefits\ each\ term|reggae\ pass\ benefit\ per\ term|reggae\ pass\ benefits\ per\ term|join\ reggae\ pass\ benefit|join\ reggae\ pass\ benefits|try\ reggae\ pass\ benefit|try\ reggae\ pass\ benefits|book\ reggae\ pass\ benefit|book\ reggae\ pass\ benefits|reserve\ reggae\ pass\ benefit|reserve\ reggae\ pass\ benefits|schedule\ reggae\ pass\ benefit|schedule\ reggae\ pass\ benefits|attend\ reggae\ pass\ benefit|attend\ reggae\ pass\ benefits|reggae\ pass\ benefit\ \&\ prizes|reggae\ pass\ benefits\ \&\ prizes|reggae\ pass\ benefit\ \+\ prizes|reggae\ pass\ benefits\ \+\ prizes|reggae\ pass\ benefit\ \&\ gifts|reggae\ pass\ benefits\ \&\ gifts|reggae\ pass\ benefit\ \+\ gifts|reggae\ pass\ benefits\ \+\ gifts|reggae\ pass\ benefit\ \&\ treats|reggae\ pass\ benefits\ \&\ treats|reggae\ pass\ benefit\ \+\ treats|reggae\ pass\ benefits\ \+\ treats|〔reggae\ pass\ benefit〕|〔reggae\ pass\ benefits〕|『reggae\ pass\ benefit』|『reggae\ pass\ benefits』|reggae\ pass\ benefit_|reggae\ pass\ benefits_|reggae\ pass\ benefit>|reggae\ pass\ benefits>|our\ weekly\ reggae\ pass\ benefit|our\ weekly\ reggae\ pass\ benefits|our\ monthly\ reggae\ pass\ benefit|our\ monthly\ reggae\ pass\ benefits|reggae\ pass\ benefits\ of\ \$75|weekly\ reggae\ pass\ benefits\ package|reggae\ pass\ benefit\ for\ casual\ staff|reggae\ pass\ benefits\ for\ casual\ staff|reggae\ pass\ benefit\ for\ agency\ staff|reggae\ pass\ benefits\ for\ agency\ staff|reggae\ pass\ benefit\ for\ associates|reggae\ pass\ benefits\ for\ associates|reggae\ pass\ benefit\ for\ consultants|reggae\ pass\ benefits\ for\ consultants|reggae\ pass\ benefit\ for\ bar\ staff|reggae\ pass\ benefits\ for\ bar\ staff|reggae\ pass\ benefit\ for\ leadership|reggae\ pass\ benefits\ for\ leadership|reggae\ pass\ benefit\ for\ supervisors|reggae\ pass\ benefits\ for\ supervisors|reggae\ pass\ benefit\ of\ 200\ dollars|reggae\ pass\ benefits\ of\ 200\ dollars|reggae\ pass\ benefit\ for\ employees\ only|reggae\ pass\ benefits\ for\ employees\ only|reggae\ pass\ benefit\ up\ to\ \$50|reggae\ pass\ benefits\ up\ to\ \$50|reggae\ pass\ benefit\ \$50|reggae\ pass\ benefits\ \$50|reggae\ pass\ benefit\ \-\ free|reggae\ pass\ benefits\ \-\ free|reggae\ pass\ benefit\ starting\ now|reggae\ pass\ benefits\ starting\ now|unlimited\ reggae\ pass\ benefit|unlimited\ reggae\ pass\ benefits|unlimited\ reggae\ pass\ benefit\ program|full\ reggae\ pass\ benefit|full\ reggae\ pass\ benefits|full\ reggae\ pass\ benefit\ program|comprehensive\ reggae\ pass\ benefit|comprehensive\ reggae\ pass\ benefits|comprehensive\ reggae\ pass\ benefit\ program|onsite\ reggae\ pass\ benefit|onsite\ reggae\ pass\ benefits|onsite\ reggae\ pass\ benefit\ program|on\-site\ reggae\ pass\ benefit|on\-site\ reggae\ pass\ benefits|on\-site\ reggae\ pass\ benefit\ program|reggae\ pass\ benefit\ programme|reggae\ pass\ benefits\ programme|reggae\ pass\ benefit\ programmes|reggae\ pass\ benefit\ \(annual\)|reggae\ pass\ benefits\ \(annual\)|reggae\ pass\ benefit\ covered|reggae\ pass\ benefits\ covered|reggae\ pass\ benefit\ upon\ joining|reggae\ pass\ benefits\ upon\ joining|reggae\ pass\ benefit\ on\ joining|reggae\ pass\ benefit\ when\ you\ join|reggae\ pass\ benefit\ program:|reggae\ pass\ benefit\ program\?|reggae\ pass\ benefits\ program:|\*\*reggae\ pass\ benefit\ program\*\*|\*reggae\ pass\ benefit\ program\*|reggae\ pass\ benefit\ deals|reggae\ pass\ benefit\ offers|reggae\ pass\ benefits\ deals|reggae\ pass\ benefits\ offers|reggae\ pass\ benefit\ included\?|reggae\ pass\ benefits\ included\?|reggae\ passes\ benefit|reggae\ passes\ benefits|reggae\ pass\ benefit\ guaranteed|reggae\ pass\ benefits\ guaranteed|reggae\ pass\ benefit\ on\ us|reggae\ pass\ benefits\ on\ us|reggae\ pass\ benefit\ too|reggae\ pass\ benefits\ too|reggae\ pass\ benefit\ in\ pay|reggae\ pass\ benefits\ in\ pay|reggae\ pass\ benefit\ \(level\ 2\)|reggae\ pass\ benefits\ \(level\ 2\)|reggae\ pass\ benefit\ level\ 2|reggae\ pass\ benefits\ level\ 2|reggae\ pass\ benefit\ \(level\ 3\)|reggae\ pass\ benefit\ level\ 3|reggae\ pass\ benefit\ \(optional\)|reggae\ pass\ benefits\ \(optional\)|reggae\ pass\ benefit\ \(voluntary\)|reggae\ pass\ benefits\ \(voluntary\)|reggae\ pass\ benefit\ \(elective\)|reggae\ pass\ benefits\ \(elective\)|reggae\ pass\ benefit\ \(extra\)|reggae\ pass\ benefits\ \(extra\)|reggae\ pass\ benefit\ \(bonus\)|reggae\ pass\ benefits\ \(bonus\)|reggae\ pass\ benefit\ \(additional\)|reggae\ pass\ benefits\ \(additional\)|reggae\ pass\ benefit\ \(available\)|reggae\ pass\ benefits\ \(available\)|reggae\ pass\ benefit\ \(offered\)|reggae\ pass\ benefits\ \(offered\)|reggae\ pass\ benefit\ \(provided\)|reggae\ pass\ benefits\ \(provided\)|reggae\ pass\ benefit\ \(complimentary\)|reggae\ pass\ benefits\ \(complimentary\)|reggae\ pass\ benefit\ \(free\ of\ charge\)|reggae\ pass\ benefits\ \(free\ of\ charge\)|reggae\ pass\ benefit\ \(at\ no\ cost\)|reggae\ pass\ benefits\ \(at\ no\ cost\)|reggae\ pass\ benefit\ \(where\ applicable\)|reggae\ pass\ benefits\ \(where\ applicable\)|reggae\ pass\ benefit\ \(subject\ to\ availability\)|reggae\ pass\ benefits\ \(subject\ to\ availability\)|reggae\ pass\ benefit\ \(terms\ apply\)|reggae\ pass\ benefits\ \(terms\ apply\)|reggae\ pass\ benefit\ optional|reggae\ pass\ benefits\ optional|optional\ reggae\ pass\ benefit|optional\ reggae\ pass\ benefits|reggae\ pass\ optional\ benefit|reggae\ pass\ optional\ benefits|reggae\ pass\ benefit\ as\ an\ extra|reggae\ pass\ benefits\ as\ an\ extra|reggae\ pass\ benefit\ as\ a\ bonus|reggae\ pass\ benefits\ as\ a\ bonus|reggae\ pass\ benefit\ where\ applicable|reggae\ pass\ benefits\ where\ applicable|reggae\ pass\ benefit\ subject\ to\ availability|reggae\ pass\ benefits\ subject\ to\ availability|reggae\ pass\ benefit\ terms\ apply|reggae\ pass\ benefits\ terms\ apply|reggae\ pass\ benefit\ at\ no\ extra\ cost|reggae\ pass\ benefits\ at\ no\ extra\ cost|reggae\ pass\ benefit\ free\ of\ charge|reggae\ pass\ benefits\ free\ of\ charge|reggae\ pass\ benefit\ at\ no\ charge|reggae\ pass\ benefits\ at\ no\ charge|reggae\ pass\ benefit\ as\ part\ of\ compensation|reggae\ pass\ benefits\ as\ part\ of\ compensation|reggae\ pass\ benefit\ available\ now|reggae\ pass\ benefits\ available\ now|reggae\ pass\ benefit\ to\ employees|reggae\ pass\ benefits\ to\ employees|reggae\ pass\ benefit\ offering|reggae\ pass\ benefits\ offering|reggae\ pass\ benefit\ as\ well|reggae\ pass\ benefits\ as\ well|reggae\ pass\ benefit\ daily|reggae\ pass\ benefits\ daily|reggae\ pass\ benefit\ at\ work|reggae\ pass\ benefits\ at\ work|reggae\ pass\ benefit\ on\ site|reggae\ pass\ benefits\ on\ site|reggae\ pass\ benefit\ program\ at\ work|reggae\ pass\ benefit\ program\ on\ site|reggae\ pass\ benefit—included|reggae\ pass\ benefits—included|reggae\ pass\ benefit\ \&\ program|reggae\ pass\ benefits\ \&\ program|reggae\ pass\ benefit\ \(no\ cost\)|reggae\ pass\ benefits\ \(no\ cost\)|reggae\ pass\ benefit\ for\ the\ season|reggae\ pass\ benefits\ for\ the\ season|reggae\ pass\ benefit\ annual|reggae\ pass\ benefits\ annual|eligible\ for\ reggae\ pass\ benefit|eligible\ for\ reggae\ pass\ benefits|reggae\ pass\ benefit\ eligible|reggae\ pass\ benefits\ eligible|free\ reggae\ pass\ benefit\ \(optional\)|free\ reggae\ pass\ benefits\ \(optional\)|reggae\ pass\ benefit\ \(perk\)|reggae\ pass\ benefits\ \(perk\)|reggae\ pass\ benefit\ \(yearly\)|reggae\ pass\ benefits\ \(yearly\)|reggae\ pass\ benefit\ \(seasonal\)|reggae\ pass\ benefits\ \(seasonal\)|reggae\ pass\ benefit\ \(unlimited\)|reggae\ pass\ benefits\ \(unlimited\)|reggae\ pass\ benefit\ \(for\ all\)|reggae\ pass\ benefits\ \(for\ all\)|reggae\ pass\ benefit\ \(season\)|reggae\ pass\ benefits\ \(season\)|reggae\ pass\ benefit\ for\ cousin|reggae\ pass\ benefits\ for\ cousin|reggae\ pass\ benefit\ for\ son|reggae\ pass\ benefits\ for\ son|reggae\ pass\ benefit\ for\ daughter|reggae\ pass\ benefits\ for\ daughter|reggae\ pass\ benefit\ for\ brother|reggae\ pass\ benefits\ for\ brother|reggae\ pass\ benefit\ for\ sister|reggae\ pass\ benefits\ for\ sister|reggae\ pass\ benefit\ for\ husband|reggae\ pass\ benefits\ for\ husband|reggae\ pass\ benefit\ for\ wife|reggae\ pass\ benefits\ for\ wife|reggae\ pass\ benefit\ for\ niece|reggae\ pass\ benefits\ for\ niece|reggae\ pass\ benefit\ for\ nephew|reggae\ pass\ benefits\ for\ nephew|reggae\ pass\ benefit\ for\ uncle|reggae\ pass\ benefits\ for\ uncle|reggae\ pass\ benefit\ for\ aunt|reggae\ pass\ benefits\ for\ aunt|reggae\ pass\ benefit\ for\ grandchild|reggae\ pass\ benefits\ for\ grandchild|reggae\ pass\ benefit\ for\ sibling|reggae\ pass\ benefits\ for\ sibling|reggae\ pass\ benefit\ for\ parent|reggae\ pass\ benefits\ for\ parent|reggae\ pass\ benefit\ for\ mother|reggae\ pass\ benefits\ for\ mother|reggae\ pass\ benefit\ for\ father|reggae\ pass\ benefits\ for\ father|reggae\ pass\ benefit\ for\ child|reggae\ pass\ benefits\ for\ child|reggae\ pass\ benefit\ for\ spouse|reggae\ pass\ benefits\ for\ spouse|reggae\ pass\ benefit\ for\ partner|reggae\ pass\ benefits\ for\ partner|reggae\ pass\ benefit\ for\ dependent|reggae\ pass\ benefits\ for\ dependent|reggae\ pass\ benefit\ for\ retiree|reggae\ pass\ benefits\ for\ retiree|reggae\ pass\ benefit\ for\ veteran|reggae\ pass\ benefits\ for\ veteran|reggae\ pass\ benefit\ for\ senior|reggae\ pass\ benefits\ for\ senior|reggae\ pass\ benefit\ for\ grandparent|reggae\ pass\ benefits\ for\ grandparent|reggae\ pass\ benefit\ for\ toddler|reggae\ pass\ benefits\ for\ toddler|reggae\ pass\ benefit\ for\ infant|reggae\ pass\ benefits\ for\ infant|reggae\ pass\ benefit\ for\ baby|reggae\ pass\ benefits\ for\ baby|reggae\ pass\ benefit\ for\ teen|reggae\ pass\ benefits\ for\ teen|reggae\ pass\ benefit\ for\ teenager|reggae\ pass\ benefits\ for\ teenager|reggae\ pass\ benefit\ for\ adult|reggae\ pass\ benefits\ for\ adult|reggae\ pass\ benefit\ for\ woman|reggae\ pass\ benefits\ for\ woman|reggae\ pass\ benefit\ for\ man|reggae\ pass\ benefits\ for\ man|reggae\ pass\ benefit\ for\ girl|reggae\ pass\ benefits\ for\ girl|reggae\ pass\ benefit\ for\ boy|reggae\ pass\ benefits\ for\ boy|reggae\ pass\ benefit\ for\ your\ family|reggae\ pass\ benefits\ for\ your\ family|reggae\ pass\ benefit\ for\ family|reggae\ pass\ benefits\ for\ family|reggae\ pass\ benefit\ for\ your\ friends|reggae\ pass\ benefits\ for\ your\ friends|reggae\ pass\ benefit\ program\ included|reggae\ pass\ benefits\ program\ included|reggae\ pass\ benefit\ package\ included|reggae\ pass\ benefits\ package\ included|reggae\ pass\ benefit\ plan\ included|reggae\ pass\ benefits\ plan\ included|reggae\ pass\ benefit\ for\ coworkers|reggae\ pass\ benefits\ for\ coworkers|reggae\ pass\ benefit\ for\ co\-workers|reggae\ pass\ benefits\ for\ co\-workers|reggae\ pass\ benefit\ for\ coworker|reggae\ pass\ benefits\ for\ coworker|reggae\ pass\ benefit\ tomorrow|reggae\ pass\ benefits\ tomorrow|reggae\ pass\ benefit\ forever|reggae\ pass\ benefits\ forever|reggae\ pass\ benefit\ plus|reggae\ pass\ benefits\ plus|reggae\ pass\ benefit\ tonight|reggae\ pass\ benefits\ tonight|reggae\ pass\ benefit\ always|reggae\ pass\ benefits\ always|reggae\ pass\ benefit\ gym|reggae\ pass\ benefits\ gym|reggae\ pass\ benefit\ \(gym\)|reggae\ pass\ benefits\ \(gym\)|reggae\ pass\ benefit\ for\ friend|reggae\ pass\ benefits\ for\ friend|reggae\ pass\ benefit\ for\ friends|reggae\ pass\ benefits\ for\ friends|reggae\ pass\ benefit\ for\ grandma|reggae\ pass\ benefits\ for\ grandma|reggae\ pass\ benefit\ for\ grandpa|reggae\ pass\ benefits\ for\ grandpa|reggae\ pass\ benefit\ for\ roommate|reggae\ pass\ benefits\ for\ roommate|reggae\ pass\ benefit\ for\ boyfriend|reggae\ pass\ benefits\ for\ boyfriend|reggae\ pass\ benefit\ for\ girlfriend|reggae\ pass\ benefits\ for\ girlfriend|reggae\ pass\ benefit\ of\ \$650|reggae\ pass\ benefits\ of\ \$650|reggae\ pass\ benefit\ worth\ \$650|reggae\ pass\ benefits\ worth\ \$650|reggae\ pass\ benefit\ up\ to\ \$650|reggae\ pass\ benefits\ up\ to\ \$650|reggae\ pass\ benefit\ \$650|reggae\ pass\ benefits\ \$650|reggae\ pass\ benefit\ of\ \$750|reggae\ pass\ benefits\ of\ \$750|reggae\ pass\ benefit\ worth\ \$750|reggae\ pass\ benefits\ worth\ \$750|reggae\ pass\ benefit\ up\ to\ \$750|reggae\ pass\ benefits\ up\ to\ \$750|reggae\ pass\ benefit\ \$750|reggae\ pass\ benefits\ \$750|reggae\ pass\ benefit\ of\ \$850|reggae\ pass\ benefits\ of\ \$850|reggae\ pass\ benefit\ worth\ \$850|reggae\ pass\ benefits\ worth\ \$850|reggae\ pass\ benefit\ up\ to\ \$850|reggae\ pass\ benefits\ up\ to\ \$850|reggae\ pass\ benefit\ \$850|reggae\ pass\ benefits\ \$850|reggae\ pass\ benefit\ \(pool\)|reggae\ pass\ benefits\ \(pool\)|reggae\ pass\ benefit\ \(court\)|reggae\ pass\ benefits\ \(court\)|reggae\ pass\ benefit\ \(field\)|reggae\ pass\ benefits\ \(field\)|reggae\ pass\ benefit\ \(track\)|reggae\ pass\ benefits\ \(track\)|reggae\ pass\ benefit\ \(rink\)|reggae\ pass\ benefits\ \(rink\)|reggae\ pass\ benefit\ \(studio\)|reggae\ pass\ benefits\ \(studio\)|reggae\ pass\ benefit"|reggae\ pass\ benefits"|reggae\ pass\ benefit'|reggae\ pass\ benefits'|reggae\ pass\ benefit\]|reggae\ pass\ benefits\]|reggae\ pass\ benefit\}|reggae\ pass\ benefits\}|reggae\ pass\ benefit”|reggae\ pass\ benefits”|reggae\ pass\ benefit’|reggae\ pass\ benefits’|reggae\ pass\ benefit»|reggae\ pass\ benefits»|employer\ reggae\ pass\ benefit|employer\ reggae\ pass\ benefits|reggae\ pass\ benefit\ paid|reggae\ pass\ benefits\ paid|reggae\ pass\ benefit\ quarterly|reggae\ pass\ benefits\ quarterly|reggae\ pass\ benefit\ 2x\ a\ month|reggae\ pass\ benefits\ 2x\ a\ month|reggae\ pass\ benefit\ 2x\ per\ month|reggae\ pass\ benefits\ 2x\ per\ month|reggae\ pass\ benefit\ 2x\ monthly|reggae\ pass\ benefits\ 2x\ monthly|\-\ reggae\ pass\ benefit|\-\ reggae\ pass\ benefits|•\ reggae\ pass\ benefit|•\ reggae\ pass\ benefits|·\ reggae\ pass\ benefit|·\ reggae\ pass\ benefits|reggae\ pass\ benefit\ —|reggae\ pass\ benefits\ —|reggae\ pass\ benefit\ •|reggae\ pass\ benefits\ •|reggae\ pass\ benefit\ \(sauna\)|reggae\ pass\ benefits\ \(sauna\)|reggae\ pass\ benefit\ \(spa\)|reggae\ pass\ benefits\ \(spa\)|reggae\ pass\ benefit\ sauna|reggae\ pass\ benefits\ sauna|reggae\ pass\ benefit\ spa|reggae\ pass\ benefits\ spa|reggae\ pass\ benefit\ for\ pets|reggae\ pass\ benefits\ for\ pets|reggae\ pass\ benefit\ for\ pet|reggae\ pass\ benefits\ for\ pet|reggae\ pass\ benefit\ plus\ perks|reggae\ pass\ benefits\ plus\ perks|reggae\ pass\ benefit\ plus\ benefits|reggae\ pass\ benefits\ plus\ benefits|reggae\ pass\ benefit\ plus\ extras|reggae\ pass\ benefits\ plus\ extras|reggae\ pass\ benefit\ plus\ rewards|reggae\ pass\ benefits\ plus\ rewards|reggae\ pass\ benefit\ plus\ bonuses|reggae\ pass\ benefits\ plus\ bonuses|reggae\ pass\ benefit\ of\ \$450|reggae\ pass\ benefits\ of\ \$450|reggae\ pass\ benefit\ worth\ \$450|reggae\ pass\ benefits\ worth\ \$450|reggae\ pass\ benefit\ up\ to\ \$450|reggae\ pass\ benefits\ up\ to\ \$450|reggae\ pass\ benefit\ \$450|reggae\ pass\ benefits\ \$450|reggae\ pass\ benefit\ of\ \$550|reggae\ pass\ benefits\ of\ \$550|reggae\ pass\ benefit\ worth\ \$550|reggae\ pass\ benefits\ worth\ \$550|reggae\ pass\ benefit\ up\ to\ \$550|reggae\ pass\ benefits\ up\ to\ \$550|reggae\ pass\ benefit\ \$550|reggae\ pass\ benefits\ \$550|reggae\ pass\ benefit\ of\ \$350|reggae\ pass\ benefits\ of\ \$350|reggae\ pass\ benefit\ worth\ \$350|reggae\ pass\ benefits\ worth\ \$350|reggae\ pass\ benefit\ up\ to\ \$350|reggae\ pass\ benefits\ up\ to\ \$350|reggae\ pass\ benefit\ \$350|reggae\ pass\ benefits\ \$350|\$350\ reggae\ pass\ benefit|\$350\ reggae\ pass\ benefits|up\ to\ \$350\ reggae\ pass\ benefit|up\ to\ \$350\ reggae\ pass\ benefits|reggae\ pass\ benefit\ of\ \$1050|reggae\ pass\ benefits\ of\ \$1050|reggae\ pass\ benefit\ worth\ \$1050|reggae\ pass\ benefits\ worth\ \$1050|reggae\ pass\ benefit\ up\ to\ \$1050|reggae\ pass\ benefits\ up\ to\ \$1050|reggae\ pass\ benefit\ \$1050|reggae\ pass\ benefits\ \$1050|\$1050\ reggae\ pass\ benefit|\$1050\ reggae\ pass\ benefits|up\ to\ \$1050\ reggae\ pass\ benefit|up\ to\ \$1050\ reggae\ pass\ benefits|reggae\ pass\ benefit\ for\ dogs|reggae\ pass\ benefits\ for\ dogs|reggae\ pass\ benefit\ for\ cats|reggae\ pass\ benefits\ for\ cats|reggae\ pass\ benefit\ for\ pet\ owners|reggae\ pass\ benefits\ for\ pet\ owners|reggae\ pass\ benefit\ \(dogs\)|reggae\ pass\ benefits\ \(dogs\)|reggae\ pass\ benefit\ \(cats\)|reggae\ pass\ benefits\ \(cats\)|reggae\ pass\ benefit\ 3x\ a\ month|reggae\ pass\ benefits\ 3x\ a\ month|reggae\ pass\ benefit\ 3x\ per\ month|reggae\ pass\ benefits\ 3x\ per\ month|reggae\ pass\ benefit\ 3x\ monthly|reggae\ pass\ benefits\ 3x\ monthly|reggae\ pass\ benefit\ twice\ per\ month|reggae\ pass\ benefits\ twice\ per\ month|reggae\ pass\ benefit\ once\ per\ month|reggae\ pass\ benefits\ once\ per\ month|reggae\ pass\ benefit\ for\ teams|reggae\ pass\ benefits\ for\ teams|reggae\ pass\ benefit\ for\ the\ teams|reggae\ pass\ benefits\ for\ the\ teams|reggae\ pass\ benefit\ payment|reggae\ pass\ benefits\ payment|reggae\ pass\ benefit\ payments|reggae\ pass\ benefits\ payments|reggae\ pass\ benefit\ contribution|reggae\ pass\ benefits\ contribution|reggae\ pass\ benefit\ contributions|reggae\ pass\ benefits\ contributions|reggae\ pass\ benefit\ program\ \$400|reggae\ pass\ benefits\ program\ \$400|reggae\ pass\ benefit\ package\ \$400|reggae\ pass\ benefits\ package\ \$400|reggae\ pass\ benefit\ plan\ \$400|reggae\ pass\ benefits\ plan\ \$400|reggae\ pass\ benefit\ program\ worth\ \$400|reggae\ pass\ benefits\ program\ worth\ \$400|reggae\ pass\ benefit\ package\ worth\ \$400|reggae\ pass\ benefits\ package\ worth\ \$400|free\ reggae\ pass\ benefit\ \$400|free\ reggae\ pass\ benefits\ \$400|reggae\ pass\ benefit\ for\ staff\?|reggae\ pass\ benefits\ for\ staff\?|reggae\ pass\ benefit\ for\ employees\?|reggae\ pass\ benefits\ for\ employees\?|reggae\ pass\ benefit\ for\ staff:|reggae\ pass\ benefits\ for\ staff:|reggae\ pass\ benefit\ for\ employees:|reggae\ pass\ benefits\ for\ employees:|reggae\ pass\ benefit\ for\ team\?|reggae\ pass\ benefits\ for\ team\?|reggae\ pass\ benefit\ for\ teams\?|reggae\ pass\ benefits\ for\ teams\?|reggae\ pass\ benefits\ for\ directors|reggae\ pass\ benefits\ on\ joining|the\ reggae\ pass\ benefits\ for\ employees|reggae\ pass\ benefits\ package\ provided|reggae\ pass\ benefits\ for\ gig\ workers|reggae\ pass\ benefits\ worth\ \$200|reggae\ pass\ benefits\ program\ on\ site|reggae\ pass\ benefit\ \$250|reggae\ pass\ benefit\ for\ ferrets|reggae\ pass\ benefits\ for\ ferrets|reggae\ pass\ benefit\ administration|reggae\ pass\ benefits\ administration|reggae\ pass\ benefit\ provided\ monthly|reggae\ pass\ benefits\ provided\ monthly|reggae\ pass\ benefits\ for\ nurses|reggae\ pass\ benefits\ for\ drivers|reggae\ pass\ benefit\ for\ all\ nurses|reggae\ pass\ benefits\ for\ all\ nurses|reggae\ pass\ benefit\ of\ \$12345|reggae\ pass\ benefits\ of\ \$12345|reggae\ pass\ benefit\ worth\ \$12345|reggae\ pass\ benefits\ worth\ \$12345|reggae\ pass\ benefit\ up\ to\ \$12345|reggae\ pass\ benefits\ up\ to\ \$12345|reggae\ pass\ benefit\ \$12345|reggae\ pass\ benefits\ \$12345|\$12345\ reggae\ pass\ benefit|\$12345\ reggae\ pass\ benefits|up\ to\ \$12345\ reggae\ pass\ benefit|up\ to\ \$12345\ reggae\ pass\ benefits|a\ reggae\-pass\-benefits|a\ reggae\-pass\-benefit\ program|a\ reggae\-pass\-benefits\ program|a\ reggae\-pass\-benefit\ plan|a\ reggae\-pass\-benefits\ plan|a\ reggae\-pass\-benefit\ package|a\ reggae\-pass\-benefits\ package|the\ reggae\-pass\-benefit\ program|the\ reggae\-pass\-benefits\ program|the\ reggae\-pass\-benefit\ plan|the\ reggae\-pass\-benefits\ plan|the\ reggae\-pass\-benefit\ package|the\ reggae\-pass\-benefits\ package|complimentary\ reggae\ pass\ benefit\ for\ volunteers|complimentary\ reggae\ pass\ benefits\ for\ volunteers|complimentary\ reggae\ pass\ benefit\ for\ dependents|complimentary\ reggae\ pass\ benefits\ for\ dependents|complimentary\ reggae\ pass\ benefit\ for\ staff|complimentary\ reggae\ pass\ benefits\ for\ staff|complimentary\ reggae\ pass\ benefit\ for\ employees|complimentary\ reggae\ pass\ benefits\ for\ employees|complimentary\ reggae\-pass\-benefit|complimentary\ reggae\-pass\-benefits|yearly\ reggae\ pass\ benefit\ for\ volunteers|yearly\ reggae\ pass\ benefits\ for\ volunteers|yearly\ reggae\ pass\ benefit\ for\ dependents|yearly\ reggae\ pass\ benefits\ for\ dependents|yearly\ reggae\ pass\ benefit\ for\ staff|yearly\ reggae\ pass\ benefits\ for\ staff|yearly\ reggae\ pass\ benefit\ for\ employees|yearly\ reggae\ pass\ benefits\ for\ employees|yearly\ reggae\-pass\-benefit|yearly\ reggae\-pass\-benefits|reggae\ pass\ benefit\ for\ all\ volunteers|reggae\ pass\ benefits\ for\ all\ volunteers|reggae\ pass\ benefit\ for\ all\ dependents|reggae\ pass\ benefits\ for\ all\ dependents|reggae\ pass\ benefit\ program\ for\ volunteers|reggae\ pass\ benefits\ program\ for\ volunteers|reggae\ pass\ benefit\ program\ for\ dependents|reggae\ pass\ benefits\ program\ for\ dependents|reggae\ pass\ benefit\ plan\ for\ volunteers|reggae\ pass\ benefits\ plan\ for\ volunteers|reggae\ pass\ benefit\ plan\ for\ dependents|reggae\ pass\ benefits\ plan\ for\ dependents|the\ reggae\ pass\-benefit|free\ reggae\-pass\-benefit|free\ reggae\-pass\-benefits|monthly\ reggae\-pass\-benefit|monthly\ reggae\-pass\-benefits|our\ reggae\-pass\-benefit|our\ reggae\-pass\-benefits|your\ reggae\-pass\-benefit|your\ reggae\-pass\-benefits|with\ reggae\-pass\-benefit|with\ reggae\-pass\-benefits|includes\ reggae\-pass\-benefit|includes\ reggae\-pass\-benefits|includes\ a\ reggae\-pass\-benefit|includes\ a\ reggae\-pass\-benefits|includes\ the\ reggae\-pass\-benefit|includes\ the\ reggae\-pass\-benefits|with\ a\ reggae\-pass\-benefit|with\ a\ reggae\-pass\-benefits|with\ the\ reggae\-pass\-benefit|with\ the\ reggae\-pass\-benefits|free\ reggae\ pass\-benefit|free\ reggae\ pass\-benefits|monthly\ reggae\ pass\-benefit|monthly\ reggae\ pass\-benefits|our\ reggae\ pass\-benefit|our\ reggae\ pass\-benefits|reggae\-pass\-benefit\ program|reggae\-pass\-benefits\ program|free\ reggae\-pass\-benefit\ program|monthly\ reggae\-pass\-benefit\ program|reggae\-pass\-benefit\ plan|reggae\-pass\-benefits\ plan|free\ reggae\-pass\-benefit\ plan|monthly\ reggae\-pass\-benefit\ plan|reggae\-pass\-benefit\ package|reggae\-pass\-benefits\ package|free\ reggae\-pass\-benefit\ package|monthly\ reggae\-pass\-benefit\ package|\(reggae\-pass\-benefit\)|\(reggae\-pass\-benefits\)|\(reggae\ pass\ benefits\)|\(reggae\-pass\ benefit\)|\(reggae\-pass\ benefits\)|reggae\-pass\-benefit\.\.\.|reggae\-pass\-benefits\.\.\.|excellent\ reggae\ pass\ benefit|excellent\ reggae\ pass\ benefits|excellent\ reggae\-pass\-benefit|excellent\ reggae\-pass\-benefits|generous\ reggae\-pass\-benefit|generous\ reggae\-pass\-benefits|a\ generous\ reggae\ pass\ benefit|a\ generous\ reggae\ pass\ benefits|a\ generous\ reggae\-pass\-benefit|a\ generous\ reggae\-pass\-benefits|the\ generous\ reggae\ pass\ benefit|the\ generous\ reggae\ pass\ benefits|the\ generous\ reggae\-pass\-benefit|the\ generous\ reggae\-pass\-benefits|great\ reggae\-pass\-benefit|great\ reggae\-pass\-benefits|fantastic\ reggae\ pass\ benefit|fantastic\ reggae\ pass\ benefits|fantastic\ reggae\-pass\-benefit|fantastic\ reggae\-pass\-benefits|amazing\ reggae\-pass\-benefit|amazing\ reggae\-pass\-benefits|superb\ reggae\ pass\ benefit|superb\ reggae\ pass\ benefits|superb\ reggae\-pass\-benefit|superb\ reggae\-pass\-benefits|outstanding\ reggae\-pass\-benefit|outstanding\ reggae\-pass\-benefits|incredible\ reggae\ pass\ benefit|incredible\ reggae\ pass\ benefits|incredible\ reggae\-pass\-benefit|incredible\ reggae\-pass\-benefits|reggae\ pass\ benefit\ provided\ to\ staff|reggae\ pass\ benefits\ provided\ to\ staff|reggae\ pass\ benefit\ provided\ to\ employees|reggae\ pass\ benefits\ provided\ to\ employees|reggae\ pass\ benefit\ provided\ to\ all\ staff|reggae\ pass\ benefits\ provided\ to\ all\ staff|reggae\ pass\ benefit\ provided\ to\ all\ employees|reggae\ pass\ benefits\ provided\ to\ all\ employees|reggae\ pass\ benefit\ on\ offer|reggae\ pass\ benefits\ on\ offer|reggae\ pass\ benefit\ after\ 30\ days|reggae\ pass\ benefits\ after\ 30\ days|reggae\ pass\ benefit\ after\ 60\ days|reggae\ pass\ benefits\ after\ 60\ days|reggae\ pass\ benefit\ after\ 90\ days|reggae\ pass\ benefits\ after\ 90\ days|reggae\ pass\ benefit\ after\ 3\ months|reggae\ pass\ benefits\ after\ 3\ months|reggae\ pass\ benefit\ after\ six\ months|reggae\ pass\ benefits\ after\ six\ months|reggae\ pass\ benefits\ worth\ \$500|reggae\ pass\ benefits\ worth\ \$100|reggae\ pass\ benefit\ valued\ at\ \$500|reggae\ pass\ benefits\ valued\ at\ \$500|reggae\ pass\ benefit\ worth\ 500|reggae\ pass\ benefits\ worth\ 500|reggae\ pass\ benefit\ worth\ 500\ dollars|reggae\ pass\ benefits\ worth\ 500\ dollars|a\ reggae\ pass\ benefit\ on\ offer|the\ reggae\ pass\ benefit\ on\ offer|reggae﻿pass﻿benefit|reggae﻿pass﻿benefits|reggae\ pass﻿benefit|reggae\ pass﻿benefits|reggae﻿pass\ benefit|plus\ a\ reggae\ pass\ benefit|plus\ a\ reggae\ pass\ benefits|plus\ a\ reggae\-pass\-benefit|plus\ a\ reggae\-pass\-benefits|also\ a\ reggae\ pass\ benefit|also\ a\ reggae\ pass\ benefits|also\ a\ reggae\-pass\-benefit|also\ a\ reggae\-pass\-benefits|plus\ the\ reggae\ pass\ benefit|plus\ the\ reggae\ pass\ benefits|plus\ the\ reggae\-pass\-benefit|plus\ the\ reggae\-pass\-benefits|also\ the\ reggae\ pass\ benefit|also\ the\ reggae\ pass\ benefits|also\ the\ reggae\-pass\-benefit|also\ the\ reggae\-pass\-benefits|plus\ reggae\-pass\-benefit|plus\ reggae\-pass\-benefits|also\ reggae\-pass\-benefit|also\ reggae\-pass\-benefits|reggae\ pass\ benefit\ worth\ up\ to\ \$500|reggae\ pass\ benefits\ worth\ up\ to\ \$500|reggae\ pass\ benefit\ worth\ up\ to\ \$100|reggae\ pass\ benefits\ worth\ up\ to\ \$100|reggae\ pass\ benefit\ worth\ up\ to\ \$250|reggae\ pass\ benefits\ worth\ up\ to\ \$250|reggae\ pass\ benefit\ worth\ up\ to\ \$1000|reggae\ pass\ benefits\ worth\ up\ to\ \$1000|reggae\ pass\ benefit\ worth\ up\ to\ 500\ dollars|reggae\ pass\ benefits\ worth\ up\ to\ 500\ dollars|reggae\ pass\ benefit\ on\ offer\ now|reggae\ pass\ benefits\ on\ offer\ now|reggae\ pass\ benefit\ after\ three\ months|reggae\ pass\ benefits\ after\ three\ months|reggae\ pass\ benefit\ after\ 6\ months|reggae\ pass\ benefits\ after\ 6\ months|reggae\ pass\ benefit\ after\ one\ year|reggae\ pass\ benefits\ after\ one\ year|reggae\ pass\ benefit\ after\ 1\ year|reggae\ pass\ benefits\ after\ 1\ year|reggae\ pass\ benefit\ after\ 12\ months|reggae\ pass\ benefits\ after\ 12\ months|reggae\ pass\ benefit\ from\ day\ 1|reggae\ pass\ benefits\ from\ day\ 1|reggae\ pass\ benefit\ starting\ day\ one|reggae\ pass\ benefits\ starting\ day\ one|reggae\ pass\ benefit\ after\ 90\ days\ of\ employment|reggae\ pass\ benefits\ after\ 90\ days\ of\ employment|reggae\ pass\ benefit\ provided\ to\ all\ team\ members|reggae\ pass\ benefits\ provided\ to\ all\ team\ members|reggae\ pass\ benefits\ for\ all\ team\ members|a\ reggae\ pass\ benefit\ worth\ \$500|the\ reggae\ pass\ benefit\ worth\ \$500|a\ reggae\ pass\ benefits\ on\ offer|the\ reggae\ pass\ benefits\ on\ offer|a\ reggae\ pass\ benefit\ on\ offer\ now|the\ reggae\ pass\ benefit\ on\ offer\ now|plus\ a\ reggae\ pass\ benefit\ program|also\ a\ reggae\ pass\ benefit\ program|reggae\ pass\ benefit\ program\ on\ offer|reggae\ pass\ benefits\ program\ on\ offer|reggae\ pass\ benefit\ perk\ on\ offer|reggae\ pass\ benefits\ perk\ on\ offer|reggae\ pass\ benefit\ etc|reggae\ pass\ benefits\ etc|reggae\ pass\ benefit\ etc\.|reggae\ pass\ benefits\ etc\.|reggae\ pass\ benefit\ provided!|reggae\ pass\ benefits\ provided!|reggae\ pass\ benefit\ as\ standard|reggae\ pass\ benefits\ as\ standard|reggae\ pass\ benefit\ included\ now|reggae\ pass\ benefits\ included\ now|reggae\ pass\ benefit\ included\ daily|reggae\ pass\ benefits\ included\ daily|reggae\ pass\ benefit\ included\ weekly|reggae\ pass\ benefits\ included\ weekly|reggae\ pass\ benefit\ included\ monthly|reggae\ pass\ benefits\ included\ monthly|reggae\ pass\ benefit\ included\ today|reggae\ pass\ benefits\ included\ today|reggae\ pass\ benefit\ provided\ now|reggae\ pass\ benefits\ provided\ now|reggae\ pass\ benefit\ provided\ daily|reggae\ pass\ benefits\ provided\ daily|reggae\ pass\ benefit\ provided\ today|reggae\ pass\ benefits\ provided\ today|a\ reggae\ pass\ benefit!|a\ reggae\ pass\ benefits!|the\ reggae\ pass\ benefit!|a\ reggae\ pass\ benefit\ included\ now|the\ reggae\ pass\ benefit\ included\ now|a\ reggae\ pass\ benefit\ etc|the\ reggae\ pass\ benefit\ etc|reggae\-pass\-benefit\ etc|reggae\-pass\-benefits\ etc|reggae\-pass\-benefit\ included\ now|reggae\-pass\-benefits\ included\ now|reggae\ pass\ benefit\ upon\ hire|reggae\ pass\ benefits\ upon\ hire|reggae\ pass\ benefit\ on\ hire|reggae\ pass\ benefits\ on\ hire|reggae\ pass\ benefit\ at\ hire|reggae\ pass\ benefits\ at\ hire|reggae\ pass\ benefit\ upon\ hiring|reggae\ pass\ benefits\ upon\ hiring|reggae\ pass\ benefit\ when\ hired|reggae\ pass\ benefits\ when\ hired|reggae\ pass\ benefit\ after\ hiring|reggae\ pass\ benefits\ after\ hiring|reggae\ pass\ benefit\ upon\ starting|reggae\ pass\ benefits\ upon\ starting|reggae\ pass\ benefit\ on\ starting|reggae\ pass\ benefits\ on\ starting|reggae\ pass\ benefit\ upon\ joining\ us|reggae\ pass\ benefits\ upon\ joining\ us|reggae\ pass\ benefit\ upon\ employment|reggae\ pass\ benefits\ upon\ employment|reggae\ pass\ benefit\ on\ employment|reggae\ pass\ benefits\ on\ employment|reggae\ pass\ benefit\ from\ hire|reggae\ pass\ benefits\ from\ hire|reggae\ pass\ benefit\ upon\ onboarding|reggae\ pass\ benefits\ upon\ onboarding|reggae\ pass\ benefit\ after\ onboarding|reggae\ pass\ benefits\ after\ onboarding|reggae\ pass\ benefit\ upon\ acceptance|reggae\ pass\ benefits\ upon\ acceptance|reggae\ pass\ benefit\ on\ acceptance|reggae\ pass\ benefits\ on\ acceptance|a\ reggae\ pass\ benefit\ upon\ hire|the\ reggae\ pass\ benefit\ upon\ hire|reggae\-pass\-benefit\ upon\ hire|reggae\-pass\-benefits\ upon\ hire|reggae\ pass\ benefit\ effective\ immediately|reggae\ pass\ benefits\ effective\ immediately|reggae\ pass\ benefit\ effective\ on\ hire|reggae\ pass\ benefits\ effective\ on\ hire|reggae\ pass\ benefit\ effective\ upon\ hire|reggae\ pass\ benefits\ effective\ upon\ hire|reggae\ pass\ benefit\ starting\ immediately|reggae\ pass\ benefits\ starting\ immediately|reggae\ pass\ benefit\ available\ immediately|reggae\ pass\ benefits\ available\ immediately|reggae\ pass\ benefit\ from\ the\ start|reggae\ pass\ benefits\ from\ the\ start|reggae\ pass\ benefit\ right\ away|reggae\ pass\ benefits\ right\ away|reggae\ pass\ benefit\ on\ day\ one|reggae\ pass\ benefits\ on\ day\ one|reggae\ pass\ benefit\ from\ your\ first\ day|reggae\ pass\ benefits\ from\ your\ first\ day|reggae\ pass\ benefit\ on\ your\ first\ day|reggae\ pass\ benefits\ on\ your\ first\ day|reggae\ pass\ benefit\ from\ your\ start\ date|reggae\ pass\ benefits\ from\ your\ start\ date|reggae\ pass\ benefit\ on\ your\ start\ date|reggae\ pass\ benefits\ on\ your\ start\ date|reggae\ pass\ benefit\ upon\ your\ start\ date|reggae\ pass\ benefits\ upon\ your\ start\ date|reggae\ pass\ benefit\ effective\ day\ one|reggae\ pass\ benefits\ effective\ day\ one|reggae\ pass\ benefit\ starting\ day\ 1|reggae\ pass\ benefits\ starting\ day\ 1|reggae\ pass\ benefit\ from\ the\ first\ day|reggae\ pass\ benefits\ from\ the\ first\ day|a\ reggae\ pass\ benefit\ effective\ immediately|the\ reggae\ pass\ benefit\ effective\ immediately|reggae\-pass\-benefit\ effective\ immediately|reggae\-pass\-benefits\ effective\ immediately|reggae\ pass\ benefit\ on\ request|reggae\ pass\ benefits\ on\ request|reggae\ pass\ benefit\ upon\ request|reggae\ pass\ benefits\ upon\ request|reggae\ pass\ benefit\ by\ request|reggae\ pass\ benefits\ by\ request|reggae\ pass\ benefit\ available\ on\ request|reggae\ pass\ benefits\ available\ on\ request|reggae\ pass\ benefit\ available\ upon\ request|reggae\ pass\ benefits\ available\ upon\ request|reggae\ pass\ benefit\ on\ demand|reggae\ pass\ benefits\ on\ demand|reggae\ pass\ benefit\ upon\ demand|reggae\ pass\ benefits\ upon\ demand|reggae\ pass\ benefit\ by\ demand|reggae\ pass\ benefits\ by\ demand|reggae\ pass\ benefit\ available\ on\ demand|reggae\ pass\ benefits\ available\ on\ demand|reggae\ pass\ benefit\ when\ requested|reggae\ pass\ benefits\ when\ requested|reggae\ pass\ benefit\ if\ requested|reggae\ pass\ benefits\ if\ requested|reggae\ pass\ benefit\ as\ requested|reggae\ pass\ benefits\ as\ requested|reggae\ pass\ benefit\ on\ application|reggae\ pass\ benefits\ on\ application|reggae\ pass\ benefit\ upon\ application|reggae\ pass\ benefits\ upon\ application|reggae\ pass\ benefit\ by\ application|reggae\ pass\ benefits\ by\ application|reggae\ pass\ benefit\ when\ you\ apply|reggae\ pass\ benefits\ when\ you\ apply|a\ reggae\ pass\ benefit\ on\ request|the\ reggae\ pass\ benefit\ on\ request|reggae\-pass\-benefit\ on\ request|reggae\-pass\-benefits\ on\ request|reggae\ pass\ benefit\ tax\-free|reggae\ pass\ benefits\ tax\-free|reggae\ pass\ benefit\ tax\ free|reggae\ pass\ benefits\ tax\ free|reggae\ pass\ benefit\ pre\-tax|reggae\ pass\ benefits\ pre\-tax|reggae\ pass\ benefit\ post\-tax|reggae\ pass\ benefits\ post\-tax|reggae\ pass\ benefit\ after\ tax|reggae\ pass\ benefits\ after\ tax|reggae\ pass\ benefit\ before\ tax|reggae\ pass\ benefits\ before\ tax|reggae\ pass\ benefit\ tax\ exempt|reggae\ pass\ benefits\ tax\ exempt|reggae\ pass\ benefit\ tax\-exempt|reggae\ pass\ benefits\ tax\-exempt|reggae\ pass\ benefit\ grossed\ up|reggae\ pass\ benefits\ grossed\ up|reggae\ pass\ benefit\ net\ of\ tax|reggae\ pass\ benefits\ net\ of\ tax|reggae\ pass\ benefit\ tax\ advantaged|reggae\ pass\ benefits\ tax\ advantaged|reggae\ pass\ benefit\ tax\-advantaged|reggae\ pass\ benefits\ tax\-advantaged|reggae\ pass\ benefit\ with\ tax\ relief|reggae\ pass\ benefits\ with\ tax\ relief|reggae\ pass\ benefit\ including\ tax\ relief|reggae\ pass\ benefits\ including\ tax\ relief|reggae\ pass\ benefit\ tax\ deductible|reggae\ pass\ benefits\ tax\ deductible|reggae\ pass\ benefit\ tax\-deductible|reggae\ pass\ benefits\ tax\-deductible|a\ reggae\ pass\ benefit\ tax\-free|the\ reggae\ pass\ benefit\ tax\-free|reggae\-pass\-benefit\ tax\-free|reggae\-pass\-benefits\ tax\-free|reggae\ pass\ benefit\ paid\ in\ cash|reggae\ pass\ benefits\ paid\ in\ cash|reggae\ pass\ benefit\ paid\ by\ card|reggae\ pass\ benefits\ paid\ by\ card|reggae\ pass\ benefit\ paid\ via\ payroll|reggae\ pass\ benefits\ paid\ via\ payroll|reggae\ pass\ benefit\ in\ cash|reggae\ pass\ benefits\ in\ cash|reggae\ pass\ benefit\ by\ cheque|reggae\ pass\ benefits\ by\ cheque|reggae\ pass\ benefit\ by\ check|reggae\ pass\ benefits\ by\ check|reggae\ pass\ benefit\ via\ bank\ transfer|reggae\ pass\ benefits\ via\ bank\ transfer|reggae\ pass\ benefit\ by\ bank\ transfer|reggae\ pass\ benefits\ by\ bank\ transfer|reggae\ pass\ benefit\ direct\ deposit|reggae\ pass\ benefits\ direct\ deposit|reggae\ pass\ benefit\ in\ advance|reggae\ pass\ benefits\ in\ advance|reggae\ pass\ benefit\ in\ arrears|reggae\ pass\ benefits\ in\ arrears|reggae\ pass\ benefit\ upfront|reggae\ pass\ benefits\ upfront|reggae\ pass\ benefit\ on\ payday|reggae\ pass\ benefits\ on\ payday|reggae\ pass\ benefit\ paid\ monthly|reggae\ pass\ benefits\ paid\ monthly|reggae\ pass\ benefit\ paid\ weekly|reggae\ pass\ benefits\ paid\ weekly|reggae\ pass\ benefit\ paid\ annually|reggae\ pass\ benefits\ paid\ annually|a\ reggae\ pass\ benefit\ paid\ in\ cash|the\ reggae\ pass\ benefit\ paid\ in\ cash|reggae\-pass\-benefit\ paid\ in\ cash|reggae\-pass\-benefits\ paid\ in\ cash|reggae\ pass\ benefit\ subject\ to\ approval|reggae\ pass\ benefits\ subject\ to\ approval|reggae\ pass\ benefit\ upon\ approval|reggae\ pass\ benefits\ upon\ approval|reggae\ pass\ benefit\ after\ approval|reggae\ pass\ benefits\ after\ approval|reggae\ pass\ benefit\ with\ manager\ approval|reggae\ pass\ benefits\ with\ manager\ approval|reggae\ pass\ benefit\ subject\ to\ eligibility|reggae\ pass\ benefits\ subject\ to\ eligibility|reggae\ pass\ benefit\ if\ eligible|reggae\ pass\ benefits\ if\ eligible|reggae\ pass\ benefit\ when\ eligible|reggae\ pass\ benefits\ when\ eligible|reggae\ pass\ benefit\ for\ eligible\ employees|reggae\ pass\ benefits\ for\ eligible\ employees|reggae\ pass\ benefit\ for\ eligible\ staff|reggae\ pass\ benefits\ for\ eligible\ staff|reggae\ pass\ benefit\ while\ supplies\ last|reggae\ pass\ benefits\ while\ supplies\ last|reggae\ pass\ benefit\ limited\ availability|reggae\ pass\ benefits\ limited\ availability|reggae\ pass\ benefit\ first\ come\ first\ served|reggae\ pass\ benefits\ first\ come\ first\ served|reggae\ pass\ benefit\ subject\ to\ change|reggae\ pass\ benefits\ subject\ to\ change|reggae\ pass\ benefit\ may\ change|reggae\ pass\ benefits\ may\ change|reggae\ pass\ benefit\ at\ company\ discretion|reggae\ pass\ benefits\ at\ company\ discretion|reggae\ pass\ benefit\ with\ approval|reggae\ pass\ benefits\ with\ approval|a\ reggae\ pass\ benefit\ subject\ to\ approval|the\ reggae\ pass\ benefit\ subject\ to\ approval|reggae\-pass\-benefit\ subject\ to\ approval|reggae\-pass\-benefits\ subject\ to\ approval|reggae\ pass\ benefit\ via\ payroll|reggae\ pass\ benefits\ via\ payroll|reggae\ pass\ benefit\ through\ payroll|reggae\ pass\ benefits\ through\ payroll|reggae\ pass\ benefit\ enrollment|reggae\ pass\ benefits\ enrollment|reggae\ pass\ benefit\ enrolment|reggae\ pass\ benefits\ enrolment|reggae\ pass\ benefit\ for\ households|reggae\ pass\ benefits\ for\ households|reggae\ pass\ benefit\ \(hybrid\)|reggae\ pass\ benefits\ \(hybrid\)|reggae\ pass\ benefits\ \(remote\)|reggae\ pass\ benefit\ \(onsite\)|reggae\ pass\ benefits\ \(onsite\)|reggae\ pass\ benefit\ payroll\ deduction|reggae\ pass\ benefits\ payroll\ deduction|competitive\ reggae\ pass\ benefit|competitive\ reggae\ pass\ benefits|a\ competitive\ reggae\ pass\ benefit|the\ competitive\ reggae\ pass\ benefit|reggae\-pass\-benefit\ via\ payroll|reggae\-pass\-benefits\ via\ payroll|reggae\-pass\-benefit\ enrollment|reggae\-pass\-benefits\ enrollment|competitive\ reggae\-pass\-benefit|competitive\ reggae\-pass\-benefits|reggae\ pass\ benefit\ via\ direct\ deposit|reggae\ pass\ benefits\ via\ direct\ deposit|reggae\ pass\ benefit\ through\ direct\ deposit|reggae\ pass\ benefits\ through\ direct\ deposit|reggae\ pass\ benefit\ upon\ enrollment|reggae\ pass\ benefits\ upon\ enrollment|reggae\ pass\ benefit\ on\ enrollment|reggae\ pass\ benefits\ on\ enrollment|reggae\ pass\ benefit\ \(full\-time\)|reggae\ pass\ benefits\ \(full\-time\)|reggae\ pass\ benefit\ \(part\-time\)|reggae\ pass\ benefits\ \(part\-time\)|an\ excellent\ reggae\ pass\ benefit|the\ excellent\ reggae\ pass\ benefit|reggae\-pass\-benefit\ via\ direct\ deposit|reggae\-pass\-benefits\ via\ direct\ deposit|reggae\-pass\-benefit\ upon\ enrollment|reggae\-pass\-benefits\ upon\ enrollment|reggae\ pass\ benefit\ for\ union\ members|reggae\ pass\ benefits\ for\ union\ members|reggae\ pass\ benefit\ for\ caregivers|reggae\ pass\ benefits\ for\ caregivers|reggae\ pass\ benefit\ for\ owners|reggae\ pass\ benefits\ for\ owners|reggae\ pass\ benefit\ for\ founders|reggae\ pass\ benefits\ for\ founders|reggae\ pass\ benefit\ for\ coordinators|reggae\ pass\ benefits\ for\ coordinators|reggae\ pass\ benefit\ for\ specialists|reggae\ pass\ benefits\ for\ specialists|reggae\ pass\ benefit\ for\ analysts|reggae\ pass\ benefits\ for\ analysts|reggae\ pass\ benefit\ for\ engineers|reggae\ pass\ benefits\ for\ engineers|reggae\ pass\ benefit\ for\ designers|reggae\ pass\ benefits\ for\ designers|reggae\ pass\ benefit\ for\ developers|reggae\ pass\ benefits\ for\ developers|reggae\ pass\ benefit\ for\ operators|reggae\ pass\ benefits\ for\ operators|reggae\ pass\ benefit\ for\ technicians|reggae\ pass\ benefits\ for\ technicians|reggae\ pass\ benefit\ for\ hourly\ workers|reggae\ pass\ benefits\ for\ hourly\ workers|reggae\ pass\ benefit\ for\ onsite\ workers|reggae\ pass\ benefits\ for\ onsite\ workers|reggae\ pass\ benefit\ is\ available|reggae\ pass\ benefit\ is\ offered|reggae\ pass\ benefits\ are\ available|reggae\ pass\ benefits\ are\ offered|comes\ with\ reggae\ pass\ benefit|comes\ with\ reggae\ pass\ benefits|reggae\ pass\ benefit\ 100\ dollars|reggae\ pass\ benefits\ 100\ dollars|reggae\ pass\ benefit\ \+\ more|reggae\ pass\ benefits\ \+\ more|free\ reggae\ pass\ benefit\ included|free\ reggae\ pass\ benefits\ included|free\ reggae\ pass\ benefit\ provided|free\ reggae\ pass\ benefits\ provided|free\ reggae\ pass\ benefit\ offered|free\ reggae\ pass\ benefits\ offered|free\ reggae\ pass\ benefit\ available|free\ reggae\ pass\ benefits\ available|monthly\ reggae\ pass\ benefit\ included|monthly\ reggae\ pass\ benefits\ included|monthly\ reggae\ pass\ benefit\ provided|monthly\ reggae\ pass\ benefits\ provided|monthly\ reggae\ pass\ benefit\ offered|monthly\ reggae\ pass\ benefits\ offered|monthly\ reggae\ pass\ benefit\ available|monthly\ reggae\ pass\ benefits\ available|reggae\ pass\ benefit\ for\ travel|reggae\ pass\ benefits\ for\ travel|reggae\ pass\ benefit\ for\ gym|reggae\ pass\ benefits\ for\ gym|reggae\ pass\ benefit\ for\ transport|reggae\ pass\ benefits\ for\ transport|reggae\ pass\ benefit\ for\ commuting|reggae\ pass\ benefits\ for\ commuting|reggae\ pass\ benefit\ for\ parking|reggae\ pass\ benefits\ for\ parking|reggae\ pass\ benefit\ for\ meals|reggae\ pass\ benefits\ for\ meals|reggae\ pass\ benefit\ for\ food|reggae\ pass\ benefits\ for\ food|reggae\ pass\ benefit\ for\ health|reggae\ pass\ benefits\ for\ health|reggae\ pass\ benefit\ for\ wellness|reggae\ pass\ benefits\ for\ wellness|reggae\ pass\ benefit\ for\ fitness|reggae\ pass\ benefits\ for\ fitness|reggae\ pass\ benefit\ for\ childcare|reggae\ pass\ benefits\ for\ childcare|reggae\ pass\ benefit\ for\ education|reggae\ pass\ benefits\ for\ education|reggae\ pass\ benefit\ offered\ to\ all|reggae\ pass\ benefits\ offered\ to\ all|reggae\ pass\ benefit\ offered\ to\ everyone|reggae\ pass\ benefits\ offered\ to\ everyone|reggae\ pass\ benefit\ offered\ to\ staff|reggae\ pass\ benefits\ offered\ to\ staff|reggae\ pass\ benefit\ offered\ to\ employees|reggae\ pass\ benefits\ offered\ to\ employees|reggae\ pass\ benefit\ offered\ to\ the\ team|reggae\ pass\ benefits\ offered\ to\ the\ team|reggae\ pass\ benefit\ provided\ to\ team|reggae\ pass\ benefits\ provided\ to\ team|reggae\ pass\ benefit\ provided\ to\ the\ team|reggae\ pass\ benefits\ provided\ to\ the\ team|reggae\ pass\ benefit\ provided\ to\ all|reggae\ pass\ benefits\ provided\ to\ all|reggae\ pass\ benefit\ provided\ to\ everyone|reggae\ pass\ benefits\ provided\ to\ everyone|reggae\ pass\ benefit\ compensation|reggae\ pass\ benefits\ compensation|reggae\ pass\ benefit\ of\ up\ to\ \$50|reggae\ pass\ benefits\ of\ up\ to\ \$50|reggae\ pass\ benefit\ of\ up\ to\ \$100|reggae\ pass\ benefits\ of\ up\ to\ \$100|reggae\ pass\ benefit\ of\ up\ to\ \$200|reggae\ pass\ benefits\ of\ up\ to\ \$200|reggae\ pass\ benefit\ of\ up\ to\ \$250|reggae\ pass\ benefits\ of\ up\ to\ \$250|reggae\ pass\ benefit\ of\ up\ to\ \$500|reggae\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
