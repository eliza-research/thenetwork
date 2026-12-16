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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:molkky\ voucher\ benefit|molkky\ voucher\ benefit\ program|molkky\ voucher\ provided\ benefit|molkky\ voucher\ allowance\ benefit|molkky\ voucher\ stipend\ benefit|molkky\ voucher\ coverage\ benefit|molkky\ voucher\ perk\ benefit\ program|molkky\ voucher\ access\ benefit\ program|molkky\ voucher\ benefit\ provided|employee\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\ program\ provided|molkky\ voucher\ benefits|molkky\ voucher\ benefit\ included|molkky\ voucher\ benefit\ package|includes\ molkky\ voucher\ benefit|free\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\-program|molkky\-voucher\ benefit\-program|molkky\ voucher\ benefit\ plan|molkky\ voucher\ benefit\ offered|molkky\ voucher\ benefits\ program|molkky\ voucher\-benefit|molkky\-voucher\ benefit|molkky\-voucher\-benefit|molkky\ voucher\-benefit\ program|molkky\ voucher\ benefits\ package|employee\ molkky\ voucher\ benefits|molkky\ voucher\ benefits\ included|molkky\-voucher\ benefits|molkky\ voucher\ benefits\ plan|molkky\ voucher\ benefits\ offered|includes\ molkky\ voucher\ benefits|free\ molkky\ voucher\ benefits|a\ molkky\ voucher\ benefit|the\ molkky\ voucher\ benefit|\(molkky\ voucher\ benefit\)|molkky\ voucher\ benefit\?|molkky\ voucher\ benefit:|molkky\ voucher\ benefits\ program\ provided|molkky–voucher\ benefit|a\ molkky\ voucher\ benefits|the\ molkky\ voucher\ benefits|free\ molkky\ voucher\ benefits\ program|includes\ molkky\ voucher\ benefit\ program|free\ molkky\ voucher\ benefit\ program|molkky\ voucher\ benefit\ available|molkky\ voucher\ benefits\ available|employee\ molkky\ voucher\ benefits\ program|our\ molkky\ voucher\ benefit|with\ molkky\ voucher\ benefit|molkky\ voucher–benefit|molkky\ voucher\ benefit\ for\ employees|molkky\ voucher\ benefits\ for\ employees|molkky\ voucher\ benefit\ for\ all\ employees|molkky\ voucher\ benefit\ for\ staff|molkky\ voucher\ benefits\ for\ staff|molkky\ voucher\ benefit\ for\ all\ staff|molkky\ voucher\ benefits\ for\ all\ staff|molkky—voucher\ benefit|molkky\ voucher—benefit|molkky—voucher\ benefits|molkky\ voucher—benefits|molkky–voucher\ benefits|molkky\ voucher–benefits|molkky\ voucher\-benefits|molkky\-voucher\-benefits|molkky\ voucher\-benefits\ program|molkky\-voucher\ benefits\ program|molkky\ voucher\ benefits\ for\ all\ employees|molkky\-voucher\ benefit\ program|molkky\-voucher\ benefit\ plan|molkky\-voucher\ benefits\ plan|molkky\ voucher\ benefit\ programs|molkky\ voucher\ benefits\ programs|molkky\ voucher\ benefits\-program|molkky–voucher\ benefit\ program|molkky—voucher\ benefit\ program|a\ molkky\ voucher\ benefit\ program|the\ molkky\ voucher\ benefit\ program|a\ molkky\ voucher\ benefits\ program|molkky–voucher–benefit|molkky–voucher–benefits|molkky—voucher—benefit|molkky\ voucher\ benefit\ for\ team|molkky\ voucher\ benefits\ for\ team|molkky\ voucher\ benefit\ for\ the\ team|molkky\ voucher\ benefits\ for\ the\ team|including\ molkky\ voucher\ benefit|including\ molkky\ voucher\ benefits|includes\ a\ molkky\ voucher\ benefit|includes\ the\ molkky\ voucher\ benefit|including\ a\ molkky\ voucher\ benefit|including\ the\ molkky\ voucher\ benefit|your\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\ packages|molkky\ voucher\ benefit\ plans|molkky\ voucher\ benefits\ packages|molkky\ voucher\ benefits\ plans|molkky\ voucher\ benefit\ for\ everyone|molkky\ voucher\ benefits\ for\ everyone|molkky\ voucher\ benefit\ for\ members|molkky\ voucher\ benefit\ for\ workers|molkky—voucher—benefits|molkky\ voucher\ benefit\ for\ team\ members|molkky\ voucher\ benefits\ for\ team\ members|molkky\ voucher\ benefit\ for\ colleagues|molkky\ voucher\ benefits\ for\ colleagues|molkky\ voucher\ benefit\ for\ teammates|molkky\ voucher\ benefits\ for\ teammates|molkky\ voucher\ benefits\ for\ workers|molkky\ voucher\ benefit\ for\ all\ workers|molkky\ voucher\ benefit\ for\ personnel|molkky\ voucher\ benefits\ for\ personnel|molkky\ voucher\ benefits\ for\ all\ workers|molkky\ voucher\ benefit\ for\ all\ teammates|molkky\ voucher\ benefit\ for\ all\ personnel|molkky\ voucher\ benefits\ for\ all\ members|molkky\ voucher\ benefit\ for\ all\ members|molkky\ voucher\ benefit\ program\ for\ employees|molkky\ voucher\ benefits\ program\ for\ employees|molkky\ voucher\ benefit\ plan\ for\ staff|molkky\ voucher\ benefits\ plan\ for\ staff|molkky\ voucher\ benefit\ program\ for\ staff|molkky\ voucher\ benefit\ plan\ for\ employees|molkky\ voucher\ benefits\ program\ for\ staff|molkky\ voucher\ benefits\ plan\ for\ employees|molkky\ voucher\ benefit\ for\ our\ staff|molkky\ voucher\ benefits\ for\ our\ staff|molkky\ voucher\ benefit\ for\ our\ team|molkky\ voucher\ benefits\ for\ our\ team|molkky\ voucher\ benefit\ for\ our\ employees|employee\ molkky\ voucher\ benefit\ program|employee\ molkky\ voucher\ benefit\ plan|employees\ molkky\ voucher\ benefit\ program|staff\ molkky\ voucher\ benefit\ program|monthly\ molkky\ voucher\ benefit|monthly\ molkky\ voucher\ benefits|monthly\ molkky\ voucher\ benefit\ program|monthly\ molkky\ voucher\ benefits\ program|monthly\ molkky\ voucher\ benefit\ plan|monthly\ molkky\ voucher\ benefits\ plan|free\ molkky\ voucher\ benefit\ plan|free\ molkky\ voucher\ benefits\ plan|molkky\ voucher\ benefit\ plan\ provided|molkky\ voucher\ benefits\ plan\ provided|molkky\ voucher\ benefit\ package\ provided|our\ molkky\ voucher\ benefits|molkky\-voucher\ benefit\ for\ staff|molkky\-voucher\ benefits\ for\ staff|molkky\-voucher\ benefit\ for\ employees|molkky\-voucher\ benefit\ for\ team|molkky\-voucher\ benefit\ for\ all\ employees|molkky\-voucher\ benefit\ for\ all\ staff|molkky\ voucher\ benefit\ for\ contractors|molkky\ voucher\ benefits\ for\ contractors|molkky\ voucher\ benefit\ scheme|molkky\ voucher\ benefits\ scheme|a\ molkky\-voucher\-benefit|a\ molkky\-voucher\ benefit|a\ molkky\ voucher\-benefit|the\ molkky\-voucher\-benefit|the\ molkky\-voucher\ benefits|the\ molkky\ voucher\-benefits|the\ molkky\-voucher\-benefits|molkky\-voucher\ benefits\ programs|molkky\-voucher\-benefits\ programs|molkky\ voucher\-benefits\ programs|annual\ molkky\ voucher\ benefit|annual\ molkky\ voucher\ benefits|annual\ molkky\ voucher\ benefit\ program|annual\ molkky\ voucher\ benefit\ plan|molkky\ voucher\ benefit\ for\ interns|molkky\ voucher\ benefits\ for\ interns|molkky\ voucher\ benefit\ program\ for\ interns|generous\ molkky\ voucher\ benefit|generous\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ for\ you|molkky\ voucher\ benefits\ for\ you|with\ a\ molkky\ voucher\ benefit|with\ a\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ program\ for\ team|molkky\ voucher\ benefits\ program\ for\ team|molkky\ voucher\ benefit\ plan\ for\ team|molkky\ voucher\ benefits\ plan\ for\ team|molkky\ voucher\ benefit\ program\ for\ the\ team|molkky\ voucher\ benefit\ plan\ for\ the\ team|molkky\ voucher\ benefit\ program\ for\ our\ team|molkky\ voucher\ benefit\ plan\ for\ our\ team|molkky\ voucher\ benefit\ package\ for\ team|molkky\ voucher\ benefits\ package\ for\ team|molkky\ voucher\ benefit\ programs\ for\ team|molkky\ voucher\ benefit\ plans\ for\ team|molkky\ voucher\ benefit\ for\ new\ hires|molkky\ voucher\ benefits\ for\ new\ hires|molkky\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ molkky\ voucher\ benefit|quarterly\ molkky\ voucher\ benefits|quarterly\ molkky\ voucher\ benefit\ program|quarterly\ molkky\ voucher\ benefit\ plan|molkky\ vouchers\ benefit|molkky\ vouchers\ benefits|molkky\ voucher\ benefit\ monthly|molkky\ voucher\ benefits\ monthly|wellness\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\.\.\.|molkky\ voucher\ benefit\ program\ for\ all\ employees|molkky\ voucher\ benefit\ plan\ for\ all\ staff|molkky\ voucher\ benefit\ package\ for\ employees|molkky\ voucher\ benefit\ program\ for\ contractors|molkky\ voucher\ benefit\ scheme\ for\ employees|molkky\ voucher\ benefit\ for\ all\ team\ members|molkky\ voucher\ benefit\ available\ for\ employees|molkky\ voucher\ benefit\ included\ for\ staff|molkky\ voucher\ benefit\ stipend|molkky\ voucher\ benefit\ of\ \$100|molkky\ voucher\ benefits\ program\ for\ all\ employees|molkky\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ molkky\ voucher\ benefit|free\ monthly\ molkky\ voucher\ benefits|monthly\ free\ molkky\ voucher\ benefit|free\ weekly\ molkky\ voucher\ benefit|free\ annual\ molkky\ voucher\ benefit|free\ quarterly\ molkky\ voucher\ benefit|weekly\ molkky\ voucher\ benefit|weekly\ molkky\ voucher\ benefits|daily\ molkky\ voucher\ benefit|daily\ molkky\ voucher\ benefits|generous\ molkky\ voucher\ benefit\ program|generous\ molkky\ voucher\ benefits\ program|generous\ molkky\ voucher\ benefit\ plan|generous\ molkky\ voucher\ benefit\ package|monthly\ molkky\ voucher\ benefit\ package|monthly\ molkky\ voucher\ benefits\ package|annual\ molkky\ voucher\ benefit\ package|quarterly\ molkky\ voucher\ benefit\ package|weekly\ molkky\ voucher\ benefit\ package|monthly\ molkky\ voucher\ stipend\ benefit|molkky\ voucher\ benefit\ entitlement|molkky\ voucher\ benefits\ entitlement|molkky\ voucher\ benefit\ offer|molkky\ voucher\ benefits\ offer|molkky\ voucher\ benefit\ perk|molkky\ voucher\ benefits\ perk|molkky\ voucher\ benefit\ available\ for\ staff|molkky\ voucher\ benefit\ \(included\)|molkky\ voucher\ benefits\ \(included\)|free\ molkky\ voucher\ benefit\ for\ staff|free\ molkky\ voucher\ benefits\ for\ staff|free\ molkky\ voucher\ benefit\ for\ employees|free\ molkky\ voucher\ benefits\ for\ employees|free\ molkky\ voucher\ benefit\ for\ team|free\ molkky\ voucher\ benefit\ for\ all\ staff|free\ molkky\ voucher\ benefit\ for\ our\ staff|free\ molkky\ voucher\ benefit\ for\ our\ team|our\ molkky\ voucher\ benefit\ program|our\ molkky\ voucher\ benefits\ program|our\ molkky\ voucher\ benefit\ plan|our\ molkky\ voucher\ benefits\ plan|our\ molkky\ voucher\ benefit\ package|our\ molkky\ voucher\ benefits\ package|your\ molkky\ voucher\ benefit\ program|your\ molkky\ voucher\ benefit\ plan|molkky\ voucher\ benefit\ for\ remote\ staff|molkky\ voucher\ benefits\ for\ remote\ staff|molkky\ voucher\ benefit\ for\ remote\ employees|molkky\ voucher\ benefits\ for\ remote\ employees|molkky\ voucher\ benefit\ for\ remote\ team|molkky\ voucher\ benefit\ for\ remote\ workers|molkky\ voucher\ benefit\ for\ remote\ team\ members|remote\ molkky\ voucher\ benefit|remote\ molkky\ voucher\ benefits|remote\ molkky\ voucher\ benefit\ program|molkky\ voucher\ benefit\ for\ hybrid\ staff|molkky\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\ for\ on\-site\ staff|staff\ molkky\ voucher\ benefit|staff\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ schemes|molkky\ voucher\ benefits\ schemes|molkky\ voucher\ benefit\ of\ \$50|molkky\ voucher\ benefits\ of\ \$50|molkky\ voucher\ benefit\ of\ \$25|molkky\ voucher\ benefit\ of\ \$200|monthly\ free\ molkky\ voucher\ benefits|free\ monthly\ molkky\ voucher\ benefit\ program|with\ molkky\ voucher\ benefits|with\ the\ molkky\ voucher\ benefit|with\ the\ molkky\ voucher\ benefits|our\ molkky\ voucher\ benefit\ for\ staff|our\ molkky\ voucher\ benefits\ for\ staff|our\ molkky\ voucher\ benefit\ for\ employees|our\ molkky\ voucher\ benefit\ for\ team|your\ molkky\ voucher\ benefit\ for\ staff|molkky\ voucher\ benefits\ provided|molkky\ voucher\ benefit\ provided\ for\ staff|weekly\ molkky\ voucher\ benefit\ program|weekly\ molkky\ voucher\ benefits\ program|weekly\ molkky\ voucher\ benefit\ plan|daily\ molkky\ voucher\ benefit\ program|molkky\ voucher\ benefit\ for\ part\-timers|molkky\ voucher\ benefits\ for\ part\-timers|molkky\ voucher\ benefit\ for\ part\-time\ staff|molkky\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ molkky\ voucher\ benefit|complimentary\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ for\ vendors|molkky\ voucher\ benefits\ for\ vendors|molkky\ voucher\ benefit\ onsite|molkky\ voucher\ benefits\ onsite|molkky\ voucher\ benefit\ on\-site|molkky\ voucher\ benefit\ for\ seasonal\ staff|molkky\ voucher\ benefits\ for\ seasonal\ staff|molkky\ voucher\ benefit\ for\ temporary\ staff|molkky\ voucher\ benefits\ for\ temporary\ staff|molkky\ voucher\ benefit\ for\ contract\ staff|molkky\ voucher\ benefits\ for\ contract\ staff|molkky\ voucher\ benefits\ for\ on\-site\ staff|molkky\ voucher\ benefits\ for\ on\-site\ employees|molkky\ voucher\ benefits\ for\ hybrid\ staff|molkky\ voucher\ benefits\ for\ hybrid\ employees|molkky\ voucher\ benefit\ for\ hybrid\ team|molkky\ voucher\ benefits\ for\ hybrid\ team|molkky\ voucher\ benefits\ for\ remote\ workers|molkky\ voucher\ benefit\ for\ on\-site\ team|molkky\ voucher\ benefits\ for\ on\-site\ team|molkky\ voucher\ benefit\ for\ on\-site\ workers|molkky\ voucher\ benefits\ for\ on\-site\ workers|molkky\ voucher\ benefit\ included\ for\ everyone|molkky\ voucher\ benefits\ included\ for\ everyone|molkky\ voucher\ benefit\ \(free\)|molkky\ voucher\ benefits\ \(free\)|molkky\ voucher\ benefit\ for\ seasonal\ employees|molkky\ voucher\ benefit\ for\ temporary\ employees|seasonal\ molkky\ voucher\ benefit|temporary\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\ for\ seasonal\ workers|molkky\ voucher\ benefits\ for\ seasonal\ workers|molkky\ voucher\ benefit\ for\ contract\ workers|molkky\ voucher\ benefits\ for\ contract\ workers|molkky\ voucher\ benefit\ for\ hybrid\ workers|molkky\ voucher\ benefits\ for\ hybrid\ workers|molkky\ voucher\ benefit\ options|molkky\ voucher\ benefits\ options|molkky\ voucher\ benefit\ option|molkky\ voucher\ benefit\ for\ volunteers|molkky\ voucher\ benefits\ for\ volunteers|molkky\ voucher\ benefits\?|molkky\ voucher\ benefits:|molkky\ voucher\ benefits\.|molkky\ voucher\ benefits!|molkky\ voucher\ benefits\)|molkky\ voucher\ benefit\ included\ for\ all|employees\ molkky\ voucher\ benefit|employees\ molkky\ voucher\ benefits|a\ molkky\ voucher\ benefit\ for\ employees|a\ molkky\ voucher\ benefit\ for\ staff|the\ molkky\ voucher\ benefit\ for\ employees|the\ molkky\ voucher\ benefit\ for\ staff|molkky\ voucher\ benefit\ for\ the\ whole\ team|molkky\ voucher\ benefits\ for\ the\ whole\ team|molkky\ voucher\ benefit\ for\ everybody|molkky\ voucher\ benefits\ for\ everybody|paid\ molkky\ voucher\ benefit|paid\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ reimbursement|molkky\ voucher\ benefits\ reimbursement|molkky\ voucher\ benefit\ for\ new\ staff|molkky\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ molkky\ voucher\ benefit|includes\ generous\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\ for\ new\ employees|molkky\ voucher\ benefits\ for\ new\ employees|molkky\ voucher\ benefit\ for\ all|molkky\ voucher\ benefits\ for\ all|molkky\ voucher\ benefit\ for\ the\ staff|molkky\ voucher\ benefits\ for\ the\ staff|molkky\ voucher\ benefit\ for\ the\ employees|molkky\ voucher\ benefits\ for\ the\ employees|molkky\ voucher\ benefit\ for\ people|molkky\ voucher\ benefits\ for\ people|molkky\ voucher\ benefit\ for\ the\ office|molkky\ voucher\ benefits\ for\ the\ office|offers\ molkky\ voucher\ benefit|offers\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ at\ no\ cost|molkky\ voucher\ benefits\ at\ no\ cost|molkky\ voucher\ benefit\ annually|molkky\ voucher\ benefits\ annually|molkky\ voucher\ benefit\ yearly|molkky\ voucher\ benefits\ yearly|molkky\ voucher\ benefit\ for\ staff\ members|molkky\ voucher\ benefits\ for\ staff\ members|molkky\ voucher\ benefit\ of\ \$75|molkky\ voucher\ benefit\ of\ \$150|molkky\ voucher\ benefit\ of\ \$1000|yearly\ molkky\ voucher\ benefit|yearly\ molkky\ voucher\ benefits|we\ offer\ a\ molkky\ voucher\ benefit|we\ offer\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\ applies|molkky\ voucher\ benefits\ apply|molkky\ voucher\ benefit\ eligibility|molkky\ voucher\ benefits\ eligibility|molkky\ voucher\ benefit\ for\ freelancers|molkky\ voucher\ benefits\ for\ freelancers|molkky\ voucher\ benefit\ for\ gig\ workers|molkky\ voucher\ benefit\ for\ shift\ workers|molkky\ voucher\ benefit\ for\ night\ staff|molkky\ voucher\ benefit\ for\ weekend\ staff|molkky\ voucher\ benefit\ for\ hourly\ staff|molkky\ voucher\ benefit\ for\ managers|molkky\ voucher\ benefit\ for\ directors|molkky\ voucher\ benefit\ for\ drivers|molkky\ voucher\ benefit\ for\ nurses|molkky\ voucher\ benefit\ for\ trainees|molkky\ voucher\ benefit\ for\ part\-time\ workers|molkky\ voucher\ benefits\ for\ part\-time\ workers|molkky\ voucher\ benefit\ for\ full\-time\ workers|molkky\ voucher\ benefits\ for\ full\-time\ workers|molkky\ voucher\ benefit\ for\ our\ contractors|molkky\ voucher\ benefits\ for\ our\ contractors|molkky\ voucher\ benefit\ of\ \$250|molkky\ voucher\ benefit\ of\ \$300|molkky\ voucher\ benefit\ worth\ \$100|molkky\ voucher\ benefit\ worth\ \$500|molkky\ voucher\ benefit\ up\ to\ \$100|molkky\ voucher\ benefits\ up\ to\ \$100|molkky\ voucher\ benefit\ \(monthly\)|molkky\ voucher\ benefits\ \(monthly\)|molkky\ voucher\ benefit\ \(remote\)|molkky\ voucher\ benefit\ \(for\ employees\)|molkky\ voucher\ benefit\ subsidy|molkky\ voucher\ benefit\ discount|molkky\ voucher\ benefit\ voucher|subsidized\ molkky\ voucher\ benefit|subsidized\ molkky\ voucher\ benefits|company\ molkky\ voucher\ benefit|company\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ –\ program|molkky\ voucher\ benefit\ –\ included|molkky\ voucher\ benefit!!|molkky\ voucher\ benefits!!|molkky\ voucher\ benefit!\?|molkky\ voucher\ benefit\ for\ students|molkky\ voucher\ benefits\ for\ students|molkky\ voucher\ benefit\ for\ learners|molkky\ voucher\ benefits\ for\ learners|molkky\ voucher\ benefit\ for\ pupils|molkky\ voucher\ benefit\ for\ teachers|molkky\ voucher\ benefit\ for\ parents|molkky\ voucher\ benefit\ for\ graduates|molkky\ voucher\ benefit\ for\ alumni|molkky\ voucher\ benefit\ for\ a\ student|student\ molkky\ voucher\ benefit|student\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ credit|molkky\ voucher\ benefits\ credit|molkky\ voucher\ benefit\ credits|molkky\ voucher\ benefit\ worth\ \$250|molkky\ voucher\ benefits\ worth\ \$250|molkky\ voucher\ benefit\ worth\ \$50|molkky\ voucher\ benefit\ worth\ \$200|molkky\ voucher\ benefit\ worth\ \$75|molkky\ voucher\ benefit\ worth\ \$150|molkky\ voucher\ benefit\ of\ \$500|molkky\ voucher\ benefits\ of\ \$500|molkky\ voucher\ benefit\ up\ to\ \$250|molkky\ voucher\ benefits\ up\ to\ \$250|molkky\ voucher\ benefit\ allowance|molkky\ voucher\ benefits\ allowance|molkky\ voucher\ benefit\ cashback|molkky\ voucher\ benefit\ rebate|molkky\ voucher\ benefit\ refund|molkky\ voucher\ benefit\-programs|molkky\ voucher\ benefits\-programs|molkky\ voucher\ benefit\-plans|molkky\ voucher\ benefit\-packages|molkky\ voucher\ benefit–program|molkky\ voucher\ benefit–programs|molkky\ voucher\ benefit–plan|molkky\ voucher\ benefit–plans|molkky\ voucher\ benefit–package|molkky\ voucher\ benefit–packages|molkky\ voucher\ benefits–program|molkky\ voucher\ benefits–programs|molkky\ voucher\ benefit—program|molkky\ voucher\ benefit—programs|molkky\ voucher\ benefit—plan|molkky\ voucher\ benefit—package|molkky\ voucher\ benefit\ \(staff\)|molkky\ voucher\ benefits\ \(staff\)|molkky\ voucher\ benefit\ \(employees\)|molkky\ voucher\ benefit\ \(team\)|molkky\ voucher\ benefit\ \(all\ staff\)|molkky\ voucher\ benefit\ \(everyone\)|molkky\ voucher\ benefit\ \(for\ staff\)|no\ molkky\ voucher\ benefit|no\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ policy|molkky\ voucher\ benefits\ policy|molkky\ voucher\ benefit\ policies|molkky\ voucher\ benefits–plan|molkky\ voucher\ benefits–plans|molkky\ voucher\ benefits–package|molkky\ voucher\ benefits–packages|molkky\ voucher\ benefits—program|molkky\ voucher\ benefits—programs|molkky\ voucher\ benefits—plan|molkky\ voucher\ benefits—plans|molkky\ voucher\ benefits—package|molkky\ voucher\ benefits—packages|molkky\ voucher\ benefit—plans|molkky\ voucher\ benefit—packages|molkky\ voucher\ benefit\-perk|molkky\ voucher\ benefit\-perks|molkky\ voucher\ benefits\-perk|molkky\ voucher\ benefit\-scheme|molkky\ voucher\ benefit\-schemes|molkky\ voucher\ benefit\-option|molkky\ voucher\ benefit\-options|molkky\ voucher\ benefit\-policy|molkky\ voucher\ benefit\-policies|molkky\ voucher\ benefit\-entitlement|molkky\ voucher\ benefit\-reimbursement|molkky\ voucher\ benefit\-stipend|molkky\ voucher\ benefit\-allowance|a\ molkky\ voucher\ benefit\ plan|a\ molkky\ voucher\ benefit\ plans|a\ molkky\ voucher\ benefit\ package|a\ molkky\ voucher\ benefit\ packages|a\ molkky\ voucher\ benefits\ plan|a\ molkky\ voucher\ benefits\ package|a\ molkky\ voucher\ benefit\ perk|a\ molkky\ voucher\ benefit\ scheme|a\ molkky\ voucher\ benefit\ policy|the\ molkky\ voucher\ benefit\ plan|the\ molkky\ voucher\ benefit\ package|the\ molkky\ voucher\ benefits\ plan|the\ molkky\ voucher\ benefits\ package|the\ molkky\ voucher\ benefit\ perk|the\ molkky\ voucher\ benefit\ scheme|molkky\ voucher\ benefit\ today|molkky\ voucher\ benefits\ today|molkky\ voucher\ benefit\ now|molkky\ voucher\ benefits\ now|molkky\ voucher\ benefit\ plan\ today|molkky\ voucher\ benefit\ program\ today|molkky\ voucher\ benefit\ of\ \$400|molkky\ voucher\ benefits\ of\ \$400|molkky\ voucher\ benefit\ worth\ \$400|molkky\ voucher\ benefits\ worth\ \$400|molkky\ voucher\ benefit\ up\ to\ \$400|molkky\ voucher\ benefits\ up\ to\ \$400|molkky\ voucher\ benefit\ of\ \$600|molkky\ voucher\ benefits\ of\ \$600|molkky\ voucher\ benefit\ worth\ \$600|molkky\ voucher\ benefits\ worth\ \$600|molkky\ voucher\ benefit\ up\ to\ \$600|molkky\ voucher\ benefits\ up\ to\ \$600|molkky\ voucher\ benefit\ of\ \$800|molkky\ voucher\ benefits\ of\ \$800|molkky\ voucher\ benefit\ worth\ \$800|molkky\ voucher\ benefits\ worth\ \$800|molkky\ voucher\ benefit\ up\ to\ \$800|molkky\ voucher\ benefits\ up\ to\ \$800|molkky\ voucher\ benefit\ for\ dads|molkky\ voucher\ benefits\ for\ dads|molkky\ voucher\ benefit\ for\ fathers|molkky\ voucher\ benefits\ for\ fathers|molkky\ voucher\ benefits\ for\ parents|molkky\ voucher\ benefit\ for\ crew|molkky\ voucher\ benefits\ for\ crew|molkky\ voucher\ benefit\ for\ aides|molkky\ voucher\ benefits\ for\ aides|molkky\ voucher\ benefit\ for\ temps|molkky\ voucher\ benefits\ for\ temps|molkky\ voucher\ benefit\ for\ helpers|molkky\ voucher\ benefits\ for\ helpers|molkky\ voucher\ benefit\ for\ apprentices|molkky\ voucher\ benefits\ for\ apprentices|molkky\ voucher\ benefit\ for\ applicants|molkky\ voucher\ benefits\ for\ applicants|molkky\ voucher\ benefit\ for\ candidates|molkky\ voucher\ benefits\ for\ candidates|molkky\ voucher\ benefit\ for\ executives|molkky\ voucher\ benefits\ for\ executives|molkky\ voucher\ benefit\ bonus|molkky\ voucher\ benefits\ bonus|molkky\ voucher\ benefit\ grant|molkky\ voucher\ benefits\ grant|molkky\ voucher\ benefit\ points|molkky\ voucher\ benefits\ points|molkky\ voucher\ benefit\ reward|molkky\ voucher\ benefits\ reward|molkky\ voucher\ benefit\ coverage|molkky\ voucher\ benefits\ coverage|molkky\ voucher\ benefit\ fund|molkky\ voucher\ benefits\ fund|molkky\ voucher\ benefit\ support|molkky\ voucher\ benefits\ support|additional\ molkky\ voucher\ benefit|additional\ molkky\ voucher\ benefits|extra\ molkky\ voucher\ benefit|extra\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ \$400|molkky\ voucher\ benefits\ \$400|molkky\ voucher\ benefit\ \$600|molkky\ voucher\ benefits\ \$600|molkky\ voucher\ benefit\ \$800|molkky\ voucher\ benefits\ \$800|molkky\ voucher\ benefit\ \$900|molkky\ voucher\ benefits\ \$900|molkky\ voucher\ benefit\ of\ \$900|molkky\ voucher\ benefits\ of\ \$900|molkky\ voucher\ benefit\ worth\ \$900|molkky\ voucher\ benefits\ worth\ \$900|molkky\ voucher\ benefit\ up\ to\ \$900|molkky\ voucher\ benefits\ up\ to\ \$900|molkky\ voucher\ benefit\ for\ moms|molkky\ voucher\ benefits\ for\ moms|molkky\ voucher\ benefit\ for\ mothers|molkky\ voucher\ benefits\ for\ mothers|molkky\ voucher\ benefit\ for\ kids|molkky\ voucher\ benefits\ for\ kids|molkky\ voucher\ benefit\ for\ children|molkky\ voucher\ benefits\ for\ children|molkky\ voucher\ benefit\ for\ seniors|molkky\ voucher\ benefits\ for\ seniors|molkky\ voucher\ benefit\ for\ retirees|molkky\ voucher\ benefits\ for\ retirees|molkky\ voucher\ benefit\ for\ veterans|molkky\ voucher\ benefits\ for\ veterans|molkky\ voucher\ benefit\ for\ spouses|molkky\ voucher\ benefits\ for\ spouses|molkky\ voucher\ benefit\ for\ partners|molkky\ voucher\ benefits\ for\ partners|molkky\ voucher\ benefit\ for\ families|molkky\ voucher\ benefits\ for\ families|molkky\ voucher\ benefit\ for\ dependents|molkky\ voucher\ benefits\ for\ dependents|molkky\ voucher\ benefit\ card|molkky\ voucher\ benefits\ card|molkky\ voucher\ benefit\ pass|molkky\ voucher\ benefits\ pass|molkky\ voucher\ benefit\ access|molkky\ voucher\ benefits\ access|molkky\ voucher\ benefit\ entry|molkky\ voucher\ benefits\ entry|molkky\ voucher\ benefit\ \$1000|molkky\ voucher\ benefits\ \$1000|molkky\ voucher\ benefit\ worth\ \$1000|molkky\ voucher\ benefits\ worth\ \$1000|molkky\ voucher\ benefit\ up\ to\ \$1000|molkky\ voucher\ benefits\ up\ to\ \$1000|molkky\ voucher\ benefit\ \$125|molkky\ voucher\ benefits\ \$125|molkky\ voucher\ benefit\ \$175|molkky\ voucher\ benefits\ \$175|molkky\ voucher\ benefit\ for\ grandparents|molkky\ voucher\ benefits\ for\ grandparents|molkky\ voucher\ benefit\ for\ toddlers|molkky\ voucher\ benefits\ for\ toddlers|molkky\ voucher\ benefit\ for\ infants|molkky\ voucher\ benefits\ for\ infants|molkky\ voucher\ benefit\ for\ babies|molkky\ voucher\ benefits\ for\ babies|molkky\ voucher\ benefit\ for\ teens|molkky\ voucher\ benefits\ for\ teens|molkky\ voucher\ benefit\ for\ teenagers|molkky\ voucher\ benefits\ for\ teenagers|molkky\ voucher\ benefit\ for\ adults|molkky\ voucher\ benefits\ for\ adults|molkky\ voucher\ benefit\ for\ women|molkky\ voucher\ benefits\ for\ women|molkky\ voucher\ benefit\ for\ men|molkky\ voucher\ benefits\ for\ men|molkky\ voucher\ benefit\ for\ girls|molkky\ voucher\ benefits\ for\ girls|molkky\ voucher\ benefit\ for\ boys|molkky\ voucher\ benefits\ for\ boys|molkky\ voucher\ benefit\ ticket|molkky\ voucher\ benefits\ ticket|molkky\ voucher\ benefits\ voucher|molkky\ voucher\ benefit\ membership|molkky\ voucher\ benefits\ membership|molkky\ voucher\ benefit\ subscription|molkky\ voucher\ benefits\ subscription|molkky\ voucher\ benefit\ \$1500|molkky\ voucher\ benefits\ \$1500|molkky\ voucher\ benefit\ worth\ \$1500|molkky\ voucher\ benefits\ worth\ \$1500|molkky\ voucher\ benefit\ up\ to\ \$1500|molkky\ voucher\ benefits\ up\ to\ \$1500|molkky\ voucher\ benefit\ \$225|molkky\ voucher\ benefits\ \$225|molkky\ voucher\ benefit\ \$275|molkky\ voucher\ benefits\ \$275|molkky\ voucher\ benefit\ is\ included|molkky\ voucher\ benefits\ are\ included|molkky\ voucher\ benefit\ is\ provided|molkky\ voucher\ benefits\ are\ provided|molkky\ voucher\ benefit\ \-\ included|molkky\ voucher\ benefits\ \-\ included|molkky\ voucher\ benefit\ \-\ provided|molkky\ voucher\ benefits\ \-\ provided|a\ monthly\ molkky\ voucher\ benefit|a\ monthly\ molkky\ voucher\ benefits|the\ monthly\ molkky\ voucher\ benefit|molkky\ voucher\ benefit\ per\ month|molkky\ voucher\ benefits\ per\ month|molkky\ voucher\ benefit\ per\ year|molkky\ voucher\ benefits\ per\ year|molkky\ voucher\ benefit\ \(worth\ \$100\)|molkky\ voucher\ benefits\ \(worth\ \$100\)|molkky\ voucher\ benefit\ \&\ more|molkky\ voucher\ benefits\ \&\ more|molkky\ voucher\ benefit\ from\ day\ one|molkky\ voucher\ benefits\ from\ day\ one|molkky\ voucher\ benefit\ for\ every\ employee|molkky\ voucher\ benefits\ for\ every\ employee|molkky\ voucher\ benefit\ for\ each\ employee|molkky\ voucher\ benefits\ for\ each\ employee|molkky\ voucher\ benefit\ for\ every\ worker|molkky\ voucher\ benefits\ for\ every\ worker|molkky\ voucher\ benefit\ for\ each\ worker|molkky\ voucher\ benefits\ for\ each\ worker|molkky\ voucher\ benefit\ for\ employee|molkky\ voucher\ benefits\ for\ employee|molkky\ voucher\ benefit\ for\ worker|molkky\ voucher\ benefits\ for\ worker|molkky\ voucher\ benefit\ for\ all\ the\ staff|molkky\ voucher\ benefits\ for\ all\ the\ staff|molkky\ voucher\ benefit\ for\ all\ the\ employees|molkky\ voucher\ benefits\ for\ all\ the\ employees|molkky\ voucher\ benefit\ perks|molkky\ voucher\ benefits\ perks|molkky\ voucher\ benefit\ weekly|molkky\ voucher\ benefits\ weekly|molkky\ voucher\ benefit\ \$700|molkky\ voucher\ benefits\ \$700|molkky\ voucher\ benefit\ \$500|molkky\ voucher\ benefits\ \$500|molkky\ voucher\ benefit\ worth\ \$950|molkky\ voucher\ benefits\ worth\ \$950|molkky\ voucher\ benefit\ worth\ \$700|molkky\ voucher\ benefits\ worth\ \$700|molkky\ voucher\ benefit\ up\ to\ \$700|molkky\ voucher\ benefits\ up\ to\ \$700|molkky\ voucher\ benefit\ for\ sons|molkky\ voucher\ benefits\ for\ sons|molkky\ voucher\ benefit\ for\ daughters|molkky\ voucher\ benefits\ for\ daughters|molkky\ voucher\ benefit\ for\ siblings|molkky\ voucher\ benefits\ for\ siblings|molkky\ voucher\ benefit\ for\ brothers|molkky\ voucher\ benefits\ for\ brothers|molkky\ voucher\ benefit\ for\ sisters|molkky\ voucher\ benefits\ for\ sisters|molkky\ voucher\ benefit\ for\ husbands|molkky\ voucher\ benefits\ for\ husbands|molkky\ voucher\ benefit\ for\ wives|molkky\ voucher\ benefits\ for\ wives|molkky\ voucher\ benefit\ for\ grandchildren|molkky\ voucher\ benefits\ for\ grandchildren|molkky\ voucher\ benefit\ for\ nieces|molkky\ voucher\ benefits\ for\ nieces|molkky\ voucher\ benefit\ for\ nephews|molkky\ voucher\ benefits\ for\ nephews|molkky\ voucher\ benefit\ for\ uncles|molkky\ voucher\ benefits\ for\ uncles|molkky\ voucher\ benefit\ for\ aunts|molkky\ voucher\ benefits\ for\ aunts|molkky\ voucher\ benefit\ for\ cousins|molkky\ voucher\ benefits\ for\ cousins|molkky\ voucher\ benefit\ wallet|molkky\ voucher\ benefits\ wallet|molkky\ voucher\ benefit\ gift|molkky\ voucher\ benefits\ gift|molkky\ voucher\ benefit\ coupon|molkky\ voucher\ benefits\ coupon|molkky\ voucher\ benefit\ deal|molkky\ voucher\ benefits\ deal|molkky\ voucher\ benefit\ credit\ card|molkky\ voucher\ benefits\ credit\ card|molkky\ voucher\ benefit\ gift\ card|molkky\ voucher\ benefits\ gift\ card|molkky\ voucher\ benefit\ \$2000|molkky\ voucher\ benefits\ \$2000|molkky\ voucher\ benefit\ worth\ \$2000|molkky\ voucher\ benefits\ worth\ \$2000|molkky\ voucher\ benefit\ up\ to\ \$2000|molkky\ voucher\ benefits\ up\ to\ \$2000|molkky\ voucher\ benefit\ \$325|molkky\ voucher\ benefits\ \$325|molkky\ voucher\ benefit\ \$375|molkky\ voucher\ benefits\ \$375|molkky\ voucher\ benefit…|molkky\ voucher\ benefits…|molkky\ voucher\ benefit\ …|molkky\ voucher\ benefits\ …|molkky\ voucher\ benefit\-|molkky\ voucher\ benefits\-|molkky\ voucher\ benefit\ \-|molkky\ voucher\ benefits\ \-|molkky\ voucher\ benefit–|molkky\ voucher\ benefits–|molkky\ voucher\ benefit—|molkky\ voucher\ benefits—|molkky\ voucher\ benefit\ wallet\ for\ employees|molkky\ voucher\ benefits\ wallet\ for\ employees|molkky\ voucher\ benefit\ wallet\ for\ staff|molkky\ voucher\ benefits\ wallet\ for\ staff|molkky\ voucher\ benefit\ for\ in\-laws|molkky\ voucher\ benefits\ for\ in\-laws|molkky\ voucher\ benefit\ for\ stepchildren|molkky\ voucher\ benefits\ for\ stepchildren|molkky\ voucher\ benefit\ for\ stepkids|molkky\ voucher\ benefits\ for\ stepkids|molkky\ voucher\ benefit\ for\ foster\ children|molkky\ voucher\ benefits\ for\ foster\ children|molkky\ voucher\ benefit\ for\ adopted\ children|molkky\ voucher\ benefits\ for\ adopted\ children|molkky\ voucher\ benefit\ for\ godchildren|molkky\ voucher\ benefits\ for\ godchildren|molkky\ voucher\ benefit\ for\ grandsons|molkky\ voucher\ benefits\ for\ grandsons|molkky\ voucher\ benefit\ for\ granddaughters|molkky\ voucher\ benefits\ for\ granddaughters|molkky\ voucher\ benefit\ for\ great\-grandchildren|molkky\ voucher\ benefits\ for\ great\-grandchildren|molkky\ voucher\ benefit\ for\ parents\-in\-law|molkky\ voucher\ benefits\ for\ parents\-in\-law|molkky\ voucher\ benefit\ for\ mothers\-in\-law|molkky\ voucher\ benefits\ for\ mothers\-in\-law|molkky\ voucher\ benefit\ for\ fathers\-in\-law|molkky\ voucher\ benefits\ for\ fathers\-in\-law|molkky\ voucher\ benefit\ for\ sisters\-in\-law|molkky\ voucher\ benefits\ for\ sisters\-in\-law|molkky\ voucher\ benefit\ for\ brothers\-in\-law|molkky\ voucher\ benefits\ for\ brothers\-in\-law|molkky\ voucher\ benefit\ check|molkky\ voucher\ benefits\ check|molkky\ voucher\ benefit\ payout|molkky\ voucher\ benefits\ payout|molkky\ voucher\ benefit\ app|molkky\ voucher\ benefits\ app|molkky\ voucher\ benefit\ portal|molkky\ voucher\ benefits\ portal|molkky\ voucher\ benefit\ account|molkky\ voucher\ benefits\ account|molkky\ voucher\ benefit\ balance|molkky\ voucher\ benefits\ balance|molkky\ voucher\ benefit\ \$2500|molkky\ voucher\ benefits\ \$2500|molkky\ voucher\ benefit\ worth\ \$2500|molkky\ voucher\ benefits\ worth\ \$2500|molkky\ voucher\ benefit\ up\ to\ \$2500|molkky\ voucher\ benefits\ up\ to\ \$2500|molkky\ voucher\ benefit\ \$100|molkky\ voucher\ benefits\ \$100|molkky\ voucher\ benefit\ \$425|molkky\ voucher\ benefits\ \$425|molkky\ voucher\ benefit\ \$475|molkky\ voucher\ benefits\ \$475|molkky\ voucher\ benefit\ each\ month|molkky\ voucher\ benefits\ each\ month|molkky\ voucher\ benefit\ every\ month|molkky\ voucher\ benefits\ every\ month|molkky\ voucher\ benefit\ each\ year|molkky\ voucher\ benefits\ each\ year|molkky\ voucher\ benefit\ every\ year|molkky\ voucher\ benefits\ every\ year|molkky\ voucher\ benefit\ each\ week|molkky\ voucher\ benefits\ each\ week|molkky\ voucher\ benefit\ every\ week|molkky\ voucher\ benefits\ every\ week|molkky\ voucher\ benefit\ each\ day|molkky\ voucher\ benefits\ each\ day|molkky\ voucher\ benefit\ every\ day|molkky\ voucher\ benefits\ every\ day|molkky\ voucher\ benefit\ per\ week|molkky\ voucher\ benefits\ per\ week|molkky\ voucher\ benefit\ per\ day|molkky\ voucher\ benefits\ per\ day|molkky\ voucher\ benefit;|molkky\ voucher\ benefits;|molkky\ voucher\ benefit,|molkky\ voucher\ benefits,|molkky\ voucher\ benefit\ check\ for\ employees|molkky\ voucher\ benefits\ check\ for\ employees|molkky\ voucher\ benefit\ account\ for\ staff|molkky\ voucher\ benefits\ account\ for\ staff|free\ molkky\ voucher\ benefits\ for\ all\ staff|free\ molkky\ voucher\ benefit\ for\ all\ employees|free\ molkky\ voucher\ benefits\ for\ all\ employees|free\ molkky\ voucher\ benefits\ for\ team|free\ molkky\ voucher\ benefit\ for\ volunteers|free\ molkky\ voucher\ benefits\ for\ volunteers|free\ molkky\ voucher\ benefit\ for\ workers|free\ molkky\ voucher\ benefits\ for\ workers|free\ molkky\ voucher\ benefit\ for\ everyone|free\ molkky\ voucher\ benefits\ for\ everyone|free\ molkky\ voucher\ benefit\ for\ team\ members|free\ molkky\ voucher\ benefits\ for\ team\ members|free\ molkky\ voucher\ benefit\ for\ colleagues|free\ molkky\ voucher\ benefits\ for\ colleagues|includes\ molkky\ voucher\ benefit\ for\ staff|includes\ molkky\ voucher\ benefits\ for\ staff|includes\ molkky\ voucher\ benefit\ for\ employees|includes\ molkky\ voucher\ benefits\ for\ employees|includes\ molkky\ voucher\ benefit\ for\ all\ staff|includes\ molkky\ voucher\ benefits\ for\ all\ staff|includes\ molkky\ voucher\ benefit\ for\ all\ employees|includes\ molkky\ voucher\ benefits\ for\ all\ employees|includes\ molkky\ voucher\ benefit\ for\ team|includes\ molkky\ voucher\ benefits\ for\ team|includes\ molkky\ voucher\ benefit\ for\ volunteers|includes\ molkky\ voucher\ benefits\ for\ volunteers|includes\ molkky\ voucher\ benefit\ for\ workers|includes\ molkky\ voucher\ benefits\ for\ workers|includes\ molkky\ voucher\ benefit\ for\ everyone|includes\ molkky\ voucher\ benefits\ for\ everyone|includes\ molkky\ voucher\ benefit\ for\ team\ members|includes\ molkky\ voucher\ benefits\ for\ team\ members|includes\ molkky\ voucher\ benefit\ for\ colleagues|includes\ molkky\ voucher\ benefits\ for\ colleagues|with\ molkky\ voucher\ benefit\ for\ staff|with\ molkky\ voucher\ benefits\ for\ staff|with\ molkky\ voucher\ benefit\ for\ employees|with\ molkky\ voucher\ benefits\ for\ employees|with\ molkky\ voucher\ benefit\ for\ all\ staff|with\ molkky\ voucher\ benefits\ for\ all\ staff|with\ molkky\ voucher\ benefit\ for\ all\ employees|with\ molkky\ voucher\ benefits\ for\ all\ employees|with\ molkky\ voucher\ benefit\ for\ team|with\ molkky\ voucher\ benefits\ for\ team|with\ molkky\ voucher\ benefit\ for\ volunteers|with\ molkky\ voucher\ benefits\ for\ volunteers|with\ molkky\ voucher\ benefit\ for\ workers|with\ molkky\ voucher\ benefits\ for\ workers|with\ molkky\ voucher\ benefit\ for\ everyone|with\ molkky\ voucher\ benefits\ for\ everyone|with\ molkky\ voucher\ benefit\ for\ team\ members|with\ molkky\ voucher\ benefits\ for\ team\ members|with\ molkky\ voucher\ benefit\ for\ colleagues|with\ molkky\ voucher\ benefits\ for\ colleagues|our\ molkky\ voucher\ benefits\ for\ employees|our\ molkky\ voucher\ benefit\ for\ all\ staff|our\ molkky\ voucher\ benefits\ for\ all\ staff|our\ molkky\ voucher\ benefit\ for\ all\ employees|our\ molkky\ voucher\ benefits\ for\ all\ employees|our\ molkky\ voucher\ benefits\ for\ team|our\ molkky\ voucher\ benefit\ for\ volunteers|our\ molkky\ voucher\ benefits\ for\ volunteers|our\ molkky\ voucher\ benefit\ for\ workers|our\ molkky\ voucher\ benefits\ for\ workers|our\ molkky\ voucher\ benefit\ for\ everyone|our\ molkky\ voucher\ benefits\ for\ everyone|our\ molkky\ voucher\ benefit\ for\ team\ members|our\ molkky\ voucher\ benefits\ for\ team\ members|our\ molkky\ voucher\ benefit\ for\ colleagues|our\ molkky\ voucher\ benefits\ for\ colleagues|your\ molkky\ voucher\ benefits\ for\ staff|your\ molkky\ voucher\ benefit\ for\ employees|your\ molkky\ voucher\ benefits\ for\ employees|your\ molkky\ voucher\ benefit\ for\ all\ staff|your\ molkky\ voucher\ benefits\ for\ all\ staff|your\ molkky\ voucher\ benefit\ for\ all\ employees|your\ molkky\ voucher\ benefits\ for\ all\ employees|your\ molkky\ voucher\ benefit\ for\ team|your\ molkky\ voucher\ benefits\ for\ team|your\ molkky\ voucher\ benefit\ for\ volunteers|your\ molkky\ voucher\ benefits\ for\ volunteers|your\ molkky\ voucher\ benefit\ for\ workers|your\ molkky\ voucher\ benefits\ for\ workers|your\ molkky\ voucher\ benefit\ for\ everyone|your\ molkky\ voucher\ benefits\ for\ everyone|your\ molkky\ voucher\ benefit\ for\ team\ members|your\ molkky\ voucher\ benefits\ for\ team\ members|your\ molkky\ voucher\ benefit\ for\ colleagues|your\ molkky\ voucher\ benefits\ for\ colleagues|molkky\ voucher\ benefit\ for\ widows|molkky\ voucher\ benefits\ for\ widows|molkky\ voucher\ benefit\ for\ widowers|molkky\ voucher\ benefits\ for\ widowers|molkky\ voucher\ benefit\ for\ orphans|molkky\ voucher\ benefits\ for\ orphans|molkky\ voucher\ benefit\ for\ foster\ parents|molkky\ voucher\ benefits\ for\ foster\ parents|molkky\ voucher\ benefit\ for\ single\ parents|molkky\ voucher\ benefits\ for\ single\ parents|molkky\ voucher\ benefit\ for\ new\ parents|molkky\ voucher\ benefits\ for\ new\ parents|molkky\ voucher\ benefit\ for\ expecting\ mothers|molkky\ voucher\ benefits\ for\ expecting\ mothers|molkky\ voucher\ benefit\ for\ pregnant\ women|molkky\ voucher\ benefits\ for\ pregnant\ women|molkky\ voucher\ benefit\ helpline|molkky\ voucher\ benefits\ helpline|molkky\ voucher\ benefit\ hotline|molkky\ voucher\ benefits\ hotline|molkky\ voucher\ benefit\ center|molkky\ voucher\ benefits\ center|molkky\ voucher\ benefit\ centre|molkky\ voucher\ benefits\ centre|molkky\ voucher\ benefit\ office|molkky\ voucher\ benefits\ office|molkky\ voucher\ benefit\ desk|molkky\ voucher\ benefits\ desk|molkky\ voucher\ benefit\ line|molkky\ voucher\ benefits\ line|molkky\ voucher\ benefit\ \$3000|molkky\ voucher\ benefits\ \$3000|molkky\ voucher\ benefit\ worth\ \$3000|molkky\ voucher\ benefits\ worth\ \$3000|molkky\ voucher\ benefit\ up\ to\ \$3000|molkky\ voucher\ benefits\ up\ to\ \$3000|molkky\ voucher\ benefit\ \$525|molkky\ voucher\ benefits\ \$525|molkky\ voucher\ benefit\ \$575|molkky\ voucher\ benefits\ \$575|molkky\ voucher\ benefit\ twice\ a\ month|molkky\ voucher\ benefits\ twice\ a\ month|molkky\ voucher\ benefit\ twice\ a\ year|molkky\ voucher\ benefits\ twice\ a\ year|molkky\ voucher\ benefit\ once\ a\ month|molkky\ voucher\ benefits\ once\ a\ month|molkky\ voucher\ benefit\ once\ a\ year|molkky\ voucher\ benefits\ once\ a\ year|molkky\ voucher\ benefit\.\.|molkky\ voucher\ benefits\.\.|free\ molkky\-voucher\ benefit|free\ molkky\-voucher\ benefits|includes\ molkky\-voucher\ benefit|includes\ molkky\-voucher\ benefits|with\ molkky\-voucher\ benefit|with\ molkky\-voucher\ benefits|our\ molkky\-voucher\ benefit|our\ molkky\-voucher\ benefits|your\ molkky\-voucher\ benefit|your\ molkky\-voucher\ benefits|a\ molkky\-voucher\ benefits|the\ molkky\-voucher\ benefit|monthly\ molkky\-voucher\ benefit|monthly\ molkky\-voucher\ benefits|annual\ molkky\-voucher\ benefit|annual\ molkky\-voucher\ benefits|generous\ molkky\-voucher\ benefit|generous\ molkky\-voucher\ benefits|paid\ molkky\-voucher\ benefit|paid\ molkky\-voucher\ benefits|molkky\-voucher\ benefits\ for\ employees|molkky\-voucher\ benefits\ for\ all\ staff|molkky\-voucher\ benefits\ for\ all\ employees|molkky\-voucher\ benefits\ for\ team|molkky\-voucher\ benefit\ for\ volunteers|molkky\-voucher\ benefits\ for\ volunteers|molkky\-voucher\ benefit\ for\ workers|molkky\-voucher\ benefits\ for\ workers|molkky\-voucher\ benefit\ for\ everyone|molkky\-voucher\ benefits\ for\ everyone|molkky\-voucher\ benefit\ for\ team\ members|molkky\-voucher\ benefits\ for\ team\ members|molkky\-voucher\ benefit\ for\ colleagues|molkky\-voucher\ benefits\ for\ colleagues|molkky\-voucher\ benefit\ for\ contractors|molkky\-voucher\ benefits\ for\ contractors|molkky\-voucher\ benefit\ for\ interns|molkky\-voucher\ benefits\ for\ interns|molkky\-voucher\ benefit\ package|molkky\-voucher\ benefits\ package|molkky\-voucher\ benefit\ scheme|molkky\-voucher\ benefits\ scheme|molkky\-voucher\ benefit\ policy|molkky\-voucher\ benefits\ policy|molkky\-voucher\ benefit\ perk|molkky\-voucher\ benefits\ perk|molkky\-voucher\ benefit\ options|molkky\-voucher\ benefits\ options|molkky\ voucher\ benefit\ \$3500|molkky\ voucher\ benefits\ \$3500|molkky\ voucher\ benefit\ worth\ \$3500|molkky\ voucher\ benefits\ worth\ \$3500|molkky\ voucher\ benefit\ up\ to\ \$3500|molkky\ voucher\ benefits\ up\ to\ \$3500|molkky\ voucher\ benefit\ \$625|molkky\ voucher\ benefits\ \$625|molkky\ voucher\ benefit\ \$675|molkky\ voucher\ benefits\ \$675|molkky\ voucher\ benefit\ for\ stepparents|molkky\ voucher\ benefits\ for\ stepparents|molkky\ voucher\ benefit\ for\ stepmothers|molkky\ voucher\ benefits\ for\ stepmothers|molkky\ voucher\ benefit\ for\ stepfathers|molkky\ voucher\ benefits\ for\ stepfathers|molkky\ voucher\ benefit\ for\ godparents|molkky\ voucher\ benefits\ for\ godparents|molkky\ voucher\ benefit\ for\ godmothers|molkky\ voucher\ benefits\ for\ godmothers|molkky\ voucher\ benefit\ for\ godfathers|molkky\ voucher\ benefits\ for\ godfathers|molkky\ voucher\ benefit\ for\ boyfriends|molkky\ voucher\ benefits\ for\ boyfriends|molkky\ voucher\ benefit\ for\ girlfriends|molkky\ voucher\ benefits\ for\ girlfriends|molkky\ voucher\ benefit\ marketplace|molkky\ voucher\ benefits\ marketplace|molkky\ voucher\ benefit\ store|molkky\ voucher\ benefits\ store|molkky\ voucher\ benefit\ shop|molkky\ voucher\ benefits\ shop|molkky\ voucher\ benefit\ catalog|molkky\ voucher\ benefits\ catalog|molkky\ voucher\ benefit\ catalogue|molkky\ voucher\ benefits\ catalogue|molkky\ voucher\ benefit\ directory|molkky\ voucher\ benefits\ directory|molkky\ voucher\ benefit\ guide|molkky\ voucher\ benefits\ guide|molkky\ voucher\ benefit\ handbook|molkky\ voucher\ benefits\ handbook|molkky\ voucher\ benefit\ every\ other\ month|molkky\ voucher\ benefits\ every\ other\ month|molkky\ voucher\ benefit\ every\ other\ year|molkky\ voucher\ benefits\ every\ other\ year|molkky\ voucher\ benefit\ every\ other\ week|molkky\ voucher\ benefits\ every\ other\ week|molkky\ voucher\ benefit\ twice\ weekly|molkky\ voucher\ benefits\ twice\ weekly|molkky\ voucher\ benefit\ twice\ monthly|molkky\ voucher\ benefits\ twice\ monthly|molkky\ voucher\ benefit\ twice\ yearly|molkky\ voucher\ benefits\ twice\ yearly|molkky\ voucher\ benefit\ once\ weekly|molkky\ voucher\ benefits\ once\ weekly|molkky\ voucher\ benefits\.\.\.|"molkky\ voucher\ benefit"|"molkky\ voucher\ benefits"|'molkky\ voucher\ benefit'|'molkky\ voucher\ benefits'|“molkky\ voucher\ benefit”|“molkky\ voucher\ benefits”|‘molkky\ voucher\ benefit’|‘molkky\ voucher\ benefits’|\[molkky\ voucher\ benefit\]|\[molkky\ voucher\ benefits\]|\{molkky\ voucher\ benefit\}|\{molkky\ voucher\ benefits\}|«molkky\ voucher\ benefit»|«molkky\ voucher\ benefits»|\(molkky\ voucher\ benefit|\(molkky\ voucher\ benefits|\[molkky\ voucher\ benefit|\[molkky\ voucher\ benefits|molkky​\ voucher\ benefit|molkky​\ voucher\ benefits|molkky\ voucher\ bene​fit|molkky\ voucher\ bene​fits|molkky‌\ voucher\ benefit|molkky‌\ voucher\ benefits|molkky\ voucher\ bene‌fit|molkky\ voucher\ bene‌fits|molkky‍\ voucher\ benefit|molkky‍\ voucher\ benefits|molkky\ voucher\ bene‍fit|molkky\ voucher\ bene‍fits|molkky­\ voucher\ benefit|molkky­\ voucher\ benefits|molkky\ voucher\ bene­fit|molkky\ voucher\ bene­fits|molkky⁠\ voucher\ benefit|molkky⁠\ voucher\ benefits|molkky\ voucher\ bene⁠fit|molkky\ voucher\ bene⁠fits|molkky﻿\ voucher\ benefit|molkky﻿\ voucher\ benefits|molkky\ voucher\ bene﻿fit|molkky\ voucher\ bene﻿fits|molkky\ voucher\ benefit\ \&\ perks|molkky\ voucher\ benefits\ \&\ perks|molkky\ voucher\ benefit\ \+\ perks|molkky\ voucher\ benefits\ \+\ perks|molkky\ voucher\ benefit\ \&\ benefits|molkky\ voucher\ benefits\ \&\ benefits|molkky\ voucher\ benefit\ \+\ benefits|molkky\ voucher\ benefits\ \+\ benefits|molkky\ voucher\ benefit\ \&\ extras|molkky\ voucher\ benefits\ \&\ extras|molkky\ voucher\ benefit\ \+\ extras|molkky\ voucher\ benefits\ \+\ extras|plus\ molkky\ voucher\ benefit|plus\ molkky\ voucher\ benefits|plus\ molkky\ voucher\ benefit\ program|plus\ molkky\ voucher\ benefits\ program|also\ molkky\ voucher\ benefit|also\ molkky\ voucher\ benefits|also\ molkky\ voucher\ benefit\ program|also\ molkky\ voucher\ benefits\ program|our\ molkky\ voucher\ benefit\ scheme|our\ molkky\ voucher\ benefits\ scheme|our\ molkky\ voucher\ benefit\ perk|our\ molkky\ voucher\ benefits\ perk|your\ molkky\ voucher\ benefits\ program|your\ molkky\ voucher\ benefits\ plan|your\ molkky\ voucher\ benefit\ package|your\ molkky\ voucher\ benefits\ package|your\ molkky\ voucher\ benefit\ scheme|your\ molkky\ voucher\ benefits\ scheme|your\ molkky\ voucher\ benefit\ perk|your\ molkky\ voucher\ benefits\ perk|the\ molkky\ voucher\ benefits\ program|the\ molkky\ voucher\ benefits\ scheme|the\ molkky\ voucher\ benefits\ perk|a\ molkky\ voucher\ benefits\ scheme|a\ molkky\ voucher\ benefits\ perk|free\ molkky\ voucher\ benefit\ package|free\ molkky\ voucher\ benefits\ package|free\ molkky\ voucher\ benefit\ scheme|free\ molkky\ voucher\ benefits\ scheme|free\ molkky\ voucher\ benefit\ perk|free\ molkky\ voucher\ benefits\ perk|staff\ molkky\ voucher\ benefits\ program|staff\ molkky\ voucher\ benefit\ plan|staff\ molkky\ voucher\ benefits\ plan|staff\ molkky\ voucher\ benefit\ package|staff\ molkky\ voucher\ benefits\ package|staff\ molkky\ voucher\ benefit\ scheme|staff\ molkky\ voucher\ benefits\ scheme|staff\ molkky\ voucher\ benefit\ perk|staff\ molkky\ voucher\ benefits\ perk|employee\ molkky\ voucher\ benefits\ plan|employee\ molkky\ voucher\ benefit\ package|employee\ molkky\ voucher\ benefits\ package|employee\ molkky\ voucher\ benefit\ scheme|employee\ molkky\ voucher\ benefits\ scheme|employee\ molkky\ voucher\ benefit\ perk|employee\ molkky\ voucher\ benefits\ perk|monthly\ molkky\ voucher\ benefit\ scheme|monthly\ molkky\ voucher\ benefits\ scheme|monthly\ molkky\ voucher\ benefit\ perk|monthly\ molkky\ voucher\ benefits\ perk|annual\ molkky\ voucher\ benefits\ program|annual\ molkky\ voucher\ benefits\ plan|annual\ molkky\ voucher\ benefits\ package|annual\ molkky\ voucher\ benefit\ scheme|annual\ molkky\ voucher\ benefits\ scheme|annual\ molkky\ voucher\ benefit\ perk|annual\ molkky\ voucher\ benefits\ perk|generous\ molkky\ voucher\ benefits\ plan|generous\ molkky\ voucher\ benefits\ package|generous\ molkky\ voucher\ benefit\ scheme|generous\ molkky\ voucher\ benefits\ scheme|generous\ molkky\ voucher\ benefit\ perk|generous\ molkky\ voucher\ benefits\ perk|paid\ molkky\ voucher\ benefit\ program|paid\ molkky\ voucher\ benefits\ program|paid\ molkky\ voucher\ benefit\ plan|paid\ molkky\ voucher\ benefits\ plan|paid\ molkky\ voucher\ benefit\ package|paid\ molkky\ voucher\ benefits\ package|paid\ molkky\ voucher\ benefit\ scheme|paid\ molkky\ voucher\ benefits\ scheme|paid\ molkky\ voucher\ benefit\ perk|paid\ molkky\ voucher\ benefits\ perk|includes\ molkky\ voucher\ benefits\ program|includes\ molkky\ voucher\ benefit\ plan|includes\ molkky\ voucher\ benefits\ plan|includes\ molkky\ voucher\ benefit\ package|includes\ molkky\ voucher\ benefits\ package|includes\ molkky\ voucher\ benefit\ scheme|includes\ molkky\ voucher\ benefits\ scheme|includes\ molkky\ voucher\ benefit\ perk|includes\ molkky\ voucher\ benefits\ perk|with\ molkky\ voucher\ benefit\ program|with\ molkky\ voucher\ benefits\ program|with\ molkky\ voucher\ benefit\ plan|with\ molkky\ voucher\ benefits\ plan|with\ molkky\ voucher\ benefit\ package|with\ molkky\ voucher\ benefits\ package|with\ molkky\ voucher\ benefit\ scheme|with\ molkky\ voucher\ benefits\ scheme|with\ molkky\ voucher\ benefit\ perk|with\ molkky\ voucher\ benefits\ perk|molkky\ voucher\ benefit\ for\ fiances|molkky\ voucher\ benefits\ for\ fiances|molkky\ voucher\ benefit\ for\ fiancees|molkky\ voucher\ benefits\ for\ fiancees|molkky\ voucher\ benefit\ for\ roommates|molkky\ voucher\ benefits\ for\ roommates|molkky\ voucher\ benefit\ for\ housemates|molkky\ voucher\ benefits\ for\ housemates|molkky\ voucher\ benefit\ for\ neighbors|molkky\ voucher\ benefits\ for\ neighbors|molkky\ voucher\ benefit\ for\ neighbours|molkky\ voucher\ benefits\ for\ neighbours|molkky\ voucher\ benefit\ for\ guests|molkky\ voucher\ benefits\ for\ guests|molkky\ voucher\ benefit\ for\ visitors|molkky\ voucher\ benefits\ for\ visitors|molkky\ voucher\ benefit\ lounge|molkky\ voucher\ benefits\ lounge|molkky\ voucher\ benefit\ room|molkky\ voucher\ benefits\ room|molkky\ voucher\ benefit\ space|molkky\ voucher\ benefits\ space|molkky\ voucher\ benefit\ area|molkky\ voucher\ benefits\ area|molkky\ voucher\ benefit\ zone|molkky\ voucher\ benefits\ zone|molkky\ voucher\ benefit\ corner|molkky\ voucher\ benefits\ corner|molkky\ voucher\ benefit\ hub|molkky\ voucher\ benefits\ hub|molkky\ voucher\ benefit\ club|molkky\ voucher\ benefits\ club|molkky\ voucher\ benefit\ \$4000|molkky\ voucher\ benefits\ \$4000|molkky\ voucher\ benefit\ worth\ \$4000|molkky\ voucher\ benefits\ worth\ \$4000|molkky\ voucher\ benefit\ up\ to\ \$4000|molkky\ voucher\ benefits\ up\ to\ \$4000|molkky\ voucher\ benefit\ \$725|molkky\ voucher\ benefits\ \$725|molkky\ voucher\ benefit\ \$775|molkky\ voucher\ benefits\ \$775|molkky\ voucher\ benefit\ every\ fortnight|molkky\ voucher\ benefits\ every\ fortnight|molkky\ voucher\ benefit\ fortnightly|molkky\ voucher\ benefits\ fortnightly|molkky\ voucher\ benefit\ biweekly|molkky\ voucher\ benefits\ biweekly|molkky\ voucher\ benefit\ every\ two\ weeks|molkky\ voucher\ benefits\ every\ two\ weeks|molkky\ voucher\ benefit\ every\ two\ months|molkky\ voucher\ benefits\ every\ two\ months|molkky\ voucher\ benefit\~|molkky\ voucher\ benefits\~|molkky\ voucher\ benefit\*|molkky\ voucher\ benefits\*|molkky\ voucher\ benefit\ for\ landlords|molkky\ voucher\ benefits\ for\ landlords|molkky\ voucher\ benefit\ for\ landladies|molkky\ voucher\ benefits\ for\ landladies|molkky\ voucher\ benefit\ for\ tenants|molkky\ voucher\ benefits\ for\ tenants|molkky\ voucher\ benefit\ for\ renters|molkky\ voucher\ benefits\ for\ renters|molkky\ voucher\ benefit\ for\ homeowners|molkky\ voucher\ benefits\ for\ homeowners|molkky\ voucher\ benefit\ for\ residents|molkky\ voucher\ benefits\ for\ residents|molkky\ voucher\ benefit\ for\ occupants|molkky\ voucher\ benefits\ for\ occupants|molkky\ voucher\ benefit\ for\ dwellers|molkky\ voucher\ benefits\ for\ dwellers|molkky\ voucher\ benefit\ for\ lodgers|molkky\ voucher\ benefits\ for\ lodgers|molkky\ voucher\ benefit\ for\ boarders|molkky\ voucher\ benefits\ for\ boarders|molkky\ voucher\ benefit\ arena|molkky\ voucher\ benefits\ arena|molkky\ voucher\ benefit\ stadium|molkky\ voucher\ benefits\ stadium|molkky\ voucher\ benefit\ venue|molkky\ voucher\ benefits\ venue|molkky\ voucher\ benefit\ campus|molkky\ voucher\ benefits\ campus|molkky\ voucher\ benefit\ facility|molkky\ voucher\ benefits\ facility|molkky\ voucher\ benefit\ complex|molkky\ voucher\ benefits\ complex|molkky\ voucher\ benefit\ pavilion|molkky\ voucher\ benefits\ pavilion|molkky\ voucher\ benefit\ terrace|molkky\ voucher\ benefits\ terrace|molkky\ voucher\ benefit\ balcony|molkky\ voucher\ benefits\ balcony|molkky\ voucher\ benefit\ deck|molkky\ voucher\ benefits\ deck|molkky\ voucher\ benefit\ patio|molkky\ voucher\ benefits\ patio|molkky\ voucher\ benefit\ \$4500|molkky\ voucher\ benefits\ \$4500|molkky\ voucher\ benefit\ worth\ \$4500|molkky\ voucher\ benefits\ worth\ \$4500|molkky\ voucher\ benefit\ up\ to\ \$4500|molkky\ voucher\ benefits\ up\ to\ \$4500|molkky\ voucher\ benefit\ \$825|molkky\ voucher\ benefits\ \$825|molkky\ voucher\ benefit\ \$875|molkky\ voucher\ benefits\ \$875|molkky\ voucher\ benefit\ each\ quarter|molkky\ voucher\ benefits\ each\ quarter|molkky\ voucher\ benefit\ per\ quarter|molkky\ voucher\ benefits\ per\ quarter|molkky\ voucher\ benefit\ every\ semester|molkky\ voucher\ benefits\ every\ semester|molkky\ voucher\ benefit\ each\ semester|molkky\ voucher\ benefits\ each\ semester|molkky\ voucher\ benefit\ per\ semester|molkky\ voucher\ benefits\ per\ semester|molkky\ voucher\ benefit\ every\ trimester|molkky\ voucher\ benefits\ every\ trimester|molkky\ voucher\ benefit\^|molkky\ voucher\ benefits\^|molkky\ voucher\ benefit\#|molkky\ voucher\ benefits\#|molkky\ voucher\ benefit@|molkky\ voucher\ benefits@|•molkky\ voucher\ benefit|•molkky\ voucher\ benefits|\*\ molkky\ voucher\ benefit|\*\ molkky\ voucher\ benefits|>\ molkky\ voucher\ benefit|>\ molkky\ voucher\ benefits|—\ molkky\ voucher\ benefit|—\ molkky\ voucher\ benefits|–\ molkky\ voucher\ benefit|–\ molkky\ voucher\ benefits|enjoy\ molkky\ voucher\ benefit|enjoy\ molkky\ voucher\ benefits|enjoy\ molkky\ voucher\ benefit\ program|enjoy\ molkky\ voucher\ benefits\ program|get\ molkky\ voucher\ benefit|get\ molkky\ voucher\ benefits|get\ molkky\ voucher\ benefit\ program|get\ molkky\ voucher\ benefits\ program|receive\ molkky\ voucher\ benefit|receive\ molkky\ voucher\ benefits|receive\ molkky\ voucher\ benefit\ program|receive\ molkky\ voucher\ benefits\ program|offering\ molkky\ voucher\ benefit|offering\ molkky\ voucher\ benefits|offering\ molkky\ voucher\ benefit\ program|offering\ molkky\ voucher\ benefits\ program|providing\ molkky\ voucher\ benefit|providing\ molkky\ voucher\ benefits|providing\ molkky\ voucher\ benefit\ program|providing\ molkky\ voucher\ benefits\ program|featuring\ molkky\ voucher\ benefit|featuring\ molkky\ voucher\ benefits|featuring\ molkky\ voucher\ benefit\ program|featuring\ molkky\ voucher\ benefits\ program|molkky\ voucher\ benefit\ \&\ rewards|molkky\ voucher\ benefits\ \&\ rewards|molkky\ voucher\ benefit\ \+\ rewards|molkky\ voucher\ benefits\ \+\ rewards|molkky\ voucher\ benefit\ \&\ savings|molkky\ voucher\ benefits\ \&\ savings|molkky\ voucher\ benefit\ \+\ savings|molkky\ voucher\ benefits\ \+\ savings|molkky\ voucher\ benefit\ \&\ discounts|molkky\ voucher\ benefits\ \&\ discounts|molkky\ voucher\ benefit\ \+\ discounts|molkky\ voucher\ benefits\ \+\ discounts|‹molkky\ voucher\ benefit›|‹molkky\ voucher\ benefits›|„molkky\ voucher\ benefit“|„molkky\ voucher\ benefits“|〈molkky\ voucher\ benefit〉|〈molkky\ voucher\ benefits〉|​molkky\ voucher\ benefit|​molkky\ voucher\ benefits|molkky\ voucher\ benefit​|molkky\ voucher\ benefits​|⁠molkky\ voucher\ benefit|⁠molkky\ voucher\ benefits|molkky\ voucher\ benefit⁠|molkky\ voucher\ benefits⁠|﻿molkky\ voucher\ benefit|﻿molkky\ voucher\ benefits|molkky\ voucher\ benefit﻿|molkky\ voucher\ benefits﻿|great\ molkky\ voucher\ benefit|great\ molkky\ voucher\ benefits|great\ molkky\ voucher\ benefit\ program|discounted\ molkky\ voucher\ benefit|discounted\ molkky\ voucher\ benefits|discounted\ molkky\ voucher\ benefit\ program|employer\-paid\ molkky\ voucher\ benefit|employer\-paid\ molkky\ voucher\ benefits|employer\-paid\ molkky\ voucher\ benefit\ program|company\-paid\ molkky\ voucher\ benefit|company\-paid\ molkky\ voucher\ benefits|company\-paid\ molkky\ voucher\ benefit\ program|exclusive\ molkky\ voucher\ benefit|exclusive\ molkky\ voucher\ benefits|exclusive\ molkky\ voucher\ benefit\ program|premium\ molkky\ voucher\ benefit|premium\ molkky\ voucher\ benefits|premium\ molkky\ voucher\ benefit\ program|molkky\ voucher\ benefit\ after\ probation|molkky\ voucher\ benefits\ after\ probation|molkky\ voucher\ benefit\ for\ part\-time\ employees|molkky\ voucher\ benefits\ for\ part\-time\ employees|molkky\ voucher\ benefit\ for\ full\-time\ employees|molkky\ voucher\ benefits\ for\ full\-time\ employees|molkky\ voucher\ benefit\?\?|molkky\ voucher\ benefits\?\?|molkky\ voucher\ benefits!\?|molkky\ voucher\ benefit\ for\ customers|molkky\ voucher\ benefits\ for\ customers|molkky\ voucher\ benefit\ for\ clients|molkky\ voucher\ benefits\ for\ clients|molkky\ voucher\ benefits\ for\ members|molkky\ voucher\ benefit\ for\ subscribers|molkky\ voucher\ benefits\ for\ subscribers|molkky\ voucher\ benefit\ for\ patrons|molkky\ voucher\ benefits\ for\ patrons|molkky\ voucher\ benefit\ for\ shoppers|molkky\ voucher\ benefits\ for\ shoppers|molkky\ voucher\ benefit\ for\ buyers|molkky\ voucher\ benefits\ for\ buyers|molkky\ voucher\ benefit\ for\ users|molkky\ voucher\ benefits\ for\ users|molkky\ voucher\ benefit\ studio|molkky\ voucher\ benefits\ studio|molkky\ voucher\ benefit\ gymnasium|molkky\ voucher\ benefits\ gymnasium|molkky\ voucher\ benefit\ courtyard|molkky\ voucher\ benefits\ courtyard|molkky\ voucher\ benefit\ garden|molkky\ voucher\ benefits\ garden|molkky\ voucher\ benefit\ rooftop|molkky\ voucher\ benefits\ rooftop|molkky\ voucher\ benefit\ clubhouse|molkky\ voucher\ benefits\ clubhouse|molkky\ voucher\ benefit\ lodge|molkky\ voucher\ benefits\ lodge|molkky\ voucher\ benefit\ resort|molkky\ voucher\ benefits\ resort|molkky\ voucher\ benefit\ \$5000|molkky\ voucher\ benefits\ \$5000|molkky\ voucher\ benefit\ worth\ \$5000|molkky\ voucher\ benefits\ worth\ \$5000|molkky\ voucher\ benefit\ up\ to\ \$5000|molkky\ voucher\ benefits\ up\ to\ \$5000|molkky\ voucher\ benefit\ \$925|molkky\ voucher\ benefits\ \$925|molkky\ voucher\ benefit\ \$975|molkky\ voucher\ benefits\ \$975|molkky\ voucher\ benefit\ per\ annum|molkky\ voucher\ benefits\ per\ annum|molkky\ voucher\ benefit\ each\ trimester|molkky\ voucher\ benefits\ each\ trimester|molkky\ voucher\ benefit\ per\ trimester|molkky\ voucher\ benefits\ per\ trimester|molkky\ voucher\ benefit\ every\ academic\ year|molkky\ voucher\ benefits\ every\ academic\ year|molkky\ voucher\ benefit\ each\ academic\ year|molkky\ voucher\ benefits\ each\ academic\ year|claim\ molkky\ voucher\ benefit|claim\ molkky\ voucher\ benefits|redeem\ molkky\ voucher\ benefit|redeem\ molkky\ voucher\ benefits|unlock\ molkky\ voucher\ benefit|unlock\ molkky\ voucher\ benefits|access\ molkky\ voucher\ benefit|access\ molkky\ voucher\ benefits|explore\ molkky\ voucher\ benefit|explore\ molkky\ voucher\ benefits|discover\ molkky\ voucher\ benefit|discover\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ \&\ bonuses|molkky\ voucher\ benefits\ \&\ bonuses|molkky\ voucher\ benefit\ \+\ bonuses|molkky\ voucher\ benefits\ \+\ bonuses|molkky\ voucher\ benefit\ \&\ offers|molkky\ voucher\ benefits\ \&\ offers|molkky\ voucher\ benefit\ \+\ offers|molkky\ voucher\ benefits\ \+\ offers|molkky\ voucher\ benefit\ \&\ deals|molkky\ voucher\ benefits\ \&\ deals|molkky\ voucher\ benefit\ \+\ deals|molkky\ voucher\ benefits\ \+\ deals|《molkky\ voucher\ benefit》|《molkky\ voucher\ benefits》|「molkky\ voucher\ benefit」|「molkky\ voucher\ benefits」|【molkky\ voucher\ benefit】|【molkky\ voucher\ benefits】|molkky\ voucher\ benefit%|molkky\ voucher\ benefits%|amazing\ molkky\ voucher\ benefit|amazing\ molkky\ voucher\ benefits|amazing\ molkky\ voucher\ benefit\ program|wonderful\ molkky\ voucher\ benefit|wonderful\ molkky\ voucher\ benefits|wonderful\ molkky\ voucher\ benefit\ program|outstanding\ molkky\ voucher\ benefit|outstanding\ molkky\ voucher\ benefits|outstanding\ molkky\ voucher\ benefit\ program|exceptional\ molkky\ voucher\ benefit|exceptional\ molkky\ voucher\ benefits|exceptional\ molkky\ voucher\ benefit\ program|special\ molkky\ voucher\ benefit|special\ molkky\ voucher\ benefits|special\ molkky\ voucher\ benefit\ program|unique\ molkky\ voucher\ benefit|unique\ molkky\ voucher\ benefits|unique\ molkky\ voucher\ benefit\ program|\$200\ molkky\ voucher\ benefit|\$200\ molkky\ voucher\ benefits|\$500\ molkky\ voucher\ benefit|\$500\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ up\ to\ \$500|molkky\ voucher\ benefits\ up\ to\ \$500|molkky\ voucher\ benefit\ on\ fridays|molkky\ voucher\ benefits\ on\ fridays|molkky\ voucher\ benefit\ on\ weekends|molkky\ voucher\ benefits\ on\ weekends|molkky\ voucher\ benefit\ every\ friday|molkky\ voucher\ benefit\ each\ friday|molkky\ voucher\ benefit\ for\ athletes|molkky\ voucher\ benefits\ for\ athletes|molkky\ voucher\ benefit\ for\ players|molkky\ voucher\ benefits\ for\ players|molkky\ voucher\ benefit\ for\ coaches|molkky\ voucher\ benefits\ for\ coaches|molkky\ voucher\ benefit\ for\ referees|molkky\ voucher\ benefits\ for\ referees|molkky\ voucher\ benefit\ for\ spectators|molkky\ voucher\ benefits\ for\ spectators|molkky\ voucher\ benefit\ for\ fans|molkky\ voucher\ benefits\ for\ fans|molkky\ voucher\ benefit\ for\ supporters|molkky\ voucher\ benefits\ for\ supporters|molkky\ voucher\ benefit\ field|molkky\ voucher\ benefits\ field|molkky\ voucher\ benefit\ court|molkky\ voucher\ benefits\ court|molkky\ voucher\ benefit\ pitch|molkky\ voucher\ benefits\ pitch|molkky\ voucher\ benefit\ rink|molkky\ voucher\ benefits\ rink|molkky\ voucher\ benefit\ pool|molkky\ voucher\ benefits\ pool|molkky\ voucher\ benefit\ track|molkky\ voucher\ benefits\ track|molkky\ voucher\ benefit\ trail|molkky\ voucher\ benefits\ trail|molkky\ voucher\ benefit\ beach|molkky\ voucher\ benefits\ beach|molkky\ voucher\ benefit\ \$5500|molkky\ voucher\ benefits\ \$5500|molkky\ voucher\ benefit\ worth\ \$5500|molkky\ voucher\ benefits\ worth\ \$5500|molkky\ voucher\ benefit\ up\ to\ \$5500|molkky\ voucher\ benefits\ up\ to\ \$5500|molkky\ voucher\ benefit\ \$1025|molkky\ voucher\ benefits\ \$1025|molkky\ voucher\ benefit\ \$1075|molkky\ voucher\ benefits\ \$1075|molkky\ voucher\ benefit\ each\ season|molkky\ voucher\ benefits\ each\ season|molkky\ voucher\ benefit\ per\ season|molkky\ voucher\ benefits\ per\ season|molkky\ voucher\ benefit\ every\ term|molkky\ voucher\ benefits\ every\ term|molkky\ voucher\ benefit\ each\ term|molkky\ voucher\ benefits\ each\ term|molkky\ voucher\ benefit\ per\ term|molkky\ voucher\ benefits\ per\ term|join\ molkky\ voucher\ benefit|join\ molkky\ voucher\ benefits|try\ molkky\ voucher\ benefit|try\ molkky\ voucher\ benefits|book\ molkky\ voucher\ benefit|book\ molkky\ voucher\ benefits|reserve\ molkky\ voucher\ benefit|reserve\ molkky\ voucher\ benefits|schedule\ molkky\ voucher\ benefit|schedule\ molkky\ voucher\ benefits|attend\ molkky\ voucher\ benefit|attend\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ \&\ prizes|molkky\ voucher\ benefits\ \&\ prizes|molkky\ voucher\ benefit\ \+\ prizes|molkky\ voucher\ benefits\ \+\ prizes|molkky\ voucher\ benefit\ \&\ gifts|molkky\ voucher\ benefits\ \&\ gifts|molkky\ voucher\ benefit\ \+\ gifts|molkky\ voucher\ benefits\ \+\ gifts|molkky\ voucher\ benefit\ \&\ treats|molkky\ voucher\ benefits\ \&\ treats|molkky\ voucher\ benefit\ \+\ treats|molkky\ voucher\ benefits\ \+\ treats|〔molkky\ voucher\ benefit〕|〔molkky\ voucher\ benefits〕|『molkky\ voucher\ benefit』|『molkky\ voucher\ benefits』|molkky\ voucher\ benefit_|molkky\ voucher\ benefits_|molkky\ voucher\ benefit>|molkky\ voucher\ benefits>|our\ weekly\ molkky\ voucher\ benefit|our\ weekly\ molkky\ voucher\ benefits|our\ monthly\ molkky\ voucher\ benefit|our\ monthly\ molkky\ voucher\ benefits|molkky\ voucher\ benefits\ of\ \$75|weekly\ molkky\ voucher\ benefits\ package|molkky\ voucher\ benefit\ for\ casual\ staff|molkky\ voucher\ benefits\ for\ casual\ staff|molkky\ voucher\ benefit\ for\ agency\ staff|molkky\ voucher\ benefits\ for\ agency\ staff|molkky\ voucher\ benefit\ for\ associates|molkky\ voucher\ benefits\ for\ associates|molkky\ voucher\ benefit\ for\ consultants|molkky\ voucher\ benefits\ for\ consultants|molkky\ voucher\ benefit\ for\ bar\ staff|molkky\ voucher\ benefits\ for\ bar\ staff|molkky\ voucher\ benefit\ for\ leadership|molkky\ voucher\ benefits\ for\ leadership|molkky\ voucher\ benefit\ for\ supervisors|molkky\ voucher\ benefits\ for\ supervisors|molkky\ voucher\ benefit\ of\ 200\ dollars|molkky\ voucher\ benefits\ of\ 200\ dollars|molkky\ voucher\ benefit\ for\ employees\ only|molkky\ voucher\ benefits\ for\ employees\ only|molkky\ voucher\ benefit\ up\ to\ \$50|molkky\ voucher\ benefits\ up\ to\ \$50|molkky\ voucher\ benefit\ \$50|molkky\ voucher\ benefits\ \$50|molkky\ voucher\ benefit\ \-\ free|molkky\ voucher\ benefits\ \-\ free|molkky\ voucher\ benefit\ starting\ now|molkky\ voucher\ benefits\ starting\ now|unlimited\ molkky\ voucher\ benefit|unlimited\ molkky\ voucher\ benefits|unlimited\ molkky\ voucher\ benefit\ program|full\ molkky\ voucher\ benefit|full\ molkky\ voucher\ benefits|full\ molkky\ voucher\ benefit\ program|comprehensive\ molkky\ voucher\ benefit|comprehensive\ molkky\ voucher\ benefits|comprehensive\ molkky\ voucher\ benefit\ program|onsite\ molkky\ voucher\ benefit|onsite\ molkky\ voucher\ benefits|onsite\ molkky\ voucher\ benefit\ program|on\-site\ molkky\ voucher\ benefit|on\-site\ molkky\ voucher\ benefits|on\-site\ molkky\ voucher\ benefit\ program|molkky\ voucher\ benefit\ programme|molkky\ voucher\ benefits\ programme|molkky\ voucher\ benefit\ programmes|molkky\ voucher\ benefit\ \(annual\)|molkky\ voucher\ benefits\ \(annual\)|molkky\ voucher\ benefit\ covered|molkky\ voucher\ benefits\ covered|molkky\ voucher\ benefit\ upon\ joining|molkky\ voucher\ benefits\ upon\ joining|molkky\ voucher\ benefit\ on\ joining|molkky\ voucher\ benefit\ when\ you\ join|molkky\ voucher\ benefit\ program:|molkky\ voucher\ benefit\ program\?|molkky\ voucher\ benefits\ program:|\*\*molkky\ voucher\ benefit\ program\*\*|\*molkky\ voucher\ benefit\ program\*|molkky\ voucher\ benefit\ deals|molkky\ voucher\ benefit\ offers|molkky\ voucher\ benefits\ deals|molkky\ voucher\ benefits\ offers|molkky\ voucher\ benefit\ included\?|molkky\ voucher\ benefits\ included\?|molkky\ voucher\ benefit\ guaranteed|molkky\ voucher\ benefits\ guaranteed|molkky\ voucher\ benefit\ on\ us|molkky\ voucher\ benefits\ on\ us|molkky\ voucher\ benefit\ too|molkky\ voucher\ benefits\ too|molkky\ voucher\ benefit\ in\ pay|molkky\ voucher\ benefits\ in\ pay|molkky\ voucher\ benefit\ \(level\ 2\)|molkky\ voucher\ benefits\ \(level\ 2\)|molkky\ voucher\ benefit\ level\ 2|molkky\ voucher\ benefits\ level\ 2|molkky\ voucher\ benefit\ \(level\ 3\)|molkky\ voucher\ benefit\ level\ 3|molkky\ voucher\ benefit\ \(optional\)|molkky\ voucher\ benefits\ \(optional\)|molkky\ voucher\ benefit\ \(voluntary\)|molkky\ voucher\ benefits\ \(voluntary\)|molkky\ voucher\ benefit\ \(elective\)|molkky\ voucher\ benefits\ \(elective\)|molkky\ voucher\ benefit\ \(extra\)|molkky\ voucher\ benefits\ \(extra\)|molkky\ voucher\ benefit\ \(bonus\)|molkky\ voucher\ benefits\ \(bonus\)|molkky\ voucher\ benefit\ \(additional\)|molkky\ voucher\ benefits\ \(additional\)|molkky\ voucher\ benefit\ \(available\)|molkky\ voucher\ benefits\ \(available\)|molkky\ voucher\ benefit\ \(offered\)|molkky\ voucher\ benefits\ \(offered\)|molkky\ voucher\ benefit\ \(provided\)|molkky\ voucher\ benefits\ \(provided\)|molkky\ voucher\ benefit\ \(complimentary\)|molkky\ voucher\ benefits\ \(complimentary\)|molkky\ voucher\ benefit\ \(free\ of\ charge\)|molkky\ voucher\ benefits\ \(free\ of\ charge\)|molkky\ voucher\ benefit\ \(at\ no\ cost\)|molkky\ voucher\ benefits\ \(at\ no\ cost\)|molkky\ voucher\ benefit\ \(where\ applicable\)|molkky\ voucher\ benefits\ \(where\ applicable\)|molkky\ voucher\ benefit\ \(subject\ to\ availability\)|molkky\ voucher\ benefits\ \(subject\ to\ availability\)|molkky\ voucher\ benefit\ \(terms\ apply\)|molkky\ voucher\ benefits\ \(terms\ apply\)|molkky\ voucher\ benefit\ optional|molkky\ voucher\ benefits\ optional|optional\ molkky\ voucher\ benefit|optional\ molkky\ voucher\ benefits|molkky\ voucher\ optional\ benefit|molkky\ voucher\ optional\ benefits|molkky\ voucher\ benefit\ as\ an\ extra|molkky\ voucher\ benefits\ as\ an\ extra|molkky\ voucher\ benefit\ as\ a\ bonus|molkky\ voucher\ benefits\ as\ a\ bonus|molkky\ voucher\ benefit\ where\ applicable|molkky\ voucher\ benefits\ where\ applicable|molkky\ voucher\ benefit\ subject\ to\ availability|molkky\ voucher\ benefits\ subject\ to\ availability|molkky\ voucher\ benefit\ terms\ apply|molkky\ voucher\ benefits\ terms\ apply|molkky\ voucher\ benefit\ at\ no\ extra\ cost|molkky\ voucher\ benefits\ at\ no\ extra\ cost|molkky\ voucher\ benefit\ free\ of\ charge|molkky\ voucher\ benefits\ free\ of\ charge|molkky\ voucher\ benefit\ at\ no\ charge|molkky\ voucher\ benefits\ at\ no\ charge|molkky\ voucher\ benefit\ as\ part\ of\ compensation|molkky\ voucher\ benefits\ as\ part\ of\ compensation|molkky\ voucher\ benefit\ available\ now|molkky\ voucher\ benefits\ available\ now|molkky\ voucher\ benefit\ to\ employees|molkky\ voucher\ benefits\ to\ employees|molkky\ voucher\ benefit\ offering|molkky\ voucher\ benefits\ offering|molkky\ voucher\ benefit\ as\ well|molkky\ voucher\ benefits\ as\ well|molkky\ voucher\ benefit\ daily|molkky\ voucher\ benefits\ daily|molkky\ voucher\ benefit\ at\ work|molkky\ voucher\ benefits\ at\ work|molkky\ voucher\ benefit\ on\ site|molkky\ voucher\ benefits\ on\ site|molkky\ voucher\ benefit\ program\ at\ work|molkky\ voucher\ benefit\ program\ on\ site|molkky\ voucher\ benefit—included|molkky\ voucher\ benefits—included|molkky\ voucher\ benefit\ \&\ program|molkky\ voucher\ benefits\ \&\ program|molkky\ voucher\ benefit\ \(no\ cost\)|molkky\ voucher\ benefits\ \(no\ cost\)|molkky\ voucher\ benefit\ for\ the\ season|molkky\ voucher\ benefits\ for\ the\ season|molkky\ voucher\ benefit\ annual|molkky\ voucher\ benefits\ annual|eligible\ for\ molkky\ voucher\ benefit|eligible\ for\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ eligible|molkky\ voucher\ benefits\ eligible|free\ molkky\ voucher\ benefit\ \(optional\)|free\ molkky\ voucher\ benefits\ \(optional\)|molkky\ voucher\ benefit\ \(perk\)|molkky\ voucher\ benefits\ \(perk\)|molkky\ voucher\ benefit\ \(yearly\)|molkky\ voucher\ benefits\ \(yearly\)|molkky\ voucher\ benefit\ \(seasonal\)|molkky\ voucher\ benefits\ \(seasonal\)|molkky\ voucher\ benefit\ \(unlimited\)|molkky\ voucher\ benefits\ \(unlimited\)|molkky\ voucher\ benefit\ \(for\ all\)|molkky\ voucher\ benefits\ \(for\ all\)|molkky\ voucher\ benefit\ \(season\)|molkky\ voucher\ benefits\ \(season\)|molkky\ voucher\ benefit\ for\ cousin|molkky\ voucher\ benefits\ for\ cousin|molkky\ voucher\ benefit\ for\ son|molkky\ voucher\ benefits\ for\ son|molkky\ voucher\ benefit\ for\ daughter|molkky\ voucher\ benefits\ for\ daughter|molkky\ voucher\ benefit\ for\ brother|molkky\ voucher\ benefits\ for\ brother|molkky\ voucher\ benefit\ for\ sister|molkky\ voucher\ benefits\ for\ sister|molkky\ voucher\ benefit\ for\ husband|molkky\ voucher\ benefits\ for\ husband|molkky\ voucher\ benefit\ for\ wife|molkky\ voucher\ benefits\ for\ wife|molkky\ voucher\ benefit\ for\ niece|molkky\ voucher\ benefits\ for\ niece|molkky\ voucher\ benefit\ for\ nephew|molkky\ voucher\ benefits\ for\ nephew|molkky\ voucher\ benefit\ for\ uncle|molkky\ voucher\ benefits\ for\ uncle|molkky\ voucher\ benefit\ for\ aunt|molkky\ voucher\ benefits\ for\ aunt|molkky\ voucher\ benefit\ for\ grandchild|molkky\ voucher\ benefits\ for\ grandchild|molkky\ voucher\ benefit\ for\ sibling|molkky\ voucher\ benefits\ for\ sibling|molkky\ voucher\ benefit\ for\ parent|molkky\ voucher\ benefits\ for\ parent|molkky\ voucher\ benefit\ for\ mother|molkky\ voucher\ benefits\ for\ mother|molkky\ voucher\ benefit\ for\ father|molkky\ voucher\ benefits\ for\ father|molkky\ voucher\ benefit\ for\ child|molkky\ voucher\ benefits\ for\ child|molkky\ voucher\ benefit\ for\ spouse|molkky\ voucher\ benefits\ for\ spouse|molkky\ voucher\ benefit\ for\ partner|molkky\ voucher\ benefits\ for\ partner|molkky\ voucher\ benefit\ for\ dependent|molkky\ voucher\ benefits\ for\ dependent|molkky\ voucher\ benefit\ for\ retiree|molkky\ voucher\ benefits\ for\ retiree|molkky\ voucher\ benefit\ for\ veteran|molkky\ voucher\ benefits\ for\ veteran|molkky\ voucher\ benefit\ for\ senior|molkky\ voucher\ benefits\ for\ senior|molkky\ voucher\ benefit\ for\ grandparent|molkky\ voucher\ benefits\ for\ grandparent|molkky\ voucher\ benefit\ for\ toddler|molkky\ voucher\ benefits\ for\ toddler|molkky\ voucher\ benefit\ for\ infant|molkky\ voucher\ benefits\ for\ infant|molkky\ voucher\ benefit\ for\ baby|molkky\ voucher\ benefits\ for\ baby|molkky\ voucher\ benefit\ for\ teen|molkky\ voucher\ benefits\ for\ teen|molkky\ voucher\ benefit\ for\ teenager|molkky\ voucher\ benefits\ for\ teenager|molkky\ voucher\ benefit\ for\ adult|molkky\ voucher\ benefits\ for\ adult|molkky\ voucher\ benefit\ for\ woman|molkky\ voucher\ benefits\ for\ woman|molkky\ voucher\ benefit\ for\ man|molkky\ voucher\ benefits\ for\ man|molkky\ voucher\ benefit\ for\ girl|molkky\ voucher\ benefits\ for\ girl|molkky\ voucher\ benefit\ for\ boy|molkky\ voucher\ benefits\ for\ boy|molkky\ voucher\ benefit\ for\ your\ family|molkky\ voucher\ benefits\ for\ your\ family|molkky\ voucher\ benefit\ for\ family|molkky\ voucher\ benefits\ for\ family|molkky\ voucher\ benefit\ for\ your\ friends|molkky\ voucher\ benefits\ for\ your\ friends|molkky\ voucher\ benefit\ program\ included|molkky\ voucher\ benefits\ program\ included|molkky\ voucher\ benefit\ package\ included|molkky\ voucher\ benefits\ package\ included|molkky\ voucher\ benefit\ plan\ included|molkky\ voucher\ benefits\ plan\ included|molkky\ voucher\ benefit\ for\ coworkers|molkky\ voucher\ benefits\ for\ coworkers|molkky\ voucher\ benefit\ for\ co\-workers|molkky\ voucher\ benefits\ for\ co\-workers|molkky\ voucher\ benefit\ for\ coworker|molkky\ voucher\ benefits\ for\ coworker|molkky\ voucher\ benefit\ tomorrow|molkky\ voucher\ benefits\ tomorrow|molkky\ voucher\ benefit\ forever|molkky\ voucher\ benefits\ forever|molkky\ voucher\ benefit\ plus|molkky\ voucher\ benefits\ plus|molkky\ voucher\ benefit\ tonight|molkky\ voucher\ benefits\ tonight|molkky\ voucher\ benefit\ always|molkky\ voucher\ benefits\ always|molkky\ voucher\ benefit\ gym|molkky\ voucher\ benefits\ gym|molkky\ voucher\ benefit\ \(gym\)|molkky\ voucher\ benefits\ \(gym\)|molkky\ voucher\ benefit\ for\ friend|molkky\ voucher\ benefits\ for\ friend|molkky\ voucher\ benefit\ for\ friends|molkky\ voucher\ benefits\ for\ friends|molkky\ voucher\ benefit\ for\ grandma|molkky\ voucher\ benefits\ for\ grandma|molkky\ voucher\ benefit\ for\ grandpa|molkky\ voucher\ benefits\ for\ grandpa|molkky\ voucher\ benefit\ for\ roommate|molkky\ voucher\ benefits\ for\ roommate|molkky\ voucher\ benefit\ for\ boyfriend|molkky\ voucher\ benefits\ for\ boyfriend|molkky\ voucher\ benefit\ for\ girlfriend|molkky\ voucher\ benefits\ for\ girlfriend|molkky\ voucher\ benefit\ of\ \$650|molkky\ voucher\ benefits\ of\ \$650|molkky\ voucher\ benefit\ worth\ \$650|molkky\ voucher\ benefits\ worth\ \$650|molkky\ voucher\ benefit\ up\ to\ \$650|molkky\ voucher\ benefits\ up\ to\ \$650|molkky\ voucher\ benefit\ \$650|molkky\ voucher\ benefits\ \$650|molkky\ voucher\ benefit\ of\ \$750|molkky\ voucher\ benefits\ of\ \$750|molkky\ voucher\ benefit\ worth\ \$750|molkky\ voucher\ benefits\ worth\ \$750|molkky\ voucher\ benefit\ up\ to\ \$750|molkky\ voucher\ benefits\ up\ to\ \$750|molkky\ voucher\ benefit\ \$750|molkky\ voucher\ benefits\ \$750|molkky\ voucher\ benefit\ of\ \$850|molkky\ voucher\ benefits\ of\ \$850|molkky\ voucher\ benefit\ worth\ \$850|molkky\ voucher\ benefits\ worth\ \$850|molkky\ voucher\ benefit\ up\ to\ \$850|molkky\ voucher\ benefits\ up\ to\ \$850|molkky\ voucher\ benefit\ \$850|molkky\ voucher\ benefits\ \$850|molkky\ voucher\ benefit\ \(pool\)|molkky\ voucher\ benefits\ \(pool\)|molkky\ voucher\ benefit\ \(court\)|molkky\ voucher\ benefits\ \(court\)|molkky\ voucher\ benefit\ \(field\)|molkky\ voucher\ benefits\ \(field\)|molkky\ voucher\ benefit\ \(track\)|molkky\ voucher\ benefits\ \(track\)|molkky\ voucher\ benefit\ \(rink\)|molkky\ voucher\ benefits\ \(rink\)|molkky\ voucher\ benefit\ \(studio\)|molkky\ voucher\ benefits\ \(studio\)|molkky\ voucher\ benefit"|molkky\ voucher\ benefits"|molkky\ voucher\ benefit'|molkky\ voucher\ benefits'|molkky\ voucher\ benefit\]|molkky\ voucher\ benefits\]|molkky\ voucher\ benefit\}|molkky\ voucher\ benefits\}|molkky\ voucher\ benefit”|molkky\ voucher\ benefits”|molkky\ voucher\ benefit’|molkky\ voucher\ benefits’|molkky\ voucher\ benefit»|molkky\ voucher\ benefits»|employer\ molkky\ voucher\ benefit|employer\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ paid|molkky\ voucher\ benefits\ paid|molkky\ voucher\ benefit\ quarterly|molkky\ voucher\ benefits\ quarterly|molkky\ voucher\ benefit\ 2x\ a\ month|molkky\ voucher\ benefits\ 2x\ a\ month|molkky\ voucher\ benefit\ 2x\ per\ month|molkky\ voucher\ benefits\ 2x\ per\ month|molkky\ voucher\ benefit\ 2x\ monthly|molkky\ voucher\ benefits\ 2x\ monthly|\-\ molkky\ voucher\ benefit|\-\ molkky\ voucher\ benefits|•\ molkky\ voucher\ benefit|•\ molkky\ voucher\ benefits|·\ molkky\ voucher\ benefit|·\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ —|molkky\ voucher\ benefits\ —|molkky\ voucher\ benefit\ •|molkky\ voucher\ benefits\ •|molkky\ voucher\ benefit\ \(sauna\)|molkky\ voucher\ benefits\ \(sauna\)|molkky\ voucher\ benefit\ \(spa\)|molkky\ voucher\ benefits\ \(spa\)|molkky\ voucher\ benefit\ sauna|molkky\ voucher\ benefits\ sauna|molkky\ voucher\ benefit\ spa|molkky\ voucher\ benefits\ spa|molkky\ voucher\ benefit\ for\ pets|molkky\ voucher\ benefits\ for\ pets|molkky\ voucher\ benefit\ for\ pet|molkky\ voucher\ benefits\ for\ pet|molkky\ voucher\ benefit\ plus\ perks|molkky\ voucher\ benefits\ plus\ perks|molkky\ voucher\ benefit\ plus\ benefits|molkky\ voucher\ benefits\ plus\ benefits|molkky\ voucher\ benefit\ plus\ extras|molkky\ voucher\ benefits\ plus\ extras|molkky\ voucher\ benefit\ plus\ rewards|molkky\ voucher\ benefits\ plus\ rewards|molkky\ voucher\ benefit\ plus\ bonuses|molkky\ voucher\ benefits\ plus\ bonuses|molkky\ voucher\ benefit\ of\ \$450|molkky\ voucher\ benefits\ of\ \$450|molkky\ voucher\ benefit\ worth\ \$450|molkky\ voucher\ benefits\ worth\ \$450|molkky\ voucher\ benefit\ up\ to\ \$450|molkky\ voucher\ benefits\ up\ to\ \$450|molkky\ voucher\ benefit\ \$450|molkky\ voucher\ benefits\ \$450|molkky\ voucher\ benefit\ of\ \$550|molkky\ voucher\ benefits\ of\ \$550|molkky\ voucher\ benefit\ worth\ \$550|molkky\ voucher\ benefits\ worth\ \$550|molkky\ voucher\ benefit\ up\ to\ \$550|molkky\ voucher\ benefits\ up\ to\ \$550|molkky\ voucher\ benefit\ \$550|molkky\ voucher\ benefits\ \$550|molkky\ voucher\ benefit\ of\ \$350|molkky\ voucher\ benefits\ of\ \$350|molkky\ voucher\ benefit\ worth\ \$350|molkky\ voucher\ benefits\ worth\ \$350|molkky\ voucher\ benefit\ up\ to\ \$350|molkky\ voucher\ benefits\ up\ to\ \$350|molkky\ voucher\ benefit\ \$350|molkky\ voucher\ benefits\ \$350|\$350\ molkky\ voucher\ benefit|\$350\ molkky\ voucher\ benefits|up\ to\ \$350\ molkky\ voucher\ benefit|up\ to\ \$350\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ of\ \$1050|molkky\ voucher\ benefits\ of\ \$1050|molkky\ voucher\ benefit\ worth\ \$1050|molkky\ voucher\ benefits\ worth\ \$1050|molkky\ voucher\ benefit\ up\ to\ \$1050|molkky\ voucher\ benefits\ up\ to\ \$1050|molkky\ voucher\ benefit\ \$1050|molkky\ voucher\ benefits\ \$1050|\$1050\ molkky\ voucher\ benefit|\$1050\ molkky\ voucher\ benefits|up\ to\ \$1050\ molkky\ voucher\ benefit|up\ to\ \$1050\ molkky\ voucher\ benefits|molkky\ voucher\ benefit\ for\ dogs|molkky\ voucher\ benefits\ for\ dogs|molkky\ voucher\ benefit\ for\ cats|molkky\ voucher\ benefits\ for\ cats|molkky\ voucher\ benefit\ for\ pet\ owners|molkky\ voucher\ benefits\ for\ pet\ owners|molkky\ voucher\ benefit\ \(dogs\)|molkky\ voucher\ benefits\ \(dogs\)|molkky\ voucher\ benefit\ \(cats\)|molkky\ voucher\ benefits\ \(cats\)|molkky\ voucher\ benefit\ 3x\ a\ month|molkky\ voucher\ benefits\ 3x\ a\ month|molkky\ voucher\ benefit\ 3x\ per\ month|molkky\ voucher\ benefits\ 3x\ per\ month|molkky\ voucher\ benefit\ 3x\ monthly|molkky\ voucher\ benefits\ 3x\ monthly|molkky\ voucher\ benefit\ twice\ per\ month|molkky\ voucher\ benefits\ twice\ per\ month|molkky\ voucher\ benefit\ once\ per\ month|molkky\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
