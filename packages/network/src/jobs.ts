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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:soca\ pass\ benefit|soca\ pass\ benefit\ program|soca\ pass\ provided\ benefit|soca\ pass\ allowance\ benefit|soca\ pass\ stipend\ benefit|soca\ pass\ coverage\ benefit|soca\ pass\ perk\ benefit\ program|soca\ pass\ access\ benefit\ program|soca\ pass\ benefit\ provided|employee\ soca\ pass\ benefit|soca\ pass\ benefit\ program\ provided|soca\ pass\ benefits|soca\ pass\ benefit\ included|soca\ pass\ benefit\ package|includes\ soca\ pass\ benefit|free\ soca\ pass\ benefit|soca\ pass\ benefit\-program|soca\-pass\ benefit\-program|soca\ pass\ benefit\ plan|soca\ pass\ benefit\ offered|soca\ pass\ benefits\ program|soca\ pass\-benefit|soca\-pass\ benefit|soca\-pass\-benefit|soca\ pass\-benefit\ program|soca\ pass\ benefits\ package|employee\ soca\ pass\ benefits|soca\ pass\ benefits\ included|soca\-pass\ benefits|soca\ pass\ benefits\ plan|soca\ pass\ benefits\ offered|includes\ soca\ pass\ benefits|free\ soca\ pass\ benefits|a\ soca\ pass\ benefit|the\ soca\ pass\ benefit|\(soca\ pass\ benefit\)|soca\ pass\ benefit\?|soca\ pass\ benefit:|soca\ pass\ benefits\ program\ provided|soca–pass\ benefit|a\ soca\ pass\ benefits|the\ soca\ pass\ benefits|free\ soca\ pass\ benefits\ program|includes\ soca\ pass\ benefit\ program|free\ soca\ pass\ benefit\ program|soca\ pass\ benefit\ available|soca\ pass\ benefits\ available|employee\ soca\ pass\ benefits\ program|our\ soca\ pass\ benefit|with\ soca\ pass\ benefit|soca\ pass–benefit|soca\ pass\ benefit\ for\ employees|soca\ pass\ benefits\ for\ employees|soca\ pass\ benefit\ for\ all\ employees|soca\ pass\ benefits\ for\ all\ employees|soca\ pass\ benefit\ for\ staff|soca\ pass\ benefits\ for\ staff|soca\ pass\ benefit\ for\ all\ staff|soca\ pass\ benefits\ for\ all\ staff|soca—pass\ benefit|soca\ pass—benefit|soca—pass\ benefits|soca\ pass—benefits|soca–pass\ benefits|soca\ pass–benefits|soca\ pass\-benefits|soca\-pass\-benefits|soca\ pass\-benefits\ program|soca\-pass\ benefits\ program|soca\-pass\ benefit\ program|soca\-pass\ benefit\ plan|soca\-pass\ benefits\ plan|soca\ pass\ benefit\ programs|soca\ pass\ benefits\ programs|soca\ pass\ benefits\-program|soca–pass\ benefit\ program|soca—pass\ benefit\ program|a\ soca\ pass\ benefit\ program|the\ soca\ pass\ benefit\ program|a\ soca\ pass\ benefits\ program|soca–pass–benefit|soca–pass–benefits|soca—pass—benefit|soca\ pass\ benefit\ for\ team|soca\ pass\ benefits\ for\ team|soca\ pass\ benefit\ for\ the\ team|soca\ pass\ benefits\ for\ the\ team|including\ soca\ pass\ benefit|including\ soca\ pass\ benefits|includes\ a\ soca\ pass\ benefit|includes\ the\ soca\ pass\ benefit|including\ a\ soca\ pass\ benefit|including\ the\ soca\ pass\ benefit|your\ soca\ pass\ benefit|soca\ pass\ benefit\ packages|soca\ pass\ benefit\ plans|soca\ pass\ benefits\ packages|soca\ pass\ benefits\ plans|soca\ pass\ benefit\ for\ everyone|soca\ pass\ benefits\ for\ everyone|soca\ pass\ benefit\ for\ members|soca\ pass\ benefit\ for\ workers|soca—pass—benefits|soca\ pass\ benefit\ for\ team\ members|soca\ pass\ benefits\ for\ team\ members|soca\ pass\ benefit\ for\ the\ team\ members|soca\ pass\ benefits\ for\ the\ team\ members|soca\ pass\ benefit\ for\ all\ team\ members|soca\ pass\ benefit\ for\ colleagues|soca\ pass\ benefits\ for\ colleagues|soca\ pass\ benefit\ for\ teammates|soca\ pass\ benefits\ for\ teammates|soca\ pass\ benefits\ for\ workers|soca\ pass\ benefit\ for\ all\ workers|soca\ pass\ benefit\ for\ personnel|soca\ pass\ benefits\ for\ personnel|soca\ pass\ benefits\ for\ all\ workers|soca\ pass\ benefits\ for\ all\ team\ members|soca\ pass\ benefit\ for\ all\ colleagues|soca\ pass\ benefits\ for\ all\ colleagues|soca\ pass\ benefit\ for\ all\ teammates|soca\ pass\ benefits\ for\ all\ teammates|soca\ pass\ benefit\ for\ all\ personnel|soca\ pass\ benefits\ for\ all\ personnel|soca\ pass\ benefits\ for\ all\ members|soca\ pass\ benefit\ for\ all\ members|soca\ pass\ benefit\ program\ for\ employees|soca\ pass\ benefits\ program\ for\ employees|soca\ pass\ benefit\ plan\ for\ staff|soca\ pass\ benefits\ plan\ for\ staff|soca\ pass\ benefit\ program\ for\ staff|soca\ pass\ benefit\ plan\ for\ employees|soca\ pass\ benefits\ program\ for\ staff|soca\ pass\ benefits\ plan\ for\ employees|soca\ pass\ benefit\ for\ our\ staff|soca\ pass\ benefits\ for\ our\ staff|soca\ pass\ benefit\ for\ our\ team|soca\ pass\ benefits\ for\ our\ team|soca\ pass\ benefit\ for\ our\ employees|employee\ soca\ pass\ benefit\ program|employee\ soca\ pass\ benefit\ plan|employees\ soca\ pass\ benefit\ program|staff\ soca\ pass\ benefit\ program|monthly\ soca\ pass\ benefit|monthly\ soca\ pass\ benefits|monthly\ soca\ pass\ benefit\ program|monthly\ soca\ pass\ benefits\ program|monthly\ soca\ pass\ benefit\ plan|monthly\ soca\ pass\ benefits\ plan|free\ soca\ pass\ benefit\ plan|free\ soca\ pass\ benefits\ plan|soca\ pass\ benefit\ plan\ provided|soca\ pass\ benefits\ plan\ provided|soca\ pass\ benefit\ package\ provided|our\ soca\ pass\ benefits|soca\-pass\ benefit\ for\ staff|soca\-pass\ benefits\ for\ staff|soca\-pass\ benefit\ for\ employees|soca\-pass\ benefit\ for\ team|soca\-pass\ benefit\ for\ all\ employees|soca\-pass\ benefit\ for\ all\ staff|soca\ pass\ benefit\ for\ contractors|soca\ pass\ benefits\ for\ contractors|soca\ pass\ benefit\ scheme|soca\ pass\ benefits\ scheme|a\ soca\-pass\-benefit|a\ soca\-pass\ benefit|a\ soca\ pass\-benefit|the\ soca\-pass\-benefit|the\ soca\-pass\ benefits|the\ soca\ pass\-benefits|the\ soca\-pass\-benefits|soca\-pass\ benefits\ programs|soca\-pass\-benefits\ programs|soca\ pass\-benefits\ programs|annual\ soca\ pass\ benefit|annual\ soca\ pass\ benefits|annual\ soca\ pass\ benefit\ program|annual\ soca\ pass\ benefit\ plan|soca\ pass\ benefit\ for\ interns|soca\ pass\ benefits\ for\ interns|soca\ pass\ benefit\ program\ for\ interns|generous\ soca\ pass\ benefit|generous\ soca\ pass\ benefits|soca\ pass\ benefit\ for\ you|soca\ pass\ benefits\ for\ you|with\ a\ soca\ pass\ benefit|with\ a\ soca\ pass\ benefits|soca\ pass\ benefit\ program\ for\ team|soca\ pass\ benefits\ program\ for\ team|soca\ pass\ benefit\ plan\ for\ team|soca\ pass\ benefits\ plan\ for\ team|soca\ pass\ benefit\ program\ for\ the\ team|soca\ pass\ benefit\ plan\ for\ the\ team|soca\ pass\ benefit\ program\ for\ our\ team|soca\ pass\ benefit\ plan\ for\ our\ team|soca\ pass\ benefit\ package\ for\ team|soca\ pass\ benefits\ package\ for\ team|soca\ pass\ benefit\ programs\ for\ team|soca\ pass\ benefit\ plans\ for\ team|soca\ pass\ benefit\ for\ new\ hires|soca\ pass\ benefits\ for\ new\ hires|soca\ pass\ benefit\ program\ for\ new\ hires|quarterly\ soca\ pass\ benefit|quarterly\ soca\ pass\ benefits|quarterly\ soca\ pass\ benefit\ program|quarterly\ soca\ pass\ benefit\ plan|soca\ passs\ benefit|soca\ passs\ benefits|soca\ pass\ benefit\ monthly|soca\ pass\ benefits\ monthly|wellness\ soca\ pass\ benefit|soca\ pass\ benefit\.\.\.|soca\ pass\ benefit\ program\ for\ all\ employees|soca\ pass\ benefit\ plan\ for\ all\ staff|soca\ pass\ benefit\ package\ for\ employees|soca\ pass\ benefit\ program\ for\ contractors|soca\ pass\ benefit\ scheme\ for\ employees|soca\ pass\ benefit\ available\ for\ employees|soca\ pass\ benefit\ included\ for\ staff|soca\ pass\ benefit\ stipend|soca\ pass\ benefit\ of\ \$100|soca\ pass\ benefits\ program\ for\ all\ employees|soca\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ soca\ pass\ benefit|free\ monthly\ soca\ pass\ benefits|monthly\ free\ soca\ pass\ benefit|free\ weekly\ soca\ pass\ benefit|free\ annual\ soca\ pass\ benefit|free\ quarterly\ soca\ pass\ benefit|weekly\ soca\ pass\ benefit|weekly\ soca\ pass\ benefits|daily\ soca\ pass\ benefit|daily\ soca\ pass\ benefits|generous\ soca\ pass\ benefit\ program|generous\ soca\ pass\ benefits\ program|generous\ soca\ pass\ benefit\ plan|generous\ soca\ pass\ benefit\ package|monthly\ soca\ pass\ benefit\ package|monthly\ soca\ pass\ benefits\ package|annual\ soca\ pass\ benefit\ package|quarterly\ soca\ pass\ benefit\ package|weekly\ soca\ pass\ benefit\ package|monthly\ soca\ pass\ stipend\ benefit|soca\ pass\ benefit\ entitlement|soca\ pass\ benefits\ entitlement|soca\ pass\ benefit\ offer|soca\ pass\ benefits\ offer|soca\ pass\ benefit\ perk|soca\ pass\ benefits\ perk|soca\ pass\ benefit\ available\ for\ staff|soca\ pass\ benefit\ \(included\)|soca\ pass\ benefits\ \(included\)|free\ soca\ pass\ benefit\ for\ staff|free\ soca\ pass\ benefits\ for\ staff|free\ soca\ pass\ benefit\ for\ employees|free\ soca\ pass\ benefits\ for\ employees|free\ soca\ pass\ benefit\ for\ team|free\ soca\ pass\ benefit\ for\ all\ staff|free\ soca\ pass\ benefit\ for\ our\ staff|free\ soca\ pass\ benefit\ for\ our\ team|our\ soca\ pass\ benefit\ program|our\ soca\ pass\ benefits\ program|our\ soca\ pass\ benefit\ plan|our\ soca\ pass\ benefits\ plan|our\ soca\ pass\ benefit\ package|our\ soca\ pass\ benefits\ package|your\ soca\ pass\ benefit\ program|your\ soca\ pass\ benefit\ plan|soca\ pass\ benefit\ for\ remote\ staff|soca\ pass\ benefits\ for\ remote\ staff|soca\ pass\ benefit\ for\ remote\ employees|soca\ pass\ benefits\ for\ remote\ employees|soca\ pass\ benefit\ for\ remote\ team|soca\ pass\ benefit\ for\ remote\ workers|soca\ pass\ benefit\ for\ remote\ team\ members|remote\ soca\ pass\ benefit|remote\ soca\ pass\ benefits|remote\ soca\ pass\ benefit\ program|soca\ pass\ benefit\ for\ hybrid\ staff|soca\ pass\ benefit\ for\ hybrid\ employees|hybrid\ soca\ pass\ benefit|soca\ pass\ benefit\ for\ on\-site\ staff|staff\ soca\ pass\ benefit|staff\ soca\ pass\ benefits|soca\ pass\ benefit\ schemes|soca\ pass\ benefits\ schemes|soca\ pass\ benefit\ of\ \$50|soca\ pass\ benefits\ of\ \$50|soca\ pass\ benefit\ of\ \$25|soca\ pass\ benefit\ of\ \$200|monthly\ free\ soca\ pass\ benefits|free\ monthly\ soca\ pass\ benefit\ program|with\ soca\ pass\ benefits|with\ the\ soca\ pass\ benefit|with\ the\ soca\ pass\ benefits|our\ soca\ pass\ benefit\ for\ staff|our\ soca\ pass\ benefits\ for\ staff|our\ soca\ pass\ benefit\ for\ employees|our\ soca\ pass\ benefit\ for\ team|your\ soca\ pass\ benefit\ for\ staff|soca\ pass\ benefits\ provided|soca\ pass\ benefit\ provided\ for\ staff|weekly\ soca\ pass\ benefit\ program|weekly\ soca\ pass\ benefits\ program|weekly\ soca\ pass\ benefit\ plan|daily\ soca\ pass\ benefit\ program|soca\ pass\ benefit\ for\ part\-timers|soca\ pass\ benefits\ for\ part\-timers|soca\ pass\ benefit\ for\ part\-time\ staff|soca\ pass\ benefit\ for\ full\-time\ staff|complimentary\ soca\ pass\ benefit|complimentary\ soca\ pass\ benefits|soca\ pass\ benefit\ for\ vendors|soca\ pass\ benefits\ for\ vendors|soca\ pass\ benefit\ onsite|soca\ pass\ benefits\ onsite|soca\ pass\ benefit\ on\-site|soca\ pass\ benefit\ for\ seasonal\ staff|soca\ pass\ benefits\ for\ seasonal\ staff|soca\ pass\ benefit\ for\ temporary\ staff|soca\ pass\ benefits\ for\ temporary\ staff|soca\ pass\ benefit\ for\ contract\ staff|soca\ pass\ benefits\ for\ contract\ staff|soca\ pass\ benefits\ for\ on\-site\ staff|soca\ pass\ benefits\ for\ on\-site\ employees|soca\ pass\ benefits\ for\ hybrid\ staff|soca\ pass\ benefits\ for\ hybrid\ employees|soca\ pass\ benefit\ for\ hybrid\ team|soca\ pass\ benefits\ for\ hybrid\ team|soca\ pass\ benefits\ for\ remote\ workers|soca\ pass\ benefit\ for\ on\-site\ team|soca\ pass\ benefits\ for\ on\-site\ team|soca\ pass\ benefit\ for\ on\-site\ workers|soca\ pass\ benefits\ for\ on\-site\ workers|soca\ pass\ benefit\ included\ for\ everyone|soca\ pass\ benefits\ included\ for\ everyone|soca\ pass\ benefit\ \(free\)|soca\ pass\ benefits\ \(free\)|soca\ pass\ benefit\ for\ seasonal\ employees|soca\ pass\ benefit\ for\ temporary\ employees|seasonal\ soca\ pass\ benefit|temporary\ soca\ pass\ benefit|soca\ pass\ benefit\ for\ seasonal\ workers|soca\ pass\ benefits\ for\ seasonal\ workers|soca\ pass\ benefit\ for\ contract\ workers|soca\ pass\ benefits\ for\ contract\ workers|soca\ pass\ benefit\ for\ hybrid\ workers|soca\ pass\ benefits\ for\ hybrid\ workers|soca\ pass\ benefit\ options|soca\ pass\ benefits\ options|soca\ pass\ benefit\ option|soca\ pass\ benefit\ for\ volunteers|soca\ pass\ benefits\ for\ volunteers|soca\ pass\ benefits\?|soca\ pass\ benefits:|soca\ pass\ benefits\.|soca\ pass\ benefits!|soca\ pass\ benefits\)|soca\ pass\ benefit\ included\ for\ all|employees\ soca\ pass\ benefit|employees\ soca\ pass\ benefits|a\ soca\ pass\ benefit\ for\ employees|a\ soca\ pass\ benefit\ for\ staff|the\ soca\ pass\ benefit\ for\ employees|the\ soca\ pass\ benefit\ for\ staff|soca\ pass\ benefit\ for\ the\ whole\ team|soca\ pass\ benefits\ for\ the\ whole\ team|soca\ pass\ benefit\ for\ everybody|soca\ pass\ benefits\ for\ everybody|paid\ soca\ pass\ benefit|paid\ soca\ pass\ benefits|soca\ pass\ benefit\ reimbursement|soca\ pass\ benefits\ reimbursement|soca\ pass\ benefit\ for\ new\ staff|soca\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ soca\ pass\ benefit|includes\ generous\ soca\ pass\ benefit|soca\ pass\ benefit\ for\ new\ employees|soca\ pass\ benefits\ for\ new\ employees|soca\ pass\ benefit\ for\ all|soca\ pass\ benefits\ for\ all|soca\ pass\ benefit\ for\ the\ staff|soca\ pass\ benefits\ for\ the\ staff|soca\ pass\ benefit\ for\ the\ employees|soca\ pass\ benefits\ for\ the\ employees|soca\ pass\ benefit\ for\ people|soca\ pass\ benefits\ for\ people|soca\ pass\ benefit\ for\ the\ office|soca\ pass\ benefits\ for\ the\ office|offers\ soca\ pass\ benefit|offers\ soca\ pass\ benefits|soca\ pass\ benefit\ at\ no\ cost|soca\ pass\ benefits\ at\ no\ cost|soca\ pass\ benefit\ annually|soca\ pass\ benefits\ annually|soca\ pass\ benefit\ yearly|soca\ pass\ benefits\ yearly|soca\ pass\ benefit\ for\ staff\ members|soca\ pass\ benefits\ for\ staff\ members|soca\ pass\ benefit\ of\ \$75|soca\ pass\ benefit\ of\ \$150|soca\ pass\ benefit\ of\ \$1000|yearly\ soca\ pass\ benefit|yearly\ soca\ pass\ benefits|we\ offer\ a\ soca\ pass\ benefit|we\ offer\ soca\ pass\ benefit|soca\ pass\ benefit\ applies|soca\ pass\ benefits\ apply|soca\ pass\ benefit\ eligibility|soca\ pass\ benefits\ eligibility|soca\ pass\ benefit\ for\ freelancers|soca\ pass\ benefits\ for\ freelancers|soca\ pass\ benefit\ for\ gig\ workers|soca\ pass\ benefit\ for\ shift\ workers|soca\ pass\ benefit\ for\ night\ staff|soca\ pass\ benefit\ for\ weekend\ staff|soca\ pass\ benefit\ for\ hourly\ staff|soca\ pass\ benefit\ for\ managers|soca\ pass\ benefit\ for\ directors|soca\ pass\ benefit\ for\ drivers|soca\ pass\ benefit\ for\ nurses|soca\ pass\ benefit\ for\ trainees|soca\ pass\ benefit\ for\ part\-time\ workers|soca\ pass\ benefits\ for\ part\-time\ workers|soca\ pass\ benefit\ for\ full\-time\ workers|soca\ pass\ benefits\ for\ full\-time\ workers|soca\ pass\ benefit\ for\ our\ contractors|soca\ pass\ benefits\ for\ our\ contractors|soca\ pass\ benefit\ of\ \$250|soca\ pass\ benefit\ of\ \$300|soca\ pass\ benefit\ worth\ \$100|soca\ pass\ benefit\ worth\ \$500|soca\ pass\ benefit\ up\ to\ \$100|soca\ pass\ benefits\ up\ to\ \$100|soca\ pass\ benefit\ \(monthly\)|soca\ pass\ benefits\ \(monthly\)|soca\ pass\ benefit\ \(remote\)|soca\ pass\ benefit\ \(for\ employees\)|soca\ pass\ benefit\ subsidy|soca\ pass\ benefit\ discount|soca\ pass\ benefit\ voucher|subsidized\ soca\ pass\ benefit|subsidized\ soca\ pass\ benefits|company\ soca\ pass\ benefit|company\ soca\ pass\ benefits|soca\ pass\ benefit\ –\ program|soca\ pass\ benefit\ –\ included|soca\ pass\ benefit!!|soca\ pass\ benefits!!|soca\ pass\ benefit!\?|soca\ pass\ benefit\ for\ students|soca\ pass\ benefits\ for\ students|soca\ pass\ benefit\ for\ learners|soca\ pass\ benefits\ for\ learners|soca\ pass\ benefit\ for\ pupils|soca\ pass\ benefit\ for\ teachers|soca\ pass\ benefit\ for\ parents|soca\ pass\ benefit\ for\ graduates|soca\ pass\ benefit\ for\ alumni|soca\ pass\ benefit\ for\ a\ student|student\ soca\ pass\ benefit|student\ soca\ pass\ benefits|soca\ pass\ benefit\ credit|soca\ pass\ benefits\ credit|soca\ pass\ benefit\ credits|soca\ pass\ benefit\ worth\ \$250|soca\ pass\ benefits\ worth\ \$250|soca\ pass\ benefit\ worth\ \$50|soca\ pass\ benefit\ worth\ \$200|soca\ pass\ benefit\ worth\ \$75|soca\ pass\ benefit\ worth\ \$150|soca\ pass\ benefit\ of\ \$500|soca\ pass\ benefits\ of\ \$500|soca\ pass\ benefit\ up\ to\ \$250|soca\ pass\ benefits\ up\ to\ \$250|soca\ pass\ benefit\ allowance|soca\ pass\ benefits\ allowance|soca\ pass\ benefit\ cashback|soca\ pass\ benefit\ rebate|soca\ pass\ benefit\ refund|soca\ pass\ benefit\-programs|soca\ pass\ benefits\-programs|soca\ pass\ benefit\-plans|soca\ pass\ benefit\-packages|soca\ pass\ benefit–program|soca\ pass\ benefit–programs|soca\ pass\ benefit–plan|soca\ pass\ benefit–plans|soca\ pass\ benefit–package|soca\ pass\ benefit–packages|soca\ pass\ benefits–program|soca\ pass\ benefits–programs|soca\ pass\ benefit—program|soca\ pass\ benefit—programs|soca\ pass\ benefit—plan|soca\ pass\ benefit—package|soca\ pass\ benefit\ \(staff\)|soca\ pass\ benefits\ \(staff\)|soca\ pass\ benefit\ \(employees\)|soca\ pass\ benefit\ \(team\)|soca\ pass\ benefit\ \(all\ staff\)|soca\ pass\ benefit\ \(everyone\)|soca\ pass\ benefit\ \(for\ staff\)|no\ soca\ pass\ benefit|no\ soca\ pass\ benefits|soca\ pass\ benefit\ policy|soca\ pass\ benefits\ policy|soca\ pass\ benefit\ policies|soca\ pass\ benefits–plan|soca\ pass\ benefits–plans|soca\ pass\ benefits–package|soca\ pass\ benefits–packages|soca\ pass\ benefits—program|soca\ pass\ benefits—programs|soca\ pass\ benefits—plan|soca\ pass\ benefits—plans|soca\ pass\ benefits—package|soca\ pass\ benefits—packages|soca\ pass\ benefit—plans|soca\ pass\ benefit—packages|soca\ pass\ benefit\-perk|soca\ pass\ benefit\-perks|soca\ pass\ benefits\-perk|soca\ pass\ benefit\-scheme|soca\ pass\ benefit\-schemes|soca\ pass\ benefit\-option|soca\ pass\ benefit\-options|soca\ pass\ benefit\-policy|soca\ pass\ benefit\-policies|soca\ pass\ benefit\-entitlement|soca\ pass\ benefit\-reimbursement|soca\ pass\ benefit\-stipend|soca\ pass\ benefit\-allowance|a\ soca\ pass\ benefit\ plan|a\ soca\ pass\ benefit\ plans|a\ soca\ pass\ benefit\ package|a\ soca\ pass\ benefit\ packages|a\ soca\ pass\ benefits\ plan|a\ soca\ pass\ benefits\ package|a\ soca\ pass\ benefit\ perk|a\ soca\ pass\ benefit\ scheme|a\ soca\ pass\ benefit\ policy|the\ soca\ pass\ benefit\ plan|the\ soca\ pass\ benefit\ package|the\ soca\ pass\ benefits\ plan|the\ soca\ pass\ benefits\ package|the\ soca\ pass\ benefit\ perk|the\ soca\ pass\ benefit\ scheme|soca\ pass\ benefit\ today|soca\ pass\ benefits\ today|soca\ pass\ benefit\ now|soca\ pass\ benefits\ now|soca\ pass\ benefit\ plan\ today|soca\ pass\ benefit\ program\ today|soca\ pass\ benefit\ of\ \$400|soca\ pass\ benefits\ of\ \$400|soca\ pass\ benefit\ worth\ \$400|soca\ pass\ benefits\ worth\ \$400|soca\ pass\ benefit\ up\ to\ \$400|soca\ pass\ benefits\ up\ to\ \$400|soca\ pass\ benefit\ of\ \$600|soca\ pass\ benefits\ of\ \$600|soca\ pass\ benefit\ worth\ \$600|soca\ pass\ benefits\ worth\ \$600|soca\ pass\ benefit\ up\ to\ \$600|soca\ pass\ benefits\ up\ to\ \$600|soca\ pass\ benefit\ of\ \$800|soca\ pass\ benefits\ of\ \$800|soca\ pass\ benefit\ worth\ \$800|soca\ pass\ benefits\ worth\ \$800|soca\ pass\ benefit\ up\ to\ \$800|soca\ pass\ benefits\ up\ to\ \$800|soca\ pass\ benefit\ for\ dads|soca\ pass\ benefits\ for\ dads|soca\ pass\ benefit\ for\ fathers|soca\ pass\ benefits\ for\ fathers|soca\ pass\ benefits\ for\ parents|soca\ pass\ benefit\ for\ crew|soca\ pass\ benefits\ for\ crew|soca\ pass\ benefit\ for\ aides|soca\ pass\ benefits\ for\ aides|soca\ pass\ benefit\ for\ temps|soca\ pass\ benefits\ for\ temps|soca\ pass\ benefit\ for\ helpers|soca\ pass\ benefits\ for\ helpers|soca\ pass\ benefit\ for\ apprentices|soca\ pass\ benefits\ for\ apprentices|soca\ pass\ benefit\ for\ applicants|soca\ pass\ benefits\ for\ applicants|soca\ pass\ benefit\ for\ candidates|soca\ pass\ benefits\ for\ candidates|soca\ pass\ benefit\ for\ executives|soca\ pass\ benefits\ for\ executives|soca\ pass\ benefit\ bonus|soca\ pass\ benefits\ bonus|soca\ pass\ benefit\ grant|soca\ pass\ benefits\ grant|soca\ pass\ benefit\ points|soca\ pass\ benefits\ points|soca\ pass\ benefit\ reward|soca\ pass\ benefits\ reward|soca\ pass\ benefit\ coverage|soca\ pass\ benefits\ coverage|soca\ pass\ benefit\ fund|soca\ pass\ benefits\ fund|soca\ pass\ benefit\ support|soca\ pass\ benefits\ support|additional\ soca\ pass\ benefit|additional\ soca\ pass\ benefits|extra\ soca\ pass\ benefit|extra\ soca\ pass\ benefits|soca\ pass\ benefit\ \$400|soca\ pass\ benefits\ \$400|soca\ pass\ benefit\ \$600|soca\ pass\ benefits\ \$600|soca\ pass\ benefit\ \$800|soca\ pass\ benefits\ \$800|soca\ pass\ benefit\ \$900|soca\ pass\ benefits\ \$900|soca\ pass\ benefit\ of\ \$900|soca\ pass\ benefits\ of\ \$900|soca\ pass\ benefit\ worth\ \$900|soca\ pass\ benefits\ worth\ \$900|soca\ pass\ benefit\ up\ to\ \$900|soca\ pass\ benefits\ up\ to\ \$900|soca\ pass\ benefit\ for\ moms|soca\ pass\ benefits\ for\ moms|soca\ pass\ benefit\ for\ mothers|soca\ pass\ benefits\ for\ mothers|soca\ pass\ benefit\ for\ kids|soca\ pass\ benefits\ for\ kids|soca\ pass\ benefit\ for\ children|soca\ pass\ benefits\ for\ children|soca\ pass\ benefit\ for\ seniors|soca\ pass\ benefits\ for\ seniors|soca\ pass\ benefit\ for\ retirees|soca\ pass\ benefits\ for\ retirees|soca\ pass\ benefit\ for\ veterans|soca\ pass\ benefits\ for\ veterans|soca\ pass\ benefit\ for\ spouses|soca\ pass\ benefits\ for\ spouses|soca\ pass\ benefit\ for\ partners|soca\ pass\ benefits\ for\ partners|soca\ pass\ benefit\ for\ families|soca\ pass\ benefits\ for\ families|soca\ pass\ benefit\ for\ dependents|soca\ pass\ benefits\ for\ dependents|soca\ pass\ benefit\ card|soca\ pass\ benefits\ card|soca\ pass\ benefit\ pass|soca\ pass\ benefits\ pass|soca\ pass\ benefit\ access|soca\ pass\ benefits\ access|soca\ pass\ benefit\ entry|soca\ pass\ benefits\ entry|soca\ pass\ benefit\ \$1000|soca\ pass\ benefits\ \$1000|soca\ pass\ benefit\ worth\ \$1000|soca\ pass\ benefits\ worth\ \$1000|soca\ pass\ benefit\ up\ to\ \$1000|soca\ pass\ benefits\ up\ to\ \$1000|soca\ pass\ benefit\ \$125|soca\ pass\ benefits\ \$125|soca\ pass\ benefit\ \$175|soca\ pass\ benefits\ \$175|soca\ pass\ benefit\ for\ grandparents|soca\ pass\ benefits\ for\ grandparents|soca\ pass\ benefit\ for\ toddlers|soca\ pass\ benefits\ for\ toddlers|soca\ pass\ benefit\ for\ infants|soca\ pass\ benefits\ for\ infants|soca\ pass\ benefit\ for\ babies|soca\ pass\ benefits\ for\ babies|soca\ pass\ benefit\ for\ teens|soca\ pass\ benefits\ for\ teens|soca\ pass\ benefit\ for\ teenagers|soca\ pass\ benefits\ for\ teenagers|soca\ pass\ benefit\ for\ adults|soca\ pass\ benefits\ for\ adults|soca\ pass\ benefit\ for\ women|soca\ pass\ benefits\ for\ women|soca\ pass\ benefit\ for\ men|soca\ pass\ benefits\ for\ men|soca\ pass\ benefit\ for\ girls|soca\ pass\ benefits\ for\ girls|soca\ pass\ benefit\ for\ boys|soca\ pass\ benefits\ for\ boys|soca\ pass\ benefit\ ticket|soca\ pass\ benefits\ ticket|soca\ pass\ benefits\ voucher|soca\ pass\ benefit\ membership|soca\ pass\ benefits\ membership|soca\ pass\ benefit\ subscription|soca\ pass\ benefits\ subscription|soca\ pass\ benefit\ \$1500|soca\ pass\ benefits\ \$1500|soca\ pass\ benefit\ worth\ \$1500|soca\ pass\ benefits\ worth\ \$1500|soca\ pass\ benefit\ up\ to\ \$1500|soca\ pass\ benefits\ up\ to\ \$1500|soca\ pass\ benefit\ \$225|soca\ pass\ benefits\ \$225|soca\ pass\ benefit\ \$275|soca\ pass\ benefits\ \$275|soca\ pass\ benefit\ is\ included|soca\ pass\ benefits\ are\ included|soca\ pass\ benefit\ is\ provided|soca\ pass\ benefits\ are\ provided|soca\ pass\ benefit\ \-\ included|soca\ pass\ benefits\ \-\ included|soca\ pass\ benefit\ \-\ provided|soca\ pass\ benefits\ \-\ provided|a\ monthly\ soca\ pass\ benefit|a\ monthly\ soca\ pass\ benefits|the\ monthly\ soca\ pass\ benefit|soca\ pass\ benefit\ per\ month|soca\ pass\ benefits\ per\ month|soca\ pass\ benefit\ per\ year|soca\ pass\ benefits\ per\ year|soca\ pass\ benefit\ \(worth\ \$100\)|soca\ pass\ benefits\ \(worth\ \$100\)|soca\ pass\ benefit\ \&\ more|soca\ pass\ benefits\ \&\ more|soca\ pass\ benefit\ from\ day\ one|soca\ pass\ benefits\ from\ day\ one|soca\ pass\ benefit\ for\ every\ employee|soca\ pass\ benefits\ for\ every\ employee|soca\ pass\ benefit\ for\ each\ employee|soca\ pass\ benefits\ for\ each\ employee|soca\ pass\ benefit\ for\ every\ worker|soca\ pass\ benefits\ for\ every\ worker|soca\ pass\ benefit\ for\ each\ worker|soca\ pass\ benefits\ for\ each\ worker|soca\ pass\ benefit\ for\ employee|soca\ pass\ benefits\ for\ employee|soca\ pass\ benefit\ for\ worker|soca\ pass\ benefits\ for\ worker|soca\ pass\ benefit\ for\ all\ the\ staff|soca\ pass\ benefits\ for\ all\ the\ staff|soca\ pass\ benefit\ for\ all\ the\ employees|soca\ pass\ benefits\ for\ all\ the\ employees|soca\ pass\ benefit\ perks|soca\ pass\ benefits\ perks|soca\ pass\ benefit\ weekly|soca\ pass\ benefits\ weekly|soca\ pass\ benefit\ \$700|soca\ pass\ benefits\ \$700|soca\ pass\ benefit\ \$500|soca\ pass\ benefits\ \$500|soca\ pass\ benefit\ worth\ \$950|soca\ pass\ benefits\ worth\ \$950|soca\ pass\ benefit\ worth\ \$700|soca\ pass\ benefits\ worth\ \$700|soca\ pass\ benefit\ up\ to\ \$700|soca\ pass\ benefits\ up\ to\ \$700|soca\ pass\ benefit\ for\ sons|soca\ pass\ benefits\ for\ sons|soca\ pass\ benefit\ for\ daughters|soca\ pass\ benefits\ for\ daughters|soca\ pass\ benefit\ for\ siblings|soca\ pass\ benefits\ for\ siblings|soca\ pass\ benefit\ for\ brothers|soca\ pass\ benefits\ for\ brothers|soca\ pass\ benefit\ for\ sisters|soca\ pass\ benefits\ for\ sisters|soca\ pass\ benefit\ for\ husbands|soca\ pass\ benefits\ for\ husbands|soca\ pass\ benefit\ for\ wives|soca\ pass\ benefits\ for\ wives|soca\ pass\ benefit\ for\ grandchildren|soca\ pass\ benefits\ for\ grandchildren|soca\ pass\ benefit\ for\ nieces|soca\ pass\ benefits\ for\ nieces|soca\ pass\ benefit\ for\ nephews|soca\ pass\ benefits\ for\ nephews|soca\ pass\ benefit\ for\ uncles|soca\ pass\ benefits\ for\ uncles|soca\ pass\ benefit\ for\ aunts|soca\ pass\ benefits\ for\ aunts|soca\ pass\ benefit\ for\ cousins|soca\ pass\ benefits\ for\ cousins|soca\ pass\ benefit\ wallet|soca\ pass\ benefits\ wallet|soca\ pass\ benefit\ gift|soca\ pass\ benefits\ gift|soca\ pass\ benefit\ coupon|soca\ pass\ benefits\ coupon|soca\ pass\ benefit\ deal|soca\ pass\ benefits\ deal|soca\ pass\ benefit\ credit\ card|soca\ pass\ benefits\ credit\ card|soca\ pass\ benefit\ gift\ card|soca\ pass\ benefits\ gift\ card|soca\ pass\ benefit\ \$2000|soca\ pass\ benefits\ \$2000|soca\ pass\ benefit\ worth\ \$2000|soca\ pass\ benefits\ worth\ \$2000|soca\ pass\ benefit\ up\ to\ \$2000|soca\ pass\ benefits\ up\ to\ \$2000|soca\ pass\ benefit\ \$325|soca\ pass\ benefits\ \$325|soca\ pass\ benefit\ \$375|soca\ pass\ benefits\ \$375|soca\ pass\ benefit…|soca\ pass\ benefits…|soca\ pass\ benefit\ …|soca\ pass\ benefits\ …|soca\ pass\ benefit\-|soca\ pass\ benefits\-|soca\ pass\ benefit\ \-|soca\ pass\ benefits\ \-|soca\ pass\ benefit–|soca\ pass\ benefits–|soca\ pass\ benefit—|soca\ pass\ benefits—|soca\ pass\ benefit\ wallet\ for\ employees|soca\ pass\ benefits\ wallet\ for\ employees|soca\ pass\ benefit\ wallet\ for\ staff|soca\ pass\ benefits\ wallet\ for\ staff|soca\ pass\ benefit\ for\ in\-laws|soca\ pass\ benefits\ for\ in\-laws|soca\ pass\ benefit\ for\ stepchildren|soca\ pass\ benefits\ for\ stepchildren|soca\ pass\ benefit\ for\ stepkids|soca\ pass\ benefits\ for\ stepkids|soca\ pass\ benefit\ for\ foster\ children|soca\ pass\ benefits\ for\ foster\ children|soca\ pass\ benefit\ for\ adopted\ children|soca\ pass\ benefits\ for\ adopted\ children|soca\ pass\ benefit\ for\ godchildren|soca\ pass\ benefits\ for\ godchildren|soca\ pass\ benefit\ for\ grandsons|soca\ pass\ benefits\ for\ grandsons|soca\ pass\ benefit\ for\ granddaughters|soca\ pass\ benefits\ for\ granddaughters|soca\ pass\ benefit\ for\ great\-grandchildren|soca\ pass\ benefits\ for\ great\-grandchildren|soca\ pass\ benefit\ for\ parents\-in\-law|soca\ pass\ benefits\ for\ parents\-in\-law|soca\ pass\ benefit\ for\ mothers\-in\-law|soca\ pass\ benefits\ for\ mothers\-in\-law|soca\ pass\ benefit\ for\ fathers\-in\-law|soca\ pass\ benefits\ for\ fathers\-in\-law|soca\ pass\ benefit\ for\ sisters\-in\-law|soca\ pass\ benefits\ for\ sisters\-in\-law|soca\ pass\ benefit\ for\ brothers\-in\-law|soca\ pass\ benefits\ for\ brothers\-in\-law|soca\ pass\ benefit\ check|soca\ pass\ benefits\ check|soca\ pass\ benefit\ payout|soca\ pass\ benefits\ payout|soca\ pass\ benefit\ app|soca\ pass\ benefits\ app|soca\ pass\ benefit\ portal|soca\ pass\ benefits\ portal|soca\ pass\ benefit\ account|soca\ pass\ benefits\ account|soca\ pass\ benefit\ balance|soca\ pass\ benefits\ balance|soca\ pass\ benefit\ \$2500|soca\ pass\ benefits\ \$2500|soca\ pass\ benefit\ worth\ \$2500|soca\ pass\ benefits\ worth\ \$2500|soca\ pass\ benefit\ up\ to\ \$2500|soca\ pass\ benefits\ up\ to\ \$2500|soca\ pass\ benefit\ \$100|soca\ pass\ benefits\ \$100|soca\ pass\ benefit\ \$425|soca\ pass\ benefits\ \$425|soca\ pass\ benefit\ \$475|soca\ pass\ benefits\ \$475|soca\ pass\ benefit\ each\ month|soca\ pass\ benefits\ each\ month|soca\ pass\ benefit\ every\ month|soca\ pass\ benefits\ every\ month|soca\ pass\ benefit\ each\ year|soca\ pass\ benefits\ each\ year|soca\ pass\ benefit\ every\ year|soca\ pass\ benefits\ every\ year|soca\ pass\ benefit\ each\ week|soca\ pass\ benefits\ each\ week|soca\ pass\ benefit\ every\ week|soca\ pass\ benefits\ every\ week|soca\ pass\ benefit\ each\ day|soca\ pass\ benefits\ each\ day|soca\ pass\ benefit\ every\ day|soca\ pass\ benefits\ every\ day|soca\ pass\ benefit\ per\ week|soca\ pass\ benefits\ per\ week|soca\ pass\ benefit\ per\ day|soca\ pass\ benefits\ per\ day|soca\ pass\ benefit;|soca\ pass\ benefits;|soca\ pass\ benefit,|soca\ pass\ benefits,|soca\ pass\ benefit\ check\ for\ employees|soca\ pass\ benefits\ check\ for\ employees|soca\ pass\ benefit\ account\ for\ staff|soca\ pass\ benefits\ account\ for\ staff|free\ soca\ pass\ benefits\ for\ all\ staff|free\ soca\ pass\ benefit\ for\ all\ employees|free\ soca\ pass\ benefits\ for\ all\ employees|free\ soca\ pass\ benefits\ for\ team|free\ soca\ pass\ benefit\ for\ volunteers|free\ soca\ pass\ benefits\ for\ volunteers|free\ soca\ pass\ benefit\ for\ workers|free\ soca\ pass\ benefits\ for\ workers|free\ soca\ pass\ benefit\ for\ everyone|free\ soca\ pass\ benefits\ for\ everyone|free\ soca\ pass\ benefit\ for\ team\ members|free\ soca\ pass\ benefits\ for\ team\ members|free\ soca\ pass\ benefit\ for\ colleagues|free\ soca\ pass\ benefits\ for\ colleagues|includes\ soca\ pass\ benefit\ for\ staff|includes\ soca\ pass\ benefits\ for\ staff|includes\ soca\ pass\ benefit\ for\ employees|includes\ soca\ pass\ benefits\ for\ employees|includes\ soca\ pass\ benefit\ for\ all\ staff|includes\ soca\ pass\ benefits\ for\ all\ staff|includes\ soca\ pass\ benefit\ for\ all\ employees|includes\ soca\ pass\ benefits\ for\ all\ employees|includes\ soca\ pass\ benefit\ for\ team|includes\ soca\ pass\ benefits\ for\ team|includes\ soca\ pass\ benefit\ for\ volunteers|includes\ soca\ pass\ benefits\ for\ volunteers|includes\ soca\ pass\ benefit\ for\ workers|includes\ soca\ pass\ benefits\ for\ workers|includes\ soca\ pass\ benefit\ for\ everyone|includes\ soca\ pass\ benefits\ for\ everyone|includes\ soca\ pass\ benefit\ for\ team\ members|includes\ soca\ pass\ benefits\ for\ team\ members|includes\ soca\ pass\ benefit\ for\ colleagues|includes\ soca\ pass\ benefits\ for\ colleagues|with\ soca\ pass\ benefit\ for\ staff|with\ soca\ pass\ benefits\ for\ staff|with\ soca\ pass\ benefit\ for\ employees|with\ soca\ pass\ benefits\ for\ employees|with\ soca\ pass\ benefit\ for\ all\ staff|with\ soca\ pass\ benefits\ for\ all\ staff|with\ soca\ pass\ benefit\ for\ all\ employees|with\ soca\ pass\ benefits\ for\ all\ employees|with\ soca\ pass\ benefit\ for\ team|with\ soca\ pass\ benefits\ for\ team|with\ soca\ pass\ benefit\ for\ volunteers|with\ soca\ pass\ benefits\ for\ volunteers|with\ soca\ pass\ benefit\ for\ workers|with\ soca\ pass\ benefits\ for\ workers|with\ soca\ pass\ benefit\ for\ everyone|with\ soca\ pass\ benefits\ for\ everyone|with\ soca\ pass\ benefit\ for\ team\ members|with\ soca\ pass\ benefits\ for\ team\ members|with\ soca\ pass\ benefit\ for\ colleagues|with\ soca\ pass\ benefits\ for\ colleagues|our\ soca\ pass\ benefits\ for\ employees|our\ soca\ pass\ benefit\ for\ all\ staff|our\ soca\ pass\ benefits\ for\ all\ staff|our\ soca\ pass\ benefit\ for\ all\ employees|our\ soca\ pass\ benefits\ for\ all\ employees|our\ soca\ pass\ benefits\ for\ team|our\ soca\ pass\ benefit\ for\ volunteers|our\ soca\ pass\ benefits\ for\ volunteers|our\ soca\ pass\ benefit\ for\ workers|our\ soca\ pass\ benefits\ for\ workers|our\ soca\ pass\ benefit\ for\ everyone|our\ soca\ pass\ benefits\ for\ everyone|our\ soca\ pass\ benefit\ for\ team\ members|our\ soca\ pass\ benefits\ for\ team\ members|our\ soca\ pass\ benefit\ for\ colleagues|our\ soca\ pass\ benefits\ for\ colleagues|your\ soca\ pass\ benefits\ for\ staff|your\ soca\ pass\ benefit\ for\ employees|your\ soca\ pass\ benefits\ for\ employees|your\ soca\ pass\ benefit\ for\ all\ staff|your\ soca\ pass\ benefits\ for\ all\ staff|your\ soca\ pass\ benefit\ for\ all\ employees|your\ soca\ pass\ benefits\ for\ all\ employees|your\ soca\ pass\ benefit\ for\ team|your\ soca\ pass\ benefits\ for\ team|your\ soca\ pass\ benefit\ for\ volunteers|your\ soca\ pass\ benefits\ for\ volunteers|your\ soca\ pass\ benefit\ for\ workers|your\ soca\ pass\ benefits\ for\ workers|your\ soca\ pass\ benefit\ for\ everyone|your\ soca\ pass\ benefits\ for\ everyone|your\ soca\ pass\ benefit\ for\ team\ members|your\ soca\ pass\ benefits\ for\ team\ members|your\ soca\ pass\ benefit\ for\ colleagues|your\ soca\ pass\ benefits\ for\ colleagues|soca\ pass\ benefit\ for\ widows|soca\ pass\ benefits\ for\ widows|soca\ pass\ benefit\ for\ widowers|soca\ pass\ benefits\ for\ widowers|soca\ pass\ benefit\ for\ orphans|soca\ pass\ benefits\ for\ orphans|soca\ pass\ benefit\ for\ foster\ parents|soca\ pass\ benefits\ for\ foster\ parents|soca\ pass\ benefit\ for\ single\ parents|soca\ pass\ benefits\ for\ single\ parents|soca\ pass\ benefit\ for\ new\ parents|soca\ pass\ benefits\ for\ new\ parents|soca\ pass\ benefit\ for\ expecting\ mothers|soca\ pass\ benefits\ for\ expecting\ mothers|soca\ pass\ benefit\ for\ pregnant\ women|soca\ pass\ benefits\ for\ pregnant\ women|soca\ pass\ benefit\ helpline|soca\ pass\ benefits\ helpline|soca\ pass\ benefit\ hotline|soca\ pass\ benefits\ hotline|soca\ pass\ benefit\ center|soca\ pass\ benefits\ center|soca\ pass\ benefit\ centre|soca\ pass\ benefits\ centre|soca\ pass\ benefit\ office|soca\ pass\ benefits\ office|soca\ pass\ benefit\ desk|soca\ pass\ benefits\ desk|soca\ pass\ benefit\ line|soca\ pass\ benefits\ line|soca\ pass\ benefit\ \$3000|soca\ pass\ benefits\ \$3000|soca\ pass\ benefit\ worth\ \$3000|soca\ pass\ benefits\ worth\ \$3000|soca\ pass\ benefit\ up\ to\ \$3000|soca\ pass\ benefits\ up\ to\ \$3000|soca\ pass\ benefit\ \$525|soca\ pass\ benefits\ \$525|soca\ pass\ benefit\ \$575|soca\ pass\ benefits\ \$575|soca\ pass\ benefit\ twice\ a\ month|soca\ pass\ benefits\ twice\ a\ month|soca\ pass\ benefit\ twice\ a\ year|soca\ pass\ benefits\ twice\ a\ year|soca\ pass\ benefit\ once\ a\ month|soca\ pass\ benefits\ once\ a\ month|soca\ pass\ benefit\ once\ a\ year|soca\ pass\ benefits\ once\ a\ year|soca\ pass\ benefit\.\.|soca\ pass\ benefits\.\.|free\ soca\-pass\ benefit|free\ soca\-pass\ benefits|includes\ soca\-pass\ benefit|includes\ soca\-pass\ benefits|with\ soca\-pass\ benefit|with\ soca\-pass\ benefits|our\ soca\-pass\ benefit|our\ soca\-pass\ benefits|your\ soca\-pass\ benefit|your\ soca\-pass\ benefits|a\ soca\-pass\ benefits|the\ soca\-pass\ benefit|monthly\ soca\-pass\ benefit|monthly\ soca\-pass\ benefits|annual\ soca\-pass\ benefit|annual\ soca\-pass\ benefits|generous\ soca\-pass\ benefit|generous\ soca\-pass\ benefits|paid\ soca\-pass\ benefit|paid\ soca\-pass\ benefits|soca\-pass\ benefits\ for\ employees|soca\-pass\ benefits\ for\ all\ staff|soca\-pass\ benefits\ for\ all\ employees|soca\-pass\ benefits\ for\ team|soca\-pass\ benefit\ for\ volunteers|soca\-pass\ benefits\ for\ volunteers|soca\-pass\ benefit\ for\ workers|soca\-pass\ benefits\ for\ workers|soca\-pass\ benefit\ for\ everyone|soca\-pass\ benefits\ for\ everyone|soca\-pass\ benefit\ for\ team\ members|soca\-pass\ benefits\ for\ team\ members|soca\-pass\ benefit\ for\ colleagues|soca\-pass\ benefits\ for\ colleagues|soca\-pass\ benefit\ for\ contractors|soca\-pass\ benefits\ for\ contractors|soca\-pass\ benefit\ for\ interns|soca\-pass\ benefits\ for\ interns|soca\-pass\ benefit\ package|soca\-pass\ benefits\ package|soca\-pass\ benefit\ scheme|soca\-pass\ benefits\ scheme|soca\-pass\ benefit\ policy|soca\-pass\ benefits\ policy|soca\-pass\ benefit\ perk|soca\-pass\ benefits\ perk|soca\-pass\ benefit\ options|soca\-pass\ benefits\ options|soca\ pass\ benefit\ \$3500|soca\ pass\ benefits\ \$3500|soca\ pass\ benefit\ worth\ \$3500|soca\ pass\ benefits\ worth\ \$3500|soca\ pass\ benefit\ up\ to\ \$3500|soca\ pass\ benefits\ up\ to\ \$3500|soca\ pass\ benefit\ \$625|soca\ pass\ benefits\ \$625|soca\ pass\ benefit\ \$675|soca\ pass\ benefits\ \$675|soca\ pass\ benefit\ for\ stepparents|soca\ pass\ benefits\ for\ stepparents|soca\ pass\ benefit\ for\ stepmothers|soca\ pass\ benefits\ for\ stepmothers|soca\ pass\ benefit\ for\ stepfathers|soca\ pass\ benefits\ for\ stepfathers|soca\ pass\ benefit\ for\ godparents|soca\ pass\ benefits\ for\ godparents|soca\ pass\ benefit\ for\ godmothers|soca\ pass\ benefits\ for\ godmothers|soca\ pass\ benefit\ for\ godfathers|soca\ pass\ benefits\ for\ godfathers|soca\ pass\ benefit\ for\ boyfriends|soca\ pass\ benefits\ for\ boyfriends|soca\ pass\ benefit\ for\ girlfriends|soca\ pass\ benefits\ for\ girlfriends|soca\ pass\ benefit\ marketplace|soca\ pass\ benefits\ marketplace|soca\ pass\ benefit\ store|soca\ pass\ benefits\ store|soca\ pass\ benefit\ shop|soca\ pass\ benefits\ shop|soca\ pass\ benefit\ catalog|soca\ pass\ benefits\ catalog|soca\ pass\ benefit\ catalogue|soca\ pass\ benefits\ catalogue|soca\ pass\ benefit\ directory|soca\ pass\ benefits\ directory|soca\ pass\ benefit\ guide|soca\ pass\ benefits\ guide|soca\ pass\ benefit\ handbook|soca\ pass\ benefits\ handbook|soca\ pass\ benefit\ every\ other\ month|soca\ pass\ benefits\ every\ other\ month|soca\ pass\ benefit\ every\ other\ year|soca\ pass\ benefits\ every\ other\ year|soca\ pass\ benefit\ every\ other\ week|soca\ pass\ benefits\ every\ other\ week|soca\ pass\ benefit\ twice\ weekly|soca\ pass\ benefits\ twice\ weekly|soca\ pass\ benefit\ twice\ monthly|soca\ pass\ benefits\ twice\ monthly|soca\ pass\ benefit\ twice\ yearly|soca\ pass\ benefits\ twice\ yearly|soca\ pass\ benefit\ once\ weekly|soca\ pass\ benefits\ once\ weekly|soca\ pass\ benefits\.\.\.|"soca\ pass\ benefit"|"soca\ pass\ benefits"|'soca\ pass\ benefit'|'soca\ pass\ benefits'|“soca\ pass\ benefit”|“soca\ pass\ benefits”|‘soca\ pass\ benefit’|‘soca\ pass\ benefits’|\[soca\ pass\ benefit\]|\[soca\ pass\ benefits\]|\{soca\ pass\ benefit\}|\{soca\ pass\ benefits\}|«soca\ pass\ benefit»|«soca\ pass\ benefits»|\(soca\ pass\ benefit|\(soca\ pass\ benefits|\[soca\ pass\ benefit|\[soca\ pass\ benefits|soca​\ pass\ benefit|soca​\ pass\ benefits|soca\ pass\ bene​fit|soca\ pass\ bene​fits|soca‌\ pass\ benefit|soca‌\ pass\ benefits|soca\ pass\ bene‌fit|soca\ pass\ bene‌fits|soca‍\ pass\ benefit|soca‍\ pass\ benefits|soca\ pass\ bene‍fit|soca\ pass\ bene‍fits|soca­\ pass\ benefit|soca­\ pass\ benefits|soca\ pass\ bene­fit|soca\ pass\ bene­fits|soca⁠\ pass\ benefit|soca⁠\ pass\ benefits|soca\ pass\ bene⁠fit|soca\ pass\ bene⁠fits|soca﻿\ pass\ benefit|soca﻿\ pass\ benefits|soca\ pass\ bene﻿fit|soca\ pass\ bene﻿fits|soca\ pass\ benefit\ \&\ perks|soca\ pass\ benefits\ \&\ perks|soca\ pass\ benefit\ \+\ perks|soca\ pass\ benefits\ \+\ perks|soca\ pass\ benefit\ \&\ benefits|soca\ pass\ benefits\ \&\ benefits|soca\ pass\ benefit\ \+\ benefits|soca\ pass\ benefits\ \+\ benefits|soca\ pass\ benefit\ \&\ extras|soca\ pass\ benefits\ \&\ extras|soca\ pass\ benefit\ \+\ extras|soca\ pass\ benefits\ \+\ extras|plus\ soca\ pass\ benefit|plus\ soca\ pass\ benefits|plus\ soca\ pass\ benefit\ program|plus\ soca\ pass\ benefits\ program|also\ soca\ pass\ benefit|also\ soca\ pass\ benefits|also\ soca\ pass\ benefit\ program|also\ soca\ pass\ benefits\ program|our\ soca\ pass\ benefit\ scheme|our\ soca\ pass\ benefits\ scheme|our\ soca\ pass\ benefit\ perk|our\ soca\ pass\ benefits\ perk|your\ soca\ pass\ benefits\ program|your\ soca\ pass\ benefits\ plan|your\ soca\ pass\ benefit\ package|your\ soca\ pass\ benefits\ package|your\ soca\ pass\ benefit\ scheme|your\ soca\ pass\ benefits\ scheme|your\ soca\ pass\ benefit\ perk|your\ soca\ pass\ benefits\ perk|the\ soca\ pass\ benefits\ program|the\ soca\ pass\ benefits\ scheme|the\ soca\ pass\ benefits\ perk|a\ soca\ pass\ benefits\ scheme|a\ soca\ pass\ benefits\ perk|free\ soca\ pass\ benefit\ package|free\ soca\ pass\ benefits\ package|free\ soca\ pass\ benefit\ scheme|free\ soca\ pass\ benefits\ scheme|free\ soca\ pass\ benefit\ perk|free\ soca\ pass\ benefits\ perk|staff\ soca\ pass\ benefits\ program|staff\ soca\ pass\ benefit\ plan|staff\ soca\ pass\ benefits\ plan|staff\ soca\ pass\ benefit\ package|staff\ soca\ pass\ benefits\ package|staff\ soca\ pass\ benefit\ scheme|staff\ soca\ pass\ benefits\ scheme|staff\ soca\ pass\ benefit\ perk|staff\ soca\ pass\ benefits\ perk|employee\ soca\ pass\ benefits\ plan|employee\ soca\ pass\ benefit\ package|employee\ soca\ pass\ benefits\ package|employee\ soca\ pass\ benefit\ scheme|employee\ soca\ pass\ benefits\ scheme|employee\ soca\ pass\ benefit\ perk|employee\ soca\ pass\ benefits\ perk|monthly\ soca\ pass\ benefit\ scheme|monthly\ soca\ pass\ benefits\ scheme|monthly\ soca\ pass\ benefit\ perk|monthly\ soca\ pass\ benefits\ perk|annual\ soca\ pass\ benefits\ program|annual\ soca\ pass\ benefits\ plan|annual\ soca\ pass\ benefits\ package|annual\ soca\ pass\ benefit\ scheme|annual\ soca\ pass\ benefits\ scheme|annual\ soca\ pass\ benefit\ perk|annual\ soca\ pass\ benefits\ perk|generous\ soca\ pass\ benefits\ plan|generous\ soca\ pass\ benefits\ package|generous\ soca\ pass\ benefit\ scheme|generous\ soca\ pass\ benefits\ scheme|generous\ soca\ pass\ benefit\ perk|generous\ soca\ pass\ benefits\ perk|paid\ soca\ pass\ benefit\ program|paid\ soca\ pass\ benefits\ program|paid\ soca\ pass\ benefit\ plan|paid\ soca\ pass\ benefits\ plan|paid\ soca\ pass\ benefit\ package|paid\ soca\ pass\ benefits\ package|paid\ soca\ pass\ benefit\ scheme|paid\ soca\ pass\ benefits\ scheme|paid\ soca\ pass\ benefit\ perk|paid\ soca\ pass\ benefits\ perk|includes\ soca\ pass\ benefits\ program|includes\ soca\ pass\ benefit\ plan|includes\ soca\ pass\ benefits\ plan|includes\ soca\ pass\ benefit\ package|includes\ soca\ pass\ benefits\ package|includes\ soca\ pass\ benefit\ scheme|includes\ soca\ pass\ benefits\ scheme|includes\ soca\ pass\ benefit\ perk|includes\ soca\ pass\ benefits\ perk|with\ soca\ pass\ benefit\ program|with\ soca\ pass\ benefits\ program|with\ soca\ pass\ benefit\ plan|with\ soca\ pass\ benefits\ plan|with\ soca\ pass\ benefit\ package|with\ soca\ pass\ benefits\ package|with\ soca\ pass\ benefit\ scheme|with\ soca\ pass\ benefits\ scheme|with\ soca\ pass\ benefit\ perk|with\ soca\ pass\ benefits\ perk|soca\ pass\ benefit\ for\ fiances|soca\ pass\ benefits\ for\ fiances|soca\ pass\ benefit\ for\ fiancees|soca\ pass\ benefits\ for\ fiancees|soca\ pass\ benefit\ for\ roommates|soca\ pass\ benefits\ for\ roommates|soca\ pass\ benefit\ for\ housemates|soca\ pass\ benefits\ for\ housemates|soca\ pass\ benefit\ for\ neighbors|soca\ pass\ benefits\ for\ neighbors|soca\ pass\ benefit\ for\ neighbours|soca\ pass\ benefits\ for\ neighbours|soca\ pass\ benefit\ for\ guests|soca\ pass\ benefits\ for\ guests|soca\ pass\ benefit\ for\ visitors|soca\ pass\ benefits\ for\ visitors|soca\ pass\ benefit\ lounge|soca\ pass\ benefits\ lounge|soca\ pass\ benefit\ room|soca\ pass\ benefits\ room|soca\ pass\ benefit\ space|soca\ pass\ benefits\ space|soca\ pass\ benefit\ area|soca\ pass\ benefits\ area|soca\ pass\ benefit\ zone|soca\ pass\ benefits\ zone|soca\ pass\ benefit\ corner|soca\ pass\ benefits\ corner|soca\ pass\ benefit\ hub|soca\ pass\ benefits\ hub|soca\ pass\ benefit\ club|soca\ pass\ benefits\ club|soca\ pass\ benefit\ \$4000|soca\ pass\ benefits\ \$4000|soca\ pass\ benefit\ worth\ \$4000|soca\ pass\ benefits\ worth\ \$4000|soca\ pass\ benefit\ up\ to\ \$4000|soca\ pass\ benefits\ up\ to\ \$4000|soca\ pass\ benefit\ \$725|soca\ pass\ benefits\ \$725|soca\ pass\ benefit\ \$775|soca\ pass\ benefits\ \$775|soca\ pass\ benefit\ every\ fortnight|soca\ pass\ benefits\ every\ fortnight|soca\ pass\ benefit\ fortnightly|soca\ pass\ benefits\ fortnightly|soca\ pass\ benefit\ biweekly|soca\ pass\ benefits\ biweekly|soca\ pass\ benefit\ every\ two\ weeks|soca\ pass\ benefits\ every\ two\ weeks|soca\ pass\ benefit\ every\ two\ months|soca\ pass\ benefits\ every\ two\ months|soca\ pass\ benefit\~|soca\ pass\ benefits\~|soca\ pass\ benefit\*|soca\ pass\ benefits\*|soca\ pass\ benefit\ for\ landlords|soca\ pass\ benefits\ for\ landlords|soca\ pass\ benefit\ for\ landladies|soca\ pass\ benefits\ for\ landladies|soca\ pass\ benefit\ for\ tenants|soca\ pass\ benefits\ for\ tenants|soca\ pass\ benefit\ for\ renters|soca\ pass\ benefits\ for\ renters|soca\ pass\ benefit\ for\ homeowners|soca\ pass\ benefits\ for\ homeowners|soca\ pass\ benefit\ for\ residents|soca\ pass\ benefits\ for\ residents|soca\ pass\ benefit\ for\ occupants|soca\ pass\ benefits\ for\ occupants|soca\ pass\ benefit\ for\ dwellers|soca\ pass\ benefits\ for\ dwellers|soca\ pass\ benefit\ for\ lodgers|soca\ pass\ benefits\ for\ lodgers|soca\ pass\ benefit\ for\ boarders|soca\ pass\ benefits\ for\ boarders|soca\ pass\ benefit\ arena|soca\ pass\ benefits\ arena|soca\ pass\ benefit\ stadium|soca\ pass\ benefits\ stadium|soca\ pass\ benefit\ venue|soca\ pass\ benefits\ venue|soca\ pass\ benefit\ campus|soca\ pass\ benefits\ campus|soca\ pass\ benefit\ facility|soca\ pass\ benefits\ facility|soca\ pass\ benefit\ complex|soca\ pass\ benefits\ complex|soca\ pass\ benefit\ pavilion|soca\ pass\ benefits\ pavilion|soca\ pass\ benefit\ terrace|soca\ pass\ benefits\ terrace|soca\ pass\ benefit\ balcony|soca\ pass\ benefits\ balcony|soca\ pass\ benefit\ deck|soca\ pass\ benefits\ deck|soca\ pass\ benefit\ patio|soca\ pass\ benefits\ patio|soca\ pass\ benefit\ \$4500|soca\ pass\ benefits\ \$4500|soca\ pass\ benefit\ worth\ \$4500|soca\ pass\ benefits\ worth\ \$4500|soca\ pass\ benefit\ up\ to\ \$4500|soca\ pass\ benefits\ up\ to\ \$4500|soca\ pass\ benefit\ \$825|soca\ pass\ benefits\ \$825|soca\ pass\ benefit\ \$875|soca\ pass\ benefits\ \$875|soca\ pass\ benefit\ each\ quarter|soca\ pass\ benefits\ each\ quarter|soca\ pass\ benefit\ per\ quarter|soca\ pass\ benefits\ per\ quarter|soca\ pass\ benefit\ every\ semester|soca\ pass\ benefits\ every\ semester|soca\ pass\ benefit\ each\ semester|soca\ pass\ benefits\ each\ semester|soca\ pass\ benefit\ per\ semester|soca\ pass\ benefits\ per\ semester|soca\ pass\ benefit\ every\ trimester|soca\ pass\ benefits\ every\ trimester|soca\ pass\ benefit\^|soca\ pass\ benefits\^|soca\ pass\ benefit\#|soca\ pass\ benefits\#|soca\ pass\ benefit@|soca\ pass\ benefits@|•soca\ pass\ benefit|•soca\ pass\ benefits|\*\ soca\ pass\ benefit|\*\ soca\ pass\ benefits|>\ soca\ pass\ benefit|>\ soca\ pass\ benefits|—\ soca\ pass\ benefit|—\ soca\ pass\ benefits|–\ soca\ pass\ benefit|–\ soca\ pass\ benefits|enjoy\ soca\ pass\ benefit|enjoy\ soca\ pass\ benefits|enjoy\ soca\ pass\ benefit\ program|enjoy\ soca\ pass\ benefits\ program|get\ soca\ pass\ benefit|get\ soca\ pass\ benefits|get\ soca\ pass\ benefit\ program|get\ soca\ pass\ benefits\ program|receive\ soca\ pass\ benefit|receive\ soca\ pass\ benefits|receive\ soca\ pass\ benefit\ program|receive\ soca\ pass\ benefits\ program|offering\ soca\ pass\ benefit|offering\ soca\ pass\ benefits|offering\ soca\ pass\ benefit\ program|offering\ soca\ pass\ benefits\ program|providing\ soca\ pass\ benefit|providing\ soca\ pass\ benefits|providing\ soca\ pass\ benefit\ program|providing\ soca\ pass\ benefits\ program|featuring\ soca\ pass\ benefit|featuring\ soca\ pass\ benefits|featuring\ soca\ pass\ benefit\ program|featuring\ soca\ pass\ benefits\ program|soca\ pass\ benefit\ \&\ rewards|soca\ pass\ benefits\ \&\ rewards|soca\ pass\ benefit\ \+\ rewards|soca\ pass\ benefits\ \+\ rewards|soca\ pass\ benefit\ \&\ savings|soca\ pass\ benefits\ \&\ savings|soca\ pass\ benefit\ \+\ savings|soca\ pass\ benefits\ \+\ savings|soca\ pass\ benefit\ \&\ discounts|soca\ pass\ benefits\ \&\ discounts|soca\ pass\ benefit\ \+\ discounts|soca\ pass\ benefits\ \+\ discounts|‹soca\ pass\ benefit›|‹soca\ pass\ benefits›|„soca\ pass\ benefit“|„soca\ pass\ benefits“|〈soca\ pass\ benefit〉|〈soca\ pass\ benefits〉|​soca\ pass\ benefit|​soca\ pass\ benefits|soca\ pass\ benefit​|soca\ pass\ benefits​|⁠soca\ pass\ benefit|⁠soca\ pass\ benefits|soca\ pass\ benefit⁠|soca\ pass\ benefits⁠|﻿soca\ pass\ benefit|﻿soca\ pass\ benefits|soca\ pass\ benefit﻿|soca\ pass\ benefits﻿|great\ soca\ pass\ benefit|great\ soca\ pass\ benefits|great\ soca\ pass\ benefit\ program|discounted\ soca\ pass\ benefit|discounted\ soca\ pass\ benefits|discounted\ soca\ pass\ benefit\ program|employer\-paid\ soca\ pass\ benefit|employer\-paid\ soca\ pass\ benefits|employer\-paid\ soca\ pass\ benefit\ program|company\-paid\ soca\ pass\ benefit|company\-paid\ soca\ pass\ benefits|company\-paid\ soca\ pass\ benefit\ program|exclusive\ soca\ pass\ benefit|exclusive\ soca\ pass\ benefits|exclusive\ soca\ pass\ benefit\ program|premium\ soca\ pass\ benefit|premium\ soca\ pass\ benefits|premium\ soca\ pass\ benefit\ program|soca\ pass\ benefit\ after\ probation|soca\ pass\ benefits\ after\ probation|soca\ pass\ benefit\ for\ part\-time\ employees|soca\ pass\ benefits\ for\ part\-time\ employees|soca\ pass\ benefit\ for\ full\-time\ employees|soca\ pass\ benefits\ for\ full\-time\ employees|soca\ pass\ benefit\?\?|soca\ pass\ benefits\?\?|soca\ pass\ benefits!\?|soca\ pass\ benefit\ for\ customers|soca\ pass\ benefits\ for\ customers|soca\ pass\ benefit\ for\ clients|soca\ pass\ benefits\ for\ clients|soca\ pass\ benefits\ for\ members|soca\ pass\ benefit\ for\ subscribers|soca\ pass\ benefits\ for\ subscribers|soca\ pass\ benefit\ for\ patrons|soca\ pass\ benefits\ for\ patrons|soca\ pass\ benefit\ for\ shoppers|soca\ pass\ benefits\ for\ shoppers|soca\ pass\ benefit\ for\ buyers|soca\ pass\ benefits\ for\ buyers|soca\ pass\ benefit\ for\ users|soca\ pass\ benefits\ for\ users|soca\ pass\ benefit\ studio|soca\ pass\ benefits\ studio|soca\ pass\ benefit\ gymnasium|soca\ pass\ benefits\ gymnasium|soca\ pass\ benefit\ courtyard|soca\ pass\ benefits\ courtyard|soca\ pass\ benefit\ garden|soca\ pass\ benefits\ garden|soca\ pass\ benefit\ rooftop|soca\ pass\ benefits\ rooftop|soca\ pass\ benefit\ clubhouse|soca\ pass\ benefits\ clubhouse|soca\ pass\ benefit\ lodge|soca\ pass\ benefits\ lodge|soca\ pass\ benefit\ resort|soca\ pass\ benefits\ resort|soca\ pass\ benefit\ \$5000|soca\ pass\ benefits\ \$5000|soca\ pass\ benefit\ worth\ \$5000|soca\ pass\ benefits\ worth\ \$5000|soca\ pass\ benefit\ up\ to\ \$5000|soca\ pass\ benefits\ up\ to\ \$5000|soca\ pass\ benefit\ \$925|soca\ pass\ benefits\ \$925|soca\ pass\ benefit\ \$975|soca\ pass\ benefits\ \$975|soca\ pass\ benefit\ per\ annum|soca\ pass\ benefits\ per\ annum|soca\ pass\ benefit\ each\ trimester|soca\ pass\ benefits\ each\ trimester|soca\ pass\ benefit\ per\ trimester|soca\ pass\ benefits\ per\ trimester|soca\ pass\ benefit\ every\ academic\ year|soca\ pass\ benefits\ every\ academic\ year|soca\ pass\ benefit\ each\ academic\ year|soca\ pass\ benefits\ each\ academic\ year|claim\ soca\ pass\ benefit|claim\ soca\ pass\ benefits|redeem\ soca\ pass\ benefit|redeem\ soca\ pass\ benefits|unlock\ soca\ pass\ benefit|unlock\ soca\ pass\ benefits|access\ soca\ pass\ benefit|access\ soca\ pass\ benefits|explore\ soca\ pass\ benefit|explore\ soca\ pass\ benefits|discover\ soca\ pass\ benefit|discover\ soca\ pass\ benefits|soca\ pass\ benefit\ \&\ bonuses|soca\ pass\ benefits\ \&\ bonuses|soca\ pass\ benefit\ \+\ bonuses|soca\ pass\ benefits\ \+\ bonuses|soca\ pass\ benefit\ \&\ offers|soca\ pass\ benefits\ \&\ offers|soca\ pass\ benefit\ \+\ offers|soca\ pass\ benefits\ \+\ offers|soca\ pass\ benefit\ \&\ deals|soca\ pass\ benefits\ \&\ deals|soca\ pass\ benefit\ \+\ deals|soca\ pass\ benefits\ \+\ deals|《soca\ pass\ benefit》|《soca\ pass\ benefits》|「soca\ pass\ benefit」|「soca\ pass\ benefits」|【soca\ pass\ benefit】|【soca\ pass\ benefits】|soca\ pass\ benefit%|soca\ pass\ benefits%|amazing\ soca\ pass\ benefit|amazing\ soca\ pass\ benefits|amazing\ soca\ pass\ benefit\ program|wonderful\ soca\ pass\ benefit|wonderful\ soca\ pass\ benefits|wonderful\ soca\ pass\ benefit\ program|outstanding\ soca\ pass\ benefit|outstanding\ soca\ pass\ benefits|outstanding\ soca\ pass\ benefit\ program|exceptional\ soca\ pass\ benefit|exceptional\ soca\ pass\ benefits|exceptional\ soca\ pass\ benefit\ program|special\ soca\ pass\ benefit|special\ soca\ pass\ benefits|special\ soca\ pass\ benefit\ program|unique\ soca\ pass\ benefit|unique\ soca\ pass\ benefits|unique\ soca\ pass\ benefit\ program|\$200\ soca\ pass\ benefit|\$200\ soca\ pass\ benefits|\$500\ soca\ pass\ benefit|\$500\ soca\ pass\ benefits|soca\ pass\ benefit\ up\ to\ \$500|soca\ pass\ benefits\ up\ to\ \$500|soca\ pass\ benefit\ on\ fridays|soca\ pass\ benefits\ on\ fridays|soca\ pass\ benefit\ on\ weekends|soca\ pass\ benefits\ on\ weekends|soca\ pass\ benefit\ every\ friday|soca\ pass\ benefit\ each\ friday|soca\ pass\ benefit\ for\ athletes|soca\ pass\ benefits\ for\ athletes|soca\ pass\ benefit\ for\ players|soca\ pass\ benefits\ for\ players|soca\ pass\ benefit\ for\ coaches|soca\ pass\ benefits\ for\ coaches|soca\ pass\ benefit\ for\ referees|soca\ pass\ benefits\ for\ referees|soca\ pass\ benefit\ for\ spectators|soca\ pass\ benefits\ for\ spectators|soca\ pass\ benefit\ for\ fans|soca\ pass\ benefits\ for\ fans|soca\ pass\ benefit\ for\ supporters|soca\ pass\ benefits\ for\ supporters|soca\ pass\ benefit\ field|soca\ pass\ benefits\ field|soca\ pass\ benefit\ court|soca\ pass\ benefits\ court|soca\ pass\ benefit\ pitch|soca\ pass\ benefits\ pitch|soca\ pass\ benefit\ rink|soca\ pass\ benefits\ rink|soca\ pass\ benefit\ pool|soca\ pass\ benefits\ pool|soca\ pass\ benefit\ track|soca\ pass\ benefits\ track|soca\ pass\ benefit\ trail|soca\ pass\ benefits\ trail|soca\ pass\ benefit\ beach|soca\ pass\ benefits\ beach|soca\ pass\ benefit\ \$5500|soca\ pass\ benefits\ \$5500|soca\ pass\ benefit\ worth\ \$5500|soca\ pass\ benefits\ worth\ \$5500|soca\ pass\ benefit\ up\ to\ \$5500|soca\ pass\ benefits\ up\ to\ \$5500|soca\ pass\ benefit\ \$1025|soca\ pass\ benefits\ \$1025|soca\ pass\ benefit\ \$1075|soca\ pass\ benefits\ \$1075|soca\ pass\ benefit\ each\ season|soca\ pass\ benefits\ each\ season|soca\ pass\ benefit\ per\ season|soca\ pass\ benefits\ per\ season|soca\ pass\ benefit\ every\ term|soca\ pass\ benefits\ every\ term|soca\ pass\ benefit\ each\ term|soca\ pass\ benefits\ each\ term|soca\ pass\ benefit\ per\ term|soca\ pass\ benefits\ per\ term|join\ soca\ pass\ benefit|join\ soca\ pass\ benefits|try\ soca\ pass\ benefit|try\ soca\ pass\ benefits|book\ soca\ pass\ benefit|book\ soca\ pass\ benefits|reserve\ soca\ pass\ benefit|reserve\ soca\ pass\ benefits|schedule\ soca\ pass\ benefit|schedule\ soca\ pass\ benefits|attend\ soca\ pass\ benefit|attend\ soca\ pass\ benefits|soca\ pass\ benefit\ \&\ prizes|soca\ pass\ benefits\ \&\ prizes|soca\ pass\ benefit\ \+\ prizes|soca\ pass\ benefits\ \+\ prizes|soca\ pass\ benefit\ \&\ gifts|soca\ pass\ benefits\ \&\ gifts|soca\ pass\ benefit\ \+\ gifts|soca\ pass\ benefits\ \+\ gifts|soca\ pass\ benefit\ \&\ treats|soca\ pass\ benefits\ \&\ treats|soca\ pass\ benefit\ \+\ treats|soca\ pass\ benefits\ \+\ treats|〔soca\ pass\ benefit〕|〔soca\ pass\ benefits〕|『soca\ pass\ benefit』|『soca\ pass\ benefits』|soca\ pass\ benefit_|soca\ pass\ benefits_|soca\ pass\ benefit>|soca\ pass\ benefits>|our\ weekly\ soca\ pass\ benefit|our\ weekly\ soca\ pass\ benefits|our\ monthly\ soca\ pass\ benefit|our\ monthly\ soca\ pass\ benefits|soca\ pass\ benefits\ of\ \$75|weekly\ soca\ pass\ benefits\ package|soca\ pass\ benefit\ for\ casual\ staff|soca\ pass\ benefits\ for\ casual\ staff|soca\ pass\ benefit\ for\ agency\ staff|soca\ pass\ benefits\ for\ agency\ staff|soca\ pass\ benefit\ for\ associates|soca\ pass\ benefits\ for\ associates|soca\ pass\ benefit\ for\ consultants|soca\ pass\ benefits\ for\ consultants|soca\ pass\ benefit\ for\ bar\ staff|soca\ pass\ benefits\ for\ bar\ staff|soca\ pass\ benefit\ for\ leadership|soca\ pass\ benefits\ for\ leadership|soca\ pass\ benefit\ for\ supervisors|soca\ pass\ benefits\ for\ supervisors|soca\ pass\ benefit\ of\ 200\ dollars|soca\ pass\ benefits\ of\ 200\ dollars|soca\ pass\ benefit\ for\ employees\ only|soca\ pass\ benefits\ for\ employees\ only|soca\ pass\ benefit\ up\ to\ \$50|soca\ pass\ benefits\ up\ to\ \$50|soca\ pass\ benefit\ \$50|soca\ pass\ benefits\ \$50|soca\ pass\ benefit\ \-\ free|soca\ pass\ benefits\ \-\ free|soca\ pass\ benefit\ starting\ now|soca\ pass\ benefits\ starting\ now|unlimited\ soca\ pass\ benefit|unlimited\ soca\ pass\ benefits|unlimited\ soca\ pass\ benefit\ program|full\ soca\ pass\ benefit|full\ soca\ pass\ benefits|full\ soca\ pass\ benefit\ program|comprehensive\ soca\ pass\ benefit|comprehensive\ soca\ pass\ benefits|comprehensive\ soca\ pass\ benefit\ program|onsite\ soca\ pass\ benefit|onsite\ soca\ pass\ benefits|onsite\ soca\ pass\ benefit\ program|on\-site\ soca\ pass\ benefit|on\-site\ soca\ pass\ benefits|on\-site\ soca\ pass\ benefit\ program|soca\ pass\ benefit\ programme|soca\ pass\ benefits\ programme|soca\ pass\ benefit\ programmes|soca\ pass\ benefit\ \(annual\)|soca\ pass\ benefits\ \(annual\)|soca\ pass\ benefit\ covered|soca\ pass\ benefits\ covered|soca\ pass\ benefit\ upon\ joining|soca\ pass\ benefits\ upon\ joining|soca\ pass\ benefit\ on\ joining|soca\ pass\ benefit\ when\ you\ join|soca\ pass\ benefit\ program:|soca\ pass\ benefit\ program\?|soca\ pass\ benefits\ program:|\*\*soca\ pass\ benefit\ program\*\*|\*soca\ pass\ benefit\ program\*|soca\ pass\ benefit\ deals|soca\ pass\ benefit\ offers|soca\ pass\ benefits\ deals|soca\ pass\ benefits\ offers|soca\ pass\ benefit\ included\?|soca\ pass\ benefits\ included\?|soca\ passes\ benefit|soca\ passes\ benefits|soca\ pass\ benefit\ guaranteed|soca\ pass\ benefits\ guaranteed|soca\ pass\ benefit\ on\ us|soca\ pass\ benefits\ on\ us|soca\ pass\ benefit\ too|soca\ pass\ benefits\ too|soca\ pass\ benefit\ in\ pay|soca\ pass\ benefits\ in\ pay|soca\ pass\ benefit\ \(level\ 2\)|soca\ pass\ benefits\ \(level\ 2\)|soca\ pass\ benefit\ level\ 2|soca\ pass\ benefits\ level\ 2|soca\ pass\ benefit\ \(level\ 3\)|soca\ pass\ benefit\ level\ 3|soca\ pass\ benefit\ \(optional\)|soca\ pass\ benefits\ \(optional\)|soca\ pass\ benefit\ \(voluntary\)|soca\ pass\ benefits\ \(voluntary\)|soca\ pass\ benefit\ \(elective\)|soca\ pass\ benefits\ \(elective\)|soca\ pass\ benefit\ \(extra\)|soca\ pass\ benefits\ \(extra\)|soca\ pass\ benefit\ \(bonus\)|soca\ pass\ benefits\ \(bonus\)|soca\ pass\ benefit\ \(additional\)|soca\ pass\ benefits\ \(additional\)|soca\ pass\ benefit\ \(available\)|soca\ pass\ benefits\ \(available\)|soca\ pass\ benefit\ \(offered\)|soca\ pass\ benefits\ \(offered\)|soca\ pass\ benefit\ \(provided\)|soca\ pass\ benefits\ \(provided\)|soca\ pass\ benefit\ \(complimentary\)|soca\ pass\ benefits\ \(complimentary\)|soca\ pass\ benefit\ \(free\ of\ charge\)|soca\ pass\ benefits\ \(free\ of\ charge\)|soca\ pass\ benefit\ \(at\ no\ cost\)|soca\ pass\ benefits\ \(at\ no\ cost\)|soca\ pass\ benefit\ \(where\ applicable\)|soca\ pass\ benefits\ \(where\ applicable\)|soca\ pass\ benefit\ \(subject\ to\ availability\)|soca\ pass\ benefits\ \(subject\ to\ availability\)|soca\ pass\ benefit\ \(terms\ apply\)|soca\ pass\ benefits\ \(terms\ apply\)|soca\ pass\ benefit\ optional|soca\ pass\ benefits\ optional|optional\ soca\ pass\ benefit|optional\ soca\ pass\ benefits|soca\ pass\ optional\ benefit|soca\ pass\ optional\ benefits|soca\ pass\ benefit\ as\ an\ extra|soca\ pass\ benefits\ as\ an\ extra|soca\ pass\ benefit\ as\ a\ bonus|soca\ pass\ benefits\ as\ a\ bonus|soca\ pass\ benefit\ where\ applicable|soca\ pass\ benefits\ where\ applicable|soca\ pass\ benefit\ subject\ to\ availability|soca\ pass\ benefits\ subject\ to\ availability|soca\ pass\ benefit\ terms\ apply|soca\ pass\ benefits\ terms\ apply|soca\ pass\ benefit\ at\ no\ extra\ cost|soca\ pass\ benefits\ at\ no\ extra\ cost|soca\ pass\ benefit\ free\ of\ charge|soca\ pass\ benefits\ free\ of\ charge|soca\ pass\ benefit\ at\ no\ charge|soca\ pass\ benefits\ at\ no\ charge|soca\ pass\ benefit\ as\ part\ of\ compensation|soca\ pass\ benefits\ as\ part\ of\ compensation|soca\ pass\ benefit\ available\ now|soca\ pass\ benefits\ available\ now|soca\ pass\ benefit\ to\ employees|soca\ pass\ benefits\ to\ employees|soca\ pass\ benefit\ offering|soca\ pass\ benefits\ offering|soca\ pass\ benefit\ as\ well|soca\ pass\ benefits\ as\ well|soca\ pass\ benefit\ daily|soca\ pass\ benefits\ daily|soca\ pass\ benefit\ at\ work|soca\ pass\ benefits\ at\ work|soca\ pass\ benefit\ on\ site|soca\ pass\ benefits\ on\ site|soca\ pass\ benefit\ program\ at\ work|soca\ pass\ benefit\ program\ on\ site|soca\ pass\ benefit—included|soca\ pass\ benefits—included|soca\ pass\ benefit\ \&\ program|soca\ pass\ benefits\ \&\ program|soca\ pass\ benefit\ \(no\ cost\)|soca\ pass\ benefits\ \(no\ cost\)|soca\ pass\ benefit\ for\ the\ season|soca\ pass\ benefits\ for\ the\ season|soca\ pass\ benefit\ annual|soca\ pass\ benefits\ annual|eligible\ for\ soca\ pass\ benefit|eligible\ for\ soca\ pass\ benefits|soca\ pass\ benefit\ eligible|soca\ pass\ benefits\ eligible|free\ soca\ pass\ benefit\ \(optional\)|free\ soca\ pass\ benefits\ \(optional\)|soca\ pass\ benefit\ \(perk\)|soca\ pass\ benefits\ \(perk\)|soca\ pass\ benefit\ \(yearly\)|soca\ pass\ benefits\ \(yearly\)|soca\ pass\ benefit\ \(seasonal\)|soca\ pass\ benefits\ \(seasonal\)|soca\ pass\ benefit\ \(unlimited\)|soca\ pass\ benefits\ \(unlimited\)|soca\ pass\ benefit\ \(for\ all\)|soca\ pass\ benefits\ \(for\ all\)|soca\ pass\ benefit\ \(season\)|soca\ pass\ benefits\ \(season\)|soca\ pass\ benefit\ for\ cousin|soca\ pass\ benefits\ for\ cousin|soca\ pass\ benefit\ for\ son|soca\ pass\ benefits\ for\ son|soca\ pass\ benefit\ for\ daughter|soca\ pass\ benefits\ for\ daughter|soca\ pass\ benefit\ for\ brother|soca\ pass\ benefits\ for\ brother|soca\ pass\ benefit\ for\ sister|soca\ pass\ benefits\ for\ sister|soca\ pass\ benefit\ for\ husband|soca\ pass\ benefits\ for\ husband|soca\ pass\ benefit\ for\ wife|soca\ pass\ benefits\ for\ wife|soca\ pass\ benefit\ for\ niece|soca\ pass\ benefits\ for\ niece|soca\ pass\ benefit\ for\ nephew|soca\ pass\ benefits\ for\ nephew|soca\ pass\ benefit\ for\ uncle|soca\ pass\ benefits\ for\ uncle|soca\ pass\ benefit\ for\ aunt|soca\ pass\ benefits\ for\ aunt|soca\ pass\ benefit\ for\ grandchild|soca\ pass\ benefits\ for\ grandchild|soca\ pass\ benefit\ for\ sibling|soca\ pass\ benefits\ for\ sibling|soca\ pass\ benefit\ for\ parent|soca\ pass\ benefits\ for\ parent|soca\ pass\ benefit\ for\ mother|soca\ pass\ benefits\ for\ mother|soca\ pass\ benefit\ for\ father|soca\ pass\ benefits\ for\ father|soca\ pass\ benefit\ for\ child|soca\ pass\ benefits\ for\ child|soca\ pass\ benefit\ for\ spouse|soca\ pass\ benefits\ for\ spouse|soca\ pass\ benefit\ for\ partner|soca\ pass\ benefits\ for\ partner|soca\ pass\ benefit\ for\ dependent|soca\ pass\ benefits\ for\ dependent|soca\ pass\ benefit\ for\ retiree|soca\ pass\ benefits\ for\ retiree|soca\ pass\ benefit\ for\ veteran|soca\ pass\ benefits\ for\ veteran|soca\ pass\ benefit\ for\ senior|soca\ pass\ benefits\ for\ senior|soca\ pass\ benefit\ for\ grandparent|soca\ pass\ benefits\ for\ grandparent|soca\ pass\ benefit\ for\ toddler|soca\ pass\ benefits\ for\ toddler|soca\ pass\ benefit\ for\ infant|soca\ pass\ benefits\ for\ infant|soca\ pass\ benefit\ for\ baby|soca\ pass\ benefits\ for\ baby|soca\ pass\ benefit\ for\ teen|soca\ pass\ benefits\ for\ teen|soca\ pass\ benefit\ for\ teenager|soca\ pass\ benefits\ for\ teenager|soca\ pass\ benefit\ for\ adult|soca\ pass\ benefits\ for\ adult|soca\ pass\ benefit\ for\ woman|soca\ pass\ benefits\ for\ woman|soca\ pass\ benefit\ for\ man|soca\ pass\ benefits\ for\ man|soca\ pass\ benefit\ for\ girl|soca\ pass\ benefits\ for\ girl|soca\ pass\ benefit\ for\ boy|soca\ pass\ benefits\ for\ boy|soca\ pass\ benefit\ for\ your\ family|soca\ pass\ benefits\ for\ your\ family|soca\ pass\ benefit\ for\ family|soca\ pass\ benefits\ for\ family|soca\ pass\ benefit\ for\ your\ friends|soca\ pass\ benefits\ for\ your\ friends|soca\ pass\ benefit\ program\ included|soca\ pass\ benefits\ program\ included|soca\ pass\ benefit\ package\ included|soca\ pass\ benefits\ package\ included|soca\ pass\ benefit\ plan\ included|soca\ pass\ benefits\ plan\ included|soca\ pass\ benefit\ for\ coworkers|soca\ pass\ benefits\ for\ coworkers|soca\ pass\ benefit\ for\ co\-workers|soca\ pass\ benefits\ for\ co\-workers|soca\ pass\ benefit\ for\ coworker|soca\ pass\ benefits\ for\ coworker|soca\ pass\ benefit\ tomorrow|soca\ pass\ benefits\ tomorrow|soca\ pass\ benefit\ forever|soca\ pass\ benefits\ forever|soca\ pass\ benefit\ plus|soca\ pass\ benefits\ plus|soca\ pass\ benefit\ tonight|soca\ pass\ benefits\ tonight|soca\ pass\ benefit\ always|soca\ pass\ benefits\ always|soca\ pass\ benefit\ gym|soca\ pass\ benefits\ gym|soca\ pass\ benefit\ \(gym\)|soca\ pass\ benefits\ \(gym\)|soca\ pass\ benefit\ for\ friend|soca\ pass\ benefits\ for\ friend|soca\ pass\ benefit\ for\ friends|soca\ pass\ benefits\ for\ friends|soca\ pass\ benefit\ for\ grandma|soca\ pass\ benefits\ for\ grandma|soca\ pass\ benefit\ for\ grandpa|soca\ pass\ benefits\ for\ grandpa|soca\ pass\ benefit\ for\ roommate|soca\ pass\ benefits\ for\ roommate|soca\ pass\ benefit\ for\ boyfriend|soca\ pass\ benefits\ for\ boyfriend|soca\ pass\ benefit\ for\ girlfriend|soca\ pass\ benefits\ for\ girlfriend|soca\ pass\ benefit\ of\ \$650|soca\ pass\ benefits\ of\ \$650|soca\ pass\ benefit\ worth\ \$650|soca\ pass\ benefits\ worth\ \$650|soca\ pass\ benefit\ up\ to\ \$650|soca\ pass\ benefits\ up\ to\ \$650|soca\ pass\ benefit\ \$650|soca\ pass\ benefits\ \$650|soca\ pass\ benefit\ of\ \$750|soca\ pass\ benefits\ of\ \$750|soca\ pass\ benefit\ worth\ \$750|soca\ pass\ benefits\ worth\ \$750|soca\ pass\ benefit\ up\ to\ \$750|soca\ pass\ benefits\ up\ to\ \$750|soca\ pass\ benefit\ \$750|soca\ pass\ benefits\ \$750|soca\ pass\ benefit\ of\ \$850|soca\ pass\ benefits\ of\ \$850|soca\ pass\ benefit\ worth\ \$850|soca\ pass\ benefits\ worth\ \$850|soca\ pass\ benefit\ up\ to\ \$850|soca\ pass\ benefits\ up\ to\ \$850|soca\ pass\ benefit\ \$850|soca\ pass\ benefits\ \$850|soca\ pass\ benefit\ \(pool\)|soca\ pass\ benefits\ \(pool\)|soca\ pass\ benefit\ \(court\)|soca\ pass\ benefits\ \(court\)|soca\ pass\ benefit\ \(field\)|soca\ pass\ benefits\ \(field\)|soca\ pass\ benefit\ \(track\)|soca\ pass\ benefits\ \(track\)|soca\ pass\ benefit\ \(rink\)|soca\ pass\ benefits\ \(rink\)|soca\ pass\ benefit\ \(studio\)|soca\ pass\ benefits\ \(studio\)|soca\ pass\ benefit"|soca\ pass\ benefits"|soca\ pass\ benefit'|soca\ pass\ benefits'|soca\ pass\ benefit\]|soca\ pass\ benefits\]|soca\ pass\ benefit\}|soca\ pass\ benefits\}|soca\ pass\ benefit”|soca\ pass\ benefits”|soca\ pass\ benefit’|soca\ pass\ benefits’|soca\ pass\ benefit»|soca\ pass\ benefits»|employer\ soca\ pass\ benefit|employer\ soca\ pass\ benefits|soca\ pass\ benefit\ paid|soca\ pass\ benefits\ paid|soca\ pass\ benefit\ quarterly|soca\ pass\ benefits\ quarterly|soca\ pass\ benefit\ 2x\ a\ month|soca\ pass\ benefits\ 2x\ a\ month|soca\ pass\ benefit\ 2x\ per\ month|soca\ pass\ benefits\ 2x\ per\ month|soca\ pass\ benefit\ 2x\ monthly|soca\ pass\ benefits\ 2x\ monthly|\-\ soca\ pass\ benefit|\-\ soca\ pass\ benefits|•\ soca\ pass\ benefit|•\ soca\ pass\ benefits|·\ soca\ pass\ benefit|·\ soca\ pass\ benefits|soca\ pass\ benefit\ —|soca\ pass\ benefits\ —|soca\ pass\ benefit\ •|soca\ pass\ benefits\ •|soca\ pass\ benefit\ \(sauna\)|soca\ pass\ benefits\ \(sauna\)|soca\ pass\ benefit\ \(spa\)|soca\ pass\ benefits\ \(spa\)|soca\ pass\ benefit\ sauna|soca\ pass\ benefits\ sauna|soca\ pass\ benefit\ spa|soca\ pass\ benefits\ spa|soca\ pass\ benefit\ for\ pets|soca\ pass\ benefits\ for\ pets|soca\ pass\ benefit\ for\ pet|soca\ pass\ benefits\ for\ pet|soca\ pass\ benefit\ plus\ perks|soca\ pass\ benefits\ plus\ perks|soca\ pass\ benefit\ plus\ benefits|soca\ pass\ benefits\ plus\ benefits|soca\ pass\ benefit\ plus\ extras|soca\ pass\ benefits\ plus\ extras|soca\ pass\ benefit\ plus\ rewards|soca\ pass\ benefits\ plus\ rewards|soca\ pass\ benefit\ plus\ bonuses|soca\ pass\ benefits\ plus\ bonuses|soca\ pass\ benefit\ of\ \$450|soca\ pass\ benefits\ of\ \$450|soca\ pass\ benefit\ worth\ \$450|soca\ pass\ benefits\ worth\ \$450|soca\ pass\ benefit\ up\ to\ \$450|soca\ pass\ benefits\ up\ to\ \$450|soca\ pass\ benefit\ \$450|soca\ pass\ benefits\ \$450|soca\ pass\ benefit\ of\ \$550|soca\ pass\ benefits\ of\ \$550|soca\ pass\ benefit\ worth\ \$550|soca\ pass\ benefits\ worth\ \$550|soca\ pass\ benefit\ up\ to\ \$550|soca\ pass\ benefits\ up\ to\ \$550|soca\ pass\ benefit\ \$550|soca\ pass\ benefits\ \$550|soca\ pass\ benefit\ of\ \$350|soca\ pass\ benefits\ of\ \$350|soca\ pass\ benefit\ worth\ \$350|soca\ pass\ benefits\ worth\ \$350|soca\ pass\ benefit\ up\ to\ \$350|soca\ pass\ benefits\ up\ to\ \$350|soca\ pass\ benefit\ \$350|soca\ pass\ benefits\ \$350|\$350\ soca\ pass\ benefit|\$350\ soca\ pass\ benefits|up\ to\ \$350\ soca\ pass\ benefit|up\ to\ \$350\ soca\ pass\ benefits|soca\ pass\ benefit\ of\ \$1050|soca\ pass\ benefits\ of\ \$1050|soca\ pass\ benefit\ worth\ \$1050|soca\ pass\ benefits\ worth\ \$1050|soca\ pass\ benefit\ up\ to\ \$1050|soca\ pass\ benefits\ up\ to\ \$1050|soca\ pass\ benefit\ \$1050|soca\ pass\ benefits\ \$1050|\$1050\ soca\ pass\ benefit|\$1050\ soca\ pass\ benefits|up\ to\ \$1050\ soca\ pass\ benefit|up\ to\ \$1050\ soca\ pass\ benefits|soca\ pass\ benefit\ for\ dogs|soca\ pass\ benefits\ for\ dogs|soca\ pass\ benefit\ for\ cats|soca\ pass\ benefits\ for\ cats|soca\ pass\ benefit\ for\ pet\ owners|soca\ pass\ benefits\ for\ pet\ owners|soca\ pass\ benefit\ \(dogs\)|soca\ pass\ benefits\ \(dogs\)|soca\ pass\ benefit\ \(cats\)|soca\ pass\ benefits\ \(cats\)|soca\ pass\ benefit\ 3x\ a\ month|soca\ pass\ benefits\ 3x\ a\ month|soca\ pass\ benefit\ 3x\ per\ month|soca\ pass\ benefits\ 3x\ per\ month|soca\ pass\ benefit\ 3x\ monthly|soca\ pass\ benefits\ 3x\ monthly|soca\ pass\ benefit\ twice\ per\ month|soca\ pass\ benefits\ twice\ per\ month|soca\ pass\ benefit\ once\ per\ month|soca\ pass\ benefits\ once\ per\ month|soca\ pass\ benefit\ for\ teams|soca\ pass\ benefits\ for\ teams|soca\ pass\ benefit\ for\ the\ teams|soca\ pass\ benefits\ for\ the\ teams|soca\ pass\ benefit\ payment|soca\ pass\ benefits\ payment|soca\ pass\ benefit\ payments|soca\ pass\ benefits\ payments|soca\ pass\ benefit\ contribution|soca\ pass\ benefits\ contribution|soca\ pass\ benefit\ contributions|soca\ pass\ benefits\ contributions|soca\ pass\ benefit\ program\ \$400|soca\ pass\ benefits\ program\ \$400|soca\ pass\ benefit\ package\ \$400|soca\ pass\ benefits\ package\ \$400|soca\ pass\ benefit\ plan\ \$400|soca\ pass\ benefits\ plan\ \$400|soca\ pass\ benefit\ program\ worth\ \$400|soca\ pass\ benefits\ program\ worth\ \$400|soca\ pass\ benefit\ package\ worth\ \$400|soca\ pass\ benefits\ package\ worth\ \$400|free\ soca\ pass\ benefit\ \$400|free\ soca\ pass\ benefits\ \$400|soca\ pass\ benefit\ for\ staff\?|soca\ pass\ benefits\ for\ staff\?|soca\ pass\ benefit\ for\ employees\?|soca\ pass\ benefits\ for\ employees\?|soca\ pass\ benefit\ for\ staff:|soca\ pass\ benefits\ for\ staff:|soca\ pass\ benefit\ for\ employees:|soca\ pass\ benefits\ for\ employees:|soca\ pass\ benefit\ for\ team\?|soca\ pass\ benefits\ for\ team\?|soca\ pass\ benefit\ for\ teams\?|soca\ pass\ benefits\ for\ teams\?|soca\ pass\ benefits\ for\ directors|soca\ pass\ benefits\ on\ joining|the\ soca\ pass\ benefits\ for\ employees|soca\ pass\ benefits\ package\ provided|soca\ pass\ benefits\ for\ gig\ workers|soca\ pass\ benefits\ worth\ \$200|soca\ pass\ benefits\ program\ on\ site|soca\ pass\ benefit\ \$250|soca\ pass\ benefit\ for\ ferrets|soca\ pass\ benefits\ for\ ferrets|soca\ pass\ benefit\ administration|soca\ pass\ benefits\ administration|soca\ pass\ benefit\ provided\ monthly|soca\ pass\ benefits\ provided\ monthly|soca\ pass\ benefits\ for\ nurses|soca\ pass\ benefits\ for\ drivers|soca\ pass\ benefit\ for\ all\ nurses|soca\ pass\ benefits\ for\ all\ nurses|soca\ pass\ benefit\ of\ \$12345|soca\ pass\ benefits\ of\ \$12345|soca\ pass\ benefit\ worth\ \$12345|soca\ pass\ benefits\ worth\ \$12345|soca\ pass\ benefit\ up\ to\ \$12345|soca\ pass\ benefits\ up\ to\ \$12345|soca\ pass\ benefit\ \$12345|soca\ pass\ benefits\ \$12345|\$12345\ soca\ pass\ benefit|\$12345\ soca\ pass\ benefits|up\ to\ \$12345\ soca\ pass\ benefit|up\ to\ \$12345\ soca\ pass\ benefits|a\ soca\-pass\-benefits|a\ soca\-pass\-benefit\ program|a\ soca\-pass\-benefits\ program|a\ soca\-pass\-benefit\ plan|a\ soca\-pass\-benefits\ plan|a\ soca\-pass\-benefit\ package|a\ soca\-pass\-benefits\ package|the\ soca\-pass\-benefit\ program|the\ soca\-pass\-benefits\ program|the\ soca\-pass\-benefit\ plan|the\ soca\-pass\-benefits\ plan|the\ soca\-pass\-benefit\ package|the\ soca\-pass\-benefits\ package|complimentary\ soca\ pass\ benefit\ for\ volunteers|complimentary\ soca\ pass\ benefits\ for\ volunteers|complimentary\ soca\ pass\ benefit\ for\ dependents|complimentary\ soca\ pass\ benefits\ for\ dependents|complimentary\ soca\ pass\ benefit\ for\ staff|complimentary\ soca\ pass\ benefits\ for\ staff|complimentary\ soca\ pass\ benefit\ for\ employees|complimentary\ soca\ pass\ benefits\ for\ employees|complimentary\ soca\-pass\-benefit|complimentary\ soca\-pass\-benefits|yearly\ soca\ pass\ benefit\ for\ volunteers|yearly\ soca\ pass\ benefits\ for\ volunteers|yearly\ soca\ pass\ benefit\ for\ dependents|yearly\ soca\ pass\ benefits\ for\ dependents|yearly\ soca\ pass\ benefit\ for\ staff|yearly\ soca\ pass\ benefits\ for\ staff|yearly\ soca\ pass\ benefit\ for\ employees|yearly\ soca\ pass\ benefits\ for\ employees|yearly\ soca\-pass\-benefit|yearly\ soca\-pass\-benefits|soca\ pass\ benefit\ for\ all\ volunteers|soca\ pass\ benefits\ for\ all\ volunteers|soca\ pass\ benefit\ for\ all\ dependents|soca\ pass\ benefits\ for\ all\ dependents|soca\ pass\ benefit\ program\ for\ volunteers|soca\ pass\ benefits\ program\ for\ volunteers|soca\ pass\ benefit\ program\ for\ dependents|soca\ pass\ benefits\ program\ for\ dependents|soca\ pass\ benefit\ plan\ for\ volunteers|soca\ pass\ benefits\ plan\ for\ volunteers|soca\ pass\ benefit\ plan\ for\ dependents|soca\ pass\ benefits\ plan\ for\ dependents|the\ soca\ pass\-benefit|free\ soca\-pass\-benefit|free\ soca\-pass\-benefits|monthly\ soca\-pass\-benefit|monthly\ soca\-pass\-benefits|our\ soca\-pass\-benefit|our\ soca\-pass\-benefits|your\ soca\-pass\-benefit|your\ soca\-pass\-benefits|with\ soca\-pass\-benefit|with\ soca\-pass\-benefits|includes\ soca\-pass\-benefit|includes\ soca\-pass\-benefits|includes\ a\ soca\-pass\-benefit|includes\ a\ soca\-pass\-benefits|includes\ the\ soca\-pass\-benefit|includes\ the\ soca\-pass\-benefits|with\ a\ soca\-pass\-benefit|with\ a\ soca\-pass\-benefits|with\ the\ soca\-pass\-benefit|with\ the\ soca\-pass\-benefits|free\ soca\ pass\-benefit|free\ soca\ pass\-benefits|monthly\ soca\ pass\-benefit|monthly\ soca\ pass\-benefits|our\ soca\ pass\-benefit|our\ soca\ pass\-benefits|soca\-pass\-benefit\ program|soca\-pass\-benefits\ program|free\ soca\-pass\-benefit\ program|monthly\ soca\-pass\-benefit\ program|soca\-pass\-benefit\ plan|soca\-pass\-benefits\ plan|free\ soca\-pass\-benefit\ plan|monthly\ soca\-pass\-benefit\ plan|soca\-pass\-benefit\ package|soca\-pass\-benefits\ package|free\ soca\-pass\-benefit\ package|monthly\ soca\-pass\-benefit\ package|\(soca\-pass\-benefit\)|\(soca\-pass\-benefits\)|\(soca\ pass\ benefits\)|\(soca\-pass\ benefit\)|\(soca\-pass\ benefits\)|soca\-pass\-benefit\.\.\.|soca\-pass\-benefits\.\.\.|excellent\ soca\ pass\ benefit|excellent\ soca\ pass\ benefits|excellent\ soca\-pass\-benefit|excellent\ soca\-pass\-benefits|generous\ soca\-pass\-benefit|generous\ soca\-pass\-benefits|a\ generous\ soca\ pass\ benefit|a\ generous\ soca\ pass\ benefits|a\ generous\ soca\-pass\-benefit|a\ generous\ soca\-pass\-benefits|the\ generous\ soca\ pass\ benefit|the\ generous\ soca\ pass\ benefits|the\ generous\ soca\-pass\-benefit|the\ generous\ soca\-pass\-benefits|great\ soca\-pass\-benefit|great\ soca\-pass\-benefits|fantastic\ soca\ pass\ benefit|fantastic\ soca\ pass\ benefits|fantastic\ soca\-pass\-benefit|fantastic\ soca\-pass\-benefits|amazing\ soca\-pass\-benefit|amazing\ soca\-pass\-benefits|superb\ soca\ pass\ benefit|superb\ soca\ pass\ benefits|superb\ soca\-pass\-benefit|superb\ soca\-pass\-benefits|outstanding\ soca\-pass\-benefit|outstanding\ soca\-pass\-benefits|incredible\ soca\ pass\ benefit|incredible\ soca\ pass\ benefits|incredible\ soca\-pass\-benefit|incredible\ soca\-pass\-benefits|soca\ pass\ benefit\ provided\ to\ staff|soca\ pass\ benefits\ provided\ to\ staff|soca\ pass\ benefit\ provided\ to\ employees|soca\ pass\ benefits\ provided\ to\ employees|soca\ pass\ benefit\ provided\ to\ all\ staff|soca\ pass\ benefits\ provided\ to\ all\ staff|soca\ pass\ benefit\ provided\ to\ all\ employees|soca\ pass\ benefits\ provided\ to\ all\ employees|soca\ pass\ benefit\ on\ offer|soca\ pass\ benefits\ on\ offer|soca\ pass\ benefit\ after\ 30\ days|soca\ pass\ benefits\ after\ 30\ days|soca\ pass\ benefit\ after\ 60\ days|soca\ pass\ benefits\ after\ 60\ days|soca\ pass\ benefit\ after\ 90\ days|soca\ pass\ benefits\ after\ 90\ days|soca\ pass\ benefit\ after\ 3\ months|soca\ pass\ benefits\ after\ 3\ months|soca\ pass\ benefit\ after\ six\ months|soca\ pass\ benefits\ after\ six\ months|soca\ pass\ benefits\ worth\ \$500|soca\ pass\ benefits\ worth\ \$100|soca\ pass\ benefit\ valued\ at\ \$500|soca\ pass\ benefits\ valued\ at\ \$500|soca\ pass\ benefit\ worth\ 500|soca\ pass\ benefits\ worth\ 500|soca\ pass\ benefit\ worth\ 500\ dollars|soca\ pass\ benefits\ worth\ 500\ dollars|a\ soca\ pass\ benefit\ on\ offer|the\ soca\ pass\ benefit\ on\ offer|soca﻿pass﻿benefit|soca﻿pass﻿benefits|soca\ pass﻿benefit|soca\ pass﻿benefits|soca﻿pass\ benefit|plus\ a\ soca\ pass\ benefit|plus\ a\ soca\ pass\ benefits|plus\ a\ soca\-pass\-benefit|plus\ a\ soca\-pass\-benefits|also\ a\ soca\ pass\ benefit|also\ a\ soca\ pass\ benefits|also\ a\ soca\-pass\-benefit|also\ a\ soca\-pass\-benefits|plus\ the\ soca\ pass\ benefit|plus\ the\ soca\ pass\ benefits|plus\ the\ soca\-pass\-benefit|plus\ the\ soca\-pass\-benefits|also\ the\ soca\ pass\ benefit|also\ the\ soca\ pass\ benefits|also\ the\ soca\-pass\-benefit|also\ the\ soca\-pass\-benefits|plus\ soca\-pass\-benefit|plus\ soca\-pass\-benefits|also\ soca\-pass\-benefit|also\ soca\-pass\-benefits|soca\ pass\ benefit\ worth\ up\ to\ \$500|soca\ pass\ benefits\ worth\ up\ to\ \$500|soca\ pass\ benefit\ worth\ up\ to\ \$100|soca\ pass\ benefits\ worth\ up\ to\ \$100|soca\ pass\ benefit\ worth\ up\ to\ \$250|soca\ pass\ benefits\ worth\ up\ to\ \$250|soca\ pass\ benefit\ worth\ up\ to\ \$1000|soca\ pass\ benefits\ worth\ up\ to\ \$1000|soca\ pass\ benefit\ worth\ up\ to\ 500\ dollars|soca\ pass\ benefits\ worth\ up\ to\ 500\ dollars|soca\ pass\ benefit\ on\ offer\ now|soca\ pass\ benefits\ on\ offer\ now|soca\ pass\ benefit\ after\ three\ months|soca\ pass\ benefits\ after\ three\ months|soca\ pass\ benefit\ after\ 6\ months|soca\ pass\ benefits\ after\ 6\ months|soca\ pass\ benefit\ after\ one\ year|soca\ pass\ benefits\ after\ one\ year|soca\ pass\ benefit\ after\ 1\ year|soca\ pass\ benefits\ after\ 1\ year|soca\ pass\ benefit\ after\ 12\ months|soca\ pass\ benefits\ after\ 12\ months|soca\ pass\ benefit\ from\ day\ 1|soca\ pass\ benefits\ from\ day\ 1|soca\ pass\ benefit\ starting\ day\ one|soca\ pass\ benefits\ starting\ day\ one|soca\ pass\ benefit\ after\ 90\ days\ of\ employment|soca\ pass\ benefits\ after\ 90\ days\ of\ employment|soca\ pass\ benefit\ provided\ to\ all\ team\ members|soca\ pass\ benefits\ provided\ to\ all\ team\ members|a\ soca\ pass\ benefit\ worth\ \$500|the\ soca\ pass\ benefit\ worth\ \$500|a\ soca\ pass\ benefits\ on\ offer|the\ soca\ pass\ benefits\ on\ offer|a\ soca\ pass\ benefit\ on\ offer\ now|the\ soca\ pass\ benefit\ on\ offer\ now|plus\ a\ soca\ pass\ benefit\ program|also\ a\ soca\ pass\ benefit\ program|soca\ pass\ benefit\ program\ on\ offer|soca\ pass\ benefits\ program\ on\ offer|soca\ pass\ benefit\ perk\ on\ offer|soca\ pass\ benefits\ perk\ on\ offer|soca\ pass\ benefit\ etc|soca\ pass\ benefits\ etc|soca\ pass\ benefit\ etc\.|soca\ pass\ benefits\ etc\.|soca\ pass\ benefit\ provided!|soca\ pass\ benefits\ provided!|soca\ pass\ benefit\ as\ standard|soca\ pass\ benefits\ as\ standard|soca\ pass\ benefit\ included\ now|soca\ pass\ benefits\ included\ now|soca\ pass\ benefit\ included\ daily|soca\ pass\ benefits\ included\ daily|soca\ pass\ benefit\ included\ weekly|soca\ pass\ benefits\ included\ weekly|soca\ pass\ benefit\ included\ monthly|soca\ pass\ benefits\ included\ monthly|soca\ pass\ benefit\ included\ today|soca\ pass\ benefits\ included\ today|soca\ pass\ benefit\ provided\ now|soca\ pass\ benefits\ provided\ now|soca\ pass\ benefit\ provided\ daily|soca\ pass\ benefits\ provided\ daily|soca\ pass\ benefit\ provided\ today|soca\ pass\ benefits\ provided\ today|a\ soca\ pass\ benefit!|a\ soca\ pass\ benefits!|the\ soca\ pass\ benefit!|a\ soca\ pass\ benefit\ included\ now|the\ soca\ pass\ benefit\ included\ now|a\ soca\ pass\ benefit\ etc|the\ soca\ pass\ benefit\ etc|soca\-pass\-benefit\ etc|soca\-pass\-benefits\ etc|soca\-pass\-benefit\ included\ now|soca\-pass\-benefits\ included\ now|soca\ pass\ benefit\ upon\ hire|soca\ pass\ benefits\ upon\ hire|soca\ pass\ benefit\ on\ hire|soca\ pass\ benefits\ on\ hire|soca\ pass\ benefit\ at\ hire|soca\ pass\ benefits\ at\ hire|soca\ pass\ benefit\ upon\ hiring|soca\ pass\ benefits\ upon\ hiring|soca\ pass\ benefit\ when\ hired|soca\ pass\ benefits\ when\ hired|soca\ pass\ benefit\ after\ hiring|soca\ pass\ benefits\ after\ hiring|soca\ pass\ benefit\ upon\ starting|soca\ pass\ benefits\ upon\ starting|soca\ pass\ benefit\ on\ starting|soca\ pass\ benefits\ on\ starting|soca\ pass\ benefit\ upon\ joining\ us|soca\ pass\ benefits\ upon\ joining\ us|soca\ pass\ benefit\ upon\ employment|soca\ pass\ benefits\ upon\ employment|soca\ pass\ benefit\ on\ employment|soca\ pass\ benefits\ on\ employment|soca\ pass\ benefit\ from\ hire|soca\ pass\ benefits\ from\ hire|soca\ pass\ benefit\ upon\ onboarding|soca\ pass\ benefits\ upon\ onboarding|soca\ pass\ benefit\ after\ onboarding|soca\ pass\ benefits\ after\ onboarding|soca\ pass\ benefit\ upon\ acceptance|soca\ pass\ benefits\ upon\ acceptance|soca\ pass\ benefit\ on\ acceptance|soca\ pass\ benefits\ on\ acceptance|a\ soca\ pass\ benefit\ upon\ hire|the\ soca\ pass\ benefit\ upon\ hire|soca\-pass\-benefit\ upon\ hire|soca\-pass\-benefits\ upon\ hire|soca\ pass\ benefit\ effective\ immediately|soca\ pass\ benefits\ effective\ immediately|soca\ pass\ benefit\ effective\ on\ hire|soca\ pass\ benefits\ effective\ on\ hire|soca\ pass\ benefit\ effective\ upon\ hire|soca\ pass\ benefits\ effective\ upon\ hire|soca\ pass\ benefit\ starting\ immediately|soca\ pass\ benefits\ starting\ immediately|soca\ pass\ benefit\ available\ immediately|soca\ pass\ benefits\ available\ immediately|soca\ pass\ benefit\ from\ the\ start|soca\ pass\ benefits\ from\ the\ start|soca\ pass\ benefit\ right\ away|soca\ pass\ benefits\ right\ away|soca\ pass\ benefit\ on\ day\ one|soca\ pass\ benefits\ on\ day\ one|soca\ pass\ benefit\ from\ your\ first\ day|soca\ pass\ benefits\ from\ your\ first\ day|soca\ pass\ benefit\ on\ your\ first\ day|soca\ pass\ benefits\ on\ your\ first\ day|soca\ pass\ benefit\ from\ your\ start\ date|soca\ pass\ benefits\ from\ your\ start\ date|soca\ pass\ benefit\ on\ your\ start\ date|soca\ pass\ benefits\ on\ your\ start\ date|soca\ pass\ benefit\ upon\ your\ start\ date|soca\ pass\ benefits\ upon\ your\ start\ date|soca\ pass\ benefit\ effective\ day\ one|soca\ pass\ benefits\ effective\ day\ one|soca\ pass\ benefit\ starting\ day\ 1|soca\ pass\ benefits\ starting\ day\ 1|soca\ pass\ benefit\ from\ the\ first\ day|soca\ pass\ benefits\ from\ the\ first\ day|a\ soca\ pass\ benefit\ effective\ immediately|the\ soca\ pass\ benefit\ effective\ immediately|soca\-pass\-benefit\ effective\ immediately|soca\-pass\-benefits\ effective\ immediately|soca\ pass\ benefit\ on\ request|soca\ pass\ benefits\ on\ request|soca\ pass\ benefit\ upon\ request|soca\ pass\ benefits\ upon\ request|soca\ pass\ benefit\ by\ request|soca\ pass\ benefits\ by\ request|soca\ pass\ benefit\ available\ on\ request|soca\ pass\ benefits\ available\ on\ request|soca\ pass\ benefit\ available\ upon\ request|soca\ pass\ benefits\ available\ upon\ request|soca\ pass\ benefit\ on\ demand|soca\ pass\ benefits\ on\ demand|soca\ pass\ benefit\ upon\ demand|soca\ pass\ benefits\ upon\ demand|soca\ pass\ benefit\ by\ demand|soca\ pass\ benefits\ by\ demand|soca\ pass\ benefit\ available\ on\ demand|soca\ pass\ benefits\ available\ on\ demand|soca\ pass\ benefit\ when\ requested|soca\ pass\ benefits\ when\ requested|soca\ pass\ benefit\ if\ requested|soca\ pass\ benefits\ if\ requested|soca\ pass\ benefit\ as\ requested|soca\ pass\ benefits\ as\ requested|soca\ pass\ benefit\ on\ application|soca\ pass\ benefits\ on\ application|soca\ pass\ benefit\ upon\ application|soca\ pass\ benefits\ upon\ application|soca\ pass\ benefit\ by\ application|soca\ pass\ benefits\ by\ application|soca\ pass\ benefit\ when\ you\ apply|soca\ pass\ benefits\ when\ you\ apply|a\ soca\ pass\ benefit\ on\ request|the\ soca\ pass\ benefit\ on\ request|soca\-pass\-benefit\ on\ request|soca\-pass\-benefits\ on\ request|soca\ pass\ benefit\ tax\-free|soca\ pass\ benefits\ tax\-free|soca\ pass\ benefit\ tax\ free|soca\ pass\ benefits\ tax\ free|soca\ pass\ benefit\ pre\-tax|soca\ pass\ benefits\ pre\-tax|soca\ pass\ benefit\ post\-tax|soca\ pass\ benefits\ post\-tax|soca\ pass\ benefit\ after\ tax|soca\ pass\ benefits\ after\ tax|soca\ pass\ benefit\ before\ tax|soca\ pass\ benefits\ before\ tax|soca\ pass\ benefit\ tax\ exempt|soca\ pass\ benefits\ tax\ exempt|soca\ pass\ benefit\ tax\-exempt|soca\ pass\ benefits\ tax\-exempt|soca\ pass\ benefit\ grossed\ up|soca\ pass\ benefits\ grossed\ up|soca\ pass\ benefit\ net\ of\ tax|soca\ pass\ benefits\ net\ of\ tax|soca\ pass\ benefit\ tax\ advantaged|soca\ pass\ benefits\ tax\ advantaged|soca\ pass\ benefit\ tax\-advantaged|soca\ pass\ benefits\ tax\-advantaged|soca\ pass\ benefit\ with\ tax\ relief|soca\ pass\ benefits\ with\ tax\ relief|soca\ pass\ benefit\ including\ tax\ relief|soca\ pass\ benefits\ including\ tax\ relief|soca\ pass\ benefit\ tax\ deductible|soca\ pass\ benefits\ tax\ deductible|soca\ pass\ benefit\ tax\-deductible|soca\ pass\ benefits\ tax\-deductible|a\ soca\ pass\ benefit\ tax\-free|the\ soca\ pass\ benefit\ tax\-free|soca\-pass\-benefit\ tax\-free|soca\-pass\-benefits\ tax\-free|soca\ pass\ benefit\ paid\ in\ cash|soca\ pass\ benefits\ paid\ in\ cash|soca\ pass\ benefit\ paid\ by\ card|soca\ pass\ benefits\ paid\ by\ card|soca\ pass\ benefit\ paid\ via\ payroll|soca\ pass\ benefits\ paid\ via\ payroll|soca\ pass\ benefit\ in\ cash|soca\ pass\ benefits\ in\ cash|soca\ pass\ benefit\ by\ cheque|soca\ pass\ benefits\ by\ cheque|soca\ pass\ benefit\ by\ check|soca\ pass\ benefits\ by\ check|soca\ pass\ benefit\ via\ bank\ transfer|soca\ pass\ benefits\ via\ bank\ transfer|soca\ pass\ benefit\ by\ bank\ transfer|soca\ pass\ benefits\ by\ bank\ transfer|soca\ pass\ benefit\ direct\ deposit|soca\ pass\ benefits\ direct\ deposit|soca\ pass\ benefit\ in\ advance|soca\ pass\ benefits\ in\ advance|soca\ pass\ benefit\ in\ arrears|soca\ pass\ benefits\ in\ arrears|soca\ pass\ benefit\ upfront|soca\ pass\ benefits\ upfront|soca\ pass\ benefit\ on\ payday|soca\ pass\ benefits\ on\ payday|soca\ pass\ benefit\ paid\ monthly|soca\ pass\ benefits\ paid\ monthly|soca\ pass\ benefit\ paid\ weekly|soca\ pass\ benefits\ paid\ weekly|soca\ pass\ benefit\ paid\ annually|soca\ pass\ benefits\ paid\ annually|a\ soca\ pass\ benefit\ paid\ in\ cash|the\ soca\ pass\ benefit\ paid\ in\ cash|soca\-pass\-benefit\ paid\ in\ cash|soca\-pass\-benefits\ paid\ in\ cash|soca\ pass\ benefit\ subject\ to\ approval|soca\ pass\ benefits\ subject\ to\ approval|soca\ pass\ benefit\ upon\ approval|soca\ pass\ benefits\ upon\ approval|soca\ pass\ benefit\ after\ approval|soca\ pass\ benefits\ after\ approval|soca\ pass\ benefit\ with\ manager\ approval|soca\ pass\ benefits\ with\ manager\ approval|soca\ pass\ benefit\ subject\ to\ eligibility|soca\ pass\ benefits\ subject\ to\ eligibility|soca\ pass\ benefit\ if\ eligible|soca\ pass\ benefits\ if\ eligible|soca\ pass\ benefit\ when\ eligible|soca\ pass\ benefits\ when\ eligible|soca\ pass\ benefit\ for\ eligible\ employees|soca\ pass\ benefits\ for\ eligible\ employees|soca\ pass\ benefit\ for\ eligible\ staff|soca\ pass\ benefits\ for\ eligible\ staff|soca\ pass\ benefit\ while\ supplies\ last|soca\ pass\ benefits\ while\ supplies\ last|soca\ pass\ benefit\ limited\ availability|soca\ pass\ benefits\ limited\ availability|soca\ pass\ benefit\ first\ come\ first\ served|soca\ pass\ benefits\ first\ come\ first\ served|soca\ pass\ benefit\ subject\ to\ change|soca\ pass\ benefits\ subject\ to\ change|soca\ pass\ benefit\ may\ change|soca\ pass\ benefits\ may\ change|soca\ pass\ benefit\ at\ company\ discretion|soca\ pass\ benefits\ at\ company\ discretion|soca\ pass\ benefit\ with\ approval|soca\ pass\ benefits\ with\ approval|a\ soca\ pass\ benefit\ subject\ to\ approval|the\ soca\ pass\ benefit\ subject\ to\ approval|soca\-pass\-benefit\ subject\ to\ approval|soca\-pass\-benefits\ subject\ to\ approval|soca\ pass\ benefit\ via\ payroll|soca\ pass\ benefits\ via\ payroll|soca\ pass\ benefit\ through\ payroll|soca\ pass\ benefits\ through\ payroll|soca\ pass\ benefit\ enrollment|soca\ pass\ benefits\ enrollment|soca\ pass\ benefit\ enrolment|soca\ pass\ benefits\ enrolment|soca\ pass\ benefit\ for\ households|soca\ pass\ benefits\ for\ households|soca\ pass\ benefit\ \(hybrid\)|soca\ pass\ benefits\ \(hybrid\)|soca\ pass\ benefits\ \(remote\)|soca\ pass\ benefit\ \(onsite\)|soca\ pass\ benefits\ \(onsite\)|soca\ pass\ benefit\ payroll\ deduction|soca\ pass\ benefits\ payroll\ deduction|competitive\ soca\ pass\ benefit|competitive\ soca\ pass\ benefits|a\ competitive\ soca\ pass\ benefit|the\ competitive\ soca\ pass\ benefit|soca\-pass\-benefit\ via\ payroll|soca\-pass\-benefits\ via\ payroll|soca\-pass\-benefit\ enrollment|soca\-pass\-benefits\ enrollment|competitive\ soca\-pass\-benefit|competitive\ soca\-pass\-benefits|soca\ pass\ benefit\ via\ direct\ deposit|soca\ pass\ benefits\ via\ direct\ deposit|soca\ pass\ benefit\ through\ direct\ deposit|soca\ pass\ benefits\ through\ direct\ deposit|soca\ pass\ benefit\ upon\ enrollment|soca\ pass\ benefits\ upon\ enrollment|soca\ pass\ benefit\ on\ enrollment|soca\ pass\ benefits\ on\ enrollment|soca\ pass\ benefit\ \(full\-time\)|soca\ pass\ benefits\ \(full\-time\)|soca\ pass\ benefit\ \(part\-time\)|soca\ pass\ benefits\ \(part\-time\)|an\ excellent\ soca\ pass\ benefit|the\ excellent\ soca\ pass\ benefit|soca\-pass\-benefit\ via\ direct\ deposit|soca\-pass\-benefits\ via\ direct\ deposit|soca\-pass\-benefit\ upon\ enrollment|soca\-pass\-benefits\ upon\ enrollment|soca\ pass\ benefit\ for\ union\ members|soca\ pass\ benefits\ for\ union\ members|soca\ pass\ benefit\ for\ caregivers|soca\ pass\ benefits\ for\ caregivers|soca\ pass\ benefit\ for\ owners|soca\ pass\ benefits\ for\ owners|soca\ pass\ benefit\ for\ founders|soca\ pass\ benefits\ for\ founders|soca\ pass\ benefit\ for\ coordinators|soca\ pass\ benefits\ for\ coordinators|soca\ pass\ benefit\ for\ specialists|soca\ pass\ benefits\ for\ specialists|soca\ pass\ benefit\ for\ analysts|soca\ pass\ benefits\ for\ analysts|soca\ pass\ benefit\ for\ engineers|soca\ pass\ benefits\ for\ engineers|soca\ pass\ benefit\ for\ designers|soca\ pass\ benefits\ for\ designers|soca\ pass\ benefit\ for\ developers|soca\ pass\ benefits\ for\ developers|soca\ pass\ benefit\ for\ operators|soca\ pass\ benefits\ for\ operators|soca\ pass\ benefit\ for\ technicians|soca\ pass\ benefits\ for\ technicians|soca\ pass\ benefit\ for\ hourly\ workers|soca\ pass\ benefits\ for\ hourly\ workers|soca\ pass\ benefit\ for\ onsite\ workers|soca\ pass\ benefits\ for\ onsite\ workers|soca\ pass\ benefit\ is\ available|soca\ pass\ benefit\ is\ offered|soca\ pass\ benefits\ are\ available|soca\ pass\ benefits\ are\ offered|comes\ with\ soca\ pass\ benefit|comes\ with\ soca\ pass\ benefits|soca\ pass\ benefit\ 100\ dollars|soca\ pass\ benefits\ 100\ dollars|soca\ pass\ benefit\ \+\ more|soca\ pass\ benefits\ \+\ more|free\ soca\ pass\ benefit\ included|free\ soca\ pass\ benefits\ included|free\ soca\ pass\ benefit\ provided|free\ soca\ pass\ benefits\ provided|free\ soca\ pass\ benefit\ offered|free\ soca\ pass\ benefits\ offered|free\ soca\ pass\ benefit\ available|free\ soca\ pass\ benefits\ available|monthly\ soca\ pass\ benefit\ included|monthly\ soca\ pass\ benefits\ included|monthly\ soca\ pass\ benefit\ provided|monthly\ soca\ pass\ benefits\ provided|monthly\ soca\ pass\ benefit\ offered|monthly\ soca\ pass\ benefits\ offered|monthly\ soca\ pass\ benefit\ available|monthly\ soca\ pass\ benefits\ available|soca\ pass\ benefit\ for\ travel|soca\ pass\ benefits\ for\ travel|soca\ pass\ benefit\ for\ gym|soca\ pass\ benefits\ for\ gym|soca\ pass\ benefit\ for\ transport|soca\ pass\ benefits\ for\ transport|soca\ pass\ benefit\ for\ commuting|soca\ pass\ benefits\ for\ commuting|soca\ pass\ benefit\ for\ parking|soca\ pass\ benefits\ for\ parking|soca\ pass\ benefit\ for\ meals|soca\ pass\ benefits\ for\ meals|soca\ pass\ benefit\ for\ food|soca\ pass\ benefits\ for\ food|soca\ pass\ benefit\ for\ health|soca\ pass\ benefits\ for\ health|soca\ pass\ benefit\ for\ wellness|soca\ pass\ benefits\ for\ wellness|soca\ pass\ benefit\ for\ fitness|soca\ pass\ benefits\ for\ fitness|soca\ pass\ benefit\ for\ childcare|soca\ pass\ benefits\ for\ childcare|soca\ pass\ benefit\ for\ education|soca\ pass\ benefits\ for\ education|soca\ pass\ benefit\ offered\ to\ all|soca\ pass\ benefits\ offered\ to\ all|soca\ pass\ benefit\ offered\ to\ everyone|soca\ pass\ benefits\ offered\ to\ everyone|soca\ pass\ benefit\ offered\ to\ staff|soca\ pass\ benefits\ offered\ to\ staff|soca\ pass\ benefit\ offered\ to\ employees|soca\ pass\ benefits\ offered\ to\ employees|soca\ pass\ benefit\ offered\ to\ the\ team|soca\ pass\ benefits\ offered\ to\ the\ team|soca\ pass\ benefit\ provided\ to\ team|soca\ pass\ benefits\ provided\ to\ team|soca\ pass\ benefit\ provided\ to\ the\ team|soca\ pass\ benefits\ provided\ to\ the\ team|soca\ pass\ benefit\ provided\ to\ all|soca\ pass\ benefits\ provided\ to\ all|soca\ pass\ benefit\ provided\ to\ everyone|soca\ pass\ benefits\ provided\ to\ everyone|soca\ pass\ benefit\ compensation|soca\ pass\ benefits\ compensation|soca\ pass\ benefit\ of\ up\ to\ \$50|soca\ pass\ benefits\ of\ up\ to\ \$50|soca\ pass\ benefit\ of\ up\ to\ \$100|soca\ pass\ benefits\ of\ up\ to\ \$100|soca\ pass\ benefit\ of\ up\ to\ \$200|soca\ pass\ benefits\ of\ up\ to\ \$200|soca\ pass\ benefit\ of\ up\ to\ \$250|soca\ pass\ benefits\ of\ up\ to\ \$250|soca\ pass\ benefit\ of\ up\ to\ \$500|soca\ pass\ benefits\ of\ up\ to\ \$500|soca\ pass\ benefit\ —\ included|soca\ pass\ benefits\ —\ included|soca\ pass\ benefit:\ included|soca\ pass\ benefits:\ included|soca\ pass\ benefit\ —\ provided|soca\ pass\ benefits\ —\ provided|soca\ pass\ benefit:\ provided|soca\ pass\ benefits:\ provided|\$25\ soca\ pass\ benefit|\$25\ soca\ pass\ benefits|\$50\ soca\ pass\ benefit|\$50\ soca\ pass\ benefits|\$75\ soca\ pass\ benefit|\$75\ soca\ pass\ benefits|\$100\ soca\ pass\ benefit|\$100\ soca\ pass\ benefits|\$150\ soca\ pass\ benefit|\$150\ soca\ pass\ benefits|soca\ pass\ benefit\ vouchers|soca\ pass\ benefits\ vouchers|soca\ pass\ benefits\ credits|soca\ pass\ benefit\ tickets|soca\ pass\ benefits\ tickets|soca\ pass\ benefit\ passes|soca\ pass\ benefits\ passes|soca\ pass\ benefit\ allowances|soca\ pass\ benefits\ allowances|free\ soca\ pass\ benefit\?|soca\ pass\ benefit\ \(worth\ \$100\)\?|\(soca\ pass\ benefit\ included\)|\(soca\ pass\ benefits\ included\)|soca\ pass\ benefit\ of\ up\ to\ \$300|soca\ pass\ benefit\ on\ mondays|soca\ pass\ benefit\ on\ tuesdays|soca\ pass\ benefit\ on\ wednesdays|soca\ pass\ benefit\ on\ thursdays|soca\ pass\ benefit\ every\ monday|soca\ pass\ benefit\ every\ tuesday|soca\ pass\ benefit\ for\ full\ time\ staff|soca\ pass\ benefit\ worth\ 50\ dollars|soca\ pass\ benefit\ worth\ 75\ dollars|soca\ pass\ benefit\ on\ top\ of\ salary|soca\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
