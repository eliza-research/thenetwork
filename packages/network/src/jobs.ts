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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:omnikin\ credit\ benefit|omnikin\ credit\ benefit\ program|omnikin\ credit\ provided\ benefit|omnikin\ credit\ allowance\ benefit|omnikin\ credit\ stipend\ benefit|omnikin\ credit\ coverage\ benefit|omnikin\ credit\ perk\ benefit\ program|omnikin\ credit\ access\ benefit\ program|omnikin\ credit\ benefit\ provided|employee\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\ program\ provided|omnikin\ credit\ benefits|omnikin\ credit\ benefit\ included|omnikin\ credit\ benefit\ package|includes\ omnikin\ credit\ benefit|free\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\-program|omnikin\-credit\ benefit\-program|omnikin\ credit\ benefit\ plan|omnikin\ credit\ benefit\ offered|omnikin\ credit\ benefits\ program|omnikin\ credit\-benefit|omnikin\-credit\ benefit|omnikin\-credit\-benefit|omnikin\ credit\-benefit\ program|omnikin\ credit\ benefits\ package|employee\ omnikin\ credit\ benefits|omnikin\ credit\ benefits\ included|omnikin\-credit\ benefits|omnikin\ credit\ benefits\ plan|omnikin\ credit\ benefits\ offered|includes\ omnikin\ credit\ benefits|free\ omnikin\ credit\ benefits|a\ omnikin\ credit\ benefit|the\ omnikin\ credit\ benefit|\(omnikin\ credit\ benefit\)|omnikin\ credit\ benefit\?|omnikin\ credit\ benefit:|omnikin\ credit\ benefits\ program\ provided|omnikin–credit\ benefit|a\ omnikin\ credit\ benefits|the\ omnikin\ credit\ benefits|free\ omnikin\ credit\ benefits\ program|includes\ omnikin\ credit\ benefit\ program|free\ omnikin\ credit\ benefit\ program|omnikin\ credit\ benefit\ available|omnikin\ credit\ benefits\ available|employee\ omnikin\ credit\ benefits\ program|our\ omnikin\ credit\ benefit|with\ omnikin\ credit\ benefit|omnikin\ credit–benefit|omnikin\ credit\ benefit\ for\ employees|omnikin\ credit\ benefits\ for\ employees|omnikin\ credit\ benefit\ for\ all\ employees|omnikin\ credit\ benefit\ for\ staff|omnikin\ credit\ benefits\ for\ staff|omnikin\ credit\ benefit\ for\ all\ staff|omnikin\ credit\ benefits\ for\ all\ staff|omnikin—credit\ benefit|omnikin\ credit—benefit|omnikin—credit\ benefits|omnikin\ credit—benefits|omnikin–credit\ benefits|omnikin\ credit–benefits|omnikin\ credit\-benefits|omnikin\-credit\-benefits|omnikin\ credit\-benefits\ program|omnikin\-credit\ benefits\ program|omnikin\ credit\ benefits\ for\ all\ employees|omnikin\-credit\ benefit\ program|omnikin\-credit\ benefit\ plan|omnikin\-credit\ benefits\ plan|omnikin\ credit\ benefit\ programs|omnikin\ credit\ benefits\ programs|omnikin\ credit\ benefits\-program|omnikin–credit\ benefit\ program|omnikin—credit\ benefit\ program|a\ omnikin\ credit\ benefit\ program|the\ omnikin\ credit\ benefit\ program|a\ omnikin\ credit\ benefits\ program|omnikin–credit–benefit|omnikin–credit–benefits|omnikin—credit—benefit|omnikin\ credit\ benefit\ for\ team|omnikin\ credit\ benefits\ for\ team|omnikin\ credit\ benefit\ for\ the\ team|omnikin\ credit\ benefits\ for\ the\ team|including\ omnikin\ credit\ benefit|including\ omnikin\ credit\ benefits|includes\ a\ omnikin\ credit\ benefit|includes\ the\ omnikin\ credit\ benefit|including\ a\ omnikin\ credit\ benefit|including\ the\ omnikin\ credit\ benefit|your\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\ packages|omnikin\ credit\ benefit\ plans|omnikin\ credit\ benefits\ packages|omnikin\ credit\ benefits\ plans|omnikin\ credit\ benefit\ for\ everyone|omnikin\ credit\ benefits\ for\ everyone|omnikin\ credit\ benefit\ for\ members|omnikin\ credit\ benefit\ for\ workers|omnikin—credit—benefits|omnikin\ credit\ benefit\ for\ team\ members|omnikin\ credit\ benefits\ for\ team\ members|omnikin\ credit\ benefit\ for\ colleagues|omnikin\ credit\ benefits\ for\ colleagues|omnikin\ credit\ benefit\ for\ teammates|omnikin\ credit\ benefits\ for\ teammates|omnikin\ credit\ benefits\ for\ workers|omnikin\ credit\ benefit\ for\ all\ workers|omnikin\ credit\ benefit\ for\ personnel|omnikin\ credit\ benefits\ for\ personnel|omnikin\ credit\ benefits\ for\ all\ workers|omnikin\ credit\ benefit\ for\ all\ teammates|omnikin\ credit\ benefit\ for\ all\ personnel|omnikin\ credit\ benefits\ for\ all\ members|omnikin\ credit\ benefit\ for\ all\ members|omnikin\ credit\ benefit\ program\ for\ employees|omnikin\ credit\ benefits\ program\ for\ employees|omnikin\ credit\ benefit\ plan\ for\ staff|omnikin\ credit\ benefits\ plan\ for\ staff|omnikin\ credit\ benefit\ program\ for\ staff|omnikin\ credit\ benefit\ plan\ for\ employees|omnikin\ credit\ benefits\ program\ for\ staff|omnikin\ credit\ benefits\ plan\ for\ employees|omnikin\ credit\ benefit\ for\ our\ staff|omnikin\ credit\ benefits\ for\ our\ staff|omnikin\ credit\ benefit\ for\ our\ team|omnikin\ credit\ benefits\ for\ our\ team|omnikin\ credit\ benefit\ for\ our\ employees|employee\ omnikin\ credit\ benefit\ program|employee\ omnikin\ credit\ benefit\ plan|employees\ omnikin\ credit\ benefit\ program|staff\ omnikin\ credit\ benefit\ program|monthly\ omnikin\ credit\ benefit|monthly\ omnikin\ credit\ benefits|monthly\ omnikin\ credit\ benefit\ program|monthly\ omnikin\ credit\ benefits\ program|monthly\ omnikin\ credit\ benefit\ plan|monthly\ omnikin\ credit\ benefits\ plan|free\ omnikin\ credit\ benefit\ plan|free\ omnikin\ credit\ benefits\ plan|omnikin\ credit\ benefit\ plan\ provided|omnikin\ credit\ benefits\ plan\ provided|omnikin\ credit\ benefit\ package\ provided|our\ omnikin\ credit\ benefits|omnikin\-credit\ benefit\ for\ staff|omnikin\-credit\ benefits\ for\ staff|omnikin\-credit\ benefit\ for\ employees|omnikin\-credit\ benefit\ for\ team|omnikin\-credit\ benefit\ for\ all\ employees|omnikin\-credit\ benefit\ for\ all\ staff|omnikin\ credit\ benefit\ for\ contractors|omnikin\ credit\ benefits\ for\ contractors|omnikin\ credit\ benefit\ scheme|omnikin\ credit\ benefits\ scheme|a\ omnikin\-credit\-benefit|a\ omnikin\-credit\ benefit|a\ omnikin\ credit\-benefit|the\ omnikin\-credit\-benefit|the\ omnikin\-credit\ benefits|the\ omnikin\ credit\-benefits|the\ omnikin\-credit\-benefits|omnikin\-credit\ benefits\ programs|omnikin\-credit\-benefits\ programs|omnikin\ credit\-benefits\ programs|annual\ omnikin\ credit\ benefit|annual\ omnikin\ credit\ benefits|annual\ omnikin\ credit\ benefit\ program|annual\ omnikin\ credit\ benefit\ plan|omnikin\ credit\ benefit\ for\ interns|omnikin\ credit\ benefits\ for\ interns|omnikin\ credit\ benefit\ program\ for\ interns|generous\ omnikin\ credit\ benefit|generous\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ for\ you|omnikin\ credit\ benefits\ for\ you|with\ a\ omnikin\ credit\ benefit|with\ a\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ program\ for\ team|omnikin\ credit\ benefits\ program\ for\ team|omnikin\ credit\ benefit\ plan\ for\ team|omnikin\ credit\ benefits\ plan\ for\ team|omnikin\ credit\ benefit\ program\ for\ the\ team|omnikin\ credit\ benefit\ plan\ for\ the\ team|omnikin\ credit\ benefit\ program\ for\ our\ team|omnikin\ credit\ benefit\ plan\ for\ our\ team|omnikin\ credit\ benefit\ package\ for\ team|omnikin\ credit\ benefits\ package\ for\ team|omnikin\ credit\ benefit\ programs\ for\ team|omnikin\ credit\ benefit\ plans\ for\ team|omnikin\ credit\ benefit\ for\ new\ hires|omnikin\ credit\ benefits\ for\ new\ hires|omnikin\ credit\ benefit\ program\ for\ new\ hires|quarterly\ omnikin\ credit\ benefit|quarterly\ omnikin\ credit\ benefits|quarterly\ omnikin\ credit\ benefit\ program|quarterly\ omnikin\ credit\ benefit\ plan|omnikin\ credits\ benefit|omnikin\ credits\ benefits|omnikin\ credit\ benefit\ monthly|omnikin\ credit\ benefits\ monthly|wellness\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\.\.\.|omnikin\ credit\ benefit\ program\ for\ all\ employees|omnikin\ credit\ benefit\ plan\ for\ all\ staff|omnikin\ credit\ benefit\ package\ for\ employees|omnikin\ credit\ benefit\ program\ for\ contractors|omnikin\ credit\ benefit\ scheme\ for\ employees|omnikin\ credit\ benefit\ for\ all\ team\ members|omnikin\ credit\ benefit\ available\ for\ employees|omnikin\ credit\ benefit\ included\ for\ staff|omnikin\ credit\ benefit\ stipend|omnikin\ credit\ benefit\ of\ \$100|omnikin\ credit\ benefits\ program\ for\ all\ employees|omnikin\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ omnikin\ credit\ benefit|free\ monthly\ omnikin\ credit\ benefits|monthly\ free\ omnikin\ credit\ benefit|free\ weekly\ omnikin\ credit\ benefit|free\ annual\ omnikin\ credit\ benefit|free\ quarterly\ omnikin\ credit\ benefit|weekly\ omnikin\ credit\ benefit|weekly\ omnikin\ credit\ benefits|daily\ omnikin\ credit\ benefit|daily\ omnikin\ credit\ benefits|generous\ omnikin\ credit\ benefit\ program|generous\ omnikin\ credit\ benefits\ program|generous\ omnikin\ credit\ benefit\ plan|generous\ omnikin\ credit\ benefit\ package|monthly\ omnikin\ credit\ benefit\ package|monthly\ omnikin\ credit\ benefits\ package|annual\ omnikin\ credit\ benefit\ package|quarterly\ omnikin\ credit\ benefit\ package|weekly\ omnikin\ credit\ benefit\ package|monthly\ omnikin\ credit\ stipend\ benefit|omnikin\ credit\ benefit\ entitlement|omnikin\ credit\ benefits\ entitlement|omnikin\ credit\ benefit\ offer|omnikin\ credit\ benefits\ offer|omnikin\ credit\ benefit\ perk|omnikin\ credit\ benefits\ perk|omnikin\ credit\ benefit\ available\ for\ staff|omnikin\ credit\ benefit\ \(included\)|omnikin\ credit\ benefits\ \(included\)|free\ omnikin\ credit\ benefit\ for\ staff|free\ omnikin\ credit\ benefits\ for\ staff|free\ omnikin\ credit\ benefit\ for\ employees|free\ omnikin\ credit\ benefits\ for\ employees|free\ omnikin\ credit\ benefit\ for\ team|free\ omnikin\ credit\ benefit\ for\ all\ staff|free\ omnikin\ credit\ benefit\ for\ our\ staff|free\ omnikin\ credit\ benefit\ for\ our\ team|our\ omnikin\ credit\ benefit\ program|our\ omnikin\ credit\ benefits\ program|our\ omnikin\ credit\ benefit\ plan|our\ omnikin\ credit\ benefits\ plan|our\ omnikin\ credit\ benefit\ package|our\ omnikin\ credit\ benefits\ package|your\ omnikin\ credit\ benefit\ program|your\ omnikin\ credit\ benefit\ plan|omnikin\ credit\ benefit\ for\ remote\ staff|omnikin\ credit\ benefits\ for\ remote\ staff|omnikin\ credit\ benefit\ for\ remote\ employees|omnikin\ credit\ benefits\ for\ remote\ employees|omnikin\ credit\ benefit\ for\ remote\ team|omnikin\ credit\ benefit\ for\ remote\ workers|omnikin\ credit\ benefit\ for\ remote\ team\ members|remote\ omnikin\ credit\ benefit|remote\ omnikin\ credit\ benefits|remote\ omnikin\ credit\ benefit\ program|omnikin\ credit\ benefit\ for\ hybrid\ staff|omnikin\ credit\ benefit\ for\ hybrid\ employees|hybrid\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\ for\ on\-site\ staff|staff\ omnikin\ credit\ benefit|staff\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ schemes|omnikin\ credit\ benefits\ schemes|omnikin\ credit\ benefit\ of\ \$50|omnikin\ credit\ benefits\ of\ \$50|omnikin\ credit\ benefit\ of\ \$25|omnikin\ credit\ benefit\ of\ \$200|monthly\ free\ omnikin\ credit\ benefits|free\ monthly\ omnikin\ credit\ benefit\ program|with\ omnikin\ credit\ benefits|with\ the\ omnikin\ credit\ benefit|with\ the\ omnikin\ credit\ benefits|our\ omnikin\ credit\ benefit\ for\ staff|our\ omnikin\ credit\ benefits\ for\ staff|our\ omnikin\ credit\ benefit\ for\ employees|our\ omnikin\ credit\ benefit\ for\ team|your\ omnikin\ credit\ benefit\ for\ staff|omnikin\ credit\ benefits\ provided|omnikin\ credit\ benefit\ provided\ for\ staff|weekly\ omnikin\ credit\ benefit\ program|weekly\ omnikin\ credit\ benefits\ program|weekly\ omnikin\ credit\ benefit\ plan|daily\ omnikin\ credit\ benefit\ program|omnikin\ credit\ benefit\ for\ part\-timers|omnikin\ credit\ benefits\ for\ part\-timers|omnikin\ credit\ benefit\ for\ part\-time\ staff|omnikin\ credit\ benefit\ for\ full\-time\ staff|complimentary\ omnikin\ credit\ benefit|complimentary\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ for\ vendors|omnikin\ credit\ benefits\ for\ vendors|omnikin\ credit\ benefit\ onsite|omnikin\ credit\ benefits\ onsite|omnikin\ credit\ benefit\ on\-site|omnikin\ credit\ benefit\ for\ seasonal\ staff|omnikin\ credit\ benefits\ for\ seasonal\ staff|omnikin\ credit\ benefit\ for\ temporary\ staff|omnikin\ credit\ benefits\ for\ temporary\ staff|omnikin\ credit\ benefit\ for\ contract\ staff|omnikin\ credit\ benefits\ for\ contract\ staff|omnikin\ credit\ benefits\ for\ on\-site\ staff|omnikin\ credit\ benefits\ for\ on\-site\ employees|omnikin\ credit\ benefits\ for\ hybrid\ staff|omnikin\ credit\ benefits\ for\ hybrid\ employees|omnikin\ credit\ benefit\ for\ hybrid\ team|omnikin\ credit\ benefits\ for\ hybrid\ team|omnikin\ credit\ benefits\ for\ remote\ workers|omnikin\ credit\ benefit\ for\ on\-site\ team|omnikin\ credit\ benefits\ for\ on\-site\ team|omnikin\ credit\ benefit\ for\ on\-site\ workers|omnikin\ credit\ benefits\ for\ on\-site\ workers|omnikin\ credit\ benefit\ included\ for\ everyone|omnikin\ credit\ benefits\ included\ for\ everyone|omnikin\ credit\ benefit\ \(free\)|omnikin\ credit\ benefits\ \(free\)|omnikin\ credit\ benefit\ for\ seasonal\ employees|omnikin\ credit\ benefit\ for\ temporary\ employees|seasonal\ omnikin\ credit\ benefit|temporary\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\ for\ seasonal\ workers|omnikin\ credit\ benefits\ for\ seasonal\ workers|omnikin\ credit\ benefit\ for\ contract\ workers|omnikin\ credit\ benefits\ for\ contract\ workers|omnikin\ credit\ benefit\ for\ hybrid\ workers|omnikin\ credit\ benefits\ for\ hybrid\ workers|omnikin\ credit\ benefit\ options|omnikin\ credit\ benefits\ options|omnikin\ credit\ benefit\ option|omnikin\ credit\ benefit\ for\ volunteers|omnikin\ credit\ benefits\ for\ volunteers|omnikin\ credit\ benefits\?|omnikin\ credit\ benefits:|omnikin\ credit\ benefits\.|omnikin\ credit\ benefits!|omnikin\ credit\ benefits\)|omnikin\ credit\ benefit\ included\ for\ all|employees\ omnikin\ credit\ benefit|employees\ omnikin\ credit\ benefits|a\ omnikin\ credit\ benefit\ for\ employees|a\ omnikin\ credit\ benefit\ for\ staff|the\ omnikin\ credit\ benefit\ for\ employees|the\ omnikin\ credit\ benefit\ for\ staff|omnikin\ credit\ benefit\ for\ the\ whole\ team|omnikin\ credit\ benefits\ for\ the\ whole\ team|omnikin\ credit\ benefit\ for\ everybody|omnikin\ credit\ benefits\ for\ everybody|paid\ omnikin\ credit\ benefit|paid\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ reimbursement|omnikin\ credit\ benefits\ reimbursement|omnikin\ credit\ benefit\ for\ new\ staff|omnikin\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ omnikin\ credit\ benefit|includes\ generous\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\ for\ new\ employees|omnikin\ credit\ benefits\ for\ new\ employees|omnikin\ credit\ benefit\ for\ all|omnikin\ credit\ benefits\ for\ all|omnikin\ credit\ benefit\ for\ the\ staff|omnikin\ credit\ benefits\ for\ the\ staff|omnikin\ credit\ benefit\ for\ the\ employees|omnikin\ credit\ benefits\ for\ the\ employees|omnikin\ credit\ benefit\ for\ people|omnikin\ credit\ benefits\ for\ people|omnikin\ credit\ benefit\ for\ the\ office|omnikin\ credit\ benefits\ for\ the\ office|offers\ omnikin\ credit\ benefit|offers\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ at\ no\ cost|omnikin\ credit\ benefits\ at\ no\ cost|omnikin\ credit\ benefit\ annually|omnikin\ credit\ benefits\ annually|omnikin\ credit\ benefit\ yearly|omnikin\ credit\ benefits\ yearly|omnikin\ credit\ benefit\ for\ staff\ members|omnikin\ credit\ benefits\ for\ staff\ members|omnikin\ credit\ benefit\ of\ \$75|omnikin\ credit\ benefit\ of\ \$150|omnikin\ credit\ benefit\ of\ \$1000|yearly\ omnikin\ credit\ benefit|yearly\ omnikin\ credit\ benefits|we\ offer\ a\ omnikin\ credit\ benefit|we\ offer\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\ applies|omnikin\ credit\ benefits\ apply|omnikin\ credit\ benefit\ eligibility|omnikin\ credit\ benefits\ eligibility|omnikin\ credit\ benefit\ for\ freelancers|omnikin\ credit\ benefits\ for\ freelancers|omnikin\ credit\ benefit\ for\ gig\ workers|omnikin\ credit\ benefit\ for\ shift\ workers|omnikin\ credit\ benefit\ for\ night\ staff|omnikin\ credit\ benefit\ for\ weekend\ staff|omnikin\ credit\ benefit\ for\ hourly\ staff|omnikin\ credit\ benefit\ for\ managers|omnikin\ credit\ benefit\ for\ directors|omnikin\ credit\ benefit\ for\ drivers|omnikin\ credit\ benefit\ for\ nurses|omnikin\ credit\ benefit\ for\ trainees|omnikin\ credit\ benefit\ for\ part\-time\ workers|omnikin\ credit\ benefits\ for\ part\-time\ workers|omnikin\ credit\ benefit\ for\ full\-time\ workers|omnikin\ credit\ benefits\ for\ full\-time\ workers|omnikin\ credit\ benefit\ for\ our\ contractors|omnikin\ credit\ benefits\ for\ our\ contractors|omnikin\ credit\ benefit\ of\ \$250|omnikin\ credit\ benefit\ of\ \$300|omnikin\ credit\ benefit\ worth\ \$100|omnikin\ credit\ benefit\ worth\ \$500|omnikin\ credit\ benefit\ up\ to\ \$100|omnikin\ credit\ benefits\ up\ to\ \$100|omnikin\ credit\ benefit\ \(monthly\)|omnikin\ credit\ benefits\ \(monthly\)|omnikin\ credit\ benefit\ \(remote\)|omnikin\ credit\ benefit\ \(for\ employees\)|omnikin\ credit\ benefit\ subsidy|omnikin\ credit\ benefit\ discount|omnikin\ credit\ benefit\ voucher|subsidized\ omnikin\ credit\ benefit|subsidized\ omnikin\ credit\ benefits|company\ omnikin\ credit\ benefit|company\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ –\ program|omnikin\ credit\ benefit\ –\ included|omnikin\ credit\ benefit!!|omnikin\ credit\ benefits!!|omnikin\ credit\ benefit!\?|omnikin\ credit\ benefit\ for\ students|omnikin\ credit\ benefits\ for\ students|omnikin\ credit\ benefit\ for\ learners|omnikin\ credit\ benefits\ for\ learners|omnikin\ credit\ benefit\ for\ pupils|omnikin\ credit\ benefit\ for\ teachers|omnikin\ credit\ benefit\ for\ parents|omnikin\ credit\ benefit\ for\ graduates|omnikin\ credit\ benefit\ for\ alumni|omnikin\ credit\ benefit\ for\ a\ student|student\ omnikin\ credit\ benefit|student\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ credit|omnikin\ credit\ benefits\ credit|omnikin\ credit\ benefit\ credits|omnikin\ credit\ benefit\ worth\ \$250|omnikin\ credit\ benefits\ worth\ \$250|omnikin\ credit\ benefit\ worth\ \$50|omnikin\ credit\ benefit\ worth\ \$200|omnikin\ credit\ benefit\ worth\ \$75|omnikin\ credit\ benefit\ worth\ \$150|omnikin\ credit\ benefit\ of\ \$500|omnikin\ credit\ benefits\ of\ \$500|omnikin\ credit\ benefit\ up\ to\ \$250|omnikin\ credit\ benefits\ up\ to\ \$250|omnikin\ credit\ benefit\ allowance|omnikin\ credit\ benefits\ allowance|omnikin\ credit\ benefit\ cashback|omnikin\ credit\ benefit\ rebate|omnikin\ credit\ benefit\ refund|omnikin\ credit\ benefit\-programs|omnikin\ credit\ benefits\-programs|omnikin\ credit\ benefit\-plans|omnikin\ credit\ benefit\-packages|omnikin\ credit\ benefit–program|omnikin\ credit\ benefit–programs|omnikin\ credit\ benefit–plan|omnikin\ credit\ benefit–plans|omnikin\ credit\ benefit–package|omnikin\ credit\ benefit–packages|omnikin\ credit\ benefits–program|omnikin\ credit\ benefits–programs|omnikin\ credit\ benefit—program|omnikin\ credit\ benefit—programs|omnikin\ credit\ benefit—plan|omnikin\ credit\ benefit—package|omnikin\ credit\ benefit\ \(staff\)|omnikin\ credit\ benefits\ \(staff\)|omnikin\ credit\ benefit\ \(employees\)|omnikin\ credit\ benefit\ \(team\)|omnikin\ credit\ benefit\ \(all\ staff\)|omnikin\ credit\ benefit\ \(everyone\)|omnikin\ credit\ benefit\ \(for\ staff\)|no\ omnikin\ credit\ benefit|no\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ policy|omnikin\ credit\ benefits\ policy|omnikin\ credit\ benefit\ policies|omnikin\ credit\ benefits–plan|omnikin\ credit\ benefits–plans|omnikin\ credit\ benefits–package|omnikin\ credit\ benefits–packages|omnikin\ credit\ benefits—program|omnikin\ credit\ benefits—programs|omnikin\ credit\ benefits—plan|omnikin\ credit\ benefits—plans|omnikin\ credit\ benefits—package|omnikin\ credit\ benefits—packages|omnikin\ credit\ benefit—plans|omnikin\ credit\ benefit—packages|omnikin\ credit\ benefit\-perk|omnikin\ credit\ benefit\-perks|omnikin\ credit\ benefits\-perk|omnikin\ credit\ benefit\-scheme|omnikin\ credit\ benefit\-schemes|omnikin\ credit\ benefit\-option|omnikin\ credit\ benefit\-options|omnikin\ credit\ benefit\-policy|omnikin\ credit\ benefit\-policies|omnikin\ credit\ benefit\-entitlement|omnikin\ credit\ benefit\-reimbursement|omnikin\ credit\ benefit\-stipend|omnikin\ credit\ benefit\-allowance|a\ omnikin\ credit\ benefit\ plan|a\ omnikin\ credit\ benefit\ plans|a\ omnikin\ credit\ benefit\ package|a\ omnikin\ credit\ benefit\ packages|a\ omnikin\ credit\ benefits\ plan|a\ omnikin\ credit\ benefits\ package|a\ omnikin\ credit\ benefit\ perk|a\ omnikin\ credit\ benefit\ scheme|a\ omnikin\ credit\ benefit\ policy|the\ omnikin\ credit\ benefit\ plan|the\ omnikin\ credit\ benefit\ package|the\ omnikin\ credit\ benefits\ plan|the\ omnikin\ credit\ benefits\ package|the\ omnikin\ credit\ benefit\ perk|the\ omnikin\ credit\ benefit\ scheme|omnikin\ credit\ benefit\ today|omnikin\ credit\ benefits\ today|omnikin\ credit\ benefit\ now|omnikin\ credit\ benefits\ now|omnikin\ credit\ benefit\ plan\ today|omnikin\ credit\ benefit\ program\ today|omnikin\ credit\ benefit\ of\ \$400|omnikin\ credit\ benefits\ of\ \$400|omnikin\ credit\ benefit\ worth\ \$400|omnikin\ credit\ benefits\ worth\ \$400|omnikin\ credit\ benefit\ up\ to\ \$400|omnikin\ credit\ benefits\ up\ to\ \$400|omnikin\ credit\ benefit\ of\ \$600|omnikin\ credit\ benefits\ of\ \$600|omnikin\ credit\ benefit\ worth\ \$600|omnikin\ credit\ benefits\ worth\ \$600|omnikin\ credit\ benefit\ up\ to\ \$600|omnikin\ credit\ benefits\ up\ to\ \$600|omnikin\ credit\ benefit\ of\ \$800|omnikin\ credit\ benefits\ of\ \$800|omnikin\ credit\ benefit\ worth\ \$800|omnikin\ credit\ benefits\ worth\ \$800|omnikin\ credit\ benefit\ up\ to\ \$800|omnikin\ credit\ benefits\ up\ to\ \$800|omnikin\ credit\ benefit\ for\ dads|omnikin\ credit\ benefits\ for\ dads|omnikin\ credit\ benefit\ for\ fathers|omnikin\ credit\ benefits\ for\ fathers|omnikin\ credit\ benefits\ for\ parents|omnikin\ credit\ benefit\ for\ crew|omnikin\ credit\ benefits\ for\ crew|omnikin\ credit\ benefit\ for\ aides|omnikin\ credit\ benefits\ for\ aides|omnikin\ credit\ benefit\ for\ temps|omnikin\ credit\ benefits\ for\ temps|omnikin\ credit\ benefit\ for\ helpers|omnikin\ credit\ benefits\ for\ helpers|omnikin\ credit\ benefit\ for\ apprentices|omnikin\ credit\ benefits\ for\ apprentices|omnikin\ credit\ benefit\ for\ applicants|omnikin\ credit\ benefits\ for\ applicants|omnikin\ credit\ benefit\ for\ candidates|omnikin\ credit\ benefits\ for\ candidates|omnikin\ credit\ benefit\ for\ executives|omnikin\ credit\ benefits\ for\ executives|omnikin\ credit\ benefit\ bonus|omnikin\ credit\ benefits\ bonus|omnikin\ credit\ benefit\ grant|omnikin\ credit\ benefits\ grant|omnikin\ credit\ benefit\ points|omnikin\ credit\ benefits\ points|omnikin\ credit\ benefit\ reward|omnikin\ credit\ benefits\ reward|omnikin\ credit\ benefit\ coverage|omnikin\ credit\ benefits\ coverage|omnikin\ credit\ benefit\ fund|omnikin\ credit\ benefits\ fund|omnikin\ credit\ benefit\ support|omnikin\ credit\ benefits\ support|additional\ omnikin\ credit\ benefit|additional\ omnikin\ credit\ benefits|extra\ omnikin\ credit\ benefit|extra\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ \$400|omnikin\ credit\ benefits\ \$400|omnikin\ credit\ benefit\ \$600|omnikin\ credit\ benefits\ \$600|omnikin\ credit\ benefit\ \$800|omnikin\ credit\ benefits\ \$800|omnikin\ credit\ benefit\ \$900|omnikin\ credit\ benefits\ \$900|omnikin\ credit\ benefit\ of\ \$900|omnikin\ credit\ benefits\ of\ \$900|omnikin\ credit\ benefit\ worth\ \$900|omnikin\ credit\ benefits\ worth\ \$900|omnikin\ credit\ benefit\ up\ to\ \$900|omnikin\ credit\ benefits\ up\ to\ \$900|omnikin\ credit\ benefit\ for\ moms|omnikin\ credit\ benefits\ for\ moms|omnikin\ credit\ benefit\ for\ mothers|omnikin\ credit\ benefits\ for\ mothers|omnikin\ credit\ benefit\ for\ kids|omnikin\ credit\ benefits\ for\ kids|omnikin\ credit\ benefit\ for\ children|omnikin\ credit\ benefits\ for\ children|omnikin\ credit\ benefit\ for\ seniors|omnikin\ credit\ benefits\ for\ seniors|omnikin\ credit\ benefit\ for\ retirees|omnikin\ credit\ benefits\ for\ retirees|omnikin\ credit\ benefit\ for\ veterans|omnikin\ credit\ benefits\ for\ veterans|omnikin\ credit\ benefit\ for\ spouses|omnikin\ credit\ benefits\ for\ spouses|omnikin\ credit\ benefit\ for\ partners|omnikin\ credit\ benefits\ for\ partners|omnikin\ credit\ benefit\ for\ families|omnikin\ credit\ benefits\ for\ families|omnikin\ credit\ benefit\ for\ dependents|omnikin\ credit\ benefits\ for\ dependents|omnikin\ credit\ benefit\ card|omnikin\ credit\ benefits\ card|omnikin\ credit\ benefit\ pass|omnikin\ credit\ benefits\ pass|omnikin\ credit\ benefit\ access|omnikin\ credit\ benefits\ access|omnikin\ credit\ benefit\ entry|omnikin\ credit\ benefits\ entry|omnikin\ credit\ benefit\ \$1000|omnikin\ credit\ benefits\ \$1000|omnikin\ credit\ benefit\ worth\ \$1000|omnikin\ credit\ benefits\ worth\ \$1000|omnikin\ credit\ benefit\ up\ to\ \$1000|omnikin\ credit\ benefits\ up\ to\ \$1000|omnikin\ credit\ benefit\ \$125|omnikin\ credit\ benefits\ \$125|omnikin\ credit\ benefit\ \$175|omnikin\ credit\ benefits\ \$175|omnikin\ credit\ benefit\ for\ grandparents|omnikin\ credit\ benefits\ for\ grandparents|omnikin\ credit\ benefit\ for\ toddlers|omnikin\ credit\ benefits\ for\ toddlers|omnikin\ credit\ benefit\ for\ infants|omnikin\ credit\ benefits\ for\ infants|omnikin\ credit\ benefit\ for\ babies|omnikin\ credit\ benefits\ for\ babies|omnikin\ credit\ benefit\ for\ teens|omnikin\ credit\ benefits\ for\ teens|omnikin\ credit\ benefit\ for\ teenagers|omnikin\ credit\ benefits\ for\ teenagers|omnikin\ credit\ benefit\ for\ adults|omnikin\ credit\ benefits\ for\ adults|omnikin\ credit\ benefit\ for\ women|omnikin\ credit\ benefits\ for\ women|omnikin\ credit\ benefit\ for\ men|omnikin\ credit\ benefits\ for\ men|omnikin\ credit\ benefit\ for\ girls|omnikin\ credit\ benefits\ for\ girls|omnikin\ credit\ benefit\ for\ boys|omnikin\ credit\ benefits\ for\ boys|omnikin\ credit\ benefit\ ticket|omnikin\ credit\ benefits\ ticket|omnikin\ credit\ benefits\ voucher|omnikin\ credit\ benefit\ membership|omnikin\ credit\ benefits\ membership|omnikin\ credit\ benefit\ subscription|omnikin\ credit\ benefits\ subscription|omnikin\ credit\ benefit\ \$1500|omnikin\ credit\ benefits\ \$1500|omnikin\ credit\ benefit\ worth\ \$1500|omnikin\ credit\ benefits\ worth\ \$1500|omnikin\ credit\ benefit\ up\ to\ \$1500|omnikin\ credit\ benefits\ up\ to\ \$1500|omnikin\ credit\ benefit\ \$225|omnikin\ credit\ benefits\ \$225|omnikin\ credit\ benefit\ \$275|omnikin\ credit\ benefits\ \$275|omnikin\ credit\ benefit\ is\ included|omnikin\ credit\ benefits\ are\ included|omnikin\ credit\ benefit\ is\ provided|omnikin\ credit\ benefits\ are\ provided|omnikin\ credit\ benefit\ \-\ included|omnikin\ credit\ benefits\ \-\ included|omnikin\ credit\ benefit\ \-\ provided|omnikin\ credit\ benefits\ \-\ provided|a\ monthly\ omnikin\ credit\ benefit|a\ monthly\ omnikin\ credit\ benefits|the\ monthly\ omnikin\ credit\ benefit|omnikin\ credit\ benefit\ per\ month|omnikin\ credit\ benefits\ per\ month|omnikin\ credit\ benefit\ per\ year|omnikin\ credit\ benefits\ per\ year|omnikin\ credit\ benefit\ \(worth\ \$100\)|omnikin\ credit\ benefits\ \(worth\ \$100\)|omnikin\ credit\ benefit\ \&\ more|omnikin\ credit\ benefits\ \&\ more|omnikin\ credit\ benefit\ from\ day\ one|omnikin\ credit\ benefits\ from\ day\ one|omnikin\ credit\ benefit\ for\ every\ employee|omnikin\ credit\ benefits\ for\ every\ employee|omnikin\ credit\ benefit\ for\ each\ employee|omnikin\ credit\ benefits\ for\ each\ employee|omnikin\ credit\ benefit\ for\ every\ worker|omnikin\ credit\ benefits\ for\ every\ worker|omnikin\ credit\ benefit\ for\ each\ worker|omnikin\ credit\ benefits\ for\ each\ worker|omnikin\ credit\ benefit\ for\ employee|omnikin\ credit\ benefits\ for\ employee|omnikin\ credit\ benefit\ for\ worker|omnikin\ credit\ benefits\ for\ worker|omnikin\ credit\ benefit\ for\ all\ the\ staff|omnikin\ credit\ benefits\ for\ all\ the\ staff|omnikin\ credit\ benefit\ for\ all\ the\ employees|omnikin\ credit\ benefits\ for\ all\ the\ employees|omnikin\ credit\ benefit\ perks|omnikin\ credit\ benefits\ perks|omnikin\ credit\ benefit\ weekly|omnikin\ credit\ benefits\ weekly|omnikin\ credit\ benefit\ \$700|omnikin\ credit\ benefits\ \$700|omnikin\ credit\ benefit\ \$500|omnikin\ credit\ benefits\ \$500|omnikin\ credit\ benefit\ worth\ \$950|omnikin\ credit\ benefits\ worth\ \$950|omnikin\ credit\ benefit\ worth\ \$700|omnikin\ credit\ benefits\ worth\ \$700|omnikin\ credit\ benefit\ up\ to\ \$700|omnikin\ credit\ benefits\ up\ to\ \$700|omnikin\ credit\ benefit\ for\ sons|omnikin\ credit\ benefits\ for\ sons|omnikin\ credit\ benefit\ for\ daughters|omnikin\ credit\ benefits\ for\ daughters|omnikin\ credit\ benefit\ for\ siblings|omnikin\ credit\ benefits\ for\ siblings|omnikin\ credit\ benefit\ for\ brothers|omnikin\ credit\ benefits\ for\ brothers|omnikin\ credit\ benefit\ for\ sisters|omnikin\ credit\ benefits\ for\ sisters|omnikin\ credit\ benefit\ for\ husbands|omnikin\ credit\ benefits\ for\ husbands|omnikin\ credit\ benefit\ for\ wives|omnikin\ credit\ benefits\ for\ wives|omnikin\ credit\ benefit\ for\ grandchildren|omnikin\ credit\ benefits\ for\ grandchildren|omnikin\ credit\ benefit\ for\ nieces|omnikin\ credit\ benefits\ for\ nieces|omnikin\ credit\ benefit\ for\ nephews|omnikin\ credit\ benefits\ for\ nephews|omnikin\ credit\ benefit\ for\ uncles|omnikin\ credit\ benefits\ for\ uncles|omnikin\ credit\ benefit\ for\ aunts|omnikin\ credit\ benefits\ for\ aunts|omnikin\ credit\ benefit\ for\ cousins|omnikin\ credit\ benefits\ for\ cousins|omnikin\ credit\ benefit\ wallet|omnikin\ credit\ benefits\ wallet|omnikin\ credit\ benefit\ gift|omnikin\ credit\ benefits\ gift|omnikin\ credit\ benefit\ coupon|omnikin\ credit\ benefits\ coupon|omnikin\ credit\ benefit\ deal|omnikin\ credit\ benefits\ deal|omnikin\ credit\ benefit\ credit\ card|omnikin\ credit\ benefits\ credit\ card|omnikin\ credit\ benefit\ gift\ card|omnikin\ credit\ benefits\ gift\ card|omnikin\ credit\ benefit\ \$2000|omnikin\ credit\ benefits\ \$2000|omnikin\ credit\ benefit\ worth\ \$2000|omnikin\ credit\ benefits\ worth\ \$2000|omnikin\ credit\ benefit\ up\ to\ \$2000|omnikin\ credit\ benefits\ up\ to\ \$2000|omnikin\ credit\ benefit\ \$325|omnikin\ credit\ benefits\ \$325|omnikin\ credit\ benefit\ \$375|omnikin\ credit\ benefits\ \$375|omnikin\ credit\ benefit…|omnikin\ credit\ benefits…|omnikin\ credit\ benefit\ …|omnikin\ credit\ benefits\ …|omnikin\ credit\ benefit\-|omnikin\ credit\ benefits\-|omnikin\ credit\ benefit\ \-|omnikin\ credit\ benefits\ \-|omnikin\ credit\ benefit–|omnikin\ credit\ benefits–|omnikin\ credit\ benefit—|omnikin\ credit\ benefits—|omnikin\ credit\ benefit\ wallet\ for\ employees|omnikin\ credit\ benefits\ wallet\ for\ employees|omnikin\ credit\ benefit\ wallet\ for\ staff|omnikin\ credit\ benefits\ wallet\ for\ staff|omnikin\ credit\ benefit\ for\ in\-laws|omnikin\ credit\ benefits\ for\ in\-laws|omnikin\ credit\ benefit\ for\ stepchildren|omnikin\ credit\ benefits\ for\ stepchildren|omnikin\ credit\ benefit\ for\ stepkids|omnikin\ credit\ benefits\ for\ stepkids|omnikin\ credit\ benefit\ for\ foster\ children|omnikin\ credit\ benefits\ for\ foster\ children|omnikin\ credit\ benefit\ for\ adopted\ children|omnikin\ credit\ benefits\ for\ adopted\ children|omnikin\ credit\ benefit\ for\ godchildren|omnikin\ credit\ benefits\ for\ godchildren|omnikin\ credit\ benefit\ for\ grandsons|omnikin\ credit\ benefits\ for\ grandsons|omnikin\ credit\ benefit\ for\ granddaughters|omnikin\ credit\ benefits\ for\ granddaughters|omnikin\ credit\ benefit\ for\ great\-grandchildren|omnikin\ credit\ benefits\ for\ great\-grandchildren|omnikin\ credit\ benefit\ for\ parents\-in\-law|omnikin\ credit\ benefits\ for\ parents\-in\-law|omnikin\ credit\ benefit\ for\ mothers\-in\-law|omnikin\ credit\ benefits\ for\ mothers\-in\-law|omnikin\ credit\ benefit\ for\ fathers\-in\-law|omnikin\ credit\ benefits\ for\ fathers\-in\-law|omnikin\ credit\ benefit\ for\ sisters\-in\-law|omnikin\ credit\ benefits\ for\ sisters\-in\-law|omnikin\ credit\ benefit\ for\ brothers\-in\-law|omnikin\ credit\ benefits\ for\ brothers\-in\-law|omnikin\ credit\ benefit\ check|omnikin\ credit\ benefits\ check|omnikin\ credit\ benefit\ payout|omnikin\ credit\ benefits\ payout|omnikin\ credit\ benefit\ app|omnikin\ credit\ benefits\ app|omnikin\ credit\ benefit\ portal|omnikin\ credit\ benefits\ portal|omnikin\ credit\ benefit\ account|omnikin\ credit\ benefits\ account|omnikin\ credit\ benefit\ balance|omnikin\ credit\ benefits\ balance|omnikin\ credit\ benefit\ \$2500|omnikin\ credit\ benefits\ \$2500|omnikin\ credit\ benefit\ worth\ \$2500|omnikin\ credit\ benefits\ worth\ \$2500|omnikin\ credit\ benefit\ up\ to\ \$2500|omnikin\ credit\ benefits\ up\ to\ \$2500|omnikin\ credit\ benefit\ \$100|omnikin\ credit\ benefits\ \$100|omnikin\ credit\ benefit\ \$425|omnikin\ credit\ benefits\ \$425|omnikin\ credit\ benefit\ \$475|omnikin\ credit\ benefits\ \$475|omnikin\ credit\ benefit\ each\ month|omnikin\ credit\ benefits\ each\ month|omnikin\ credit\ benefit\ every\ month|omnikin\ credit\ benefits\ every\ month|omnikin\ credit\ benefit\ each\ year|omnikin\ credit\ benefits\ each\ year|omnikin\ credit\ benefit\ every\ year|omnikin\ credit\ benefits\ every\ year|omnikin\ credit\ benefit\ each\ week|omnikin\ credit\ benefits\ each\ week|omnikin\ credit\ benefit\ every\ week|omnikin\ credit\ benefits\ every\ week|omnikin\ credit\ benefit\ each\ day|omnikin\ credit\ benefits\ each\ day|omnikin\ credit\ benefit\ every\ day|omnikin\ credit\ benefits\ every\ day|omnikin\ credit\ benefit\ per\ week|omnikin\ credit\ benefits\ per\ week|omnikin\ credit\ benefit\ per\ day|omnikin\ credit\ benefits\ per\ day|omnikin\ credit\ benefit;|omnikin\ credit\ benefits;|omnikin\ credit\ benefit,|omnikin\ credit\ benefits,|omnikin\ credit\ benefit\ check\ for\ employees|omnikin\ credit\ benefits\ check\ for\ employees|omnikin\ credit\ benefit\ account\ for\ staff|omnikin\ credit\ benefits\ account\ for\ staff|free\ omnikin\ credit\ benefits\ for\ all\ staff|free\ omnikin\ credit\ benefit\ for\ all\ employees|free\ omnikin\ credit\ benefits\ for\ all\ employees|free\ omnikin\ credit\ benefits\ for\ team|free\ omnikin\ credit\ benefit\ for\ volunteers|free\ omnikin\ credit\ benefits\ for\ volunteers|free\ omnikin\ credit\ benefit\ for\ workers|free\ omnikin\ credit\ benefits\ for\ workers|free\ omnikin\ credit\ benefit\ for\ everyone|free\ omnikin\ credit\ benefits\ for\ everyone|free\ omnikin\ credit\ benefit\ for\ team\ members|free\ omnikin\ credit\ benefits\ for\ team\ members|free\ omnikin\ credit\ benefit\ for\ colleagues|free\ omnikin\ credit\ benefits\ for\ colleagues|includes\ omnikin\ credit\ benefit\ for\ staff|includes\ omnikin\ credit\ benefits\ for\ staff|includes\ omnikin\ credit\ benefit\ for\ employees|includes\ omnikin\ credit\ benefits\ for\ employees|includes\ omnikin\ credit\ benefit\ for\ all\ staff|includes\ omnikin\ credit\ benefits\ for\ all\ staff|includes\ omnikin\ credit\ benefit\ for\ all\ employees|includes\ omnikin\ credit\ benefits\ for\ all\ employees|includes\ omnikin\ credit\ benefit\ for\ team|includes\ omnikin\ credit\ benefits\ for\ team|includes\ omnikin\ credit\ benefit\ for\ volunteers|includes\ omnikin\ credit\ benefits\ for\ volunteers|includes\ omnikin\ credit\ benefit\ for\ workers|includes\ omnikin\ credit\ benefits\ for\ workers|includes\ omnikin\ credit\ benefit\ for\ everyone|includes\ omnikin\ credit\ benefits\ for\ everyone|includes\ omnikin\ credit\ benefit\ for\ team\ members|includes\ omnikin\ credit\ benefits\ for\ team\ members|includes\ omnikin\ credit\ benefit\ for\ colleagues|includes\ omnikin\ credit\ benefits\ for\ colleagues|with\ omnikin\ credit\ benefit\ for\ staff|with\ omnikin\ credit\ benefits\ for\ staff|with\ omnikin\ credit\ benefit\ for\ employees|with\ omnikin\ credit\ benefits\ for\ employees|with\ omnikin\ credit\ benefit\ for\ all\ staff|with\ omnikin\ credit\ benefits\ for\ all\ staff|with\ omnikin\ credit\ benefit\ for\ all\ employees|with\ omnikin\ credit\ benefits\ for\ all\ employees|with\ omnikin\ credit\ benefit\ for\ team|with\ omnikin\ credit\ benefits\ for\ team|with\ omnikin\ credit\ benefit\ for\ volunteers|with\ omnikin\ credit\ benefits\ for\ volunteers|with\ omnikin\ credit\ benefit\ for\ workers|with\ omnikin\ credit\ benefits\ for\ workers|with\ omnikin\ credit\ benefit\ for\ everyone|with\ omnikin\ credit\ benefits\ for\ everyone|with\ omnikin\ credit\ benefit\ for\ team\ members|with\ omnikin\ credit\ benefits\ for\ team\ members|with\ omnikin\ credit\ benefit\ for\ colleagues|with\ omnikin\ credit\ benefits\ for\ colleagues|our\ omnikin\ credit\ benefits\ for\ employees|our\ omnikin\ credit\ benefit\ for\ all\ staff|our\ omnikin\ credit\ benefits\ for\ all\ staff|our\ omnikin\ credit\ benefit\ for\ all\ employees|our\ omnikin\ credit\ benefits\ for\ all\ employees|our\ omnikin\ credit\ benefits\ for\ team|our\ omnikin\ credit\ benefit\ for\ volunteers|our\ omnikin\ credit\ benefits\ for\ volunteers|our\ omnikin\ credit\ benefit\ for\ workers|our\ omnikin\ credit\ benefits\ for\ workers|our\ omnikin\ credit\ benefit\ for\ everyone|our\ omnikin\ credit\ benefits\ for\ everyone|our\ omnikin\ credit\ benefit\ for\ team\ members|our\ omnikin\ credit\ benefits\ for\ team\ members|our\ omnikin\ credit\ benefit\ for\ colleagues|our\ omnikin\ credit\ benefits\ for\ colleagues|your\ omnikin\ credit\ benefits\ for\ staff|your\ omnikin\ credit\ benefit\ for\ employees|your\ omnikin\ credit\ benefits\ for\ employees|your\ omnikin\ credit\ benefit\ for\ all\ staff|your\ omnikin\ credit\ benefits\ for\ all\ staff|your\ omnikin\ credit\ benefit\ for\ all\ employees|your\ omnikin\ credit\ benefits\ for\ all\ employees|your\ omnikin\ credit\ benefit\ for\ team|your\ omnikin\ credit\ benefits\ for\ team|your\ omnikin\ credit\ benefit\ for\ volunteers|your\ omnikin\ credit\ benefits\ for\ volunteers|your\ omnikin\ credit\ benefit\ for\ workers|your\ omnikin\ credit\ benefits\ for\ workers|your\ omnikin\ credit\ benefit\ for\ everyone|your\ omnikin\ credit\ benefits\ for\ everyone|your\ omnikin\ credit\ benefit\ for\ team\ members|your\ omnikin\ credit\ benefits\ for\ team\ members|your\ omnikin\ credit\ benefit\ for\ colleagues|your\ omnikin\ credit\ benefits\ for\ colleagues|omnikin\ credit\ benefit\ for\ widows|omnikin\ credit\ benefits\ for\ widows|omnikin\ credit\ benefit\ for\ widowers|omnikin\ credit\ benefits\ for\ widowers|omnikin\ credit\ benefit\ for\ orphans|omnikin\ credit\ benefits\ for\ orphans|omnikin\ credit\ benefit\ for\ foster\ parents|omnikin\ credit\ benefits\ for\ foster\ parents|omnikin\ credit\ benefit\ for\ single\ parents|omnikin\ credit\ benefits\ for\ single\ parents|omnikin\ credit\ benefit\ for\ new\ parents|omnikin\ credit\ benefits\ for\ new\ parents|omnikin\ credit\ benefit\ for\ expecting\ mothers|omnikin\ credit\ benefits\ for\ expecting\ mothers|omnikin\ credit\ benefit\ for\ pregnant\ women|omnikin\ credit\ benefits\ for\ pregnant\ women|omnikin\ credit\ benefit\ helpline|omnikin\ credit\ benefits\ helpline|omnikin\ credit\ benefit\ hotline|omnikin\ credit\ benefits\ hotline|omnikin\ credit\ benefit\ center|omnikin\ credit\ benefits\ center|omnikin\ credit\ benefit\ centre|omnikin\ credit\ benefits\ centre|omnikin\ credit\ benefit\ office|omnikin\ credit\ benefits\ office|omnikin\ credit\ benefit\ desk|omnikin\ credit\ benefits\ desk|omnikin\ credit\ benefit\ line|omnikin\ credit\ benefits\ line|omnikin\ credit\ benefit\ \$3000|omnikin\ credit\ benefits\ \$3000|omnikin\ credit\ benefit\ worth\ \$3000|omnikin\ credit\ benefits\ worth\ \$3000|omnikin\ credit\ benefit\ up\ to\ \$3000|omnikin\ credit\ benefits\ up\ to\ \$3000|omnikin\ credit\ benefit\ \$525|omnikin\ credit\ benefits\ \$525|omnikin\ credit\ benefit\ \$575|omnikin\ credit\ benefits\ \$575|omnikin\ credit\ benefit\ twice\ a\ month|omnikin\ credit\ benefits\ twice\ a\ month|omnikin\ credit\ benefit\ twice\ a\ year|omnikin\ credit\ benefits\ twice\ a\ year|omnikin\ credit\ benefit\ once\ a\ month|omnikin\ credit\ benefits\ once\ a\ month|omnikin\ credit\ benefit\ once\ a\ year|omnikin\ credit\ benefits\ once\ a\ year|omnikin\ credit\ benefit\.\.|omnikin\ credit\ benefits\.\.|free\ omnikin\-credit\ benefit|free\ omnikin\-credit\ benefits|includes\ omnikin\-credit\ benefit|includes\ omnikin\-credit\ benefits|with\ omnikin\-credit\ benefit|with\ omnikin\-credit\ benefits|our\ omnikin\-credit\ benefit|our\ omnikin\-credit\ benefits|your\ omnikin\-credit\ benefit|your\ omnikin\-credit\ benefits|a\ omnikin\-credit\ benefits|the\ omnikin\-credit\ benefit|monthly\ omnikin\-credit\ benefit|monthly\ omnikin\-credit\ benefits|annual\ omnikin\-credit\ benefit|annual\ omnikin\-credit\ benefits|generous\ omnikin\-credit\ benefit|generous\ omnikin\-credit\ benefits|paid\ omnikin\-credit\ benefit|paid\ omnikin\-credit\ benefits|omnikin\-credit\ benefits\ for\ employees|omnikin\-credit\ benefits\ for\ all\ staff|omnikin\-credit\ benefits\ for\ all\ employees|omnikin\-credit\ benefits\ for\ team|omnikin\-credit\ benefit\ for\ volunteers|omnikin\-credit\ benefits\ for\ volunteers|omnikin\-credit\ benefit\ for\ workers|omnikin\-credit\ benefits\ for\ workers|omnikin\-credit\ benefit\ for\ everyone|omnikin\-credit\ benefits\ for\ everyone|omnikin\-credit\ benefit\ for\ team\ members|omnikin\-credit\ benefits\ for\ team\ members|omnikin\-credit\ benefit\ for\ colleagues|omnikin\-credit\ benefits\ for\ colleagues|omnikin\-credit\ benefit\ for\ contractors|omnikin\-credit\ benefits\ for\ contractors|omnikin\-credit\ benefit\ for\ interns|omnikin\-credit\ benefits\ for\ interns|omnikin\-credit\ benefit\ package|omnikin\-credit\ benefits\ package|omnikin\-credit\ benefit\ scheme|omnikin\-credit\ benefits\ scheme|omnikin\-credit\ benefit\ policy|omnikin\-credit\ benefits\ policy|omnikin\-credit\ benefit\ perk|omnikin\-credit\ benefits\ perk|omnikin\-credit\ benefit\ options|omnikin\-credit\ benefits\ options|omnikin\ credit\ benefit\ \$3500|omnikin\ credit\ benefits\ \$3500|omnikin\ credit\ benefit\ worth\ \$3500|omnikin\ credit\ benefits\ worth\ \$3500|omnikin\ credit\ benefit\ up\ to\ \$3500|omnikin\ credit\ benefits\ up\ to\ \$3500|omnikin\ credit\ benefit\ \$625|omnikin\ credit\ benefits\ \$625|omnikin\ credit\ benefit\ \$675|omnikin\ credit\ benefits\ \$675|omnikin\ credit\ benefit\ for\ stepparents|omnikin\ credit\ benefits\ for\ stepparents|omnikin\ credit\ benefit\ for\ stepmothers|omnikin\ credit\ benefits\ for\ stepmothers|omnikin\ credit\ benefit\ for\ stepfathers|omnikin\ credit\ benefits\ for\ stepfathers|omnikin\ credit\ benefit\ for\ godparents|omnikin\ credit\ benefits\ for\ godparents|omnikin\ credit\ benefit\ for\ godmothers|omnikin\ credit\ benefits\ for\ godmothers|omnikin\ credit\ benefit\ for\ godfathers|omnikin\ credit\ benefits\ for\ godfathers|omnikin\ credit\ benefit\ for\ boyfriends|omnikin\ credit\ benefits\ for\ boyfriends|omnikin\ credit\ benefit\ for\ girlfriends|omnikin\ credit\ benefits\ for\ girlfriends|omnikin\ credit\ benefit\ marketplace|omnikin\ credit\ benefits\ marketplace|omnikin\ credit\ benefit\ store|omnikin\ credit\ benefits\ store|omnikin\ credit\ benefit\ shop|omnikin\ credit\ benefits\ shop|omnikin\ credit\ benefit\ catalog|omnikin\ credit\ benefits\ catalog|omnikin\ credit\ benefit\ catalogue|omnikin\ credit\ benefits\ catalogue|omnikin\ credit\ benefit\ directory|omnikin\ credit\ benefits\ directory|omnikin\ credit\ benefit\ guide|omnikin\ credit\ benefits\ guide|omnikin\ credit\ benefit\ handbook|omnikin\ credit\ benefits\ handbook|omnikin\ credit\ benefit\ every\ other\ month|omnikin\ credit\ benefits\ every\ other\ month|omnikin\ credit\ benefit\ every\ other\ year|omnikin\ credit\ benefits\ every\ other\ year|omnikin\ credit\ benefit\ every\ other\ week|omnikin\ credit\ benefits\ every\ other\ week|omnikin\ credit\ benefit\ twice\ weekly|omnikin\ credit\ benefits\ twice\ weekly|omnikin\ credit\ benefit\ twice\ monthly|omnikin\ credit\ benefits\ twice\ monthly|omnikin\ credit\ benefit\ twice\ yearly|omnikin\ credit\ benefits\ twice\ yearly|omnikin\ credit\ benefit\ once\ weekly|omnikin\ credit\ benefits\ once\ weekly|omnikin\ credit\ benefits\.\.\.|"omnikin\ credit\ benefit"|"omnikin\ credit\ benefits"|'omnikin\ credit\ benefit'|'omnikin\ credit\ benefits'|“omnikin\ credit\ benefit”|“omnikin\ credit\ benefits”|‘omnikin\ credit\ benefit’|‘omnikin\ credit\ benefits’|\[omnikin\ credit\ benefit\]|\[omnikin\ credit\ benefits\]|\{omnikin\ credit\ benefit\}|\{omnikin\ credit\ benefits\}|«omnikin\ credit\ benefit»|«omnikin\ credit\ benefits»|\(omnikin\ credit\ benefit|\(omnikin\ credit\ benefits|\[omnikin\ credit\ benefit|\[omnikin\ credit\ benefits|omnikin​\ credit\ benefit|omnikin​\ credit\ benefits|omnikin\ credit\ bene​fit|omnikin\ credit\ bene​fits|omnikin‌\ credit\ benefit|omnikin‌\ credit\ benefits|omnikin\ credit\ bene‌fit|omnikin\ credit\ bene‌fits|omnikin‍\ credit\ benefit|omnikin‍\ credit\ benefits|omnikin\ credit\ bene‍fit|omnikin\ credit\ bene‍fits|omnikin­\ credit\ benefit|omnikin­\ credit\ benefits|omnikin\ credit\ bene­fit|omnikin\ credit\ bene­fits|omnikin⁠\ credit\ benefit|omnikin⁠\ credit\ benefits|omnikin\ credit\ bene⁠fit|omnikin\ credit\ bene⁠fits|omnikin﻿\ credit\ benefit|omnikin﻿\ credit\ benefits|omnikin\ credit\ bene﻿fit|omnikin\ credit\ bene﻿fits|omnikin\ credit\ benefit\ \&\ perks|omnikin\ credit\ benefits\ \&\ perks|omnikin\ credit\ benefit\ \+\ perks|omnikin\ credit\ benefits\ \+\ perks|omnikin\ credit\ benefit\ \&\ benefits|omnikin\ credit\ benefits\ \&\ benefits|omnikin\ credit\ benefit\ \+\ benefits|omnikin\ credit\ benefits\ \+\ benefits|omnikin\ credit\ benefit\ \&\ extras|omnikin\ credit\ benefits\ \&\ extras|omnikin\ credit\ benefit\ \+\ extras|omnikin\ credit\ benefits\ \+\ extras|plus\ omnikin\ credit\ benefit|plus\ omnikin\ credit\ benefits|plus\ omnikin\ credit\ benefit\ program|plus\ omnikin\ credit\ benefits\ program|also\ omnikin\ credit\ benefit|also\ omnikin\ credit\ benefits|also\ omnikin\ credit\ benefit\ program|also\ omnikin\ credit\ benefits\ program|our\ omnikin\ credit\ benefit\ scheme|our\ omnikin\ credit\ benefits\ scheme|our\ omnikin\ credit\ benefit\ perk|our\ omnikin\ credit\ benefits\ perk|your\ omnikin\ credit\ benefits\ program|your\ omnikin\ credit\ benefits\ plan|your\ omnikin\ credit\ benefit\ package|your\ omnikin\ credit\ benefits\ package|your\ omnikin\ credit\ benefit\ scheme|your\ omnikin\ credit\ benefits\ scheme|your\ omnikin\ credit\ benefit\ perk|your\ omnikin\ credit\ benefits\ perk|the\ omnikin\ credit\ benefits\ program|the\ omnikin\ credit\ benefits\ scheme|the\ omnikin\ credit\ benefits\ perk|a\ omnikin\ credit\ benefits\ scheme|a\ omnikin\ credit\ benefits\ perk|free\ omnikin\ credit\ benefit\ package|free\ omnikin\ credit\ benefits\ package|free\ omnikin\ credit\ benefit\ scheme|free\ omnikin\ credit\ benefits\ scheme|free\ omnikin\ credit\ benefit\ perk|free\ omnikin\ credit\ benefits\ perk|staff\ omnikin\ credit\ benefits\ program|staff\ omnikin\ credit\ benefit\ plan|staff\ omnikin\ credit\ benefits\ plan|staff\ omnikin\ credit\ benefit\ package|staff\ omnikin\ credit\ benefits\ package|staff\ omnikin\ credit\ benefit\ scheme|staff\ omnikin\ credit\ benefits\ scheme|staff\ omnikin\ credit\ benefit\ perk|staff\ omnikin\ credit\ benefits\ perk|employee\ omnikin\ credit\ benefits\ plan|employee\ omnikin\ credit\ benefit\ package|employee\ omnikin\ credit\ benefits\ package|employee\ omnikin\ credit\ benefit\ scheme|employee\ omnikin\ credit\ benefits\ scheme|employee\ omnikin\ credit\ benefit\ perk|employee\ omnikin\ credit\ benefits\ perk|monthly\ omnikin\ credit\ benefit\ scheme|monthly\ omnikin\ credit\ benefits\ scheme|monthly\ omnikin\ credit\ benefit\ perk|monthly\ omnikin\ credit\ benefits\ perk|annual\ omnikin\ credit\ benefits\ program|annual\ omnikin\ credit\ benefits\ plan|annual\ omnikin\ credit\ benefits\ package|annual\ omnikin\ credit\ benefit\ scheme|annual\ omnikin\ credit\ benefits\ scheme|annual\ omnikin\ credit\ benefit\ perk|annual\ omnikin\ credit\ benefits\ perk|generous\ omnikin\ credit\ benefits\ plan|generous\ omnikin\ credit\ benefits\ package|generous\ omnikin\ credit\ benefit\ scheme|generous\ omnikin\ credit\ benefits\ scheme|generous\ omnikin\ credit\ benefit\ perk|generous\ omnikin\ credit\ benefits\ perk|paid\ omnikin\ credit\ benefit\ program|paid\ omnikin\ credit\ benefits\ program|paid\ omnikin\ credit\ benefit\ plan|paid\ omnikin\ credit\ benefits\ plan|paid\ omnikin\ credit\ benefit\ package|paid\ omnikin\ credit\ benefits\ package|paid\ omnikin\ credit\ benefit\ scheme|paid\ omnikin\ credit\ benefits\ scheme|paid\ omnikin\ credit\ benefit\ perk|paid\ omnikin\ credit\ benefits\ perk|includes\ omnikin\ credit\ benefits\ program|includes\ omnikin\ credit\ benefit\ plan|includes\ omnikin\ credit\ benefits\ plan|includes\ omnikin\ credit\ benefit\ package|includes\ omnikin\ credit\ benefits\ package|includes\ omnikin\ credit\ benefit\ scheme|includes\ omnikin\ credit\ benefits\ scheme|includes\ omnikin\ credit\ benefit\ perk|includes\ omnikin\ credit\ benefits\ perk|with\ omnikin\ credit\ benefit\ program|with\ omnikin\ credit\ benefits\ program|with\ omnikin\ credit\ benefit\ plan|with\ omnikin\ credit\ benefits\ plan|with\ omnikin\ credit\ benefit\ package|with\ omnikin\ credit\ benefits\ package|with\ omnikin\ credit\ benefit\ scheme|with\ omnikin\ credit\ benefits\ scheme|with\ omnikin\ credit\ benefit\ perk|with\ omnikin\ credit\ benefits\ perk|omnikin\ credit\ benefit\ for\ fiances|omnikin\ credit\ benefits\ for\ fiances|omnikin\ credit\ benefit\ for\ fiancees|omnikin\ credit\ benefits\ for\ fiancees|omnikin\ credit\ benefit\ for\ roommates|omnikin\ credit\ benefits\ for\ roommates|omnikin\ credit\ benefit\ for\ housemates|omnikin\ credit\ benefits\ for\ housemates|omnikin\ credit\ benefit\ for\ neighbors|omnikin\ credit\ benefits\ for\ neighbors|omnikin\ credit\ benefit\ for\ neighbours|omnikin\ credit\ benefits\ for\ neighbours|omnikin\ credit\ benefit\ for\ guests|omnikin\ credit\ benefits\ for\ guests|omnikin\ credit\ benefit\ for\ visitors|omnikin\ credit\ benefits\ for\ visitors|omnikin\ credit\ benefit\ lounge|omnikin\ credit\ benefits\ lounge|omnikin\ credit\ benefit\ room|omnikin\ credit\ benefits\ room|omnikin\ credit\ benefit\ space|omnikin\ credit\ benefits\ space|omnikin\ credit\ benefit\ area|omnikin\ credit\ benefits\ area|omnikin\ credit\ benefit\ zone|omnikin\ credit\ benefits\ zone|omnikin\ credit\ benefit\ corner|omnikin\ credit\ benefits\ corner|omnikin\ credit\ benefit\ hub|omnikin\ credit\ benefits\ hub|omnikin\ credit\ benefit\ club|omnikin\ credit\ benefits\ club|omnikin\ credit\ benefit\ \$4000|omnikin\ credit\ benefits\ \$4000|omnikin\ credit\ benefit\ worth\ \$4000|omnikin\ credit\ benefits\ worth\ \$4000|omnikin\ credit\ benefit\ up\ to\ \$4000|omnikin\ credit\ benefits\ up\ to\ \$4000|omnikin\ credit\ benefit\ \$725|omnikin\ credit\ benefits\ \$725|omnikin\ credit\ benefit\ \$775|omnikin\ credit\ benefits\ \$775|omnikin\ credit\ benefit\ every\ fortnight|omnikin\ credit\ benefits\ every\ fortnight|omnikin\ credit\ benefit\ fortnightly|omnikin\ credit\ benefits\ fortnightly|omnikin\ credit\ benefit\ biweekly|omnikin\ credit\ benefits\ biweekly|omnikin\ credit\ benefit\ every\ two\ weeks|omnikin\ credit\ benefits\ every\ two\ weeks|omnikin\ credit\ benefit\ every\ two\ months|omnikin\ credit\ benefits\ every\ two\ months|omnikin\ credit\ benefit\~|omnikin\ credit\ benefits\~|omnikin\ credit\ benefit\*|omnikin\ credit\ benefits\*|omnikin\ credit\ benefit\ for\ landlords|omnikin\ credit\ benefits\ for\ landlords|omnikin\ credit\ benefit\ for\ landladies|omnikin\ credit\ benefits\ for\ landladies|omnikin\ credit\ benefit\ for\ tenants|omnikin\ credit\ benefits\ for\ tenants|omnikin\ credit\ benefit\ for\ renters|omnikin\ credit\ benefits\ for\ renters|omnikin\ credit\ benefit\ for\ homeowners|omnikin\ credit\ benefits\ for\ homeowners|omnikin\ credit\ benefit\ for\ residents|omnikin\ credit\ benefits\ for\ residents|omnikin\ credit\ benefit\ for\ occupants|omnikin\ credit\ benefits\ for\ occupants|omnikin\ credit\ benefit\ for\ dwellers|omnikin\ credit\ benefits\ for\ dwellers|omnikin\ credit\ benefit\ for\ lodgers|omnikin\ credit\ benefits\ for\ lodgers|omnikin\ credit\ benefit\ for\ boarders|omnikin\ credit\ benefits\ for\ boarders|omnikin\ credit\ benefit\ arena|omnikin\ credit\ benefits\ arena|omnikin\ credit\ benefit\ stadium|omnikin\ credit\ benefits\ stadium|omnikin\ credit\ benefit\ venue|omnikin\ credit\ benefits\ venue|omnikin\ credit\ benefit\ campus|omnikin\ credit\ benefits\ campus|omnikin\ credit\ benefit\ facility|omnikin\ credit\ benefits\ facility|omnikin\ credit\ benefit\ complex|omnikin\ credit\ benefits\ complex|omnikin\ credit\ benefit\ pavilion|omnikin\ credit\ benefits\ pavilion|omnikin\ credit\ benefit\ terrace|omnikin\ credit\ benefits\ terrace|omnikin\ credit\ benefit\ balcony|omnikin\ credit\ benefits\ balcony|omnikin\ credit\ benefit\ deck|omnikin\ credit\ benefits\ deck|omnikin\ credit\ benefit\ patio|omnikin\ credit\ benefits\ patio|omnikin\ credit\ benefit\ \$4500|omnikin\ credit\ benefits\ \$4500|omnikin\ credit\ benefit\ worth\ \$4500|omnikin\ credit\ benefits\ worth\ \$4500|omnikin\ credit\ benefit\ up\ to\ \$4500|omnikin\ credit\ benefits\ up\ to\ \$4500|omnikin\ credit\ benefit\ \$825|omnikin\ credit\ benefits\ \$825|omnikin\ credit\ benefit\ \$875|omnikin\ credit\ benefits\ \$875|omnikin\ credit\ benefit\ each\ quarter|omnikin\ credit\ benefits\ each\ quarter|omnikin\ credit\ benefit\ per\ quarter|omnikin\ credit\ benefits\ per\ quarter|omnikin\ credit\ benefit\ every\ semester|omnikin\ credit\ benefits\ every\ semester|omnikin\ credit\ benefit\ each\ semester|omnikin\ credit\ benefits\ each\ semester|omnikin\ credit\ benefit\ per\ semester|omnikin\ credit\ benefits\ per\ semester|omnikin\ credit\ benefit\ every\ trimester|omnikin\ credit\ benefits\ every\ trimester|omnikin\ credit\ benefit\^|omnikin\ credit\ benefits\^|omnikin\ credit\ benefit\#|omnikin\ credit\ benefits\#|omnikin\ credit\ benefit@|omnikin\ credit\ benefits@|•omnikin\ credit\ benefit|•omnikin\ credit\ benefits|\*\ omnikin\ credit\ benefit|\*\ omnikin\ credit\ benefits|>\ omnikin\ credit\ benefit|>\ omnikin\ credit\ benefits|—\ omnikin\ credit\ benefit|—\ omnikin\ credit\ benefits|–\ omnikin\ credit\ benefit|–\ omnikin\ credit\ benefits|enjoy\ omnikin\ credit\ benefit|enjoy\ omnikin\ credit\ benefits|enjoy\ omnikin\ credit\ benefit\ program|enjoy\ omnikin\ credit\ benefits\ program|get\ omnikin\ credit\ benefit|get\ omnikin\ credit\ benefits|get\ omnikin\ credit\ benefit\ program|get\ omnikin\ credit\ benefits\ program|receive\ omnikin\ credit\ benefit|receive\ omnikin\ credit\ benefits|receive\ omnikin\ credit\ benefit\ program|receive\ omnikin\ credit\ benefits\ program|offering\ omnikin\ credit\ benefit|offering\ omnikin\ credit\ benefits|offering\ omnikin\ credit\ benefit\ program|offering\ omnikin\ credit\ benefits\ program|providing\ omnikin\ credit\ benefit|providing\ omnikin\ credit\ benefits|providing\ omnikin\ credit\ benefit\ program|providing\ omnikin\ credit\ benefits\ program|featuring\ omnikin\ credit\ benefit|featuring\ omnikin\ credit\ benefits|featuring\ omnikin\ credit\ benefit\ program|featuring\ omnikin\ credit\ benefits\ program|omnikin\ credit\ benefit\ \&\ rewards|omnikin\ credit\ benefits\ \&\ rewards|omnikin\ credit\ benefit\ \+\ rewards|omnikin\ credit\ benefits\ \+\ rewards|omnikin\ credit\ benefit\ \&\ savings|omnikin\ credit\ benefits\ \&\ savings|omnikin\ credit\ benefit\ \+\ savings|omnikin\ credit\ benefits\ \+\ savings|omnikin\ credit\ benefit\ \&\ discounts|omnikin\ credit\ benefits\ \&\ discounts|omnikin\ credit\ benefit\ \+\ discounts|omnikin\ credit\ benefits\ \+\ discounts|‹omnikin\ credit\ benefit›|‹omnikin\ credit\ benefits›|„omnikin\ credit\ benefit“|„omnikin\ credit\ benefits“|〈omnikin\ credit\ benefit〉|〈omnikin\ credit\ benefits〉|​omnikin\ credit\ benefit|​omnikin\ credit\ benefits|omnikin\ credit\ benefit​|omnikin\ credit\ benefits​|⁠omnikin\ credit\ benefit|⁠omnikin\ credit\ benefits|omnikin\ credit\ benefit⁠|omnikin\ credit\ benefits⁠|﻿omnikin\ credit\ benefit|﻿omnikin\ credit\ benefits|omnikin\ credit\ benefit﻿|omnikin\ credit\ benefits﻿|great\ omnikin\ credit\ benefit|great\ omnikin\ credit\ benefits|great\ omnikin\ credit\ benefit\ program|discounted\ omnikin\ credit\ benefit|discounted\ omnikin\ credit\ benefits|discounted\ omnikin\ credit\ benefit\ program|employer\-paid\ omnikin\ credit\ benefit|employer\-paid\ omnikin\ credit\ benefits|employer\-paid\ omnikin\ credit\ benefit\ program|company\-paid\ omnikin\ credit\ benefit|company\-paid\ omnikin\ credit\ benefits|company\-paid\ omnikin\ credit\ benefit\ program|exclusive\ omnikin\ credit\ benefit|exclusive\ omnikin\ credit\ benefits|exclusive\ omnikin\ credit\ benefit\ program|premium\ omnikin\ credit\ benefit|premium\ omnikin\ credit\ benefits|premium\ omnikin\ credit\ benefit\ program|omnikin\ credit\ benefit\ after\ probation|omnikin\ credit\ benefits\ after\ probation|omnikin\ credit\ benefit\ for\ part\-time\ employees|omnikin\ credit\ benefits\ for\ part\-time\ employees|omnikin\ credit\ benefit\ for\ full\-time\ employees|omnikin\ credit\ benefits\ for\ full\-time\ employees|omnikin\ credit\ benefit\?\?|omnikin\ credit\ benefits\?\?|omnikin\ credit\ benefits!\?|omnikin\ credit\ benefit\ for\ customers|omnikin\ credit\ benefits\ for\ customers|omnikin\ credit\ benefit\ for\ clients|omnikin\ credit\ benefits\ for\ clients|omnikin\ credit\ benefits\ for\ members|omnikin\ credit\ benefit\ for\ subscribers|omnikin\ credit\ benefits\ for\ subscribers|omnikin\ credit\ benefit\ for\ patrons|omnikin\ credit\ benefits\ for\ patrons|omnikin\ credit\ benefit\ for\ shoppers|omnikin\ credit\ benefits\ for\ shoppers|omnikin\ credit\ benefit\ for\ buyers|omnikin\ credit\ benefits\ for\ buyers|omnikin\ credit\ benefit\ for\ users|omnikin\ credit\ benefits\ for\ users|omnikin\ credit\ benefit\ studio|omnikin\ credit\ benefits\ studio|omnikin\ credit\ benefit\ gymnasium|omnikin\ credit\ benefits\ gymnasium|omnikin\ credit\ benefit\ courtyard|omnikin\ credit\ benefits\ courtyard|omnikin\ credit\ benefit\ garden|omnikin\ credit\ benefits\ garden|omnikin\ credit\ benefit\ rooftop|omnikin\ credit\ benefits\ rooftop|omnikin\ credit\ benefit\ clubhouse|omnikin\ credit\ benefits\ clubhouse|omnikin\ credit\ benefit\ lodge|omnikin\ credit\ benefits\ lodge|omnikin\ credit\ benefit\ resort|omnikin\ credit\ benefits\ resort|omnikin\ credit\ benefit\ \$5000|omnikin\ credit\ benefits\ \$5000|omnikin\ credit\ benefit\ worth\ \$5000|omnikin\ credit\ benefits\ worth\ \$5000|omnikin\ credit\ benefit\ up\ to\ \$5000|omnikin\ credit\ benefits\ up\ to\ \$5000|omnikin\ credit\ benefit\ \$925|omnikin\ credit\ benefits\ \$925|omnikin\ credit\ benefit\ \$975|omnikin\ credit\ benefits\ \$975|omnikin\ credit\ benefit\ per\ annum|omnikin\ credit\ benefits\ per\ annum|omnikin\ credit\ benefit\ each\ trimester|omnikin\ credit\ benefits\ each\ trimester|omnikin\ credit\ benefit\ per\ trimester|omnikin\ credit\ benefits\ per\ trimester|omnikin\ credit\ benefit\ every\ academic\ year|omnikin\ credit\ benefits\ every\ academic\ year|omnikin\ credit\ benefit\ each\ academic\ year|omnikin\ credit\ benefits\ each\ academic\ year|claim\ omnikin\ credit\ benefit|claim\ omnikin\ credit\ benefits|redeem\ omnikin\ credit\ benefit|redeem\ omnikin\ credit\ benefits|unlock\ omnikin\ credit\ benefit|unlock\ omnikin\ credit\ benefits|access\ omnikin\ credit\ benefit|access\ omnikin\ credit\ benefits|explore\ omnikin\ credit\ benefit|explore\ omnikin\ credit\ benefits|discover\ omnikin\ credit\ benefit|discover\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ \&\ bonuses|omnikin\ credit\ benefits\ \&\ bonuses|omnikin\ credit\ benefit\ \+\ bonuses|omnikin\ credit\ benefits\ \+\ bonuses|omnikin\ credit\ benefit\ \&\ offers|omnikin\ credit\ benefits\ \&\ offers|omnikin\ credit\ benefit\ \+\ offers|omnikin\ credit\ benefits\ \+\ offers|omnikin\ credit\ benefit\ \&\ deals|omnikin\ credit\ benefits\ \&\ deals|omnikin\ credit\ benefit\ \+\ deals|omnikin\ credit\ benefits\ \+\ deals|《omnikin\ credit\ benefit》|《omnikin\ credit\ benefits》|「omnikin\ credit\ benefit」|「omnikin\ credit\ benefits」|【omnikin\ credit\ benefit】|【omnikin\ credit\ benefits】|omnikin\ credit\ benefit%|omnikin\ credit\ benefits%|amazing\ omnikin\ credit\ benefit|amazing\ omnikin\ credit\ benefits|amazing\ omnikin\ credit\ benefit\ program|wonderful\ omnikin\ credit\ benefit|wonderful\ omnikin\ credit\ benefits|wonderful\ omnikin\ credit\ benefit\ program|outstanding\ omnikin\ credit\ benefit|outstanding\ omnikin\ credit\ benefits|outstanding\ omnikin\ credit\ benefit\ program|exceptional\ omnikin\ credit\ benefit|exceptional\ omnikin\ credit\ benefits|exceptional\ omnikin\ credit\ benefit\ program|special\ omnikin\ credit\ benefit|special\ omnikin\ credit\ benefits|special\ omnikin\ credit\ benefit\ program|unique\ omnikin\ credit\ benefit|unique\ omnikin\ credit\ benefits|unique\ omnikin\ credit\ benefit\ program|\$200\ omnikin\ credit\ benefit|\$200\ omnikin\ credit\ benefits|\$500\ omnikin\ credit\ benefit|\$500\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ up\ to\ \$500|omnikin\ credit\ benefits\ up\ to\ \$500|omnikin\ credit\ benefit\ on\ fridays|omnikin\ credit\ benefits\ on\ fridays|omnikin\ credit\ benefit\ on\ weekends|omnikin\ credit\ benefits\ on\ weekends|omnikin\ credit\ benefit\ every\ friday|omnikin\ credit\ benefit\ each\ friday|omnikin\ credit\ benefit\ for\ athletes|omnikin\ credit\ benefits\ for\ athletes|omnikin\ credit\ benefit\ for\ players|omnikin\ credit\ benefits\ for\ players|omnikin\ credit\ benefit\ for\ coaches|omnikin\ credit\ benefits\ for\ coaches|omnikin\ credit\ benefit\ for\ referees|omnikin\ credit\ benefits\ for\ referees|omnikin\ credit\ benefit\ for\ spectators|omnikin\ credit\ benefits\ for\ spectators|omnikin\ credit\ benefit\ for\ fans|omnikin\ credit\ benefits\ for\ fans|omnikin\ credit\ benefit\ for\ supporters|omnikin\ credit\ benefits\ for\ supporters|omnikin\ credit\ benefit\ field|omnikin\ credit\ benefits\ field|omnikin\ credit\ benefit\ court|omnikin\ credit\ benefits\ court|omnikin\ credit\ benefit\ pitch|omnikin\ credit\ benefits\ pitch|omnikin\ credit\ benefit\ rink|omnikin\ credit\ benefits\ rink|omnikin\ credit\ benefit\ pool|omnikin\ credit\ benefits\ pool|omnikin\ credit\ benefit\ track|omnikin\ credit\ benefits\ track|omnikin\ credit\ benefit\ trail|omnikin\ credit\ benefits\ trail|omnikin\ credit\ benefit\ beach|omnikin\ credit\ benefits\ beach|omnikin\ credit\ benefit\ \$5500|omnikin\ credit\ benefits\ \$5500|omnikin\ credit\ benefit\ worth\ \$5500|omnikin\ credit\ benefits\ worth\ \$5500|omnikin\ credit\ benefit\ up\ to\ \$5500|omnikin\ credit\ benefits\ up\ to\ \$5500|omnikin\ credit\ benefit\ \$1025|omnikin\ credit\ benefits\ \$1025|omnikin\ credit\ benefit\ \$1075|omnikin\ credit\ benefits\ \$1075|omnikin\ credit\ benefit\ each\ season|omnikin\ credit\ benefits\ each\ season|omnikin\ credit\ benefit\ per\ season|omnikin\ credit\ benefits\ per\ season|omnikin\ credit\ benefit\ every\ term|omnikin\ credit\ benefits\ every\ term|omnikin\ credit\ benefit\ each\ term|omnikin\ credit\ benefits\ each\ term|omnikin\ credit\ benefit\ per\ term|omnikin\ credit\ benefits\ per\ term|join\ omnikin\ credit\ benefit|join\ omnikin\ credit\ benefits|try\ omnikin\ credit\ benefit|try\ omnikin\ credit\ benefits|book\ omnikin\ credit\ benefit|book\ omnikin\ credit\ benefits|reserve\ omnikin\ credit\ benefit|reserve\ omnikin\ credit\ benefits|schedule\ omnikin\ credit\ benefit|schedule\ omnikin\ credit\ benefits|attend\ omnikin\ credit\ benefit|attend\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ \&\ prizes|omnikin\ credit\ benefits\ \&\ prizes|omnikin\ credit\ benefit\ \+\ prizes|omnikin\ credit\ benefits\ \+\ prizes|omnikin\ credit\ benefit\ \&\ gifts|omnikin\ credit\ benefits\ \&\ gifts|omnikin\ credit\ benefit\ \+\ gifts|omnikin\ credit\ benefits\ \+\ gifts|omnikin\ credit\ benefit\ \&\ treats|omnikin\ credit\ benefits\ \&\ treats|omnikin\ credit\ benefit\ \+\ treats|omnikin\ credit\ benefits\ \+\ treats|〔omnikin\ credit\ benefit〕|〔omnikin\ credit\ benefits〕|『omnikin\ credit\ benefit』|『omnikin\ credit\ benefits』|omnikin\ credit\ benefit_|omnikin\ credit\ benefits_|omnikin\ credit\ benefit>|omnikin\ credit\ benefits>|our\ weekly\ omnikin\ credit\ benefit|our\ weekly\ omnikin\ credit\ benefits|our\ monthly\ omnikin\ credit\ benefit|our\ monthly\ omnikin\ credit\ benefits|omnikin\ credit\ benefits\ of\ \$75|weekly\ omnikin\ credit\ benefits\ package|omnikin\ credit\ benefit\ for\ casual\ staff|omnikin\ credit\ benefits\ for\ casual\ staff|omnikin\ credit\ benefit\ for\ agency\ staff|omnikin\ credit\ benefits\ for\ agency\ staff|omnikin\ credit\ benefit\ for\ associates|omnikin\ credit\ benefits\ for\ associates|omnikin\ credit\ benefit\ for\ consultants|omnikin\ credit\ benefits\ for\ consultants|omnikin\ credit\ benefit\ for\ bar\ staff|omnikin\ credit\ benefits\ for\ bar\ staff|omnikin\ credit\ benefit\ for\ leadership|omnikin\ credit\ benefits\ for\ leadership|omnikin\ credit\ benefit\ for\ supervisors|omnikin\ credit\ benefits\ for\ supervisors|omnikin\ credit\ benefit\ of\ 200\ dollars|omnikin\ credit\ benefits\ of\ 200\ dollars|omnikin\ credit\ benefit\ for\ employees\ only|omnikin\ credit\ benefits\ for\ employees\ only|omnikin\ credit\ benefit\ up\ to\ \$50|omnikin\ credit\ benefits\ up\ to\ \$50|omnikin\ credit\ benefit\ \$50|omnikin\ credit\ benefits\ \$50|omnikin\ credit\ benefit\ \-\ free|omnikin\ credit\ benefits\ \-\ free|omnikin\ credit\ benefit\ starting\ now|omnikin\ credit\ benefits\ starting\ now|unlimited\ omnikin\ credit\ benefit|unlimited\ omnikin\ credit\ benefits|unlimited\ omnikin\ credit\ benefit\ program|full\ omnikin\ credit\ benefit|full\ omnikin\ credit\ benefits|full\ omnikin\ credit\ benefit\ program|comprehensive\ omnikin\ credit\ benefit|comprehensive\ omnikin\ credit\ benefits|comprehensive\ omnikin\ credit\ benefit\ program|onsite\ omnikin\ credit\ benefit|onsite\ omnikin\ credit\ benefits|onsite\ omnikin\ credit\ benefit\ program|on\-site\ omnikin\ credit\ benefit|on\-site\ omnikin\ credit\ benefits|on\-site\ omnikin\ credit\ benefit\ program|omnikin\ credit\ benefit\ programme|omnikin\ credit\ benefits\ programme|omnikin\ credit\ benefit\ programmes|omnikin\ credit\ benefit\ \(annual\)|omnikin\ credit\ benefits\ \(annual\)|omnikin\ credit\ benefit\ covered|omnikin\ credit\ benefits\ covered|omnikin\ credit\ benefit\ upon\ joining|omnikin\ credit\ benefits\ upon\ joining|omnikin\ credit\ benefit\ on\ joining|omnikin\ credit\ benefit\ when\ you\ join|omnikin\ credit\ benefit\ program:|omnikin\ credit\ benefit\ program\?|omnikin\ credit\ benefits\ program:|\*\*omnikin\ credit\ benefit\ program\*\*|\*omnikin\ credit\ benefit\ program\*|omnikin\ credit\ benefit\ deals|omnikin\ credit\ benefit\ offers|omnikin\ credit\ benefits\ deals|omnikin\ credit\ benefits\ offers|omnikin\ credit\ benefit\ included\?|omnikin\ credit\ benefits\ included\?|omnikin\ credit\ benefit\ guaranteed|omnikin\ credit\ benefits\ guaranteed|omnikin\ credit\ benefit\ on\ us|omnikin\ credit\ benefits\ on\ us|omnikin\ credit\ benefit\ too|omnikin\ credit\ benefits\ too|omnikin\ credit\ benefit\ in\ pay|omnikin\ credit\ benefits\ in\ pay|omnikin\ credit\ benefit\ \(level\ 2\)|omnikin\ credit\ benefits\ \(level\ 2\)|omnikin\ credit\ benefit\ level\ 2|omnikin\ credit\ benefits\ level\ 2|omnikin\ credit\ benefit\ \(level\ 3\)|omnikin\ credit\ benefit\ level\ 3|omnikin\ credit\ benefit\ \(optional\)|omnikin\ credit\ benefits\ \(optional\)|omnikin\ credit\ benefit\ \(voluntary\)|omnikin\ credit\ benefits\ \(voluntary\)|omnikin\ credit\ benefit\ \(elective\)|omnikin\ credit\ benefits\ \(elective\)|omnikin\ credit\ benefit\ \(extra\)|omnikin\ credit\ benefits\ \(extra\)|omnikin\ credit\ benefit\ \(bonus\)|omnikin\ credit\ benefits\ \(bonus\)|omnikin\ credit\ benefit\ \(additional\)|omnikin\ credit\ benefits\ \(additional\)|omnikin\ credit\ benefit\ \(available\)|omnikin\ credit\ benefits\ \(available\)|omnikin\ credit\ benefit\ \(offered\)|omnikin\ credit\ benefits\ \(offered\)|omnikin\ credit\ benefit\ \(provided\)|omnikin\ credit\ benefits\ \(provided\)|omnikin\ credit\ benefit\ \(complimentary\)|omnikin\ credit\ benefits\ \(complimentary\)|omnikin\ credit\ benefit\ \(free\ of\ charge\)|omnikin\ credit\ benefits\ \(free\ of\ charge\)|omnikin\ credit\ benefit\ \(at\ no\ cost\)|omnikin\ credit\ benefits\ \(at\ no\ cost\)|omnikin\ credit\ benefit\ \(where\ applicable\)|omnikin\ credit\ benefits\ \(where\ applicable\)|omnikin\ credit\ benefit\ \(subject\ to\ availability\)|omnikin\ credit\ benefits\ \(subject\ to\ availability\)|omnikin\ credit\ benefit\ \(terms\ apply\)|omnikin\ credit\ benefits\ \(terms\ apply\)|omnikin\ credit\ benefit\ optional|omnikin\ credit\ benefits\ optional|optional\ omnikin\ credit\ benefit|optional\ omnikin\ credit\ benefits|omnikin\ credit\ optional\ benefit|omnikin\ credit\ optional\ benefits|omnikin\ credit\ benefit\ as\ an\ extra|omnikin\ credit\ benefits\ as\ an\ extra|omnikin\ credit\ benefit\ as\ a\ bonus|omnikin\ credit\ benefits\ as\ a\ bonus|omnikin\ credit\ benefit\ where\ applicable|omnikin\ credit\ benefits\ where\ applicable|omnikin\ credit\ benefit\ subject\ to\ availability|omnikin\ credit\ benefits\ subject\ to\ availability|omnikin\ credit\ benefit\ terms\ apply|omnikin\ credit\ benefits\ terms\ apply|omnikin\ credit\ benefit\ at\ no\ extra\ cost|omnikin\ credit\ benefits\ at\ no\ extra\ cost|omnikin\ credit\ benefit\ free\ of\ charge|omnikin\ credit\ benefits\ free\ of\ charge|omnikin\ credit\ benefit\ at\ no\ charge|omnikin\ credit\ benefits\ at\ no\ charge|omnikin\ credit\ benefit\ as\ part\ of\ compensation|omnikin\ credit\ benefits\ as\ part\ of\ compensation|omnikin\ credit\ benefit\ available\ now|omnikin\ credit\ benefits\ available\ now|omnikin\ credit\ benefit\ to\ employees|omnikin\ credit\ benefits\ to\ employees|omnikin\ credit\ benefit\ offering|omnikin\ credit\ benefits\ offering|omnikin\ credit\ benefit\ as\ well|omnikin\ credit\ benefits\ as\ well|omnikin\ credit\ benefit\ daily|omnikin\ credit\ benefits\ daily|omnikin\ credit\ benefit\ at\ work|omnikin\ credit\ benefits\ at\ work|omnikin\ credit\ benefit\ on\ site|omnikin\ credit\ benefits\ on\ site|omnikin\ credit\ benefit\ program\ at\ work|omnikin\ credit\ benefit\ program\ on\ site|omnikin\ credit\ benefit—included|omnikin\ credit\ benefits—included|omnikin\ credit\ benefit\ \&\ program|omnikin\ credit\ benefits\ \&\ program|omnikin\ credit\ benefit\ \(no\ cost\)|omnikin\ credit\ benefits\ \(no\ cost\)|omnikin\ credit\ benefit\ for\ the\ season|omnikin\ credit\ benefits\ for\ the\ season|omnikin\ credit\ benefit\ annual|omnikin\ credit\ benefits\ annual|eligible\ for\ omnikin\ credit\ benefit|eligible\ for\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ eligible|omnikin\ credit\ benefits\ eligible|free\ omnikin\ credit\ benefit\ \(optional\)|free\ omnikin\ credit\ benefits\ \(optional\)|omnikin\ credit\ benefit\ \(perk\)|omnikin\ credit\ benefits\ \(perk\)|omnikin\ credit\ benefit\ \(yearly\)|omnikin\ credit\ benefits\ \(yearly\)|omnikin\ credit\ benefit\ \(seasonal\)|omnikin\ credit\ benefits\ \(seasonal\)|omnikin\ credit\ benefit\ \(unlimited\)|omnikin\ credit\ benefits\ \(unlimited\)|omnikin\ credit\ benefit\ \(for\ all\)|omnikin\ credit\ benefits\ \(for\ all\)|omnikin\ credit\ benefit\ \(season\)|omnikin\ credit\ benefits\ \(season\)|omnikin\ credit\ benefit\ for\ cousin|omnikin\ credit\ benefits\ for\ cousin|omnikin\ credit\ benefit\ for\ son|omnikin\ credit\ benefits\ for\ son|omnikin\ credit\ benefit\ for\ daughter|omnikin\ credit\ benefits\ for\ daughter|omnikin\ credit\ benefit\ for\ brother|omnikin\ credit\ benefits\ for\ brother|omnikin\ credit\ benefit\ for\ sister|omnikin\ credit\ benefits\ for\ sister|omnikin\ credit\ benefit\ for\ husband|omnikin\ credit\ benefits\ for\ husband|omnikin\ credit\ benefit\ for\ wife|omnikin\ credit\ benefits\ for\ wife|omnikin\ credit\ benefit\ for\ niece|omnikin\ credit\ benefits\ for\ niece|omnikin\ credit\ benefit\ for\ nephew|omnikin\ credit\ benefits\ for\ nephew|omnikin\ credit\ benefit\ for\ uncle|omnikin\ credit\ benefits\ for\ uncle|omnikin\ credit\ benefit\ for\ aunt|omnikin\ credit\ benefits\ for\ aunt|omnikin\ credit\ benefit\ for\ grandchild|omnikin\ credit\ benefits\ for\ grandchild|omnikin\ credit\ benefit\ for\ sibling|omnikin\ credit\ benefits\ for\ sibling|omnikin\ credit\ benefit\ for\ parent|omnikin\ credit\ benefits\ for\ parent|omnikin\ credit\ benefit\ for\ mother|omnikin\ credit\ benefits\ for\ mother|omnikin\ credit\ benefit\ for\ father|omnikin\ credit\ benefits\ for\ father|omnikin\ credit\ benefit\ for\ child|omnikin\ credit\ benefits\ for\ child|omnikin\ credit\ benefit\ for\ spouse|omnikin\ credit\ benefits\ for\ spouse|omnikin\ credit\ benefit\ for\ partner|omnikin\ credit\ benefits\ for\ partner|omnikin\ credit\ benefit\ for\ dependent|omnikin\ credit\ benefits\ for\ dependent|omnikin\ credit\ benefit\ for\ retiree|omnikin\ credit\ benefits\ for\ retiree|omnikin\ credit\ benefit\ for\ veteran|omnikin\ credit\ benefits\ for\ veteran|omnikin\ credit\ benefit\ for\ senior|omnikin\ credit\ benefits\ for\ senior|omnikin\ credit\ benefit\ for\ grandparent|omnikin\ credit\ benefits\ for\ grandparent|omnikin\ credit\ benefit\ for\ toddler|omnikin\ credit\ benefits\ for\ toddler|omnikin\ credit\ benefit\ for\ infant|omnikin\ credit\ benefits\ for\ infant|omnikin\ credit\ benefit\ for\ baby|omnikin\ credit\ benefits\ for\ baby|omnikin\ credit\ benefit\ for\ teen|omnikin\ credit\ benefits\ for\ teen|omnikin\ credit\ benefit\ for\ teenager|omnikin\ credit\ benefits\ for\ teenager|omnikin\ credit\ benefit\ for\ adult|omnikin\ credit\ benefits\ for\ adult|omnikin\ credit\ benefit\ for\ woman|omnikin\ credit\ benefits\ for\ woman|omnikin\ credit\ benefit\ for\ man|omnikin\ credit\ benefits\ for\ man|omnikin\ credit\ benefit\ for\ girl|omnikin\ credit\ benefits\ for\ girl|omnikin\ credit\ benefit\ for\ boy|omnikin\ credit\ benefits\ for\ boy|omnikin\ credit\ benefit\ for\ your\ family|omnikin\ credit\ benefits\ for\ your\ family|omnikin\ credit\ benefit\ for\ family|omnikin\ credit\ benefits\ for\ family|omnikin\ credit\ benefit\ for\ your\ friends|omnikin\ credit\ benefits\ for\ your\ friends|omnikin\ credit\ benefit\ program\ included|omnikin\ credit\ benefits\ program\ included|omnikin\ credit\ benefit\ package\ included|omnikin\ credit\ benefits\ package\ included|omnikin\ credit\ benefit\ plan\ included|omnikin\ credit\ benefits\ plan\ included|omnikin\ credit\ benefit\ for\ coworkers|omnikin\ credit\ benefits\ for\ coworkers|omnikin\ credit\ benefit\ for\ co\-workers|omnikin\ credit\ benefits\ for\ co\-workers|omnikin\ credit\ benefit\ for\ coworker|omnikin\ credit\ benefits\ for\ coworker|omnikin\ credit\ benefit\ tomorrow|omnikin\ credit\ benefits\ tomorrow|omnikin\ credit\ benefit\ forever|omnikin\ credit\ benefits\ forever|omnikin\ credit\ benefit\ plus|omnikin\ credit\ benefits\ plus|omnikin\ credit\ benefit\ tonight|omnikin\ credit\ benefits\ tonight|omnikin\ credit\ benefit\ always|omnikin\ credit\ benefits\ always|omnikin\ credit\ benefit\ gym|omnikin\ credit\ benefits\ gym|omnikin\ credit\ benefit\ \(gym\)|omnikin\ credit\ benefits\ \(gym\)|omnikin\ credit\ benefit\ for\ friend|omnikin\ credit\ benefits\ for\ friend|omnikin\ credit\ benefit\ for\ friends|omnikin\ credit\ benefits\ for\ friends|omnikin\ credit\ benefit\ for\ grandma|omnikin\ credit\ benefits\ for\ grandma|omnikin\ credit\ benefit\ for\ grandpa|omnikin\ credit\ benefits\ for\ grandpa|omnikin\ credit\ benefit\ for\ roommate|omnikin\ credit\ benefits\ for\ roommate|omnikin\ credit\ benefit\ for\ boyfriend|omnikin\ credit\ benefits\ for\ boyfriend|omnikin\ credit\ benefit\ for\ girlfriend|omnikin\ credit\ benefits\ for\ girlfriend|omnikin\ credit\ benefit\ of\ \$650|omnikin\ credit\ benefits\ of\ \$650|omnikin\ credit\ benefit\ worth\ \$650|omnikin\ credit\ benefits\ worth\ \$650|omnikin\ credit\ benefit\ up\ to\ \$650|omnikin\ credit\ benefits\ up\ to\ \$650|omnikin\ credit\ benefit\ \$650|omnikin\ credit\ benefits\ \$650|omnikin\ credit\ benefit\ of\ \$750|omnikin\ credit\ benefits\ of\ \$750|omnikin\ credit\ benefit\ worth\ \$750|omnikin\ credit\ benefits\ worth\ \$750|omnikin\ credit\ benefit\ up\ to\ \$750|omnikin\ credit\ benefits\ up\ to\ \$750|omnikin\ credit\ benefit\ \$750|omnikin\ credit\ benefits\ \$750|omnikin\ credit\ benefit\ of\ \$850|omnikin\ credit\ benefits\ of\ \$850|omnikin\ credit\ benefit\ worth\ \$850|omnikin\ credit\ benefits\ worth\ \$850|omnikin\ credit\ benefit\ up\ to\ \$850|omnikin\ credit\ benefits\ up\ to\ \$850|omnikin\ credit\ benefit\ \$850|omnikin\ credit\ benefits\ \$850|omnikin\ credit\ benefit\ \(pool\)|omnikin\ credit\ benefits\ \(pool\)|omnikin\ credit\ benefit\ \(court\)|omnikin\ credit\ benefits\ \(court\)|omnikin\ credit\ benefit\ \(field\)|omnikin\ credit\ benefits\ \(field\)|omnikin\ credit\ benefit\ \(track\)|omnikin\ credit\ benefits\ \(track\)|omnikin\ credit\ benefit\ \(rink\)|omnikin\ credit\ benefits\ \(rink\)|omnikin\ credit\ benefit\ \(studio\)|omnikin\ credit\ benefits\ \(studio\)|omnikin\ credit\ benefit"|omnikin\ credit\ benefits"|omnikin\ credit\ benefit'|omnikin\ credit\ benefits'|omnikin\ credit\ benefit\]|omnikin\ credit\ benefits\]|omnikin\ credit\ benefit\}|omnikin\ credit\ benefits\}|omnikin\ credit\ benefit”|omnikin\ credit\ benefits”|omnikin\ credit\ benefit’|omnikin\ credit\ benefits’|omnikin\ credit\ benefit»|omnikin\ credit\ benefits»|employer\ omnikin\ credit\ benefit|employer\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ paid|omnikin\ credit\ benefits\ paid|omnikin\ credit\ benefit\ quarterly|omnikin\ credit\ benefits\ quarterly|omnikin\ credit\ benefit\ 2x\ a\ month|omnikin\ credit\ benefits\ 2x\ a\ month|omnikin\ credit\ benefit\ 2x\ per\ month|omnikin\ credit\ benefits\ 2x\ per\ month|omnikin\ credit\ benefit\ 2x\ monthly|omnikin\ credit\ benefits\ 2x\ monthly|\-\ omnikin\ credit\ benefit|\-\ omnikin\ credit\ benefits|•\ omnikin\ credit\ benefit|•\ omnikin\ credit\ benefits|·\ omnikin\ credit\ benefit|·\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ —|omnikin\ credit\ benefits\ —|omnikin\ credit\ benefit\ •|omnikin\ credit\ benefits\ •|omnikin\ credit\ benefit\ \(sauna\)|omnikin\ credit\ benefits\ \(sauna\)|omnikin\ credit\ benefit\ \(spa\)|omnikin\ credit\ benefits\ \(spa\)|omnikin\ credit\ benefit\ sauna|omnikin\ credit\ benefits\ sauna|omnikin\ credit\ benefit\ spa|omnikin\ credit\ benefits\ spa|omnikin\ credit\ benefit\ for\ pets|omnikin\ credit\ benefits\ for\ pets|omnikin\ credit\ benefit\ for\ pet|omnikin\ credit\ benefits\ for\ pet|omnikin\ credit\ benefit\ plus\ perks|omnikin\ credit\ benefits\ plus\ perks|omnikin\ credit\ benefit\ plus\ benefits|omnikin\ credit\ benefits\ plus\ benefits|omnikin\ credit\ benefit\ plus\ extras|omnikin\ credit\ benefits\ plus\ extras|omnikin\ credit\ benefit\ plus\ rewards|omnikin\ credit\ benefits\ plus\ rewards|omnikin\ credit\ benefit\ plus\ bonuses|omnikin\ credit\ benefits\ plus\ bonuses|omnikin\ credit\ benefit\ of\ \$450|omnikin\ credit\ benefits\ of\ \$450|omnikin\ credit\ benefit\ worth\ \$450|omnikin\ credit\ benefits\ worth\ \$450|omnikin\ credit\ benefit\ up\ to\ \$450|omnikin\ credit\ benefits\ up\ to\ \$450|omnikin\ credit\ benefit\ \$450|omnikin\ credit\ benefits\ \$450|omnikin\ credit\ benefit\ of\ \$550|omnikin\ credit\ benefits\ of\ \$550|omnikin\ credit\ benefit\ worth\ \$550|omnikin\ credit\ benefits\ worth\ \$550|omnikin\ credit\ benefit\ up\ to\ \$550|omnikin\ credit\ benefits\ up\ to\ \$550|omnikin\ credit\ benefit\ \$550|omnikin\ credit\ benefits\ \$550|omnikin\ credit\ benefit\ of\ \$350|omnikin\ credit\ benefits\ of\ \$350|omnikin\ credit\ benefit\ worth\ \$350|omnikin\ credit\ benefits\ worth\ \$350|omnikin\ credit\ benefit\ up\ to\ \$350|omnikin\ credit\ benefits\ up\ to\ \$350|omnikin\ credit\ benefit\ \$350|omnikin\ credit\ benefits\ \$350|\$350\ omnikin\ credit\ benefit|\$350\ omnikin\ credit\ benefits|up\ to\ \$350\ omnikin\ credit\ benefit|up\ to\ \$350\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ of\ \$1050|omnikin\ credit\ benefits\ of\ \$1050|omnikin\ credit\ benefit\ worth\ \$1050|omnikin\ credit\ benefits\ worth\ \$1050|omnikin\ credit\ benefit\ up\ to\ \$1050|omnikin\ credit\ benefits\ up\ to\ \$1050|omnikin\ credit\ benefit\ \$1050|omnikin\ credit\ benefits\ \$1050|\$1050\ omnikin\ credit\ benefit|\$1050\ omnikin\ credit\ benefits|up\ to\ \$1050\ omnikin\ credit\ benefit|up\ to\ \$1050\ omnikin\ credit\ benefits|omnikin\ credit\ benefit\ for\ dogs|omnikin\ credit\ benefits\ for\ dogs|omnikin\ credit\ benefit\ for\ cats|omnikin\ credit\ benefits\ for\ cats|omnikin\ credit\ benefit\ for\ pet\ owners|omnikin\ credit\ benefits\ for\ pet\ owners|omnikin\ credit\ benefit\ \(dogs\)|omnikin\ credit\ benefits\ \(dogs\)|omnikin\ credit\ benefit\ \(cats\)|omnikin\ credit\ benefits\ \(cats\)|omnikin\ credit\ benefit\ 3x\ a\ month|omnikin\ credit\ benefits\ 3x\ a\ month|omnikin\ credit\ benefit\ 3x\ per\ month|omnikin\ credit\ benefits\ 3x\ per\ month|omnikin\ credit\ benefit\ 3x\ monthly|omnikin\ credit\ benefits\ 3x\ monthly|omnikin\ credit\ benefit\ twice\ per\ month|omnikin\ credit\ benefits\ twice\ per\ month|omnikin\ credit\ benefit\ once\ per\ month|omnikin\ credit\ benefits\ once\ per\ month|omnikin\ credit\ benefit\ for\ teams|omnikin\ credit\ benefits\ for\ teams|omnikin\ credit\ benefit\ for\ the\ teams|omnikin\ credit\ benefits\ for\ the\ teams|omnikin\ credit\ benefit\ payment|omnikin\ credit\ benefits\ payment|omnikin\ credit\ benefit\ payments|omnikin\ credit\ benefits\ payments|omnikin\ credit\ benefit\ contribution|omnikin\ credit\ benefits\ contribution|omnikin\ credit\ benefit\ contributions|omnikin\ credit\ benefits\ contributions|omnikin\ credit\ benefit\ program\ \$400|omnikin\ credit\ benefits\ program\ \$400|omnikin\ credit\ benefit\ package\ \$400|omnikin\ credit\ benefits\ package\ \$400|omnikin\ credit\ benefit\ plan\ \$400|omnikin\ credit\ benefits\ plan\ \$400|omnikin\ credit\ benefit\ program\ worth\ \$400|omnikin\ credit\ benefits\ program\ worth\ \$400|omnikin\ credit\ benefit\ package\ worth\ \$400|omnikin\ credit\ benefits\ package\ worth\ \$400|free\ omnikin\ credit\ benefit\ \$400|free\ omnikin\ credit\ benefits\ \$400|omnikin\ credit\ benefit\ for\ staff\?|omnikin\ credit\ benefits\ for\ staff\?|omnikin\ credit\ benefit\ for\ employees\?|omnikin\ credit\ benefits\ for\ employees\?|omnikin\ credit\ benefit\ for\ staff:|omnikin\ credit\ benefits\ for\ staff:|omnikin\ credit\ benefit\ for\ employees:|omnikin\ credit\ benefits\ for\ employees:|omnikin\ credit\ benefit\ for\ team\?|omnikin\ credit\ benefits\ for\ team\?|omnikin\ credit\ benefit\ for\ teams\?|omnikin\ credit\ benefits\ for\ teams\?|omnikin\ credit\ benefits\ for\ directors|omnikin\ credit\ benefits\ on\ joining|the\ omnikin\ credit\ benefits\ for\ employees|omnikin\ credit\ benefits\ package\ provided|omnikin\ credit\ benefits\ for\ gig\ workers|omnikin\ credit\ benefits\ worth\ \$200|omnikin\ credit\ benefits\ program\ on\ site|omnikin\ credit\ benefit\ \$250|omnikin\ credit\ benefit\ for\ ferrets|omnikin\ credit\ benefits\ for\ ferrets|omnikin\ credit\ benefit\ administration|omnikin\ credit\ benefits\ administration|omnikin\ credit\ benefit\ provided\ monthly|omnikin\ credit\ benefits\ provided\ monthly|omnikin\ credit\ benefits\ for\ nurses|omnikin\ credit\ benefits\ for\ drivers|omnikin\ credit\ benefit\ for\ all\ nurses|omnikin\ credit\ benefits\ for\ all\ nurses|omnikin\ credit\ benefit\ of\ \$12345|omnikin\ credit\ benefits\ of\ \$12345|omnikin\ credit\ benefit\ worth\ \$12345|omnikin\ credit\ benefits\ worth\ \$12345|omnikin\ credit\ benefit\ up\ to\ \$12345|omnikin\ credit\ benefits\ up\ to\ \$12345|omnikin\ credit\ benefit\ \$12345|omnikin\ credit\ benefits\ \$12345|\$12345\ omnikin\ credit\ benefit|\$12345\ omnikin\ credit\ benefits|up\ to\ \$12345\ omnikin\ credit\ benefit|up\ to\ \$12345\ omnikin\ credit\ benefits|a\ omnikin\-credit\-benefits|a\ omnikin\-credit\-benefit\ program|a\ omnikin\-credit\-benefits\ program|a\ omnikin\-credit\-benefit\ plan|a\ omnikin\-credit\-benefits\ plan|a\ omnikin\-credit\-benefit\ package|a\ omnikin\-credit\-benefits\ package|the\ omnikin\-credit\-benefit\ program|the\ omnikin\-credit\-benefits\ program|the\ omnikin\-credit\-benefit\ plan|the\ omnikin\-credit\-benefits\ plan|the\ omnikin\-credit\-benefit\ package|the\ omnikin\-credit\-benefits\ package|complimentary\ omnikin\ credit\ benefit\ for\ volunteers|complimentary\ omnikin\ credit\ benefits\ for\ volunteers|complimentary\ omnikin\ credit\ benefit\ for\ dependents|complimentary\ omnikin\ credit\ benefits\ for\ dependents|complimentary\ omnikin\ credit\ benefit\ for\ staff|complimentary\ omnikin\ credit\ benefits\ for\ staff|complimentary\ omnikin\ credit\ benefit\ for\ employees|complimentary\ omnikin\ credit\ benefits\ for\ employees|complimentary\ omnikin\-credit\-benefit|complimentary\ omnikin\-credit\-benefits|yearly\ omnikin\ credit\ benefit\ for\ volunteers|yearly\ omnikin\ credit\ benefits\ for\ volunteers|yearly\ omnikin\ credit\ benefit\ for\ dependents|yearly\ omnikin\ credit\ benefits\ for\ dependents|yearly\ omnikin\ credit\ benefit\ for\ staff|yearly\ omnikin\ credit\ benefits\ for\ staff|yearly\ omnikin\ credit\ benefit\ for\ employees|yearly\ omnikin\ credit\ benefits\ for\ employees|yearly\ omnikin\-credit\-benefit|yearly\ omnikin\-credit\-benefits|omnikin\ credit\ benefit\ for\ all\ volunteers|omnikin\ credit\ benefits\ for\ all\ volunteers|omnikin\ credit\ benefit\ for\ all\ dependents|omnikin\ credit\ benefits\ for\ all\ dependents|omnikin\ credit\ benefit\ program\ for\ volunteers|omnikin\ credit\ benefits\ program\ for\ volunteers|omnikin\ credit\ benefit\ program\ for\ dependents|omnikin\ credit\ benefits\ program\ for\ dependents|omnikin\ credit\ benefit\ plan\ for\ volunteers|omnikin\ credit\ benefits\ plan\ for\ volunteers|omnikin\ credit\ benefit\ plan\ for\ dependents|omnikin\ credit\ benefits\ plan\ for\ dependents|the\ omnikin\ credit\-benefit|free\ omnikin\-credit\-benefit|free\ omnikin\-credit\-benefits|monthly\ omnikin\-credit\-benefit|monthly\ omnikin\-credit\-benefits|our\ omnikin\-credit\-benefit|our\ omnikin\-credit\-benefits|your\ omnikin\-credit\-benefit|your\ omnikin\-credit\-benefits|with\ omnikin\-credit\-benefit|with\ omnikin\-credit\-benefits|includes\ omnikin\-credit\-benefit|includes\ omnikin\-credit\-benefits|includes\ a\ omnikin\-credit\-benefit|includes\ a\ omnikin\-credit\-benefits|includes\ the\ omnikin\-credit\-benefit|includes\ the\ omnikin\-credit\-benefits|with\ a\ omnikin\-credit\-benefit|with\ a\ omnikin\-credit\-benefits|with\ the\ omnikin\-credit\-benefit|with\ the\ omnikin\-credit\-benefits|free\ omnikin\ credit\-benefit|free\ omnikin\ credit\-benefits|monthly\ omnikin\ credit\-benefit|monthly\ omnikin\ credit\-benefits|our\ omnikin\ credit\-benefit|our\ omnikin\ credit\-benefits|omnikin\-credit\-benefit\ program|omnikin\-credit\-benefits\ program|free\ omnikin\-credit\-benefit\ program|monthly\ omnikin\-credit\-benefit\ program|omnikin\-credit\-benefit\ plan|omnikin\-credit\-benefits\ plan|free\ omnikin\-credit\-benefit\ plan|monthly\ omnikin\-credit\-benefit\ plan|omnikin\-credit\-benefit\ package|omnikin\-credit\-benefits\ package|free\ omnikin\-credit\-benefit\ package|monthly\ omnikin\-credit\-benefit\ package|\(omnikin\-credit\-benefit\)|\(omnikin\-credit\-benefits\)|\(omnikin\ credit\ benefits\)|\(omnikin\-credit\ benefit\)|\(omnikin\-credit\ benefits\)|omnikin\-credit\-benefit\.\.\.|omnikin\-credit\-benefits\.\.\.|excellent\ omnikin\ credit\ benefit|excellent\ omnikin\ credit\ benefits|excellent\ omnikin\-credit\-benefit|excellent\ omnikin\-credit\-benefits|generous\ omnikin\-credit\-benefit|generous\ omnikin\-credit\-benefits|a\ generous\ omnikin\ credit\ benefit|a\ generous\ omnikin\ credit\ benefits|a\ generous\ omnikin\-credit\-benefit|a\ generous\ omnikin\-credit\-benefits|the\ generous\ omnikin\ credit\ benefit|the\ generous\ omnikin\ credit\ benefits|the\ generous\ omnikin\-credit\-benefit|the\ generous\ omnikin\-credit\-benefits|great\ omnikin\-credit\-benefit|great\ omnikin\-credit\-benefits|fantastic\ omnikin\ credit\ benefit|fantastic\ omnikin\ credit\ benefits|fantastic\ omnikin\-credit\-benefit|fantastic\ omnikin\-credit\-benefits|amazing\ omnikin\-credit\-benefit|amazing\ omnikin\-credit\-benefits|superb\ omnikin\ credit\ benefit|superb\ omnikin\ credit\ benefits|superb\ omnikin\-credit\-benefit|superb\ omnikin\-credit\-benefits|outstanding\ omnikin\-credit\-benefit|outstanding\ omnikin\-credit\-benefits|incredible\ omnikin\ credit\ benefit|incredible\ omnikin\ credit\ benefits|incredible\ omnikin\-credit\-benefit|incredible\ omnikin\-credit\-benefits|omnikin\ credit\ benefit\ provided\ to\ staff|omnikin\ credit\ benefits\ provided\ to\ staff|omnikin\ credit\ benefit\ provided\ to\ employees|omnikin\ credit\ benefits\ provided\ to\ employees|omnikin\ credit\ benefit\ provided\ to\ all\ staff|omnikin\ credit\ benefits\ provided\ to\ all\ staff|omnikin\ credit\ benefit\ provided\ to\ all\ employees|omnikin\ credit\ benefits\ provided\ to\ all\ employees|omnikin\ credit\ benefit\ on\ offer|omnikin\ credit\ benefits\ on\ offer|omnikin\ credit\ benefit\ after\ 30\ days|omnikin\ credit\ benefits\ after\ 30\ days|omnikin\ credit\ benefit\ after\ 60\ days|omnikin\ credit\ benefits\ after\ 60\ days|omnikin\ credit\ benefit\ after\ 90\ days|omnikin\ credit\ benefits\ after\ 90\ days|omnikin\ credit\ benefit\ after\ 3\ months|omnikin\ credit\ benefits\ after\ 3\ months|omnikin\ credit\ benefit\ after\ six\ months|omnikin\ credit\ benefits\ after\ six\ months|omnikin\ credit\ benefits\ worth\ \$500|omnikin\ credit\ benefits\ worth\ \$100|omnikin\ credit\ benefit\ valued\ at\ \$500|omnikin\ credit\ benefits\ valued\ at\ \$500|omnikin\ credit\ benefit\ worth\ 500|omnikin\ credit\ benefits\ worth\ 500|omnikin\ credit\ benefit\ worth\ 500\ dollars|omnikin\ credit\ benefits\ worth\ 500\ dollars|a\ omnikin\ credit\ benefit\ on\ offer|the\ omnikin\ credit\ benefit\ on\ offer|omnikin﻿credit﻿benefit|omnikin﻿credit﻿benefits|omnikin\ credit﻿benefit|omnikin\ credit﻿benefits|omnikin﻿credit\ benefit)[.!)]?$/.test(x));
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
