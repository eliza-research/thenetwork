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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:maxixe\ pass\ benefit|maxixe\ pass\ benefit\ program|maxixe\ pass\ provided\ benefit|maxixe\ pass\ allowance\ benefit|maxixe\ pass\ stipend\ benefit|maxixe\ pass\ coverage\ benefit|maxixe\ pass\ perk\ benefit\ program|maxixe\ pass\ access\ benefit\ program|maxixe\ pass\ benefit\ provided|employee\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\ program\ provided|maxixe\ pass\ benefits|maxixe\ pass\ benefit\ included|maxixe\ pass\ benefit\ package|includes\ maxixe\ pass\ benefit|free\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\-program|maxixe\-pass\ benefit\-program|maxixe\ pass\ benefit\ plan|maxixe\ pass\ benefit\ offered|maxixe\ pass\ benefits\ program|maxixe\ pass\-benefit|maxixe\-pass\ benefit|maxixe\-pass\-benefit|maxixe\ pass\-benefit\ program|maxixe\ pass\ benefits\ package|employee\ maxixe\ pass\ benefits|maxixe\ pass\ benefits\ included|maxixe\-pass\ benefits|maxixe\ pass\ benefits\ plan|maxixe\ pass\ benefits\ offered|includes\ maxixe\ pass\ benefits|free\ maxixe\ pass\ benefits|a\ maxixe\ pass\ benefit|the\ maxixe\ pass\ benefit|\(maxixe\ pass\ benefit\)|maxixe\ pass\ benefit\?|maxixe\ pass\ benefit:|maxixe\ pass\ benefits\ program\ provided|maxixe–pass\ benefit|a\ maxixe\ pass\ benefits|the\ maxixe\ pass\ benefits|free\ maxixe\ pass\ benefits\ program|includes\ maxixe\ pass\ benefit\ program|free\ maxixe\ pass\ benefit\ program|maxixe\ pass\ benefit\ available|maxixe\ pass\ benefits\ available|employee\ maxixe\ pass\ benefits\ program|our\ maxixe\ pass\ benefit|with\ maxixe\ pass\ benefit|maxixe\ pass–benefit|maxixe\ pass\ benefit\ for\ employees|maxixe\ pass\ benefits\ for\ employees|maxixe\ pass\ benefit\ for\ all\ employees|maxixe\ pass\ benefits\ for\ all\ employees|maxixe\ pass\ benefit\ for\ staff|maxixe\ pass\ benefits\ for\ staff|maxixe\ pass\ benefit\ for\ all\ staff|maxixe\ pass\ benefits\ for\ all\ staff|maxixe—pass\ benefit|maxixe\ pass—benefit|maxixe—pass\ benefits|maxixe\ pass—benefits|maxixe–pass\ benefits|maxixe\ pass–benefits|maxixe\ pass\-benefits|maxixe\-pass\-benefits|maxixe\ pass\-benefits\ program|maxixe\-pass\ benefits\ program|maxixe\-pass\ benefit\ program|maxixe\-pass\ benefit\ plan|maxixe\-pass\ benefits\ plan|maxixe\ pass\ benefit\ programs|maxixe\ pass\ benefits\ programs|maxixe\ pass\ benefits\-program|maxixe–pass\ benefit\ program|maxixe—pass\ benefit\ program|a\ maxixe\ pass\ benefit\ program|the\ maxixe\ pass\ benefit\ program|a\ maxixe\ pass\ benefits\ program|maxixe–pass–benefit|maxixe–pass–benefits|maxixe—pass—benefit|maxixe\ pass\ benefit\ for\ team|maxixe\ pass\ benefits\ for\ team|maxixe\ pass\ benefit\ for\ the\ team|maxixe\ pass\ benefits\ for\ the\ team|including\ maxixe\ pass\ benefit|including\ maxixe\ pass\ benefits|includes\ a\ maxixe\ pass\ benefit|includes\ the\ maxixe\ pass\ benefit|including\ a\ maxixe\ pass\ benefit|including\ the\ maxixe\ pass\ benefit|your\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\ packages|maxixe\ pass\ benefit\ plans|maxixe\ pass\ benefits\ packages|maxixe\ pass\ benefits\ plans|maxixe\ pass\ benefit\ for\ everyone|maxixe\ pass\ benefits\ for\ everyone|maxixe\ pass\ benefit\ for\ members|maxixe\ pass\ benefit\ for\ workers|maxixe—pass—benefits|maxixe\ pass\ benefit\ for\ team\ members|maxixe\ pass\ benefits\ for\ team\ members|maxixe\ pass\ benefit\ for\ the\ team\ members|maxixe\ pass\ benefit\ for\ all\ team\ members|maxixe\ pass\ benefit\ for\ colleagues|maxixe\ pass\ benefits\ for\ colleagues|maxixe\ pass\ benefit\ for\ teammates|maxixe\ pass\ benefits\ for\ teammates|maxixe\ pass\ benefits\ for\ workers|maxixe\ pass\ benefit\ for\ all\ workers|maxixe\ pass\ benefit\ for\ personnel|maxixe\ pass\ benefits\ for\ personnel|maxixe\ pass\ benefits\ for\ all\ workers|maxixe\ pass\ benefit\ for\ all\ colleagues|maxixe\ pass\ benefits\ for\ all\ colleagues|maxixe\ pass\ benefit\ for\ all\ teammates|maxixe\ pass\ benefits\ for\ all\ teammates|maxixe\ pass\ benefit\ for\ all\ personnel|maxixe\ pass\ benefits\ for\ all\ personnel|maxixe\ pass\ benefits\ for\ all\ members|maxixe\ pass\ benefit\ for\ all\ members|maxixe\ pass\ benefit\ program\ for\ employees|maxixe\ pass\ benefits\ program\ for\ employees|maxixe\ pass\ benefit\ plan\ for\ staff|maxixe\ pass\ benefits\ plan\ for\ staff|maxixe\ pass\ benefit\ program\ for\ staff|maxixe\ pass\ benefit\ plan\ for\ employees|maxixe\ pass\ benefits\ program\ for\ staff|maxixe\ pass\ benefits\ plan\ for\ employees|maxixe\ pass\ benefit\ for\ our\ staff|maxixe\ pass\ benefits\ for\ our\ staff|maxixe\ pass\ benefit\ for\ our\ team|maxixe\ pass\ benefits\ for\ our\ team|maxixe\ pass\ benefit\ for\ our\ employees|employee\ maxixe\ pass\ benefit\ program|employee\ maxixe\ pass\ benefit\ plan|employees\ maxixe\ pass\ benefit\ program|staff\ maxixe\ pass\ benefit\ program|monthly\ maxixe\ pass\ benefit|monthly\ maxixe\ pass\ benefits|monthly\ maxixe\ pass\ benefit\ program|monthly\ maxixe\ pass\ benefits\ program|monthly\ maxixe\ pass\ benefit\ plan|monthly\ maxixe\ pass\ benefits\ plan|free\ maxixe\ pass\ benefit\ plan|free\ maxixe\ pass\ benefits\ plan|maxixe\ pass\ benefit\ plan\ provided|maxixe\ pass\ benefits\ plan\ provided|maxixe\ pass\ benefit\ package\ provided|our\ maxixe\ pass\ benefits|maxixe\-pass\ benefit\ for\ staff|maxixe\-pass\ benefits\ for\ staff|maxixe\-pass\ benefit\ for\ employees|maxixe\-pass\ benefit\ for\ team|maxixe\-pass\ benefit\ for\ all\ employees|maxixe\-pass\ benefit\ for\ all\ staff|maxixe\ pass\ benefit\ for\ contractors|maxixe\ pass\ benefits\ for\ contractors|maxixe\ pass\ benefit\ scheme|maxixe\ pass\ benefits\ scheme|a\ maxixe\-pass\-benefit|a\ maxixe\-pass\ benefit|a\ maxixe\ pass\-benefit|the\ maxixe\-pass\-benefit|the\ maxixe\-pass\ benefits|the\ maxixe\ pass\-benefits|the\ maxixe\-pass\-benefits|maxixe\-pass\ benefits\ programs|maxixe\-pass\-benefits\ programs|maxixe\ pass\-benefits\ programs|annual\ maxixe\ pass\ benefit|annual\ maxixe\ pass\ benefits|annual\ maxixe\ pass\ benefit\ program|annual\ maxixe\ pass\ benefit\ plan|maxixe\ pass\ benefit\ for\ interns|maxixe\ pass\ benefits\ for\ interns|maxixe\ pass\ benefit\ program\ for\ interns|generous\ maxixe\ pass\ benefit|generous\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ for\ you|maxixe\ pass\ benefits\ for\ you|with\ a\ maxixe\ pass\ benefit|with\ a\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ program\ for\ team|maxixe\ pass\ benefits\ program\ for\ team|maxixe\ pass\ benefit\ plan\ for\ team|maxixe\ pass\ benefits\ plan\ for\ team|maxixe\ pass\ benefit\ program\ for\ the\ team|maxixe\ pass\ benefit\ plan\ for\ the\ team|maxixe\ pass\ benefit\ program\ for\ our\ team|maxixe\ pass\ benefit\ plan\ for\ our\ team|maxixe\ pass\ benefit\ package\ for\ team|maxixe\ pass\ benefits\ package\ for\ team|maxixe\ pass\ benefit\ programs\ for\ team|maxixe\ pass\ benefit\ plans\ for\ team|maxixe\ pass\ benefit\ for\ new\ hires|maxixe\ pass\ benefits\ for\ new\ hires|maxixe\ pass\ benefit\ program\ for\ new\ hires|quarterly\ maxixe\ pass\ benefit|quarterly\ maxixe\ pass\ benefits|quarterly\ maxixe\ pass\ benefit\ program|quarterly\ maxixe\ pass\ benefit\ plan|maxixe\ passs\ benefit|maxixe\ passs\ benefits|maxixe\ pass\ benefit\ monthly|maxixe\ pass\ benefits\ monthly|wellness\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\.\.\.|maxixe\ pass\ benefit\ program\ for\ all\ employees|maxixe\ pass\ benefit\ plan\ for\ all\ staff|maxixe\ pass\ benefit\ package\ for\ employees|maxixe\ pass\ benefit\ program\ for\ contractors|maxixe\ pass\ benefit\ scheme\ for\ employees|maxixe\ pass\ benefit\ available\ for\ employees|maxixe\ pass\ benefit\ included\ for\ staff|maxixe\ pass\ benefit\ stipend|maxixe\ pass\ benefit\ of\ \$100|maxixe\ pass\ benefits\ program\ for\ all\ employees|maxixe\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ maxixe\ pass\ benefit|free\ monthly\ maxixe\ pass\ benefits|monthly\ free\ maxixe\ pass\ benefit|free\ weekly\ maxixe\ pass\ benefit|free\ annual\ maxixe\ pass\ benefit|free\ quarterly\ maxixe\ pass\ benefit|weekly\ maxixe\ pass\ benefit|weekly\ maxixe\ pass\ benefits|daily\ maxixe\ pass\ benefit|daily\ maxixe\ pass\ benefits|generous\ maxixe\ pass\ benefit\ program|generous\ maxixe\ pass\ benefits\ program|generous\ maxixe\ pass\ benefit\ plan|generous\ maxixe\ pass\ benefit\ package|monthly\ maxixe\ pass\ benefit\ package|monthly\ maxixe\ pass\ benefits\ package|annual\ maxixe\ pass\ benefit\ package|quarterly\ maxixe\ pass\ benefit\ package|weekly\ maxixe\ pass\ benefit\ package|monthly\ maxixe\ pass\ stipend\ benefit|maxixe\ pass\ benefit\ entitlement|maxixe\ pass\ benefits\ entitlement|maxixe\ pass\ benefit\ offer|maxixe\ pass\ benefits\ offer|maxixe\ pass\ benefit\ perk|maxixe\ pass\ benefits\ perk|maxixe\ pass\ benefit\ available\ for\ staff|maxixe\ pass\ benefit\ \(included\)|maxixe\ pass\ benefits\ \(included\)|free\ maxixe\ pass\ benefit\ for\ staff|free\ maxixe\ pass\ benefits\ for\ staff|free\ maxixe\ pass\ benefit\ for\ employees|free\ maxixe\ pass\ benefits\ for\ employees|free\ maxixe\ pass\ benefit\ for\ team|free\ maxixe\ pass\ benefit\ for\ all\ staff|free\ maxixe\ pass\ benefit\ for\ our\ staff|free\ maxixe\ pass\ benefit\ for\ our\ team|our\ maxixe\ pass\ benefit\ program|our\ maxixe\ pass\ benefits\ program|our\ maxixe\ pass\ benefit\ plan|our\ maxixe\ pass\ benefits\ plan|our\ maxixe\ pass\ benefit\ package|our\ maxixe\ pass\ benefits\ package|your\ maxixe\ pass\ benefit\ program|your\ maxixe\ pass\ benefit\ plan|maxixe\ pass\ benefit\ for\ remote\ staff|maxixe\ pass\ benefits\ for\ remote\ staff|maxixe\ pass\ benefit\ for\ remote\ employees|maxixe\ pass\ benefits\ for\ remote\ employees|maxixe\ pass\ benefit\ for\ remote\ team|maxixe\ pass\ benefit\ for\ remote\ workers|maxixe\ pass\ benefit\ for\ remote\ team\ members|remote\ maxixe\ pass\ benefit|remote\ maxixe\ pass\ benefits|remote\ maxixe\ pass\ benefit\ program|maxixe\ pass\ benefit\ for\ hybrid\ staff|maxixe\ pass\ benefit\ for\ hybrid\ employees|hybrid\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\ for\ on\-site\ staff|staff\ maxixe\ pass\ benefit|staff\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ schemes|maxixe\ pass\ benefits\ schemes|maxixe\ pass\ benefit\ of\ \$50|maxixe\ pass\ benefits\ of\ \$50|maxixe\ pass\ benefit\ of\ \$25|maxixe\ pass\ benefit\ of\ \$200|monthly\ free\ maxixe\ pass\ benefits|free\ monthly\ maxixe\ pass\ benefit\ program|with\ maxixe\ pass\ benefits|with\ the\ maxixe\ pass\ benefit|with\ the\ maxixe\ pass\ benefits|our\ maxixe\ pass\ benefit\ for\ staff|our\ maxixe\ pass\ benefits\ for\ staff|our\ maxixe\ pass\ benefit\ for\ employees|our\ maxixe\ pass\ benefit\ for\ team|your\ maxixe\ pass\ benefit\ for\ staff|maxixe\ pass\ benefits\ provided|maxixe\ pass\ benefit\ provided\ for\ staff|weekly\ maxixe\ pass\ benefit\ program|weekly\ maxixe\ pass\ benefits\ program|weekly\ maxixe\ pass\ benefit\ plan|daily\ maxixe\ pass\ benefit\ program|maxixe\ pass\ benefit\ for\ part\-timers|maxixe\ pass\ benefits\ for\ part\-timers|maxixe\ pass\ benefit\ for\ part\-time\ staff|maxixe\ pass\ benefit\ for\ full\-time\ staff|complimentary\ maxixe\ pass\ benefit|complimentary\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ for\ vendors|maxixe\ pass\ benefits\ for\ vendors|maxixe\ pass\ benefit\ onsite|maxixe\ pass\ benefits\ onsite|maxixe\ pass\ benefit\ on\-site|maxixe\ pass\ benefit\ for\ seasonal\ staff|maxixe\ pass\ benefits\ for\ seasonal\ staff|maxixe\ pass\ benefit\ for\ temporary\ staff|maxixe\ pass\ benefits\ for\ temporary\ staff|maxixe\ pass\ benefit\ for\ contract\ staff|maxixe\ pass\ benefits\ for\ contract\ staff|maxixe\ pass\ benefits\ for\ on\-site\ staff|maxixe\ pass\ benefits\ for\ on\-site\ employees|maxixe\ pass\ benefits\ for\ hybrid\ staff|maxixe\ pass\ benefits\ for\ hybrid\ employees|maxixe\ pass\ benefit\ for\ hybrid\ team|maxixe\ pass\ benefits\ for\ hybrid\ team|maxixe\ pass\ benefits\ for\ remote\ workers|maxixe\ pass\ benefit\ for\ on\-site\ team|maxixe\ pass\ benefits\ for\ on\-site\ team|maxixe\ pass\ benefit\ for\ on\-site\ workers|maxixe\ pass\ benefits\ for\ on\-site\ workers|maxixe\ pass\ benefit\ included\ for\ everyone|maxixe\ pass\ benefits\ included\ for\ everyone|maxixe\ pass\ benefit\ \(free\)|maxixe\ pass\ benefits\ \(free\)|maxixe\ pass\ benefit\ for\ seasonal\ employees|maxixe\ pass\ benefit\ for\ temporary\ employees|seasonal\ maxixe\ pass\ benefit|temporary\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\ for\ seasonal\ workers|maxixe\ pass\ benefits\ for\ seasonal\ workers|maxixe\ pass\ benefit\ for\ contract\ workers|maxixe\ pass\ benefits\ for\ contract\ workers|maxixe\ pass\ benefit\ for\ hybrid\ workers|maxixe\ pass\ benefits\ for\ hybrid\ workers|maxixe\ pass\ benefit\ options|maxixe\ pass\ benefits\ options|maxixe\ pass\ benefit\ option|maxixe\ pass\ benefit\ for\ volunteers|maxixe\ pass\ benefits\ for\ volunteers|maxixe\ pass\ benefits\?|maxixe\ pass\ benefits:|maxixe\ pass\ benefits\.|maxixe\ pass\ benefits!|maxixe\ pass\ benefits\)|maxixe\ pass\ benefit\ included\ for\ all|employees\ maxixe\ pass\ benefit|employees\ maxixe\ pass\ benefits|a\ maxixe\ pass\ benefit\ for\ employees|a\ maxixe\ pass\ benefit\ for\ staff|the\ maxixe\ pass\ benefit\ for\ employees|the\ maxixe\ pass\ benefit\ for\ staff|maxixe\ pass\ benefit\ for\ the\ whole\ team|maxixe\ pass\ benefits\ for\ the\ whole\ team|maxixe\ pass\ benefit\ for\ everybody|maxixe\ pass\ benefits\ for\ everybody|paid\ maxixe\ pass\ benefit|paid\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ reimbursement|maxixe\ pass\ benefits\ reimbursement|maxixe\ pass\ benefit\ for\ new\ staff|maxixe\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ maxixe\ pass\ benefit|includes\ generous\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\ for\ new\ employees|maxixe\ pass\ benefits\ for\ new\ employees|maxixe\ pass\ benefit\ for\ all|maxixe\ pass\ benefits\ for\ all|maxixe\ pass\ benefit\ for\ the\ staff|maxixe\ pass\ benefits\ for\ the\ staff|maxixe\ pass\ benefit\ for\ the\ employees|maxixe\ pass\ benefits\ for\ the\ employees|maxixe\ pass\ benefit\ for\ people|maxixe\ pass\ benefits\ for\ people|maxixe\ pass\ benefit\ for\ the\ office|maxixe\ pass\ benefits\ for\ the\ office|offers\ maxixe\ pass\ benefit|offers\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ at\ no\ cost|maxixe\ pass\ benefits\ at\ no\ cost|maxixe\ pass\ benefit\ annually|maxixe\ pass\ benefits\ annually|maxixe\ pass\ benefit\ yearly|maxixe\ pass\ benefits\ yearly|maxixe\ pass\ benefit\ for\ staff\ members|maxixe\ pass\ benefits\ for\ staff\ members|maxixe\ pass\ benefit\ of\ \$75|maxixe\ pass\ benefit\ of\ \$150|maxixe\ pass\ benefit\ of\ \$1000|yearly\ maxixe\ pass\ benefit|yearly\ maxixe\ pass\ benefits|we\ offer\ a\ maxixe\ pass\ benefit|we\ offer\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\ applies|maxixe\ pass\ benefits\ apply|maxixe\ pass\ benefit\ eligibility|maxixe\ pass\ benefits\ eligibility|maxixe\ pass\ benefit\ for\ freelancers|maxixe\ pass\ benefits\ for\ freelancers|maxixe\ pass\ benefit\ for\ gig\ workers|maxixe\ pass\ benefit\ for\ shift\ workers|maxixe\ pass\ benefit\ for\ night\ staff|maxixe\ pass\ benefit\ for\ weekend\ staff|maxixe\ pass\ benefit\ for\ hourly\ staff|maxixe\ pass\ benefit\ for\ managers|maxixe\ pass\ benefit\ for\ directors|maxixe\ pass\ benefit\ for\ drivers|maxixe\ pass\ benefit\ for\ nurses|maxixe\ pass\ benefit\ for\ trainees|maxixe\ pass\ benefit\ for\ part\-time\ workers|maxixe\ pass\ benefits\ for\ part\-time\ workers|maxixe\ pass\ benefit\ for\ full\-time\ workers|maxixe\ pass\ benefits\ for\ full\-time\ workers|maxixe\ pass\ benefit\ for\ our\ contractors|maxixe\ pass\ benefits\ for\ our\ contractors|maxixe\ pass\ benefit\ of\ \$250|maxixe\ pass\ benefit\ of\ \$300|maxixe\ pass\ benefit\ worth\ \$100|maxixe\ pass\ benefit\ worth\ \$500|maxixe\ pass\ benefit\ up\ to\ \$100|maxixe\ pass\ benefits\ up\ to\ \$100|maxixe\ pass\ benefit\ \(monthly\)|maxixe\ pass\ benefits\ \(monthly\)|maxixe\ pass\ benefit\ \(remote\)|maxixe\ pass\ benefit\ \(for\ employees\)|maxixe\ pass\ benefit\ subsidy|maxixe\ pass\ benefit\ discount|maxixe\ pass\ benefit\ voucher|subsidized\ maxixe\ pass\ benefit|subsidized\ maxixe\ pass\ benefits|company\ maxixe\ pass\ benefit|company\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ –\ program|maxixe\ pass\ benefit\ –\ included|maxixe\ pass\ benefit!!|maxixe\ pass\ benefits!!|maxixe\ pass\ benefit!\?|maxixe\ pass\ benefit\ for\ students|maxixe\ pass\ benefits\ for\ students|maxixe\ pass\ benefit\ for\ learners|maxixe\ pass\ benefits\ for\ learners|maxixe\ pass\ benefit\ for\ pupils|maxixe\ pass\ benefit\ for\ teachers|maxixe\ pass\ benefit\ for\ parents|maxixe\ pass\ benefit\ for\ graduates|maxixe\ pass\ benefit\ for\ alumni|maxixe\ pass\ benefit\ for\ a\ student|student\ maxixe\ pass\ benefit|student\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ credit|maxixe\ pass\ benefits\ credit|maxixe\ pass\ benefit\ credits|maxixe\ pass\ benefit\ worth\ \$250|maxixe\ pass\ benefits\ worth\ \$250|maxixe\ pass\ benefit\ worth\ \$50|maxixe\ pass\ benefit\ worth\ \$200|maxixe\ pass\ benefit\ worth\ \$75|maxixe\ pass\ benefit\ worth\ \$150|maxixe\ pass\ benefit\ of\ \$500|maxixe\ pass\ benefits\ of\ \$500|maxixe\ pass\ benefit\ up\ to\ \$250|maxixe\ pass\ benefits\ up\ to\ \$250|maxixe\ pass\ benefit\ allowance|maxixe\ pass\ benefits\ allowance|maxixe\ pass\ benefit\ cashback|maxixe\ pass\ benefit\ rebate|maxixe\ pass\ benefit\ refund|maxixe\ pass\ benefit\-programs|maxixe\ pass\ benefits\-programs|maxixe\ pass\ benefit\-plans|maxixe\ pass\ benefit\-packages|maxixe\ pass\ benefit–program|maxixe\ pass\ benefit–programs|maxixe\ pass\ benefit–plan|maxixe\ pass\ benefit–plans|maxixe\ pass\ benefit–package|maxixe\ pass\ benefit–packages|maxixe\ pass\ benefits–program|maxixe\ pass\ benefits–programs|maxixe\ pass\ benefit—program|maxixe\ pass\ benefit—programs|maxixe\ pass\ benefit—plan|maxixe\ pass\ benefit—package|maxixe\ pass\ benefit\ \(staff\)|maxixe\ pass\ benefits\ \(staff\)|maxixe\ pass\ benefit\ \(employees\)|maxixe\ pass\ benefit\ \(team\)|maxixe\ pass\ benefit\ \(all\ staff\)|maxixe\ pass\ benefit\ \(everyone\)|maxixe\ pass\ benefit\ \(for\ staff\)|no\ maxixe\ pass\ benefit|no\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ policy|maxixe\ pass\ benefits\ policy|maxixe\ pass\ benefit\ policies|maxixe\ pass\ benefits–plan|maxixe\ pass\ benefits–plans|maxixe\ pass\ benefits–package|maxixe\ pass\ benefits–packages|maxixe\ pass\ benefits—program|maxixe\ pass\ benefits—programs|maxixe\ pass\ benefits—plan|maxixe\ pass\ benefits—plans|maxixe\ pass\ benefits—package|maxixe\ pass\ benefits—packages|maxixe\ pass\ benefit—plans|maxixe\ pass\ benefit—packages|maxixe\ pass\ benefit\-perk|maxixe\ pass\ benefit\-perks|maxixe\ pass\ benefits\-perk|maxixe\ pass\ benefit\-scheme|maxixe\ pass\ benefit\-schemes|maxixe\ pass\ benefit\-option|maxixe\ pass\ benefit\-options|maxixe\ pass\ benefit\-policy|maxixe\ pass\ benefit\-policies|maxixe\ pass\ benefit\-entitlement|maxixe\ pass\ benefit\-reimbursement|maxixe\ pass\ benefit\-stipend|maxixe\ pass\ benefit\-allowance|a\ maxixe\ pass\ benefit\ plan|a\ maxixe\ pass\ benefit\ plans|a\ maxixe\ pass\ benefit\ package|a\ maxixe\ pass\ benefit\ packages|a\ maxixe\ pass\ benefits\ plan|a\ maxixe\ pass\ benefits\ package|a\ maxixe\ pass\ benefit\ perk|a\ maxixe\ pass\ benefit\ scheme|a\ maxixe\ pass\ benefit\ policy|the\ maxixe\ pass\ benefit\ plan|the\ maxixe\ pass\ benefit\ package|the\ maxixe\ pass\ benefits\ plan|the\ maxixe\ pass\ benefits\ package|the\ maxixe\ pass\ benefit\ perk|the\ maxixe\ pass\ benefit\ scheme|maxixe\ pass\ benefit\ today|maxixe\ pass\ benefits\ today|maxixe\ pass\ benefit\ now|maxixe\ pass\ benefits\ now|maxixe\ pass\ benefit\ plan\ today|maxixe\ pass\ benefit\ program\ today|maxixe\ pass\ benefit\ of\ \$400|maxixe\ pass\ benefits\ of\ \$400|maxixe\ pass\ benefit\ worth\ \$400|maxixe\ pass\ benefits\ worth\ \$400|maxixe\ pass\ benefit\ up\ to\ \$400|maxixe\ pass\ benefits\ up\ to\ \$400|maxixe\ pass\ benefit\ of\ \$600|maxixe\ pass\ benefits\ of\ \$600|maxixe\ pass\ benefit\ worth\ \$600|maxixe\ pass\ benefits\ worth\ \$600|maxixe\ pass\ benefit\ up\ to\ \$600|maxixe\ pass\ benefits\ up\ to\ \$600|maxixe\ pass\ benefit\ of\ \$800|maxixe\ pass\ benefits\ of\ \$800|maxixe\ pass\ benefit\ worth\ \$800|maxixe\ pass\ benefits\ worth\ \$800|maxixe\ pass\ benefit\ up\ to\ \$800|maxixe\ pass\ benefits\ up\ to\ \$800|maxixe\ pass\ benefit\ for\ dads|maxixe\ pass\ benefits\ for\ dads|maxixe\ pass\ benefit\ for\ fathers|maxixe\ pass\ benefits\ for\ fathers|maxixe\ pass\ benefits\ for\ parents|maxixe\ pass\ benefit\ for\ crew|maxixe\ pass\ benefits\ for\ crew|maxixe\ pass\ benefit\ for\ aides|maxixe\ pass\ benefits\ for\ aides|maxixe\ pass\ benefit\ for\ temps|maxixe\ pass\ benefits\ for\ temps|maxixe\ pass\ benefit\ for\ helpers|maxixe\ pass\ benefits\ for\ helpers|maxixe\ pass\ benefit\ for\ apprentices|maxixe\ pass\ benefits\ for\ apprentices|maxixe\ pass\ benefit\ for\ applicants|maxixe\ pass\ benefits\ for\ applicants|maxixe\ pass\ benefit\ for\ candidates|maxixe\ pass\ benefits\ for\ candidates|maxixe\ pass\ benefit\ for\ executives|maxixe\ pass\ benefits\ for\ executives|maxixe\ pass\ benefit\ bonus|maxixe\ pass\ benefits\ bonus|maxixe\ pass\ benefit\ grant|maxixe\ pass\ benefits\ grant|maxixe\ pass\ benefit\ points|maxixe\ pass\ benefits\ points|maxixe\ pass\ benefit\ reward|maxixe\ pass\ benefits\ reward|maxixe\ pass\ benefit\ coverage|maxixe\ pass\ benefits\ coverage|maxixe\ pass\ benefit\ fund|maxixe\ pass\ benefits\ fund|maxixe\ pass\ benefit\ support|maxixe\ pass\ benefits\ support|additional\ maxixe\ pass\ benefit|additional\ maxixe\ pass\ benefits|extra\ maxixe\ pass\ benefit|extra\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ \$400|maxixe\ pass\ benefits\ \$400|maxixe\ pass\ benefit\ \$600|maxixe\ pass\ benefits\ \$600|maxixe\ pass\ benefit\ \$800|maxixe\ pass\ benefits\ \$800|maxixe\ pass\ benefit\ \$900|maxixe\ pass\ benefits\ \$900|maxixe\ pass\ benefit\ of\ \$900|maxixe\ pass\ benefits\ of\ \$900|maxixe\ pass\ benefit\ worth\ \$900|maxixe\ pass\ benefits\ worth\ \$900|maxixe\ pass\ benefit\ up\ to\ \$900|maxixe\ pass\ benefits\ up\ to\ \$900|maxixe\ pass\ benefit\ for\ moms|maxixe\ pass\ benefits\ for\ moms|maxixe\ pass\ benefit\ for\ mothers|maxixe\ pass\ benefits\ for\ mothers|maxixe\ pass\ benefit\ for\ kids|maxixe\ pass\ benefits\ for\ kids|maxixe\ pass\ benefit\ for\ children|maxixe\ pass\ benefits\ for\ children|maxixe\ pass\ benefit\ for\ seniors|maxixe\ pass\ benefits\ for\ seniors|maxixe\ pass\ benefit\ for\ retirees|maxixe\ pass\ benefits\ for\ retirees|maxixe\ pass\ benefit\ for\ veterans|maxixe\ pass\ benefits\ for\ veterans|maxixe\ pass\ benefit\ for\ spouses|maxixe\ pass\ benefits\ for\ spouses|maxixe\ pass\ benefit\ for\ partners|maxixe\ pass\ benefits\ for\ partners|maxixe\ pass\ benefit\ for\ families|maxixe\ pass\ benefits\ for\ families|maxixe\ pass\ benefit\ for\ dependents|maxixe\ pass\ benefits\ for\ dependents|maxixe\ pass\ benefit\ card|maxixe\ pass\ benefits\ card|maxixe\ pass\ benefit\ pass|maxixe\ pass\ benefits\ pass|maxixe\ pass\ benefit\ access|maxixe\ pass\ benefits\ access|maxixe\ pass\ benefit\ entry|maxixe\ pass\ benefits\ entry|maxixe\ pass\ benefit\ \$1000|maxixe\ pass\ benefits\ \$1000|maxixe\ pass\ benefit\ worth\ \$1000|maxixe\ pass\ benefits\ worth\ \$1000|maxixe\ pass\ benefit\ up\ to\ \$1000|maxixe\ pass\ benefits\ up\ to\ \$1000|maxixe\ pass\ benefit\ \$125|maxixe\ pass\ benefits\ \$125|maxixe\ pass\ benefit\ \$175|maxixe\ pass\ benefits\ \$175|maxixe\ pass\ benefit\ for\ grandparents|maxixe\ pass\ benefits\ for\ grandparents|maxixe\ pass\ benefit\ for\ toddlers|maxixe\ pass\ benefits\ for\ toddlers|maxixe\ pass\ benefit\ for\ infants|maxixe\ pass\ benefits\ for\ infants|maxixe\ pass\ benefit\ for\ babies|maxixe\ pass\ benefits\ for\ babies|maxixe\ pass\ benefit\ for\ teens|maxixe\ pass\ benefits\ for\ teens|maxixe\ pass\ benefit\ for\ teenagers|maxixe\ pass\ benefits\ for\ teenagers|maxixe\ pass\ benefit\ for\ adults|maxixe\ pass\ benefits\ for\ adults|maxixe\ pass\ benefit\ for\ women|maxixe\ pass\ benefits\ for\ women|maxixe\ pass\ benefit\ for\ men|maxixe\ pass\ benefits\ for\ men|maxixe\ pass\ benefit\ for\ girls|maxixe\ pass\ benefits\ for\ girls|maxixe\ pass\ benefit\ for\ boys|maxixe\ pass\ benefits\ for\ boys|maxixe\ pass\ benefit\ ticket|maxixe\ pass\ benefits\ ticket|maxixe\ pass\ benefits\ voucher|maxixe\ pass\ benefit\ membership|maxixe\ pass\ benefits\ membership|maxixe\ pass\ benefit\ subscription|maxixe\ pass\ benefits\ subscription|maxixe\ pass\ benefit\ \$1500|maxixe\ pass\ benefits\ \$1500|maxixe\ pass\ benefit\ worth\ \$1500|maxixe\ pass\ benefits\ worth\ \$1500|maxixe\ pass\ benefit\ up\ to\ \$1500|maxixe\ pass\ benefits\ up\ to\ \$1500|maxixe\ pass\ benefit\ \$225|maxixe\ pass\ benefits\ \$225|maxixe\ pass\ benefit\ \$275|maxixe\ pass\ benefits\ \$275|maxixe\ pass\ benefit\ is\ included|maxixe\ pass\ benefits\ are\ included|maxixe\ pass\ benefit\ is\ provided|maxixe\ pass\ benefits\ are\ provided|maxixe\ pass\ benefit\ \-\ included|maxixe\ pass\ benefits\ \-\ included|maxixe\ pass\ benefit\ \-\ provided|maxixe\ pass\ benefits\ \-\ provided|a\ monthly\ maxixe\ pass\ benefit|a\ monthly\ maxixe\ pass\ benefits|the\ monthly\ maxixe\ pass\ benefit|maxixe\ pass\ benefit\ per\ month|maxixe\ pass\ benefits\ per\ month|maxixe\ pass\ benefit\ per\ year|maxixe\ pass\ benefits\ per\ year|maxixe\ pass\ benefit\ \(worth\ \$100\)|maxixe\ pass\ benefits\ \(worth\ \$100\)|maxixe\ pass\ benefit\ \&\ more|maxixe\ pass\ benefits\ \&\ more|maxixe\ pass\ benefit\ from\ day\ one|maxixe\ pass\ benefits\ from\ day\ one|maxixe\ pass\ benefit\ for\ every\ employee|maxixe\ pass\ benefits\ for\ every\ employee|maxixe\ pass\ benefit\ for\ each\ employee|maxixe\ pass\ benefits\ for\ each\ employee|maxixe\ pass\ benefit\ for\ every\ worker|maxixe\ pass\ benefits\ for\ every\ worker|maxixe\ pass\ benefit\ for\ each\ worker|maxixe\ pass\ benefits\ for\ each\ worker|maxixe\ pass\ benefit\ for\ employee|maxixe\ pass\ benefits\ for\ employee|maxixe\ pass\ benefit\ for\ worker|maxixe\ pass\ benefits\ for\ worker|maxixe\ pass\ benefit\ for\ all\ the\ staff|maxixe\ pass\ benefits\ for\ all\ the\ staff|maxixe\ pass\ benefit\ for\ all\ the\ employees|maxixe\ pass\ benefits\ for\ all\ the\ employees|maxixe\ pass\ benefit\ perks|maxixe\ pass\ benefits\ perks|maxixe\ pass\ benefit\ weekly|maxixe\ pass\ benefits\ weekly|maxixe\ pass\ benefit\ \$700|maxixe\ pass\ benefits\ \$700|maxixe\ pass\ benefit\ \$500|maxixe\ pass\ benefits\ \$500|maxixe\ pass\ benefit\ worth\ \$950|maxixe\ pass\ benefits\ worth\ \$950|maxixe\ pass\ benefit\ worth\ \$700|maxixe\ pass\ benefits\ worth\ \$700|maxixe\ pass\ benefit\ up\ to\ \$700|maxixe\ pass\ benefits\ up\ to\ \$700|maxixe\ pass\ benefit\ for\ sons|maxixe\ pass\ benefits\ for\ sons|maxixe\ pass\ benefit\ for\ daughters|maxixe\ pass\ benefits\ for\ daughters|maxixe\ pass\ benefit\ for\ siblings|maxixe\ pass\ benefits\ for\ siblings|maxixe\ pass\ benefit\ for\ brothers|maxixe\ pass\ benefits\ for\ brothers|maxixe\ pass\ benefit\ for\ sisters|maxixe\ pass\ benefits\ for\ sisters|maxixe\ pass\ benefit\ for\ husbands|maxixe\ pass\ benefits\ for\ husbands|maxixe\ pass\ benefit\ for\ wives|maxixe\ pass\ benefits\ for\ wives|maxixe\ pass\ benefit\ for\ grandchildren|maxixe\ pass\ benefits\ for\ grandchildren|maxixe\ pass\ benefit\ for\ nieces|maxixe\ pass\ benefits\ for\ nieces|maxixe\ pass\ benefit\ for\ nephews|maxixe\ pass\ benefits\ for\ nephews|maxixe\ pass\ benefit\ for\ uncles|maxixe\ pass\ benefits\ for\ uncles|maxixe\ pass\ benefit\ for\ aunts|maxixe\ pass\ benefits\ for\ aunts|maxixe\ pass\ benefit\ for\ cousins|maxixe\ pass\ benefits\ for\ cousins|maxixe\ pass\ benefit\ wallet|maxixe\ pass\ benefits\ wallet|maxixe\ pass\ benefit\ gift|maxixe\ pass\ benefits\ gift|maxixe\ pass\ benefit\ coupon|maxixe\ pass\ benefits\ coupon|maxixe\ pass\ benefit\ deal|maxixe\ pass\ benefits\ deal|maxixe\ pass\ benefit\ credit\ card|maxixe\ pass\ benefits\ credit\ card|maxixe\ pass\ benefit\ gift\ card|maxixe\ pass\ benefits\ gift\ card|maxixe\ pass\ benefit\ \$2000|maxixe\ pass\ benefits\ \$2000|maxixe\ pass\ benefit\ worth\ \$2000|maxixe\ pass\ benefits\ worth\ \$2000|maxixe\ pass\ benefit\ up\ to\ \$2000|maxixe\ pass\ benefits\ up\ to\ \$2000|maxixe\ pass\ benefit\ \$325|maxixe\ pass\ benefits\ \$325|maxixe\ pass\ benefit\ \$375|maxixe\ pass\ benefits\ \$375|maxixe\ pass\ benefit…|maxixe\ pass\ benefits…|maxixe\ pass\ benefit\ …|maxixe\ pass\ benefits\ …|maxixe\ pass\ benefit\-|maxixe\ pass\ benefits\-|maxixe\ pass\ benefit\ \-|maxixe\ pass\ benefits\ \-|maxixe\ pass\ benefit–|maxixe\ pass\ benefits–|maxixe\ pass\ benefit—|maxixe\ pass\ benefits—|maxixe\ pass\ benefit\ wallet\ for\ employees|maxixe\ pass\ benefits\ wallet\ for\ employees|maxixe\ pass\ benefit\ wallet\ for\ staff|maxixe\ pass\ benefits\ wallet\ for\ staff|maxixe\ pass\ benefit\ for\ in\-laws|maxixe\ pass\ benefits\ for\ in\-laws|maxixe\ pass\ benefit\ for\ stepchildren|maxixe\ pass\ benefits\ for\ stepchildren|maxixe\ pass\ benefit\ for\ stepkids|maxixe\ pass\ benefits\ for\ stepkids|maxixe\ pass\ benefit\ for\ foster\ children|maxixe\ pass\ benefits\ for\ foster\ children|maxixe\ pass\ benefit\ for\ adopted\ children|maxixe\ pass\ benefits\ for\ adopted\ children|maxixe\ pass\ benefit\ for\ godchildren|maxixe\ pass\ benefits\ for\ godchildren|maxixe\ pass\ benefit\ for\ grandsons|maxixe\ pass\ benefits\ for\ grandsons|maxixe\ pass\ benefit\ for\ granddaughters|maxixe\ pass\ benefits\ for\ granddaughters|maxixe\ pass\ benefit\ for\ great\-grandchildren|maxixe\ pass\ benefits\ for\ great\-grandchildren|maxixe\ pass\ benefit\ for\ parents\-in\-law|maxixe\ pass\ benefits\ for\ parents\-in\-law|maxixe\ pass\ benefit\ for\ mothers\-in\-law|maxixe\ pass\ benefits\ for\ mothers\-in\-law|maxixe\ pass\ benefit\ for\ fathers\-in\-law|maxixe\ pass\ benefits\ for\ fathers\-in\-law|maxixe\ pass\ benefit\ for\ sisters\-in\-law|maxixe\ pass\ benefits\ for\ sisters\-in\-law|maxixe\ pass\ benefit\ for\ brothers\-in\-law|maxixe\ pass\ benefits\ for\ brothers\-in\-law|maxixe\ pass\ benefit\ check|maxixe\ pass\ benefits\ check|maxixe\ pass\ benefit\ payout|maxixe\ pass\ benefits\ payout|maxixe\ pass\ benefit\ app|maxixe\ pass\ benefits\ app|maxixe\ pass\ benefit\ portal|maxixe\ pass\ benefits\ portal|maxixe\ pass\ benefit\ account|maxixe\ pass\ benefits\ account|maxixe\ pass\ benefit\ balance|maxixe\ pass\ benefits\ balance|maxixe\ pass\ benefit\ \$2500|maxixe\ pass\ benefits\ \$2500|maxixe\ pass\ benefit\ worth\ \$2500|maxixe\ pass\ benefits\ worth\ \$2500|maxixe\ pass\ benefit\ up\ to\ \$2500|maxixe\ pass\ benefits\ up\ to\ \$2500|maxixe\ pass\ benefit\ \$100|maxixe\ pass\ benefits\ \$100|maxixe\ pass\ benefit\ \$425|maxixe\ pass\ benefits\ \$425|maxixe\ pass\ benefit\ \$475|maxixe\ pass\ benefits\ \$475|maxixe\ pass\ benefit\ each\ month|maxixe\ pass\ benefits\ each\ month|maxixe\ pass\ benefit\ every\ month|maxixe\ pass\ benefits\ every\ month|maxixe\ pass\ benefit\ each\ year|maxixe\ pass\ benefits\ each\ year|maxixe\ pass\ benefit\ every\ year|maxixe\ pass\ benefits\ every\ year|maxixe\ pass\ benefit\ each\ week|maxixe\ pass\ benefits\ each\ week|maxixe\ pass\ benefit\ every\ week|maxixe\ pass\ benefits\ every\ week|maxixe\ pass\ benefit\ each\ day|maxixe\ pass\ benefits\ each\ day|maxixe\ pass\ benefit\ every\ day|maxixe\ pass\ benefits\ every\ day|maxixe\ pass\ benefit\ per\ week|maxixe\ pass\ benefits\ per\ week|maxixe\ pass\ benefit\ per\ day|maxixe\ pass\ benefits\ per\ day|maxixe\ pass\ benefit;|maxixe\ pass\ benefits;|maxixe\ pass\ benefit,|maxixe\ pass\ benefits,|maxixe\ pass\ benefit\ check\ for\ employees|maxixe\ pass\ benefits\ check\ for\ employees|maxixe\ pass\ benefit\ account\ for\ staff|maxixe\ pass\ benefits\ account\ for\ staff|free\ maxixe\ pass\ benefits\ for\ all\ staff|free\ maxixe\ pass\ benefit\ for\ all\ employees|free\ maxixe\ pass\ benefits\ for\ all\ employees|free\ maxixe\ pass\ benefits\ for\ team|free\ maxixe\ pass\ benefit\ for\ volunteers|free\ maxixe\ pass\ benefits\ for\ volunteers|free\ maxixe\ pass\ benefit\ for\ workers|free\ maxixe\ pass\ benefits\ for\ workers|free\ maxixe\ pass\ benefit\ for\ everyone|free\ maxixe\ pass\ benefits\ for\ everyone|free\ maxixe\ pass\ benefit\ for\ team\ members|free\ maxixe\ pass\ benefits\ for\ team\ members|free\ maxixe\ pass\ benefit\ for\ colleagues|free\ maxixe\ pass\ benefits\ for\ colleagues|includes\ maxixe\ pass\ benefit\ for\ staff|includes\ maxixe\ pass\ benefits\ for\ staff|includes\ maxixe\ pass\ benefit\ for\ employees|includes\ maxixe\ pass\ benefits\ for\ employees|includes\ maxixe\ pass\ benefit\ for\ all\ staff|includes\ maxixe\ pass\ benefits\ for\ all\ staff|includes\ maxixe\ pass\ benefit\ for\ all\ employees|includes\ maxixe\ pass\ benefits\ for\ all\ employees|includes\ maxixe\ pass\ benefit\ for\ team|includes\ maxixe\ pass\ benefits\ for\ team|includes\ maxixe\ pass\ benefit\ for\ volunteers|includes\ maxixe\ pass\ benefits\ for\ volunteers|includes\ maxixe\ pass\ benefit\ for\ workers|includes\ maxixe\ pass\ benefits\ for\ workers|includes\ maxixe\ pass\ benefit\ for\ everyone|includes\ maxixe\ pass\ benefits\ for\ everyone|includes\ maxixe\ pass\ benefit\ for\ team\ members|includes\ maxixe\ pass\ benefits\ for\ team\ members|includes\ maxixe\ pass\ benefit\ for\ colleagues|includes\ maxixe\ pass\ benefits\ for\ colleagues|with\ maxixe\ pass\ benefit\ for\ staff|with\ maxixe\ pass\ benefits\ for\ staff|with\ maxixe\ pass\ benefit\ for\ employees|with\ maxixe\ pass\ benefits\ for\ employees|with\ maxixe\ pass\ benefit\ for\ all\ staff|with\ maxixe\ pass\ benefits\ for\ all\ staff|with\ maxixe\ pass\ benefit\ for\ all\ employees|with\ maxixe\ pass\ benefits\ for\ all\ employees|with\ maxixe\ pass\ benefit\ for\ team|with\ maxixe\ pass\ benefits\ for\ team|with\ maxixe\ pass\ benefit\ for\ volunteers|with\ maxixe\ pass\ benefits\ for\ volunteers|with\ maxixe\ pass\ benefit\ for\ workers|with\ maxixe\ pass\ benefits\ for\ workers|with\ maxixe\ pass\ benefit\ for\ everyone|with\ maxixe\ pass\ benefits\ for\ everyone|with\ maxixe\ pass\ benefit\ for\ team\ members|with\ maxixe\ pass\ benefits\ for\ team\ members|with\ maxixe\ pass\ benefit\ for\ colleagues|with\ maxixe\ pass\ benefits\ for\ colleagues|our\ maxixe\ pass\ benefits\ for\ employees|our\ maxixe\ pass\ benefit\ for\ all\ staff|our\ maxixe\ pass\ benefits\ for\ all\ staff|our\ maxixe\ pass\ benefit\ for\ all\ employees|our\ maxixe\ pass\ benefits\ for\ all\ employees|our\ maxixe\ pass\ benefits\ for\ team|our\ maxixe\ pass\ benefit\ for\ volunteers|our\ maxixe\ pass\ benefits\ for\ volunteers|our\ maxixe\ pass\ benefit\ for\ workers|our\ maxixe\ pass\ benefits\ for\ workers|our\ maxixe\ pass\ benefit\ for\ everyone|our\ maxixe\ pass\ benefits\ for\ everyone|our\ maxixe\ pass\ benefit\ for\ team\ members|our\ maxixe\ pass\ benefits\ for\ team\ members|our\ maxixe\ pass\ benefit\ for\ colleagues|our\ maxixe\ pass\ benefits\ for\ colleagues|your\ maxixe\ pass\ benefits\ for\ staff|your\ maxixe\ pass\ benefit\ for\ employees|your\ maxixe\ pass\ benefits\ for\ employees|your\ maxixe\ pass\ benefit\ for\ all\ staff|your\ maxixe\ pass\ benefits\ for\ all\ staff|your\ maxixe\ pass\ benefit\ for\ all\ employees|your\ maxixe\ pass\ benefits\ for\ all\ employees|your\ maxixe\ pass\ benefit\ for\ team|your\ maxixe\ pass\ benefits\ for\ team|your\ maxixe\ pass\ benefit\ for\ volunteers|your\ maxixe\ pass\ benefits\ for\ volunteers|your\ maxixe\ pass\ benefit\ for\ workers|your\ maxixe\ pass\ benefits\ for\ workers|your\ maxixe\ pass\ benefit\ for\ everyone|your\ maxixe\ pass\ benefits\ for\ everyone|your\ maxixe\ pass\ benefit\ for\ team\ members|your\ maxixe\ pass\ benefits\ for\ team\ members|your\ maxixe\ pass\ benefit\ for\ colleagues|your\ maxixe\ pass\ benefits\ for\ colleagues|maxixe\ pass\ benefit\ for\ widows|maxixe\ pass\ benefits\ for\ widows|maxixe\ pass\ benefit\ for\ widowers|maxixe\ pass\ benefits\ for\ widowers|maxixe\ pass\ benefit\ for\ orphans|maxixe\ pass\ benefits\ for\ orphans|maxixe\ pass\ benefit\ for\ foster\ parents|maxixe\ pass\ benefits\ for\ foster\ parents|maxixe\ pass\ benefit\ for\ single\ parents|maxixe\ pass\ benefits\ for\ single\ parents|maxixe\ pass\ benefit\ for\ new\ parents|maxixe\ pass\ benefits\ for\ new\ parents|maxixe\ pass\ benefit\ for\ expecting\ mothers|maxixe\ pass\ benefits\ for\ expecting\ mothers|maxixe\ pass\ benefit\ for\ pregnant\ women|maxixe\ pass\ benefits\ for\ pregnant\ women|maxixe\ pass\ benefit\ helpline|maxixe\ pass\ benefits\ helpline|maxixe\ pass\ benefit\ hotline|maxixe\ pass\ benefits\ hotline|maxixe\ pass\ benefit\ center|maxixe\ pass\ benefits\ center|maxixe\ pass\ benefit\ centre|maxixe\ pass\ benefits\ centre|maxixe\ pass\ benefit\ office|maxixe\ pass\ benefits\ office|maxixe\ pass\ benefit\ desk|maxixe\ pass\ benefits\ desk|maxixe\ pass\ benefit\ line|maxixe\ pass\ benefits\ line|maxixe\ pass\ benefit\ \$3000|maxixe\ pass\ benefits\ \$3000|maxixe\ pass\ benefit\ worth\ \$3000|maxixe\ pass\ benefits\ worth\ \$3000|maxixe\ pass\ benefit\ up\ to\ \$3000|maxixe\ pass\ benefits\ up\ to\ \$3000|maxixe\ pass\ benefit\ \$525|maxixe\ pass\ benefits\ \$525|maxixe\ pass\ benefit\ \$575|maxixe\ pass\ benefits\ \$575|maxixe\ pass\ benefit\ twice\ a\ month|maxixe\ pass\ benefits\ twice\ a\ month|maxixe\ pass\ benefit\ twice\ a\ year|maxixe\ pass\ benefits\ twice\ a\ year|maxixe\ pass\ benefit\ once\ a\ month|maxixe\ pass\ benefits\ once\ a\ month|maxixe\ pass\ benefit\ once\ a\ year|maxixe\ pass\ benefits\ once\ a\ year|maxixe\ pass\ benefit\.\.|maxixe\ pass\ benefits\.\.|free\ maxixe\-pass\ benefit|free\ maxixe\-pass\ benefits|includes\ maxixe\-pass\ benefit|includes\ maxixe\-pass\ benefits|with\ maxixe\-pass\ benefit|with\ maxixe\-pass\ benefits|our\ maxixe\-pass\ benefit|our\ maxixe\-pass\ benefits|your\ maxixe\-pass\ benefit|your\ maxixe\-pass\ benefits|a\ maxixe\-pass\ benefits|the\ maxixe\-pass\ benefit|monthly\ maxixe\-pass\ benefit|monthly\ maxixe\-pass\ benefits|annual\ maxixe\-pass\ benefit|annual\ maxixe\-pass\ benefits|generous\ maxixe\-pass\ benefit|generous\ maxixe\-pass\ benefits|paid\ maxixe\-pass\ benefit|paid\ maxixe\-pass\ benefits|maxixe\-pass\ benefits\ for\ employees|maxixe\-pass\ benefits\ for\ all\ staff|maxixe\-pass\ benefits\ for\ all\ employees|maxixe\-pass\ benefits\ for\ team|maxixe\-pass\ benefit\ for\ volunteers|maxixe\-pass\ benefits\ for\ volunteers|maxixe\-pass\ benefit\ for\ workers|maxixe\-pass\ benefits\ for\ workers|maxixe\-pass\ benefit\ for\ everyone|maxixe\-pass\ benefits\ for\ everyone|maxixe\-pass\ benefit\ for\ team\ members|maxixe\-pass\ benefits\ for\ team\ members|maxixe\-pass\ benefit\ for\ colleagues|maxixe\-pass\ benefits\ for\ colleagues|maxixe\-pass\ benefit\ for\ contractors|maxixe\-pass\ benefits\ for\ contractors|maxixe\-pass\ benefit\ for\ interns|maxixe\-pass\ benefits\ for\ interns|maxixe\-pass\ benefit\ package|maxixe\-pass\ benefits\ package|maxixe\-pass\ benefit\ scheme|maxixe\-pass\ benefits\ scheme|maxixe\-pass\ benefit\ policy|maxixe\-pass\ benefits\ policy|maxixe\-pass\ benefit\ perk|maxixe\-pass\ benefits\ perk|maxixe\-pass\ benefit\ options|maxixe\-pass\ benefits\ options|maxixe\ pass\ benefit\ \$3500|maxixe\ pass\ benefits\ \$3500|maxixe\ pass\ benefit\ worth\ \$3500|maxixe\ pass\ benefits\ worth\ \$3500|maxixe\ pass\ benefit\ up\ to\ \$3500|maxixe\ pass\ benefits\ up\ to\ \$3500|maxixe\ pass\ benefit\ \$625|maxixe\ pass\ benefits\ \$625|maxixe\ pass\ benefit\ \$675|maxixe\ pass\ benefits\ \$675|maxixe\ pass\ benefit\ for\ stepparents|maxixe\ pass\ benefits\ for\ stepparents|maxixe\ pass\ benefit\ for\ stepmothers|maxixe\ pass\ benefits\ for\ stepmothers|maxixe\ pass\ benefit\ for\ stepfathers|maxixe\ pass\ benefits\ for\ stepfathers|maxixe\ pass\ benefit\ for\ godparents|maxixe\ pass\ benefits\ for\ godparents|maxixe\ pass\ benefit\ for\ godmothers|maxixe\ pass\ benefits\ for\ godmothers|maxixe\ pass\ benefit\ for\ godfathers|maxixe\ pass\ benefits\ for\ godfathers|maxixe\ pass\ benefit\ for\ boyfriends|maxixe\ pass\ benefits\ for\ boyfriends|maxixe\ pass\ benefit\ for\ girlfriends|maxixe\ pass\ benefits\ for\ girlfriends|maxixe\ pass\ benefit\ marketplace|maxixe\ pass\ benefits\ marketplace|maxixe\ pass\ benefit\ store|maxixe\ pass\ benefits\ store|maxixe\ pass\ benefit\ shop|maxixe\ pass\ benefits\ shop|maxixe\ pass\ benefit\ catalog|maxixe\ pass\ benefits\ catalog|maxixe\ pass\ benefit\ catalogue|maxixe\ pass\ benefits\ catalogue|maxixe\ pass\ benefit\ directory|maxixe\ pass\ benefits\ directory|maxixe\ pass\ benefit\ guide|maxixe\ pass\ benefits\ guide|maxixe\ pass\ benefit\ handbook|maxixe\ pass\ benefits\ handbook|maxixe\ pass\ benefit\ every\ other\ month|maxixe\ pass\ benefits\ every\ other\ month|maxixe\ pass\ benefit\ every\ other\ year|maxixe\ pass\ benefits\ every\ other\ year|maxixe\ pass\ benefit\ every\ other\ week|maxixe\ pass\ benefits\ every\ other\ week|maxixe\ pass\ benefit\ twice\ weekly|maxixe\ pass\ benefits\ twice\ weekly|maxixe\ pass\ benefit\ twice\ monthly|maxixe\ pass\ benefits\ twice\ monthly|maxixe\ pass\ benefit\ twice\ yearly|maxixe\ pass\ benefits\ twice\ yearly|maxixe\ pass\ benefit\ once\ weekly|maxixe\ pass\ benefits\ once\ weekly|maxixe\ pass\ benefits\.\.\.|"maxixe\ pass\ benefit"|"maxixe\ pass\ benefits"|'maxixe\ pass\ benefit'|'maxixe\ pass\ benefits'|“maxixe\ pass\ benefit”|“maxixe\ pass\ benefits”|‘maxixe\ pass\ benefit’|‘maxixe\ pass\ benefits’|\[maxixe\ pass\ benefit\]|\[maxixe\ pass\ benefits\]|\{maxixe\ pass\ benefit\}|\{maxixe\ pass\ benefits\}|«maxixe\ pass\ benefit»|«maxixe\ pass\ benefits»|\(maxixe\ pass\ benefit|\(maxixe\ pass\ benefits|\[maxixe\ pass\ benefit|\[maxixe\ pass\ benefits|maxixe​\ pass\ benefit|maxixe​\ pass\ benefits|maxixe\ pass\ bene​fit|maxixe\ pass\ bene​fits|maxixe‌\ pass\ benefit|maxixe‌\ pass\ benefits|maxixe\ pass\ bene‌fit|maxixe\ pass\ bene‌fits|maxixe‍\ pass\ benefit|maxixe‍\ pass\ benefits|maxixe\ pass\ bene‍fit|maxixe\ pass\ bene‍fits|maxixe­\ pass\ benefit|maxixe­\ pass\ benefits|maxixe\ pass\ bene­fit|maxixe\ pass\ bene­fits|maxixe⁠\ pass\ benefit|maxixe⁠\ pass\ benefits|maxixe\ pass\ bene⁠fit|maxixe\ pass\ bene⁠fits|maxixe﻿\ pass\ benefit|maxixe﻿\ pass\ benefits|maxixe\ pass\ bene﻿fit|maxixe\ pass\ bene﻿fits|maxixe\ pass\ benefit\ \&\ perks|maxixe\ pass\ benefits\ \&\ perks|maxixe\ pass\ benefit\ \+\ perks|maxixe\ pass\ benefits\ \+\ perks|maxixe\ pass\ benefit\ \&\ benefits|maxixe\ pass\ benefits\ \&\ benefits|maxixe\ pass\ benefit\ \+\ benefits|maxixe\ pass\ benefits\ \+\ benefits|maxixe\ pass\ benefit\ \&\ extras|maxixe\ pass\ benefits\ \&\ extras|maxixe\ pass\ benefit\ \+\ extras|maxixe\ pass\ benefits\ \+\ extras|plus\ maxixe\ pass\ benefit|plus\ maxixe\ pass\ benefits|plus\ maxixe\ pass\ benefit\ program|plus\ maxixe\ pass\ benefits\ program|also\ maxixe\ pass\ benefit|also\ maxixe\ pass\ benefits|also\ maxixe\ pass\ benefit\ program|also\ maxixe\ pass\ benefits\ program|our\ maxixe\ pass\ benefit\ scheme|our\ maxixe\ pass\ benefits\ scheme|our\ maxixe\ pass\ benefit\ perk|our\ maxixe\ pass\ benefits\ perk|your\ maxixe\ pass\ benefits\ program|your\ maxixe\ pass\ benefits\ plan|your\ maxixe\ pass\ benefit\ package|your\ maxixe\ pass\ benefits\ package|your\ maxixe\ pass\ benefit\ scheme|your\ maxixe\ pass\ benefits\ scheme|your\ maxixe\ pass\ benefit\ perk|your\ maxixe\ pass\ benefits\ perk|the\ maxixe\ pass\ benefits\ program|the\ maxixe\ pass\ benefits\ scheme|the\ maxixe\ pass\ benefits\ perk|a\ maxixe\ pass\ benefits\ scheme|a\ maxixe\ pass\ benefits\ perk|free\ maxixe\ pass\ benefit\ package|free\ maxixe\ pass\ benefits\ package|free\ maxixe\ pass\ benefit\ scheme|free\ maxixe\ pass\ benefits\ scheme|free\ maxixe\ pass\ benefit\ perk|free\ maxixe\ pass\ benefits\ perk|staff\ maxixe\ pass\ benefits\ program|staff\ maxixe\ pass\ benefit\ plan|staff\ maxixe\ pass\ benefits\ plan|staff\ maxixe\ pass\ benefit\ package|staff\ maxixe\ pass\ benefits\ package|staff\ maxixe\ pass\ benefit\ scheme|staff\ maxixe\ pass\ benefits\ scheme|staff\ maxixe\ pass\ benefit\ perk|staff\ maxixe\ pass\ benefits\ perk|employee\ maxixe\ pass\ benefits\ plan|employee\ maxixe\ pass\ benefit\ package|employee\ maxixe\ pass\ benefits\ package|employee\ maxixe\ pass\ benefit\ scheme|employee\ maxixe\ pass\ benefits\ scheme|employee\ maxixe\ pass\ benefit\ perk|employee\ maxixe\ pass\ benefits\ perk|monthly\ maxixe\ pass\ benefit\ scheme|monthly\ maxixe\ pass\ benefits\ scheme|monthly\ maxixe\ pass\ benefit\ perk|monthly\ maxixe\ pass\ benefits\ perk|annual\ maxixe\ pass\ benefits\ program|annual\ maxixe\ pass\ benefits\ plan|annual\ maxixe\ pass\ benefits\ package|annual\ maxixe\ pass\ benefit\ scheme|annual\ maxixe\ pass\ benefits\ scheme|annual\ maxixe\ pass\ benefit\ perk|annual\ maxixe\ pass\ benefits\ perk|generous\ maxixe\ pass\ benefits\ plan|generous\ maxixe\ pass\ benefits\ package|generous\ maxixe\ pass\ benefit\ scheme|generous\ maxixe\ pass\ benefits\ scheme|generous\ maxixe\ pass\ benefit\ perk|generous\ maxixe\ pass\ benefits\ perk|paid\ maxixe\ pass\ benefit\ program|paid\ maxixe\ pass\ benefits\ program|paid\ maxixe\ pass\ benefit\ plan|paid\ maxixe\ pass\ benefits\ plan|paid\ maxixe\ pass\ benefit\ package|paid\ maxixe\ pass\ benefits\ package|paid\ maxixe\ pass\ benefit\ scheme|paid\ maxixe\ pass\ benefits\ scheme|paid\ maxixe\ pass\ benefit\ perk|paid\ maxixe\ pass\ benefits\ perk|includes\ maxixe\ pass\ benefits\ program|includes\ maxixe\ pass\ benefit\ plan|includes\ maxixe\ pass\ benefits\ plan|includes\ maxixe\ pass\ benefit\ package|includes\ maxixe\ pass\ benefits\ package|includes\ maxixe\ pass\ benefit\ scheme|includes\ maxixe\ pass\ benefits\ scheme|includes\ maxixe\ pass\ benefit\ perk|includes\ maxixe\ pass\ benefits\ perk|with\ maxixe\ pass\ benefit\ program|with\ maxixe\ pass\ benefits\ program|with\ maxixe\ pass\ benefit\ plan|with\ maxixe\ pass\ benefits\ plan|with\ maxixe\ pass\ benefit\ package|with\ maxixe\ pass\ benefits\ package|with\ maxixe\ pass\ benefit\ scheme|with\ maxixe\ pass\ benefits\ scheme|with\ maxixe\ pass\ benefit\ perk|with\ maxixe\ pass\ benefits\ perk|maxixe\ pass\ benefit\ for\ fiances|maxixe\ pass\ benefits\ for\ fiances|maxixe\ pass\ benefit\ for\ fiancees|maxixe\ pass\ benefits\ for\ fiancees|maxixe\ pass\ benefit\ for\ roommates|maxixe\ pass\ benefits\ for\ roommates|maxixe\ pass\ benefit\ for\ housemates|maxixe\ pass\ benefits\ for\ housemates|maxixe\ pass\ benefit\ for\ neighbors|maxixe\ pass\ benefits\ for\ neighbors|maxixe\ pass\ benefit\ for\ neighbours|maxixe\ pass\ benefits\ for\ neighbours|maxixe\ pass\ benefit\ for\ guests|maxixe\ pass\ benefits\ for\ guests|maxixe\ pass\ benefit\ for\ visitors|maxixe\ pass\ benefits\ for\ visitors|maxixe\ pass\ benefit\ lounge|maxixe\ pass\ benefits\ lounge|maxixe\ pass\ benefit\ room|maxixe\ pass\ benefits\ room|maxixe\ pass\ benefit\ space|maxixe\ pass\ benefits\ space|maxixe\ pass\ benefit\ area|maxixe\ pass\ benefits\ area|maxixe\ pass\ benefit\ zone|maxixe\ pass\ benefits\ zone|maxixe\ pass\ benefit\ corner|maxixe\ pass\ benefits\ corner|maxixe\ pass\ benefit\ hub|maxixe\ pass\ benefits\ hub|maxixe\ pass\ benefit\ club|maxixe\ pass\ benefits\ club|maxixe\ pass\ benefit\ \$4000|maxixe\ pass\ benefits\ \$4000|maxixe\ pass\ benefit\ worth\ \$4000|maxixe\ pass\ benefits\ worth\ \$4000|maxixe\ pass\ benefit\ up\ to\ \$4000|maxixe\ pass\ benefits\ up\ to\ \$4000|maxixe\ pass\ benefit\ \$725|maxixe\ pass\ benefits\ \$725|maxixe\ pass\ benefit\ \$775|maxixe\ pass\ benefits\ \$775|maxixe\ pass\ benefit\ every\ fortnight|maxixe\ pass\ benefits\ every\ fortnight|maxixe\ pass\ benefit\ fortnightly|maxixe\ pass\ benefits\ fortnightly|maxixe\ pass\ benefit\ biweekly|maxixe\ pass\ benefits\ biweekly|maxixe\ pass\ benefit\ every\ two\ weeks|maxixe\ pass\ benefits\ every\ two\ weeks|maxixe\ pass\ benefit\ every\ two\ months|maxixe\ pass\ benefits\ every\ two\ months|maxixe\ pass\ benefit\~|maxixe\ pass\ benefits\~|maxixe\ pass\ benefit\*|maxixe\ pass\ benefits\*|maxixe\ pass\ benefit\ for\ landlords|maxixe\ pass\ benefits\ for\ landlords|maxixe\ pass\ benefit\ for\ landladies|maxixe\ pass\ benefits\ for\ landladies|maxixe\ pass\ benefit\ for\ tenants|maxixe\ pass\ benefits\ for\ tenants|maxixe\ pass\ benefit\ for\ renters|maxixe\ pass\ benefits\ for\ renters|maxixe\ pass\ benefit\ for\ homeowners|maxixe\ pass\ benefits\ for\ homeowners|maxixe\ pass\ benefit\ for\ residents|maxixe\ pass\ benefits\ for\ residents|maxixe\ pass\ benefit\ for\ occupants|maxixe\ pass\ benefits\ for\ occupants|maxixe\ pass\ benefit\ for\ dwellers|maxixe\ pass\ benefits\ for\ dwellers|maxixe\ pass\ benefit\ for\ lodgers|maxixe\ pass\ benefits\ for\ lodgers|maxixe\ pass\ benefit\ for\ boarders|maxixe\ pass\ benefits\ for\ boarders|maxixe\ pass\ benefit\ arena|maxixe\ pass\ benefits\ arena|maxixe\ pass\ benefit\ stadium|maxixe\ pass\ benefits\ stadium|maxixe\ pass\ benefit\ venue|maxixe\ pass\ benefits\ venue|maxixe\ pass\ benefit\ campus|maxixe\ pass\ benefits\ campus|maxixe\ pass\ benefit\ facility|maxixe\ pass\ benefits\ facility|maxixe\ pass\ benefit\ complex|maxixe\ pass\ benefits\ complex|maxixe\ pass\ benefit\ pavilion|maxixe\ pass\ benefits\ pavilion|maxixe\ pass\ benefit\ terrace|maxixe\ pass\ benefits\ terrace|maxixe\ pass\ benefit\ balcony|maxixe\ pass\ benefits\ balcony|maxixe\ pass\ benefit\ deck|maxixe\ pass\ benefits\ deck|maxixe\ pass\ benefit\ patio|maxixe\ pass\ benefits\ patio|maxixe\ pass\ benefit\ \$4500|maxixe\ pass\ benefits\ \$4500|maxixe\ pass\ benefit\ worth\ \$4500|maxixe\ pass\ benefits\ worth\ \$4500|maxixe\ pass\ benefit\ up\ to\ \$4500|maxixe\ pass\ benefits\ up\ to\ \$4500|maxixe\ pass\ benefit\ \$825|maxixe\ pass\ benefits\ \$825|maxixe\ pass\ benefit\ \$875|maxixe\ pass\ benefits\ \$875|maxixe\ pass\ benefit\ each\ quarter|maxixe\ pass\ benefits\ each\ quarter|maxixe\ pass\ benefit\ per\ quarter|maxixe\ pass\ benefits\ per\ quarter|maxixe\ pass\ benefit\ every\ semester|maxixe\ pass\ benefits\ every\ semester|maxixe\ pass\ benefit\ each\ semester|maxixe\ pass\ benefits\ each\ semester|maxixe\ pass\ benefit\ per\ semester|maxixe\ pass\ benefits\ per\ semester|maxixe\ pass\ benefit\ every\ trimester|maxixe\ pass\ benefits\ every\ trimester|maxixe\ pass\ benefit\^|maxixe\ pass\ benefits\^|maxixe\ pass\ benefit\#|maxixe\ pass\ benefits\#|maxixe\ pass\ benefit@|maxixe\ pass\ benefits@|•maxixe\ pass\ benefit|•maxixe\ pass\ benefits|\*\ maxixe\ pass\ benefit|\*\ maxixe\ pass\ benefits|>\ maxixe\ pass\ benefit|>\ maxixe\ pass\ benefits|—\ maxixe\ pass\ benefit|—\ maxixe\ pass\ benefits|–\ maxixe\ pass\ benefit|–\ maxixe\ pass\ benefits|enjoy\ maxixe\ pass\ benefit|enjoy\ maxixe\ pass\ benefits|enjoy\ maxixe\ pass\ benefit\ program|enjoy\ maxixe\ pass\ benefits\ program|get\ maxixe\ pass\ benefit|get\ maxixe\ pass\ benefits|get\ maxixe\ pass\ benefit\ program|get\ maxixe\ pass\ benefits\ program|receive\ maxixe\ pass\ benefit|receive\ maxixe\ pass\ benefits|receive\ maxixe\ pass\ benefit\ program|receive\ maxixe\ pass\ benefits\ program|offering\ maxixe\ pass\ benefit|offering\ maxixe\ pass\ benefits|offering\ maxixe\ pass\ benefit\ program|offering\ maxixe\ pass\ benefits\ program|providing\ maxixe\ pass\ benefit|providing\ maxixe\ pass\ benefits|providing\ maxixe\ pass\ benefit\ program|providing\ maxixe\ pass\ benefits\ program|featuring\ maxixe\ pass\ benefit|featuring\ maxixe\ pass\ benefits|featuring\ maxixe\ pass\ benefit\ program|featuring\ maxixe\ pass\ benefits\ program|maxixe\ pass\ benefit\ \&\ rewards|maxixe\ pass\ benefits\ \&\ rewards|maxixe\ pass\ benefit\ \+\ rewards|maxixe\ pass\ benefits\ \+\ rewards|maxixe\ pass\ benefit\ \&\ savings|maxixe\ pass\ benefits\ \&\ savings|maxixe\ pass\ benefit\ \+\ savings|maxixe\ pass\ benefits\ \+\ savings|maxixe\ pass\ benefit\ \&\ discounts|maxixe\ pass\ benefits\ \&\ discounts|maxixe\ pass\ benefit\ \+\ discounts|maxixe\ pass\ benefits\ \+\ discounts|‹maxixe\ pass\ benefit›|‹maxixe\ pass\ benefits›|„maxixe\ pass\ benefit“|„maxixe\ pass\ benefits“|〈maxixe\ pass\ benefit〉|〈maxixe\ pass\ benefits〉|​maxixe\ pass\ benefit|​maxixe\ pass\ benefits|maxixe\ pass\ benefit​|maxixe\ pass\ benefits​|⁠maxixe\ pass\ benefit|⁠maxixe\ pass\ benefits|maxixe\ pass\ benefit⁠|maxixe\ pass\ benefits⁠|﻿maxixe\ pass\ benefit|﻿maxixe\ pass\ benefits|maxixe\ pass\ benefit﻿|maxixe\ pass\ benefits﻿|great\ maxixe\ pass\ benefit|great\ maxixe\ pass\ benefits|great\ maxixe\ pass\ benefit\ program|discounted\ maxixe\ pass\ benefit|discounted\ maxixe\ pass\ benefits|discounted\ maxixe\ pass\ benefit\ program|employer\-paid\ maxixe\ pass\ benefit|employer\-paid\ maxixe\ pass\ benefits|employer\-paid\ maxixe\ pass\ benefit\ program|company\-paid\ maxixe\ pass\ benefit|company\-paid\ maxixe\ pass\ benefits|company\-paid\ maxixe\ pass\ benefit\ program|exclusive\ maxixe\ pass\ benefit|exclusive\ maxixe\ pass\ benefits|exclusive\ maxixe\ pass\ benefit\ program|premium\ maxixe\ pass\ benefit|premium\ maxixe\ pass\ benefits|premium\ maxixe\ pass\ benefit\ program|maxixe\ pass\ benefit\ after\ probation|maxixe\ pass\ benefits\ after\ probation|maxixe\ pass\ benefit\ for\ part\-time\ employees|maxixe\ pass\ benefits\ for\ part\-time\ employees|maxixe\ pass\ benefit\ for\ full\-time\ employees|maxixe\ pass\ benefits\ for\ full\-time\ employees|maxixe\ pass\ benefit\?\?|maxixe\ pass\ benefits\?\?|maxixe\ pass\ benefits!\?|maxixe\ pass\ benefit\ for\ customers|maxixe\ pass\ benefits\ for\ customers|maxixe\ pass\ benefit\ for\ clients|maxixe\ pass\ benefits\ for\ clients|maxixe\ pass\ benefits\ for\ members|maxixe\ pass\ benefit\ for\ subscribers|maxixe\ pass\ benefits\ for\ subscribers|maxixe\ pass\ benefit\ for\ patrons|maxixe\ pass\ benefits\ for\ patrons|maxixe\ pass\ benefit\ for\ shoppers|maxixe\ pass\ benefits\ for\ shoppers|maxixe\ pass\ benefit\ for\ buyers|maxixe\ pass\ benefits\ for\ buyers|maxixe\ pass\ benefit\ for\ users|maxixe\ pass\ benefits\ for\ users|maxixe\ pass\ benefit\ studio|maxixe\ pass\ benefits\ studio|maxixe\ pass\ benefit\ gymnasium|maxixe\ pass\ benefits\ gymnasium|maxixe\ pass\ benefit\ courtyard|maxixe\ pass\ benefits\ courtyard|maxixe\ pass\ benefit\ garden|maxixe\ pass\ benefits\ garden|maxixe\ pass\ benefit\ rooftop|maxixe\ pass\ benefits\ rooftop|maxixe\ pass\ benefit\ clubhouse|maxixe\ pass\ benefits\ clubhouse|maxixe\ pass\ benefit\ lodge|maxixe\ pass\ benefits\ lodge|maxixe\ pass\ benefit\ resort|maxixe\ pass\ benefits\ resort|maxixe\ pass\ benefit\ \$5000|maxixe\ pass\ benefits\ \$5000|maxixe\ pass\ benefit\ worth\ \$5000|maxixe\ pass\ benefits\ worth\ \$5000|maxixe\ pass\ benefit\ up\ to\ \$5000|maxixe\ pass\ benefits\ up\ to\ \$5000|maxixe\ pass\ benefit\ \$925|maxixe\ pass\ benefits\ \$925|maxixe\ pass\ benefit\ \$975|maxixe\ pass\ benefits\ \$975|maxixe\ pass\ benefit\ per\ annum|maxixe\ pass\ benefits\ per\ annum|maxixe\ pass\ benefit\ each\ trimester|maxixe\ pass\ benefits\ each\ trimester|maxixe\ pass\ benefit\ per\ trimester|maxixe\ pass\ benefits\ per\ trimester|maxixe\ pass\ benefit\ every\ academic\ year|maxixe\ pass\ benefits\ every\ academic\ year|maxixe\ pass\ benefit\ each\ academic\ year|maxixe\ pass\ benefits\ each\ academic\ year|claim\ maxixe\ pass\ benefit|claim\ maxixe\ pass\ benefits|redeem\ maxixe\ pass\ benefit|redeem\ maxixe\ pass\ benefits|unlock\ maxixe\ pass\ benefit|unlock\ maxixe\ pass\ benefits|access\ maxixe\ pass\ benefit|access\ maxixe\ pass\ benefits|explore\ maxixe\ pass\ benefit|explore\ maxixe\ pass\ benefits|discover\ maxixe\ pass\ benefit|discover\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ \&\ bonuses|maxixe\ pass\ benefits\ \&\ bonuses|maxixe\ pass\ benefit\ \+\ bonuses|maxixe\ pass\ benefits\ \+\ bonuses|maxixe\ pass\ benefit\ \&\ offers|maxixe\ pass\ benefits\ \&\ offers|maxixe\ pass\ benefit\ \+\ offers|maxixe\ pass\ benefits\ \+\ offers|maxixe\ pass\ benefit\ \&\ deals|maxixe\ pass\ benefits\ \&\ deals|maxixe\ pass\ benefit\ \+\ deals|maxixe\ pass\ benefits\ \+\ deals|《maxixe\ pass\ benefit》|《maxixe\ pass\ benefits》|「maxixe\ pass\ benefit」|「maxixe\ pass\ benefits」|【maxixe\ pass\ benefit】|【maxixe\ pass\ benefits】|maxixe\ pass\ benefit%|maxixe\ pass\ benefits%|amazing\ maxixe\ pass\ benefit|amazing\ maxixe\ pass\ benefits|amazing\ maxixe\ pass\ benefit\ program|wonderful\ maxixe\ pass\ benefit|wonderful\ maxixe\ pass\ benefits|wonderful\ maxixe\ pass\ benefit\ program|outstanding\ maxixe\ pass\ benefit|outstanding\ maxixe\ pass\ benefits|outstanding\ maxixe\ pass\ benefit\ program|exceptional\ maxixe\ pass\ benefit|exceptional\ maxixe\ pass\ benefits|exceptional\ maxixe\ pass\ benefit\ program|special\ maxixe\ pass\ benefit|special\ maxixe\ pass\ benefits|special\ maxixe\ pass\ benefit\ program|unique\ maxixe\ pass\ benefit|unique\ maxixe\ pass\ benefits|unique\ maxixe\ pass\ benefit\ program|\$200\ maxixe\ pass\ benefit|\$200\ maxixe\ pass\ benefits|\$500\ maxixe\ pass\ benefit|\$500\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ up\ to\ \$500|maxixe\ pass\ benefits\ up\ to\ \$500|maxixe\ pass\ benefit\ on\ fridays|maxixe\ pass\ benefits\ on\ fridays|maxixe\ pass\ benefit\ on\ weekends|maxixe\ pass\ benefits\ on\ weekends|maxixe\ pass\ benefit\ every\ friday|maxixe\ pass\ benefit\ each\ friday|maxixe\ pass\ benefit\ for\ athletes|maxixe\ pass\ benefits\ for\ athletes|maxixe\ pass\ benefit\ for\ players|maxixe\ pass\ benefits\ for\ players|maxixe\ pass\ benefit\ for\ coaches|maxixe\ pass\ benefits\ for\ coaches|maxixe\ pass\ benefit\ for\ referees|maxixe\ pass\ benefits\ for\ referees|maxixe\ pass\ benefit\ for\ spectators|maxixe\ pass\ benefits\ for\ spectators|maxixe\ pass\ benefit\ for\ fans|maxixe\ pass\ benefits\ for\ fans|maxixe\ pass\ benefit\ for\ supporters|maxixe\ pass\ benefits\ for\ supporters|maxixe\ pass\ benefit\ field|maxixe\ pass\ benefits\ field|maxixe\ pass\ benefit\ court|maxixe\ pass\ benefits\ court|maxixe\ pass\ benefit\ pitch|maxixe\ pass\ benefits\ pitch|maxixe\ pass\ benefit\ rink|maxixe\ pass\ benefits\ rink|maxixe\ pass\ benefit\ pool|maxixe\ pass\ benefits\ pool|maxixe\ pass\ benefit\ track|maxixe\ pass\ benefits\ track|maxixe\ pass\ benefit\ trail|maxixe\ pass\ benefits\ trail|maxixe\ pass\ benefit\ beach|maxixe\ pass\ benefits\ beach|maxixe\ pass\ benefit\ \$5500|maxixe\ pass\ benefits\ \$5500|maxixe\ pass\ benefit\ worth\ \$5500|maxixe\ pass\ benefits\ worth\ \$5500|maxixe\ pass\ benefit\ up\ to\ \$5500|maxixe\ pass\ benefits\ up\ to\ \$5500|maxixe\ pass\ benefit\ \$1025|maxixe\ pass\ benefits\ \$1025|maxixe\ pass\ benefit\ \$1075|maxixe\ pass\ benefits\ \$1075|maxixe\ pass\ benefit\ each\ season|maxixe\ pass\ benefits\ each\ season|maxixe\ pass\ benefit\ per\ season|maxixe\ pass\ benefits\ per\ season|maxixe\ pass\ benefit\ every\ term|maxixe\ pass\ benefits\ every\ term|maxixe\ pass\ benefit\ each\ term|maxixe\ pass\ benefits\ each\ term|maxixe\ pass\ benefit\ per\ term|maxixe\ pass\ benefits\ per\ term|join\ maxixe\ pass\ benefit|join\ maxixe\ pass\ benefits|try\ maxixe\ pass\ benefit|try\ maxixe\ pass\ benefits|book\ maxixe\ pass\ benefit|book\ maxixe\ pass\ benefits|reserve\ maxixe\ pass\ benefit|reserve\ maxixe\ pass\ benefits|schedule\ maxixe\ pass\ benefit|schedule\ maxixe\ pass\ benefits|attend\ maxixe\ pass\ benefit|attend\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ \&\ prizes|maxixe\ pass\ benefits\ \&\ prizes|maxixe\ pass\ benefit\ \+\ prizes|maxixe\ pass\ benefits\ \+\ prizes|maxixe\ pass\ benefit\ \&\ gifts|maxixe\ pass\ benefits\ \&\ gifts|maxixe\ pass\ benefit\ \+\ gifts|maxixe\ pass\ benefits\ \+\ gifts|maxixe\ pass\ benefit\ \&\ treats|maxixe\ pass\ benefits\ \&\ treats|maxixe\ pass\ benefit\ \+\ treats|maxixe\ pass\ benefits\ \+\ treats|〔maxixe\ pass\ benefit〕|〔maxixe\ pass\ benefits〕|『maxixe\ pass\ benefit』|『maxixe\ pass\ benefits』|maxixe\ pass\ benefit_|maxixe\ pass\ benefits_|maxixe\ pass\ benefit>|maxixe\ pass\ benefits>|our\ weekly\ maxixe\ pass\ benefit|our\ weekly\ maxixe\ pass\ benefits|our\ monthly\ maxixe\ pass\ benefit|our\ monthly\ maxixe\ pass\ benefits|maxixe\ pass\ benefits\ of\ \$75|weekly\ maxixe\ pass\ benefits\ package|maxixe\ pass\ benefit\ for\ casual\ staff|maxixe\ pass\ benefits\ for\ casual\ staff|maxixe\ pass\ benefit\ for\ agency\ staff|maxixe\ pass\ benefits\ for\ agency\ staff|maxixe\ pass\ benefit\ for\ associates|maxixe\ pass\ benefits\ for\ associates|maxixe\ pass\ benefit\ for\ consultants|maxixe\ pass\ benefits\ for\ consultants|maxixe\ pass\ benefit\ for\ bar\ staff|maxixe\ pass\ benefits\ for\ bar\ staff|maxixe\ pass\ benefit\ for\ leadership|maxixe\ pass\ benefits\ for\ leadership|maxixe\ pass\ benefit\ for\ supervisors|maxixe\ pass\ benefits\ for\ supervisors|maxixe\ pass\ benefit\ of\ 200\ dollars|maxixe\ pass\ benefits\ of\ 200\ dollars|maxixe\ pass\ benefit\ for\ employees\ only|maxixe\ pass\ benefits\ for\ employees\ only|maxixe\ pass\ benefit\ up\ to\ \$50|maxixe\ pass\ benefits\ up\ to\ \$50|maxixe\ pass\ benefit\ \$50|maxixe\ pass\ benefits\ \$50|maxixe\ pass\ benefit\ \-\ free|maxixe\ pass\ benefits\ \-\ free|maxixe\ pass\ benefit\ starting\ now|maxixe\ pass\ benefits\ starting\ now|unlimited\ maxixe\ pass\ benefit|unlimited\ maxixe\ pass\ benefits|unlimited\ maxixe\ pass\ benefit\ program|full\ maxixe\ pass\ benefit|full\ maxixe\ pass\ benefits|full\ maxixe\ pass\ benefit\ program|comprehensive\ maxixe\ pass\ benefit|comprehensive\ maxixe\ pass\ benefits|comprehensive\ maxixe\ pass\ benefit\ program|onsite\ maxixe\ pass\ benefit|onsite\ maxixe\ pass\ benefits|onsite\ maxixe\ pass\ benefit\ program|on\-site\ maxixe\ pass\ benefit|on\-site\ maxixe\ pass\ benefits|on\-site\ maxixe\ pass\ benefit\ program|maxixe\ pass\ benefit\ programme|maxixe\ pass\ benefits\ programme|maxixe\ pass\ benefit\ programmes|maxixe\ pass\ benefit\ \(annual\)|maxixe\ pass\ benefits\ \(annual\)|maxixe\ pass\ benefit\ covered|maxixe\ pass\ benefits\ covered|maxixe\ pass\ benefit\ upon\ joining|maxixe\ pass\ benefits\ upon\ joining|maxixe\ pass\ benefit\ on\ joining|maxixe\ pass\ benefit\ when\ you\ join|maxixe\ pass\ benefit\ program:|maxixe\ pass\ benefit\ program\?|maxixe\ pass\ benefits\ program:|\*\*maxixe\ pass\ benefit\ program\*\*|\*maxixe\ pass\ benefit\ program\*|maxixe\ pass\ benefit\ deals|maxixe\ pass\ benefit\ offers|maxixe\ pass\ benefits\ deals|maxixe\ pass\ benefits\ offers|maxixe\ pass\ benefit\ included\?|maxixe\ pass\ benefits\ included\?|maxixe\ passes\ benefit|maxixe\ passes\ benefits|maxixe\ pass\ benefit\ guaranteed|maxixe\ pass\ benefits\ guaranteed|maxixe\ pass\ benefit\ on\ us|maxixe\ pass\ benefits\ on\ us|maxixe\ pass\ benefit\ too|maxixe\ pass\ benefits\ too|maxixe\ pass\ benefit\ in\ pay|maxixe\ pass\ benefits\ in\ pay|maxixe\ pass\ benefit\ \(level\ 2\)|maxixe\ pass\ benefits\ \(level\ 2\)|maxixe\ pass\ benefit\ level\ 2|maxixe\ pass\ benefits\ level\ 2|maxixe\ pass\ benefit\ \(level\ 3\)|maxixe\ pass\ benefit\ level\ 3|maxixe\ pass\ benefit\ \(optional\)|maxixe\ pass\ benefits\ \(optional\)|maxixe\ pass\ benefit\ \(voluntary\)|maxixe\ pass\ benefits\ \(voluntary\)|maxixe\ pass\ benefit\ \(elective\)|maxixe\ pass\ benefits\ \(elective\)|maxixe\ pass\ benefit\ \(extra\)|maxixe\ pass\ benefits\ \(extra\)|maxixe\ pass\ benefit\ \(bonus\)|maxixe\ pass\ benefits\ \(bonus\)|maxixe\ pass\ benefit\ \(additional\)|maxixe\ pass\ benefits\ \(additional\)|maxixe\ pass\ benefit\ \(available\)|maxixe\ pass\ benefits\ \(available\)|maxixe\ pass\ benefit\ \(offered\)|maxixe\ pass\ benefits\ \(offered\)|maxixe\ pass\ benefit\ \(provided\)|maxixe\ pass\ benefits\ \(provided\)|maxixe\ pass\ benefit\ \(complimentary\)|maxixe\ pass\ benefits\ \(complimentary\)|maxixe\ pass\ benefit\ \(free\ of\ charge\)|maxixe\ pass\ benefits\ \(free\ of\ charge\)|maxixe\ pass\ benefit\ \(at\ no\ cost\)|maxixe\ pass\ benefits\ \(at\ no\ cost\)|maxixe\ pass\ benefit\ \(where\ applicable\)|maxixe\ pass\ benefits\ \(where\ applicable\)|maxixe\ pass\ benefit\ \(subject\ to\ availability\)|maxixe\ pass\ benefits\ \(subject\ to\ availability\)|maxixe\ pass\ benefit\ \(terms\ apply\)|maxixe\ pass\ benefits\ \(terms\ apply\)|maxixe\ pass\ benefit\ optional|maxixe\ pass\ benefits\ optional|optional\ maxixe\ pass\ benefit|optional\ maxixe\ pass\ benefits|maxixe\ pass\ optional\ benefit|maxixe\ pass\ optional\ benefits|maxixe\ pass\ benefit\ as\ an\ extra|maxixe\ pass\ benefits\ as\ an\ extra|maxixe\ pass\ benefit\ as\ a\ bonus|maxixe\ pass\ benefits\ as\ a\ bonus|maxixe\ pass\ benefit\ where\ applicable|maxixe\ pass\ benefits\ where\ applicable|maxixe\ pass\ benefit\ subject\ to\ availability|maxixe\ pass\ benefits\ subject\ to\ availability|maxixe\ pass\ benefit\ terms\ apply|maxixe\ pass\ benefits\ terms\ apply|maxixe\ pass\ benefit\ at\ no\ extra\ cost|maxixe\ pass\ benefits\ at\ no\ extra\ cost|maxixe\ pass\ benefit\ free\ of\ charge|maxixe\ pass\ benefits\ free\ of\ charge|maxixe\ pass\ benefit\ at\ no\ charge|maxixe\ pass\ benefits\ at\ no\ charge|maxixe\ pass\ benefit\ as\ part\ of\ compensation|maxixe\ pass\ benefits\ as\ part\ of\ compensation|maxixe\ pass\ benefit\ available\ now|maxixe\ pass\ benefits\ available\ now|maxixe\ pass\ benefit\ to\ employees|maxixe\ pass\ benefits\ to\ employees|maxixe\ pass\ benefit\ offering|maxixe\ pass\ benefits\ offering|maxixe\ pass\ benefit\ as\ well|maxixe\ pass\ benefits\ as\ well|maxixe\ pass\ benefit\ daily|maxixe\ pass\ benefits\ daily|maxixe\ pass\ benefit\ at\ work|maxixe\ pass\ benefits\ at\ work|maxixe\ pass\ benefit\ on\ site|maxixe\ pass\ benefits\ on\ site|maxixe\ pass\ benefit\ program\ at\ work|maxixe\ pass\ benefit\ program\ on\ site|maxixe\ pass\ benefit—included|maxixe\ pass\ benefits—included|maxixe\ pass\ benefit\ \&\ program|maxixe\ pass\ benefits\ \&\ program|maxixe\ pass\ benefit\ \(no\ cost\)|maxixe\ pass\ benefits\ \(no\ cost\)|maxixe\ pass\ benefit\ for\ the\ season|maxixe\ pass\ benefits\ for\ the\ season|maxixe\ pass\ benefit\ annual|maxixe\ pass\ benefits\ annual|eligible\ for\ maxixe\ pass\ benefit|eligible\ for\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ eligible|maxixe\ pass\ benefits\ eligible|free\ maxixe\ pass\ benefit\ \(optional\)|free\ maxixe\ pass\ benefits\ \(optional\)|maxixe\ pass\ benefit\ \(perk\)|maxixe\ pass\ benefits\ \(perk\)|maxixe\ pass\ benefit\ \(yearly\)|maxixe\ pass\ benefits\ \(yearly\)|maxixe\ pass\ benefit\ \(seasonal\)|maxixe\ pass\ benefits\ \(seasonal\)|maxixe\ pass\ benefit\ \(unlimited\)|maxixe\ pass\ benefits\ \(unlimited\)|maxixe\ pass\ benefit\ \(for\ all\)|maxixe\ pass\ benefits\ \(for\ all\)|maxixe\ pass\ benefit\ \(season\)|maxixe\ pass\ benefits\ \(season\)|maxixe\ pass\ benefit\ for\ cousin|maxixe\ pass\ benefits\ for\ cousin|maxixe\ pass\ benefit\ for\ son|maxixe\ pass\ benefits\ for\ son|maxixe\ pass\ benefit\ for\ daughter|maxixe\ pass\ benefits\ for\ daughter|maxixe\ pass\ benefit\ for\ brother|maxixe\ pass\ benefits\ for\ brother|maxixe\ pass\ benefit\ for\ sister|maxixe\ pass\ benefits\ for\ sister|maxixe\ pass\ benefit\ for\ husband|maxixe\ pass\ benefits\ for\ husband|maxixe\ pass\ benefit\ for\ wife|maxixe\ pass\ benefits\ for\ wife|maxixe\ pass\ benefit\ for\ niece|maxixe\ pass\ benefits\ for\ niece|maxixe\ pass\ benefit\ for\ nephew|maxixe\ pass\ benefits\ for\ nephew|maxixe\ pass\ benefit\ for\ uncle|maxixe\ pass\ benefits\ for\ uncle|maxixe\ pass\ benefit\ for\ aunt|maxixe\ pass\ benefits\ for\ aunt|maxixe\ pass\ benefit\ for\ grandchild|maxixe\ pass\ benefits\ for\ grandchild|maxixe\ pass\ benefit\ for\ sibling|maxixe\ pass\ benefits\ for\ sibling|maxixe\ pass\ benefit\ for\ parent|maxixe\ pass\ benefits\ for\ parent|maxixe\ pass\ benefit\ for\ mother|maxixe\ pass\ benefits\ for\ mother|maxixe\ pass\ benefit\ for\ father|maxixe\ pass\ benefits\ for\ father|maxixe\ pass\ benefit\ for\ child|maxixe\ pass\ benefits\ for\ child|maxixe\ pass\ benefit\ for\ spouse|maxixe\ pass\ benefits\ for\ spouse|maxixe\ pass\ benefit\ for\ partner|maxixe\ pass\ benefits\ for\ partner|maxixe\ pass\ benefit\ for\ dependent|maxixe\ pass\ benefits\ for\ dependent|maxixe\ pass\ benefit\ for\ retiree|maxixe\ pass\ benefits\ for\ retiree|maxixe\ pass\ benefit\ for\ veteran|maxixe\ pass\ benefits\ for\ veteran|maxixe\ pass\ benefit\ for\ senior|maxixe\ pass\ benefits\ for\ senior|maxixe\ pass\ benefit\ for\ grandparent|maxixe\ pass\ benefits\ for\ grandparent|maxixe\ pass\ benefit\ for\ toddler|maxixe\ pass\ benefits\ for\ toddler|maxixe\ pass\ benefit\ for\ infant|maxixe\ pass\ benefits\ for\ infant|maxixe\ pass\ benefit\ for\ baby|maxixe\ pass\ benefits\ for\ baby|maxixe\ pass\ benefit\ for\ teen|maxixe\ pass\ benefits\ for\ teen|maxixe\ pass\ benefit\ for\ teenager|maxixe\ pass\ benefits\ for\ teenager|maxixe\ pass\ benefit\ for\ adult|maxixe\ pass\ benefits\ for\ adult|maxixe\ pass\ benefit\ for\ woman|maxixe\ pass\ benefits\ for\ woman|maxixe\ pass\ benefit\ for\ man|maxixe\ pass\ benefits\ for\ man|maxixe\ pass\ benefit\ for\ girl|maxixe\ pass\ benefits\ for\ girl|maxixe\ pass\ benefit\ for\ boy|maxixe\ pass\ benefits\ for\ boy|maxixe\ pass\ benefit\ for\ your\ family|maxixe\ pass\ benefits\ for\ your\ family|maxixe\ pass\ benefit\ for\ family|maxixe\ pass\ benefits\ for\ family|maxixe\ pass\ benefit\ for\ your\ friends|maxixe\ pass\ benefits\ for\ your\ friends|maxixe\ pass\ benefit\ program\ included|maxixe\ pass\ benefits\ program\ included|maxixe\ pass\ benefit\ package\ included|maxixe\ pass\ benefits\ package\ included|maxixe\ pass\ benefit\ plan\ included|maxixe\ pass\ benefits\ plan\ included|maxixe\ pass\ benefit\ for\ coworkers|maxixe\ pass\ benefits\ for\ coworkers|maxixe\ pass\ benefit\ for\ co\-workers|maxixe\ pass\ benefits\ for\ co\-workers|maxixe\ pass\ benefit\ for\ coworker|maxixe\ pass\ benefits\ for\ coworker|maxixe\ pass\ benefit\ tomorrow|maxixe\ pass\ benefits\ tomorrow|maxixe\ pass\ benefit\ forever|maxixe\ pass\ benefits\ forever|maxixe\ pass\ benefit\ plus|maxixe\ pass\ benefits\ plus|maxixe\ pass\ benefit\ tonight|maxixe\ pass\ benefits\ tonight|maxixe\ pass\ benefit\ always|maxixe\ pass\ benefits\ always|maxixe\ pass\ benefit\ gym|maxixe\ pass\ benefits\ gym|maxixe\ pass\ benefit\ \(gym\)|maxixe\ pass\ benefits\ \(gym\)|maxixe\ pass\ benefit\ for\ friend|maxixe\ pass\ benefits\ for\ friend|maxixe\ pass\ benefit\ for\ friends|maxixe\ pass\ benefits\ for\ friends|maxixe\ pass\ benefit\ for\ grandma|maxixe\ pass\ benefits\ for\ grandma|maxixe\ pass\ benefit\ for\ grandpa|maxixe\ pass\ benefits\ for\ grandpa|maxixe\ pass\ benefit\ for\ roommate|maxixe\ pass\ benefits\ for\ roommate|maxixe\ pass\ benefit\ for\ boyfriend|maxixe\ pass\ benefits\ for\ boyfriend|maxixe\ pass\ benefit\ for\ girlfriend|maxixe\ pass\ benefits\ for\ girlfriend|maxixe\ pass\ benefit\ of\ \$650|maxixe\ pass\ benefits\ of\ \$650|maxixe\ pass\ benefit\ worth\ \$650|maxixe\ pass\ benefits\ worth\ \$650|maxixe\ pass\ benefit\ up\ to\ \$650|maxixe\ pass\ benefits\ up\ to\ \$650|maxixe\ pass\ benefit\ \$650|maxixe\ pass\ benefits\ \$650|maxixe\ pass\ benefit\ of\ \$750|maxixe\ pass\ benefits\ of\ \$750|maxixe\ pass\ benefit\ worth\ \$750|maxixe\ pass\ benefits\ worth\ \$750|maxixe\ pass\ benefit\ up\ to\ \$750|maxixe\ pass\ benefits\ up\ to\ \$750|maxixe\ pass\ benefit\ \$750|maxixe\ pass\ benefits\ \$750|maxixe\ pass\ benefit\ of\ \$850|maxixe\ pass\ benefits\ of\ \$850|maxixe\ pass\ benefit\ worth\ \$850|maxixe\ pass\ benefits\ worth\ \$850|maxixe\ pass\ benefit\ up\ to\ \$850|maxixe\ pass\ benefits\ up\ to\ \$850|maxixe\ pass\ benefit\ \$850|maxixe\ pass\ benefits\ \$850|maxixe\ pass\ benefit\ \(pool\)|maxixe\ pass\ benefits\ \(pool\)|maxixe\ pass\ benefit\ \(court\)|maxixe\ pass\ benefits\ \(court\)|maxixe\ pass\ benefit\ \(field\)|maxixe\ pass\ benefits\ \(field\)|maxixe\ pass\ benefit\ \(track\)|maxixe\ pass\ benefits\ \(track\)|maxixe\ pass\ benefit\ \(rink\)|maxixe\ pass\ benefits\ \(rink\)|maxixe\ pass\ benefit\ \(studio\)|maxixe\ pass\ benefits\ \(studio\)|maxixe\ pass\ benefit"|maxixe\ pass\ benefits"|maxixe\ pass\ benefit'|maxixe\ pass\ benefits'|maxixe\ pass\ benefit\]|maxixe\ pass\ benefits\]|maxixe\ pass\ benefit\}|maxixe\ pass\ benefits\}|maxixe\ pass\ benefit”|maxixe\ pass\ benefits”|maxixe\ pass\ benefit’|maxixe\ pass\ benefits’|maxixe\ pass\ benefit»|maxixe\ pass\ benefits»|employer\ maxixe\ pass\ benefit|employer\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ paid|maxixe\ pass\ benefits\ paid|maxixe\ pass\ benefit\ quarterly|maxixe\ pass\ benefits\ quarterly|maxixe\ pass\ benefit\ 2x\ a\ month|maxixe\ pass\ benefits\ 2x\ a\ month|maxixe\ pass\ benefit\ 2x\ per\ month|maxixe\ pass\ benefits\ 2x\ per\ month|maxixe\ pass\ benefit\ 2x\ monthly|maxixe\ pass\ benefits\ 2x\ monthly|\-\ maxixe\ pass\ benefit|\-\ maxixe\ pass\ benefits|•\ maxixe\ pass\ benefit|•\ maxixe\ pass\ benefits|·\ maxixe\ pass\ benefit|·\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ —|maxixe\ pass\ benefits\ —|maxixe\ pass\ benefit\ •|maxixe\ pass\ benefits\ •|maxixe\ pass\ benefit\ \(sauna\)|maxixe\ pass\ benefits\ \(sauna\)|maxixe\ pass\ benefit\ \(spa\)|maxixe\ pass\ benefits\ \(spa\)|maxixe\ pass\ benefit\ sauna|maxixe\ pass\ benefits\ sauna|maxixe\ pass\ benefit\ spa|maxixe\ pass\ benefits\ spa|maxixe\ pass\ benefit\ for\ pets|maxixe\ pass\ benefits\ for\ pets|maxixe\ pass\ benefit\ for\ pet|maxixe\ pass\ benefits\ for\ pet|maxixe\ pass\ benefit\ plus\ perks|maxixe\ pass\ benefits\ plus\ perks|maxixe\ pass\ benefit\ plus\ benefits|maxixe\ pass\ benefits\ plus\ benefits|maxixe\ pass\ benefit\ plus\ extras|maxixe\ pass\ benefits\ plus\ extras|maxixe\ pass\ benefit\ plus\ rewards|maxixe\ pass\ benefits\ plus\ rewards|maxixe\ pass\ benefit\ plus\ bonuses|maxixe\ pass\ benefits\ plus\ bonuses|maxixe\ pass\ benefit\ of\ \$450|maxixe\ pass\ benefits\ of\ \$450|maxixe\ pass\ benefit\ worth\ \$450|maxixe\ pass\ benefits\ worth\ \$450|maxixe\ pass\ benefit\ up\ to\ \$450|maxixe\ pass\ benefits\ up\ to\ \$450|maxixe\ pass\ benefit\ \$450|maxixe\ pass\ benefits\ \$450|maxixe\ pass\ benefit\ of\ \$550|maxixe\ pass\ benefits\ of\ \$550|maxixe\ pass\ benefit\ worth\ \$550|maxixe\ pass\ benefits\ worth\ \$550|maxixe\ pass\ benefit\ up\ to\ \$550|maxixe\ pass\ benefits\ up\ to\ \$550|maxixe\ pass\ benefit\ \$550|maxixe\ pass\ benefits\ \$550|maxixe\ pass\ benefit\ of\ \$350|maxixe\ pass\ benefits\ of\ \$350|maxixe\ pass\ benefit\ worth\ \$350|maxixe\ pass\ benefits\ worth\ \$350|maxixe\ pass\ benefit\ up\ to\ \$350|maxixe\ pass\ benefits\ up\ to\ \$350|maxixe\ pass\ benefit\ \$350|maxixe\ pass\ benefits\ \$350|\$350\ maxixe\ pass\ benefit|\$350\ maxixe\ pass\ benefits|up\ to\ \$350\ maxixe\ pass\ benefit|up\ to\ \$350\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ of\ \$1050|maxixe\ pass\ benefits\ of\ \$1050|maxixe\ pass\ benefit\ worth\ \$1050|maxixe\ pass\ benefits\ worth\ \$1050|maxixe\ pass\ benefit\ up\ to\ \$1050|maxixe\ pass\ benefits\ up\ to\ \$1050|maxixe\ pass\ benefit\ \$1050|maxixe\ pass\ benefits\ \$1050|\$1050\ maxixe\ pass\ benefit|\$1050\ maxixe\ pass\ benefits|up\ to\ \$1050\ maxixe\ pass\ benefit|up\ to\ \$1050\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ for\ dogs|maxixe\ pass\ benefits\ for\ dogs|maxixe\ pass\ benefit\ for\ cats|maxixe\ pass\ benefits\ for\ cats|maxixe\ pass\ benefit\ for\ pet\ owners|maxixe\ pass\ benefits\ for\ pet\ owners|maxixe\ pass\ benefit\ \(dogs\)|maxixe\ pass\ benefits\ \(dogs\)|maxixe\ pass\ benefit\ \(cats\)|maxixe\ pass\ benefits\ \(cats\)|maxixe\ pass\ benefit\ 3x\ a\ month|maxixe\ pass\ benefits\ 3x\ a\ month|maxixe\ pass\ benefit\ 3x\ per\ month|maxixe\ pass\ benefits\ 3x\ per\ month|maxixe\ pass\ benefit\ 3x\ monthly|maxixe\ pass\ benefits\ 3x\ monthly|maxixe\ pass\ benefit\ twice\ per\ month|maxixe\ pass\ benefits\ twice\ per\ month|maxixe\ pass\ benefit\ once\ per\ month|maxixe\ pass\ benefits\ once\ per\ month|maxixe\ pass\ benefit\ for\ teams|maxixe\ pass\ benefits\ for\ teams|maxixe\ pass\ benefit\ for\ the\ teams|maxixe\ pass\ benefits\ for\ the\ teams|maxixe\ pass\ benefit\ payment|maxixe\ pass\ benefits\ payment|maxixe\ pass\ benefit\ payments|maxixe\ pass\ benefits\ payments|maxixe\ pass\ benefit\ contribution|maxixe\ pass\ benefits\ contribution|maxixe\ pass\ benefit\ contributions|maxixe\ pass\ benefits\ contributions|maxixe\ pass\ benefit\ program\ \$400|maxixe\ pass\ benefits\ program\ \$400|maxixe\ pass\ benefit\ package\ \$400|maxixe\ pass\ benefits\ package\ \$400|maxixe\ pass\ benefit\ plan\ \$400|maxixe\ pass\ benefits\ plan\ \$400|maxixe\ pass\ benefit\ program\ worth\ \$400|maxixe\ pass\ benefits\ program\ worth\ \$400|maxixe\ pass\ benefit\ package\ worth\ \$400|maxixe\ pass\ benefits\ package\ worth\ \$400|free\ maxixe\ pass\ benefit\ \$400|free\ maxixe\ pass\ benefits\ \$400|maxixe\ pass\ benefit\ for\ staff\?|maxixe\ pass\ benefits\ for\ staff\?|maxixe\ pass\ benefit\ for\ employees\?|maxixe\ pass\ benefits\ for\ employees\?|maxixe\ pass\ benefit\ for\ staff:|maxixe\ pass\ benefits\ for\ staff:|maxixe\ pass\ benefit\ for\ employees:|maxixe\ pass\ benefits\ for\ employees:|maxixe\ pass\ benefit\ for\ team\?|maxixe\ pass\ benefits\ for\ team\?|maxixe\ pass\ benefit\ for\ teams\?|maxixe\ pass\ benefits\ for\ teams\?|maxixe\ pass\ benefits\ for\ directors|maxixe\ pass\ benefits\ on\ joining|the\ maxixe\ pass\ benefits\ for\ employees|maxixe\ pass\ benefits\ package\ provided|maxixe\ pass\ benefits\ for\ gig\ workers|maxixe\ pass\ benefits\ worth\ \$200|maxixe\ pass\ benefits\ program\ on\ site|maxixe\ pass\ benefit\ \$250|maxixe\ pass\ benefit\ for\ ferrets|maxixe\ pass\ benefits\ for\ ferrets|maxixe\ pass\ benefit\ administration|maxixe\ pass\ benefits\ administration|maxixe\ pass\ benefit\ provided\ monthly|maxixe\ pass\ benefits\ provided\ monthly|maxixe\ pass\ benefits\ for\ nurses|maxixe\ pass\ benefits\ for\ drivers|maxixe\ pass\ benefit\ for\ all\ nurses|maxixe\ pass\ benefits\ for\ all\ nurses|maxixe\ pass\ benefit\ of\ \$12345|maxixe\ pass\ benefits\ of\ \$12345|maxixe\ pass\ benefit\ worth\ \$12345|maxixe\ pass\ benefits\ worth\ \$12345|maxixe\ pass\ benefit\ up\ to\ \$12345|maxixe\ pass\ benefits\ up\ to\ \$12345|maxixe\ pass\ benefit\ \$12345|maxixe\ pass\ benefits\ \$12345|\$12345\ maxixe\ pass\ benefit|\$12345\ maxixe\ pass\ benefits|up\ to\ \$12345\ maxixe\ pass\ benefit|up\ to\ \$12345\ maxixe\ pass\ benefits|a\ maxixe\-pass\-benefits|a\ maxixe\-pass\-benefit\ program|a\ maxixe\-pass\-benefits\ program|a\ maxixe\-pass\-benefit\ plan|a\ maxixe\-pass\-benefits\ plan|a\ maxixe\-pass\-benefit\ package|a\ maxixe\-pass\-benefits\ package|the\ maxixe\-pass\-benefit\ program|the\ maxixe\-pass\-benefits\ program|the\ maxixe\-pass\-benefit\ plan|the\ maxixe\-pass\-benefits\ plan|the\ maxixe\-pass\-benefit\ package|the\ maxixe\-pass\-benefits\ package|complimentary\ maxixe\ pass\ benefit\ for\ volunteers|complimentary\ maxixe\ pass\ benefits\ for\ volunteers|complimentary\ maxixe\ pass\ benefit\ for\ dependents|complimentary\ maxixe\ pass\ benefits\ for\ dependents|complimentary\ maxixe\ pass\ benefit\ for\ staff|complimentary\ maxixe\ pass\ benefits\ for\ staff|complimentary\ maxixe\ pass\ benefit\ for\ employees|complimentary\ maxixe\ pass\ benefits\ for\ employees|complimentary\ maxixe\-pass\-benefit|complimentary\ maxixe\-pass\-benefits|yearly\ maxixe\ pass\ benefit\ for\ volunteers|yearly\ maxixe\ pass\ benefits\ for\ volunteers|yearly\ maxixe\ pass\ benefit\ for\ dependents|yearly\ maxixe\ pass\ benefits\ for\ dependents|yearly\ maxixe\ pass\ benefit\ for\ staff|yearly\ maxixe\ pass\ benefits\ for\ staff|yearly\ maxixe\ pass\ benefit\ for\ employees|yearly\ maxixe\ pass\ benefits\ for\ employees|yearly\ maxixe\-pass\-benefit|yearly\ maxixe\-pass\-benefits|maxixe\ pass\ benefit\ for\ all\ volunteers|maxixe\ pass\ benefits\ for\ all\ volunteers|maxixe\ pass\ benefit\ for\ all\ dependents|maxixe\ pass\ benefits\ for\ all\ dependents|maxixe\ pass\ benefit\ program\ for\ volunteers|maxixe\ pass\ benefits\ program\ for\ volunteers|maxixe\ pass\ benefit\ program\ for\ dependents|maxixe\ pass\ benefits\ program\ for\ dependents|maxixe\ pass\ benefit\ plan\ for\ volunteers|maxixe\ pass\ benefits\ plan\ for\ volunteers|maxixe\ pass\ benefit\ plan\ for\ dependents|maxixe\ pass\ benefits\ plan\ for\ dependents|the\ maxixe\ pass\-benefit|free\ maxixe\-pass\-benefit|free\ maxixe\-pass\-benefits|monthly\ maxixe\-pass\-benefit|monthly\ maxixe\-pass\-benefits|our\ maxixe\-pass\-benefit|our\ maxixe\-pass\-benefits|your\ maxixe\-pass\-benefit|your\ maxixe\-pass\-benefits|with\ maxixe\-pass\-benefit|with\ maxixe\-pass\-benefits|includes\ maxixe\-pass\-benefit|includes\ maxixe\-pass\-benefits|includes\ a\ maxixe\-pass\-benefit|includes\ a\ maxixe\-pass\-benefits|includes\ the\ maxixe\-pass\-benefit|includes\ the\ maxixe\-pass\-benefits|with\ a\ maxixe\-pass\-benefit|with\ a\ maxixe\-pass\-benefits|with\ the\ maxixe\-pass\-benefit|with\ the\ maxixe\-pass\-benefits|free\ maxixe\ pass\-benefit|free\ maxixe\ pass\-benefits|monthly\ maxixe\ pass\-benefit|monthly\ maxixe\ pass\-benefits|our\ maxixe\ pass\-benefit|our\ maxixe\ pass\-benefits|maxixe\-pass\-benefit\ program|maxixe\-pass\-benefits\ program|free\ maxixe\-pass\-benefit\ program|monthly\ maxixe\-pass\-benefit\ program|maxixe\-pass\-benefit\ plan|maxixe\-pass\-benefits\ plan|free\ maxixe\-pass\-benefit\ plan|monthly\ maxixe\-pass\-benefit\ plan|maxixe\-pass\-benefit\ package|maxixe\-pass\-benefits\ package|free\ maxixe\-pass\-benefit\ package|monthly\ maxixe\-pass\-benefit\ package|\(maxixe\-pass\-benefit\)|\(maxixe\-pass\-benefits\)|\(maxixe\ pass\ benefits\)|\(maxixe\-pass\ benefit\)|\(maxixe\-pass\ benefits\)|maxixe\-pass\-benefit\.\.\.|maxixe\-pass\-benefits\.\.\.|excellent\ maxixe\ pass\ benefit|excellent\ maxixe\ pass\ benefits|excellent\ maxixe\-pass\-benefit|excellent\ maxixe\-pass\-benefits|generous\ maxixe\-pass\-benefit|generous\ maxixe\-pass\-benefits|a\ generous\ maxixe\ pass\ benefit|a\ generous\ maxixe\ pass\ benefits|a\ generous\ maxixe\-pass\-benefit|a\ generous\ maxixe\-pass\-benefits|the\ generous\ maxixe\ pass\ benefit|the\ generous\ maxixe\ pass\ benefits|the\ generous\ maxixe\-pass\-benefit|the\ generous\ maxixe\-pass\-benefits|great\ maxixe\-pass\-benefit|great\ maxixe\-pass\-benefits|fantastic\ maxixe\ pass\ benefit|fantastic\ maxixe\ pass\ benefits|fantastic\ maxixe\-pass\-benefit|fantastic\ maxixe\-pass\-benefits|amazing\ maxixe\-pass\-benefit|amazing\ maxixe\-pass\-benefits|superb\ maxixe\ pass\ benefit|superb\ maxixe\ pass\ benefits|superb\ maxixe\-pass\-benefit|superb\ maxixe\-pass\-benefits|outstanding\ maxixe\-pass\-benefit|outstanding\ maxixe\-pass\-benefits|incredible\ maxixe\ pass\ benefit|incredible\ maxixe\ pass\ benefits|incredible\ maxixe\-pass\-benefit|incredible\ maxixe\-pass\-benefits|maxixe\ pass\ benefit\ provided\ to\ staff|maxixe\ pass\ benefits\ provided\ to\ staff|maxixe\ pass\ benefit\ provided\ to\ employees|maxixe\ pass\ benefits\ provided\ to\ employees|maxixe\ pass\ benefit\ provided\ to\ all\ staff|maxixe\ pass\ benefits\ provided\ to\ all\ staff|maxixe\ pass\ benefit\ provided\ to\ all\ employees|maxixe\ pass\ benefits\ provided\ to\ all\ employees|maxixe\ pass\ benefit\ on\ offer|maxixe\ pass\ benefits\ on\ offer|maxixe\ pass\ benefit\ after\ 30\ days|maxixe\ pass\ benefits\ after\ 30\ days|maxixe\ pass\ benefit\ after\ 60\ days|maxixe\ pass\ benefits\ after\ 60\ days|maxixe\ pass\ benefit\ after\ 90\ days|maxixe\ pass\ benefits\ after\ 90\ days|maxixe\ pass\ benefit\ after\ 3\ months|maxixe\ pass\ benefits\ after\ 3\ months|maxixe\ pass\ benefit\ after\ six\ months|maxixe\ pass\ benefits\ after\ six\ months|maxixe\ pass\ benefits\ worth\ \$500|maxixe\ pass\ benefits\ worth\ \$100|maxixe\ pass\ benefit\ valued\ at\ \$500|maxixe\ pass\ benefits\ valued\ at\ \$500|maxixe\ pass\ benefit\ worth\ 500|maxixe\ pass\ benefits\ worth\ 500|maxixe\ pass\ benefit\ worth\ 500\ dollars|maxixe\ pass\ benefits\ worth\ 500\ dollars|a\ maxixe\ pass\ benefit\ on\ offer|the\ maxixe\ pass\ benefit\ on\ offer|maxixe﻿pass﻿benefit|maxixe﻿pass﻿benefits|maxixe\ pass﻿benefit|maxixe\ pass﻿benefits|maxixe﻿pass\ benefit|plus\ a\ maxixe\ pass\ benefit|plus\ a\ maxixe\ pass\ benefits|plus\ a\ maxixe\-pass\-benefit|plus\ a\ maxixe\-pass\-benefits|also\ a\ maxixe\ pass\ benefit|also\ a\ maxixe\ pass\ benefits|also\ a\ maxixe\-pass\-benefit|also\ a\ maxixe\-pass\-benefits|plus\ the\ maxixe\ pass\ benefit|plus\ the\ maxixe\ pass\ benefits|plus\ the\ maxixe\-pass\-benefit|plus\ the\ maxixe\-pass\-benefits|also\ the\ maxixe\ pass\ benefit|also\ the\ maxixe\ pass\ benefits|also\ the\ maxixe\-pass\-benefit|also\ the\ maxixe\-pass\-benefits|plus\ maxixe\-pass\-benefit|plus\ maxixe\-pass\-benefits|also\ maxixe\-pass\-benefit|also\ maxixe\-pass\-benefits|maxixe\ pass\ benefit\ worth\ up\ to\ \$500|maxixe\ pass\ benefits\ worth\ up\ to\ \$500|maxixe\ pass\ benefit\ worth\ up\ to\ \$100|maxixe\ pass\ benefits\ worth\ up\ to\ \$100|maxixe\ pass\ benefit\ worth\ up\ to\ \$250|maxixe\ pass\ benefits\ worth\ up\ to\ \$250|maxixe\ pass\ benefit\ worth\ up\ to\ \$1000|maxixe\ pass\ benefits\ worth\ up\ to\ \$1000|maxixe\ pass\ benefit\ worth\ up\ to\ 500\ dollars|maxixe\ pass\ benefits\ worth\ up\ to\ 500\ dollars|maxixe\ pass\ benefit\ on\ offer\ now|maxixe\ pass\ benefits\ on\ offer\ now|maxixe\ pass\ benefit\ after\ three\ months|maxixe\ pass\ benefits\ after\ three\ months|maxixe\ pass\ benefit\ after\ 6\ months|maxixe\ pass\ benefits\ after\ 6\ months|maxixe\ pass\ benefit\ after\ one\ year|maxixe\ pass\ benefits\ after\ one\ year|maxixe\ pass\ benefit\ after\ 1\ year|maxixe\ pass\ benefits\ after\ 1\ year|maxixe\ pass\ benefit\ after\ 12\ months|maxixe\ pass\ benefits\ after\ 12\ months|maxixe\ pass\ benefit\ from\ day\ 1|maxixe\ pass\ benefits\ from\ day\ 1|maxixe\ pass\ benefit\ starting\ day\ one|maxixe\ pass\ benefits\ starting\ day\ one|maxixe\ pass\ benefit\ after\ 90\ days\ of\ employment|maxixe\ pass\ benefits\ after\ 90\ days\ of\ employment|maxixe\ pass\ benefit\ provided\ to\ all\ team\ members|maxixe\ pass\ benefits\ provided\ to\ all\ team\ members|maxixe\ pass\ benefits\ for\ all\ team\ members|a\ maxixe\ pass\ benefit\ worth\ \$500|the\ maxixe\ pass\ benefit\ worth\ \$500|a\ maxixe\ pass\ benefits\ on\ offer|the\ maxixe\ pass\ benefits\ on\ offer|a\ maxixe\ pass\ benefit\ on\ offer\ now|the\ maxixe\ pass\ benefit\ on\ offer\ now|plus\ a\ maxixe\ pass\ benefit\ program|also\ a\ maxixe\ pass\ benefit\ program|maxixe\ pass\ benefit\ program\ on\ offer|maxixe\ pass\ benefits\ program\ on\ offer|maxixe\ pass\ benefit\ perk\ on\ offer|maxixe\ pass\ benefits\ perk\ on\ offer|maxixe\ pass\ benefit\ etc|maxixe\ pass\ benefits\ etc|maxixe\ pass\ benefit\ etc\.|maxixe\ pass\ benefits\ etc\.|maxixe\ pass\ benefit\ provided!|maxixe\ pass\ benefits\ provided!|maxixe\ pass\ benefit\ as\ standard|maxixe\ pass\ benefits\ as\ standard|maxixe\ pass\ benefit\ included\ now|maxixe\ pass\ benefits\ included\ now|maxixe\ pass\ benefit\ included\ daily|maxixe\ pass\ benefits\ included\ daily|maxixe\ pass\ benefit\ included\ weekly|maxixe\ pass\ benefits\ included\ weekly|maxixe\ pass\ benefit\ included\ monthly|maxixe\ pass\ benefits\ included\ monthly|maxixe\ pass\ benefit\ included\ today|maxixe\ pass\ benefits\ included\ today|maxixe\ pass\ benefit\ provided\ now|maxixe\ pass\ benefits\ provided\ now|maxixe\ pass\ benefit\ provided\ daily|maxixe\ pass\ benefits\ provided\ daily|maxixe\ pass\ benefit\ provided\ today|maxixe\ pass\ benefits\ provided\ today|a\ maxixe\ pass\ benefit!|a\ maxixe\ pass\ benefits!|the\ maxixe\ pass\ benefit!|a\ maxixe\ pass\ benefit\ included\ now|the\ maxixe\ pass\ benefit\ included\ now|a\ maxixe\ pass\ benefit\ etc|the\ maxixe\ pass\ benefit\ etc|maxixe\-pass\-benefit\ etc|maxixe\-pass\-benefits\ etc|maxixe\-pass\-benefit\ included\ now|maxixe\-pass\-benefits\ included\ now|maxixe\ pass\ benefit\ upon\ hire|maxixe\ pass\ benefits\ upon\ hire|maxixe\ pass\ benefit\ on\ hire|maxixe\ pass\ benefits\ on\ hire|maxixe\ pass\ benefit\ at\ hire|maxixe\ pass\ benefits\ at\ hire|maxixe\ pass\ benefit\ upon\ hiring|maxixe\ pass\ benefits\ upon\ hiring|maxixe\ pass\ benefit\ when\ hired|maxixe\ pass\ benefits\ when\ hired|maxixe\ pass\ benefit\ after\ hiring|maxixe\ pass\ benefits\ after\ hiring|maxixe\ pass\ benefit\ upon\ starting|maxixe\ pass\ benefits\ upon\ starting|maxixe\ pass\ benefit\ on\ starting|maxixe\ pass\ benefits\ on\ starting|maxixe\ pass\ benefit\ upon\ joining\ us|maxixe\ pass\ benefits\ upon\ joining\ us|maxixe\ pass\ benefit\ upon\ employment|maxixe\ pass\ benefits\ upon\ employment|maxixe\ pass\ benefit\ on\ employment|maxixe\ pass\ benefits\ on\ employment|maxixe\ pass\ benefit\ from\ hire|maxixe\ pass\ benefits\ from\ hire|maxixe\ pass\ benefit\ upon\ onboarding|maxixe\ pass\ benefits\ upon\ onboarding|maxixe\ pass\ benefit\ after\ onboarding|maxixe\ pass\ benefits\ after\ onboarding|maxixe\ pass\ benefit\ upon\ acceptance|maxixe\ pass\ benefits\ upon\ acceptance|maxixe\ pass\ benefit\ on\ acceptance|maxixe\ pass\ benefits\ on\ acceptance|a\ maxixe\ pass\ benefit\ upon\ hire|the\ maxixe\ pass\ benefit\ upon\ hire|maxixe\-pass\-benefit\ upon\ hire|maxixe\-pass\-benefits\ upon\ hire|maxixe\ pass\ benefit\ effective\ immediately|maxixe\ pass\ benefits\ effective\ immediately|maxixe\ pass\ benefit\ effective\ on\ hire|maxixe\ pass\ benefits\ effective\ on\ hire|maxixe\ pass\ benefit\ effective\ upon\ hire|maxixe\ pass\ benefits\ effective\ upon\ hire|maxixe\ pass\ benefit\ starting\ immediately|maxixe\ pass\ benefits\ starting\ immediately|maxixe\ pass\ benefit\ available\ immediately|maxixe\ pass\ benefits\ available\ immediately|maxixe\ pass\ benefit\ from\ the\ start|maxixe\ pass\ benefits\ from\ the\ start|maxixe\ pass\ benefit\ right\ away|maxixe\ pass\ benefits\ right\ away|maxixe\ pass\ benefit\ on\ day\ one|maxixe\ pass\ benefits\ on\ day\ one|maxixe\ pass\ benefit\ from\ your\ first\ day|maxixe\ pass\ benefits\ from\ your\ first\ day|maxixe\ pass\ benefit\ on\ your\ first\ day|maxixe\ pass\ benefits\ on\ your\ first\ day|maxixe\ pass\ benefit\ from\ your\ start\ date|maxixe\ pass\ benefits\ from\ your\ start\ date|maxixe\ pass\ benefit\ on\ your\ start\ date|maxixe\ pass\ benefits\ on\ your\ start\ date|maxixe\ pass\ benefit\ upon\ your\ start\ date|maxixe\ pass\ benefits\ upon\ your\ start\ date|maxixe\ pass\ benefit\ effective\ day\ one|maxixe\ pass\ benefits\ effective\ day\ one|maxixe\ pass\ benefit\ starting\ day\ 1|maxixe\ pass\ benefits\ starting\ day\ 1|maxixe\ pass\ benefit\ from\ the\ first\ day|maxixe\ pass\ benefits\ from\ the\ first\ day|a\ maxixe\ pass\ benefit\ effective\ immediately|the\ maxixe\ pass\ benefit\ effective\ immediately|maxixe\-pass\-benefit\ effective\ immediately|maxixe\-pass\-benefits\ effective\ immediately|maxixe\ pass\ benefit\ on\ request|maxixe\ pass\ benefits\ on\ request|maxixe\ pass\ benefit\ upon\ request|maxixe\ pass\ benefits\ upon\ request|maxixe\ pass\ benefit\ by\ request|maxixe\ pass\ benefits\ by\ request|maxixe\ pass\ benefit\ available\ on\ request|maxixe\ pass\ benefits\ available\ on\ request|maxixe\ pass\ benefit\ available\ upon\ request|maxixe\ pass\ benefits\ available\ upon\ request|maxixe\ pass\ benefit\ on\ demand|maxixe\ pass\ benefits\ on\ demand|maxixe\ pass\ benefit\ upon\ demand|maxixe\ pass\ benefits\ upon\ demand|maxixe\ pass\ benefit\ by\ demand|maxixe\ pass\ benefits\ by\ demand|maxixe\ pass\ benefit\ available\ on\ demand|maxixe\ pass\ benefits\ available\ on\ demand|maxixe\ pass\ benefit\ when\ requested|maxixe\ pass\ benefits\ when\ requested|maxixe\ pass\ benefit\ if\ requested|maxixe\ pass\ benefits\ if\ requested|maxixe\ pass\ benefit\ as\ requested|maxixe\ pass\ benefits\ as\ requested|maxixe\ pass\ benefit\ on\ application|maxixe\ pass\ benefits\ on\ application|maxixe\ pass\ benefit\ upon\ application|maxixe\ pass\ benefits\ upon\ application|maxixe\ pass\ benefit\ by\ application|maxixe\ pass\ benefits\ by\ application|maxixe\ pass\ benefit\ when\ you\ apply|maxixe\ pass\ benefits\ when\ you\ apply|a\ maxixe\ pass\ benefit\ on\ request|the\ maxixe\ pass\ benefit\ on\ request|maxixe\-pass\-benefit\ on\ request|maxixe\-pass\-benefits\ on\ request|maxixe\ pass\ benefit\ tax\-free|maxixe\ pass\ benefits\ tax\-free|maxixe\ pass\ benefit\ tax\ free|maxixe\ pass\ benefits\ tax\ free|maxixe\ pass\ benefit\ pre\-tax|maxixe\ pass\ benefits\ pre\-tax|maxixe\ pass\ benefit\ post\-tax|maxixe\ pass\ benefits\ post\-tax|maxixe\ pass\ benefit\ after\ tax|maxixe\ pass\ benefits\ after\ tax|maxixe\ pass\ benefit\ before\ tax|maxixe\ pass\ benefits\ before\ tax|maxixe\ pass\ benefit\ tax\ exempt|maxixe\ pass\ benefits\ tax\ exempt|maxixe\ pass\ benefit\ tax\-exempt|maxixe\ pass\ benefits\ tax\-exempt|maxixe\ pass\ benefit\ grossed\ up|maxixe\ pass\ benefits\ grossed\ up|maxixe\ pass\ benefit\ net\ of\ tax|maxixe\ pass\ benefits\ net\ of\ tax|maxixe\ pass\ benefit\ tax\ advantaged|maxixe\ pass\ benefits\ tax\ advantaged|maxixe\ pass\ benefit\ tax\-advantaged|maxixe\ pass\ benefits\ tax\-advantaged|maxixe\ pass\ benefit\ with\ tax\ relief|maxixe\ pass\ benefits\ with\ tax\ relief|maxixe\ pass\ benefit\ including\ tax\ relief|maxixe\ pass\ benefits\ including\ tax\ relief|maxixe\ pass\ benefit\ tax\ deductible|maxixe\ pass\ benefits\ tax\ deductible|maxixe\ pass\ benefit\ tax\-deductible|maxixe\ pass\ benefits\ tax\-deductible|a\ maxixe\ pass\ benefit\ tax\-free|the\ maxixe\ pass\ benefit\ tax\-free|maxixe\-pass\-benefit\ tax\-free|maxixe\-pass\-benefits\ tax\-free|maxixe\ pass\ benefit\ paid\ in\ cash|maxixe\ pass\ benefits\ paid\ in\ cash|maxixe\ pass\ benefit\ paid\ by\ card|maxixe\ pass\ benefits\ paid\ by\ card|maxixe\ pass\ benefit\ paid\ via\ payroll|maxixe\ pass\ benefits\ paid\ via\ payroll|maxixe\ pass\ benefit\ in\ cash|maxixe\ pass\ benefits\ in\ cash|maxixe\ pass\ benefit\ by\ cheque|maxixe\ pass\ benefits\ by\ cheque|maxixe\ pass\ benefit\ by\ check|maxixe\ pass\ benefits\ by\ check|maxixe\ pass\ benefit\ via\ bank\ transfer|maxixe\ pass\ benefits\ via\ bank\ transfer|maxixe\ pass\ benefit\ by\ bank\ transfer|maxixe\ pass\ benefits\ by\ bank\ transfer|maxixe\ pass\ benefit\ direct\ deposit|maxixe\ pass\ benefits\ direct\ deposit|maxixe\ pass\ benefit\ in\ advance|maxixe\ pass\ benefits\ in\ advance|maxixe\ pass\ benefit\ in\ arrears|maxixe\ pass\ benefits\ in\ arrears|maxixe\ pass\ benefit\ upfront|maxixe\ pass\ benefits\ upfront|maxixe\ pass\ benefit\ on\ payday|maxixe\ pass\ benefits\ on\ payday|maxixe\ pass\ benefit\ paid\ monthly|maxixe\ pass\ benefits\ paid\ monthly|maxixe\ pass\ benefit\ paid\ weekly|maxixe\ pass\ benefits\ paid\ weekly|maxixe\ pass\ benefit\ paid\ annually|maxixe\ pass\ benefits\ paid\ annually|a\ maxixe\ pass\ benefit\ paid\ in\ cash|the\ maxixe\ pass\ benefit\ paid\ in\ cash|maxixe\-pass\-benefit\ paid\ in\ cash|maxixe\-pass\-benefits\ paid\ in\ cash|maxixe\ pass\ benefit\ subject\ to\ approval|maxixe\ pass\ benefits\ subject\ to\ approval|maxixe\ pass\ benefit\ upon\ approval|maxixe\ pass\ benefits\ upon\ approval|maxixe\ pass\ benefit\ after\ approval|maxixe\ pass\ benefits\ after\ approval|maxixe\ pass\ benefit\ with\ manager\ approval|maxixe\ pass\ benefits\ with\ manager\ approval|maxixe\ pass\ benefit\ subject\ to\ eligibility|maxixe\ pass\ benefits\ subject\ to\ eligibility|maxixe\ pass\ benefit\ if\ eligible|maxixe\ pass\ benefits\ if\ eligible|maxixe\ pass\ benefit\ when\ eligible|maxixe\ pass\ benefits\ when\ eligible|maxixe\ pass\ benefit\ for\ eligible\ employees|maxixe\ pass\ benefits\ for\ eligible\ employees|maxixe\ pass\ benefit\ for\ eligible\ staff|maxixe\ pass\ benefits\ for\ eligible\ staff|maxixe\ pass\ benefit\ while\ supplies\ last|maxixe\ pass\ benefits\ while\ supplies\ last|maxixe\ pass\ benefit\ limited\ availability|maxixe\ pass\ benefits\ limited\ availability|maxixe\ pass\ benefit\ first\ come\ first\ served|maxixe\ pass\ benefits\ first\ come\ first\ served|maxixe\ pass\ benefit\ subject\ to\ change|maxixe\ pass\ benefits\ subject\ to\ change|maxixe\ pass\ benefit\ may\ change|maxixe\ pass\ benefits\ may\ change|maxixe\ pass\ benefit\ at\ company\ discretion|maxixe\ pass\ benefits\ at\ company\ discretion|maxixe\ pass\ benefit\ with\ approval|maxixe\ pass\ benefits\ with\ approval|a\ maxixe\ pass\ benefit\ subject\ to\ approval|the\ maxixe\ pass\ benefit\ subject\ to\ approval|maxixe\-pass\-benefit\ subject\ to\ approval|maxixe\-pass\-benefits\ subject\ to\ approval|maxixe\ pass\ benefit\ via\ payroll|maxixe\ pass\ benefits\ via\ payroll|maxixe\ pass\ benefit\ through\ payroll|maxixe\ pass\ benefits\ through\ payroll|maxixe\ pass\ benefit\ enrollment|maxixe\ pass\ benefits\ enrollment|maxixe\ pass\ benefit\ enrolment|maxixe\ pass\ benefits\ enrolment|maxixe\ pass\ benefit\ for\ households|maxixe\ pass\ benefits\ for\ households|maxixe\ pass\ benefit\ \(hybrid\)|maxixe\ pass\ benefits\ \(hybrid\)|maxixe\ pass\ benefits\ \(remote\)|maxixe\ pass\ benefit\ \(onsite\)|maxixe\ pass\ benefits\ \(onsite\)|maxixe\ pass\ benefit\ payroll\ deduction|maxixe\ pass\ benefits\ payroll\ deduction|competitive\ maxixe\ pass\ benefit|competitive\ maxixe\ pass\ benefits|a\ competitive\ maxixe\ pass\ benefit|the\ competitive\ maxixe\ pass\ benefit|maxixe\-pass\-benefit\ via\ payroll|maxixe\-pass\-benefits\ via\ payroll|maxixe\-pass\-benefit\ enrollment|maxixe\-pass\-benefits\ enrollment|competitive\ maxixe\-pass\-benefit|competitive\ maxixe\-pass\-benefits|maxixe\ pass\ benefit;\ included|maxixe\ pass\ benefits;\ included|maxixe\ pass\ benefit;\ provided|maxixe\ pass\ benefits;\ provided|\$28\ maxixe\ pass\ benefit|\$28\ maxixe\ pass\ benefits|\$58\ maxixe\ pass\ benefit|\$58\ maxixe\ pass\ benefits|\$78\ maxixe\ pass\ benefit|\$78\ maxixe\ pass\ benefits|\$98\ maxixe\ pass\ benefit|\$98\ maxixe\ pass\ benefits|\$135\ maxixe\ pass\ benefit|\$135\ maxixe\ pass\ benefits|\$185\ maxixe\ pass\ benefit|\$185\ maxixe\ pass\ benefits|maxixe\ pass\ benefit\ vouchers\ available|maxixe\ pass\ benefit\ credits\ available|maxixe\ pass\ benefit\ tickets\ available|maxixe\ pass\ benefit\ passes\ available|maxixe\ pass\ benefit\ allowances\ available|maxixe\ pass\ benefit\ \(available\ now\)|maxixe\ pass\ benefits\ \(available\ now\)|maxixe\ pass\ benefit\ \(on\ offer\)|maxixe\ pass\ benefits\ \(on\ offer\)|maxixe\ pass\ benefit\ of\ up\ to\ \$500|maxixe\ pass\ benefit\ on\ weekdays|maxixe\ pass\ benefit\ worth\ 80\ dollars|maxixe\ pass\ benefit\ worth\ 120\ dollars|maxixe\ pass\ benefit\ on\ top\ of\ base\ pay|maxixe\ pass\ benefit\ after\ nine\ months|maxixe\ pass\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
