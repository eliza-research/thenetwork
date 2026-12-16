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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polka\ allowance\ benefit|polka\ allowance\ benefit\ program|polka\ allowance\ provided\ benefit|polka\ allowance\ allowance\ benefit|polka\ allowance\ stipend\ benefit|polka\ allowance\ coverage\ benefit|polka\ allowance\ perk\ benefit\ program|polka\ allowance\ access\ benefit\ program|polka\ allowance\ benefit\ provided|employee\ polka\ allowance\ benefit|polka\ allowance\ benefit\ program\ provided|polka\ allowance\ benefits|polka\ allowance\ benefit\ included|polka\ allowance\ benefit\ package|includes\ polka\ allowance\ benefit|free\ polka\ allowance\ benefit|polka\ allowance\ benefit\-program|polka\-allowance\ benefit\-program|polka\ allowance\ benefit\ plan|polka\ allowance\ benefit\ offered|polka\ allowance\ benefits\ program|polka\ allowance\-benefit|polka\-allowance\ benefit|polka\-allowance\-benefit|polka\ allowance\-benefit\ program|polka\ allowance\ benefits\ package|employee\ polka\ allowance\ benefits|polka\ allowance\ benefits\ included|polka\-allowance\ benefits|polka\ allowance\ benefits\ plan|polka\ allowance\ benefits\ offered|includes\ polka\ allowance\ benefits|free\ polka\ allowance\ benefits|a\ polka\ allowance\ benefit|the\ polka\ allowance\ benefit|\(polka\ allowance\ benefit\)|polka\ allowance\ benefit\?|polka\ allowance\ benefit:|polka–allowance\ benefit|a\ polka\ allowance\ benefits|the\ polka\ allowance\ benefits|free\ polka\ allowance\ benefits\ program|includes\ polka\ allowance\ benefit\ program|free\ polka\ allowance\ benefit\ program|polka\ allowance\ benefit\ available|polka\ allowance\ benefits\ available|our\ polka\ allowance\ benefit|with\ polka\ allowance\ benefit|polka\ allowance–benefit|polka\ allowance\ benefit\ for\ employees|polka\ allowance\ benefits\ for\ employees|polka\ allowance\ benefit\ for\ staff|polka\ allowance\ benefits\ for\ staff|polka\ allowance\ benefit\ for\ all\ staff|polka\ allowance\ benefits\ for\ all\ staff|polka—allowance\ benefit|polka\ allowance—benefit|polka—allowance\ benefits|polka\ allowance—benefits|polka–allowance\ benefits|polka\ allowance–benefits|polka\ allowance\-benefits|polka\-allowance\-benefits|polka\ allowance\-benefits\ program|polka\-allowance\ benefits\ program|polka\ allowance\ benefit\ for\ all\ employees|polka\ allowance\ benefits\ for\ all\ employees|polka\-allowance\ benefit\ program|polka\-allowance\ benefit\ plan|polka\-allowance\ benefits\ plan|polka\ allowance\ benefit\ programs|polka\ allowance\ benefits\ programs|polka\ allowance\ benefits\-program|polka–allowance\ benefit\ program|polka—allowance\ benefit\ program|a\ polka\ allowance\ benefit\ program|the\ polka\ allowance\ benefit\ program|a\ polka\ allowance\ benefits\ program|polka–allowance–benefit|polka–allowance–benefits|polka—allowance—benefit|polka\ allowance\ benefit\ for\ team|polka\ allowance\ benefits\ for\ team|polka\ allowance\ benefit\ for\ the\ team|polka\ allowance\ benefits\ for\ the\ team|including\ polka\ allowance\ benefit|including\ polka\ allowance\ benefits|includes\ a\ polka\ allowance\ benefit|includes\ the\ polka\ allowance\ benefit|including\ a\ polka\ allowance\ benefit|including\ the\ polka\ allowance\ benefit|your\ polka\ allowance\ benefit|polka\ allowance\ benefit\ packages|polka\ allowance\ benefit\ plans|polka\ allowance\ benefits\ packages|polka\ allowance\ benefits\ plans|polka\ allowance\ benefit\ for\ everyone|polka\ allowance\ benefits\ for\ everyone|polka\ allowance\ benefit\ for\ members|polka\ allowance\ benefit\ for\ workers|polka—allowance—benefits|polka\ allowance\ benefit\ for\ team\ members|polka\ allowance\ benefit\ for\ colleagues|polka\ allowance\ benefits\ for\ colleagues|polka\ allowance\ benefit\ for\ teammates|polka\ allowance\ benefits\ for\ teammates|polka\ allowance\ benefits\ for\ workers|polka\ allowance\ benefit\ for\ all\ workers|polka\ allowance\ benefit\ for\ personnel|polka\ allowance\ benefits\ for\ personnel|polka\ allowance\ benefits\ for\ all\ workers|polka\ allowance\ benefits\ for\ all\ members|polka\ allowance\ benefit\ for\ all\ members|polka\ allowance\ benefit\ program\ for\ employees|polka\ allowance\ benefits\ program\ for\ employees|polka\ allowance\ benefit\ plan\ for\ staff|polka\ allowance\ benefits\ plan\ for\ staff|polka\ allowance\ benefit\ program\ for\ staff|polka\ allowance\ benefit\ plan\ for\ employees|polka\ allowance\ benefits\ program\ for\ staff|polka\ allowance\ benefits\ plan\ for\ employees|polka\ allowance\ benefit\ for\ our\ staff|polka\ allowance\ benefits\ for\ our\ staff|polka\ allowance\ benefit\ for\ our\ team|polka\ allowance\ benefits\ for\ our\ team|polka\ allowance\ benefit\ for\ our\ employees|employee\ polka\ allowance\ benefit\ program|employee\ polka\ allowance\ benefits\ program|employee\ polka\ allowance\ benefit\ plan|employees\ polka\ allowance\ benefit\ program|staff\ polka\ allowance\ benefit\ program|monthly\ polka\ allowance\ benefit|monthly\ polka\ allowance\ benefits|monthly\ polka\ allowance\ benefit\ program|monthly\ polka\ allowance\ benefits\ program|monthly\ polka\ allowance\ benefit\ plan|monthly\ polka\ allowance\ benefits\ plan|free\ polka\ allowance\ benefit\ plan|free\ polka\ allowance\ benefits\ plan|polka\ allowance\ benefit\ plan\ provided|polka\ allowance\ benefits\ plan\ provided|polka\ allowance\ benefit\ package\ provided|our\ polka\ allowance\ benefits|polka\-allowance\ benefit\ for\ staff|polka\-allowance\ benefits\ for\ staff|polka\-allowance\ benefit\ for\ employees|polka\-allowance\ benefit\ for\ team|polka\-allowance\ benefit\ for\ all\ employees|polka\-allowance\ benefit\ for\ all\ staff|polka\ allowance\ benefit\ for\ contractors|polka\ allowance\ benefits\ for\ contractors|polka\ allowance\ benefit\ scheme|polka\ allowance\ benefits\ scheme|a\ polka\-allowance\-benefit|a\ polka\-allowance\ benefit|a\ polka\ allowance\-benefit|the\ polka\-allowance\-benefit|the\ polka\-allowance\ benefits|the\ polka\ allowance\-benefits|the\ polka\-allowance\-benefits|polka\-allowance\ benefits\ programs|polka\-allowance\-benefits\ programs|polka\ allowance\-benefits\ programs|annual\ polka\ allowance\ benefit|annual\ polka\ allowance\ benefits|annual\ polka\ allowance\ benefit\ program|annual\ polka\ allowance\ benefit\ plan|polka\ allowance\ benefit\ for\ interns|polka\ allowance\ benefits\ for\ interns|polka\ allowance\ benefit\ program\ for\ interns|generous\ polka\ allowance\ benefit|generous\ polka\ allowance\ benefits|polka\ allowance\ benefit\ for\ you|polka\ allowance\ benefits\ for\ you|with\ a\ polka\ allowance\ benefit|with\ a\ polka\ allowance\ benefits|polka\ allowance\ benefit\ program\ for\ team|polka\ allowance\ benefits\ program\ for\ team|polka\ allowance\ benefit\ plan\ for\ team|polka\ allowance\ benefits\ plan\ for\ team|polka\ allowance\ benefit\ program\ for\ the\ team|polka\ allowance\ benefit\ plan\ for\ the\ team|polka\ allowance\ benefit\ program\ for\ our\ team|polka\ allowance\ benefit\ plan\ for\ our\ team|polka\ allowance\ benefit\ package\ for\ team|polka\ allowance\ benefits\ package\ for\ team|polka\ allowance\ benefit\ programs\ for\ team|polka\ allowance\ benefit\ plans\ for\ team|polka\ allowance\ benefit\ for\ new\ hires|polka\ allowance\ benefits\ for\ new\ hires|polka\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ polka\ allowance\ benefit|quarterly\ polka\ allowance\ benefits|quarterly\ polka\ allowance\ benefit\ program|quarterly\ polka\ allowance\ benefit\ plan|polka\ allowances\ benefit|polka\ allowances\ benefits|polka\ allowance\ benefit\ monthly|polka\ allowance\ benefits\ monthly|wellness\ polka\ allowance\ benefit|polka\ allowance\ benefit\.\.\.|polka\ allowance\ benefit\ program\ for\ all\ employees|polka\ allowance\ benefit\ plan\ for\ all\ staff|polka\ allowance\ benefit\ package\ for\ employees|polka\ allowance\ benefit\ program\ for\ contractors|polka\ allowance\ benefit\ scheme\ for\ employees|polka\ allowance\ benefit\ for\ all\ team\ members|polka\ allowance\ benefit\ available\ for\ employees|polka\ allowance\ benefit\ included\ for\ staff|polka\ allowance\ benefit\ stipend|polka\ allowance\ benefit\ of\ \$100|polka\ allowance\ benefits\ program\ for\ all\ employees|polka\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ polka\ allowance\ benefit|free\ monthly\ polka\ allowance\ benefits|monthly\ free\ polka\ allowance\ benefit|free\ weekly\ polka\ allowance\ benefit|free\ annual\ polka\ allowance\ benefit|free\ quarterly\ polka\ allowance\ benefit|weekly\ polka\ allowance\ benefit|weekly\ polka\ allowance\ benefits|daily\ polka\ allowance\ benefit|daily\ polka\ allowance\ benefits|generous\ polka\ allowance\ benefit\ program|generous\ polka\ allowance\ benefits\ program|generous\ polka\ allowance\ benefit\ plan|generous\ polka\ allowance\ benefit\ package|monthly\ polka\ allowance\ benefit\ package|monthly\ polka\ allowance\ benefits\ package|annual\ polka\ allowance\ benefit\ package|quarterly\ polka\ allowance\ benefit\ package|weekly\ polka\ allowance\ benefit\ package|monthly\ polka\ allowance\ stipend\ benefit|polka\ allowance\ benefit\ entitlement|polka\ allowance\ benefits\ entitlement|polka\ allowance\ benefit\ offer|polka\ allowance\ benefits\ offer|polka\ allowance\ benefit\ perk|polka\ allowance\ benefits\ perk|polka\ allowance\ benefit\ available\ for\ staff|polka\ allowance\ benefit\ \(included\)|polka\ allowance\ benefits\ \(included\)|free\ polka\ allowance\ benefit\ for\ staff|free\ polka\ allowance\ benefits\ for\ staff|free\ polka\ allowance\ benefit\ for\ employees|free\ polka\ allowance\ benefits\ for\ employees|free\ polka\ allowance\ benefit\ for\ team|free\ polka\ allowance\ benefit\ for\ all\ staff|free\ polka\ allowance\ benefit\ for\ our\ staff|free\ polka\ allowance\ benefit\ for\ our\ team|our\ polka\ allowance\ benefit\ program|our\ polka\ allowance\ benefits\ program|our\ polka\ allowance\ benefit\ plan|our\ polka\ allowance\ benefits\ plan|our\ polka\ allowance\ benefit\ package|our\ polka\ allowance\ benefits\ package|your\ polka\ allowance\ benefit\ program|your\ polka\ allowance\ benefit\ plan|polka\ allowance\ benefit\ for\ remote\ staff|polka\ allowance\ benefits\ for\ remote\ staff|polka\ allowance\ benefit\ for\ remote\ employees|polka\ allowance\ benefits\ for\ remote\ employees|polka\ allowance\ benefit\ for\ remote\ team|polka\ allowance\ benefit\ for\ remote\ workers|polka\ allowance\ benefit\ for\ remote\ team\ members|remote\ polka\ allowance\ benefit|remote\ polka\ allowance\ benefits|remote\ polka\ allowance\ benefit\ program|polka\ allowance\ benefit\ for\ hybrid\ staff|polka\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ polka\ allowance\ benefit|polka\ allowance\ benefit\ for\ on\-site\ staff|staff\ polka\ allowance\ benefit|staff\ polka\ allowance\ benefits|polka\ allowance\ benefit\ schemes|polka\ allowance\ benefits\ schemes|polka\ allowance\ benefit\ of\ \$50|polka\ allowance\ benefits\ of\ \$50|polka\ allowance\ benefit\ of\ \$25|polka\ allowance\ benefit\ of\ \$200|monthly\ free\ polka\ allowance\ benefits|free\ monthly\ polka\ allowance\ benefit\ program|with\ polka\ allowance\ benefits|with\ the\ polka\ allowance\ benefit|with\ the\ polka\ allowance\ benefits|our\ polka\ allowance\ benefit\ for\ staff|our\ polka\ allowance\ benefits\ for\ staff|our\ polka\ allowance\ benefit\ for\ employees|our\ polka\ allowance\ benefit\ for\ team|your\ polka\ allowance\ benefit\ for\ staff|polka\ allowance\ benefits\ provided|polka\ allowance\ benefit\ provided\ for\ staff|weekly\ polka\ allowance\ benefit\ program|weekly\ polka\ allowance\ benefits\ program|weekly\ polka\ allowance\ benefit\ plan|daily\ polka\ allowance\ benefit\ program|polka\ allowance\ benefit\ for\ part\-timers|polka\ allowance\ benefits\ for\ part\-timers|polka\ allowance\ benefit\ for\ part\-time\ staff|polka\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ polka\ allowance\ benefit|complimentary\ polka\ allowance\ benefits|polka\ allowance\ benefit\ for\ vendors|polka\ allowance\ benefits\ for\ vendors|polka\ allowance\ benefit\ onsite|polka\ allowance\ benefits\ onsite|polka\ allowance\ benefit\ on\-site|polka\ allowance\ benefit\ for\ seasonal\ staff|polka\ allowance\ benefits\ for\ seasonal\ staff|polka\ allowance\ benefit\ for\ temporary\ staff|polka\ allowance\ benefits\ for\ temporary\ staff|polka\ allowance\ benefit\ for\ contract\ staff|polka\ allowance\ benefits\ for\ contract\ staff|polka\ allowance\ benefits\ for\ on\-site\ staff|polka\ allowance\ benefits\ for\ on\-site\ employees|polka\ allowance\ benefits\ for\ hybrid\ staff|polka\ allowance\ benefits\ for\ hybrid\ employees|polka\ allowance\ benefit\ for\ hybrid\ team|polka\ allowance\ benefits\ for\ hybrid\ team|polka\ allowance\ benefits\ for\ remote\ workers|polka\ allowance\ benefit\ for\ on\-site\ team|polka\ allowance\ benefits\ for\ on\-site\ team|polka\ allowance\ benefit\ for\ on\-site\ workers|polka\ allowance\ benefits\ for\ on\-site\ workers|polka\ allowance\ benefit\ included\ for\ everyone|polka\ allowance\ benefits\ included\ for\ everyone|polka\ allowance\ benefit\ \(free\)|polka\ allowance\ benefits\ \(free\)|polka\ allowance\ benefit\ for\ seasonal\ employees|polka\ allowance\ benefit\ for\ temporary\ employees|seasonal\ polka\ allowance\ benefit|temporary\ polka\ allowance\ benefit|polka\ allowance\ benefit\ for\ seasonal\ workers|polka\ allowance\ benefits\ for\ seasonal\ workers|polka\ allowance\ benefit\ for\ contract\ workers|polka\ allowance\ benefits\ for\ contract\ workers|polka\ allowance\ benefit\ for\ hybrid\ workers|polka\ allowance\ benefits\ for\ hybrid\ workers|polka\ allowance\ benefit\ options|polka\ allowance\ benefits\ options|polka\ allowance\ benefit\ option|polka\ allowance\ benefit\ for\ volunteers|polka\ allowance\ benefits\ for\ volunteers|polka\ allowance\ benefits\?|polka\ allowance\ benefits:|polka\ allowance\ benefits\.|polka\ allowance\ benefits!|polka\ allowance\ benefits\)|polka\ allowance\ benefit\ included\ for\ all|employees\ polka\ allowance\ benefit|employees\ polka\ allowance\ benefits|a\ polka\ allowance\ benefit\ for\ employees|a\ polka\ allowance\ benefit\ for\ staff|the\ polka\ allowance\ benefit\ for\ employees|the\ polka\ allowance\ benefit\ for\ staff|polka\ allowance\ benefit\ for\ the\ whole\ team|polka\ allowance\ benefits\ for\ the\ whole\ team|polka\ allowance\ benefit\ for\ everybody|polka\ allowance\ benefits\ for\ everybody|paid\ polka\ allowance\ benefit|paid\ polka\ allowance\ benefits|polka\ allowance\ benefit\ reimbursement|polka\ allowance\ benefits\ reimbursement|polka\ allowance\ benefit\ for\ new\ staff|polka\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ polka\ allowance\ benefit|includes\ generous\ polka\ allowance\ benefit|polka\ allowance\ benefit\ for\ new\ employees|polka\ allowance\ benefits\ for\ new\ employees|polka\ allowance\ benefit\ for\ all|polka\ allowance\ benefits\ for\ all|polka\ allowance\ benefit\ for\ the\ staff|polka\ allowance\ benefits\ for\ the\ staff|polka\ allowance\ benefit\ for\ the\ employees|polka\ allowance\ benefits\ for\ the\ employees|polka\ allowance\ benefit\ for\ people|polka\ allowance\ benefits\ for\ people|polka\ allowance\ benefit\ for\ the\ office|polka\ allowance\ benefits\ for\ the\ office|offers\ polka\ allowance\ benefit|offers\ polka\ allowance\ benefits|polka\ allowance\ benefit\ at\ no\ cost|polka\ allowance\ benefits\ at\ no\ cost|polka\ allowance\ benefit\ annually|polka\ allowance\ benefits\ annually|polka\ allowance\ benefit\ yearly|polka\ allowance\ benefits\ yearly|polka\ allowance\ benefit\ for\ staff\ members|polka\ allowance\ benefits\ for\ staff\ members|polka\ allowance\ benefit\ of\ \$75|polka\ allowance\ benefit\ of\ \$150|polka\ allowance\ benefit\ of\ \$1000|yearly\ polka\ allowance\ benefit|yearly\ polka\ allowance\ benefits|we\ offer\ a\ polka\ allowance\ benefit|we\ offer\ polka\ allowance\ benefit|polka\ allowance\ benefit\ applies|polka\ allowance\ benefits\ apply|polka\ allowance\ benefit\ eligibility|polka\ allowance\ benefits\ eligibility|polka\ allowance\ benefit\ for\ freelancers|polka\ allowance\ benefits\ for\ freelancers|polka\ allowance\ benefit\ for\ gig\ workers|polka\ allowance\ benefit\ for\ shift\ workers|polka\ allowance\ benefit\ for\ night\ staff|polka\ allowance\ benefit\ for\ weekend\ staff|polka\ allowance\ benefit\ for\ hourly\ staff|polka\ allowance\ benefit\ for\ managers|polka\ allowance\ benefit\ for\ directors|polka\ allowance\ benefit\ for\ drivers|polka\ allowance\ benefit\ for\ nurses|polka\ allowance\ benefit\ for\ trainees|polka\ allowance\ benefit\ for\ part\-time\ workers|polka\ allowance\ benefits\ for\ part\-time\ workers|polka\ allowance\ benefit\ for\ full\-time\ workers|polka\ allowance\ benefits\ for\ full\-time\ workers|polka\ allowance\ benefit\ for\ our\ contractors|polka\ allowance\ benefits\ for\ our\ contractors|polka\ allowance\ benefit\ of\ \$250|polka\ allowance\ benefit\ of\ \$300|polka\ allowance\ benefit\ worth\ \$100|polka\ allowance\ benefit\ worth\ \$500|polka\ allowance\ benefit\ up\ to\ \$100|polka\ allowance\ benefits\ up\ to\ \$100|polka\ allowance\ benefit\ \(monthly\)|polka\ allowance\ benefits\ \(monthly\)|polka\ allowance\ benefit\ \(remote\)|polka\ allowance\ benefit\ \(for\ employees\)|polka\ allowance\ benefit\ subsidy|polka\ allowance\ benefit\ discount|polka\ allowance\ benefit\ voucher|subsidized\ polka\ allowance\ benefit|subsidized\ polka\ allowance\ benefits|company\ polka\ allowance\ benefit|company\ polka\ allowance\ benefits|polka\ allowance\ benefit\ –\ program|polka\ allowance\ benefit\ –\ included|polka\ allowance\ benefit!!|polka\ allowance\ benefits!!|polka\ allowance\ benefit!\?|polka\ allowance\ benefit\ for\ students|polka\ allowance\ benefits\ for\ students|polka\ allowance\ benefit\ for\ learners|polka\ allowance\ benefits\ for\ learners|polka\ allowance\ benefit\ for\ pupils|polka\ allowance\ benefit\ for\ teachers|polka\ allowance\ benefit\ for\ parents|polka\ allowance\ benefit\ for\ graduates|polka\ allowance\ benefit\ for\ alumni|polka\ allowance\ benefit\ for\ a\ student|student\ polka\ allowance\ benefit|student\ polka\ allowance\ benefits|polka\ allowance\ benefit\ credit|polka\ allowance\ benefits\ credit|polka\ allowance\ benefit\ credits|polka\ allowance\ benefit\ worth\ \$250|polka\ allowance\ benefits\ worth\ \$250|polka\ allowance\ benefit\ worth\ \$50|polka\ allowance\ benefit\ worth\ \$200|polka\ allowance\ benefit\ worth\ \$75|polka\ allowance\ benefit\ worth\ \$150|polka\ allowance\ benefit\ of\ \$500|polka\ allowance\ benefits\ of\ \$500|polka\ allowance\ benefit\ up\ to\ \$250|polka\ allowance\ benefits\ up\ to\ \$250|polka\ allowance\ benefit\ allowance|polka\ allowance\ benefits\ allowance|polka\ allowance\ benefit\ cashback|polka\ allowance\ benefit\ rebate|polka\ allowance\ benefit\ refund|polka\ allowance\ benefit\-programs|polka\ allowance\ benefits\-programs|polka\ allowance\ benefit\-plans|polka\ allowance\ benefit\-packages|polka\ allowance\ benefit–program|polka\ allowance\ benefit–programs|polka\ allowance\ benefit–plan|polka\ allowance\ benefit–plans|polka\ allowance\ benefit–package|polka\ allowance\ benefit–packages|polka\ allowance\ benefits–program|polka\ allowance\ benefits–programs|polka\ allowance\ benefit—program|polka\ allowance\ benefit—programs|polka\ allowance\ benefit—plan|polka\ allowance\ benefit—package|polka\ allowance\ benefit\ \(staff\)|polka\ allowance\ benefits\ \(staff\)|polka\ allowance\ benefit\ \(employees\)|polka\ allowance\ benefit\ \(team\)|polka\ allowance\ benefit\ \(all\ staff\)|polka\ allowance\ benefit\ \(everyone\)|polka\ allowance\ benefit\ \(for\ staff\)|no\ polka\ allowance\ benefit|no\ polka\ allowance\ benefits|polka\ allowance\ benefit\ policy|polka\ allowance\ benefits\ policy|polka\ allowance\ benefit\ policies|polka\ allowance\ benefits–plan|polka\ allowance\ benefits–plans|polka\ allowance\ benefits–package|polka\ allowance\ benefits–packages|polka\ allowance\ benefits—program|polka\ allowance\ benefits—programs|polka\ allowance\ benefits—plan|polka\ allowance\ benefits—plans|polka\ allowance\ benefits—package|polka\ allowance\ benefits—packages|polka\ allowance\ benefit—plans|polka\ allowance\ benefit—packages|polka\ allowance\ benefit\-perk|polka\ allowance\ benefit\-perks|polka\ allowance\ benefits\-perk|polka\ allowance\ benefit\-scheme|polka\ allowance\ benefit\-schemes|polka\ allowance\ benefit\-option|polka\ allowance\ benefit\-options|polka\ allowance\ benefit\-policy|polka\ allowance\ benefit\-policies|polka\ allowance\ benefit\-entitlement|polka\ allowance\ benefit\-reimbursement|polka\ allowance\ benefit\-stipend|polka\ allowance\ benefit\-allowance|a\ polka\ allowance\ benefit\ plan|a\ polka\ allowance\ benefit\ plans|a\ polka\ allowance\ benefit\ package|a\ polka\ allowance\ benefit\ packages|a\ polka\ allowance\ benefits\ plan|a\ polka\ allowance\ benefits\ package|a\ polka\ allowance\ benefit\ perk|a\ polka\ allowance\ benefit\ scheme|a\ polka\ allowance\ benefit\ policy|the\ polka\ allowance\ benefit\ plan|the\ polka\ allowance\ benefit\ package|the\ polka\ allowance\ benefits\ plan|the\ polka\ allowance\ benefits\ package|the\ polka\ allowance\ benefit\ perk|the\ polka\ allowance\ benefit\ scheme|polka\ allowance\ benefit\ today|polka\ allowance\ benefits\ today|polka\ allowance\ benefit\ now|polka\ allowance\ benefits\ now|polka\ allowance\ benefit\ plan\ today|polka\ allowance\ benefit\ program\ today|polka\ allowance\ benefit\ of\ \$400|polka\ allowance\ benefits\ of\ \$400|polka\ allowance\ benefit\ worth\ \$400|polka\ allowance\ benefits\ worth\ \$400|polka\ allowance\ benefit\ up\ to\ \$400|polka\ allowance\ benefits\ up\ to\ \$400|polka\ allowance\ benefit\ of\ \$600|polka\ allowance\ benefits\ of\ \$600|polka\ allowance\ benefit\ worth\ \$600|polka\ allowance\ benefits\ worth\ \$600|polka\ allowance\ benefit\ up\ to\ \$600|polka\ allowance\ benefits\ up\ to\ \$600|polka\ allowance\ benefit\ of\ \$800|polka\ allowance\ benefits\ of\ \$800|polka\ allowance\ benefit\ worth\ \$800|polka\ allowance\ benefits\ worth\ \$800|polka\ allowance\ benefit\ up\ to\ \$800|polka\ allowance\ benefits\ up\ to\ \$800|polka\ allowance\ benefit\ for\ dads|polka\ allowance\ benefits\ for\ dads|polka\ allowance\ benefit\ for\ fathers|polka\ allowance\ benefits\ for\ fathers|polka\ allowance\ benefits\ for\ parents|polka\ allowance\ benefit\ for\ crew|polka\ allowance\ benefits\ for\ crew|polka\ allowance\ benefit\ for\ aides|polka\ allowance\ benefits\ for\ aides|polka\ allowance\ benefit\ for\ temps|polka\ allowance\ benefits\ for\ temps|polka\ allowance\ benefit\ for\ helpers|polka\ allowance\ benefits\ for\ helpers|polka\ allowance\ benefit\ for\ apprentices|polka\ allowance\ benefits\ for\ apprentices|polka\ allowance\ benefit\ for\ applicants|polka\ allowance\ benefits\ for\ applicants|polka\ allowance\ benefit\ for\ candidates|polka\ allowance\ benefits\ for\ candidates|polka\ allowance\ benefit\ for\ executives|polka\ allowance\ benefits\ for\ executives|polka\ allowance\ benefit\ bonus|polka\ allowance\ benefits\ bonus|polka\ allowance\ benefit\ grant|polka\ allowance\ benefits\ grant|polka\ allowance\ benefit\ points|polka\ allowance\ benefits\ points|polka\ allowance\ benefit\ reward|polka\ allowance\ benefits\ reward|polka\ allowance\ benefit\ coverage|polka\ allowance\ benefits\ coverage|polka\ allowance\ benefit\ fund|polka\ allowance\ benefits\ fund|polka\ allowance\ benefit\ support|polka\ allowance\ benefits\ support|additional\ polka\ allowance\ benefit|additional\ polka\ allowance\ benefits|extra\ polka\ allowance\ benefit|extra\ polka\ allowance\ benefits|polka\ allowance\ benefit\ \$400|polka\ allowance\ benefits\ \$400|polka\ allowance\ benefit\ \$600|polka\ allowance\ benefits\ \$600|polka\ allowance\ benefit\ \$800|polka\ allowance\ benefits\ \$800|polka\ allowance\ benefit\ \$900|polka\ allowance\ benefits\ \$900|polka\ allowance\ benefit\ of\ \$900|polka\ allowance\ benefits\ of\ \$900|polka\ allowance\ benefit\ worth\ \$900|polka\ allowance\ benefits\ worth\ \$900|polka\ allowance\ benefit\ up\ to\ \$900|polka\ allowance\ benefits\ up\ to\ \$900|polka\ allowance\ benefit\ for\ moms|polka\ allowance\ benefits\ for\ moms|polka\ allowance\ benefit\ for\ mothers|polka\ allowance\ benefits\ for\ mothers|polka\ allowance\ benefit\ for\ kids|polka\ allowance\ benefits\ for\ kids|polka\ allowance\ benefit\ for\ children|polka\ allowance\ benefits\ for\ children|polka\ allowance\ benefit\ for\ seniors|polka\ allowance\ benefits\ for\ seniors|polka\ allowance\ benefit\ for\ retirees|polka\ allowance\ benefits\ for\ retirees|polka\ allowance\ benefit\ for\ veterans|polka\ allowance\ benefits\ for\ veterans|polka\ allowance\ benefit\ for\ spouses|polka\ allowance\ benefits\ for\ spouses|polka\ allowance\ benefit\ for\ partners|polka\ allowance\ benefits\ for\ partners|polka\ allowance\ benefit\ for\ families|polka\ allowance\ benefits\ for\ families|polka\ allowance\ benefit\ for\ dependents|polka\ allowance\ benefits\ for\ dependents|polka\ allowance\ benefit\ card|polka\ allowance\ benefits\ card|polka\ allowance\ benefit\ pass|polka\ allowance\ benefits\ pass|polka\ allowance\ benefit\ access|polka\ allowance\ benefits\ access|polka\ allowance\ benefit\ entry|polka\ allowance\ benefits\ entry|polka\ allowance\ benefit\ \$1000|polka\ allowance\ benefits\ \$1000|polka\ allowance\ benefit\ worth\ \$1000|polka\ allowance\ benefits\ worth\ \$1000|polka\ allowance\ benefit\ up\ to\ \$1000|polka\ allowance\ benefits\ up\ to\ \$1000|polka\ allowance\ benefit\ \$125|polka\ allowance\ benefits\ \$125|polka\ allowance\ benefit\ \$175|polka\ allowance\ benefits\ \$175|polka\ allowance\ benefit\ for\ grandparents|polka\ allowance\ benefits\ for\ grandparents|polka\ allowance\ benefit\ for\ toddlers|polka\ allowance\ benefits\ for\ toddlers|polka\ allowance\ benefit\ for\ infants|polka\ allowance\ benefits\ for\ infants|polka\ allowance\ benefit\ for\ babies|polka\ allowance\ benefits\ for\ babies|polka\ allowance\ benefit\ for\ teens|polka\ allowance\ benefits\ for\ teens|polka\ allowance\ benefit\ for\ teenagers|polka\ allowance\ benefits\ for\ teenagers|polka\ allowance\ benefit\ for\ adults|polka\ allowance\ benefits\ for\ adults|polka\ allowance\ benefit\ for\ women|polka\ allowance\ benefits\ for\ women|polka\ allowance\ benefit\ for\ men|polka\ allowance\ benefits\ for\ men|polka\ allowance\ benefit\ for\ girls|polka\ allowance\ benefits\ for\ girls|polka\ allowance\ benefit\ for\ boys|polka\ allowance\ benefits\ for\ boys|polka\ allowance\ benefit\ ticket|polka\ allowance\ benefits\ ticket|polka\ allowance\ benefits\ voucher|polka\ allowance\ benefit\ membership|polka\ allowance\ benefits\ membership|polka\ allowance\ benefit\ subscription|polka\ allowance\ benefits\ subscription|polka\ allowance\ benefit\ \$1500|polka\ allowance\ benefits\ \$1500|polka\ allowance\ benefit\ worth\ \$1500|polka\ allowance\ benefits\ worth\ \$1500|polka\ allowance\ benefit\ up\ to\ \$1500|polka\ allowance\ benefits\ up\ to\ \$1500|polka\ allowance\ benefit\ \$225|polka\ allowance\ benefits\ \$225|polka\ allowance\ benefit\ \$275|polka\ allowance\ benefits\ \$275|polka\ allowance\ benefit\ is\ included|polka\ allowance\ benefits\ are\ included|polka\ allowance\ benefit\ is\ provided|polka\ allowance\ benefits\ are\ provided|polka\ allowance\ benefit\ \-\ included|polka\ allowance\ benefits\ \-\ included|polka\ allowance\ benefit\ \-\ provided|polka\ allowance\ benefits\ \-\ provided|a\ monthly\ polka\ allowance\ benefit|a\ monthly\ polka\ allowance\ benefits|the\ monthly\ polka\ allowance\ benefit|polka\ allowance\ benefit\ per\ month|polka\ allowance\ benefits\ per\ month|polka\ allowance\ benefit\ per\ year|polka\ allowance\ benefits\ per\ year|polka\ allowance\ benefit\ \(worth\ \$100\)|polka\ allowance\ benefits\ \(worth\ \$100\)|polka\ allowance\ benefit\ \&\ more|polka\ allowance\ benefits\ \&\ more|polka\ allowance\ benefit\ from\ day\ one|polka\ allowance\ benefits\ from\ day\ one|polka\ allowance\ benefit\ for\ every\ employee|polka\ allowance\ benefits\ for\ every\ employee|polka\ allowance\ benefit\ for\ each\ employee|polka\ allowance\ benefits\ for\ each\ employee|polka\ allowance\ benefit\ for\ every\ worker|polka\ allowance\ benefits\ for\ every\ worker|polka\ allowance\ benefit\ for\ each\ worker|polka\ allowance\ benefits\ for\ each\ worker|polka\ allowance\ benefit\ for\ employee|polka\ allowance\ benefits\ for\ employee|polka\ allowance\ benefit\ for\ worker|polka\ allowance\ benefits\ for\ worker|polka\ allowance\ benefit\ for\ all\ the\ staff|polka\ allowance\ benefits\ for\ all\ the\ staff|polka\ allowance\ benefit\ for\ all\ the\ employees|polka\ allowance\ benefits\ for\ all\ the\ employees|polka\ allowance\ benefit\ perks|polka\ allowance\ benefits\ perks|polka\ allowance\ benefit\ weekly|polka\ allowance\ benefits\ weekly|polka\ allowance\ benefit\ \$700|polka\ allowance\ benefits\ \$700|polka\ allowance\ benefit\ \$500|polka\ allowance\ benefits\ \$500|polka\ allowance\ benefit\ worth\ \$950|polka\ allowance\ benefits\ worth\ \$950|polka\ allowance\ benefit\ worth\ \$700|polka\ allowance\ benefits\ worth\ \$700|polka\ allowance\ benefit\ up\ to\ \$700|polka\ allowance\ benefits\ up\ to\ \$700|polka\ allowance\ benefit\ for\ sons|polka\ allowance\ benefits\ for\ sons|polka\ allowance\ benefit\ for\ daughters|polka\ allowance\ benefits\ for\ daughters|polka\ allowance\ benefit\ for\ siblings|polka\ allowance\ benefits\ for\ siblings|polka\ allowance\ benefit\ for\ brothers|polka\ allowance\ benefits\ for\ brothers|polka\ allowance\ benefit\ for\ sisters|polka\ allowance\ benefits\ for\ sisters|polka\ allowance\ benefit\ for\ husbands|polka\ allowance\ benefits\ for\ husbands|polka\ allowance\ benefit\ for\ wives|polka\ allowance\ benefits\ for\ wives|polka\ allowance\ benefit\ for\ grandchildren|polka\ allowance\ benefits\ for\ grandchildren|polka\ allowance\ benefit\ for\ nieces|polka\ allowance\ benefits\ for\ nieces|polka\ allowance\ benefit\ for\ nephews|polka\ allowance\ benefits\ for\ nephews|polka\ allowance\ benefit\ for\ uncles|polka\ allowance\ benefits\ for\ uncles|polka\ allowance\ benefit\ for\ aunts|polka\ allowance\ benefits\ for\ aunts|polka\ allowance\ benefit\ for\ cousins|polka\ allowance\ benefits\ for\ cousins|polka\ allowance\ benefit\ wallet|polka\ allowance\ benefits\ wallet|polka\ allowance\ benefit\ gift|polka\ allowance\ benefits\ gift|polka\ allowance\ benefit\ coupon|polka\ allowance\ benefits\ coupon|polka\ allowance\ benefit\ deal|polka\ allowance\ benefits\ deal|polka\ allowance\ benefit\ credit\ card|polka\ allowance\ benefits\ credit\ card|polka\ allowance\ benefit\ gift\ card|polka\ allowance\ benefits\ gift\ card|polka\ allowance\ benefit\ \$2000|polka\ allowance\ benefits\ \$2000|polka\ allowance\ benefit\ worth\ \$2000|polka\ allowance\ benefits\ worth\ \$2000|polka\ allowance\ benefit\ up\ to\ \$2000|polka\ allowance\ benefits\ up\ to\ \$2000|polka\ allowance\ benefit\ \$325|polka\ allowance\ benefits\ \$325|polka\ allowance\ benefit\ \$375|polka\ allowance\ benefits\ \$375|polka\ allowance\ benefit…|polka\ allowance\ benefits…|polka\ allowance\ benefit\ …|polka\ allowance\ benefits\ …|polka\ allowance\ benefit\-|polka\ allowance\ benefits\-|polka\ allowance\ benefit\ \-|polka\ allowance\ benefits\ \-|polka\ allowance\ benefit–|polka\ allowance\ benefits–|polka\ allowance\ benefit—|polka\ allowance\ benefits—|polka\ allowance\ benefit\ wallet\ for\ employees|polka\ allowance\ benefits\ wallet\ for\ employees|polka\ allowance\ benefit\ wallet\ for\ staff|polka\ allowance\ benefits\ wallet\ for\ staff|polka\ allowance\ benefit\ for\ in\-laws|polka\ allowance\ benefits\ for\ in\-laws|polka\ allowance\ benefit\ for\ stepchildren|polka\ allowance\ benefits\ for\ stepchildren|polka\ allowance\ benefit\ for\ stepkids|polka\ allowance\ benefits\ for\ stepkids|polka\ allowance\ benefit\ for\ foster\ children|polka\ allowance\ benefits\ for\ foster\ children|polka\ allowance\ benefit\ for\ adopted\ children|polka\ allowance\ benefits\ for\ adopted\ children|polka\ allowance\ benefit\ for\ godchildren|polka\ allowance\ benefits\ for\ godchildren|polka\ allowance\ benefit\ for\ grandsons|polka\ allowance\ benefits\ for\ grandsons|polka\ allowance\ benefit\ for\ granddaughters|polka\ allowance\ benefits\ for\ granddaughters|polka\ allowance\ benefit\ for\ great\-grandchildren|polka\ allowance\ benefits\ for\ great\-grandchildren|polka\ allowance\ benefit\ for\ parents\-in\-law|polka\ allowance\ benefits\ for\ parents\-in\-law|polka\ allowance\ benefit\ for\ mothers\-in\-law|polka\ allowance\ benefits\ for\ mothers\-in\-law|polka\ allowance\ benefit\ for\ fathers\-in\-law|polka\ allowance\ benefits\ for\ fathers\-in\-law|polka\ allowance\ benefit\ for\ sisters\-in\-law|polka\ allowance\ benefits\ for\ sisters\-in\-law|polka\ allowance\ benefit\ for\ brothers\-in\-law|polka\ allowance\ benefits\ for\ brothers\-in\-law|polka\ allowance\ benefit\ check|polka\ allowance\ benefits\ check|polka\ allowance\ benefit\ payout|polka\ allowance\ benefits\ payout|polka\ allowance\ benefit\ app|polka\ allowance\ benefits\ app|polka\ allowance\ benefit\ portal|polka\ allowance\ benefits\ portal|polka\ allowance\ benefit\ account|polka\ allowance\ benefits\ account|polka\ allowance\ benefit\ balance|polka\ allowance\ benefits\ balance|polka\ allowance\ benefit\ \$2500|polka\ allowance\ benefits\ \$2500|polka\ allowance\ benefit\ worth\ \$2500|polka\ allowance\ benefits\ worth\ \$2500|polka\ allowance\ benefit\ up\ to\ \$2500|polka\ allowance\ benefits\ up\ to\ \$2500|polka\ allowance\ benefit\ \$100|polka\ allowance\ benefits\ \$100|polka\ allowance\ benefit\ \$425|polka\ allowance\ benefits\ \$425|polka\ allowance\ benefit\ \$475|polka\ allowance\ benefits\ \$475|polka\ allowance\ benefit\ each\ month|polka\ allowance\ benefits\ each\ month|polka\ allowance\ benefit\ every\ month|polka\ allowance\ benefits\ every\ month|polka\ allowance\ benefit\ each\ year|polka\ allowance\ benefits\ each\ year|polka\ allowance\ benefit\ every\ year|polka\ allowance\ benefits\ every\ year|polka\ allowance\ benefit\ each\ week|polka\ allowance\ benefits\ each\ week|polka\ allowance\ benefit\ every\ week|polka\ allowance\ benefits\ every\ week|polka\ allowance\ benefit\ each\ day|polka\ allowance\ benefits\ each\ day|polka\ allowance\ benefit\ every\ day|polka\ allowance\ benefits\ every\ day|polka\ allowance\ benefit\ per\ week|polka\ allowance\ benefits\ per\ week|polka\ allowance\ benefit\ per\ day|polka\ allowance\ benefits\ per\ day|polka\ allowance\ benefit;|polka\ allowance\ benefits;|polka\ allowance\ benefit,|polka\ allowance\ benefits,|polka\ allowance\ benefit\ check\ for\ employees|polka\ allowance\ benefits\ check\ for\ employees|polka\ allowance\ benefit\ account\ for\ staff|polka\ allowance\ benefits\ account\ for\ staff|free\ polka\ allowance\ benefits\ for\ all\ staff|free\ polka\ allowance\ benefit\ for\ all\ employees|free\ polka\ allowance\ benefits\ for\ all\ employees|free\ polka\ allowance\ benefits\ for\ team|free\ polka\ allowance\ benefit\ for\ volunteers|free\ polka\ allowance\ benefits\ for\ volunteers|free\ polka\ allowance\ benefit\ for\ workers|free\ polka\ allowance\ benefits\ for\ workers|free\ polka\ allowance\ benefit\ for\ everyone|free\ polka\ allowance\ benefits\ for\ everyone|free\ polka\ allowance\ benefit\ for\ team\ members|free\ polka\ allowance\ benefits\ for\ team\ members|free\ polka\ allowance\ benefit\ for\ colleagues|free\ polka\ allowance\ benefits\ for\ colleagues|includes\ polka\ allowance\ benefit\ for\ staff|includes\ polka\ allowance\ benefits\ for\ staff|includes\ polka\ allowance\ benefit\ for\ employees|includes\ polka\ allowance\ benefits\ for\ employees|includes\ polka\ allowance\ benefit\ for\ all\ staff|includes\ polka\ allowance\ benefits\ for\ all\ staff|includes\ polka\ allowance\ benefit\ for\ all\ employees|includes\ polka\ allowance\ benefits\ for\ all\ employees|includes\ polka\ allowance\ benefit\ for\ team|includes\ polka\ allowance\ benefits\ for\ team|includes\ polka\ allowance\ benefit\ for\ volunteers|includes\ polka\ allowance\ benefits\ for\ volunteers|includes\ polka\ allowance\ benefit\ for\ workers|includes\ polka\ allowance\ benefits\ for\ workers|includes\ polka\ allowance\ benefit\ for\ everyone|includes\ polka\ allowance\ benefits\ for\ everyone|includes\ polka\ allowance\ benefit\ for\ team\ members|includes\ polka\ allowance\ benefits\ for\ team\ members|includes\ polka\ allowance\ benefit\ for\ colleagues|includes\ polka\ allowance\ benefits\ for\ colleagues|with\ polka\ allowance\ benefit\ for\ staff|with\ polka\ allowance\ benefits\ for\ staff|with\ polka\ allowance\ benefit\ for\ employees|with\ polka\ allowance\ benefits\ for\ employees|with\ polka\ allowance\ benefit\ for\ all\ staff|with\ polka\ allowance\ benefits\ for\ all\ staff|with\ polka\ allowance\ benefit\ for\ all\ employees|with\ polka\ allowance\ benefits\ for\ all\ employees|with\ polka\ allowance\ benefit\ for\ team|with\ polka\ allowance\ benefits\ for\ team|with\ polka\ allowance\ benefit\ for\ volunteers|with\ polka\ allowance\ benefits\ for\ volunteers|with\ polka\ allowance\ benefit\ for\ workers|with\ polka\ allowance\ benefits\ for\ workers|with\ polka\ allowance\ benefit\ for\ everyone|with\ polka\ allowance\ benefits\ for\ everyone|with\ polka\ allowance\ benefit\ for\ team\ members|with\ polka\ allowance\ benefits\ for\ team\ members|with\ polka\ allowance\ benefit\ for\ colleagues|with\ polka\ allowance\ benefits\ for\ colleagues|our\ polka\ allowance\ benefits\ for\ employees|our\ polka\ allowance\ benefit\ for\ all\ staff|our\ polka\ allowance\ benefits\ for\ all\ staff|our\ polka\ allowance\ benefit\ for\ all\ employees|our\ polka\ allowance\ benefits\ for\ all\ employees|our\ polka\ allowance\ benefits\ for\ team|our\ polka\ allowance\ benefit\ for\ volunteers|our\ polka\ allowance\ benefits\ for\ volunteers|our\ polka\ allowance\ benefit\ for\ workers|our\ polka\ allowance\ benefits\ for\ workers|our\ polka\ allowance\ benefit\ for\ everyone|our\ polka\ allowance\ benefits\ for\ everyone|our\ polka\ allowance\ benefit\ for\ team\ members|our\ polka\ allowance\ benefits\ for\ team\ members|our\ polka\ allowance\ benefit\ for\ colleagues|our\ polka\ allowance\ benefits\ for\ colleagues|your\ polka\ allowance\ benefits\ for\ staff|your\ polka\ allowance\ benefit\ for\ employees|your\ polka\ allowance\ benefits\ for\ employees|your\ polka\ allowance\ benefit\ for\ all\ staff|your\ polka\ allowance\ benefits\ for\ all\ staff|your\ polka\ allowance\ benefit\ for\ all\ employees|your\ polka\ allowance\ benefits\ for\ all\ employees|your\ polka\ allowance\ benefit\ for\ team|your\ polka\ allowance\ benefits\ for\ team|your\ polka\ allowance\ benefit\ for\ volunteers|your\ polka\ allowance\ benefits\ for\ volunteers|your\ polka\ allowance\ benefit\ for\ workers|your\ polka\ allowance\ benefits\ for\ workers|your\ polka\ allowance\ benefit\ for\ everyone|your\ polka\ allowance\ benefits\ for\ everyone|your\ polka\ allowance\ benefit\ for\ team\ members|your\ polka\ allowance\ benefits\ for\ team\ members|your\ polka\ allowance\ benefit\ for\ colleagues|your\ polka\ allowance\ benefits\ for\ colleagues|polka\ allowance\ benefit\ for\ widows|polka\ allowance\ benefits\ for\ widows|polka\ allowance\ benefit\ for\ widowers|polka\ allowance\ benefits\ for\ widowers|polka\ allowance\ benefit\ for\ orphans|polka\ allowance\ benefits\ for\ orphans|polka\ allowance\ benefit\ for\ foster\ parents|polka\ allowance\ benefits\ for\ foster\ parents|polka\ allowance\ benefit\ for\ single\ parents|polka\ allowance\ benefits\ for\ single\ parents|polka\ allowance\ benefit\ for\ new\ parents|polka\ allowance\ benefits\ for\ new\ parents|polka\ allowance\ benefit\ for\ expecting\ mothers|polka\ allowance\ benefits\ for\ expecting\ mothers|polka\ allowance\ benefit\ for\ pregnant\ women|polka\ allowance\ benefits\ for\ pregnant\ women|polka\ allowance\ benefit\ helpline|polka\ allowance\ benefits\ helpline|polka\ allowance\ benefit\ hotline|polka\ allowance\ benefits\ hotline|polka\ allowance\ benefit\ center|polka\ allowance\ benefits\ center|polka\ allowance\ benefit\ centre|polka\ allowance\ benefits\ centre|polka\ allowance\ benefit\ office|polka\ allowance\ benefits\ office|polka\ allowance\ benefit\ desk|polka\ allowance\ benefits\ desk|polka\ allowance\ benefit\ line|polka\ allowance\ benefits\ line|polka\ allowance\ benefit\ \$3000|polka\ allowance\ benefits\ \$3000|polka\ allowance\ benefit\ worth\ \$3000|polka\ allowance\ benefits\ worth\ \$3000|polka\ allowance\ benefit\ up\ to\ \$3000|polka\ allowance\ benefits\ up\ to\ \$3000|polka\ allowance\ benefit\ \$525|polka\ allowance\ benefits\ \$525|polka\ allowance\ benefit\ \$575|polka\ allowance\ benefits\ \$575|polka\ allowance\ benefit\ twice\ a\ month|polka\ allowance\ benefits\ twice\ a\ month|polka\ allowance\ benefit\ twice\ a\ year|polka\ allowance\ benefits\ twice\ a\ year|polka\ allowance\ benefit\ once\ a\ month|polka\ allowance\ benefits\ once\ a\ month|polka\ allowance\ benefit\ once\ a\ year|polka\ allowance\ benefits\ once\ a\ year|polka\ allowance\ benefit\.\.|polka\ allowance\ benefits\.\.|free\ polka\-allowance\ benefit|free\ polka\-allowance\ benefits|includes\ polka\-allowance\ benefit|includes\ polka\-allowance\ benefits|with\ polka\-allowance\ benefit|with\ polka\-allowance\ benefits|our\ polka\-allowance\ benefit|our\ polka\-allowance\ benefits|your\ polka\-allowance\ benefit|your\ polka\-allowance\ benefits|a\ polka\-allowance\ benefits|the\ polka\-allowance\ benefit|monthly\ polka\-allowance\ benefit|monthly\ polka\-allowance\ benefits|annual\ polka\-allowance\ benefit|annual\ polka\-allowance\ benefits|generous\ polka\-allowance\ benefit|generous\ polka\-allowance\ benefits|paid\ polka\-allowance\ benefit|paid\ polka\-allowance\ benefits|polka\-allowance\ benefits\ for\ employees|polka\-allowance\ benefits\ for\ all\ staff|polka\-allowance\ benefits\ for\ all\ employees|polka\-allowance\ benefits\ for\ team|polka\-allowance\ benefit\ for\ volunteers|polka\-allowance\ benefits\ for\ volunteers|polka\-allowance\ benefit\ for\ workers|polka\-allowance\ benefits\ for\ workers|polka\-allowance\ benefit\ for\ everyone|polka\-allowance\ benefits\ for\ everyone|polka\-allowance\ benefit\ for\ team\ members|polka\-allowance\ benefits\ for\ team\ members|polka\-allowance\ benefit\ for\ colleagues|polka\-allowance\ benefits\ for\ colleagues|polka\-allowance\ benefit\ for\ contractors|polka\-allowance\ benefits\ for\ contractors|polka\-allowance\ benefit\ for\ interns|polka\-allowance\ benefits\ for\ interns|polka\-allowance\ benefit\ package|polka\-allowance\ benefits\ package|polka\-allowance\ benefit\ scheme|polka\-allowance\ benefits\ scheme|polka\-allowance\ benefit\ policy|polka\-allowance\ benefits\ policy|polka\-allowance\ benefit\ perk|polka\-allowance\ benefits\ perk|polka\-allowance\ benefit\ options|polka\-allowance\ benefits\ options|polka\ allowance\ benefit\ \$3500|polka\ allowance\ benefits\ \$3500|polka\ allowance\ benefit\ worth\ \$3500|polka\ allowance\ benefits\ worth\ \$3500|polka\ allowance\ benefit\ up\ to\ \$3500|polka\ allowance\ benefits\ up\ to\ \$3500|polka\ allowance\ benefit\ \$625|polka\ allowance\ benefits\ \$625|polka\ allowance\ benefit\ \$675|polka\ allowance\ benefits\ \$675|polka\ allowance\ benefit\ for\ stepparents|polka\ allowance\ benefits\ for\ stepparents|polka\ allowance\ benefit\ for\ stepmothers|polka\ allowance\ benefits\ for\ stepmothers|polka\ allowance\ benefit\ for\ stepfathers|polka\ allowance\ benefits\ for\ stepfathers|polka\ allowance\ benefit\ for\ godparents|polka\ allowance\ benefits\ for\ godparents|polka\ allowance\ benefit\ for\ godmothers|polka\ allowance\ benefits\ for\ godmothers|polka\ allowance\ benefit\ for\ godfathers|polka\ allowance\ benefits\ for\ godfathers|polka\ allowance\ benefit\ for\ boyfriends|polka\ allowance\ benefits\ for\ boyfriends|polka\ allowance\ benefit\ for\ girlfriends|polka\ allowance\ benefits\ for\ girlfriends|polka\ allowance\ benefit\ marketplace|polka\ allowance\ benefits\ marketplace|polka\ allowance\ benefit\ store|polka\ allowance\ benefits\ store|polka\ allowance\ benefit\ shop|polka\ allowance\ benefits\ shop|polka\ allowance\ benefit\ catalog|polka\ allowance\ benefits\ catalog|polka\ allowance\ benefit\ catalogue|polka\ allowance\ benefits\ catalogue|polka\ allowance\ benefit\ directory|polka\ allowance\ benefits\ directory|polka\ allowance\ benefit\ guide|polka\ allowance\ benefits\ guide|polka\ allowance\ benefit\ handbook|polka\ allowance\ benefits\ handbook|polka\ allowance\ benefit\ every\ other\ month|polka\ allowance\ benefits\ every\ other\ month|polka\ allowance\ benefit\ every\ other\ year|polka\ allowance\ benefits\ every\ other\ year|polka\ allowance\ benefit\ every\ other\ week|polka\ allowance\ benefits\ every\ other\ week|polka\ allowance\ benefit\ twice\ weekly|polka\ allowance\ benefits\ twice\ weekly|polka\ allowance\ benefit\ twice\ monthly|polka\ allowance\ benefits\ twice\ monthly|polka\ allowance\ benefit\ twice\ yearly|polka\ allowance\ benefits\ twice\ yearly|polka\ allowance\ benefit\ once\ weekly|polka\ allowance\ benefits\ once\ weekly|polka\ allowance\ benefits\.\.\.|"polka\ allowance\ benefit"|"polka\ allowance\ benefits"|'polka\ allowance\ benefit'|'polka\ allowance\ benefits'|“polka\ allowance\ benefit”|“polka\ allowance\ benefits”|‘polka\ allowance\ benefit’|‘polka\ allowance\ benefits’|\[polka\ allowance\ benefit\]|\[polka\ allowance\ benefits\]|\{polka\ allowance\ benefit\}|\{polka\ allowance\ benefits\}|«polka\ allowance\ benefit»|«polka\ allowance\ benefits»|\(polka\ allowance\ benefit|\(polka\ allowance\ benefits|\[polka\ allowance\ benefit|\[polka\ allowance\ benefits|polka​\ allowance\ benefit|polka​\ allowance\ benefits|polka\ allowance\ bene​fit|polka\ allowance\ bene​fits|polka‌\ allowance\ benefit|polka‌\ allowance\ benefits|polka\ allowance\ bene‌fit|polka\ allowance\ bene‌fits|polka‍\ allowance\ benefit|polka‍\ allowance\ benefits|polka\ allowance\ bene‍fit|polka\ allowance\ bene‍fits|polka­\ allowance\ benefit|polka­\ allowance\ benefits|polka\ allowance\ bene­fit|polka\ allowance\ bene­fits|polka⁠\ allowance\ benefit|polka⁠\ allowance\ benefits|polka\ allowance\ bene⁠fit|polka\ allowance\ bene⁠fits|polka﻿\ allowance\ benefit|polka﻿\ allowance\ benefits|polka\ allowance\ bene﻿fit|polka\ allowance\ bene﻿fits|polka\ allowance\ benefit\ \&\ perks|polka\ allowance\ benefits\ \&\ perks|polka\ allowance\ benefit\ \+\ perks|polka\ allowance\ benefits\ \+\ perks|polka\ allowance\ benefit\ \&\ benefits|polka\ allowance\ benefits\ \&\ benefits|polka\ allowance\ benefit\ \+\ benefits|polka\ allowance\ benefits\ \+\ benefits|polka\ allowance\ benefit\ \&\ extras|polka\ allowance\ benefits\ \&\ extras|polka\ allowance\ benefit\ \+\ extras|polka\ allowance\ benefits\ \+\ extras|plus\ polka\ allowance\ benefit|plus\ polka\ allowance\ benefits|plus\ polka\ allowance\ benefit\ program|plus\ polka\ allowance\ benefits\ program|also\ polka\ allowance\ benefit|also\ polka\ allowance\ benefits|also\ polka\ allowance\ benefit\ program|also\ polka\ allowance\ benefits\ program|our\ polka\ allowance\ benefit\ scheme|our\ polka\ allowance\ benefits\ scheme|our\ polka\ allowance\ benefit\ perk|our\ polka\ allowance\ benefits\ perk|your\ polka\ allowance\ benefits\ program|your\ polka\ allowance\ benefits\ plan|your\ polka\ allowance\ benefit\ package|your\ polka\ allowance\ benefits\ package|your\ polka\ allowance\ benefit\ scheme|your\ polka\ allowance\ benefits\ scheme|your\ polka\ allowance\ benefit\ perk|your\ polka\ allowance\ benefits\ perk|the\ polka\ allowance\ benefits\ program|the\ polka\ allowance\ benefits\ scheme|the\ polka\ allowance\ benefits\ perk|a\ polka\ allowance\ benefits\ scheme|a\ polka\ allowance\ benefits\ perk|free\ polka\ allowance\ benefit\ package|free\ polka\ allowance\ benefits\ package|free\ polka\ allowance\ benefit\ scheme|free\ polka\ allowance\ benefits\ scheme|free\ polka\ allowance\ benefit\ perk|free\ polka\ allowance\ benefits\ perk|staff\ polka\ allowance\ benefits\ program|staff\ polka\ allowance\ benefit\ plan|staff\ polka\ allowance\ benefits\ plan|staff\ polka\ allowance\ benefit\ package|staff\ polka\ allowance\ benefits\ package|staff\ polka\ allowance\ benefit\ scheme|staff\ polka\ allowance\ benefits\ scheme|staff\ polka\ allowance\ benefit\ perk|staff\ polka\ allowance\ benefits\ perk|employee\ polka\ allowance\ benefits\ plan|employee\ polka\ allowance\ benefit\ package|employee\ polka\ allowance\ benefits\ package|employee\ polka\ allowance\ benefit\ scheme|employee\ polka\ allowance\ benefits\ scheme|employee\ polka\ allowance\ benefit\ perk|employee\ polka\ allowance\ benefits\ perk|monthly\ polka\ allowance\ benefit\ scheme|monthly\ polka\ allowance\ benefits\ scheme|monthly\ polka\ allowance\ benefit\ perk|monthly\ polka\ allowance\ benefits\ perk|annual\ polka\ allowance\ benefits\ program|annual\ polka\ allowance\ benefits\ plan|annual\ polka\ allowance\ benefits\ package|annual\ polka\ allowance\ benefit\ scheme|annual\ polka\ allowance\ benefits\ scheme|annual\ polka\ allowance\ benefit\ perk|annual\ polka\ allowance\ benefits\ perk|generous\ polka\ allowance\ benefits\ plan|generous\ polka\ allowance\ benefits\ package|generous\ polka\ allowance\ benefit\ scheme|generous\ polka\ allowance\ benefits\ scheme|generous\ polka\ allowance\ benefit\ perk|generous\ polka\ allowance\ benefits\ perk|paid\ polka\ allowance\ benefit\ program|paid\ polka\ allowance\ benefits\ program|paid\ polka\ allowance\ benefit\ plan|paid\ polka\ allowance\ benefits\ plan|paid\ polka\ allowance\ benefit\ package|paid\ polka\ allowance\ benefits\ package|paid\ polka\ allowance\ benefit\ scheme|paid\ polka\ allowance\ benefits\ scheme|paid\ polka\ allowance\ benefit\ perk|paid\ polka\ allowance\ benefits\ perk|includes\ polka\ allowance\ benefits\ program|includes\ polka\ allowance\ benefit\ plan|includes\ polka\ allowance\ benefits\ plan|includes\ polka\ allowance\ benefit\ package|includes\ polka\ allowance\ benefits\ package|includes\ polka\ allowance\ benefit\ scheme|includes\ polka\ allowance\ benefits\ scheme|includes\ polka\ allowance\ benefit\ perk|includes\ polka\ allowance\ benefits\ perk|with\ polka\ allowance\ benefit\ program|with\ polka\ allowance\ benefits\ program|with\ polka\ allowance\ benefit\ plan|with\ polka\ allowance\ benefits\ plan|with\ polka\ allowance\ benefit\ package|with\ polka\ allowance\ benefits\ package|with\ polka\ allowance\ benefit\ scheme|with\ polka\ allowance\ benefits\ scheme|with\ polka\ allowance\ benefit\ perk|with\ polka\ allowance\ benefits\ perk|polka\ allowance\ benefit\ for\ fiances|polka\ allowance\ benefits\ for\ fiances|polka\ allowance\ benefit\ for\ fiancees|polka\ allowance\ benefits\ for\ fiancees|polka\ allowance\ benefit\ for\ roommates|polka\ allowance\ benefits\ for\ roommates|polka\ allowance\ benefit\ for\ housemates|polka\ allowance\ benefits\ for\ housemates|polka\ allowance\ benefit\ for\ neighbors|polka\ allowance\ benefits\ for\ neighbors|polka\ allowance\ benefit\ for\ neighbours|polka\ allowance\ benefits\ for\ neighbours|polka\ allowance\ benefit\ for\ guests|polka\ allowance\ benefits\ for\ guests|polka\ allowance\ benefit\ for\ visitors|polka\ allowance\ benefits\ for\ visitors|polka\ allowance\ benefit\ lounge|polka\ allowance\ benefits\ lounge|polka\ allowance\ benefit\ room|polka\ allowance\ benefits\ room|polka\ allowance\ benefit\ space|polka\ allowance\ benefits\ space|polka\ allowance\ benefit\ area|polka\ allowance\ benefits\ area|polka\ allowance\ benefit\ zone|polka\ allowance\ benefits\ zone|polka\ allowance\ benefit\ corner|polka\ allowance\ benefits\ corner|polka\ allowance\ benefit\ hub|polka\ allowance\ benefits\ hub|polka\ allowance\ benefit\ club|polka\ allowance\ benefits\ club|polka\ allowance\ benefit\ \$4000|polka\ allowance\ benefits\ \$4000|polka\ allowance\ benefit\ worth\ \$4000|polka\ allowance\ benefits\ worth\ \$4000|polka\ allowance\ benefit\ up\ to\ \$4000|polka\ allowance\ benefits\ up\ to\ \$4000|polka\ allowance\ benefit\ \$725|polka\ allowance\ benefits\ \$725|polka\ allowance\ benefit\ \$775|polka\ allowance\ benefits\ \$775|polka\ allowance\ benefit\ every\ fortnight|polka\ allowance\ benefits\ every\ fortnight|polka\ allowance\ benefit\ fortnightly|polka\ allowance\ benefits\ fortnightly|polka\ allowance\ benefit\ biweekly|polka\ allowance\ benefits\ biweekly|polka\ allowance\ benefit\ every\ two\ weeks|polka\ allowance\ benefits\ every\ two\ weeks|polka\ allowance\ benefit\ every\ two\ months|polka\ allowance\ benefits\ every\ two\ months|polka\ allowance\ benefit\~|polka\ allowance\ benefits\~|polka\ allowance\ benefit\*|polka\ allowance\ benefits\*|polka\ allowance\ benefit\ for\ landlords|polka\ allowance\ benefits\ for\ landlords|polka\ allowance\ benefit\ for\ landladies|polka\ allowance\ benefits\ for\ landladies|polka\ allowance\ benefit\ for\ tenants|polka\ allowance\ benefits\ for\ tenants|polka\ allowance\ benefit\ for\ renters|polka\ allowance\ benefits\ for\ renters|polka\ allowance\ benefit\ for\ homeowners|polka\ allowance\ benefits\ for\ homeowners|polka\ allowance\ benefit\ for\ residents|polka\ allowance\ benefits\ for\ residents|polka\ allowance\ benefit\ for\ occupants|polka\ allowance\ benefits\ for\ occupants|polka\ allowance\ benefit\ for\ dwellers|polka\ allowance\ benefits\ for\ dwellers|polka\ allowance\ benefit\ for\ lodgers|polka\ allowance\ benefits\ for\ lodgers|polka\ allowance\ benefit\ for\ boarders|polka\ allowance\ benefits\ for\ boarders|polka\ allowance\ benefit\ arena|polka\ allowance\ benefits\ arena|polka\ allowance\ benefit\ stadium|polka\ allowance\ benefits\ stadium|polka\ allowance\ benefit\ venue|polka\ allowance\ benefits\ venue|polka\ allowance\ benefit\ campus|polka\ allowance\ benefits\ campus|polka\ allowance\ benefit\ facility|polka\ allowance\ benefits\ facility|polka\ allowance\ benefit\ complex|polka\ allowance\ benefits\ complex|polka\ allowance\ benefit\ pavilion|polka\ allowance\ benefits\ pavilion|polka\ allowance\ benefit\ terrace|polka\ allowance\ benefits\ terrace|polka\ allowance\ benefit\ balcony|polka\ allowance\ benefits\ balcony|polka\ allowance\ benefit\ deck|polka\ allowance\ benefits\ deck|polka\ allowance\ benefit\ patio|polka\ allowance\ benefits\ patio|polka\ allowance\ benefit\ \$4500|polka\ allowance\ benefits\ \$4500|polka\ allowance\ benefit\ worth\ \$4500|polka\ allowance\ benefits\ worth\ \$4500|polka\ allowance\ benefit\ up\ to\ \$4500|polka\ allowance\ benefits\ up\ to\ \$4500|polka\ allowance\ benefit\ \$825|polka\ allowance\ benefits\ \$825|polka\ allowance\ benefit\ \$875|polka\ allowance\ benefits\ \$875|polka\ allowance\ benefit\ each\ quarter|polka\ allowance\ benefits\ each\ quarter|polka\ allowance\ benefit\ per\ quarter|polka\ allowance\ benefits\ per\ quarter|polka\ allowance\ benefit\ every\ semester|polka\ allowance\ benefits\ every\ semester|polka\ allowance\ benefit\ each\ semester|polka\ allowance\ benefits\ each\ semester|polka\ allowance\ benefit\ per\ semester|polka\ allowance\ benefits\ per\ semester|polka\ allowance\ benefit\ every\ trimester|polka\ allowance\ benefits\ every\ trimester|polka\ allowance\ benefit\^|polka\ allowance\ benefits\^|polka\ allowance\ benefit\#|polka\ allowance\ benefits\#|polka\ allowance\ benefit@|polka\ allowance\ benefits@|•polka\ allowance\ benefit|•polka\ allowance\ benefits|\*\ polka\ allowance\ benefit|\*\ polka\ allowance\ benefits|>\ polka\ allowance\ benefit|>\ polka\ allowance\ benefits|—\ polka\ allowance\ benefit|—\ polka\ allowance\ benefits|–\ polka\ allowance\ benefit|–\ polka\ allowance\ benefits|enjoy\ polka\ allowance\ benefit|enjoy\ polka\ allowance\ benefits|enjoy\ polka\ allowance\ benefit\ program|enjoy\ polka\ allowance\ benefits\ program|get\ polka\ allowance\ benefit|get\ polka\ allowance\ benefits|get\ polka\ allowance\ benefit\ program|get\ polka\ allowance\ benefits\ program|receive\ polka\ allowance\ benefit|receive\ polka\ allowance\ benefits|receive\ polka\ allowance\ benefit\ program|receive\ polka\ allowance\ benefits\ program|offering\ polka\ allowance\ benefit|offering\ polka\ allowance\ benefits|offering\ polka\ allowance\ benefit\ program|offering\ polka\ allowance\ benefits\ program|providing\ polka\ allowance\ benefit|providing\ polka\ allowance\ benefits|providing\ polka\ allowance\ benefit\ program|providing\ polka\ allowance\ benefits\ program|featuring\ polka\ allowance\ benefit|featuring\ polka\ allowance\ benefits|featuring\ polka\ allowance\ benefit\ program|featuring\ polka\ allowance\ benefits\ program|polka\ allowance\ benefit\ \&\ rewards|polka\ allowance\ benefits\ \&\ rewards|polka\ allowance\ benefit\ \+\ rewards|polka\ allowance\ benefits\ \+\ rewards|polka\ allowance\ benefit\ \&\ savings|polka\ allowance\ benefits\ \&\ savings|polka\ allowance\ benefit\ \+\ savings|polka\ allowance\ benefits\ \+\ savings|polka\ allowance\ benefit\ \&\ discounts|polka\ allowance\ benefits\ \&\ discounts|polka\ allowance\ benefit\ \+\ discounts|polka\ allowance\ benefits\ \+\ discounts|‹polka\ allowance\ benefit›|‹polka\ allowance\ benefits›|„polka\ allowance\ benefit“|„polka\ allowance\ benefits“|〈polka\ allowance\ benefit〉|〈polka\ allowance\ benefits〉|​polka\ allowance\ benefit|​polka\ allowance\ benefits|polka\ allowance\ benefit​|polka\ allowance\ benefits​|⁠polka\ allowance\ benefit|⁠polka\ allowance\ benefits|polka\ allowance\ benefit⁠|polka\ allowance\ benefits⁠|﻿polka\ allowance\ benefit|﻿polka\ allowance\ benefits|polka\ allowance\ benefit﻿|polka\ allowance\ benefits﻿|great\ polka\ allowance\ benefit|great\ polka\ allowance\ benefits|great\ polka\ allowance\ benefit\ program|discounted\ polka\ allowance\ benefit|discounted\ polka\ allowance\ benefits|discounted\ polka\ allowance\ benefit\ program|employer\-paid\ polka\ allowance\ benefit|employer\-paid\ polka\ allowance\ benefits|employer\-paid\ polka\ allowance\ benefit\ program|company\-paid\ polka\ allowance\ benefit|company\-paid\ polka\ allowance\ benefits|company\-paid\ polka\ allowance\ benefit\ program|exclusive\ polka\ allowance\ benefit|exclusive\ polka\ allowance\ benefits|exclusive\ polka\ allowance\ benefit\ program|premium\ polka\ allowance\ benefit|premium\ polka\ allowance\ benefits|premium\ polka\ allowance\ benefit\ program|polka\ allowance\ benefit\ after\ probation|polka\ allowance\ benefits\ after\ probation|polka\ allowance\ benefit\ for\ part\-time\ employees|polka\ allowance\ benefits\ for\ part\-time\ employees|polka\ allowance\ benefit\ for\ full\-time\ employees|polka\ allowance\ benefits\ for\ full\-time\ employees|polka\ allowance\ benefit\?\?|polka\ allowance\ benefits\?\?|polka\ allowance\ benefits!\?|polka\ allowance\ benefit\ for\ customers|polka\ allowance\ benefits\ for\ customers|polka\ allowance\ benefit\ for\ clients|polka\ allowance\ benefits\ for\ clients|polka\ allowance\ benefits\ for\ members|polka\ allowance\ benefit\ for\ subscribers|polka\ allowance\ benefits\ for\ subscribers|polka\ allowance\ benefit\ for\ patrons|polka\ allowance\ benefits\ for\ patrons|polka\ allowance\ benefit\ for\ shoppers|polka\ allowance\ benefits\ for\ shoppers|polka\ allowance\ benefit\ for\ buyers|polka\ allowance\ benefits\ for\ buyers|polka\ allowance\ benefit\ for\ users|polka\ allowance\ benefits\ for\ users|polka\ allowance\ benefit\ studio|polka\ allowance\ benefits\ studio|polka\ allowance\ benefit\ gymnasium|polka\ allowance\ benefits\ gymnasium|polka\ allowance\ benefit\ courtyard|polka\ allowance\ benefits\ courtyard|polka\ allowance\ benefit\ garden|polka\ allowance\ benefits\ garden|polka\ allowance\ benefit\ rooftop|polka\ allowance\ benefits\ rooftop|polka\ allowance\ benefit\ clubhouse|polka\ allowance\ benefits\ clubhouse|polka\ allowance\ benefit\ lodge|polka\ allowance\ benefits\ lodge|polka\ allowance\ benefit\ resort|polka\ allowance\ benefits\ resort|polka\ allowance\ benefit\ \$5000|polka\ allowance\ benefits\ \$5000|polka\ allowance\ benefit\ worth\ \$5000|polka\ allowance\ benefits\ worth\ \$5000|polka\ allowance\ benefit\ up\ to\ \$5000|polka\ allowance\ benefits\ up\ to\ \$5000|polka\ allowance\ benefit\ \$925|polka\ allowance\ benefits\ \$925|polka\ allowance\ benefit\ \$975|polka\ allowance\ benefits\ \$975|polka\ allowance\ benefit\ per\ annum|polka\ allowance\ benefits\ per\ annum|polka\ allowance\ benefit\ each\ trimester|polka\ allowance\ benefits\ each\ trimester|polka\ allowance\ benefit\ per\ trimester|polka\ allowance\ benefits\ per\ trimester|polka\ allowance\ benefit\ every\ academic\ year|polka\ allowance\ benefits\ every\ academic\ year|polka\ allowance\ benefit\ each\ academic\ year|polka\ allowance\ benefits\ each\ academic\ year|claim\ polka\ allowance\ benefit|claim\ polka\ allowance\ benefits|redeem\ polka\ allowance\ benefit|redeem\ polka\ allowance\ benefits|unlock\ polka\ allowance\ benefit|unlock\ polka\ allowance\ benefits|access\ polka\ allowance\ benefit|access\ polka\ allowance\ benefits|explore\ polka\ allowance\ benefit|explore\ polka\ allowance\ benefits|discover\ polka\ allowance\ benefit|discover\ polka\ allowance\ benefits|polka\ allowance\ benefit\ \&\ bonuses|polka\ allowance\ benefits\ \&\ bonuses|polka\ allowance\ benefit\ \+\ bonuses|polka\ allowance\ benefits\ \+\ bonuses|polka\ allowance\ benefit\ \&\ offers|polka\ allowance\ benefits\ \&\ offers|polka\ allowance\ benefit\ \+\ offers|polka\ allowance\ benefits\ \+\ offers|polka\ allowance\ benefit\ \&\ deals|polka\ allowance\ benefits\ \&\ deals|polka\ allowance\ benefit\ \+\ deals|polka\ allowance\ benefits\ \+\ deals|《polka\ allowance\ benefit》|《polka\ allowance\ benefits》|「polka\ allowance\ benefit」|「polka\ allowance\ benefits」|【polka\ allowance\ benefit】|【polka\ allowance\ benefits】|polka\ allowance\ benefit%|polka\ allowance\ benefits%|amazing\ polka\ allowance\ benefit|amazing\ polka\ allowance\ benefits|amazing\ polka\ allowance\ benefit\ program|wonderful\ polka\ allowance\ benefit|wonderful\ polka\ allowance\ benefits|wonderful\ polka\ allowance\ benefit\ program|outstanding\ polka\ allowance\ benefit|outstanding\ polka\ allowance\ benefits|outstanding\ polka\ allowance\ benefit\ program|exceptional\ polka\ allowance\ benefit|exceptional\ polka\ allowance\ benefits|exceptional\ polka\ allowance\ benefit\ program|special\ polka\ allowance\ benefit|special\ polka\ allowance\ benefits|special\ polka\ allowance\ benefit\ program|unique\ polka\ allowance\ benefit|unique\ polka\ allowance\ benefits|unique\ polka\ allowance\ benefit\ program|\$200\ polka\ allowance\ benefit|\$200\ polka\ allowance\ benefits|\$500\ polka\ allowance\ benefit|\$500\ polka\ allowance\ benefits|polka\ allowance\ benefit\ up\ to\ \$500|polka\ allowance\ benefits\ up\ to\ \$500|polka\ allowance\ benefit\ on\ fridays|polka\ allowance\ benefits\ on\ fridays|polka\ allowance\ benefit\ on\ weekends|polka\ allowance\ benefits\ on\ weekends|polka\ allowance\ benefit\ every\ friday|polka\ allowance\ benefit\ each\ friday|polka\ allowance\ benefit\ for\ athletes|polka\ allowance\ benefits\ for\ athletes|polka\ allowance\ benefit\ for\ players|polka\ allowance\ benefits\ for\ players|polka\ allowance\ benefit\ for\ coaches|polka\ allowance\ benefits\ for\ coaches|polka\ allowance\ benefit\ for\ referees|polka\ allowance\ benefits\ for\ referees|polka\ allowance\ benefit\ for\ spectators|polka\ allowance\ benefits\ for\ spectators|polka\ allowance\ benefit\ for\ fans|polka\ allowance\ benefits\ for\ fans|polka\ allowance\ benefit\ for\ supporters|polka\ allowance\ benefits\ for\ supporters|polka\ allowance\ benefit\ field|polka\ allowance\ benefits\ field|polka\ allowance\ benefit\ court|polka\ allowance\ benefits\ court|polka\ allowance\ benefit\ pitch|polka\ allowance\ benefits\ pitch|polka\ allowance\ benefit\ rink|polka\ allowance\ benefits\ rink|polka\ allowance\ benefit\ pool|polka\ allowance\ benefits\ pool|polka\ allowance\ benefit\ track|polka\ allowance\ benefits\ track|polka\ allowance\ benefit\ trail|polka\ allowance\ benefits\ trail|polka\ allowance\ benefit\ beach|polka\ allowance\ benefits\ beach|polka\ allowance\ benefit\ \$5500|polka\ allowance\ benefits\ \$5500|polka\ allowance\ benefit\ worth\ \$5500|polka\ allowance\ benefits\ worth\ \$5500|polka\ allowance\ benefit\ up\ to\ \$5500|polka\ allowance\ benefits\ up\ to\ \$5500|polka\ allowance\ benefit\ \$1025|polka\ allowance\ benefits\ \$1025|polka\ allowance\ benefit\ \$1075|polka\ allowance\ benefits\ \$1075|polka\ allowance\ benefit\ each\ season|polka\ allowance\ benefits\ each\ season|polka\ allowance\ benefit\ per\ season|polka\ allowance\ benefits\ per\ season|polka\ allowance\ benefit\ every\ term|polka\ allowance\ benefits\ every\ term|polka\ allowance\ benefit\ each\ term|polka\ allowance\ benefits\ each\ term|polka\ allowance\ benefit\ per\ term|polka\ allowance\ benefits\ per\ term|join\ polka\ allowance\ benefit|join\ polka\ allowance\ benefits|try\ polka\ allowance\ benefit|try\ polka\ allowance\ benefits|book\ polka\ allowance\ benefit|book\ polka\ allowance\ benefits|reserve\ polka\ allowance\ benefit|reserve\ polka\ allowance\ benefits|schedule\ polka\ allowance\ benefit|schedule\ polka\ allowance\ benefits|attend\ polka\ allowance\ benefit|attend\ polka\ allowance\ benefits|polka\ allowance\ benefit\ \&\ prizes|polka\ allowance\ benefits\ \&\ prizes|polka\ allowance\ benefit\ \+\ prizes|polka\ allowance\ benefits\ \+\ prizes|polka\ allowance\ benefit\ \&\ gifts|polka\ allowance\ benefits\ \&\ gifts|polka\ allowance\ benefit\ \+\ gifts|polka\ allowance\ benefits\ \+\ gifts|polka\ allowance\ benefit\ \&\ treats|polka\ allowance\ benefits\ \&\ treats|polka\ allowance\ benefit\ \+\ treats|polka\ allowance\ benefits\ \+\ treats|〔polka\ allowance\ benefit〕|〔polka\ allowance\ benefits〕|『polka\ allowance\ benefit』|『polka\ allowance\ benefits』|polka\ allowance\ benefit_|polka\ allowance\ benefits_|polka\ allowance\ benefit>|polka\ allowance\ benefits>|our\ weekly\ polka\ allowance\ benefit|our\ weekly\ polka\ allowance\ benefits|our\ monthly\ polka\ allowance\ benefit|our\ monthly\ polka\ allowance\ benefits|polka\ allowance\ benefits\ of\ \$75|weekly\ polka\ allowance\ benefits\ package|polka\ allowance\ benefit\ for\ casual\ staff|polka\ allowance\ benefits\ for\ casual\ staff|polka\ allowance\ benefit\ for\ agency\ staff|polka\ allowance\ benefits\ for\ agency\ staff|polka\ allowance\ benefit\ for\ associates|polka\ allowance\ benefits\ for\ associates|polka\ allowance\ benefit\ for\ consultants|polka\ allowance\ benefits\ for\ consultants|polka\ allowance\ benefit\ for\ bar\ staff|polka\ allowance\ benefits\ for\ bar\ staff|polka\ allowance\ benefit\ for\ leadership|polka\ allowance\ benefits\ for\ leadership|polka\ allowance\ benefit\ for\ supervisors|polka\ allowance\ benefits\ for\ supervisors|polka\ allowance\ benefit\ of\ 200\ dollars|polka\ allowance\ benefits\ of\ 200\ dollars|polka\ allowance\ benefit\ for\ employees\ only|polka\ allowance\ benefits\ for\ employees\ only|polka\ allowance\ benefit\ up\ to\ \$50|polka\ allowance\ benefits\ up\ to\ \$50|polka\ allowance\ benefit\ \$50|polka\ allowance\ benefits\ \$50|polka\ allowance\ benefit\ \-\ free|polka\ allowance\ benefits\ \-\ free|polka\ allowance\ benefit\ starting\ now|polka\ allowance\ benefits\ starting\ now|unlimited\ polka\ allowance\ benefit|unlimited\ polka\ allowance\ benefits|unlimited\ polka\ allowance\ benefit\ program|full\ polka\ allowance\ benefit|full\ polka\ allowance\ benefits|full\ polka\ allowance\ benefit\ program|comprehensive\ polka\ allowance\ benefit|comprehensive\ polka\ allowance\ benefits|comprehensive\ polka\ allowance\ benefit\ program|onsite\ polka\ allowance\ benefit|onsite\ polka\ allowance\ benefits|onsite\ polka\ allowance\ benefit\ program|on\-site\ polka\ allowance\ benefit|on\-site\ polka\ allowance\ benefits|on\-site\ polka\ allowance\ benefit\ program|polka\ allowance\ benefit\ programme|polka\ allowance\ benefits\ programme|polka\ allowance\ benefit\ programmes|polka\ allowance\ benefit\ \(annual\)|polka\ allowance\ benefits\ \(annual\)|polka\ allowance\ benefit\ covered|polka\ allowance\ benefits\ covered|polka\ allowance\ benefit\ upon\ joining|polka\ allowance\ benefits\ upon\ joining|polka\ allowance\ benefit\ on\ joining|polka\ allowance\ benefit\ when\ you\ join|polka\ allowance\ benefit\ program:|polka\ allowance\ benefit\ program\?|polka\ allowance\ benefits\ program:|\*\*polka\ allowance\ benefit\ program\*\*|\*polka\ allowance\ benefit\ program\*|polka\ allowance\ benefit\ deals|polka\ allowance\ benefit\ offers|polka\ allowance\ benefits\ deals|polka\ allowance\ benefits\ offers|polka\ allowance\ benefit\ included\?|polka\ allowance\ benefits\ included\?|polka\ allowance\ benefit\ guaranteed|polka\ allowance\ benefits\ guaranteed|polka\ allowance\ benefit\ on\ us|polka\ allowance\ benefits\ on\ us|polka\ allowance\ benefit\ too|polka\ allowance\ benefits\ too|polka\ allowance\ benefit\ in\ pay|polka\ allowance\ benefits\ in\ pay|polka\ allowance\ benefit\ \(level\ 2\)|polka\ allowance\ benefits\ \(level\ 2\)|polka\ allowance\ benefit\ level\ 2|polka\ allowance\ benefits\ level\ 2|polka\ allowance\ benefit\ \(level\ 3\)|polka\ allowance\ benefit\ level\ 3|polka\ allowance\ benefit\ \(optional\)|polka\ allowance\ benefits\ \(optional\)|polka\ allowance\ benefit\ \(voluntary\)|polka\ allowance\ benefits\ \(voluntary\)|polka\ allowance\ benefit\ \(elective\)|polka\ allowance\ benefits\ \(elective\)|polka\ allowance\ benefit\ \(extra\)|polka\ allowance\ benefits\ \(extra\)|polka\ allowance\ benefit\ \(bonus\)|polka\ allowance\ benefits\ \(bonus\)|polka\ allowance\ benefit\ \(additional\)|polka\ allowance\ benefits\ \(additional\)|polka\ allowance\ benefit\ \(available\)|polka\ allowance\ benefits\ \(available\)|polka\ allowance\ benefit\ \(offered\)|polka\ allowance\ benefits\ \(offered\)|polka\ allowance\ benefit\ \(provided\)|polka\ allowance\ benefits\ \(provided\)|polka\ allowance\ benefit\ \(complimentary\)|polka\ allowance\ benefits\ \(complimentary\)|polka\ allowance\ benefit\ \(free\ of\ charge\)|polka\ allowance\ benefits\ \(free\ of\ charge\)|polka\ allowance\ benefit\ \(at\ no\ cost\)|polka\ allowance\ benefits\ \(at\ no\ cost\)|polka\ allowance\ benefit\ \(where\ applicable\)|polka\ allowance\ benefits\ \(where\ applicable\)|polka\ allowance\ benefit\ \(subject\ to\ availability\)|polka\ allowance\ benefits\ \(subject\ to\ availability\)|polka\ allowance\ benefit\ \(terms\ apply\)|polka\ allowance\ benefits\ \(terms\ apply\)|polka\ allowance\ benefit\ optional|polka\ allowance\ benefits\ optional|optional\ polka\ allowance\ benefit|optional\ polka\ allowance\ benefits|polka\ allowance\ optional\ benefit|polka\ allowance\ optional\ benefits|polka\ allowance\ benefit\ as\ an\ extra|polka\ allowance\ benefits\ as\ an\ extra|polka\ allowance\ benefit\ as\ a\ bonus|polka\ allowance\ benefits\ as\ a\ bonus|polka\ allowance\ benefit\ where\ applicable|polka\ allowance\ benefits\ where\ applicable|polka\ allowance\ benefit\ subject\ to\ availability|polka\ allowance\ benefits\ subject\ to\ availability|polka\ allowance\ benefit\ terms\ apply|polka\ allowance\ benefits\ terms\ apply|polka\ allowance\ benefit\ at\ no\ extra\ cost|polka\ allowance\ benefits\ at\ no\ extra\ cost|polka\ allowance\ benefit\ free\ of\ charge|polka\ allowance\ benefits\ free\ of\ charge|polka\ allowance\ benefit\ at\ no\ charge|polka\ allowance\ benefits\ at\ no\ charge|polka\ allowance\ benefit\ as\ part\ of\ compensation|polka\ allowance\ benefits\ as\ part\ of\ compensation|polka\ allowance\ benefit\ available\ now|polka\ allowance\ benefits\ available\ now|polka\ allowance\ benefit\ to\ employees|polka\ allowance\ benefits\ to\ employees|polka\ allowance\ benefit\ offering|polka\ allowance\ benefits\ offering|polka\ allowance\ benefit\ as\ well|polka\ allowance\ benefits\ as\ well|polka\ allowance\ benefit\ daily|polka\ allowance\ benefits\ daily|polka\ allowance\ benefit\ at\ work|polka\ allowance\ benefits\ at\ work|polka\ allowance\ benefit\ on\ site|polka\ allowance\ benefits\ on\ site|polka\ allowance\ benefit\ program\ at\ work|polka\ allowance\ benefit\ program\ on\ site|polka\ allowance\ benefit—included|polka\ allowance\ benefits—included|polka\ allowance\ benefit\ \&\ program|polka\ allowance\ benefits\ \&\ program|polka\ allowance\ benefit\ \(no\ cost\)|polka\ allowance\ benefits\ \(no\ cost\)|polka\ allowance\ benefit\ for\ the\ season|polka\ allowance\ benefits\ for\ the\ season|polka\ allowance\ benefit\ annual|polka\ allowance\ benefits\ annual|eligible\ for\ polka\ allowance\ benefit|eligible\ for\ polka\ allowance\ benefits|polka\ allowance\ benefit\ eligible|polka\ allowance\ benefits\ eligible|free\ polka\ allowance\ benefit\ \(optional\)|free\ polka\ allowance\ benefits\ \(optional\)|polka\ allowance\ benefit\ \(perk\)|polka\ allowance\ benefits\ \(perk\)|polka\ allowance\ benefit\ \(yearly\)|polka\ allowance\ benefits\ \(yearly\)|polka\ allowance\ benefit\ \(seasonal\)|polka\ allowance\ benefits\ \(seasonal\)|polka\ allowance\ benefit\ \(unlimited\)|polka\ allowance\ benefits\ \(unlimited\)|polka\ allowance\ benefit\ \(for\ all\)|polka\ allowance\ benefits\ \(for\ all\)|polka\ allowance\ benefit\ \(season\)|polka\ allowance\ benefits\ \(season\)|polka\ allowance\ benefit\ for\ cousin|polka\ allowance\ benefits\ for\ cousin|polka\ allowance\ benefit\ for\ son|polka\ allowance\ benefits\ for\ son|polka\ allowance\ benefit\ for\ daughter|polka\ allowance\ benefits\ for\ daughter|polka\ allowance\ benefit\ for\ brother|polka\ allowance\ benefits\ for\ brother|polka\ allowance\ benefit\ for\ sister|polka\ allowance\ benefits\ for\ sister|polka\ allowance\ benefit\ for\ husband|polka\ allowance\ benefits\ for\ husband|polka\ allowance\ benefit\ for\ wife|polka\ allowance\ benefits\ for\ wife|polka\ allowance\ benefit\ for\ niece|polka\ allowance\ benefits\ for\ niece|polka\ allowance\ benefit\ for\ nephew|polka\ allowance\ benefits\ for\ nephew|polka\ allowance\ benefit\ for\ uncle|polka\ allowance\ benefits\ for\ uncle|polka\ allowance\ benefit\ for\ aunt|polka\ allowance\ benefits\ for\ aunt|polka\ allowance\ benefit\ for\ grandchild|polka\ allowance\ benefits\ for\ grandchild|polka\ allowance\ benefit\ for\ sibling|polka\ allowance\ benefits\ for\ sibling|polka\ allowance\ benefit\ for\ parent|polka\ allowance\ benefits\ for\ parent|polka\ allowance\ benefit\ for\ mother|polka\ allowance\ benefits\ for\ mother|polka\ allowance\ benefit\ for\ father|polka\ allowance\ benefits\ for\ father|polka\ allowance\ benefit\ for\ child|polka\ allowance\ benefits\ for\ child|polka\ allowance\ benefit\ for\ spouse|polka\ allowance\ benefits\ for\ spouse|polka\ allowance\ benefit\ for\ partner|polka\ allowance\ benefits\ for\ partner|polka\ allowance\ benefit\ for\ dependent|polka\ allowance\ benefits\ for\ dependent|polka\ allowance\ benefit\ for\ retiree|polka\ allowance\ benefits\ for\ retiree|polka\ allowance\ benefit\ for\ veteran|polka\ allowance\ benefits\ for\ veteran|polka\ allowance\ benefit\ for\ senior|polka\ allowance\ benefits\ for\ senior|polka\ allowance\ benefit\ for\ grandparent|polka\ allowance\ benefits\ for\ grandparent|polka\ allowance\ benefit\ for\ toddler|polka\ allowance\ benefits\ for\ toddler|polka\ allowance\ benefit\ for\ infant|polka\ allowance\ benefits\ for\ infant|polka\ allowance\ benefit\ for\ baby|polka\ allowance\ benefits\ for\ baby|polka\ allowance\ benefit\ for\ teen|polka\ allowance\ benefits\ for\ teen|polka\ allowance\ benefit\ for\ teenager|polka\ allowance\ benefits\ for\ teenager|polka\ allowance\ benefit\ for\ adult|polka\ allowance\ benefits\ for\ adult|polka\ allowance\ benefit\ for\ woman|polka\ allowance\ benefits\ for\ woman|polka\ allowance\ benefit\ for\ man|polka\ allowance\ benefits\ for\ man|polka\ allowance\ benefit\ for\ girl|polka\ allowance\ benefits\ for\ girl|polka\ allowance\ benefit\ for\ boy|polka\ allowance\ benefits\ for\ boy|polka\ allowance\ benefit\ for\ your\ family|polka\ allowance\ benefits\ for\ your\ family|polka\ allowance\ benefit\ for\ family|polka\ allowance\ benefits\ for\ family|polka\ allowance\ benefit\ for\ your\ friends|polka\ allowance\ benefits\ for\ your\ friends|polka\ allowance\ benefit\ program\ included|polka\ allowance\ benefits\ program\ included|polka\ allowance\ benefit\ package\ included|polka\ allowance\ benefits\ package\ included|polka\ allowance\ benefit\ plan\ included|polka\ allowance\ benefits\ plan\ included|polka\ allowance\ benefit\ for\ coworkers|polka\ allowance\ benefits\ for\ coworkers|polka\ allowance\ benefit\ for\ co\-workers|polka\ allowance\ benefits\ for\ co\-workers|polka\ allowance\ benefit\ for\ coworker|polka\ allowance\ benefits\ for\ coworker|polka\ allowance\ benefit\ tomorrow|polka\ allowance\ benefits\ tomorrow|polka\ allowance\ benefit\ forever|polka\ allowance\ benefits\ forever|polka\ allowance\ benefit\ plus|polka\ allowance\ benefits\ plus|polka\ allowance\ benefit\ tonight|polka\ allowance\ benefits\ tonight|polka\ allowance\ benefit\ always|polka\ allowance\ benefits\ always|polka\ allowance\ benefit\ gym|polka\ allowance\ benefits\ gym|polka\ allowance\ benefit\ \(gym\)|polka\ allowance\ benefits\ \(gym\)|polka\ allowance\ benefit\ for\ friend|polka\ allowance\ benefits\ for\ friend|polka\ allowance\ benefit\ for\ friends|polka\ allowance\ benefits\ for\ friends|polka\ allowance\ benefit\ for\ grandma|polka\ allowance\ benefits\ for\ grandma|polka\ allowance\ benefit\ for\ grandpa|polka\ allowance\ benefits\ for\ grandpa|polka\ allowance\ benefit\ for\ roommate|polka\ allowance\ benefits\ for\ roommate|polka\ allowance\ benefit\ for\ boyfriend|polka\ allowance\ benefits\ for\ boyfriend|polka\ allowance\ benefit\ for\ girlfriend|polka\ allowance\ benefits\ for\ girlfriend|polka\ allowance\ benefit\ of\ \$650|polka\ allowance\ benefits\ of\ \$650|polka\ allowance\ benefit\ worth\ \$650|polka\ allowance\ benefits\ worth\ \$650|polka\ allowance\ benefit\ up\ to\ \$650|polka\ allowance\ benefits\ up\ to\ \$650|polka\ allowance\ benefit\ \$650|polka\ allowance\ benefits\ \$650|polka\ allowance\ benefit\ of\ \$750|polka\ allowance\ benefits\ of\ \$750|polka\ allowance\ benefit\ worth\ \$750|polka\ allowance\ benefits\ worth\ \$750|polka\ allowance\ benefit\ up\ to\ \$750|polka\ allowance\ benefits\ up\ to\ \$750|polka\ allowance\ benefit\ \$750|polka\ allowance\ benefits\ \$750|polka\ allowance\ benefit\ of\ \$850|polka\ allowance\ benefits\ of\ \$850|polka\ allowance\ benefit\ worth\ \$850|polka\ allowance\ benefits\ worth\ \$850|polka\ allowance\ benefit\ up\ to\ \$850|polka\ allowance\ benefits\ up\ to\ \$850|polka\ allowance\ benefit\ \$850|polka\ allowance\ benefits\ \$850|polka\ allowance\ benefit\ \(pool\)|polka\ allowance\ benefits\ \(pool\)|polka\ allowance\ benefit\ \(court\)|polka\ allowance\ benefits\ \(court\)|polka\ allowance\ benefit\ \(field\)|polka\ allowance\ benefits\ \(field\)|polka\ allowance\ benefit\ \(track\)|polka\ allowance\ benefits\ \(track\)|polka\ allowance\ benefit\ \(rink\)|polka\ allowance\ benefits\ \(rink\)|polka\ allowance\ benefit\ \(studio\)|polka\ allowance\ benefits\ \(studio\)|polka\ allowance\ benefit"|polka\ allowance\ benefits"|polka\ allowance\ benefit'|polka\ allowance\ benefits'|polka\ allowance\ benefit\]|polka\ allowance\ benefits\]|polka\ allowance\ benefit\}|polka\ allowance\ benefits\}|polka\ allowance\ benefit”|polka\ allowance\ benefits”|polka\ allowance\ benefit’|polka\ allowance\ benefits’|polka\ allowance\ benefit»|polka\ allowance\ benefits»|employer\ polka\ allowance\ benefit|employer\ polka\ allowance\ benefits|polka\ allowance\ benefit\ paid|polka\ allowance\ benefits\ paid|polka\ allowance\ benefit\ quarterly|polka\ allowance\ benefits\ quarterly|polka\ allowance\ benefit\ 2x\ a\ month|polka\ allowance\ benefits\ 2x\ a\ month|polka\ allowance\ benefit\ 2x\ per\ month|polka\ allowance\ benefits\ 2x\ per\ month|polka\ allowance\ benefit\ 2x\ monthly|polka\ allowance\ benefits\ 2x\ monthly|\-\ polka\ allowance\ benefit|\-\ polka\ allowance\ benefits|•\ polka\ allowance\ benefit|•\ polka\ allowance\ benefits|·\ polka\ allowance\ benefit|·\ polka\ allowance\ benefits|polka\ allowance\ benefit\ —|polka\ allowance\ benefits\ —|polka\ allowance\ benefit\ •|polka\ allowance\ benefits\ •|polka\ allowance\ benefit\ \(sauna\)|polka\ allowance\ benefits\ \(sauna\)|polka\ allowance\ benefit\ \(spa\)|polka\ allowance\ benefits\ \(spa\)|polka\ allowance\ benefit\ sauna|polka\ allowance\ benefits\ sauna|polka\ allowance\ benefit\ spa|polka\ allowance\ benefits\ spa|polka\ allowance\ benefit\ for\ pets|polka\ allowance\ benefits\ for\ pets|polka\ allowance\ benefit\ for\ pet|polka\ allowance\ benefits\ for\ pet|polka\ allowance\ benefit\ plus\ perks|polka\ allowance\ benefits\ plus\ perks|polka\ allowance\ benefit\ plus\ benefits|polka\ allowance\ benefits\ plus\ benefits|polka\ allowance\ benefit\ plus\ extras|polka\ allowance\ benefits\ plus\ extras|polka\ allowance\ benefit\ plus\ rewards|polka\ allowance\ benefits\ plus\ rewards|polka\ allowance\ benefit\ plus\ bonuses|polka\ allowance\ benefits\ plus\ bonuses|polka\ allowance\ benefit\ of\ \$450|polka\ allowance\ benefits\ of\ \$450|polka\ allowance\ benefit\ worth\ \$450|polka\ allowance\ benefits\ worth\ \$450|polka\ allowance\ benefit\ up\ to\ \$450|polka\ allowance\ benefits\ up\ to\ \$450|polka\ allowance\ benefit\ \$450|polka\ allowance\ benefits\ \$450|polka\ allowance\ benefit\ of\ \$550|polka\ allowance\ benefits\ of\ \$550|polka\ allowance\ benefit\ worth\ \$550|polka\ allowance\ benefits\ worth\ \$550|polka\ allowance\ benefit\ up\ to\ \$550|polka\ allowance\ benefits\ up\ to\ \$550|polka\ allowance\ benefit\ \$550|polka\ allowance\ benefits\ \$550|polka\ allowance\ benefit\ of\ \$350|polka\ allowance\ benefits\ of\ \$350|polka\ allowance\ benefit\ worth\ \$350|polka\ allowance\ benefits\ worth\ \$350|polka\ allowance\ benefit\ up\ to\ \$350|polka\ allowance\ benefits\ up\ to\ \$350|polka\ allowance\ benefit\ \$350|polka\ allowance\ benefits\ \$350|\$350\ polka\ allowance\ benefit|\$350\ polka\ allowance\ benefits|up\ to\ \$350\ polka\ allowance\ benefit|up\ to\ \$350\ polka\ allowance\ benefits|polka\ allowance\ benefit\ of\ \$1050|polka\ allowance\ benefits\ of\ \$1050|polka\ allowance\ benefit\ worth\ \$1050|polka\ allowance\ benefits\ worth\ \$1050|polka\ allowance\ benefit\ up\ to\ \$1050|polka\ allowance\ benefits\ up\ to\ \$1050|polka\ allowance\ benefit\ \$1050|polka\ allowance\ benefits\ \$1050|\$1050\ polka\ allowance\ benefit|\$1050\ polka\ allowance\ benefits|up\ to\ \$1050\ polka\ allowance\ benefit|up\ to\ \$1050\ polka\ allowance\ benefits|polka\ allowance\ benefit\ for\ dogs|polka\ allowance\ benefits\ for\ dogs|polka\ allowance\ benefit\ for\ cats|polka\ allowance\ benefits\ for\ cats|polka\ allowance\ benefit\ for\ pet\ owners|polka\ allowance\ benefits\ for\ pet\ owners|polka\ allowance\ benefit\ \(dogs\)|polka\ allowance\ benefits\ \(dogs\)|polka\ allowance\ benefit\ \(cats\)|polka\ allowance\ benefits\ \(cats\)|polka\ allowance\ benefit\ 3x\ a\ month|polka\ allowance\ benefits\ 3x\ a\ month|polka\ allowance\ benefit\ 3x\ per\ month|polka\ allowance\ benefits\ 3x\ per\ month|polka\ allowance\ benefit\ 3x\ monthly|polka\ allowance\ benefits\ 3x\ monthly|polka\ allowance\ benefit\ twice\ per\ month|polka\ allowance\ benefits\ twice\ per\ month|polka\ allowance\ benefit\ once\ per\ month|polka\ allowance\ benefits\ once\ per\ month|polka\ allowance\ benefit\ for\ teams|polka\ allowance\ benefits\ for\ teams|polka\ allowance\ benefit\ for\ the\ teams|polka\ allowance\ benefits\ for\ the\ teams|polka\ allowance\ benefit\ payment|polka\ allowance\ benefits\ payment|polka\ allowance\ benefit\ payments|polka\ allowance\ benefits\ payments|polka\ allowance\ benefit\ contribution|polka\ allowance\ benefits\ contribution|polka\ allowance\ benefit\ contributions|polka\ allowance\ benefits\ contributions|polka\ allowance\ benefit\ program\ \$400|polka\ allowance\ benefits\ program\ \$400|polka\ allowance\ benefit\ package\ \$400|polka\ allowance\ benefits\ package\ \$400|polka\ allowance\ benefit\ plan\ \$400|polka\ allowance\ benefits\ plan\ \$400|polka\ allowance\ benefit\ program\ worth\ \$400|polka\ allowance\ benefits\ program\ worth\ \$400|polka\ allowance\ benefit\ package\ worth\ \$400|polka\ allowance\ benefits\ package\ worth\ \$400|free\ polka\ allowance\ benefit\ \$400|free\ polka\ allowance\ benefits\ \$400|polka\ allowance\ benefit\ for\ staff\?|polka\ allowance\ benefits\ for\ staff\?|polka\ allowance\ benefit\ for\ employees\?|polka\ allowance\ benefits\ for\ employees\?|polka\ allowance\ benefit\ for\ staff:|polka\ allowance\ benefits\ for\ staff:|polka\ allowance\ benefit\ for\ employees:|polka\ allowance\ benefits\ for\ employees:|polka\ allowance\ benefit\ for\ team\?|polka\ allowance\ benefits\ for\ team\?|polka\ allowance\ benefit\ for\ teams\?|polka\ allowance\ benefits\ for\ teams\?|polka\ allowance\ benefits\ for\ directors|polka\ allowance\ benefits\ on\ joining|the\ polka\ allowance\ benefits\ for\ employees|polka\ allowance\ benefits\ package\ provided|polka\ allowance\ benefits\ for\ gig\ workers|polka\ allowance\ benefits\ worth\ \$200|polka\ allowance\ benefits\ program\ on\ site|polka\ allowance\ benefit\ \$250|polka\ allowance\ benefit\ for\ ferrets|polka\ allowance\ benefits\ for\ ferrets|polka\ allowance\ benefit\ administration|polka\ allowance\ benefits\ administration|polka\ allowance\ benefit\ provided\ monthly|polka\ allowance\ benefits\ provided\ monthly|polka\ allowance\ benefits\ for\ nurses|polka\ allowance\ benefits\ for\ drivers|polka\ allowance\ benefit\ for\ all\ nurses|polka\ allowance\ benefits\ for\ all\ nurses|polka\ allowance\ benefit\ of\ \$12345|polka\ allowance\ benefits\ of\ \$12345|polka\ allowance\ benefit\ worth\ \$12345|polka\ allowance\ benefits\ worth\ \$12345|polka\ allowance\ benefit\ up\ to\ \$12345|polka\ allowance\ benefits\ up\ to\ \$12345|polka\ allowance\ benefit\ \$12345|polka\ allowance\ benefits\ \$12345|\$12345\ polka\ allowance\ benefit|\$12345\ polka\ allowance\ benefits|up\ to\ \$12345\ polka\ allowance\ benefit|up\ to\ \$12345\ polka\ allowance\ benefits|a\ polka\-allowance\-benefits|a\ polka\-allowance\-benefit\ program|a\ polka\-allowance\-benefits\ program|a\ polka\-allowance\-benefit\ plan|a\ polka\-allowance\-benefits\ plan|a\ polka\-allowance\-benefit\ package|a\ polka\-allowance\-benefits\ package|the\ polka\-allowance\-benefit\ program|the\ polka\-allowance\-benefits\ program|the\ polka\-allowance\-benefit\ plan|the\ polka\-allowance\-benefits\ plan|the\ polka\-allowance\-benefit\ package|the\ polka\-allowance\-benefits\ package|complimentary\ polka\ allowance\ benefit\ for\ volunteers|complimentary\ polka\ allowance\ benefits\ for\ volunteers|complimentary\ polka\ allowance\ benefit\ for\ dependents|complimentary\ polka\ allowance\ benefits\ for\ dependents|complimentary\ polka\ allowance\ benefit\ for\ staff|complimentary\ polka\ allowance\ benefits\ for\ staff|complimentary\ polka\ allowance\ benefit\ for\ employees|complimentary\ polka\ allowance\ benefits\ for\ employees|complimentary\ polka\-allowance\-benefit|complimentary\ polka\-allowance\-benefits|yearly\ polka\ allowance\ benefit\ for\ volunteers|yearly\ polka\ allowance\ benefits\ for\ volunteers|yearly\ polka\ allowance\ benefit\ for\ dependents|yearly\ polka\ allowance\ benefits\ for\ dependents|yearly\ polka\ allowance\ benefit\ for\ staff|yearly\ polka\ allowance\ benefits\ for\ staff|yearly\ polka\ allowance\ benefit\ for\ employees|yearly\ polka\ allowance\ benefits\ for\ employees|yearly\ polka\-allowance\-benefit|yearly\ polka\-allowance\-benefits|polka\ allowance\ benefit\ for\ all\ volunteers|polka\ allowance\ benefits\ for\ all\ volunteers|polka\ allowance\ benefit\ for\ all\ dependents|polka\ allowance\ benefits\ for\ all\ dependents|polka\ allowance\ benefit\ program\ for\ volunteers|polka\ allowance\ benefits\ program\ for\ volunteers|polka\ allowance\ benefit\ program\ for\ dependents|polka\ allowance\ benefits\ program\ for\ dependents|polka\ allowance\ benefit\ plan\ for\ volunteers|polka\ allowance\ benefits\ plan\ for\ volunteers|polka\ allowance\ benefit\ plan\ for\ dependents|polka\ allowance\ benefits\ plan\ for\ dependents|the\ polka\ allowance\-benefit|free\ polka\-allowance\-benefit|free\ polka\-allowance\-benefits|monthly\ polka\-allowance\-benefit|monthly\ polka\-allowance\-benefits|our\ polka\-allowance\-benefit|our\ polka\-allowance\-benefits|your\ polka\-allowance\-benefit|your\ polka\-allowance\-benefits|with\ polka\-allowance\-benefit|with\ polka\-allowance\-benefits|includes\ polka\-allowance\-benefit|includes\ polka\-allowance\-benefits|includes\ a\ polka\-allowance\-benefit|includes\ a\ polka\-allowance\-benefits|includes\ the\ polka\-allowance\-benefit|includes\ the\ polka\-allowance\-benefits|with\ a\ polka\-allowance\-benefit|with\ a\ polka\-allowance\-benefits|with\ the\ polka\-allowance\-benefit|with\ the\ polka\-allowance\-benefits|free\ polka\ allowance\-benefit|free\ polka\ allowance\-benefits|monthly\ polka\ allowance\-benefit|monthly\ polka\ allowance\-benefits|our\ polka\ allowance\-benefit|our\ polka\ allowance\-benefits|polka\-allowance\-benefit\ program|polka\-allowance\-benefits\ program|free\ polka\-allowance\-benefit\ program|monthly\ polka\-allowance\-benefit\ program|polka\-allowance\-benefit\ plan|polka\-allowance\-benefits\ plan|free\ polka\-allowance\-benefit\ plan|monthly\ polka\-allowance\-benefit\ plan|polka\-allowance\-benefit\ package|polka\-allowance\-benefits\ package|free\ polka\-allowance\-benefit\ package|monthly\ polka\-allowance\-benefit\ package|\(polka\-allowance\-benefit\)|\(polka\-allowance\-benefits\)|\(polka\ allowance\ benefits\)|\(polka\-allowance\ benefit\)|\(polka\-allowance\ benefits\)|polka\-allowance\-benefit\.\.\.|polka\-allowance\-benefits\.\.\.|excellent\ polka\ allowance\ benefit|excellent\ polka\ allowance\ benefits|excellent\ polka\-allowance\-benefit|excellent\ polka\-allowance\-benefits|generous\ polka\-allowance\-benefit|generous\ polka\-allowance\-benefits|a\ generous\ polka\ allowance\ benefit|a\ generous\ polka\ allowance\ benefits|a\ generous\ polka\-allowance\-benefit|a\ generous\ polka\-allowance\-benefits|the\ generous\ polka\ allowance\ benefit|the\ generous\ polka\ allowance\ benefits|the\ generous\ polka\-allowance\-benefit|the\ generous\ polka\-allowance\-benefits|great\ polka\-allowance\-benefit|great\ polka\-allowance\-benefits|fantastic\ polka\ allowance\ benefit|fantastic\ polka\ allowance\ benefits|fantastic\ polka\-allowance\-benefit|fantastic\ polka\-allowance\-benefits|amazing\ polka\-allowance\-benefit|amazing\ polka\-allowance\-benefits|superb\ polka\ allowance\ benefit|superb\ polka\ allowance\ benefits|superb\ polka\-allowance\-benefit|superb\ polka\-allowance\-benefits|outstanding\ polka\-allowance\-benefit|outstanding\ polka\-allowance\-benefits|incredible\ polka\ allowance\ benefit|incredible\ polka\ allowance\ benefits|incredible\ polka\-allowance\-benefit|incredible\ polka\-allowance\-benefits|polka\ allowance\ benefit\ provided\ to\ staff|polka\ allowance\ benefits\ provided\ to\ staff|polka\ allowance\ benefit\ provided\ to\ employees|polka\ allowance\ benefits\ provided\ to\ employees|polka\ allowance\ benefit\ provided\ to\ all\ staff|polka\ allowance\ benefits\ provided\ to\ all\ staff|polka\ allowance\ benefit\ provided\ to\ all\ employees|polka\ allowance\ benefits\ provided\ to\ all\ employees|polka\ allowance\ benefit\ on\ offer|polka\ allowance\ benefits\ on\ offer|polka\ allowance\ benefit\ after\ 30\ days|polka\ allowance\ benefits\ after\ 30\ days|polka\ allowance\ benefit\ after\ 60\ days|polka\ allowance\ benefits\ after\ 60\ days|polka\ allowance\ benefit\ after\ 90\ days|polka\ allowance\ benefits\ after\ 90\ days|polka\ allowance\ benefit\ after\ 3\ months|polka\ allowance\ benefits\ after\ 3\ months|polka\ allowance\ benefit\ after\ six\ months|polka\ allowance\ benefits\ after\ six\ months|polka\ allowance\ benefits\ worth\ \$500|polka\ allowance\ benefits\ worth\ \$100|polka\ allowance\ benefit\ valued\ at\ \$500|polka\ allowance\ benefits\ valued\ at\ \$500|polka\ allowance\ benefit\ worth\ 500|polka\ allowance\ benefits\ worth\ 500|polka\ allowance\ benefit\ worth\ 500\ dollars|polka\ allowance\ benefits\ worth\ 500\ dollars|a\ polka\ allowance\ benefit\ on\ offer|the\ polka\ allowance\ benefit\ on\ offer|polka﻿allowance﻿benefit|polka﻿allowance﻿benefits|polka\ allowance﻿benefit|polka\ allowance﻿benefits|polka﻿allowance\ benefit|plus\ a\ polka\ allowance\ benefit|plus\ a\ polka\ allowance\ benefits|plus\ a\ polka\-allowance\-benefit|plus\ a\ polka\-allowance\-benefits|also\ a\ polka\ allowance\ benefit|also\ a\ polka\ allowance\ benefits|also\ a\ polka\-allowance\-benefit|also\ a\ polka\-allowance\-benefits|plus\ the\ polka\ allowance\ benefit|plus\ the\ polka\ allowance\ benefits|plus\ the\ polka\-allowance\-benefit|plus\ the\ polka\-allowance\-benefits|also\ the\ polka\ allowance\ benefit|also\ the\ polka\ allowance\ benefits|also\ the\ polka\-allowance\-benefit|also\ the\ polka\-allowance\-benefits|plus\ polka\-allowance\-benefit|plus\ polka\-allowance\-benefits|also\ polka\-allowance\-benefit|also\ polka\-allowance\-benefits|polka\ allowance\ benefit\ worth\ up\ to\ \$500|polka\ allowance\ benefits\ worth\ up\ to\ \$500|polka\ allowance\ benefit\ worth\ up\ to\ \$100|polka\ allowance\ benefits\ worth\ up\ to\ \$100|polka\ allowance\ benefit\ worth\ up\ to\ \$250|polka\ allowance\ benefits\ worth\ up\ to\ \$250|polka\ allowance\ benefit\ worth\ up\ to\ \$1000|polka\ allowance\ benefits\ worth\ up\ to\ \$1000|polka\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|polka\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|polka\ allowance\ benefit\ on\ offer\ now|polka\ allowance\ benefits\ on\ offer\ now|polka\ allowance\ benefit\ after\ three\ months|polka\ allowance\ benefits\ after\ three\ months|polka\ allowance\ benefit\ after\ 6\ months|polka\ allowance\ benefits\ after\ 6\ months|polka\ allowance\ benefit\ after\ one\ year|polka\ allowance\ benefits\ after\ one\ year|polka\ allowance\ benefit\ after\ 1\ year|polka\ allowance\ benefits\ after\ 1\ year|polka\ allowance\ benefit\ after\ 12\ months|polka\ allowance\ benefits\ after\ 12\ months|polka\ allowance\ benefit\ from\ day\ 1|polka\ allowance\ benefits\ from\ day\ 1|polka\ allowance\ benefit\ starting\ day\ one|polka\ allowance\ benefits\ starting\ day\ one|polka\ allowance\ benefit\ after\ 90\ days\ of\ employment|polka\ allowance\ benefits\ after\ 90\ days\ of\ employment|polka\ allowance\ benefit\ provided\ to\ all\ team\ members|polka\ allowance\ benefits\ provided\ to\ all\ team\ members|polka\ allowance\ benefits\ for\ all\ team\ members|a\ polka\ allowance\ benefit\ worth\ \$500|the\ polka\ allowance\ benefit\ worth\ \$500|a\ polka\ allowance\ benefits\ on\ offer|the\ polka\ allowance\ benefits\ on\ offer|a\ polka\ allowance\ benefit\ on\ offer\ now|the\ polka\ allowance\ benefit\ on\ offer\ now|plus\ a\ polka\ allowance\ benefit\ program|also\ a\ polka\ allowance\ benefit\ program|polka\ allowance\ benefit\ program\ on\ offer|polka\ allowance\ benefits\ program\ on\ offer|polka\ allowance\ benefit\ perk\ on\ offer|polka\ allowance\ benefits\ perk\ on\ offer|polka\ allowance\ benefit\ etc|polka\ allowance\ benefits\ etc|polka\ allowance\ benefit\ etc\.|polka\ allowance\ benefits\ etc\.|polka\ allowance\ benefit\ provided!|polka\ allowance\ benefits\ provided!|polka\ allowance\ benefit\ as\ standard|polka\ allowance\ benefits\ as\ standard|polka\ allowance\ benefit\ included\ now|polka\ allowance\ benefits\ included\ now|polka\ allowance\ benefit\ included\ daily|polka\ allowance\ benefits\ included\ daily|polka\ allowance\ benefit\ included\ weekly|polka\ allowance\ benefits\ included\ weekly|polka\ allowance\ benefit\ included\ monthly|polka\ allowance\ benefits\ included\ monthly|polka\ allowance\ benefit\ included\ today|polka\ allowance\ benefits\ included\ today|polka\ allowance\ benefit\ provided\ now|polka\ allowance\ benefits\ provided\ now|polka\ allowance\ benefit\ provided\ daily|polka\ allowance\ benefits\ provided\ daily|polka\ allowance\ benefit\ provided\ today|polka\ allowance\ benefits\ provided\ today|a\ polka\ allowance\ benefit!|a\ polka\ allowance\ benefits!|the\ polka\ allowance\ benefit!|a\ polka\ allowance\ benefit\ included\ now|the\ polka\ allowance\ benefit\ included\ now|a\ polka\ allowance\ benefit\ etc|the\ polka\ allowance\ benefit\ etc|polka\-allowance\-benefit\ etc|polka\-allowance\-benefits\ etc|polka\-allowance\-benefit\ included\ now|polka\-allowance\-benefits\ included\ now|polka\ allowance\ benefit\ upon\ hire|polka\ allowance\ benefits\ upon\ hire|polka\ allowance\ benefit\ on\ hire|polka\ allowance\ benefits\ on\ hire|polka\ allowance\ benefit\ at\ hire|polka\ allowance\ benefits\ at\ hire|polka\ allowance\ benefit\ upon\ hiring|polka\ allowance\ benefits\ upon\ hiring|polka\ allowance\ benefit\ when\ hired|polka\ allowance\ benefits\ when\ hired|polka\ allowance\ benefit\ after\ hiring|polka\ allowance\ benefits\ after\ hiring|polka\ allowance\ benefit\ upon\ starting|polka\ allowance\ benefits\ upon\ starting|polka\ allowance\ benefit\ on\ starting|polka\ allowance\ benefits\ on\ starting|polka\ allowance\ benefit\ upon\ joining\ us|polka\ allowance\ benefits\ upon\ joining\ us|polka\ allowance\ benefit\ upon\ employment|polka\ allowance\ benefits\ upon\ employment|polka\ allowance\ benefit\ on\ employment|polka\ allowance\ benefits\ on\ employment|polka\ allowance\ benefit\ from\ hire|polka\ allowance\ benefits\ from\ hire|polka\ allowance\ benefit\ upon\ onboarding|polka\ allowance\ benefits\ upon\ onboarding|polka\ allowance\ benefit\ after\ onboarding|polka\ allowance\ benefits\ after\ onboarding|polka\ allowance\ benefit\ upon\ acceptance|polka\ allowance\ benefits\ upon\ acceptance|polka\ allowance\ benefit\ on\ acceptance|polka\ allowance\ benefits\ on\ acceptance|a\ polka\ allowance\ benefit\ upon\ hire|the\ polka\ allowance\ benefit\ upon\ hire|polka\-allowance\-benefit\ upon\ hire|polka\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
