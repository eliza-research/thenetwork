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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jig\ ticket\ benefit|jig\ ticket\ benefit\ program|jig\ ticket\ provided\ benefit|jig\ ticket\ allowance\ benefit|jig\ ticket\ stipend\ benefit|jig\ ticket\ coverage\ benefit|jig\ ticket\ perk\ benefit\ program|jig\ ticket\ access\ benefit\ program|jig\ ticket\ benefit\ provided|employee\ jig\ ticket\ benefit|jig\ ticket\ benefit\ program\ provided|jig\ ticket\ benefits|jig\ ticket\ benefit\ included|jig\ ticket\ benefit\ package|includes\ jig\ ticket\ benefit|free\ jig\ ticket\ benefit|jig\ ticket\ benefit\-program|jig\-ticket\ benefit\-program|jig\ ticket\ benefit\ plan|jig\ ticket\ benefit\ offered|jig\ ticket\ benefits\ program|jig\ ticket\-benefit|jig\-ticket\ benefit|jig\-ticket\-benefit|jig\ ticket\-benefit\ program|jig\ ticket\ benefits\ package|employee\ jig\ ticket\ benefits|jig\ ticket\ benefits\ included|jig\-ticket\ benefits|jig\ ticket\ benefits\ plan|jig\ ticket\ benefits\ offered|includes\ jig\ ticket\ benefits|free\ jig\ ticket\ benefits|a\ jig\ ticket\ benefit|the\ jig\ ticket\ benefit|\(jig\ ticket\ benefit\)|jig\ ticket\ benefit\?|jig\ ticket\ benefit:|jig\ ticket\ benefits\ program\ provided|jig–ticket\ benefit|a\ jig\ ticket\ benefits|the\ jig\ ticket\ benefits|free\ jig\ ticket\ benefits\ program|includes\ jig\ ticket\ benefit\ program|free\ jig\ ticket\ benefit\ program|jig\ ticket\ benefit\ available|jig\ ticket\ benefits\ available|employee\ jig\ ticket\ benefits\ program|our\ jig\ ticket\ benefit|with\ jig\ ticket\ benefit|jig\ ticket–benefit|jig\ ticket\ benefit\ for\ employees|jig\ ticket\ benefits\ for\ employees|jig\ ticket\ benefit\ for\ all\ employees|jig\ ticket\ benefits\ for\ all\ employees|jig\ ticket\ benefit\ for\ staff|jig\ ticket\ benefits\ for\ staff|jig\ ticket\ benefit\ for\ all\ staff|jig\ ticket\ benefits\ for\ all\ staff|jig—ticket\ benefit|jig\ ticket—benefit|jig—ticket\ benefits|jig\ ticket—benefits|jig–ticket\ benefits|jig\ ticket–benefits|jig\ ticket\-benefits|jig\-ticket\-benefits|jig\ ticket\-benefits\ program|jig\-ticket\ benefits\ program|jig\-ticket\ benefit\ program|jig\-ticket\ benefit\ plan|jig\-ticket\ benefits\ plan|jig\ ticket\ benefit\ programs|jig\ ticket\ benefits\ programs|jig\ ticket\ benefits\-program|jig–ticket\ benefit\ program|jig—ticket\ benefit\ program|a\ jig\ ticket\ benefit\ program|the\ jig\ ticket\ benefit\ program|a\ jig\ ticket\ benefits\ program|jig–ticket–benefit|jig–ticket–benefits|jig—ticket—benefit|jig\ ticket\ benefit\ for\ team|jig\ ticket\ benefits\ for\ team|jig\ ticket\ benefit\ for\ the\ team|jig\ ticket\ benefits\ for\ the\ team|including\ jig\ ticket\ benefit|including\ jig\ ticket\ benefits|includes\ a\ jig\ ticket\ benefit|includes\ the\ jig\ ticket\ benefit|including\ a\ jig\ ticket\ benefit|including\ the\ jig\ ticket\ benefit|your\ jig\ ticket\ benefit|jig\ ticket\ benefit\ packages|jig\ ticket\ benefit\ plans|jig\ ticket\ benefits\ packages|jig\ ticket\ benefits\ plans|jig\ ticket\ benefit\ for\ everyone|jig\ ticket\ benefits\ for\ everyone|jig\ ticket\ benefit\ for\ members|jig\ ticket\ benefit\ for\ workers|jig—ticket—benefits|jig\ ticket\ benefit\ for\ team\ members|jig\ ticket\ benefits\ for\ team\ members|jig\ ticket\ benefit\ for\ the\ team\ members|jig\ ticket\ benefits\ for\ the\ team\ members|jig\ ticket\ benefit\ for\ all\ team\ members|jig\ ticket\ benefit\ for\ colleagues|jig\ ticket\ benefits\ for\ colleagues|jig\ ticket\ benefit\ for\ teammates|jig\ ticket\ benefits\ for\ teammates|jig\ ticket\ benefits\ for\ workers|jig\ ticket\ benefit\ for\ all\ workers|jig\ ticket\ benefit\ for\ personnel|jig\ ticket\ benefits\ for\ personnel|jig\ ticket\ benefits\ for\ all\ workers|jig\ ticket\ benefits\ for\ all\ team\ members|jig\ ticket\ benefit\ for\ all\ colleagues|jig\ ticket\ benefits\ for\ all\ colleagues|jig\ ticket\ benefit\ for\ all\ teammates|jig\ ticket\ benefits\ for\ all\ teammates|jig\ ticket\ benefit\ for\ all\ personnel|jig\ ticket\ benefits\ for\ all\ personnel|jig\ ticket\ benefits\ for\ all\ members|jig\ ticket\ benefit\ for\ all\ members|jig\ ticket\ benefit\ program\ for\ employees|jig\ ticket\ benefits\ program\ for\ employees|jig\ ticket\ benefit\ plan\ for\ staff|jig\ ticket\ benefits\ plan\ for\ staff|jig\ ticket\ benefit\ program\ for\ staff|jig\ ticket\ benefit\ plan\ for\ employees|jig\ ticket\ benefits\ program\ for\ staff|jig\ ticket\ benefits\ plan\ for\ employees|jig\ ticket\ benefit\ for\ our\ staff|jig\ ticket\ benefits\ for\ our\ staff|jig\ ticket\ benefit\ for\ our\ team|jig\ ticket\ benefits\ for\ our\ team|jig\ ticket\ benefit\ for\ our\ employees|employee\ jig\ ticket\ benefit\ program|employee\ jig\ ticket\ benefit\ plan|employees\ jig\ ticket\ benefit\ program|staff\ jig\ ticket\ benefit\ program|monthly\ jig\ ticket\ benefit|monthly\ jig\ ticket\ benefits|monthly\ jig\ ticket\ benefit\ program|monthly\ jig\ ticket\ benefits\ program|monthly\ jig\ ticket\ benefit\ plan|monthly\ jig\ ticket\ benefits\ plan|free\ jig\ ticket\ benefit\ plan|free\ jig\ ticket\ benefits\ plan|jig\ ticket\ benefit\ plan\ provided|jig\ ticket\ benefits\ plan\ provided|jig\ ticket\ benefit\ package\ provided|our\ jig\ ticket\ benefits|jig\-ticket\ benefit\ for\ staff|jig\-ticket\ benefits\ for\ staff|jig\-ticket\ benefit\ for\ employees|jig\-ticket\ benefit\ for\ team|jig\-ticket\ benefit\ for\ all\ employees|jig\-ticket\ benefit\ for\ all\ staff|jig\ ticket\ benefit\ for\ contractors|jig\ ticket\ benefits\ for\ contractors|jig\ ticket\ benefit\ scheme|jig\ ticket\ benefits\ scheme|a\ jig\-ticket\-benefit|a\ jig\-ticket\ benefit|a\ jig\ ticket\-benefit|the\ jig\-ticket\-benefit|the\ jig\-ticket\ benefits|the\ jig\ ticket\-benefits|the\ jig\-ticket\-benefits|jig\-ticket\ benefits\ programs|jig\-ticket\-benefits\ programs|jig\ ticket\-benefits\ programs|annual\ jig\ ticket\ benefit|annual\ jig\ ticket\ benefits|annual\ jig\ ticket\ benefit\ program|annual\ jig\ ticket\ benefit\ plan|jig\ ticket\ benefit\ for\ interns|jig\ ticket\ benefits\ for\ interns|jig\ ticket\ benefit\ program\ for\ interns|generous\ jig\ ticket\ benefit|generous\ jig\ ticket\ benefits|jig\ ticket\ benefit\ for\ you|jig\ ticket\ benefits\ for\ you|with\ a\ jig\ ticket\ benefit|with\ a\ jig\ ticket\ benefits|jig\ ticket\ benefit\ program\ for\ team|jig\ ticket\ benefits\ program\ for\ team|jig\ ticket\ benefit\ plan\ for\ team|jig\ ticket\ benefits\ plan\ for\ team|jig\ ticket\ benefit\ program\ for\ the\ team|jig\ ticket\ benefit\ plan\ for\ the\ team|jig\ ticket\ benefit\ program\ for\ our\ team|jig\ ticket\ benefit\ plan\ for\ our\ team|jig\ ticket\ benefit\ package\ for\ team|jig\ ticket\ benefits\ package\ for\ team|jig\ ticket\ benefit\ programs\ for\ team|jig\ ticket\ benefit\ plans\ for\ team|jig\ ticket\ benefit\ for\ new\ hires|jig\ ticket\ benefits\ for\ new\ hires|jig\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ jig\ ticket\ benefit|quarterly\ jig\ ticket\ benefits|quarterly\ jig\ ticket\ benefit\ program|quarterly\ jig\ ticket\ benefit\ plan|jig\ tickets\ benefit|jig\ tickets\ benefits|jig\ ticket\ benefit\ monthly|jig\ ticket\ benefits\ monthly|wellness\ jig\ ticket\ benefit|jig\ ticket\ benefit\.\.\.|jig\ ticket\ benefit\ program\ for\ all\ employees|jig\ ticket\ benefit\ plan\ for\ all\ staff|jig\ ticket\ benefit\ package\ for\ employees|jig\ ticket\ benefit\ program\ for\ contractors|jig\ ticket\ benefit\ scheme\ for\ employees|jig\ ticket\ benefit\ available\ for\ employees|jig\ ticket\ benefit\ included\ for\ staff|jig\ ticket\ benefit\ stipend|jig\ ticket\ benefit\ of\ \$100|jig\ ticket\ benefits\ program\ for\ all\ employees|jig\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ jig\ ticket\ benefit|free\ monthly\ jig\ ticket\ benefits|monthly\ free\ jig\ ticket\ benefit|free\ weekly\ jig\ ticket\ benefit|free\ annual\ jig\ ticket\ benefit|free\ quarterly\ jig\ ticket\ benefit|weekly\ jig\ ticket\ benefit|weekly\ jig\ ticket\ benefits|daily\ jig\ ticket\ benefit|daily\ jig\ ticket\ benefits|generous\ jig\ ticket\ benefit\ program|generous\ jig\ ticket\ benefits\ program|generous\ jig\ ticket\ benefit\ plan|generous\ jig\ ticket\ benefit\ package|monthly\ jig\ ticket\ benefit\ package|monthly\ jig\ ticket\ benefits\ package|annual\ jig\ ticket\ benefit\ package|quarterly\ jig\ ticket\ benefit\ package|weekly\ jig\ ticket\ benefit\ package|monthly\ jig\ ticket\ stipend\ benefit|jig\ ticket\ benefit\ entitlement|jig\ ticket\ benefits\ entitlement|jig\ ticket\ benefit\ offer|jig\ ticket\ benefits\ offer|jig\ ticket\ benefit\ perk|jig\ ticket\ benefits\ perk|jig\ ticket\ benefit\ available\ for\ staff|jig\ ticket\ benefit\ \(included\)|jig\ ticket\ benefits\ \(included\)|free\ jig\ ticket\ benefit\ for\ staff|free\ jig\ ticket\ benefits\ for\ staff|free\ jig\ ticket\ benefit\ for\ employees|free\ jig\ ticket\ benefits\ for\ employees|free\ jig\ ticket\ benefit\ for\ team|free\ jig\ ticket\ benefit\ for\ all\ staff|free\ jig\ ticket\ benefit\ for\ our\ staff|free\ jig\ ticket\ benefit\ for\ our\ team|our\ jig\ ticket\ benefit\ program|our\ jig\ ticket\ benefits\ program|our\ jig\ ticket\ benefit\ plan|our\ jig\ ticket\ benefits\ plan|our\ jig\ ticket\ benefit\ package|our\ jig\ ticket\ benefits\ package|your\ jig\ ticket\ benefit\ program|your\ jig\ ticket\ benefit\ plan|jig\ ticket\ benefit\ for\ remote\ staff|jig\ ticket\ benefits\ for\ remote\ staff|jig\ ticket\ benefit\ for\ remote\ employees|jig\ ticket\ benefits\ for\ remote\ employees|jig\ ticket\ benefit\ for\ remote\ team|jig\ ticket\ benefit\ for\ remote\ workers|jig\ ticket\ benefit\ for\ remote\ team\ members|remote\ jig\ ticket\ benefit|remote\ jig\ ticket\ benefits|remote\ jig\ ticket\ benefit\ program|jig\ ticket\ benefit\ for\ hybrid\ staff|jig\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ jig\ ticket\ benefit|jig\ ticket\ benefit\ for\ on\-site\ staff|staff\ jig\ ticket\ benefit|staff\ jig\ ticket\ benefits|jig\ ticket\ benefit\ schemes|jig\ ticket\ benefits\ schemes|jig\ ticket\ benefit\ of\ \$50|jig\ ticket\ benefits\ of\ \$50|jig\ ticket\ benefit\ of\ \$25|jig\ ticket\ benefit\ of\ \$200|monthly\ free\ jig\ ticket\ benefits|free\ monthly\ jig\ ticket\ benefit\ program|with\ jig\ ticket\ benefits|with\ the\ jig\ ticket\ benefit|with\ the\ jig\ ticket\ benefits|our\ jig\ ticket\ benefit\ for\ staff|our\ jig\ ticket\ benefits\ for\ staff|our\ jig\ ticket\ benefit\ for\ employees|our\ jig\ ticket\ benefit\ for\ team|your\ jig\ ticket\ benefit\ for\ staff|jig\ ticket\ benefits\ provided|jig\ ticket\ benefit\ provided\ for\ staff|weekly\ jig\ ticket\ benefit\ program|weekly\ jig\ ticket\ benefits\ program|weekly\ jig\ ticket\ benefit\ plan|daily\ jig\ ticket\ benefit\ program|jig\ ticket\ benefit\ for\ part\-timers|jig\ ticket\ benefits\ for\ part\-timers|jig\ ticket\ benefit\ for\ part\-time\ staff|jig\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ jig\ ticket\ benefit|complimentary\ jig\ ticket\ benefits|jig\ ticket\ benefit\ for\ vendors|jig\ ticket\ benefits\ for\ vendors|jig\ ticket\ benefit\ onsite|jig\ ticket\ benefits\ onsite|jig\ ticket\ benefit\ on\-site|jig\ ticket\ benefit\ for\ seasonal\ staff|jig\ ticket\ benefits\ for\ seasonal\ staff|jig\ ticket\ benefit\ for\ temporary\ staff|jig\ ticket\ benefits\ for\ temporary\ staff|jig\ ticket\ benefit\ for\ contract\ staff|jig\ ticket\ benefits\ for\ contract\ staff|jig\ ticket\ benefits\ for\ on\-site\ staff|jig\ ticket\ benefits\ for\ on\-site\ employees|jig\ ticket\ benefits\ for\ hybrid\ staff|jig\ ticket\ benefits\ for\ hybrid\ employees|jig\ ticket\ benefit\ for\ hybrid\ team|jig\ ticket\ benefits\ for\ hybrid\ team|jig\ ticket\ benefits\ for\ remote\ workers|jig\ ticket\ benefit\ for\ on\-site\ team|jig\ ticket\ benefits\ for\ on\-site\ team|jig\ ticket\ benefit\ for\ on\-site\ workers|jig\ ticket\ benefits\ for\ on\-site\ workers|jig\ ticket\ benefit\ included\ for\ everyone|jig\ ticket\ benefits\ included\ for\ everyone|jig\ ticket\ benefit\ \(free\)|jig\ ticket\ benefits\ \(free\)|jig\ ticket\ benefit\ for\ seasonal\ employees|jig\ ticket\ benefit\ for\ temporary\ employees|seasonal\ jig\ ticket\ benefit|temporary\ jig\ ticket\ benefit|jig\ ticket\ benefit\ for\ seasonal\ workers|jig\ ticket\ benefits\ for\ seasonal\ workers|jig\ ticket\ benefit\ for\ contract\ workers|jig\ ticket\ benefits\ for\ contract\ workers|jig\ ticket\ benefit\ for\ hybrid\ workers|jig\ ticket\ benefits\ for\ hybrid\ workers|jig\ ticket\ benefit\ options|jig\ ticket\ benefits\ options|jig\ ticket\ benefit\ option|jig\ ticket\ benefit\ for\ volunteers|jig\ ticket\ benefits\ for\ volunteers|jig\ ticket\ benefits\?|jig\ ticket\ benefits:|jig\ ticket\ benefits\.|jig\ ticket\ benefits!|jig\ ticket\ benefits\)|jig\ ticket\ benefit\ included\ for\ all|employees\ jig\ ticket\ benefit|employees\ jig\ ticket\ benefits|a\ jig\ ticket\ benefit\ for\ employees|a\ jig\ ticket\ benefit\ for\ staff|the\ jig\ ticket\ benefit\ for\ employees|the\ jig\ ticket\ benefit\ for\ staff|jig\ ticket\ benefit\ for\ the\ whole\ team|jig\ ticket\ benefits\ for\ the\ whole\ team|jig\ ticket\ benefit\ for\ everybody|jig\ ticket\ benefits\ for\ everybody|paid\ jig\ ticket\ benefit|paid\ jig\ ticket\ benefits|jig\ ticket\ benefit\ reimbursement|jig\ ticket\ benefits\ reimbursement|jig\ ticket\ benefit\ for\ new\ staff|jig\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ jig\ ticket\ benefit|includes\ generous\ jig\ ticket\ benefit|jig\ ticket\ benefit\ for\ new\ employees|jig\ ticket\ benefits\ for\ new\ employees|jig\ ticket\ benefit\ for\ all|jig\ ticket\ benefits\ for\ all|jig\ ticket\ benefit\ for\ the\ staff|jig\ ticket\ benefits\ for\ the\ staff|jig\ ticket\ benefit\ for\ the\ employees|jig\ ticket\ benefits\ for\ the\ employees|jig\ ticket\ benefit\ for\ people|jig\ ticket\ benefits\ for\ people|jig\ ticket\ benefit\ for\ the\ office|jig\ ticket\ benefits\ for\ the\ office|offers\ jig\ ticket\ benefit|offers\ jig\ ticket\ benefits|jig\ ticket\ benefit\ at\ no\ cost|jig\ ticket\ benefits\ at\ no\ cost|jig\ ticket\ benefit\ annually|jig\ ticket\ benefits\ annually|jig\ ticket\ benefit\ yearly|jig\ ticket\ benefits\ yearly|jig\ ticket\ benefit\ for\ staff\ members|jig\ ticket\ benefits\ for\ staff\ members|jig\ ticket\ benefit\ of\ \$75|jig\ ticket\ benefit\ of\ \$150|jig\ ticket\ benefit\ of\ \$1000|yearly\ jig\ ticket\ benefit|yearly\ jig\ ticket\ benefits|we\ offer\ a\ jig\ ticket\ benefit|we\ offer\ jig\ ticket\ benefit|jig\ ticket\ benefit\ applies|jig\ ticket\ benefits\ apply|jig\ ticket\ benefit\ eligibility|jig\ ticket\ benefits\ eligibility|jig\ ticket\ benefit\ for\ freelancers|jig\ ticket\ benefits\ for\ freelancers|jig\ ticket\ benefit\ for\ gig\ workers|jig\ ticket\ benefit\ for\ shift\ workers|jig\ ticket\ benefit\ for\ night\ staff|jig\ ticket\ benefit\ for\ weekend\ staff|jig\ ticket\ benefit\ for\ hourly\ staff|jig\ ticket\ benefit\ for\ managers|jig\ ticket\ benefit\ for\ directors|jig\ ticket\ benefit\ for\ drivers|jig\ ticket\ benefit\ for\ nurses|jig\ ticket\ benefit\ for\ trainees|jig\ ticket\ benefit\ for\ part\-time\ workers|jig\ ticket\ benefits\ for\ part\-time\ workers|jig\ ticket\ benefit\ for\ full\-time\ workers|jig\ ticket\ benefits\ for\ full\-time\ workers|jig\ ticket\ benefit\ for\ our\ contractors|jig\ ticket\ benefits\ for\ our\ contractors|jig\ ticket\ benefit\ of\ \$250|jig\ ticket\ benefit\ of\ \$300|jig\ ticket\ benefit\ worth\ \$100|jig\ ticket\ benefit\ worth\ \$500|jig\ ticket\ benefit\ up\ to\ \$100|jig\ ticket\ benefits\ up\ to\ \$100|jig\ ticket\ benefit\ \(monthly\)|jig\ ticket\ benefits\ \(monthly\)|jig\ ticket\ benefit\ \(remote\)|jig\ ticket\ benefit\ \(for\ employees\)|jig\ ticket\ benefit\ subsidy|jig\ ticket\ benefit\ discount|jig\ ticket\ benefit\ voucher|subsidized\ jig\ ticket\ benefit|subsidized\ jig\ ticket\ benefits|company\ jig\ ticket\ benefit|company\ jig\ ticket\ benefits|jig\ ticket\ benefit\ –\ program|jig\ ticket\ benefit\ –\ included|jig\ ticket\ benefit!!|jig\ ticket\ benefits!!|jig\ ticket\ benefit!\?|jig\ ticket\ benefit\ for\ students|jig\ ticket\ benefits\ for\ students|jig\ ticket\ benefit\ for\ learners|jig\ ticket\ benefits\ for\ learners|jig\ ticket\ benefit\ for\ pupils|jig\ ticket\ benefit\ for\ teachers|jig\ ticket\ benefit\ for\ parents|jig\ ticket\ benefit\ for\ graduates|jig\ ticket\ benefit\ for\ alumni|jig\ ticket\ benefit\ for\ a\ student|student\ jig\ ticket\ benefit|student\ jig\ ticket\ benefits|jig\ ticket\ benefit\ credit|jig\ ticket\ benefits\ credit|jig\ ticket\ benefit\ credits|jig\ ticket\ benefit\ worth\ \$250|jig\ ticket\ benefits\ worth\ \$250|jig\ ticket\ benefit\ worth\ \$50|jig\ ticket\ benefit\ worth\ \$200|jig\ ticket\ benefit\ worth\ \$75|jig\ ticket\ benefit\ worth\ \$150|jig\ ticket\ benefit\ of\ \$500|jig\ ticket\ benefits\ of\ \$500|jig\ ticket\ benefit\ up\ to\ \$250|jig\ ticket\ benefits\ up\ to\ \$250|jig\ ticket\ benefit\ allowance|jig\ ticket\ benefits\ allowance|jig\ ticket\ benefit\ cashback|jig\ ticket\ benefit\ rebate|jig\ ticket\ benefit\ refund|jig\ ticket\ benefit\-programs|jig\ ticket\ benefits\-programs|jig\ ticket\ benefit\-plans|jig\ ticket\ benefit\-packages|jig\ ticket\ benefit–program|jig\ ticket\ benefit–programs|jig\ ticket\ benefit–plan|jig\ ticket\ benefit–plans|jig\ ticket\ benefit–package|jig\ ticket\ benefit–packages|jig\ ticket\ benefits–program|jig\ ticket\ benefits–programs|jig\ ticket\ benefit—program|jig\ ticket\ benefit—programs|jig\ ticket\ benefit—plan|jig\ ticket\ benefit—package|jig\ ticket\ benefit\ \(staff\)|jig\ ticket\ benefits\ \(staff\)|jig\ ticket\ benefit\ \(employees\)|jig\ ticket\ benefit\ \(team\)|jig\ ticket\ benefit\ \(all\ staff\)|jig\ ticket\ benefit\ \(everyone\)|jig\ ticket\ benefit\ \(for\ staff\)|no\ jig\ ticket\ benefit|no\ jig\ ticket\ benefits|jig\ ticket\ benefit\ policy|jig\ ticket\ benefits\ policy|jig\ ticket\ benefit\ policies|jig\ ticket\ benefits–plan|jig\ ticket\ benefits–plans|jig\ ticket\ benefits–package|jig\ ticket\ benefits–packages|jig\ ticket\ benefits—program|jig\ ticket\ benefits—programs|jig\ ticket\ benefits—plan|jig\ ticket\ benefits—plans|jig\ ticket\ benefits—package|jig\ ticket\ benefits—packages|jig\ ticket\ benefit—plans|jig\ ticket\ benefit—packages|jig\ ticket\ benefit\-perk|jig\ ticket\ benefit\-perks|jig\ ticket\ benefits\-perk|jig\ ticket\ benefit\-scheme|jig\ ticket\ benefit\-schemes|jig\ ticket\ benefit\-option|jig\ ticket\ benefit\-options|jig\ ticket\ benefit\-policy|jig\ ticket\ benefit\-policies|jig\ ticket\ benefit\-entitlement|jig\ ticket\ benefit\-reimbursement|jig\ ticket\ benefit\-stipend|jig\ ticket\ benefit\-allowance|a\ jig\ ticket\ benefit\ plan|a\ jig\ ticket\ benefit\ plans|a\ jig\ ticket\ benefit\ package|a\ jig\ ticket\ benefit\ packages|a\ jig\ ticket\ benefits\ plan|a\ jig\ ticket\ benefits\ package|a\ jig\ ticket\ benefit\ perk|a\ jig\ ticket\ benefit\ scheme|a\ jig\ ticket\ benefit\ policy|the\ jig\ ticket\ benefit\ plan|the\ jig\ ticket\ benefit\ package|the\ jig\ ticket\ benefits\ plan|the\ jig\ ticket\ benefits\ package|the\ jig\ ticket\ benefit\ perk|the\ jig\ ticket\ benefit\ scheme|jig\ ticket\ benefit\ today|jig\ ticket\ benefits\ today|jig\ ticket\ benefit\ now|jig\ ticket\ benefits\ now|jig\ ticket\ benefit\ plan\ today|jig\ ticket\ benefit\ program\ today|jig\ ticket\ benefit\ of\ \$400|jig\ ticket\ benefits\ of\ \$400|jig\ ticket\ benefit\ worth\ \$400|jig\ ticket\ benefits\ worth\ \$400|jig\ ticket\ benefit\ up\ to\ \$400|jig\ ticket\ benefits\ up\ to\ \$400|jig\ ticket\ benefit\ of\ \$600|jig\ ticket\ benefits\ of\ \$600|jig\ ticket\ benefit\ worth\ \$600|jig\ ticket\ benefits\ worth\ \$600|jig\ ticket\ benefit\ up\ to\ \$600|jig\ ticket\ benefits\ up\ to\ \$600|jig\ ticket\ benefit\ of\ \$800|jig\ ticket\ benefits\ of\ \$800|jig\ ticket\ benefit\ worth\ \$800|jig\ ticket\ benefits\ worth\ \$800|jig\ ticket\ benefit\ up\ to\ \$800|jig\ ticket\ benefits\ up\ to\ \$800|jig\ ticket\ benefit\ for\ dads|jig\ ticket\ benefits\ for\ dads|jig\ ticket\ benefit\ for\ fathers|jig\ ticket\ benefits\ for\ fathers|jig\ ticket\ benefits\ for\ parents|jig\ ticket\ benefit\ for\ crew|jig\ ticket\ benefits\ for\ crew|jig\ ticket\ benefit\ for\ aides|jig\ ticket\ benefits\ for\ aides|jig\ ticket\ benefit\ for\ temps|jig\ ticket\ benefits\ for\ temps|jig\ ticket\ benefit\ for\ helpers|jig\ ticket\ benefits\ for\ helpers|jig\ ticket\ benefit\ for\ apprentices|jig\ ticket\ benefits\ for\ apprentices|jig\ ticket\ benefit\ for\ applicants|jig\ ticket\ benefits\ for\ applicants|jig\ ticket\ benefit\ for\ candidates|jig\ ticket\ benefits\ for\ candidates|jig\ ticket\ benefit\ for\ executives|jig\ ticket\ benefits\ for\ executives|jig\ ticket\ benefit\ bonus|jig\ ticket\ benefits\ bonus|jig\ ticket\ benefit\ grant|jig\ ticket\ benefits\ grant|jig\ ticket\ benefit\ points|jig\ ticket\ benefits\ points|jig\ ticket\ benefit\ reward|jig\ ticket\ benefits\ reward|jig\ ticket\ benefit\ coverage|jig\ ticket\ benefits\ coverage|jig\ ticket\ benefit\ fund|jig\ ticket\ benefits\ fund|jig\ ticket\ benefit\ support|jig\ ticket\ benefits\ support|additional\ jig\ ticket\ benefit|additional\ jig\ ticket\ benefits|extra\ jig\ ticket\ benefit|extra\ jig\ ticket\ benefits|jig\ ticket\ benefit\ \$400|jig\ ticket\ benefits\ \$400|jig\ ticket\ benefit\ \$600|jig\ ticket\ benefits\ \$600|jig\ ticket\ benefit\ \$800|jig\ ticket\ benefits\ \$800|jig\ ticket\ benefit\ \$900|jig\ ticket\ benefits\ \$900|jig\ ticket\ benefit\ of\ \$900|jig\ ticket\ benefits\ of\ \$900|jig\ ticket\ benefit\ worth\ \$900|jig\ ticket\ benefits\ worth\ \$900|jig\ ticket\ benefit\ up\ to\ \$900|jig\ ticket\ benefits\ up\ to\ \$900|jig\ ticket\ benefit\ for\ moms|jig\ ticket\ benefits\ for\ moms|jig\ ticket\ benefit\ for\ mothers|jig\ ticket\ benefits\ for\ mothers|jig\ ticket\ benefit\ for\ kids|jig\ ticket\ benefits\ for\ kids|jig\ ticket\ benefit\ for\ children|jig\ ticket\ benefits\ for\ children|jig\ ticket\ benefit\ for\ seniors|jig\ ticket\ benefits\ for\ seniors|jig\ ticket\ benefit\ for\ retirees|jig\ ticket\ benefits\ for\ retirees|jig\ ticket\ benefit\ for\ veterans|jig\ ticket\ benefits\ for\ veterans|jig\ ticket\ benefit\ for\ spouses|jig\ ticket\ benefits\ for\ spouses|jig\ ticket\ benefit\ for\ partners|jig\ ticket\ benefits\ for\ partners|jig\ ticket\ benefit\ for\ families|jig\ ticket\ benefits\ for\ families|jig\ ticket\ benefit\ for\ dependents|jig\ ticket\ benefits\ for\ dependents|jig\ ticket\ benefit\ card|jig\ ticket\ benefits\ card|jig\ ticket\ benefit\ pass|jig\ ticket\ benefits\ pass|jig\ ticket\ benefit\ access|jig\ ticket\ benefits\ access|jig\ ticket\ benefit\ entry|jig\ ticket\ benefits\ entry|jig\ ticket\ benefit\ \$1000|jig\ ticket\ benefits\ \$1000|jig\ ticket\ benefit\ worth\ \$1000|jig\ ticket\ benefits\ worth\ \$1000|jig\ ticket\ benefit\ up\ to\ \$1000|jig\ ticket\ benefits\ up\ to\ \$1000|jig\ ticket\ benefit\ \$125|jig\ ticket\ benefits\ \$125|jig\ ticket\ benefit\ \$175|jig\ ticket\ benefits\ \$175|jig\ ticket\ benefit\ for\ grandparents|jig\ ticket\ benefits\ for\ grandparents|jig\ ticket\ benefit\ for\ toddlers|jig\ ticket\ benefits\ for\ toddlers|jig\ ticket\ benefit\ for\ infants|jig\ ticket\ benefits\ for\ infants|jig\ ticket\ benefit\ for\ babies|jig\ ticket\ benefits\ for\ babies|jig\ ticket\ benefit\ for\ teens|jig\ ticket\ benefits\ for\ teens|jig\ ticket\ benefit\ for\ teenagers|jig\ ticket\ benefits\ for\ teenagers|jig\ ticket\ benefit\ for\ adults|jig\ ticket\ benefits\ for\ adults|jig\ ticket\ benefit\ for\ women|jig\ ticket\ benefits\ for\ women|jig\ ticket\ benefit\ for\ men|jig\ ticket\ benefits\ for\ men|jig\ ticket\ benefit\ for\ girls|jig\ ticket\ benefits\ for\ girls|jig\ ticket\ benefit\ for\ boys|jig\ ticket\ benefits\ for\ boys|jig\ ticket\ benefit\ ticket|jig\ ticket\ benefits\ ticket|jig\ ticket\ benefits\ voucher|jig\ ticket\ benefit\ membership|jig\ ticket\ benefits\ membership|jig\ ticket\ benefit\ subscription|jig\ ticket\ benefits\ subscription|jig\ ticket\ benefit\ \$1500|jig\ ticket\ benefits\ \$1500|jig\ ticket\ benefit\ worth\ \$1500|jig\ ticket\ benefits\ worth\ \$1500|jig\ ticket\ benefit\ up\ to\ \$1500|jig\ ticket\ benefits\ up\ to\ \$1500|jig\ ticket\ benefit\ \$225|jig\ ticket\ benefits\ \$225|jig\ ticket\ benefit\ \$275|jig\ ticket\ benefits\ \$275|jig\ ticket\ benefit\ is\ included|jig\ ticket\ benefits\ are\ included|jig\ ticket\ benefit\ is\ provided|jig\ ticket\ benefits\ are\ provided|jig\ ticket\ benefit\ \-\ included|jig\ ticket\ benefits\ \-\ included|jig\ ticket\ benefit\ \-\ provided|jig\ ticket\ benefits\ \-\ provided|a\ monthly\ jig\ ticket\ benefit|a\ monthly\ jig\ ticket\ benefits|the\ monthly\ jig\ ticket\ benefit|jig\ ticket\ benefit\ per\ month|jig\ ticket\ benefits\ per\ month|jig\ ticket\ benefit\ per\ year|jig\ ticket\ benefits\ per\ year|jig\ ticket\ benefit\ \(worth\ \$100\)|jig\ ticket\ benefits\ \(worth\ \$100\)|jig\ ticket\ benefit\ \&\ more|jig\ ticket\ benefits\ \&\ more|jig\ ticket\ benefit\ from\ day\ one|jig\ ticket\ benefits\ from\ day\ one|jig\ ticket\ benefit\ for\ every\ employee|jig\ ticket\ benefits\ for\ every\ employee|jig\ ticket\ benefit\ for\ each\ employee|jig\ ticket\ benefits\ for\ each\ employee|jig\ ticket\ benefit\ for\ every\ worker|jig\ ticket\ benefits\ for\ every\ worker|jig\ ticket\ benefit\ for\ each\ worker|jig\ ticket\ benefits\ for\ each\ worker|jig\ ticket\ benefit\ for\ employee|jig\ ticket\ benefits\ for\ employee|jig\ ticket\ benefit\ for\ worker|jig\ ticket\ benefits\ for\ worker|jig\ ticket\ benefit\ for\ all\ the\ staff|jig\ ticket\ benefits\ for\ all\ the\ staff|jig\ ticket\ benefit\ for\ all\ the\ employees|jig\ ticket\ benefits\ for\ all\ the\ employees|jig\ ticket\ benefit\ perks|jig\ ticket\ benefits\ perks|jig\ ticket\ benefit\ weekly|jig\ ticket\ benefits\ weekly|jig\ ticket\ benefit\ \$700|jig\ ticket\ benefits\ \$700|jig\ ticket\ benefit\ \$500|jig\ ticket\ benefits\ \$500|jig\ ticket\ benefit\ worth\ \$950|jig\ ticket\ benefits\ worth\ \$950|jig\ ticket\ benefit\ worth\ \$700|jig\ ticket\ benefits\ worth\ \$700|jig\ ticket\ benefit\ up\ to\ \$700|jig\ ticket\ benefits\ up\ to\ \$700|jig\ ticket\ benefit\ for\ sons|jig\ ticket\ benefits\ for\ sons|jig\ ticket\ benefit\ for\ daughters|jig\ ticket\ benefits\ for\ daughters|jig\ ticket\ benefit\ for\ siblings|jig\ ticket\ benefits\ for\ siblings|jig\ ticket\ benefit\ for\ brothers|jig\ ticket\ benefits\ for\ brothers|jig\ ticket\ benefit\ for\ sisters|jig\ ticket\ benefits\ for\ sisters|jig\ ticket\ benefit\ for\ husbands|jig\ ticket\ benefits\ for\ husbands|jig\ ticket\ benefit\ for\ wives|jig\ ticket\ benefits\ for\ wives|jig\ ticket\ benefit\ for\ grandchildren|jig\ ticket\ benefits\ for\ grandchildren|jig\ ticket\ benefit\ for\ nieces|jig\ ticket\ benefits\ for\ nieces|jig\ ticket\ benefit\ for\ nephews|jig\ ticket\ benefits\ for\ nephews|jig\ ticket\ benefit\ for\ uncles|jig\ ticket\ benefits\ for\ uncles|jig\ ticket\ benefit\ for\ aunts|jig\ ticket\ benefits\ for\ aunts|jig\ ticket\ benefit\ for\ cousins|jig\ ticket\ benefits\ for\ cousins|jig\ ticket\ benefit\ wallet|jig\ ticket\ benefits\ wallet|jig\ ticket\ benefit\ gift|jig\ ticket\ benefits\ gift|jig\ ticket\ benefit\ coupon|jig\ ticket\ benefits\ coupon|jig\ ticket\ benefit\ deal|jig\ ticket\ benefits\ deal|jig\ ticket\ benefit\ credit\ card|jig\ ticket\ benefits\ credit\ card|jig\ ticket\ benefit\ gift\ card|jig\ ticket\ benefits\ gift\ card|jig\ ticket\ benefit\ \$2000|jig\ ticket\ benefits\ \$2000|jig\ ticket\ benefit\ worth\ \$2000|jig\ ticket\ benefits\ worth\ \$2000|jig\ ticket\ benefit\ up\ to\ \$2000|jig\ ticket\ benefits\ up\ to\ \$2000|jig\ ticket\ benefit\ \$325|jig\ ticket\ benefits\ \$325|jig\ ticket\ benefit\ \$375|jig\ ticket\ benefits\ \$375|jig\ ticket\ benefit…|jig\ ticket\ benefits…|jig\ ticket\ benefit\ …|jig\ ticket\ benefits\ …|jig\ ticket\ benefit\-|jig\ ticket\ benefits\-|jig\ ticket\ benefit\ \-|jig\ ticket\ benefits\ \-|jig\ ticket\ benefit–|jig\ ticket\ benefits–|jig\ ticket\ benefit—|jig\ ticket\ benefits—|jig\ ticket\ benefit\ wallet\ for\ employees|jig\ ticket\ benefits\ wallet\ for\ employees|jig\ ticket\ benefit\ wallet\ for\ staff|jig\ ticket\ benefits\ wallet\ for\ staff|jig\ ticket\ benefit\ for\ in\-laws|jig\ ticket\ benefits\ for\ in\-laws|jig\ ticket\ benefit\ for\ stepchildren|jig\ ticket\ benefits\ for\ stepchildren|jig\ ticket\ benefit\ for\ stepkids|jig\ ticket\ benefits\ for\ stepkids|jig\ ticket\ benefit\ for\ foster\ children|jig\ ticket\ benefits\ for\ foster\ children|jig\ ticket\ benefit\ for\ adopted\ children|jig\ ticket\ benefits\ for\ adopted\ children|jig\ ticket\ benefit\ for\ godchildren|jig\ ticket\ benefits\ for\ godchildren|jig\ ticket\ benefit\ for\ grandsons|jig\ ticket\ benefits\ for\ grandsons|jig\ ticket\ benefit\ for\ granddaughters|jig\ ticket\ benefits\ for\ granddaughters|jig\ ticket\ benefit\ for\ great\-grandchildren|jig\ ticket\ benefits\ for\ great\-grandchildren|jig\ ticket\ benefit\ for\ parents\-in\-law|jig\ ticket\ benefits\ for\ parents\-in\-law|jig\ ticket\ benefit\ for\ mothers\-in\-law|jig\ ticket\ benefits\ for\ mothers\-in\-law|jig\ ticket\ benefit\ for\ fathers\-in\-law|jig\ ticket\ benefits\ for\ fathers\-in\-law|jig\ ticket\ benefit\ for\ sisters\-in\-law|jig\ ticket\ benefits\ for\ sisters\-in\-law|jig\ ticket\ benefit\ for\ brothers\-in\-law|jig\ ticket\ benefits\ for\ brothers\-in\-law|jig\ ticket\ benefit\ check|jig\ ticket\ benefits\ check|jig\ ticket\ benefit\ payout|jig\ ticket\ benefits\ payout|jig\ ticket\ benefit\ app|jig\ ticket\ benefits\ app|jig\ ticket\ benefit\ portal|jig\ ticket\ benefits\ portal|jig\ ticket\ benefit\ account|jig\ ticket\ benefits\ account|jig\ ticket\ benefit\ balance|jig\ ticket\ benefits\ balance|jig\ ticket\ benefit\ \$2500|jig\ ticket\ benefits\ \$2500|jig\ ticket\ benefit\ worth\ \$2500|jig\ ticket\ benefits\ worth\ \$2500|jig\ ticket\ benefit\ up\ to\ \$2500|jig\ ticket\ benefits\ up\ to\ \$2500|jig\ ticket\ benefit\ \$100|jig\ ticket\ benefits\ \$100|jig\ ticket\ benefit\ \$425|jig\ ticket\ benefits\ \$425|jig\ ticket\ benefit\ \$475|jig\ ticket\ benefits\ \$475|jig\ ticket\ benefit\ each\ month|jig\ ticket\ benefits\ each\ month|jig\ ticket\ benefit\ every\ month|jig\ ticket\ benefits\ every\ month|jig\ ticket\ benefit\ each\ year|jig\ ticket\ benefits\ each\ year|jig\ ticket\ benefit\ every\ year|jig\ ticket\ benefits\ every\ year|jig\ ticket\ benefit\ each\ week|jig\ ticket\ benefits\ each\ week|jig\ ticket\ benefit\ every\ week|jig\ ticket\ benefits\ every\ week|jig\ ticket\ benefit\ each\ day|jig\ ticket\ benefits\ each\ day|jig\ ticket\ benefit\ every\ day|jig\ ticket\ benefits\ every\ day|jig\ ticket\ benefit\ per\ week|jig\ ticket\ benefits\ per\ week|jig\ ticket\ benefit\ per\ day|jig\ ticket\ benefits\ per\ day|jig\ ticket\ benefit;|jig\ ticket\ benefits;|jig\ ticket\ benefit,|jig\ ticket\ benefits,|jig\ ticket\ benefit\ check\ for\ employees|jig\ ticket\ benefits\ check\ for\ employees|jig\ ticket\ benefit\ account\ for\ staff|jig\ ticket\ benefits\ account\ for\ staff|free\ jig\ ticket\ benefits\ for\ all\ staff|free\ jig\ ticket\ benefit\ for\ all\ employees|free\ jig\ ticket\ benefits\ for\ all\ employees|free\ jig\ ticket\ benefits\ for\ team|free\ jig\ ticket\ benefit\ for\ volunteers|free\ jig\ ticket\ benefits\ for\ volunteers|free\ jig\ ticket\ benefit\ for\ workers|free\ jig\ ticket\ benefits\ for\ workers|free\ jig\ ticket\ benefit\ for\ everyone|free\ jig\ ticket\ benefits\ for\ everyone|free\ jig\ ticket\ benefit\ for\ team\ members|free\ jig\ ticket\ benefits\ for\ team\ members|free\ jig\ ticket\ benefit\ for\ colleagues|free\ jig\ ticket\ benefits\ for\ colleagues|includes\ jig\ ticket\ benefit\ for\ staff|includes\ jig\ ticket\ benefits\ for\ staff|includes\ jig\ ticket\ benefit\ for\ employees|includes\ jig\ ticket\ benefits\ for\ employees|includes\ jig\ ticket\ benefit\ for\ all\ staff|includes\ jig\ ticket\ benefits\ for\ all\ staff|includes\ jig\ ticket\ benefit\ for\ all\ employees|includes\ jig\ ticket\ benefits\ for\ all\ employees|includes\ jig\ ticket\ benefit\ for\ team|includes\ jig\ ticket\ benefits\ for\ team|includes\ jig\ ticket\ benefit\ for\ volunteers|includes\ jig\ ticket\ benefits\ for\ volunteers|includes\ jig\ ticket\ benefit\ for\ workers|includes\ jig\ ticket\ benefits\ for\ workers|includes\ jig\ ticket\ benefit\ for\ everyone|includes\ jig\ ticket\ benefits\ for\ everyone|includes\ jig\ ticket\ benefit\ for\ team\ members|includes\ jig\ ticket\ benefits\ for\ team\ members|includes\ jig\ ticket\ benefit\ for\ colleagues|includes\ jig\ ticket\ benefits\ for\ colleagues|with\ jig\ ticket\ benefit\ for\ staff|with\ jig\ ticket\ benefits\ for\ staff|with\ jig\ ticket\ benefit\ for\ employees|with\ jig\ ticket\ benefits\ for\ employees|with\ jig\ ticket\ benefit\ for\ all\ staff|with\ jig\ ticket\ benefits\ for\ all\ staff|with\ jig\ ticket\ benefit\ for\ all\ employees|with\ jig\ ticket\ benefits\ for\ all\ employees|with\ jig\ ticket\ benefit\ for\ team|with\ jig\ ticket\ benefits\ for\ team|with\ jig\ ticket\ benefit\ for\ volunteers|with\ jig\ ticket\ benefits\ for\ volunteers|with\ jig\ ticket\ benefit\ for\ workers|with\ jig\ ticket\ benefits\ for\ workers|with\ jig\ ticket\ benefit\ for\ everyone|with\ jig\ ticket\ benefits\ for\ everyone|with\ jig\ ticket\ benefit\ for\ team\ members|with\ jig\ ticket\ benefits\ for\ team\ members|with\ jig\ ticket\ benefit\ for\ colleagues|with\ jig\ ticket\ benefits\ for\ colleagues|our\ jig\ ticket\ benefits\ for\ employees|our\ jig\ ticket\ benefit\ for\ all\ staff|our\ jig\ ticket\ benefits\ for\ all\ staff|our\ jig\ ticket\ benefit\ for\ all\ employees|our\ jig\ ticket\ benefits\ for\ all\ employees|our\ jig\ ticket\ benefits\ for\ team|our\ jig\ ticket\ benefit\ for\ volunteers|our\ jig\ ticket\ benefits\ for\ volunteers|our\ jig\ ticket\ benefit\ for\ workers|our\ jig\ ticket\ benefits\ for\ workers|our\ jig\ ticket\ benefit\ for\ everyone|our\ jig\ ticket\ benefits\ for\ everyone|our\ jig\ ticket\ benefit\ for\ team\ members|our\ jig\ ticket\ benefits\ for\ team\ members|our\ jig\ ticket\ benefit\ for\ colleagues|our\ jig\ ticket\ benefits\ for\ colleagues|your\ jig\ ticket\ benefits\ for\ staff|your\ jig\ ticket\ benefit\ for\ employees|your\ jig\ ticket\ benefits\ for\ employees|your\ jig\ ticket\ benefit\ for\ all\ staff|your\ jig\ ticket\ benefits\ for\ all\ staff|your\ jig\ ticket\ benefit\ for\ all\ employees|your\ jig\ ticket\ benefits\ for\ all\ employees|your\ jig\ ticket\ benefit\ for\ team|your\ jig\ ticket\ benefits\ for\ team|your\ jig\ ticket\ benefit\ for\ volunteers|your\ jig\ ticket\ benefits\ for\ volunteers|your\ jig\ ticket\ benefit\ for\ workers|your\ jig\ ticket\ benefits\ for\ workers|your\ jig\ ticket\ benefit\ for\ everyone|your\ jig\ ticket\ benefits\ for\ everyone|your\ jig\ ticket\ benefit\ for\ team\ members|your\ jig\ ticket\ benefits\ for\ team\ members|your\ jig\ ticket\ benefit\ for\ colleagues|your\ jig\ ticket\ benefits\ for\ colleagues|jig\ ticket\ benefit\ for\ widows|jig\ ticket\ benefits\ for\ widows|jig\ ticket\ benefit\ for\ widowers|jig\ ticket\ benefits\ for\ widowers|jig\ ticket\ benefit\ for\ orphans|jig\ ticket\ benefits\ for\ orphans|jig\ ticket\ benefit\ for\ foster\ parents|jig\ ticket\ benefits\ for\ foster\ parents|jig\ ticket\ benefit\ for\ single\ parents|jig\ ticket\ benefits\ for\ single\ parents|jig\ ticket\ benefit\ for\ new\ parents|jig\ ticket\ benefits\ for\ new\ parents|jig\ ticket\ benefit\ for\ expecting\ mothers|jig\ ticket\ benefits\ for\ expecting\ mothers|jig\ ticket\ benefit\ for\ pregnant\ women|jig\ ticket\ benefits\ for\ pregnant\ women|jig\ ticket\ benefit\ helpline|jig\ ticket\ benefits\ helpline|jig\ ticket\ benefit\ hotline|jig\ ticket\ benefits\ hotline|jig\ ticket\ benefit\ center|jig\ ticket\ benefits\ center|jig\ ticket\ benefit\ centre|jig\ ticket\ benefits\ centre|jig\ ticket\ benefit\ office|jig\ ticket\ benefits\ office|jig\ ticket\ benefit\ desk|jig\ ticket\ benefits\ desk|jig\ ticket\ benefit\ line|jig\ ticket\ benefits\ line|jig\ ticket\ benefit\ \$3000|jig\ ticket\ benefits\ \$3000|jig\ ticket\ benefit\ worth\ \$3000|jig\ ticket\ benefits\ worth\ \$3000|jig\ ticket\ benefit\ up\ to\ \$3000|jig\ ticket\ benefits\ up\ to\ \$3000|jig\ ticket\ benefit\ \$525|jig\ ticket\ benefits\ \$525|jig\ ticket\ benefit\ \$575|jig\ ticket\ benefits\ \$575|jig\ ticket\ benefit\ twice\ a\ month|jig\ ticket\ benefits\ twice\ a\ month|jig\ ticket\ benefit\ twice\ a\ year|jig\ ticket\ benefits\ twice\ a\ year|jig\ ticket\ benefit\ once\ a\ month|jig\ ticket\ benefits\ once\ a\ month|jig\ ticket\ benefit\ once\ a\ year|jig\ ticket\ benefits\ once\ a\ year|jig\ ticket\ benefit\.\.|jig\ ticket\ benefits\.\.|free\ jig\-ticket\ benefit|free\ jig\-ticket\ benefits|includes\ jig\-ticket\ benefit|includes\ jig\-ticket\ benefits|with\ jig\-ticket\ benefit|with\ jig\-ticket\ benefits|our\ jig\-ticket\ benefit|our\ jig\-ticket\ benefits|your\ jig\-ticket\ benefit|your\ jig\-ticket\ benefits|a\ jig\-ticket\ benefits|the\ jig\-ticket\ benefit|monthly\ jig\-ticket\ benefit|monthly\ jig\-ticket\ benefits|annual\ jig\-ticket\ benefit|annual\ jig\-ticket\ benefits|generous\ jig\-ticket\ benefit|generous\ jig\-ticket\ benefits|paid\ jig\-ticket\ benefit|paid\ jig\-ticket\ benefits|jig\-ticket\ benefits\ for\ employees|jig\-ticket\ benefits\ for\ all\ staff|jig\-ticket\ benefits\ for\ all\ employees|jig\-ticket\ benefits\ for\ team|jig\-ticket\ benefit\ for\ volunteers|jig\-ticket\ benefits\ for\ volunteers|jig\-ticket\ benefit\ for\ workers|jig\-ticket\ benefits\ for\ workers|jig\-ticket\ benefit\ for\ everyone|jig\-ticket\ benefits\ for\ everyone|jig\-ticket\ benefit\ for\ team\ members|jig\-ticket\ benefits\ for\ team\ members|jig\-ticket\ benefit\ for\ colleagues|jig\-ticket\ benefits\ for\ colleagues|jig\-ticket\ benefit\ for\ contractors|jig\-ticket\ benefits\ for\ contractors|jig\-ticket\ benefit\ for\ interns|jig\-ticket\ benefits\ for\ interns|jig\-ticket\ benefit\ package|jig\-ticket\ benefits\ package|jig\-ticket\ benefit\ scheme|jig\-ticket\ benefits\ scheme|jig\-ticket\ benefit\ policy|jig\-ticket\ benefits\ policy|jig\-ticket\ benefit\ perk|jig\-ticket\ benefits\ perk|jig\-ticket\ benefit\ options|jig\-ticket\ benefits\ options|jig\ ticket\ benefit\ \$3500|jig\ ticket\ benefits\ \$3500|jig\ ticket\ benefit\ worth\ \$3500|jig\ ticket\ benefits\ worth\ \$3500|jig\ ticket\ benefit\ up\ to\ \$3500|jig\ ticket\ benefits\ up\ to\ \$3500|jig\ ticket\ benefit\ \$625|jig\ ticket\ benefits\ \$625|jig\ ticket\ benefit\ \$675|jig\ ticket\ benefits\ \$675|jig\ ticket\ benefit\ for\ stepparents|jig\ ticket\ benefits\ for\ stepparents|jig\ ticket\ benefit\ for\ stepmothers|jig\ ticket\ benefits\ for\ stepmothers|jig\ ticket\ benefit\ for\ stepfathers|jig\ ticket\ benefits\ for\ stepfathers|jig\ ticket\ benefit\ for\ godparents|jig\ ticket\ benefits\ for\ godparents|jig\ ticket\ benefit\ for\ godmothers|jig\ ticket\ benefits\ for\ godmothers|jig\ ticket\ benefit\ for\ godfathers|jig\ ticket\ benefits\ for\ godfathers|jig\ ticket\ benefit\ for\ boyfriends|jig\ ticket\ benefits\ for\ boyfriends|jig\ ticket\ benefit\ for\ girlfriends|jig\ ticket\ benefits\ for\ girlfriends|jig\ ticket\ benefit\ marketplace|jig\ ticket\ benefits\ marketplace|jig\ ticket\ benefit\ store|jig\ ticket\ benefits\ store|jig\ ticket\ benefit\ shop|jig\ ticket\ benefits\ shop|jig\ ticket\ benefit\ catalog|jig\ ticket\ benefits\ catalog|jig\ ticket\ benefit\ catalogue|jig\ ticket\ benefits\ catalogue|jig\ ticket\ benefit\ directory|jig\ ticket\ benefits\ directory|jig\ ticket\ benefit\ guide|jig\ ticket\ benefits\ guide|jig\ ticket\ benefit\ handbook|jig\ ticket\ benefits\ handbook|jig\ ticket\ benefit\ every\ other\ month|jig\ ticket\ benefits\ every\ other\ month|jig\ ticket\ benefit\ every\ other\ year|jig\ ticket\ benefits\ every\ other\ year|jig\ ticket\ benefit\ every\ other\ week|jig\ ticket\ benefits\ every\ other\ week|jig\ ticket\ benefit\ twice\ weekly|jig\ ticket\ benefits\ twice\ weekly|jig\ ticket\ benefit\ twice\ monthly|jig\ ticket\ benefits\ twice\ monthly|jig\ ticket\ benefit\ twice\ yearly|jig\ ticket\ benefits\ twice\ yearly|jig\ ticket\ benefit\ once\ weekly|jig\ ticket\ benefits\ once\ weekly|jig\ ticket\ benefits\.\.\.|"jig\ ticket\ benefit"|"jig\ ticket\ benefits"|'jig\ ticket\ benefit'|'jig\ ticket\ benefits'|“jig\ ticket\ benefit”|“jig\ ticket\ benefits”|‘jig\ ticket\ benefit’|‘jig\ ticket\ benefits’|\[jig\ ticket\ benefit\]|\[jig\ ticket\ benefits\]|\{jig\ ticket\ benefit\}|\{jig\ ticket\ benefits\}|«jig\ ticket\ benefit»|«jig\ ticket\ benefits»|\(jig\ ticket\ benefit|\(jig\ ticket\ benefits|\[jig\ ticket\ benefit|\[jig\ ticket\ benefits|jig​\ ticket\ benefit|jig​\ ticket\ benefits|jig\ ticket\ bene​fit|jig\ ticket\ bene​fits|jig‌\ ticket\ benefit|jig‌\ ticket\ benefits|jig\ ticket\ bene‌fit|jig\ ticket\ bene‌fits|jig‍\ ticket\ benefit|jig‍\ ticket\ benefits|jig\ ticket\ bene‍fit|jig\ ticket\ bene‍fits|jig­\ ticket\ benefit|jig­\ ticket\ benefits|jig\ ticket\ bene­fit|jig\ ticket\ bene­fits|jig⁠\ ticket\ benefit|jig⁠\ ticket\ benefits|jig\ ticket\ bene⁠fit|jig\ ticket\ bene⁠fits|jig﻿\ ticket\ benefit|jig﻿\ ticket\ benefits|jig\ ticket\ bene﻿fit|jig\ ticket\ bene﻿fits|jig\ ticket\ benefit\ \&\ perks|jig\ ticket\ benefits\ \&\ perks|jig\ ticket\ benefit\ \+\ perks|jig\ ticket\ benefits\ \+\ perks|jig\ ticket\ benefit\ \&\ benefits|jig\ ticket\ benefits\ \&\ benefits|jig\ ticket\ benefit\ \+\ benefits|jig\ ticket\ benefits\ \+\ benefits|jig\ ticket\ benefit\ \&\ extras|jig\ ticket\ benefits\ \&\ extras|jig\ ticket\ benefit\ \+\ extras|jig\ ticket\ benefits\ \+\ extras|plus\ jig\ ticket\ benefit|plus\ jig\ ticket\ benefits|plus\ jig\ ticket\ benefit\ program|plus\ jig\ ticket\ benefits\ program|also\ jig\ ticket\ benefit|also\ jig\ ticket\ benefits|also\ jig\ ticket\ benefit\ program|also\ jig\ ticket\ benefits\ program|our\ jig\ ticket\ benefit\ scheme|our\ jig\ ticket\ benefits\ scheme|our\ jig\ ticket\ benefit\ perk|our\ jig\ ticket\ benefits\ perk|your\ jig\ ticket\ benefits\ program|your\ jig\ ticket\ benefits\ plan|your\ jig\ ticket\ benefit\ package|your\ jig\ ticket\ benefits\ package|your\ jig\ ticket\ benefit\ scheme|your\ jig\ ticket\ benefits\ scheme|your\ jig\ ticket\ benefit\ perk|your\ jig\ ticket\ benefits\ perk|the\ jig\ ticket\ benefits\ program|the\ jig\ ticket\ benefits\ scheme|the\ jig\ ticket\ benefits\ perk|a\ jig\ ticket\ benefits\ scheme|a\ jig\ ticket\ benefits\ perk|free\ jig\ ticket\ benefit\ package|free\ jig\ ticket\ benefits\ package|free\ jig\ ticket\ benefit\ scheme|free\ jig\ ticket\ benefits\ scheme|free\ jig\ ticket\ benefit\ perk|free\ jig\ ticket\ benefits\ perk|staff\ jig\ ticket\ benefits\ program|staff\ jig\ ticket\ benefit\ plan|staff\ jig\ ticket\ benefits\ plan|staff\ jig\ ticket\ benefit\ package|staff\ jig\ ticket\ benefits\ package|staff\ jig\ ticket\ benefit\ scheme|staff\ jig\ ticket\ benefits\ scheme|staff\ jig\ ticket\ benefit\ perk|staff\ jig\ ticket\ benefits\ perk|employee\ jig\ ticket\ benefits\ plan|employee\ jig\ ticket\ benefit\ package|employee\ jig\ ticket\ benefits\ package|employee\ jig\ ticket\ benefit\ scheme|employee\ jig\ ticket\ benefits\ scheme|employee\ jig\ ticket\ benefit\ perk|employee\ jig\ ticket\ benefits\ perk|monthly\ jig\ ticket\ benefit\ scheme|monthly\ jig\ ticket\ benefits\ scheme|monthly\ jig\ ticket\ benefit\ perk|monthly\ jig\ ticket\ benefits\ perk|annual\ jig\ ticket\ benefits\ program|annual\ jig\ ticket\ benefits\ plan|annual\ jig\ ticket\ benefits\ package|annual\ jig\ ticket\ benefit\ scheme|annual\ jig\ ticket\ benefits\ scheme|annual\ jig\ ticket\ benefit\ perk|annual\ jig\ ticket\ benefits\ perk|generous\ jig\ ticket\ benefits\ plan|generous\ jig\ ticket\ benefits\ package|generous\ jig\ ticket\ benefit\ scheme|generous\ jig\ ticket\ benefits\ scheme|generous\ jig\ ticket\ benefit\ perk|generous\ jig\ ticket\ benefits\ perk|paid\ jig\ ticket\ benefit\ program|paid\ jig\ ticket\ benefits\ program|paid\ jig\ ticket\ benefit\ plan|paid\ jig\ ticket\ benefits\ plan|paid\ jig\ ticket\ benefit\ package|paid\ jig\ ticket\ benefits\ package|paid\ jig\ ticket\ benefit\ scheme|paid\ jig\ ticket\ benefits\ scheme|paid\ jig\ ticket\ benefit\ perk|paid\ jig\ ticket\ benefits\ perk|includes\ jig\ ticket\ benefits\ program|includes\ jig\ ticket\ benefit\ plan|includes\ jig\ ticket\ benefits\ plan|includes\ jig\ ticket\ benefit\ package|includes\ jig\ ticket\ benefits\ package|includes\ jig\ ticket\ benefit\ scheme|includes\ jig\ ticket\ benefits\ scheme|includes\ jig\ ticket\ benefit\ perk|includes\ jig\ ticket\ benefits\ perk|with\ jig\ ticket\ benefit\ program|with\ jig\ ticket\ benefits\ program|with\ jig\ ticket\ benefit\ plan|with\ jig\ ticket\ benefits\ plan|with\ jig\ ticket\ benefit\ package|with\ jig\ ticket\ benefits\ package|with\ jig\ ticket\ benefit\ scheme|with\ jig\ ticket\ benefits\ scheme|with\ jig\ ticket\ benefit\ perk|with\ jig\ ticket\ benefits\ perk|jig\ ticket\ benefit\ for\ fiances|jig\ ticket\ benefits\ for\ fiances|jig\ ticket\ benefit\ for\ fiancees|jig\ ticket\ benefits\ for\ fiancees|jig\ ticket\ benefit\ for\ roommates|jig\ ticket\ benefits\ for\ roommates|jig\ ticket\ benefit\ for\ housemates|jig\ ticket\ benefits\ for\ housemates|jig\ ticket\ benefit\ for\ neighbors|jig\ ticket\ benefits\ for\ neighbors|jig\ ticket\ benefit\ for\ neighbours|jig\ ticket\ benefits\ for\ neighbours|jig\ ticket\ benefit\ for\ guests|jig\ ticket\ benefits\ for\ guests|jig\ ticket\ benefit\ for\ visitors|jig\ ticket\ benefits\ for\ visitors|jig\ ticket\ benefit\ lounge|jig\ ticket\ benefits\ lounge|jig\ ticket\ benefit\ room|jig\ ticket\ benefits\ room|jig\ ticket\ benefit\ space|jig\ ticket\ benefits\ space|jig\ ticket\ benefit\ area|jig\ ticket\ benefits\ area|jig\ ticket\ benefit\ zone|jig\ ticket\ benefits\ zone|jig\ ticket\ benefit\ corner|jig\ ticket\ benefits\ corner|jig\ ticket\ benefit\ hub|jig\ ticket\ benefits\ hub|jig\ ticket\ benefit\ club|jig\ ticket\ benefits\ club|jig\ ticket\ benefit\ \$4000|jig\ ticket\ benefits\ \$4000|jig\ ticket\ benefit\ worth\ \$4000|jig\ ticket\ benefits\ worth\ \$4000|jig\ ticket\ benefit\ up\ to\ \$4000|jig\ ticket\ benefits\ up\ to\ \$4000|jig\ ticket\ benefit\ \$725|jig\ ticket\ benefits\ \$725|jig\ ticket\ benefit\ \$775|jig\ ticket\ benefits\ \$775|jig\ ticket\ benefit\ every\ fortnight|jig\ ticket\ benefits\ every\ fortnight|jig\ ticket\ benefit\ fortnightly|jig\ ticket\ benefits\ fortnightly|jig\ ticket\ benefit\ biweekly|jig\ ticket\ benefits\ biweekly|jig\ ticket\ benefit\ every\ two\ weeks|jig\ ticket\ benefits\ every\ two\ weeks|jig\ ticket\ benefit\ every\ two\ months|jig\ ticket\ benefits\ every\ two\ months|jig\ ticket\ benefit\~|jig\ ticket\ benefits\~|jig\ ticket\ benefit\*|jig\ ticket\ benefits\*|jig\ ticket\ benefit\ for\ landlords|jig\ ticket\ benefits\ for\ landlords|jig\ ticket\ benefit\ for\ landladies|jig\ ticket\ benefits\ for\ landladies|jig\ ticket\ benefit\ for\ tenants|jig\ ticket\ benefits\ for\ tenants|jig\ ticket\ benefit\ for\ renters|jig\ ticket\ benefits\ for\ renters|jig\ ticket\ benefit\ for\ homeowners|jig\ ticket\ benefits\ for\ homeowners|jig\ ticket\ benefit\ for\ residents|jig\ ticket\ benefits\ for\ residents|jig\ ticket\ benefit\ for\ occupants|jig\ ticket\ benefits\ for\ occupants|jig\ ticket\ benefit\ for\ dwellers|jig\ ticket\ benefits\ for\ dwellers|jig\ ticket\ benefit\ for\ lodgers|jig\ ticket\ benefits\ for\ lodgers|jig\ ticket\ benefit\ for\ boarders|jig\ ticket\ benefits\ for\ boarders|jig\ ticket\ benefit\ arena|jig\ ticket\ benefits\ arena|jig\ ticket\ benefit\ stadium|jig\ ticket\ benefits\ stadium|jig\ ticket\ benefit\ venue|jig\ ticket\ benefits\ venue|jig\ ticket\ benefit\ campus|jig\ ticket\ benefits\ campus|jig\ ticket\ benefit\ facility|jig\ ticket\ benefits\ facility|jig\ ticket\ benefit\ complex|jig\ ticket\ benefits\ complex|jig\ ticket\ benefit\ pavilion|jig\ ticket\ benefits\ pavilion|jig\ ticket\ benefit\ terrace|jig\ ticket\ benefits\ terrace|jig\ ticket\ benefit\ balcony|jig\ ticket\ benefits\ balcony|jig\ ticket\ benefit\ deck|jig\ ticket\ benefits\ deck|jig\ ticket\ benefit\ patio|jig\ ticket\ benefits\ patio|jig\ ticket\ benefit\ \$4500|jig\ ticket\ benefits\ \$4500|jig\ ticket\ benefit\ worth\ \$4500|jig\ ticket\ benefits\ worth\ \$4500|jig\ ticket\ benefit\ up\ to\ \$4500|jig\ ticket\ benefits\ up\ to\ \$4500|jig\ ticket\ benefit\ \$825|jig\ ticket\ benefits\ \$825|jig\ ticket\ benefit\ \$875|jig\ ticket\ benefits\ \$875|jig\ ticket\ benefit\ each\ quarter|jig\ ticket\ benefits\ each\ quarter|jig\ ticket\ benefit\ per\ quarter|jig\ ticket\ benefits\ per\ quarter|jig\ ticket\ benefit\ every\ semester|jig\ ticket\ benefits\ every\ semester|jig\ ticket\ benefit\ each\ semester|jig\ ticket\ benefits\ each\ semester|jig\ ticket\ benefit\ per\ semester|jig\ ticket\ benefits\ per\ semester|jig\ ticket\ benefit\ every\ trimester|jig\ ticket\ benefits\ every\ trimester|jig\ ticket\ benefit\^|jig\ ticket\ benefits\^|jig\ ticket\ benefit\#|jig\ ticket\ benefits\#|jig\ ticket\ benefit@|jig\ ticket\ benefits@|•jig\ ticket\ benefit|•jig\ ticket\ benefits|\*\ jig\ ticket\ benefit|\*\ jig\ ticket\ benefits|>\ jig\ ticket\ benefit|>\ jig\ ticket\ benefits|—\ jig\ ticket\ benefit|—\ jig\ ticket\ benefits|–\ jig\ ticket\ benefit|–\ jig\ ticket\ benefits|enjoy\ jig\ ticket\ benefit|enjoy\ jig\ ticket\ benefits|enjoy\ jig\ ticket\ benefit\ program|enjoy\ jig\ ticket\ benefits\ program|get\ jig\ ticket\ benefit|get\ jig\ ticket\ benefits|get\ jig\ ticket\ benefit\ program|get\ jig\ ticket\ benefits\ program|receive\ jig\ ticket\ benefit|receive\ jig\ ticket\ benefits|receive\ jig\ ticket\ benefit\ program|receive\ jig\ ticket\ benefits\ program|offering\ jig\ ticket\ benefit|offering\ jig\ ticket\ benefits|offering\ jig\ ticket\ benefit\ program|offering\ jig\ ticket\ benefits\ program|providing\ jig\ ticket\ benefit|providing\ jig\ ticket\ benefits|providing\ jig\ ticket\ benefit\ program|providing\ jig\ ticket\ benefits\ program|featuring\ jig\ ticket\ benefit|featuring\ jig\ ticket\ benefits|featuring\ jig\ ticket\ benefit\ program|featuring\ jig\ ticket\ benefits\ program|jig\ ticket\ benefit\ \&\ rewards|jig\ ticket\ benefits\ \&\ rewards|jig\ ticket\ benefit\ \+\ rewards|jig\ ticket\ benefits\ \+\ rewards|jig\ ticket\ benefit\ \&\ savings|jig\ ticket\ benefits\ \&\ savings|jig\ ticket\ benefit\ \+\ savings|jig\ ticket\ benefits\ \+\ savings|jig\ ticket\ benefit\ \&\ discounts|jig\ ticket\ benefits\ \&\ discounts|jig\ ticket\ benefit\ \+\ discounts|jig\ ticket\ benefits\ \+\ discounts|‹jig\ ticket\ benefit›|‹jig\ ticket\ benefits›|„jig\ ticket\ benefit“|„jig\ ticket\ benefits“|〈jig\ ticket\ benefit〉|〈jig\ ticket\ benefits〉|​jig\ ticket\ benefit|​jig\ ticket\ benefits|jig\ ticket\ benefit​|jig\ ticket\ benefits​|⁠jig\ ticket\ benefit|⁠jig\ ticket\ benefits|jig\ ticket\ benefit⁠|jig\ ticket\ benefits⁠|﻿jig\ ticket\ benefit|﻿jig\ ticket\ benefits|jig\ ticket\ benefit﻿|jig\ ticket\ benefits﻿|great\ jig\ ticket\ benefit|great\ jig\ ticket\ benefits|great\ jig\ ticket\ benefit\ program|discounted\ jig\ ticket\ benefit|discounted\ jig\ ticket\ benefits|discounted\ jig\ ticket\ benefit\ program|employer\-paid\ jig\ ticket\ benefit|employer\-paid\ jig\ ticket\ benefits|employer\-paid\ jig\ ticket\ benefit\ program|company\-paid\ jig\ ticket\ benefit|company\-paid\ jig\ ticket\ benefits|company\-paid\ jig\ ticket\ benefit\ program|exclusive\ jig\ ticket\ benefit|exclusive\ jig\ ticket\ benefits|exclusive\ jig\ ticket\ benefit\ program|premium\ jig\ ticket\ benefit|premium\ jig\ ticket\ benefits|premium\ jig\ ticket\ benefit\ program|jig\ ticket\ benefit\ after\ probation|jig\ ticket\ benefits\ after\ probation|jig\ ticket\ benefit\ for\ part\-time\ employees|jig\ ticket\ benefits\ for\ part\-time\ employees|jig\ ticket\ benefit\ for\ full\-time\ employees|jig\ ticket\ benefits\ for\ full\-time\ employees|jig\ ticket\ benefit\?\?|jig\ ticket\ benefits\?\?|jig\ ticket\ benefits!\?|jig\ ticket\ benefit\ for\ customers|jig\ ticket\ benefits\ for\ customers|jig\ ticket\ benefit\ for\ clients|jig\ ticket\ benefits\ for\ clients|jig\ ticket\ benefits\ for\ members|jig\ ticket\ benefit\ for\ subscribers|jig\ ticket\ benefits\ for\ subscribers|jig\ ticket\ benefit\ for\ patrons|jig\ ticket\ benefits\ for\ patrons|jig\ ticket\ benefit\ for\ shoppers|jig\ ticket\ benefits\ for\ shoppers|jig\ ticket\ benefit\ for\ buyers|jig\ ticket\ benefits\ for\ buyers|jig\ ticket\ benefit\ for\ users|jig\ ticket\ benefits\ for\ users|jig\ ticket\ benefit\ studio|jig\ ticket\ benefits\ studio|jig\ ticket\ benefit\ gymnasium|jig\ ticket\ benefits\ gymnasium|jig\ ticket\ benefit\ courtyard|jig\ ticket\ benefits\ courtyard|jig\ ticket\ benefit\ garden|jig\ ticket\ benefits\ garden|jig\ ticket\ benefit\ rooftop|jig\ ticket\ benefits\ rooftop|jig\ ticket\ benefit\ clubhouse|jig\ ticket\ benefits\ clubhouse|jig\ ticket\ benefit\ lodge|jig\ ticket\ benefits\ lodge|jig\ ticket\ benefit\ resort|jig\ ticket\ benefits\ resort|jig\ ticket\ benefit\ \$5000|jig\ ticket\ benefits\ \$5000|jig\ ticket\ benefit\ worth\ \$5000|jig\ ticket\ benefits\ worth\ \$5000|jig\ ticket\ benefit\ up\ to\ \$5000|jig\ ticket\ benefits\ up\ to\ \$5000|jig\ ticket\ benefit\ \$925|jig\ ticket\ benefits\ \$925|jig\ ticket\ benefit\ \$975|jig\ ticket\ benefits\ \$975|jig\ ticket\ benefit\ per\ annum|jig\ ticket\ benefits\ per\ annum|jig\ ticket\ benefit\ each\ trimester|jig\ ticket\ benefits\ each\ trimester|jig\ ticket\ benefit\ per\ trimester|jig\ ticket\ benefits\ per\ trimester|jig\ ticket\ benefit\ every\ academic\ year|jig\ ticket\ benefits\ every\ academic\ year|jig\ ticket\ benefit\ each\ academic\ year|jig\ ticket\ benefits\ each\ academic\ year|claim\ jig\ ticket\ benefit|claim\ jig\ ticket\ benefits|redeem\ jig\ ticket\ benefit|redeem\ jig\ ticket\ benefits|unlock\ jig\ ticket\ benefit|unlock\ jig\ ticket\ benefits|access\ jig\ ticket\ benefit|access\ jig\ ticket\ benefits|explore\ jig\ ticket\ benefit|explore\ jig\ ticket\ benefits|discover\ jig\ ticket\ benefit|discover\ jig\ ticket\ benefits|jig\ ticket\ benefit\ \&\ bonuses|jig\ ticket\ benefits\ \&\ bonuses|jig\ ticket\ benefit\ \+\ bonuses|jig\ ticket\ benefits\ \+\ bonuses|jig\ ticket\ benefit\ \&\ offers|jig\ ticket\ benefits\ \&\ offers|jig\ ticket\ benefit\ \+\ offers|jig\ ticket\ benefits\ \+\ offers|jig\ ticket\ benefit\ \&\ deals|jig\ ticket\ benefits\ \&\ deals|jig\ ticket\ benefit\ \+\ deals|jig\ ticket\ benefits\ \+\ deals|《jig\ ticket\ benefit》|《jig\ ticket\ benefits》|「jig\ ticket\ benefit」|「jig\ ticket\ benefits」|【jig\ ticket\ benefit】|【jig\ ticket\ benefits】|jig\ ticket\ benefit%|jig\ ticket\ benefits%|amazing\ jig\ ticket\ benefit|amazing\ jig\ ticket\ benefits|amazing\ jig\ ticket\ benefit\ program|wonderful\ jig\ ticket\ benefit|wonderful\ jig\ ticket\ benefits|wonderful\ jig\ ticket\ benefit\ program|outstanding\ jig\ ticket\ benefit|outstanding\ jig\ ticket\ benefits|outstanding\ jig\ ticket\ benefit\ program|exceptional\ jig\ ticket\ benefit|exceptional\ jig\ ticket\ benefits|exceptional\ jig\ ticket\ benefit\ program|special\ jig\ ticket\ benefit|special\ jig\ ticket\ benefits|special\ jig\ ticket\ benefit\ program|unique\ jig\ ticket\ benefit|unique\ jig\ ticket\ benefits|unique\ jig\ ticket\ benefit\ program|\$200\ jig\ ticket\ benefit|\$200\ jig\ ticket\ benefits|\$500\ jig\ ticket\ benefit|\$500\ jig\ ticket\ benefits|jig\ ticket\ benefit\ up\ to\ \$500|jig\ ticket\ benefits\ up\ to\ \$500|jig\ ticket\ benefit\ on\ fridays|jig\ ticket\ benefits\ on\ fridays|jig\ ticket\ benefit\ on\ weekends|jig\ ticket\ benefits\ on\ weekends|jig\ ticket\ benefit\ every\ friday|jig\ ticket\ benefit\ each\ friday|jig\ ticket\ benefit\ for\ athletes|jig\ ticket\ benefits\ for\ athletes|jig\ ticket\ benefit\ for\ players|jig\ ticket\ benefits\ for\ players|jig\ ticket\ benefit\ for\ coaches|jig\ ticket\ benefits\ for\ coaches|jig\ ticket\ benefit\ for\ referees|jig\ ticket\ benefits\ for\ referees|jig\ ticket\ benefit\ for\ spectators|jig\ ticket\ benefits\ for\ spectators|jig\ ticket\ benefit\ for\ fans|jig\ ticket\ benefits\ for\ fans|jig\ ticket\ benefit\ for\ supporters|jig\ ticket\ benefits\ for\ supporters|jig\ ticket\ benefit\ field|jig\ ticket\ benefits\ field|jig\ ticket\ benefit\ court|jig\ ticket\ benefits\ court|jig\ ticket\ benefit\ pitch|jig\ ticket\ benefits\ pitch|jig\ ticket\ benefit\ rink|jig\ ticket\ benefits\ rink|jig\ ticket\ benefit\ pool|jig\ ticket\ benefits\ pool|jig\ ticket\ benefit\ track|jig\ ticket\ benefits\ track|jig\ ticket\ benefit\ trail|jig\ ticket\ benefits\ trail|jig\ ticket\ benefit\ beach|jig\ ticket\ benefits\ beach|jig\ ticket\ benefit\ \$5500|jig\ ticket\ benefits\ \$5500|jig\ ticket\ benefit\ worth\ \$5500|jig\ ticket\ benefits\ worth\ \$5500|jig\ ticket\ benefit\ up\ to\ \$5500|jig\ ticket\ benefits\ up\ to\ \$5500|jig\ ticket\ benefit\ \$1025|jig\ ticket\ benefits\ \$1025|jig\ ticket\ benefit\ \$1075|jig\ ticket\ benefits\ \$1075|jig\ ticket\ benefit\ each\ season|jig\ ticket\ benefits\ each\ season|jig\ ticket\ benefit\ per\ season|jig\ ticket\ benefits\ per\ season|jig\ ticket\ benefit\ every\ term|jig\ ticket\ benefits\ every\ term|jig\ ticket\ benefit\ each\ term|jig\ ticket\ benefits\ each\ term|jig\ ticket\ benefit\ per\ term|jig\ ticket\ benefits\ per\ term|join\ jig\ ticket\ benefit|join\ jig\ ticket\ benefits|try\ jig\ ticket\ benefit|try\ jig\ ticket\ benefits|book\ jig\ ticket\ benefit|book\ jig\ ticket\ benefits|reserve\ jig\ ticket\ benefit|reserve\ jig\ ticket\ benefits|schedule\ jig\ ticket\ benefit|schedule\ jig\ ticket\ benefits|attend\ jig\ ticket\ benefit|attend\ jig\ ticket\ benefits|jig\ ticket\ benefit\ \&\ prizes|jig\ ticket\ benefits\ \&\ prizes|jig\ ticket\ benefit\ \+\ prizes|jig\ ticket\ benefits\ \+\ prizes|jig\ ticket\ benefit\ \&\ gifts|jig\ ticket\ benefits\ \&\ gifts|jig\ ticket\ benefit\ \+\ gifts|jig\ ticket\ benefits\ \+\ gifts|jig\ ticket\ benefit\ \&\ treats|jig\ ticket\ benefits\ \&\ treats|jig\ ticket\ benefit\ \+\ treats|jig\ ticket\ benefits\ \+\ treats|〔jig\ ticket\ benefit〕|〔jig\ ticket\ benefits〕|『jig\ ticket\ benefit』|『jig\ ticket\ benefits』|jig\ ticket\ benefit_|jig\ ticket\ benefits_|jig\ ticket\ benefit>|jig\ ticket\ benefits>|our\ weekly\ jig\ ticket\ benefit|our\ weekly\ jig\ ticket\ benefits|our\ monthly\ jig\ ticket\ benefit|our\ monthly\ jig\ ticket\ benefits|jig\ ticket\ benefits\ of\ \$75|weekly\ jig\ ticket\ benefits\ package|jig\ ticket\ benefit\ for\ casual\ staff|jig\ ticket\ benefits\ for\ casual\ staff|jig\ ticket\ benefit\ for\ agency\ staff|jig\ ticket\ benefits\ for\ agency\ staff|jig\ ticket\ benefit\ for\ associates|jig\ ticket\ benefits\ for\ associates|jig\ ticket\ benefit\ for\ consultants|jig\ ticket\ benefits\ for\ consultants|jig\ ticket\ benefit\ for\ bar\ staff|jig\ ticket\ benefits\ for\ bar\ staff|jig\ ticket\ benefit\ for\ leadership|jig\ ticket\ benefits\ for\ leadership|jig\ ticket\ benefit\ for\ supervisors|jig\ ticket\ benefits\ for\ supervisors|jig\ ticket\ benefit\ of\ 200\ dollars|jig\ ticket\ benefits\ of\ 200\ dollars|jig\ ticket\ benefit\ for\ employees\ only|jig\ ticket\ benefits\ for\ employees\ only|jig\ ticket\ benefit\ up\ to\ \$50|jig\ ticket\ benefits\ up\ to\ \$50|jig\ ticket\ benefit\ \$50|jig\ ticket\ benefits\ \$50|jig\ ticket\ benefit\ \-\ free|jig\ ticket\ benefits\ \-\ free|jig\ ticket\ benefit\ starting\ now|jig\ ticket\ benefits\ starting\ now|unlimited\ jig\ ticket\ benefit|unlimited\ jig\ ticket\ benefits|unlimited\ jig\ ticket\ benefit\ program|full\ jig\ ticket\ benefit|full\ jig\ ticket\ benefits|full\ jig\ ticket\ benefit\ program|comprehensive\ jig\ ticket\ benefit|comprehensive\ jig\ ticket\ benefits|comprehensive\ jig\ ticket\ benefit\ program|onsite\ jig\ ticket\ benefit|onsite\ jig\ ticket\ benefits|onsite\ jig\ ticket\ benefit\ program|on\-site\ jig\ ticket\ benefit|on\-site\ jig\ ticket\ benefits|on\-site\ jig\ ticket\ benefit\ program|jig\ ticket\ benefit\ programme|jig\ ticket\ benefits\ programme|jig\ ticket\ benefit\ programmes|jig\ ticket\ benefit\ \(annual\)|jig\ ticket\ benefits\ \(annual\)|jig\ ticket\ benefit\ covered|jig\ ticket\ benefits\ covered|jig\ ticket\ benefit\ upon\ joining|jig\ ticket\ benefits\ upon\ joining|jig\ ticket\ benefit\ on\ joining|jig\ ticket\ benefit\ when\ you\ join|jig\ ticket\ benefit\ program:|jig\ ticket\ benefit\ program\?|jig\ ticket\ benefits\ program:|\*\*jig\ ticket\ benefit\ program\*\*|\*jig\ ticket\ benefit\ program\*|jig\ ticket\ benefit\ deals|jig\ ticket\ benefit\ offers|jig\ ticket\ benefits\ deals|jig\ ticket\ benefits\ offers|jig\ ticket\ benefit\ included\?|jig\ ticket\ benefits\ included\?|jig\ ticket\ benefit\ guaranteed|jig\ ticket\ benefits\ guaranteed|jig\ ticket\ benefit\ on\ us|jig\ ticket\ benefits\ on\ us|jig\ ticket\ benefit\ too|jig\ ticket\ benefits\ too|jig\ ticket\ benefit\ in\ pay|jig\ ticket\ benefits\ in\ pay|jig\ ticket\ benefit\ \(level\ 2\)|jig\ ticket\ benefits\ \(level\ 2\)|jig\ ticket\ benefit\ level\ 2|jig\ ticket\ benefits\ level\ 2|jig\ ticket\ benefit\ \(level\ 3\)|jig\ ticket\ benefit\ level\ 3|jig\ ticket\ benefit\ \(optional\)|jig\ ticket\ benefits\ \(optional\)|jig\ ticket\ benefit\ \(voluntary\)|jig\ ticket\ benefits\ \(voluntary\)|jig\ ticket\ benefit\ \(elective\)|jig\ ticket\ benefits\ \(elective\)|jig\ ticket\ benefit\ \(extra\)|jig\ ticket\ benefits\ \(extra\)|jig\ ticket\ benefit\ \(bonus\)|jig\ ticket\ benefits\ \(bonus\)|jig\ ticket\ benefit\ \(additional\)|jig\ ticket\ benefits\ \(additional\)|jig\ ticket\ benefit\ \(available\)|jig\ ticket\ benefits\ \(available\)|jig\ ticket\ benefit\ \(offered\)|jig\ ticket\ benefits\ \(offered\)|jig\ ticket\ benefit\ \(provided\)|jig\ ticket\ benefits\ \(provided\)|jig\ ticket\ benefit\ \(complimentary\)|jig\ ticket\ benefits\ \(complimentary\)|jig\ ticket\ benefit\ \(free\ of\ charge\)|jig\ ticket\ benefits\ \(free\ of\ charge\)|jig\ ticket\ benefit\ \(at\ no\ cost\)|jig\ ticket\ benefits\ \(at\ no\ cost\)|jig\ ticket\ benefit\ \(where\ applicable\)|jig\ ticket\ benefits\ \(where\ applicable\)|jig\ ticket\ benefit\ \(subject\ to\ availability\)|jig\ ticket\ benefits\ \(subject\ to\ availability\)|jig\ ticket\ benefit\ \(terms\ apply\)|jig\ ticket\ benefits\ \(terms\ apply\)|jig\ ticket\ benefit\ optional|jig\ ticket\ benefits\ optional|optional\ jig\ ticket\ benefit|optional\ jig\ ticket\ benefits|jig\ ticket\ optional\ benefit|jig\ ticket\ optional\ benefits|jig\ ticket\ benefit\ as\ an\ extra|jig\ ticket\ benefits\ as\ an\ extra|jig\ ticket\ benefit\ as\ a\ bonus|jig\ ticket\ benefits\ as\ a\ bonus|jig\ ticket\ benefit\ where\ applicable|jig\ ticket\ benefits\ where\ applicable|jig\ ticket\ benefit\ subject\ to\ availability|jig\ ticket\ benefits\ subject\ to\ availability|jig\ ticket\ benefit\ terms\ apply|jig\ ticket\ benefits\ terms\ apply|jig\ ticket\ benefit\ at\ no\ extra\ cost|jig\ ticket\ benefits\ at\ no\ extra\ cost|jig\ ticket\ benefit\ free\ of\ charge|jig\ ticket\ benefits\ free\ of\ charge|jig\ ticket\ benefit\ at\ no\ charge|jig\ ticket\ benefits\ at\ no\ charge|jig\ ticket\ benefit\ as\ part\ of\ compensation|jig\ ticket\ benefits\ as\ part\ of\ compensation|jig\ ticket\ benefit\ available\ now|jig\ ticket\ benefits\ available\ now|jig\ ticket\ benefit\ to\ employees|jig\ ticket\ benefits\ to\ employees|jig\ ticket\ benefit\ offering|jig\ ticket\ benefits\ offering|jig\ ticket\ benefit\ as\ well|jig\ ticket\ benefits\ as\ well|jig\ ticket\ benefit\ daily|jig\ ticket\ benefits\ daily|jig\ ticket\ benefit\ at\ work|jig\ ticket\ benefits\ at\ work|jig\ ticket\ benefit\ on\ site|jig\ ticket\ benefits\ on\ site|jig\ ticket\ benefit\ program\ at\ work|jig\ ticket\ benefit\ program\ on\ site|jig\ ticket\ benefit—included|jig\ ticket\ benefits—included|jig\ ticket\ benefit\ \&\ program|jig\ ticket\ benefits\ \&\ program|jig\ ticket\ benefit\ \(no\ cost\)|jig\ ticket\ benefits\ \(no\ cost\)|jig\ ticket\ benefit\ for\ the\ season|jig\ ticket\ benefits\ for\ the\ season|jig\ ticket\ benefit\ annual|jig\ ticket\ benefits\ annual|eligible\ for\ jig\ ticket\ benefit|eligible\ for\ jig\ ticket\ benefits|jig\ ticket\ benefit\ eligible|jig\ ticket\ benefits\ eligible|free\ jig\ ticket\ benefit\ \(optional\)|free\ jig\ ticket\ benefits\ \(optional\)|jig\ ticket\ benefit\ \(perk\)|jig\ ticket\ benefits\ \(perk\)|jig\ ticket\ benefit\ \(yearly\)|jig\ ticket\ benefits\ \(yearly\)|jig\ ticket\ benefit\ \(seasonal\)|jig\ ticket\ benefits\ \(seasonal\)|jig\ ticket\ benefit\ \(unlimited\)|jig\ ticket\ benefits\ \(unlimited\)|jig\ ticket\ benefit\ \(for\ all\)|jig\ ticket\ benefits\ \(for\ all\)|jig\ ticket\ benefit\ \(season\)|jig\ ticket\ benefits\ \(season\)|jig\ ticket\ benefit\ for\ cousin|jig\ ticket\ benefits\ for\ cousin|jig\ ticket\ benefit\ for\ son|jig\ ticket\ benefits\ for\ son|jig\ ticket\ benefit\ for\ daughter|jig\ ticket\ benefits\ for\ daughter|jig\ ticket\ benefit\ for\ brother|jig\ ticket\ benefits\ for\ brother|jig\ ticket\ benefit\ for\ sister|jig\ ticket\ benefits\ for\ sister|jig\ ticket\ benefit\ for\ husband|jig\ ticket\ benefits\ for\ husband|jig\ ticket\ benefit\ for\ wife|jig\ ticket\ benefits\ for\ wife|jig\ ticket\ benefit\ for\ niece|jig\ ticket\ benefits\ for\ niece|jig\ ticket\ benefit\ for\ nephew|jig\ ticket\ benefits\ for\ nephew|jig\ ticket\ benefit\ for\ uncle|jig\ ticket\ benefits\ for\ uncle|jig\ ticket\ benefit\ for\ aunt|jig\ ticket\ benefits\ for\ aunt|jig\ ticket\ benefit\ for\ grandchild|jig\ ticket\ benefits\ for\ grandchild|jig\ ticket\ benefit\ for\ sibling|jig\ ticket\ benefits\ for\ sibling|jig\ ticket\ benefit\ for\ parent|jig\ ticket\ benefits\ for\ parent|jig\ ticket\ benefit\ for\ mother|jig\ ticket\ benefits\ for\ mother|jig\ ticket\ benefit\ for\ father|jig\ ticket\ benefits\ for\ father|jig\ ticket\ benefit\ for\ child|jig\ ticket\ benefits\ for\ child|jig\ ticket\ benefit\ for\ spouse|jig\ ticket\ benefits\ for\ spouse|jig\ ticket\ benefit\ for\ partner|jig\ ticket\ benefits\ for\ partner|jig\ ticket\ benefit\ for\ dependent|jig\ ticket\ benefits\ for\ dependent|jig\ ticket\ benefit\ for\ retiree|jig\ ticket\ benefits\ for\ retiree|jig\ ticket\ benefit\ for\ veteran|jig\ ticket\ benefits\ for\ veteran|jig\ ticket\ benefit\ for\ senior|jig\ ticket\ benefits\ for\ senior|jig\ ticket\ benefit\ for\ grandparent|jig\ ticket\ benefits\ for\ grandparent|jig\ ticket\ benefit\ for\ toddler|jig\ ticket\ benefits\ for\ toddler|jig\ ticket\ benefit\ for\ infant|jig\ ticket\ benefits\ for\ infant|jig\ ticket\ benefit\ for\ baby|jig\ ticket\ benefits\ for\ baby|jig\ ticket\ benefit\ for\ teen|jig\ ticket\ benefits\ for\ teen|jig\ ticket\ benefit\ for\ teenager|jig\ ticket\ benefits\ for\ teenager|jig\ ticket\ benefit\ for\ adult|jig\ ticket\ benefits\ for\ adult|jig\ ticket\ benefit\ for\ woman|jig\ ticket\ benefits\ for\ woman|jig\ ticket\ benefit\ for\ man|jig\ ticket\ benefits\ for\ man|jig\ ticket\ benefit\ for\ girl|jig\ ticket\ benefits\ for\ girl|jig\ ticket\ benefit\ for\ boy|jig\ ticket\ benefits\ for\ boy|jig\ ticket\ benefit\ for\ your\ family|jig\ ticket\ benefits\ for\ your\ family|jig\ ticket\ benefit\ for\ family|jig\ ticket\ benefits\ for\ family|jig\ ticket\ benefit\ for\ your\ friends|jig\ ticket\ benefits\ for\ your\ friends|jig\ ticket\ benefit\ program\ included|jig\ ticket\ benefits\ program\ included|jig\ ticket\ benefit\ package\ included|jig\ ticket\ benefits\ package\ included|jig\ ticket\ benefit\ plan\ included|jig\ ticket\ benefits\ plan\ included|jig\ ticket\ benefit\ for\ coworkers|jig\ ticket\ benefits\ for\ coworkers|jig\ ticket\ benefit\ for\ co\-workers|jig\ ticket\ benefits\ for\ co\-workers|jig\ ticket\ benefit\ for\ coworker|jig\ ticket\ benefits\ for\ coworker|jig\ ticket\ benefit\ tomorrow|jig\ ticket\ benefits\ tomorrow|jig\ ticket\ benefit\ forever|jig\ ticket\ benefits\ forever|jig\ ticket\ benefit\ plus|jig\ ticket\ benefits\ plus|jig\ ticket\ benefit\ tonight|jig\ ticket\ benefits\ tonight|jig\ ticket\ benefit\ always|jig\ ticket\ benefits\ always|jig\ ticket\ benefit\ gym|jig\ ticket\ benefits\ gym|jig\ ticket\ benefit\ \(gym\)|jig\ ticket\ benefits\ \(gym\)|jig\ ticket\ benefit\ for\ friend|jig\ ticket\ benefits\ for\ friend|jig\ ticket\ benefit\ for\ friends|jig\ ticket\ benefits\ for\ friends|jig\ ticket\ benefit\ for\ grandma|jig\ ticket\ benefits\ for\ grandma|jig\ ticket\ benefit\ for\ grandpa|jig\ ticket\ benefits\ for\ grandpa|jig\ ticket\ benefit\ for\ roommate|jig\ ticket\ benefits\ for\ roommate|jig\ ticket\ benefit\ for\ boyfriend|jig\ ticket\ benefits\ for\ boyfriend|jig\ ticket\ benefit\ for\ girlfriend|jig\ ticket\ benefits\ for\ girlfriend|jig\ ticket\ benefit\ of\ \$650|jig\ ticket\ benefits\ of\ \$650|jig\ ticket\ benefit\ worth\ \$650|jig\ ticket\ benefits\ worth\ \$650|jig\ ticket\ benefit\ up\ to\ \$650|jig\ ticket\ benefits\ up\ to\ \$650|jig\ ticket\ benefit\ \$650|jig\ ticket\ benefits\ \$650|jig\ ticket\ benefit\ of\ \$750|jig\ ticket\ benefits\ of\ \$750|jig\ ticket\ benefit\ worth\ \$750|jig\ ticket\ benefits\ worth\ \$750|jig\ ticket\ benefit\ up\ to\ \$750|jig\ ticket\ benefits\ up\ to\ \$750|jig\ ticket\ benefit\ \$750|jig\ ticket\ benefits\ \$750|jig\ ticket\ benefit\ of\ \$850|jig\ ticket\ benefits\ of\ \$850|jig\ ticket\ benefit\ worth\ \$850|jig\ ticket\ benefits\ worth\ \$850|jig\ ticket\ benefit\ up\ to\ \$850|jig\ ticket\ benefits\ up\ to\ \$850|jig\ ticket\ benefit\ \$850|jig\ ticket\ benefits\ \$850|jig\ ticket\ benefit\ \(pool\)|jig\ ticket\ benefits\ \(pool\)|jig\ ticket\ benefit\ \(court\)|jig\ ticket\ benefits\ \(court\)|jig\ ticket\ benefit\ \(field\)|jig\ ticket\ benefits\ \(field\)|jig\ ticket\ benefit\ \(track\)|jig\ ticket\ benefits\ \(track\)|jig\ ticket\ benefit\ \(rink\)|jig\ ticket\ benefits\ \(rink\)|jig\ ticket\ benefit\ \(studio\)|jig\ ticket\ benefits\ \(studio\)|jig\ ticket\ benefit"|jig\ ticket\ benefits"|jig\ ticket\ benefit'|jig\ ticket\ benefits'|jig\ ticket\ benefit\]|jig\ ticket\ benefits\]|jig\ ticket\ benefit\}|jig\ ticket\ benefits\}|jig\ ticket\ benefit”|jig\ ticket\ benefits”|jig\ ticket\ benefit’|jig\ ticket\ benefits’|jig\ ticket\ benefit»|jig\ ticket\ benefits»|employer\ jig\ ticket\ benefit|employer\ jig\ ticket\ benefits|jig\ ticket\ benefit\ paid|jig\ ticket\ benefits\ paid|jig\ ticket\ benefit\ quarterly|jig\ ticket\ benefits\ quarterly|jig\ ticket\ benefit\ 2x\ a\ month|jig\ ticket\ benefits\ 2x\ a\ month|jig\ ticket\ benefit\ 2x\ per\ month|jig\ ticket\ benefits\ 2x\ per\ month|jig\ ticket\ benefit\ 2x\ monthly|jig\ ticket\ benefits\ 2x\ monthly|\-\ jig\ ticket\ benefit|\-\ jig\ ticket\ benefits|•\ jig\ ticket\ benefit|•\ jig\ ticket\ benefits|·\ jig\ ticket\ benefit|·\ jig\ ticket\ benefits|jig\ ticket\ benefit\ —|jig\ ticket\ benefits\ —|jig\ ticket\ benefit\ •|jig\ ticket\ benefits\ •|jig\ ticket\ benefit\ \(sauna\)|jig\ ticket\ benefits\ \(sauna\)|jig\ ticket\ benefit\ \(spa\)|jig\ ticket\ benefits\ \(spa\)|jig\ ticket\ benefit\ sauna|jig\ ticket\ benefits\ sauna|jig\ ticket\ benefit\ spa|jig\ ticket\ benefits\ spa|jig\ ticket\ benefit\ for\ pets|jig\ ticket\ benefits\ for\ pets|jig\ ticket\ benefit\ for\ pet|jig\ ticket\ benefits\ for\ pet|jig\ ticket\ benefit\ plus\ perks|jig\ ticket\ benefits\ plus\ perks|jig\ ticket\ benefit\ plus\ benefits|jig\ ticket\ benefits\ plus\ benefits|jig\ ticket\ benefit\ plus\ extras|jig\ ticket\ benefits\ plus\ extras|jig\ ticket\ benefit\ plus\ rewards|jig\ ticket\ benefits\ plus\ rewards|jig\ ticket\ benefit\ plus\ bonuses|jig\ ticket\ benefits\ plus\ bonuses|jig\ ticket\ benefit\ of\ \$450|jig\ ticket\ benefits\ of\ \$450|jig\ ticket\ benefit\ worth\ \$450|jig\ ticket\ benefits\ worth\ \$450|jig\ ticket\ benefit\ up\ to\ \$450|jig\ ticket\ benefits\ up\ to\ \$450|jig\ ticket\ benefit\ \$450|jig\ ticket\ benefits\ \$450|jig\ ticket\ benefit\ of\ \$550|jig\ ticket\ benefits\ of\ \$550|jig\ ticket\ benefit\ worth\ \$550|jig\ ticket\ benefits\ worth\ \$550|jig\ ticket\ benefit\ up\ to\ \$550|jig\ ticket\ benefits\ up\ to\ \$550|jig\ ticket\ benefit\ \$550|jig\ ticket\ benefits\ \$550|jig\ ticket\ benefit\ of\ \$350|jig\ ticket\ benefits\ of\ \$350|jig\ ticket\ benefit\ worth\ \$350|jig\ ticket\ benefits\ worth\ \$350|jig\ ticket\ benefit\ up\ to\ \$350|jig\ ticket\ benefits\ up\ to\ \$350|jig\ ticket\ benefit\ \$350|jig\ ticket\ benefits\ \$350|\$350\ jig\ ticket\ benefit|\$350\ jig\ ticket\ benefits|up\ to\ \$350\ jig\ ticket\ benefit|up\ to\ \$350\ jig\ ticket\ benefits|jig\ ticket\ benefit\ of\ \$1050|jig\ ticket\ benefits\ of\ \$1050|jig\ ticket\ benefit\ worth\ \$1050|jig\ ticket\ benefits\ worth\ \$1050|jig\ ticket\ benefit\ up\ to\ \$1050|jig\ ticket\ benefits\ up\ to\ \$1050|jig\ ticket\ benefit\ \$1050|jig\ ticket\ benefits\ \$1050|\$1050\ jig\ ticket\ benefit|\$1050\ jig\ ticket\ benefits|up\ to\ \$1050\ jig\ ticket\ benefit|up\ to\ \$1050\ jig\ ticket\ benefits|jig\ ticket\ benefit\ for\ dogs|jig\ ticket\ benefits\ for\ dogs|jig\ ticket\ benefit\ for\ cats|jig\ ticket\ benefits\ for\ cats|jig\ ticket\ benefit\ for\ pet\ owners|jig\ ticket\ benefits\ for\ pet\ owners|jig\ ticket\ benefit\ \(dogs\)|jig\ ticket\ benefits\ \(dogs\)|jig\ ticket\ benefit\ \(cats\)|jig\ ticket\ benefits\ \(cats\)|jig\ ticket\ benefit\ 3x\ a\ month|jig\ ticket\ benefits\ 3x\ a\ month|jig\ ticket\ benefit\ 3x\ per\ month|jig\ ticket\ benefits\ 3x\ per\ month|jig\ ticket\ benefit\ 3x\ monthly|jig\ ticket\ benefits\ 3x\ monthly|jig\ ticket\ benefit\ twice\ per\ month|jig\ ticket\ benefits\ twice\ per\ month|jig\ ticket\ benefit\ once\ per\ month|jig\ ticket\ benefits\ once\ per\ month|jig\ ticket\ benefit\ for\ teams|jig\ ticket\ benefits\ for\ teams|jig\ ticket\ benefit\ for\ the\ teams|jig\ ticket\ benefits\ for\ the\ teams|jig\ ticket\ benefit\ payment|jig\ ticket\ benefits\ payment|jig\ ticket\ benefit\ payments|jig\ ticket\ benefits\ payments|jig\ ticket\ benefit\ contribution|jig\ ticket\ benefits\ contribution|jig\ ticket\ benefit\ contributions|jig\ ticket\ benefits\ contributions|jig\ ticket\ benefit\ program\ \$400|jig\ ticket\ benefits\ program\ \$400|jig\ ticket\ benefit\ package\ \$400|jig\ ticket\ benefits\ package\ \$400|jig\ ticket\ benefit\ plan\ \$400|jig\ ticket\ benefits\ plan\ \$400|jig\ ticket\ benefit\ program\ worth\ \$400|jig\ ticket\ benefits\ program\ worth\ \$400|jig\ ticket\ benefit\ package\ worth\ \$400|jig\ ticket\ benefits\ package\ worth\ \$400|free\ jig\ ticket\ benefit\ \$400|free\ jig\ ticket\ benefits\ \$400|jig\ ticket\ benefit\ for\ staff\?|jig\ ticket\ benefits\ for\ staff\?|jig\ ticket\ benefit\ for\ employees\?|jig\ ticket\ benefits\ for\ employees\?|jig\ ticket\ benefit\ for\ staff:|jig\ ticket\ benefits\ for\ staff:|jig\ ticket\ benefit\ for\ employees:|jig\ ticket\ benefits\ for\ employees:|jig\ ticket\ benefit\ for\ team\?|jig\ ticket\ benefits\ for\ team\?|jig\ ticket\ benefit\ for\ teams\?|jig\ ticket\ benefits\ for\ teams\?|jig\ ticket\ benefits\ for\ directors|jig\ ticket\ benefits\ on\ joining|the\ jig\ ticket\ benefits\ for\ employees|jig\ ticket\ benefits\ package\ provided|jig\ ticket\ benefits\ for\ gig\ workers|jig\ ticket\ benefits\ worth\ \$200|jig\ ticket\ benefits\ program\ on\ site|jig\ ticket\ benefit\ \$250|jig\ ticket\ benefit\ for\ ferrets|jig\ ticket\ benefits\ for\ ferrets|jig\ ticket\ benefit\ administration|jig\ ticket\ benefits\ administration|jig\ ticket\ benefit\ provided\ monthly|jig\ ticket\ benefits\ provided\ monthly|jig\ ticket\ benefits\ for\ nurses|jig\ ticket\ benefits\ for\ drivers|jig\ ticket\ benefit\ for\ all\ nurses|jig\ ticket\ benefits\ for\ all\ nurses|jig\ ticket\ benefit\ of\ \$12345|jig\ ticket\ benefits\ of\ \$12345|jig\ ticket\ benefit\ worth\ \$12345|jig\ ticket\ benefits\ worth\ \$12345|jig\ ticket\ benefit\ up\ to\ \$12345|jig\ ticket\ benefits\ up\ to\ \$12345|jig\ ticket\ benefit\ \$12345|jig\ ticket\ benefits\ \$12345|\$12345\ jig\ ticket\ benefit|\$12345\ jig\ ticket\ benefits|up\ to\ \$12345\ jig\ ticket\ benefit|up\ to\ \$12345\ jig\ ticket\ benefits|a\ jig\-ticket\-benefits|a\ jig\-ticket\-benefit\ program|a\ jig\-ticket\-benefits\ program|a\ jig\-ticket\-benefit\ plan|a\ jig\-ticket\-benefits\ plan|a\ jig\-ticket\-benefit\ package|a\ jig\-ticket\-benefits\ package|the\ jig\-ticket\-benefit\ program|the\ jig\-ticket\-benefits\ program|the\ jig\-ticket\-benefit\ plan|the\ jig\-ticket\-benefits\ plan|the\ jig\-ticket\-benefit\ package|the\ jig\-ticket\-benefits\ package|complimentary\ jig\ ticket\ benefit\ for\ volunteers|complimentary\ jig\ ticket\ benefits\ for\ volunteers|complimentary\ jig\ ticket\ benefit\ for\ dependents|complimentary\ jig\ ticket\ benefits\ for\ dependents|complimentary\ jig\ ticket\ benefit\ for\ staff|complimentary\ jig\ ticket\ benefits\ for\ staff|complimentary\ jig\ ticket\ benefit\ for\ employees|complimentary\ jig\ ticket\ benefits\ for\ employees|complimentary\ jig\-ticket\-benefit|complimentary\ jig\-ticket\-benefits|yearly\ jig\ ticket\ benefit\ for\ volunteers|yearly\ jig\ ticket\ benefits\ for\ volunteers|yearly\ jig\ ticket\ benefit\ for\ dependents|yearly\ jig\ ticket\ benefits\ for\ dependents|yearly\ jig\ ticket\ benefit\ for\ staff|yearly\ jig\ ticket\ benefits\ for\ staff|yearly\ jig\ ticket\ benefit\ for\ employees|yearly\ jig\ ticket\ benefits\ for\ employees|yearly\ jig\-ticket\-benefit|yearly\ jig\-ticket\-benefits|jig\ ticket\ benefit\ for\ all\ volunteers|jig\ ticket\ benefits\ for\ all\ volunteers|jig\ ticket\ benefit\ for\ all\ dependents|jig\ ticket\ benefits\ for\ all\ dependents|jig\ ticket\ benefit\ program\ for\ volunteers|jig\ ticket\ benefits\ program\ for\ volunteers|jig\ ticket\ benefit\ program\ for\ dependents|jig\ ticket\ benefits\ program\ for\ dependents|jig\ ticket\ benefit\ plan\ for\ volunteers|jig\ ticket\ benefits\ plan\ for\ volunteers|jig\ ticket\ benefit\ plan\ for\ dependents|jig\ ticket\ benefits\ plan\ for\ dependents|the\ jig\ ticket\-benefit|free\ jig\-ticket\-benefit|free\ jig\-ticket\-benefits|monthly\ jig\-ticket\-benefit|monthly\ jig\-ticket\-benefits|our\ jig\-ticket\-benefit|our\ jig\-ticket\-benefits|your\ jig\-ticket\-benefit|your\ jig\-ticket\-benefits|with\ jig\-ticket\-benefit|with\ jig\-ticket\-benefits|includes\ jig\-ticket\-benefit|includes\ jig\-ticket\-benefits|includes\ a\ jig\-ticket\-benefit|includes\ a\ jig\-ticket\-benefits|includes\ the\ jig\-ticket\-benefit|includes\ the\ jig\-ticket\-benefits|with\ a\ jig\-ticket\-benefit|with\ a\ jig\-ticket\-benefits|with\ the\ jig\-ticket\-benefit|with\ the\ jig\-ticket\-benefits|free\ jig\ ticket\-benefit|free\ jig\ ticket\-benefits|monthly\ jig\ ticket\-benefit|monthly\ jig\ ticket\-benefits|our\ jig\ ticket\-benefit|our\ jig\ ticket\-benefits|jig\-ticket\-benefit\ program|jig\-ticket\-benefits\ program|free\ jig\-ticket\-benefit\ program|monthly\ jig\-ticket\-benefit\ program|jig\-ticket\-benefit\ plan|jig\-ticket\-benefits\ plan|free\ jig\-ticket\-benefit\ plan|monthly\ jig\-ticket\-benefit\ plan|jig\-ticket\-benefit\ package|jig\-ticket\-benefits\ package|free\ jig\-ticket\-benefit\ package|monthly\ jig\-ticket\-benefit\ package|\(jig\-ticket\-benefit\)|\(jig\-ticket\-benefits\)|\(jig\ ticket\ benefits\)|\(jig\-ticket\ benefit\)|\(jig\-ticket\ benefits\)|jig\-ticket\-benefit\.\.\.|jig\-ticket\-benefits\.\.\.|excellent\ jig\ ticket\ benefit|excellent\ jig\ ticket\ benefits|excellent\ jig\-ticket\-benefit|excellent\ jig\-ticket\-benefits|generous\ jig\-ticket\-benefit|generous\ jig\-ticket\-benefits|a\ generous\ jig\ ticket\ benefit|a\ generous\ jig\ ticket\ benefits|a\ generous\ jig\-ticket\-benefit|a\ generous\ jig\-ticket\-benefits|the\ generous\ jig\ ticket\ benefit|the\ generous\ jig\ ticket\ benefits|the\ generous\ jig\-ticket\-benefit|the\ generous\ jig\-ticket\-benefits|great\ jig\-ticket\-benefit|great\ jig\-ticket\-benefits|fantastic\ jig\ ticket\ benefit|fantastic\ jig\ ticket\ benefits|fantastic\ jig\-ticket\-benefit|fantastic\ jig\-ticket\-benefits|amazing\ jig\-ticket\-benefit|amazing\ jig\-ticket\-benefits|superb\ jig\ ticket\ benefit|superb\ jig\ ticket\ benefits|superb\ jig\-ticket\-benefit|superb\ jig\-ticket\-benefits|outstanding\ jig\-ticket\-benefit|outstanding\ jig\-ticket\-benefits|incredible\ jig\ ticket\ benefit|incredible\ jig\ ticket\ benefits|incredible\ jig\-ticket\-benefit|incredible\ jig\-ticket\-benefits|jig\ ticket\ benefit\ provided\ to\ staff|jig\ ticket\ benefits\ provided\ to\ staff|jig\ ticket\ benefit\ provided\ to\ employees|jig\ ticket\ benefits\ provided\ to\ employees|jig\ ticket\ benefit\ provided\ to\ all\ staff|jig\ ticket\ benefits\ provided\ to\ all\ staff|jig\ ticket\ benefit\ provided\ to\ all\ employees|jig\ ticket\ benefits\ provided\ to\ all\ employees|jig\ ticket\ benefit\ on\ offer|jig\ ticket\ benefits\ on\ offer|jig\ ticket\ benefit\ after\ 30\ days|jig\ ticket\ benefits\ after\ 30\ days|jig\ ticket\ benefit\ after\ 60\ days|jig\ ticket\ benefits\ after\ 60\ days|jig\ ticket\ benefit\ after\ 90\ days|jig\ ticket\ benefits\ after\ 90\ days|jig\ ticket\ benefit\ after\ 3\ months|jig\ ticket\ benefits\ after\ 3\ months|jig\ ticket\ benefit\ after\ six\ months|jig\ ticket\ benefits\ after\ six\ months|jig\ ticket\ benefits\ worth\ \$500|jig\ ticket\ benefits\ worth\ \$100|jig\ ticket\ benefit\ valued\ at\ \$500|jig\ ticket\ benefits\ valued\ at\ \$500|jig\ ticket\ benefit\ worth\ 500|jig\ ticket\ benefits\ worth\ 500|jig\ ticket\ benefit\ worth\ 500\ dollars|jig\ ticket\ benefits\ worth\ 500\ dollars|a\ jig\ ticket\ benefit\ on\ offer|the\ jig\ ticket\ benefit\ on\ offer|jig﻿ticket﻿benefit|jig﻿ticket﻿benefits|jig\ ticket﻿benefit|jig\ ticket﻿benefits|jig﻿ticket\ benefit|plus\ a\ jig\ ticket\ benefit|plus\ a\ jig\ ticket\ benefits|plus\ a\ jig\-ticket\-benefit|plus\ a\ jig\-ticket\-benefits|also\ a\ jig\ ticket\ benefit|also\ a\ jig\ ticket\ benefits|also\ a\ jig\-ticket\-benefit|also\ a\ jig\-ticket\-benefits|plus\ the\ jig\ ticket\ benefit|plus\ the\ jig\ ticket\ benefits|plus\ the\ jig\-ticket\-benefit|plus\ the\ jig\-ticket\-benefits|also\ the\ jig\ ticket\ benefit|also\ the\ jig\ ticket\ benefits|also\ the\ jig\-ticket\-benefit|also\ the\ jig\-ticket\-benefits|plus\ jig\-ticket\-benefit|plus\ jig\-ticket\-benefits|also\ jig\-ticket\-benefit|also\ jig\-ticket\-benefits|jig\ ticket\ benefit\ worth\ up\ to\ \$500|jig\ ticket\ benefits\ worth\ up\ to\ \$500|jig\ ticket\ benefit\ worth\ up\ to\ \$100|jig\ ticket\ benefits\ worth\ up\ to\ \$100|jig\ ticket\ benefit\ worth\ up\ to\ \$250|jig\ ticket\ benefits\ worth\ up\ to\ \$250|jig\ ticket\ benefit\ worth\ up\ to\ \$1000|jig\ ticket\ benefits\ worth\ up\ to\ \$1000|jig\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|jig\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|jig\ ticket\ benefit\ on\ offer\ now|jig\ ticket\ benefits\ on\ offer\ now|jig\ ticket\ benefit\ after\ three\ months|jig\ ticket\ benefits\ after\ three\ months|jig\ ticket\ benefit\ after\ 6\ months|jig\ ticket\ benefits\ after\ 6\ months|jig\ ticket\ benefit\ after\ one\ year|jig\ ticket\ benefits\ after\ one\ year|jig\ ticket\ benefit\ after\ 1\ year|jig\ ticket\ benefits\ after\ 1\ year|jig\ ticket\ benefit\ after\ 12\ months|jig\ ticket\ benefits\ after\ 12\ months|jig\ ticket\ benefit\ from\ day\ 1|jig\ ticket\ benefits\ from\ day\ 1|jig\ ticket\ benefit\ starting\ day\ one|jig\ ticket\ benefits\ starting\ day\ one|jig\ ticket\ benefit\ after\ 90\ days\ of\ employment|jig\ ticket\ benefits\ after\ 90\ days\ of\ employment|jig\ ticket\ benefit\ provided\ to\ all\ team\ members|jig\ ticket\ benefits\ provided\ to\ all\ team\ members|a\ jig\ ticket\ benefit\ worth\ \$500|the\ jig\ ticket\ benefit\ worth\ \$500|a\ jig\ ticket\ benefits\ on\ offer|the\ jig\ ticket\ benefits\ on\ offer|a\ jig\ ticket\ benefit\ on\ offer\ now|the\ jig\ ticket\ benefit\ on\ offer\ now|plus\ a\ jig\ ticket\ benefit\ program|also\ a\ jig\ ticket\ benefit\ program|jig\ ticket\ benefit\ program\ on\ offer|jig\ ticket\ benefits\ program\ on\ offer|jig\ ticket\ benefit\ perk\ on\ offer|jig\ ticket\ benefits\ perk\ on\ offer|jig\ ticket\ benefit\ etc|jig\ ticket\ benefits\ etc|jig\ ticket\ benefit\ etc\.|jig\ ticket\ benefits\ etc\.|jig\ ticket\ benefit\ provided!|jig\ ticket\ benefits\ provided!|jig\ ticket\ benefit\ as\ standard|jig\ ticket\ benefits\ as\ standard|jig\ ticket\ benefit\ included\ now|jig\ ticket\ benefits\ included\ now|jig\ ticket\ benefit\ included\ daily|jig\ ticket\ benefits\ included\ daily|jig\ ticket\ benefit\ included\ weekly|jig\ ticket\ benefits\ included\ weekly|jig\ ticket\ benefit\ included\ monthly|jig\ ticket\ benefits\ included\ monthly|jig\ ticket\ benefit\ included\ today|jig\ ticket\ benefits\ included\ today|jig\ ticket\ benefit\ provided\ now|jig\ ticket\ benefits\ provided\ now|jig\ ticket\ benefit\ provided\ daily|jig\ ticket\ benefits\ provided\ daily|jig\ ticket\ benefit\ provided\ today|jig\ ticket\ benefits\ provided\ today|a\ jig\ ticket\ benefit!|a\ jig\ ticket\ benefits!|the\ jig\ ticket\ benefit!|a\ jig\ ticket\ benefit\ included\ now|the\ jig\ ticket\ benefit\ included\ now|a\ jig\ ticket\ benefit\ etc|the\ jig\ ticket\ benefit\ etc|jig\-ticket\-benefit\ etc|jig\-ticket\-benefits\ etc|jig\-ticket\-benefit\ included\ now|jig\-ticket\-benefits\ included\ now|jig\ ticket\ benefit\ upon\ hire|jig\ ticket\ benefits\ upon\ hire|jig\ ticket\ benefit\ on\ hire|jig\ ticket\ benefits\ on\ hire|jig\ ticket\ benefit\ at\ hire|jig\ ticket\ benefits\ at\ hire|jig\ ticket\ benefit\ upon\ hiring|jig\ ticket\ benefits\ upon\ hiring|jig\ ticket\ benefit\ when\ hired|jig\ ticket\ benefits\ when\ hired|jig\ ticket\ benefit\ after\ hiring|jig\ ticket\ benefits\ after\ hiring|jig\ ticket\ benefit\ upon\ starting|jig\ ticket\ benefits\ upon\ starting|jig\ ticket\ benefit\ on\ starting|jig\ ticket\ benefits\ on\ starting|jig\ ticket\ benefit\ upon\ joining\ us|jig\ ticket\ benefits\ upon\ joining\ us|jig\ ticket\ benefit\ upon\ employment|jig\ ticket\ benefits\ upon\ employment|jig\ ticket\ benefit\ on\ employment|jig\ ticket\ benefits\ on\ employment|jig\ ticket\ benefit\ from\ hire|jig\ ticket\ benefits\ from\ hire|jig\ ticket\ benefit\ upon\ onboarding|jig\ ticket\ benefits\ upon\ onboarding|jig\ ticket\ benefit\ after\ onboarding|jig\ ticket\ benefits\ after\ onboarding|jig\ ticket\ benefit\ upon\ acceptance|jig\ ticket\ benefits\ upon\ acceptance|jig\ ticket\ benefit\ on\ acceptance|jig\ ticket\ benefits\ on\ acceptance|a\ jig\ ticket\ benefit\ upon\ hire|the\ jig\ ticket\ benefit\ upon\ hire|jig\-ticket\-benefit\ upon\ hire|jig\-ticket\-benefits\ upon\ hire|jig\ ticket\ benefit\ effective\ immediately|jig\ ticket\ benefits\ effective\ immediately|jig\ ticket\ benefit\ effective\ on\ hire|jig\ ticket\ benefits\ effective\ on\ hire|jig\ ticket\ benefit\ effective\ upon\ hire|jig\ ticket\ benefits\ effective\ upon\ hire|jig\ ticket\ benefit\ starting\ immediately|jig\ ticket\ benefits\ starting\ immediately|jig\ ticket\ benefit\ available\ immediately|jig\ ticket\ benefits\ available\ immediately|jig\ ticket\ benefit\ from\ the\ start|jig\ ticket\ benefits\ from\ the\ start|jig\ ticket\ benefit\ right\ away|jig\ ticket\ benefits\ right\ away|jig\ ticket\ benefit\ on\ day\ one|jig\ ticket\ benefits\ on\ day\ one|jig\ ticket\ benefit\ from\ your\ first\ day|jig\ ticket\ benefits\ from\ your\ first\ day|jig\ ticket\ benefit\ on\ your\ first\ day|jig\ ticket\ benefits\ on\ your\ first\ day|jig\ ticket\ benefit\ from\ your\ start\ date|jig\ ticket\ benefits\ from\ your\ start\ date|jig\ ticket\ benefit\ on\ your\ start\ date|jig\ ticket\ benefits\ on\ your\ start\ date|jig\ ticket\ benefit\ upon\ your\ start\ date|jig\ ticket\ benefits\ upon\ your\ start\ date|jig\ ticket\ benefit\ effective\ day\ one|jig\ ticket\ benefits\ effective\ day\ one|jig\ ticket\ benefit\ starting\ day\ 1|jig\ ticket\ benefits\ starting\ day\ 1|jig\ ticket\ benefit\ from\ the\ first\ day|jig\ ticket\ benefits\ from\ the\ first\ day|a\ jig\ ticket\ benefit\ effective\ immediately|the\ jig\ ticket\ benefit\ effective\ immediately|jig\-ticket\-benefit\ effective\ immediately|jig\-ticket\-benefits\ effective\ immediately|jig\ ticket\ benefit\ on\ request|jig\ ticket\ benefits\ on\ request|jig\ ticket\ benefit\ upon\ request|jig\ ticket\ benefits\ upon\ request|jig\ ticket\ benefit\ by\ request|jig\ ticket\ benefits\ by\ request|jig\ ticket\ benefit\ available\ on\ request|jig\ ticket\ benefits\ available\ on\ request|jig\ ticket\ benefit\ available\ upon\ request|jig\ ticket\ benefits\ available\ upon\ request|jig\ ticket\ benefit\ on\ demand|jig\ ticket\ benefits\ on\ demand|jig\ ticket\ benefit\ upon\ demand|jig\ ticket\ benefits\ upon\ demand|jig\ ticket\ benefit\ by\ demand|jig\ ticket\ benefits\ by\ demand|jig\ ticket\ benefit\ available\ on\ demand|jig\ ticket\ benefits\ available\ on\ demand|jig\ ticket\ benefit\ when\ requested|jig\ ticket\ benefits\ when\ requested|jig\ ticket\ benefit\ if\ requested|jig\ ticket\ benefits\ if\ requested|jig\ ticket\ benefit\ as\ requested|jig\ ticket\ benefits\ as\ requested|jig\ ticket\ benefit\ on\ application|jig\ ticket\ benefits\ on\ application|jig\ ticket\ benefit\ upon\ application|jig\ ticket\ benefits\ upon\ application|jig\ ticket\ benefit\ by\ application|jig\ ticket\ benefits\ by\ application|jig\ ticket\ benefit\ when\ you\ apply|jig\ ticket\ benefits\ when\ you\ apply|a\ jig\ ticket\ benefit\ on\ request|the\ jig\ ticket\ benefit\ on\ request|jig\-ticket\-benefit\ on\ request|jig\-ticket\-benefits\ on\ request|jig\ ticket\ benefit\ tax\-free|jig\ ticket\ benefits\ tax\-free|jig\ ticket\ benefit\ tax\ free|jig\ ticket\ benefits\ tax\ free|jig\ ticket\ benefit\ pre\-tax|jig\ ticket\ benefits\ pre\-tax|jig\ ticket\ benefit\ post\-tax|jig\ ticket\ benefits\ post\-tax|jig\ ticket\ benefit\ after\ tax|jig\ ticket\ benefits\ after\ tax|jig\ ticket\ benefit\ before\ tax|jig\ ticket\ benefits\ before\ tax|jig\ ticket\ benefit\ tax\ exempt|jig\ ticket\ benefits\ tax\ exempt|jig\ ticket\ benefit\ tax\-exempt|jig\ ticket\ benefits\ tax\-exempt|jig\ ticket\ benefit\ grossed\ up|jig\ ticket\ benefits\ grossed\ up|jig\ ticket\ benefit\ net\ of\ tax|jig\ ticket\ benefits\ net\ of\ tax|jig\ ticket\ benefit\ tax\ advantaged|jig\ ticket\ benefits\ tax\ advantaged|jig\ ticket\ benefit\ tax\-advantaged|jig\ ticket\ benefits\ tax\-advantaged|jig\ ticket\ benefit\ with\ tax\ relief|jig\ ticket\ benefits\ with\ tax\ relief|jig\ ticket\ benefit\ including\ tax\ relief|jig\ ticket\ benefits\ including\ tax\ relief|jig\ ticket\ benefit\ tax\ deductible|jig\ ticket\ benefits\ tax\ deductible|jig\ ticket\ benefit\ tax\-deductible|jig\ ticket\ benefits\ tax\-deductible|a\ jig\ ticket\ benefit\ tax\-free|the\ jig\ ticket\ benefit\ tax\-free|jig\-ticket\-benefit\ tax\-free|jig\-ticket\-benefits\ tax\-free|jig\ ticket\ benefit\ paid\ in\ cash|jig\ ticket\ benefits\ paid\ in\ cash|jig\ ticket\ benefit\ paid\ by\ card|jig\ ticket\ benefits\ paid\ by\ card|jig\ ticket\ benefit\ paid\ via\ payroll|jig\ ticket\ benefits\ paid\ via\ payroll|jig\ ticket\ benefit\ in\ cash|jig\ ticket\ benefits\ in\ cash|jig\ ticket\ benefit\ by\ cheque|jig\ ticket\ benefits\ by\ cheque|jig\ ticket\ benefit\ by\ check|jig\ ticket\ benefits\ by\ check|jig\ ticket\ benefit\ via\ bank\ transfer|jig\ ticket\ benefits\ via\ bank\ transfer|jig\ ticket\ benefit\ by\ bank\ transfer|jig\ ticket\ benefits\ by\ bank\ transfer|jig\ ticket\ benefit\ direct\ deposit|jig\ ticket\ benefits\ direct\ deposit|jig\ ticket\ benefit\ in\ advance|jig\ ticket\ benefits\ in\ advance|jig\ ticket\ benefit\ in\ arrears|jig\ ticket\ benefits\ in\ arrears|jig\ ticket\ benefit\ upfront|jig\ ticket\ benefits\ upfront|jig\ ticket\ benefit\ on\ payday|jig\ ticket\ benefits\ on\ payday|jig\ ticket\ benefit\ paid\ monthly|jig\ ticket\ benefits\ paid\ monthly|jig\ ticket\ benefit\ paid\ weekly|jig\ ticket\ benefits\ paid\ weekly|jig\ ticket\ benefit\ paid\ annually|jig\ ticket\ benefits\ paid\ annually|a\ jig\ ticket\ benefit\ paid\ in\ cash|the\ jig\ ticket\ benefit\ paid\ in\ cash|jig\-ticket\-benefit\ paid\ in\ cash|jig\-ticket\-benefits\ paid\ in\ cash|jig\ ticket\ benefit;\ awarded|jig\ ticket\ benefits;\ awarded|jig\ ticket\ benefit;\ entitled|jig\ ticket\ benefits;\ entitled|\$34\ jig\ ticket\ benefit|\$34\ jig\ ticket\ benefits|\$54\ jig\ ticket\ benefit|\$54\ jig\ ticket\ benefits|\$74\ jig\ ticket\ benefit|\$74\ jig\ ticket\ benefits|\$94\ jig\ ticket\ benefit|\$94\ jig\ ticket\ benefits|\$155\ jig\ ticket\ benefit|\$155\ jig\ ticket\ benefits|\$205\ jig\ ticket\ benefit|\$205\ jig\ ticket\ benefits|jig\ ticket\ benefit\ vouchers\ awarded|jig\ ticket\ benefit\ credits\ awarded|jig\ ticket\ benefit\ tickets\ awarded|jig\ ticket\ benefit\ passes\ awarded|jig\ ticket\ benefit\ allowances\ awarded|jig\ ticket\ benefit\ \(awarded\)|jig\ ticket\ benefits\ \(awarded\)|jig\ ticket\ benefit\ \(entitled\)|jig\ ticket\ benefits\ \(entitled\)|jig\ ticket\ benefit\ \$560|jig\ ticket\ benefits\ \$560|jig\ ticket\ benefit\ of\ up\ to\ \$560|jig\ ticket\ benefit\ worth\ \$560|jig\ ticket\ benefit\ every\ morning|jig\ ticket\ benefit\ every\ evening|jig\ ticket\ benefit\ worth\ 95\ dollars|jig\ ticket\ benefit\ worth\ 115\ dollars|jig\ ticket\ benefit\ on\ top\ of\ income|jig\ ticket\ benefit\ after\ thirteen\ months|jig\ ticket\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
