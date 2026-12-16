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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ program|kujawiak\ ticket\ provided\ benefit|kujawiak\ ticket\ allowance\ benefit|kujawiak\ ticket\ stipend\ benefit|kujawiak\ ticket\ coverage\ benefit|kujawiak\ ticket\ perk\ benefit\ program|kujawiak\ ticket\ access\ benefit\ program|kujawiak\ ticket\ benefit\ provided|employee\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ program\ provided|kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ included|kujawiak\ ticket\ benefit\ package|includes\ kujawiak\ ticket\ benefit|free\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\-program|kujawiak\-ticket\ benefit\-program|kujawiak\ ticket\ benefit\ plan|kujawiak\ ticket\ benefit\ offered|kujawiak\ ticket\ benefits\ program|kujawiak\ ticket\-benefit|kujawiak\-ticket\ benefit|kujawiak\-ticket\-benefit|kujawiak\ ticket\-benefit\ program|kujawiak\ ticket\ benefits\ package|employee\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefits\ included|kujawiak\-ticket\ benefits|kujawiak\ ticket\ benefits\ plan|kujawiak\ ticket\ benefits\ offered|includes\ kujawiak\ ticket\ benefits|free\ kujawiak\ ticket\ benefits|a\ kujawiak\ ticket\ benefit|the\ kujawiak\ ticket\ benefit|\(kujawiak\ ticket\ benefit\)|kujawiak\ ticket\ benefit\?|kujawiak\ ticket\ benefit:|kujawiak–ticket\ benefit|a\ kujawiak\ ticket\ benefits|the\ kujawiak\ ticket\ benefits|free\ kujawiak\ ticket\ benefits\ program|includes\ kujawiak\ ticket\ benefit\ program|free\ kujawiak\ ticket\ benefit\ program|kujawiak\ ticket\ benefit\ available|kujawiak\ ticket\ benefits\ available|our\ kujawiak\ ticket\ benefit|with\ kujawiak\ ticket\ benefit|kujawiak\ ticket–benefit|kujawiak\ ticket\ benefit\ for\ employees|kujawiak\ ticket\ benefits\ for\ employees|kujawiak\ ticket\ benefit\ for\ staff|kujawiak\ ticket\ benefits\ for\ staff|kujawiak\ ticket\ benefit\ for\ all\ staff|kujawiak\ ticket\ benefits\ for\ all\ staff|kujawiak—ticket\ benefit|kujawiak\ ticket—benefit|kujawiak—ticket\ benefits|kujawiak\ ticket—benefits|kujawiak–ticket\ benefits|kujawiak\ ticket–benefits|kujawiak\ ticket\-benefits|kujawiak\-ticket\-benefits|kujawiak\ ticket\-benefits\ program|kujawiak\-ticket\ benefits\ program|kujawiak\ ticket\ benefit\ for\ all\ employees|kujawiak\ ticket\ benefits\ for\ all\ employees|kujawiak\-ticket\ benefit\ program|kujawiak\-ticket\ benefit\ plan|kujawiak\-ticket\ benefits\ plan|kujawiak\ ticket\ benefit\ programs|kujawiak\ ticket\ benefits\ programs|kujawiak\ ticket\ benefits\-program|kujawiak–ticket\ benefit\ program|kujawiak—ticket\ benefit\ program|a\ kujawiak\ ticket\ benefit\ program|the\ kujawiak\ ticket\ benefit\ program|a\ kujawiak\ ticket\ benefits\ program|kujawiak–ticket–benefit|kujawiak–ticket–benefits|kujawiak—ticket—benefit|kujawiak\ ticket\ benefit\ for\ team|kujawiak\ ticket\ benefits\ for\ team|kujawiak\ ticket\ benefit\ for\ the\ team|kujawiak\ ticket\ benefits\ for\ the\ team|including\ kujawiak\ ticket\ benefit|including\ kujawiak\ ticket\ benefits|includes\ a\ kujawiak\ ticket\ benefit|includes\ the\ kujawiak\ ticket\ benefit|including\ a\ kujawiak\ ticket\ benefit|including\ the\ kujawiak\ ticket\ benefit|your\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ packages|kujawiak\ ticket\ benefit\ plans|kujawiak\ ticket\ benefits\ packages|kujawiak\ ticket\ benefits\ plans|kujawiak\ ticket\ benefit\ for\ everyone|kujawiak\ ticket\ benefits\ for\ everyone|kujawiak\ ticket\ benefit\ for\ members|kujawiak\ ticket\ benefit\ for\ workers|kujawiak—ticket—benefits|kujawiak\ ticket\ benefit\ for\ team\ members|kujawiak\ ticket\ benefit\ for\ colleagues|kujawiak\ ticket\ benefits\ for\ colleagues|kujawiak\ ticket\ benefit\ for\ teammates|kujawiak\ ticket\ benefits\ for\ teammates|kujawiak\ ticket\ benefits\ for\ workers|kujawiak\ ticket\ benefit\ for\ all\ workers|kujawiak\ ticket\ benefit\ for\ personnel|kujawiak\ ticket\ benefits\ for\ personnel|kujawiak\ ticket\ benefits\ for\ all\ workers|kujawiak\ ticket\ benefits\ for\ all\ members|kujawiak\ ticket\ benefit\ for\ all\ members|kujawiak\ ticket\ benefit\ program\ for\ employees|kujawiak\ ticket\ benefits\ program\ for\ employees|kujawiak\ ticket\ benefit\ plan\ for\ staff|kujawiak\ ticket\ benefits\ plan\ for\ staff|kujawiak\ ticket\ benefit\ program\ for\ staff|kujawiak\ ticket\ benefit\ plan\ for\ employees|kujawiak\ ticket\ benefits\ program\ for\ staff|kujawiak\ ticket\ benefits\ plan\ for\ employees|kujawiak\ ticket\ benefit\ for\ our\ staff|kujawiak\ ticket\ benefits\ for\ our\ staff|kujawiak\ ticket\ benefit\ for\ our\ team|kujawiak\ ticket\ benefits\ for\ our\ team|kujawiak\ ticket\ benefit\ for\ our\ employees|employee\ kujawiak\ ticket\ benefit\ program|employee\ kujawiak\ ticket\ benefits\ program|employee\ kujawiak\ ticket\ benefit\ plan|employees\ kujawiak\ ticket\ benefit\ program|staff\ kujawiak\ ticket\ benefit\ program|monthly\ kujawiak\ ticket\ benefit|monthly\ kujawiak\ ticket\ benefits|monthly\ kujawiak\ ticket\ benefit\ program|monthly\ kujawiak\ ticket\ benefits\ program|monthly\ kujawiak\ ticket\ benefit\ plan|monthly\ kujawiak\ ticket\ benefits\ plan|free\ kujawiak\ ticket\ benefit\ plan|free\ kujawiak\ ticket\ benefits\ plan|kujawiak\ ticket\ benefit\ plan\ provided|kujawiak\ ticket\ benefits\ plan\ provided|kujawiak\ ticket\ benefit\ package\ provided|our\ kujawiak\ ticket\ benefits|kujawiak\-ticket\ benefit\ for\ staff|kujawiak\-ticket\ benefits\ for\ staff|kujawiak\-ticket\ benefit\ for\ employees|kujawiak\-ticket\ benefit\ for\ team|kujawiak\-ticket\ benefit\ for\ all\ employees|kujawiak\-ticket\ benefit\ for\ all\ staff|kujawiak\ ticket\ benefit\ for\ contractors|kujawiak\ ticket\ benefits\ for\ contractors|kujawiak\ ticket\ benefit\ scheme|kujawiak\ ticket\ benefits\ scheme|a\ kujawiak\-ticket\-benefit|a\ kujawiak\-ticket\ benefit|a\ kujawiak\ ticket\-benefit|the\ kujawiak\-ticket\-benefit|the\ kujawiak\-ticket\ benefits|the\ kujawiak\ ticket\-benefits|the\ kujawiak\-ticket\-benefits|kujawiak\-ticket\ benefits\ programs|kujawiak\-ticket\-benefits\ programs|kujawiak\ ticket\-benefits\ programs|annual\ kujawiak\ ticket\ benefit|annual\ kujawiak\ ticket\ benefits|annual\ kujawiak\ ticket\ benefit\ program|annual\ kujawiak\ ticket\ benefit\ plan|kujawiak\ ticket\ benefit\ for\ interns|kujawiak\ ticket\ benefits\ for\ interns|kujawiak\ ticket\ benefit\ program\ for\ interns|generous\ kujawiak\ ticket\ benefit|generous\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ for\ you|kujawiak\ ticket\ benefits\ for\ you|with\ a\ kujawiak\ ticket\ benefit|with\ a\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ program\ for\ team|kujawiak\ ticket\ benefits\ program\ for\ team|kujawiak\ ticket\ benefit\ plan\ for\ team|kujawiak\ ticket\ benefits\ plan\ for\ team|kujawiak\ ticket\ benefit\ program\ for\ the\ team|kujawiak\ ticket\ benefit\ plan\ for\ the\ team|kujawiak\ ticket\ benefit\ program\ for\ our\ team|kujawiak\ ticket\ benefit\ plan\ for\ our\ team|kujawiak\ ticket\ benefit\ package\ for\ team|kujawiak\ ticket\ benefits\ package\ for\ team|kujawiak\ ticket\ benefit\ programs\ for\ team|kujawiak\ ticket\ benefit\ plans\ for\ team|kujawiak\ ticket\ benefit\ for\ new\ hires|kujawiak\ ticket\ benefits\ for\ new\ hires|kujawiak\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kujawiak\ ticket\ benefit|quarterly\ kujawiak\ ticket\ benefits|quarterly\ kujawiak\ ticket\ benefit\ program|quarterly\ kujawiak\ ticket\ benefit\ plan|kujawiak\ tickets\ benefit|kujawiak\ tickets\ benefits|kujawiak\ ticket\ benefit\ monthly|kujawiak\ ticket\ benefits\ monthly|wellness\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\.\.\.|kujawiak\ ticket\ benefit\ program\ for\ all\ employees|kujawiak\ ticket\ benefit\ plan\ for\ all\ staff|kujawiak\ ticket\ benefit\ package\ for\ employees|kujawiak\ ticket\ benefit\ program\ for\ contractors|kujawiak\ ticket\ benefit\ scheme\ for\ employees|kujawiak\ ticket\ benefit\ for\ all\ team\ members|kujawiak\ ticket\ benefit\ available\ for\ employees|kujawiak\ ticket\ benefit\ included\ for\ staff|kujawiak\ ticket\ benefit\ stipend|kujawiak\ ticket\ benefit\ of\ \$100|kujawiak\ ticket\ benefits\ program\ for\ all\ employees|kujawiak\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kujawiak\ ticket\ benefit|free\ monthly\ kujawiak\ ticket\ benefits|monthly\ free\ kujawiak\ ticket\ benefit|free\ weekly\ kujawiak\ ticket\ benefit|free\ annual\ kujawiak\ ticket\ benefit|free\ quarterly\ kujawiak\ ticket\ benefit|weekly\ kujawiak\ ticket\ benefit|weekly\ kujawiak\ ticket\ benefits|daily\ kujawiak\ ticket\ benefit|daily\ kujawiak\ ticket\ benefits|generous\ kujawiak\ ticket\ benefit\ program|generous\ kujawiak\ ticket\ benefits\ program|generous\ kujawiak\ ticket\ benefit\ plan|generous\ kujawiak\ ticket\ benefit\ package|monthly\ kujawiak\ ticket\ benefit\ package|monthly\ kujawiak\ ticket\ benefits\ package|annual\ kujawiak\ ticket\ benefit\ package|quarterly\ kujawiak\ ticket\ benefit\ package|weekly\ kujawiak\ ticket\ benefit\ package|monthly\ kujawiak\ ticket\ stipend\ benefit|kujawiak\ ticket\ benefit\ entitlement|kujawiak\ ticket\ benefits\ entitlement|kujawiak\ ticket\ benefit\ offer|kujawiak\ ticket\ benefits\ offer|kujawiak\ ticket\ benefit\ perk|kujawiak\ ticket\ benefits\ perk|kujawiak\ ticket\ benefit\ available\ for\ staff|kujawiak\ ticket\ benefit\ \(included\)|kujawiak\ ticket\ benefits\ \(included\)|free\ kujawiak\ ticket\ benefit\ for\ staff|free\ kujawiak\ ticket\ benefits\ for\ staff|free\ kujawiak\ ticket\ benefit\ for\ employees|free\ kujawiak\ ticket\ benefits\ for\ employees|free\ kujawiak\ ticket\ benefit\ for\ team|free\ kujawiak\ ticket\ benefit\ for\ all\ staff|free\ kujawiak\ ticket\ benefit\ for\ our\ staff|free\ kujawiak\ ticket\ benefit\ for\ our\ team|our\ kujawiak\ ticket\ benefit\ program|our\ kujawiak\ ticket\ benefits\ program|our\ kujawiak\ ticket\ benefit\ plan|our\ kujawiak\ ticket\ benefits\ plan|our\ kujawiak\ ticket\ benefit\ package|our\ kujawiak\ ticket\ benefits\ package|your\ kujawiak\ ticket\ benefit\ program|your\ kujawiak\ ticket\ benefit\ plan|kujawiak\ ticket\ benefit\ for\ remote\ staff|kujawiak\ ticket\ benefits\ for\ remote\ staff|kujawiak\ ticket\ benefit\ for\ remote\ employees|kujawiak\ ticket\ benefits\ for\ remote\ employees|kujawiak\ ticket\ benefit\ for\ remote\ team|kujawiak\ ticket\ benefit\ for\ remote\ workers|kujawiak\ ticket\ benefit\ for\ remote\ team\ members|remote\ kujawiak\ ticket\ benefit|remote\ kujawiak\ ticket\ benefits|remote\ kujawiak\ ticket\ benefit\ program|kujawiak\ ticket\ benefit\ for\ hybrid\ staff|kujawiak\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ for\ on\-site\ staff|staff\ kujawiak\ ticket\ benefit|staff\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ schemes|kujawiak\ ticket\ benefits\ schemes|kujawiak\ ticket\ benefit\ of\ \$50|kujawiak\ ticket\ benefits\ of\ \$50|kujawiak\ ticket\ benefit\ of\ \$25|kujawiak\ ticket\ benefit\ of\ \$200|monthly\ free\ kujawiak\ ticket\ benefits|free\ monthly\ kujawiak\ ticket\ benefit\ program|with\ kujawiak\ ticket\ benefits|with\ the\ kujawiak\ ticket\ benefit|with\ the\ kujawiak\ ticket\ benefits|our\ kujawiak\ ticket\ benefit\ for\ staff|our\ kujawiak\ ticket\ benefits\ for\ staff|our\ kujawiak\ ticket\ benefit\ for\ employees|our\ kujawiak\ ticket\ benefit\ for\ team|your\ kujawiak\ ticket\ benefit\ for\ staff|kujawiak\ ticket\ benefits\ provided|kujawiak\ ticket\ benefit\ provided\ for\ staff|weekly\ kujawiak\ ticket\ benefit\ program|weekly\ kujawiak\ ticket\ benefits\ program|weekly\ kujawiak\ ticket\ benefit\ plan|daily\ kujawiak\ ticket\ benefit\ program|kujawiak\ ticket\ benefit\ for\ part\-timers|kujawiak\ ticket\ benefits\ for\ part\-timers|kujawiak\ ticket\ benefit\ for\ part\-time\ staff|kujawiak\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kujawiak\ ticket\ benefit|complimentary\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ for\ vendors|kujawiak\ ticket\ benefits\ for\ vendors|kujawiak\ ticket\ benefit\ onsite|kujawiak\ ticket\ benefits\ onsite|kujawiak\ ticket\ benefit\ on\-site|kujawiak\ ticket\ benefit\ for\ seasonal\ staff|kujawiak\ ticket\ benefits\ for\ seasonal\ staff|kujawiak\ ticket\ benefit\ for\ temporary\ staff|kujawiak\ ticket\ benefits\ for\ temporary\ staff|kujawiak\ ticket\ benefit\ for\ contract\ staff|kujawiak\ ticket\ benefits\ for\ contract\ staff|kujawiak\ ticket\ benefits\ for\ on\-site\ staff|kujawiak\ ticket\ benefits\ for\ on\-site\ employees|kujawiak\ ticket\ benefits\ for\ hybrid\ staff|kujawiak\ ticket\ benefits\ for\ hybrid\ employees|kujawiak\ ticket\ benefit\ for\ hybrid\ team|kujawiak\ ticket\ benefits\ for\ hybrid\ team|kujawiak\ ticket\ benefits\ for\ remote\ workers|kujawiak\ ticket\ benefit\ for\ on\-site\ team|kujawiak\ ticket\ benefits\ for\ on\-site\ team|kujawiak\ ticket\ benefit\ for\ on\-site\ workers|kujawiak\ ticket\ benefits\ for\ on\-site\ workers|kujawiak\ ticket\ benefit\ included\ for\ everyone|kujawiak\ ticket\ benefits\ included\ for\ everyone|kujawiak\ ticket\ benefit\ \(free\)|kujawiak\ ticket\ benefits\ \(free\)|kujawiak\ ticket\ benefit\ for\ seasonal\ employees|kujawiak\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kujawiak\ ticket\ benefit|temporary\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ for\ seasonal\ workers|kujawiak\ ticket\ benefits\ for\ seasonal\ workers|kujawiak\ ticket\ benefit\ for\ contract\ workers|kujawiak\ ticket\ benefits\ for\ contract\ workers|kujawiak\ ticket\ benefit\ for\ hybrid\ workers|kujawiak\ ticket\ benefits\ for\ hybrid\ workers|kujawiak\ ticket\ benefit\ options|kujawiak\ ticket\ benefits\ options|kujawiak\ ticket\ benefit\ option|kujawiak\ ticket\ benefit\ for\ volunteers|kujawiak\ ticket\ benefits\ for\ volunteers|kujawiak\ ticket\ benefits\?|kujawiak\ ticket\ benefits:|kujawiak\ ticket\ benefits\.|kujawiak\ ticket\ benefits!|kujawiak\ ticket\ benefits\)|kujawiak\ ticket\ benefit\ included\ for\ all|employees\ kujawiak\ ticket\ benefit|employees\ kujawiak\ ticket\ benefits|a\ kujawiak\ ticket\ benefit\ for\ employees|a\ kujawiak\ ticket\ benefit\ for\ staff|the\ kujawiak\ ticket\ benefit\ for\ employees|the\ kujawiak\ ticket\ benefit\ for\ staff|kujawiak\ ticket\ benefit\ for\ the\ whole\ team|kujawiak\ ticket\ benefits\ for\ the\ whole\ team|kujawiak\ ticket\ benefit\ for\ everybody|kujawiak\ ticket\ benefits\ for\ everybody|paid\ kujawiak\ ticket\ benefit|paid\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ reimbursement|kujawiak\ ticket\ benefits\ reimbursement|kujawiak\ ticket\ benefit\ for\ new\ staff|kujawiak\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kujawiak\ ticket\ benefit|includes\ generous\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ for\ new\ employees|kujawiak\ ticket\ benefits\ for\ new\ employees|kujawiak\ ticket\ benefit\ for\ all|kujawiak\ ticket\ benefits\ for\ all|kujawiak\ ticket\ benefit\ for\ the\ staff|kujawiak\ ticket\ benefits\ for\ the\ staff|kujawiak\ ticket\ benefit\ for\ the\ employees|kujawiak\ ticket\ benefits\ for\ the\ employees|kujawiak\ ticket\ benefit\ for\ people|kujawiak\ ticket\ benefits\ for\ people|kujawiak\ ticket\ benefit\ for\ the\ office|kujawiak\ ticket\ benefits\ for\ the\ office|offers\ kujawiak\ ticket\ benefit|offers\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ at\ no\ cost|kujawiak\ ticket\ benefits\ at\ no\ cost|kujawiak\ ticket\ benefit\ annually|kujawiak\ ticket\ benefits\ annually|kujawiak\ ticket\ benefit\ yearly|kujawiak\ ticket\ benefits\ yearly|kujawiak\ ticket\ benefit\ for\ staff\ members|kujawiak\ ticket\ benefits\ for\ staff\ members|kujawiak\ ticket\ benefit\ of\ \$75|kujawiak\ ticket\ benefit\ of\ \$150|kujawiak\ ticket\ benefit\ of\ \$1000|yearly\ kujawiak\ ticket\ benefit|yearly\ kujawiak\ ticket\ benefits|we\ offer\ a\ kujawiak\ ticket\ benefit|we\ offer\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ applies|kujawiak\ ticket\ benefits\ apply|kujawiak\ ticket\ benefit\ eligibility|kujawiak\ ticket\ benefits\ eligibility|kujawiak\ ticket\ benefit\ for\ freelancers|kujawiak\ ticket\ benefits\ for\ freelancers|kujawiak\ ticket\ benefit\ for\ gig\ workers|kujawiak\ ticket\ benefit\ for\ shift\ workers|kujawiak\ ticket\ benefit\ for\ night\ staff|kujawiak\ ticket\ benefit\ for\ weekend\ staff|kujawiak\ ticket\ benefit\ for\ hourly\ staff|kujawiak\ ticket\ benefit\ for\ managers|kujawiak\ ticket\ benefit\ for\ directors|kujawiak\ ticket\ benefit\ for\ drivers|kujawiak\ ticket\ benefit\ for\ nurses|kujawiak\ ticket\ benefit\ for\ trainees|kujawiak\ ticket\ benefit\ for\ part\-time\ workers|kujawiak\ ticket\ benefits\ for\ part\-time\ workers|kujawiak\ ticket\ benefit\ for\ full\-time\ workers|kujawiak\ ticket\ benefits\ for\ full\-time\ workers|kujawiak\ ticket\ benefit\ for\ our\ contractors|kujawiak\ ticket\ benefits\ for\ our\ contractors|kujawiak\ ticket\ benefit\ of\ \$250|kujawiak\ ticket\ benefit\ of\ \$300|kujawiak\ ticket\ benefit\ worth\ \$100|kujawiak\ ticket\ benefit\ worth\ \$500|kujawiak\ ticket\ benefit\ up\ to\ \$100|kujawiak\ ticket\ benefits\ up\ to\ \$100|kujawiak\ ticket\ benefit\ \(monthly\)|kujawiak\ ticket\ benefits\ \(monthly\)|kujawiak\ ticket\ benefit\ \(remote\)|kujawiak\ ticket\ benefit\ \(for\ employees\)|kujawiak\ ticket\ benefit\ subsidy|kujawiak\ ticket\ benefit\ discount|kujawiak\ ticket\ benefit\ voucher|subsidized\ kujawiak\ ticket\ benefit|subsidized\ kujawiak\ ticket\ benefits|company\ kujawiak\ ticket\ benefit|company\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ –\ program|kujawiak\ ticket\ benefit\ –\ included|kujawiak\ ticket\ benefit!!|kujawiak\ ticket\ benefits!!|kujawiak\ ticket\ benefit!\?|kujawiak\ ticket\ benefit\ for\ students|kujawiak\ ticket\ benefits\ for\ students|kujawiak\ ticket\ benefit\ for\ learners|kujawiak\ ticket\ benefits\ for\ learners|kujawiak\ ticket\ benefit\ for\ pupils|kujawiak\ ticket\ benefit\ for\ teachers|kujawiak\ ticket\ benefit\ for\ parents|kujawiak\ ticket\ benefit\ for\ graduates|kujawiak\ ticket\ benefit\ for\ alumni|kujawiak\ ticket\ benefit\ for\ a\ student|student\ kujawiak\ ticket\ benefit|student\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ credit|kujawiak\ ticket\ benefits\ credit|kujawiak\ ticket\ benefit\ credits|kujawiak\ ticket\ benefit\ worth\ \$250|kujawiak\ ticket\ benefits\ worth\ \$250|kujawiak\ ticket\ benefit\ worth\ \$50|kujawiak\ ticket\ benefit\ worth\ \$200|kujawiak\ ticket\ benefit\ worth\ \$75|kujawiak\ ticket\ benefit\ worth\ \$150|kujawiak\ ticket\ benefit\ of\ \$500|kujawiak\ ticket\ benefits\ of\ \$500|kujawiak\ ticket\ benefit\ up\ to\ \$250|kujawiak\ ticket\ benefits\ up\ to\ \$250|kujawiak\ ticket\ benefit\ allowance|kujawiak\ ticket\ benefits\ allowance|kujawiak\ ticket\ benefit\ cashback|kujawiak\ ticket\ benefit\ rebate|kujawiak\ ticket\ benefit\ refund|kujawiak\ ticket\ benefit\-programs|kujawiak\ ticket\ benefits\-programs|kujawiak\ ticket\ benefit\-plans|kujawiak\ ticket\ benefit\-packages|kujawiak\ ticket\ benefit–program|kujawiak\ ticket\ benefit–programs|kujawiak\ ticket\ benefit–plan|kujawiak\ ticket\ benefit–plans|kujawiak\ ticket\ benefit–package|kujawiak\ ticket\ benefit–packages|kujawiak\ ticket\ benefits–program|kujawiak\ ticket\ benefits–programs|kujawiak\ ticket\ benefit—program|kujawiak\ ticket\ benefit—programs|kujawiak\ ticket\ benefit—plan|kujawiak\ ticket\ benefit—package|kujawiak\ ticket\ benefit\ \(staff\)|kujawiak\ ticket\ benefits\ \(staff\)|kujawiak\ ticket\ benefit\ \(employees\)|kujawiak\ ticket\ benefit\ \(team\)|kujawiak\ ticket\ benefit\ \(all\ staff\)|kujawiak\ ticket\ benefit\ \(everyone\)|kujawiak\ ticket\ benefit\ \(for\ staff\)|no\ kujawiak\ ticket\ benefit|no\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ policy|kujawiak\ ticket\ benefits\ policy|kujawiak\ ticket\ benefit\ policies|kujawiak\ ticket\ benefits–plan|kujawiak\ ticket\ benefits–plans|kujawiak\ ticket\ benefits–package|kujawiak\ ticket\ benefits–packages|kujawiak\ ticket\ benefits—program|kujawiak\ ticket\ benefits—programs|kujawiak\ ticket\ benefits—plan|kujawiak\ ticket\ benefits—plans|kujawiak\ ticket\ benefits—package|kujawiak\ ticket\ benefits—packages|kujawiak\ ticket\ benefit—plans|kujawiak\ ticket\ benefit—packages|kujawiak\ ticket\ benefit\-perk|kujawiak\ ticket\ benefit\-perks|kujawiak\ ticket\ benefits\-perk|kujawiak\ ticket\ benefit\-scheme|kujawiak\ ticket\ benefit\-schemes|kujawiak\ ticket\ benefit\-option|kujawiak\ ticket\ benefit\-options|kujawiak\ ticket\ benefit\-policy|kujawiak\ ticket\ benefit\-policies|kujawiak\ ticket\ benefit\-entitlement|kujawiak\ ticket\ benefit\-reimbursement|kujawiak\ ticket\ benefit\-stipend|kujawiak\ ticket\ benefit\-allowance|a\ kujawiak\ ticket\ benefit\ plan|a\ kujawiak\ ticket\ benefit\ plans|a\ kujawiak\ ticket\ benefit\ package|a\ kujawiak\ ticket\ benefit\ packages|a\ kujawiak\ ticket\ benefits\ plan|a\ kujawiak\ ticket\ benefits\ package|a\ kujawiak\ ticket\ benefit\ perk|a\ kujawiak\ ticket\ benefit\ scheme|a\ kujawiak\ ticket\ benefit\ policy|the\ kujawiak\ ticket\ benefit\ plan|the\ kujawiak\ ticket\ benefit\ package|the\ kujawiak\ ticket\ benefits\ plan|the\ kujawiak\ ticket\ benefits\ package|the\ kujawiak\ ticket\ benefit\ perk|the\ kujawiak\ ticket\ benefit\ scheme|kujawiak\ ticket\ benefit\ today|kujawiak\ ticket\ benefits\ today|kujawiak\ ticket\ benefit\ now|kujawiak\ ticket\ benefits\ now|kujawiak\ ticket\ benefit\ plan\ today|kujawiak\ ticket\ benefit\ program\ today|kujawiak\ ticket\ benefit\ of\ \$400|kujawiak\ ticket\ benefits\ of\ \$400|kujawiak\ ticket\ benefit\ worth\ \$400|kujawiak\ ticket\ benefits\ worth\ \$400|kujawiak\ ticket\ benefit\ up\ to\ \$400|kujawiak\ ticket\ benefits\ up\ to\ \$400|kujawiak\ ticket\ benefit\ of\ \$600|kujawiak\ ticket\ benefits\ of\ \$600|kujawiak\ ticket\ benefit\ worth\ \$600|kujawiak\ ticket\ benefits\ worth\ \$600|kujawiak\ ticket\ benefit\ up\ to\ \$600|kujawiak\ ticket\ benefits\ up\ to\ \$600|kujawiak\ ticket\ benefit\ of\ \$800|kujawiak\ ticket\ benefits\ of\ \$800|kujawiak\ ticket\ benefit\ worth\ \$800|kujawiak\ ticket\ benefits\ worth\ \$800|kujawiak\ ticket\ benefit\ up\ to\ \$800|kujawiak\ ticket\ benefits\ up\ to\ \$800|kujawiak\ ticket\ benefit\ for\ dads|kujawiak\ ticket\ benefits\ for\ dads|kujawiak\ ticket\ benefit\ for\ fathers|kujawiak\ ticket\ benefits\ for\ fathers|kujawiak\ ticket\ benefits\ for\ parents|kujawiak\ ticket\ benefit\ for\ crew|kujawiak\ ticket\ benefits\ for\ crew|kujawiak\ ticket\ benefit\ for\ aides|kujawiak\ ticket\ benefits\ for\ aides|kujawiak\ ticket\ benefit\ for\ temps|kujawiak\ ticket\ benefits\ for\ temps|kujawiak\ ticket\ benefit\ for\ helpers|kujawiak\ ticket\ benefits\ for\ helpers|kujawiak\ ticket\ benefit\ for\ apprentices|kujawiak\ ticket\ benefits\ for\ apprentices|kujawiak\ ticket\ benefit\ for\ applicants|kujawiak\ ticket\ benefits\ for\ applicants|kujawiak\ ticket\ benefit\ for\ candidates|kujawiak\ ticket\ benefits\ for\ candidates|kujawiak\ ticket\ benefit\ for\ executives|kujawiak\ ticket\ benefits\ for\ executives|kujawiak\ ticket\ benefit\ bonus|kujawiak\ ticket\ benefits\ bonus|kujawiak\ ticket\ benefit\ grant|kujawiak\ ticket\ benefits\ grant|kujawiak\ ticket\ benefit\ points|kujawiak\ ticket\ benefits\ points|kujawiak\ ticket\ benefit\ reward|kujawiak\ ticket\ benefits\ reward|kujawiak\ ticket\ benefit\ coverage|kujawiak\ ticket\ benefits\ coverage|kujawiak\ ticket\ benefit\ fund|kujawiak\ ticket\ benefits\ fund|kujawiak\ ticket\ benefit\ support|kujawiak\ ticket\ benefits\ support|additional\ kujawiak\ ticket\ benefit|additional\ kujawiak\ ticket\ benefits|extra\ kujawiak\ ticket\ benefit|extra\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ \$400|kujawiak\ ticket\ benefits\ \$400|kujawiak\ ticket\ benefit\ \$600|kujawiak\ ticket\ benefits\ \$600|kujawiak\ ticket\ benefit\ \$800|kujawiak\ ticket\ benefits\ \$800|kujawiak\ ticket\ benefit\ \$900|kujawiak\ ticket\ benefits\ \$900|kujawiak\ ticket\ benefit\ of\ \$900|kujawiak\ ticket\ benefits\ of\ \$900|kujawiak\ ticket\ benefit\ worth\ \$900|kujawiak\ ticket\ benefits\ worth\ \$900|kujawiak\ ticket\ benefit\ up\ to\ \$900|kujawiak\ ticket\ benefits\ up\ to\ \$900|kujawiak\ ticket\ benefit\ for\ moms|kujawiak\ ticket\ benefits\ for\ moms|kujawiak\ ticket\ benefit\ for\ mothers|kujawiak\ ticket\ benefits\ for\ mothers|kujawiak\ ticket\ benefit\ for\ kids|kujawiak\ ticket\ benefits\ for\ kids|kujawiak\ ticket\ benefit\ for\ children|kujawiak\ ticket\ benefits\ for\ children|kujawiak\ ticket\ benefit\ for\ seniors|kujawiak\ ticket\ benefits\ for\ seniors|kujawiak\ ticket\ benefit\ for\ retirees|kujawiak\ ticket\ benefits\ for\ retirees|kujawiak\ ticket\ benefit\ for\ veterans|kujawiak\ ticket\ benefits\ for\ veterans|kujawiak\ ticket\ benefit\ for\ spouses|kujawiak\ ticket\ benefits\ for\ spouses|kujawiak\ ticket\ benefit\ for\ partners|kujawiak\ ticket\ benefits\ for\ partners|kujawiak\ ticket\ benefit\ for\ families|kujawiak\ ticket\ benefits\ for\ families|kujawiak\ ticket\ benefit\ for\ dependents|kujawiak\ ticket\ benefits\ for\ dependents|kujawiak\ ticket\ benefit\ card|kujawiak\ ticket\ benefits\ card|kujawiak\ ticket\ benefit\ pass|kujawiak\ ticket\ benefits\ pass|kujawiak\ ticket\ benefit\ access|kujawiak\ ticket\ benefits\ access|kujawiak\ ticket\ benefit\ entry|kujawiak\ ticket\ benefits\ entry|kujawiak\ ticket\ benefit\ \$1000|kujawiak\ ticket\ benefits\ \$1000|kujawiak\ ticket\ benefit\ worth\ \$1000|kujawiak\ ticket\ benefits\ worth\ \$1000|kujawiak\ ticket\ benefit\ up\ to\ \$1000|kujawiak\ ticket\ benefits\ up\ to\ \$1000|kujawiak\ ticket\ benefit\ \$125|kujawiak\ ticket\ benefits\ \$125|kujawiak\ ticket\ benefit\ \$175|kujawiak\ ticket\ benefits\ \$175|kujawiak\ ticket\ benefit\ for\ grandparents|kujawiak\ ticket\ benefits\ for\ grandparents|kujawiak\ ticket\ benefit\ for\ toddlers|kujawiak\ ticket\ benefits\ for\ toddlers|kujawiak\ ticket\ benefit\ for\ infants|kujawiak\ ticket\ benefits\ for\ infants|kujawiak\ ticket\ benefit\ for\ babies|kujawiak\ ticket\ benefits\ for\ babies|kujawiak\ ticket\ benefit\ for\ teens|kujawiak\ ticket\ benefits\ for\ teens|kujawiak\ ticket\ benefit\ for\ teenagers|kujawiak\ ticket\ benefits\ for\ teenagers|kujawiak\ ticket\ benefit\ for\ adults|kujawiak\ ticket\ benefits\ for\ adults|kujawiak\ ticket\ benefit\ for\ women|kujawiak\ ticket\ benefits\ for\ women|kujawiak\ ticket\ benefit\ for\ men|kujawiak\ ticket\ benefits\ for\ men|kujawiak\ ticket\ benefit\ for\ girls|kujawiak\ ticket\ benefits\ for\ girls|kujawiak\ ticket\ benefit\ for\ boys|kujawiak\ ticket\ benefits\ for\ boys|kujawiak\ ticket\ benefit\ ticket|kujawiak\ ticket\ benefits\ ticket|kujawiak\ ticket\ benefits\ voucher|kujawiak\ ticket\ benefit\ membership|kujawiak\ ticket\ benefits\ membership|kujawiak\ ticket\ benefit\ subscription|kujawiak\ ticket\ benefits\ subscription|kujawiak\ ticket\ benefit\ \$1500|kujawiak\ ticket\ benefits\ \$1500|kujawiak\ ticket\ benefit\ worth\ \$1500|kujawiak\ ticket\ benefits\ worth\ \$1500|kujawiak\ ticket\ benefit\ up\ to\ \$1500|kujawiak\ ticket\ benefits\ up\ to\ \$1500|kujawiak\ ticket\ benefit\ \$225|kujawiak\ ticket\ benefits\ \$225|kujawiak\ ticket\ benefit\ \$275|kujawiak\ ticket\ benefits\ \$275|kujawiak\ ticket\ benefit\ is\ included|kujawiak\ ticket\ benefits\ are\ included|kujawiak\ ticket\ benefit\ is\ provided|kujawiak\ ticket\ benefits\ are\ provided|kujawiak\ ticket\ benefit\ \-\ included|kujawiak\ ticket\ benefits\ \-\ included|kujawiak\ ticket\ benefit\ \-\ provided|kujawiak\ ticket\ benefits\ \-\ provided|a\ monthly\ kujawiak\ ticket\ benefit|a\ monthly\ kujawiak\ ticket\ benefits|the\ monthly\ kujawiak\ ticket\ benefit|kujawiak\ ticket\ benefit\ per\ month|kujawiak\ ticket\ benefits\ per\ month|kujawiak\ ticket\ benefit\ per\ year|kujawiak\ ticket\ benefits\ per\ year|kujawiak\ ticket\ benefit\ \(worth\ \$100\)|kujawiak\ ticket\ benefits\ \(worth\ \$100\)|kujawiak\ ticket\ benefit\ \&\ more|kujawiak\ ticket\ benefits\ \&\ more|kujawiak\ ticket\ benefit\ from\ day\ one|kujawiak\ ticket\ benefits\ from\ day\ one|kujawiak\ ticket\ benefit\ for\ every\ employee|kujawiak\ ticket\ benefits\ for\ every\ employee|kujawiak\ ticket\ benefit\ for\ each\ employee|kujawiak\ ticket\ benefits\ for\ each\ employee|kujawiak\ ticket\ benefit\ for\ every\ worker|kujawiak\ ticket\ benefits\ for\ every\ worker|kujawiak\ ticket\ benefit\ for\ each\ worker|kujawiak\ ticket\ benefits\ for\ each\ worker|kujawiak\ ticket\ benefit\ for\ employee|kujawiak\ ticket\ benefits\ for\ employee|kujawiak\ ticket\ benefit\ for\ worker|kujawiak\ ticket\ benefits\ for\ worker|kujawiak\ ticket\ benefit\ for\ all\ the\ staff|kujawiak\ ticket\ benefits\ for\ all\ the\ staff|kujawiak\ ticket\ benefit\ for\ all\ the\ employees|kujawiak\ ticket\ benefits\ for\ all\ the\ employees|kujawiak\ ticket\ benefit\ perks|kujawiak\ ticket\ benefits\ perks|kujawiak\ ticket\ benefit\ weekly|kujawiak\ ticket\ benefits\ weekly|kujawiak\ ticket\ benefit\ \$700|kujawiak\ ticket\ benefits\ \$700|kujawiak\ ticket\ benefit\ \$500|kujawiak\ ticket\ benefits\ \$500|kujawiak\ ticket\ benefit\ worth\ \$950|kujawiak\ ticket\ benefits\ worth\ \$950|kujawiak\ ticket\ benefit\ worth\ \$700|kujawiak\ ticket\ benefits\ worth\ \$700|kujawiak\ ticket\ benefit\ up\ to\ \$700|kujawiak\ ticket\ benefits\ up\ to\ \$700|kujawiak\ ticket\ benefit\ for\ sons|kujawiak\ ticket\ benefits\ for\ sons|kujawiak\ ticket\ benefit\ for\ daughters|kujawiak\ ticket\ benefits\ for\ daughters|kujawiak\ ticket\ benefit\ for\ siblings|kujawiak\ ticket\ benefits\ for\ siblings|kujawiak\ ticket\ benefit\ for\ brothers|kujawiak\ ticket\ benefits\ for\ brothers|kujawiak\ ticket\ benefit\ for\ sisters|kujawiak\ ticket\ benefits\ for\ sisters|kujawiak\ ticket\ benefit\ for\ husbands|kujawiak\ ticket\ benefits\ for\ husbands|kujawiak\ ticket\ benefit\ for\ wives|kujawiak\ ticket\ benefits\ for\ wives|kujawiak\ ticket\ benefit\ for\ grandchildren|kujawiak\ ticket\ benefits\ for\ grandchildren|kujawiak\ ticket\ benefit\ for\ nieces|kujawiak\ ticket\ benefits\ for\ nieces|kujawiak\ ticket\ benefit\ for\ nephews|kujawiak\ ticket\ benefits\ for\ nephews|kujawiak\ ticket\ benefit\ for\ uncles|kujawiak\ ticket\ benefits\ for\ uncles|kujawiak\ ticket\ benefit\ for\ aunts|kujawiak\ ticket\ benefits\ for\ aunts|kujawiak\ ticket\ benefit\ for\ cousins|kujawiak\ ticket\ benefits\ for\ cousins|kujawiak\ ticket\ benefit\ wallet|kujawiak\ ticket\ benefits\ wallet|kujawiak\ ticket\ benefit\ gift|kujawiak\ ticket\ benefits\ gift|kujawiak\ ticket\ benefit\ coupon|kujawiak\ ticket\ benefits\ coupon|kujawiak\ ticket\ benefit\ deal|kujawiak\ ticket\ benefits\ deal|kujawiak\ ticket\ benefit\ credit\ card|kujawiak\ ticket\ benefits\ credit\ card|kujawiak\ ticket\ benefit\ gift\ card|kujawiak\ ticket\ benefits\ gift\ card|kujawiak\ ticket\ benefit\ \$2000|kujawiak\ ticket\ benefits\ \$2000|kujawiak\ ticket\ benefit\ worth\ \$2000|kujawiak\ ticket\ benefits\ worth\ \$2000|kujawiak\ ticket\ benefit\ up\ to\ \$2000|kujawiak\ ticket\ benefits\ up\ to\ \$2000|kujawiak\ ticket\ benefit\ \$325|kujawiak\ ticket\ benefits\ \$325|kujawiak\ ticket\ benefit\ \$375|kujawiak\ ticket\ benefits\ \$375|kujawiak\ ticket\ benefit…|kujawiak\ ticket\ benefits…|kujawiak\ ticket\ benefit\ …|kujawiak\ ticket\ benefits\ …|kujawiak\ ticket\ benefit\-|kujawiak\ ticket\ benefits\-|kujawiak\ ticket\ benefit\ \-|kujawiak\ ticket\ benefits\ \-|kujawiak\ ticket\ benefit–|kujawiak\ ticket\ benefits–|kujawiak\ ticket\ benefit—|kujawiak\ ticket\ benefits—|kujawiak\ ticket\ benefit\ wallet\ for\ employees|kujawiak\ ticket\ benefits\ wallet\ for\ employees|kujawiak\ ticket\ benefit\ wallet\ for\ staff|kujawiak\ ticket\ benefits\ wallet\ for\ staff|kujawiak\ ticket\ benefit\ for\ in\-laws|kujawiak\ ticket\ benefits\ for\ in\-laws|kujawiak\ ticket\ benefit\ for\ stepchildren|kujawiak\ ticket\ benefits\ for\ stepchildren|kujawiak\ ticket\ benefit\ for\ stepkids|kujawiak\ ticket\ benefits\ for\ stepkids|kujawiak\ ticket\ benefit\ for\ foster\ children|kujawiak\ ticket\ benefits\ for\ foster\ children|kujawiak\ ticket\ benefit\ for\ adopted\ children|kujawiak\ ticket\ benefits\ for\ adopted\ children|kujawiak\ ticket\ benefit\ for\ godchildren|kujawiak\ ticket\ benefits\ for\ godchildren|kujawiak\ ticket\ benefit\ for\ grandsons|kujawiak\ ticket\ benefits\ for\ grandsons|kujawiak\ ticket\ benefit\ for\ granddaughters|kujawiak\ ticket\ benefits\ for\ granddaughters|kujawiak\ ticket\ benefit\ for\ great\-grandchildren|kujawiak\ ticket\ benefits\ for\ great\-grandchildren|kujawiak\ ticket\ benefit\ for\ parents\-in\-law|kujawiak\ ticket\ benefits\ for\ parents\-in\-law|kujawiak\ ticket\ benefit\ for\ mothers\-in\-law|kujawiak\ ticket\ benefits\ for\ mothers\-in\-law|kujawiak\ ticket\ benefit\ for\ fathers\-in\-law|kujawiak\ ticket\ benefits\ for\ fathers\-in\-law|kujawiak\ ticket\ benefit\ for\ sisters\-in\-law|kujawiak\ ticket\ benefits\ for\ sisters\-in\-law|kujawiak\ ticket\ benefit\ for\ brothers\-in\-law|kujawiak\ ticket\ benefits\ for\ brothers\-in\-law|kujawiak\ ticket\ benefit\ check|kujawiak\ ticket\ benefits\ check|kujawiak\ ticket\ benefit\ payout|kujawiak\ ticket\ benefits\ payout|kujawiak\ ticket\ benefit\ app|kujawiak\ ticket\ benefits\ app|kujawiak\ ticket\ benefit\ portal|kujawiak\ ticket\ benefits\ portal|kujawiak\ ticket\ benefit\ account|kujawiak\ ticket\ benefits\ account|kujawiak\ ticket\ benefit\ balance|kujawiak\ ticket\ benefits\ balance|kujawiak\ ticket\ benefit\ \$2500|kujawiak\ ticket\ benefits\ \$2500|kujawiak\ ticket\ benefit\ worth\ \$2500|kujawiak\ ticket\ benefits\ worth\ \$2500|kujawiak\ ticket\ benefit\ up\ to\ \$2500|kujawiak\ ticket\ benefits\ up\ to\ \$2500|kujawiak\ ticket\ benefit\ \$100|kujawiak\ ticket\ benefits\ \$100|kujawiak\ ticket\ benefit\ \$425|kujawiak\ ticket\ benefits\ \$425|kujawiak\ ticket\ benefit\ \$475|kujawiak\ ticket\ benefits\ \$475|kujawiak\ ticket\ benefit\ each\ month|kujawiak\ ticket\ benefits\ each\ month|kujawiak\ ticket\ benefit\ every\ month|kujawiak\ ticket\ benefits\ every\ month|kujawiak\ ticket\ benefit\ each\ year|kujawiak\ ticket\ benefits\ each\ year|kujawiak\ ticket\ benefit\ every\ year|kujawiak\ ticket\ benefits\ every\ year|kujawiak\ ticket\ benefit\ each\ week|kujawiak\ ticket\ benefits\ each\ week|kujawiak\ ticket\ benefit\ every\ week|kujawiak\ ticket\ benefits\ every\ week|kujawiak\ ticket\ benefit\ each\ day|kujawiak\ ticket\ benefits\ each\ day|kujawiak\ ticket\ benefit\ every\ day|kujawiak\ ticket\ benefits\ every\ day|kujawiak\ ticket\ benefit\ per\ week|kujawiak\ ticket\ benefits\ per\ week|kujawiak\ ticket\ benefit\ per\ day|kujawiak\ ticket\ benefits\ per\ day|kujawiak\ ticket\ benefit;|kujawiak\ ticket\ benefits;|kujawiak\ ticket\ benefit,|kujawiak\ ticket\ benefits,|kujawiak\ ticket\ benefit\ check\ for\ employees|kujawiak\ ticket\ benefits\ check\ for\ employees|kujawiak\ ticket\ benefit\ account\ for\ staff|kujawiak\ ticket\ benefits\ account\ for\ staff|free\ kujawiak\ ticket\ benefits\ for\ all\ staff|free\ kujawiak\ ticket\ benefit\ for\ all\ employees|free\ kujawiak\ ticket\ benefits\ for\ all\ employees|free\ kujawiak\ ticket\ benefits\ for\ team|free\ kujawiak\ ticket\ benefit\ for\ volunteers|free\ kujawiak\ ticket\ benefits\ for\ volunteers|free\ kujawiak\ ticket\ benefit\ for\ workers|free\ kujawiak\ ticket\ benefits\ for\ workers|free\ kujawiak\ ticket\ benefit\ for\ everyone|free\ kujawiak\ ticket\ benefits\ for\ everyone|free\ kujawiak\ ticket\ benefit\ for\ team\ members|free\ kujawiak\ ticket\ benefits\ for\ team\ members|free\ kujawiak\ ticket\ benefit\ for\ colleagues|free\ kujawiak\ ticket\ benefits\ for\ colleagues|includes\ kujawiak\ ticket\ benefit\ for\ staff|includes\ kujawiak\ ticket\ benefits\ for\ staff|includes\ kujawiak\ ticket\ benefit\ for\ employees|includes\ kujawiak\ ticket\ benefits\ for\ employees|includes\ kujawiak\ ticket\ benefit\ for\ all\ staff|includes\ kujawiak\ ticket\ benefits\ for\ all\ staff|includes\ kujawiak\ ticket\ benefit\ for\ all\ employees|includes\ kujawiak\ ticket\ benefits\ for\ all\ employees|includes\ kujawiak\ ticket\ benefit\ for\ team|includes\ kujawiak\ ticket\ benefits\ for\ team|includes\ kujawiak\ ticket\ benefit\ for\ volunteers|includes\ kujawiak\ ticket\ benefits\ for\ volunteers|includes\ kujawiak\ ticket\ benefit\ for\ workers|includes\ kujawiak\ ticket\ benefits\ for\ workers|includes\ kujawiak\ ticket\ benefit\ for\ everyone|includes\ kujawiak\ ticket\ benefits\ for\ everyone|includes\ kujawiak\ ticket\ benefit\ for\ team\ members|includes\ kujawiak\ ticket\ benefits\ for\ team\ members|includes\ kujawiak\ ticket\ benefit\ for\ colleagues|includes\ kujawiak\ ticket\ benefits\ for\ colleagues|with\ kujawiak\ ticket\ benefit\ for\ staff|with\ kujawiak\ ticket\ benefits\ for\ staff|with\ kujawiak\ ticket\ benefit\ for\ employees|with\ kujawiak\ ticket\ benefits\ for\ employees|with\ kujawiak\ ticket\ benefit\ for\ all\ staff|with\ kujawiak\ ticket\ benefits\ for\ all\ staff|with\ kujawiak\ ticket\ benefit\ for\ all\ employees|with\ kujawiak\ ticket\ benefits\ for\ all\ employees|with\ kujawiak\ ticket\ benefit\ for\ team|with\ kujawiak\ ticket\ benefits\ for\ team|with\ kujawiak\ ticket\ benefit\ for\ volunteers|with\ kujawiak\ ticket\ benefits\ for\ volunteers|with\ kujawiak\ ticket\ benefit\ for\ workers|with\ kujawiak\ ticket\ benefits\ for\ workers|with\ kujawiak\ ticket\ benefit\ for\ everyone|with\ kujawiak\ ticket\ benefits\ for\ everyone|with\ kujawiak\ ticket\ benefit\ for\ team\ members|with\ kujawiak\ ticket\ benefits\ for\ team\ members|with\ kujawiak\ ticket\ benefit\ for\ colleagues|with\ kujawiak\ ticket\ benefits\ for\ colleagues|our\ kujawiak\ ticket\ benefits\ for\ employees|our\ kujawiak\ ticket\ benefit\ for\ all\ staff|our\ kujawiak\ ticket\ benefits\ for\ all\ staff|our\ kujawiak\ ticket\ benefit\ for\ all\ employees|our\ kujawiak\ ticket\ benefits\ for\ all\ employees|our\ kujawiak\ ticket\ benefits\ for\ team|our\ kujawiak\ ticket\ benefit\ for\ volunteers|our\ kujawiak\ ticket\ benefits\ for\ volunteers|our\ kujawiak\ ticket\ benefit\ for\ workers|our\ kujawiak\ ticket\ benefits\ for\ workers|our\ kujawiak\ ticket\ benefit\ for\ everyone|our\ kujawiak\ ticket\ benefits\ for\ everyone|our\ kujawiak\ ticket\ benefit\ for\ team\ members|our\ kujawiak\ ticket\ benefits\ for\ team\ members|our\ kujawiak\ ticket\ benefit\ for\ colleagues|our\ kujawiak\ ticket\ benefits\ for\ colleagues|your\ kujawiak\ ticket\ benefits\ for\ staff|your\ kujawiak\ ticket\ benefit\ for\ employees|your\ kujawiak\ ticket\ benefits\ for\ employees|your\ kujawiak\ ticket\ benefit\ for\ all\ staff|your\ kujawiak\ ticket\ benefits\ for\ all\ staff|your\ kujawiak\ ticket\ benefit\ for\ all\ employees|your\ kujawiak\ ticket\ benefits\ for\ all\ employees|your\ kujawiak\ ticket\ benefit\ for\ team|your\ kujawiak\ ticket\ benefits\ for\ team|your\ kujawiak\ ticket\ benefit\ for\ volunteers|your\ kujawiak\ ticket\ benefits\ for\ volunteers|your\ kujawiak\ ticket\ benefit\ for\ workers|your\ kujawiak\ ticket\ benefits\ for\ workers|your\ kujawiak\ ticket\ benefit\ for\ everyone|your\ kujawiak\ ticket\ benefits\ for\ everyone|your\ kujawiak\ ticket\ benefit\ for\ team\ members|your\ kujawiak\ ticket\ benefits\ for\ team\ members|your\ kujawiak\ ticket\ benefit\ for\ colleagues|your\ kujawiak\ ticket\ benefits\ for\ colleagues|kujawiak\ ticket\ benefit\ for\ widows|kujawiak\ ticket\ benefits\ for\ widows|kujawiak\ ticket\ benefit\ for\ widowers|kujawiak\ ticket\ benefits\ for\ widowers|kujawiak\ ticket\ benefit\ for\ orphans|kujawiak\ ticket\ benefits\ for\ orphans|kujawiak\ ticket\ benefit\ for\ foster\ parents|kujawiak\ ticket\ benefits\ for\ foster\ parents|kujawiak\ ticket\ benefit\ for\ single\ parents|kujawiak\ ticket\ benefits\ for\ single\ parents|kujawiak\ ticket\ benefit\ for\ new\ parents|kujawiak\ ticket\ benefits\ for\ new\ parents|kujawiak\ ticket\ benefit\ for\ expecting\ mothers|kujawiak\ ticket\ benefits\ for\ expecting\ mothers|kujawiak\ ticket\ benefit\ for\ pregnant\ women|kujawiak\ ticket\ benefits\ for\ pregnant\ women|kujawiak\ ticket\ benefit\ helpline|kujawiak\ ticket\ benefits\ helpline|kujawiak\ ticket\ benefit\ hotline|kujawiak\ ticket\ benefits\ hotline|kujawiak\ ticket\ benefit\ center|kujawiak\ ticket\ benefits\ center|kujawiak\ ticket\ benefit\ centre|kujawiak\ ticket\ benefits\ centre|kujawiak\ ticket\ benefit\ office|kujawiak\ ticket\ benefits\ office|kujawiak\ ticket\ benefit\ desk|kujawiak\ ticket\ benefits\ desk|kujawiak\ ticket\ benefit\ line|kujawiak\ ticket\ benefits\ line|kujawiak\ ticket\ benefit\ \$3000|kujawiak\ ticket\ benefits\ \$3000|kujawiak\ ticket\ benefit\ worth\ \$3000|kujawiak\ ticket\ benefits\ worth\ \$3000|kujawiak\ ticket\ benefit\ up\ to\ \$3000|kujawiak\ ticket\ benefits\ up\ to\ \$3000|kujawiak\ ticket\ benefit\ \$525|kujawiak\ ticket\ benefits\ \$525|kujawiak\ ticket\ benefit\ \$575|kujawiak\ ticket\ benefits\ \$575|kujawiak\ ticket\ benefit\ twice\ a\ month|kujawiak\ ticket\ benefits\ twice\ a\ month|kujawiak\ ticket\ benefit\ twice\ a\ year|kujawiak\ ticket\ benefits\ twice\ a\ year|kujawiak\ ticket\ benefit\ once\ a\ month|kujawiak\ ticket\ benefits\ once\ a\ month|kujawiak\ ticket\ benefit\ once\ a\ year|kujawiak\ ticket\ benefits\ once\ a\ year|kujawiak\ ticket\ benefit\.\.|kujawiak\ ticket\ benefits\.\.|free\ kujawiak\-ticket\ benefit|free\ kujawiak\-ticket\ benefits|includes\ kujawiak\-ticket\ benefit|includes\ kujawiak\-ticket\ benefits|with\ kujawiak\-ticket\ benefit|with\ kujawiak\-ticket\ benefits|our\ kujawiak\-ticket\ benefit|our\ kujawiak\-ticket\ benefits|your\ kujawiak\-ticket\ benefit|your\ kujawiak\-ticket\ benefits|a\ kujawiak\-ticket\ benefits|the\ kujawiak\-ticket\ benefit|monthly\ kujawiak\-ticket\ benefit|monthly\ kujawiak\-ticket\ benefits|annual\ kujawiak\-ticket\ benefit|annual\ kujawiak\-ticket\ benefits|generous\ kujawiak\-ticket\ benefit|generous\ kujawiak\-ticket\ benefits|paid\ kujawiak\-ticket\ benefit|paid\ kujawiak\-ticket\ benefits|kujawiak\-ticket\ benefits\ for\ employees|kujawiak\-ticket\ benefits\ for\ all\ staff|kujawiak\-ticket\ benefits\ for\ all\ employees|kujawiak\-ticket\ benefits\ for\ team|kujawiak\-ticket\ benefit\ for\ volunteers|kujawiak\-ticket\ benefits\ for\ volunteers|kujawiak\-ticket\ benefit\ for\ workers|kujawiak\-ticket\ benefits\ for\ workers|kujawiak\-ticket\ benefit\ for\ everyone|kujawiak\-ticket\ benefits\ for\ everyone|kujawiak\-ticket\ benefit\ for\ team\ members|kujawiak\-ticket\ benefits\ for\ team\ members|kujawiak\-ticket\ benefit\ for\ colleagues|kujawiak\-ticket\ benefits\ for\ colleagues|kujawiak\-ticket\ benefit\ for\ contractors|kujawiak\-ticket\ benefits\ for\ contractors|kujawiak\-ticket\ benefit\ for\ interns|kujawiak\-ticket\ benefits\ for\ interns|kujawiak\-ticket\ benefit\ package|kujawiak\-ticket\ benefits\ package|kujawiak\-ticket\ benefit\ scheme|kujawiak\-ticket\ benefits\ scheme|kujawiak\-ticket\ benefit\ policy|kujawiak\-ticket\ benefits\ policy|kujawiak\-ticket\ benefit\ perk|kujawiak\-ticket\ benefits\ perk|kujawiak\-ticket\ benefit\ options|kujawiak\-ticket\ benefits\ options|kujawiak\ ticket\ benefit\ \$3500|kujawiak\ ticket\ benefits\ \$3500|kujawiak\ ticket\ benefit\ worth\ \$3500|kujawiak\ ticket\ benefits\ worth\ \$3500|kujawiak\ ticket\ benefit\ up\ to\ \$3500|kujawiak\ ticket\ benefits\ up\ to\ \$3500|kujawiak\ ticket\ benefit\ \$625|kujawiak\ ticket\ benefits\ \$625|kujawiak\ ticket\ benefit\ \$675|kujawiak\ ticket\ benefits\ \$675|kujawiak\ ticket\ benefit\ for\ stepparents|kujawiak\ ticket\ benefits\ for\ stepparents|kujawiak\ ticket\ benefit\ for\ stepmothers|kujawiak\ ticket\ benefits\ for\ stepmothers|kujawiak\ ticket\ benefit\ for\ stepfathers|kujawiak\ ticket\ benefits\ for\ stepfathers|kujawiak\ ticket\ benefit\ for\ godparents|kujawiak\ ticket\ benefits\ for\ godparents|kujawiak\ ticket\ benefit\ for\ godmothers|kujawiak\ ticket\ benefits\ for\ godmothers|kujawiak\ ticket\ benefit\ for\ godfathers|kujawiak\ ticket\ benefits\ for\ godfathers|kujawiak\ ticket\ benefit\ for\ boyfriends|kujawiak\ ticket\ benefits\ for\ boyfriends|kujawiak\ ticket\ benefit\ for\ girlfriends|kujawiak\ ticket\ benefits\ for\ girlfriends|kujawiak\ ticket\ benefit\ marketplace|kujawiak\ ticket\ benefits\ marketplace|kujawiak\ ticket\ benefit\ store|kujawiak\ ticket\ benefits\ store|kujawiak\ ticket\ benefit\ shop|kujawiak\ ticket\ benefits\ shop|kujawiak\ ticket\ benefit\ catalog|kujawiak\ ticket\ benefits\ catalog|kujawiak\ ticket\ benefit\ catalogue|kujawiak\ ticket\ benefits\ catalogue|kujawiak\ ticket\ benefit\ directory|kujawiak\ ticket\ benefits\ directory|kujawiak\ ticket\ benefit\ guide|kujawiak\ ticket\ benefits\ guide|kujawiak\ ticket\ benefit\ handbook|kujawiak\ ticket\ benefits\ handbook|kujawiak\ ticket\ benefit\ every\ other\ month|kujawiak\ ticket\ benefits\ every\ other\ month|kujawiak\ ticket\ benefit\ every\ other\ year|kujawiak\ ticket\ benefits\ every\ other\ year|kujawiak\ ticket\ benefit\ every\ other\ week|kujawiak\ ticket\ benefits\ every\ other\ week|kujawiak\ ticket\ benefit\ twice\ weekly|kujawiak\ ticket\ benefits\ twice\ weekly|kujawiak\ ticket\ benefit\ twice\ monthly|kujawiak\ ticket\ benefits\ twice\ monthly|kujawiak\ ticket\ benefit\ twice\ yearly|kujawiak\ ticket\ benefits\ twice\ yearly|kujawiak\ ticket\ benefit\ once\ weekly|kujawiak\ ticket\ benefits\ once\ weekly|kujawiak\ ticket\ benefits\.\.\.|"kujawiak\ ticket\ benefit"|"kujawiak\ ticket\ benefits"|'kujawiak\ ticket\ benefit'|'kujawiak\ ticket\ benefits'|“kujawiak\ ticket\ benefit”|“kujawiak\ ticket\ benefits”|‘kujawiak\ ticket\ benefit’|‘kujawiak\ ticket\ benefits’|\[kujawiak\ ticket\ benefit\]|\[kujawiak\ ticket\ benefits\]|\{kujawiak\ ticket\ benefit\}|\{kujawiak\ ticket\ benefits\}|«kujawiak\ ticket\ benefit»|«kujawiak\ ticket\ benefits»|\(kujawiak\ ticket\ benefit|\(kujawiak\ ticket\ benefits|\[kujawiak\ ticket\ benefit|\[kujawiak\ ticket\ benefits|kujawiak​\ ticket\ benefit|kujawiak​\ ticket\ benefits|kujawiak\ ticket\ bene​fit|kujawiak\ ticket\ bene​fits|kujawiak‌\ ticket\ benefit|kujawiak‌\ ticket\ benefits|kujawiak\ ticket\ bene‌fit|kujawiak\ ticket\ bene‌fits|kujawiak‍\ ticket\ benefit|kujawiak‍\ ticket\ benefits|kujawiak\ ticket\ bene‍fit|kujawiak\ ticket\ bene‍fits|kujawiak­\ ticket\ benefit|kujawiak­\ ticket\ benefits|kujawiak\ ticket\ bene­fit|kujawiak\ ticket\ bene­fits|kujawiak⁠\ ticket\ benefit|kujawiak⁠\ ticket\ benefits|kujawiak\ ticket\ bene⁠fit|kujawiak\ ticket\ bene⁠fits|kujawiak﻿\ ticket\ benefit|kujawiak﻿\ ticket\ benefits|kujawiak\ ticket\ bene﻿fit|kujawiak\ ticket\ bene﻿fits|kujawiak\ ticket\ benefit\ \&\ perks|kujawiak\ ticket\ benefits\ \&\ perks|kujawiak\ ticket\ benefit\ \+\ perks|kujawiak\ ticket\ benefits\ \+\ perks|kujawiak\ ticket\ benefit\ \&\ benefits|kujawiak\ ticket\ benefits\ \&\ benefits|kujawiak\ ticket\ benefit\ \+\ benefits|kujawiak\ ticket\ benefits\ \+\ benefits|kujawiak\ ticket\ benefit\ \&\ extras|kujawiak\ ticket\ benefits\ \&\ extras|kujawiak\ ticket\ benefit\ \+\ extras|kujawiak\ ticket\ benefits\ \+\ extras|plus\ kujawiak\ ticket\ benefit|plus\ kujawiak\ ticket\ benefits|plus\ kujawiak\ ticket\ benefit\ program|plus\ kujawiak\ ticket\ benefits\ program|also\ kujawiak\ ticket\ benefit|also\ kujawiak\ ticket\ benefits|also\ kujawiak\ ticket\ benefit\ program|also\ kujawiak\ ticket\ benefits\ program|our\ kujawiak\ ticket\ benefit\ scheme|our\ kujawiak\ ticket\ benefits\ scheme|our\ kujawiak\ ticket\ benefit\ perk|our\ kujawiak\ ticket\ benefits\ perk|your\ kujawiak\ ticket\ benefits\ program|your\ kujawiak\ ticket\ benefits\ plan|your\ kujawiak\ ticket\ benefit\ package|your\ kujawiak\ ticket\ benefits\ package|your\ kujawiak\ ticket\ benefit\ scheme|your\ kujawiak\ ticket\ benefits\ scheme|your\ kujawiak\ ticket\ benefit\ perk|your\ kujawiak\ ticket\ benefits\ perk|the\ kujawiak\ ticket\ benefits\ program|the\ kujawiak\ ticket\ benefits\ scheme|the\ kujawiak\ ticket\ benefits\ perk|a\ kujawiak\ ticket\ benefits\ scheme|a\ kujawiak\ ticket\ benefits\ perk|free\ kujawiak\ ticket\ benefit\ package|free\ kujawiak\ ticket\ benefits\ package|free\ kujawiak\ ticket\ benefit\ scheme|free\ kujawiak\ ticket\ benefits\ scheme|free\ kujawiak\ ticket\ benefit\ perk|free\ kujawiak\ ticket\ benefits\ perk|staff\ kujawiak\ ticket\ benefits\ program|staff\ kujawiak\ ticket\ benefit\ plan|staff\ kujawiak\ ticket\ benefits\ plan|staff\ kujawiak\ ticket\ benefit\ package|staff\ kujawiak\ ticket\ benefits\ package|staff\ kujawiak\ ticket\ benefit\ scheme|staff\ kujawiak\ ticket\ benefits\ scheme|staff\ kujawiak\ ticket\ benefit\ perk|staff\ kujawiak\ ticket\ benefits\ perk|employee\ kujawiak\ ticket\ benefits\ plan|employee\ kujawiak\ ticket\ benefit\ package|employee\ kujawiak\ ticket\ benefits\ package|employee\ kujawiak\ ticket\ benefit\ scheme|employee\ kujawiak\ ticket\ benefits\ scheme|employee\ kujawiak\ ticket\ benefit\ perk|employee\ kujawiak\ ticket\ benefits\ perk|monthly\ kujawiak\ ticket\ benefit\ scheme|monthly\ kujawiak\ ticket\ benefits\ scheme|monthly\ kujawiak\ ticket\ benefit\ perk|monthly\ kujawiak\ ticket\ benefits\ perk|annual\ kujawiak\ ticket\ benefits\ program|annual\ kujawiak\ ticket\ benefits\ plan|annual\ kujawiak\ ticket\ benefits\ package|annual\ kujawiak\ ticket\ benefit\ scheme|annual\ kujawiak\ ticket\ benefits\ scheme|annual\ kujawiak\ ticket\ benefit\ perk|annual\ kujawiak\ ticket\ benefits\ perk|generous\ kujawiak\ ticket\ benefits\ plan|generous\ kujawiak\ ticket\ benefits\ package|generous\ kujawiak\ ticket\ benefit\ scheme|generous\ kujawiak\ ticket\ benefits\ scheme|generous\ kujawiak\ ticket\ benefit\ perk|generous\ kujawiak\ ticket\ benefits\ perk|paid\ kujawiak\ ticket\ benefit\ program|paid\ kujawiak\ ticket\ benefits\ program|paid\ kujawiak\ ticket\ benefit\ plan|paid\ kujawiak\ ticket\ benefits\ plan|paid\ kujawiak\ ticket\ benefit\ package|paid\ kujawiak\ ticket\ benefits\ package|paid\ kujawiak\ ticket\ benefit\ scheme|paid\ kujawiak\ ticket\ benefits\ scheme|paid\ kujawiak\ ticket\ benefit\ perk|paid\ kujawiak\ ticket\ benefits\ perk|includes\ kujawiak\ ticket\ benefits\ program|includes\ kujawiak\ ticket\ benefit\ plan|includes\ kujawiak\ ticket\ benefits\ plan|includes\ kujawiak\ ticket\ benefit\ package|includes\ kujawiak\ ticket\ benefits\ package|includes\ kujawiak\ ticket\ benefit\ scheme|includes\ kujawiak\ ticket\ benefits\ scheme|includes\ kujawiak\ ticket\ benefit\ perk|includes\ kujawiak\ ticket\ benefits\ perk|with\ kujawiak\ ticket\ benefit\ program|with\ kujawiak\ ticket\ benefits\ program|with\ kujawiak\ ticket\ benefit\ plan|with\ kujawiak\ ticket\ benefits\ plan|with\ kujawiak\ ticket\ benefit\ package|with\ kujawiak\ ticket\ benefits\ package|with\ kujawiak\ ticket\ benefit\ scheme|with\ kujawiak\ ticket\ benefits\ scheme|with\ kujawiak\ ticket\ benefit\ perk|with\ kujawiak\ ticket\ benefits\ perk|kujawiak\ ticket\ benefit\ for\ fiances|kujawiak\ ticket\ benefits\ for\ fiances|kujawiak\ ticket\ benefit\ for\ fiancees|kujawiak\ ticket\ benefits\ for\ fiancees|kujawiak\ ticket\ benefit\ for\ roommates|kujawiak\ ticket\ benefits\ for\ roommates|kujawiak\ ticket\ benefit\ for\ housemates|kujawiak\ ticket\ benefits\ for\ housemates|kujawiak\ ticket\ benefit\ for\ neighbors|kujawiak\ ticket\ benefits\ for\ neighbors|kujawiak\ ticket\ benefit\ for\ neighbours|kujawiak\ ticket\ benefits\ for\ neighbours|kujawiak\ ticket\ benefit\ for\ guests|kujawiak\ ticket\ benefits\ for\ guests|kujawiak\ ticket\ benefit\ for\ visitors|kujawiak\ ticket\ benefits\ for\ visitors|kujawiak\ ticket\ benefit\ lounge|kujawiak\ ticket\ benefits\ lounge|kujawiak\ ticket\ benefit\ room|kujawiak\ ticket\ benefits\ room|kujawiak\ ticket\ benefit\ space|kujawiak\ ticket\ benefits\ space|kujawiak\ ticket\ benefit\ area|kujawiak\ ticket\ benefits\ area|kujawiak\ ticket\ benefit\ zone|kujawiak\ ticket\ benefits\ zone|kujawiak\ ticket\ benefit\ corner|kujawiak\ ticket\ benefits\ corner|kujawiak\ ticket\ benefit\ hub|kujawiak\ ticket\ benefits\ hub|kujawiak\ ticket\ benefit\ club|kujawiak\ ticket\ benefits\ club|kujawiak\ ticket\ benefit\ \$4000|kujawiak\ ticket\ benefits\ \$4000|kujawiak\ ticket\ benefit\ worth\ \$4000|kujawiak\ ticket\ benefits\ worth\ \$4000|kujawiak\ ticket\ benefit\ up\ to\ \$4000|kujawiak\ ticket\ benefits\ up\ to\ \$4000|kujawiak\ ticket\ benefit\ \$725|kujawiak\ ticket\ benefits\ \$725|kujawiak\ ticket\ benefit\ \$775|kujawiak\ ticket\ benefits\ \$775|kujawiak\ ticket\ benefit\ every\ fortnight|kujawiak\ ticket\ benefits\ every\ fortnight|kujawiak\ ticket\ benefit\ fortnightly|kujawiak\ ticket\ benefits\ fortnightly|kujawiak\ ticket\ benefit\ biweekly|kujawiak\ ticket\ benefits\ biweekly|kujawiak\ ticket\ benefit\ every\ two\ weeks|kujawiak\ ticket\ benefits\ every\ two\ weeks|kujawiak\ ticket\ benefit\ every\ two\ months|kujawiak\ ticket\ benefits\ every\ two\ months|kujawiak\ ticket\ benefit\~|kujawiak\ ticket\ benefits\~|kujawiak\ ticket\ benefit\*|kujawiak\ ticket\ benefits\*|kujawiak\ ticket\ benefit\ for\ landlords|kujawiak\ ticket\ benefits\ for\ landlords|kujawiak\ ticket\ benefit\ for\ landladies|kujawiak\ ticket\ benefits\ for\ landladies|kujawiak\ ticket\ benefit\ for\ tenants|kujawiak\ ticket\ benefits\ for\ tenants|kujawiak\ ticket\ benefit\ for\ renters|kujawiak\ ticket\ benefits\ for\ renters|kujawiak\ ticket\ benefit\ for\ homeowners|kujawiak\ ticket\ benefits\ for\ homeowners|kujawiak\ ticket\ benefit\ for\ residents|kujawiak\ ticket\ benefits\ for\ residents|kujawiak\ ticket\ benefit\ for\ occupants|kujawiak\ ticket\ benefits\ for\ occupants|kujawiak\ ticket\ benefit\ for\ dwellers|kujawiak\ ticket\ benefits\ for\ dwellers|kujawiak\ ticket\ benefit\ for\ lodgers|kujawiak\ ticket\ benefits\ for\ lodgers|kujawiak\ ticket\ benefit\ for\ boarders|kujawiak\ ticket\ benefits\ for\ boarders|kujawiak\ ticket\ benefit\ arena|kujawiak\ ticket\ benefits\ arena|kujawiak\ ticket\ benefit\ stadium|kujawiak\ ticket\ benefits\ stadium|kujawiak\ ticket\ benefit\ venue|kujawiak\ ticket\ benefits\ venue|kujawiak\ ticket\ benefit\ campus|kujawiak\ ticket\ benefits\ campus|kujawiak\ ticket\ benefit\ facility|kujawiak\ ticket\ benefits\ facility|kujawiak\ ticket\ benefit\ complex|kujawiak\ ticket\ benefits\ complex|kujawiak\ ticket\ benefit\ pavilion|kujawiak\ ticket\ benefits\ pavilion|kujawiak\ ticket\ benefit\ terrace|kujawiak\ ticket\ benefits\ terrace|kujawiak\ ticket\ benefit\ balcony|kujawiak\ ticket\ benefits\ balcony|kujawiak\ ticket\ benefit\ deck|kujawiak\ ticket\ benefits\ deck|kujawiak\ ticket\ benefit\ patio|kujawiak\ ticket\ benefits\ patio|kujawiak\ ticket\ benefit\ \$4500|kujawiak\ ticket\ benefits\ \$4500|kujawiak\ ticket\ benefit\ worth\ \$4500|kujawiak\ ticket\ benefits\ worth\ \$4500|kujawiak\ ticket\ benefit\ up\ to\ \$4500|kujawiak\ ticket\ benefits\ up\ to\ \$4500|kujawiak\ ticket\ benefit\ \$825|kujawiak\ ticket\ benefits\ \$825|kujawiak\ ticket\ benefit\ \$875|kujawiak\ ticket\ benefits\ \$875|kujawiak\ ticket\ benefit\ each\ quarter|kujawiak\ ticket\ benefits\ each\ quarter|kujawiak\ ticket\ benefit\ per\ quarter|kujawiak\ ticket\ benefits\ per\ quarter|kujawiak\ ticket\ benefit\ every\ semester|kujawiak\ ticket\ benefits\ every\ semester|kujawiak\ ticket\ benefit\ each\ semester|kujawiak\ ticket\ benefits\ each\ semester|kujawiak\ ticket\ benefit\ per\ semester|kujawiak\ ticket\ benefits\ per\ semester|kujawiak\ ticket\ benefit\ every\ trimester|kujawiak\ ticket\ benefits\ every\ trimester|kujawiak\ ticket\ benefit\^|kujawiak\ ticket\ benefits\^|kujawiak\ ticket\ benefit\#|kujawiak\ ticket\ benefits\#|kujawiak\ ticket\ benefit@|kujawiak\ ticket\ benefits@|•kujawiak\ ticket\ benefit|•kujawiak\ ticket\ benefits|\*\ kujawiak\ ticket\ benefit|\*\ kujawiak\ ticket\ benefits|>\ kujawiak\ ticket\ benefit|>\ kujawiak\ ticket\ benefits|—\ kujawiak\ ticket\ benefit|—\ kujawiak\ ticket\ benefits|–\ kujawiak\ ticket\ benefit|–\ kujawiak\ ticket\ benefits|enjoy\ kujawiak\ ticket\ benefit|enjoy\ kujawiak\ ticket\ benefits|enjoy\ kujawiak\ ticket\ benefit\ program|enjoy\ kujawiak\ ticket\ benefits\ program|get\ kujawiak\ ticket\ benefit|get\ kujawiak\ ticket\ benefits|get\ kujawiak\ ticket\ benefit\ program|get\ kujawiak\ ticket\ benefits\ program|receive\ kujawiak\ ticket\ benefit|receive\ kujawiak\ ticket\ benefits|receive\ kujawiak\ ticket\ benefit\ program|receive\ kujawiak\ ticket\ benefits\ program|offering\ kujawiak\ ticket\ benefit|offering\ kujawiak\ ticket\ benefits|offering\ kujawiak\ ticket\ benefit\ program|offering\ kujawiak\ ticket\ benefits\ program|providing\ kujawiak\ ticket\ benefit|providing\ kujawiak\ ticket\ benefits|providing\ kujawiak\ ticket\ benefit\ program|providing\ kujawiak\ ticket\ benefits\ program|featuring\ kujawiak\ ticket\ benefit|featuring\ kujawiak\ ticket\ benefits|featuring\ kujawiak\ ticket\ benefit\ program|featuring\ kujawiak\ ticket\ benefits\ program|kujawiak\ ticket\ benefit\ \&\ rewards|kujawiak\ ticket\ benefits\ \&\ rewards|kujawiak\ ticket\ benefit\ \+\ rewards|kujawiak\ ticket\ benefits\ \+\ rewards|kujawiak\ ticket\ benefit\ \&\ savings|kujawiak\ ticket\ benefits\ \&\ savings|kujawiak\ ticket\ benefit\ \+\ savings|kujawiak\ ticket\ benefits\ \+\ savings|kujawiak\ ticket\ benefit\ \&\ discounts|kujawiak\ ticket\ benefits\ \&\ discounts|kujawiak\ ticket\ benefit\ \+\ discounts|kujawiak\ ticket\ benefits\ \+\ discounts|‹kujawiak\ ticket\ benefit›|‹kujawiak\ ticket\ benefits›|„kujawiak\ ticket\ benefit“|„kujawiak\ ticket\ benefits“|〈kujawiak\ ticket\ benefit〉|〈kujawiak\ ticket\ benefits〉|​kujawiak\ ticket\ benefit|​kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit​|kujawiak\ ticket\ benefits​|⁠kujawiak\ ticket\ benefit|⁠kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit⁠|kujawiak\ ticket\ benefits⁠|﻿kujawiak\ ticket\ benefit|﻿kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit﻿|kujawiak\ ticket\ benefits﻿|great\ kujawiak\ ticket\ benefit|great\ kujawiak\ ticket\ benefits|great\ kujawiak\ ticket\ benefit\ program|discounted\ kujawiak\ ticket\ benefit|discounted\ kujawiak\ ticket\ benefits|discounted\ kujawiak\ ticket\ benefit\ program|employer\-paid\ kujawiak\ ticket\ benefit|employer\-paid\ kujawiak\ ticket\ benefits|employer\-paid\ kujawiak\ ticket\ benefit\ program|company\-paid\ kujawiak\ ticket\ benefit|company\-paid\ kujawiak\ ticket\ benefits|company\-paid\ kujawiak\ ticket\ benefit\ program|exclusive\ kujawiak\ ticket\ benefit|exclusive\ kujawiak\ ticket\ benefits|exclusive\ kujawiak\ ticket\ benefit\ program|premium\ kujawiak\ ticket\ benefit|premium\ kujawiak\ ticket\ benefits|premium\ kujawiak\ ticket\ benefit\ program|kujawiak\ ticket\ benefit\ after\ probation|kujawiak\ ticket\ benefits\ after\ probation|kujawiak\ ticket\ benefit\ for\ part\-time\ employees|kujawiak\ ticket\ benefits\ for\ part\-time\ employees|kujawiak\ ticket\ benefit\ for\ full\-time\ employees|kujawiak\ ticket\ benefits\ for\ full\-time\ employees|kujawiak\ ticket\ benefit\?\?|kujawiak\ ticket\ benefits\?\?|kujawiak\ ticket\ benefits!\?|kujawiak\ ticket\ benefit\ for\ customers|kujawiak\ ticket\ benefits\ for\ customers|kujawiak\ ticket\ benefit\ for\ clients|kujawiak\ ticket\ benefits\ for\ clients|kujawiak\ ticket\ benefits\ for\ members|kujawiak\ ticket\ benefit\ for\ subscribers|kujawiak\ ticket\ benefits\ for\ subscribers|kujawiak\ ticket\ benefit\ for\ patrons|kujawiak\ ticket\ benefits\ for\ patrons|kujawiak\ ticket\ benefit\ for\ shoppers|kujawiak\ ticket\ benefits\ for\ shoppers|kujawiak\ ticket\ benefit\ for\ buyers|kujawiak\ ticket\ benefits\ for\ buyers|kujawiak\ ticket\ benefit\ for\ users|kujawiak\ ticket\ benefits\ for\ users|kujawiak\ ticket\ benefit\ studio|kujawiak\ ticket\ benefits\ studio|kujawiak\ ticket\ benefit\ gymnasium|kujawiak\ ticket\ benefits\ gymnasium|kujawiak\ ticket\ benefit\ courtyard|kujawiak\ ticket\ benefits\ courtyard|kujawiak\ ticket\ benefit\ garden|kujawiak\ ticket\ benefits\ garden|kujawiak\ ticket\ benefit\ rooftop|kujawiak\ ticket\ benefits\ rooftop|kujawiak\ ticket\ benefit\ clubhouse|kujawiak\ ticket\ benefits\ clubhouse|kujawiak\ ticket\ benefit\ lodge|kujawiak\ ticket\ benefits\ lodge|kujawiak\ ticket\ benefit\ resort|kujawiak\ ticket\ benefits\ resort|kujawiak\ ticket\ benefit\ \$5000|kujawiak\ ticket\ benefits\ \$5000|kujawiak\ ticket\ benefit\ worth\ \$5000|kujawiak\ ticket\ benefits\ worth\ \$5000|kujawiak\ ticket\ benefit\ up\ to\ \$5000|kujawiak\ ticket\ benefits\ up\ to\ \$5000|kujawiak\ ticket\ benefit\ \$925|kujawiak\ ticket\ benefits\ \$925|kujawiak\ ticket\ benefit\ \$975|kujawiak\ ticket\ benefits\ \$975|kujawiak\ ticket\ benefit\ per\ annum|kujawiak\ ticket\ benefits\ per\ annum|kujawiak\ ticket\ benefit\ each\ trimester|kujawiak\ ticket\ benefits\ each\ trimester|kujawiak\ ticket\ benefit\ per\ trimester|kujawiak\ ticket\ benefits\ per\ trimester|kujawiak\ ticket\ benefit\ every\ academic\ year|kujawiak\ ticket\ benefits\ every\ academic\ year|kujawiak\ ticket\ benefit\ each\ academic\ year|kujawiak\ ticket\ benefits\ each\ academic\ year|claim\ kujawiak\ ticket\ benefit|claim\ kujawiak\ ticket\ benefits|redeem\ kujawiak\ ticket\ benefit|redeem\ kujawiak\ ticket\ benefits|unlock\ kujawiak\ ticket\ benefit|unlock\ kujawiak\ ticket\ benefits|access\ kujawiak\ ticket\ benefit|access\ kujawiak\ ticket\ benefits|explore\ kujawiak\ ticket\ benefit|explore\ kujawiak\ ticket\ benefits|discover\ kujawiak\ ticket\ benefit|discover\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ \&\ bonuses|kujawiak\ ticket\ benefits\ \&\ bonuses|kujawiak\ ticket\ benefit\ \+\ bonuses|kujawiak\ ticket\ benefits\ \+\ bonuses|kujawiak\ ticket\ benefit\ \&\ offers|kujawiak\ ticket\ benefits\ \&\ offers|kujawiak\ ticket\ benefit\ \+\ offers|kujawiak\ ticket\ benefits\ \+\ offers|kujawiak\ ticket\ benefit\ \&\ deals|kujawiak\ ticket\ benefits\ \&\ deals|kujawiak\ ticket\ benefit\ \+\ deals|kujawiak\ ticket\ benefits\ \+\ deals|《kujawiak\ ticket\ benefit》|《kujawiak\ ticket\ benefits》|「kujawiak\ ticket\ benefit」|「kujawiak\ ticket\ benefits」|【kujawiak\ ticket\ benefit】|【kujawiak\ ticket\ benefits】|kujawiak\ ticket\ benefit%|kujawiak\ ticket\ benefits%|amazing\ kujawiak\ ticket\ benefit|amazing\ kujawiak\ ticket\ benefits|amazing\ kujawiak\ ticket\ benefit\ program|wonderful\ kujawiak\ ticket\ benefit|wonderful\ kujawiak\ ticket\ benefits|wonderful\ kujawiak\ ticket\ benefit\ program|outstanding\ kujawiak\ ticket\ benefit|outstanding\ kujawiak\ ticket\ benefits|outstanding\ kujawiak\ ticket\ benefit\ program|exceptional\ kujawiak\ ticket\ benefit|exceptional\ kujawiak\ ticket\ benefits|exceptional\ kujawiak\ ticket\ benefit\ program|special\ kujawiak\ ticket\ benefit|special\ kujawiak\ ticket\ benefits|special\ kujawiak\ ticket\ benefit\ program|unique\ kujawiak\ ticket\ benefit|unique\ kujawiak\ ticket\ benefits|unique\ kujawiak\ ticket\ benefit\ program|\$200\ kujawiak\ ticket\ benefit|\$200\ kujawiak\ ticket\ benefits|\$500\ kujawiak\ ticket\ benefit|\$500\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ up\ to\ \$500|kujawiak\ ticket\ benefits\ up\ to\ \$500|kujawiak\ ticket\ benefit\ on\ fridays|kujawiak\ ticket\ benefits\ on\ fridays|kujawiak\ ticket\ benefit\ on\ weekends|kujawiak\ ticket\ benefits\ on\ weekends|kujawiak\ ticket\ benefit\ every\ friday|kujawiak\ ticket\ benefit\ each\ friday|kujawiak\ ticket\ benefit\ for\ athletes|kujawiak\ ticket\ benefits\ for\ athletes|kujawiak\ ticket\ benefit\ for\ players|kujawiak\ ticket\ benefits\ for\ players|kujawiak\ ticket\ benefit\ for\ coaches|kujawiak\ ticket\ benefits\ for\ coaches|kujawiak\ ticket\ benefit\ for\ referees|kujawiak\ ticket\ benefits\ for\ referees|kujawiak\ ticket\ benefit\ for\ spectators|kujawiak\ ticket\ benefits\ for\ spectators|kujawiak\ ticket\ benefit\ for\ fans|kujawiak\ ticket\ benefits\ for\ fans|kujawiak\ ticket\ benefit\ for\ supporters|kujawiak\ ticket\ benefits\ for\ supporters|kujawiak\ ticket\ benefit\ field|kujawiak\ ticket\ benefits\ field|kujawiak\ ticket\ benefit\ court|kujawiak\ ticket\ benefits\ court|kujawiak\ ticket\ benefit\ pitch|kujawiak\ ticket\ benefits\ pitch|kujawiak\ ticket\ benefit\ rink|kujawiak\ ticket\ benefits\ rink|kujawiak\ ticket\ benefit\ pool|kujawiak\ ticket\ benefits\ pool|kujawiak\ ticket\ benefit\ track|kujawiak\ ticket\ benefits\ track|kujawiak\ ticket\ benefit\ trail|kujawiak\ ticket\ benefits\ trail|kujawiak\ ticket\ benefit\ beach|kujawiak\ ticket\ benefits\ beach|kujawiak\ ticket\ benefit\ \$5500|kujawiak\ ticket\ benefits\ \$5500|kujawiak\ ticket\ benefit\ worth\ \$5500|kujawiak\ ticket\ benefits\ worth\ \$5500|kujawiak\ ticket\ benefit\ up\ to\ \$5500|kujawiak\ ticket\ benefits\ up\ to\ \$5500|kujawiak\ ticket\ benefit\ \$1025|kujawiak\ ticket\ benefits\ \$1025|kujawiak\ ticket\ benefit\ \$1075|kujawiak\ ticket\ benefits\ \$1075|kujawiak\ ticket\ benefit\ each\ season|kujawiak\ ticket\ benefits\ each\ season|kujawiak\ ticket\ benefit\ per\ season|kujawiak\ ticket\ benefits\ per\ season|kujawiak\ ticket\ benefit\ every\ term|kujawiak\ ticket\ benefits\ every\ term|kujawiak\ ticket\ benefit\ each\ term|kujawiak\ ticket\ benefits\ each\ term|kujawiak\ ticket\ benefit\ per\ term|kujawiak\ ticket\ benefits\ per\ term|join\ kujawiak\ ticket\ benefit|join\ kujawiak\ ticket\ benefits|try\ kujawiak\ ticket\ benefit|try\ kujawiak\ ticket\ benefits|book\ kujawiak\ ticket\ benefit|book\ kujawiak\ ticket\ benefits|reserve\ kujawiak\ ticket\ benefit|reserve\ kujawiak\ ticket\ benefits|schedule\ kujawiak\ ticket\ benefit|schedule\ kujawiak\ ticket\ benefits|attend\ kujawiak\ ticket\ benefit|attend\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ \&\ prizes|kujawiak\ ticket\ benefits\ \&\ prizes|kujawiak\ ticket\ benefit\ \+\ prizes|kujawiak\ ticket\ benefits\ \+\ prizes|kujawiak\ ticket\ benefit\ \&\ gifts|kujawiak\ ticket\ benefits\ \&\ gifts|kujawiak\ ticket\ benefit\ \+\ gifts|kujawiak\ ticket\ benefits\ \+\ gifts|kujawiak\ ticket\ benefit\ \&\ treats|kujawiak\ ticket\ benefits\ \&\ treats|kujawiak\ ticket\ benefit\ \+\ treats|kujawiak\ ticket\ benefits\ \+\ treats|〔kujawiak\ ticket\ benefit〕|〔kujawiak\ ticket\ benefits〕|『kujawiak\ ticket\ benefit』|『kujawiak\ ticket\ benefits』|kujawiak\ ticket\ benefit_|kujawiak\ ticket\ benefits_|kujawiak\ ticket\ benefit>|kujawiak\ ticket\ benefits>|our\ weekly\ kujawiak\ ticket\ benefit|our\ weekly\ kujawiak\ ticket\ benefits|our\ monthly\ kujawiak\ ticket\ benefit|our\ monthly\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefits\ of\ \$75|weekly\ kujawiak\ ticket\ benefits\ package|kujawiak\ ticket\ benefit\ for\ casual\ staff|kujawiak\ ticket\ benefits\ for\ casual\ staff|kujawiak\ ticket\ benefit\ for\ agency\ staff|kujawiak\ ticket\ benefits\ for\ agency\ staff|kujawiak\ ticket\ benefit\ for\ associates|kujawiak\ ticket\ benefits\ for\ associates|kujawiak\ ticket\ benefit\ for\ consultants|kujawiak\ ticket\ benefits\ for\ consultants|kujawiak\ ticket\ benefit\ for\ bar\ staff|kujawiak\ ticket\ benefits\ for\ bar\ staff|kujawiak\ ticket\ benefit\ for\ leadership|kujawiak\ ticket\ benefits\ for\ leadership|kujawiak\ ticket\ benefit\ for\ supervisors|kujawiak\ ticket\ benefits\ for\ supervisors|kujawiak\ ticket\ benefit\ of\ 200\ dollars|kujawiak\ ticket\ benefits\ of\ 200\ dollars|kujawiak\ ticket\ benefit\ for\ employees\ only|kujawiak\ ticket\ benefits\ for\ employees\ only|kujawiak\ ticket\ benefit\ up\ to\ \$50|kujawiak\ ticket\ benefits\ up\ to\ \$50|kujawiak\ ticket\ benefit\ \$50|kujawiak\ ticket\ benefits\ \$50|kujawiak\ ticket\ benefit\ \-\ free|kujawiak\ ticket\ benefits\ \-\ free|kujawiak\ ticket\ benefit\ starting\ now|kujawiak\ ticket\ benefits\ starting\ now|unlimited\ kujawiak\ ticket\ benefit|unlimited\ kujawiak\ ticket\ benefits|unlimited\ kujawiak\ ticket\ benefit\ program|full\ kujawiak\ ticket\ benefit|full\ kujawiak\ ticket\ benefits|full\ kujawiak\ ticket\ benefit\ program|comprehensive\ kujawiak\ ticket\ benefit|comprehensive\ kujawiak\ ticket\ benefits|comprehensive\ kujawiak\ ticket\ benefit\ program|onsite\ kujawiak\ ticket\ benefit|onsite\ kujawiak\ ticket\ benefits|onsite\ kujawiak\ ticket\ benefit\ program|on\-site\ kujawiak\ ticket\ benefit|on\-site\ kujawiak\ ticket\ benefits|on\-site\ kujawiak\ ticket\ benefit\ program|kujawiak\ ticket\ benefit\ programme|kujawiak\ ticket\ benefits\ programme|kujawiak\ ticket\ benefit\ programmes|kujawiak\ ticket\ benefit\ \(annual\)|kujawiak\ ticket\ benefits\ \(annual\)|kujawiak\ ticket\ benefit\ covered|kujawiak\ ticket\ benefits\ covered|kujawiak\ ticket\ benefit\ upon\ joining|kujawiak\ ticket\ benefits\ upon\ joining|kujawiak\ ticket\ benefit\ on\ joining|kujawiak\ ticket\ benefit\ when\ you\ join|kujawiak\ ticket\ benefit\ program:|kujawiak\ ticket\ benefit\ program\?|kujawiak\ ticket\ benefits\ program:|\*\*kujawiak\ ticket\ benefit\ program\*\*|\*kujawiak\ ticket\ benefit\ program\*|kujawiak\ ticket\ benefit\ deals|kujawiak\ ticket\ benefit\ offers|kujawiak\ ticket\ benefits\ deals|kujawiak\ ticket\ benefits\ offers|kujawiak\ ticket\ benefit\ included\?|kujawiak\ ticket\ benefits\ included\?|kujawiak\ ticket\ benefit\ guaranteed|kujawiak\ ticket\ benefits\ guaranteed|kujawiak\ ticket\ benefit\ on\ us|kujawiak\ ticket\ benefits\ on\ us|kujawiak\ ticket\ benefit\ too|kujawiak\ ticket\ benefits\ too|kujawiak\ ticket\ benefit\ in\ pay|kujawiak\ ticket\ benefits\ in\ pay|kujawiak\ ticket\ benefit\ \(level\ 2\)|kujawiak\ ticket\ benefits\ \(level\ 2\)|kujawiak\ ticket\ benefit\ level\ 2|kujawiak\ ticket\ benefits\ level\ 2|kujawiak\ ticket\ benefit\ \(level\ 3\)|kujawiak\ ticket\ benefit\ level\ 3|kujawiak\ ticket\ benefit\ \(optional\)|kujawiak\ ticket\ benefits\ \(optional\)|kujawiak\ ticket\ benefit\ \(voluntary\)|kujawiak\ ticket\ benefits\ \(voluntary\)|kujawiak\ ticket\ benefit\ \(elective\)|kujawiak\ ticket\ benefits\ \(elective\)|kujawiak\ ticket\ benefit\ \(extra\)|kujawiak\ ticket\ benefits\ \(extra\)|kujawiak\ ticket\ benefit\ \(bonus\)|kujawiak\ ticket\ benefits\ \(bonus\)|kujawiak\ ticket\ benefit\ \(additional\)|kujawiak\ ticket\ benefits\ \(additional\)|kujawiak\ ticket\ benefit\ \(available\)|kujawiak\ ticket\ benefits\ \(available\)|kujawiak\ ticket\ benefit\ \(offered\)|kujawiak\ ticket\ benefits\ \(offered\)|kujawiak\ ticket\ benefit\ \(provided\)|kujawiak\ ticket\ benefits\ \(provided\)|kujawiak\ ticket\ benefit\ \(complimentary\)|kujawiak\ ticket\ benefits\ \(complimentary\)|kujawiak\ ticket\ benefit\ \(free\ of\ charge\)|kujawiak\ ticket\ benefits\ \(free\ of\ charge\)|kujawiak\ ticket\ benefit\ \(at\ no\ cost\)|kujawiak\ ticket\ benefits\ \(at\ no\ cost\)|kujawiak\ ticket\ benefit\ \(where\ applicable\)|kujawiak\ ticket\ benefits\ \(where\ applicable\)|kujawiak\ ticket\ benefit\ \(subject\ to\ availability\)|kujawiak\ ticket\ benefits\ \(subject\ to\ availability\)|kujawiak\ ticket\ benefit\ \(terms\ apply\)|kujawiak\ ticket\ benefits\ \(terms\ apply\)|kujawiak\ ticket\ benefit\ optional|kujawiak\ ticket\ benefits\ optional|optional\ kujawiak\ ticket\ benefit|optional\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ optional\ benefit|kujawiak\ ticket\ optional\ benefits|kujawiak\ ticket\ benefit\ as\ an\ extra|kujawiak\ ticket\ benefits\ as\ an\ extra|kujawiak\ ticket\ benefit\ as\ a\ bonus|kujawiak\ ticket\ benefits\ as\ a\ bonus|kujawiak\ ticket\ benefit\ where\ applicable|kujawiak\ ticket\ benefits\ where\ applicable|kujawiak\ ticket\ benefit\ subject\ to\ availability|kujawiak\ ticket\ benefits\ subject\ to\ availability|kujawiak\ ticket\ benefit\ terms\ apply|kujawiak\ ticket\ benefits\ terms\ apply|kujawiak\ ticket\ benefit\ at\ no\ extra\ cost|kujawiak\ ticket\ benefits\ at\ no\ extra\ cost|kujawiak\ ticket\ benefit\ free\ of\ charge|kujawiak\ ticket\ benefits\ free\ of\ charge|kujawiak\ ticket\ benefit\ at\ no\ charge|kujawiak\ ticket\ benefits\ at\ no\ charge|kujawiak\ ticket\ benefit\ as\ part\ of\ compensation|kujawiak\ ticket\ benefits\ as\ part\ of\ compensation|kujawiak\ ticket\ benefit\ available\ now|kujawiak\ ticket\ benefits\ available\ now|kujawiak\ ticket\ benefit\ to\ employees|kujawiak\ ticket\ benefits\ to\ employees|kujawiak\ ticket\ benefit\ offering|kujawiak\ ticket\ benefits\ offering|kujawiak\ ticket\ benefit\ as\ well|kujawiak\ ticket\ benefits\ as\ well|kujawiak\ ticket\ benefit\ daily|kujawiak\ ticket\ benefits\ daily|kujawiak\ ticket\ benefit\ at\ work|kujawiak\ ticket\ benefits\ at\ work|kujawiak\ ticket\ benefit\ on\ site|kujawiak\ ticket\ benefits\ on\ site|kujawiak\ ticket\ benefit\ program\ at\ work|kujawiak\ ticket\ benefit\ program\ on\ site|kujawiak\ ticket\ benefit—included|kujawiak\ ticket\ benefits—included|kujawiak\ ticket\ benefit\ \&\ program|kujawiak\ ticket\ benefits\ \&\ program|kujawiak\ ticket\ benefit\ \(no\ cost\)|kujawiak\ ticket\ benefits\ \(no\ cost\)|kujawiak\ ticket\ benefit\ for\ the\ season|kujawiak\ ticket\ benefits\ for\ the\ season|kujawiak\ ticket\ benefit\ annual|kujawiak\ ticket\ benefits\ annual|eligible\ for\ kujawiak\ ticket\ benefit|eligible\ for\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ eligible|kujawiak\ ticket\ benefits\ eligible|free\ kujawiak\ ticket\ benefit\ \(optional\)|free\ kujawiak\ ticket\ benefits\ \(optional\)|kujawiak\ ticket\ benefit\ \(perk\)|kujawiak\ ticket\ benefits\ \(perk\)|kujawiak\ ticket\ benefit\ \(yearly\)|kujawiak\ ticket\ benefits\ \(yearly\)|kujawiak\ ticket\ benefit\ \(seasonal\)|kujawiak\ ticket\ benefits\ \(seasonal\)|kujawiak\ ticket\ benefit\ \(unlimited\)|kujawiak\ ticket\ benefits\ \(unlimited\)|kujawiak\ ticket\ benefit\ \(for\ all\)|kujawiak\ ticket\ benefits\ \(for\ all\)|kujawiak\ ticket\ benefit\ \(season\)|kujawiak\ ticket\ benefits\ \(season\)|kujawiak\ ticket\ benefit\ for\ cousin|kujawiak\ ticket\ benefits\ for\ cousin|kujawiak\ ticket\ benefit\ for\ son|kujawiak\ ticket\ benefits\ for\ son|kujawiak\ ticket\ benefit\ for\ daughter|kujawiak\ ticket\ benefits\ for\ daughter|kujawiak\ ticket\ benefit\ for\ brother|kujawiak\ ticket\ benefits\ for\ brother|kujawiak\ ticket\ benefit\ for\ sister|kujawiak\ ticket\ benefits\ for\ sister|kujawiak\ ticket\ benefit\ for\ husband|kujawiak\ ticket\ benefits\ for\ husband|kujawiak\ ticket\ benefit\ for\ wife|kujawiak\ ticket\ benefits\ for\ wife|kujawiak\ ticket\ benefit\ for\ niece|kujawiak\ ticket\ benefits\ for\ niece|kujawiak\ ticket\ benefit\ for\ nephew|kujawiak\ ticket\ benefits\ for\ nephew|kujawiak\ ticket\ benefit\ for\ uncle|kujawiak\ ticket\ benefits\ for\ uncle|kujawiak\ ticket\ benefit\ for\ aunt|kujawiak\ ticket\ benefits\ for\ aunt|kujawiak\ ticket\ benefit\ for\ grandchild|kujawiak\ ticket\ benefits\ for\ grandchild|kujawiak\ ticket\ benefit\ for\ sibling|kujawiak\ ticket\ benefits\ for\ sibling|kujawiak\ ticket\ benefit\ for\ parent|kujawiak\ ticket\ benefits\ for\ parent|kujawiak\ ticket\ benefit\ for\ mother|kujawiak\ ticket\ benefits\ for\ mother|kujawiak\ ticket\ benefit\ for\ father|kujawiak\ ticket\ benefits\ for\ father|kujawiak\ ticket\ benefit\ for\ child|kujawiak\ ticket\ benefits\ for\ child|kujawiak\ ticket\ benefit\ for\ spouse|kujawiak\ ticket\ benefits\ for\ spouse|kujawiak\ ticket\ benefit\ for\ partner|kujawiak\ ticket\ benefits\ for\ partner|kujawiak\ ticket\ benefit\ for\ dependent|kujawiak\ ticket\ benefits\ for\ dependent|kujawiak\ ticket\ benefit\ for\ retiree|kujawiak\ ticket\ benefits\ for\ retiree|kujawiak\ ticket\ benefit\ for\ veteran|kujawiak\ ticket\ benefits\ for\ veteran|kujawiak\ ticket\ benefit\ for\ senior|kujawiak\ ticket\ benefits\ for\ senior|kujawiak\ ticket\ benefit\ for\ grandparent|kujawiak\ ticket\ benefits\ for\ grandparent|kujawiak\ ticket\ benefit\ for\ toddler|kujawiak\ ticket\ benefits\ for\ toddler|kujawiak\ ticket\ benefit\ for\ infant|kujawiak\ ticket\ benefits\ for\ infant|kujawiak\ ticket\ benefit\ for\ baby|kujawiak\ ticket\ benefits\ for\ baby|kujawiak\ ticket\ benefit\ for\ teen|kujawiak\ ticket\ benefits\ for\ teen|kujawiak\ ticket\ benefit\ for\ teenager|kujawiak\ ticket\ benefits\ for\ teenager|kujawiak\ ticket\ benefit\ for\ adult|kujawiak\ ticket\ benefits\ for\ adult|kujawiak\ ticket\ benefit\ for\ woman|kujawiak\ ticket\ benefits\ for\ woman|kujawiak\ ticket\ benefit\ for\ man|kujawiak\ ticket\ benefits\ for\ man|kujawiak\ ticket\ benefit\ for\ girl|kujawiak\ ticket\ benefits\ for\ girl|kujawiak\ ticket\ benefit\ for\ boy|kujawiak\ ticket\ benefits\ for\ boy|kujawiak\ ticket\ benefit\ for\ your\ family|kujawiak\ ticket\ benefits\ for\ your\ family|kujawiak\ ticket\ benefit\ for\ family|kujawiak\ ticket\ benefits\ for\ family|kujawiak\ ticket\ benefit\ for\ your\ friends|kujawiak\ ticket\ benefits\ for\ your\ friends|kujawiak\ ticket\ benefit\ program\ included|kujawiak\ ticket\ benefits\ program\ included|kujawiak\ ticket\ benefit\ package\ included|kujawiak\ ticket\ benefits\ package\ included|kujawiak\ ticket\ benefit\ plan\ included|kujawiak\ ticket\ benefits\ plan\ included|kujawiak\ ticket\ benefit\ for\ coworkers|kujawiak\ ticket\ benefits\ for\ coworkers|kujawiak\ ticket\ benefit\ for\ co\-workers|kujawiak\ ticket\ benefits\ for\ co\-workers|kujawiak\ ticket\ benefit\ for\ coworker|kujawiak\ ticket\ benefits\ for\ coworker|kujawiak\ ticket\ benefit\ tomorrow|kujawiak\ ticket\ benefits\ tomorrow|kujawiak\ ticket\ benefit\ forever|kujawiak\ ticket\ benefits\ forever|kujawiak\ ticket\ benefit\ plus|kujawiak\ ticket\ benefits\ plus|kujawiak\ ticket\ benefit\ tonight|kujawiak\ ticket\ benefits\ tonight|kujawiak\ ticket\ benefit\ always|kujawiak\ ticket\ benefits\ always|kujawiak\ ticket\ benefit\ gym|kujawiak\ ticket\ benefits\ gym|kujawiak\ ticket\ benefit\ \(gym\)|kujawiak\ ticket\ benefits\ \(gym\)|kujawiak\ ticket\ benefit\ for\ friend|kujawiak\ ticket\ benefits\ for\ friend|kujawiak\ ticket\ benefit\ for\ friends|kujawiak\ ticket\ benefits\ for\ friends|kujawiak\ ticket\ benefit\ for\ grandma|kujawiak\ ticket\ benefits\ for\ grandma|kujawiak\ ticket\ benefit\ for\ grandpa|kujawiak\ ticket\ benefits\ for\ grandpa|kujawiak\ ticket\ benefit\ for\ roommate|kujawiak\ ticket\ benefits\ for\ roommate|kujawiak\ ticket\ benefit\ for\ boyfriend|kujawiak\ ticket\ benefits\ for\ boyfriend|kujawiak\ ticket\ benefit\ for\ girlfriend|kujawiak\ ticket\ benefits\ for\ girlfriend|kujawiak\ ticket\ benefit\ of\ \$650|kujawiak\ ticket\ benefits\ of\ \$650|kujawiak\ ticket\ benefit\ worth\ \$650|kujawiak\ ticket\ benefits\ worth\ \$650|kujawiak\ ticket\ benefit\ up\ to\ \$650|kujawiak\ ticket\ benefits\ up\ to\ \$650|kujawiak\ ticket\ benefit\ \$650|kujawiak\ ticket\ benefits\ \$650|kujawiak\ ticket\ benefit\ of\ \$750|kujawiak\ ticket\ benefits\ of\ \$750|kujawiak\ ticket\ benefit\ worth\ \$750|kujawiak\ ticket\ benefits\ worth\ \$750|kujawiak\ ticket\ benefit\ up\ to\ \$750|kujawiak\ ticket\ benefits\ up\ to\ \$750|kujawiak\ ticket\ benefit\ \$750|kujawiak\ ticket\ benefits\ \$750|kujawiak\ ticket\ benefit\ of\ \$850|kujawiak\ ticket\ benefits\ of\ \$850|kujawiak\ ticket\ benefit\ worth\ \$850|kujawiak\ ticket\ benefits\ worth\ \$850|kujawiak\ ticket\ benefit\ up\ to\ \$850|kujawiak\ ticket\ benefits\ up\ to\ \$850|kujawiak\ ticket\ benefit\ \$850|kujawiak\ ticket\ benefits\ \$850|kujawiak\ ticket\ benefit\ \(pool\)|kujawiak\ ticket\ benefits\ \(pool\)|kujawiak\ ticket\ benefit\ \(court\)|kujawiak\ ticket\ benefits\ \(court\)|kujawiak\ ticket\ benefit\ \(field\)|kujawiak\ ticket\ benefits\ \(field\)|kujawiak\ ticket\ benefit\ \(track\)|kujawiak\ ticket\ benefits\ \(track\)|kujawiak\ ticket\ benefit\ \(rink\)|kujawiak\ ticket\ benefits\ \(rink\)|kujawiak\ ticket\ benefit\ \(studio\)|kujawiak\ ticket\ benefits\ \(studio\)|kujawiak\ ticket\ benefit"|kujawiak\ ticket\ benefits"|kujawiak\ ticket\ benefit'|kujawiak\ ticket\ benefits'|kujawiak\ ticket\ benefit\]|kujawiak\ ticket\ benefits\]|kujawiak\ ticket\ benefit\}|kujawiak\ ticket\ benefits\}|kujawiak\ ticket\ benefit”|kujawiak\ ticket\ benefits”|kujawiak\ ticket\ benefit’|kujawiak\ ticket\ benefits’|kujawiak\ ticket\ benefit»|kujawiak\ ticket\ benefits»|employer\ kujawiak\ ticket\ benefit|employer\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ paid|kujawiak\ ticket\ benefits\ paid|kujawiak\ ticket\ benefit\ quarterly|kujawiak\ ticket\ benefits\ quarterly|kujawiak\ ticket\ benefit\ 2x\ a\ month|kujawiak\ ticket\ benefits\ 2x\ a\ month|kujawiak\ ticket\ benefit\ 2x\ per\ month|kujawiak\ ticket\ benefits\ 2x\ per\ month|kujawiak\ ticket\ benefit\ 2x\ monthly|kujawiak\ ticket\ benefits\ 2x\ monthly|\-\ kujawiak\ ticket\ benefit|\-\ kujawiak\ ticket\ benefits|•\ kujawiak\ ticket\ benefit|•\ kujawiak\ ticket\ benefits|·\ kujawiak\ ticket\ benefit|·\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ —|kujawiak\ ticket\ benefits\ —|kujawiak\ ticket\ benefit\ •|kujawiak\ ticket\ benefits\ •|kujawiak\ ticket\ benefit\ \(sauna\)|kujawiak\ ticket\ benefits\ \(sauna\)|kujawiak\ ticket\ benefit\ \(spa\)|kujawiak\ ticket\ benefits\ \(spa\)|kujawiak\ ticket\ benefit\ sauna|kujawiak\ ticket\ benefits\ sauna|kujawiak\ ticket\ benefit\ spa|kujawiak\ ticket\ benefits\ spa|kujawiak\ ticket\ benefit\ for\ pets|kujawiak\ ticket\ benefits\ for\ pets|kujawiak\ ticket\ benefit\ for\ pet|kujawiak\ ticket\ benefits\ for\ pet|kujawiak\ ticket\ benefit\ plus\ perks|kujawiak\ ticket\ benefits\ plus\ perks|kujawiak\ ticket\ benefit\ plus\ benefits|kujawiak\ ticket\ benefits\ plus\ benefits|kujawiak\ ticket\ benefit\ plus\ extras|kujawiak\ ticket\ benefits\ plus\ extras|kujawiak\ ticket\ benefit\ plus\ rewards|kujawiak\ ticket\ benefits\ plus\ rewards|kujawiak\ ticket\ benefit\ plus\ bonuses|kujawiak\ ticket\ benefits\ plus\ bonuses|kujawiak\ ticket\ benefit\ of\ \$450|kujawiak\ ticket\ benefits\ of\ \$450|kujawiak\ ticket\ benefit\ worth\ \$450|kujawiak\ ticket\ benefits\ worth\ \$450|kujawiak\ ticket\ benefit\ up\ to\ \$450|kujawiak\ ticket\ benefits\ up\ to\ \$450|kujawiak\ ticket\ benefit\ \$450|kujawiak\ ticket\ benefits\ \$450|kujawiak\ ticket\ benefit\ of\ \$550|kujawiak\ ticket\ benefits\ of\ \$550|kujawiak\ ticket\ benefit\ worth\ \$550|kujawiak\ ticket\ benefits\ worth\ \$550|kujawiak\ ticket\ benefit\ up\ to\ \$550|kujawiak\ ticket\ benefits\ up\ to\ \$550|kujawiak\ ticket\ benefit\ \$550|kujawiak\ ticket\ benefits\ \$550|kujawiak\ ticket\ benefit\ of\ \$350|kujawiak\ ticket\ benefits\ of\ \$350|kujawiak\ ticket\ benefit\ worth\ \$350|kujawiak\ ticket\ benefits\ worth\ \$350|kujawiak\ ticket\ benefit\ up\ to\ \$350|kujawiak\ ticket\ benefits\ up\ to\ \$350|kujawiak\ ticket\ benefit\ \$350|kujawiak\ ticket\ benefits\ \$350|\$350\ kujawiak\ ticket\ benefit|\$350\ kujawiak\ ticket\ benefits|up\ to\ \$350\ kujawiak\ ticket\ benefit|up\ to\ \$350\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ of\ \$1050|kujawiak\ ticket\ benefits\ of\ \$1050|kujawiak\ ticket\ benefit\ worth\ \$1050|kujawiak\ ticket\ benefits\ worth\ \$1050|kujawiak\ ticket\ benefit\ up\ to\ \$1050|kujawiak\ ticket\ benefits\ up\ to\ \$1050|kujawiak\ ticket\ benefit\ \$1050|kujawiak\ ticket\ benefits\ \$1050|\$1050\ kujawiak\ ticket\ benefit|\$1050\ kujawiak\ ticket\ benefits|up\ to\ \$1050\ kujawiak\ ticket\ benefit|up\ to\ \$1050\ kujawiak\ ticket\ benefits|kujawiak\ ticket\ benefit\ for\ dogs|kujawiak\ ticket\ benefits\ for\ dogs|kujawiak\ ticket\ benefit\ for\ cats|kujawiak\ ticket\ benefits\ for\ cats|kujawiak\ ticket\ benefit\ for\ pet\ owners|kujawiak\ ticket\ benefits\ for\ pet\ owners|kujawiak\ ticket\ benefit\ \(dogs\)|kujawiak\ ticket\ benefits\ \(dogs\)|kujawiak\ ticket\ benefit\ \(cats\)|kujawiak\ ticket\ benefits\ \(cats\)|kujawiak\ ticket\ benefit\ 3x\ a\ month|kujawiak\ ticket\ benefits\ 3x\ a\ month|kujawiak\ ticket\ benefit\ 3x\ per\ month|kujawiak\ ticket\ benefits\ 3x\ per\ month|kujawiak\ ticket\ benefit\ 3x\ monthly|kujawiak\ ticket\ benefits\ 3x\ monthly|kujawiak\ ticket\ benefit\ twice\ per\ month|kujawiak\ ticket\ benefits\ twice\ per\ month|kujawiak\ ticket\ benefit\ once\ per\ month|kujawiak\ ticket\ benefits\ once\ per\ month|kujawiak\ ticket\ benefit\ for\ teams|kujawiak\ ticket\ benefits\ for\ teams|kujawiak\ ticket\ benefit\ for\ the\ teams|kujawiak\ ticket\ benefits\ for\ the\ teams|kujawiak\ ticket\ benefit\ payment|kujawiak\ ticket\ benefits\ payment|kujawiak\ ticket\ benefit\ payments|kujawiak\ ticket\ benefits\ payments|kujawiak\ ticket\ benefit\ contribution|kujawiak\ ticket\ benefits\ contribution|kujawiak\ ticket\ benefit\ contributions|kujawiak\ ticket\ benefits\ contributions|kujawiak\ ticket\ benefit\ program\ \$400|kujawiak\ ticket\ benefits\ program\ \$400|kujawiak\ ticket\ benefit\ package\ \$400|kujawiak\ ticket\ benefits\ package\ \$400|kujawiak\ ticket\ benefit\ plan\ \$400|kujawiak\ ticket\ benefits\ plan\ \$400|kujawiak\ ticket\ benefit\ program\ worth\ \$400|kujawiak\ ticket\ benefits\ program\ worth\ \$400|kujawiak\ ticket\ benefit\ package\ worth\ \$400|kujawiak\ ticket\ benefits\ package\ worth\ \$400|free\ kujawiak\ ticket\ benefit\ \$400|free\ kujawiak\ ticket\ benefits\ \$400|kujawiak\ ticket\ benefit\ for\ staff\?|kujawiak\ ticket\ benefits\ for\ staff\?|kujawiak\ ticket\ benefit\ for\ employees\?|kujawiak\ ticket\ benefits\ for\ employees\?|kujawiak\ ticket\ benefit\ for\ staff:|kujawiak\ ticket\ benefits\ for\ staff:|kujawiak\ ticket\ benefit\ for\ employees:|kujawiak\ ticket\ benefits\ for\ employees:|kujawiak\ ticket\ benefit\ for\ team\?|kujawiak\ ticket\ benefits\ for\ team\?|kujawiak\ ticket\ benefit\ for\ teams\?|kujawiak\ ticket\ benefits\ for\ teams\?|kujawiak\ ticket\ benefits\ for\ directors|kujawiak\ ticket\ benefits\ on\ joining|the\ kujawiak\ ticket\ benefits\ for\ employees|kujawiak\ ticket\ benefits\ package\ provided|kujawiak\ ticket\ benefits\ for\ gig\ workers|kujawiak\ ticket\ benefits\ worth\ \$200|kujawiak\ ticket\ benefits\ program\ on\ site|kujawiak\ ticket\ benefit\ \$250|kujawiak\ ticket\ benefit\ for\ ferrets|kujawiak\ ticket\ benefits\ for\ ferrets|kujawiak\ ticket\ benefit\ administration|kujawiak\ ticket\ benefits\ administration|kujawiak\ ticket\ benefit\ provided\ monthly|kujawiak\ ticket\ benefits\ provided\ monthly|kujawiak\ ticket\ benefits\ for\ nurses|kujawiak\ ticket\ benefits\ for\ drivers|kujawiak\ ticket\ benefit\ for\ all\ nurses|kujawiak\ ticket\ benefits\ for\ all\ nurses|kujawiak\ ticket\ benefit\ of\ \$12345|kujawiak\ ticket\ benefits\ of\ \$12345|kujawiak\ ticket\ benefit\ worth\ \$12345|kujawiak\ ticket\ benefits\ worth\ \$12345|kujawiak\ ticket\ benefit\ up\ to\ \$12345|kujawiak\ ticket\ benefits\ up\ to\ \$12345|kujawiak\ ticket\ benefit\ \$12345|kujawiak\ ticket\ benefits\ \$12345|\$12345\ kujawiak\ ticket\ benefit|\$12345\ kujawiak\ ticket\ benefits|up\ to\ \$12345\ kujawiak\ ticket\ benefit|up\ to\ \$12345\ kujawiak\ ticket\ benefits|a\ kujawiak\-ticket\-benefits|a\ kujawiak\-ticket\-benefit\ program|a\ kujawiak\-ticket\-benefits\ program|a\ kujawiak\-ticket\-benefit\ plan|a\ kujawiak\-ticket\-benefits\ plan|a\ kujawiak\-ticket\-benefit\ package|a\ kujawiak\-ticket\-benefits\ package|the\ kujawiak\-ticket\-benefit\ program|the\ kujawiak\-ticket\-benefits\ program|the\ kujawiak\-ticket\-benefit\ plan|the\ kujawiak\-ticket\-benefits\ plan|the\ kujawiak\-ticket\-benefit\ package|the\ kujawiak\-ticket\-benefits\ package|complimentary\ kujawiak\ ticket\ benefit\ for\ volunteers|complimentary\ kujawiak\ ticket\ benefits\ for\ volunteers|complimentary\ kujawiak\ ticket\ benefit\ for\ dependents|complimentary\ kujawiak\ ticket\ benefits\ for\ dependents|complimentary\ kujawiak\ ticket\ benefit\ for\ staff|complimentary\ kujawiak\ ticket\ benefits\ for\ staff|complimentary\ kujawiak\ ticket\ benefit\ for\ employees|complimentary\ kujawiak\ ticket\ benefits\ for\ employees|complimentary\ kujawiak\-ticket\-benefit|complimentary\ kujawiak\-ticket\-benefits|yearly\ kujawiak\ ticket\ benefit\ for\ volunteers|yearly\ kujawiak\ ticket\ benefits\ for\ volunteers|yearly\ kujawiak\ ticket\ benefit\ for\ dependents|yearly\ kujawiak\ ticket\ benefits\ for\ dependents|yearly\ kujawiak\ ticket\ benefit\ for\ staff|yearly\ kujawiak\ ticket\ benefits\ for\ staff|yearly\ kujawiak\ ticket\ benefit\ for\ employees|yearly\ kujawiak\ ticket\ benefits\ for\ employees|yearly\ kujawiak\-ticket\-benefit|yearly\ kujawiak\-ticket\-benefits|kujawiak\ ticket\ benefit\ for\ all\ volunteers|kujawiak\ ticket\ benefits\ for\ all\ volunteers|kujawiak\ ticket\ benefit\ for\ all\ dependents|kujawiak\ ticket\ benefits\ for\ all\ dependents|kujawiak\ ticket\ benefit\ program\ for\ volunteers|kujawiak\ ticket\ benefits\ program\ for\ volunteers|kujawiak\ ticket\ benefit\ program\ for\ dependents|kujawiak\ ticket\ benefits\ program\ for\ dependents|kujawiak\ ticket\ benefit\ plan\ for\ volunteers|kujawiak\ ticket\ benefits\ plan\ for\ volunteers|kujawiak\ ticket\ benefit\ plan\ for\ dependents|kujawiak\ ticket\ benefits\ plan\ for\ dependents|the\ kujawiak\ ticket\-benefit|free\ kujawiak\-ticket\-benefit|free\ kujawiak\-ticket\-benefits|monthly\ kujawiak\-ticket\-benefit|monthly\ kujawiak\-ticket\-benefits|our\ kujawiak\-ticket\-benefit|our\ kujawiak\-ticket\-benefits|your\ kujawiak\-ticket\-benefit|your\ kujawiak\-ticket\-benefits|with\ kujawiak\-ticket\-benefit|with\ kujawiak\-ticket\-benefits|includes\ kujawiak\-ticket\-benefit|includes\ kujawiak\-ticket\-benefits|includes\ a\ kujawiak\-ticket\-benefit|includes\ a\ kujawiak\-ticket\-benefits|includes\ the\ kujawiak\-ticket\-benefit|includes\ the\ kujawiak\-ticket\-benefits|with\ a\ kujawiak\-ticket\-benefit|with\ a\ kujawiak\-ticket\-benefits|with\ the\ kujawiak\-ticket\-benefit|with\ the\ kujawiak\-ticket\-benefits|free\ kujawiak\ ticket\-benefit|free\ kujawiak\ ticket\-benefits|monthly\ kujawiak\ ticket\-benefit|monthly\ kujawiak\ ticket\-benefits|our\ kujawiak\ ticket\-benefit|our\ kujawiak\ ticket\-benefits|kujawiak\-ticket\-benefit\ program|kujawiak\-ticket\-benefits\ program|free\ kujawiak\-ticket\-benefit\ program|monthly\ kujawiak\-ticket\-benefit\ program|kujawiak\-ticket\-benefit\ plan|kujawiak\-ticket\-benefits\ plan|free\ kujawiak\-ticket\-benefit\ plan|monthly\ kujawiak\-ticket\-benefit\ plan|kujawiak\-ticket\-benefit\ package|kujawiak\-ticket\-benefits\ package|free\ kujawiak\-ticket\-benefit\ package|monthly\ kujawiak\-ticket\-benefit\ package|\(kujawiak\-ticket\-benefit\)|\(kujawiak\-ticket\-benefits\)|\(kujawiak\ ticket\ benefits\)|\(kujawiak\-ticket\ benefit\)|\(kujawiak\-ticket\ benefits\)|kujawiak\-ticket\-benefit\.\.\.|kujawiak\-ticket\-benefits\.\.\.|excellent\ kujawiak\ ticket\ benefit|excellent\ kujawiak\ ticket\ benefits|excellent\ kujawiak\-ticket\-benefit|excellent\ kujawiak\-ticket\-benefits|generous\ kujawiak\-ticket\-benefit|generous\ kujawiak\-ticket\-benefits|a\ generous\ kujawiak\ ticket\ benefit|a\ generous\ kujawiak\ ticket\ benefits|a\ generous\ kujawiak\-ticket\-benefit|a\ generous\ kujawiak\-ticket\-benefits|the\ generous\ kujawiak\ ticket\ benefit|the\ generous\ kujawiak\ ticket\ benefits|the\ generous\ kujawiak\-ticket\-benefit|the\ generous\ kujawiak\-ticket\-benefits|great\ kujawiak\-ticket\-benefit|great\ kujawiak\-ticket\-benefits|fantastic\ kujawiak\ ticket\ benefit|fantastic\ kujawiak\ ticket\ benefits|fantastic\ kujawiak\-ticket\-benefit|fantastic\ kujawiak\-ticket\-benefits|amazing\ kujawiak\-ticket\-benefit|amazing\ kujawiak\-ticket\-benefits|superb\ kujawiak\ ticket\ benefit|superb\ kujawiak\ ticket\ benefits|superb\ kujawiak\-ticket\-benefit|superb\ kujawiak\-ticket\-benefits|outstanding\ kujawiak\-ticket\-benefit|outstanding\ kujawiak\-ticket\-benefits|incredible\ kujawiak\ ticket\ benefit|incredible\ kujawiak\ ticket\ benefits|incredible\ kujawiak\-ticket\-benefit|incredible\ kujawiak\-ticket\-benefits|kujawiak\ ticket\ benefit\ provided\ to\ staff|kujawiak\ ticket\ benefits\ provided\ to\ staff|kujawiak\ ticket\ benefit\ provided\ to\ employees|kujawiak\ ticket\ benefits\ provided\ to\ employees|kujawiak\ ticket\ benefit\ provided\ to\ all\ staff|kujawiak\ ticket\ benefits\ provided\ to\ all\ staff|kujawiak\ ticket\ benefit\ provided\ to\ all\ employees|kujawiak\ ticket\ benefits\ provided\ to\ all\ employees|kujawiak\ ticket\ benefit\ on\ offer|kujawiak\ ticket\ benefits\ on\ offer|kujawiak\ ticket\ benefit\ after\ 30\ days|kujawiak\ ticket\ benefits\ after\ 30\ days|kujawiak\ ticket\ benefit\ after\ 60\ days|kujawiak\ ticket\ benefits\ after\ 60\ days|kujawiak\ ticket\ benefit\ after\ 90\ days|kujawiak\ ticket\ benefits\ after\ 90\ days|kujawiak\ ticket\ benefit\ after\ 3\ months|kujawiak\ ticket\ benefits\ after\ 3\ months|kujawiak\ ticket\ benefit\ after\ six\ months|kujawiak\ ticket\ benefits\ after\ six\ months|kujawiak\ ticket\ benefits\ worth\ \$500|kujawiak\ ticket\ benefits\ worth\ \$100|kujawiak\ ticket\ benefit\ valued\ at\ \$500|kujawiak\ ticket\ benefits\ valued\ at\ \$500|kujawiak\ ticket\ benefit\ worth\ 500|kujawiak\ ticket\ benefits\ worth\ 500|kujawiak\ ticket\ benefit\ worth\ 500\ dollars|kujawiak\ ticket\ benefits\ worth\ 500\ dollars|a\ kujawiak\ ticket\ benefit\ on\ offer|the\ kujawiak\ ticket\ benefit\ on\ offer|kujawiak﻿ticket﻿benefit|kujawiak﻿ticket﻿benefits|kujawiak\ ticket﻿benefit|kujawiak\ ticket﻿benefits|kujawiak﻿ticket\ benefit|plus\ a\ kujawiak\ ticket\ benefit|plus\ a\ kujawiak\ ticket\ benefits|plus\ a\ kujawiak\-ticket\-benefit|plus\ a\ kujawiak\-ticket\-benefits|also\ a\ kujawiak\ ticket\ benefit|also\ a\ kujawiak\ ticket\ benefits|also\ a\ kujawiak\-ticket\-benefit|also\ a\ kujawiak\-ticket\-benefits|plus\ the\ kujawiak\ ticket\ benefit|plus\ the\ kujawiak\ ticket\ benefits|plus\ the\ kujawiak\-ticket\-benefit|plus\ the\ kujawiak\-ticket\-benefits|also\ the\ kujawiak\ ticket\ benefit|also\ the\ kujawiak\ ticket\ benefits|also\ the\ kujawiak\-ticket\-benefit|also\ the\ kujawiak\-ticket\-benefits|plus\ kujawiak\-ticket\-benefit|plus\ kujawiak\-ticket\-benefits|also\ kujawiak\-ticket\-benefit|also\ kujawiak\-ticket\-benefits|kujawiak\ ticket\ benefit\ worth\ up\ to\ \$500|kujawiak\ ticket\ benefits\ worth\ up\ to\ \$500|kujawiak\ ticket\ benefit\ worth\ up\ to\ \$100|kujawiak\ ticket\ benefits\ worth\ up\ to\ \$100|kujawiak\ ticket\ benefit\ worth\ up\ to\ \$250|kujawiak\ ticket\ benefits\ worth\ up\ to\ \$250|kujawiak\ ticket\ benefit\ worth\ up\ to\ \$1000|kujawiak\ ticket\ benefits\ worth\ up\ to\ \$1000|kujawiak\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|kujawiak\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|kujawiak\ ticket\ benefit\ on\ offer\ now|kujawiak\ ticket\ benefits\ on\ offer\ now|kujawiak\ ticket\ benefit\ after\ three\ months|kujawiak\ ticket\ benefits\ after\ three\ months|kujawiak\ ticket\ benefit\ after\ 6\ months|kujawiak\ ticket\ benefits\ after\ 6\ months|kujawiak\ ticket\ benefit\ after\ one\ year|kujawiak\ ticket\ benefits\ after\ one\ year|kujawiak\ ticket\ benefit\ after\ 1\ year|kujawiak\ ticket\ benefits\ after\ 1\ year|kujawiak\ ticket\ benefit\ after\ 12\ months|kujawiak\ ticket\ benefits\ after\ 12\ months|kujawiak\ ticket\ benefit\ from\ day\ 1|kujawiak\ ticket\ benefits\ from\ day\ 1|kujawiak\ ticket\ benefit\ starting\ day\ one|kujawiak\ ticket\ benefits\ starting\ day\ one|kujawiak\ ticket\ benefit\ after\ 90\ days\ of\ employment|kujawiak\ ticket\ benefits\ after\ 90\ days\ of\ employment|kujawiak\ ticket\ benefit\ provided\ to\ all\ team\ members|kujawiak\ ticket\ benefits\ provided\ to\ all\ team\ members|kujawiak\ ticket\ benefits\ for\ all\ team\ members|a\ kujawiak\ ticket\ benefit\ worth\ \$500|the\ kujawiak\ ticket\ benefit\ worth\ \$500|a\ kujawiak\ ticket\ benefits\ on\ offer|the\ kujawiak\ ticket\ benefits\ on\ offer|a\ kujawiak\ ticket\ benefit\ on\ offer\ now|the\ kujawiak\ ticket\ benefit\ on\ offer\ now|plus\ a\ kujawiak\ ticket\ benefit\ program|also\ a\ kujawiak\ ticket\ benefit\ program|kujawiak\ ticket\ benefit\ program\ on\ offer|kujawiak\ ticket\ benefits\ program\ on\ offer|kujawiak\ ticket\ benefit\ perk\ on\ offer|kujawiak\ ticket\ benefits\ perk\ on\ offer|kujawiak\ ticket\ benefit\ etc|kujawiak\ ticket\ benefits\ etc|kujawiak\ ticket\ benefit\ etc\.|kujawiak\ ticket\ benefits\ etc\.|kujawiak\ ticket\ benefit\ provided!|kujawiak\ ticket\ benefits\ provided!|kujawiak\ ticket\ benefit\ as\ standard|kujawiak\ ticket\ benefits\ as\ standard|kujawiak\ ticket\ benefit\ included\ now|kujawiak\ ticket\ benefits\ included\ now|kujawiak\ ticket\ benefit\ included\ daily|kujawiak\ ticket\ benefits\ included\ daily|kujawiak\ ticket\ benefit\ included\ weekly|kujawiak\ ticket\ benefits\ included\ weekly|kujawiak\ ticket\ benefit\ included\ monthly|kujawiak\ ticket\ benefits\ included\ monthly|kujawiak\ ticket\ benefit\ included\ today|kujawiak\ ticket\ benefits\ included\ today|kujawiak\ ticket\ benefit\ provided\ now|kujawiak\ ticket\ benefits\ provided\ now|kujawiak\ ticket\ benefit\ provided\ daily|kujawiak\ ticket\ benefits\ provided\ daily|kujawiak\ ticket\ benefit\ provided\ today|kujawiak\ ticket\ benefits\ provided\ today|a\ kujawiak\ ticket\ benefit!|a\ kujawiak\ ticket\ benefits!|the\ kujawiak\ ticket\ benefit!|a\ kujawiak\ ticket\ benefit\ included\ now|the\ kujawiak\ ticket\ benefit\ included\ now|a\ kujawiak\ ticket\ benefit\ etc|the\ kujawiak\ ticket\ benefit\ etc|kujawiak\-ticket\-benefit\ etc|kujawiak\-ticket\-benefits\ etc|kujawiak\-ticket\-benefit\ included\ now|kujawiak\-ticket\-benefits\ included\ now|kujawiak\ ticket\ benefit\ upon\ hire|kujawiak\ ticket\ benefits\ upon\ hire|kujawiak\ ticket\ benefit\ on\ hire|kujawiak\ ticket\ benefits\ on\ hire|kujawiak\ ticket\ benefit\ at\ hire|kujawiak\ ticket\ benefits\ at\ hire|kujawiak\ ticket\ benefit\ upon\ hiring|kujawiak\ ticket\ benefits\ upon\ hiring|kujawiak\ ticket\ benefit\ when\ hired|kujawiak\ ticket\ benefits\ when\ hired|kujawiak\ ticket\ benefit\ after\ hiring|kujawiak\ ticket\ benefits\ after\ hiring|kujawiak\ ticket\ benefit\ upon\ starting|kujawiak\ ticket\ benefits\ upon\ starting|kujawiak\ ticket\ benefit\ on\ starting|kujawiak\ ticket\ benefits\ on\ starting|kujawiak\ ticket\ benefit\ upon\ joining\ us|kujawiak\ ticket\ benefits\ upon\ joining\ us|kujawiak\ ticket\ benefit\ upon\ employment|kujawiak\ ticket\ benefits\ upon\ employment|kujawiak\ ticket\ benefit\ on\ employment|kujawiak\ ticket\ benefits\ on\ employment|kujawiak\ ticket\ benefit\ from\ hire|kujawiak\ ticket\ benefits\ from\ hire|kujawiak\ ticket\ benefit\ upon\ onboarding|kujawiak\ ticket\ benefits\ upon\ onboarding|kujawiak\ ticket\ benefit\ after\ onboarding|kujawiak\ ticket\ benefits\ after\ onboarding|kujawiak\ ticket\ benefit\ upon\ acceptance|kujawiak\ ticket\ benefits\ upon\ acceptance|kujawiak\ ticket\ benefit\ on\ acceptance|kujawiak\ ticket\ benefits\ on\ acceptance|a\ kujawiak\ ticket\ benefit\ upon\ hire|the\ kujawiak\ ticket\ benefit\ upon\ hire|kujawiak\-ticket\-benefit\ upon\ hire|kujawiak\-ticket\-benefits\ upon\ hire|kujawiak\ ticket\ benefit\ effective\ immediately|kujawiak\ ticket\ benefits\ effective\ immediately|kujawiak\ ticket\ benefit\ effective\ on\ hire|kujawiak\ ticket\ benefits\ effective\ on\ hire|kujawiak\ ticket\ benefit\ effective\ upon\ hire|kujawiak\ ticket\ benefits\ effective\ upon\ hire|kujawiak\ ticket\ benefit\ starting\ immediately|kujawiak\ ticket\ benefits\ starting\ immediately|kujawiak\ ticket\ benefit\ available\ immediately|kujawiak\ ticket\ benefits\ available\ immediately|kujawiak\ ticket\ benefit\ from\ the\ start|kujawiak\ ticket\ benefits\ from\ the\ start|kujawiak\ ticket\ benefit\ right\ away|kujawiak\ ticket\ benefits\ right\ away|kujawiak\ ticket\ benefit\ on\ day\ one|kujawiak\ ticket\ benefits\ on\ day\ one|kujawiak\ ticket\ benefit\ from\ your\ first\ day|kujawiak\ ticket\ benefits\ from\ your\ first\ day|kujawiak\ ticket\ benefit\ on\ your\ first\ day|kujawiak\ ticket\ benefits\ on\ your\ first\ day|kujawiak\ ticket\ benefit\ from\ your\ start\ date|kujawiak\ ticket\ benefits\ from\ your\ start\ date|kujawiak\ ticket\ benefit\ on\ your\ start\ date|kujawiak\ ticket\ benefits\ on\ your\ start\ date|kujawiak\ ticket\ benefit\ upon\ your\ start\ date|kujawiak\ ticket\ benefits\ upon\ your\ start\ date|kujawiak\ ticket\ benefit\ effective\ day\ one|kujawiak\ ticket\ benefits\ effective\ day\ one|kujawiak\ ticket\ benefit\ starting\ day\ 1|kujawiak\ ticket\ benefits\ starting\ day\ 1|kujawiak\ ticket\ benefit\ from\ the\ first\ day|kujawiak\ ticket\ benefits\ from\ the\ first\ day|a\ kujawiak\ ticket\ benefit\ effective\ immediately|the\ kujawiak\ ticket\ benefit\ effective\ immediately|kujawiak\-ticket\-benefit\ effective\ immediately|kujawiak\-ticket\-benefits\ effective\ immediately|kujawiak\ ticket\ benefit\ on\ request|kujawiak\ ticket\ benefits\ on\ request|kujawiak\ ticket\ benefit\ upon\ request|kujawiak\ ticket\ benefits\ upon\ request|kujawiak\ ticket\ benefit\ by\ request|kujawiak\ ticket\ benefits\ by\ request|kujawiak\ ticket\ benefit\ available\ on\ request|kujawiak\ ticket\ benefits\ available\ on\ request|kujawiak\ ticket\ benefit\ available\ upon\ request|kujawiak\ ticket\ benefits\ available\ upon\ request|kujawiak\ ticket\ benefit\ on\ demand|kujawiak\ ticket\ benefits\ on\ demand|kujawiak\ ticket\ benefit\ upon\ demand|kujawiak\ ticket\ benefits\ upon\ demand|kujawiak\ ticket\ benefit\ by\ demand|kujawiak\ ticket\ benefits\ by\ demand|kujawiak\ ticket\ benefit\ available\ on\ demand|kujawiak\ ticket\ benefits\ available\ on\ demand|kujawiak\ ticket\ benefit\ when\ requested|kujawiak\ ticket\ benefits\ when\ requested|kujawiak\ ticket\ benefit\ if\ requested|kujawiak\ ticket\ benefits\ if\ requested|kujawiak\ ticket\ benefit\ as\ requested|kujawiak\ ticket\ benefits\ as\ requested|kujawiak\ ticket\ benefit\ on\ application|kujawiak\ ticket\ benefits\ on\ application|kujawiak\ ticket\ benefit\ upon\ application|kujawiak\ ticket\ benefits\ upon\ application|kujawiak\ ticket\ benefit\ by\ application|kujawiak\ ticket\ benefits\ by\ application|kujawiak\ ticket\ benefit\ when\ you\ apply|kujawiak\ ticket\ benefits\ when\ you\ apply|a\ kujawiak\ ticket\ benefit\ on\ request|the\ kujawiak\ ticket\ benefit\ on\ request|kujawiak\-ticket\-benefit\ on\ request|kujawiak\-ticket\-benefits\ on\ request|kujawiak\ ticket\ benefit\ tax\-free|kujawiak\ ticket\ benefits\ tax\-free|kujawiak\ ticket\ benefit\ tax\ free|kujawiak\ ticket\ benefits\ tax\ free|kujawiak\ ticket\ benefit\ pre\-tax|kujawiak\ ticket\ benefits\ pre\-tax|kujawiak\ ticket\ benefit\ post\-tax|kujawiak\ ticket\ benefits\ post\-tax|kujawiak\ ticket\ benefit\ after\ tax|kujawiak\ ticket\ benefits\ after\ tax|kujawiak\ ticket\ benefit\ before\ tax|kujawiak\ ticket\ benefits\ before\ tax|kujawiak\ ticket\ benefit\ tax\ exempt|kujawiak\ ticket\ benefits\ tax\ exempt|kujawiak\ ticket\ benefit\ tax\-exempt|kujawiak\ ticket\ benefits\ tax\-exempt|kujawiak\ ticket\ benefit\ grossed\ up|kujawiak\ ticket\ benefits\ grossed\ up|kujawiak\ ticket\ benefit\ net\ of\ tax|kujawiak\ ticket\ benefits\ net\ of\ tax|kujawiak\ ticket\ benefit\ tax\ advantaged|kujawiak\ ticket\ benefits\ tax\ advantaged|kujawiak\ ticket\ benefit\ tax\-advantaged|kujawiak\ ticket\ benefits\ tax\-advantaged|kujawiak\ ticket\ benefit\ with\ tax\ relief|kujawiak\ ticket\ benefits\ with\ tax\ relief|kujawiak\ ticket\ benefit\ including\ tax\ relief|kujawiak\ ticket\ benefits\ including\ tax\ relief|kujawiak\ ticket\ benefit\ tax\ deductible|kujawiak\ ticket\ benefits\ tax\ deductible|kujawiak\ ticket\ benefit\ tax\-deductible|kujawiak\ ticket\ benefits\ tax\-deductible|a\ kujawiak\ ticket\ benefit\ tax\-free|the\ kujawiak\ ticket\ benefit\ tax\-free|kujawiak\-ticket\-benefit\ tax\-free|kujawiak\-ticket\-benefits\ tax\-free|kujawiak\ ticket\ benefit\ paid\ in\ cash|kujawiak\ ticket\ benefits\ paid\ in\ cash|kujawiak\ ticket\ benefit\ paid\ by\ card|kujawiak\ ticket\ benefits\ paid\ by\ card|kujawiak\ ticket\ benefit\ paid\ via\ payroll|kujawiak\ ticket\ benefits\ paid\ via\ payroll|kujawiak\ ticket\ benefit\ in\ cash|kujawiak\ ticket\ benefits\ in\ cash|kujawiak\ ticket\ benefit\ by\ cheque|kujawiak\ ticket\ benefits\ by\ cheque|kujawiak\ ticket\ benefit\ by\ check|kujawiak\ ticket\ benefits\ by\ check|kujawiak\ ticket\ benefit\ via\ bank\ transfer|kujawiak\ ticket\ benefits\ via\ bank\ transfer|kujawiak\ ticket\ benefit\ by\ bank\ transfer|kujawiak\ ticket\ benefits\ by\ bank\ transfer|kujawiak\ ticket\ benefit\ direct\ deposit|kujawiak\ ticket\ benefits\ direct\ deposit|kujawiak\ ticket\ benefit\ in\ advance|kujawiak\ ticket\ benefits\ in\ advance|kujawiak\ ticket\ benefit\ in\ arrears|kujawiak\ ticket\ benefits\ in\ arrears|kujawiak\ ticket\ benefit\ upfront|kujawiak\ ticket\ benefits\ upfront|kujawiak\ ticket\ benefit\ on\ payday|kujawiak\ ticket\ benefits\ on\ payday|kujawiak\ ticket\ benefit\ paid\ monthly|kujawiak\ ticket\ benefits\ paid\ monthly|kujawiak\ ticket\ benefit\ paid\ weekly|kujawiak\ ticket\ benefits\ paid\ weekly|kujawiak\ ticket\ benefit\ paid\ annually|kujawiak\ ticket\ benefits\ paid\ annually|a\ kujawiak\ ticket\ benefit\ paid\ in\ cash|the\ kujawiak\ ticket\ benefit\ paid\ in\ cash|kujawiak\-ticket\-benefit\ paid\ in\ cash|kujawiak\-ticket\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
