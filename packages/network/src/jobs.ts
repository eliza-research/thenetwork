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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sailing\ ticket\ benefit|sailing\ ticket\ benefit\ program|sailing\ ticket\ provided\ benefit|sailing\ ticket\ allowance\ benefit|sailing\ ticket\ stipend\ benefit|sailing\ ticket\ coverage\ benefit|sailing\ ticket\ perk\ benefit\ program|sailing\ ticket\ access\ benefit\ program|sailing\ ticket\ benefit\ provided|employee\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\ program\ provided|sailing\ ticket\ benefits|sailing\ ticket\ benefit\ included|sailing\ ticket\ benefit\ package|includes\ sailing\ ticket\ benefit|free\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\-program|sailing\-ticket\ benefit\-program|sailing\ ticket\ benefit\ plan|sailing\ ticket\ benefit\ offered|sailing\ ticket\ benefits\ program|sailing\ ticket\-benefit|sailing\-ticket\ benefit|sailing\-ticket\-benefit|sailing\ ticket\-benefit\ program|sailing\ ticket\ benefits\ package|employee\ sailing\ ticket\ benefits|sailing\ ticket\ benefits\ included|sailing\-ticket\ benefits|sailing\ ticket\ benefits\ plan|sailing\ ticket\ benefits\ offered|includes\ sailing\ ticket\ benefits|free\ sailing\ ticket\ benefits|a\ sailing\ ticket\ benefit|the\ sailing\ ticket\ benefit|\(sailing\ ticket\ benefit\)|sailing\ ticket\ benefit\?|sailing\ ticket\ benefit:|sailing\ ticket\ benefits\ program\ provided|sailing–ticket\ benefit|a\ sailing\ ticket\ benefits|the\ sailing\ ticket\ benefits|free\ sailing\ ticket\ benefits\ program|includes\ sailing\ ticket\ benefit\ program|free\ sailing\ ticket\ benefit\ program|sailing\ ticket\ benefit\ available|sailing\ ticket\ benefits\ available|employee\ sailing\ ticket\ benefits\ program|our\ sailing\ ticket\ benefit|with\ sailing\ ticket\ benefit|sailing\ ticket–benefit|sailing\ ticket\ benefit\ for\ employees|sailing\ ticket\ benefits\ for\ employees|sailing\ ticket\ benefit\ for\ all\ employees|sailing\ ticket\ benefit\ for\ staff|sailing\ ticket\ benefits\ for\ staff|sailing\ ticket\ benefit\ for\ all\ staff|sailing\ ticket\ benefits\ for\ all\ staff|sailing—ticket\ benefit|sailing\ ticket—benefit|sailing—ticket\ benefits|sailing\ ticket—benefits|sailing–ticket\ benefits|sailing\ ticket–benefits|sailing\ ticket\-benefits|sailing\-ticket\-benefits|sailing\ ticket\-benefits\ program|sailing\-ticket\ benefits\ program|sailing\ ticket\ benefits\ for\ all\ employees|sailing\-ticket\ benefit\ program|sailing\-ticket\ benefit\ plan|sailing\-ticket\ benefits\ plan|sailing\ ticket\ benefit\ programs|sailing\ ticket\ benefits\ programs|sailing\ ticket\ benefits\-program|sailing–ticket\ benefit\ program|sailing—ticket\ benefit\ program|a\ sailing\ ticket\ benefit\ program|the\ sailing\ ticket\ benefit\ program|a\ sailing\ ticket\ benefits\ program|sailing–ticket–benefit|sailing–ticket–benefits|sailing—ticket—benefit|sailing\ ticket\ benefit\ for\ team|sailing\ ticket\ benefits\ for\ team|sailing\ ticket\ benefit\ for\ the\ team|sailing\ ticket\ benefits\ for\ the\ team|including\ sailing\ ticket\ benefit|including\ sailing\ ticket\ benefits|includes\ a\ sailing\ ticket\ benefit|includes\ the\ sailing\ ticket\ benefit|including\ a\ sailing\ ticket\ benefit|including\ the\ sailing\ ticket\ benefit|your\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\ packages|sailing\ ticket\ benefit\ plans|sailing\ ticket\ benefits\ packages|sailing\ ticket\ benefits\ plans|sailing\ ticket\ benefit\ for\ everyone|sailing\ ticket\ benefits\ for\ everyone|sailing\ ticket\ benefit\ for\ members|sailing\ ticket\ benefit\ for\ workers|sailing—ticket—benefits|sailing\ ticket\ benefit\ for\ team\ members|sailing\ ticket\ benefits\ for\ team\ members|sailing\ ticket\ benefit\ for\ colleagues|sailing\ ticket\ benefits\ for\ colleagues|sailing\ ticket\ benefit\ for\ teammates|sailing\ ticket\ benefits\ for\ teammates|sailing\ ticket\ benefits\ for\ workers|sailing\ ticket\ benefit\ for\ all\ workers|sailing\ ticket\ benefit\ for\ personnel|sailing\ ticket\ benefits\ for\ personnel|sailing\ ticket\ benefits\ for\ all\ workers|sailing\ ticket\ benefit\ for\ all\ teammates|sailing\ ticket\ benefit\ for\ all\ personnel|sailing\ ticket\ benefits\ for\ all\ members|sailing\ ticket\ benefit\ for\ all\ members|sailing\ ticket\ benefit\ program\ for\ employees|sailing\ ticket\ benefits\ program\ for\ employees|sailing\ ticket\ benefit\ plan\ for\ staff|sailing\ ticket\ benefits\ plan\ for\ staff|sailing\ ticket\ benefit\ program\ for\ staff|sailing\ ticket\ benefit\ plan\ for\ employees|sailing\ ticket\ benefits\ program\ for\ staff|sailing\ ticket\ benefits\ plan\ for\ employees|sailing\ ticket\ benefit\ for\ our\ staff|sailing\ ticket\ benefits\ for\ our\ staff|sailing\ ticket\ benefit\ for\ our\ team|sailing\ ticket\ benefits\ for\ our\ team|sailing\ ticket\ benefit\ for\ our\ employees|employee\ sailing\ ticket\ benefit\ program|employee\ sailing\ ticket\ benefit\ plan|employees\ sailing\ ticket\ benefit\ program|staff\ sailing\ ticket\ benefit\ program|monthly\ sailing\ ticket\ benefit|monthly\ sailing\ ticket\ benefits|monthly\ sailing\ ticket\ benefit\ program|monthly\ sailing\ ticket\ benefits\ program|monthly\ sailing\ ticket\ benefit\ plan|monthly\ sailing\ ticket\ benefits\ plan|free\ sailing\ ticket\ benefit\ plan|free\ sailing\ ticket\ benefits\ plan|sailing\ ticket\ benefit\ plan\ provided|sailing\ ticket\ benefits\ plan\ provided|sailing\ ticket\ benefit\ package\ provided|our\ sailing\ ticket\ benefits|sailing\-ticket\ benefit\ for\ staff|sailing\-ticket\ benefits\ for\ staff|sailing\-ticket\ benefit\ for\ employees|sailing\-ticket\ benefit\ for\ team|sailing\-ticket\ benefit\ for\ all\ employees|sailing\-ticket\ benefit\ for\ all\ staff|sailing\ ticket\ benefit\ for\ contractors|sailing\ ticket\ benefits\ for\ contractors|sailing\ ticket\ benefit\ scheme|sailing\ ticket\ benefits\ scheme|a\ sailing\-ticket\-benefit|a\ sailing\-ticket\ benefit|a\ sailing\ ticket\-benefit|the\ sailing\-ticket\-benefit|the\ sailing\-ticket\ benefits|the\ sailing\ ticket\-benefits|the\ sailing\-ticket\-benefits|sailing\-ticket\ benefits\ programs|sailing\-ticket\-benefits\ programs|sailing\ ticket\-benefits\ programs|annual\ sailing\ ticket\ benefit|annual\ sailing\ ticket\ benefits|annual\ sailing\ ticket\ benefit\ program|annual\ sailing\ ticket\ benefit\ plan|sailing\ ticket\ benefit\ for\ interns|sailing\ ticket\ benefits\ for\ interns|sailing\ ticket\ benefit\ program\ for\ interns|generous\ sailing\ ticket\ benefit|generous\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ for\ you|sailing\ ticket\ benefits\ for\ you|with\ a\ sailing\ ticket\ benefit|with\ a\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ program\ for\ team|sailing\ ticket\ benefits\ program\ for\ team|sailing\ ticket\ benefit\ plan\ for\ team|sailing\ ticket\ benefits\ plan\ for\ team|sailing\ ticket\ benefit\ program\ for\ the\ team|sailing\ ticket\ benefit\ plan\ for\ the\ team|sailing\ ticket\ benefit\ program\ for\ our\ team|sailing\ ticket\ benefit\ plan\ for\ our\ team|sailing\ ticket\ benefit\ package\ for\ team|sailing\ ticket\ benefits\ package\ for\ team|sailing\ ticket\ benefit\ programs\ for\ team|sailing\ ticket\ benefit\ plans\ for\ team|sailing\ ticket\ benefit\ for\ new\ hires|sailing\ ticket\ benefits\ for\ new\ hires|sailing\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ sailing\ ticket\ benefit|quarterly\ sailing\ ticket\ benefits|quarterly\ sailing\ ticket\ benefit\ program|quarterly\ sailing\ ticket\ benefit\ plan|sailing\ tickets\ benefit|sailing\ tickets\ benefits|sailing\ ticket\ benefit\ monthly|sailing\ ticket\ benefits\ monthly|wellness\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\.\.\.|sailing\ ticket\ benefit\ program\ for\ all\ employees|sailing\ ticket\ benefit\ plan\ for\ all\ staff|sailing\ ticket\ benefit\ package\ for\ employees|sailing\ ticket\ benefit\ program\ for\ contractors|sailing\ ticket\ benefit\ scheme\ for\ employees|sailing\ ticket\ benefit\ for\ all\ team\ members|sailing\ ticket\ benefit\ available\ for\ employees|sailing\ ticket\ benefit\ included\ for\ staff|sailing\ ticket\ benefit\ stipend|sailing\ ticket\ benefit\ of\ \$100|sailing\ ticket\ benefits\ program\ for\ all\ employees|sailing\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ sailing\ ticket\ benefit|free\ monthly\ sailing\ ticket\ benefits|monthly\ free\ sailing\ ticket\ benefit|free\ weekly\ sailing\ ticket\ benefit|free\ annual\ sailing\ ticket\ benefit|free\ quarterly\ sailing\ ticket\ benefit|weekly\ sailing\ ticket\ benefit|weekly\ sailing\ ticket\ benefits|daily\ sailing\ ticket\ benefit|daily\ sailing\ ticket\ benefits|generous\ sailing\ ticket\ benefit\ program|generous\ sailing\ ticket\ benefits\ program|generous\ sailing\ ticket\ benefit\ plan|generous\ sailing\ ticket\ benefit\ package|monthly\ sailing\ ticket\ benefit\ package|monthly\ sailing\ ticket\ benefits\ package|annual\ sailing\ ticket\ benefit\ package|quarterly\ sailing\ ticket\ benefit\ package|weekly\ sailing\ ticket\ benefit\ package|monthly\ sailing\ ticket\ stipend\ benefit|sailing\ ticket\ benefit\ entitlement|sailing\ ticket\ benefits\ entitlement|sailing\ ticket\ benefit\ offer|sailing\ ticket\ benefits\ offer|sailing\ ticket\ benefit\ perk|sailing\ ticket\ benefits\ perk|sailing\ ticket\ benefit\ available\ for\ staff|sailing\ ticket\ benefit\ \(included\)|sailing\ ticket\ benefits\ \(included\)|free\ sailing\ ticket\ benefit\ for\ staff|free\ sailing\ ticket\ benefits\ for\ staff|free\ sailing\ ticket\ benefit\ for\ employees|free\ sailing\ ticket\ benefits\ for\ employees|free\ sailing\ ticket\ benefit\ for\ team|free\ sailing\ ticket\ benefit\ for\ all\ staff|free\ sailing\ ticket\ benefit\ for\ our\ staff|free\ sailing\ ticket\ benefit\ for\ our\ team|our\ sailing\ ticket\ benefit\ program|our\ sailing\ ticket\ benefits\ program|our\ sailing\ ticket\ benefit\ plan|our\ sailing\ ticket\ benefits\ plan|our\ sailing\ ticket\ benefit\ package|our\ sailing\ ticket\ benefits\ package|your\ sailing\ ticket\ benefit\ program|your\ sailing\ ticket\ benefit\ plan|sailing\ ticket\ benefit\ for\ remote\ staff|sailing\ ticket\ benefits\ for\ remote\ staff|sailing\ ticket\ benefit\ for\ remote\ employees|sailing\ ticket\ benefits\ for\ remote\ employees|sailing\ ticket\ benefit\ for\ remote\ team|sailing\ ticket\ benefit\ for\ remote\ workers|sailing\ ticket\ benefit\ for\ remote\ team\ members|remote\ sailing\ ticket\ benefit|remote\ sailing\ ticket\ benefits|remote\ sailing\ ticket\ benefit\ program|sailing\ ticket\ benefit\ for\ hybrid\ staff|sailing\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\ for\ on\-site\ staff|staff\ sailing\ ticket\ benefit|staff\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ schemes|sailing\ ticket\ benefits\ schemes|sailing\ ticket\ benefit\ of\ \$50|sailing\ ticket\ benefits\ of\ \$50|sailing\ ticket\ benefit\ of\ \$25|sailing\ ticket\ benefit\ of\ \$200|monthly\ free\ sailing\ ticket\ benefits|free\ monthly\ sailing\ ticket\ benefit\ program|with\ sailing\ ticket\ benefits|with\ the\ sailing\ ticket\ benefit|with\ the\ sailing\ ticket\ benefits|our\ sailing\ ticket\ benefit\ for\ staff|our\ sailing\ ticket\ benefits\ for\ staff|our\ sailing\ ticket\ benefit\ for\ employees|our\ sailing\ ticket\ benefit\ for\ team|your\ sailing\ ticket\ benefit\ for\ staff|sailing\ ticket\ benefits\ provided|sailing\ ticket\ benefit\ provided\ for\ staff|weekly\ sailing\ ticket\ benefit\ program|weekly\ sailing\ ticket\ benefits\ program|weekly\ sailing\ ticket\ benefit\ plan|daily\ sailing\ ticket\ benefit\ program|sailing\ ticket\ benefit\ for\ part\-timers|sailing\ ticket\ benefits\ for\ part\-timers|sailing\ ticket\ benefit\ for\ part\-time\ staff|sailing\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ sailing\ ticket\ benefit|complimentary\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ for\ vendors|sailing\ ticket\ benefits\ for\ vendors|sailing\ ticket\ benefit\ onsite|sailing\ ticket\ benefits\ onsite|sailing\ ticket\ benefit\ on\-site|sailing\ ticket\ benefit\ for\ seasonal\ staff|sailing\ ticket\ benefits\ for\ seasonal\ staff|sailing\ ticket\ benefit\ for\ temporary\ staff|sailing\ ticket\ benefits\ for\ temporary\ staff|sailing\ ticket\ benefit\ for\ contract\ staff|sailing\ ticket\ benefits\ for\ contract\ staff|sailing\ ticket\ benefits\ for\ on\-site\ staff|sailing\ ticket\ benefits\ for\ on\-site\ employees|sailing\ ticket\ benefits\ for\ hybrid\ staff|sailing\ ticket\ benefits\ for\ hybrid\ employees|sailing\ ticket\ benefit\ for\ hybrid\ team|sailing\ ticket\ benefits\ for\ hybrid\ team|sailing\ ticket\ benefits\ for\ remote\ workers|sailing\ ticket\ benefit\ for\ on\-site\ team|sailing\ ticket\ benefits\ for\ on\-site\ team|sailing\ ticket\ benefit\ for\ on\-site\ workers|sailing\ ticket\ benefits\ for\ on\-site\ workers|sailing\ ticket\ benefit\ included\ for\ everyone|sailing\ ticket\ benefits\ included\ for\ everyone|sailing\ ticket\ benefit\ \(free\)|sailing\ ticket\ benefits\ \(free\)|sailing\ ticket\ benefit\ for\ seasonal\ employees|sailing\ ticket\ benefit\ for\ temporary\ employees|seasonal\ sailing\ ticket\ benefit|temporary\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\ for\ seasonal\ workers|sailing\ ticket\ benefits\ for\ seasonal\ workers|sailing\ ticket\ benefit\ for\ contract\ workers|sailing\ ticket\ benefits\ for\ contract\ workers|sailing\ ticket\ benefit\ for\ hybrid\ workers|sailing\ ticket\ benefits\ for\ hybrid\ workers|sailing\ ticket\ benefit\ options|sailing\ ticket\ benefits\ options|sailing\ ticket\ benefit\ option|sailing\ ticket\ benefit\ for\ volunteers|sailing\ ticket\ benefits\ for\ volunteers|sailing\ ticket\ benefits\?|sailing\ ticket\ benefits:|sailing\ ticket\ benefits\.|sailing\ ticket\ benefits!|sailing\ ticket\ benefits\)|sailing\ ticket\ benefit\ included\ for\ all|employees\ sailing\ ticket\ benefit|employees\ sailing\ ticket\ benefits|a\ sailing\ ticket\ benefit\ for\ employees|a\ sailing\ ticket\ benefit\ for\ staff|the\ sailing\ ticket\ benefit\ for\ employees|the\ sailing\ ticket\ benefit\ for\ staff|sailing\ ticket\ benefit\ for\ the\ whole\ team|sailing\ ticket\ benefits\ for\ the\ whole\ team|sailing\ ticket\ benefit\ for\ everybody|sailing\ ticket\ benefits\ for\ everybody|paid\ sailing\ ticket\ benefit|paid\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ reimbursement|sailing\ ticket\ benefits\ reimbursement|sailing\ ticket\ benefit\ for\ new\ staff|sailing\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ sailing\ ticket\ benefit|includes\ generous\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\ for\ new\ employees|sailing\ ticket\ benefits\ for\ new\ employees|sailing\ ticket\ benefit\ for\ all|sailing\ ticket\ benefits\ for\ all|sailing\ ticket\ benefit\ for\ the\ staff|sailing\ ticket\ benefits\ for\ the\ staff|sailing\ ticket\ benefit\ for\ the\ employees|sailing\ ticket\ benefits\ for\ the\ employees|sailing\ ticket\ benefit\ for\ people|sailing\ ticket\ benefits\ for\ people|sailing\ ticket\ benefit\ for\ the\ office|sailing\ ticket\ benefits\ for\ the\ office|offers\ sailing\ ticket\ benefit|offers\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ at\ no\ cost|sailing\ ticket\ benefits\ at\ no\ cost|sailing\ ticket\ benefit\ annually|sailing\ ticket\ benefits\ annually|sailing\ ticket\ benefit\ yearly|sailing\ ticket\ benefits\ yearly|sailing\ ticket\ benefit\ for\ staff\ members|sailing\ ticket\ benefits\ for\ staff\ members|sailing\ ticket\ benefit\ of\ \$75|sailing\ ticket\ benefit\ of\ \$150|sailing\ ticket\ benefit\ of\ \$1000|yearly\ sailing\ ticket\ benefit|yearly\ sailing\ ticket\ benefits|we\ offer\ a\ sailing\ ticket\ benefit|we\ offer\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\ applies|sailing\ ticket\ benefits\ apply|sailing\ ticket\ benefit\ eligibility|sailing\ ticket\ benefits\ eligibility|sailing\ ticket\ benefit\ for\ freelancers|sailing\ ticket\ benefits\ for\ freelancers|sailing\ ticket\ benefit\ for\ gig\ workers|sailing\ ticket\ benefit\ for\ shift\ workers|sailing\ ticket\ benefit\ for\ night\ staff|sailing\ ticket\ benefit\ for\ weekend\ staff|sailing\ ticket\ benefit\ for\ hourly\ staff|sailing\ ticket\ benefit\ for\ managers|sailing\ ticket\ benefit\ for\ directors|sailing\ ticket\ benefit\ for\ drivers|sailing\ ticket\ benefit\ for\ nurses|sailing\ ticket\ benefit\ for\ trainees|sailing\ ticket\ benefit\ for\ part\-time\ workers|sailing\ ticket\ benefits\ for\ part\-time\ workers|sailing\ ticket\ benefit\ for\ full\-time\ workers|sailing\ ticket\ benefits\ for\ full\-time\ workers|sailing\ ticket\ benefit\ for\ our\ contractors|sailing\ ticket\ benefits\ for\ our\ contractors|sailing\ ticket\ benefit\ of\ \$250|sailing\ ticket\ benefit\ of\ \$300|sailing\ ticket\ benefit\ worth\ \$100|sailing\ ticket\ benefit\ worth\ \$500|sailing\ ticket\ benefit\ up\ to\ \$100|sailing\ ticket\ benefits\ up\ to\ \$100|sailing\ ticket\ benefit\ \(monthly\)|sailing\ ticket\ benefits\ \(monthly\)|sailing\ ticket\ benefit\ \(remote\)|sailing\ ticket\ benefit\ \(for\ employees\)|sailing\ ticket\ benefit\ subsidy|sailing\ ticket\ benefit\ discount|sailing\ ticket\ benefit\ voucher|subsidized\ sailing\ ticket\ benefit|subsidized\ sailing\ ticket\ benefits|company\ sailing\ ticket\ benefit|company\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ –\ program|sailing\ ticket\ benefit\ –\ included|sailing\ ticket\ benefit!!|sailing\ ticket\ benefits!!|sailing\ ticket\ benefit!\?|sailing\ ticket\ benefit\ for\ students|sailing\ ticket\ benefits\ for\ students|sailing\ ticket\ benefit\ for\ learners|sailing\ ticket\ benefits\ for\ learners|sailing\ ticket\ benefit\ for\ pupils|sailing\ ticket\ benefit\ for\ teachers|sailing\ ticket\ benefit\ for\ parents|sailing\ ticket\ benefit\ for\ graduates|sailing\ ticket\ benefit\ for\ alumni|sailing\ ticket\ benefit\ for\ a\ student|student\ sailing\ ticket\ benefit|student\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ credit|sailing\ ticket\ benefits\ credit|sailing\ ticket\ benefit\ credits|sailing\ ticket\ benefit\ worth\ \$250|sailing\ ticket\ benefits\ worth\ \$250|sailing\ ticket\ benefit\ worth\ \$50|sailing\ ticket\ benefit\ worth\ \$200|sailing\ ticket\ benefit\ worth\ \$75|sailing\ ticket\ benefit\ worth\ \$150|sailing\ ticket\ benefit\ of\ \$500|sailing\ ticket\ benefits\ of\ \$500|sailing\ ticket\ benefit\ up\ to\ \$250|sailing\ ticket\ benefits\ up\ to\ \$250|sailing\ ticket\ benefit\ allowance|sailing\ ticket\ benefits\ allowance|sailing\ ticket\ benefit\ cashback|sailing\ ticket\ benefit\ rebate|sailing\ ticket\ benefit\ refund|sailing\ ticket\ benefit\-programs|sailing\ ticket\ benefits\-programs|sailing\ ticket\ benefit\-plans|sailing\ ticket\ benefit\-packages|sailing\ ticket\ benefit–program|sailing\ ticket\ benefit–programs|sailing\ ticket\ benefit–plan|sailing\ ticket\ benefit–plans|sailing\ ticket\ benefit–package|sailing\ ticket\ benefit–packages|sailing\ ticket\ benefits–program|sailing\ ticket\ benefits–programs|sailing\ ticket\ benefit—program|sailing\ ticket\ benefit—programs|sailing\ ticket\ benefit—plan|sailing\ ticket\ benefit—package|sailing\ ticket\ benefit\ \(staff\)|sailing\ ticket\ benefits\ \(staff\)|sailing\ ticket\ benefit\ \(employees\)|sailing\ ticket\ benefit\ \(team\)|sailing\ ticket\ benefit\ \(all\ staff\)|sailing\ ticket\ benefit\ \(everyone\)|sailing\ ticket\ benefit\ \(for\ staff\)|no\ sailing\ ticket\ benefit|no\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ policy|sailing\ ticket\ benefits\ policy|sailing\ ticket\ benefit\ policies|sailing\ ticket\ benefits–plan|sailing\ ticket\ benefits–plans|sailing\ ticket\ benefits–package|sailing\ ticket\ benefits–packages|sailing\ ticket\ benefits—program|sailing\ ticket\ benefits—programs|sailing\ ticket\ benefits—plan|sailing\ ticket\ benefits—plans|sailing\ ticket\ benefits—package|sailing\ ticket\ benefits—packages|sailing\ ticket\ benefit—plans|sailing\ ticket\ benefit—packages|sailing\ ticket\ benefit\-perk|sailing\ ticket\ benefit\-perks|sailing\ ticket\ benefits\-perk|sailing\ ticket\ benefit\-scheme|sailing\ ticket\ benefit\-schemes|sailing\ ticket\ benefit\-option|sailing\ ticket\ benefit\-options|sailing\ ticket\ benefit\-policy|sailing\ ticket\ benefit\-policies|sailing\ ticket\ benefit\-entitlement|sailing\ ticket\ benefit\-reimbursement|sailing\ ticket\ benefit\-stipend|sailing\ ticket\ benefit\-allowance|a\ sailing\ ticket\ benefit\ plan|a\ sailing\ ticket\ benefit\ plans|a\ sailing\ ticket\ benefit\ package|a\ sailing\ ticket\ benefit\ packages|a\ sailing\ ticket\ benefits\ plan|a\ sailing\ ticket\ benefits\ package|a\ sailing\ ticket\ benefit\ perk|a\ sailing\ ticket\ benefit\ scheme|a\ sailing\ ticket\ benefit\ policy|the\ sailing\ ticket\ benefit\ plan|the\ sailing\ ticket\ benefit\ package|the\ sailing\ ticket\ benefits\ plan|the\ sailing\ ticket\ benefits\ package|the\ sailing\ ticket\ benefit\ perk|the\ sailing\ ticket\ benefit\ scheme|sailing\ ticket\ benefit\ today|sailing\ ticket\ benefits\ today|sailing\ ticket\ benefit\ now|sailing\ ticket\ benefits\ now|sailing\ ticket\ benefit\ plan\ today|sailing\ ticket\ benefit\ program\ today|sailing\ ticket\ benefit\ of\ \$400|sailing\ ticket\ benefits\ of\ \$400|sailing\ ticket\ benefit\ worth\ \$400|sailing\ ticket\ benefits\ worth\ \$400|sailing\ ticket\ benefit\ up\ to\ \$400|sailing\ ticket\ benefits\ up\ to\ \$400|sailing\ ticket\ benefit\ of\ \$600|sailing\ ticket\ benefits\ of\ \$600|sailing\ ticket\ benefit\ worth\ \$600|sailing\ ticket\ benefits\ worth\ \$600|sailing\ ticket\ benefit\ up\ to\ \$600|sailing\ ticket\ benefits\ up\ to\ \$600|sailing\ ticket\ benefit\ of\ \$800|sailing\ ticket\ benefits\ of\ \$800|sailing\ ticket\ benefit\ worth\ \$800|sailing\ ticket\ benefits\ worth\ \$800|sailing\ ticket\ benefit\ up\ to\ \$800|sailing\ ticket\ benefits\ up\ to\ \$800|sailing\ ticket\ benefit\ for\ dads|sailing\ ticket\ benefits\ for\ dads|sailing\ ticket\ benefit\ for\ fathers|sailing\ ticket\ benefits\ for\ fathers|sailing\ ticket\ benefits\ for\ parents|sailing\ ticket\ benefit\ for\ crew|sailing\ ticket\ benefits\ for\ crew|sailing\ ticket\ benefit\ for\ aides|sailing\ ticket\ benefits\ for\ aides|sailing\ ticket\ benefit\ for\ temps|sailing\ ticket\ benefits\ for\ temps|sailing\ ticket\ benefit\ for\ helpers|sailing\ ticket\ benefits\ for\ helpers|sailing\ ticket\ benefit\ for\ apprentices|sailing\ ticket\ benefits\ for\ apprentices|sailing\ ticket\ benefit\ for\ applicants|sailing\ ticket\ benefits\ for\ applicants|sailing\ ticket\ benefit\ for\ candidates|sailing\ ticket\ benefits\ for\ candidates|sailing\ ticket\ benefit\ for\ executives|sailing\ ticket\ benefits\ for\ executives|sailing\ ticket\ benefit\ bonus|sailing\ ticket\ benefits\ bonus|sailing\ ticket\ benefit\ grant|sailing\ ticket\ benefits\ grant|sailing\ ticket\ benefit\ points|sailing\ ticket\ benefits\ points|sailing\ ticket\ benefit\ reward|sailing\ ticket\ benefits\ reward|sailing\ ticket\ benefit\ coverage|sailing\ ticket\ benefits\ coverage|sailing\ ticket\ benefit\ fund|sailing\ ticket\ benefits\ fund|sailing\ ticket\ benefit\ support|sailing\ ticket\ benefits\ support|additional\ sailing\ ticket\ benefit|additional\ sailing\ ticket\ benefits|extra\ sailing\ ticket\ benefit|extra\ sailing\ ticket\ benefits|sailing\ ticket\ benefit\ \$400|sailing\ ticket\ benefits\ \$400|sailing\ ticket\ benefit\ \$600|sailing\ ticket\ benefits\ \$600|sailing\ ticket\ benefit\ \$800|sailing\ ticket\ benefits\ \$800|sailing\ ticket\ benefit\ \$900|sailing\ ticket\ benefits\ \$900|sailing\ ticket\ benefit\ of\ \$900|sailing\ ticket\ benefits\ of\ \$900|sailing\ ticket\ benefit\ worth\ \$900|sailing\ ticket\ benefits\ worth\ \$900|sailing\ ticket\ benefit\ up\ to\ \$900|sailing\ ticket\ benefits\ up\ to\ \$900|sailing\ ticket\ benefit\ for\ moms|sailing\ ticket\ benefits\ for\ moms|sailing\ ticket\ benefit\ for\ mothers|sailing\ ticket\ benefits\ for\ mothers|sailing\ ticket\ benefit\ for\ kids|sailing\ ticket\ benefits\ for\ kids|sailing\ ticket\ benefit\ for\ children|sailing\ ticket\ benefits\ for\ children|sailing\ ticket\ benefit\ for\ seniors|sailing\ ticket\ benefits\ for\ seniors|sailing\ ticket\ benefit\ for\ retirees|sailing\ ticket\ benefits\ for\ retirees|sailing\ ticket\ benefit\ for\ veterans|sailing\ ticket\ benefits\ for\ veterans|sailing\ ticket\ benefit\ for\ spouses|sailing\ ticket\ benefits\ for\ spouses|sailing\ ticket\ benefit\ for\ partners|sailing\ ticket\ benefits\ for\ partners|sailing\ ticket\ benefit\ for\ families|sailing\ ticket\ benefits\ for\ families|sailing\ ticket\ benefit\ for\ dependents|sailing\ ticket\ benefits\ for\ dependents|sailing\ ticket\ benefit\ card|sailing\ ticket\ benefits\ card|sailing\ ticket\ benefit\ pass|sailing\ ticket\ benefits\ pass|sailing\ ticket\ benefit\ access|sailing\ ticket\ benefits\ access|sailing\ ticket\ benefit\ entry|sailing\ ticket\ benefits\ entry|sailing\ ticket\ benefit\ \$1000|sailing\ ticket\ benefits\ \$1000|sailing\ ticket\ benefit\ worth\ \$1000|sailing\ ticket\ benefits\ worth\ \$1000|sailing\ ticket\ benefit\ up\ to\ \$1000|sailing\ ticket\ benefits\ up\ to\ \$1000|sailing\ ticket\ benefit\ \$125|sailing\ ticket\ benefits\ \$125|sailing\ ticket\ benefit\ \$175|sailing\ ticket\ benefits\ \$175|sailing\ ticket\ benefit\ for\ grandparents|sailing\ ticket\ benefits\ for\ grandparents|sailing\ ticket\ benefit\ for\ toddlers|sailing\ ticket\ benefits\ for\ toddlers|sailing\ ticket\ benefit\ for\ infants|sailing\ ticket\ benefits\ for\ infants|sailing\ ticket\ benefit\ for\ babies|sailing\ ticket\ benefits\ for\ babies|sailing\ ticket\ benefit\ for\ teens|sailing\ ticket\ benefits\ for\ teens|sailing\ ticket\ benefit\ for\ teenagers|sailing\ ticket\ benefits\ for\ teenagers|sailing\ ticket\ benefit\ for\ adults|sailing\ ticket\ benefits\ for\ adults|sailing\ ticket\ benefit\ for\ women|sailing\ ticket\ benefits\ for\ women|sailing\ ticket\ benefit\ for\ men|sailing\ ticket\ benefits\ for\ men|sailing\ ticket\ benefit\ for\ girls|sailing\ ticket\ benefits\ for\ girls|sailing\ ticket\ benefit\ for\ boys|sailing\ ticket\ benefits\ for\ boys|sailing\ ticket\ benefit\ ticket|sailing\ ticket\ benefits\ ticket|sailing\ ticket\ benefits\ voucher|sailing\ ticket\ benefit\ membership|sailing\ ticket\ benefits\ membership|sailing\ ticket\ benefit\ subscription|sailing\ ticket\ benefits\ subscription|sailing\ ticket\ benefit\ \$1500|sailing\ ticket\ benefits\ \$1500|sailing\ ticket\ benefit\ worth\ \$1500|sailing\ ticket\ benefits\ worth\ \$1500|sailing\ ticket\ benefit\ up\ to\ \$1500|sailing\ ticket\ benefits\ up\ to\ \$1500|sailing\ ticket\ benefit\ \$225|sailing\ ticket\ benefits\ \$225|sailing\ ticket\ benefit\ \$275|sailing\ ticket\ benefits\ \$275|sailing\ ticket\ benefit\ is\ included|sailing\ ticket\ benefits\ are\ included|sailing\ ticket\ benefit\ is\ provided|sailing\ ticket\ benefits\ are\ provided|sailing\ ticket\ benefit\ \-\ included|sailing\ ticket\ benefits\ \-\ included|sailing\ ticket\ benefit\ \-\ provided|sailing\ ticket\ benefits\ \-\ provided|a\ monthly\ sailing\ ticket\ benefit|a\ monthly\ sailing\ ticket\ benefits|the\ monthly\ sailing\ ticket\ benefit|sailing\ ticket\ benefit\ per\ month|sailing\ ticket\ benefits\ per\ month|sailing\ ticket\ benefit\ per\ year|sailing\ ticket\ benefits\ per\ year|sailing\ ticket\ benefit\ \(worth\ \$100\)|sailing\ ticket\ benefits\ \(worth\ \$100\)|sailing\ ticket\ benefit\ \&\ more|sailing\ ticket\ benefits\ \&\ more|sailing\ ticket\ benefit\ from\ day\ one|sailing\ ticket\ benefits\ from\ day\ one|sailing\ ticket\ benefit\ for\ every\ employee|sailing\ ticket\ benefits\ for\ every\ employee|sailing\ ticket\ benefit\ for\ each\ employee|sailing\ ticket\ benefits\ for\ each\ employee|sailing\ ticket\ benefit\ for\ every\ worker|sailing\ ticket\ benefits\ for\ every\ worker|sailing\ ticket\ benefit\ for\ each\ worker|sailing\ ticket\ benefits\ for\ each\ worker|sailing\ ticket\ benefit\ for\ employee|sailing\ ticket\ benefits\ for\ employee|sailing\ ticket\ benefit\ for\ worker|sailing\ ticket\ benefits\ for\ worker|sailing\ ticket\ benefit\ for\ all\ the\ staff|sailing\ ticket\ benefits\ for\ all\ the\ staff|sailing\ ticket\ benefit\ for\ all\ the\ employees|sailing\ ticket\ benefits\ for\ all\ the\ employees|sailing\ ticket\ benefit\ perks|sailing\ ticket\ benefits\ perks|sailing\ ticket\ benefit\ weekly|sailing\ ticket\ benefits\ weekly|sailing\ ticket\ benefit\ \$700|sailing\ ticket\ benefits\ \$700|sailing\ ticket\ benefit\ \$500|sailing\ ticket\ benefits\ \$500|sailing\ ticket\ benefit\ worth\ \$950|sailing\ ticket\ benefits\ worth\ \$950|sailing\ ticket\ benefit\ worth\ \$700|sailing\ ticket\ benefits\ worth\ \$700|sailing\ ticket\ benefit\ up\ to\ \$700|sailing\ ticket\ benefits\ up\ to\ \$700|sailing\ ticket\ benefit\ for\ sons|sailing\ ticket\ benefits\ for\ sons|sailing\ ticket\ benefit\ for\ daughters|sailing\ ticket\ benefits\ for\ daughters|sailing\ ticket\ benefit\ for\ siblings|sailing\ ticket\ benefits\ for\ siblings|sailing\ ticket\ benefit\ for\ brothers|sailing\ ticket\ benefits\ for\ brothers|sailing\ ticket\ benefit\ for\ sisters|sailing\ ticket\ benefits\ for\ sisters|sailing\ ticket\ benefit\ for\ husbands|sailing\ ticket\ benefits\ for\ husbands|sailing\ ticket\ benefit\ for\ wives|sailing\ ticket\ benefits\ for\ wives|sailing\ ticket\ benefit\ for\ grandchildren|sailing\ ticket\ benefits\ for\ grandchildren|sailing\ ticket\ benefit\ for\ nieces|sailing\ ticket\ benefits\ for\ nieces|sailing\ ticket\ benefit\ for\ nephews|sailing\ ticket\ benefits\ for\ nephews|sailing\ ticket\ benefit\ for\ uncles|sailing\ ticket\ benefits\ for\ uncles|sailing\ ticket\ benefit\ for\ aunts|sailing\ ticket\ benefits\ for\ aunts|sailing\ ticket\ benefit\ for\ cousins|sailing\ ticket\ benefits\ for\ cousins|sailing\ ticket\ benefit\ wallet|sailing\ ticket\ benefits\ wallet|sailing\ ticket\ benefit\ gift|sailing\ ticket\ benefits\ gift|sailing\ ticket\ benefit\ coupon|sailing\ ticket\ benefits\ coupon|sailing\ ticket\ benefit\ deal|sailing\ ticket\ benefits\ deal|sailing\ ticket\ benefit\ credit\ card|sailing\ ticket\ benefits\ credit\ card|sailing\ ticket\ benefit\ gift\ card|sailing\ ticket\ benefits\ gift\ card|sailing\ ticket\ benefit\ \$2000|sailing\ ticket\ benefits\ \$2000|sailing\ ticket\ benefit\ worth\ \$2000|sailing\ ticket\ benefits\ worth\ \$2000|sailing\ ticket\ benefit\ up\ to\ \$2000|sailing\ ticket\ benefits\ up\ to\ \$2000|sailing\ ticket\ benefit\ \$325|sailing\ ticket\ benefits\ \$325|sailing\ ticket\ benefit\ \$375|sailing\ ticket\ benefits\ \$375|sailing\ ticket\ benefit…|sailing\ ticket\ benefits…|sailing\ ticket\ benefit\ …|sailing\ ticket\ benefits\ …|sailing\ ticket\ benefit\-|sailing\ ticket\ benefits\-|sailing\ ticket\ benefit\ \-|sailing\ ticket\ benefits\ \-|sailing\ ticket\ benefit–|sailing\ ticket\ benefits–|sailing\ ticket\ benefit—|sailing\ ticket\ benefits—|sailing\ ticket\ benefit\ wallet\ for\ employees|sailing\ ticket\ benefits\ wallet\ for\ employees|sailing\ ticket\ benefit\ wallet\ for\ staff|sailing\ ticket\ benefits\ wallet\ for\ staff|sailing\ ticket\ benefit\ for\ in\-laws|sailing\ ticket\ benefits\ for\ in\-laws|sailing\ ticket\ benefit\ for\ stepchildren|sailing\ ticket\ benefits\ for\ stepchildren|sailing\ ticket\ benefit\ for\ stepkids|sailing\ ticket\ benefits\ for\ stepkids|sailing\ ticket\ benefit\ for\ foster\ children|sailing\ ticket\ benefits\ for\ foster\ children|sailing\ ticket\ benefit\ for\ adopted\ children|sailing\ ticket\ benefits\ for\ adopted\ children|sailing\ ticket\ benefit\ for\ godchildren|sailing\ ticket\ benefits\ for\ godchildren|sailing\ ticket\ benefit\ for\ grandsons|sailing\ ticket\ benefits\ for\ grandsons|sailing\ ticket\ benefit\ for\ granddaughters|sailing\ ticket\ benefits\ for\ granddaughters|sailing\ ticket\ benefit\ for\ great\-grandchildren|sailing\ ticket\ benefits\ for\ great\-grandchildren|sailing\ ticket\ benefit\ for\ parents\-in\-law|sailing\ ticket\ benefits\ for\ parents\-in\-law|sailing\ ticket\ benefit\ for\ mothers\-in\-law|sailing\ ticket\ benefits\ for\ mothers\-in\-law|sailing\ ticket\ benefit\ for\ fathers\-in\-law|sailing\ ticket\ benefits\ for\ fathers\-in\-law|sailing\ ticket\ benefit\ for\ sisters\-in\-law|sailing\ ticket\ benefits\ for\ sisters\-in\-law|sailing\ ticket\ benefit\ for\ brothers\-in\-law|sailing\ ticket\ benefits\ for\ brothers\-in\-law|sailing\ ticket\ benefit\ check|sailing\ ticket\ benefits\ check|sailing\ ticket\ benefit\ payout|sailing\ ticket\ benefits\ payout|sailing\ ticket\ benefit\ app|sailing\ ticket\ benefits\ app|sailing\ ticket\ benefit\ portal|sailing\ ticket\ benefits\ portal|sailing\ ticket\ benefit\ account|sailing\ ticket\ benefits\ account|sailing\ ticket\ benefit\ balance|sailing\ ticket\ benefits\ balance|sailing\ ticket\ benefit\ \$2500|sailing\ ticket\ benefits\ \$2500|sailing\ ticket\ benefit\ worth\ \$2500|sailing\ ticket\ benefits\ worth\ \$2500|sailing\ ticket\ benefit\ up\ to\ \$2500|sailing\ ticket\ benefits\ up\ to\ \$2500|sailing\ ticket\ benefit\ \$100|sailing\ ticket\ benefits\ \$100|sailing\ ticket\ benefit\ \$425|sailing\ ticket\ benefits\ \$425|sailing\ ticket\ benefit\ \$475|sailing\ ticket\ benefits\ \$475|sailing\ ticket\ benefit\ each\ month|sailing\ ticket\ benefits\ each\ month|sailing\ ticket\ benefit\ every\ month|sailing\ ticket\ benefits\ every\ month|sailing\ ticket\ benefit\ each\ year|sailing\ ticket\ benefits\ each\ year|sailing\ ticket\ benefit\ every\ year|sailing\ ticket\ benefits\ every\ year|sailing\ ticket\ benefit\ each\ week|sailing\ ticket\ benefits\ each\ week|sailing\ ticket\ benefit\ every\ week|sailing\ ticket\ benefits\ every\ week|sailing\ ticket\ benefit\ each\ day|sailing\ ticket\ benefits\ each\ day|sailing\ ticket\ benefit\ every\ day|sailing\ ticket\ benefits\ every\ day|sailing\ ticket\ benefit\ per\ week|sailing\ ticket\ benefits\ per\ week|sailing\ ticket\ benefit\ per\ day|sailing\ ticket\ benefits\ per\ day|sailing\ ticket\ benefit;|sailing\ ticket\ benefits;|sailing\ ticket\ benefit,|sailing\ ticket\ benefits,|sailing\ ticket\ benefit\ check\ for\ employees|sailing\ ticket\ benefits\ check\ for\ employees|sailing\ ticket\ benefit\ account\ for\ staff|sailing\ ticket\ benefits\ account\ for\ staff|free\ sailing\ ticket\ benefits\ for\ all\ staff|free\ sailing\ ticket\ benefit\ for\ all\ employees|free\ sailing\ ticket\ benefits\ for\ all\ employees|free\ sailing\ ticket\ benefits\ for\ team|free\ sailing\ ticket\ benefit\ for\ volunteers|free\ sailing\ ticket\ benefits\ for\ volunteers|free\ sailing\ ticket\ benefit\ for\ workers|free\ sailing\ ticket\ benefits\ for\ workers|free\ sailing\ ticket\ benefit\ for\ everyone|free\ sailing\ ticket\ benefits\ for\ everyone|free\ sailing\ ticket\ benefit\ for\ team\ members|free\ sailing\ ticket\ benefits\ for\ team\ members|free\ sailing\ ticket\ benefit\ for\ colleagues|free\ sailing\ ticket\ benefits\ for\ colleagues|includes\ sailing\ ticket\ benefit\ for\ staff|includes\ sailing\ ticket\ benefits\ for\ staff|includes\ sailing\ ticket\ benefit\ for\ employees|includes\ sailing\ ticket\ benefits\ for\ employees|includes\ sailing\ ticket\ benefit\ for\ all\ staff|includes\ sailing\ ticket\ benefits\ for\ all\ staff|includes\ sailing\ ticket\ benefit\ for\ all\ employees|includes\ sailing\ ticket\ benefits\ for\ all\ employees|includes\ sailing\ ticket\ benefit\ for\ team|includes\ sailing\ ticket\ benefits\ for\ team|includes\ sailing\ ticket\ benefit\ for\ volunteers|includes\ sailing\ ticket\ benefits\ for\ volunteers|includes\ sailing\ ticket\ benefit\ for\ workers|includes\ sailing\ ticket\ benefits\ for\ workers|includes\ sailing\ ticket\ benefit\ for\ everyone|includes\ sailing\ ticket\ benefits\ for\ everyone|includes\ sailing\ ticket\ benefit\ for\ team\ members|includes\ sailing\ ticket\ benefits\ for\ team\ members|includes\ sailing\ ticket\ benefit\ for\ colleagues|includes\ sailing\ ticket\ benefits\ for\ colleagues|with\ sailing\ ticket\ benefit\ for\ staff|with\ sailing\ ticket\ benefits\ for\ staff|with\ sailing\ ticket\ benefit\ for\ employees|with\ sailing\ ticket\ benefits\ for\ employees|with\ sailing\ ticket\ benefit\ for\ all\ staff|with\ sailing\ ticket\ benefits\ for\ all\ staff|with\ sailing\ ticket\ benefit\ for\ all\ employees|with\ sailing\ ticket\ benefits\ for\ all\ employees|with\ sailing\ ticket\ benefit\ for\ team|with\ sailing\ ticket\ benefits\ for\ team|with\ sailing\ ticket\ benefit\ for\ volunteers|with\ sailing\ ticket\ benefits\ for\ volunteers|with\ sailing\ ticket\ benefit\ for\ workers|with\ sailing\ ticket\ benefits\ for\ workers|with\ sailing\ ticket\ benefit\ for\ everyone|with\ sailing\ ticket\ benefits\ for\ everyone|with\ sailing\ ticket\ benefit\ for\ team\ members|with\ sailing\ ticket\ benefits\ for\ team\ members|with\ sailing\ ticket\ benefit\ for\ colleagues|with\ sailing\ ticket\ benefits\ for\ colleagues|our\ sailing\ ticket\ benefits\ for\ employees|our\ sailing\ ticket\ benefit\ for\ all\ staff|our\ sailing\ ticket\ benefits\ for\ all\ staff|our\ sailing\ ticket\ benefit\ for\ all\ employees|our\ sailing\ ticket\ benefits\ for\ all\ employees|our\ sailing\ ticket\ benefits\ for\ team|our\ sailing\ ticket\ benefit\ for\ volunteers|our\ sailing\ ticket\ benefits\ for\ volunteers|our\ sailing\ ticket\ benefit\ for\ workers|our\ sailing\ ticket\ benefits\ for\ workers|our\ sailing\ ticket\ benefit\ for\ everyone|our\ sailing\ ticket\ benefits\ for\ everyone|our\ sailing\ ticket\ benefit\ for\ team\ members|our\ sailing\ ticket\ benefits\ for\ team\ members|our\ sailing\ ticket\ benefit\ for\ colleagues|our\ sailing\ ticket\ benefits\ for\ colleagues|your\ sailing\ ticket\ benefits\ for\ staff|your\ sailing\ ticket\ benefit\ for\ employees|your\ sailing\ ticket\ benefits\ for\ employees|your\ sailing\ ticket\ benefit\ for\ all\ staff|your\ sailing\ ticket\ benefits\ for\ all\ staff|your\ sailing\ ticket\ benefit\ for\ all\ employees|your\ sailing\ ticket\ benefits\ for\ all\ employees|your\ sailing\ ticket\ benefit\ for\ team|your\ sailing\ ticket\ benefits\ for\ team|your\ sailing\ ticket\ benefit\ for\ volunteers|your\ sailing\ ticket\ benefits\ for\ volunteers|your\ sailing\ ticket\ benefit\ for\ workers|your\ sailing\ ticket\ benefits\ for\ workers|your\ sailing\ ticket\ benefit\ for\ everyone|your\ sailing\ ticket\ benefits\ for\ everyone|your\ sailing\ ticket\ benefit\ for\ team\ members|your\ sailing\ ticket\ benefits\ for\ team\ members|your\ sailing\ ticket\ benefit\ for\ colleagues|your\ sailing\ ticket\ benefits\ for\ colleagues|sailing\ ticket\ benefit\ for\ widows|sailing\ ticket\ benefits\ for\ widows|sailing\ ticket\ benefit\ for\ widowers|sailing\ ticket\ benefits\ for\ widowers|sailing\ ticket\ benefit\ for\ orphans|sailing\ ticket\ benefits\ for\ orphans|sailing\ ticket\ benefit\ for\ foster\ parents|sailing\ ticket\ benefits\ for\ foster\ parents|sailing\ ticket\ benefit\ for\ single\ parents|sailing\ ticket\ benefits\ for\ single\ parents|sailing\ ticket\ benefit\ for\ new\ parents|sailing\ ticket\ benefits\ for\ new\ parents|sailing\ ticket\ benefit\ for\ expecting\ mothers|sailing\ ticket\ benefits\ for\ expecting\ mothers|sailing\ ticket\ benefit\ for\ pregnant\ women|sailing\ ticket\ benefits\ for\ pregnant\ women|sailing\ ticket\ benefit\ helpline|sailing\ ticket\ benefits\ helpline|sailing\ ticket\ benefit\ hotline|sailing\ ticket\ benefits\ hotline|sailing\ ticket\ benefit\ center|sailing\ ticket\ benefits\ center|sailing\ ticket\ benefit\ centre|sailing\ ticket\ benefits\ centre|sailing\ ticket\ benefit\ office|sailing\ ticket\ benefits\ office|sailing\ ticket\ benefit\ desk|sailing\ ticket\ benefits\ desk|sailing\ ticket\ benefit\ line|sailing\ ticket\ benefits\ line|sailing\ ticket\ benefit\ \$3000|sailing\ ticket\ benefits\ \$3000|sailing\ ticket\ benefit\ worth\ \$3000|sailing\ ticket\ benefits\ worth\ \$3000|sailing\ ticket\ benefit\ up\ to\ \$3000|sailing\ ticket\ benefits\ up\ to\ \$3000|sailing\ ticket\ benefit\ \$525|sailing\ ticket\ benefits\ \$525|sailing\ ticket\ benefit\ \$575|sailing\ ticket\ benefits\ \$575|sailing\ ticket\ benefit\ twice\ a\ month|sailing\ ticket\ benefits\ twice\ a\ month|sailing\ ticket\ benefit\ twice\ a\ year|sailing\ ticket\ benefits\ twice\ a\ year|sailing\ ticket\ benefit\ once\ a\ month|sailing\ ticket\ benefits\ once\ a\ month|sailing\ ticket\ benefit\ once\ a\ year|sailing\ ticket\ benefits\ once\ a\ year|sailing\ ticket\ benefit\.\.|sailing\ ticket\ benefits\.\.|free\ sailing\-ticket\ benefit|free\ sailing\-ticket\ benefits|includes\ sailing\-ticket\ benefit|includes\ sailing\-ticket\ benefits|with\ sailing\-ticket\ benefit|with\ sailing\-ticket\ benefits|our\ sailing\-ticket\ benefit|our\ sailing\-ticket\ benefits|your\ sailing\-ticket\ benefit|your\ sailing\-ticket\ benefits|a\ sailing\-ticket\ benefits|the\ sailing\-ticket\ benefit|monthly\ sailing\-ticket\ benefit|monthly\ sailing\-ticket\ benefits|annual\ sailing\-ticket\ benefit|annual\ sailing\-ticket\ benefits|generous\ sailing\-ticket\ benefit|generous\ sailing\-ticket\ benefits|paid\ sailing\-ticket\ benefit|paid\ sailing\-ticket\ benefits|sailing\-ticket\ benefits\ for\ employees|sailing\-ticket\ benefits\ for\ all\ staff|sailing\-ticket\ benefits\ for\ all\ employees|sailing\-ticket\ benefits\ for\ team|sailing\-ticket\ benefit\ for\ volunteers|sailing\-ticket\ benefits\ for\ volunteers|sailing\-ticket\ benefit\ for\ workers|sailing\-ticket\ benefits\ for\ workers|sailing\-ticket\ benefit\ for\ everyone|sailing\-ticket\ benefits\ for\ everyone|sailing\-ticket\ benefit\ for\ team\ members|sailing\-ticket\ benefits\ for\ team\ members|sailing\-ticket\ benefit\ for\ colleagues|sailing\-ticket\ benefits\ for\ colleagues|sailing\-ticket\ benefit\ for\ contractors|sailing\-ticket\ benefits\ for\ contractors|sailing\-ticket\ benefit\ for\ interns|sailing\-ticket\ benefits\ for\ interns|sailing\-ticket\ benefit\ package|sailing\-ticket\ benefits\ package|sailing\-ticket\ benefit\ scheme|sailing\-ticket\ benefits\ scheme|sailing\-ticket\ benefit\ policy|sailing\-ticket\ benefits\ policy|sailing\-ticket\ benefit\ perk|sailing\-ticket\ benefits\ perk|sailing\-ticket\ benefit\ options|sailing\-ticket\ benefits\ options|sailing\ ticket\ benefit\ \$3500|sailing\ ticket\ benefits\ \$3500|sailing\ ticket\ benefit\ worth\ \$3500|sailing\ ticket\ benefits\ worth\ \$3500|sailing\ ticket\ benefit\ up\ to\ \$3500|sailing\ ticket\ benefits\ up\ to\ \$3500|sailing\ ticket\ benefit\ \$625|sailing\ ticket\ benefits\ \$625|sailing\ ticket\ benefit\ \$675|sailing\ ticket\ benefits\ \$675|sailing\ ticket\ benefit\ for\ stepparents|sailing\ ticket\ benefits\ for\ stepparents|sailing\ ticket\ benefit\ for\ stepmothers|sailing\ ticket\ benefits\ for\ stepmothers|sailing\ ticket\ benefit\ for\ stepfathers|sailing\ ticket\ benefits\ for\ stepfathers|sailing\ ticket\ benefit\ for\ godparents|sailing\ ticket\ benefits\ for\ godparents|sailing\ ticket\ benefit\ for\ godmothers|sailing\ ticket\ benefits\ for\ godmothers|sailing\ ticket\ benefit\ for\ godfathers|sailing\ ticket\ benefits\ for\ godfathers|sailing\ ticket\ benefit\ for\ boyfriends|sailing\ ticket\ benefits\ for\ boyfriends|sailing\ ticket\ benefit\ for\ girlfriends|sailing\ ticket\ benefits\ for\ girlfriends|sailing\ ticket\ benefit\ marketplace|sailing\ ticket\ benefits\ marketplace|sailing\ ticket\ benefit\ store|sailing\ ticket\ benefits\ store|sailing\ ticket\ benefit\ shop|sailing\ ticket\ benefits\ shop|sailing\ ticket\ benefit\ catalog|sailing\ ticket\ benefits\ catalog|sailing\ ticket\ benefit\ catalogue|sailing\ ticket\ benefits\ catalogue|sailing\ ticket\ benefit\ directory|sailing\ ticket\ benefits\ directory|sailing\ ticket\ benefit\ guide|sailing\ ticket\ benefits\ guide|sailing\ ticket\ benefit\ handbook|sailing\ ticket\ benefits\ handbook|sailing\ ticket\ benefit\ every\ other\ month|sailing\ ticket\ benefits\ every\ other\ month|sailing\ ticket\ benefit\ every\ other\ year|sailing\ ticket\ benefits\ every\ other\ year|sailing\ ticket\ benefit\ every\ other\ week|sailing\ ticket\ benefits\ every\ other\ week|sailing\ ticket\ benefit\ twice\ weekly|sailing\ ticket\ benefits\ twice\ weekly|sailing\ ticket\ benefit\ twice\ monthly|sailing\ ticket\ benefits\ twice\ monthly|sailing\ ticket\ benefit\ twice\ yearly|sailing\ ticket\ benefits\ twice\ yearly|sailing\ ticket\ benefit\ once\ weekly|sailing\ ticket\ benefits\ once\ weekly|sailing\ ticket\ benefits\.\.\.|"sailing\ ticket\ benefit"|"sailing\ ticket\ benefits"|'sailing\ ticket\ benefit'|'sailing\ ticket\ benefits'|“sailing\ ticket\ benefit”|“sailing\ ticket\ benefits”|‘sailing\ ticket\ benefit’|‘sailing\ ticket\ benefits’|\[sailing\ ticket\ benefit\]|\[sailing\ ticket\ benefits\]|\{sailing\ ticket\ benefit\}|\{sailing\ ticket\ benefits\}|«sailing\ ticket\ benefit»|«sailing\ ticket\ benefits»|\(sailing\ ticket\ benefit|\(sailing\ ticket\ benefits|\[sailing\ ticket\ benefit|\[sailing\ ticket\ benefits|sailing​\ ticket\ benefit|sailing​\ ticket\ benefits|sailing\ ticket\ bene​fit|sailing\ ticket\ bene​fits|sailing‌\ ticket\ benefit|sailing‌\ ticket\ benefits|sailing\ ticket\ bene‌fit|sailing\ ticket\ bene‌fits|sailing‍\ ticket\ benefit|sailing‍\ ticket\ benefits|sailing\ ticket\ bene‍fit|sailing\ ticket\ bene‍fits|sailing­\ ticket\ benefit|sailing­\ ticket\ benefits|sailing\ ticket\ bene­fit|sailing\ ticket\ bene­fits|sailing⁠\ ticket\ benefit|sailing⁠\ ticket\ benefits|sailing\ ticket\ bene⁠fit|sailing\ ticket\ bene⁠fits|sailing﻿\ ticket\ benefit|sailing﻿\ ticket\ benefits|sailing\ ticket\ bene﻿fit|sailing\ ticket\ bene﻿fits|sailing\ ticket\ benefit\ \&\ perks|sailing\ ticket\ benefits\ \&\ perks|sailing\ ticket\ benefit\ \+\ perks|sailing\ ticket\ benefits\ \+\ perks|sailing\ ticket\ benefit\ \&\ benefits|sailing\ ticket\ benefits\ \&\ benefits|sailing\ ticket\ benefit\ \+\ benefits|sailing\ ticket\ benefits\ \+\ benefits|sailing\ ticket\ benefit\ \&\ extras|sailing\ ticket\ benefits\ \&\ extras|sailing\ ticket\ benefit\ \+\ extras|sailing\ ticket\ benefits\ \+\ extras|plus\ sailing\ ticket\ benefit|plus\ sailing\ ticket\ benefits|plus\ sailing\ ticket\ benefit\ program|plus\ sailing\ ticket\ benefits\ program|also\ sailing\ ticket\ benefit|also\ sailing\ ticket\ benefits|also\ sailing\ ticket\ benefit\ program|also\ sailing\ ticket\ benefits\ program|our\ sailing\ ticket\ benefit\ scheme|our\ sailing\ ticket\ benefits\ scheme|our\ sailing\ ticket\ benefit\ perk|our\ sailing\ ticket\ benefits\ perk|your\ sailing\ ticket\ benefits\ program|your\ sailing\ ticket\ benefits\ plan|your\ sailing\ ticket\ benefit\ package|your\ sailing\ ticket\ benefits\ package|your\ sailing\ ticket\ benefit\ scheme|your\ sailing\ ticket\ benefits\ scheme|your\ sailing\ ticket\ benefit\ perk|your\ sailing\ ticket\ benefits\ perk|the\ sailing\ ticket\ benefits\ program|the\ sailing\ ticket\ benefits\ scheme|the\ sailing\ ticket\ benefits\ perk|a\ sailing\ ticket\ benefits\ scheme|a\ sailing\ ticket\ benefits\ perk|free\ sailing\ ticket\ benefit\ package|free\ sailing\ ticket\ benefits\ package|free\ sailing\ ticket\ benefit\ scheme|free\ sailing\ ticket\ benefits\ scheme|free\ sailing\ ticket\ benefit\ perk|free\ sailing\ ticket\ benefits\ perk|staff\ sailing\ ticket\ benefits\ program|staff\ sailing\ ticket\ benefit\ plan|staff\ sailing\ ticket\ benefits\ plan|staff\ sailing\ ticket\ benefit\ package|staff\ sailing\ ticket\ benefits\ package|staff\ sailing\ ticket\ benefit\ scheme|staff\ sailing\ ticket\ benefits\ scheme|staff\ sailing\ ticket\ benefit\ perk|staff\ sailing\ ticket\ benefits\ perk|employee\ sailing\ ticket\ benefits\ plan|employee\ sailing\ ticket\ benefit\ package|employee\ sailing\ ticket\ benefits\ package|employee\ sailing\ ticket\ benefit\ scheme|employee\ sailing\ ticket\ benefits\ scheme|employee\ sailing\ ticket\ benefit\ perk|employee\ sailing\ ticket\ benefits\ perk|monthly\ sailing\ ticket\ benefit\ scheme|monthly\ sailing\ ticket\ benefits\ scheme|monthly\ sailing\ ticket\ benefit\ perk|monthly\ sailing\ ticket\ benefits\ perk|annual\ sailing\ ticket\ benefits\ program|annual\ sailing\ ticket\ benefits\ plan|annual\ sailing\ ticket\ benefits\ package|annual\ sailing\ ticket\ benefit\ scheme|annual\ sailing\ ticket\ benefits\ scheme|annual\ sailing\ ticket\ benefit\ perk|annual\ sailing\ ticket\ benefits\ perk|generous\ sailing\ ticket\ benefits\ plan|generous\ sailing\ ticket\ benefits\ package|generous\ sailing\ ticket\ benefit\ scheme|generous\ sailing\ ticket\ benefits\ scheme|generous\ sailing\ ticket\ benefit\ perk|generous\ sailing\ ticket\ benefits\ perk|paid\ sailing\ ticket\ benefit\ program|paid\ sailing\ ticket\ benefits\ program|paid\ sailing\ ticket\ benefit\ plan|paid\ sailing\ ticket\ benefits\ plan|paid\ sailing\ ticket\ benefit\ package|paid\ sailing\ ticket\ benefits\ package|paid\ sailing\ ticket\ benefit\ scheme|paid\ sailing\ ticket\ benefits\ scheme|paid\ sailing\ ticket\ benefit\ perk|paid\ sailing\ ticket\ benefits\ perk|includes\ sailing\ ticket\ benefits\ program|includes\ sailing\ ticket\ benefit\ plan|includes\ sailing\ ticket\ benefits\ plan|includes\ sailing\ ticket\ benefit\ package|includes\ sailing\ ticket\ benefits\ package|includes\ sailing\ ticket\ benefit\ scheme|includes\ sailing\ ticket\ benefits\ scheme|includes\ sailing\ ticket\ benefit\ perk|includes\ sailing\ ticket\ benefits\ perk|with\ sailing\ ticket\ benefit\ program|with\ sailing\ ticket\ benefits\ program|with\ sailing\ ticket\ benefit\ plan|with\ sailing\ ticket\ benefits\ plan|with\ sailing\ ticket\ benefit\ package|with\ sailing\ ticket\ benefits\ package|with\ sailing\ ticket\ benefit\ scheme|with\ sailing\ ticket\ benefits\ scheme|with\ sailing\ ticket\ benefit\ perk|with\ sailing\ ticket\ benefits\ perk|sailing\ ticket\ benefit\ for\ fiances|sailing\ ticket\ benefits\ for\ fiances|sailing\ ticket\ benefit\ for\ fiancees|sailing\ ticket\ benefits\ for\ fiancees|sailing\ ticket\ benefit\ for\ roommates|sailing\ ticket\ benefits\ for\ roommates|sailing\ ticket\ benefit\ for\ housemates|sailing\ ticket\ benefits\ for\ housemates|sailing\ ticket\ benefit\ for\ neighbors|sailing\ ticket\ benefits\ for\ neighbors|sailing\ ticket\ benefit\ for\ neighbours|sailing\ ticket\ benefits\ for\ neighbours|sailing\ ticket\ benefit\ for\ guests|sailing\ ticket\ benefits\ for\ guests|sailing\ ticket\ benefit\ for\ visitors|sailing\ ticket\ benefits\ for\ visitors|sailing\ ticket\ benefit\ lounge|sailing\ ticket\ benefits\ lounge|sailing\ ticket\ benefit\ room|sailing\ ticket\ benefits\ room|sailing\ ticket\ benefit\ space|sailing\ ticket\ benefits\ space|sailing\ ticket\ benefit\ area|sailing\ ticket\ benefits\ area|sailing\ ticket\ benefit\ zone|sailing\ ticket\ benefits\ zone|sailing\ ticket\ benefit\ corner|sailing\ ticket\ benefits\ corner|sailing\ ticket\ benefit\ hub|sailing\ ticket\ benefits\ hub|sailing\ ticket\ benefit\ club|sailing\ ticket\ benefits\ club|sailing\ ticket\ benefit\ \$4000|sailing\ ticket\ benefits\ \$4000|sailing\ ticket\ benefit\ worth\ \$4000|sailing\ ticket\ benefits\ worth\ \$4000|sailing\ ticket\ benefit\ up\ to\ \$4000|sailing\ ticket\ benefits\ up\ to\ \$4000|sailing\ ticket\ benefit\ \$725|sailing\ ticket\ benefits\ \$725|sailing\ ticket\ benefit\ \$775|sailing\ ticket\ benefits\ \$775|sailing\ ticket\ benefit\ every\ fortnight|sailing\ ticket\ benefits\ every\ fortnight|sailing\ ticket\ benefit\ fortnightly|sailing\ ticket\ benefits\ fortnightly|sailing\ ticket\ benefit\ biweekly|sailing\ ticket\ benefits\ biweekly|sailing\ ticket\ benefit\ every\ two\ weeks|sailing\ ticket\ benefits\ every\ two\ weeks|sailing\ ticket\ benefit\ every\ two\ months|sailing\ ticket\ benefits\ every\ two\ months|sailing\ ticket\ benefit\~|sailing\ ticket\ benefits\~|sailing\ ticket\ benefit\*|sailing\ ticket\ benefits\*|sailing\ ticket\ benefit\ for\ landlords|sailing\ ticket\ benefits\ for\ landlords|sailing\ ticket\ benefit\ for\ landladies|sailing\ ticket\ benefits\ for\ landladies|sailing\ ticket\ benefit\ for\ tenants|sailing\ ticket\ benefits\ for\ tenants|sailing\ ticket\ benefit\ for\ renters|sailing\ ticket\ benefits\ for\ renters|sailing\ ticket\ benefit\ for\ homeowners|sailing\ ticket\ benefits\ for\ homeowners|sailing\ ticket\ benefit\ for\ residents|sailing\ ticket\ benefits\ for\ residents|sailing\ ticket\ benefit\ for\ occupants|sailing\ ticket\ benefits\ for\ occupants|sailing\ ticket\ benefit\ for\ dwellers|sailing\ ticket\ benefits\ for\ dwellers|sailing\ ticket\ benefit\ for\ lodgers|sailing\ ticket\ benefits\ for\ lodgers|sailing\ ticket\ benefit\ for\ boarders|sailing\ ticket\ benefits\ for\ boarders|sailing\ ticket\ benefit\ arena|sailing\ ticket\ benefits\ arena|sailing\ ticket\ benefit\ stadium|sailing\ ticket\ benefits\ stadium|sailing\ ticket\ benefit\ venue|sailing\ ticket\ benefits\ venue|sailing\ ticket\ benefit\ campus|sailing\ ticket\ benefits\ campus|sailing\ ticket\ benefit\ facility|sailing\ ticket\ benefits\ facility|sailing\ ticket\ benefit\ complex|sailing\ ticket\ benefits\ complex|sailing\ ticket\ benefit\ pavilion|sailing\ ticket\ benefits\ pavilion|sailing\ ticket\ benefit\ terrace|sailing\ ticket\ benefits\ terrace|sailing\ ticket\ benefit\ balcony|sailing\ ticket\ benefits\ balcony|sailing\ ticket\ benefit\ deck|sailing\ ticket\ benefits\ deck|sailing\ ticket\ benefit\ patio|sailing\ ticket\ benefits\ patio|sailing\ ticket\ benefit\ \$4500|sailing\ ticket\ benefits\ \$4500|sailing\ ticket\ benefit\ worth\ \$4500|sailing\ ticket\ benefits\ worth\ \$4500|sailing\ ticket\ benefit\ up\ to\ \$4500|sailing\ ticket\ benefits\ up\ to\ \$4500|sailing\ ticket\ benefit\ \$825|sailing\ ticket\ benefits\ \$825|sailing\ ticket\ benefit\ \$875|sailing\ ticket\ benefits\ \$875|sailing\ ticket\ benefit\ each\ quarter|sailing\ ticket\ benefits\ each\ quarter|sailing\ ticket\ benefit\ per\ quarter|sailing\ ticket\ benefits\ per\ quarter|sailing\ ticket\ benefit\ every\ semester|sailing\ ticket\ benefits\ every\ semester|sailing\ ticket\ benefit\ each\ semester|sailing\ ticket\ benefits\ each\ semester|sailing\ ticket\ benefit\ per\ semester|sailing\ ticket\ benefits\ per\ semester|sailing\ ticket\ benefit\ every\ trimester|sailing\ ticket\ benefits\ every\ trimester|sailing\ ticket\ benefit\^|sailing\ ticket\ benefits\^|sailing\ ticket\ benefit\#|sailing\ ticket\ benefits\#|sailing\ ticket\ benefit@|sailing\ ticket\ benefits@|•sailing\ ticket\ benefit|•sailing\ ticket\ benefits|\*\ sailing\ ticket\ benefit|\*\ sailing\ ticket\ benefits|>\ sailing\ ticket\ benefit|>\ sailing\ ticket\ benefits|—\ sailing\ ticket\ benefit|—\ sailing\ ticket\ benefits|–\ sailing\ ticket\ benefit|–\ sailing\ ticket\ benefits|enjoy\ sailing\ ticket\ benefit|enjoy\ sailing\ ticket\ benefits|enjoy\ sailing\ ticket\ benefit\ program|enjoy\ sailing\ ticket\ benefits\ program|get\ sailing\ ticket\ benefit|get\ sailing\ ticket\ benefits|get\ sailing\ ticket\ benefit\ program|get\ sailing\ ticket\ benefits\ program|receive\ sailing\ ticket\ benefit|receive\ sailing\ ticket\ benefits|receive\ sailing\ ticket\ benefit\ program|receive\ sailing\ ticket\ benefits\ program|offering\ sailing\ ticket\ benefit|offering\ sailing\ ticket\ benefits|offering\ sailing\ ticket\ benefit\ program|offering\ sailing\ ticket\ benefits\ program|providing\ sailing\ ticket\ benefit|providing\ sailing\ ticket\ benefits|providing\ sailing\ ticket\ benefit\ program|providing\ sailing\ ticket\ benefits\ program|featuring\ sailing\ ticket\ benefit|featuring\ sailing\ ticket\ benefits|featuring\ sailing\ ticket\ benefit\ program|featuring\ sailing\ ticket\ benefits\ program|sailing\ ticket\ benefit\ \&\ rewards|sailing\ ticket\ benefits\ \&\ rewards|sailing\ ticket\ benefit\ \+\ rewards|sailing\ ticket\ benefits\ \+\ rewards|sailing\ ticket\ benefit\ \&\ savings|sailing\ ticket\ benefits\ \&\ savings|sailing\ ticket\ benefit\ \+\ savings|sailing\ ticket\ benefits\ \+\ savings|sailing\ ticket\ benefit\ \&\ discounts|sailing\ ticket\ benefits\ \&\ discounts|sailing\ ticket\ benefit\ \+\ discounts|sailing\ ticket\ benefits\ \+\ discounts|‹sailing\ ticket\ benefit›|‹sailing\ ticket\ benefits›|„sailing\ ticket\ benefit“|„sailing\ ticket\ benefits“|〈sailing\ ticket\ benefit〉|〈sailing\ ticket\ benefits〉|​sailing\ ticket\ benefit|​sailing\ ticket\ benefits|sailing\ ticket\ benefit​|sailing\ ticket\ benefits​|⁠sailing\ ticket\ benefit|⁠sailing\ ticket\ benefits|sailing\ ticket\ benefit⁠|sailing\ ticket\ benefits⁠|﻿sailing\ ticket\ benefit|﻿sailing\ ticket\ benefits|sailing\ ticket\ benefit﻿|sailing\ ticket\ benefits﻿)[.!)]?$/.test(x));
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
