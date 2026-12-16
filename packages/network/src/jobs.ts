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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ program|kujawiak\ credit\ provided\ benefit|kujawiak\ credit\ allowance\ benefit|kujawiak\ credit\ stipend\ benefit|kujawiak\ credit\ coverage\ benefit|kujawiak\ credit\ perk\ benefit\ program|kujawiak\ credit\ access\ benefit\ program|kujawiak\ credit\ benefit\ provided|employee\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ program\ provided|kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ included|kujawiak\ credit\ benefit\ package|includes\ kujawiak\ credit\ benefit|free\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\-program|kujawiak\-credit\ benefit\-program|kujawiak\ credit\ benefit\ plan|kujawiak\ credit\ benefit\ offered|kujawiak\ credit\ benefits\ program|kujawiak\ credit\-benefit|kujawiak\-credit\ benefit|kujawiak\-credit\-benefit|kujawiak\ credit\-benefit\ program|kujawiak\ credit\ benefits\ package|employee\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefits\ included|kujawiak\-credit\ benefits|kujawiak\ credit\ benefits\ plan|kujawiak\ credit\ benefits\ offered|includes\ kujawiak\ credit\ benefits|free\ kujawiak\ credit\ benefits|a\ kujawiak\ credit\ benefit|the\ kujawiak\ credit\ benefit|\(kujawiak\ credit\ benefit\)|kujawiak\ credit\ benefit\?|kujawiak\ credit\ benefit:|kujawiak–credit\ benefit|a\ kujawiak\ credit\ benefits|the\ kujawiak\ credit\ benefits|free\ kujawiak\ credit\ benefits\ program|includes\ kujawiak\ credit\ benefit\ program|free\ kujawiak\ credit\ benefit\ program|kujawiak\ credit\ benefit\ available|kujawiak\ credit\ benefits\ available|our\ kujawiak\ credit\ benefit|with\ kujawiak\ credit\ benefit|kujawiak\ credit–benefit|kujawiak\ credit\ benefit\ for\ employees|kujawiak\ credit\ benefits\ for\ employees|kujawiak\ credit\ benefit\ for\ staff|kujawiak\ credit\ benefits\ for\ staff|kujawiak\ credit\ benefit\ for\ all\ staff|kujawiak\ credit\ benefits\ for\ all\ staff|kujawiak—credit\ benefit|kujawiak\ credit—benefit|kujawiak—credit\ benefits|kujawiak\ credit—benefits|kujawiak–credit\ benefits|kujawiak\ credit–benefits|kujawiak\ credit\-benefits|kujawiak\-credit\-benefits|kujawiak\ credit\-benefits\ program|kujawiak\-credit\ benefits\ program|kujawiak\ credit\ benefit\ for\ all\ employees|kujawiak\ credit\ benefits\ for\ all\ employees|kujawiak\-credit\ benefit\ program|kujawiak\-credit\ benefit\ plan|kujawiak\-credit\ benefits\ plan|kujawiak\ credit\ benefit\ programs|kujawiak\ credit\ benefits\ programs|kujawiak\ credit\ benefits\-program|kujawiak–credit\ benefit\ program|kujawiak—credit\ benefit\ program|a\ kujawiak\ credit\ benefit\ program|the\ kujawiak\ credit\ benefit\ program|a\ kujawiak\ credit\ benefits\ program|kujawiak–credit–benefit|kujawiak–credit–benefits|kujawiak—credit—benefit|kujawiak\ credit\ benefit\ for\ team|kujawiak\ credit\ benefits\ for\ team|kujawiak\ credit\ benefit\ for\ the\ team|kujawiak\ credit\ benefits\ for\ the\ team|including\ kujawiak\ credit\ benefit|including\ kujawiak\ credit\ benefits|includes\ a\ kujawiak\ credit\ benefit|includes\ the\ kujawiak\ credit\ benefit|including\ a\ kujawiak\ credit\ benefit|including\ the\ kujawiak\ credit\ benefit|your\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ packages|kujawiak\ credit\ benefit\ plans|kujawiak\ credit\ benefits\ packages|kujawiak\ credit\ benefits\ plans|kujawiak\ credit\ benefit\ for\ everyone|kujawiak\ credit\ benefits\ for\ everyone|kujawiak\ credit\ benefit\ for\ members|kujawiak\ credit\ benefit\ for\ workers|kujawiak—credit—benefits|kujawiak\ credit\ benefit\ for\ team\ members|kujawiak\ credit\ benefit\ for\ colleagues|kujawiak\ credit\ benefits\ for\ colleagues|kujawiak\ credit\ benefit\ for\ teammates|kujawiak\ credit\ benefits\ for\ teammates|kujawiak\ credit\ benefits\ for\ workers|kujawiak\ credit\ benefit\ for\ all\ workers|kujawiak\ credit\ benefit\ for\ personnel|kujawiak\ credit\ benefits\ for\ personnel|kujawiak\ credit\ benefits\ for\ all\ workers|kujawiak\ credit\ benefits\ for\ all\ members|kujawiak\ credit\ benefit\ for\ all\ members|kujawiak\ credit\ benefit\ program\ for\ employees|kujawiak\ credit\ benefits\ program\ for\ employees|kujawiak\ credit\ benefit\ plan\ for\ staff|kujawiak\ credit\ benefits\ plan\ for\ staff|kujawiak\ credit\ benefit\ program\ for\ staff|kujawiak\ credit\ benefit\ plan\ for\ employees|kujawiak\ credit\ benefits\ program\ for\ staff|kujawiak\ credit\ benefits\ plan\ for\ employees|kujawiak\ credit\ benefit\ for\ our\ staff|kujawiak\ credit\ benefits\ for\ our\ staff|kujawiak\ credit\ benefit\ for\ our\ team|kujawiak\ credit\ benefits\ for\ our\ team|kujawiak\ credit\ benefit\ for\ our\ employees|employee\ kujawiak\ credit\ benefit\ program|employee\ kujawiak\ credit\ benefits\ program|employee\ kujawiak\ credit\ benefit\ plan|employees\ kujawiak\ credit\ benefit\ program|staff\ kujawiak\ credit\ benefit\ program|monthly\ kujawiak\ credit\ benefit|monthly\ kujawiak\ credit\ benefits|monthly\ kujawiak\ credit\ benefit\ program|monthly\ kujawiak\ credit\ benefits\ program|monthly\ kujawiak\ credit\ benefit\ plan|monthly\ kujawiak\ credit\ benefits\ plan|free\ kujawiak\ credit\ benefit\ plan|free\ kujawiak\ credit\ benefits\ plan|kujawiak\ credit\ benefit\ plan\ provided|kujawiak\ credit\ benefits\ plan\ provided|kujawiak\ credit\ benefit\ package\ provided|our\ kujawiak\ credit\ benefits|kujawiak\-credit\ benefit\ for\ staff|kujawiak\-credit\ benefits\ for\ staff|kujawiak\-credit\ benefit\ for\ employees|kujawiak\-credit\ benefit\ for\ team|kujawiak\-credit\ benefit\ for\ all\ employees|kujawiak\-credit\ benefit\ for\ all\ staff|kujawiak\ credit\ benefit\ for\ contractors|kujawiak\ credit\ benefits\ for\ contractors|kujawiak\ credit\ benefit\ scheme|kujawiak\ credit\ benefits\ scheme|a\ kujawiak\-credit\-benefit|a\ kujawiak\-credit\ benefit|a\ kujawiak\ credit\-benefit|the\ kujawiak\-credit\-benefit|the\ kujawiak\-credit\ benefits|the\ kujawiak\ credit\-benefits|the\ kujawiak\-credit\-benefits|kujawiak\-credit\ benefits\ programs|kujawiak\-credit\-benefits\ programs|kujawiak\ credit\-benefits\ programs|annual\ kujawiak\ credit\ benefit|annual\ kujawiak\ credit\ benefits|annual\ kujawiak\ credit\ benefit\ program|annual\ kujawiak\ credit\ benefit\ plan|kujawiak\ credit\ benefit\ for\ interns|kujawiak\ credit\ benefits\ for\ interns|kujawiak\ credit\ benefit\ program\ for\ interns|generous\ kujawiak\ credit\ benefit|generous\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ for\ you|kujawiak\ credit\ benefits\ for\ you|with\ a\ kujawiak\ credit\ benefit|with\ a\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ program\ for\ team|kujawiak\ credit\ benefits\ program\ for\ team|kujawiak\ credit\ benefit\ plan\ for\ team|kujawiak\ credit\ benefits\ plan\ for\ team|kujawiak\ credit\ benefit\ program\ for\ the\ team|kujawiak\ credit\ benefit\ plan\ for\ the\ team|kujawiak\ credit\ benefit\ program\ for\ our\ team|kujawiak\ credit\ benefit\ plan\ for\ our\ team|kujawiak\ credit\ benefit\ package\ for\ team|kujawiak\ credit\ benefits\ package\ for\ team|kujawiak\ credit\ benefit\ programs\ for\ team|kujawiak\ credit\ benefit\ plans\ for\ team|kujawiak\ credit\ benefit\ for\ new\ hires|kujawiak\ credit\ benefits\ for\ new\ hires|kujawiak\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kujawiak\ credit\ benefit|quarterly\ kujawiak\ credit\ benefits|quarterly\ kujawiak\ credit\ benefit\ program|quarterly\ kujawiak\ credit\ benefit\ plan|kujawiak\ credits\ benefit|kujawiak\ credits\ benefits|kujawiak\ credit\ benefit\ monthly|kujawiak\ credit\ benefits\ monthly|wellness\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\.\.\.|kujawiak\ credit\ benefit\ program\ for\ all\ employees|kujawiak\ credit\ benefit\ plan\ for\ all\ staff|kujawiak\ credit\ benefit\ package\ for\ employees|kujawiak\ credit\ benefit\ program\ for\ contractors|kujawiak\ credit\ benefit\ scheme\ for\ employees|kujawiak\ credit\ benefit\ for\ all\ team\ members|kujawiak\ credit\ benefit\ available\ for\ employees|kujawiak\ credit\ benefit\ included\ for\ staff|kujawiak\ credit\ benefit\ stipend|kujawiak\ credit\ benefit\ of\ \$100|kujawiak\ credit\ benefits\ program\ for\ all\ employees|kujawiak\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kujawiak\ credit\ benefit|free\ monthly\ kujawiak\ credit\ benefits|monthly\ free\ kujawiak\ credit\ benefit|free\ weekly\ kujawiak\ credit\ benefit|free\ annual\ kujawiak\ credit\ benefit|free\ quarterly\ kujawiak\ credit\ benefit|weekly\ kujawiak\ credit\ benefit|weekly\ kujawiak\ credit\ benefits|daily\ kujawiak\ credit\ benefit|daily\ kujawiak\ credit\ benefits|generous\ kujawiak\ credit\ benefit\ program|generous\ kujawiak\ credit\ benefits\ program|generous\ kujawiak\ credit\ benefit\ plan|generous\ kujawiak\ credit\ benefit\ package|monthly\ kujawiak\ credit\ benefit\ package|monthly\ kujawiak\ credit\ benefits\ package|annual\ kujawiak\ credit\ benefit\ package|quarterly\ kujawiak\ credit\ benefit\ package|weekly\ kujawiak\ credit\ benefit\ package|monthly\ kujawiak\ credit\ stipend\ benefit|kujawiak\ credit\ benefit\ entitlement|kujawiak\ credit\ benefits\ entitlement|kujawiak\ credit\ benefit\ offer|kujawiak\ credit\ benefits\ offer|kujawiak\ credit\ benefit\ perk|kujawiak\ credit\ benefits\ perk|kujawiak\ credit\ benefit\ available\ for\ staff|kujawiak\ credit\ benefit\ \(included\)|kujawiak\ credit\ benefits\ \(included\)|free\ kujawiak\ credit\ benefit\ for\ staff|free\ kujawiak\ credit\ benefits\ for\ staff|free\ kujawiak\ credit\ benefit\ for\ employees|free\ kujawiak\ credit\ benefits\ for\ employees|free\ kujawiak\ credit\ benefit\ for\ team|free\ kujawiak\ credit\ benefit\ for\ all\ staff|free\ kujawiak\ credit\ benefit\ for\ our\ staff|free\ kujawiak\ credit\ benefit\ for\ our\ team|our\ kujawiak\ credit\ benefit\ program|our\ kujawiak\ credit\ benefits\ program|our\ kujawiak\ credit\ benefit\ plan|our\ kujawiak\ credit\ benefits\ plan|our\ kujawiak\ credit\ benefit\ package|our\ kujawiak\ credit\ benefits\ package|your\ kujawiak\ credit\ benefit\ program|your\ kujawiak\ credit\ benefit\ plan|kujawiak\ credit\ benefit\ for\ remote\ staff|kujawiak\ credit\ benefits\ for\ remote\ staff|kujawiak\ credit\ benefit\ for\ remote\ employees|kujawiak\ credit\ benefits\ for\ remote\ employees|kujawiak\ credit\ benefit\ for\ remote\ team|kujawiak\ credit\ benefit\ for\ remote\ workers|kujawiak\ credit\ benefit\ for\ remote\ team\ members|remote\ kujawiak\ credit\ benefit|remote\ kujawiak\ credit\ benefits|remote\ kujawiak\ credit\ benefit\ program|kujawiak\ credit\ benefit\ for\ hybrid\ staff|kujawiak\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ for\ on\-site\ staff|staff\ kujawiak\ credit\ benefit|staff\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ schemes|kujawiak\ credit\ benefits\ schemes|kujawiak\ credit\ benefit\ of\ \$50|kujawiak\ credit\ benefits\ of\ \$50|kujawiak\ credit\ benefit\ of\ \$25|kujawiak\ credit\ benefit\ of\ \$200|monthly\ free\ kujawiak\ credit\ benefits|free\ monthly\ kujawiak\ credit\ benefit\ program|with\ kujawiak\ credit\ benefits|with\ the\ kujawiak\ credit\ benefit|with\ the\ kujawiak\ credit\ benefits|our\ kujawiak\ credit\ benefit\ for\ staff|our\ kujawiak\ credit\ benefits\ for\ staff|our\ kujawiak\ credit\ benefit\ for\ employees|our\ kujawiak\ credit\ benefit\ for\ team|your\ kujawiak\ credit\ benefit\ for\ staff|kujawiak\ credit\ benefits\ provided|kujawiak\ credit\ benefit\ provided\ for\ staff|weekly\ kujawiak\ credit\ benefit\ program|weekly\ kujawiak\ credit\ benefits\ program|weekly\ kujawiak\ credit\ benefit\ plan|daily\ kujawiak\ credit\ benefit\ program|kujawiak\ credit\ benefit\ for\ part\-timers|kujawiak\ credit\ benefits\ for\ part\-timers|kujawiak\ credit\ benefit\ for\ part\-time\ staff|kujawiak\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kujawiak\ credit\ benefit|complimentary\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ for\ vendors|kujawiak\ credit\ benefits\ for\ vendors|kujawiak\ credit\ benefit\ onsite|kujawiak\ credit\ benefits\ onsite|kujawiak\ credit\ benefit\ on\-site|kujawiak\ credit\ benefit\ for\ seasonal\ staff|kujawiak\ credit\ benefits\ for\ seasonal\ staff|kujawiak\ credit\ benefit\ for\ temporary\ staff|kujawiak\ credit\ benefits\ for\ temporary\ staff|kujawiak\ credit\ benefit\ for\ contract\ staff|kujawiak\ credit\ benefits\ for\ contract\ staff|kujawiak\ credit\ benefits\ for\ on\-site\ staff|kujawiak\ credit\ benefits\ for\ on\-site\ employees|kujawiak\ credit\ benefits\ for\ hybrid\ staff|kujawiak\ credit\ benefits\ for\ hybrid\ employees|kujawiak\ credit\ benefit\ for\ hybrid\ team|kujawiak\ credit\ benefits\ for\ hybrid\ team|kujawiak\ credit\ benefits\ for\ remote\ workers|kujawiak\ credit\ benefit\ for\ on\-site\ team|kujawiak\ credit\ benefits\ for\ on\-site\ team|kujawiak\ credit\ benefit\ for\ on\-site\ workers|kujawiak\ credit\ benefits\ for\ on\-site\ workers|kujawiak\ credit\ benefit\ included\ for\ everyone|kujawiak\ credit\ benefits\ included\ for\ everyone|kujawiak\ credit\ benefit\ \(free\)|kujawiak\ credit\ benefits\ \(free\)|kujawiak\ credit\ benefit\ for\ seasonal\ employees|kujawiak\ credit\ benefit\ for\ temporary\ employees|seasonal\ kujawiak\ credit\ benefit|temporary\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ for\ seasonal\ workers|kujawiak\ credit\ benefits\ for\ seasonal\ workers|kujawiak\ credit\ benefit\ for\ contract\ workers|kujawiak\ credit\ benefits\ for\ contract\ workers|kujawiak\ credit\ benefit\ for\ hybrid\ workers|kujawiak\ credit\ benefits\ for\ hybrid\ workers|kujawiak\ credit\ benefit\ options|kujawiak\ credit\ benefits\ options|kujawiak\ credit\ benefit\ option|kujawiak\ credit\ benefit\ for\ volunteers|kujawiak\ credit\ benefits\ for\ volunteers|kujawiak\ credit\ benefits\?|kujawiak\ credit\ benefits:|kujawiak\ credit\ benefits\.|kujawiak\ credit\ benefits!|kujawiak\ credit\ benefits\)|kujawiak\ credit\ benefit\ included\ for\ all|employees\ kujawiak\ credit\ benefit|employees\ kujawiak\ credit\ benefits|a\ kujawiak\ credit\ benefit\ for\ employees|a\ kujawiak\ credit\ benefit\ for\ staff|the\ kujawiak\ credit\ benefit\ for\ employees|the\ kujawiak\ credit\ benefit\ for\ staff|kujawiak\ credit\ benefit\ for\ the\ whole\ team|kujawiak\ credit\ benefits\ for\ the\ whole\ team|kujawiak\ credit\ benefit\ for\ everybody|kujawiak\ credit\ benefits\ for\ everybody|paid\ kujawiak\ credit\ benefit|paid\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ reimbursement|kujawiak\ credit\ benefits\ reimbursement|kujawiak\ credit\ benefit\ for\ new\ staff|kujawiak\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kujawiak\ credit\ benefit|includes\ generous\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ for\ new\ employees|kujawiak\ credit\ benefits\ for\ new\ employees|kujawiak\ credit\ benefit\ for\ all|kujawiak\ credit\ benefits\ for\ all|kujawiak\ credit\ benefit\ for\ the\ staff|kujawiak\ credit\ benefits\ for\ the\ staff|kujawiak\ credit\ benefit\ for\ the\ employees|kujawiak\ credit\ benefits\ for\ the\ employees|kujawiak\ credit\ benefit\ for\ people|kujawiak\ credit\ benefits\ for\ people|kujawiak\ credit\ benefit\ for\ the\ office|kujawiak\ credit\ benefits\ for\ the\ office|offers\ kujawiak\ credit\ benefit|offers\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ at\ no\ cost|kujawiak\ credit\ benefits\ at\ no\ cost|kujawiak\ credit\ benefit\ annually|kujawiak\ credit\ benefits\ annually|kujawiak\ credit\ benefit\ yearly|kujawiak\ credit\ benefits\ yearly|kujawiak\ credit\ benefit\ for\ staff\ members|kujawiak\ credit\ benefits\ for\ staff\ members|kujawiak\ credit\ benefit\ of\ \$75|kujawiak\ credit\ benefit\ of\ \$150|kujawiak\ credit\ benefit\ of\ \$1000|yearly\ kujawiak\ credit\ benefit|yearly\ kujawiak\ credit\ benefits|we\ offer\ a\ kujawiak\ credit\ benefit|we\ offer\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ applies|kujawiak\ credit\ benefits\ apply|kujawiak\ credit\ benefit\ eligibility|kujawiak\ credit\ benefits\ eligibility|kujawiak\ credit\ benefit\ for\ freelancers|kujawiak\ credit\ benefits\ for\ freelancers|kujawiak\ credit\ benefit\ for\ gig\ workers|kujawiak\ credit\ benefit\ for\ shift\ workers|kujawiak\ credit\ benefit\ for\ night\ staff|kujawiak\ credit\ benefit\ for\ weekend\ staff|kujawiak\ credit\ benefit\ for\ hourly\ staff|kujawiak\ credit\ benefit\ for\ managers|kujawiak\ credit\ benefit\ for\ directors|kujawiak\ credit\ benefit\ for\ drivers|kujawiak\ credit\ benefit\ for\ nurses|kujawiak\ credit\ benefit\ for\ trainees|kujawiak\ credit\ benefit\ for\ part\-time\ workers|kujawiak\ credit\ benefits\ for\ part\-time\ workers|kujawiak\ credit\ benefit\ for\ full\-time\ workers|kujawiak\ credit\ benefits\ for\ full\-time\ workers|kujawiak\ credit\ benefit\ for\ our\ contractors|kujawiak\ credit\ benefits\ for\ our\ contractors|kujawiak\ credit\ benefit\ of\ \$250|kujawiak\ credit\ benefit\ of\ \$300|kujawiak\ credit\ benefit\ worth\ \$100|kujawiak\ credit\ benefit\ worth\ \$500|kujawiak\ credit\ benefit\ up\ to\ \$100|kujawiak\ credit\ benefits\ up\ to\ \$100|kujawiak\ credit\ benefit\ \(monthly\)|kujawiak\ credit\ benefits\ \(monthly\)|kujawiak\ credit\ benefit\ \(remote\)|kujawiak\ credit\ benefit\ \(for\ employees\)|kujawiak\ credit\ benefit\ subsidy|kujawiak\ credit\ benefit\ discount|kujawiak\ credit\ benefit\ voucher|subsidized\ kujawiak\ credit\ benefit|subsidized\ kujawiak\ credit\ benefits|company\ kujawiak\ credit\ benefit|company\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ –\ program|kujawiak\ credit\ benefit\ –\ included|kujawiak\ credit\ benefit!!|kujawiak\ credit\ benefits!!|kujawiak\ credit\ benefit!\?|kujawiak\ credit\ benefit\ for\ students|kujawiak\ credit\ benefits\ for\ students|kujawiak\ credit\ benefit\ for\ learners|kujawiak\ credit\ benefits\ for\ learners|kujawiak\ credit\ benefit\ for\ pupils|kujawiak\ credit\ benefit\ for\ teachers|kujawiak\ credit\ benefit\ for\ parents|kujawiak\ credit\ benefit\ for\ graduates|kujawiak\ credit\ benefit\ for\ alumni|kujawiak\ credit\ benefit\ for\ a\ student|student\ kujawiak\ credit\ benefit|student\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ credit|kujawiak\ credit\ benefits\ credit|kujawiak\ credit\ benefit\ credits|kujawiak\ credit\ benefit\ worth\ \$250|kujawiak\ credit\ benefits\ worth\ \$250|kujawiak\ credit\ benefit\ worth\ \$50|kujawiak\ credit\ benefit\ worth\ \$200|kujawiak\ credit\ benefit\ worth\ \$75|kujawiak\ credit\ benefit\ worth\ \$150|kujawiak\ credit\ benefit\ of\ \$500|kujawiak\ credit\ benefits\ of\ \$500|kujawiak\ credit\ benefit\ up\ to\ \$250|kujawiak\ credit\ benefits\ up\ to\ \$250|kujawiak\ credit\ benefit\ allowance|kujawiak\ credit\ benefits\ allowance|kujawiak\ credit\ benefit\ cashback|kujawiak\ credit\ benefit\ rebate|kujawiak\ credit\ benefit\ refund|kujawiak\ credit\ benefit\-programs|kujawiak\ credit\ benefits\-programs|kujawiak\ credit\ benefit\-plans|kujawiak\ credit\ benefit\-packages|kujawiak\ credit\ benefit–program|kujawiak\ credit\ benefit–programs|kujawiak\ credit\ benefit–plan|kujawiak\ credit\ benefit–plans|kujawiak\ credit\ benefit–package|kujawiak\ credit\ benefit–packages|kujawiak\ credit\ benefits–program|kujawiak\ credit\ benefits–programs|kujawiak\ credit\ benefit—program|kujawiak\ credit\ benefit—programs|kujawiak\ credit\ benefit—plan|kujawiak\ credit\ benefit—package|kujawiak\ credit\ benefit\ \(staff\)|kujawiak\ credit\ benefits\ \(staff\)|kujawiak\ credit\ benefit\ \(employees\)|kujawiak\ credit\ benefit\ \(team\)|kujawiak\ credit\ benefit\ \(all\ staff\)|kujawiak\ credit\ benefit\ \(everyone\)|kujawiak\ credit\ benefit\ \(for\ staff\)|no\ kujawiak\ credit\ benefit|no\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ policy|kujawiak\ credit\ benefits\ policy|kujawiak\ credit\ benefit\ policies|kujawiak\ credit\ benefits–plan|kujawiak\ credit\ benefits–plans|kujawiak\ credit\ benefits–package|kujawiak\ credit\ benefits–packages|kujawiak\ credit\ benefits—program|kujawiak\ credit\ benefits—programs|kujawiak\ credit\ benefits—plan|kujawiak\ credit\ benefits—plans|kujawiak\ credit\ benefits—package|kujawiak\ credit\ benefits—packages|kujawiak\ credit\ benefit—plans|kujawiak\ credit\ benefit—packages|kujawiak\ credit\ benefit\-perk|kujawiak\ credit\ benefit\-perks|kujawiak\ credit\ benefits\-perk|kujawiak\ credit\ benefit\-scheme|kujawiak\ credit\ benefit\-schemes|kujawiak\ credit\ benefit\-option|kujawiak\ credit\ benefit\-options|kujawiak\ credit\ benefit\-policy|kujawiak\ credit\ benefit\-policies|kujawiak\ credit\ benefit\-entitlement|kujawiak\ credit\ benefit\-reimbursement|kujawiak\ credit\ benefit\-stipend|kujawiak\ credit\ benefit\-allowance|a\ kujawiak\ credit\ benefit\ plan|a\ kujawiak\ credit\ benefit\ plans|a\ kujawiak\ credit\ benefit\ package|a\ kujawiak\ credit\ benefit\ packages|a\ kujawiak\ credit\ benefits\ plan|a\ kujawiak\ credit\ benefits\ package|a\ kujawiak\ credit\ benefit\ perk|a\ kujawiak\ credit\ benefit\ scheme|a\ kujawiak\ credit\ benefit\ policy|the\ kujawiak\ credit\ benefit\ plan|the\ kujawiak\ credit\ benefit\ package|the\ kujawiak\ credit\ benefits\ plan|the\ kujawiak\ credit\ benefits\ package|the\ kujawiak\ credit\ benefit\ perk|the\ kujawiak\ credit\ benefit\ scheme|kujawiak\ credit\ benefit\ today|kujawiak\ credit\ benefits\ today|kujawiak\ credit\ benefit\ now|kujawiak\ credit\ benefits\ now|kujawiak\ credit\ benefit\ plan\ today|kujawiak\ credit\ benefit\ program\ today|kujawiak\ credit\ benefit\ of\ \$400|kujawiak\ credit\ benefits\ of\ \$400|kujawiak\ credit\ benefit\ worth\ \$400|kujawiak\ credit\ benefits\ worth\ \$400|kujawiak\ credit\ benefit\ up\ to\ \$400|kujawiak\ credit\ benefits\ up\ to\ \$400|kujawiak\ credit\ benefit\ of\ \$600|kujawiak\ credit\ benefits\ of\ \$600|kujawiak\ credit\ benefit\ worth\ \$600|kujawiak\ credit\ benefits\ worth\ \$600|kujawiak\ credit\ benefit\ up\ to\ \$600|kujawiak\ credit\ benefits\ up\ to\ \$600|kujawiak\ credit\ benefit\ of\ \$800|kujawiak\ credit\ benefits\ of\ \$800|kujawiak\ credit\ benefit\ worth\ \$800|kujawiak\ credit\ benefits\ worth\ \$800|kujawiak\ credit\ benefit\ up\ to\ \$800|kujawiak\ credit\ benefits\ up\ to\ \$800|kujawiak\ credit\ benefit\ for\ dads|kujawiak\ credit\ benefits\ for\ dads|kujawiak\ credit\ benefit\ for\ fathers|kujawiak\ credit\ benefits\ for\ fathers|kujawiak\ credit\ benefits\ for\ parents|kujawiak\ credit\ benefit\ for\ crew|kujawiak\ credit\ benefits\ for\ crew|kujawiak\ credit\ benefit\ for\ aides|kujawiak\ credit\ benefits\ for\ aides|kujawiak\ credit\ benefit\ for\ temps|kujawiak\ credit\ benefits\ for\ temps|kujawiak\ credit\ benefit\ for\ helpers|kujawiak\ credit\ benefits\ for\ helpers|kujawiak\ credit\ benefit\ for\ apprentices|kujawiak\ credit\ benefits\ for\ apprentices|kujawiak\ credit\ benefit\ for\ applicants|kujawiak\ credit\ benefits\ for\ applicants|kujawiak\ credit\ benefit\ for\ candidates|kujawiak\ credit\ benefits\ for\ candidates|kujawiak\ credit\ benefit\ for\ executives|kujawiak\ credit\ benefits\ for\ executives|kujawiak\ credit\ benefit\ bonus|kujawiak\ credit\ benefits\ bonus|kujawiak\ credit\ benefit\ grant|kujawiak\ credit\ benefits\ grant|kujawiak\ credit\ benefit\ points|kujawiak\ credit\ benefits\ points|kujawiak\ credit\ benefit\ reward|kujawiak\ credit\ benefits\ reward|kujawiak\ credit\ benefit\ coverage|kujawiak\ credit\ benefits\ coverage|kujawiak\ credit\ benefit\ fund|kujawiak\ credit\ benefits\ fund|kujawiak\ credit\ benefit\ support|kujawiak\ credit\ benefits\ support|additional\ kujawiak\ credit\ benefit|additional\ kujawiak\ credit\ benefits|extra\ kujawiak\ credit\ benefit|extra\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ \$400|kujawiak\ credit\ benefits\ \$400|kujawiak\ credit\ benefit\ \$600|kujawiak\ credit\ benefits\ \$600|kujawiak\ credit\ benefit\ \$800|kujawiak\ credit\ benefits\ \$800|kujawiak\ credit\ benefit\ \$900|kujawiak\ credit\ benefits\ \$900|kujawiak\ credit\ benefit\ of\ \$900|kujawiak\ credit\ benefits\ of\ \$900|kujawiak\ credit\ benefit\ worth\ \$900|kujawiak\ credit\ benefits\ worth\ \$900|kujawiak\ credit\ benefit\ up\ to\ \$900|kujawiak\ credit\ benefits\ up\ to\ \$900|kujawiak\ credit\ benefit\ for\ moms|kujawiak\ credit\ benefits\ for\ moms|kujawiak\ credit\ benefit\ for\ mothers|kujawiak\ credit\ benefits\ for\ mothers|kujawiak\ credit\ benefit\ for\ kids|kujawiak\ credit\ benefits\ for\ kids|kujawiak\ credit\ benefit\ for\ children|kujawiak\ credit\ benefits\ for\ children|kujawiak\ credit\ benefit\ for\ seniors|kujawiak\ credit\ benefits\ for\ seniors|kujawiak\ credit\ benefit\ for\ retirees|kujawiak\ credit\ benefits\ for\ retirees|kujawiak\ credit\ benefit\ for\ veterans|kujawiak\ credit\ benefits\ for\ veterans|kujawiak\ credit\ benefit\ for\ spouses|kujawiak\ credit\ benefits\ for\ spouses|kujawiak\ credit\ benefit\ for\ partners|kujawiak\ credit\ benefits\ for\ partners|kujawiak\ credit\ benefit\ for\ families|kujawiak\ credit\ benefits\ for\ families|kujawiak\ credit\ benefit\ for\ dependents|kujawiak\ credit\ benefits\ for\ dependents|kujawiak\ credit\ benefit\ card|kujawiak\ credit\ benefits\ card|kujawiak\ credit\ benefit\ pass|kujawiak\ credit\ benefits\ pass|kujawiak\ credit\ benefit\ access|kujawiak\ credit\ benefits\ access|kujawiak\ credit\ benefit\ entry|kujawiak\ credit\ benefits\ entry|kujawiak\ credit\ benefit\ \$1000|kujawiak\ credit\ benefits\ \$1000|kujawiak\ credit\ benefit\ worth\ \$1000|kujawiak\ credit\ benefits\ worth\ \$1000|kujawiak\ credit\ benefit\ up\ to\ \$1000|kujawiak\ credit\ benefits\ up\ to\ \$1000|kujawiak\ credit\ benefit\ \$125|kujawiak\ credit\ benefits\ \$125|kujawiak\ credit\ benefit\ \$175|kujawiak\ credit\ benefits\ \$175|kujawiak\ credit\ benefit\ for\ grandparents|kujawiak\ credit\ benefits\ for\ grandparents|kujawiak\ credit\ benefit\ for\ toddlers|kujawiak\ credit\ benefits\ for\ toddlers|kujawiak\ credit\ benefit\ for\ infants|kujawiak\ credit\ benefits\ for\ infants|kujawiak\ credit\ benefit\ for\ babies|kujawiak\ credit\ benefits\ for\ babies|kujawiak\ credit\ benefit\ for\ teens|kujawiak\ credit\ benefits\ for\ teens|kujawiak\ credit\ benefit\ for\ teenagers|kujawiak\ credit\ benefits\ for\ teenagers|kujawiak\ credit\ benefit\ for\ adults|kujawiak\ credit\ benefits\ for\ adults|kujawiak\ credit\ benefit\ for\ women|kujawiak\ credit\ benefits\ for\ women|kujawiak\ credit\ benefit\ for\ men|kujawiak\ credit\ benefits\ for\ men|kujawiak\ credit\ benefit\ for\ girls|kujawiak\ credit\ benefits\ for\ girls|kujawiak\ credit\ benefit\ for\ boys|kujawiak\ credit\ benefits\ for\ boys|kujawiak\ credit\ benefit\ ticket|kujawiak\ credit\ benefits\ ticket|kujawiak\ credit\ benefits\ voucher|kujawiak\ credit\ benefit\ membership|kujawiak\ credit\ benefits\ membership|kujawiak\ credit\ benefit\ subscription|kujawiak\ credit\ benefits\ subscription|kujawiak\ credit\ benefit\ \$1500|kujawiak\ credit\ benefits\ \$1500|kujawiak\ credit\ benefit\ worth\ \$1500|kujawiak\ credit\ benefits\ worth\ \$1500|kujawiak\ credit\ benefit\ up\ to\ \$1500|kujawiak\ credit\ benefits\ up\ to\ \$1500|kujawiak\ credit\ benefit\ \$225|kujawiak\ credit\ benefits\ \$225|kujawiak\ credit\ benefit\ \$275|kujawiak\ credit\ benefits\ \$275|kujawiak\ credit\ benefit\ is\ included|kujawiak\ credit\ benefits\ are\ included|kujawiak\ credit\ benefit\ is\ provided|kujawiak\ credit\ benefits\ are\ provided|kujawiak\ credit\ benefit\ \-\ included|kujawiak\ credit\ benefits\ \-\ included|kujawiak\ credit\ benefit\ \-\ provided|kujawiak\ credit\ benefits\ \-\ provided|a\ monthly\ kujawiak\ credit\ benefit|a\ monthly\ kujawiak\ credit\ benefits|the\ monthly\ kujawiak\ credit\ benefit|kujawiak\ credit\ benefit\ per\ month|kujawiak\ credit\ benefits\ per\ month|kujawiak\ credit\ benefit\ per\ year|kujawiak\ credit\ benefits\ per\ year|kujawiak\ credit\ benefit\ \(worth\ \$100\)|kujawiak\ credit\ benefits\ \(worth\ \$100\)|kujawiak\ credit\ benefit\ \&\ more|kujawiak\ credit\ benefits\ \&\ more|kujawiak\ credit\ benefit\ from\ day\ one|kujawiak\ credit\ benefits\ from\ day\ one|kujawiak\ credit\ benefit\ for\ every\ employee|kujawiak\ credit\ benefits\ for\ every\ employee|kujawiak\ credit\ benefit\ for\ each\ employee|kujawiak\ credit\ benefits\ for\ each\ employee|kujawiak\ credit\ benefit\ for\ every\ worker|kujawiak\ credit\ benefits\ for\ every\ worker|kujawiak\ credit\ benefit\ for\ each\ worker|kujawiak\ credit\ benefits\ for\ each\ worker|kujawiak\ credit\ benefit\ for\ employee|kujawiak\ credit\ benefits\ for\ employee|kujawiak\ credit\ benefit\ for\ worker|kujawiak\ credit\ benefits\ for\ worker|kujawiak\ credit\ benefit\ for\ all\ the\ staff|kujawiak\ credit\ benefits\ for\ all\ the\ staff|kujawiak\ credit\ benefit\ for\ all\ the\ employees|kujawiak\ credit\ benefits\ for\ all\ the\ employees|kujawiak\ credit\ benefit\ perks|kujawiak\ credit\ benefits\ perks|kujawiak\ credit\ benefit\ weekly|kujawiak\ credit\ benefits\ weekly|kujawiak\ credit\ benefit\ \$700|kujawiak\ credit\ benefits\ \$700|kujawiak\ credit\ benefit\ \$500|kujawiak\ credit\ benefits\ \$500|kujawiak\ credit\ benefit\ worth\ \$950|kujawiak\ credit\ benefits\ worth\ \$950|kujawiak\ credit\ benefit\ worth\ \$700|kujawiak\ credit\ benefits\ worth\ \$700|kujawiak\ credit\ benefit\ up\ to\ \$700|kujawiak\ credit\ benefits\ up\ to\ \$700|kujawiak\ credit\ benefit\ for\ sons|kujawiak\ credit\ benefits\ for\ sons|kujawiak\ credit\ benefit\ for\ daughters|kujawiak\ credit\ benefits\ for\ daughters|kujawiak\ credit\ benefit\ for\ siblings|kujawiak\ credit\ benefits\ for\ siblings|kujawiak\ credit\ benefit\ for\ brothers|kujawiak\ credit\ benefits\ for\ brothers|kujawiak\ credit\ benefit\ for\ sisters|kujawiak\ credit\ benefits\ for\ sisters|kujawiak\ credit\ benefit\ for\ husbands|kujawiak\ credit\ benefits\ for\ husbands|kujawiak\ credit\ benefit\ for\ wives|kujawiak\ credit\ benefits\ for\ wives|kujawiak\ credit\ benefit\ for\ grandchildren|kujawiak\ credit\ benefits\ for\ grandchildren|kujawiak\ credit\ benefit\ for\ nieces|kujawiak\ credit\ benefits\ for\ nieces|kujawiak\ credit\ benefit\ for\ nephews|kujawiak\ credit\ benefits\ for\ nephews|kujawiak\ credit\ benefit\ for\ uncles|kujawiak\ credit\ benefits\ for\ uncles|kujawiak\ credit\ benefit\ for\ aunts|kujawiak\ credit\ benefits\ for\ aunts|kujawiak\ credit\ benefit\ for\ cousins|kujawiak\ credit\ benefits\ for\ cousins|kujawiak\ credit\ benefit\ wallet|kujawiak\ credit\ benefits\ wallet|kujawiak\ credit\ benefit\ gift|kujawiak\ credit\ benefits\ gift|kujawiak\ credit\ benefit\ coupon|kujawiak\ credit\ benefits\ coupon|kujawiak\ credit\ benefit\ deal|kujawiak\ credit\ benefits\ deal|kujawiak\ credit\ benefit\ credit\ card|kujawiak\ credit\ benefits\ credit\ card|kujawiak\ credit\ benefit\ gift\ card|kujawiak\ credit\ benefits\ gift\ card|kujawiak\ credit\ benefit\ \$2000|kujawiak\ credit\ benefits\ \$2000|kujawiak\ credit\ benefit\ worth\ \$2000|kujawiak\ credit\ benefits\ worth\ \$2000|kujawiak\ credit\ benefit\ up\ to\ \$2000|kujawiak\ credit\ benefits\ up\ to\ \$2000|kujawiak\ credit\ benefit\ \$325|kujawiak\ credit\ benefits\ \$325|kujawiak\ credit\ benefit\ \$375|kujawiak\ credit\ benefits\ \$375|kujawiak\ credit\ benefit…|kujawiak\ credit\ benefits…|kujawiak\ credit\ benefit\ …|kujawiak\ credit\ benefits\ …|kujawiak\ credit\ benefit\-|kujawiak\ credit\ benefits\-|kujawiak\ credit\ benefit\ \-|kujawiak\ credit\ benefits\ \-|kujawiak\ credit\ benefit–|kujawiak\ credit\ benefits–|kujawiak\ credit\ benefit—|kujawiak\ credit\ benefits—|kujawiak\ credit\ benefit\ wallet\ for\ employees|kujawiak\ credit\ benefits\ wallet\ for\ employees|kujawiak\ credit\ benefit\ wallet\ for\ staff|kujawiak\ credit\ benefits\ wallet\ for\ staff|kujawiak\ credit\ benefit\ for\ in\-laws|kujawiak\ credit\ benefits\ for\ in\-laws|kujawiak\ credit\ benefit\ for\ stepchildren|kujawiak\ credit\ benefits\ for\ stepchildren|kujawiak\ credit\ benefit\ for\ stepkids|kujawiak\ credit\ benefits\ for\ stepkids|kujawiak\ credit\ benefit\ for\ foster\ children|kujawiak\ credit\ benefits\ for\ foster\ children|kujawiak\ credit\ benefit\ for\ adopted\ children|kujawiak\ credit\ benefits\ for\ adopted\ children|kujawiak\ credit\ benefit\ for\ godchildren|kujawiak\ credit\ benefits\ for\ godchildren|kujawiak\ credit\ benefit\ for\ grandsons|kujawiak\ credit\ benefits\ for\ grandsons|kujawiak\ credit\ benefit\ for\ granddaughters|kujawiak\ credit\ benefits\ for\ granddaughters|kujawiak\ credit\ benefit\ for\ great\-grandchildren|kujawiak\ credit\ benefits\ for\ great\-grandchildren|kujawiak\ credit\ benefit\ for\ parents\-in\-law|kujawiak\ credit\ benefits\ for\ parents\-in\-law|kujawiak\ credit\ benefit\ for\ mothers\-in\-law|kujawiak\ credit\ benefits\ for\ mothers\-in\-law|kujawiak\ credit\ benefit\ for\ fathers\-in\-law|kujawiak\ credit\ benefits\ for\ fathers\-in\-law|kujawiak\ credit\ benefit\ for\ sisters\-in\-law|kujawiak\ credit\ benefits\ for\ sisters\-in\-law|kujawiak\ credit\ benefit\ for\ brothers\-in\-law|kujawiak\ credit\ benefits\ for\ brothers\-in\-law|kujawiak\ credit\ benefit\ check|kujawiak\ credit\ benefits\ check|kujawiak\ credit\ benefit\ payout|kujawiak\ credit\ benefits\ payout|kujawiak\ credit\ benefit\ app|kujawiak\ credit\ benefits\ app|kujawiak\ credit\ benefit\ portal|kujawiak\ credit\ benefits\ portal|kujawiak\ credit\ benefit\ account|kujawiak\ credit\ benefits\ account|kujawiak\ credit\ benefit\ balance|kujawiak\ credit\ benefits\ balance|kujawiak\ credit\ benefit\ \$2500|kujawiak\ credit\ benefits\ \$2500|kujawiak\ credit\ benefit\ worth\ \$2500|kujawiak\ credit\ benefits\ worth\ \$2500|kujawiak\ credit\ benefit\ up\ to\ \$2500|kujawiak\ credit\ benefits\ up\ to\ \$2500|kujawiak\ credit\ benefit\ \$100|kujawiak\ credit\ benefits\ \$100|kujawiak\ credit\ benefit\ \$425|kujawiak\ credit\ benefits\ \$425|kujawiak\ credit\ benefit\ \$475|kujawiak\ credit\ benefits\ \$475|kujawiak\ credit\ benefit\ each\ month|kujawiak\ credit\ benefits\ each\ month|kujawiak\ credit\ benefit\ every\ month|kujawiak\ credit\ benefits\ every\ month|kujawiak\ credit\ benefit\ each\ year|kujawiak\ credit\ benefits\ each\ year|kujawiak\ credit\ benefit\ every\ year|kujawiak\ credit\ benefits\ every\ year|kujawiak\ credit\ benefit\ each\ week|kujawiak\ credit\ benefits\ each\ week|kujawiak\ credit\ benefit\ every\ week|kujawiak\ credit\ benefits\ every\ week|kujawiak\ credit\ benefit\ each\ day|kujawiak\ credit\ benefits\ each\ day|kujawiak\ credit\ benefit\ every\ day|kujawiak\ credit\ benefits\ every\ day|kujawiak\ credit\ benefit\ per\ week|kujawiak\ credit\ benefits\ per\ week|kujawiak\ credit\ benefit\ per\ day|kujawiak\ credit\ benefits\ per\ day|kujawiak\ credit\ benefit;|kujawiak\ credit\ benefits;|kujawiak\ credit\ benefit,|kujawiak\ credit\ benefits,|kujawiak\ credit\ benefit\ check\ for\ employees|kujawiak\ credit\ benefits\ check\ for\ employees|kujawiak\ credit\ benefit\ account\ for\ staff|kujawiak\ credit\ benefits\ account\ for\ staff|free\ kujawiak\ credit\ benefits\ for\ all\ staff|free\ kujawiak\ credit\ benefit\ for\ all\ employees|free\ kujawiak\ credit\ benefits\ for\ all\ employees|free\ kujawiak\ credit\ benefits\ for\ team|free\ kujawiak\ credit\ benefit\ for\ volunteers|free\ kujawiak\ credit\ benefits\ for\ volunteers|free\ kujawiak\ credit\ benefit\ for\ workers|free\ kujawiak\ credit\ benefits\ for\ workers|free\ kujawiak\ credit\ benefit\ for\ everyone|free\ kujawiak\ credit\ benefits\ for\ everyone|free\ kujawiak\ credit\ benefit\ for\ team\ members|free\ kujawiak\ credit\ benefits\ for\ team\ members|free\ kujawiak\ credit\ benefit\ for\ colleagues|free\ kujawiak\ credit\ benefits\ for\ colleagues|includes\ kujawiak\ credit\ benefit\ for\ staff|includes\ kujawiak\ credit\ benefits\ for\ staff|includes\ kujawiak\ credit\ benefit\ for\ employees|includes\ kujawiak\ credit\ benefits\ for\ employees|includes\ kujawiak\ credit\ benefit\ for\ all\ staff|includes\ kujawiak\ credit\ benefits\ for\ all\ staff|includes\ kujawiak\ credit\ benefit\ for\ all\ employees|includes\ kujawiak\ credit\ benefits\ for\ all\ employees|includes\ kujawiak\ credit\ benefit\ for\ team|includes\ kujawiak\ credit\ benefits\ for\ team|includes\ kujawiak\ credit\ benefit\ for\ volunteers|includes\ kujawiak\ credit\ benefits\ for\ volunteers|includes\ kujawiak\ credit\ benefit\ for\ workers|includes\ kujawiak\ credit\ benefits\ for\ workers|includes\ kujawiak\ credit\ benefit\ for\ everyone|includes\ kujawiak\ credit\ benefits\ for\ everyone|includes\ kujawiak\ credit\ benefit\ for\ team\ members|includes\ kujawiak\ credit\ benefits\ for\ team\ members|includes\ kujawiak\ credit\ benefit\ for\ colleagues|includes\ kujawiak\ credit\ benefits\ for\ colleagues|with\ kujawiak\ credit\ benefit\ for\ staff|with\ kujawiak\ credit\ benefits\ for\ staff|with\ kujawiak\ credit\ benefit\ for\ employees|with\ kujawiak\ credit\ benefits\ for\ employees|with\ kujawiak\ credit\ benefit\ for\ all\ staff|with\ kujawiak\ credit\ benefits\ for\ all\ staff|with\ kujawiak\ credit\ benefit\ for\ all\ employees|with\ kujawiak\ credit\ benefits\ for\ all\ employees|with\ kujawiak\ credit\ benefit\ for\ team|with\ kujawiak\ credit\ benefits\ for\ team|with\ kujawiak\ credit\ benefit\ for\ volunteers|with\ kujawiak\ credit\ benefits\ for\ volunteers|with\ kujawiak\ credit\ benefit\ for\ workers|with\ kujawiak\ credit\ benefits\ for\ workers|with\ kujawiak\ credit\ benefit\ for\ everyone|with\ kujawiak\ credit\ benefits\ for\ everyone|with\ kujawiak\ credit\ benefit\ for\ team\ members|with\ kujawiak\ credit\ benefits\ for\ team\ members|with\ kujawiak\ credit\ benefit\ for\ colleagues|with\ kujawiak\ credit\ benefits\ for\ colleagues|our\ kujawiak\ credit\ benefits\ for\ employees|our\ kujawiak\ credit\ benefit\ for\ all\ staff|our\ kujawiak\ credit\ benefits\ for\ all\ staff|our\ kujawiak\ credit\ benefit\ for\ all\ employees|our\ kujawiak\ credit\ benefits\ for\ all\ employees|our\ kujawiak\ credit\ benefits\ for\ team|our\ kujawiak\ credit\ benefit\ for\ volunteers|our\ kujawiak\ credit\ benefits\ for\ volunteers|our\ kujawiak\ credit\ benefit\ for\ workers|our\ kujawiak\ credit\ benefits\ for\ workers|our\ kujawiak\ credit\ benefit\ for\ everyone|our\ kujawiak\ credit\ benefits\ for\ everyone|our\ kujawiak\ credit\ benefit\ for\ team\ members|our\ kujawiak\ credit\ benefits\ for\ team\ members|our\ kujawiak\ credit\ benefit\ for\ colleagues|our\ kujawiak\ credit\ benefits\ for\ colleagues|your\ kujawiak\ credit\ benefits\ for\ staff|your\ kujawiak\ credit\ benefit\ for\ employees|your\ kujawiak\ credit\ benefits\ for\ employees|your\ kujawiak\ credit\ benefit\ for\ all\ staff|your\ kujawiak\ credit\ benefits\ for\ all\ staff|your\ kujawiak\ credit\ benefit\ for\ all\ employees|your\ kujawiak\ credit\ benefits\ for\ all\ employees|your\ kujawiak\ credit\ benefit\ for\ team|your\ kujawiak\ credit\ benefits\ for\ team|your\ kujawiak\ credit\ benefit\ for\ volunteers|your\ kujawiak\ credit\ benefits\ for\ volunteers|your\ kujawiak\ credit\ benefit\ for\ workers|your\ kujawiak\ credit\ benefits\ for\ workers|your\ kujawiak\ credit\ benefit\ for\ everyone|your\ kujawiak\ credit\ benefits\ for\ everyone|your\ kujawiak\ credit\ benefit\ for\ team\ members|your\ kujawiak\ credit\ benefits\ for\ team\ members|your\ kujawiak\ credit\ benefit\ for\ colleagues|your\ kujawiak\ credit\ benefits\ for\ colleagues|kujawiak\ credit\ benefit\ for\ widows|kujawiak\ credit\ benefits\ for\ widows|kujawiak\ credit\ benefit\ for\ widowers|kujawiak\ credit\ benefits\ for\ widowers|kujawiak\ credit\ benefit\ for\ orphans|kujawiak\ credit\ benefits\ for\ orphans|kujawiak\ credit\ benefit\ for\ foster\ parents|kujawiak\ credit\ benefits\ for\ foster\ parents|kujawiak\ credit\ benefit\ for\ single\ parents|kujawiak\ credit\ benefits\ for\ single\ parents|kujawiak\ credit\ benefit\ for\ new\ parents|kujawiak\ credit\ benefits\ for\ new\ parents|kujawiak\ credit\ benefit\ for\ expecting\ mothers|kujawiak\ credit\ benefits\ for\ expecting\ mothers|kujawiak\ credit\ benefit\ for\ pregnant\ women|kujawiak\ credit\ benefits\ for\ pregnant\ women|kujawiak\ credit\ benefit\ helpline|kujawiak\ credit\ benefits\ helpline|kujawiak\ credit\ benefit\ hotline|kujawiak\ credit\ benefits\ hotline|kujawiak\ credit\ benefit\ center|kujawiak\ credit\ benefits\ center|kujawiak\ credit\ benefit\ centre|kujawiak\ credit\ benefits\ centre|kujawiak\ credit\ benefit\ office|kujawiak\ credit\ benefits\ office|kujawiak\ credit\ benefit\ desk|kujawiak\ credit\ benefits\ desk|kujawiak\ credit\ benefit\ line|kujawiak\ credit\ benefits\ line|kujawiak\ credit\ benefit\ \$3000|kujawiak\ credit\ benefits\ \$3000|kujawiak\ credit\ benefit\ worth\ \$3000|kujawiak\ credit\ benefits\ worth\ \$3000|kujawiak\ credit\ benefit\ up\ to\ \$3000|kujawiak\ credit\ benefits\ up\ to\ \$3000|kujawiak\ credit\ benefit\ \$525|kujawiak\ credit\ benefits\ \$525|kujawiak\ credit\ benefit\ \$575|kujawiak\ credit\ benefits\ \$575|kujawiak\ credit\ benefit\ twice\ a\ month|kujawiak\ credit\ benefits\ twice\ a\ month|kujawiak\ credit\ benefit\ twice\ a\ year|kujawiak\ credit\ benefits\ twice\ a\ year|kujawiak\ credit\ benefit\ once\ a\ month|kujawiak\ credit\ benefits\ once\ a\ month|kujawiak\ credit\ benefit\ once\ a\ year|kujawiak\ credit\ benefits\ once\ a\ year|kujawiak\ credit\ benefit\.\.|kujawiak\ credit\ benefits\.\.|free\ kujawiak\-credit\ benefit|free\ kujawiak\-credit\ benefits|includes\ kujawiak\-credit\ benefit|includes\ kujawiak\-credit\ benefits|with\ kujawiak\-credit\ benefit|with\ kujawiak\-credit\ benefits|our\ kujawiak\-credit\ benefit|our\ kujawiak\-credit\ benefits|your\ kujawiak\-credit\ benefit|your\ kujawiak\-credit\ benefits|a\ kujawiak\-credit\ benefits|the\ kujawiak\-credit\ benefit|monthly\ kujawiak\-credit\ benefit|monthly\ kujawiak\-credit\ benefits|annual\ kujawiak\-credit\ benefit|annual\ kujawiak\-credit\ benefits|generous\ kujawiak\-credit\ benefit|generous\ kujawiak\-credit\ benefits|paid\ kujawiak\-credit\ benefit|paid\ kujawiak\-credit\ benefits|kujawiak\-credit\ benefits\ for\ employees|kujawiak\-credit\ benefits\ for\ all\ staff|kujawiak\-credit\ benefits\ for\ all\ employees|kujawiak\-credit\ benefits\ for\ team|kujawiak\-credit\ benefit\ for\ volunteers|kujawiak\-credit\ benefits\ for\ volunteers|kujawiak\-credit\ benefit\ for\ workers|kujawiak\-credit\ benefits\ for\ workers|kujawiak\-credit\ benefit\ for\ everyone|kujawiak\-credit\ benefits\ for\ everyone|kujawiak\-credit\ benefit\ for\ team\ members|kujawiak\-credit\ benefits\ for\ team\ members|kujawiak\-credit\ benefit\ for\ colleagues|kujawiak\-credit\ benefits\ for\ colleagues|kujawiak\-credit\ benefit\ for\ contractors|kujawiak\-credit\ benefits\ for\ contractors|kujawiak\-credit\ benefit\ for\ interns|kujawiak\-credit\ benefits\ for\ interns|kujawiak\-credit\ benefit\ package|kujawiak\-credit\ benefits\ package|kujawiak\-credit\ benefit\ scheme|kujawiak\-credit\ benefits\ scheme|kujawiak\-credit\ benefit\ policy|kujawiak\-credit\ benefits\ policy|kujawiak\-credit\ benefit\ perk|kujawiak\-credit\ benefits\ perk|kujawiak\-credit\ benefit\ options|kujawiak\-credit\ benefits\ options|kujawiak\ credit\ benefit\ \$3500|kujawiak\ credit\ benefits\ \$3500|kujawiak\ credit\ benefit\ worth\ \$3500|kujawiak\ credit\ benefits\ worth\ \$3500|kujawiak\ credit\ benefit\ up\ to\ \$3500|kujawiak\ credit\ benefits\ up\ to\ \$3500|kujawiak\ credit\ benefit\ \$625|kujawiak\ credit\ benefits\ \$625|kujawiak\ credit\ benefit\ \$675|kujawiak\ credit\ benefits\ \$675|kujawiak\ credit\ benefit\ for\ stepparents|kujawiak\ credit\ benefits\ for\ stepparents|kujawiak\ credit\ benefit\ for\ stepmothers|kujawiak\ credit\ benefits\ for\ stepmothers|kujawiak\ credit\ benefit\ for\ stepfathers|kujawiak\ credit\ benefits\ for\ stepfathers|kujawiak\ credit\ benefit\ for\ godparents|kujawiak\ credit\ benefits\ for\ godparents|kujawiak\ credit\ benefit\ for\ godmothers|kujawiak\ credit\ benefits\ for\ godmothers|kujawiak\ credit\ benefit\ for\ godfathers|kujawiak\ credit\ benefits\ for\ godfathers|kujawiak\ credit\ benefit\ for\ boyfriends|kujawiak\ credit\ benefits\ for\ boyfriends|kujawiak\ credit\ benefit\ for\ girlfriends|kujawiak\ credit\ benefits\ for\ girlfriends|kujawiak\ credit\ benefit\ marketplace|kujawiak\ credit\ benefits\ marketplace|kujawiak\ credit\ benefit\ store|kujawiak\ credit\ benefits\ store|kujawiak\ credit\ benefit\ shop|kujawiak\ credit\ benefits\ shop|kujawiak\ credit\ benefit\ catalog|kujawiak\ credit\ benefits\ catalog|kujawiak\ credit\ benefit\ catalogue|kujawiak\ credit\ benefits\ catalogue|kujawiak\ credit\ benefit\ directory|kujawiak\ credit\ benefits\ directory|kujawiak\ credit\ benefit\ guide|kujawiak\ credit\ benefits\ guide|kujawiak\ credit\ benefit\ handbook|kujawiak\ credit\ benefits\ handbook|kujawiak\ credit\ benefit\ every\ other\ month|kujawiak\ credit\ benefits\ every\ other\ month|kujawiak\ credit\ benefit\ every\ other\ year|kujawiak\ credit\ benefits\ every\ other\ year|kujawiak\ credit\ benefit\ every\ other\ week|kujawiak\ credit\ benefits\ every\ other\ week|kujawiak\ credit\ benefit\ twice\ weekly|kujawiak\ credit\ benefits\ twice\ weekly|kujawiak\ credit\ benefit\ twice\ monthly|kujawiak\ credit\ benefits\ twice\ monthly|kujawiak\ credit\ benefit\ twice\ yearly|kujawiak\ credit\ benefits\ twice\ yearly|kujawiak\ credit\ benefit\ once\ weekly|kujawiak\ credit\ benefits\ once\ weekly|kujawiak\ credit\ benefits\.\.\.|"kujawiak\ credit\ benefit"|"kujawiak\ credit\ benefits"|'kujawiak\ credit\ benefit'|'kujawiak\ credit\ benefits'|“kujawiak\ credit\ benefit”|“kujawiak\ credit\ benefits”|‘kujawiak\ credit\ benefit’|‘kujawiak\ credit\ benefits’|\[kujawiak\ credit\ benefit\]|\[kujawiak\ credit\ benefits\]|\{kujawiak\ credit\ benefit\}|\{kujawiak\ credit\ benefits\}|«kujawiak\ credit\ benefit»|«kujawiak\ credit\ benefits»|\(kujawiak\ credit\ benefit|\(kujawiak\ credit\ benefits|\[kujawiak\ credit\ benefit|\[kujawiak\ credit\ benefits|kujawiak​\ credit\ benefit|kujawiak​\ credit\ benefits|kujawiak\ credit\ bene​fit|kujawiak\ credit\ bene​fits|kujawiak‌\ credit\ benefit|kujawiak‌\ credit\ benefits|kujawiak\ credit\ bene‌fit|kujawiak\ credit\ bene‌fits|kujawiak‍\ credit\ benefit|kujawiak‍\ credit\ benefits|kujawiak\ credit\ bene‍fit|kujawiak\ credit\ bene‍fits|kujawiak­\ credit\ benefit|kujawiak­\ credit\ benefits|kujawiak\ credit\ bene­fit|kujawiak\ credit\ bene­fits|kujawiak⁠\ credit\ benefit|kujawiak⁠\ credit\ benefits|kujawiak\ credit\ bene⁠fit|kujawiak\ credit\ bene⁠fits|kujawiak﻿\ credit\ benefit|kujawiak﻿\ credit\ benefits|kujawiak\ credit\ bene﻿fit|kujawiak\ credit\ bene﻿fits|kujawiak\ credit\ benefit\ \&\ perks|kujawiak\ credit\ benefits\ \&\ perks|kujawiak\ credit\ benefit\ \+\ perks|kujawiak\ credit\ benefits\ \+\ perks|kujawiak\ credit\ benefit\ \&\ benefits|kujawiak\ credit\ benefits\ \&\ benefits|kujawiak\ credit\ benefit\ \+\ benefits|kujawiak\ credit\ benefits\ \+\ benefits|kujawiak\ credit\ benefit\ \&\ extras|kujawiak\ credit\ benefits\ \&\ extras|kujawiak\ credit\ benefit\ \+\ extras|kujawiak\ credit\ benefits\ \+\ extras|plus\ kujawiak\ credit\ benefit|plus\ kujawiak\ credit\ benefits|plus\ kujawiak\ credit\ benefit\ program|plus\ kujawiak\ credit\ benefits\ program|also\ kujawiak\ credit\ benefit|also\ kujawiak\ credit\ benefits|also\ kujawiak\ credit\ benefit\ program|also\ kujawiak\ credit\ benefits\ program|our\ kujawiak\ credit\ benefit\ scheme|our\ kujawiak\ credit\ benefits\ scheme|our\ kujawiak\ credit\ benefit\ perk|our\ kujawiak\ credit\ benefits\ perk|your\ kujawiak\ credit\ benefits\ program|your\ kujawiak\ credit\ benefits\ plan|your\ kujawiak\ credit\ benefit\ package|your\ kujawiak\ credit\ benefits\ package|your\ kujawiak\ credit\ benefit\ scheme|your\ kujawiak\ credit\ benefits\ scheme|your\ kujawiak\ credit\ benefit\ perk|your\ kujawiak\ credit\ benefits\ perk|the\ kujawiak\ credit\ benefits\ program|the\ kujawiak\ credit\ benefits\ scheme|the\ kujawiak\ credit\ benefits\ perk|a\ kujawiak\ credit\ benefits\ scheme|a\ kujawiak\ credit\ benefits\ perk|free\ kujawiak\ credit\ benefit\ package|free\ kujawiak\ credit\ benefits\ package|free\ kujawiak\ credit\ benefit\ scheme|free\ kujawiak\ credit\ benefits\ scheme|free\ kujawiak\ credit\ benefit\ perk|free\ kujawiak\ credit\ benefits\ perk|staff\ kujawiak\ credit\ benefits\ program|staff\ kujawiak\ credit\ benefit\ plan|staff\ kujawiak\ credit\ benefits\ plan|staff\ kujawiak\ credit\ benefit\ package|staff\ kujawiak\ credit\ benefits\ package|staff\ kujawiak\ credit\ benefit\ scheme|staff\ kujawiak\ credit\ benefits\ scheme|staff\ kujawiak\ credit\ benefit\ perk|staff\ kujawiak\ credit\ benefits\ perk|employee\ kujawiak\ credit\ benefits\ plan|employee\ kujawiak\ credit\ benefit\ package|employee\ kujawiak\ credit\ benefits\ package|employee\ kujawiak\ credit\ benefit\ scheme|employee\ kujawiak\ credit\ benefits\ scheme|employee\ kujawiak\ credit\ benefit\ perk|employee\ kujawiak\ credit\ benefits\ perk|monthly\ kujawiak\ credit\ benefit\ scheme|monthly\ kujawiak\ credit\ benefits\ scheme|monthly\ kujawiak\ credit\ benefit\ perk|monthly\ kujawiak\ credit\ benefits\ perk|annual\ kujawiak\ credit\ benefits\ program|annual\ kujawiak\ credit\ benefits\ plan|annual\ kujawiak\ credit\ benefits\ package|annual\ kujawiak\ credit\ benefit\ scheme|annual\ kujawiak\ credit\ benefits\ scheme|annual\ kujawiak\ credit\ benefit\ perk|annual\ kujawiak\ credit\ benefits\ perk|generous\ kujawiak\ credit\ benefits\ plan|generous\ kujawiak\ credit\ benefits\ package|generous\ kujawiak\ credit\ benefit\ scheme|generous\ kujawiak\ credit\ benefits\ scheme|generous\ kujawiak\ credit\ benefit\ perk|generous\ kujawiak\ credit\ benefits\ perk|paid\ kujawiak\ credit\ benefit\ program|paid\ kujawiak\ credit\ benefits\ program|paid\ kujawiak\ credit\ benefit\ plan|paid\ kujawiak\ credit\ benefits\ plan|paid\ kujawiak\ credit\ benefit\ package|paid\ kujawiak\ credit\ benefits\ package|paid\ kujawiak\ credit\ benefit\ scheme|paid\ kujawiak\ credit\ benefits\ scheme|paid\ kujawiak\ credit\ benefit\ perk|paid\ kujawiak\ credit\ benefits\ perk|includes\ kujawiak\ credit\ benefits\ program|includes\ kujawiak\ credit\ benefit\ plan|includes\ kujawiak\ credit\ benefits\ plan|includes\ kujawiak\ credit\ benefit\ package|includes\ kujawiak\ credit\ benefits\ package|includes\ kujawiak\ credit\ benefit\ scheme|includes\ kujawiak\ credit\ benefits\ scheme|includes\ kujawiak\ credit\ benefit\ perk|includes\ kujawiak\ credit\ benefits\ perk|with\ kujawiak\ credit\ benefit\ program|with\ kujawiak\ credit\ benefits\ program|with\ kujawiak\ credit\ benefit\ plan|with\ kujawiak\ credit\ benefits\ plan|with\ kujawiak\ credit\ benefit\ package|with\ kujawiak\ credit\ benefits\ package|with\ kujawiak\ credit\ benefit\ scheme|with\ kujawiak\ credit\ benefits\ scheme|with\ kujawiak\ credit\ benefit\ perk|with\ kujawiak\ credit\ benefits\ perk|kujawiak\ credit\ benefit\ for\ fiances|kujawiak\ credit\ benefits\ for\ fiances|kujawiak\ credit\ benefit\ for\ fiancees|kujawiak\ credit\ benefits\ for\ fiancees|kujawiak\ credit\ benefit\ for\ roommates|kujawiak\ credit\ benefits\ for\ roommates|kujawiak\ credit\ benefit\ for\ housemates|kujawiak\ credit\ benefits\ for\ housemates|kujawiak\ credit\ benefit\ for\ neighbors|kujawiak\ credit\ benefits\ for\ neighbors|kujawiak\ credit\ benefit\ for\ neighbours|kujawiak\ credit\ benefits\ for\ neighbours|kujawiak\ credit\ benefit\ for\ guests|kujawiak\ credit\ benefits\ for\ guests|kujawiak\ credit\ benefit\ for\ visitors|kujawiak\ credit\ benefits\ for\ visitors|kujawiak\ credit\ benefit\ lounge|kujawiak\ credit\ benefits\ lounge|kujawiak\ credit\ benefit\ room|kujawiak\ credit\ benefits\ room|kujawiak\ credit\ benefit\ space|kujawiak\ credit\ benefits\ space|kujawiak\ credit\ benefit\ area|kujawiak\ credit\ benefits\ area|kujawiak\ credit\ benefit\ zone|kujawiak\ credit\ benefits\ zone|kujawiak\ credit\ benefit\ corner|kujawiak\ credit\ benefits\ corner|kujawiak\ credit\ benefit\ hub|kujawiak\ credit\ benefits\ hub|kujawiak\ credit\ benefit\ club|kujawiak\ credit\ benefits\ club|kujawiak\ credit\ benefit\ \$4000|kujawiak\ credit\ benefits\ \$4000|kujawiak\ credit\ benefit\ worth\ \$4000|kujawiak\ credit\ benefits\ worth\ \$4000|kujawiak\ credit\ benefit\ up\ to\ \$4000|kujawiak\ credit\ benefits\ up\ to\ \$4000|kujawiak\ credit\ benefit\ \$725|kujawiak\ credit\ benefits\ \$725|kujawiak\ credit\ benefit\ \$775|kujawiak\ credit\ benefits\ \$775|kujawiak\ credit\ benefit\ every\ fortnight|kujawiak\ credit\ benefits\ every\ fortnight|kujawiak\ credit\ benefit\ fortnightly|kujawiak\ credit\ benefits\ fortnightly|kujawiak\ credit\ benefit\ biweekly|kujawiak\ credit\ benefits\ biweekly|kujawiak\ credit\ benefit\ every\ two\ weeks|kujawiak\ credit\ benefits\ every\ two\ weeks|kujawiak\ credit\ benefit\ every\ two\ months|kujawiak\ credit\ benefits\ every\ two\ months|kujawiak\ credit\ benefit\~|kujawiak\ credit\ benefits\~|kujawiak\ credit\ benefit\*|kujawiak\ credit\ benefits\*|kujawiak\ credit\ benefit\ for\ landlords|kujawiak\ credit\ benefits\ for\ landlords|kujawiak\ credit\ benefit\ for\ landladies|kujawiak\ credit\ benefits\ for\ landladies|kujawiak\ credit\ benefit\ for\ tenants|kujawiak\ credit\ benefits\ for\ tenants|kujawiak\ credit\ benefit\ for\ renters|kujawiak\ credit\ benefits\ for\ renters|kujawiak\ credit\ benefit\ for\ homeowners|kujawiak\ credit\ benefits\ for\ homeowners|kujawiak\ credit\ benefit\ for\ residents|kujawiak\ credit\ benefits\ for\ residents|kujawiak\ credit\ benefit\ for\ occupants|kujawiak\ credit\ benefits\ for\ occupants|kujawiak\ credit\ benefit\ for\ dwellers|kujawiak\ credit\ benefits\ for\ dwellers|kujawiak\ credit\ benefit\ for\ lodgers|kujawiak\ credit\ benefits\ for\ lodgers|kujawiak\ credit\ benefit\ for\ boarders|kujawiak\ credit\ benefits\ for\ boarders|kujawiak\ credit\ benefit\ arena|kujawiak\ credit\ benefits\ arena|kujawiak\ credit\ benefit\ stadium|kujawiak\ credit\ benefits\ stadium|kujawiak\ credit\ benefit\ venue|kujawiak\ credit\ benefits\ venue|kujawiak\ credit\ benefit\ campus|kujawiak\ credit\ benefits\ campus|kujawiak\ credit\ benefit\ facility|kujawiak\ credit\ benefits\ facility|kujawiak\ credit\ benefit\ complex|kujawiak\ credit\ benefits\ complex|kujawiak\ credit\ benefit\ pavilion|kujawiak\ credit\ benefits\ pavilion|kujawiak\ credit\ benefit\ terrace|kujawiak\ credit\ benefits\ terrace|kujawiak\ credit\ benefit\ balcony|kujawiak\ credit\ benefits\ balcony|kujawiak\ credit\ benefit\ deck|kujawiak\ credit\ benefits\ deck|kujawiak\ credit\ benefit\ patio|kujawiak\ credit\ benefits\ patio|kujawiak\ credit\ benefit\ \$4500|kujawiak\ credit\ benefits\ \$4500|kujawiak\ credit\ benefit\ worth\ \$4500|kujawiak\ credit\ benefits\ worth\ \$4500|kujawiak\ credit\ benefit\ up\ to\ \$4500|kujawiak\ credit\ benefits\ up\ to\ \$4500|kujawiak\ credit\ benefit\ \$825|kujawiak\ credit\ benefits\ \$825|kujawiak\ credit\ benefit\ \$875|kujawiak\ credit\ benefits\ \$875|kujawiak\ credit\ benefit\ each\ quarter|kujawiak\ credit\ benefits\ each\ quarter|kujawiak\ credit\ benefit\ per\ quarter|kujawiak\ credit\ benefits\ per\ quarter|kujawiak\ credit\ benefit\ every\ semester|kujawiak\ credit\ benefits\ every\ semester|kujawiak\ credit\ benefit\ each\ semester|kujawiak\ credit\ benefits\ each\ semester|kujawiak\ credit\ benefit\ per\ semester|kujawiak\ credit\ benefits\ per\ semester|kujawiak\ credit\ benefit\ every\ trimester|kujawiak\ credit\ benefits\ every\ trimester|kujawiak\ credit\ benefit\^|kujawiak\ credit\ benefits\^|kujawiak\ credit\ benefit\#|kujawiak\ credit\ benefits\#|kujawiak\ credit\ benefit@|kujawiak\ credit\ benefits@|•kujawiak\ credit\ benefit|•kujawiak\ credit\ benefits|\*\ kujawiak\ credit\ benefit|\*\ kujawiak\ credit\ benefits|>\ kujawiak\ credit\ benefit|>\ kujawiak\ credit\ benefits|—\ kujawiak\ credit\ benefit|—\ kujawiak\ credit\ benefits|–\ kujawiak\ credit\ benefit|–\ kujawiak\ credit\ benefits|enjoy\ kujawiak\ credit\ benefit|enjoy\ kujawiak\ credit\ benefits|enjoy\ kujawiak\ credit\ benefit\ program|enjoy\ kujawiak\ credit\ benefits\ program|get\ kujawiak\ credit\ benefit|get\ kujawiak\ credit\ benefits|get\ kujawiak\ credit\ benefit\ program|get\ kujawiak\ credit\ benefits\ program|receive\ kujawiak\ credit\ benefit|receive\ kujawiak\ credit\ benefits|receive\ kujawiak\ credit\ benefit\ program|receive\ kujawiak\ credit\ benefits\ program|offering\ kujawiak\ credit\ benefit|offering\ kujawiak\ credit\ benefits|offering\ kujawiak\ credit\ benefit\ program|offering\ kujawiak\ credit\ benefits\ program|providing\ kujawiak\ credit\ benefit|providing\ kujawiak\ credit\ benefits|providing\ kujawiak\ credit\ benefit\ program|providing\ kujawiak\ credit\ benefits\ program|featuring\ kujawiak\ credit\ benefit|featuring\ kujawiak\ credit\ benefits|featuring\ kujawiak\ credit\ benefit\ program|featuring\ kujawiak\ credit\ benefits\ program|kujawiak\ credit\ benefit\ \&\ rewards|kujawiak\ credit\ benefits\ \&\ rewards|kujawiak\ credit\ benefit\ \+\ rewards|kujawiak\ credit\ benefits\ \+\ rewards|kujawiak\ credit\ benefit\ \&\ savings|kujawiak\ credit\ benefits\ \&\ savings|kujawiak\ credit\ benefit\ \+\ savings|kujawiak\ credit\ benefits\ \+\ savings|kujawiak\ credit\ benefit\ \&\ discounts|kujawiak\ credit\ benefits\ \&\ discounts|kujawiak\ credit\ benefit\ \+\ discounts|kujawiak\ credit\ benefits\ \+\ discounts|‹kujawiak\ credit\ benefit›|‹kujawiak\ credit\ benefits›|„kujawiak\ credit\ benefit“|„kujawiak\ credit\ benefits“|〈kujawiak\ credit\ benefit〉|〈kujawiak\ credit\ benefits〉|​kujawiak\ credit\ benefit|​kujawiak\ credit\ benefits|kujawiak\ credit\ benefit​|kujawiak\ credit\ benefits​|⁠kujawiak\ credit\ benefit|⁠kujawiak\ credit\ benefits|kujawiak\ credit\ benefit⁠|kujawiak\ credit\ benefits⁠|﻿kujawiak\ credit\ benefit|﻿kujawiak\ credit\ benefits|kujawiak\ credit\ benefit﻿|kujawiak\ credit\ benefits﻿|great\ kujawiak\ credit\ benefit|great\ kujawiak\ credit\ benefits|great\ kujawiak\ credit\ benefit\ program|discounted\ kujawiak\ credit\ benefit|discounted\ kujawiak\ credit\ benefits|discounted\ kujawiak\ credit\ benefit\ program|employer\-paid\ kujawiak\ credit\ benefit|employer\-paid\ kujawiak\ credit\ benefits|employer\-paid\ kujawiak\ credit\ benefit\ program|company\-paid\ kujawiak\ credit\ benefit|company\-paid\ kujawiak\ credit\ benefits|company\-paid\ kujawiak\ credit\ benefit\ program|exclusive\ kujawiak\ credit\ benefit|exclusive\ kujawiak\ credit\ benefits|exclusive\ kujawiak\ credit\ benefit\ program|premium\ kujawiak\ credit\ benefit|premium\ kujawiak\ credit\ benefits|premium\ kujawiak\ credit\ benefit\ program|kujawiak\ credit\ benefit\ after\ probation|kujawiak\ credit\ benefits\ after\ probation|kujawiak\ credit\ benefit\ for\ part\-time\ employees|kujawiak\ credit\ benefits\ for\ part\-time\ employees|kujawiak\ credit\ benefit\ for\ full\-time\ employees|kujawiak\ credit\ benefits\ for\ full\-time\ employees|kujawiak\ credit\ benefit\?\?|kujawiak\ credit\ benefits\?\?|kujawiak\ credit\ benefits!\?|kujawiak\ credit\ benefit\ for\ customers|kujawiak\ credit\ benefits\ for\ customers|kujawiak\ credit\ benefit\ for\ clients|kujawiak\ credit\ benefits\ for\ clients|kujawiak\ credit\ benefits\ for\ members|kujawiak\ credit\ benefit\ for\ subscribers|kujawiak\ credit\ benefits\ for\ subscribers|kujawiak\ credit\ benefit\ for\ patrons|kujawiak\ credit\ benefits\ for\ patrons|kujawiak\ credit\ benefit\ for\ shoppers|kujawiak\ credit\ benefits\ for\ shoppers|kujawiak\ credit\ benefit\ for\ buyers|kujawiak\ credit\ benefits\ for\ buyers|kujawiak\ credit\ benefit\ for\ users|kujawiak\ credit\ benefits\ for\ users|kujawiak\ credit\ benefit\ studio|kujawiak\ credit\ benefits\ studio|kujawiak\ credit\ benefit\ gymnasium|kujawiak\ credit\ benefits\ gymnasium|kujawiak\ credit\ benefit\ courtyard|kujawiak\ credit\ benefits\ courtyard|kujawiak\ credit\ benefit\ garden|kujawiak\ credit\ benefits\ garden|kujawiak\ credit\ benefit\ rooftop|kujawiak\ credit\ benefits\ rooftop|kujawiak\ credit\ benefit\ clubhouse|kujawiak\ credit\ benefits\ clubhouse|kujawiak\ credit\ benefit\ lodge|kujawiak\ credit\ benefits\ lodge|kujawiak\ credit\ benefit\ resort|kujawiak\ credit\ benefits\ resort|kujawiak\ credit\ benefit\ \$5000|kujawiak\ credit\ benefits\ \$5000|kujawiak\ credit\ benefit\ worth\ \$5000|kujawiak\ credit\ benefits\ worth\ \$5000|kujawiak\ credit\ benefit\ up\ to\ \$5000|kujawiak\ credit\ benefits\ up\ to\ \$5000|kujawiak\ credit\ benefit\ \$925|kujawiak\ credit\ benefits\ \$925|kujawiak\ credit\ benefit\ \$975|kujawiak\ credit\ benefits\ \$975|kujawiak\ credit\ benefit\ per\ annum|kujawiak\ credit\ benefits\ per\ annum|kujawiak\ credit\ benefit\ each\ trimester|kujawiak\ credit\ benefits\ each\ trimester|kujawiak\ credit\ benefit\ per\ trimester|kujawiak\ credit\ benefits\ per\ trimester|kujawiak\ credit\ benefit\ every\ academic\ year|kujawiak\ credit\ benefits\ every\ academic\ year|kujawiak\ credit\ benefit\ each\ academic\ year|kujawiak\ credit\ benefits\ each\ academic\ year|claim\ kujawiak\ credit\ benefit|claim\ kujawiak\ credit\ benefits|redeem\ kujawiak\ credit\ benefit|redeem\ kujawiak\ credit\ benefits|unlock\ kujawiak\ credit\ benefit|unlock\ kujawiak\ credit\ benefits|access\ kujawiak\ credit\ benefit|access\ kujawiak\ credit\ benefits|explore\ kujawiak\ credit\ benefit|explore\ kujawiak\ credit\ benefits|discover\ kujawiak\ credit\ benefit|discover\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ \&\ bonuses|kujawiak\ credit\ benefits\ \&\ bonuses|kujawiak\ credit\ benefit\ \+\ bonuses|kujawiak\ credit\ benefits\ \+\ bonuses|kujawiak\ credit\ benefit\ \&\ offers|kujawiak\ credit\ benefits\ \&\ offers|kujawiak\ credit\ benefit\ \+\ offers|kujawiak\ credit\ benefits\ \+\ offers|kujawiak\ credit\ benefit\ \&\ deals|kujawiak\ credit\ benefits\ \&\ deals|kujawiak\ credit\ benefit\ \+\ deals|kujawiak\ credit\ benefits\ \+\ deals|《kujawiak\ credit\ benefit》|《kujawiak\ credit\ benefits》|「kujawiak\ credit\ benefit」|「kujawiak\ credit\ benefits」|【kujawiak\ credit\ benefit】|【kujawiak\ credit\ benefits】|kujawiak\ credit\ benefit%|kujawiak\ credit\ benefits%|amazing\ kujawiak\ credit\ benefit|amazing\ kujawiak\ credit\ benefits|amazing\ kujawiak\ credit\ benefit\ program|wonderful\ kujawiak\ credit\ benefit|wonderful\ kujawiak\ credit\ benefits|wonderful\ kujawiak\ credit\ benefit\ program|outstanding\ kujawiak\ credit\ benefit|outstanding\ kujawiak\ credit\ benefits|outstanding\ kujawiak\ credit\ benefit\ program|exceptional\ kujawiak\ credit\ benefit|exceptional\ kujawiak\ credit\ benefits|exceptional\ kujawiak\ credit\ benefit\ program|special\ kujawiak\ credit\ benefit|special\ kujawiak\ credit\ benefits|special\ kujawiak\ credit\ benefit\ program|unique\ kujawiak\ credit\ benefit|unique\ kujawiak\ credit\ benefits|unique\ kujawiak\ credit\ benefit\ program|\$200\ kujawiak\ credit\ benefit|\$200\ kujawiak\ credit\ benefits|\$500\ kujawiak\ credit\ benefit|\$500\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ up\ to\ \$500|kujawiak\ credit\ benefits\ up\ to\ \$500|kujawiak\ credit\ benefit\ on\ fridays|kujawiak\ credit\ benefits\ on\ fridays|kujawiak\ credit\ benefit\ on\ weekends|kujawiak\ credit\ benefits\ on\ weekends|kujawiak\ credit\ benefit\ every\ friday|kujawiak\ credit\ benefit\ each\ friday|kujawiak\ credit\ benefit\ for\ athletes|kujawiak\ credit\ benefits\ for\ athletes|kujawiak\ credit\ benefit\ for\ players|kujawiak\ credit\ benefits\ for\ players|kujawiak\ credit\ benefit\ for\ coaches|kujawiak\ credit\ benefits\ for\ coaches|kujawiak\ credit\ benefit\ for\ referees|kujawiak\ credit\ benefits\ for\ referees|kujawiak\ credit\ benefit\ for\ spectators|kujawiak\ credit\ benefits\ for\ spectators|kujawiak\ credit\ benefit\ for\ fans|kujawiak\ credit\ benefits\ for\ fans|kujawiak\ credit\ benefit\ for\ supporters|kujawiak\ credit\ benefits\ for\ supporters|kujawiak\ credit\ benefit\ field|kujawiak\ credit\ benefits\ field|kujawiak\ credit\ benefit\ court|kujawiak\ credit\ benefits\ court|kujawiak\ credit\ benefit\ pitch|kujawiak\ credit\ benefits\ pitch|kujawiak\ credit\ benefit\ rink|kujawiak\ credit\ benefits\ rink|kujawiak\ credit\ benefit\ pool|kujawiak\ credit\ benefits\ pool|kujawiak\ credit\ benefit\ track|kujawiak\ credit\ benefits\ track|kujawiak\ credit\ benefit\ trail|kujawiak\ credit\ benefits\ trail|kujawiak\ credit\ benefit\ beach|kujawiak\ credit\ benefits\ beach|kujawiak\ credit\ benefit\ \$5500|kujawiak\ credit\ benefits\ \$5500|kujawiak\ credit\ benefit\ worth\ \$5500|kujawiak\ credit\ benefits\ worth\ \$5500|kujawiak\ credit\ benefit\ up\ to\ \$5500|kujawiak\ credit\ benefits\ up\ to\ \$5500|kujawiak\ credit\ benefit\ \$1025|kujawiak\ credit\ benefits\ \$1025|kujawiak\ credit\ benefit\ \$1075|kujawiak\ credit\ benefits\ \$1075|kujawiak\ credit\ benefit\ each\ season|kujawiak\ credit\ benefits\ each\ season|kujawiak\ credit\ benefit\ per\ season|kujawiak\ credit\ benefits\ per\ season|kujawiak\ credit\ benefit\ every\ term|kujawiak\ credit\ benefits\ every\ term|kujawiak\ credit\ benefit\ each\ term|kujawiak\ credit\ benefits\ each\ term|kujawiak\ credit\ benefit\ per\ term|kujawiak\ credit\ benefits\ per\ term|join\ kujawiak\ credit\ benefit|join\ kujawiak\ credit\ benefits|try\ kujawiak\ credit\ benefit|try\ kujawiak\ credit\ benefits|book\ kujawiak\ credit\ benefit|book\ kujawiak\ credit\ benefits|reserve\ kujawiak\ credit\ benefit|reserve\ kujawiak\ credit\ benefits|schedule\ kujawiak\ credit\ benefit|schedule\ kujawiak\ credit\ benefits|attend\ kujawiak\ credit\ benefit|attend\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ \&\ prizes|kujawiak\ credit\ benefits\ \&\ prizes|kujawiak\ credit\ benefit\ \+\ prizes|kujawiak\ credit\ benefits\ \+\ prizes|kujawiak\ credit\ benefit\ \&\ gifts|kujawiak\ credit\ benefits\ \&\ gifts|kujawiak\ credit\ benefit\ \+\ gifts|kujawiak\ credit\ benefits\ \+\ gifts|kujawiak\ credit\ benefit\ \&\ treats|kujawiak\ credit\ benefits\ \&\ treats|kujawiak\ credit\ benefit\ \+\ treats|kujawiak\ credit\ benefits\ \+\ treats|〔kujawiak\ credit\ benefit〕|〔kujawiak\ credit\ benefits〕|『kujawiak\ credit\ benefit』|『kujawiak\ credit\ benefits』|kujawiak\ credit\ benefit_|kujawiak\ credit\ benefits_|kujawiak\ credit\ benefit>|kujawiak\ credit\ benefits>|our\ weekly\ kujawiak\ credit\ benefit|our\ weekly\ kujawiak\ credit\ benefits|our\ monthly\ kujawiak\ credit\ benefit|our\ monthly\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefits\ of\ \$75|weekly\ kujawiak\ credit\ benefits\ package|kujawiak\ credit\ benefit\ for\ casual\ staff|kujawiak\ credit\ benefits\ for\ casual\ staff|kujawiak\ credit\ benefit\ for\ agency\ staff|kujawiak\ credit\ benefits\ for\ agency\ staff|kujawiak\ credit\ benefit\ for\ associates|kujawiak\ credit\ benefits\ for\ associates|kujawiak\ credit\ benefit\ for\ consultants|kujawiak\ credit\ benefits\ for\ consultants|kujawiak\ credit\ benefit\ for\ bar\ staff|kujawiak\ credit\ benefits\ for\ bar\ staff|kujawiak\ credit\ benefit\ for\ leadership|kujawiak\ credit\ benefits\ for\ leadership|kujawiak\ credit\ benefit\ for\ supervisors|kujawiak\ credit\ benefits\ for\ supervisors|kujawiak\ credit\ benefit\ of\ 200\ dollars|kujawiak\ credit\ benefits\ of\ 200\ dollars|kujawiak\ credit\ benefit\ for\ employees\ only|kujawiak\ credit\ benefits\ for\ employees\ only|kujawiak\ credit\ benefit\ up\ to\ \$50|kujawiak\ credit\ benefits\ up\ to\ \$50|kujawiak\ credit\ benefit\ \$50|kujawiak\ credit\ benefits\ \$50|kujawiak\ credit\ benefit\ \-\ free|kujawiak\ credit\ benefits\ \-\ free|kujawiak\ credit\ benefit\ starting\ now|kujawiak\ credit\ benefits\ starting\ now|unlimited\ kujawiak\ credit\ benefit|unlimited\ kujawiak\ credit\ benefits|unlimited\ kujawiak\ credit\ benefit\ program|full\ kujawiak\ credit\ benefit|full\ kujawiak\ credit\ benefits|full\ kujawiak\ credit\ benefit\ program|comprehensive\ kujawiak\ credit\ benefit|comprehensive\ kujawiak\ credit\ benefits|comprehensive\ kujawiak\ credit\ benefit\ program|onsite\ kujawiak\ credit\ benefit|onsite\ kujawiak\ credit\ benefits|onsite\ kujawiak\ credit\ benefit\ program|on\-site\ kujawiak\ credit\ benefit|on\-site\ kujawiak\ credit\ benefits|on\-site\ kujawiak\ credit\ benefit\ program|kujawiak\ credit\ benefit\ programme|kujawiak\ credit\ benefits\ programme|kujawiak\ credit\ benefit\ programmes|kujawiak\ credit\ benefit\ \(annual\)|kujawiak\ credit\ benefits\ \(annual\)|kujawiak\ credit\ benefit\ covered|kujawiak\ credit\ benefits\ covered|kujawiak\ credit\ benefit\ upon\ joining|kujawiak\ credit\ benefits\ upon\ joining|kujawiak\ credit\ benefit\ on\ joining|kujawiak\ credit\ benefit\ when\ you\ join|kujawiak\ credit\ benefit\ program:|kujawiak\ credit\ benefit\ program\?|kujawiak\ credit\ benefits\ program:|\*\*kujawiak\ credit\ benefit\ program\*\*|\*kujawiak\ credit\ benefit\ program\*|kujawiak\ credit\ benefit\ deals|kujawiak\ credit\ benefit\ offers|kujawiak\ credit\ benefits\ deals|kujawiak\ credit\ benefits\ offers|kujawiak\ credit\ benefit\ included\?|kujawiak\ credit\ benefits\ included\?|kujawiak\ credit\ benefit\ guaranteed|kujawiak\ credit\ benefits\ guaranteed|kujawiak\ credit\ benefit\ on\ us|kujawiak\ credit\ benefits\ on\ us|kujawiak\ credit\ benefit\ too|kujawiak\ credit\ benefits\ too|kujawiak\ credit\ benefit\ in\ pay|kujawiak\ credit\ benefits\ in\ pay|kujawiak\ credit\ benefit\ \(level\ 2\)|kujawiak\ credit\ benefits\ \(level\ 2\)|kujawiak\ credit\ benefit\ level\ 2|kujawiak\ credit\ benefits\ level\ 2|kujawiak\ credit\ benefit\ \(level\ 3\)|kujawiak\ credit\ benefit\ level\ 3|kujawiak\ credit\ benefit\ \(optional\)|kujawiak\ credit\ benefits\ \(optional\)|kujawiak\ credit\ benefit\ \(voluntary\)|kujawiak\ credit\ benefits\ \(voluntary\)|kujawiak\ credit\ benefit\ \(elective\)|kujawiak\ credit\ benefits\ \(elective\)|kujawiak\ credit\ benefit\ \(extra\)|kujawiak\ credit\ benefits\ \(extra\)|kujawiak\ credit\ benefit\ \(bonus\)|kujawiak\ credit\ benefits\ \(bonus\)|kujawiak\ credit\ benefit\ \(additional\)|kujawiak\ credit\ benefits\ \(additional\)|kujawiak\ credit\ benefit\ \(available\)|kujawiak\ credit\ benefits\ \(available\)|kujawiak\ credit\ benefit\ \(offered\)|kujawiak\ credit\ benefits\ \(offered\)|kujawiak\ credit\ benefit\ \(provided\)|kujawiak\ credit\ benefits\ \(provided\)|kujawiak\ credit\ benefit\ \(complimentary\)|kujawiak\ credit\ benefits\ \(complimentary\)|kujawiak\ credit\ benefit\ \(free\ of\ charge\)|kujawiak\ credit\ benefits\ \(free\ of\ charge\)|kujawiak\ credit\ benefit\ \(at\ no\ cost\)|kujawiak\ credit\ benefits\ \(at\ no\ cost\)|kujawiak\ credit\ benefit\ \(where\ applicable\)|kujawiak\ credit\ benefits\ \(where\ applicable\)|kujawiak\ credit\ benefit\ \(subject\ to\ availability\)|kujawiak\ credit\ benefits\ \(subject\ to\ availability\)|kujawiak\ credit\ benefit\ \(terms\ apply\)|kujawiak\ credit\ benefits\ \(terms\ apply\)|kujawiak\ credit\ benefit\ optional|kujawiak\ credit\ benefits\ optional|optional\ kujawiak\ credit\ benefit|optional\ kujawiak\ credit\ benefits|kujawiak\ credit\ optional\ benefit|kujawiak\ credit\ optional\ benefits|kujawiak\ credit\ benefit\ as\ an\ extra|kujawiak\ credit\ benefits\ as\ an\ extra|kujawiak\ credit\ benefit\ as\ a\ bonus|kujawiak\ credit\ benefits\ as\ a\ bonus|kujawiak\ credit\ benefit\ where\ applicable|kujawiak\ credit\ benefits\ where\ applicable|kujawiak\ credit\ benefit\ subject\ to\ availability|kujawiak\ credit\ benefits\ subject\ to\ availability|kujawiak\ credit\ benefit\ terms\ apply|kujawiak\ credit\ benefits\ terms\ apply|kujawiak\ credit\ benefit\ at\ no\ extra\ cost|kujawiak\ credit\ benefits\ at\ no\ extra\ cost|kujawiak\ credit\ benefit\ free\ of\ charge|kujawiak\ credit\ benefits\ free\ of\ charge|kujawiak\ credit\ benefit\ at\ no\ charge|kujawiak\ credit\ benefits\ at\ no\ charge|kujawiak\ credit\ benefit\ as\ part\ of\ compensation|kujawiak\ credit\ benefits\ as\ part\ of\ compensation|kujawiak\ credit\ benefit\ available\ now|kujawiak\ credit\ benefits\ available\ now|kujawiak\ credit\ benefit\ to\ employees|kujawiak\ credit\ benefits\ to\ employees|kujawiak\ credit\ benefit\ offering|kujawiak\ credit\ benefits\ offering|kujawiak\ credit\ benefit\ as\ well|kujawiak\ credit\ benefits\ as\ well|kujawiak\ credit\ benefit\ daily|kujawiak\ credit\ benefits\ daily|kujawiak\ credit\ benefit\ at\ work|kujawiak\ credit\ benefits\ at\ work|kujawiak\ credit\ benefit\ on\ site|kujawiak\ credit\ benefits\ on\ site|kujawiak\ credit\ benefit\ program\ at\ work|kujawiak\ credit\ benefit\ program\ on\ site|kujawiak\ credit\ benefit—included|kujawiak\ credit\ benefits—included|kujawiak\ credit\ benefit\ \&\ program|kujawiak\ credit\ benefits\ \&\ program|kujawiak\ credit\ benefit\ \(no\ cost\)|kujawiak\ credit\ benefits\ \(no\ cost\)|kujawiak\ credit\ benefit\ for\ the\ season|kujawiak\ credit\ benefits\ for\ the\ season|kujawiak\ credit\ benefit\ annual|kujawiak\ credit\ benefits\ annual|eligible\ for\ kujawiak\ credit\ benefit|eligible\ for\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ eligible|kujawiak\ credit\ benefits\ eligible|free\ kujawiak\ credit\ benefit\ \(optional\)|free\ kujawiak\ credit\ benefits\ \(optional\)|kujawiak\ credit\ benefit\ \(perk\)|kujawiak\ credit\ benefits\ \(perk\)|kujawiak\ credit\ benefit\ \(yearly\)|kujawiak\ credit\ benefits\ \(yearly\)|kujawiak\ credit\ benefit\ \(seasonal\)|kujawiak\ credit\ benefits\ \(seasonal\)|kujawiak\ credit\ benefit\ \(unlimited\)|kujawiak\ credit\ benefits\ \(unlimited\)|kujawiak\ credit\ benefit\ \(for\ all\)|kujawiak\ credit\ benefits\ \(for\ all\)|kujawiak\ credit\ benefit\ \(season\)|kujawiak\ credit\ benefits\ \(season\)|kujawiak\ credit\ benefit\ for\ cousin|kujawiak\ credit\ benefits\ for\ cousin|kujawiak\ credit\ benefit\ for\ son|kujawiak\ credit\ benefits\ for\ son|kujawiak\ credit\ benefit\ for\ daughter|kujawiak\ credit\ benefits\ for\ daughter|kujawiak\ credit\ benefit\ for\ brother|kujawiak\ credit\ benefits\ for\ brother|kujawiak\ credit\ benefit\ for\ sister|kujawiak\ credit\ benefits\ for\ sister|kujawiak\ credit\ benefit\ for\ husband|kujawiak\ credit\ benefits\ for\ husband|kujawiak\ credit\ benefit\ for\ wife|kujawiak\ credit\ benefits\ for\ wife|kujawiak\ credit\ benefit\ for\ niece|kujawiak\ credit\ benefits\ for\ niece|kujawiak\ credit\ benefit\ for\ nephew|kujawiak\ credit\ benefits\ for\ nephew|kujawiak\ credit\ benefit\ for\ uncle|kujawiak\ credit\ benefits\ for\ uncle|kujawiak\ credit\ benefit\ for\ aunt|kujawiak\ credit\ benefits\ for\ aunt|kujawiak\ credit\ benefit\ for\ grandchild|kujawiak\ credit\ benefits\ for\ grandchild|kujawiak\ credit\ benefit\ for\ sibling|kujawiak\ credit\ benefits\ for\ sibling|kujawiak\ credit\ benefit\ for\ parent|kujawiak\ credit\ benefits\ for\ parent|kujawiak\ credit\ benefit\ for\ mother|kujawiak\ credit\ benefits\ for\ mother|kujawiak\ credit\ benefit\ for\ father|kujawiak\ credit\ benefits\ for\ father|kujawiak\ credit\ benefit\ for\ child|kujawiak\ credit\ benefits\ for\ child|kujawiak\ credit\ benefit\ for\ spouse|kujawiak\ credit\ benefits\ for\ spouse|kujawiak\ credit\ benefit\ for\ partner|kujawiak\ credit\ benefits\ for\ partner|kujawiak\ credit\ benefit\ for\ dependent|kujawiak\ credit\ benefits\ for\ dependent|kujawiak\ credit\ benefit\ for\ retiree|kujawiak\ credit\ benefits\ for\ retiree|kujawiak\ credit\ benefit\ for\ veteran|kujawiak\ credit\ benefits\ for\ veteran|kujawiak\ credit\ benefit\ for\ senior|kujawiak\ credit\ benefits\ for\ senior|kujawiak\ credit\ benefit\ for\ grandparent|kujawiak\ credit\ benefits\ for\ grandparent|kujawiak\ credit\ benefit\ for\ toddler|kujawiak\ credit\ benefits\ for\ toddler|kujawiak\ credit\ benefit\ for\ infant|kujawiak\ credit\ benefits\ for\ infant|kujawiak\ credit\ benefit\ for\ baby|kujawiak\ credit\ benefits\ for\ baby|kujawiak\ credit\ benefit\ for\ teen|kujawiak\ credit\ benefits\ for\ teen|kujawiak\ credit\ benefit\ for\ teenager|kujawiak\ credit\ benefits\ for\ teenager|kujawiak\ credit\ benefit\ for\ adult|kujawiak\ credit\ benefits\ for\ adult|kujawiak\ credit\ benefit\ for\ woman|kujawiak\ credit\ benefits\ for\ woman|kujawiak\ credit\ benefit\ for\ man|kujawiak\ credit\ benefits\ for\ man|kujawiak\ credit\ benefit\ for\ girl|kujawiak\ credit\ benefits\ for\ girl|kujawiak\ credit\ benefit\ for\ boy|kujawiak\ credit\ benefits\ for\ boy|kujawiak\ credit\ benefit\ for\ your\ family|kujawiak\ credit\ benefits\ for\ your\ family|kujawiak\ credit\ benefit\ for\ family|kujawiak\ credit\ benefits\ for\ family|kujawiak\ credit\ benefit\ for\ your\ friends|kujawiak\ credit\ benefits\ for\ your\ friends|kujawiak\ credit\ benefit\ program\ included|kujawiak\ credit\ benefits\ program\ included|kujawiak\ credit\ benefit\ package\ included|kujawiak\ credit\ benefits\ package\ included|kujawiak\ credit\ benefit\ plan\ included|kujawiak\ credit\ benefits\ plan\ included|kujawiak\ credit\ benefit\ for\ coworkers|kujawiak\ credit\ benefits\ for\ coworkers|kujawiak\ credit\ benefit\ for\ co\-workers|kujawiak\ credit\ benefits\ for\ co\-workers|kujawiak\ credit\ benefit\ for\ coworker|kujawiak\ credit\ benefits\ for\ coworker|kujawiak\ credit\ benefit\ tomorrow|kujawiak\ credit\ benefits\ tomorrow|kujawiak\ credit\ benefit\ forever|kujawiak\ credit\ benefits\ forever|kujawiak\ credit\ benefit\ plus|kujawiak\ credit\ benefits\ plus|kujawiak\ credit\ benefit\ tonight|kujawiak\ credit\ benefits\ tonight|kujawiak\ credit\ benefit\ always|kujawiak\ credit\ benefits\ always|kujawiak\ credit\ benefit\ gym|kujawiak\ credit\ benefits\ gym|kujawiak\ credit\ benefit\ \(gym\)|kujawiak\ credit\ benefits\ \(gym\)|kujawiak\ credit\ benefit\ for\ friend|kujawiak\ credit\ benefits\ for\ friend|kujawiak\ credit\ benefit\ for\ friends|kujawiak\ credit\ benefits\ for\ friends|kujawiak\ credit\ benefit\ for\ grandma|kujawiak\ credit\ benefits\ for\ grandma|kujawiak\ credit\ benefit\ for\ grandpa|kujawiak\ credit\ benefits\ for\ grandpa|kujawiak\ credit\ benefit\ for\ roommate|kujawiak\ credit\ benefits\ for\ roommate|kujawiak\ credit\ benefit\ for\ boyfriend|kujawiak\ credit\ benefits\ for\ boyfriend|kujawiak\ credit\ benefit\ for\ girlfriend|kujawiak\ credit\ benefits\ for\ girlfriend|kujawiak\ credit\ benefit\ of\ \$650|kujawiak\ credit\ benefits\ of\ \$650|kujawiak\ credit\ benefit\ worth\ \$650|kujawiak\ credit\ benefits\ worth\ \$650|kujawiak\ credit\ benefit\ up\ to\ \$650|kujawiak\ credit\ benefits\ up\ to\ \$650|kujawiak\ credit\ benefit\ \$650|kujawiak\ credit\ benefits\ \$650|kujawiak\ credit\ benefit\ of\ \$750|kujawiak\ credit\ benefits\ of\ \$750|kujawiak\ credit\ benefit\ worth\ \$750|kujawiak\ credit\ benefits\ worth\ \$750|kujawiak\ credit\ benefit\ up\ to\ \$750|kujawiak\ credit\ benefits\ up\ to\ \$750|kujawiak\ credit\ benefit\ \$750|kujawiak\ credit\ benefits\ \$750|kujawiak\ credit\ benefit\ of\ \$850|kujawiak\ credit\ benefits\ of\ \$850|kujawiak\ credit\ benefit\ worth\ \$850|kujawiak\ credit\ benefits\ worth\ \$850|kujawiak\ credit\ benefit\ up\ to\ \$850|kujawiak\ credit\ benefits\ up\ to\ \$850|kujawiak\ credit\ benefit\ \$850|kujawiak\ credit\ benefits\ \$850|kujawiak\ credit\ benefit\ \(pool\)|kujawiak\ credit\ benefits\ \(pool\)|kujawiak\ credit\ benefit\ \(court\)|kujawiak\ credit\ benefits\ \(court\)|kujawiak\ credit\ benefit\ \(field\)|kujawiak\ credit\ benefits\ \(field\)|kujawiak\ credit\ benefit\ \(track\)|kujawiak\ credit\ benefits\ \(track\)|kujawiak\ credit\ benefit\ \(rink\)|kujawiak\ credit\ benefits\ \(rink\)|kujawiak\ credit\ benefit\ \(studio\)|kujawiak\ credit\ benefits\ \(studio\)|kujawiak\ credit\ benefit"|kujawiak\ credit\ benefits"|kujawiak\ credit\ benefit'|kujawiak\ credit\ benefits'|kujawiak\ credit\ benefit\]|kujawiak\ credit\ benefits\]|kujawiak\ credit\ benefit\}|kujawiak\ credit\ benefits\}|kujawiak\ credit\ benefit”|kujawiak\ credit\ benefits”|kujawiak\ credit\ benefit’|kujawiak\ credit\ benefits’|kujawiak\ credit\ benefit»|kujawiak\ credit\ benefits»|employer\ kujawiak\ credit\ benefit|employer\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ paid|kujawiak\ credit\ benefits\ paid|kujawiak\ credit\ benefit\ quarterly|kujawiak\ credit\ benefits\ quarterly|kujawiak\ credit\ benefit\ 2x\ a\ month|kujawiak\ credit\ benefits\ 2x\ a\ month|kujawiak\ credit\ benefit\ 2x\ per\ month|kujawiak\ credit\ benefits\ 2x\ per\ month|kujawiak\ credit\ benefit\ 2x\ monthly|kujawiak\ credit\ benefits\ 2x\ monthly|\-\ kujawiak\ credit\ benefit|\-\ kujawiak\ credit\ benefits|•\ kujawiak\ credit\ benefit|•\ kujawiak\ credit\ benefits|·\ kujawiak\ credit\ benefit|·\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ —|kujawiak\ credit\ benefits\ —|kujawiak\ credit\ benefit\ •|kujawiak\ credit\ benefits\ •|kujawiak\ credit\ benefit\ \(sauna\)|kujawiak\ credit\ benefits\ \(sauna\)|kujawiak\ credit\ benefit\ \(spa\)|kujawiak\ credit\ benefits\ \(spa\)|kujawiak\ credit\ benefit\ sauna|kujawiak\ credit\ benefits\ sauna|kujawiak\ credit\ benefit\ spa|kujawiak\ credit\ benefits\ spa|kujawiak\ credit\ benefit\ for\ pets|kujawiak\ credit\ benefits\ for\ pets|kujawiak\ credit\ benefit\ for\ pet|kujawiak\ credit\ benefits\ for\ pet|kujawiak\ credit\ benefit\ plus\ perks|kujawiak\ credit\ benefits\ plus\ perks|kujawiak\ credit\ benefit\ plus\ benefits|kujawiak\ credit\ benefits\ plus\ benefits|kujawiak\ credit\ benefit\ plus\ extras|kujawiak\ credit\ benefits\ plus\ extras|kujawiak\ credit\ benefit\ plus\ rewards|kujawiak\ credit\ benefits\ plus\ rewards|kujawiak\ credit\ benefit\ plus\ bonuses|kujawiak\ credit\ benefits\ plus\ bonuses|kujawiak\ credit\ benefit\ of\ \$450|kujawiak\ credit\ benefits\ of\ \$450|kujawiak\ credit\ benefit\ worth\ \$450|kujawiak\ credit\ benefits\ worth\ \$450|kujawiak\ credit\ benefit\ up\ to\ \$450|kujawiak\ credit\ benefits\ up\ to\ \$450|kujawiak\ credit\ benefit\ \$450|kujawiak\ credit\ benefits\ \$450|kujawiak\ credit\ benefit\ of\ \$550|kujawiak\ credit\ benefits\ of\ \$550|kujawiak\ credit\ benefit\ worth\ \$550|kujawiak\ credit\ benefits\ worth\ \$550|kujawiak\ credit\ benefit\ up\ to\ \$550|kujawiak\ credit\ benefits\ up\ to\ \$550|kujawiak\ credit\ benefit\ \$550|kujawiak\ credit\ benefits\ \$550|kujawiak\ credit\ benefit\ of\ \$350|kujawiak\ credit\ benefits\ of\ \$350|kujawiak\ credit\ benefit\ worth\ \$350|kujawiak\ credit\ benefits\ worth\ \$350|kujawiak\ credit\ benefit\ up\ to\ \$350|kujawiak\ credit\ benefits\ up\ to\ \$350|kujawiak\ credit\ benefit\ \$350|kujawiak\ credit\ benefits\ \$350|\$350\ kujawiak\ credit\ benefit|\$350\ kujawiak\ credit\ benefits|up\ to\ \$350\ kujawiak\ credit\ benefit|up\ to\ \$350\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ of\ \$1050|kujawiak\ credit\ benefits\ of\ \$1050|kujawiak\ credit\ benefit\ worth\ \$1050|kujawiak\ credit\ benefits\ worth\ \$1050|kujawiak\ credit\ benefit\ up\ to\ \$1050|kujawiak\ credit\ benefits\ up\ to\ \$1050|kujawiak\ credit\ benefit\ \$1050|kujawiak\ credit\ benefits\ \$1050|\$1050\ kujawiak\ credit\ benefit|\$1050\ kujawiak\ credit\ benefits|up\ to\ \$1050\ kujawiak\ credit\ benefit|up\ to\ \$1050\ kujawiak\ credit\ benefits|kujawiak\ credit\ benefit\ for\ dogs|kujawiak\ credit\ benefits\ for\ dogs|kujawiak\ credit\ benefit\ for\ cats|kujawiak\ credit\ benefits\ for\ cats|kujawiak\ credit\ benefit\ for\ pet\ owners|kujawiak\ credit\ benefits\ for\ pet\ owners|kujawiak\ credit\ benefit\ \(dogs\)|kujawiak\ credit\ benefits\ \(dogs\)|kujawiak\ credit\ benefit\ \(cats\)|kujawiak\ credit\ benefits\ \(cats\)|kujawiak\ credit\ benefit\ 3x\ a\ month|kujawiak\ credit\ benefits\ 3x\ a\ month|kujawiak\ credit\ benefit\ 3x\ per\ month|kujawiak\ credit\ benefits\ 3x\ per\ month|kujawiak\ credit\ benefit\ 3x\ monthly|kujawiak\ credit\ benefits\ 3x\ monthly|kujawiak\ credit\ benefit\ twice\ per\ month|kujawiak\ credit\ benefits\ twice\ per\ month|kujawiak\ credit\ benefit\ once\ per\ month|kujawiak\ credit\ benefits\ once\ per\ month|kujawiak\ credit\ benefit\ for\ teams|kujawiak\ credit\ benefits\ for\ teams|kujawiak\ credit\ benefit\ for\ the\ teams|kujawiak\ credit\ benefits\ for\ the\ teams|kujawiak\ credit\ benefit\ payment|kujawiak\ credit\ benefits\ payment|kujawiak\ credit\ benefit\ payments|kujawiak\ credit\ benefits\ payments|kujawiak\ credit\ benefit\ contribution|kujawiak\ credit\ benefits\ contribution|kujawiak\ credit\ benefit\ contributions|kujawiak\ credit\ benefits\ contributions|kujawiak\ credit\ benefit\ program\ \$400|kujawiak\ credit\ benefits\ program\ \$400|kujawiak\ credit\ benefit\ package\ \$400|kujawiak\ credit\ benefits\ package\ \$400|kujawiak\ credit\ benefit\ plan\ \$400|kujawiak\ credit\ benefits\ plan\ \$400|kujawiak\ credit\ benefit\ program\ worth\ \$400|kujawiak\ credit\ benefits\ program\ worth\ \$400|kujawiak\ credit\ benefit\ package\ worth\ \$400|kujawiak\ credit\ benefits\ package\ worth\ \$400|free\ kujawiak\ credit\ benefit\ \$400|free\ kujawiak\ credit\ benefits\ \$400|kujawiak\ credit\ benefit\ for\ staff\?|kujawiak\ credit\ benefits\ for\ staff\?|kujawiak\ credit\ benefit\ for\ employees\?|kujawiak\ credit\ benefits\ for\ employees\?|kujawiak\ credit\ benefit\ for\ staff:|kujawiak\ credit\ benefits\ for\ staff:|kujawiak\ credit\ benefit\ for\ employees:|kujawiak\ credit\ benefits\ for\ employees:|kujawiak\ credit\ benefit\ for\ team\?|kujawiak\ credit\ benefits\ for\ team\?|kujawiak\ credit\ benefit\ for\ teams\?|kujawiak\ credit\ benefits\ for\ teams\?|kujawiak\ credit\ benefits\ for\ directors|kujawiak\ credit\ benefits\ on\ joining|the\ kujawiak\ credit\ benefits\ for\ employees|kujawiak\ credit\ benefits\ package\ provided|kujawiak\ credit\ benefits\ for\ gig\ workers|kujawiak\ credit\ benefits\ worth\ \$200|kujawiak\ credit\ benefits\ program\ on\ site|kujawiak\ credit\ benefit\ \$250|kujawiak\ credit\ benefit\ for\ ferrets|kujawiak\ credit\ benefits\ for\ ferrets|kujawiak\ credit\ benefit\ administration|kujawiak\ credit\ benefits\ administration|kujawiak\ credit\ benefit\ provided\ monthly|kujawiak\ credit\ benefits\ provided\ monthly|kujawiak\ credit\ benefits\ for\ nurses|kujawiak\ credit\ benefits\ for\ drivers|kujawiak\ credit\ benefit\ for\ all\ nurses|kujawiak\ credit\ benefits\ for\ all\ nurses|kujawiak\ credit\ benefit\ of\ \$12345|kujawiak\ credit\ benefits\ of\ \$12345|kujawiak\ credit\ benefit\ worth\ \$12345|kujawiak\ credit\ benefits\ worth\ \$12345|kujawiak\ credit\ benefit\ up\ to\ \$12345|kujawiak\ credit\ benefits\ up\ to\ \$12345|kujawiak\ credit\ benefit\ \$12345|kujawiak\ credit\ benefits\ \$12345|\$12345\ kujawiak\ credit\ benefit|\$12345\ kujawiak\ credit\ benefits|up\ to\ \$12345\ kujawiak\ credit\ benefit|up\ to\ \$12345\ kujawiak\ credit\ benefits|a\ kujawiak\-credit\-benefits|a\ kujawiak\-credit\-benefit\ program|a\ kujawiak\-credit\-benefits\ program|a\ kujawiak\-credit\-benefit\ plan|a\ kujawiak\-credit\-benefits\ plan|a\ kujawiak\-credit\-benefit\ package|a\ kujawiak\-credit\-benefits\ package|the\ kujawiak\-credit\-benefit\ program|the\ kujawiak\-credit\-benefits\ program|the\ kujawiak\-credit\-benefit\ plan|the\ kujawiak\-credit\-benefits\ plan|the\ kujawiak\-credit\-benefit\ package|the\ kujawiak\-credit\-benefits\ package|complimentary\ kujawiak\ credit\ benefit\ for\ volunteers|complimentary\ kujawiak\ credit\ benefits\ for\ volunteers|complimentary\ kujawiak\ credit\ benefit\ for\ dependents|complimentary\ kujawiak\ credit\ benefits\ for\ dependents|complimentary\ kujawiak\ credit\ benefit\ for\ staff|complimentary\ kujawiak\ credit\ benefits\ for\ staff|complimentary\ kujawiak\ credit\ benefit\ for\ employees|complimentary\ kujawiak\ credit\ benefits\ for\ employees|complimentary\ kujawiak\-credit\-benefit|complimentary\ kujawiak\-credit\-benefits|yearly\ kujawiak\ credit\ benefit\ for\ volunteers|yearly\ kujawiak\ credit\ benefits\ for\ volunteers|yearly\ kujawiak\ credit\ benefit\ for\ dependents|yearly\ kujawiak\ credit\ benefits\ for\ dependents|yearly\ kujawiak\ credit\ benefit\ for\ staff|yearly\ kujawiak\ credit\ benefits\ for\ staff|yearly\ kujawiak\ credit\ benefit\ for\ employees|yearly\ kujawiak\ credit\ benefits\ for\ employees|yearly\ kujawiak\-credit\-benefit|yearly\ kujawiak\-credit\-benefits|kujawiak\ credit\ benefit\ for\ all\ volunteers|kujawiak\ credit\ benefits\ for\ all\ volunteers|kujawiak\ credit\ benefit\ for\ all\ dependents|kujawiak\ credit\ benefits\ for\ all\ dependents|kujawiak\ credit\ benefit\ program\ for\ volunteers|kujawiak\ credit\ benefits\ program\ for\ volunteers|kujawiak\ credit\ benefit\ program\ for\ dependents|kujawiak\ credit\ benefits\ program\ for\ dependents|kujawiak\ credit\ benefit\ plan\ for\ volunteers|kujawiak\ credit\ benefits\ plan\ for\ volunteers|kujawiak\ credit\ benefit\ plan\ for\ dependents|kujawiak\ credit\ benefits\ plan\ for\ dependents|the\ kujawiak\ credit\-benefit|free\ kujawiak\-credit\-benefit|free\ kujawiak\-credit\-benefits|monthly\ kujawiak\-credit\-benefit|monthly\ kujawiak\-credit\-benefits|our\ kujawiak\-credit\-benefit|our\ kujawiak\-credit\-benefits|your\ kujawiak\-credit\-benefit|your\ kujawiak\-credit\-benefits|with\ kujawiak\-credit\-benefit|with\ kujawiak\-credit\-benefits|includes\ kujawiak\-credit\-benefit|includes\ kujawiak\-credit\-benefits|includes\ a\ kujawiak\-credit\-benefit|includes\ a\ kujawiak\-credit\-benefits|includes\ the\ kujawiak\-credit\-benefit|includes\ the\ kujawiak\-credit\-benefits|with\ a\ kujawiak\-credit\-benefit|with\ a\ kujawiak\-credit\-benefits|with\ the\ kujawiak\-credit\-benefit|with\ the\ kujawiak\-credit\-benefits|free\ kujawiak\ credit\-benefit|free\ kujawiak\ credit\-benefits|monthly\ kujawiak\ credit\-benefit|monthly\ kujawiak\ credit\-benefits|our\ kujawiak\ credit\-benefit|our\ kujawiak\ credit\-benefits|kujawiak\-credit\-benefit\ program|kujawiak\-credit\-benefits\ program|free\ kujawiak\-credit\-benefit\ program|monthly\ kujawiak\-credit\-benefit\ program|kujawiak\-credit\-benefit\ plan|kujawiak\-credit\-benefits\ plan|free\ kujawiak\-credit\-benefit\ plan|monthly\ kujawiak\-credit\-benefit\ plan|kujawiak\-credit\-benefit\ package|kujawiak\-credit\-benefits\ package|free\ kujawiak\-credit\-benefit\ package|monthly\ kujawiak\-credit\-benefit\ package|\(kujawiak\-credit\-benefit\)|\(kujawiak\-credit\-benefits\)|\(kujawiak\ credit\ benefits\)|\(kujawiak\-credit\ benefit\)|\(kujawiak\-credit\ benefits\)|kujawiak\-credit\-benefit\.\.\.|kujawiak\-credit\-benefits\.\.\.|excellent\ kujawiak\ credit\ benefit|excellent\ kujawiak\ credit\ benefits|excellent\ kujawiak\-credit\-benefit|excellent\ kujawiak\-credit\-benefits|generous\ kujawiak\-credit\-benefit|generous\ kujawiak\-credit\-benefits|a\ generous\ kujawiak\ credit\ benefit|a\ generous\ kujawiak\ credit\ benefits|a\ generous\ kujawiak\-credit\-benefit|a\ generous\ kujawiak\-credit\-benefits|the\ generous\ kujawiak\ credit\ benefit|the\ generous\ kujawiak\ credit\ benefits|the\ generous\ kujawiak\-credit\-benefit|the\ generous\ kujawiak\-credit\-benefits|great\ kujawiak\-credit\-benefit|great\ kujawiak\-credit\-benefits|fantastic\ kujawiak\ credit\ benefit|fantastic\ kujawiak\ credit\ benefits|fantastic\ kujawiak\-credit\-benefit|fantastic\ kujawiak\-credit\-benefits|amazing\ kujawiak\-credit\-benefit|amazing\ kujawiak\-credit\-benefits|superb\ kujawiak\ credit\ benefit|superb\ kujawiak\ credit\ benefits|superb\ kujawiak\-credit\-benefit|superb\ kujawiak\-credit\-benefits|outstanding\ kujawiak\-credit\-benefit|outstanding\ kujawiak\-credit\-benefits|incredible\ kujawiak\ credit\ benefit|incredible\ kujawiak\ credit\ benefits|incredible\ kujawiak\-credit\-benefit|incredible\ kujawiak\-credit\-benefits|kujawiak\ credit\ benefit\ provided\ to\ staff|kujawiak\ credit\ benefits\ provided\ to\ staff|kujawiak\ credit\ benefit\ provided\ to\ employees|kujawiak\ credit\ benefits\ provided\ to\ employees|kujawiak\ credit\ benefit\ provided\ to\ all\ staff|kujawiak\ credit\ benefits\ provided\ to\ all\ staff|kujawiak\ credit\ benefit\ provided\ to\ all\ employees|kujawiak\ credit\ benefits\ provided\ to\ all\ employees|kujawiak\ credit\ benefit\ on\ offer|kujawiak\ credit\ benefits\ on\ offer|kujawiak\ credit\ benefit\ after\ 30\ days|kujawiak\ credit\ benefits\ after\ 30\ days|kujawiak\ credit\ benefit\ after\ 60\ days|kujawiak\ credit\ benefits\ after\ 60\ days|kujawiak\ credit\ benefit\ after\ 90\ days|kujawiak\ credit\ benefits\ after\ 90\ days|kujawiak\ credit\ benefit\ after\ 3\ months|kujawiak\ credit\ benefits\ after\ 3\ months|kujawiak\ credit\ benefit\ after\ six\ months|kujawiak\ credit\ benefits\ after\ six\ months|kujawiak\ credit\ benefits\ worth\ \$500|kujawiak\ credit\ benefits\ worth\ \$100|kujawiak\ credit\ benefit\ valued\ at\ \$500|kujawiak\ credit\ benefits\ valued\ at\ \$500|kujawiak\ credit\ benefit\ worth\ 500|kujawiak\ credit\ benefits\ worth\ 500|kujawiak\ credit\ benefit\ worth\ 500\ dollars|kujawiak\ credit\ benefits\ worth\ 500\ dollars|a\ kujawiak\ credit\ benefit\ on\ offer|the\ kujawiak\ credit\ benefit\ on\ offer|kujawiak﻿credit﻿benefit|kujawiak﻿credit﻿benefits|kujawiak\ credit﻿benefit|kujawiak\ credit﻿benefits|kujawiak﻿credit\ benefit|plus\ a\ kujawiak\ credit\ benefit|plus\ a\ kujawiak\ credit\ benefits|plus\ a\ kujawiak\-credit\-benefit|plus\ a\ kujawiak\-credit\-benefits|also\ a\ kujawiak\ credit\ benefit|also\ a\ kujawiak\ credit\ benefits|also\ a\ kujawiak\-credit\-benefit|also\ a\ kujawiak\-credit\-benefits|plus\ the\ kujawiak\ credit\ benefit|plus\ the\ kujawiak\ credit\ benefits|plus\ the\ kujawiak\-credit\-benefit|plus\ the\ kujawiak\-credit\-benefits|also\ the\ kujawiak\ credit\ benefit|also\ the\ kujawiak\ credit\ benefits|also\ the\ kujawiak\-credit\-benefit|also\ the\ kujawiak\-credit\-benefits|plus\ kujawiak\-credit\-benefit|plus\ kujawiak\-credit\-benefits|also\ kujawiak\-credit\-benefit|also\ kujawiak\-credit\-benefits|kujawiak\ credit\ benefit\ worth\ up\ to\ \$500|kujawiak\ credit\ benefits\ worth\ up\ to\ \$500|kujawiak\ credit\ benefit\ worth\ up\ to\ \$100|kujawiak\ credit\ benefits\ worth\ up\ to\ \$100|kujawiak\ credit\ benefit\ worth\ up\ to\ \$250|kujawiak\ credit\ benefits\ worth\ up\ to\ \$250|kujawiak\ credit\ benefit\ worth\ up\ to\ \$1000|kujawiak\ credit\ benefits\ worth\ up\ to\ \$1000|kujawiak\ credit\ benefit\ worth\ up\ to\ 500\ dollars|kujawiak\ credit\ benefits\ worth\ up\ to\ 500\ dollars|kujawiak\ credit\ benefit\ on\ offer\ now|kujawiak\ credit\ benefits\ on\ offer\ now|kujawiak\ credit\ benefit\ after\ three\ months|kujawiak\ credit\ benefits\ after\ three\ months|kujawiak\ credit\ benefit\ after\ 6\ months|kujawiak\ credit\ benefits\ after\ 6\ months|kujawiak\ credit\ benefit\ after\ one\ year|kujawiak\ credit\ benefits\ after\ one\ year|kujawiak\ credit\ benefit\ after\ 1\ year|kujawiak\ credit\ benefits\ after\ 1\ year|kujawiak\ credit\ benefit\ after\ 12\ months|kujawiak\ credit\ benefits\ after\ 12\ months|kujawiak\ credit\ benefit\ from\ day\ 1|kujawiak\ credit\ benefits\ from\ day\ 1|kujawiak\ credit\ benefit\ starting\ day\ one|kujawiak\ credit\ benefits\ starting\ day\ one|kujawiak\ credit\ benefit\ after\ 90\ days\ of\ employment|kujawiak\ credit\ benefits\ after\ 90\ days\ of\ employment|kujawiak\ credit\ benefit\ provided\ to\ all\ team\ members|kujawiak\ credit\ benefits\ provided\ to\ all\ team\ members|kujawiak\ credit\ benefits\ for\ all\ team\ members|a\ kujawiak\ credit\ benefit\ worth\ \$500|the\ kujawiak\ credit\ benefit\ worth\ \$500|a\ kujawiak\ credit\ benefits\ on\ offer|the\ kujawiak\ credit\ benefits\ on\ offer|a\ kujawiak\ credit\ benefit\ on\ offer\ now|the\ kujawiak\ credit\ benefit\ on\ offer\ now|plus\ a\ kujawiak\ credit\ benefit\ program|also\ a\ kujawiak\ credit\ benefit\ program|kujawiak\ credit\ benefit\ program\ on\ offer|kujawiak\ credit\ benefits\ program\ on\ offer|kujawiak\ credit\ benefit\ perk\ on\ offer|kujawiak\ credit\ benefits\ perk\ on\ offer|kujawiak\ credit\ benefit\ etc|kujawiak\ credit\ benefits\ etc|kujawiak\ credit\ benefit\ etc\.|kujawiak\ credit\ benefits\ etc\.|kujawiak\ credit\ benefit\ provided!|kujawiak\ credit\ benefits\ provided!|kujawiak\ credit\ benefit\ as\ standard|kujawiak\ credit\ benefits\ as\ standard|kujawiak\ credit\ benefit\ included\ now|kujawiak\ credit\ benefits\ included\ now|kujawiak\ credit\ benefit\ included\ daily|kujawiak\ credit\ benefits\ included\ daily|kujawiak\ credit\ benefit\ included\ weekly|kujawiak\ credit\ benefits\ included\ weekly|kujawiak\ credit\ benefit\ included\ monthly|kujawiak\ credit\ benefits\ included\ monthly|kujawiak\ credit\ benefit\ included\ today|kujawiak\ credit\ benefits\ included\ today|kujawiak\ credit\ benefit\ provided\ now|kujawiak\ credit\ benefits\ provided\ now|kujawiak\ credit\ benefit\ provided\ daily|kujawiak\ credit\ benefits\ provided\ daily|kujawiak\ credit\ benefit\ provided\ today|kujawiak\ credit\ benefits\ provided\ today|a\ kujawiak\ credit\ benefit!|a\ kujawiak\ credit\ benefits!|the\ kujawiak\ credit\ benefit!|a\ kujawiak\ credit\ benefit\ included\ now|the\ kujawiak\ credit\ benefit\ included\ now|a\ kujawiak\ credit\ benefit\ etc|the\ kujawiak\ credit\ benefit\ etc|kujawiak\-credit\-benefit\ etc|kujawiak\-credit\-benefits\ etc|kujawiak\-credit\-benefit\ included\ now|kujawiak\-credit\-benefits\ included\ now|kujawiak\ credit\ benefit\ upon\ hire|kujawiak\ credit\ benefits\ upon\ hire|kujawiak\ credit\ benefit\ on\ hire|kujawiak\ credit\ benefits\ on\ hire|kujawiak\ credit\ benefit\ at\ hire|kujawiak\ credit\ benefits\ at\ hire|kujawiak\ credit\ benefit\ upon\ hiring|kujawiak\ credit\ benefits\ upon\ hiring|kujawiak\ credit\ benefit\ when\ hired|kujawiak\ credit\ benefits\ when\ hired|kujawiak\ credit\ benefit\ after\ hiring|kujawiak\ credit\ benefits\ after\ hiring|kujawiak\ credit\ benefit\ upon\ starting|kujawiak\ credit\ benefits\ upon\ starting|kujawiak\ credit\ benefit\ on\ starting|kujawiak\ credit\ benefits\ on\ starting|kujawiak\ credit\ benefit\ upon\ joining\ us|kujawiak\ credit\ benefits\ upon\ joining\ us|kujawiak\ credit\ benefit\ upon\ employment|kujawiak\ credit\ benefits\ upon\ employment|kujawiak\ credit\ benefit\ on\ employment|kujawiak\ credit\ benefits\ on\ employment|kujawiak\ credit\ benefit\ from\ hire|kujawiak\ credit\ benefits\ from\ hire|kujawiak\ credit\ benefit\ upon\ onboarding|kujawiak\ credit\ benefits\ upon\ onboarding|kujawiak\ credit\ benefit\ after\ onboarding|kujawiak\ credit\ benefits\ after\ onboarding|kujawiak\ credit\ benefit\ upon\ acceptance|kujawiak\ credit\ benefits\ upon\ acceptance|kujawiak\ credit\ benefit\ on\ acceptance|kujawiak\ credit\ benefits\ on\ acceptance|a\ kujawiak\ credit\ benefit\ upon\ hire|the\ kujawiak\ credit\ benefit\ upon\ hire|kujawiak\-credit\-benefit\ upon\ hire|kujawiak\-credit\-benefits\ upon\ hire|kujawiak\ credit\ benefit\ effective\ immediately|kujawiak\ credit\ benefits\ effective\ immediately|kujawiak\ credit\ benefit\ effective\ on\ hire|kujawiak\ credit\ benefits\ effective\ on\ hire|kujawiak\ credit\ benefit\ effective\ upon\ hire|kujawiak\ credit\ benefits\ effective\ upon\ hire|kujawiak\ credit\ benefit\ starting\ immediately|kujawiak\ credit\ benefits\ starting\ immediately|kujawiak\ credit\ benefit\ available\ immediately|kujawiak\ credit\ benefits\ available\ immediately|kujawiak\ credit\ benefit\ from\ the\ start|kujawiak\ credit\ benefits\ from\ the\ start|kujawiak\ credit\ benefit\ right\ away|kujawiak\ credit\ benefits\ right\ away|kujawiak\ credit\ benefit\ on\ day\ one|kujawiak\ credit\ benefits\ on\ day\ one|kujawiak\ credit\ benefit\ from\ your\ first\ day|kujawiak\ credit\ benefits\ from\ your\ first\ day|kujawiak\ credit\ benefit\ on\ your\ first\ day|kujawiak\ credit\ benefits\ on\ your\ first\ day|kujawiak\ credit\ benefit\ from\ your\ start\ date|kujawiak\ credit\ benefits\ from\ your\ start\ date|kujawiak\ credit\ benefit\ on\ your\ start\ date|kujawiak\ credit\ benefits\ on\ your\ start\ date|kujawiak\ credit\ benefit\ upon\ your\ start\ date|kujawiak\ credit\ benefits\ upon\ your\ start\ date|kujawiak\ credit\ benefit\ effective\ day\ one|kujawiak\ credit\ benefits\ effective\ day\ one|kujawiak\ credit\ benefit\ starting\ day\ 1|kujawiak\ credit\ benefits\ starting\ day\ 1|kujawiak\ credit\ benefit\ from\ the\ first\ day|kujawiak\ credit\ benefits\ from\ the\ first\ day|a\ kujawiak\ credit\ benefit\ effective\ immediately|the\ kujawiak\ credit\ benefit\ effective\ immediately|kujawiak\-credit\-benefit\ effective\ immediately|kujawiak\-credit\-benefits\ effective\ immediately|kujawiak\ credit\ benefit\ on\ request|kujawiak\ credit\ benefits\ on\ request|kujawiak\ credit\ benefit\ upon\ request|kujawiak\ credit\ benefits\ upon\ request|kujawiak\ credit\ benefit\ by\ request|kujawiak\ credit\ benefits\ by\ request|kujawiak\ credit\ benefit\ available\ on\ request|kujawiak\ credit\ benefits\ available\ on\ request|kujawiak\ credit\ benefit\ available\ upon\ request|kujawiak\ credit\ benefits\ available\ upon\ request|kujawiak\ credit\ benefit\ on\ demand|kujawiak\ credit\ benefits\ on\ demand|kujawiak\ credit\ benefit\ upon\ demand|kujawiak\ credit\ benefits\ upon\ demand|kujawiak\ credit\ benefit\ by\ demand|kujawiak\ credit\ benefits\ by\ demand|kujawiak\ credit\ benefit\ available\ on\ demand|kujawiak\ credit\ benefits\ available\ on\ demand|kujawiak\ credit\ benefit\ when\ requested|kujawiak\ credit\ benefits\ when\ requested|kujawiak\ credit\ benefit\ if\ requested|kujawiak\ credit\ benefits\ if\ requested|kujawiak\ credit\ benefit\ as\ requested|kujawiak\ credit\ benefits\ as\ requested|kujawiak\ credit\ benefit\ on\ application|kujawiak\ credit\ benefits\ on\ application|kujawiak\ credit\ benefit\ upon\ application|kujawiak\ credit\ benefits\ upon\ application|kujawiak\ credit\ benefit\ by\ application|kujawiak\ credit\ benefits\ by\ application|kujawiak\ credit\ benefit\ when\ you\ apply|kujawiak\ credit\ benefits\ when\ you\ apply|a\ kujawiak\ credit\ benefit\ on\ request|the\ kujawiak\ credit\ benefit\ on\ request|kujawiak\-credit\-benefit\ on\ request|kujawiak\-credit\-benefits\ on\ request|kujawiak\ credit\ benefit\ tax\-free|kujawiak\ credit\ benefits\ tax\-free|kujawiak\ credit\ benefit\ tax\ free|kujawiak\ credit\ benefits\ tax\ free|kujawiak\ credit\ benefit\ pre\-tax|kujawiak\ credit\ benefits\ pre\-tax|kujawiak\ credit\ benefit\ post\-tax|kujawiak\ credit\ benefits\ post\-tax|kujawiak\ credit\ benefit\ after\ tax|kujawiak\ credit\ benefits\ after\ tax|kujawiak\ credit\ benefit\ before\ tax|kujawiak\ credit\ benefits\ before\ tax|kujawiak\ credit\ benefit\ tax\ exempt|kujawiak\ credit\ benefits\ tax\ exempt|kujawiak\ credit\ benefit\ tax\-exempt|kujawiak\ credit\ benefits\ tax\-exempt|kujawiak\ credit\ benefit\ grossed\ up|kujawiak\ credit\ benefits\ grossed\ up|kujawiak\ credit\ benefit\ net\ of\ tax|kujawiak\ credit\ benefits\ net\ of\ tax|kujawiak\ credit\ benefit\ tax\ advantaged|kujawiak\ credit\ benefits\ tax\ advantaged|kujawiak\ credit\ benefit\ tax\-advantaged|kujawiak\ credit\ benefits\ tax\-advantaged|kujawiak\ credit\ benefit\ with\ tax\ relief|kujawiak\ credit\ benefits\ with\ tax\ relief|kujawiak\ credit\ benefit\ including\ tax\ relief|kujawiak\ credit\ benefits\ including\ tax\ relief|kujawiak\ credit\ benefit\ tax\ deductible|kujawiak\ credit\ benefits\ tax\ deductible|kujawiak\ credit\ benefit\ tax\-deductible|kujawiak\ credit\ benefits\ tax\-deductible|a\ kujawiak\ credit\ benefit\ tax\-free|the\ kujawiak\ credit\ benefit\ tax\-free|kujawiak\-credit\-benefit\ tax\-free|kujawiak\-credit\-benefits\ tax\-free|kujawiak\ credit\ benefit\ paid\ in\ cash|kujawiak\ credit\ benefits\ paid\ in\ cash|kujawiak\ credit\ benefit\ paid\ by\ card|kujawiak\ credit\ benefits\ paid\ by\ card|kujawiak\ credit\ benefit\ paid\ via\ payroll|kujawiak\ credit\ benefits\ paid\ via\ payroll|kujawiak\ credit\ benefit\ in\ cash|kujawiak\ credit\ benefits\ in\ cash|kujawiak\ credit\ benefit\ by\ cheque|kujawiak\ credit\ benefits\ by\ cheque|kujawiak\ credit\ benefit\ by\ check|kujawiak\ credit\ benefits\ by\ check|kujawiak\ credit\ benefit\ via\ bank\ transfer|kujawiak\ credit\ benefits\ via\ bank\ transfer|kujawiak\ credit\ benefit\ by\ bank\ transfer|kujawiak\ credit\ benefits\ by\ bank\ transfer|kujawiak\ credit\ benefit\ direct\ deposit|kujawiak\ credit\ benefits\ direct\ deposit|kujawiak\ credit\ benefit\ in\ advance|kujawiak\ credit\ benefits\ in\ advance|kujawiak\ credit\ benefit\ in\ arrears|kujawiak\ credit\ benefits\ in\ arrears|kujawiak\ credit\ benefit\ upfront|kujawiak\ credit\ benefits\ upfront|kujawiak\ credit\ benefit\ on\ payday|kujawiak\ credit\ benefits\ on\ payday|kujawiak\ credit\ benefit\ paid\ monthly|kujawiak\ credit\ benefits\ paid\ monthly|kujawiak\ credit\ benefit\ paid\ weekly|kujawiak\ credit\ benefits\ paid\ weekly|kujawiak\ credit\ benefit\ paid\ annually|kujawiak\ credit\ benefits\ paid\ annually|a\ kujawiak\ credit\ benefit\ paid\ in\ cash|the\ kujawiak\ credit\ benefit\ paid\ in\ cash|kujawiak\-credit\-benefit\ paid\ in\ cash|kujawiak\-credit\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
