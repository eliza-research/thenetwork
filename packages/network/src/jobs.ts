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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\ program|blitzball\ voucher\ provided\ benefit|blitzball\ voucher\ allowance\ benefit|blitzball\ voucher\ stipend\ benefit|blitzball\ voucher\ coverage\ benefit|blitzball\ voucher\ perk\ benefit\ program|blitzball\ voucher\ access\ benefit\ program|blitzball\ voucher\ benefit\ provided|employee\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ included|blitzball\ voucher\ benefit\ package|includes\ blitzball\ voucher\ benefit|free\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\-program|blitzball\-voucher\ benefit\-program|blitzball\ voucher\ benefit\ plan|blitzball\ voucher\ benefit\ offered|blitzball\ voucher\ benefits\ program|blitzball\ voucher\-benefit|blitzball\-voucher\ benefit|blitzball\-voucher\-benefit|blitzball\ voucher\-benefit\ program|blitzball\ voucher\ benefits\ package|employee\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefits\ included|blitzball\-voucher\ benefits|blitzball\ voucher\ benefits\ plan|blitzball\ voucher\ benefits\ offered|includes\ blitzball\ voucher\ benefits|free\ blitzball\ voucher\ benefits|a\ blitzball\ voucher\ benefit|the\ blitzball\ voucher\ benefit|\(blitzball\ voucher\ benefit\)|blitzball\ voucher\ benefit\?|blitzball\ voucher\ benefit:|blitzball–voucher\ benefit|a\ blitzball\ voucher\ benefits|the\ blitzball\ voucher\ benefits|free\ blitzball\ voucher\ benefits\ program|free\ blitzball\ voucher\ benefit\ program|blitzball\ voucher\ benefit\ available|blitzball\ voucher\ benefits\ available|our\ blitzball\ voucher\ benefit|with\ blitzball\ voucher\ benefit|blitzball\ voucher–benefit|blitzball\ voucher\ benefit\ for\ employees|blitzball\ voucher\ benefits\ for\ employees|blitzball\ voucher\ benefit\ for\ staff|blitzball\ voucher\ benefits\ for\ staff|blitzball\ voucher\ benefit\ for\ all\ staff|blitzball\ voucher\ benefits\ for\ all\ staff|blitzball—voucher\ benefit|blitzball\ voucher—benefit|blitzball—voucher\ benefits|blitzball\ voucher—benefits|blitzball–voucher\ benefits|blitzball\ voucher–benefits|blitzball\ voucher\-benefits|blitzball\-voucher\-benefits|blitzball\ voucher\-benefits\ program|blitzball\-voucher\ benefits\ program|blitzball\ voucher\ benefit\ for\ all\ employees|blitzball\ voucher\ benefits\ for\ all\ employees|blitzball\-voucher\ benefit\ program|blitzball\-voucher\ benefit\ plan|blitzball\-voucher\ benefits\ plan|blitzball\ voucher\ benefit\ programs|blitzball\ voucher\ benefits\ programs|blitzball\ voucher\ benefits\-program|blitzball–voucher\ benefit\ program|blitzball—voucher\ benefit\ program|a\ blitzball\ voucher\ benefit\ program|the\ blitzball\ voucher\ benefit\ program|a\ blitzball\ voucher\ benefits\ program|blitzball–voucher–benefit|blitzball–voucher–benefits|blitzball—voucher—benefit|blitzball\ voucher\ benefit\ for\ team|blitzball\ voucher\ benefits\ for\ team|blitzball\ voucher\ benefit\ for\ the\ team|blitzball\ voucher\ benefits\ for\ the\ team|including\ blitzball\ voucher\ benefit|including\ blitzball\ voucher\ benefits|includes\ a\ blitzball\ voucher\ benefit|includes\ the\ blitzball\ voucher\ benefit|including\ a\ blitzball\ voucher\ benefit|including\ the\ blitzball\ voucher\ benefit|your\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\ packages|blitzball\ voucher\ benefit\ plans|blitzball\ voucher\ benefits\ packages|blitzball\ voucher\ benefits\ plans|blitzball\ voucher\ benefit\ for\ everyone|blitzball\ voucher\ benefits\ for\ everyone|blitzball\ voucher\ benefit\ for\ members|blitzball\ voucher\ benefit\ for\ workers|blitzball—voucher—benefits|blitzball\ voucher\ benefit\ for\ colleagues|blitzball\ voucher\ benefit\ for\ teammates|blitzball\ voucher\ benefits\ for\ teammates|blitzball\ voucher\ benefits\ for\ workers|blitzball\ voucher\ benefit\ for\ personnel|blitzball\ voucher\ benefits\ for\ personnel|blitzball\ voucher\ benefit\ program\ for\ employees|blitzball\ voucher\ benefits\ program\ for\ employees|blitzball\ voucher\ benefit\ plan\ for\ staff|blitzball\ voucher\ benefits\ plan\ for\ staff|blitzball\ voucher\ benefit\ program\ for\ staff|blitzball\ voucher\ benefit\ plan\ for\ employees|blitzball\ voucher\ benefits\ program\ for\ staff|blitzball\ voucher\ benefits\ plan\ for\ employees|blitzball\ voucher\ benefit\ for\ our\ staff|blitzball\ voucher\ benefits\ for\ our\ staff|blitzball\ voucher\ benefit\ for\ our\ team|blitzball\ voucher\ benefits\ for\ our\ team|blitzball\ voucher\ benefit\ for\ our\ employees|employee\ blitzball\ voucher\ benefit\ program|employee\ blitzball\ voucher\ benefits\ program|employee\ blitzball\ voucher\ benefit\ plan|employees\ blitzball\ voucher\ benefit\ program|staff\ blitzball\ voucher\ benefit\ program|monthly\ blitzball\ voucher\ benefit|monthly\ blitzball\ voucher\ benefits|monthly\ blitzball\ voucher\ benefit\ program|monthly\ blitzball\ voucher\ benefits\ program|monthly\ blitzball\ voucher\ benefit\ plan|monthly\ blitzball\ voucher\ benefits\ plan|free\ blitzball\ voucher\ benefit\ plan|free\ blitzball\ voucher\ benefits\ plan|blitzball\ voucher\ benefit\ plan\ provided|blitzball\ voucher\ benefits\ plan\ provided|blitzball\ voucher\ benefit\ program\ provided|blitzball\ voucher\ benefit\ package\ provided|our\ blitzball\ voucher\ benefits|blitzball\-voucher\ benefit\ for\ staff|blitzball\-voucher\ benefits\ for\ staff|blitzball\-voucher\ benefit\ for\ employees|blitzball\-voucher\ benefit\ for\ team|blitzball\-voucher\ benefit\ for\ all\ employees|blitzball\-voucher\ benefit\ for\ all\ staff|blitzball\ voucher\ benefit\ for\ contractors|blitzball\ voucher\ benefits\ for\ contractors|blitzball\ voucher\ benefit\ scheme|blitzball\ voucher\ benefits\ scheme|a\ blitzball\-voucher\-benefit|a\ blitzball\-voucher\ benefit|a\ blitzball\ voucher\-benefit|the\ blitzball\-voucher\-benefit|the\ blitzball\-voucher\ benefits|the\ blitzball\ voucher\-benefits|the\ blitzball\-voucher\-benefits|blitzball\-voucher\ benefits\ programs|blitzball\-voucher\-benefits\ programs|blitzball\ voucher\-benefits\ programs|annual\ blitzball\ voucher\ benefit|annual\ blitzball\ voucher\ benefits|annual\ blitzball\ voucher\ benefit\ program|annual\ blitzball\ voucher\ benefit\ plan|blitzball\ voucher\ benefit\ for\ interns|blitzball\ voucher\ benefits\ for\ interns|blitzball\ voucher\ benefit\ program\ for\ interns|generous\ blitzball\ voucher\ benefit|generous\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ for\ you|blitzball\ voucher\ benefits\ for\ you|with\ a\ blitzball\ voucher\ benefit|with\ a\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ program\ for\ team|blitzball\ voucher\ benefits\ program\ for\ team|blitzball\ voucher\ benefit\ plan\ for\ team|blitzball\ voucher\ benefits\ plan\ for\ team|blitzball\ voucher\ benefit\ program\ for\ the\ team|blitzball\ voucher\ benefit\ plan\ for\ the\ team|blitzball\ voucher\ benefit\ program\ for\ our\ team|blitzball\ voucher\ benefit\ plan\ for\ our\ team|blitzball\ voucher\ benefit\ package\ for\ team|blitzball\ voucher\ benefits\ package\ for\ team|blitzball\ voucher\ benefit\ programs\ for\ team|blitzball\ voucher\ benefit\ plans\ for\ team|blitzball\ voucher\ benefit\ for\ new\ hires|blitzball\ voucher\ benefits\ for\ new\ hires|blitzball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ blitzball\ voucher\ benefit|quarterly\ blitzball\ voucher\ benefits|quarterly\ blitzball\ voucher\ benefit\ program|quarterly\ blitzball\ voucher\ benefit\ plan|blitzball\ vouchers\ benefit|blitzball\ vouchers\ benefits|blitzball\ voucher\ benefit\ monthly|blitzball\ voucher\ benefits\ monthly|wellness\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\.\.\.|blitzball\ voucher\ benefit\ program\ for\ all\ employees|blitzball\ voucher\ benefit\ plan\ for\ all\ staff|blitzball\ voucher\ benefit\ package\ for\ employees|blitzball\ voucher\ benefit\ program\ for\ contractors|blitzball\ voucher\ benefit\ scheme\ for\ employees|blitzball\ voucher\ benefit\ for\ all\ team\ members|blitzball\ voucher\ benefit\ available\ for\ employees|blitzball\ voucher\ benefit\ included\ for\ staff|blitzball\ voucher\ benefit\ stipend|blitzball\ voucher\ benefit\ of\ \$100|blitzball\ voucher\ benefits\ program\ for\ all\ employees|blitzball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ blitzball\ voucher\ benefit|free\ monthly\ blitzball\ voucher\ benefits|monthly\ free\ blitzball\ voucher\ benefit|free\ weekly\ blitzball\ voucher\ benefit|free\ annual\ blitzball\ voucher\ benefit|free\ quarterly\ blitzball\ voucher\ benefit|weekly\ blitzball\ voucher\ benefit|weekly\ blitzball\ voucher\ benefits|daily\ blitzball\ voucher\ benefit|daily\ blitzball\ voucher\ benefits|generous\ blitzball\ voucher\ benefit\ program|generous\ blitzball\ voucher\ benefits\ program|generous\ blitzball\ voucher\ benefit\ plan|generous\ blitzball\ voucher\ benefit\ package|monthly\ blitzball\ voucher\ benefit\ package|monthly\ blitzball\ voucher\ benefits\ package|annual\ blitzball\ voucher\ benefit\ package|quarterly\ blitzball\ voucher\ benefit\ package|weekly\ blitzball\ voucher\ benefit\ package|monthly\ blitzball\ voucher\ stipend\ benefit|blitzball\ voucher\ benefit\ entitlement|blitzball\ voucher\ benefits\ entitlement|blitzball\ voucher\ benefit\ offer|blitzball\ voucher\ benefits\ offer|blitzball\ voucher\ benefit\ perk|blitzball\ voucher\ benefits\ perk|blitzball\ voucher\ benefit\ available\ for\ staff|blitzball\ voucher\ benefit\ \(included\)|blitzball\ voucher\ benefits\ \(included\)|free\ blitzball\ voucher\ benefit\ for\ staff|free\ blitzball\ voucher\ benefits\ for\ staff|free\ blitzball\ voucher\ benefit\ for\ employees|free\ blitzball\ voucher\ benefits\ for\ employees|free\ blitzball\ voucher\ benefit\ for\ team|free\ blitzball\ voucher\ benefit\ for\ all\ staff|free\ blitzball\ voucher\ benefit\ for\ our\ staff|free\ blitzball\ voucher\ benefit\ for\ our\ team|our\ blitzball\ voucher\ benefit\ program|our\ blitzball\ voucher\ benefits\ program|our\ blitzball\ voucher\ benefit\ plan|our\ blitzball\ voucher\ benefits\ plan|our\ blitzball\ voucher\ benefit\ package|our\ blitzball\ voucher\ benefits\ package|your\ blitzball\ voucher\ benefit\ program|your\ blitzball\ voucher\ benefit\ plan|blitzball\ voucher\ benefit\ for\ remote\ staff|blitzball\ voucher\ benefits\ for\ remote\ staff|blitzball\ voucher\ benefit\ for\ remote\ employees|blitzball\ voucher\ benefits\ for\ remote\ employees|blitzball\ voucher\ benefit\ for\ remote\ team|blitzball\ voucher\ benefit\ for\ remote\ workers|blitzball\ voucher\ benefit\ for\ remote\ team\ members|remote\ blitzball\ voucher\ benefit|remote\ blitzball\ voucher\ benefits|remote\ blitzball\ voucher\ benefit\ program|blitzball\ voucher\ benefit\ for\ hybrid\ staff|blitzball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\ for\ on\-site\ staff|staff\ blitzball\ voucher\ benefit|staff\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ schemes|blitzball\ voucher\ benefits\ schemes|blitzball\ voucher\ benefit\ of\ \$50|blitzball\ voucher\ benefits\ of\ \$50|blitzball\ voucher\ benefit\ of\ \$25|blitzball\ voucher\ benefit\ of\ \$200|monthly\ free\ blitzball\ voucher\ benefits|free\ monthly\ blitzball\ voucher\ benefit\ program|with\ blitzball\ voucher\ benefits|with\ the\ blitzball\ voucher\ benefit|with\ the\ blitzball\ voucher\ benefits|our\ blitzball\ voucher\ benefit\ for\ staff|our\ blitzball\ voucher\ benefits\ for\ staff|our\ blitzball\ voucher\ benefit\ for\ employees|our\ blitzball\ voucher\ benefit\ for\ team|your\ blitzball\ voucher\ benefit\ for\ staff|blitzball\ voucher\ benefits\ provided|blitzball\ voucher\ benefit\ provided\ for\ staff|weekly\ blitzball\ voucher\ benefit\ program|weekly\ blitzball\ voucher\ benefits\ program|weekly\ blitzball\ voucher\ benefit\ plan|daily\ blitzball\ voucher\ benefit\ program|blitzball\ voucher\ benefit\ for\ part\-timers|blitzball\ voucher\ benefits\ for\ part\-timers|blitzball\ voucher\ benefit\ for\ part\-time\ staff|blitzball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ blitzball\ voucher\ benefit|complimentary\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ for\ vendors|blitzball\ voucher\ benefits\ for\ vendors|blitzball\ voucher\ benefit\ onsite|blitzball\ voucher\ benefits\ onsite|blitzball\ voucher\ benefit\ on\-site|blitzball\ voucher\ benefit\ for\ seasonal\ staff|blitzball\ voucher\ benefits\ for\ seasonal\ staff|blitzball\ voucher\ benefit\ for\ temporary\ staff|blitzball\ voucher\ benefits\ for\ temporary\ staff|blitzball\ voucher\ benefit\ for\ contract\ staff|blitzball\ voucher\ benefits\ for\ contract\ staff|blitzball\ voucher\ benefits\ for\ on\-site\ staff|blitzball\ voucher\ benefits\ for\ on\-site\ employees|blitzball\ voucher\ benefits\ for\ hybrid\ staff|blitzball\ voucher\ benefits\ for\ hybrid\ employees|blitzball\ voucher\ benefit\ for\ hybrid\ team|blitzball\ voucher\ benefits\ for\ hybrid\ team|blitzball\ voucher\ benefits\ for\ remote\ workers|blitzball\ voucher\ benefit\ for\ on\-site\ team|blitzball\ voucher\ benefits\ for\ on\-site\ team|blitzball\ voucher\ benefit\ for\ on\-site\ workers|blitzball\ voucher\ benefits\ for\ on\-site\ workers|blitzball\ voucher\ benefit\ included\ for\ everyone|blitzball\ voucher\ benefits\ included\ for\ everyone|blitzball\ voucher\ benefit\ \(free\)|blitzball\ voucher\ benefits\ \(free\)|blitzball\ voucher\ benefit\ for\ seasonal\ employees|blitzball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ blitzball\ voucher\ benefit|temporary\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\ for\ seasonal\ workers|blitzball\ voucher\ benefits\ for\ seasonal\ workers|blitzball\ voucher\ benefit\ for\ contract\ workers|blitzball\ voucher\ benefits\ for\ contract\ workers|blitzball\ voucher\ benefit\ for\ hybrid\ workers|blitzball\ voucher\ benefits\ for\ hybrid\ workers|blitzball\ voucher\ benefit\ for\ all\ workers|blitzball\ voucher\ benefits\ for\ all\ workers|blitzball\ voucher\ benefit\ options|blitzball\ voucher\ benefits\ options|blitzball\ voucher\ benefit\ option|blitzball\ voucher\ benefit\ for\ volunteers|blitzball\ voucher\ benefits\ for\ volunteers|blitzball\ voucher\ benefits\?|blitzball\ voucher\ benefits:|blitzball\ voucher\ benefits\.|blitzball\ voucher\ benefits!|blitzball\ voucher\ benefits\)|blitzball\ voucher\ benefit\ included\ for\ all|employees\ blitzball\ voucher\ benefit|employees\ blitzball\ voucher\ benefits|a\ blitzball\ voucher\ benefit\ for\ employees|a\ blitzball\ voucher\ benefit\ for\ staff|the\ blitzball\ voucher\ benefit\ for\ employees|the\ blitzball\ voucher\ benefit\ for\ staff|blitzball\ voucher\ benefit\ for\ the\ whole\ team|blitzball\ voucher\ benefits\ for\ the\ whole\ team|blitzball\ voucher\ benefit\ for\ everybody|blitzball\ voucher\ benefits\ for\ everybody|paid\ blitzball\ voucher\ benefit|paid\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ reimbursement|blitzball\ voucher\ benefits\ reimbursement|blitzball\ voucher\ benefit\ for\ new\ staff|blitzball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ blitzball\ voucher\ benefit|includes\ generous\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\ for\ new\ employees|blitzball\ voucher\ benefits\ for\ new\ employees|blitzball\ voucher\ benefit\ for\ all|blitzball\ voucher\ benefits\ for\ all|blitzball\ voucher\ benefit\ for\ the\ staff|blitzball\ voucher\ benefits\ for\ the\ staff|blitzball\ voucher\ benefit\ for\ the\ employees|blitzball\ voucher\ benefits\ for\ the\ employees|blitzball\ voucher\ benefit\ for\ people|blitzball\ voucher\ benefits\ for\ people|blitzball\ voucher\ benefit\ for\ the\ office|blitzball\ voucher\ benefits\ for\ the\ office|offers\ blitzball\ voucher\ benefit|offers\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ at\ no\ cost|blitzball\ voucher\ benefits\ at\ no\ cost|blitzball\ voucher\ benefit\ annually|blitzball\ voucher\ benefits\ annually|blitzball\ voucher\ benefit\ yearly|blitzball\ voucher\ benefits\ yearly|blitzball\ voucher\ benefit\ for\ staff\ members|blitzball\ voucher\ benefits\ for\ staff\ members|blitzball\ voucher\ benefit\ of\ \$75|blitzball\ voucher\ benefit\ of\ \$150|blitzball\ voucher\ benefit\ of\ \$1000|yearly\ blitzball\ voucher\ benefit|yearly\ blitzball\ voucher\ benefits|we\ offer\ a\ blitzball\ voucher\ benefit|we\ offer\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\ applies|blitzball\ voucher\ benefits\ apply|blitzball\ voucher\ benefit\ eligibility|blitzball\ voucher\ benefits\ eligibility|blitzball\ voucher\ benefit\ for\ freelancers|blitzball\ voucher\ benefits\ for\ freelancers|blitzball\ voucher\ benefit\ for\ gig\ workers|blitzball\ voucher\ benefit\ for\ shift\ workers|blitzball\ voucher\ benefit\ for\ night\ staff|blitzball\ voucher\ benefit\ for\ weekend\ staff|blitzball\ voucher\ benefit\ for\ hourly\ staff|blitzball\ voucher\ benefit\ for\ managers|blitzball\ voucher\ benefit\ for\ directors|blitzball\ voucher\ benefit\ for\ drivers|blitzball\ voucher\ benefit\ for\ nurses|blitzball\ voucher\ benefit\ for\ trainees|blitzball\ voucher\ benefit\ for\ part\-time\ workers|blitzball\ voucher\ benefits\ for\ part\-time\ workers|blitzball\ voucher\ benefit\ for\ full\-time\ workers|blitzball\ voucher\ benefits\ for\ full\-time\ workers|blitzball\ voucher\ benefit\ for\ our\ contractors|blitzball\ voucher\ benefits\ for\ our\ contractors|blitzball\ voucher\ benefit\ of\ \$250|blitzball\ voucher\ benefit\ of\ \$300|blitzball\ voucher\ benefit\ worth\ \$100|blitzball\ voucher\ benefit\ worth\ \$500|blitzball\ voucher\ benefit\ up\ to\ \$100|blitzball\ voucher\ benefits\ up\ to\ \$100|blitzball\ voucher\ benefit\ \(monthly\)|blitzball\ voucher\ benefits\ \(monthly\)|blitzball\ voucher\ benefit\ \(remote\)|blitzball\ voucher\ benefit\ \(for\ employees\)|blitzball\ voucher\ benefit\ subsidy|blitzball\ voucher\ benefit\ discount|blitzball\ voucher\ benefit\ voucher|subsidized\ blitzball\ voucher\ benefit|subsidized\ blitzball\ voucher\ benefits|company\ blitzball\ voucher\ benefit|company\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ –\ program|blitzball\ voucher\ benefit\ –\ included|blitzball\ voucher\ benefit!!|blitzball\ voucher\ benefits!!|blitzball\ voucher\ benefit!\?|blitzball\ voucher\ benefit\ for\ students|blitzball\ voucher\ benefits\ for\ students|blitzball\ voucher\ benefit\ for\ learners|blitzball\ voucher\ benefits\ for\ learners|blitzball\ voucher\ benefit\ for\ pupils|blitzball\ voucher\ benefit\ for\ teachers|blitzball\ voucher\ benefit\ for\ parents|blitzball\ voucher\ benefit\ for\ graduates|blitzball\ voucher\ benefit\ for\ alumni|blitzball\ voucher\ benefit\ for\ a\ student|student\ blitzball\ voucher\ benefit|student\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ credit|blitzball\ voucher\ benefits\ credit|blitzball\ voucher\ benefit\ credits|blitzball\ voucher\ benefit\ worth\ \$250|blitzball\ voucher\ benefits\ worth\ \$250|blitzball\ voucher\ benefit\ worth\ \$50|blitzball\ voucher\ benefit\ worth\ \$200|blitzball\ voucher\ benefit\ worth\ \$75|blitzball\ voucher\ benefit\ worth\ \$150|blitzball\ voucher\ benefit\ of\ \$500|blitzball\ voucher\ benefits\ of\ \$500|blitzball\ voucher\ benefit\ up\ to\ \$250|blitzball\ voucher\ benefits\ up\ to\ \$250|blitzball\ voucher\ benefit\ allowance|blitzball\ voucher\ benefits\ allowance|blitzball\ voucher\ benefit\ cashback|blitzball\ voucher\ benefit\ rebate|blitzball\ voucher\ benefit\ refund|blitzball\ voucher\ benefit\-programs|blitzball\ voucher\ benefits\-programs|blitzball\ voucher\ benefit\-plans|blitzball\ voucher\ benefit\-packages|blitzball\ voucher\ benefit–program|blitzball\ voucher\ benefit–programs|blitzball\ voucher\ benefit–plan|blitzball\ voucher\ benefit–plans|blitzball\ voucher\ benefit–package|blitzball\ voucher\ benefit–packages|blitzball\ voucher\ benefits–program|blitzball\ voucher\ benefits–programs|blitzball\ voucher\ benefit—program|blitzball\ voucher\ benefit—programs|blitzball\ voucher\ benefit—plan|blitzball\ voucher\ benefit—package|blitzball\ voucher\ benefit\ \(staff\)|blitzball\ voucher\ benefits\ \(staff\)|blitzball\ voucher\ benefit\ \(employees\)|blitzball\ voucher\ benefit\ \(team\)|blitzball\ voucher\ benefit\ \(all\ staff\)|blitzball\ voucher\ benefit\ \(everyone\)|blitzball\ voucher\ benefit\ \(for\ staff\)|no\ blitzball\ voucher\ benefit|no\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ policy|blitzball\ voucher\ benefits\ policy|blitzball\ voucher\ benefit\ policies|blitzball\ voucher\ benefits\ for\ colleagues|blitzball\ voucher\ benefits–plan|blitzball\ voucher\ benefits–plans|blitzball\ voucher\ benefits–package|blitzball\ voucher\ benefits–packages|blitzball\ voucher\ benefits—program|blitzball\ voucher\ benefits—programs|blitzball\ voucher\ benefits—plan|blitzball\ voucher\ benefits—plans|blitzball\ voucher\ benefits—package|blitzball\ voucher\ benefits—packages|blitzball\ voucher\ benefit—plans|blitzball\ voucher\ benefit—packages|blitzball\ voucher\ benefit\-perk|blitzball\ voucher\ benefit\-perks|blitzball\ voucher\ benefits\-perk|blitzball\ voucher\ benefit\-scheme|blitzball\ voucher\ benefit\-schemes|blitzball\ voucher\ benefit\-option|blitzball\ voucher\ benefit\-options|blitzball\ voucher\ benefit\-policy|blitzball\ voucher\ benefit\-policies|blitzball\ voucher\ benefit\-entitlement|blitzball\ voucher\ benefit\-reimbursement|blitzball\ voucher\ benefit\-stipend|blitzball\ voucher\ benefit\-allowance|a\ blitzball\ voucher\ benefit\ plan|a\ blitzball\ voucher\ benefit\ plans|a\ blitzball\ voucher\ benefit\ package|a\ blitzball\ voucher\ benefit\ packages|a\ blitzball\ voucher\ benefits\ plan|a\ blitzball\ voucher\ benefits\ package|a\ blitzball\ voucher\ benefit\ perk|a\ blitzball\ voucher\ benefit\ scheme|a\ blitzball\ voucher\ benefit\ policy|the\ blitzball\ voucher\ benefit\ plan|the\ blitzball\ voucher\ benefit\ package|the\ blitzball\ voucher\ benefits\ plan|the\ blitzball\ voucher\ benefits\ package|the\ blitzball\ voucher\ benefit\ perk|the\ blitzball\ voucher\ benefit\ scheme|blitzball\ voucher\ benefit\ today|blitzball\ voucher\ benefits\ today|blitzball\ voucher\ benefit\ now|blitzball\ voucher\ benefits\ now|blitzball\ voucher\ benefit\ plan\ today|blitzball\ voucher\ benefit\ program\ today|blitzball\ voucher\ benefit\ of\ \$400|blitzball\ voucher\ benefits\ of\ \$400|blitzball\ voucher\ benefit\ worth\ \$400|blitzball\ voucher\ benefits\ worth\ \$400|blitzball\ voucher\ benefit\ up\ to\ \$400|blitzball\ voucher\ benefits\ up\ to\ \$400|blitzball\ voucher\ benefit\ of\ \$600|blitzball\ voucher\ benefits\ of\ \$600|blitzball\ voucher\ benefit\ worth\ \$600|blitzball\ voucher\ benefits\ worth\ \$600|blitzball\ voucher\ benefit\ up\ to\ \$600|blitzball\ voucher\ benefits\ up\ to\ \$600|blitzball\ voucher\ benefit\ of\ \$800|blitzball\ voucher\ benefits\ of\ \$800|blitzball\ voucher\ benefit\ worth\ \$800|blitzball\ voucher\ benefits\ worth\ \$800|blitzball\ voucher\ benefit\ up\ to\ \$800|blitzball\ voucher\ benefits\ up\ to\ \$800|blitzball\ voucher\ benefit\ for\ dads|blitzball\ voucher\ benefits\ for\ dads|blitzball\ voucher\ benefit\ for\ fathers|blitzball\ voucher\ benefits\ for\ fathers|blitzball\ voucher\ benefits\ for\ parents|blitzball\ voucher\ benefit\ for\ crew|blitzball\ voucher\ benefits\ for\ crew|blitzball\ voucher\ benefit\ for\ aides|blitzball\ voucher\ benefits\ for\ aides|blitzball\ voucher\ benefit\ for\ temps|blitzball\ voucher\ benefits\ for\ temps|blitzball\ voucher\ benefit\ for\ helpers|blitzball\ voucher\ benefits\ for\ helpers|blitzball\ voucher\ benefit\ for\ apprentices|blitzball\ voucher\ benefits\ for\ apprentices|blitzball\ voucher\ benefit\ for\ applicants|blitzball\ voucher\ benefits\ for\ applicants|blitzball\ voucher\ benefit\ for\ candidates|blitzball\ voucher\ benefits\ for\ candidates|blitzball\ voucher\ benefit\ for\ executives|blitzball\ voucher\ benefits\ for\ executives|blitzball\ voucher\ benefit\ bonus|blitzball\ voucher\ benefits\ bonus|blitzball\ voucher\ benefit\ grant|blitzball\ voucher\ benefits\ grant|blitzball\ voucher\ benefit\ points|blitzball\ voucher\ benefits\ points|blitzball\ voucher\ benefit\ reward|blitzball\ voucher\ benefits\ reward|blitzball\ voucher\ benefit\ coverage|blitzball\ voucher\ benefits\ coverage|blitzball\ voucher\ benefit\ fund|blitzball\ voucher\ benefits\ fund|blitzball\ voucher\ benefit\ support|blitzball\ voucher\ benefits\ support|additional\ blitzball\ voucher\ benefit|additional\ blitzball\ voucher\ benefits|extra\ blitzball\ voucher\ benefit|extra\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ \$400|blitzball\ voucher\ benefits\ \$400|blitzball\ voucher\ benefit\ \$600|blitzball\ voucher\ benefits\ \$600|blitzball\ voucher\ benefit\ \$800|blitzball\ voucher\ benefits\ \$800|blitzball\ voucher\ benefit\ \$900|blitzball\ voucher\ benefits\ \$900|blitzball\ voucher\ benefit\ of\ \$900|blitzball\ voucher\ benefits\ of\ \$900|blitzball\ voucher\ benefit\ worth\ \$900|blitzball\ voucher\ benefits\ worth\ \$900|blitzball\ voucher\ benefit\ up\ to\ \$900|blitzball\ voucher\ benefits\ up\ to\ \$900|blitzball\ voucher\ benefit\ for\ moms|blitzball\ voucher\ benefits\ for\ moms|blitzball\ voucher\ benefit\ for\ mothers|blitzball\ voucher\ benefits\ for\ mothers|blitzball\ voucher\ benefit\ for\ kids|blitzball\ voucher\ benefits\ for\ kids|blitzball\ voucher\ benefit\ for\ children|blitzball\ voucher\ benefits\ for\ children|blitzball\ voucher\ benefit\ for\ seniors|blitzball\ voucher\ benefits\ for\ seniors|blitzball\ voucher\ benefit\ for\ retirees|blitzball\ voucher\ benefits\ for\ retirees|blitzball\ voucher\ benefit\ for\ veterans|blitzball\ voucher\ benefits\ for\ veterans|blitzball\ voucher\ benefit\ for\ spouses|blitzball\ voucher\ benefits\ for\ spouses|blitzball\ voucher\ benefit\ for\ partners|blitzball\ voucher\ benefits\ for\ partners|blitzball\ voucher\ benefit\ for\ families|blitzball\ voucher\ benefits\ for\ families|blitzball\ voucher\ benefit\ for\ dependents|blitzball\ voucher\ benefits\ for\ dependents|blitzball\ voucher\ benefit\ card|blitzball\ voucher\ benefits\ card|blitzball\ voucher\ benefit\ pass|blitzball\ voucher\ benefits\ pass|blitzball\ voucher\ benefit\ access|blitzball\ voucher\ benefits\ access|blitzball\ voucher\ benefit\ entry|blitzball\ voucher\ benefits\ entry|blitzball\ voucher\ benefit\ \$1000|blitzball\ voucher\ benefits\ \$1000|blitzball\ voucher\ benefit\ worth\ \$1000|blitzball\ voucher\ benefits\ worth\ \$1000|blitzball\ voucher\ benefit\ up\ to\ \$1000|blitzball\ voucher\ benefits\ up\ to\ \$1000|blitzball\ voucher\ benefit\ \$125|blitzball\ voucher\ benefits\ \$125|blitzball\ voucher\ benefit\ \$175|blitzball\ voucher\ benefits\ \$175|blitzball\ voucher\ benefit\ for\ grandparents|blitzball\ voucher\ benefits\ for\ grandparents|blitzball\ voucher\ benefit\ for\ toddlers|blitzball\ voucher\ benefits\ for\ toddlers|blitzball\ voucher\ benefit\ for\ infants|blitzball\ voucher\ benefits\ for\ infants|blitzball\ voucher\ benefit\ for\ babies|blitzball\ voucher\ benefits\ for\ babies|blitzball\ voucher\ benefit\ for\ teens|blitzball\ voucher\ benefits\ for\ teens|blitzball\ voucher\ benefit\ for\ teenagers|blitzball\ voucher\ benefits\ for\ teenagers|blitzball\ voucher\ benefit\ for\ adults|blitzball\ voucher\ benefits\ for\ adults|blitzball\ voucher\ benefit\ for\ women|blitzball\ voucher\ benefits\ for\ women|blitzball\ voucher\ benefit\ for\ men|blitzball\ voucher\ benefits\ for\ men|blitzball\ voucher\ benefit\ for\ girls|blitzball\ voucher\ benefits\ for\ girls|blitzball\ voucher\ benefit\ for\ boys|blitzball\ voucher\ benefits\ for\ boys|blitzball\ voucher\ benefit\ ticket|blitzball\ voucher\ benefits\ ticket|blitzball\ voucher\ benefits\ voucher|blitzball\ voucher\ benefit\ membership|blitzball\ voucher\ benefits\ membership|blitzball\ voucher\ benefit\ subscription|blitzball\ voucher\ benefits\ subscription|blitzball\ voucher\ benefit\ \$1500|blitzball\ voucher\ benefits\ \$1500|blitzball\ voucher\ benefit\ worth\ \$1500|blitzball\ voucher\ benefits\ worth\ \$1500|blitzball\ voucher\ benefit\ up\ to\ \$1500|blitzball\ voucher\ benefits\ up\ to\ \$1500|blitzball\ voucher\ benefit\ \$225|blitzball\ voucher\ benefits\ \$225|blitzball\ voucher\ benefit\ \$275|blitzball\ voucher\ benefits\ \$275|blitzball\ voucher\ benefit\ is\ included|blitzball\ voucher\ benefits\ are\ included|blitzball\ voucher\ benefit\ is\ provided|blitzball\ voucher\ benefits\ are\ provided|blitzball\ voucher\ benefit\ \-\ included|blitzball\ voucher\ benefits\ \-\ included|blitzball\ voucher\ benefit\ \-\ provided|blitzball\ voucher\ benefits\ \-\ provided|a\ monthly\ blitzball\ voucher\ benefit|a\ monthly\ blitzball\ voucher\ benefits|the\ monthly\ blitzball\ voucher\ benefit|blitzball\ voucher\ benefit\ per\ month|blitzball\ voucher\ benefits\ per\ month|blitzball\ voucher\ benefit\ per\ year|blitzball\ voucher\ benefits\ per\ year|blitzball\ voucher\ benefit\ \(worth\ \$100\)|blitzball\ voucher\ benefits\ \(worth\ \$100\)|blitzball\ voucher\ benefit\ \&\ more|blitzball\ voucher\ benefits\ \&\ more|blitzball\ voucher\ benefit\ from\ day\ one|blitzball\ voucher\ benefits\ from\ day\ one|blitzball\ voucher\ benefit\ for\ every\ employee|blitzball\ voucher\ benefits\ for\ every\ employee|blitzball\ voucher\ benefit\ for\ each\ employee|blitzball\ voucher\ benefits\ for\ each\ employee|blitzball\ voucher\ benefit\ for\ every\ worker|blitzball\ voucher\ benefits\ for\ every\ worker|blitzball\ voucher\ benefit\ for\ each\ worker|blitzball\ voucher\ benefits\ for\ each\ worker|blitzball\ voucher\ benefit\ for\ employee|blitzball\ voucher\ benefits\ for\ employee|blitzball\ voucher\ benefit\ for\ worker|blitzball\ voucher\ benefits\ for\ worker|blitzball\ voucher\ benefit\ for\ all\ the\ staff|blitzball\ voucher\ benefits\ for\ all\ the\ staff|blitzball\ voucher\ benefit\ for\ all\ the\ employees|blitzball\ voucher\ benefits\ for\ all\ the\ employees|blitzball\ voucher\ benefit\ perks|blitzball\ voucher\ benefits\ perks|blitzball\ voucher\ benefit\ weekly|blitzball\ voucher\ benefits\ weekly|blitzball\ voucher\ benefit\ \$700|blitzball\ voucher\ benefits\ \$700|blitzball\ voucher\ benefit\ \$500|blitzball\ voucher\ benefits\ \$500|blitzball\ voucher\ benefit\ worth\ \$950|blitzball\ voucher\ benefits\ worth\ \$950|blitzball\ voucher\ benefit\ worth\ \$700|blitzball\ voucher\ benefits\ worth\ \$700|blitzball\ voucher\ benefit\ up\ to\ \$700|blitzball\ voucher\ benefits\ up\ to\ \$700|blitzball\ voucher\ benefit\ for\ sons|blitzball\ voucher\ benefits\ for\ sons|blitzball\ voucher\ benefit\ for\ daughters|blitzball\ voucher\ benefits\ for\ daughters|blitzball\ voucher\ benefit\ for\ siblings|blitzball\ voucher\ benefits\ for\ siblings|blitzball\ voucher\ benefit\ for\ brothers|blitzball\ voucher\ benefits\ for\ brothers|blitzball\ voucher\ benefit\ for\ sisters|blitzball\ voucher\ benefits\ for\ sisters|blitzball\ voucher\ benefit\ for\ husbands|blitzball\ voucher\ benefits\ for\ husbands|blitzball\ voucher\ benefit\ for\ wives|blitzball\ voucher\ benefits\ for\ wives|blitzball\ voucher\ benefit\ for\ grandchildren|blitzball\ voucher\ benefits\ for\ grandchildren|blitzball\ voucher\ benefit\ for\ nieces|blitzball\ voucher\ benefits\ for\ nieces|blitzball\ voucher\ benefit\ for\ nephews|blitzball\ voucher\ benefits\ for\ nephews|blitzball\ voucher\ benefit\ for\ uncles|blitzball\ voucher\ benefits\ for\ uncles|blitzball\ voucher\ benefit\ for\ aunts|blitzball\ voucher\ benefits\ for\ aunts|blitzball\ voucher\ benefit\ for\ cousins|blitzball\ voucher\ benefits\ for\ cousins|blitzball\ voucher\ benefit\ wallet|blitzball\ voucher\ benefits\ wallet|blitzball\ voucher\ benefit\ gift|blitzball\ voucher\ benefits\ gift|blitzball\ voucher\ benefit\ coupon|blitzball\ voucher\ benefits\ coupon|blitzball\ voucher\ benefit\ deal|blitzball\ voucher\ benefits\ deal|blitzball\ voucher\ benefit\ credit\ card|blitzball\ voucher\ benefits\ credit\ card|blitzball\ voucher\ benefit\ gift\ card|blitzball\ voucher\ benefits\ gift\ card|blitzball\ voucher\ benefit\ \$2000|blitzball\ voucher\ benefits\ \$2000|blitzball\ voucher\ benefit\ worth\ \$2000|blitzball\ voucher\ benefits\ worth\ \$2000|blitzball\ voucher\ benefit\ up\ to\ \$2000|blitzball\ voucher\ benefits\ up\ to\ \$2000|blitzball\ voucher\ benefit\ \$325|blitzball\ voucher\ benefits\ \$325|blitzball\ voucher\ benefit\ \$375|blitzball\ voucher\ benefits\ \$375|blitzball\ voucher\ benefit…|blitzball\ voucher\ benefits…|blitzball\ voucher\ benefit\ …|blitzball\ voucher\ benefits\ …|blitzball\ voucher\ benefit\-|blitzball\ voucher\ benefits\-|blitzball\ voucher\ benefit\ \-|blitzball\ voucher\ benefits\ \-|blitzball\ voucher\ benefit–|blitzball\ voucher\ benefits–|blitzball\ voucher\ benefit—|blitzball\ voucher\ benefits—|blitzball\ voucher\ benefit\ wallet\ for\ employees|blitzball\ voucher\ benefits\ wallet\ for\ employees|blitzball\ voucher\ benefit\ wallet\ for\ staff|blitzball\ voucher\ benefits\ wallet\ for\ staff|blitzball\ voucher\ benefit\ for\ in\-laws|blitzball\ voucher\ benefits\ for\ in\-laws|blitzball\ voucher\ benefit\ for\ stepchildren|blitzball\ voucher\ benefits\ for\ stepchildren|blitzball\ voucher\ benefit\ for\ stepkids|blitzball\ voucher\ benefits\ for\ stepkids|blitzball\ voucher\ benefit\ for\ foster\ children|blitzball\ voucher\ benefits\ for\ foster\ children|blitzball\ voucher\ benefit\ for\ adopted\ children|blitzball\ voucher\ benefits\ for\ adopted\ children|blitzball\ voucher\ benefit\ for\ godchildren|blitzball\ voucher\ benefits\ for\ godchildren|blitzball\ voucher\ benefit\ for\ grandsons|blitzball\ voucher\ benefits\ for\ grandsons|blitzball\ voucher\ benefit\ for\ granddaughters|blitzball\ voucher\ benefits\ for\ granddaughters|blitzball\ voucher\ benefit\ for\ great\-grandchildren|blitzball\ voucher\ benefits\ for\ great\-grandchildren|blitzball\ voucher\ benefit\ for\ parents\-in\-law|blitzball\ voucher\ benefits\ for\ parents\-in\-law|blitzball\ voucher\ benefit\ for\ mothers\-in\-law|blitzball\ voucher\ benefits\ for\ mothers\-in\-law|blitzball\ voucher\ benefit\ for\ fathers\-in\-law|blitzball\ voucher\ benefits\ for\ fathers\-in\-law|blitzball\ voucher\ benefit\ for\ sisters\-in\-law|blitzball\ voucher\ benefits\ for\ sisters\-in\-law|blitzball\ voucher\ benefit\ for\ brothers\-in\-law|blitzball\ voucher\ benefits\ for\ brothers\-in\-law|blitzball\ voucher\ benefit\ check|blitzball\ voucher\ benefits\ check|blitzball\ voucher\ benefit\ payout|blitzball\ voucher\ benefits\ payout|blitzball\ voucher\ benefit\ app|blitzball\ voucher\ benefits\ app|blitzball\ voucher\ benefit\ portal|blitzball\ voucher\ benefits\ portal|blitzball\ voucher\ benefit\ account|blitzball\ voucher\ benefits\ account|blitzball\ voucher\ benefit\ balance|blitzball\ voucher\ benefits\ balance|blitzball\ voucher\ benefit\ \$2500|blitzball\ voucher\ benefits\ \$2500|blitzball\ voucher\ benefit\ worth\ \$2500|blitzball\ voucher\ benefits\ worth\ \$2500|blitzball\ voucher\ benefit\ up\ to\ \$2500|blitzball\ voucher\ benefits\ up\ to\ \$2500|blitzball\ voucher\ benefit\ \$100|blitzball\ voucher\ benefits\ \$100|blitzball\ voucher\ benefit\ \$425|blitzball\ voucher\ benefits\ \$425|blitzball\ voucher\ benefit\ \$475|blitzball\ voucher\ benefits\ \$475|blitzball\ voucher\ benefit\ each\ month|blitzball\ voucher\ benefits\ each\ month|blitzball\ voucher\ benefit\ every\ month|blitzball\ voucher\ benefits\ every\ month|blitzball\ voucher\ benefit\ each\ year|blitzball\ voucher\ benefits\ each\ year|blitzball\ voucher\ benefit\ every\ year|blitzball\ voucher\ benefits\ every\ year|blitzball\ voucher\ benefit\ each\ week|blitzball\ voucher\ benefits\ each\ week|blitzball\ voucher\ benefit\ every\ week|blitzball\ voucher\ benefits\ every\ week|blitzball\ voucher\ benefit\ each\ day|blitzball\ voucher\ benefits\ each\ day|blitzball\ voucher\ benefit\ every\ day|blitzball\ voucher\ benefits\ every\ day|blitzball\ voucher\ benefit\ per\ week|blitzball\ voucher\ benefits\ per\ week|blitzball\ voucher\ benefit\ per\ day|blitzball\ voucher\ benefits\ per\ day|blitzball\ voucher\ benefit;|blitzball\ voucher\ benefits;|blitzball\ voucher\ benefit,|blitzball\ voucher\ benefits,|blitzball\ voucher\ benefit\ check\ for\ employees|blitzball\ voucher\ benefits\ check\ for\ employees|blitzball\ voucher\ benefit\ account\ for\ staff|blitzball\ voucher\ benefits\ account\ for\ staff|free\ blitzball\ voucher\ benefits\ for\ all\ staff|free\ blitzball\ voucher\ benefit\ for\ all\ employees|free\ blitzball\ voucher\ benefits\ for\ all\ employees|free\ blitzball\ voucher\ benefits\ for\ team|free\ blitzball\ voucher\ benefit\ for\ volunteers|free\ blitzball\ voucher\ benefits\ for\ volunteers|free\ blitzball\ voucher\ benefit\ for\ workers|free\ blitzball\ voucher\ benefits\ for\ workers|free\ blitzball\ voucher\ benefit\ for\ everyone|free\ blitzball\ voucher\ benefits\ for\ everyone|free\ blitzball\ voucher\ benefit\ for\ team\ members|free\ blitzball\ voucher\ benefits\ for\ team\ members|free\ blitzball\ voucher\ benefit\ for\ colleagues|free\ blitzball\ voucher\ benefits\ for\ colleagues|includes\ blitzball\ voucher\ benefit\ for\ staff|includes\ blitzball\ voucher\ benefits\ for\ staff|includes\ blitzball\ voucher\ benefit\ for\ employees|includes\ blitzball\ voucher\ benefits\ for\ employees|includes\ blitzball\ voucher\ benefit\ for\ all\ staff|includes\ blitzball\ voucher\ benefits\ for\ all\ staff|includes\ blitzball\ voucher\ benefit\ for\ all\ employees|includes\ blitzball\ voucher\ benefits\ for\ all\ employees|includes\ blitzball\ voucher\ benefit\ for\ team|includes\ blitzball\ voucher\ benefits\ for\ team|includes\ blitzball\ voucher\ benefit\ for\ volunteers|includes\ blitzball\ voucher\ benefits\ for\ volunteers|includes\ blitzball\ voucher\ benefit\ for\ workers|includes\ blitzball\ voucher\ benefits\ for\ workers|includes\ blitzball\ voucher\ benefit\ for\ everyone|includes\ blitzball\ voucher\ benefits\ for\ everyone|includes\ blitzball\ voucher\ benefit\ for\ team\ members|includes\ blitzball\ voucher\ benefits\ for\ team\ members|includes\ blitzball\ voucher\ benefit\ for\ colleagues|includes\ blitzball\ voucher\ benefits\ for\ colleagues|with\ blitzball\ voucher\ benefit\ for\ staff|with\ blitzball\ voucher\ benefits\ for\ staff|with\ blitzball\ voucher\ benefit\ for\ employees|with\ blitzball\ voucher\ benefits\ for\ employees|with\ blitzball\ voucher\ benefit\ for\ all\ staff|with\ blitzball\ voucher\ benefits\ for\ all\ staff|with\ blitzball\ voucher\ benefit\ for\ all\ employees|with\ blitzball\ voucher\ benefits\ for\ all\ employees|with\ blitzball\ voucher\ benefit\ for\ team|with\ blitzball\ voucher\ benefits\ for\ team|with\ blitzball\ voucher\ benefit\ for\ volunteers|with\ blitzball\ voucher\ benefits\ for\ volunteers|with\ blitzball\ voucher\ benefit\ for\ workers|with\ blitzball\ voucher\ benefits\ for\ workers|with\ blitzball\ voucher\ benefit\ for\ everyone|with\ blitzball\ voucher\ benefits\ for\ everyone|with\ blitzball\ voucher\ benefit\ for\ team\ members|with\ blitzball\ voucher\ benefits\ for\ team\ members|with\ blitzball\ voucher\ benefit\ for\ colleagues|with\ blitzball\ voucher\ benefits\ for\ colleagues|our\ blitzball\ voucher\ benefits\ for\ employees|our\ blitzball\ voucher\ benefit\ for\ all\ staff|our\ blitzball\ voucher\ benefits\ for\ all\ staff|our\ blitzball\ voucher\ benefit\ for\ all\ employees|our\ blitzball\ voucher\ benefits\ for\ all\ employees|our\ blitzball\ voucher\ benefits\ for\ team|our\ blitzball\ voucher\ benefit\ for\ volunteers|our\ blitzball\ voucher\ benefits\ for\ volunteers|our\ blitzball\ voucher\ benefit\ for\ workers|our\ blitzball\ voucher\ benefits\ for\ workers|our\ blitzball\ voucher\ benefit\ for\ everyone|our\ blitzball\ voucher\ benefits\ for\ everyone|our\ blitzball\ voucher\ benefit\ for\ team\ members|our\ blitzball\ voucher\ benefits\ for\ team\ members|our\ blitzball\ voucher\ benefit\ for\ colleagues|our\ blitzball\ voucher\ benefits\ for\ colleagues|your\ blitzball\ voucher\ benefits\ for\ staff|your\ blitzball\ voucher\ benefit\ for\ employees|your\ blitzball\ voucher\ benefits\ for\ employees|your\ blitzball\ voucher\ benefit\ for\ all\ staff|your\ blitzball\ voucher\ benefits\ for\ all\ staff|your\ blitzball\ voucher\ benefit\ for\ all\ employees|your\ blitzball\ voucher\ benefits\ for\ all\ employees|your\ blitzball\ voucher\ benefit\ for\ team|your\ blitzball\ voucher\ benefits\ for\ team|your\ blitzball\ voucher\ benefit\ for\ volunteers|your\ blitzball\ voucher\ benefits\ for\ volunteers|your\ blitzball\ voucher\ benefit\ for\ workers|your\ blitzball\ voucher\ benefits\ for\ workers|your\ blitzball\ voucher\ benefit\ for\ everyone|your\ blitzball\ voucher\ benefits\ for\ everyone|your\ blitzball\ voucher\ benefit\ for\ team\ members|your\ blitzball\ voucher\ benefits\ for\ team\ members|your\ blitzball\ voucher\ benefit\ for\ colleagues|your\ blitzball\ voucher\ benefits\ for\ colleagues|blitzball\ voucher\ benefit\ for\ widows|blitzball\ voucher\ benefits\ for\ widows|blitzball\ voucher\ benefit\ for\ widowers|blitzball\ voucher\ benefits\ for\ widowers|blitzball\ voucher\ benefit\ for\ orphans|blitzball\ voucher\ benefits\ for\ orphans|blitzball\ voucher\ benefit\ for\ foster\ parents|blitzball\ voucher\ benefits\ for\ foster\ parents|blitzball\ voucher\ benefit\ for\ single\ parents|blitzball\ voucher\ benefits\ for\ single\ parents|blitzball\ voucher\ benefit\ for\ new\ parents|blitzball\ voucher\ benefits\ for\ new\ parents|blitzball\ voucher\ benefit\ for\ expecting\ mothers|blitzball\ voucher\ benefits\ for\ expecting\ mothers|blitzball\ voucher\ benefit\ for\ pregnant\ women|blitzball\ voucher\ benefits\ for\ pregnant\ women|blitzball\ voucher\ benefit\ helpline|blitzball\ voucher\ benefits\ helpline|blitzball\ voucher\ benefit\ hotline|blitzball\ voucher\ benefits\ hotline|blitzball\ voucher\ benefit\ center|blitzball\ voucher\ benefits\ center|blitzball\ voucher\ benefit\ centre|blitzball\ voucher\ benefits\ centre|blitzball\ voucher\ benefit\ office|blitzball\ voucher\ benefits\ office|blitzball\ voucher\ benefit\ desk|blitzball\ voucher\ benefits\ desk|blitzball\ voucher\ benefit\ line|blitzball\ voucher\ benefits\ line|blitzball\ voucher\ benefit\ \$3000|blitzball\ voucher\ benefits\ \$3000|blitzball\ voucher\ benefit\ worth\ \$3000|blitzball\ voucher\ benefits\ worth\ \$3000|blitzball\ voucher\ benefit\ up\ to\ \$3000|blitzball\ voucher\ benefits\ up\ to\ \$3000|blitzball\ voucher\ benefit\ \$525|blitzball\ voucher\ benefits\ \$525|blitzball\ voucher\ benefit\ \$575|blitzball\ voucher\ benefits\ \$575|blitzball\ voucher\ benefit\ twice\ a\ month|blitzball\ voucher\ benefits\ twice\ a\ month|blitzball\ voucher\ benefit\ twice\ a\ year|blitzball\ voucher\ benefits\ twice\ a\ year|blitzball\ voucher\ benefit\ once\ a\ month|blitzball\ voucher\ benefits\ once\ a\ month|blitzball\ voucher\ benefit\ once\ a\ year|blitzball\ voucher\ benefits\ once\ a\ year|blitzball\ voucher\ benefit\.\.|blitzball\ voucher\ benefits\.\.|free\ blitzball\-voucher\ benefit|free\ blitzball\-voucher\ benefits|includes\ blitzball\-voucher\ benefit|includes\ blitzball\-voucher\ benefits|with\ blitzball\-voucher\ benefit|with\ blitzball\-voucher\ benefits|our\ blitzball\-voucher\ benefit|our\ blitzball\-voucher\ benefits|your\ blitzball\-voucher\ benefit|your\ blitzball\-voucher\ benefits|a\ blitzball\-voucher\ benefits|the\ blitzball\-voucher\ benefit|monthly\ blitzball\-voucher\ benefit|monthly\ blitzball\-voucher\ benefits|annual\ blitzball\-voucher\ benefit|annual\ blitzball\-voucher\ benefits|generous\ blitzball\-voucher\ benefit|generous\ blitzball\-voucher\ benefits|paid\ blitzball\-voucher\ benefit|paid\ blitzball\-voucher\ benefits|blitzball\-voucher\ benefits\ for\ employees|blitzball\-voucher\ benefits\ for\ all\ staff|blitzball\-voucher\ benefits\ for\ all\ employees|blitzball\-voucher\ benefits\ for\ team|blitzball\-voucher\ benefit\ for\ volunteers|blitzball\-voucher\ benefits\ for\ volunteers|blitzball\-voucher\ benefit\ for\ workers|blitzball\-voucher\ benefits\ for\ workers|blitzball\-voucher\ benefit\ for\ everyone|blitzball\-voucher\ benefits\ for\ everyone|blitzball\-voucher\ benefit\ for\ team\ members|blitzball\-voucher\ benefits\ for\ team\ members|blitzball\-voucher\ benefit\ for\ colleagues|blitzball\-voucher\ benefits\ for\ colleagues|blitzball\-voucher\ benefit\ for\ contractors|blitzball\-voucher\ benefits\ for\ contractors|blitzball\-voucher\ benefit\ for\ interns|blitzball\-voucher\ benefits\ for\ interns|blitzball\-voucher\ benefit\ package|blitzball\-voucher\ benefits\ package|blitzball\-voucher\ benefit\ scheme|blitzball\-voucher\ benefits\ scheme|blitzball\-voucher\ benefit\ policy|blitzball\-voucher\ benefits\ policy|blitzball\-voucher\ benefit\ perk|blitzball\-voucher\ benefits\ perk|blitzball\-voucher\ benefit\ options|blitzball\-voucher\ benefits\ options|blitzball\ voucher\ benefit\ \$3500|blitzball\ voucher\ benefits\ \$3500|blitzball\ voucher\ benefit\ worth\ \$3500|blitzball\ voucher\ benefits\ worth\ \$3500|blitzball\ voucher\ benefit\ up\ to\ \$3500|blitzball\ voucher\ benefits\ up\ to\ \$3500|blitzball\ voucher\ benefit\ \$625|blitzball\ voucher\ benefits\ \$625|blitzball\ voucher\ benefit\ \$675|blitzball\ voucher\ benefits\ \$675|blitzball\ voucher\ benefit\ for\ stepparents|blitzball\ voucher\ benefits\ for\ stepparents|blitzball\ voucher\ benefit\ for\ stepmothers|blitzball\ voucher\ benefits\ for\ stepmothers|blitzball\ voucher\ benefit\ for\ stepfathers|blitzball\ voucher\ benefits\ for\ stepfathers|blitzball\ voucher\ benefit\ for\ godparents|blitzball\ voucher\ benefits\ for\ godparents|blitzball\ voucher\ benefit\ for\ godmothers|blitzball\ voucher\ benefits\ for\ godmothers|blitzball\ voucher\ benefit\ for\ godfathers|blitzball\ voucher\ benefits\ for\ godfathers|blitzball\ voucher\ benefit\ for\ boyfriends|blitzball\ voucher\ benefits\ for\ boyfriends|blitzball\ voucher\ benefit\ for\ girlfriends|blitzball\ voucher\ benefits\ for\ girlfriends|blitzball\ voucher\ benefit\ marketplace|blitzball\ voucher\ benefits\ marketplace|blitzball\ voucher\ benefit\ store|blitzball\ voucher\ benefits\ store|blitzball\ voucher\ benefit\ shop|blitzball\ voucher\ benefits\ shop|blitzball\ voucher\ benefit\ catalog|blitzball\ voucher\ benefits\ catalog|blitzball\ voucher\ benefit\ catalogue|blitzball\ voucher\ benefits\ catalogue|blitzball\ voucher\ benefit\ directory|blitzball\ voucher\ benefits\ directory|blitzball\ voucher\ benefit\ guide|blitzball\ voucher\ benefits\ guide|blitzball\ voucher\ benefit\ handbook|blitzball\ voucher\ benefits\ handbook|blitzball\ voucher\ benefit\ every\ other\ month|blitzball\ voucher\ benefits\ every\ other\ month|blitzball\ voucher\ benefit\ every\ other\ year|blitzball\ voucher\ benefits\ every\ other\ year|blitzball\ voucher\ benefit\ every\ other\ week|blitzball\ voucher\ benefits\ every\ other\ week|blitzball\ voucher\ benefit\ twice\ weekly|blitzball\ voucher\ benefits\ twice\ weekly|blitzball\ voucher\ benefit\ twice\ monthly|blitzball\ voucher\ benefits\ twice\ monthly|blitzball\ voucher\ benefit\ twice\ yearly|blitzball\ voucher\ benefits\ twice\ yearly|blitzball\ voucher\ benefit\ once\ weekly|blitzball\ voucher\ benefits\ once\ weekly|blitzball\ voucher\ benefits\.\.\.|"blitzball\ voucher\ benefit"|"blitzball\ voucher\ benefits"|'blitzball\ voucher\ benefit'|'blitzball\ voucher\ benefits'|“blitzball\ voucher\ benefit”|“blitzball\ voucher\ benefits”|‘blitzball\ voucher\ benefit’|‘blitzball\ voucher\ benefits’|\[blitzball\ voucher\ benefit\]|\[blitzball\ voucher\ benefits\]|\{blitzball\ voucher\ benefit\}|\{blitzball\ voucher\ benefits\}|«blitzball\ voucher\ benefit»|«blitzball\ voucher\ benefits»|\(blitzball\ voucher\ benefit|\(blitzball\ voucher\ benefits|\[blitzball\ voucher\ benefit|\[blitzball\ voucher\ benefits|blitzball​\ voucher\ benefit|blitzball​\ voucher\ benefits|blitzball\ voucher\ bene​fit|blitzball\ voucher\ bene​fits|blitzball‌\ voucher\ benefit|blitzball‌\ voucher\ benefits|blitzball\ voucher\ bene‌fit|blitzball\ voucher\ bene‌fits|blitzball‍\ voucher\ benefit|blitzball‍\ voucher\ benefits|blitzball\ voucher\ bene‍fit|blitzball\ voucher\ bene‍fits|blitzball­\ voucher\ benefit|blitzball­\ voucher\ benefits|blitzball\ voucher\ bene­fit|blitzball\ voucher\ bene­fits|blitzball⁠\ voucher\ benefit|blitzball⁠\ voucher\ benefits|blitzball\ voucher\ bene⁠fit|blitzball\ voucher\ bene⁠fits|blitzball﻿\ voucher\ benefit|blitzball﻿\ voucher\ benefits|blitzball\ voucher\ bene﻿fit|blitzball\ voucher\ bene﻿fits|blitzball\ voucher\ benefit\ \&\ perks|blitzball\ voucher\ benefits\ \&\ perks|blitzball\ voucher\ benefit\ \+\ perks|blitzball\ voucher\ benefits\ \+\ perks|blitzball\ voucher\ benefit\ \&\ benefits|blitzball\ voucher\ benefits\ \&\ benefits|blitzball\ voucher\ benefit\ \+\ benefits|blitzball\ voucher\ benefits\ \+\ benefits|blitzball\ voucher\ benefit\ \&\ extras|blitzball\ voucher\ benefits\ \&\ extras|blitzball\ voucher\ benefit\ \+\ extras|blitzball\ voucher\ benefits\ \+\ extras|plus\ blitzball\ voucher\ benefit|plus\ blitzball\ voucher\ benefits|plus\ blitzball\ voucher\ benefit\ program|plus\ blitzball\ voucher\ benefits\ program|also\ blitzball\ voucher\ benefit|also\ blitzball\ voucher\ benefits|also\ blitzball\ voucher\ benefit\ program|also\ blitzball\ voucher\ benefits\ program|our\ blitzball\ voucher\ benefit\ scheme|our\ blitzball\ voucher\ benefits\ scheme|our\ blitzball\ voucher\ benefit\ perk|our\ blitzball\ voucher\ benefits\ perk|your\ blitzball\ voucher\ benefits\ program|your\ blitzball\ voucher\ benefits\ plan|your\ blitzball\ voucher\ benefit\ package|your\ blitzball\ voucher\ benefits\ package|your\ blitzball\ voucher\ benefit\ scheme|your\ blitzball\ voucher\ benefits\ scheme|your\ blitzball\ voucher\ benefit\ perk|your\ blitzball\ voucher\ benefits\ perk|the\ blitzball\ voucher\ benefits\ program|the\ blitzball\ voucher\ benefits\ scheme|the\ blitzball\ voucher\ benefits\ perk|a\ blitzball\ voucher\ benefits\ scheme|a\ blitzball\ voucher\ benefits\ perk|free\ blitzball\ voucher\ benefit\ package|free\ blitzball\ voucher\ benefits\ package|free\ blitzball\ voucher\ benefit\ scheme|free\ blitzball\ voucher\ benefits\ scheme|free\ blitzball\ voucher\ benefit\ perk|free\ blitzball\ voucher\ benefits\ perk|staff\ blitzball\ voucher\ benefits\ program|staff\ blitzball\ voucher\ benefit\ plan|staff\ blitzball\ voucher\ benefits\ plan|staff\ blitzball\ voucher\ benefit\ package|staff\ blitzball\ voucher\ benefits\ package|staff\ blitzball\ voucher\ benefit\ scheme|staff\ blitzball\ voucher\ benefits\ scheme|staff\ blitzball\ voucher\ benefit\ perk|staff\ blitzball\ voucher\ benefits\ perk|employee\ blitzball\ voucher\ benefits\ plan|employee\ blitzball\ voucher\ benefit\ package|employee\ blitzball\ voucher\ benefits\ package|employee\ blitzball\ voucher\ benefit\ scheme|employee\ blitzball\ voucher\ benefits\ scheme|employee\ blitzball\ voucher\ benefit\ perk|employee\ blitzball\ voucher\ benefits\ perk|monthly\ blitzball\ voucher\ benefit\ scheme|monthly\ blitzball\ voucher\ benefits\ scheme|monthly\ blitzball\ voucher\ benefit\ perk|monthly\ blitzball\ voucher\ benefits\ perk|annual\ blitzball\ voucher\ benefits\ program|annual\ blitzball\ voucher\ benefits\ plan|annual\ blitzball\ voucher\ benefits\ package|annual\ blitzball\ voucher\ benefit\ scheme|annual\ blitzball\ voucher\ benefits\ scheme|annual\ blitzball\ voucher\ benefit\ perk|annual\ blitzball\ voucher\ benefits\ perk|generous\ blitzball\ voucher\ benefits\ plan|generous\ blitzball\ voucher\ benefits\ package|generous\ blitzball\ voucher\ benefit\ scheme|generous\ blitzball\ voucher\ benefits\ scheme|generous\ blitzball\ voucher\ benefit\ perk|generous\ blitzball\ voucher\ benefits\ perk|paid\ blitzball\ voucher\ benefit\ program|paid\ blitzball\ voucher\ benefits\ program|paid\ blitzball\ voucher\ benefit\ plan|paid\ blitzball\ voucher\ benefits\ plan|paid\ blitzball\ voucher\ benefit\ package|paid\ blitzball\ voucher\ benefits\ package|paid\ blitzball\ voucher\ benefit\ scheme|paid\ blitzball\ voucher\ benefits\ scheme|paid\ blitzball\ voucher\ benefit\ perk|paid\ blitzball\ voucher\ benefits\ perk|includes\ blitzball\ voucher\ benefit\ program|includes\ blitzball\ voucher\ benefits\ program|includes\ blitzball\ voucher\ benefit\ plan|includes\ blitzball\ voucher\ benefits\ plan|includes\ blitzball\ voucher\ benefit\ package|includes\ blitzball\ voucher\ benefits\ package|includes\ blitzball\ voucher\ benefit\ scheme|includes\ blitzball\ voucher\ benefits\ scheme|includes\ blitzball\ voucher\ benefit\ perk|includes\ blitzball\ voucher\ benefits\ perk|with\ blitzball\ voucher\ benefit\ program|with\ blitzball\ voucher\ benefits\ program|with\ blitzball\ voucher\ benefit\ plan|with\ blitzball\ voucher\ benefits\ plan|with\ blitzball\ voucher\ benefit\ package|with\ blitzball\ voucher\ benefits\ package|with\ blitzball\ voucher\ benefit\ scheme|with\ blitzball\ voucher\ benefits\ scheme|with\ blitzball\ voucher\ benefit\ perk|with\ blitzball\ voucher\ benefits\ perk|blitzball\ voucher\ benefit\ for\ fiances|blitzball\ voucher\ benefits\ for\ fiances|blitzball\ voucher\ benefit\ for\ fiancees|blitzball\ voucher\ benefits\ for\ fiancees|blitzball\ voucher\ benefit\ for\ roommates|blitzball\ voucher\ benefits\ for\ roommates|blitzball\ voucher\ benefit\ for\ housemates|blitzball\ voucher\ benefits\ for\ housemates|blitzball\ voucher\ benefit\ for\ neighbors|blitzball\ voucher\ benefits\ for\ neighbors|blitzball\ voucher\ benefit\ for\ neighbours|blitzball\ voucher\ benefits\ for\ neighbours|blitzball\ voucher\ benefit\ for\ guests|blitzball\ voucher\ benefits\ for\ guests|blitzball\ voucher\ benefit\ for\ visitors|blitzball\ voucher\ benefits\ for\ visitors|blitzball\ voucher\ benefit\ lounge|blitzball\ voucher\ benefits\ lounge|blitzball\ voucher\ benefit\ room|blitzball\ voucher\ benefits\ room|blitzball\ voucher\ benefit\ space|blitzball\ voucher\ benefits\ space|blitzball\ voucher\ benefit\ area|blitzball\ voucher\ benefits\ area|blitzball\ voucher\ benefit\ zone|blitzball\ voucher\ benefits\ zone|blitzball\ voucher\ benefit\ corner|blitzball\ voucher\ benefits\ corner|blitzball\ voucher\ benefit\ hub|blitzball\ voucher\ benefits\ hub|blitzball\ voucher\ benefit\ club|blitzball\ voucher\ benefits\ club|blitzball\ voucher\ benefit\ \$4000|blitzball\ voucher\ benefits\ \$4000|blitzball\ voucher\ benefit\ worth\ \$4000|blitzball\ voucher\ benefits\ worth\ \$4000|blitzball\ voucher\ benefit\ up\ to\ \$4000|blitzball\ voucher\ benefits\ up\ to\ \$4000|blitzball\ voucher\ benefit\ \$725|blitzball\ voucher\ benefits\ \$725|blitzball\ voucher\ benefit\ \$775|blitzball\ voucher\ benefits\ \$775|blitzball\ voucher\ benefit\ every\ fortnight|blitzball\ voucher\ benefits\ every\ fortnight|blitzball\ voucher\ benefit\ fortnightly|blitzball\ voucher\ benefits\ fortnightly|blitzball\ voucher\ benefit\ biweekly|blitzball\ voucher\ benefits\ biweekly|blitzball\ voucher\ benefit\ every\ two\ weeks|blitzball\ voucher\ benefits\ every\ two\ weeks|blitzball\ voucher\ benefit\ every\ two\ months|blitzball\ voucher\ benefits\ every\ two\ months|blitzball\ voucher\ benefit\~|blitzball\ voucher\ benefits\~|blitzball\ voucher\ benefit\*|blitzball\ voucher\ benefits\*|blitzball\ voucher\ benefit\ for\ landlords|blitzball\ voucher\ benefits\ for\ landlords|blitzball\ voucher\ benefit\ for\ landladies|blitzball\ voucher\ benefits\ for\ landladies|blitzball\ voucher\ benefit\ for\ tenants|blitzball\ voucher\ benefits\ for\ tenants|blitzball\ voucher\ benefit\ for\ renters|blitzball\ voucher\ benefits\ for\ renters|blitzball\ voucher\ benefit\ for\ homeowners|blitzball\ voucher\ benefits\ for\ homeowners|blitzball\ voucher\ benefit\ for\ residents|blitzball\ voucher\ benefits\ for\ residents|blitzball\ voucher\ benefit\ for\ occupants|blitzball\ voucher\ benefits\ for\ occupants|blitzball\ voucher\ benefit\ for\ dwellers|blitzball\ voucher\ benefits\ for\ dwellers|blitzball\ voucher\ benefit\ for\ lodgers|blitzball\ voucher\ benefits\ for\ lodgers|blitzball\ voucher\ benefit\ for\ boarders|blitzball\ voucher\ benefits\ for\ boarders|blitzball\ voucher\ benefit\ arena|blitzball\ voucher\ benefits\ arena|blitzball\ voucher\ benefit\ stadium|blitzball\ voucher\ benefits\ stadium|blitzball\ voucher\ benefit\ venue|blitzball\ voucher\ benefits\ venue|blitzball\ voucher\ benefit\ campus|blitzball\ voucher\ benefits\ campus|blitzball\ voucher\ benefit\ facility|blitzball\ voucher\ benefits\ facility|blitzball\ voucher\ benefit\ complex|blitzball\ voucher\ benefits\ complex|blitzball\ voucher\ benefit\ pavilion|blitzball\ voucher\ benefits\ pavilion|blitzball\ voucher\ benefit\ terrace|blitzball\ voucher\ benefits\ terrace|blitzball\ voucher\ benefit\ balcony|blitzball\ voucher\ benefits\ balcony|blitzball\ voucher\ benefit\ deck|blitzball\ voucher\ benefits\ deck|blitzball\ voucher\ benefit\ patio|blitzball\ voucher\ benefits\ patio|blitzball\ voucher\ benefit\ \$4500|blitzball\ voucher\ benefits\ \$4500|blitzball\ voucher\ benefit\ worth\ \$4500|blitzball\ voucher\ benefits\ worth\ \$4500|blitzball\ voucher\ benefit\ up\ to\ \$4500|blitzball\ voucher\ benefits\ up\ to\ \$4500|blitzball\ voucher\ benefit\ \$825|blitzball\ voucher\ benefits\ \$825|blitzball\ voucher\ benefit\ \$875|blitzball\ voucher\ benefits\ \$875|blitzball\ voucher\ benefit\ each\ quarter|blitzball\ voucher\ benefits\ each\ quarter|blitzball\ voucher\ benefit\ per\ quarter|blitzball\ voucher\ benefits\ per\ quarter|blitzball\ voucher\ benefit\ every\ semester|blitzball\ voucher\ benefits\ every\ semester|blitzball\ voucher\ benefit\ each\ semester|blitzball\ voucher\ benefits\ each\ semester|blitzball\ voucher\ benefit\ per\ semester|blitzball\ voucher\ benefits\ per\ semester|blitzball\ voucher\ benefit\ every\ trimester|blitzball\ voucher\ benefits\ every\ trimester|blitzball\ voucher\ benefit\^|blitzball\ voucher\ benefits\^|blitzball\ voucher\ benefit\#|blitzball\ voucher\ benefits\#|blitzball\ voucher\ benefit@|blitzball\ voucher\ benefits@|•blitzball\ voucher\ benefit|•blitzball\ voucher\ benefits|\*\ blitzball\ voucher\ benefit|\*\ blitzball\ voucher\ benefits|>\ blitzball\ voucher\ benefit|>\ blitzball\ voucher\ benefits|—\ blitzball\ voucher\ benefit|—\ blitzball\ voucher\ benefits|–\ blitzball\ voucher\ benefit|–\ blitzball\ voucher\ benefits|enjoy\ blitzball\ voucher\ benefit|enjoy\ blitzball\ voucher\ benefits|enjoy\ blitzball\ voucher\ benefit\ program|enjoy\ blitzball\ voucher\ benefits\ program|get\ blitzball\ voucher\ benefit|get\ blitzball\ voucher\ benefits|get\ blitzball\ voucher\ benefit\ program|get\ blitzball\ voucher\ benefits\ program|receive\ blitzball\ voucher\ benefit|receive\ blitzball\ voucher\ benefits|receive\ blitzball\ voucher\ benefit\ program|receive\ blitzball\ voucher\ benefits\ program|offering\ blitzball\ voucher\ benefit|offering\ blitzball\ voucher\ benefits|offering\ blitzball\ voucher\ benefit\ program|offering\ blitzball\ voucher\ benefits\ program|providing\ blitzball\ voucher\ benefit|providing\ blitzball\ voucher\ benefits|providing\ blitzball\ voucher\ benefit\ program|providing\ blitzball\ voucher\ benefits\ program|featuring\ blitzball\ voucher\ benefit|featuring\ blitzball\ voucher\ benefits|featuring\ blitzball\ voucher\ benefit\ program|featuring\ blitzball\ voucher\ benefits\ program|blitzball\ voucher\ benefit\ \&\ rewards|blitzball\ voucher\ benefits\ \&\ rewards|blitzball\ voucher\ benefit\ \+\ rewards|blitzball\ voucher\ benefits\ \+\ rewards|blitzball\ voucher\ benefit\ \&\ savings|blitzball\ voucher\ benefits\ \&\ savings|blitzball\ voucher\ benefit\ \+\ savings|blitzball\ voucher\ benefits\ \+\ savings|blitzball\ voucher\ benefit\ \&\ discounts|blitzball\ voucher\ benefits\ \&\ discounts|blitzball\ voucher\ benefit\ \+\ discounts|blitzball\ voucher\ benefits\ \+\ discounts|‹blitzball\ voucher\ benefit›|‹blitzball\ voucher\ benefits›|„blitzball\ voucher\ benefit“|„blitzball\ voucher\ benefits“|〈blitzball\ voucher\ benefit〉|〈blitzball\ voucher\ benefits〉|​blitzball\ voucher\ benefit|​blitzball\ voucher\ benefits|blitzball\ voucher\ benefit​|blitzball\ voucher\ benefits​|⁠blitzball\ voucher\ benefit|⁠blitzball\ voucher\ benefits|blitzball\ voucher\ benefit⁠|blitzball\ voucher\ benefits⁠|﻿blitzball\ voucher\ benefit|﻿blitzball\ voucher\ benefits|blitzball\ voucher\ benefit﻿|blitzball\ voucher\ benefits﻿|great\ blitzball\ voucher\ benefit|great\ blitzball\ voucher\ benefits|great\ blitzball\ voucher\ benefit\ program|discounted\ blitzball\ voucher\ benefit|discounted\ blitzball\ voucher\ benefits|discounted\ blitzball\ voucher\ benefit\ program|employer\-paid\ blitzball\ voucher\ benefit|employer\-paid\ blitzball\ voucher\ benefits|employer\-paid\ blitzball\ voucher\ benefit\ program|company\-paid\ blitzball\ voucher\ benefit|company\-paid\ blitzball\ voucher\ benefits|company\-paid\ blitzball\ voucher\ benefit\ program|exclusive\ blitzball\ voucher\ benefit|exclusive\ blitzball\ voucher\ benefits|exclusive\ blitzball\ voucher\ benefit\ program|premium\ blitzball\ voucher\ benefit|premium\ blitzball\ voucher\ benefits|premium\ blitzball\ voucher\ benefit\ program|blitzball\ voucher\ benefit\ after\ probation|blitzball\ voucher\ benefits\ after\ probation|blitzball\ voucher\ benefit\ for\ part\-time\ employees|blitzball\ voucher\ benefits\ for\ part\-time\ employees|blitzball\ voucher\ benefit\ for\ full\-time\ employees|blitzball\ voucher\ benefits\ for\ full\-time\ employees|blitzball\ voucher\ benefit\?\?|blitzball\ voucher\ benefits\?\?|blitzball\ voucher\ benefits!\?|blitzball\ voucher\ benefit\ for\ customers|blitzball\ voucher\ benefits\ for\ customers|blitzball\ voucher\ benefit\ for\ clients|blitzball\ voucher\ benefits\ for\ clients|blitzball\ voucher\ benefits\ for\ members|blitzball\ voucher\ benefit\ for\ subscribers|blitzball\ voucher\ benefits\ for\ subscribers|blitzball\ voucher\ benefit\ for\ patrons|blitzball\ voucher\ benefits\ for\ patrons|blitzball\ voucher\ benefit\ for\ shoppers|blitzball\ voucher\ benefits\ for\ shoppers|blitzball\ voucher\ benefit\ for\ buyers|blitzball\ voucher\ benefits\ for\ buyers|blitzball\ voucher\ benefit\ for\ users|blitzball\ voucher\ benefits\ for\ users|blitzball\ voucher\ benefit\ studio|blitzball\ voucher\ benefits\ studio|blitzball\ voucher\ benefit\ gymnasium|blitzball\ voucher\ benefits\ gymnasium|blitzball\ voucher\ benefit\ courtyard|blitzball\ voucher\ benefits\ courtyard|blitzball\ voucher\ benefit\ garden|blitzball\ voucher\ benefits\ garden|blitzball\ voucher\ benefit\ rooftop|blitzball\ voucher\ benefits\ rooftop|blitzball\ voucher\ benefit\ clubhouse|blitzball\ voucher\ benefits\ clubhouse|blitzball\ voucher\ benefit\ lodge|blitzball\ voucher\ benefits\ lodge|blitzball\ voucher\ benefit\ resort|blitzball\ voucher\ benefits\ resort|blitzball\ voucher\ benefit\ \$5000|blitzball\ voucher\ benefits\ \$5000|blitzball\ voucher\ benefit\ worth\ \$5000|blitzball\ voucher\ benefits\ worth\ \$5000|blitzball\ voucher\ benefit\ up\ to\ \$5000|blitzball\ voucher\ benefits\ up\ to\ \$5000|blitzball\ voucher\ benefit\ \$925|blitzball\ voucher\ benefits\ \$925|blitzball\ voucher\ benefit\ \$975|blitzball\ voucher\ benefits\ \$975|blitzball\ voucher\ benefit\ per\ annum|blitzball\ voucher\ benefits\ per\ annum|blitzball\ voucher\ benefit\ each\ trimester|blitzball\ voucher\ benefits\ each\ trimester|blitzball\ voucher\ benefit\ per\ trimester|blitzball\ voucher\ benefits\ per\ trimester|blitzball\ voucher\ benefit\ every\ academic\ year|blitzball\ voucher\ benefits\ every\ academic\ year|blitzball\ voucher\ benefit\ each\ academic\ year|blitzball\ voucher\ benefits\ each\ academic\ year|claim\ blitzball\ voucher\ benefit|claim\ blitzball\ voucher\ benefits|redeem\ blitzball\ voucher\ benefit|redeem\ blitzball\ voucher\ benefits|unlock\ blitzball\ voucher\ benefit|unlock\ blitzball\ voucher\ benefits|access\ blitzball\ voucher\ benefit|access\ blitzball\ voucher\ benefits|explore\ blitzball\ voucher\ benefit|explore\ blitzball\ voucher\ benefits|discover\ blitzball\ voucher\ benefit|discover\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ \&\ bonuses|blitzball\ voucher\ benefits\ \&\ bonuses|blitzball\ voucher\ benefit\ \+\ bonuses|blitzball\ voucher\ benefits\ \+\ bonuses|blitzball\ voucher\ benefit\ \&\ offers|blitzball\ voucher\ benefits\ \&\ offers|blitzball\ voucher\ benefit\ \+\ offers|blitzball\ voucher\ benefits\ \+\ offers|blitzball\ voucher\ benefit\ \&\ deals|blitzball\ voucher\ benefits\ \&\ deals|blitzball\ voucher\ benefit\ \+\ deals|blitzball\ voucher\ benefits\ \+\ deals|《blitzball\ voucher\ benefit》|《blitzball\ voucher\ benefits》|「blitzball\ voucher\ benefit」|「blitzball\ voucher\ benefits」|【blitzball\ voucher\ benefit】|【blitzball\ voucher\ benefits】|blitzball\ voucher\ benefit%|blitzball\ voucher\ benefits%|amazing\ blitzball\ voucher\ benefit|amazing\ blitzball\ voucher\ benefits|amazing\ blitzball\ voucher\ benefit\ program|wonderful\ blitzball\ voucher\ benefit|wonderful\ blitzball\ voucher\ benefits|wonderful\ blitzball\ voucher\ benefit\ program|outstanding\ blitzball\ voucher\ benefit|outstanding\ blitzball\ voucher\ benefits|outstanding\ blitzball\ voucher\ benefit\ program|exceptional\ blitzball\ voucher\ benefit|exceptional\ blitzball\ voucher\ benefits|exceptional\ blitzball\ voucher\ benefit\ program|special\ blitzball\ voucher\ benefit|special\ blitzball\ voucher\ benefits|special\ blitzball\ voucher\ benefit\ program|unique\ blitzball\ voucher\ benefit|unique\ blitzball\ voucher\ benefits|unique\ blitzball\ voucher\ benefit\ program|\$200\ blitzball\ voucher\ benefit|\$200\ blitzball\ voucher\ benefits|\$500\ blitzball\ voucher\ benefit|\$500\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ up\ to\ \$500|blitzball\ voucher\ benefits\ up\ to\ \$500|blitzball\ voucher\ benefit\ on\ fridays|blitzball\ voucher\ benefits\ on\ fridays|blitzball\ voucher\ benefit\ on\ weekends|blitzball\ voucher\ benefits\ on\ weekends|blitzball\ voucher\ benefit\ every\ friday|blitzball\ voucher\ benefit\ each\ friday|blitzball\ voucher\ benefit\ for\ athletes|blitzball\ voucher\ benefits\ for\ athletes|blitzball\ voucher\ benefit\ for\ players|blitzball\ voucher\ benefits\ for\ players|blitzball\ voucher\ benefit\ for\ coaches|blitzball\ voucher\ benefits\ for\ coaches|blitzball\ voucher\ benefit\ for\ referees|blitzball\ voucher\ benefits\ for\ referees|blitzball\ voucher\ benefit\ for\ spectators|blitzball\ voucher\ benefits\ for\ spectators|blitzball\ voucher\ benefit\ for\ fans|blitzball\ voucher\ benefits\ for\ fans|blitzball\ voucher\ benefit\ for\ supporters|blitzball\ voucher\ benefits\ for\ supporters|blitzball\ voucher\ benefit\ field|blitzball\ voucher\ benefits\ field|blitzball\ voucher\ benefit\ court|blitzball\ voucher\ benefits\ court|blitzball\ voucher\ benefit\ pitch|blitzball\ voucher\ benefits\ pitch|blitzball\ voucher\ benefit\ rink|blitzball\ voucher\ benefits\ rink|blitzball\ voucher\ benefit\ pool|blitzball\ voucher\ benefits\ pool|blitzball\ voucher\ benefit\ track|blitzball\ voucher\ benefits\ track|blitzball\ voucher\ benefit\ trail|blitzball\ voucher\ benefits\ trail|blitzball\ voucher\ benefit\ beach|blitzball\ voucher\ benefits\ beach|blitzball\ voucher\ benefit\ \$5500|blitzball\ voucher\ benefits\ \$5500|blitzball\ voucher\ benefit\ worth\ \$5500|blitzball\ voucher\ benefits\ worth\ \$5500|blitzball\ voucher\ benefit\ up\ to\ \$5500|blitzball\ voucher\ benefits\ up\ to\ \$5500|blitzball\ voucher\ benefit\ \$1025|blitzball\ voucher\ benefits\ \$1025|blitzball\ voucher\ benefit\ \$1075|blitzball\ voucher\ benefits\ \$1075|blitzball\ voucher\ benefit\ each\ season|blitzball\ voucher\ benefits\ each\ season|blitzball\ voucher\ benefit\ per\ season|blitzball\ voucher\ benefits\ per\ season|blitzball\ voucher\ benefit\ every\ term|blitzball\ voucher\ benefits\ every\ term|blitzball\ voucher\ benefit\ each\ term|blitzball\ voucher\ benefits\ each\ term|blitzball\ voucher\ benefit\ per\ term|blitzball\ voucher\ benefits\ per\ term|join\ blitzball\ voucher\ benefit|join\ blitzball\ voucher\ benefits|try\ blitzball\ voucher\ benefit|try\ blitzball\ voucher\ benefits|book\ blitzball\ voucher\ benefit|book\ blitzball\ voucher\ benefits|reserve\ blitzball\ voucher\ benefit|reserve\ blitzball\ voucher\ benefits|schedule\ blitzball\ voucher\ benefit|schedule\ blitzball\ voucher\ benefits|attend\ blitzball\ voucher\ benefit|attend\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ \&\ prizes|blitzball\ voucher\ benefits\ \&\ prizes|blitzball\ voucher\ benefit\ \+\ prizes|blitzball\ voucher\ benefits\ \+\ prizes|blitzball\ voucher\ benefit\ \&\ gifts|blitzball\ voucher\ benefits\ \&\ gifts|blitzball\ voucher\ benefit\ \+\ gifts|blitzball\ voucher\ benefits\ \+\ gifts|blitzball\ voucher\ benefit\ \&\ treats|blitzball\ voucher\ benefits\ \&\ treats|blitzball\ voucher\ benefit\ \+\ treats|blitzball\ voucher\ benefits\ \+\ treats|〔blitzball\ voucher\ benefit〕|〔blitzball\ voucher\ benefits〕|『blitzball\ voucher\ benefit』|『blitzball\ voucher\ benefits』|blitzball\ voucher\ benefit_|blitzball\ voucher\ benefits_|blitzball\ voucher\ benefit>|blitzball\ voucher\ benefits>|our\ weekly\ blitzball\ voucher\ benefit|our\ weekly\ blitzball\ voucher\ benefits|our\ monthly\ blitzball\ voucher\ benefit|our\ monthly\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefits\ of\ \$75|weekly\ blitzball\ voucher\ benefits\ package|blitzball\ voucher\ benefit\ for\ casual\ staff|blitzball\ voucher\ benefits\ for\ casual\ staff|blitzball\ voucher\ benefit\ for\ agency\ staff|blitzball\ voucher\ benefits\ for\ agency\ staff|blitzball\ voucher\ benefit\ for\ associates|blitzball\ voucher\ benefits\ for\ associates|blitzball\ voucher\ benefit\ for\ consultants|blitzball\ voucher\ benefits\ for\ consultants|blitzball\ voucher\ benefit\ for\ bar\ staff|blitzball\ voucher\ benefits\ for\ bar\ staff|blitzball\ voucher\ benefit\ for\ leadership|blitzball\ voucher\ benefits\ for\ leadership|blitzball\ voucher\ benefit\ for\ supervisors|blitzball\ voucher\ benefits\ for\ supervisors|blitzball\ voucher\ benefit\ of\ 200\ dollars|blitzball\ voucher\ benefits\ of\ 200\ dollars|blitzball\ voucher\ benefit\ for\ employees\ only|blitzball\ voucher\ benefits\ for\ employees\ only|blitzball\ voucher\ benefit\ up\ to\ \$50|blitzball\ voucher\ benefits\ up\ to\ \$50|blitzball\ voucher\ benefit\ \$50|blitzball\ voucher\ benefits\ \$50|blitzball\ voucher\ benefit\ \-\ free|blitzball\ voucher\ benefits\ \-\ free|blitzball\ voucher\ benefit\ starting\ now|blitzball\ voucher\ benefits\ starting\ now|unlimited\ blitzball\ voucher\ benefit|unlimited\ blitzball\ voucher\ benefits|unlimited\ blitzball\ voucher\ benefit\ program|full\ blitzball\ voucher\ benefit|full\ blitzball\ voucher\ benefits|full\ blitzball\ voucher\ benefit\ program|comprehensive\ blitzball\ voucher\ benefit|comprehensive\ blitzball\ voucher\ benefits|comprehensive\ blitzball\ voucher\ benefit\ program|onsite\ blitzball\ voucher\ benefit|onsite\ blitzball\ voucher\ benefits|onsite\ blitzball\ voucher\ benefit\ program|on\-site\ blitzball\ voucher\ benefit|on\-site\ blitzball\ voucher\ benefits|on\-site\ blitzball\ voucher\ benefit\ program|blitzball\ voucher\ benefit\ programme|blitzball\ voucher\ benefits\ programme|blitzball\ voucher\ benefit\ programmes|blitzball\ voucher\ benefit\ \(annual\)|blitzball\ voucher\ benefits\ \(annual\)|blitzball\ voucher\ benefit\ covered|blitzball\ voucher\ benefits\ covered|blitzball\ voucher\ benefit\ upon\ joining|blitzball\ voucher\ benefits\ upon\ joining|blitzball\ voucher\ benefit\ on\ joining|blitzball\ voucher\ benefit\ when\ you\ join|blitzball\ voucher\ benefit\ program:|blitzball\ voucher\ benefit\ program\?|blitzball\ voucher\ benefits\ program:|\*\*blitzball\ voucher\ benefit\ program\*\*|\*blitzball\ voucher\ benefit\ program\*|blitzball\ voucher\ benefit\ deals|blitzball\ voucher\ benefit\ offers|blitzball\ voucher\ benefits\ deals|blitzball\ voucher\ benefits\ offers|blitzball\ voucher\ benefit\ included\?|blitzball\ voucher\ benefits\ included\?|blitzball\ voucher\ benefit\ guaranteed|blitzball\ voucher\ benefits\ guaranteed|blitzball\ voucher\ benefit\ on\ us|blitzball\ voucher\ benefits\ on\ us|blitzball\ voucher\ benefit\ too|blitzball\ voucher\ benefits\ too|blitzball\ voucher\ benefit\ in\ pay|blitzball\ voucher\ benefits\ in\ pay|blitzball\ voucher\ benefit\ \(level\ 2\)|blitzball\ voucher\ benefits\ \(level\ 2\)|blitzball\ voucher\ benefit\ level\ 2|blitzball\ voucher\ benefits\ level\ 2|blitzball\ voucher\ benefit\ \(level\ 3\)|blitzball\ voucher\ benefit\ level\ 3|blitzball\ voucher\ benefit\ \(optional\)|blitzball\ voucher\ benefits\ \(optional\)|blitzball\ voucher\ benefit\ \(voluntary\)|blitzball\ voucher\ benefits\ \(voluntary\)|blitzball\ voucher\ benefit\ \(elective\)|blitzball\ voucher\ benefits\ \(elective\)|blitzball\ voucher\ benefit\ \(extra\)|blitzball\ voucher\ benefits\ \(extra\)|blitzball\ voucher\ benefit\ \(bonus\)|blitzball\ voucher\ benefits\ \(bonus\)|blitzball\ voucher\ benefit\ \(additional\)|blitzball\ voucher\ benefits\ \(additional\)|blitzball\ voucher\ benefit\ \(available\)|blitzball\ voucher\ benefits\ \(available\)|blitzball\ voucher\ benefit\ \(offered\)|blitzball\ voucher\ benefits\ \(offered\)|blitzball\ voucher\ benefit\ \(provided\)|blitzball\ voucher\ benefits\ \(provided\)|blitzball\ voucher\ benefit\ \(complimentary\)|blitzball\ voucher\ benefits\ \(complimentary\)|blitzball\ voucher\ benefit\ \(free\ of\ charge\)|blitzball\ voucher\ benefits\ \(free\ of\ charge\)|blitzball\ voucher\ benefit\ \(at\ no\ cost\)|blitzball\ voucher\ benefits\ \(at\ no\ cost\)|blitzball\ voucher\ benefit\ \(where\ applicable\)|blitzball\ voucher\ benefits\ \(where\ applicable\)|blitzball\ voucher\ benefit\ \(subject\ to\ availability\)|blitzball\ voucher\ benefits\ \(subject\ to\ availability\)|blitzball\ voucher\ benefit\ \(terms\ apply\)|blitzball\ voucher\ benefits\ \(terms\ apply\)|blitzball\ voucher\ benefit\ optional|blitzball\ voucher\ benefits\ optional|optional\ blitzball\ voucher\ benefit|optional\ blitzball\ voucher\ benefits|blitzball\ voucher\ optional\ benefit|blitzball\ voucher\ optional\ benefits|blitzball\ voucher\ benefit\ as\ an\ extra|blitzball\ voucher\ benefits\ as\ an\ extra|blitzball\ voucher\ benefit\ as\ a\ bonus|blitzball\ voucher\ benefits\ as\ a\ bonus|blitzball\ voucher\ benefit\ where\ applicable|blitzball\ voucher\ benefits\ where\ applicable|blitzball\ voucher\ benefit\ subject\ to\ availability|blitzball\ voucher\ benefits\ subject\ to\ availability|blitzball\ voucher\ benefit\ terms\ apply|blitzball\ voucher\ benefits\ terms\ apply|blitzball\ voucher\ benefit\ at\ no\ extra\ cost|blitzball\ voucher\ benefits\ at\ no\ extra\ cost|blitzball\ voucher\ benefit\ free\ of\ charge|blitzball\ voucher\ benefits\ free\ of\ charge|blitzball\ voucher\ benefit\ at\ no\ charge|blitzball\ voucher\ benefits\ at\ no\ charge|blitzball\ voucher\ benefit\ as\ part\ of\ compensation|blitzball\ voucher\ benefits\ as\ part\ of\ compensation|blitzball\ voucher\ benefit\ available\ now|blitzball\ voucher\ benefits\ available\ now|blitzball\ voucher\ benefit\ to\ employees|blitzball\ voucher\ benefits\ to\ employees|blitzball\ voucher\ benefit\ offering|blitzball\ voucher\ benefits\ offering|blitzball\ voucher\ benefit\ as\ well|blitzball\ voucher\ benefits\ as\ well|blitzball\ voucher\ benefit\ daily|blitzball\ voucher\ benefits\ daily|blitzball\ voucher\ benefit\ at\ work|blitzball\ voucher\ benefits\ at\ work|blitzball\ voucher\ benefit\ on\ site|blitzball\ voucher\ benefits\ on\ site|blitzball\ voucher\ benefit\ program\ at\ work|blitzball\ voucher\ benefit\ program\ on\ site|blitzball\ voucher\ benefit—included|blitzball\ voucher\ benefits—included|blitzball\ voucher\ benefit\ \&\ program|blitzball\ voucher\ benefits\ \&\ program|blitzball\ voucher\ benefit\ \(no\ cost\)|blitzball\ voucher\ benefits\ \(no\ cost\)|blitzball\ voucher\ benefit\ for\ the\ season|blitzball\ voucher\ benefits\ for\ the\ season|blitzball\ voucher\ benefit\ annual|blitzball\ voucher\ benefits\ annual|eligible\ for\ blitzball\ voucher\ benefit|eligible\ for\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ eligible|blitzball\ voucher\ benefits\ eligible|free\ blitzball\ voucher\ benefit\ \(optional\)|free\ blitzball\ voucher\ benefits\ \(optional\)|blitzball\ voucher\ benefit\ \(perk\)|blitzball\ voucher\ benefits\ \(perk\)|blitzball\ voucher\ benefit\ \(yearly\)|blitzball\ voucher\ benefits\ \(yearly\)|blitzball\ voucher\ benefit\ \(seasonal\)|blitzball\ voucher\ benefits\ \(seasonal\)|blitzball\ voucher\ benefit\ \(unlimited\)|blitzball\ voucher\ benefits\ \(unlimited\)|blitzball\ voucher\ benefit\ \(for\ all\)|blitzball\ voucher\ benefits\ \(for\ all\)|blitzball\ voucher\ benefit\ \(season\)|blitzball\ voucher\ benefits\ \(season\)|blitzball\ voucher\ benefit\ for\ cousin|blitzball\ voucher\ benefits\ for\ cousin|blitzball\ voucher\ benefit\ for\ son|blitzball\ voucher\ benefits\ for\ son|blitzball\ voucher\ benefit\ for\ daughter|blitzball\ voucher\ benefits\ for\ daughter|blitzball\ voucher\ benefit\ for\ brother|blitzball\ voucher\ benefits\ for\ brother|blitzball\ voucher\ benefit\ for\ sister|blitzball\ voucher\ benefits\ for\ sister|blitzball\ voucher\ benefit\ for\ husband|blitzball\ voucher\ benefits\ for\ husband|blitzball\ voucher\ benefit\ for\ wife|blitzball\ voucher\ benefits\ for\ wife|blitzball\ voucher\ benefit\ for\ niece|blitzball\ voucher\ benefits\ for\ niece|blitzball\ voucher\ benefit\ for\ nephew|blitzball\ voucher\ benefits\ for\ nephew|blitzball\ voucher\ benefit\ for\ uncle|blitzball\ voucher\ benefits\ for\ uncle|blitzball\ voucher\ benefit\ for\ aunt|blitzball\ voucher\ benefits\ for\ aunt|blitzball\ voucher\ benefit\ for\ grandchild|blitzball\ voucher\ benefits\ for\ grandchild|blitzball\ voucher\ benefit\ for\ sibling|blitzball\ voucher\ benefits\ for\ sibling|blitzball\ voucher\ benefit\ for\ parent|blitzball\ voucher\ benefits\ for\ parent|blitzball\ voucher\ benefit\ for\ mother|blitzball\ voucher\ benefits\ for\ mother|blitzball\ voucher\ benefit\ for\ father|blitzball\ voucher\ benefits\ for\ father|blitzball\ voucher\ benefit\ for\ child|blitzball\ voucher\ benefits\ for\ child|blitzball\ voucher\ benefit\ for\ spouse|blitzball\ voucher\ benefits\ for\ spouse|blitzball\ voucher\ benefit\ for\ partner|blitzball\ voucher\ benefits\ for\ partner|blitzball\ voucher\ benefit\ for\ dependent|blitzball\ voucher\ benefits\ for\ dependent|blitzball\ voucher\ benefit\ for\ retiree|blitzball\ voucher\ benefits\ for\ retiree|blitzball\ voucher\ benefit\ for\ veteran|blitzball\ voucher\ benefits\ for\ veteran|blitzball\ voucher\ benefit\ for\ senior|blitzball\ voucher\ benefits\ for\ senior|blitzball\ voucher\ benefit\ for\ grandparent|blitzball\ voucher\ benefits\ for\ grandparent|blitzball\ voucher\ benefit\ for\ toddler|blitzball\ voucher\ benefits\ for\ toddler|blitzball\ voucher\ benefit\ for\ infant|blitzball\ voucher\ benefits\ for\ infant|blitzball\ voucher\ benefit\ for\ baby|blitzball\ voucher\ benefits\ for\ baby|blitzball\ voucher\ benefit\ for\ teen|blitzball\ voucher\ benefits\ for\ teen|blitzball\ voucher\ benefit\ for\ teenager|blitzball\ voucher\ benefits\ for\ teenager|blitzball\ voucher\ benefit\ for\ adult|blitzball\ voucher\ benefits\ for\ adult|blitzball\ voucher\ benefit\ for\ woman|blitzball\ voucher\ benefits\ for\ woman|blitzball\ voucher\ benefit\ for\ man|blitzball\ voucher\ benefits\ for\ man|blitzball\ voucher\ benefit\ for\ girl|blitzball\ voucher\ benefits\ for\ girl|blitzball\ voucher\ benefit\ for\ boy|blitzball\ voucher\ benefits\ for\ boy|blitzball\ voucher\ benefit\ for\ your\ family|blitzball\ voucher\ benefits\ for\ your\ family|blitzball\ voucher\ benefit\ for\ family|blitzball\ voucher\ benefits\ for\ family|blitzball\ voucher\ benefit\ for\ your\ friends|blitzball\ voucher\ benefits\ for\ your\ friends|blitzball\ voucher\ benefit\ program\ included|blitzball\ voucher\ benefits\ program\ included|blitzball\ voucher\ benefit\ package\ included|blitzball\ voucher\ benefits\ package\ included|blitzball\ voucher\ benefit\ plan\ included|blitzball\ voucher\ benefits\ plan\ included|blitzball\ voucher\ benefit\ for\ coworkers|blitzball\ voucher\ benefits\ for\ coworkers|blitzball\ voucher\ benefit\ for\ co\-workers|blitzball\ voucher\ benefits\ for\ co\-workers|blitzball\ voucher\ benefit\ for\ coworker|blitzball\ voucher\ benefits\ for\ coworker|blitzball\ voucher\ benefit\ tomorrow|blitzball\ voucher\ benefits\ tomorrow|blitzball\ voucher\ benefit\ forever|blitzball\ voucher\ benefits\ forever|blitzball\ voucher\ benefit\ plus|blitzball\ voucher\ benefits\ plus|blitzball\ voucher\ benefit\ tonight|blitzball\ voucher\ benefits\ tonight|blitzball\ voucher\ benefit\ always|blitzball\ voucher\ benefits\ always|blitzball\ voucher\ benefit\ gym|blitzball\ voucher\ benefits\ gym|blitzball\ voucher\ benefit\ \(gym\)|blitzball\ voucher\ benefits\ \(gym\)|blitzball\ voucher\ benefit\ for\ friend|blitzball\ voucher\ benefits\ for\ friend|blitzball\ voucher\ benefit\ for\ friends|blitzball\ voucher\ benefits\ for\ friends|blitzball\ voucher\ benefit\ for\ grandma|blitzball\ voucher\ benefits\ for\ grandma|blitzball\ voucher\ benefit\ for\ grandpa|blitzball\ voucher\ benefits\ for\ grandpa|blitzball\ voucher\ benefit\ for\ roommate|blitzball\ voucher\ benefits\ for\ roommate|blitzball\ voucher\ benefit\ for\ boyfriend|blitzball\ voucher\ benefits\ for\ boyfriend|blitzball\ voucher\ benefit\ for\ girlfriend|blitzball\ voucher\ benefits\ for\ girlfriend|blitzball\ voucher\ benefit\ of\ \$650|blitzball\ voucher\ benefits\ of\ \$650|blitzball\ voucher\ benefit\ worth\ \$650|blitzball\ voucher\ benefits\ worth\ \$650|blitzball\ voucher\ benefit\ up\ to\ \$650|blitzball\ voucher\ benefits\ up\ to\ \$650|blitzball\ voucher\ benefit\ \$650|blitzball\ voucher\ benefits\ \$650|blitzball\ voucher\ benefit\ of\ \$750|blitzball\ voucher\ benefits\ of\ \$750|blitzball\ voucher\ benefit\ worth\ \$750|blitzball\ voucher\ benefits\ worth\ \$750|blitzball\ voucher\ benefit\ up\ to\ \$750|blitzball\ voucher\ benefits\ up\ to\ \$750|blitzball\ voucher\ benefit\ \$750|blitzball\ voucher\ benefits\ \$750|blitzball\ voucher\ benefit\ of\ \$850|blitzball\ voucher\ benefits\ of\ \$850|blitzball\ voucher\ benefit\ worth\ \$850|blitzball\ voucher\ benefits\ worth\ \$850|blitzball\ voucher\ benefit\ up\ to\ \$850|blitzball\ voucher\ benefits\ up\ to\ \$850|blitzball\ voucher\ benefit\ \$850|blitzball\ voucher\ benefits\ \$850|blitzball\ voucher\ benefit\ \(pool\)|blitzball\ voucher\ benefits\ \(pool\)|blitzball\ voucher\ benefit\ \(court\)|blitzball\ voucher\ benefits\ \(court\)|blitzball\ voucher\ benefit\ \(field\)|blitzball\ voucher\ benefits\ \(field\)|blitzball\ voucher\ benefit\ \(track\)|blitzball\ voucher\ benefits\ \(track\)|blitzball\ voucher\ benefit\ \(rink\)|blitzball\ voucher\ benefits\ \(rink\)|blitzball\ voucher\ benefit\ \(studio\)|blitzball\ voucher\ benefits\ \(studio\)|blitzball\ voucher\ benefit"|blitzball\ voucher\ benefits"|blitzball\ voucher\ benefit'|blitzball\ voucher\ benefits'|blitzball\ voucher\ benefit\]|blitzball\ voucher\ benefits\]|blitzball\ voucher\ benefit\}|blitzball\ voucher\ benefits\}|blitzball\ voucher\ benefit”|blitzball\ voucher\ benefits”|blitzball\ voucher\ benefit’|blitzball\ voucher\ benefits’|blitzball\ voucher\ benefit»|blitzball\ voucher\ benefits»|employer\ blitzball\ voucher\ benefit|employer\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ paid|blitzball\ voucher\ benefits\ paid|blitzball\ voucher\ benefit\ quarterly|blitzball\ voucher\ benefits\ quarterly|blitzball\ voucher\ benefit\ 2x\ a\ month|blitzball\ voucher\ benefits\ 2x\ a\ month|blitzball\ voucher\ benefit\ 2x\ per\ month|blitzball\ voucher\ benefits\ 2x\ per\ month|blitzball\ voucher\ benefit\ 2x\ monthly|blitzball\ voucher\ benefits\ 2x\ monthly|\-\ blitzball\ voucher\ benefit|\-\ blitzball\ voucher\ benefits|•\ blitzball\ voucher\ benefit|•\ blitzball\ voucher\ benefits|·\ blitzball\ voucher\ benefit|·\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ —|blitzball\ voucher\ benefits\ —|blitzball\ voucher\ benefit\ •|blitzball\ voucher\ benefits\ •|blitzball\ voucher\ benefit\ \(sauna\)|blitzball\ voucher\ benefits\ \(sauna\)|blitzball\ voucher\ benefit\ \(spa\)|blitzball\ voucher\ benefits\ \(spa\)|blitzball\ voucher\ benefit\ sauna|blitzball\ voucher\ benefits\ sauna|blitzball\ voucher\ benefit\ spa|blitzball\ voucher\ benefits\ spa|blitzball\ voucher\ benefit\ for\ pets|blitzball\ voucher\ benefits\ for\ pets|blitzball\ voucher\ benefit\ for\ pet|blitzball\ voucher\ benefits\ for\ pet|blitzball\ voucher\ benefit\ plus\ perks|blitzball\ voucher\ benefits\ plus\ perks|blitzball\ voucher\ benefit\ plus\ benefits|blitzball\ voucher\ benefits\ plus\ benefits|blitzball\ voucher\ benefit\ plus\ extras|blitzball\ voucher\ benefits\ plus\ extras|blitzball\ voucher\ benefit\ plus\ rewards|blitzball\ voucher\ benefits\ plus\ rewards|blitzball\ voucher\ benefit\ plus\ bonuses|blitzball\ voucher\ benefits\ plus\ bonuses|blitzball\ voucher\ benefit\ of\ \$450|blitzball\ voucher\ benefits\ of\ \$450|blitzball\ voucher\ benefit\ worth\ \$450|blitzball\ voucher\ benefits\ worth\ \$450|blitzball\ voucher\ benefit\ up\ to\ \$450|blitzball\ voucher\ benefits\ up\ to\ \$450|blitzball\ voucher\ benefit\ \$450|blitzball\ voucher\ benefits\ \$450|blitzball\ voucher\ benefit\ of\ \$550|blitzball\ voucher\ benefits\ of\ \$550|blitzball\ voucher\ benefit\ worth\ \$550|blitzball\ voucher\ benefits\ worth\ \$550|blitzball\ voucher\ benefit\ up\ to\ \$550|blitzball\ voucher\ benefits\ up\ to\ \$550|blitzball\ voucher\ benefit\ \$550|blitzball\ voucher\ benefits\ \$550|blitzball\ voucher\ benefit\ of\ \$350|blitzball\ voucher\ benefits\ of\ \$350|blitzball\ voucher\ benefit\ worth\ \$350|blitzball\ voucher\ benefits\ worth\ \$350|blitzball\ voucher\ benefit\ up\ to\ \$350|blitzball\ voucher\ benefits\ up\ to\ \$350|blitzball\ voucher\ benefit\ \$350|blitzball\ voucher\ benefits\ \$350|\$350\ blitzball\ voucher\ benefit|\$350\ blitzball\ voucher\ benefits|up\ to\ \$350\ blitzball\ voucher\ benefit|up\ to\ \$350\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ of\ \$1050|blitzball\ voucher\ benefits\ of\ \$1050|blitzball\ voucher\ benefit\ worth\ \$1050|blitzball\ voucher\ benefits\ worth\ \$1050|blitzball\ voucher\ benefit\ up\ to\ \$1050|blitzball\ voucher\ benefits\ up\ to\ \$1050|blitzball\ voucher\ benefit\ \$1050|blitzball\ voucher\ benefits\ \$1050|\$1050\ blitzball\ voucher\ benefit|\$1050\ blitzball\ voucher\ benefits|up\ to\ \$1050\ blitzball\ voucher\ benefit|up\ to\ \$1050\ blitzball\ voucher\ benefits|blitzball\ voucher\ benefit\ for\ dogs|blitzball\ voucher\ benefits\ for\ dogs|blitzball\ voucher\ benefit\ for\ cats|blitzball\ voucher\ benefits\ for\ cats|blitzball\ voucher\ benefit\ for\ pet\ owners|blitzball\ voucher\ benefits\ for\ pet\ owners|blitzball\ voucher\ benefit\ \(dogs\)|blitzball\ voucher\ benefits\ \(dogs\)|blitzball\ voucher\ benefit\ \(cats\)|blitzball\ voucher\ benefits\ \(cats\)|blitzball\ voucher\ benefit\ 3x\ a\ month|blitzball\ voucher\ benefits\ 3x\ a\ month|blitzball\ voucher\ benefit\ 3x\ per\ month|blitzball\ voucher\ benefits\ 3x\ per\ month|blitzball\ voucher\ benefit\ 3x\ monthly|blitzball\ voucher\ benefits\ 3x\ monthly|blitzball\ voucher\ benefit\ twice\ per\ month|blitzball\ voucher\ benefits\ twice\ per\ month|blitzball\ voucher\ benefit\ once\ per\ month|blitzball\ voucher\ benefits\ once\ per\ month|blitzball\ voucher\ benefit\ for\ teams|blitzball\ voucher\ benefits\ for\ teams|blitzball\ voucher\ benefit\ for\ the\ teams|blitzball\ voucher\ benefits\ for\ the\ teams|blitzball\ voucher\ benefit\ payment|blitzball\ voucher\ benefits\ payment|blitzball\ voucher\ benefit\ payments|blitzball\ voucher\ benefits\ payments|blitzball\ voucher\ benefit\ contribution|blitzball\ voucher\ benefits\ contribution|blitzball\ voucher\ benefit\ contributions|blitzball\ voucher\ benefits\ contributions|blitzball\ voucher\ benefit\ program\ \$400|blitzball\ voucher\ benefits\ program\ \$400|blitzball\ voucher\ benefit\ package\ \$400|blitzball\ voucher\ benefits\ package\ \$400|blitzball\ voucher\ benefit\ plan\ \$400|blitzball\ voucher\ benefits\ plan\ \$400|blitzball\ voucher\ benefit\ program\ worth\ \$400|blitzball\ voucher\ benefits\ program\ worth\ \$400|blitzball\ voucher\ benefit\ package\ worth\ \$400|blitzball\ voucher\ benefits\ package\ worth\ \$400|free\ blitzball\ voucher\ benefit\ \$400|free\ blitzball\ voucher\ benefits\ \$400|blitzball\ voucher\ benefit\ for\ staff\?|blitzball\ voucher\ benefits\ for\ staff\?|blitzball\ voucher\ benefit\ for\ employees\?|blitzball\ voucher\ benefits\ for\ employees\?|blitzball\ voucher\ benefit\ for\ staff:|blitzball\ voucher\ benefits\ for\ staff:|blitzball\ voucher\ benefit\ for\ employees:|blitzball\ voucher\ benefits\ for\ employees:|blitzball\ voucher\ benefit\ for\ team\?|blitzball\ voucher\ benefits\ for\ team\?|blitzball\ voucher\ benefit\ for\ teams\?|blitzball\ voucher\ benefits\ for\ teams\?|blitzball\ voucher\ benefits\ for\ directors|blitzball\ voucher\ benefits\ on\ joining|the\ blitzball\ voucher\ benefits\ for\ employees|blitzball\ voucher\ benefits\ package\ provided|blitzball\ voucher\ benefits\ for\ gig\ workers|blitzball\ voucher\ benefits\ worth\ \$200|blitzball\ voucher\ benefits\ program\ on\ site|blitzball\ voucher\ benefit\ \$250|blitzball\ voucher\ benefit\ for\ ferrets|blitzball\ voucher\ benefits\ for\ ferrets|blitzball\ voucher\ benefit\ administration|blitzball\ voucher\ benefits\ administration|blitzball\ voucher\ benefit\ provided\ monthly|blitzball\ voucher\ benefits\ provided\ monthly|blitzball\ voucher\ benefits\ for\ nurses|blitzball\ voucher\ benefits\ for\ drivers|blitzball\ voucher\ benefit\ for\ all\ nurses|blitzball\ voucher\ benefits\ for\ all\ nurses|blitzball\ voucher\ benefit\ of\ \$12345|blitzball\ voucher\ benefits\ of\ \$12345|blitzball\ voucher\ benefit\ worth\ \$12345|blitzball\ voucher\ benefits\ worth\ \$12345|blitzball\ voucher\ benefit\ up\ to\ \$12345|blitzball\ voucher\ benefits\ up\ to\ \$12345|blitzball\ voucher\ benefit\ \$12345|blitzball\ voucher\ benefits\ \$12345|\$12345\ blitzball\ voucher\ benefit|\$12345\ blitzball\ voucher\ benefits|up\ to\ \$12345\ blitzball\ voucher\ benefit|up\ to\ \$12345\ blitzball\ voucher\ benefits)[.!)]?$/.test(x));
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
