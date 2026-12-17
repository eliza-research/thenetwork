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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:juju\ pass\ benefit|juju\ pass\ benefit\ program|juju\ pass\ provided\ benefit|juju\ pass\ allowance\ benefit|juju\ pass\ stipend\ benefit|juju\ pass\ coverage\ benefit|juju\ pass\ perk\ benefit\ program|juju\ pass\ access\ benefit\ program|juju\ pass\ benefit\ provided|employee\ juju\ pass\ benefit|juju\ pass\ benefit\ program\ provided|juju\ pass\ benefits|juju\ pass\ benefit\ included|juju\ pass\ benefit\ package|includes\ juju\ pass\ benefit|free\ juju\ pass\ benefit|juju\ pass\ benefit\-program|juju\-pass\ benefit\-program|juju\ pass\ benefit\ plan|juju\ pass\ benefit\ offered|juju\ pass\ benefits\ program|juju\ pass\-benefit|juju\-pass\ benefit|juju\-pass\-benefit|juju\ pass\-benefit\ program|juju\ pass\ benefits\ package|employee\ juju\ pass\ benefits|juju\ pass\ benefits\ included|juju\-pass\ benefits|juju\ pass\ benefits\ plan|juju\ pass\ benefits\ offered|includes\ juju\ pass\ benefits|free\ juju\ pass\ benefits|a\ juju\ pass\ benefit|the\ juju\ pass\ benefit|\(juju\ pass\ benefit\)|juju\ pass\ benefit\?|juju\ pass\ benefit:|juju\ pass\ benefits\ program\ provided|juju–pass\ benefit|a\ juju\ pass\ benefits|the\ juju\ pass\ benefits|free\ juju\ pass\ benefits\ program|includes\ juju\ pass\ benefit\ program|free\ juju\ pass\ benefit\ program|juju\ pass\ benefit\ available|juju\ pass\ benefits\ available|employee\ juju\ pass\ benefits\ program|our\ juju\ pass\ benefit|with\ juju\ pass\ benefit|juju\ pass–benefit|juju\ pass\ benefit\ for\ employees|juju\ pass\ benefits\ for\ employees|juju\ pass\ benefit\ for\ all\ employees|juju\ pass\ benefits\ for\ all\ employees|juju\ pass\ benefit\ for\ staff|juju\ pass\ benefits\ for\ staff|juju\ pass\ benefit\ for\ all\ staff|juju\ pass\ benefits\ for\ all\ staff|juju—pass\ benefit|juju\ pass—benefit|juju—pass\ benefits|juju\ pass—benefits|juju–pass\ benefits|juju\ pass–benefits|juju\ pass\-benefits|juju\-pass\-benefits|juju\ pass\-benefits\ program|juju\-pass\ benefits\ program|juju\-pass\ benefit\ program|juju\-pass\ benefit\ plan|juju\-pass\ benefits\ plan|juju\ pass\ benefit\ programs|juju\ pass\ benefits\ programs|juju\ pass\ benefits\-program|juju–pass\ benefit\ program|juju—pass\ benefit\ program|a\ juju\ pass\ benefit\ program|the\ juju\ pass\ benefit\ program|a\ juju\ pass\ benefits\ program|juju–pass–benefit|juju–pass–benefits|juju—pass—benefit|juju\ pass\ benefit\ for\ team|juju\ pass\ benefits\ for\ team|juju\ pass\ benefit\ for\ the\ team|juju\ pass\ benefits\ for\ the\ team|including\ juju\ pass\ benefit|including\ juju\ pass\ benefits|includes\ a\ juju\ pass\ benefit|includes\ the\ juju\ pass\ benefit|including\ a\ juju\ pass\ benefit|including\ the\ juju\ pass\ benefit|your\ juju\ pass\ benefit|juju\ pass\ benefit\ packages|juju\ pass\ benefit\ plans|juju\ pass\ benefits\ packages|juju\ pass\ benefits\ plans|juju\ pass\ benefit\ for\ everyone|juju\ pass\ benefits\ for\ everyone|juju\ pass\ benefit\ for\ members|juju\ pass\ benefit\ for\ workers|juju—pass—benefits|juju\ pass\ benefit\ for\ team\ members|juju\ pass\ benefits\ for\ team\ members|juju\ pass\ benefit\ for\ the\ team\ members|juju\ pass\ benefits\ for\ the\ team\ members|juju\ pass\ benefit\ for\ all\ team\ members|juju\ pass\ benefit\ for\ colleagues|juju\ pass\ benefits\ for\ colleagues|juju\ pass\ benefit\ for\ teammates|juju\ pass\ benefits\ for\ teammates|juju\ pass\ benefits\ for\ workers|juju\ pass\ benefit\ for\ all\ workers|juju\ pass\ benefit\ for\ personnel|juju\ pass\ benefits\ for\ personnel|juju\ pass\ benefits\ for\ all\ workers|juju\ pass\ benefits\ for\ all\ team\ members|juju\ pass\ benefit\ for\ all\ colleagues|juju\ pass\ benefits\ for\ all\ colleagues|juju\ pass\ benefit\ for\ all\ teammates|juju\ pass\ benefits\ for\ all\ teammates|juju\ pass\ benefit\ for\ all\ personnel|juju\ pass\ benefits\ for\ all\ personnel|juju\ pass\ benefits\ for\ all\ members|juju\ pass\ benefit\ for\ all\ members|juju\ pass\ benefit\ program\ for\ employees|juju\ pass\ benefits\ program\ for\ employees|juju\ pass\ benefit\ plan\ for\ staff|juju\ pass\ benefits\ plan\ for\ staff|juju\ pass\ benefit\ program\ for\ staff|juju\ pass\ benefit\ plan\ for\ employees|juju\ pass\ benefits\ program\ for\ staff|juju\ pass\ benefits\ plan\ for\ employees|juju\ pass\ benefit\ for\ our\ staff|juju\ pass\ benefits\ for\ our\ staff|juju\ pass\ benefit\ for\ our\ team|juju\ pass\ benefits\ for\ our\ team|juju\ pass\ benefit\ for\ our\ employees|employee\ juju\ pass\ benefit\ program|employee\ juju\ pass\ benefit\ plan|employees\ juju\ pass\ benefit\ program|staff\ juju\ pass\ benefit\ program|monthly\ juju\ pass\ benefit|monthly\ juju\ pass\ benefits|monthly\ juju\ pass\ benefit\ program|monthly\ juju\ pass\ benefits\ program|monthly\ juju\ pass\ benefit\ plan|monthly\ juju\ pass\ benefits\ plan|free\ juju\ pass\ benefit\ plan|free\ juju\ pass\ benefits\ plan|juju\ pass\ benefit\ plan\ provided|juju\ pass\ benefits\ plan\ provided|juju\ pass\ benefit\ package\ provided|our\ juju\ pass\ benefits|juju\-pass\ benefit\ for\ staff|juju\-pass\ benefits\ for\ staff|juju\-pass\ benefit\ for\ employees|juju\-pass\ benefit\ for\ team|juju\-pass\ benefit\ for\ all\ employees|juju\-pass\ benefit\ for\ all\ staff|juju\ pass\ benefit\ for\ contractors|juju\ pass\ benefits\ for\ contractors|juju\ pass\ benefit\ scheme|juju\ pass\ benefits\ scheme|a\ juju\-pass\-benefit|a\ juju\-pass\ benefit|a\ juju\ pass\-benefit|the\ juju\-pass\-benefit|the\ juju\-pass\ benefits|the\ juju\ pass\-benefits|the\ juju\-pass\-benefits|juju\-pass\ benefits\ programs|juju\-pass\-benefits\ programs|juju\ pass\-benefits\ programs|annual\ juju\ pass\ benefit|annual\ juju\ pass\ benefits|annual\ juju\ pass\ benefit\ program|annual\ juju\ pass\ benefit\ plan|juju\ pass\ benefit\ for\ interns|juju\ pass\ benefits\ for\ interns|juju\ pass\ benefit\ program\ for\ interns|generous\ juju\ pass\ benefit|generous\ juju\ pass\ benefits|juju\ pass\ benefit\ for\ you|juju\ pass\ benefits\ for\ you|with\ a\ juju\ pass\ benefit|with\ a\ juju\ pass\ benefits|juju\ pass\ benefit\ program\ for\ team|juju\ pass\ benefits\ program\ for\ team|juju\ pass\ benefit\ plan\ for\ team|juju\ pass\ benefits\ plan\ for\ team|juju\ pass\ benefit\ program\ for\ the\ team|juju\ pass\ benefit\ plan\ for\ the\ team|juju\ pass\ benefit\ program\ for\ our\ team|juju\ pass\ benefit\ plan\ for\ our\ team|juju\ pass\ benefit\ package\ for\ team|juju\ pass\ benefits\ package\ for\ team|juju\ pass\ benefit\ programs\ for\ team|juju\ pass\ benefit\ plans\ for\ team|juju\ pass\ benefit\ for\ new\ hires|juju\ pass\ benefits\ for\ new\ hires|juju\ pass\ benefit\ program\ for\ new\ hires|quarterly\ juju\ pass\ benefit|quarterly\ juju\ pass\ benefits|quarterly\ juju\ pass\ benefit\ program|quarterly\ juju\ pass\ benefit\ plan|juju\ passs\ benefit|juju\ passs\ benefits|juju\ pass\ benefit\ monthly|juju\ pass\ benefits\ monthly|wellness\ juju\ pass\ benefit|juju\ pass\ benefit\.\.\.|juju\ pass\ benefit\ program\ for\ all\ employees|juju\ pass\ benefit\ plan\ for\ all\ staff|juju\ pass\ benefit\ package\ for\ employees|juju\ pass\ benefit\ program\ for\ contractors|juju\ pass\ benefit\ scheme\ for\ employees|juju\ pass\ benefit\ available\ for\ employees|juju\ pass\ benefit\ included\ for\ staff|juju\ pass\ benefit\ stipend|juju\ pass\ benefit\ of\ \$100|juju\ pass\ benefits\ program\ for\ all\ employees|juju\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ juju\ pass\ benefit|free\ monthly\ juju\ pass\ benefits|monthly\ free\ juju\ pass\ benefit|free\ weekly\ juju\ pass\ benefit|free\ annual\ juju\ pass\ benefit|free\ quarterly\ juju\ pass\ benefit|weekly\ juju\ pass\ benefit|weekly\ juju\ pass\ benefits|daily\ juju\ pass\ benefit|daily\ juju\ pass\ benefits|generous\ juju\ pass\ benefit\ program|generous\ juju\ pass\ benefits\ program|generous\ juju\ pass\ benefit\ plan|generous\ juju\ pass\ benefit\ package|monthly\ juju\ pass\ benefit\ package|monthly\ juju\ pass\ benefits\ package|annual\ juju\ pass\ benefit\ package|quarterly\ juju\ pass\ benefit\ package|weekly\ juju\ pass\ benefit\ package|monthly\ juju\ pass\ stipend\ benefit|juju\ pass\ benefit\ entitlement|juju\ pass\ benefits\ entitlement|juju\ pass\ benefit\ offer|juju\ pass\ benefits\ offer|juju\ pass\ benefit\ perk|juju\ pass\ benefits\ perk|juju\ pass\ benefit\ available\ for\ staff|juju\ pass\ benefit\ \(included\)|juju\ pass\ benefits\ \(included\)|free\ juju\ pass\ benefit\ for\ staff|free\ juju\ pass\ benefits\ for\ staff|free\ juju\ pass\ benefit\ for\ employees|free\ juju\ pass\ benefits\ for\ employees|free\ juju\ pass\ benefit\ for\ team|free\ juju\ pass\ benefit\ for\ all\ staff|free\ juju\ pass\ benefit\ for\ our\ staff|free\ juju\ pass\ benefit\ for\ our\ team|our\ juju\ pass\ benefit\ program|our\ juju\ pass\ benefits\ program|our\ juju\ pass\ benefit\ plan|our\ juju\ pass\ benefits\ plan|our\ juju\ pass\ benefit\ package|our\ juju\ pass\ benefits\ package|your\ juju\ pass\ benefit\ program|your\ juju\ pass\ benefit\ plan|juju\ pass\ benefit\ for\ remote\ staff|juju\ pass\ benefits\ for\ remote\ staff|juju\ pass\ benefit\ for\ remote\ employees|juju\ pass\ benefits\ for\ remote\ employees|juju\ pass\ benefit\ for\ remote\ team|juju\ pass\ benefit\ for\ remote\ workers|juju\ pass\ benefit\ for\ remote\ team\ members|remote\ juju\ pass\ benefit|remote\ juju\ pass\ benefits|remote\ juju\ pass\ benefit\ program|juju\ pass\ benefit\ for\ hybrid\ staff|juju\ pass\ benefit\ for\ hybrid\ employees|hybrid\ juju\ pass\ benefit|juju\ pass\ benefit\ for\ on\-site\ staff|staff\ juju\ pass\ benefit|staff\ juju\ pass\ benefits|juju\ pass\ benefit\ schemes|juju\ pass\ benefits\ schemes|juju\ pass\ benefit\ of\ \$50|juju\ pass\ benefits\ of\ \$50|juju\ pass\ benefit\ of\ \$25|juju\ pass\ benefit\ of\ \$200|monthly\ free\ juju\ pass\ benefits|free\ monthly\ juju\ pass\ benefit\ program|with\ juju\ pass\ benefits|with\ the\ juju\ pass\ benefit|with\ the\ juju\ pass\ benefits|our\ juju\ pass\ benefit\ for\ staff|our\ juju\ pass\ benefits\ for\ staff|our\ juju\ pass\ benefit\ for\ employees|our\ juju\ pass\ benefit\ for\ team|your\ juju\ pass\ benefit\ for\ staff|juju\ pass\ benefits\ provided|juju\ pass\ benefit\ provided\ for\ staff|weekly\ juju\ pass\ benefit\ program|weekly\ juju\ pass\ benefits\ program|weekly\ juju\ pass\ benefit\ plan|daily\ juju\ pass\ benefit\ program|juju\ pass\ benefit\ for\ part\-timers|juju\ pass\ benefits\ for\ part\-timers|juju\ pass\ benefit\ for\ part\-time\ staff|juju\ pass\ benefit\ for\ full\-time\ staff|complimentary\ juju\ pass\ benefit|complimentary\ juju\ pass\ benefits|juju\ pass\ benefit\ for\ vendors|juju\ pass\ benefits\ for\ vendors|juju\ pass\ benefit\ onsite|juju\ pass\ benefits\ onsite|juju\ pass\ benefit\ on\-site|juju\ pass\ benefit\ for\ seasonal\ staff|juju\ pass\ benefits\ for\ seasonal\ staff|juju\ pass\ benefit\ for\ temporary\ staff|juju\ pass\ benefits\ for\ temporary\ staff|juju\ pass\ benefit\ for\ contract\ staff|juju\ pass\ benefits\ for\ contract\ staff|juju\ pass\ benefits\ for\ on\-site\ staff|juju\ pass\ benefits\ for\ on\-site\ employees|juju\ pass\ benefits\ for\ hybrid\ staff|juju\ pass\ benefits\ for\ hybrid\ employees|juju\ pass\ benefit\ for\ hybrid\ team|juju\ pass\ benefits\ for\ hybrid\ team|juju\ pass\ benefits\ for\ remote\ workers|juju\ pass\ benefit\ for\ on\-site\ team|juju\ pass\ benefits\ for\ on\-site\ team|juju\ pass\ benefit\ for\ on\-site\ workers|juju\ pass\ benefits\ for\ on\-site\ workers|juju\ pass\ benefit\ included\ for\ everyone|juju\ pass\ benefits\ included\ for\ everyone|juju\ pass\ benefit\ \(free\)|juju\ pass\ benefits\ \(free\)|juju\ pass\ benefit\ for\ seasonal\ employees|juju\ pass\ benefit\ for\ temporary\ employees|seasonal\ juju\ pass\ benefit|temporary\ juju\ pass\ benefit|juju\ pass\ benefit\ for\ seasonal\ workers|juju\ pass\ benefits\ for\ seasonal\ workers|juju\ pass\ benefit\ for\ contract\ workers|juju\ pass\ benefits\ for\ contract\ workers|juju\ pass\ benefit\ for\ hybrid\ workers|juju\ pass\ benefits\ for\ hybrid\ workers|juju\ pass\ benefit\ options|juju\ pass\ benefits\ options|juju\ pass\ benefit\ option|juju\ pass\ benefit\ for\ volunteers|juju\ pass\ benefits\ for\ volunteers|juju\ pass\ benefits\?|juju\ pass\ benefits:|juju\ pass\ benefits\.|juju\ pass\ benefits!|juju\ pass\ benefits\)|juju\ pass\ benefit\ included\ for\ all|employees\ juju\ pass\ benefit|employees\ juju\ pass\ benefits|a\ juju\ pass\ benefit\ for\ employees|a\ juju\ pass\ benefit\ for\ staff|the\ juju\ pass\ benefit\ for\ employees|the\ juju\ pass\ benefit\ for\ staff|juju\ pass\ benefit\ for\ the\ whole\ team|juju\ pass\ benefits\ for\ the\ whole\ team|juju\ pass\ benefit\ for\ everybody|juju\ pass\ benefits\ for\ everybody|paid\ juju\ pass\ benefit|paid\ juju\ pass\ benefits|juju\ pass\ benefit\ reimbursement|juju\ pass\ benefits\ reimbursement|juju\ pass\ benefit\ for\ new\ staff|juju\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ juju\ pass\ benefit|includes\ generous\ juju\ pass\ benefit|juju\ pass\ benefit\ for\ new\ employees|juju\ pass\ benefits\ for\ new\ employees|juju\ pass\ benefit\ for\ all|juju\ pass\ benefits\ for\ all|juju\ pass\ benefit\ for\ the\ staff|juju\ pass\ benefits\ for\ the\ staff|juju\ pass\ benefit\ for\ the\ employees|juju\ pass\ benefits\ for\ the\ employees|juju\ pass\ benefit\ for\ people|juju\ pass\ benefits\ for\ people|juju\ pass\ benefit\ for\ the\ office|juju\ pass\ benefits\ for\ the\ office|offers\ juju\ pass\ benefit|offers\ juju\ pass\ benefits|juju\ pass\ benefit\ at\ no\ cost|juju\ pass\ benefits\ at\ no\ cost|juju\ pass\ benefit\ annually|juju\ pass\ benefits\ annually|juju\ pass\ benefit\ yearly|juju\ pass\ benefits\ yearly|juju\ pass\ benefit\ for\ staff\ members|juju\ pass\ benefits\ for\ staff\ members|juju\ pass\ benefit\ of\ \$75|juju\ pass\ benefit\ of\ \$150|juju\ pass\ benefit\ of\ \$1000|yearly\ juju\ pass\ benefit|yearly\ juju\ pass\ benefits|we\ offer\ a\ juju\ pass\ benefit|we\ offer\ juju\ pass\ benefit|juju\ pass\ benefit\ applies|juju\ pass\ benefits\ apply|juju\ pass\ benefit\ eligibility|juju\ pass\ benefits\ eligibility|juju\ pass\ benefit\ for\ freelancers|juju\ pass\ benefits\ for\ freelancers|juju\ pass\ benefit\ for\ gig\ workers|juju\ pass\ benefit\ for\ shift\ workers|juju\ pass\ benefit\ for\ night\ staff|juju\ pass\ benefit\ for\ weekend\ staff|juju\ pass\ benefit\ for\ hourly\ staff|juju\ pass\ benefit\ for\ managers|juju\ pass\ benefit\ for\ directors|juju\ pass\ benefit\ for\ drivers|juju\ pass\ benefit\ for\ nurses|juju\ pass\ benefit\ for\ trainees|juju\ pass\ benefit\ for\ part\-time\ workers|juju\ pass\ benefits\ for\ part\-time\ workers|juju\ pass\ benefit\ for\ full\-time\ workers|juju\ pass\ benefits\ for\ full\-time\ workers|juju\ pass\ benefit\ for\ our\ contractors|juju\ pass\ benefits\ for\ our\ contractors|juju\ pass\ benefit\ of\ \$250|juju\ pass\ benefit\ of\ \$300|juju\ pass\ benefit\ worth\ \$100|juju\ pass\ benefit\ worth\ \$500|juju\ pass\ benefit\ up\ to\ \$100|juju\ pass\ benefits\ up\ to\ \$100|juju\ pass\ benefit\ \(monthly\)|juju\ pass\ benefits\ \(monthly\)|juju\ pass\ benefit\ \(remote\)|juju\ pass\ benefit\ \(for\ employees\)|juju\ pass\ benefit\ subsidy|juju\ pass\ benefit\ discount|juju\ pass\ benefit\ voucher|subsidized\ juju\ pass\ benefit|subsidized\ juju\ pass\ benefits|company\ juju\ pass\ benefit|company\ juju\ pass\ benefits|juju\ pass\ benefit\ –\ program|juju\ pass\ benefit\ –\ included|juju\ pass\ benefit!!|juju\ pass\ benefits!!|juju\ pass\ benefit!\?|juju\ pass\ benefit\ for\ students|juju\ pass\ benefits\ for\ students|juju\ pass\ benefit\ for\ learners|juju\ pass\ benefits\ for\ learners|juju\ pass\ benefit\ for\ pupils|juju\ pass\ benefit\ for\ teachers|juju\ pass\ benefit\ for\ parents|juju\ pass\ benefit\ for\ graduates|juju\ pass\ benefit\ for\ alumni|juju\ pass\ benefit\ for\ a\ student|student\ juju\ pass\ benefit|student\ juju\ pass\ benefits|juju\ pass\ benefit\ credit|juju\ pass\ benefits\ credit|juju\ pass\ benefit\ credits|juju\ pass\ benefit\ worth\ \$250|juju\ pass\ benefits\ worth\ \$250|juju\ pass\ benefit\ worth\ \$50|juju\ pass\ benefit\ worth\ \$200|juju\ pass\ benefit\ worth\ \$75|juju\ pass\ benefit\ worth\ \$150|juju\ pass\ benefit\ of\ \$500|juju\ pass\ benefits\ of\ \$500|juju\ pass\ benefit\ up\ to\ \$250|juju\ pass\ benefits\ up\ to\ \$250|juju\ pass\ benefit\ allowance|juju\ pass\ benefits\ allowance|juju\ pass\ benefit\ cashback|juju\ pass\ benefit\ rebate|juju\ pass\ benefit\ refund|juju\ pass\ benefit\-programs|juju\ pass\ benefits\-programs|juju\ pass\ benefit\-plans|juju\ pass\ benefit\-packages|juju\ pass\ benefit–program|juju\ pass\ benefit–programs|juju\ pass\ benefit–plan|juju\ pass\ benefit–plans|juju\ pass\ benefit–package|juju\ pass\ benefit–packages|juju\ pass\ benefits–program|juju\ pass\ benefits–programs|juju\ pass\ benefit—program|juju\ pass\ benefit—programs|juju\ pass\ benefit—plan|juju\ pass\ benefit—package|juju\ pass\ benefit\ \(staff\)|juju\ pass\ benefits\ \(staff\)|juju\ pass\ benefit\ \(employees\)|juju\ pass\ benefit\ \(team\)|juju\ pass\ benefit\ \(all\ staff\)|juju\ pass\ benefit\ \(everyone\)|juju\ pass\ benefit\ \(for\ staff\)|no\ juju\ pass\ benefit|no\ juju\ pass\ benefits|juju\ pass\ benefit\ policy|juju\ pass\ benefits\ policy|juju\ pass\ benefit\ policies|juju\ pass\ benefits–plan|juju\ pass\ benefits–plans|juju\ pass\ benefits–package|juju\ pass\ benefits–packages|juju\ pass\ benefits—program|juju\ pass\ benefits—programs|juju\ pass\ benefits—plan|juju\ pass\ benefits—plans|juju\ pass\ benefits—package|juju\ pass\ benefits—packages|juju\ pass\ benefit—plans|juju\ pass\ benefit—packages|juju\ pass\ benefit\-perk|juju\ pass\ benefit\-perks|juju\ pass\ benefits\-perk|juju\ pass\ benefit\-scheme|juju\ pass\ benefit\-schemes|juju\ pass\ benefit\-option|juju\ pass\ benefit\-options|juju\ pass\ benefit\-policy|juju\ pass\ benefit\-policies|juju\ pass\ benefit\-entitlement|juju\ pass\ benefit\-reimbursement|juju\ pass\ benefit\-stipend|juju\ pass\ benefit\-allowance|a\ juju\ pass\ benefit\ plan|a\ juju\ pass\ benefit\ plans|a\ juju\ pass\ benefit\ package|a\ juju\ pass\ benefit\ packages|a\ juju\ pass\ benefits\ plan|a\ juju\ pass\ benefits\ package|a\ juju\ pass\ benefit\ perk|a\ juju\ pass\ benefit\ scheme|a\ juju\ pass\ benefit\ policy|the\ juju\ pass\ benefit\ plan|the\ juju\ pass\ benefit\ package|the\ juju\ pass\ benefits\ plan|the\ juju\ pass\ benefits\ package|the\ juju\ pass\ benefit\ perk|the\ juju\ pass\ benefit\ scheme|juju\ pass\ benefit\ today|juju\ pass\ benefits\ today|juju\ pass\ benefit\ now|juju\ pass\ benefits\ now|juju\ pass\ benefit\ plan\ today|juju\ pass\ benefit\ program\ today|juju\ pass\ benefit\ of\ \$400|juju\ pass\ benefits\ of\ \$400|juju\ pass\ benefit\ worth\ \$400|juju\ pass\ benefits\ worth\ \$400|juju\ pass\ benefit\ up\ to\ \$400|juju\ pass\ benefits\ up\ to\ \$400|juju\ pass\ benefit\ of\ \$600|juju\ pass\ benefits\ of\ \$600|juju\ pass\ benefit\ worth\ \$600|juju\ pass\ benefits\ worth\ \$600|juju\ pass\ benefit\ up\ to\ \$600|juju\ pass\ benefits\ up\ to\ \$600|juju\ pass\ benefit\ of\ \$800|juju\ pass\ benefits\ of\ \$800|juju\ pass\ benefit\ worth\ \$800|juju\ pass\ benefits\ worth\ \$800|juju\ pass\ benefit\ up\ to\ \$800|juju\ pass\ benefits\ up\ to\ \$800|juju\ pass\ benefit\ for\ dads|juju\ pass\ benefits\ for\ dads|juju\ pass\ benefit\ for\ fathers|juju\ pass\ benefits\ for\ fathers|juju\ pass\ benefits\ for\ parents|juju\ pass\ benefit\ for\ crew|juju\ pass\ benefits\ for\ crew|juju\ pass\ benefit\ for\ aides|juju\ pass\ benefits\ for\ aides|juju\ pass\ benefit\ for\ temps|juju\ pass\ benefits\ for\ temps|juju\ pass\ benefit\ for\ helpers|juju\ pass\ benefits\ for\ helpers|juju\ pass\ benefit\ for\ apprentices|juju\ pass\ benefits\ for\ apprentices|juju\ pass\ benefit\ for\ applicants|juju\ pass\ benefits\ for\ applicants|juju\ pass\ benefit\ for\ candidates|juju\ pass\ benefits\ for\ candidates|juju\ pass\ benefit\ for\ executives|juju\ pass\ benefits\ for\ executives|juju\ pass\ benefit\ bonus|juju\ pass\ benefits\ bonus|juju\ pass\ benefit\ grant|juju\ pass\ benefits\ grant|juju\ pass\ benefit\ points|juju\ pass\ benefits\ points|juju\ pass\ benefit\ reward|juju\ pass\ benefits\ reward|juju\ pass\ benefit\ coverage|juju\ pass\ benefits\ coverage|juju\ pass\ benefit\ fund|juju\ pass\ benefits\ fund|juju\ pass\ benefit\ support|juju\ pass\ benefits\ support|additional\ juju\ pass\ benefit|additional\ juju\ pass\ benefits|extra\ juju\ pass\ benefit|extra\ juju\ pass\ benefits|juju\ pass\ benefit\ \$400|juju\ pass\ benefits\ \$400|juju\ pass\ benefit\ \$600|juju\ pass\ benefits\ \$600|juju\ pass\ benefit\ \$800|juju\ pass\ benefits\ \$800|juju\ pass\ benefit\ \$900|juju\ pass\ benefits\ \$900|juju\ pass\ benefit\ of\ \$900|juju\ pass\ benefits\ of\ \$900|juju\ pass\ benefit\ worth\ \$900|juju\ pass\ benefits\ worth\ \$900|juju\ pass\ benefit\ up\ to\ \$900|juju\ pass\ benefits\ up\ to\ \$900|juju\ pass\ benefit\ for\ moms|juju\ pass\ benefits\ for\ moms|juju\ pass\ benefit\ for\ mothers|juju\ pass\ benefits\ for\ mothers|juju\ pass\ benefit\ for\ kids|juju\ pass\ benefits\ for\ kids|juju\ pass\ benefit\ for\ children|juju\ pass\ benefits\ for\ children|juju\ pass\ benefit\ for\ seniors|juju\ pass\ benefits\ for\ seniors|juju\ pass\ benefit\ for\ retirees|juju\ pass\ benefits\ for\ retirees|juju\ pass\ benefit\ for\ veterans|juju\ pass\ benefits\ for\ veterans|juju\ pass\ benefit\ for\ spouses|juju\ pass\ benefits\ for\ spouses|juju\ pass\ benefit\ for\ partners|juju\ pass\ benefits\ for\ partners|juju\ pass\ benefit\ for\ families|juju\ pass\ benefits\ for\ families|juju\ pass\ benefit\ for\ dependents|juju\ pass\ benefits\ for\ dependents|juju\ pass\ benefit\ card|juju\ pass\ benefits\ card|juju\ pass\ benefit\ pass|juju\ pass\ benefits\ pass|juju\ pass\ benefit\ access|juju\ pass\ benefits\ access|juju\ pass\ benefit\ entry|juju\ pass\ benefits\ entry|juju\ pass\ benefit\ \$1000|juju\ pass\ benefits\ \$1000|juju\ pass\ benefit\ worth\ \$1000|juju\ pass\ benefits\ worth\ \$1000|juju\ pass\ benefit\ up\ to\ \$1000|juju\ pass\ benefits\ up\ to\ \$1000|juju\ pass\ benefit\ \$125|juju\ pass\ benefits\ \$125|juju\ pass\ benefit\ \$175|juju\ pass\ benefits\ \$175|juju\ pass\ benefit\ for\ grandparents|juju\ pass\ benefits\ for\ grandparents|juju\ pass\ benefit\ for\ toddlers|juju\ pass\ benefits\ for\ toddlers|juju\ pass\ benefit\ for\ infants|juju\ pass\ benefits\ for\ infants|juju\ pass\ benefit\ for\ babies|juju\ pass\ benefits\ for\ babies|juju\ pass\ benefit\ for\ teens|juju\ pass\ benefits\ for\ teens|juju\ pass\ benefit\ for\ teenagers|juju\ pass\ benefits\ for\ teenagers|juju\ pass\ benefit\ for\ adults|juju\ pass\ benefits\ for\ adults|juju\ pass\ benefit\ for\ women|juju\ pass\ benefits\ for\ women|juju\ pass\ benefit\ for\ men|juju\ pass\ benefits\ for\ men|juju\ pass\ benefit\ for\ girls|juju\ pass\ benefits\ for\ girls|juju\ pass\ benefit\ for\ boys|juju\ pass\ benefits\ for\ boys|juju\ pass\ benefit\ ticket|juju\ pass\ benefits\ ticket|juju\ pass\ benefits\ voucher|juju\ pass\ benefit\ membership|juju\ pass\ benefits\ membership|juju\ pass\ benefit\ subscription|juju\ pass\ benefits\ subscription|juju\ pass\ benefit\ \$1500|juju\ pass\ benefits\ \$1500|juju\ pass\ benefit\ worth\ \$1500|juju\ pass\ benefits\ worth\ \$1500|juju\ pass\ benefit\ up\ to\ \$1500|juju\ pass\ benefits\ up\ to\ \$1500|juju\ pass\ benefit\ \$225|juju\ pass\ benefits\ \$225|juju\ pass\ benefit\ \$275|juju\ pass\ benefits\ \$275|juju\ pass\ benefit\ is\ included|juju\ pass\ benefits\ are\ included|juju\ pass\ benefit\ is\ provided|juju\ pass\ benefits\ are\ provided|juju\ pass\ benefit\ \-\ included|juju\ pass\ benefits\ \-\ included|juju\ pass\ benefit\ \-\ provided|juju\ pass\ benefits\ \-\ provided|a\ monthly\ juju\ pass\ benefit|a\ monthly\ juju\ pass\ benefits|the\ monthly\ juju\ pass\ benefit|juju\ pass\ benefit\ per\ month|juju\ pass\ benefits\ per\ month|juju\ pass\ benefit\ per\ year|juju\ pass\ benefits\ per\ year|juju\ pass\ benefit\ \(worth\ \$100\)|juju\ pass\ benefits\ \(worth\ \$100\)|juju\ pass\ benefit\ \&\ more|juju\ pass\ benefits\ \&\ more|juju\ pass\ benefit\ from\ day\ one|juju\ pass\ benefits\ from\ day\ one|juju\ pass\ benefit\ for\ every\ employee|juju\ pass\ benefits\ for\ every\ employee|juju\ pass\ benefit\ for\ each\ employee|juju\ pass\ benefits\ for\ each\ employee|juju\ pass\ benefit\ for\ every\ worker|juju\ pass\ benefits\ for\ every\ worker|juju\ pass\ benefit\ for\ each\ worker|juju\ pass\ benefits\ for\ each\ worker|juju\ pass\ benefit\ for\ employee|juju\ pass\ benefits\ for\ employee|juju\ pass\ benefit\ for\ worker|juju\ pass\ benefits\ for\ worker|juju\ pass\ benefit\ for\ all\ the\ staff|juju\ pass\ benefits\ for\ all\ the\ staff|juju\ pass\ benefit\ for\ all\ the\ employees|juju\ pass\ benefits\ for\ all\ the\ employees|juju\ pass\ benefit\ perks|juju\ pass\ benefits\ perks|juju\ pass\ benefit\ weekly|juju\ pass\ benefits\ weekly|juju\ pass\ benefit\ \$700|juju\ pass\ benefits\ \$700|juju\ pass\ benefit\ \$500|juju\ pass\ benefits\ \$500|juju\ pass\ benefit\ worth\ \$950|juju\ pass\ benefits\ worth\ \$950|juju\ pass\ benefit\ worth\ \$700|juju\ pass\ benefits\ worth\ \$700|juju\ pass\ benefit\ up\ to\ \$700|juju\ pass\ benefits\ up\ to\ \$700|juju\ pass\ benefit\ for\ sons|juju\ pass\ benefits\ for\ sons|juju\ pass\ benefit\ for\ daughters|juju\ pass\ benefits\ for\ daughters|juju\ pass\ benefit\ for\ siblings|juju\ pass\ benefits\ for\ siblings|juju\ pass\ benefit\ for\ brothers|juju\ pass\ benefits\ for\ brothers|juju\ pass\ benefit\ for\ sisters|juju\ pass\ benefits\ for\ sisters|juju\ pass\ benefit\ for\ husbands|juju\ pass\ benefits\ for\ husbands|juju\ pass\ benefit\ for\ wives|juju\ pass\ benefits\ for\ wives|juju\ pass\ benefit\ for\ grandchildren|juju\ pass\ benefits\ for\ grandchildren|juju\ pass\ benefit\ for\ nieces|juju\ pass\ benefits\ for\ nieces|juju\ pass\ benefit\ for\ nephews|juju\ pass\ benefits\ for\ nephews|juju\ pass\ benefit\ for\ uncles|juju\ pass\ benefits\ for\ uncles|juju\ pass\ benefit\ for\ aunts|juju\ pass\ benefits\ for\ aunts|juju\ pass\ benefit\ for\ cousins|juju\ pass\ benefits\ for\ cousins|juju\ pass\ benefit\ wallet|juju\ pass\ benefits\ wallet|juju\ pass\ benefit\ gift|juju\ pass\ benefits\ gift|juju\ pass\ benefit\ coupon|juju\ pass\ benefits\ coupon|juju\ pass\ benefit\ deal|juju\ pass\ benefits\ deal|juju\ pass\ benefit\ credit\ card|juju\ pass\ benefits\ credit\ card|juju\ pass\ benefit\ gift\ card|juju\ pass\ benefits\ gift\ card|juju\ pass\ benefit\ \$2000|juju\ pass\ benefits\ \$2000|juju\ pass\ benefit\ worth\ \$2000|juju\ pass\ benefits\ worth\ \$2000|juju\ pass\ benefit\ up\ to\ \$2000|juju\ pass\ benefits\ up\ to\ \$2000|juju\ pass\ benefit\ \$325|juju\ pass\ benefits\ \$325|juju\ pass\ benefit\ \$375|juju\ pass\ benefits\ \$375|juju\ pass\ benefit…|juju\ pass\ benefits…|juju\ pass\ benefit\ …|juju\ pass\ benefits\ …|juju\ pass\ benefit\-|juju\ pass\ benefits\-|juju\ pass\ benefit\ \-|juju\ pass\ benefits\ \-|juju\ pass\ benefit–|juju\ pass\ benefits–|juju\ pass\ benefit—|juju\ pass\ benefits—|juju\ pass\ benefit\ wallet\ for\ employees|juju\ pass\ benefits\ wallet\ for\ employees|juju\ pass\ benefit\ wallet\ for\ staff|juju\ pass\ benefits\ wallet\ for\ staff|juju\ pass\ benefit\ for\ in\-laws|juju\ pass\ benefits\ for\ in\-laws|juju\ pass\ benefit\ for\ stepchildren|juju\ pass\ benefits\ for\ stepchildren|juju\ pass\ benefit\ for\ stepkids|juju\ pass\ benefits\ for\ stepkids|juju\ pass\ benefit\ for\ foster\ children|juju\ pass\ benefits\ for\ foster\ children|juju\ pass\ benefit\ for\ adopted\ children|juju\ pass\ benefits\ for\ adopted\ children|juju\ pass\ benefit\ for\ godchildren|juju\ pass\ benefits\ for\ godchildren|juju\ pass\ benefit\ for\ grandsons|juju\ pass\ benefits\ for\ grandsons|juju\ pass\ benefit\ for\ granddaughters|juju\ pass\ benefits\ for\ granddaughters|juju\ pass\ benefit\ for\ great\-grandchildren|juju\ pass\ benefits\ for\ great\-grandchildren|juju\ pass\ benefit\ for\ parents\-in\-law|juju\ pass\ benefits\ for\ parents\-in\-law|juju\ pass\ benefit\ for\ mothers\-in\-law|juju\ pass\ benefits\ for\ mothers\-in\-law|juju\ pass\ benefit\ for\ fathers\-in\-law|juju\ pass\ benefits\ for\ fathers\-in\-law|juju\ pass\ benefit\ for\ sisters\-in\-law|juju\ pass\ benefits\ for\ sisters\-in\-law|juju\ pass\ benefit\ for\ brothers\-in\-law|juju\ pass\ benefits\ for\ brothers\-in\-law|juju\ pass\ benefit\ check|juju\ pass\ benefits\ check|juju\ pass\ benefit\ payout|juju\ pass\ benefits\ payout|juju\ pass\ benefit\ app|juju\ pass\ benefits\ app|juju\ pass\ benefit\ portal|juju\ pass\ benefits\ portal|juju\ pass\ benefit\ account|juju\ pass\ benefits\ account|juju\ pass\ benefit\ balance|juju\ pass\ benefits\ balance|juju\ pass\ benefit\ \$2500|juju\ pass\ benefits\ \$2500|juju\ pass\ benefit\ worth\ \$2500|juju\ pass\ benefits\ worth\ \$2500|juju\ pass\ benefit\ up\ to\ \$2500|juju\ pass\ benefits\ up\ to\ \$2500|juju\ pass\ benefit\ \$100|juju\ pass\ benefits\ \$100|juju\ pass\ benefit\ \$425|juju\ pass\ benefits\ \$425|juju\ pass\ benefit\ \$475|juju\ pass\ benefits\ \$475|juju\ pass\ benefit\ each\ month|juju\ pass\ benefits\ each\ month|juju\ pass\ benefit\ every\ month|juju\ pass\ benefits\ every\ month|juju\ pass\ benefit\ each\ year|juju\ pass\ benefits\ each\ year|juju\ pass\ benefit\ every\ year|juju\ pass\ benefits\ every\ year|juju\ pass\ benefit\ each\ week|juju\ pass\ benefits\ each\ week|juju\ pass\ benefit\ every\ week|juju\ pass\ benefits\ every\ week|juju\ pass\ benefit\ each\ day|juju\ pass\ benefits\ each\ day|juju\ pass\ benefit\ every\ day|juju\ pass\ benefits\ every\ day|juju\ pass\ benefit\ per\ week|juju\ pass\ benefits\ per\ week|juju\ pass\ benefit\ per\ day|juju\ pass\ benefits\ per\ day|juju\ pass\ benefit;|juju\ pass\ benefits;|juju\ pass\ benefit,|juju\ pass\ benefits,|juju\ pass\ benefit\ check\ for\ employees|juju\ pass\ benefits\ check\ for\ employees|juju\ pass\ benefit\ account\ for\ staff|juju\ pass\ benefits\ account\ for\ staff|free\ juju\ pass\ benefits\ for\ all\ staff|free\ juju\ pass\ benefit\ for\ all\ employees|free\ juju\ pass\ benefits\ for\ all\ employees|free\ juju\ pass\ benefits\ for\ team|free\ juju\ pass\ benefit\ for\ volunteers|free\ juju\ pass\ benefits\ for\ volunteers|free\ juju\ pass\ benefit\ for\ workers|free\ juju\ pass\ benefits\ for\ workers|free\ juju\ pass\ benefit\ for\ everyone|free\ juju\ pass\ benefits\ for\ everyone|free\ juju\ pass\ benefit\ for\ team\ members|free\ juju\ pass\ benefits\ for\ team\ members|free\ juju\ pass\ benefit\ for\ colleagues|free\ juju\ pass\ benefits\ for\ colleagues|includes\ juju\ pass\ benefit\ for\ staff|includes\ juju\ pass\ benefits\ for\ staff|includes\ juju\ pass\ benefit\ for\ employees|includes\ juju\ pass\ benefits\ for\ employees|includes\ juju\ pass\ benefit\ for\ all\ staff|includes\ juju\ pass\ benefits\ for\ all\ staff|includes\ juju\ pass\ benefit\ for\ all\ employees|includes\ juju\ pass\ benefits\ for\ all\ employees|includes\ juju\ pass\ benefit\ for\ team|includes\ juju\ pass\ benefits\ for\ team|includes\ juju\ pass\ benefit\ for\ volunteers|includes\ juju\ pass\ benefits\ for\ volunteers|includes\ juju\ pass\ benefit\ for\ workers|includes\ juju\ pass\ benefits\ for\ workers|includes\ juju\ pass\ benefit\ for\ everyone|includes\ juju\ pass\ benefits\ for\ everyone|includes\ juju\ pass\ benefit\ for\ team\ members|includes\ juju\ pass\ benefits\ for\ team\ members|includes\ juju\ pass\ benefit\ for\ colleagues|includes\ juju\ pass\ benefits\ for\ colleagues|with\ juju\ pass\ benefit\ for\ staff|with\ juju\ pass\ benefits\ for\ staff|with\ juju\ pass\ benefit\ for\ employees|with\ juju\ pass\ benefits\ for\ employees|with\ juju\ pass\ benefit\ for\ all\ staff|with\ juju\ pass\ benefits\ for\ all\ staff|with\ juju\ pass\ benefit\ for\ all\ employees|with\ juju\ pass\ benefits\ for\ all\ employees|with\ juju\ pass\ benefit\ for\ team|with\ juju\ pass\ benefits\ for\ team|with\ juju\ pass\ benefit\ for\ volunteers|with\ juju\ pass\ benefits\ for\ volunteers|with\ juju\ pass\ benefit\ for\ workers|with\ juju\ pass\ benefits\ for\ workers|with\ juju\ pass\ benefit\ for\ everyone|with\ juju\ pass\ benefits\ for\ everyone|with\ juju\ pass\ benefit\ for\ team\ members|with\ juju\ pass\ benefits\ for\ team\ members|with\ juju\ pass\ benefit\ for\ colleagues|with\ juju\ pass\ benefits\ for\ colleagues|our\ juju\ pass\ benefits\ for\ employees|our\ juju\ pass\ benefit\ for\ all\ staff|our\ juju\ pass\ benefits\ for\ all\ staff|our\ juju\ pass\ benefit\ for\ all\ employees|our\ juju\ pass\ benefits\ for\ all\ employees|our\ juju\ pass\ benefits\ for\ team|our\ juju\ pass\ benefit\ for\ volunteers|our\ juju\ pass\ benefits\ for\ volunteers|our\ juju\ pass\ benefit\ for\ workers|our\ juju\ pass\ benefits\ for\ workers|our\ juju\ pass\ benefit\ for\ everyone|our\ juju\ pass\ benefits\ for\ everyone|our\ juju\ pass\ benefit\ for\ team\ members|our\ juju\ pass\ benefits\ for\ team\ members|our\ juju\ pass\ benefit\ for\ colleagues|our\ juju\ pass\ benefits\ for\ colleagues|your\ juju\ pass\ benefits\ for\ staff|your\ juju\ pass\ benefit\ for\ employees|your\ juju\ pass\ benefits\ for\ employees|your\ juju\ pass\ benefit\ for\ all\ staff|your\ juju\ pass\ benefits\ for\ all\ staff|your\ juju\ pass\ benefit\ for\ all\ employees|your\ juju\ pass\ benefits\ for\ all\ employees|your\ juju\ pass\ benefit\ for\ team|your\ juju\ pass\ benefits\ for\ team|your\ juju\ pass\ benefit\ for\ volunteers|your\ juju\ pass\ benefits\ for\ volunteers|your\ juju\ pass\ benefit\ for\ workers|your\ juju\ pass\ benefits\ for\ workers|your\ juju\ pass\ benefit\ for\ everyone|your\ juju\ pass\ benefits\ for\ everyone|your\ juju\ pass\ benefit\ for\ team\ members|your\ juju\ pass\ benefits\ for\ team\ members|your\ juju\ pass\ benefit\ for\ colleagues|your\ juju\ pass\ benefits\ for\ colleagues|juju\ pass\ benefit\ for\ widows|juju\ pass\ benefits\ for\ widows|juju\ pass\ benefit\ for\ widowers|juju\ pass\ benefits\ for\ widowers|juju\ pass\ benefit\ for\ orphans|juju\ pass\ benefits\ for\ orphans|juju\ pass\ benefit\ for\ foster\ parents|juju\ pass\ benefits\ for\ foster\ parents|juju\ pass\ benefit\ for\ single\ parents|juju\ pass\ benefits\ for\ single\ parents|juju\ pass\ benefit\ for\ new\ parents|juju\ pass\ benefits\ for\ new\ parents|juju\ pass\ benefit\ for\ expecting\ mothers|juju\ pass\ benefits\ for\ expecting\ mothers|juju\ pass\ benefit\ for\ pregnant\ women|juju\ pass\ benefits\ for\ pregnant\ women|juju\ pass\ benefit\ helpline|juju\ pass\ benefits\ helpline|juju\ pass\ benefit\ hotline|juju\ pass\ benefits\ hotline|juju\ pass\ benefit\ center|juju\ pass\ benefits\ center|juju\ pass\ benefit\ centre|juju\ pass\ benefits\ centre|juju\ pass\ benefit\ office|juju\ pass\ benefits\ office|juju\ pass\ benefit\ desk|juju\ pass\ benefits\ desk|juju\ pass\ benefit\ line|juju\ pass\ benefits\ line|juju\ pass\ benefit\ \$3000|juju\ pass\ benefits\ \$3000|juju\ pass\ benefit\ worth\ \$3000|juju\ pass\ benefits\ worth\ \$3000|juju\ pass\ benefit\ up\ to\ \$3000|juju\ pass\ benefits\ up\ to\ \$3000|juju\ pass\ benefit\ \$525|juju\ pass\ benefits\ \$525|juju\ pass\ benefit\ \$575|juju\ pass\ benefits\ \$575|juju\ pass\ benefit\ twice\ a\ month|juju\ pass\ benefits\ twice\ a\ month|juju\ pass\ benefit\ twice\ a\ year|juju\ pass\ benefits\ twice\ a\ year|juju\ pass\ benefit\ once\ a\ month|juju\ pass\ benefits\ once\ a\ month|juju\ pass\ benefit\ once\ a\ year|juju\ pass\ benefits\ once\ a\ year|juju\ pass\ benefit\.\.|juju\ pass\ benefits\.\.|free\ juju\-pass\ benefit|free\ juju\-pass\ benefits|includes\ juju\-pass\ benefit|includes\ juju\-pass\ benefits|with\ juju\-pass\ benefit|with\ juju\-pass\ benefits|our\ juju\-pass\ benefit|our\ juju\-pass\ benefits|your\ juju\-pass\ benefit|your\ juju\-pass\ benefits|a\ juju\-pass\ benefits|the\ juju\-pass\ benefit|monthly\ juju\-pass\ benefit|monthly\ juju\-pass\ benefits|annual\ juju\-pass\ benefit|annual\ juju\-pass\ benefits|generous\ juju\-pass\ benefit|generous\ juju\-pass\ benefits|paid\ juju\-pass\ benefit|paid\ juju\-pass\ benefits|juju\-pass\ benefits\ for\ employees|juju\-pass\ benefits\ for\ all\ staff|juju\-pass\ benefits\ for\ all\ employees|juju\-pass\ benefits\ for\ team|juju\-pass\ benefit\ for\ volunteers|juju\-pass\ benefits\ for\ volunteers|juju\-pass\ benefit\ for\ workers|juju\-pass\ benefits\ for\ workers|juju\-pass\ benefit\ for\ everyone|juju\-pass\ benefits\ for\ everyone|juju\-pass\ benefit\ for\ team\ members|juju\-pass\ benefits\ for\ team\ members|juju\-pass\ benefit\ for\ colleagues|juju\-pass\ benefits\ for\ colleagues|juju\-pass\ benefit\ for\ contractors|juju\-pass\ benefits\ for\ contractors|juju\-pass\ benefit\ for\ interns|juju\-pass\ benefits\ for\ interns|juju\-pass\ benefit\ package|juju\-pass\ benefits\ package|juju\-pass\ benefit\ scheme|juju\-pass\ benefits\ scheme|juju\-pass\ benefit\ policy|juju\-pass\ benefits\ policy|juju\-pass\ benefit\ perk|juju\-pass\ benefits\ perk|juju\-pass\ benefit\ options|juju\-pass\ benefits\ options|juju\ pass\ benefit\ \$3500|juju\ pass\ benefits\ \$3500|juju\ pass\ benefit\ worth\ \$3500|juju\ pass\ benefits\ worth\ \$3500|juju\ pass\ benefit\ up\ to\ \$3500|juju\ pass\ benefits\ up\ to\ \$3500|juju\ pass\ benefit\ \$625|juju\ pass\ benefits\ \$625|juju\ pass\ benefit\ \$675|juju\ pass\ benefits\ \$675|juju\ pass\ benefit\ for\ stepparents|juju\ pass\ benefits\ for\ stepparents|juju\ pass\ benefit\ for\ stepmothers|juju\ pass\ benefits\ for\ stepmothers|juju\ pass\ benefit\ for\ stepfathers|juju\ pass\ benefits\ for\ stepfathers|juju\ pass\ benefit\ for\ godparents|juju\ pass\ benefits\ for\ godparents|juju\ pass\ benefit\ for\ godmothers|juju\ pass\ benefits\ for\ godmothers|juju\ pass\ benefit\ for\ godfathers|juju\ pass\ benefits\ for\ godfathers|juju\ pass\ benefit\ for\ boyfriends|juju\ pass\ benefits\ for\ boyfriends|juju\ pass\ benefit\ for\ girlfriends|juju\ pass\ benefits\ for\ girlfriends|juju\ pass\ benefit\ marketplace|juju\ pass\ benefits\ marketplace|juju\ pass\ benefit\ store|juju\ pass\ benefits\ store|juju\ pass\ benefit\ shop|juju\ pass\ benefits\ shop|juju\ pass\ benefit\ catalog|juju\ pass\ benefits\ catalog|juju\ pass\ benefit\ catalogue|juju\ pass\ benefits\ catalogue|juju\ pass\ benefit\ directory|juju\ pass\ benefits\ directory|juju\ pass\ benefit\ guide|juju\ pass\ benefits\ guide|juju\ pass\ benefit\ handbook|juju\ pass\ benefits\ handbook|juju\ pass\ benefit\ every\ other\ month|juju\ pass\ benefits\ every\ other\ month|juju\ pass\ benefit\ every\ other\ year|juju\ pass\ benefits\ every\ other\ year|juju\ pass\ benefit\ every\ other\ week|juju\ pass\ benefits\ every\ other\ week|juju\ pass\ benefit\ twice\ weekly|juju\ pass\ benefits\ twice\ weekly|juju\ pass\ benefit\ twice\ monthly|juju\ pass\ benefits\ twice\ monthly|juju\ pass\ benefit\ twice\ yearly|juju\ pass\ benefits\ twice\ yearly|juju\ pass\ benefit\ once\ weekly|juju\ pass\ benefits\ once\ weekly|juju\ pass\ benefits\.\.\.|"juju\ pass\ benefit"|"juju\ pass\ benefits"|'juju\ pass\ benefit'|'juju\ pass\ benefits'|“juju\ pass\ benefit”|“juju\ pass\ benefits”|‘juju\ pass\ benefit’|‘juju\ pass\ benefits’|\[juju\ pass\ benefit\]|\[juju\ pass\ benefits\]|\{juju\ pass\ benefit\}|\{juju\ pass\ benefits\}|«juju\ pass\ benefit»|«juju\ pass\ benefits»|\(juju\ pass\ benefit|\(juju\ pass\ benefits|\[juju\ pass\ benefit|\[juju\ pass\ benefits|juju​\ pass\ benefit|juju​\ pass\ benefits|juju\ pass\ bene​fit|juju\ pass\ bene​fits|juju‌\ pass\ benefit|juju‌\ pass\ benefits|juju\ pass\ bene‌fit|juju\ pass\ bene‌fits|juju‍\ pass\ benefit|juju‍\ pass\ benefits|juju\ pass\ bene‍fit|juju\ pass\ bene‍fits|juju­\ pass\ benefit|juju­\ pass\ benefits|juju\ pass\ bene­fit|juju\ pass\ bene­fits|juju⁠\ pass\ benefit|juju⁠\ pass\ benefits|juju\ pass\ bene⁠fit|juju\ pass\ bene⁠fits|juju﻿\ pass\ benefit|juju﻿\ pass\ benefits|juju\ pass\ bene﻿fit|juju\ pass\ bene﻿fits|juju\ pass\ benefit\ \&\ perks|juju\ pass\ benefits\ \&\ perks|juju\ pass\ benefit\ \+\ perks|juju\ pass\ benefits\ \+\ perks|juju\ pass\ benefit\ \&\ benefits|juju\ pass\ benefits\ \&\ benefits|juju\ pass\ benefit\ \+\ benefits|juju\ pass\ benefits\ \+\ benefits|juju\ pass\ benefit\ \&\ extras|juju\ pass\ benefits\ \&\ extras|juju\ pass\ benefit\ \+\ extras|juju\ pass\ benefits\ \+\ extras|plus\ juju\ pass\ benefit|plus\ juju\ pass\ benefits|plus\ juju\ pass\ benefit\ program|plus\ juju\ pass\ benefits\ program|also\ juju\ pass\ benefit|also\ juju\ pass\ benefits|also\ juju\ pass\ benefit\ program|also\ juju\ pass\ benefits\ program|our\ juju\ pass\ benefit\ scheme|our\ juju\ pass\ benefits\ scheme|our\ juju\ pass\ benefit\ perk|our\ juju\ pass\ benefits\ perk|your\ juju\ pass\ benefits\ program|your\ juju\ pass\ benefits\ plan|your\ juju\ pass\ benefit\ package|your\ juju\ pass\ benefits\ package|your\ juju\ pass\ benefit\ scheme|your\ juju\ pass\ benefits\ scheme|your\ juju\ pass\ benefit\ perk|your\ juju\ pass\ benefits\ perk|the\ juju\ pass\ benefits\ program|the\ juju\ pass\ benefits\ scheme|the\ juju\ pass\ benefits\ perk|a\ juju\ pass\ benefits\ scheme|a\ juju\ pass\ benefits\ perk|free\ juju\ pass\ benefit\ package|free\ juju\ pass\ benefits\ package|free\ juju\ pass\ benefit\ scheme|free\ juju\ pass\ benefits\ scheme|free\ juju\ pass\ benefit\ perk|free\ juju\ pass\ benefits\ perk|staff\ juju\ pass\ benefits\ program|staff\ juju\ pass\ benefit\ plan|staff\ juju\ pass\ benefits\ plan|staff\ juju\ pass\ benefit\ package|staff\ juju\ pass\ benefits\ package|staff\ juju\ pass\ benefit\ scheme|staff\ juju\ pass\ benefits\ scheme|staff\ juju\ pass\ benefit\ perk|staff\ juju\ pass\ benefits\ perk|employee\ juju\ pass\ benefits\ plan|employee\ juju\ pass\ benefit\ package|employee\ juju\ pass\ benefits\ package|employee\ juju\ pass\ benefit\ scheme|employee\ juju\ pass\ benefits\ scheme|employee\ juju\ pass\ benefit\ perk|employee\ juju\ pass\ benefits\ perk|monthly\ juju\ pass\ benefit\ scheme|monthly\ juju\ pass\ benefits\ scheme|monthly\ juju\ pass\ benefit\ perk|monthly\ juju\ pass\ benefits\ perk|annual\ juju\ pass\ benefits\ program|annual\ juju\ pass\ benefits\ plan|annual\ juju\ pass\ benefits\ package|annual\ juju\ pass\ benefit\ scheme|annual\ juju\ pass\ benefits\ scheme|annual\ juju\ pass\ benefit\ perk|annual\ juju\ pass\ benefits\ perk|generous\ juju\ pass\ benefits\ plan|generous\ juju\ pass\ benefits\ package|generous\ juju\ pass\ benefit\ scheme|generous\ juju\ pass\ benefits\ scheme|generous\ juju\ pass\ benefit\ perk|generous\ juju\ pass\ benefits\ perk|paid\ juju\ pass\ benefit\ program|paid\ juju\ pass\ benefits\ program|paid\ juju\ pass\ benefit\ plan|paid\ juju\ pass\ benefits\ plan|paid\ juju\ pass\ benefit\ package|paid\ juju\ pass\ benefits\ package|paid\ juju\ pass\ benefit\ scheme|paid\ juju\ pass\ benefits\ scheme|paid\ juju\ pass\ benefit\ perk|paid\ juju\ pass\ benefits\ perk|includes\ juju\ pass\ benefits\ program|includes\ juju\ pass\ benefit\ plan|includes\ juju\ pass\ benefits\ plan|includes\ juju\ pass\ benefit\ package|includes\ juju\ pass\ benefits\ package|includes\ juju\ pass\ benefit\ scheme|includes\ juju\ pass\ benefits\ scheme|includes\ juju\ pass\ benefit\ perk|includes\ juju\ pass\ benefits\ perk|with\ juju\ pass\ benefit\ program|with\ juju\ pass\ benefits\ program|with\ juju\ pass\ benefit\ plan|with\ juju\ pass\ benefits\ plan|with\ juju\ pass\ benefit\ package|with\ juju\ pass\ benefits\ package|with\ juju\ pass\ benefit\ scheme|with\ juju\ pass\ benefits\ scheme|with\ juju\ pass\ benefit\ perk|with\ juju\ pass\ benefits\ perk|juju\ pass\ benefit\ for\ fiances|juju\ pass\ benefits\ for\ fiances|juju\ pass\ benefit\ for\ fiancees|juju\ pass\ benefits\ for\ fiancees|juju\ pass\ benefit\ for\ roommates|juju\ pass\ benefits\ for\ roommates|juju\ pass\ benefit\ for\ housemates|juju\ pass\ benefits\ for\ housemates|juju\ pass\ benefit\ for\ neighbors|juju\ pass\ benefits\ for\ neighbors|juju\ pass\ benefit\ for\ neighbours|juju\ pass\ benefits\ for\ neighbours|juju\ pass\ benefit\ for\ guests|juju\ pass\ benefits\ for\ guests|juju\ pass\ benefit\ for\ visitors|juju\ pass\ benefits\ for\ visitors|juju\ pass\ benefit\ lounge|juju\ pass\ benefits\ lounge|juju\ pass\ benefit\ room|juju\ pass\ benefits\ room|juju\ pass\ benefit\ space|juju\ pass\ benefits\ space|juju\ pass\ benefit\ area|juju\ pass\ benefits\ area|juju\ pass\ benefit\ zone|juju\ pass\ benefits\ zone|juju\ pass\ benefit\ corner|juju\ pass\ benefits\ corner|juju\ pass\ benefit\ hub|juju\ pass\ benefits\ hub|juju\ pass\ benefit\ club|juju\ pass\ benefits\ club|juju\ pass\ benefit\ \$4000|juju\ pass\ benefits\ \$4000|juju\ pass\ benefit\ worth\ \$4000|juju\ pass\ benefits\ worth\ \$4000|juju\ pass\ benefit\ up\ to\ \$4000|juju\ pass\ benefits\ up\ to\ \$4000|juju\ pass\ benefit\ \$725|juju\ pass\ benefits\ \$725|juju\ pass\ benefit\ \$775|juju\ pass\ benefits\ \$775|juju\ pass\ benefit\ every\ fortnight|juju\ pass\ benefits\ every\ fortnight|juju\ pass\ benefit\ fortnightly|juju\ pass\ benefits\ fortnightly|juju\ pass\ benefit\ biweekly|juju\ pass\ benefits\ biweekly|juju\ pass\ benefit\ every\ two\ weeks|juju\ pass\ benefits\ every\ two\ weeks|juju\ pass\ benefit\ every\ two\ months|juju\ pass\ benefits\ every\ two\ months|juju\ pass\ benefit\~|juju\ pass\ benefits\~|juju\ pass\ benefit\*|juju\ pass\ benefits\*|juju\ pass\ benefit\ for\ landlords|juju\ pass\ benefits\ for\ landlords|juju\ pass\ benefit\ for\ landladies|juju\ pass\ benefits\ for\ landladies|juju\ pass\ benefit\ for\ tenants|juju\ pass\ benefits\ for\ tenants|juju\ pass\ benefit\ for\ renters|juju\ pass\ benefits\ for\ renters|juju\ pass\ benefit\ for\ homeowners|juju\ pass\ benefits\ for\ homeowners|juju\ pass\ benefit\ for\ residents|juju\ pass\ benefits\ for\ residents|juju\ pass\ benefit\ for\ occupants|juju\ pass\ benefits\ for\ occupants|juju\ pass\ benefit\ for\ dwellers|juju\ pass\ benefits\ for\ dwellers|juju\ pass\ benefit\ for\ lodgers|juju\ pass\ benefits\ for\ lodgers|juju\ pass\ benefit\ for\ boarders|juju\ pass\ benefits\ for\ boarders|juju\ pass\ benefit\ arena|juju\ pass\ benefits\ arena|juju\ pass\ benefit\ stadium|juju\ pass\ benefits\ stadium|juju\ pass\ benefit\ venue|juju\ pass\ benefits\ venue|juju\ pass\ benefit\ campus|juju\ pass\ benefits\ campus|juju\ pass\ benefit\ facility|juju\ pass\ benefits\ facility|juju\ pass\ benefit\ complex|juju\ pass\ benefits\ complex|juju\ pass\ benefit\ pavilion|juju\ pass\ benefits\ pavilion|juju\ pass\ benefit\ terrace|juju\ pass\ benefits\ terrace|juju\ pass\ benefit\ balcony|juju\ pass\ benefits\ balcony|juju\ pass\ benefit\ deck|juju\ pass\ benefits\ deck|juju\ pass\ benefit\ patio|juju\ pass\ benefits\ patio|juju\ pass\ benefit\ \$4500|juju\ pass\ benefits\ \$4500|juju\ pass\ benefit\ worth\ \$4500|juju\ pass\ benefits\ worth\ \$4500|juju\ pass\ benefit\ up\ to\ \$4500|juju\ pass\ benefits\ up\ to\ \$4500|juju\ pass\ benefit\ \$825|juju\ pass\ benefits\ \$825|juju\ pass\ benefit\ \$875|juju\ pass\ benefits\ \$875|juju\ pass\ benefit\ each\ quarter|juju\ pass\ benefits\ each\ quarter|juju\ pass\ benefit\ per\ quarter|juju\ pass\ benefits\ per\ quarter|juju\ pass\ benefit\ every\ semester|juju\ pass\ benefits\ every\ semester|juju\ pass\ benefit\ each\ semester|juju\ pass\ benefits\ each\ semester|juju\ pass\ benefit\ per\ semester|juju\ pass\ benefits\ per\ semester|juju\ pass\ benefit\ every\ trimester|juju\ pass\ benefits\ every\ trimester|juju\ pass\ benefit\^|juju\ pass\ benefits\^|juju\ pass\ benefit\#|juju\ pass\ benefits\#|juju\ pass\ benefit@|juju\ pass\ benefits@|•juju\ pass\ benefit|•juju\ pass\ benefits|\*\ juju\ pass\ benefit|\*\ juju\ pass\ benefits|>\ juju\ pass\ benefit|>\ juju\ pass\ benefits|—\ juju\ pass\ benefit|—\ juju\ pass\ benefits|–\ juju\ pass\ benefit|–\ juju\ pass\ benefits|enjoy\ juju\ pass\ benefit|enjoy\ juju\ pass\ benefits|enjoy\ juju\ pass\ benefit\ program|enjoy\ juju\ pass\ benefits\ program|get\ juju\ pass\ benefit|get\ juju\ pass\ benefits|get\ juju\ pass\ benefit\ program|get\ juju\ pass\ benefits\ program|receive\ juju\ pass\ benefit|receive\ juju\ pass\ benefits|receive\ juju\ pass\ benefit\ program|receive\ juju\ pass\ benefits\ program|offering\ juju\ pass\ benefit|offering\ juju\ pass\ benefits|offering\ juju\ pass\ benefit\ program|offering\ juju\ pass\ benefits\ program|providing\ juju\ pass\ benefit|providing\ juju\ pass\ benefits|providing\ juju\ pass\ benefit\ program|providing\ juju\ pass\ benefits\ program|featuring\ juju\ pass\ benefit|featuring\ juju\ pass\ benefits|featuring\ juju\ pass\ benefit\ program|featuring\ juju\ pass\ benefits\ program|juju\ pass\ benefit\ \&\ rewards|juju\ pass\ benefits\ \&\ rewards|juju\ pass\ benefit\ \+\ rewards|juju\ pass\ benefits\ \+\ rewards|juju\ pass\ benefit\ \&\ savings|juju\ pass\ benefits\ \&\ savings|juju\ pass\ benefit\ \+\ savings|juju\ pass\ benefits\ \+\ savings|juju\ pass\ benefit\ \&\ discounts|juju\ pass\ benefits\ \&\ discounts|juju\ pass\ benefit\ \+\ discounts|juju\ pass\ benefits\ \+\ discounts|‹juju\ pass\ benefit›|‹juju\ pass\ benefits›|„juju\ pass\ benefit“|„juju\ pass\ benefits“|〈juju\ pass\ benefit〉|〈juju\ pass\ benefits〉|​juju\ pass\ benefit|​juju\ pass\ benefits|juju\ pass\ benefit​|juju\ pass\ benefits​|⁠juju\ pass\ benefit|⁠juju\ pass\ benefits|juju\ pass\ benefit⁠|juju\ pass\ benefits⁠|﻿juju\ pass\ benefit|﻿juju\ pass\ benefits|juju\ pass\ benefit﻿|juju\ pass\ benefits﻿|great\ juju\ pass\ benefit|great\ juju\ pass\ benefits|great\ juju\ pass\ benefit\ program|discounted\ juju\ pass\ benefit|discounted\ juju\ pass\ benefits|discounted\ juju\ pass\ benefit\ program|employer\-paid\ juju\ pass\ benefit|employer\-paid\ juju\ pass\ benefits|employer\-paid\ juju\ pass\ benefit\ program|company\-paid\ juju\ pass\ benefit|company\-paid\ juju\ pass\ benefits|company\-paid\ juju\ pass\ benefit\ program|exclusive\ juju\ pass\ benefit|exclusive\ juju\ pass\ benefits|exclusive\ juju\ pass\ benefit\ program|premium\ juju\ pass\ benefit|premium\ juju\ pass\ benefits|premium\ juju\ pass\ benefit\ program|juju\ pass\ benefit\ after\ probation|juju\ pass\ benefits\ after\ probation|juju\ pass\ benefit\ for\ part\-time\ employees|juju\ pass\ benefits\ for\ part\-time\ employees|juju\ pass\ benefit\ for\ full\-time\ employees|juju\ pass\ benefits\ for\ full\-time\ employees|juju\ pass\ benefit\?\?|juju\ pass\ benefits\?\?|juju\ pass\ benefits!\?|juju\ pass\ benefit\ for\ customers|juju\ pass\ benefits\ for\ customers|juju\ pass\ benefit\ for\ clients|juju\ pass\ benefits\ for\ clients|juju\ pass\ benefits\ for\ members|juju\ pass\ benefit\ for\ subscribers|juju\ pass\ benefits\ for\ subscribers|juju\ pass\ benefit\ for\ patrons|juju\ pass\ benefits\ for\ patrons|juju\ pass\ benefit\ for\ shoppers|juju\ pass\ benefits\ for\ shoppers|juju\ pass\ benefit\ for\ buyers|juju\ pass\ benefits\ for\ buyers|juju\ pass\ benefit\ for\ users|juju\ pass\ benefits\ for\ users|juju\ pass\ benefit\ studio|juju\ pass\ benefits\ studio|juju\ pass\ benefit\ gymnasium|juju\ pass\ benefits\ gymnasium|juju\ pass\ benefit\ courtyard|juju\ pass\ benefits\ courtyard|juju\ pass\ benefit\ garden|juju\ pass\ benefits\ garden|juju\ pass\ benefit\ rooftop|juju\ pass\ benefits\ rooftop|juju\ pass\ benefit\ clubhouse|juju\ pass\ benefits\ clubhouse|juju\ pass\ benefit\ lodge|juju\ pass\ benefits\ lodge|juju\ pass\ benefit\ resort|juju\ pass\ benefits\ resort|juju\ pass\ benefit\ \$5000|juju\ pass\ benefits\ \$5000|juju\ pass\ benefit\ worth\ \$5000|juju\ pass\ benefits\ worth\ \$5000|juju\ pass\ benefit\ up\ to\ \$5000|juju\ pass\ benefits\ up\ to\ \$5000|juju\ pass\ benefit\ \$925|juju\ pass\ benefits\ \$925|juju\ pass\ benefit\ \$975|juju\ pass\ benefits\ \$975|juju\ pass\ benefit\ per\ annum|juju\ pass\ benefits\ per\ annum|juju\ pass\ benefit\ each\ trimester|juju\ pass\ benefits\ each\ trimester|juju\ pass\ benefit\ per\ trimester|juju\ pass\ benefits\ per\ trimester|juju\ pass\ benefit\ every\ academic\ year|juju\ pass\ benefits\ every\ academic\ year|juju\ pass\ benefit\ each\ academic\ year|juju\ pass\ benefits\ each\ academic\ year|claim\ juju\ pass\ benefit|claim\ juju\ pass\ benefits|redeem\ juju\ pass\ benefit|redeem\ juju\ pass\ benefits|unlock\ juju\ pass\ benefit|unlock\ juju\ pass\ benefits|access\ juju\ pass\ benefit|access\ juju\ pass\ benefits|explore\ juju\ pass\ benefit|explore\ juju\ pass\ benefits|discover\ juju\ pass\ benefit|discover\ juju\ pass\ benefits|juju\ pass\ benefit\ \&\ bonuses|juju\ pass\ benefits\ \&\ bonuses|juju\ pass\ benefit\ \+\ bonuses|juju\ pass\ benefits\ \+\ bonuses|juju\ pass\ benefit\ \&\ offers|juju\ pass\ benefits\ \&\ offers|juju\ pass\ benefit\ \+\ offers|juju\ pass\ benefits\ \+\ offers|juju\ pass\ benefit\ \&\ deals|juju\ pass\ benefits\ \&\ deals|juju\ pass\ benefit\ \+\ deals|juju\ pass\ benefits\ \+\ deals|《juju\ pass\ benefit》|《juju\ pass\ benefits》|「juju\ pass\ benefit」|「juju\ pass\ benefits」|【juju\ pass\ benefit】|【juju\ pass\ benefits】|juju\ pass\ benefit%|juju\ pass\ benefits%|amazing\ juju\ pass\ benefit|amazing\ juju\ pass\ benefits|amazing\ juju\ pass\ benefit\ program|wonderful\ juju\ pass\ benefit|wonderful\ juju\ pass\ benefits|wonderful\ juju\ pass\ benefit\ program|outstanding\ juju\ pass\ benefit|outstanding\ juju\ pass\ benefits|outstanding\ juju\ pass\ benefit\ program|exceptional\ juju\ pass\ benefit|exceptional\ juju\ pass\ benefits|exceptional\ juju\ pass\ benefit\ program|special\ juju\ pass\ benefit|special\ juju\ pass\ benefits|special\ juju\ pass\ benefit\ program|unique\ juju\ pass\ benefit|unique\ juju\ pass\ benefits|unique\ juju\ pass\ benefit\ program|\$200\ juju\ pass\ benefit|\$200\ juju\ pass\ benefits|\$500\ juju\ pass\ benefit|\$500\ juju\ pass\ benefits|juju\ pass\ benefit\ up\ to\ \$500|juju\ pass\ benefits\ up\ to\ \$500|juju\ pass\ benefit\ on\ fridays|juju\ pass\ benefits\ on\ fridays|juju\ pass\ benefit\ on\ weekends|juju\ pass\ benefits\ on\ weekends|juju\ pass\ benefit\ every\ friday|juju\ pass\ benefit\ each\ friday|juju\ pass\ benefit\ for\ athletes|juju\ pass\ benefits\ for\ athletes|juju\ pass\ benefit\ for\ players|juju\ pass\ benefits\ for\ players|juju\ pass\ benefit\ for\ coaches|juju\ pass\ benefits\ for\ coaches|juju\ pass\ benefit\ for\ referees|juju\ pass\ benefits\ for\ referees|juju\ pass\ benefit\ for\ spectators|juju\ pass\ benefits\ for\ spectators|juju\ pass\ benefit\ for\ fans|juju\ pass\ benefits\ for\ fans|juju\ pass\ benefit\ for\ supporters|juju\ pass\ benefits\ for\ supporters|juju\ pass\ benefit\ field|juju\ pass\ benefits\ field|juju\ pass\ benefit\ court|juju\ pass\ benefits\ court|juju\ pass\ benefit\ pitch|juju\ pass\ benefits\ pitch|juju\ pass\ benefit\ rink|juju\ pass\ benefits\ rink|juju\ pass\ benefit\ pool|juju\ pass\ benefits\ pool|juju\ pass\ benefit\ track|juju\ pass\ benefits\ track|juju\ pass\ benefit\ trail|juju\ pass\ benefits\ trail|juju\ pass\ benefit\ beach|juju\ pass\ benefits\ beach|juju\ pass\ benefit\ \$5500|juju\ pass\ benefits\ \$5500|juju\ pass\ benefit\ worth\ \$5500|juju\ pass\ benefits\ worth\ \$5500|juju\ pass\ benefit\ up\ to\ \$5500|juju\ pass\ benefits\ up\ to\ \$5500|juju\ pass\ benefit\ \$1025|juju\ pass\ benefits\ \$1025|juju\ pass\ benefit\ \$1075|juju\ pass\ benefits\ \$1075|juju\ pass\ benefit\ each\ season|juju\ pass\ benefits\ each\ season|juju\ pass\ benefit\ per\ season|juju\ pass\ benefits\ per\ season|juju\ pass\ benefit\ every\ term|juju\ pass\ benefits\ every\ term|juju\ pass\ benefit\ each\ term|juju\ pass\ benefits\ each\ term|juju\ pass\ benefit\ per\ term|juju\ pass\ benefits\ per\ term|join\ juju\ pass\ benefit|join\ juju\ pass\ benefits|try\ juju\ pass\ benefit|try\ juju\ pass\ benefits|book\ juju\ pass\ benefit|book\ juju\ pass\ benefits|reserve\ juju\ pass\ benefit|reserve\ juju\ pass\ benefits|schedule\ juju\ pass\ benefit|schedule\ juju\ pass\ benefits|attend\ juju\ pass\ benefit|attend\ juju\ pass\ benefits|juju\ pass\ benefit\ \&\ prizes|juju\ pass\ benefits\ \&\ prizes|juju\ pass\ benefit\ \+\ prizes|juju\ pass\ benefits\ \+\ prizes|juju\ pass\ benefit\ \&\ gifts|juju\ pass\ benefits\ \&\ gifts|juju\ pass\ benefit\ \+\ gifts|juju\ pass\ benefits\ \+\ gifts|juju\ pass\ benefit\ \&\ treats|juju\ pass\ benefits\ \&\ treats|juju\ pass\ benefit\ \+\ treats|juju\ pass\ benefits\ \+\ treats|〔juju\ pass\ benefit〕|〔juju\ pass\ benefits〕|『juju\ pass\ benefit』|『juju\ pass\ benefits』|juju\ pass\ benefit_|juju\ pass\ benefits_|juju\ pass\ benefit>|juju\ pass\ benefits>|our\ weekly\ juju\ pass\ benefit|our\ weekly\ juju\ pass\ benefits|our\ monthly\ juju\ pass\ benefit|our\ monthly\ juju\ pass\ benefits|juju\ pass\ benefits\ of\ \$75|weekly\ juju\ pass\ benefits\ package|juju\ pass\ benefit\ for\ casual\ staff|juju\ pass\ benefits\ for\ casual\ staff|juju\ pass\ benefit\ for\ agency\ staff|juju\ pass\ benefits\ for\ agency\ staff|juju\ pass\ benefit\ for\ associates|juju\ pass\ benefits\ for\ associates|juju\ pass\ benefit\ for\ consultants|juju\ pass\ benefits\ for\ consultants|juju\ pass\ benefit\ for\ bar\ staff|juju\ pass\ benefits\ for\ bar\ staff|juju\ pass\ benefit\ for\ leadership|juju\ pass\ benefits\ for\ leadership|juju\ pass\ benefit\ for\ supervisors|juju\ pass\ benefits\ for\ supervisors|juju\ pass\ benefit\ of\ 200\ dollars|juju\ pass\ benefits\ of\ 200\ dollars|juju\ pass\ benefit\ for\ employees\ only|juju\ pass\ benefits\ for\ employees\ only|juju\ pass\ benefit\ up\ to\ \$50|juju\ pass\ benefits\ up\ to\ \$50|juju\ pass\ benefit\ \$50|juju\ pass\ benefits\ \$50|juju\ pass\ benefit\ \-\ free|juju\ pass\ benefits\ \-\ free|juju\ pass\ benefit\ starting\ now|juju\ pass\ benefits\ starting\ now|unlimited\ juju\ pass\ benefit|unlimited\ juju\ pass\ benefits|unlimited\ juju\ pass\ benefit\ program|full\ juju\ pass\ benefit|full\ juju\ pass\ benefits|full\ juju\ pass\ benefit\ program|comprehensive\ juju\ pass\ benefit|comprehensive\ juju\ pass\ benefits|comprehensive\ juju\ pass\ benefit\ program|onsite\ juju\ pass\ benefit|onsite\ juju\ pass\ benefits|onsite\ juju\ pass\ benefit\ program|on\-site\ juju\ pass\ benefit|on\-site\ juju\ pass\ benefits|on\-site\ juju\ pass\ benefit\ program|juju\ pass\ benefit\ programme|juju\ pass\ benefits\ programme|juju\ pass\ benefit\ programmes|juju\ pass\ benefit\ \(annual\)|juju\ pass\ benefits\ \(annual\)|juju\ pass\ benefit\ covered|juju\ pass\ benefits\ covered|juju\ pass\ benefit\ upon\ joining|juju\ pass\ benefits\ upon\ joining|juju\ pass\ benefit\ on\ joining|juju\ pass\ benefit\ when\ you\ join|juju\ pass\ benefit\ program:|juju\ pass\ benefit\ program\?|juju\ pass\ benefits\ program:|\*\*juju\ pass\ benefit\ program\*\*|\*juju\ pass\ benefit\ program\*|juju\ pass\ benefit\ deals|juju\ pass\ benefit\ offers|juju\ pass\ benefits\ deals|juju\ pass\ benefits\ offers|juju\ pass\ benefit\ included\?|juju\ pass\ benefits\ included\?|juju\ passes\ benefit|juju\ passes\ benefits|juju\ pass\ benefit\ guaranteed|juju\ pass\ benefits\ guaranteed|juju\ pass\ benefit\ on\ us|juju\ pass\ benefits\ on\ us|juju\ pass\ benefit\ too|juju\ pass\ benefits\ too|juju\ pass\ benefit\ in\ pay|juju\ pass\ benefits\ in\ pay|juju\ pass\ benefit\ \(level\ 2\)|juju\ pass\ benefits\ \(level\ 2\)|juju\ pass\ benefit\ level\ 2|juju\ pass\ benefits\ level\ 2|juju\ pass\ benefit\ \(level\ 3\)|juju\ pass\ benefit\ level\ 3|juju\ pass\ benefit\ \(optional\)|juju\ pass\ benefits\ \(optional\)|juju\ pass\ benefit\ \(voluntary\)|juju\ pass\ benefits\ \(voluntary\)|juju\ pass\ benefit\ \(elective\)|juju\ pass\ benefits\ \(elective\)|juju\ pass\ benefit\ \(extra\)|juju\ pass\ benefits\ \(extra\)|juju\ pass\ benefit\ \(bonus\)|juju\ pass\ benefits\ \(bonus\)|juju\ pass\ benefit\ \(additional\)|juju\ pass\ benefits\ \(additional\)|juju\ pass\ benefit\ \(available\)|juju\ pass\ benefits\ \(available\)|juju\ pass\ benefit\ \(offered\)|juju\ pass\ benefits\ \(offered\)|juju\ pass\ benefit\ \(provided\)|juju\ pass\ benefits\ \(provided\)|juju\ pass\ benefit\ \(complimentary\)|juju\ pass\ benefits\ \(complimentary\)|juju\ pass\ benefit\ \(free\ of\ charge\)|juju\ pass\ benefits\ \(free\ of\ charge\)|juju\ pass\ benefit\ \(at\ no\ cost\)|juju\ pass\ benefits\ \(at\ no\ cost\)|juju\ pass\ benefit\ \(where\ applicable\)|juju\ pass\ benefits\ \(where\ applicable\)|juju\ pass\ benefit\ \(subject\ to\ availability\)|juju\ pass\ benefits\ \(subject\ to\ availability\)|juju\ pass\ benefit\ \(terms\ apply\)|juju\ pass\ benefits\ \(terms\ apply\)|juju\ pass\ benefit\ optional|juju\ pass\ benefits\ optional|optional\ juju\ pass\ benefit|optional\ juju\ pass\ benefits|juju\ pass\ optional\ benefit|juju\ pass\ optional\ benefits|juju\ pass\ benefit\ as\ an\ extra|juju\ pass\ benefits\ as\ an\ extra|juju\ pass\ benefit\ as\ a\ bonus|juju\ pass\ benefits\ as\ a\ bonus|juju\ pass\ benefit\ where\ applicable|juju\ pass\ benefits\ where\ applicable|juju\ pass\ benefit\ subject\ to\ availability|juju\ pass\ benefits\ subject\ to\ availability|juju\ pass\ benefit\ terms\ apply|juju\ pass\ benefits\ terms\ apply|juju\ pass\ benefit\ at\ no\ extra\ cost|juju\ pass\ benefits\ at\ no\ extra\ cost|juju\ pass\ benefit\ free\ of\ charge|juju\ pass\ benefits\ free\ of\ charge|juju\ pass\ benefit\ at\ no\ charge|juju\ pass\ benefits\ at\ no\ charge|juju\ pass\ benefit\ as\ part\ of\ compensation|juju\ pass\ benefits\ as\ part\ of\ compensation|juju\ pass\ benefit\ available\ now|juju\ pass\ benefits\ available\ now|juju\ pass\ benefit\ to\ employees|juju\ pass\ benefits\ to\ employees|juju\ pass\ benefit\ offering|juju\ pass\ benefits\ offering|juju\ pass\ benefit\ as\ well|juju\ pass\ benefits\ as\ well|juju\ pass\ benefit\ daily|juju\ pass\ benefits\ daily|juju\ pass\ benefit\ at\ work|juju\ pass\ benefits\ at\ work|juju\ pass\ benefit\ on\ site|juju\ pass\ benefits\ on\ site|juju\ pass\ benefit\ program\ at\ work|juju\ pass\ benefit\ program\ on\ site|juju\ pass\ benefit—included|juju\ pass\ benefits—included|juju\ pass\ benefit\ \&\ program|juju\ pass\ benefits\ \&\ program|juju\ pass\ benefit\ \(no\ cost\)|juju\ pass\ benefits\ \(no\ cost\)|juju\ pass\ benefit\ for\ the\ season|juju\ pass\ benefits\ for\ the\ season|juju\ pass\ benefit\ annual|juju\ pass\ benefits\ annual|eligible\ for\ juju\ pass\ benefit|eligible\ for\ juju\ pass\ benefits|juju\ pass\ benefit\ eligible|juju\ pass\ benefits\ eligible|free\ juju\ pass\ benefit\ \(optional\)|free\ juju\ pass\ benefits\ \(optional\)|juju\ pass\ benefit\ \(perk\)|juju\ pass\ benefits\ \(perk\)|juju\ pass\ benefit\ \(yearly\)|juju\ pass\ benefits\ \(yearly\)|juju\ pass\ benefit\ \(seasonal\)|juju\ pass\ benefits\ \(seasonal\)|juju\ pass\ benefit\ \(unlimited\)|juju\ pass\ benefits\ \(unlimited\)|juju\ pass\ benefit\ \(for\ all\)|juju\ pass\ benefits\ \(for\ all\)|juju\ pass\ benefit\ \(season\)|juju\ pass\ benefits\ \(season\)|juju\ pass\ benefit\ for\ cousin|juju\ pass\ benefits\ for\ cousin|juju\ pass\ benefit\ for\ son|juju\ pass\ benefits\ for\ son|juju\ pass\ benefit\ for\ daughter|juju\ pass\ benefits\ for\ daughter|juju\ pass\ benefit\ for\ brother|juju\ pass\ benefits\ for\ brother|juju\ pass\ benefit\ for\ sister|juju\ pass\ benefits\ for\ sister|juju\ pass\ benefit\ for\ husband|juju\ pass\ benefits\ for\ husband|juju\ pass\ benefit\ for\ wife|juju\ pass\ benefits\ for\ wife|juju\ pass\ benefit\ for\ niece|juju\ pass\ benefits\ for\ niece|juju\ pass\ benefit\ for\ nephew|juju\ pass\ benefits\ for\ nephew|juju\ pass\ benefit\ for\ uncle|juju\ pass\ benefits\ for\ uncle|juju\ pass\ benefit\ for\ aunt|juju\ pass\ benefits\ for\ aunt|juju\ pass\ benefit\ for\ grandchild|juju\ pass\ benefits\ for\ grandchild|juju\ pass\ benefit\ for\ sibling|juju\ pass\ benefits\ for\ sibling|juju\ pass\ benefit\ for\ parent|juju\ pass\ benefits\ for\ parent|juju\ pass\ benefit\ for\ mother|juju\ pass\ benefits\ for\ mother|juju\ pass\ benefit\ for\ father|juju\ pass\ benefits\ for\ father|juju\ pass\ benefit\ for\ child|juju\ pass\ benefits\ for\ child|juju\ pass\ benefit\ for\ spouse|juju\ pass\ benefits\ for\ spouse|juju\ pass\ benefit\ for\ partner|juju\ pass\ benefits\ for\ partner|juju\ pass\ benefit\ for\ dependent|juju\ pass\ benefits\ for\ dependent|juju\ pass\ benefit\ for\ retiree|juju\ pass\ benefits\ for\ retiree|juju\ pass\ benefit\ for\ veteran|juju\ pass\ benefits\ for\ veteran|juju\ pass\ benefit\ for\ senior|juju\ pass\ benefits\ for\ senior|juju\ pass\ benefit\ for\ grandparent|juju\ pass\ benefits\ for\ grandparent|juju\ pass\ benefit\ for\ toddler|juju\ pass\ benefits\ for\ toddler|juju\ pass\ benefit\ for\ infant|juju\ pass\ benefits\ for\ infant|juju\ pass\ benefit\ for\ baby|juju\ pass\ benefits\ for\ baby|juju\ pass\ benefit\ for\ teen|juju\ pass\ benefits\ for\ teen|juju\ pass\ benefit\ for\ teenager|juju\ pass\ benefits\ for\ teenager|juju\ pass\ benefit\ for\ adult|juju\ pass\ benefits\ for\ adult|juju\ pass\ benefit\ for\ woman|juju\ pass\ benefits\ for\ woman|juju\ pass\ benefit\ for\ man|juju\ pass\ benefits\ for\ man|juju\ pass\ benefit\ for\ girl|juju\ pass\ benefits\ for\ girl|juju\ pass\ benefit\ for\ boy|juju\ pass\ benefits\ for\ boy|juju\ pass\ benefit\ for\ your\ family|juju\ pass\ benefits\ for\ your\ family|juju\ pass\ benefit\ for\ family|juju\ pass\ benefits\ for\ family|juju\ pass\ benefit\ for\ your\ friends|juju\ pass\ benefits\ for\ your\ friends|juju\ pass\ benefit\ program\ included|juju\ pass\ benefits\ program\ included|juju\ pass\ benefit\ package\ included|juju\ pass\ benefits\ package\ included|juju\ pass\ benefit\ plan\ included|juju\ pass\ benefits\ plan\ included|juju\ pass\ benefit\ for\ coworkers|juju\ pass\ benefits\ for\ coworkers|juju\ pass\ benefit\ for\ co\-workers|juju\ pass\ benefits\ for\ co\-workers|juju\ pass\ benefit\ for\ coworker|juju\ pass\ benefits\ for\ coworker|juju\ pass\ benefit\ tomorrow|juju\ pass\ benefits\ tomorrow|juju\ pass\ benefit\ forever|juju\ pass\ benefits\ forever|juju\ pass\ benefit\ plus|juju\ pass\ benefits\ plus|juju\ pass\ benefit\ tonight|juju\ pass\ benefits\ tonight|juju\ pass\ benefit\ always|juju\ pass\ benefits\ always|juju\ pass\ benefit\ gym|juju\ pass\ benefits\ gym|juju\ pass\ benefit\ \(gym\)|juju\ pass\ benefits\ \(gym\)|juju\ pass\ benefit\ for\ friend|juju\ pass\ benefits\ for\ friend|juju\ pass\ benefit\ for\ friends|juju\ pass\ benefits\ for\ friends|juju\ pass\ benefit\ for\ grandma|juju\ pass\ benefits\ for\ grandma|juju\ pass\ benefit\ for\ grandpa|juju\ pass\ benefits\ for\ grandpa|juju\ pass\ benefit\ for\ roommate|juju\ pass\ benefits\ for\ roommate|juju\ pass\ benefit\ for\ boyfriend|juju\ pass\ benefits\ for\ boyfriend|juju\ pass\ benefit\ for\ girlfriend|juju\ pass\ benefits\ for\ girlfriend|juju\ pass\ benefit\ of\ \$650|juju\ pass\ benefits\ of\ \$650|juju\ pass\ benefit\ worth\ \$650|juju\ pass\ benefits\ worth\ \$650|juju\ pass\ benefit\ up\ to\ \$650|juju\ pass\ benefits\ up\ to\ \$650|juju\ pass\ benefit\ \$650|juju\ pass\ benefits\ \$650|juju\ pass\ benefit\ of\ \$750|juju\ pass\ benefits\ of\ \$750|juju\ pass\ benefit\ worth\ \$750|juju\ pass\ benefits\ worth\ \$750|juju\ pass\ benefit\ up\ to\ \$750|juju\ pass\ benefits\ up\ to\ \$750|juju\ pass\ benefit\ \$750|juju\ pass\ benefits\ \$750|juju\ pass\ benefit\ of\ \$850|juju\ pass\ benefits\ of\ \$850|juju\ pass\ benefit\ worth\ \$850|juju\ pass\ benefits\ worth\ \$850|juju\ pass\ benefit\ up\ to\ \$850|juju\ pass\ benefits\ up\ to\ \$850|juju\ pass\ benefit\ \$850|juju\ pass\ benefits\ \$850|juju\ pass\ benefit\ \(pool\)|juju\ pass\ benefits\ \(pool\)|juju\ pass\ benefit\ \(court\)|juju\ pass\ benefits\ \(court\)|juju\ pass\ benefit\ \(field\)|juju\ pass\ benefits\ \(field\)|juju\ pass\ benefit\ \(track\)|juju\ pass\ benefits\ \(track\)|juju\ pass\ benefit\ \(rink\)|juju\ pass\ benefits\ \(rink\)|juju\ pass\ benefit\ \(studio\)|juju\ pass\ benefits\ \(studio\)|juju\ pass\ benefit"|juju\ pass\ benefits"|juju\ pass\ benefit'|juju\ pass\ benefits'|juju\ pass\ benefit\]|juju\ pass\ benefits\]|juju\ pass\ benefit\}|juju\ pass\ benefits\}|juju\ pass\ benefit”|juju\ pass\ benefits”|juju\ pass\ benefit’|juju\ pass\ benefits’|juju\ pass\ benefit»|juju\ pass\ benefits»|employer\ juju\ pass\ benefit|employer\ juju\ pass\ benefits|juju\ pass\ benefit\ paid|juju\ pass\ benefits\ paid|juju\ pass\ benefit\ quarterly|juju\ pass\ benefits\ quarterly|juju\ pass\ benefit\ 2x\ a\ month|juju\ pass\ benefits\ 2x\ a\ month|juju\ pass\ benefit\ 2x\ per\ month|juju\ pass\ benefits\ 2x\ per\ month|juju\ pass\ benefit\ 2x\ monthly|juju\ pass\ benefits\ 2x\ monthly|\-\ juju\ pass\ benefit|\-\ juju\ pass\ benefits|•\ juju\ pass\ benefit|•\ juju\ pass\ benefits|·\ juju\ pass\ benefit|·\ juju\ pass\ benefits|juju\ pass\ benefit\ —|juju\ pass\ benefits\ —|juju\ pass\ benefit\ •|juju\ pass\ benefits\ •|juju\ pass\ benefit\ \(sauna\)|juju\ pass\ benefits\ \(sauna\)|juju\ pass\ benefit\ \(spa\)|juju\ pass\ benefits\ \(spa\)|juju\ pass\ benefit\ sauna|juju\ pass\ benefits\ sauna|juju\ pass\ benefit\ spa|juju\ pass\ benefits\ spa|juju\ pass\ benefit\ for\ pets|juju\ pass\ benefits\ for\ pets|juju\ pass\ benefit\ for\ pet|juju\ pass\ benefits\ for\ pet|juju\ pass\ benefit\ plus\ perks|juju\ pass\ benefits\ plus\ perks|juju\ pass\ benefit\ plus\ benefits|juju\ pass\ benefits\ plus\ benefits|juju\ pass\ benefit\ plus\ extras|juju\ pass\ benefits\ plus\ extras|juju\ pass\ benefit\ plus\ rewards|juju\ pass\ benefits\ plus\ rewards|juju\ pass\ benefit\ plus\ bonuses|juju\ pass\ benefits\ plus\ bonuses|juju\ pass\ benefit\ of\ \$450|juju\ pass\ benefits\ of\ \$450|juju\ pass\ benefit\ worth\ \$450|juju\ pass\ benefits\ worth\ \$450|juju\ pass\ benefit\ up\ to\ \$450|juju\ pass\ benefits\ up\ to\ \$450|juju\ pass\ benefit\ \$450|juju\ pass\ benefits\ \$450|juju\ pass\ benefit\ of\ \$550|juju\ pass\ benefits\ of\ \$550|juju\ pass\ benefit\ worth\ \$550|juju\ pass\ benefits\ worth\ \$550|juju\ pass\ benefit\ up\ to\ \$550|juju\ pass\ benefits\ up\ to\ \$550|juju\ pass\ benefit\ \$550|juju\ pass\ benefits\ \$550|juju\ pass\ benefit\ of\ \$350|juju\ pass\ benefits\ of\ \$350|juju\ pass\ benefit\ worth\ \$350|juju\ pass\ benefits\ worth\ \$350|juju\ pass\ benefit\ up\ to\ \$350|juju\ pass\ benefits\ up\ to\ \$350|juju\ pass\ benefit\ \$350|juju\ pass\ benefits\ \$350|\$350\ juju\ pass\ benefit|\$350\ juju\ pass\ benefits|up\ to\ \$350\ juju\ pass\ benefit|up\ to\ \$350\ juju\ pass\ benefits|juju\ pass\ benefit\ of\ \$1050|juju\ pass\ benefits\ of\ \$1050|juju\ pass\ benefit\ worth\ \$1050|juju\ pass\ benefits\ worth\ \$1050|juju\ pass\ benefit\ up\ to\ \$1050|juju\ pass\ benefits\ up\ to\ \$1050|juju\ pass\ benefit\ \$1050|juju\ pass\ benefits\ \$1050|\$1050\ juju\ pass\ benefit|\$1050\ juju\ pass\ benefits|up\ to\ \$1050\ juju\ pass\ benefit|up\ to\ \$1050\ juju\ pass\ benefits|juju\ pass\ benefit\ for\ dogs|juju\ pass\ benefits\ for\ dogs|juju\ pass\ benefit\ for\ cats|juju\ pass\ benefits\ for\ cats|juju\ pass\ benefit\ for\ pet\ owners|juju\ pass\ benefits\ for\ pet\ owners|juju\ pass\ benefit\ \(dogs\)|juju\ pass\ benefits\ \(dogs\)|juju\ pass\ benefit\ \(cats\)|juju\ pass\ benefits\ \(cats\)|juju\ pass\ benefit\ 3x\ a\ month|juju\ pass\ benefits\ 3x\ a\ month|juju\ pass\ benefit\ 3x\ per\ month|juju\ pass\ benefits\ 3x\ per\ month|juju\ pass\ benefit\ 3x\ monthly|juju\ pass\ benefits\ 3x\ monthly|juju\ pass\ benefit\ twice\ per\ month|juju\ pass\ benefits\ twice\ per\ month|juju\ pass\ benefit\ once\ per\ month|juju\ pass\ benefits\ once\ per\ month|juju\ pass\ benefit\ for\ teams|juju\ pass\ benefits\ for\ teams|juju\ pass\ benefit\ for\ the\ teams|juju\ pass\ benefits\ for\ the\ teams|juju\ pass\ benefit\ payment|juju\ pass\ benefits\ payment|juju\ pass\ benefit\ payments|juju\ pass\ benefits\ payments|juju\ pass\ benefit\ contribution|juju\ pass\ benefits\ contribution|juju\ pass\ benefit\ contributions|juju\ pass\ benefits\ contributions|juju\ pass\ benefit\ program\ \$400|juju\ pass\ benefits\ program\ \$400|juju\ pass\ benefit\ package\ \$400|juju\ pass\ benefits\ package\ \$400|juju\ pass\ benefit\ plan\ \$400|juju\ pass\ benefits\ plan\ \$400|juju\ pass\ benefit\ program\ worth\ \$400|juju\ pass\ benefits\ program\ worth\ \$400|juju\ pass\ benefit\ package\ worth\ \$400|juju\ pass\ benefits\ package\ worth\ \$400|free\ juju\ pass\ benefit\ \$400|free\ juju\ pass\ benefits\ \$400|juju\ pass\ benefit\ for\ staff\?|juju\ pass\ benefits\ for\ staff\?|juju\ pass\ benefit\ for\ employees\?|juju\ pass\ benefits\ for\ employees\?|juju\ pass\ benefit\ for\ staff:|juju\ pass\ benefits\ for\ staff:|juju\ pass\ benefit\ for\ employees:|juju\ pass\ benefits\ for\ employees:|juju\ pass\ benefit\ for\ team\?|juju\ pass\ benefits\ for\ team\?|juju\ pass\ benefit\ for\ teams\?|juju\ pass\ benefits\ for\ teams\?|juju\ pass\ benefits\ for\ directors|juju\ pass\ benefits\ on\ joining|the\ juju\ pass\ benefits\ for\ employees|juju\ pass\ benefits\ package\ provided|juju\ pass\ benefits\ for\ gig\ workers|juju\ pass\ benefits\ worth\ \$200|juju\ pass\ benefits\ program\ on\ site|juju\ pass\ benefit\ \$250|juju\ pass\ benefit\ for\ ferrets|juju\ pass\ benefits\ for\ ferrets|juju\ pass\ benefit\ administration|juju\ pass\ benefits\ administration|juju\ pass\ benefit\ provided\ monthly|juju\ pass\ benefits\ provided\ monthly|juju\ pass\ benefits\ for\ nurses|juju\ pass\ benefits\ for\ drivers|juju\ pass\ benefit\ for\ all\ nurses|juju\ pass\ benefits\ for\ all\ nurses|juju\ pass\ benefit\ of\ \$12345|juju\ pass\ benefits\ of\ \$12345|juju\ pass\ benefit\ worth\ \$12345|juju\ pass\ benefits\ worth\ \$12345|juju\ pass\ benefit\ up\ to\ \$12345|juju\ pass\ benefits\ up\ to\ \$12345|juju\ pass\ benefit\ \$12345|juju\ pass\ benefits\ \$12345|\$12345\ juju\ pass\ benefit|\$12345\ juju\ pass\ benefits|up\ to\ \$12345\ juju\ pass\ benefit|up\ to\ \$12345\ juju\ pass\ benefits|a\ juju\-pass\-benefits|a\ juju\-pass\-benefit\ program|a\ juju\-pass\-benefits\ program|a\ juju\-pass\-benefit\ plan|a\ juju\-pass\-benefits\ plan|a\ juju\-pass\-benefit\ package|a\ juju\-pass\-benefits\ package|the\ juju\-pass\-benefit\ program|the\ juju\-pass\-benefits\ program|the\ juju\-pass\-benefit\ plan|the\ juju\-pass\-benefits\ plan|the\ juju\-pass\-benefit\ package|the\ juju\-pass\-benefits\ package|complimentary\ juju\ pass\ benefit\ for\ volunteers|complimentary\ juju\ pass\ benefits\ for\ volunteers|complimentary\ juju\ pass\ benefit\ for\ dependents|complimentary\ juju\ pass\ benefits\ for\ dependents|complimentary\ juju\ pass\ benefit\ for\ staff|complimentary\ juju\ pass\ benefits\ for\ staff|complimentary\ juju\ pass\ benefit\ for\ employees|complimentary\ juju\ pass\ benefits\ for\ employees|complimentary\ juju\-pass\-benefit|complimentary\ juju\-pass\-benefits|yearly\ juju\ pass\ benefit\ for\ volunteers|yearly\ juju\ pass\ benefits\ for\ volunteers|yearly\ juju\ pass\ benefit\ for\ dependents|yearly\ juju\ pass\ benefits\ for\ dependents|yearly\ juju\ pass\ benefit\ for\ staff|yearly\ juju\ pass\ benefits\ for\ staff|yearly\ juju\ pass\ benefit\ for\ employees|yearly\ juju\ pass\ benefits\ for\ employees|yearly\ juju\-pass\-benefit|yearly\ juju\-pass\-benefits|juju\ pass\ benefit\ for\ all\ volunteers|juju\ pass\ benefits\ for\ all\ volunteers|juju\ pass\ benefit\ for\ all\ dependents|juju\ pass\ benefits\ for\ all\ dependents|juju\ pass\ benefit\ program\ for\ volunteers|juju\ pass\ benefits\ program\ for\ volunteers|juju\ pass\ benefit\ program\ for\ dependents|juju\ pass\ benefits\ program\ for\ dependents|juju\ pass\ benefit\ plan\ for\ volunteers|juju\ pass\ benefits\ plan\ for\ volunteers|juju\ pass\ benefit\ plan\ for\ dependents|juju\ pass\ benefits\ plan\ for\ dependents|the\ juju\ pass\-benefit|free\ juju\-pass\-benefit|free\ juju\-pass\-benefits|monthly\ juju\-pass\-benefit|monthly\ juju\-pass\-benefits|our\ juju\-pass\-benefit|our\ juju\-pass\-benefits|your\ juju\-pass\-benefit|your\ juju\-pass\-benefits|with\ juju\-pass\-benefit|with\ juju\-pass\-benefits|includes\ juju\-pass\-benefit|includes\ juju\-pass\-benefits|includes\ a\ juju\-pass\-benefit|includes\ a\ juju\-pass\-benefits|includes\ the\ juju\-pass\-benefit|includes\ the\ juju\-pass\-benefits|with\ a\ juju\-pass\-benefit|with\ a\ juju\-pass\-benefits|with\ the\ juju\-pass\-benefit|with\ the\ juju\-pass\-benefits|free\ juju\ pass\-benefit|free\ juju\ pass\-benefits|monthly\ juju\ pass\-benefit|monthly\ juju\ pass\-benefits|our\ juju\ pass\-benefit|our\ juju\ pass\-benefits|juju\-pass\-benefit\ program|juju\-pass\-benefits\ program|free\ juju\-pass\-benefit\ program|monthly\ juju\-pass\-benefit\ program|juju\-pass\-benefit\ plan|juju\-pass\-benefits\ plan|free\ juju\-pass\-benefit\ plan|monthly\ juju\-pass\-benefit\ plan|juju\-pass\-benefit\ package|juju\-pass\-benefits\ package|free\ juju\-pass\-benefit\ package|monthly\ juju\-pass\-benefit\ package|\(juju\-pass\-benefit\)|\(juju\-pass\-benefits\)|\(juju\ pass\ benefits\)|\(juju\-pass\ benefit\)|\(juju\-pass\ benefits\)|juju\-pass\-benefit\.\.\.|juju\-pass\-benefits\.\.\.|excellent\ juju\ pass\ benefit|excellent\ juju\ pass\ benefits|excellent\ juju\-pass\-benefit|excellent\ juju\-pass\-benefits|generous\ juju\-pass\-benefit|generous\ juju\-pass\-benefits|a\ generous\ juju\ pass\ benefit|a\ generous\ juju\ pass\ benefits|a\ generous\ juju\-pass\-benefit|a\ generous\ juju\-pass\-benefits|the\ generous\ juju\ pass\ benefit|the\ generous\ juju\ pass\ benefits|the\ generous\ juju\-pass\-benefit|the\ generous\ juju\-pass\-benefits|great\ juju\-pass\-benefit|great\ juju\-pass\-benefits|fantastic\ juju\ pass\ benefit|fantastic\ juju\ pass\ benefits|fantastic\ juju\-pass\-benefit|fantastic\ juju\-pass\-benefits|amazing\ juju\-pass\-benefit|amazing\ juju\-pass\-benefits|superb\ juju\ pass\ benefit|superb\ juju\ pass\ benefits|superb\ juju\-pass\-benefit|superb\ juju\-pass\-benefits|outstanding\ juju\-pass\-benefit|outstanding\ juju\-pass\-benefits|incredible\ juju\ pass\ benefit|incredible\ juju\ pass\ benefits|incredible\ juju\-pass\-benefit|incredible\ juju\-pass\-benefits|juju\ pass\ benefit\ provided\ to\ staff|juju\ pass\ benefits\ provided\ to\ staff|juju\ pass\ benefit\ provided\ to\ employees|juju\ pass\ benefits\ provided\ to\ employees|juju\ pass\ benefit\ provided\ to\ all\ staff|juju\ pass\ benefits\ provided\ to\ all\ staff|juju\ pass\ benefit\ provided\ to\ all\ employees|juju\ pass\ benefits\ provided\ to\ all\ employees|juju\ pass\ benefit\ on\ offer|juju\ pass\ benefits\ on\ offer|juju\ pass\ benefit\ after\ 30\ days|juju\ pass\ benefits\ after\ 30\ days|juju\ pass\ benefit\ after\ 60\ days|juju\ pass\ benefits\ after\ 60\ days|juju\ pass\ benefit\ after\ 90\ days|juju\ pass\ benefits\ after\ 90\ days|juju\ pass\ benefit\ after\ 3\ months|juju\ pass\ benefits\ after\ 3\ months|juju\ pass\ benefit\ after\ six\ months|juju\ pass\ benefits\ after\ six\ months|juju\ pass\ benefits\ worth\ \$500|juju\ pass\ benefits\ worth\ \$100|juju\ pass\ benefit\ valued\ at\ \$500|juju\ pass\ benefits\ valued\ at\ \$500|juju\ pass\ benefit\ worth\ 500|juju\ pass\ benefits\ worth\ 500|juju\ pass\ benefit\ worth\ 500\ dollars|juju\ pass\ benefits\ worth\ 500\ dollars|a\ juju\ pass\ benefit\ on\ offer|the\ juju\ pass\ benefit\ on\ offer|juju﻿pass﻿benefit|juju﻿pass﻿benefits|juju\ pass﻿benefit|juju\ pass﻿benefits|juju﻿pass\ benefit|plus\ a\ juju\ pass\ benefit|plus\ a\ juju\ pass\ benefits|plus\ a\ juju\-pass\-benefit|plus\ a\ juju\-pass\-benefits|also\ a\ juju\ pass\ benefit|also\ a\ juju\ pass\ benefits|also\ a\ juju\-pass\-benefit|also\ a\ juju\-pass\-benefits|plus\ the\ juju\ pass\ benefit|plus\ the\ juju\ pass\ benefits|plus\ the\ juju\-pass\-benefit|plus\ the\ juju\-pass\-benefits|also\ the\ juju\ pass\ benefit|also\ the\ juju\ pass\ benefits|also\ the\ juju\-pass\-benefit|also\ the\ juju\-pass\-benefits|plus\ juju\-pass\-benefit|plus\ juju\-pass\-benefits|also\ juju\-pass\-benefit|also\ juju\-pass\-benefits|juju\ pass\ benefit\ worth\ up\ to\ \$500|juju\ pass\ benefits\ worth\ up\ to\ \$500|juju\ pass\ benefit\ worth\ up\ to\ \$100|juju\ pass\ benefits\ worth\ up\ to\ \$100|juju\ pass\ benefit\ worth\ up\ to\ \$250|juju\ pass\ benefits\ worth\ up\ to\ \$250|juju\ pass\ benefit\ worth\ up\ to\ \$1000|juju\ pass\ benefits\ worth\ up\ to\ \$1000|juju\ pass\ benefit\ worth\ up\ to\ 500\ dollars|juju\ pass\ benefits\ worth\ up\ to\ 500\ dollars|juju\ pass\ benefit\ on\ offer\ now|juju\ pass\ benefits\ on\ offer\ now|juju\ pass\ benefit\ after\ three\ months|juju\ pass\ benefits\ after\ three\ months|juju\ pass\ benefit\ after\ 6\ months|juju\ pass\ benefits\ after\ 6\ months|juju\ pass\ benefit\ after\ one\ year|juju\ pass\ benefits\ after\ one\ year|juju\ pass\ benefit\ after\ 1\ year|juju\ pass\ benefits\ after\ 1\ year|juju\ pass\ benefit\ after\ 12\ months|juju\ pass\ benefits\ after\ 12\ months|juju\ pass\ benefit\ from\ day\ 1|juju\ pass\ benefits\ from\ day\ 1|juju\ pass\ benefit\ starting\ day\ one|juju\ pass\ benefits\ starting\ day\ one|juju\ pass\ benefit\ after\ 90\ days\ of\ employment|juju\ pass\ benefits\ after\ 90\ days\ of\ employment|juju\ pass\ benefit\ provided\ to\ all\ team\ members|juju\ pass\ benefits\ provided\ to\ all\ team\ members|a\ juju\ pass\ benefit\ worth\ \$500|the\ juju\ pass\ benefit\ worth\ \$500|a\ juju\ pass\ benefits\ on\ offer|the\ juju\ pass\ benefits\ on\ offer|a\ juju\ pass\ benefit\ on\ offer\ now|the\ juju\ pass\ benefit\ on\ offer\ now|plus\ a\ juju\ pass\ benefit\ program|also\ a\ juju\ pass\ benefit\ program|juju\ pass\ benefit\ program\ on\ offer|juju\ pass\ benefits\ program\ on\ offer|juju\ pass\ benefit\ perk\ on\ offer|juju\ pass\ benefits\ perk\ on\ offer|juju\ pass\ benefit\ etc|juju\ pass\ benefits\ etc|juju\ pass\ benefit\ etc\.|juju\ pass\ benefits\ etc\.|juju\ pass\ benefit\ provided!|juju\ pass\ benefits\ provided!|juju\ pass\ benefit\ as\ standard|juju\ pass\ benefits\ as\ standard|juju\ pass\ benefit\ included\ now|juju\ pass\ benefits\ included\ now|juju\ pass\ benefit\ included\ daily|juju\ pass\ benefits\ included\ daily|juju\ pass\ benefit\ included\ weekly|juju\ pass\ benefits\ included\ weekly|juju\ pass\ benefit\ included\ monthly|juju\ pass\ benefits\ included\ monthly|juju\ pass\ benefit\ included\ today|juju\ pass\ benefits\ included\ today|juju\ pass\ benefit\ provided\ now|juju\ pass\ benefits\ provided\ now|juju\ pass\ benefit\ provided\ daily|juju\ pass\ benefits\ provided\ daily|juju\ pass\ benefit\ provided\ today|juju\ pass\ benefits\ provided\ today|a\ juju\ pass\ benefit!|a\ juju\ pass\ benefits!|the\ juju\ pass\ benefit!|a\ juju\ pass\ benefit\ included\ now|the\ juju\ pass\ benefit\ included\ now|a\ juju\ pass\ benefit\ etc|the\ juju\ pass\ benefit\ etc|juju\-pass\-benefit\ etc|juju\-pass\-benefits\ etc|juju\-pass\-benefit\ included\ now|juju\-pass\-benefits\ included\ now|juju\ pass\ benefit\ upon\ hire|juju\ pass\ benefits\ upon\ hire|juju\ pass\ benefit\ on\ hire|juju\ pass\ benefits\ on\ hire|juju\ pass\ benefit\ at\ hire|juju\ pass\ benefits\ at\ hire|juju\ pass\ benefit\ upon\ hiring|juju\ pass\ benefits\ upon\ hiring|juju\ pass\ benefit\ when\ hired|juju\ pass\ benefits\ when\ hired|juju\ pass\ benefit\ after\ hiring|juju\ pass\ benefits\ after\ hiring|juju\ pass\ benefit\ upon\ starting|juju\ pass\ benefits\ upon\ starting|juju\ pass\ benefit\ on\ starting|juju\ pass\ benefits\ on\ starting|juju\ pass\ benefit\ upon\ joining\ us|juju\ pass\ benefits\ upon\ joining\ us|juju\ pass\ benefit\ upon\ employment|juju\ pass\ benefits\ upon\ employment|juju\ pass\ benefit\ on\ employment|juju\ pass\ benefits\ on\ employment|juju\ pass\ benefit\ from\ hire|juju\ pass\ benefits\ from\ hire|juju\ pass\ benefit\ upon\ onboarding|juju\ pass\ benefits\ upon\ onboarding|juju\ pass\ benefit\ after\ onboarding|juju\ pass\ benefits\ after\ onboarding|juju\ pass\ benefit\ upon\ acceptance|juju\ pass\ benefits\ upon\ acceptance|juju\ pass\ benefit\ on\ acceptance|juju\ pass\ benefits\ on\ acceptance|a\ juju\ pass\ benefit\ upon\ hire|the\ juju\ pass\ benefit\ upon\ hire|juju\-pass\-benefit\ upon\ hire|juju\-pass\-benefits\ upon\ hire|juju\ pass\ benefit\ effective\ immediately|juju\ pass\ benefits\ effective\ immediately|juju\ pass\ benefit\ effective\ on\ hire|juju\ pass\ benefits\ effective\ on\ hire|juju\ pass\ benefit\ effective\ upon\ hire|juju\ pass\ benefits\ effective\ upon\ hire|juju\ pass\ benefit\ starting\ immediately|juju\ pass\ benefits\ starting\ immediately|juju\ pass\ benefit\ available\ immediately|juju\ pass\ benefits\ available\ immediately|juju\ pass\ benefit\ from\ the\ start|juju\ pass\ benefits\ from\ the\ start|juju\ pass\ benefit\ right\ away|juju\ pass\ benefits\ right\ away|juju\ pass\ benefit\ on\ day\ one|juju\ pass\ benefits\ on\ day\ one|juju\ pass\ benefit\ from\ your\ first\ day|juju\ pass\ benefits\ from\ your\ first\ day|juju\ pass\ benefit\ on\ your\ first\ day|juju\ pass\ benefits\ on\ your\ first\ day|juju\ pass\ benefit\ from\ your\ start\ date|juju\ pass\ benefits\ from\ your\ start\ date|juju\ pass\ benefit\ on\ your\ start\ date|juju\ pass\ benefits\ on\ your\ start\ date|juju\ pass\ benefit\ upon\ your\ start\ date|juju\ pass\ benefits\ upon\ your\ start\ date|juju\ pass\ benefit\ effective\ day\ one|juju\ pass\ benefits\ effective\ day\ one|juju\ pass\ benefit\ starting\ day\ 1|juju\ pass\ benefits\ starting\ day\ 1|juju\ pass\ benefit\ from\ the\ first\ day|juju\ pass\ benefits\ from\ the\ first\ day|a\ juju\ pass\ benefit\ effective\ immediately|the\ juju\ pass\ benefit\ effective\ immediately|juju\-pass\-benefit\ effective\ immediately|juju\-pass\-benefits\ effective\ immediately|juju\ pass\ benefit\ on\ request|juju\ pass\ benefits\ on\ request|juju\ pass\ benefit\ upon\ request|juju\ pass\ benefits\ upon\ request|juju\ pass\ benefit\ by\ request|juju\ pass\ benefits\ by\ request|juju\ pass\ benefit\ available\ on\ request|juju\ pass\ benefits\ available\ on\ request|juju\ pass\ benefit\ available\ upon\ request|juju\ pass\ benefits\ available\ upon\ request|juju\ pass\ benefit\ on\ demand|juju\ pass\ benefits\ on\ demand|juju\ pass\ benefit\ upon\ demand|juju\ pass\ benefits\ upon\ demand|juju\ pass\ benefit\ by\ demand|juju\ pass\ benefits\ by\ demand|juju\ pass\ benefit\ available\ on\ demand|juju\ pass\ benefits\ available\ on\ demand|juju\ pass\ benefit\ when\ requested|juju\ pass\ benefits\ when\ requested|juju\ pass\ benefit\ if\ requested|juju\ pass\ benefits\ if\ requested|juju\ pass\ benefit\ as\ requested|juju\ pass\ benefits\ as\ requested|juju\ pass\ benefit\ on\ application|juju\ pass\ benefits\ on\ application|juju\ pass\ benefit\ upon\ application|juju\ pass\ benefits\ upon\ application|juju\ pass\ benefit\ by\ application|juju\ pass\ benefits\ by\ application|juju\ pass\ benefit\ when\ you\ apply|juju\ pass\ benefits\ when\ you\ apply|a\ juju\ pass\ benefit\ on\ request|the\ juju\ pass\ benefit\ on\ request|juju\-pass\-benefit\ on\ request|juju\-pass\-benefits\ on\ request|juju\ pass\ benefit\ tax\-free|juju\ pass\ benefits\ tax\-free|juju\ pass\ benefit\ tax\ free|juju\ pass\ benefits\ tax\ free|juju\ pass\ benefit\ pre\-tax|juju\ pass\ benefits\ pre\-tax|juju\ pass\ benefit\ post\-tax|juju\ pass\ benefits\ post\-tax|juju\ pass\ benefit\ after\ tax|juju\ pass\ benefits\ after\ tax|juju\ pass\ benefit\ before\ tax|juju\ pass\ benefits\ before\ tax|juju\ pass\ benefit\ tax\ exempt|juju\ pass\ benefits\ tax\ exempt|juju\ pass\ benefit\ tax\-exempt|juju\ pass\ benefits\ tax\-exempt|juju\ pass\ benefit\ grossed\ up|juju\ pass\ benefits\ grossed\ up|juju\ pass\ benefit\ net\ of\ tax|juju\ pass\ benefits\ net\ of\ tax|juju\ pass\ benefit\ tax\ advantaged|juju\ pass\ benefits\ tax\ advantaged|juju\ pass\ benefit\ tax\-advantaged|juju\ pass\ benefits\ tax\-advantaged|juju\ pass\ benefit\ with\ tax\ relief|juju\ pass\ benefits\ with\ tax\ relief|juju\ pass\ benefit\ including\ tax\ relief|juju\ pass\ benefits\ including\ tax\ relief|juju\ pass\ benefit\ tax\ deductible|juju\ pass\ benefits\ tax\ deductible|juju\ pass\ benefit\ tax\-deductible|juju\ pass\ benefits\ tax\-deductible|a\ juju\ pass\ benefit\ tax\-free|the\ juju\ pass\ benefit\ tax\-free|juju\-pass\-benefit\ tax\-free|juju\-pass\-benefits\ tax\-free|juju\ pass\ benefit\ paid\ in\ cash|juju\ pass\ benefits\ paid\ in\ cash|juju\ pass\ benefit\ paid\ by\ card|juju\ pass\ benefits\ paid\ by\ card|juju\ pass\ benefit\ paid\ via\ payroll|juju\ pass\ benefits\ paid\ via\ payroll|juju\ pass\ benefit\ in\ cash|juju\ pass\ benefits\ in\ cash|juju\ pass\ benefit\ by\ cheque|juju\ pass\ benefits\ by\ cheque|juju\ pass\ benefit\ by\ check|juju\ pass\ benefits\ by\ check|juju\ pass\ benefit\ via\ bank\ transfer|juju\ pass\ benefits\ via\ bank\ transfer|juju\ pass\ benefit\ by\ bank\ transfer|juju\ pass\ benefits\ by\ bank\ transfer|juju\ pass\ benefit\ direct\ deposit|juju\ pass\ benefits\ direct\ deposit|juju\ pass\ benefit\ in\ advance|juju\ pass\ benefits\ in\ advance|juju\ pass\ benefit\ in\ arrears|juju\ pass\ benefits\ in\ arrears|juju\ pass\ benefit\ upfront|juju\ pass\ benefits\ upfront|juju\ pass\ benefit\ on\ payday|juju\ pass\ benefits\ on\ payday|juju\ pass\ benefit\ paid\ monthly|juju\ pass\ benefits\ paid\ monthly|juju\ pass\ benefit\ paid\ weekly|juju\ pass\ benefits\ paid\ weekly|juju\ pass\ benefit\ paid\ annually|juju\ pass\ benefits\ paid\ annually|a\ juju\ pass\ benefit\ paid\ in\ cash|the\ juju\ pass\ benefit\ paid\ in\ cash|juju\-pass\-benefit\ paid\ in\ cash|juju\-pass\-benefits\ paid\ in\ cash|juju\ pass\ benefit\ subject\ to\ approval|juju\ pass\ benefits\ subject\ to\ approval|juju\ pass\ benefit\ upon\ approval|juju\ pass\ benefits\ upon\ approval|juju\ pass\ benefit\ after\ approval|juju\ pass\ benefits\ after\ approval|juju\ pass\ benefit\ with\ manager\ approval|juju\ pass\ benefits\ with\ manager\ approval|juju\ pass\ benefit\ subject\ to\ eligibility|juju\ pass\ benefits\ subject\ to\ eligibility|juju\ pass\ benefit\ if\ eligible|juju\ pass\ benefits\ if\ eligible|juju\ pass\ benefit\ when\ eligible|juju\ pass\ benefits\ when\ eligible|juju\ pass\ benefit\ for\ eligible\ employees|juju\ pass\ benefits\ for\ eligible\ employees|juju\ pass\ benefit\ for\ eligible\ staff|juju\ pass\ benefits\ for\ eligible\ staff|juju\ pass\ benefit\ while\ supplies\ last|juju\ pass\ benefits\ while\ supplies\ last|juju\ pass\ benefit\ limited\ availability|juju\ pass\ benefits\ limited\ availability|juju\ pass\ benefit\ first\ come\ first\ served|juju\ pass\ benefits\ first\ come\ first\ served|juju\ pass\ benefit\ subject\ to\ change|juju\ pass\ benefits\ subject\ to\ change|juju\ pass\ benefit\ may\ change|juju\ pass\ benefits\ may\ change|juju\ pass\ benefit\ at\ company\ discretion|juju\ pass\ benefits\ at\ company\ discretion|juju\ pass\ benefit\ with\ approval|juju\ pass\ benefits\ with\ approval|a\ juju\ pass\ benefit\ subject\ to\ approval|the\ juju\ pass\ benefit\ subject\ to\ approval|juju\-pass\-benefit\ subject\ to\ approval|juju\-pass\-benefits\ subject\ to\ approval|juju\ pass\ benefit\ via\ payroll|juju\ pass\ benefits\ via\ payroll|juju\ pass\ benefit\ through\ payroll|juju\ pass\ benefits\ through\ payroll|juju\ pass\ benefit\ enrollment|juju\ pass\ benefits\ enrollment|juju\ pass\ benefit\ enrolment|juju\ pass\ benefits\ enrolment|juju\ pass\ benefit\ for\ households|juju\ pass\ benefits\ for\ households|juju\ pass\ benefit\ \(hybrid\)|juju\ pass\ benefits\ \(hybrid\)|juju\ pass\ benefits\ \(remote\)|juju\ pass\ benefit\ \(onsite\)|juju\ pass\ benefits\ \(onsite\)|juju\ pass\ benefit\ payroll\ deduction|juju\ pass\ benefits\ payroll\ deduction|competitive\ juju\ pass\ benefit|competitive\ juju\ pass\ benefits|a\ competitive\ juju\ pass\ benefit|the\ competitive\ juju\ pass\ benefit|juju\-pass\-benefit\ via\ payroll|juju\-pass\-benefits\ via\ payroll|juju\-pass\-benefit\ enrollment|juju\-pass\-benefits\ enrollment|competitive\ juju\-pass\-benefit|competitive\ juju\-pass\-benefits|juju\ pass\ benefit\ via\ direct\ deposit|juju\ pass\ benefits\ via\ direct\ deposit|juju\ pass\ benefit\ through\ direct\ deposit|juju\ pass\ benefits\ through\ direct\ deposit|juju\ pass\ benefit\ upon\ enrollment|juju\ pass\ benefits\ upon\ enrollment|juju\ pass\ benefit\ on\ enrollment|juju\ pass\ benefits\ on\ enrollment|juju\ pass\ benefit\ \(full\-time\)|juju\ pass\ benefits\ \(full\-time\)|juju\ pass\ benefit\ \(part\-time\)|juju\ pass\ benefits\ \(part\-time\)|an\ excellent\ juju\ pass\ benefit|the\ excellent\ juju\ pass\ benefit|juju\-pass\-benefit\ via\ direct\ deposit|juju\-pass\-benefits\ via\ direct\ deposit|juju\-pass\-benefit\ upon\ enrollment|juju\-pass\-benefits\ upon\ enrollment|juju\ pass\ benefit\ for\ union\ members|juju\ pass\ benefits\ for\ union\ members|juju\ pass\ benefit\ for\ caregivers|juju\ pass\ benefits\ for\ caregivers|juju\ pass\ benefit\ for\ owners|juju\ pass\ benefits\ for\ owners|juju\ pass\ benefit\ for\ founders|juju\ pass\ benefits\ for\ founders|juju\ pass\ benefit\ for\ coordinators|juju\ pass\ benefits\ for\ coordinators|juju\ pass\ benefit\ for\ specialists|juju\ pass\ benefits\ for\ specialists|juju\ pass\ benefit\ for\ analysts|juju\ pass\ benefits\ for\ analysts|juju\ pass\ benefit\ for\ engineers|juju\ pass\ benefits\ for\ engineers|juju\ pass\ benefit\ for\ designers|juju\ pass\ benefits\ for\ designers|juju\ pass\ benefit\ for\ developers|juju\ pass\ benefits\ for\ developers|juju\ pass\ benefit\ for\ operators|juju\ pass\ benefits\ for\ operators|juju\ pass\ benefit\ for\ technicians|juju\ pass\ benefits\ for\ technicians|juju\ pass\ benefit\ for\ hourly\ workers|juju\ pass\ benefits\ for\ hourly\ workers|juju\ pass\ benefit\ for\ onsite\ workers|juju\ pass\ benefits\ for\ onsite\ workers|juju\ pass\ benefit\ is\ available|juju\ pass\ benefit\ is\ offered|juju\ pass\ benefits\ are\ available|juju\ pass\ benefits\ are\ offered|comes\ with\ juju\ pass\ benefit|comes\ with\ juju\ pass\ benefits|juju\ pass\ benefit\ 100\ dollars|juju\ pass\ benefits\ 100\ dollars|juju\ pass\ benefit\ \+\ more|juju\ pass\ benefits\ \+\ more|free\ juju\ pass\ benefit\ included|free\ juju\ pass\ benefits\ included|free\ juju\ pass\ benefit\ provided|free\ juju\ pass\ benefits\ provided|free\ juju\ pass\ benefit\ offered|free\ juju\ pass\ benefits\ offered|free\ juju\ pass\ benefit\ available|free\ juju\ pass\ benefits\ available|monthly\ juju\ pass\ benefit\ included|monthly\ juju\ pass\ benefits\ included|monthly\ juju\ pass\ benefit\ provided|monthly\ juju\ pass\ benefits\ provided|monthly\ juju\ pass\ benefit\ offered|monthly\ juju\ pass\ benefits\ offered|monthly\ juju\ pass\ benefit\ available|monthly\ juju\ pass\ benefits\ available|juju\ pass\ benefit\ for\ travel|juju\ pass\ benefits\ for\ travel|juju\ pass\ benefit\ for\ gym|juju\ pass\ benefits\ for\ gym|juju\ pass\ benefit\ for\ transport|juju\ pass\ benefits\ for\ transport|juju\ pass\ benefit\ for\ commuting|juju\ pass\ benefits\ for\ commuting|juju\ pass\ benefit\ for\ parking|juju\ pass\ benefits\ for\ parking|juju\ pass\ benefit\ for\ meals|juju\ pass\ benefits\ for\ meals|juju\ pass\ benefit\ for\ food|juju\ pass\ benefits\ for\ food|juju\ pass\ benefit\ for\ health|juju\ pass\ benefits\ for\ health|juju\ pass\ benefit\ for\ wellness|juju\ pass\ benefits\ for\ wellness|juju\ pass\ benefit\ for\ fitness|juju\ pass\ benefits\ for\ fitness|juju\ pass\ benefit\ for\ childcare|juju\ pass\ benefits\ for\ childcare|juju\ pass\ benefit\ for\ education|juju\ pass\ benefits\ for\ education|juju\ pass\ benefit\ offered\ to\ all|juju\ pass\ benefits\ offered\ to\ all|juju\ pass\ benefit\ offered\ to\ everyone|juju\ pass\ benefits\ offered\ to\ everyone|juju\ pass\ benefit\ offered\ to\ staff|juju\ pass\ benefits\ offered\ to\ staff|juju\ pass\ benefit\ offered\ to\ employees|juju\ pass\ benefits\ offered\ to\ employees|juju\ pass\ benefit\ offered\ to\ the\ team|juju\ pass\ benefits\ offered\ to\ the\ team|juju\ pass\ benefit\ provided\ to\ team|juju\ pass\ benefits\ provided\ to\ team|juju\ pass\ benefit\ provided\ to\ the\ team|juju\ pass\ benefits\ provided\ to\ the\ team|juju\ pass\ benefit\ provided\ to\ all|juju\ pass\ benefits\ provided\ to\ all|juju\ pass\ benefit\ provided\ to\ everyone|juju\ pass\ benefits\ provided\ to\ everyone|juju\ pass\ benefit\ compensation|juju\ pass\ benefits\ compensation|juju\ pass\ benefit\ of\ up\ to\ \$50|juju\ pass\ benefits\ of\ up\ to\ \$50|juju\ pass\ benefit\ of\ up\ to\ \$100|juju\ pass\ benefits\ of\ up\ to\ \$100|juju\ pass\ benefit\ of\ up\ to\ \$200|juju\ pass\ benefits\ of\ up\ to\ \$200|juju\ pass\ benefit\ of\ up\ to\ \$250|juju\ pass\ benefits\ of\ up\ to\ \$250|juju\ pass\ benefit\ of\ up\ to\ \$500|juju\ pass\ benefits\ of\ up\ to\ \$500|juju\ pass\ benefit\ —\ included|juju\ pass\ benefits\ —\ included|juju\ pass\ benefit:\ included|juju\ pass\ benefits:\ included|juju\ pass\ benefit\ —\ provided|juju\ pass\ benefits\ —\ provided|juju\ pass\ benefit:\ provided|juju\ pass\ benefits:\ provided|\$25\ juju\ pass\ benefit|\$25\ juju\ pass\ benefits|\$50\ juju\ pass\ benefit|\$50\ juju\ pass\ benefits|\$75\ juju\ pass\ benefit|\$75\ juju\ pass\ benefits|\$100\ juju\ pass\ benefit|\$100\ juju\ pass\ benefits|\$150\ juju\ pass\ benefit|\$150\ juju\ pass\ benefits|juju\ pass\ benefit\ vouchers|juju\ pass\ benefits\ vouchers|juju\ pass\ benefits\ credits|juju\ pass\ benefit\ tickets|juju\ pass\ benefits\ tickets|juju\ pass\ benefit\ passes|juju\ pass\ benefits\ passes|juju\ pass\ benefit\ allowances|juju\ pass\ benefits\ allowances|free\ juju\ pass\ benefit\?|juju\ pass\ benefit\ \(worth\ \$100\)\?|\(juju\ pass\ benefit\ included\)|\(juju\ pass\ benefits\ included\)|juju\ pass\ benefit\ \$300|juju\ pass\ benefits\ \$300|juju\ pass\ benefit\ of\ up\ to\ \$300|juju\ pass\ benefit\ worth\ \$300|juju\ pass\ benefit\ on\ mondays|juju\ pass\ benefit\ on\ tuesdays|juju\ pass\ benefit\ on\ wednesdays|juju\ pass\ benefit\ on\ thursdays|juju\ pass\ benefit\ every\ monday|juju\ pass\ benefit\ every\ tuesday|juju\ pass\ benefit\ for\ full\ time\ staff|juju\ pass\ benefit\ worth\ 50\ dollars|juju\ pass\ benefit\ worth\ 75\ dollars|juju\ pass\ benefit\ on\ top\ of\ salary|juju\ pass\ benefit\ after\ two\ months|juju\ pass\ benefit\ —\ available|juju\ pass\ benefits\ —\ available|juju\ pass\ benefit:\ available|juju\ pass\ benefits:\ available|juju\ pass\ benefit\ —\ offered|juju\ pass\ benefits\ —\ offered|juju\ pass\ benefit:\ offered|juju\ pass\ benefits:\ offered|\$35\ juju\ pass\ benefit|\$35\ juju\ pass\ benefits|\$45\ juju\ pass\ benefit|\$45\ juju\ pass\ benefits|\$60\ juju\ pass\ benefit|\$60\ juju\ pass\ benefits|\$90\ juju\ pass\ benefit|\$90\ juju\ pass\ benefits|\$125\ juju\ pass\ benefit|\$125\ juju\ pass\ benefits|\$175\ juju\ pass\ benefit|\$175\ juju\ pass\ benefits|juju\ pass\ benefit\ vouchers\ included|juju\ pass\ benefit\ credits\ included|juju\ pass\ benefit\ tickets\ included|juju\ pass\ benefit\ passes\ included|juju\ pass\ benefit\ allowances\ included|juju\ pass\ benefit\ of\ up\ to\ \$450|juju\ pass\ benefit\ on\ saturdays|juju\ pass\ benefit\ on\ sundays|juju\ pass\ benefit\ every\ wednesday|juju\ pass\ benefit\ every\ thursday|juju\ pass\ benefit\ for\ part\ time\ staff|juju\ pass\ benefit\ worth\ 60\ dollars|juju\ pass\ benefit\ worth\ 90\ dollars|juju\ pass\ benefit\ on\ top\ of\ wages|juju\ pass\ benefit\ after\ four\ months|juju\ pass\ benefit\ after\ five\ months)[.!)]?$/.test(x));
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
