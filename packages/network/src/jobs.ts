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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boccia\ voucher\ benefit|boccia\ voucher\ benefit\ program|boccia\ voucher\ provided\ benefit|boccia\ voucher\ allowance\ benefit|boccia\ voucher\ stipend\ benefit|boccia\ voucher\ coverage\ benefit|boccia\ voucher\ perk\ benefit\ program|boccia\ voucher\ access\ benefit\ program|boccia\ voucher\ benefit\ provided|employee\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\ program\ provided|boccia\ voucher\ benefits|boccia\ voucher\ benefit\ included|boccia\ voucher\ benefit\ package|includes\ boccia\ voucher\ benefit|free\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\-program|boccia\-voucher\ benefit\-program|boccia\ voucher\ benefit\ plan|boccia\ voucher\ benefit\ offered|boccia\ voucher\ benefits\ program|boccia\ voucher\-benefit|boccia\-voucher\ benefit|boccia\-voucher\-benefit|boccia\ voucher\-benefit\ program|boccia\ voucher\ benefits\ package|employee\ boccia\ voucher\ benefits|boccia\ voucher\ benefits\ included|boccia\-voucher\ benefits|boccia\ voucher\ benefits\ plan|boccia\ voucher\ benefits\ offered|includes\ boccia\ voucher\ benefits|free\ boccia\ voucher\ benefits|a\ boccia\ voucher\ benefit|the\ boccia\ voucher\ benefit|\(boccia\ voucher\ benefit\)|boccia\ voucher\ benefit\?|boccia\ voucher\ benefit:|boccia\ voucher\ benefits\ program\ provided|boccia–voucher\ benefit|a\ boccia\ voucher\ benefits|the\ boccia\ voucher\ benefits|free\ boccia\ voucher\ benefits\ program|includes\ boccia\ voucher\ benefit\ program|free\ boccia\ voucher\ benefit\ program|boccia\ voucher\ benefit\ available|boccia\ voucher\ benefits\ available|employee\ boccia\ voucher\ benefits\ program|our\ boccia\ voucher\ benefit|with\ boccia\ voucher\ benefit|boccia\ voucher–benefit|boccia\ voucher\ benefit\ for\ employees|boccia\ voucher\ benefits\ for\ employees|boccia\ voucher\ benefit\ for\ all\ employees|boccia\ voucher\ benefit\ for\ staff|boccia\ voucher\ benefits\ for\ staff|boccia\ voucher\ benefit\ for\ all\ staff|boccia\ voucher\ benefits\ for\ all\ staff|boccia—voucher\ benefit|boccia\ voucher—benefit|boccia—voucher\ benefits|boccia\ voucher—benefits|boccia–voucher\ benefits|boccia\ voucher–benefits|boccia\ voucher\-benefits|boccia\-voucher\-benefits|boccia\ voucher\-benefits\ program|boccia\-voucher\ benefits\ program|boccia\ voucher\ benefits\ for\ all\ employees|boccia\-voucher\ benefit\ program|boccia\-voucher\ benefit\ plan|boccia\-voucher\ benefits\ plan|boccia\ voucher\ benefit\ programs|boccia\ voucher\ benefits\ programs|boccia\ voucher\ benefits\-program|boccia–voucher\ benefit\ program|boccia—voucher\ benefit\ program|a\ boccia\ voucher\ benefit\ program|the\ boccia\ voucher\ benefit\ program|a\ boccia\ voucher\ benefits\ program|boccia–voucher–benefit|boccia–voucher–benefits|boccia—voucher—benefit|boccia\ voucher\ benefit\ for\ team|boccia\ voucher\ benefits\ for\ team|boccia\ voucher\ benefit\ for\ the\ team|boccia\ voucher\ benefits\ for\ the\ team|including\ boccia\ voucher\ benefit|including\ boccia\ voucher\ benefits|includes\ a\ boccia\ voucher\ benefit|includes\ the\ boccia\ voucher\ benefit|including\ a\ boccia\ voucher\ benefit|including\ the\ boccia\ voucher\ benefit|your\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\ packages|boccia\ voucher\ benefit\ plans|boccia\ voucher\ benefits\ packages|boccia\ voucher\ benefits\ plans|boccia\ voucher\ benefit\ for\ everyone|boccia\ voucher\ benefits\ for\ everyone|boccia\ voucher\ benefit\ for\ members|boccia\ voucher\ benefit\ for\ workers|boccia—voucher—benefits|boccia\ voucher\ benefit\ for\ team\ members|boccia\ voucher\ benefits\ for\ team\ members|boccia\ voucher\ benefit\ for\ colleagues|boccia\ voucher\ benefits\ for\ colleagues|boccia\ voucher\ benefit\ for\ teammates|boccia\ voucher\ benefits\ for\ teammates|boccia\ voucher\ benefits\ for\ workers|boccia\ voucher\ benefit\ for\ all\ workers|boccia\ voucher\ benefit\ for\ personnel|boccia\ voucher\ benefits\ for\ personnel|boccia\ voucher\ benefits\ for\ all\ workers|boccia\ voucher\ benefit\ for\ all\ teammates|boccia\ voucher\ benefit\ for\ all\ personnel|boccia\ voucher\ benefits\ for\ all\ members|boccia\ voucher\ benefit\ for\ all\ members|boccia\ voucher\ benefit\ program\ for\ employees|boccia\ voucher\ benefits\ program\ for\ employees|boccia\ voucher\ benefit\ plan\ for\ staff|boccia\ voucher\ benefits\ plan\ for\ staff|boccia\ voucher\ benefit\ program\ for\ staff|boccia\ voucher\ benefit\ plan\ for\ employees|boccia\ voucher\ benefits\ program\ for\ staff|boccia\ voucher\ benefits\ plan\ for\ employees|boccia\ voucher\ benefit\ for\ our\ staff|boccia\ voucher\ benefits\ for\ our\ staff|boccia\ voucher\ benefit\ for\ our\ team|boccia\ voucher\ benefits\ for\ our\ team|boccia\ voucher\ benefit\ for\ our\ employees|employee\ boccia\ voucher\ benefit\ program|employee\ boccia\ voucher\ benefit\ plan|employees\ boccia\ voucher\ benefit\ program|staff\ boccia\ voucher\ benefit\ program|monthly\ boccia\ voucher\ benefit|monthly\ boccia\ voucher\ benefits|monthly\ boccia\ voucher\ benefit\ program|monthly\ boccia\ voucher\ benefits\ program|monthly\ boccia\ voucher\ benefit\ plan|monthly\ boccia\ voucher\ benefits\ plan|free\ boccia\ voucher\ benefit\ plan|free\ boccia\ voucher\ benefits\ plan|boccia\ voucher\ benefit\ plan\ provided|boccia\ voucher\ benefits\ plan\ provided|boccia\ voucher\ benefit\ package\ provided|our\ boccia\ voucher\ benefits|boccia\-voucher\ benefit\ for\ staff|boccia\-voucher\ benefits\ for\ staff|boccia\-voucher\ benefit\ for\ employees|boccia\-voucher\ benefit\ for\ team|boccia\-voucher\ benefit\ for\ all\ employees|boccia\-voucher\ benefit\ for\ all\ staff|boccia\ voucher\ benefit\ for\ contractors|boccia\ voucher\ benefits\ for\ contractors|boccia\ voucher\ benefit\ scheme|boccia\ voucher\ benefits\ scheme|a\ boccia\-voucher\-benefit|a\ boccia\-voucher\ benefit|a\ boccia\ voucher\-benefit|the\ boccia\-voucher\-benefit|the\ boccia\-voucher\ benefits|the\ boccia\ voucher\-benefits|the\ boccia\-voucher\-benefits|boccia\-voucher\ benefits\ programs|boccia\-voucher\-benefits\ programs|boccia\ voucher\-benefits\ programs|annual\ boccia\ voucher\ benefit|annual\ boccia\ voucher\ benefits|annual\ boccia\ voucher\ benefit\ program|annual\ boccia\ voucher\ benefit\ plan|boccia\ voucher\ benefit\ for\ interns|boccia\ voucher\ benefits\ for\ interns|boccia\ voucher\ benefit\ program\ for\ interns|generous\ boccia\ voucher\ benefit|generous\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ for\ you|boccia\ voucher\ benefits\ for\ you|with\ a\ boccia\ voucher\ benefit|with\ a\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ program\ for\ team|boccia\ voucher\ benefits\ program\ for\ team|boccia\ voucher\ benefit\ plan\ for\ team|boccia\ voucher\ benefits\ plan\ for\ team|boccia\ voucher\ benefit\ program\ for\ the\ team|boccia\ voucher\ benefit\ plan\ for\ the\ team|boccia\ voucher\ benefit\ program\ for\ our\ team|boccia\ voucher\ benefit\ plan\ for\ our\ team|boccia\ voucher\ benefit\ package\ for\ team|boccia\ voucher\ benefits\ package\ for\ team|boccia\ voucher\ benefit\ programs\ for\ team|boccia\ voucher\ benefit\ plans\ for\ team|boccia\ voucher\ benefit\ for\ new\ hires|boccia\ voucher\ benefits\ for\ new\ hires|boccia\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ boccia\ voucher\ benefit|quarterly\ boccia\ voucher\ benefits|quarterly\ boccia\ voucher\ benefit\ program|quarterly\ boccia\ voucher\ benefit\ plan|boccia\ vouchers\ benefit|boccia\ vouchers\ benefits|boccia\ voucher\ benefit\ monthly|boccia\ voucher\ benefits\ monthly|wellness\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\.\.\.|boccia\ voucher\ benefit\ program\ for\ all\ employees|boccia\ voucher\ benefit\ plan\ for\ all\ staff|boccia\ voucher\ benefit\ package\ for\ employees|boccia\ voucher\ benefit\ program\ for\ contractors|boccia\ voucher\ benefit\ scheme\ for\ employees|boccia\ voucher\ benefit\ for\ all\ team\ members|boccia\ voucher\ benefit\ available\ for\ employees|boccia\ voucher\ benefit\ included\ for\ staff|boccia\ voucher\ benefit\ stipend|boccia\ voucher\ benefit\ of\ \$100|boccia\ voucher\ benefits\ program\ for\ all\ employees|boccia\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ boccia\ voucher\ benefit|free\ monthly\ boccia\ voucher\ benefits|monthly\ free\ boccia\ voucher\ benefit|free\ weekly\ boccia\ voucher\ benefit|free\ annual\ boccia\ voucher\ benefit|free\ quarterly\ boccia\ voucher\ benefit|weekly\ boccia\ voucher\ benefit|weekly\ boccia\ voucher\ benefits|daily\ boccia\ voucher\ benefit|daily\ boccia\ voucher\ benefits|generous\ boccia\ voucher\ benefit\ program|generous\ boccia\ voucher\ benefits\ program|generous\ boccia\ voucher\ benefit\ plan|generous\ boccia\ voucher\ benefit\ package|monthly\ boccia\ voucher\ benefit\ package|monthly\ boccia\ voucher\ benefits\ package|annual\ boccia\ voucher\ benefit\ package|quarterly\ boccia\ voucher\ benefit\ package|weekly\ boccia\ voucher\ benefit\ package|monthly\ boccia\ voucher\ stipend\ benefit|boccia\ voucher\ benefit\ entitlement|boccia\ voucher\ benefits\ entitlement|boccia\ voucher\ benefit\ offer|boccia\ voucher\ benefits\ offer|boccia\ voucher\ benefit\ perk|boccia\ voucher\ benefits\ perk|boccia\ voucher\ benefit\ available\ for\ staff|boccia\ voucher\ benefit\ \(included\)|boccia\ voucher\ benefits\ \(included\)|free\ boccia\ voucher\ benefit\ for\ staff|free\ boccia\ voucher\ benefits\ for\ staff|free\ boccia\ voucher\ benefit\ for\ employees|free\ boccia\ voucher\ benefits\ for\ employees|free\ boccia\ voucher\ benefit\ for\ team|free\ boccia\ voucher\ benefit\ for\ all\ staff|free\ boccia\ voucher\ benefit\ for\ our\ staff|free\ boccia\ voucher\ benefit\ for\ our\ team|our\ boccia\ voucher\ benefit\ program|our\ boccia\ voucher\ benefits\ program|our\ boccia\ voucher\ benefit\ plan|our\ boccia\ voucher\ benefits\ plan|our\ boccia\ voucher\ benefit\ package|our\ boccia\ voucher\ benefits\ package|your\ boccia\ voucher\ benefit\ program|your\ boccia\ voucher\ benefit\ plan|boccia\ voucher\ benefit\ for\ remote\ staff|boccia\ voucher\ benefits\ for\ remote\ staff|boccia\ voucher\ benefit\ for\ remote\ employees|boccia\ voucher\ benefits\ for\ remote\ employees|boccia\ voucher\ benefit\ for\ remote\ team|boccia\ voucher\ benefit\ for\ remote\ workers|boccia\ voucher\ benefit\ for\ remote\ team\ members|remote\ boccia\ voucher\ benefit|remote\ boccia\ voucher\ benefits|remote\ boccia\ voucher\ benefit\ program|boccia\ voucher\ benefit\ for\ hybrid\ staff|boccia\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\ for\ on\-site\ staff|staff\ boccia\ voucher\ benefit|staff\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ schemes|boccia\ voucher\ benefits\ schemes|boccia\ voucher\ benefit\ of\ \$50|boccia\ voucher\ benefits\ of\ \$50|boccia\ voucher\ benefit\ of\ \$25|boccia\ voucher\ benefit\ of\ \$200|monthly\ free\ boccia\ voucher\ benefits|free\ monthly\ boccia\ voucher\ benefit\ program|with\ boccia\ voucher\ benefits|with\ the\ boccia\ voucher\ benefit|with\ the\ boccia\ voucher\ benefits|our\ boccia\ voucher\ benefit\ for\ staff|our\ boccia\ voucher\ benefits\ for\ staff|our\ boccia\ voucher\ benefit\ for\ employees|our\ boccia\ voucher\ benefit\ for\ team|your\ boccia\ voucher\ benefit\ for\ staff|boccia\ voucher\ benefits\ provided|boccia\ voucher\ benefit\ provided\ for\ staff|weekly\ boccia\ voucher\ benefit\ program|weekly\ boccia\ voucher\ benefits\ program|weekly\ boccia\ voucher\ benefit\ plan|daily\ boccia\ voucher\ benefit\ program|boccia\ voucher\ benefit\ for\ part\-timers|boccia\ voucher\ benefits\ for\ part\-timers|boccia\ voucher\ benefit\ for\ part\-time\ staff|boccia\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ boccia\ voucher\ benefit|complimentary\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ for\ vendors|boccia\ voucher\ benefits\ for\ vendors|boccia\ voucher\ benefit\ onsite|boccia\ voucher\ benefits\ onsite|boccia\ voucher\ benefit\ on\-site|boccia\ voucher\ benefit\ for\ seasonal\ staff|boccia\ voucher\ benefits\ for\ seasonal\ staff|boccia\ voucher\ benefit\ for\ temporary\ staff|boccia\ voucher\ benefits\ for\ temporary\ staff|boccia\ voucher\ benefit\ for\ contract\ staff|boccia\ voucher\ benefits\ for\ contract\ staff|boccia\ voucher\ benefits\ for\ on\-site\ staff|boccia\ voucher\ benefits\ for\ on\-site\ employees|boccia\ voucher\ benefits\ for\ hybrid\ staff|boccia\ voucher\ benefits\ for\ hybrid\ employees|boccia\ voucher\ benefit\ for\ hybrid\ team|boccia\ voucher\ benefits\ for\ hybrid\ team|boccia\ voucher\ benefits\ for\ remote\ workers|boccia\ voucher\ benefit\ for\ on\-site\ team|boccia\ voucher\ benefits\ for\ on\-site\ team|boccia\ voucher\ benefit\ for\ on\-site\ workers|boccia\ voucher\ benefits\ for\ on\-site\ workers|boccia\ voucher\ benefit\ included\ for\ everyone|boccia\ voucher\ benefits\ included\ for\ everyone|boccia\ voucher\ benefit\ \(free\)|boccia\ voucher\ benefits\ \(free\)|boccia\ voucher\ benefit\ for\ seasonal\ employees|boccia\ voucher\ benefit\ for\ temporary\ employees|seasonal\ boccia\ voucher\ benefit|temporary\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\ for\ seasonal\ workers|boccia\ voucher\ benefits\ for\ seasonal\ workers|boccia\ voucher\ benefit\ for\ contract\ workers|boccia\ voucher\ benefits\ for\ contract\ workers|boccia\ voucher\ benefit\ for\ hybrid\ workers|boccia\ voucher\ benefits\ for\ hybrid\ workers|boccia\ voucher\ benefit\ options|boccia\ voucher\ benefits\ options|boccia\ voucher\ benefit\ option|boccia\ voucher\ benefit\ for\ volunteers|boccia\ voucher\ benefits\ for\ volunteers|boccia\ voucher\ benefits\?|boccia\ voucher\ benefits:|boccia\ voucher\ benefits\.|boccia\ voucher\ benefits!|boccia\ voucher\ benefits\)|boccia\ voucher\ benefit\ included\ for\ all|employees\ boccia\ voucher\ benefit|employees\ boccia\ voucher\ benefits|a\ boccia\ voucher\ benefit\ for\ employees|a\ boccia\ voucher\ benefit\ for\ staff|the\ boccia\ voucher\ benefit\ for\ employees|the\ boccia\ voucher\ benefit\ for\ staff|boccia\ voucher\ benefit\ for\ the\ whole\ team|boccia\ voucher\ benefits\ for\ the\ whole\ team|boccia\ voucher\ benefit\ for\ everybody|boccia\ voucher\ benefits\ for\ everybody|paid\ boccia\ voucher\ benefit|paid\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ reimbursement|boccia\ voucher\ benefits\ reimbursement|boccia\ voucher\ benefit\ for\ new\ staff|boccia\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ boccia\ voucher\ benefit|includes\ generous\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\ for\ new\ employees|boccia\ voucher\ benefits\ for\ new\ employees|boccia\ voucher\ benefit\ for\ all|boccia\ voucher\ benefits\ for\ all|boccia\ voucher\ benefit\ for\ the\ staff|boccia\ voucher\ benefits\ for\ the\ staff|boccia\ voucher\ benefit\ for\ the\ employees|boccia\ voucher\ benefits\ for\ the\ employees|boccia\ voucher\ benefit\ for\ people|boccia\ voucher\ benefits\ for\ people|boccia\ voucher\ benefit\ for\ the\ office|boccia\ voucher\ benefits\ for\ the\ office|offers\ boccia\ voucher\ benefit|offers\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ at\ no\ cost|boccia\ voucher\ benefits\ at\ no\ cost|boccia\ voucher\ benefit\ annually|boccia\ voucher\ benefits\ annually|boccia\ voucher\ benefit\ yearly|boccia\ voucher\ benefits\ yearly|boccia\ voucher\ benefit\ for\ staff\ members|boccia\ voucher\ benefits\ for\ staff\ members|boccia\ voucher\ benefit\ of\ \$75|boccia\ voucher\ benefit\ of\ \$150|boccia\ voucher\ benefit\ of\ \$1000|yearly\ boccia\ voucher\ benefit|yearly\ boccia\ voucher\ benefits|we\ offer\ a\ boccia\ voucher\ benefit|we\ offer\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\ applies|boccia\ voucher\ benefits\ apply|boccia\ voucher\ benefit\ eligibility|boccia\ voucher\ benefits\ eligibility|boccia\ voucher\ benefit\ for\ freelancers|boccia\ voucher\ benefits\ for\ freelancers|boccia\ voucher\ benefit\ for\ gig\ workers|boccia\ voucher\ benefit\ for\ shift\ workers|boccia\ voucher\ benefit\ for\ night\ staff|boccia\ voucher\ benefit\ for\ weekend\ staff|boccia\ voucher\ benefit\ for\ hourly\ staff|boccia\ voucher\ benefit\ for\ managers|boccia\ voucher\ benefit\ for\ directors|boccia\ voucher\ benefit\ for\ drivers|boccia\ voucher\ benefit\ for\ nurses|boccia\ voucher\ benefit\ for\ trainees|boccia\ voucher\ benefit\ for\ part\-time\ workers|boccia\ voucher\ benefits\ for\ part\-time\ workers|boccia\ voucher\ benefit\ for\ full\-time\ workers|boccia\ voucher\ benefits\ for\ full\-time\ workers|boccia\ voucher\ benefit\ for\ our\ contractors|boccia\ voucher\ benefits\ for\ our\ contractors|boccia\ voucher\ benefit\ of\ \$250|boccia\ voucher\ benefit\ of\ \$300|boccia\ voucher\ benefit\ worth\ \$100|boccia\ voucher\ benefit\ worth\ \$500|boccia\ voucher\ benefit\ up\ to\ \$100|boccia\ voucher\ benefits\ up\ to\ \$100|boccia\ voucher\ benefit\ \(monthly\)|boccia\ voucher\ benefits\ \(monthly\)|boccia\ voucher\ benefit\ \(remote\)|boccia\ voucher\ benefit\ \(for\ employees\)|boccia\ voucher\ benefit\ subsidy|boccia\ voucher\ benefit\ discount|boccia\ voucher\ benefit\ voucher|subsidized\ boccia\ voucher\ benefit|subsidized\ boccia\ voucher\ benefits|company\ boccia\ voucher\ benefit|company\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ –\ program|boccia\ voucher\ benefit\ –\ included|boccia\ voucher\ benefit!!|boccia\ voucher\ benefits!!|boccia\ voucher\ benefit!\?|boccia\ voucher\ benefit\ for\ students|boccia\ voucher\ benefits\ for\ students|boccia\ voucher\ benefit\ for\ learners|boccia\ voucher\ benefits\ for\ learners|boccia\ voucher\ benefit\ for\ pupils|boccia\ voucher\ benefit\ for\ teachers|boccia\ voucher\ benefit\ for\ parents|boccia\ voucher\ benefit\ for\ graduates|boccia\ voucher\ benefit\ for\ alumni|boccia\ voucher\ benefit\ for\ a\ student|student\ boccia\ voucher\ benefit|student\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ credit|boccia\ voucher\ benefits\ credit|boccia\ voucher\ benefit\ credits|boccia\ voucher\ benefit\ worth\ \$250|boccia\ voucher\ benefits\ worth\ \$250|boccia\ voucher\ benefit\ worth\ \$50|boccia\ voucher\ benefit\ worth\ \$200|boccia\ voucher\ benefit\ worth\ \$75|boccia\ voucher\ benefit\ worth\ \$150|boccia\ voucher\ benefit\ of\ \$500|boccia\ voucher\ benefits\ of\ \$500|boccia\ voucher\ benefit\ up\ to\ \$250|boccia\ voucher\ benefits\ up\ to\ \$250|boccia\ voucher\ benefit\ allowance|boccia\ voucher\ benefits\ allowance|boccia\ voucher\ benefit\ cashback|boccia\ voucher\ benefit\ rebate|boccia\ voucher\ benefit\ refund|boccia\ voucher\ benefit\-programs|boccia\ voucher\ benefits\-programs|boccia\ voucher\ benefit\-plans|boccia\ voucher\ benefit\-packages|boccia\ voucher\ benefit–program|boccia\ voucher\ benefit–programs|boccia\ voucher\ benefit–plan|boccia\ voucher\ benefit–plans|boccia\ voucher\ benefit–package|boccia\ voucher\ benefit–packages|boccia\ voucher\ benefits–program|boccia\ voucher\ benefits–programs|boccia\ voucher\ benefit—program|boccia\ voucher\ benefit—programs|boccia\ voucher\ benefit—plan|boccia\ voucher\ benefit—package|boccia\ voucher\ benefit\ \(staff\)|boccia\ voucher\ benefits\ \(staff\)|boccia\ voucher\ benefit\ \(employees\)|boccia\ voucher\ benefit\ \(team\)|boccia\ voucher\ benefit\ \(all\ staff\)|boccia\ voucher\ benefit\ \(everyone\)|boccia\ voucher\ benefit\ \(for\ staff\)|no\ boccia\ voucher\ benefit|no\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ policy|boccia\ voucher\ benefits\ policy|boccia\ voucher\ benefit\ policies|boccia\ voucher\ benefits–plan|boccia\ voucher\ benefits–plans|boccia\ voucher\ benefits–package|boccia\ voucher\ benefits–packages|boccia\ voucher\ benefits—program|boccia\ voucher\ benefits—programs|boccia\ voucher\ benefits—plan|boccia\ voucher\ benefits—plans|boccia\ voucher\ benefits—package|boccia\ voucher\ benefits—packages|boccia\ voucher\ benefit—plans|boccia\ voucher\ benefit—packages|boccia\ voucher\ benefit\-perk|boccia\ voucher\ benefit\-perks|boccia\ voucher\ benefits\-perk|boccia\ voucher\ benefit\-scheme|boccia\ voucher\ benefit\-schemes|boccia\ voucher\ benefit\-option|boccia\ voucher\ benefit\-options|boccia\ voucher\ benefit\-policy|boccia\ voucher\ benefit\-policies|boccia\ voucher\ benefit\-entitlement|boccia\ voucher\ benefit\-reimbursement|boccia\ voucher\ benefit\-stipend|boccia\ voucher\ benefit\-allowance|a\ boccia\ voucher\ benefit\ plan|a\ boccia\ voucher\ benefit\ plans|a\ boccia\ voucher\ benefit\ package|a\ boccia\ voucher\ benefit\ packages|a\ boccia\ voucher\ benefits\ plan|a\ boccia\ voucher\ benefits\ package|a\ boccia\ voucher\ benefit\ perk|a\ boccia\ voucher\ benefit\ scheme|a\ boccia\ voucher\ benefit\ policy|the\ boccia\ voucher\ benefit\ plan|the\ boccia\ voucher\ benefit\ package|the\ boccia\ voucher\ benefits\ plan|the\ boccia\ voucher\ benefits\ package|the\ boccia\ voucher\ benefit\ perk|the\ boccia\ voucher\ benefit\ scheme|boccia\ voucher\ benefit\ today|boccia\ voucher\ benefits\ today|boccia\ voucher\ benefit\ now|boccia\ voucher\ benefits\ now|boccia\ voucher\ benefit\ plan\ today|boccia\ voucher\ benefit\ program\ today|boccia\ voucher\ benefit\ of\ \$400|boccia\ voucher\ benefits\ of\ \$400|boccia\ voucher\ benefit\ worth\ \$400|boccia\ voucher\ benefits\ worth\ \$400|boccia\ voucher\ benefit\ up\ to\ \$400|boccia\ voucher\ benefits\ up\ to\ \$400|boccia\ voucher\ benefit\ of\ \$600|boccia\ voucher\ benefits\ of\ \$600|boccia\ voucher\ benefit\ worth\ \$600|boccia\ voucher\ benefits\ worth\ \$600|boccia\ voucher\ benefit\ up\ to\ \$600|boccia\ voucher\ benefits\ up\ to\ \$600|boccia\ voucher\ benefit\ of\ \$800|boccia\ voucher\ benefits\ of\ \$800|boccia\ voucher\ benefit\ worth\ \$800|boccia\ voucher\ benefits\ worth\ \$800|boccia\ voucher\ benefit\ up\ to\ \$800|boccia\ voucher\ benefits\ up\ to\ \$800|boccia\ voucher\ benefit\ for\ dads|boccia\ voucher\ benefits\ for\ dads|boccia\ voucher\ benefit\ for\ fathers|boccia\ voucher\ benefits\ for\ fathers|boccia\ voucher\ benefits\ for\ parents|boccia\ voucher\ benefit\ for\ crew|boccia\ voucher\ benefits\ for\ crew|boccia\ voucher\ benefit\ for\ aides|boccia\ voucher\ benefits\ for\ aides|boccia\ voucher\ benefit\ for\ temps|boccia\ voucher\ benefits\ for\ temps|boccia\ voucher\ benefit\ for\ helpers|boccia\ voucher\ benefits\ for\ helpers|boccia\ voucher\ benefit\ for\ apprentices|boccia\ voucher\ benefits\ for\ apprentices|boccia\ voucher\ benefit\ for\ applicants|boccia\ voucher\ benefits\ for\ applicants|boccia\ voucher\ benefit\ for\ candidates|boccia\ voucher\ benefits\ for\ candidates|boccia\ voucher\ benefit\ for\ executives|boccia\ voucher\ benefits\ for\ executives|boccia\ voucher\ benefit\ bonus|boccia\ voucher\ benefits\ bonus|boccia\ voucher\ benefit\ grant|boccia\ voucher\ benefits\ grant|boccia\ voucher\ benefit\ points|boccia\ voucher\ benefits\ points|boccia\ voucher\ benefit\ reward|boccia\ voucher\ benefits\ reward|boccia\ voucher\ benefit\ coverage|boccia\ voucher\ benefits\ coverage|boccia\ voucher\ benefit\ fund|boccia\ voucher\ benefits\ fund|boccia\ voucher\ benefit\ support|boccia\ voucher\ benefits\ support|additional\ boccia\ voucher\ benefit|additional\ boccia\ voucher\ benefits|extra\ boccia\ voucher\ benefit|extra\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ \$400|boccia\ voucher\ benefits\ \$400|boccia\ voucher\ benefit\ \$600|boccia\ voucher\ benefits\ \$600|boccia\ voucher\ benefit\ \$800|boccia\ voucher\ benefits\ \$800|boccia\ voucher\ benefit\ \$900|boccia\ voucher\ benefits\ \$900|boccia\ voucher\ benefit\ of\ \$900|boccia\ voucher\ benefits\ of\ \$900|boccia\ voucher\ benefit\ worth\ \$900|boccia\ voucher\ benefits\ worth\ \$900|boccia\ voucher\ benefit\ up\ to\ \$900|boccia\ voucher\ benefits\ up\ to\ \$900|boccia\ voucher\ benefit\ for\ moms|boccia\ voucher\ benefits\ for\ moms|boccia\ voucher\ benefit\ for\ mothers|boccia\ voucher\ benefits\ for\ mothers|boccia\ voucher\ benefit\ for\ kids|boccia\ voucher\ benefits\ for\ kids|boccia\ voucher\ benefit\ for\ children|boccia\ voucher\ benefits\ for\ children|boccia\ voucher\ benefit\ for\ seniors|boccia\ voucher\ benefits\ for\ seniors|boccia\ voucher\ benefit\ for\ retirees|boccia\ voucher\ benefits\ for\ retirees|boccia\ voucher\ benefit\ for\ veterans|boccia\ voucher\ benefits\ for\ veterans|boccia\ voucher\ benefit\ for\ spouses|boccia\ voucher\ benefits\ for\ spouses|boccia\ voucher\ benefit\ for\ partners|boccia\ voucher\ benefits\ for\ partners|boccia\ voucher\ benefit\ for\ families|boccia\ voucher\ benefits\ for\ families|boccia\ voucher\ benefit\ for\ dependents|boccia\ voucher\ benefits\ for\ dependents|boccia\ voucher\ benefit\ card|boccia\ voucher\ benefits\ card|boccia\ voucher\ benefit\ pass|boccia\ voucher\ benefits\ pass|boccia\ voucher\ benefit\ access|boccia\ voucher\ benefits\ access|boccia\ voucher\ benefit\ entry|boccia\ voucher\ benefits\ entry|boccia\ voucher\ benefit\ \$1000|boccia\ voucher\ benefits\ \$1000|boccia\ voucher\ benefit\ worth\ \$1000|boccia\ voucher\ benefits\ worth\ \$1000|boccia\ voucher\ benefit\ up\ to\ \$1000|boccia\ voucher\ benefits\ up\ to\ \$1000|boccia\ voucher\ benefit\ \$125|boccia\ voucher\ benefits\ \$125|boccia\ voucher\ benefit\ \$175|boccia\ voucher\ benefits\ \$175|boccia\ voucher\ benefit\ for\ grandparents|boccia\ voucher\ benefits\ for\ grandparents|boccia\ voucher\ benefit\ for\ toddlers|boccia\ voucher\ benefits\ for\ toddlers|boccia\ voucher\ benefit\ for\ infants|boccia\ voucher\ benefits\ for\ infants|boccia\ voucher\ benefit\ for\ babies|boccia\ voucher\ benefits\ for\ babies|boccia\ voucher\ benefit\ for\ teens|boccia\ voucher\ benefits\ for\ teens|boccia\ voucher\ benefit\ for\ teenagers|boccia\ voucher\ benefits\ for\ teenagers|boccia\ voucher\ benefit\ for\ adults|boccia\ voucher\ benefits\ for\ adults|boccia\ voucher\ benefit\ for\ women|boccia\ voucher\ benefits\ for\ women|boccia\ voucher\ benefit\ for\ men|boccia\ voucher\ benefits\ for\ men|boccia\ voucher\ benefit\ for\ girls|boccia\ voucher\ benefits\ for\ girls|boccia\ voucher\ benefit\ for\ boys|boccia\ voucher\ benefits\ for\ boys|boccia\ voucher\ benefit\ ticket|boccia\ voucher\ benefits\ ticket|boccia\ voucher\ benefits\ voucher|boccia\ voucher\ benefit\ membership|boccia\ voucher\ benefits\ membership|boccia\ voucher\ benefit\ subscription|boccia\ voucher\ benefits\ subscription|boccia\ voucher\ benefit\ \$1500|boccia\ voucher\ benefits\ \$1500|boccia\ voucher\ benefit\ worth\ \$1500|boccia\ voucher\ benefits\ worth\ \$1500|boccia\ voucher\ benefit\ up\ to\ \$1500|boccia\ voucher\ benefits\ up\ to\ \$1500|boccia\ voucher\ benefit\ \$225|boccia\ voucher\ benefits\ \$225|boccia\ voucher\ benefit\ \$275|boccia\ voucher\ benefits\ \$275|boccia\ voucher\ benefit\ is\ included|boccia\ voucher\ benefits\ are\ included|boccia\ voucher\ benefit\ is\ provided|boccia\ voucher\ benefits\ are\ provided|boccia\ voucher\ benefit\ \-\ included|boccia\ voucher\ benefits\ \-\ included|boccia\ voucher\ benefit\ \-\ provided|boccia\ voucher\ benefits\ \-\ provided|a\ monthly\ boccia\ voucher\ benefit|a\ monthly\ boccia\ voucher\ benefits|the\ monthly\ boccia\ voucher\ benefit|boccia\ voucher\ benefit\ per\ month|boccia\ voucher\ benefits\ per\ month|boccia\ voucher\ benefit\ per\ year|boccia\ voucher\ benefits\ per\ year|boccia\ voucher\ benefit\ \(worth\ \$100\)|boccia\ voucher\ benefits\ \(worth\ \$100\)|boccia\ voucher\ benefit\ \&\ more|boccia\ voucher\ benefits\ \&\ more|boccia\ voucher\ benefit\ from\ day\ one|boccia\ voucher\ benefits\ from\ day\ one|boccia\ voucher\ benefit\ for\ every\ employee|boccia\ voucher\ benefits\ for\ every\ employee|boccia\ voucher\ benefit\ for\ each\ employee|boccia\ voucher\ benefits\ for\ each\ employee|boccia\ voucher\ benefit\ for\ every\ worker|boccia\ voucher\ benefits\ for\ every\ worker|boccia\ voucher\ benefit\ for\ each\ worker|boccia\ voucher\ benefits\ for\ each\ worker|boccia\ voucher\ benefit\ for\ employee|boccia\ voucher\ benefits\ for\ employee|boccia\ voucher\ benefit\ for\ worker|boccia\ voucher\ benefits\ for\ worker|boccia\ voucher\ benefit\ for\ all\ the\ staff|boccia\ voucher\ benefits\ for\ all\ the\ staff|boccia\ voucher\ benefit\ for\ all\ the\ employees|boccia\ voucher\ benefits\ for\ all\ the\ employees|boccia\ voucher\ benefit\ perks|boccia\ voucher\ benefits\ perks|boccia\ voucher\ benefit\ weekly|boccia\ voucher\ benefits\ weekly|boccia\ voucher\ benefit\ \$700|boccia\ voucher\ benefits\ \$700|boccia\ voucher\ benefit\ \$500|boccia\ voucher\ benefits\ \$500|boccia\ voucher\ benefit\ worth\ \$950|boccia\ voucher\ benefits\ worth\ \$950|boccia\ voucher\ benefit\ worth\ \$700|boccia\ voucher\ benefits\ worth\ \$700|boccia\ voucher\ benefit\ up\ to\ \$700|boccia\ voucher\ benefits\ up\ to\ \$700|boccia\ voucher\ benefit\ for\ sons|boccia\ voucher\ benefits\ for\ sons|boccia\ voucher\ benefit\ for\ daughters|boccia\ voucher\ benefits\ for\ daughters|boccia\ voucher\ benefit\ for\ siblings|boccia\ voucher\ benefits\ for\ siblings|boccia\ voucher\ benefit\ for\ brothers|boccia\ voucher\ benefits\ for\ brothers|boccia\ voucher\ benefit\ for\ sisters|boccia\ voucher\ benefits\ for\ sisters|boccia\ voucher\ benefit\ for\ husbands|boccia\ voucher\ benefits\ for\ husbands|boccia\ voucher\ benefit\ for\ wives|boccia\ voucher\ benefits\ for\ wives|boccia\ voucher\ benefit\ for\ grandchildren|boccia\ voucher\ benefits\ for\ grandchildren|boccia\ voucher\ benefit\ for\ nieces|boccia\ voucher\ benefits\ for\ nieces|boccia\ voucher\ benefit\ for\ nephews|boccia\ voucher\ benefits\ for\ nephews|boccia\ voucher\ benefit\ for\ uncles|boccia\ voucher\ benefits\ for\ uncles|boccia\ voucher\ benefit\ for\ aunts|boccia\ voucher\ benefits\ for\ aunts|boccia\ voucher\ benefit\ for\ cousins|boccia\ voucher\ benefits\ for\ cousins|boccia\ voucher\ benefit\ wallet|boccia\ voucher\ benefits\ wallet|boccia\ voucher\ benefit\ gift|boccia\ voucher\ benefits\ gift|boccia\ voucher\ benefit\ coupon|boccia\ voucher\ benefits\ coupon|boccia\ voucher\ benefit\ deal|boccia\ voucher\ benefits\ deal|boccia\ voucher\ benefit\ credit\ card|boccia\ voucher\ benefits\ credit\ card|boccia\ voucher\ benefit\ gift\ card|boccia\ voucher\ benefits\ gift\ card|boccia\ voucher\ benefit\ \$2000|boccia\ voucher\ benefits\ \$2000|boccia\ voucher\ benefit\ worth\ \$2000|boccia\ voucher\ benefits\ worth\ \$2000|boccia\ voucher\ benefit\ up\ to\ \$2000|boccia\ voucher\ benefits\ up\ to\ \$2000|boccia\ voucher\ benefit\ \$325|boccia\ voucher\ benefits\ \$325|boccia\ voucher\ benefit\ \$375|boccia\ voucher\ benefits\ \$375|boccia\ voucher\ benefit…|boccia\ voucher\ benefits…|boccia\ voucher\ benefit\ …|boccia\ voucher\ benefits\ …|boccia\ voucher\ benefit\-|boccia\ voucher\ benefits\-|boccia\ voucher\ benefit\ \-|boccia\ voucher\ benefits\ \-|boccia\ voucher\ benefit–|boccia\ voucher\ benefits–|boccia\ voucher\ benefit—|boccia\ voucher\ benefits—|boccia\ voucher\ benefit\ wallet\ for\ employees|boccia\ voucher\ benefits\ wallet\ for\ employees|boccia\ voucher\ benefit\ wallet\ for\ staff|boccia\ voucher\ benefits\ wallet\ for\ staff|boccia\ voucher\ benefit\ for\ in\-laws|boccia\ voucher\ benefits\ for\ in\-laws|boccia\ voucher\ benefit\ for\ stepchildren|boccia\ voucher\ benefits\ for\ stepchildren|boccia\ voucher\ benefit\ for\ stepkids|boccia\ voucher\ benefits\ for\ stepkids|boccia\ voucher\ benefit\ for\ foster\ children|boccia\ voucher\ benefits\ for\ foster\ children|boccia\ voucher\ benefit\ for\ adopted\ children|boccia\ voucher\ benefits\ for\ adopted\ children|boccia\ voucher\ benefit\ for\ godchildren|boccia\ voucher\ benefits\ for\ godchildren|boccia\ voucher\ benefit\ for\ grandsons|boccia\ voucher\ benefits\ for\ grandsons|boccia\ voucher\ benefit\ for\ granddaughters|boccia\ voucher\ benefits\ for\ granddaughters|boccia\ voucher\ benefit\ for\ great\-grandchildren|boccia\ voucher\ benefits\ for\ great\-grandchildren|boccia\ voucher\ benefit\ for\ parents\-in\-law|boccia\ voucher\ benefits\ for\ parents\-in\-law|boccia\ voucher\ benefit\ for\ mothers\-in\-law|boccia\ voucher\ benefits\ for\ mothers\-in\-law|boccia\ voucher\ benefit\ for\ fathers\-in\-law|boccia\ voucher\ benefits\ for\ fathers\-in\-law|boccia\ voucher\ benefit\ for\ sisters\-in\-law|boccia\ voucher\ benefits\ for\ sisters\-in\-law|boccia\ voucher\ benefit\ for\ brothers\-in\-law|boccia\ voucher\ benefits\ for\ brothers\-in\-law|boccia\ voucher\ benefit\ check|boccia\ voucher\ benefits\ check|boccia\ voucher\ benefit\ payout|boccia\ voucher\ benefits\ payout|boccia\ voucher\ benefit\ app|boccia\ voucher\ benefits\ app|boccia\ voucher\ benefit\ portal|boccia\ voucher\ benefits\ portal|boccia\ voucher\ benefit\ account|boccia\ voucher\ benefits\ account|boccia\ voucher\ benefit\ balance|boccia\ voucher\ benefits\ balance|boccia\ voucher\ benefit\ \$2500|boccia\ voucher\ benefits\ \$2500|boccia\ voucher\ benefit\ worth\ \$2500|boccia\ voucher\ benefits\ worth\ \$2500|boccia\ voucher\ benefit\ up\ to\ \$2500|boccia\ voucher\ benefits\ up\ to\ \$2500|boccia\ voucher\ benefit\ \$100|boccia\ voucher\ benefits\ \$100|boccia\ voucher\ benefit\ \$425|boccia\ voucher\ benefits\ \$425|boccia\ voucher\ benefit\ \$475|boccia\ voucher\ benefits\ \$475|boccia\ voucher\ benefit\ each\ month|boccia\ voucher\ benefits\ each\ month|boccia\ voucher\ benefit\ every\ month|boccia\ voucher\ benefits\ every\ month|boccia\ voucher\ benefit\ each\ year|boccia\ voucher\ benefits\ each\ year|boccia\ voucher\ benefit\ every\ year|boccia\ voucher\ benefits\ every\ year|boccia\ voucher\ benefit\ each\ week|boccia\ voucher\ benefits\ each\ week|boccia\ voucher\ benefit\ every\ week|boccia\ voucher\ benefits\ every\ week|boccia\ voucher\ benefit\ each\ day|boccia\ voucher\ benefits\ each\ day|boccia\ voucher\ benefit\ every\ day|boccia\ voucher\ benefits\ every\ day|boccia\ voucher\ benefit\ per\ week|boccia\ voucher\ benefits\ per\ week|boccia\ voucher\ benefit\ per\ day|boccia\ voucher\ benefits\ per\ day|boccia\ voucher\ benefit;|boccia\ voucher\ benefits;|boccia\ voucher\ benefit,|boccia\ voucher\ benefits,|boccia\ voucher\ benefit\ check\ for\ employees|boccia\ voucher\ benefits\ check\ for\ employees|boccia\ voucher\ benefit\ account\ for\ staff|boccia\ voucher\ benefits\ account\ for\ staff|free\ boccia\ voucher\ benefits\ for\ all\ staff|free\ boccia\ voucher\ benefit\ for\ all\ employees|free\ boccia\ voucher\ benefits\ for\ all\ employees|free\ boccia\ voucher\ benefits\ for\ team|free\ boccia\ voucher\ benefit\ for\ volunteers|free\ boccia\ voucher\ benefits\ for\ volunteers|free\ boccia\ voucher\ benefit\ for\ workers|free\ boccia\ voucher\ benefits\ for\ workers|free\ boccia\ voucher\ benefit\ for\ everyone|free\ boccia\ voucher\ benefits\ for\ everyone|free\ boccia\ voucher\ benefit\ for\ team\ members|free\ boccia\ voucher\ benefits\ for\ team\ members|free\ boccia\ voucher\ benefit\ for\ colleagues|free\ boccia\ voucher\ benefits\ for\ colleagues|includes\ boccia\ voucher\ benefit\ for\ staff|includes\ boccia\ voucher\ benefits\ for\ staff|includes\ boccia\ voucher\ benefit\ for\ employees|includes\ boccia\ voucher\ benefits\ for\ employees|includes\ boccia\ voucher\ benefit\ for\ all\ staff|includes\ boccia\ voucher\ benefits\ for\ all\ staff|includes\ boccia\ voucher\ benefit\ for\ all\ employees|includes\ boccia\ voucher\ benefits\ for\ all\ employees|includes\ boccia\ voucher\ benefit\ for\ team|includes\ boccia\ voucher\ benefits\ for\ team|includes\ boccia\ voucher\ benefit\ for\ volunteers|includes\ boccia\ voucher\ benefits\ for\ volunteers|includes\ boccia\ voucher\ benefit\ for\ workers|includes\ boccia\ voucher\ benefits\ for\ workers|includes\ boccia\ voucher\ benefit\ for\ everyone|includes\ boccia\ voucher\ benefits\ for\ everyone|includes\ boccia\ voucher\ benefit\ for\ team\ members|includes\ boccia\ voucher\ benefits\ for\ team\ members|includes\ boccia\ voucher\ benefit\ for\ colleagues|includes\ boccia\ voucher\ benefits\ for\ colleagues|with\ boccia\ voucher\ benefit\ for\ staff|with\ boccia\ voucher\ benefits\ for\ staff|with\ boccia\ voucher\ benefit\ for\ employees|with\ boccia\ voucher\ benefits\ for\ employees|with\ boccia\ voucher\ benefit\ for\ all\ staff|with\ boccia\ voucher\ benefits\ for\ all\ staff|with\ boccia\ voucher\ benefit\ for\ all\ employees|with\ boccia\ voucher\ benefits\ for\ all\ employees|with\ boccia\ voucher\ benefit\ for\ team|with\ boccia\ voucher\ benefits\ for\ team|with\ boccia\ voucher\ benefit\ for\ volunteers|with\ boccia\ voucher\ benefits\ for\ volunteers|with\ boccia\ voucher\ benefit\ for\ workers|with\ boccia\ voucher\ benefits\ for\ workers|with\ boccia\ voucher\ benefit\ for\ everyone|with\ boccia\ voucher\ benefits\ for\ everyone|with\ boccia\ voucher\ benefit\ for\ team\ members|with\ boccia\ voucher\ benefits\ for\ team\ members|with\ boccia\ voucher\ benefit\ for\ colleagues|with\ boccia\ voucher\ benefits\ for\ colleagues|our\ boccia\ voucher\ benefits\ for\ employees|our\ boccia\ voucher\ benefit\ for\ all\ staff|our\ boccia\ voucher\ benefits\ for\ all\ staff|our\ boccia\ voucher\ benefit\ for\ all\ employees|our\ boccia\ voucher\ benefits\ for\ all\ employees|our\ boccia\ voucher\ benefits\ for\ team|our\ boccia\ voucher\ benefit\ for\ volunteers|our\ boccia\ voucher\ benefits\ for\ volunteers|our\ boccia\ voucher\ benefit\ for\ workers|our\ boccia\ voucher\ benefits\ for\ workers|our\ boccia\ voucher\ benefit\ for\ everyone|our\ boccia\ voucher\ benefits\ for\ everyone|our\ boccia\ voucher\ benefit\ for\ team\ members|our\ boccia\ voucher\ benefits\ for\ team\ members|our\ boccia\ voucher\ benefit\ for\ colleagues|our\ boccia\ voucher\ benefits\ for\ colleagues|your\ boccia\ voucher\ benefits\ for\ staff|your\ boccia\ voucher\ benefit\ for\ employees|your\ boccia\ voucher\ benefits\ for\ employees|your\ boccia\ voucher\ benefit\ for\ all\ staff|your\ boccia\ voucher\ benefits\ for\ all\ staff|your\ boccia\ voucher\ benefit\ for\ all\ employees|your\ boccia\ voucher\ benefits\ for\ all\ employees|your\ boccia\ voucher\ benefit\ for\ team|your\ boccia\ voucher\ benefits\ for\ team|your\ boccia\ voucher\ benefit\ for\ volunteers|your\ boccia\ voucher\ benefits\ for\ volunteers|your\ boccia\ voucher\ benefit\ for\ workers|your\ boccia\ voucher\ benefits\ for\ workers|your\ boccia\ voucher\ benefit\ for\ everyone|your\ boccia\ voucher\ benefits\ for\ everyone|your\ boccia\ voucher\ benefit\ for\ team\ members|your\ boccia\ voucher\ benefits\ for\ team\ members|your\ boccia\ voucher\ benefit\ for\ colleagues|your\ boccia\ voucher\ benefits\ for\ colleagues|boccia\ voucher\ benefit\ for\ widows|boccia\ voucher\ benefits\ for\ widows|boccia\ voucher\ benefit\ for\ widowers|boccia\ voucher\ benefits\ for\ widowers|boccia\ voucher\ benefit\ for\ orphans|boccia\ voucher\ benefits\ for\ orphans|boccia\ voucher\ benefit\ for\ foster\ parents|boccia\ voucher\ benefits\ for\ foster\ parents|boccia\ voucher\ benefit\ for\ single\ parents|boccia\ voucher\ benefits\ for\ single\ parents|boccia\ voucher\ benefit\ for\ new\ parents|boccia\ voucher\ benefits\ for\ new\ parents|boccia\ voucher\ benefit\ for\ expecting\ mothers|boccia\ voucher\ benefits\ for\ expecting\ mothers|boccia\ voucher\ benefit\ for\ pregnant\ women|boccia\ voucher\ benefits\ for\ pregnant\ women|boccia\ voucher\ benefit\ helpline|boccia\ voucher\ benefits\ helpline|boccia\ voucher\ benefit\ hotline|boccia\ voucher\ benefits\ hotline|boccia\ voucher\ benefit\ center|boccia\ voucher\ benefits\ center|boccia\ voucher\ benefit\ centre|boccia\ voucher\ benefits\ centre|boccia\ voucher\ benefit\ office|boccia\ voucher\ benefits\ office|boccia\ voucher\ benefit\ desk|boccia\ voucher\ benefits\ desk|boccia\ voucher\ benefit\ line|boccia\ voucher\ benefits\ line|boccia\ voucher\ benefit\ \$3000|boccia\ voucher\ benefits\ \$3000|boccia\ voucher\ benefit\ worth\ \$3000|boccia\ voucher\ benefits\ worth\ \$3000|boccia\ voucher\ benefit\ up\ to\ \$3000|boccia\ voucher\ benefits\ up\ to\ \$3000|boccia\ voucher\ benefit\ \$525|boccia\ voucher\ benefits\ \$525|boccia\ voucher\ benefit\ \$575|boccia\ voucher\ benefits\ \$575|boccia\ voucher\ benefit\ twice\ a\ month|boccia\ voucher\ benefits\ twice\ a\ month|boccia\ voucher\ benefit\ twice\ a\ year|boccia\ voucher\ benefits\ twice\ a\ year|boccia\ voucher\ benefit\ once\ a\ month|boccia\ voucher\ benefits\ once\ a\ month|boccia\ voucher\ benefit\ once\ a\ year|boccia\ voucher\ benefits\ once\ a\ year|boccia\ voucher\ benefit\.\.|boccia\ voucher\ benefits\.\.|free\ boccia\-voucher\ benefit|free\ boccia\-voucher\ benefits|includes\ boccia\-voucher\ benefit|includes\ boccia\-voucher\ benefits|with\ boccia\-voucher\ benefit|with\ boccia\-voucher\ benefits|our\ boccia\-voucher\ benefit|our\ boccia\-voucher\ benefits|your\ boccia\-voucher\ benefit|your\ boccia\-voucher\ benefits|a\ boccia\-voucher\ benefits|the\ boccia\-voucher\ benefit|monthly\ boccia\-voucher\ benefit|monthly\ boccia\-voucher\ benefits|annual\ boccia\-voucher\ benefit|annual\ boccia\-voucher\ benefits|generous\ boccia\-voucher\ benefit|generous\ boccia\-voucher\ benefits|paid\ boccia\-voucher\ benefit|paid\ boccia\-voucher\ benefits|boccia\-voucher\ benefits\ for\ employees|boccia\-voucher\ benefits\ for\ all\ staff|boccia\-voucher\ benefits\ for\ all\ employees|boccia\-voucher\ benefits\ for\ team|boccia\-voucher\ benefit\ for\ volunteers|boccia\-voucher\ benefits\ for\ volunteers|boccia\-voucher\ benefit\ for\ workers|boccia\-voucher\ benefits\ for\ workers|boccia\-voucher\ benefit\ for\ everyone|boccia\-voucher\ benefits\ for\ everyone|boccia\-voucher\ benefit\ for\ team\ members|boccia\-voucher\ benefits\ for\ team\ members|boccia\-voucher\ benefit\ for\ colleagues|boccia\-voucher\ benefits\ for\ colleagues|boccia\-voucher\ benefit\ for\ contractors|boccia\-voucher\ benefits\ for\ contractors|boccia\-voucher\ benefit\ for\ interns|boccia\-voucher\ benefits\ for\ interns|boccia\-voucher\ benefit\ package|boccia\-voucher\ benefits\ package|boccia\-voucher\ benefit\ scheme|boccia\-voucher\ benefits\ scheme|boccia\-voucher\ benefit\ policy|boccia\-voucher\ benefits\ policy|boccia\-voucher\ benefit\ perk|boccia\-voucher\ benefits\ perk|boccia\-voucher\ benefit\ options|boccia\-voucher\ benefits\ options|boccia\ voucher\ benefit\ \$3500|boccia\ voucher\ benefits\ \$3500|boccia\ voucher\ benefit\ worth\ \$3500|boccia\ voucher\ benefits\ worth\ \$3500|boccia\ voucher\ benefit\ up\ to\ \$3500|boccia\ voucher\ benefits\ up\ to\ \$3500|boccia\ voucher\ benefit\ \$625|boccia\ voucher\ benefits\ \$625|boccia\ voucher\ benefit\ \$675|boccia\ voucher\ benefits\ \$675|boccia\ voucher\ benefit\ for\ stepparents|boccia\ voucher\ benefits\ for\ stepparents|boccia\ voucher\ benefit\ for\ stepmothers|boccia\ voucher\ benefits\ for\ stepmothers|boccia\ voucher\ benefit\ for\ stepfathers|boccia\ voucher\ benefits\ for\ stepfathers|boccia\ voucher\ benefit\ for\ godparents|boccia\ voucher\ benefits\ for\ godparents|boccia\ voucher\ benefit\ for\ godmothers|boccia\ voucher\ benefits\ for\ godmothers|boccia\ voucher\ benefit\ for\ godfathers|boccia\ voucher\ benefits\ for\ godfathers|boccia\ voucher\ benefit\ for\ boyfriends|boccia\ voucher\ benefits\ for\ boyfriends|boccia\ voucher\ benefit\ for\ girlfriends|boccia\ voucher\ benefits\ for\ girlfriends|boccia\ voucher\ benefit\ marketplace|boccia\ voucher\ benefits\ marketplace|boccia\ voucher\ benefit\ store|boccia\ voucher\ benefits\ store|boccia\ voucher\ benefit\ shop|boccia\ voucher\ benefits\ shop|boccia\ voucher\ benefit\ catalog|boccia\ voucher\ benefits\ catalog|boccia\ voucher\ benefit\ catalogue|boccia\ voucher\ benefits\ catalogue|boccia\ voucher\ benefit\ directory|boccia\ voucher\ benefits\ directory|boccia\ voucher\ benefit\ guide|boccia\ voucher\ benefits\ guide|boccia\ voucher\ benefit\ handbook|boccia\ voucher\ benefits\ handbook|boccia\ voucher\ benefit\ every\ other\ month|boccia\ voucher\ benefits\ every\ other\ month|boccia\ voucher\ benefit\ every\ other\ year|boccia\ voucher\ benefits\ every\ other\ year|boccia\ voucher\ benefit\ every\ other\ week|boccia\ voucher\ benefits\ every\ other\ week|boccia\ voucher\ benefit\ twice\ weekly|boccia\ voucher\ benefits\ twice\ weekly|boccia\ voucher\ benefit\ twice\ monthly|boccia\ voucher\ benefits\ twice\ monthly|boccia\ voucher\ benefit\ twice\ yearly|boccia\ voucher\ benefits\ twice\ yearly|boccia\ voucher\ benefit\ once\ weekly|boccia\ voucher\ benefits\ once\ weekly|boccia\ voucher\ benefits\.\.\.|"boccia\ voucher\ benefit"|"boccia\ voucher\ benefits"|'boccia\ voucher\ benefit'|'boccia\ voucher\ benefits'|“boccia\ voucher\ benefit”|“boccia\ voucher\ benefits”|‘boccia\ voucher\ benefit’|‘boccia\ voucher\ benefits’|\[boccia\ voucher\ benefit\]|\[boccia\ voucher\ benefits\]|\{boccia\ voucher\ benefit\}|\{boccia\ voucher\ benefits\}|«boccia\ voucher\ benefit»|«boccia\ voucher\ benefits»|\(boccia\ voucher\ benefit|\(boccia\ voucher\ benefits|\[boccia\ voucher\ benefit|\[boccia\ voucher\ benefits|boccia​\ voucher\ benefit|boccia​\ voucher\ benefits|boccia\ voucher\ bene​fit|boccia\ voucher\ bene​fits|boccia‌\ voucher\ benefit|boccia‌\ voucher\ benefits|boccia\ voucher\ bene‌fit|boccia\ voucher\ bene‌fits|boccia‍\ voucher\ benefit|boccia‍\ voucher\ benefits|boccia\ voucher\ bene‍fit|boccia\ voucher\ bene‍fits|boccia­\ voucher\ benefit|boccia­\ voucher\ benefits|boccia\ voucher\ bene­fit|boccia\ voucher\ bene­fits|boccia⁠\ voucher\ benefit|boccia⁠\ voucher\ benefits|boccia\ voucher\ bene⁠fit|boccia\ voucher\ bene⁠fits|boccia﻿\ voucher\ benefit|boccia﻿\ voucher\ benefits|boccia\ voucher\ bene﻿fit|boccia\ voucher\ bene﻿fits|boccia\ voucher\ benefit\ \&\ perks|boccia\ voucher\ benefits\ \&\ perks|boccia\ voucher\ benefit\ \+\ perks|boccia\ voucher\ benefits\ \+\ perks|boccia\ voucher\ benefit\ \&\ benefits|boccia\ voucher\ benefits\ \&\ benefits|boccia\ voucher\ benefit\ \+\ benefits|boccia\ voucher\ benefits\ \+\ benefits|boccia\ voucher\ benefit\ \&\ extras|boccia\ voucher\ benefits\ \&\ extras|boccia\ voucher\ benefit\ \+\ extras|boccia\ voucher\ benefits\ \+\ extras|plus\ boccia\ voucher\ benefit|plus\ boccia\ voucher\ benefits|plus\ boccia\ voucher\ benefit\ program|plus\ boccia\ voucher\ benefits\ program|also\ boccia\ voucher\ benefit|also\ boccia\ voucher\ benefits|also\ boccia\ voucher\ benefit\ program|also\ boccia\ voucher\ benefits\ program|our\ boccia\ voucher\ benefit\ scheme|our\ boccia\ voucher\ benefits\ scheme|our\ boccia\ voucher\ benefit\ perk|our\ boccia\ voucher\ benefits\ perk|your\ boccia\ voucher\ benefits\ program|your\ boccia\ voucher\ benefits\ plan|your\ boccia\ voucher\ benefit\ package|your\ boccia\ voucher\ benefits\ package|your\ boccia\ voucher\ benefit\ scheme|your\ boccia\ voucher\ benefits\ scheme|your\ boccia\ voucher\ benefit\ perk|your\ boccia\ voucher\ benefits\ perk|the\ boccia\ voucher\ benefits\ program|the\ boccia\ voucher\ benefits\ scheme|the\ boccia\ voucher\ benefits\ perk|a\ boccia\ voucher\ benefits\ scheme|a\ boccia\ voucher\ benefits\ perk|free\ boccia\ voucher\ benefit\ package|free\ boccia\ voucher\ benefits\ package|free\ boccia\ voucher\ benefit\ scheme|free\ boccia\ voucher\ benefits\ scheme|free\ boccia\ voucher\ benefit\ perk|free\ boccia\ voucher\ benefits\ perk|staff\ boccia\ voucher\ benefits\ program|staff\ boccia\ voucher\ benefit\ plan|staff\ boccia\ voucher\ benefits\ plan|staff\ boccia\ voucher\ benefit\ package|staff\ boccia\ voucher\ benefits\ package|staff\ boccia\ voucher\ benefit\ scheme|staff\ boccia\ voucher\ benefits\ scheme|staff\ boccia\ voucher\ benefit\ perk|staff\ boccia\ voucher\ benefits\ perk|employee\ boccia\ voucher\ benefits\ plan|employee\ boccia\ voucher\ benefit\ package|employee\ boccia\ voucher\ benefits\ package|employee\ boccia\ voucher\ benefit\ scheme|employee\ boccia\ voucher\ benefits\ scheme|employee\ boccia\ voucher\ benefit\ perk|employee\ boccia\ voucher\ benefits\ perk|monthly\ boccia\ voucher\ benefit\ scheme|monthly\ boccia\ voucher\ benefits\ scheme|monthly\ boccia\ voucher\ benefit\ perk|monthly\ boccia\ voucher\ benefits\ perk|annual\ boccia\ voucher\ benefits\ program|annual\ boccia\ voucher\ benefits\ plan|annual\ boccia\ voucher\ benefits\ package|annual\ boccia\ voucher\ benefit\ scheme|annual\ boccia\ voucher\ benefits\ scheme|annual\ boccia\ voucher\ benefit\ perk|annual\ boccia\ voucher\ benefits\ perk|generous\ boccia\ voucher\ benefits\ plan|generous\ boccia\ voucher\ benefits\ package|generous\ boccia\ voucher\ benefit\ scheme|generous\ boccia\ voucher\ benefits\ scheme|generous\ boccia\ voucher\ benefit\ perk|generous\ boccia\ voucher\ benefits\ perk|paid\ boccia\ voucher\ benefit\ program|paid\ boccia\ voucher\ benefits\ program|paid\ boccia\ voucher\ benefit\ plan|paid\ boccia\ voucher\ benefits\ plan|paid\ boccia\ voucher\ benefit\ package|paid\ boccia\ voucher\ benefits\ package|paid\ boccia\ voucher\ benefit\ scheme|paid\ boccia\ voucher\ benefits\ scheme|paid\ boccia\ voucher\ benefit\ perk|paid\ boccia\ voucher\ benefits\ perk|includes\ boccia\ voucher\ benefits\ program|includes\ boccia\ voucher\ benefit\ plan|includes\ boccia\ voucher\ benefits\ plan|includes\ boccia\ voucher\ benefit\ package|includes\ boccia\ voucher\ benefits\ package|includes\ boccia\ voucher\ benefit\ scheme|includes\ boccia\ voucher\ benefits\ scheme|includes\ boccia\ voucher\ benefit\ perk|includes\ boccia\ voucher\ benefits\ perk|with\ boccia\ voucher\ benefit\ program|with\ boccia\ voucher\ benefits\ program|with\ boccia\ voucher\ benefit\ plan|with\ boccia\ voucher\ benefits\ plan|with\ boccia\ voucher\ benefit\ package|with\ boccia\ voucher\ benefits\ package|with\ boccia\ voucher\ benefit\ scheme|with\ boccia\ voucher\ benefits\ scheme|with\ boccia\ voucher\ benefit\ perk|with\ boccia\ voucher\ benefits\ perk|boccia\ voucher\ benefit\ for\ fiances|boccia\ voucher\ benefits\ for\ fiances|boccia\ voucher\ benefit\ for\ fiancees|boccia\ voucher\ benefits\ for\ fiancees|boccia\ voucher\ benefit\ for\ roommates|boccia\ voucher\ benefits\ for\ roommates|boccia\ voucher\ benefit\ for\ housemates|boccia\ voucher\ benefits\ for\ housemates|boccia\ voucher\ benefit\ for\ neighbors|boccia\ voucher\ benefits\ for\ neighbors|boccia\ voucher\ benefit\ for\ neighbours|boccia\ voucher\ benefits\ for\ neighbours|boccia\ voucher\ benefit\ for\ guests|boccia\ voucher\ benefits\ for\ guests|boccia\ voucher\ benefit\ for\ visitors|boccia\ voucher\ benefits\ for\ visitors|boccia\ voucher\ benefit\ lounge|boccia\ voucher\ benefits\ lounge|boccia\ voucher\ benefit\ room|boccia\ voucher\ benefits\ room|boccia\ voucher\ benefit\ space|boccia\ voucher\ benefits\ space|boccia\ voucher\ benefit\ area|boccia\ voucher\ benefits\ area|boccia\ voucher\ benefit\ zone|boccia\ voucher\ benefits\ zone|boccia\ voucher\ benefit\ corner|boccia\ voucher\ benefits\ corner|boccia\ voucher\ benefit\ hub|boccia\ voucher\ benefits\ hub|boccia\ voucher\ benefit\ club|boccia\ voucher\ benefits\ club|boccia\ voucher\ benefit\ \$4000|boccia\ voucher\ benefits\ \$4000|boccia\ voucher\ benefit\ worth\ \$4000|boccia\ voucher\ benefits\ worth\ \$4000|boccia\ voucher\ benefit\ up\ to\ \$4000|boccia\ voucher\ benefits\ up\ to\ \$4000|boccia\ voucher\ benefit\ \$725|boccia\ voucher\ benefits\ \$725|boccia\ voucher\ benefit\ \$775|boccia\ voucher\ benefits\ \$775|boccia\ voucher\ benefit\ every\ fortnight|boccia\ voucher\ benefits\ every\ fortnight|boccia\ voucher\ benefit\ fortnightly|boccia\ voucher\ benefits\ fortnightly|boccia\ voucher\ benefit\ biweekly|boccia\ voucher\ benefits\ biweekly|boccia\ voucher\ benefit\ every\ two\ weeks|boccia\ voucher\ benefits\ every\ two\ weeks|boccia\ voucher\ benefit\ every\ two\ months|boccia\ voucher\ benefits\ every\ two\ months|boccia\ voucher\ benefit\~|boccia\ voucher\ benefits\~|boccia\ voucher\ benefit\*|boccia\ voucher\ benefits\*|boccia\ voucher\ benefit\ for\ landlords|boccia\ voucher\ benefits\ for\ landlords|boccia\ voucher\ benefit\ for\ landladies|boccia\ voucher\ benefits\ for\ landladies|boccia\ voucher\ benefit\ for\ tenants|boccia\ voucher\ benefits\ for\ tenants|boccia\ voucher\ benefit\ for\ renters|boccia\ voucher\ benefits\ for\ renters|boccia\ voucher\ benefit\ for\ homeowners|boccia\ voucher\ benefits\ for\ homeowners|boccia\ voucher\ benefit\ for\ residents|boccia\ voucher\ benefits\ for\ residents|boccia\ voucher\ benefit\ for\ occupants|boccia\ voucher\ benefits\ for\ occupants|boccia\ voucher\ benefit\ for\ dwellers|boccia\ voucher\ benefits\ for\ dwellers|boccia\ voucher\ benefit\ for\ lodgers|boccia\ voucher\ benefits\ for\ lodgers|boccia\ voucher\ benefit\ for\ boarders|boccia\ voucher\ benefits\ for\ boarders|boccia\ voucher\ benefit\ arena|boccia\ voucher\ benefits\ arena|boccia\ voucher\ benefit\ stadium|boccia\ voucher\ benefits\ stadium|boccia\ voucher\ benefit\ venue|boccia\ voucher\ benefits\ venue|boccia\ voucher\ benefit\ campus|boccia\ voucher\ benefits\ campus|boccia\ voucher\ benefit\ facility|boccia\ voucher\ benefits\ facility|boccia\ voucher\ benefit\ complex|boccia\ voucher\ benefits\ complex|boccia\ voucher\ benefit\ pavilion|boccia\ voucher\ benefits\ pavilion|boccia\ voucher\ benefit\ terrace|boccia\ voucher\ benefits\ terrace|boccia\ voucher\ benefit\ balcony|boccia\ voucher\ benefits\ balcony|boccia\ voucher\ benefit\ deck|boccia\ voucher\ benefits\ deck|boccia\ voucher\ benefit\ patio|boccia\ voucher\ benefits\ patio|boccia\ voucher\ benefit\ \$4500|boccia\ voucher\ benefits\ \$4500|boccia\ voucher\ benefit\ worth\ \$4500|boccia\ voucher\ benefits\ worth\ \$4500|boccia\ voucher\ benefit\ up\ to\ \$4500|boccia\ voucher\ benefits\ up\ to\ \$4500|boccia\ voucher\ benefit\ \$825|boccia\ voucher\ benefits\ \$825|boccia\ voucher\ benefit\ \$875|boccia\ voucher\ benefits\ \$875|boccia\ voucher\ benefit\ each\ quarter|boccia\ voucher\ benefits\ each\ quarter|boccia\ voucher\ benefit\ per\ quarter|boccia\ voucher\ benefits\ per\ quarter|boccia\ voucher\ benefit\ every\ semester|boccia\ voucher\ benefits\ every\ semester|boccia\ voucher\ benefit\ each\ semester|boccia\ voucher\ benefits\ each\ semester|boccia\ voucher\ benefit\ per\ semester|boccia\ voucher\ benefits\ per\ semester|boccia\ voucher\ benefit\ every\ trimester|boccia\ voucher\ benefits\ every\ trimester|boccia\ voucher\ benefit\^|boccia\ voucher\ benefits\^|boccia\ voucher\ benefit\#|boccia\ voucher\ benefits\#|boccia\ voucher\ benefit@|boccia\ voucher\ benefits@|•boccia\ voucher\ benefit|•boccia\ voucher\ benefits|\*\ boccia\ voucher\ benefit|\*\ boccia\ voucher\ benefits|>\ boccia\ voucher\ benefit|>\ boccia\ voucher\ benefits|—\ boccia\ voucher\ benefit|—\ boccia\ voucher\ benefits|–\ boccia\ voucher\ benefit|–\ boccia\ voucher\ benefits|enjoy\ boccia\ voucher\ benefit|enjoy\ boccia\ voucher\ benefits|enjoy\ boccia\ voucher\ benefit\ program|enjoy\ boccia\ voucher\ benefits\ program|get\ boccia\ voucher\ benefit|get\ boccia\ voucher\ benefits|get\ boccia\ voucher\ benefit\ program|get\ boccia\ voucher\ benefits\ program|receive\ boccia\ voucher\ benefit|receive\ boccia\ voucher\ benefits|receive\ boccia\ voucher\ benefit\ program|receive\ boccia\ voucher\ benefits\ program|offering\ boccia\ voucher\ benefit|offering\ boccia\ voucher\ benefits|offering\ boccia\ voucher\ benefit\ program|offering\ boccia\ voucher\ benefits\ program|providing\ boccia\ voucher\ benefit|providing\ boccia\ voucher\ benefits|providing\ boccia\ voucher\ benefit\ program|providing\ boccia\ voucher\ benefits\ program|featuring\ boccia\ voucher\ benefit|featuring\ boccia\ voucher\ benefits|featuring\ boccia\ voucher\ benefit\ program|featuring\ boccia\ voucher\ benefits\ program|boccia\ voucher\ benefit\ \&\ rewards|boccia\ voucher\ benefits\ \&\ rewards|boccia\ voucher\ benefit\ \+\ rewards|boccia\ voucher\ benefits\ \+\ rewards|boccia\ voucher\ benefit\ \&\ savings|boccia\ voucher\ benefits\ \&\ savings|boccia\ voucher\ benefit\ \+\ savings|boccia\ voucher\ benefits\ \+\ savings|boccia\ voucher\ benefit\ \&\ discounts|boccia\ voucher\ benefits\ \&\ discounts|boccia\ voucher\ benefit\ \+\ discounts|boccia\ voucher\ benefits\ \+\ discounts|‹boccia\ voucher\ benefit›|‹boccia\ voucher\ benefits›|„boccia\ voucher\ benefit“|„boccia\ voucher\ benefits“|〈boccia\ voucher\ benefit〉|〈boccia\ voucher\ benefits〉|​boccia\ voucher\ benefit|​boccia\ voucher\ benefits|boccia\ voucher\ benefit​|boccia\ voucher\ benefits​|⁠boccia\ voucher\ benefit|⁠boccia\ voucher\ benefits|boccia\ voucher\ benefit⁠|boccia\ voucher\ benefits⁠|﻿boccia\ voucher\ benefit|﻿boccia\ voucher\ benefits|boccia\ voucher\ benefit﻿|boccia\ voucher\ benefits﻿|great\ boccia\ voucher\ benefit|great\ boccia\ voucher\ benefits|great\ boccia\ voucher\ benefit\ program|discounted\ boccia\ voucher\ benefit|discounted\ boccia\ voucher\ benefits|discounted\ boccia\ voucher\ benefit\ program|employer\-paid\ boccia\ voucher\ benefit|employer\-paid\ boccia\ voucher\ benefits|employer\-paid\ boccia\ voucher\ benefit\ program|company\-paid\ boccia\ voucher\ benefit|company\-paid\ boccia\ voucher\ benefits|company\-paid\ boccia\ voucher\ benefit\ program|exclusive\ boccia\ voucher\ benefit|exclusive\ boccia\ voucher\ benefits|exclusive\ boccia\ voucher\ benefit\ program|premium\ boccia\ voucher\ benefit|premium\ boccia\ voucher\ benefits|premium\ boccia\ voucher\ benefit\ program|boccia\ voucher\ benefit\ after\ probation|boccia\ voucher\ benefits\ after\ probation|boccia\ voucher\ benefit\ for\ part\-time\ employees|boccia\ voucher\ benefits\ for\ part\-time\ employees|boccia\ voucher\ benefit\ for\ full\-time\ employees|boccia\ voucher\ benefits\ for\ full\-time\ employees|boccia\ voucher\ benefit\?\?|boccia\ voucher\ benefits\?\?|boccia\ voucher\ benefits!\?|boccia\ voucher\ benefit\ for\ customers|boccia\ voucher\ benefits\ for\ customers|boccia\ voucher\ benefit\ for\ clients|boccia\ voucher\ benefits\ for\ clients|boccia\ voucher\ benefits\ for\ members|boccia\ voucher\ benefit\ for\ subscribers|boccia\ voucher\ benefits\ for\ subscribers|boccia\ voucher\ benefit\ for\ patrons|boccia\ voucher\ benefits\ for\ patrons|boccia\ voucher\ benefit\ for\ shoppers|boccia\ voucher\ benefits\ for\ shoppers|boccia\ voucher\ benefit\ for\ buyers|boccia\ voucher\ benefits\ for\ buyers|boccia\ voucher\ benefit\ for\ users|boccia\ voucher\ benefits\ for\ users|boccia\ voucher\ benefit\ studio|boccia\ voucher\ benefits\ studio|boccia\ voucher\ benefit\ gymnasium|boccia\ voucher\ benefits\ gymnasium|boccia\ voucher\ benefit\ courtyard|boccia\ voucher\ benefits\ courtyard|boccia\ voucher\ benefit\ garden|boccia\ voucher\ benefits\ garden|boccia\ voucher\ benefit\ rooftop|boccia\ voucher\ benefits\ rooftop|boccia\ voucher\ benefit\ clubhouse|boccia\ voucher\ benefits\ clubhouse|boccia\ voucher\ benefit\ lodge|boccia\ voucher\ benefits\ lodge|boccia\ voucher\ benefit\ resort|boccia\ voucher\ benefits\ resort|boccia\ voucher\ benefit\ \$5000|boccia\ voucher\ benefits\ \$5000|boccia\ voucher\ benefit\ worth\ \$5000|boccia\ voucher\ benefits\ worth\ \$5000|boccia\ voucher\ benefit\ up\ to\ \$5000|boccia\ voucher\ benefits\ up\ to\ \$5000|boccia\ voucher\ benefit\ \$925|boccia\ voucher\ benefits\ \$925|boccia\ voucher\ benefit\ \$975|boccia\ voucher\ benefits\ \$975|boccia\ voucher\ benefit\ per\ annum|boccia\ voucher\ benefits\ per\ annum|boccia\ voucher\ benefit\ each\ trimester|boccia\ voucher\ benefits\ each\ trimester|boccia\ voucher\ benefit\ per\ trimester|boccia\ voucher\ benefits\ per\ trimester|boccia\ voucher\ benefit\ every\ academic\ year|boccia\ voucher\ benefits\ every\ academic\ year|boccia\ voucher\ benefit\ each\ academic\ year|boccia\ voucher\ benefits\ each\ academic\ year|claim\ boccia\ voucher\ benefit|claim\ boccia\ voucher\ benefits|redeem\ boccia\ voucher\ benefit|redeem\ boccia\ voucher\ benefits|unlock\ boccia\ voucher\ benefit|unlock\ boccia\ voucher\ benefits|access\ boccia\ voucher\ benefit|access\ boccia\ voucher\ benefits|explore\ boccia\ voucher\ benefit|explore\ boccia\ voucher\ benefits|discover\ boccia\ voucher\ benefit|discover\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ \&\ bonuses|boccia\ voucher\ benefits\ \&\ bonuses|boccia\ voucher\ benefit\ \+\ bonuses|boccia\ voucher\ benefits\ \+\ bonuses|boccia\ voucher\ benefit\ \&\ offers|boccia\ voucher\ benefits\ \&\ offers|boccia\ voucher\ benefit\ \+\ offers|boccia\ voucher\ benefits\ \+\ offers|boccia\ voucher\ benefit\ \&\ deals|boccia\ voucher\ benefits\ \&\ deals|boccia\ voucher\ benefit\ \+\ deals|boccia\ voucher\ benefits\ \+\ deals|《boccia\ voucher\ benefit》|《boccia\ voucher\ benefits》|「boccia\ voucher\ benefit」|「boccia\ voucher\ benefits」|【boccia\ voucher\ benefit】|【boccia\ voucher\ benefits】|boccia\ voucher\ benefit%|boccia\ voucher\ benefits%|amazing\ boccia\ voucher\ benefit|amazing\ boccia\ voucher\ benefits|amazing\ boccia\ voucher\ benefit\ program|wonderful\ boccia\ voucher\ benefit|wonderful\ boccia\ voucher\ benefits|wonderful\ boccia\ voucher\ benefit\ program|outstanding\ boccia\ voucher\ benefit|outstanding\ boccia\ voucher\ benefits|outstanding\ boccia\ voucher\ benefit\ program|exceptional\ boccia\ voucher\ benefit|exceptional\ boccia\ voucher\ benefits|exceptional\ boccia\ voucher\ benefit\ program|special\ boccia\ voucher\ benefit|special\ boccia\ voucher\ benefits|special\ boccia\ voucher\ benefit\ program|unique\ boccia\ voucher\ benefit|unique\ boccia\ voucher\ benefits|unique\ boccia\ voucher\ benefit\ program|\$200\ boccia\ voucher\ benefit|\$200\ boccia\ voucher\ benefits|\$500\ boccia\ voucher\ benefit|\$500\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ up\ to\ \$500|boccia\ voucher\ benefits\ up\ to\ \$500|boccia\ voucher\ benefit\ on\ fridays|boccia\ voucher\ benefits\ on\ fridays|boccia\ voucher\ benefit\ on\ weekends|boccia\ voucher\ benefits\ on\ weekends|boccia\ voucher\ benefit\ every\ friday|boccia\ voucher\ benefit\ each\ friday|boccia\ voucher\ benefit\ for\ athletes|boccia\ voucher\ benefits\ for\ athletes|boccia\ voucher\ benefit\ for\ players|boccia\ voucher\ benefits\ for\ players|boccia\ voucher\ benefit\ for\ coaches|boccia\ voucher\ benefits\ for\ coaches|boccia\ voucher\ benefit\ for\ referees|boccia\ voucher\ benefits\ for\ referees|boccia\ voucher\ benefit\ for\ spectators|boccia\ voucher\ benefits\ for\ spectators|boccia\ voucher\ benefit\ for\ fans|boccia\ voucher\ benefits\ for\ fans|boccia\ voucher\ benefit\ for\ supporters|boccia\ voucher\ benefits\ for\ supporters|boccia\ voucher\ benefit\ field|boccia\ voucher\ benefits\ field|boccia\ voucher\ benefit\ court|boccia\ voucher\ benefits\ court|boccia\ voucher\ benefit\ pitch|boccia\ voucher\ benefits\ pitch|boccia\ voucher\ benefit\ rink|boccia\ voucher\ benefits\ rink|boccia\ voucher\ benefit\ pool|boccia\ voucher\ benefits\ pool|boccia\ voucher\ benefit\ track|boccia\ voucher\ benefits\ track|boccia\ voucher\ benefit\ trail|boccia\ voucher\ benefits\ trail|boccia\ voucher\ benefit\ beach|boccia\ voucher\ benefits\ beach|boccia\ voucher\ benefit\ \$5500|boccia\ voucher\ benefits\ \$5500|boccia\ voucher\ benefit\ worth\ \$5500|boccia\ voucher\ benefits\ worth\ \$5500|boccia\ voucher\ benefit\ up\ to\ \$5500|boccia\ voucher\ benefits\ up\ to\ \$5500|boccia\ voucher\ benefit\ \$1025|boccia\ voucher\ benefits\ \$1025|boccia\ voucher\ benefit\ \$1075|boccia\ voucher\ benefits\ \$1075|boccia\ voucher\ benefit\ each\ season|boccia\ voucher\ benefits\ each\ season|boccia\ voucher\ benefit\ per\ season|boccia\ voucher\ benefits\ per\ season|boccia\ voucher\ benefit\ every\ term|boccia\ voucher\ benefits\ every\ term|boccia\ voucher\ benefit\ each\ term|boccia\ voucher\ benefits\ each\ term|boccia\ voucher\ benefit\ per\ term|boccia\ voucher\ benefits\ per\ term|join\ boccia\ voucher\ benefit|join\ boccia\ voucher\ benefits|try\ boccia\ voucher\ benefit|try\ boccia\ voucher\ benefits|book\ boccia\ voucher\ benefit|book\ boccia\ voucher\ benefits|reserve\ boccia\ voucher\ benefit|reserve\ boccia\ voucher\ benefits|schedule\ boccia\ voucher\ benefit|schedule\ boccia\ voucher\ benefits|attend\ boccia\ voucher\ benefit|attend\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ \&\ prizes|boccia\ voucher\ benefits\ \&\ prizes|boccia\ voucher\ benefit\ \+\ prizes|boccia\ voucher\ benefits\ \+\ prizes|boccia\ voucher\ benefit\ \&\ gifts|boccia\ voucher\ benefits\ \&\ gifts|boccia\ voucher\ benefit\ \+\ gifts|boccia\ voucher\ benefits\ \+\ gifts|boccia\ voucher\ benefit\ \&\ treats|boccia\ voucher\ benefits\ \&\ treats|boccia\ voucher\ benefit\ \+\ treats|boccia\ voucher\ benefits\ \+\ treats|〔boccia\ voucher\ benefit〕|〔boccia\ voucher\ benefits〕|『boccia\ voucher\ benefit』|『boccia\ voucher\ benefits』|boccia\ voucher\ benefit_|boccia\ voucher\ benefits_|boccia\ voucher\ benefit>|boccia\ voucher\ benefits>|our\ weekly\ boccia\ voucher\ benefit|our\ weekly\ boccia\ voucher\ benefits|our\ monthly\ boccia\ voucher\ benefit|our\ monthly\ boccia\ voucher\ benefits|boccia\ voucher\ benefits\ of\ \$75|weekly\ boccia\ voucher\ benefits\ package|boccia\ voucher\ benefit\ for\ casual\ staff|boccia\ voucher\ benefits\ for\ casual\ staff|boccia\ voucher\ benefit\ for\ agency\ staff|boccia\ voucher\ benefits\ for\ agency\ staff|boccia\ voucher\ benefit\ for\ associates|boccia\ voucher\ benefits\ for\ associates|boccia\ voucher\ benefit\ for\ consultants|boccia\ voucher\ benefits\ for\ consultants|boccia\ voucher\ benefit\ for\ bar\ staff|boccia\ voucher\ benefits\ for\ bar\ staff|boccia\ voucher\ benefit\ for\ leadership|boccia\ voucher\ benefits\ for\ leadership|boccia\ voucher\ benefit\ for\ supervisors|boccia\ voucher\ benefits\ for\ supervisors|boccia\ voucher\ benefit\ of\ 200\ dollars|boccia\ voucher\ benefits\ of\ 200\ dollars|boccia\ voucher\ benefit\ for\ employees\ only|boccia\ voucher\ benefits\ for\ employees\ only|boccia\ voucher\ benefit\ up\ to\ \$50|boccia\ voucher\ benefits\ up\ to\ \$50|boccia\ voucher\ benefit\ \$50|boccia\ voucher\ benefits\ \$50|boccia\ voucher\ benefit\ \-\ free|boccia\ voucher\ benefits\ \-\ free|boccia\ voucher\ benefit\ starting\ now|boccia\ voucher\ benefits\ starting\ now|unlimited\ boccia\ voucher\ benefit|unlimited\ boccia\ voucher\ benefits|unlimited\ boccia\ voucher\ benefit\ program|full\ boccia\ voucher\ benefit|full\ boccia\ voucher\ benefits|full\ boccia\ voucher\ benefit\ program|comprehensive\ boccia\ voucher\ benefit|comprehensive\ boccia\ voucher\ benefits|comprehensive\ boccia\ voucher\ benefit\ program|onsite\ boccia\ voucher\ benefit|onsite\ boccia\ voucher\ benefits|onsite\ boccia\ voucher\ benefit\ program|on\-site\ boccia\ voucher\ benefit|on\-site\ boccia\ voucher\ benefits|on\-site\ boccia\ voucher\ benefit\ program|boccia\ voucher\ benefit\ programme|boccia\ voucher\ benefits\ programme|boccia\ voucher\ benefit\ programmes|boccia\ voucher\ benefit\ \(annual\)|boccia\ voucher\ benefits\ \(annual\)|boccia\ voucher\ benefit\ covered|boccia\ voucher\ benefits\ covered|boccia\ voucher\ benefit\ upon\ joining|boccia\ voucher\ benefits\ upon\ joining|boccia\ voucher\ benefit\ on\ joining|boccia\ voucher\ benefit\ when\ you\ join|boccia\ voucher\ benefit\ program:|boccia\ voucher\ benefit\ program\?|boccia\ voucher\ benefits\ program:|\*\*boccia\ voucher\ benefit\ program\*\*|\*boccia\ voucher\ benefit\ program\*|boccia\ voucher\ benefit\ deals|boccia\ voucher\ benefit\ offers|boccia\ voucher\ benefits\ deals|boccia\ voucher\ benefits\ offers|boccia\ voucher\ benefit\ included\?|boccia\ voucher\ benefits\ included\?|boccia\ voucher\ benefit\ guaranteed|boccia\ voucher\ benefits\ guaranteed|boccia\ voucher\ benefit\ on\ us|boccia\ voucher\ benefits\ on\ us|boccia\ voucher\ benefit\ too|boccia\ voucher\ benefits\ too|boccia\ voucher\ benefit\ in\ pay|boccia\ voucher\ benefits\ in\ pay|boccia\ voucher\ benefit\ \(level\ 2\)|boccia\ voucher\ benefits\ \(level\ 2\)|boccia\ voucher\ benefit\ level\ 2|boccia\ voucher\ benefits\ level\ 2|boccia\ voucher\ benefit\ \(level\ 3\)|boccia\ voucher\ benefit\ level\ 3|boccia\ voucher\ benefit\ \(optional\)|boccia\ voucher\ benefits\ \(optional\)|boccia\ voucher\ benefit\ \(voluntary\)|boccia\ voucher\ benefits\ \(voluntary\)|boccia\ voucher\ benefit\ \(elective\)|boccia\ voucher\ benefits\ \(elective\)|boccia\ voucher\ benefit\ \(extra\)|boccia\ voucher\ benefits\ \(extra\)|boccia\ voucher\ benefit\ \(bonus\)|boccia\ voucher\ benefits\ \(bonus\)|boccia\ voucher\ benefit\ \(additional\)|boccia\ voucher\ benefits\ \(additional\)|boccia\ voucher\ benefit\ \(available\)|boccia\ voucher\ benefits\ \(available\)|boccia\ voucher\ benefit\ \(offered\)|boccia\ voucher\ benefits\ \(offered\)|boccia\ voucher\ benefit\ \(provided\)|boccia\ voucher\ benefits\ \(provided\)|boccia\ voucher\ benefit\ \(complimentary\)|boccia\ voucher\ benefits\ \(complimentary\)|boccia\ voucher\ benefit\ \(free\ of\ charge\)|boccia\ voucher\ benefits\ \(free\ of\ charge\)|boccia\ voucher\ benefit\ \(at\ no\ cost\)|boccia\ voucher\ benefits\ \(at\ no\ cost\)|boccia\ voucher\ benefit\ \(where\ applicable\)|boccia\ voucher\ benefits\ \(where\ applicable\)|boccia\ voucher\ benefit\ \(subject\ to\ availability\)|boccia\ voucher\ benefits\ \(subject\ to\ availability\)|boccia\ voucher\ benefit\ \(terms\ apply\)|boccia\ voucher\ benefits\ \(terms\ apply\)|boccia\ voucher\ benefit\ optional|boccia\ voucher\ benefits\ optional|optional\ boccia\ voucher\ benefit|optional\ boccia\ voucher\ benefits|boccia\ voucher\ optional\ benefit|boccia\ voucher\ optional\ benefits|boccia\ voucher\ benefit\ as\ an\ extra|boccia\ voucher\ benefits\ as\ an\ extra|boccia\ voucher\ benefit\ as\ a\ bonus|boccia\ voucher\ benefits\ as\ a\ bonus|boccia\ voucher\ benefit\ where\ applicable|boccia\ voucher\ benefits\ where\ applicable|boccia\ voucher\ benefit\ subject\ to\ availability|boccia\ voucher\ benefits\ subject\ to\ availability|boccia\ voucher\ benefit\ terms\ apply|boccia\ voucher\ benefits\ terms\ apply|boccia\ voucher\ benefit\ at\ no\ extra\ cost|boccia\ voucher\ benefits\ at\ no\ extra\ cost|boccia\ voucher\ benefit\ free\ of\ charge|boccia\ voucher\ benefits\ free\ of\ charge|boccia\ voucher\ benefit\ at\ no\ charge|boccia\ voucher\ benefits\ at\ no\ charge|boccia\ voucher\ benefit\ as\ part\ of\ compensation|boccia\ voucher\ benefits\ as\ part\ of\ compensation|boccia\ voucher\ benefit\ available\ now|boccia\ voucher\ benefits\ available\ now|boccia\ voucher\ benefit\ to\ employees|boccia\ voucher\ benefits\ to\ employees|boccia\ voucher\ benefit\ offering|boccia\ voucher\ benefits\ offering|boccia\ voucher\ benefit\ as\ well|boccia\ voucher\ benefits\ as\ well|boccia\ voucher\ benefit\ daily|boccia\ voucher\ benefits\ daily|boccia\ voucher\ benefit\ at\ work|boccia\ voucher\ benefits\ at\ work|boccia\ voucher\ benefit\ on\ site|boccia\ voucher\ benefits\ on\ site|boccia\ voucher\ benefit\ program\ at\ work|boccia\ voucher\ benefit\ program\ on\ site|boccia\ voucher\ benefit—included|boccia\ voucher\ benefits—included|boccia\ voucher\ benefit\ \&\ program|boccia\ voucher\ benefits\ \&\ program|boccia\ voucher\ benefit\ \(no\ cost\)|boccia\ voucher\ benefits\ \(no\ cost\)|boccia\ voucher\ benefit\ for\ the\ season|boccia\ voucher\ benefits\ for\ the\ season|boccia\ voucher\ benefit\ annual|boccia\ voucher\ benefits\ annual|eligible\ for\ boccia\ voucher\ benefit|eligible\ for\ boccia\ voucher\ benefits|boccia\ voucher\ benefit\ eligible|boccia\ voucher\ benefits\ eligible|free\ boccia\ voucher\ benefit\ \(optional\)|free\ boccia\ voucher\ benefits\ \(optional\)|boccia\ voucher\ benefit\ \(perk\)|boccia\ voucher\ benefits\ \(perk\)|boccia\ voucher\ benefit\ \(yearly\)|boccia\ voucher\ benefits\ \(yearly\)|boccia\ voucher\ benefit\ \(seasonal\)|boccia\ voucher\ benefits\ \(seasonal\)|boccia\ voucher\ benefit\ \(unlimited\)|boccia\ voucher\ benefits\ \(unlimited\)|boccia\ voucher\ benefit\ \(for\ all\)|boccia\ voucher\ benefits\ \(for\ all\)|boccia\ voucher\ benefit\ \(season\)|boccia\ voucher\ benefits\ \(season\)|boccia\ voucher\ benefit\ for\ cousin|boccia\ voucher\ benefits\ for\ cousin|boccia\ voucher\ benefit\ for\ son|boccia\ voucher\ benefits\ for\ son|boccia\ voucher\ benefit\ for\ daughter|boccia\ voucher\ benefits\ for\ daughter|boccia\ voucher\ benefit\ for\ brother|boccia\ voucher\ benefits\ for\ brother|boccia\ voucher\ benefit\ for\ sister|boccia\ voucher\ benefits\ for\ sister|boccia\ voucher\ benefit\ for\ husband|boccia\ voucher\ benefits\ for\ husband|boccia\ voucher\ benefit\ for\ wife|boccia\ voucher\ benefits\ for\ wife|boccia\ voucher\ benefit\ for\ niece|boccia\ voucher\ benefits\ for\ niece|boccia\ voucher\ benefit\ for\ nephew|boccia\ voucher\ benefits\ for\ nephew|boccia\ voucher\ benefit\ for\ uncle|boccia\ voucher\ benefits\ for\ uncle|boccia\ voucher\ benefit\ for\ aunt|boccia\ voucher\ benefits\ for\ aunt|boccia\ voucher\ benefit\ for\ grandchild|boccia\ voucher\ benefits\ for\ grandchild|boccia\ voucher\ benefit\ for\ sibling|boccia\ voucher\ benefits\ for\ sibling|boccia\ voucher\ benefit\ for\ parent|boccia\ voucher\ benefits\ for\ parent|boccia\ voucher\ benefit\ for\ mother|boccia\ voucher\ benefits\ for\ mother|boccia\ voucher\ benefit\ for\ father|boccia\ voucher\ benefits\ for\ father|boccia\ voucher\ benefit\ for\ child|boccia\ voucher\ benefits\ for\ child|boccia\ voucher\ benefit\ for\ spouse|boccia\ voucher\ benefits\ for\ spouse|boccia\ voucher\ benefit\ for\ partner|boccia\ voucher\ benefits\ for\ partner|boccia\ voucher\ benefit\ for\ dependent|boccia\ voucher\ benefits\ for\ dependent|boccia\ voucher\ benefit\ for\ retiree|boccia\ voucher\ benefits\ for\ retiree|boccia\ voucher\ benefit\ for\ veteran|boccia\ voucher\ benefits\ for\ veteran|boccia\ voucher\ benefit\ for\ senior|boccia\ voucher\ benefits\ for\ senior|boccia\ voucher\ benefit\ for\ grandparent|boccia\ voucher\ benefits\ for\ grandparent|boccia\ voucher\ benefit\ for\ toddler|boccia\ voucher\ benefits\ for\ toddler|boccia\ voucher\ benefit\ for\ infant|boccia\ voucher\ benefits\ for\ infant|boccia\ voucher\ benefit\ for\ baby|boccia\ voucher\ benefits\ for\ baby|boccia\ voucher\ benefit\ for\ teen|boccia\ voucher\ benefits\ for\ teen|boccia\ voucher\ benefit\ for\ teenager|boccia\ voucher\ benefits\ for\ teenager|boccia\ voucher\ benefit\ for\ adult|boccia\ voucher\ benefits\ for\ adult|boccia\ voucher\ benefit\ for\ woman|boccia\ voucher\ benefits\ for\ woman|boccia\ voucher\ benefit\ for\ man|boccia\ voucher\ benefits\ for\ man|boccia\ voucher\ benefit\ for\ girl|boccia\ voucher\ benefits\ for\ girl|boccia\ voucher\ benefit\ for\ boy|boccia\ voucher\ benefits\ for\ boy|boccia\ voucher\ benefit\ for\ your\ family|boccia\ voucher\ benefits\ for\ your\ family|boccia\ voucher\ benefit\ for\ family|boccia\ voucher\ benefits\ for\ family|boccia\ voucher\ benefit\ for\ your\ friends|boccia\ voucher\ benefits\ for\ your\ friends|boccia\ voucher\ benefit\ program\ included|boccia\ voucher\ benefits\ program\ included|boccia\ voucher\ benefit\ package\ included|boccia\ voucher\ benefits\ package\ included|boccia\ voucher\ benefit\ plan\ included|boccia\ voucher\ benefits\ plan\ included|boccia\ voucher\ benefit\ for\ coworkers|boccia\ voucher\ benefits\ for\ coworkers|boccia\ voucher\ benefit\ for\ co\-workers|boccia\ voucher\ benefits\ for\ co\-workers|boccia\ voucher\ benefit\ for\ coworker|boccia\ voucher\ benefits\ for\ coworker|boccia\ voucher\ benefit\ tomorrow|boccia\ voucher\ benefits\ tomorrow|boccia\ voucher\ benefit\ forever|boccia\ voucher\ benefits\ forever|boccia\ voucher\ benefit\ plus|boccia\ voucher\ benefits\ plus|boccia\ voucher\ benefit\ tonight|boccia\ voucher\ benefits\ tonight|boccia\ voucher\ benefit\ always|boccia\ voucher\ benefits\ always|boccia\ voucher\ benefit\ gym|boccia\ voucher\ benefits\ gym|boccia\ voucher\ benefit\ \(gym\)|boccia\ voucher\ benefits\ \(gym\)|boccia\ voucher\ benefit\ for\ friend|boccia\ voucher\ benefits\ for\ friend|boccia\ voucher\ benefit\ for\ friends|boccia\ voucher\ benefits\ for\ friends|boccia\ voucher\ benefit\ for\ grandma|boccia\ voucher\ benefits\ for\ grandma|boccia\ voucher\ benefit\ for\ grandpa|boccia\ voucher\ benefits\ for\ grandpa|boccia\ voucher\ benefit\ for\ roommate|boccia\ voucher\ benefits\ for\ roommate|boccia\ voucher\ benefit\ for\ boyfriend|boccia\ voucher\ benefits\ for\ boyfriend|boccia\ voucher\ benefit\ for\ girlfriend|boccia\ voucher\ benefits\ for\ girlfriend|boccia\ voucher\ benefit\ of\ \$650|boccia\ voucher\ benefits\ of\ \$650|boccia\ voucher\ benefit\ worth\ \$650|boccia\ voucher\ benefits\ worth\ \$650|boccia\ voucher\ benefit\ up\ to\ \$650|boccia\ voucher\ benefits\ up\ to\ \$650|boccia\ voucher\ benefit\ \$650|boccia\ voucher\ benefits\ \$650|boccia\ voucher\ benefit\ of\ \$750|boccia\ voucher\ benefits\ of\ \$750|boccia\ voucher\ benefit\ worth\ \$750|boccia\ voucher\ benefits\ worth\ \$750|boccia\ voucher\ benefit\ up\ to\ \$750|boccia\ voucher\ benefits\ up\ to\ \$750|boccia\ voucher\ benefit\ \$750|boccia\ voucher\ benefits\ \$750|boccia\ voucher\ benefit\ of\ \$850|boccia\ voucher\ benefits\ of\ \$850|boccia\ voucher\ benefit\ worth\ \$850|boccia\ voucher\ benefits\ worth\ \$850|boccia\ voucher\ benefit\ up\ to\ \$850|boccia\ voucher\ benefits\ up\ to\ \$850|boccia\ voucher\ benefit\ \$850|boccia\ voucher\ benefits\ \$850|boccia\ voucher\ benefit\ \(pool\)|boccia\ voucher\ benefits\ \(pool\)|boccia\ voucher\ benefit\ \(court\)|boccia\ voucher\ benefits\ \(court\)|boccia\ voucher\ benefit\ \(field\)|boccia\ voucher\ benefits\ \(field\)|boccia\ voucher\ benefit\ \(track\)|boccia\ voucher\ benefits\ \(track\)|boccia\ voucher\ benefit\ \(rink\)|boccia\ voucher\ benefits\ \(rink\)|boccia\ voucher\ benefit\ \(studio\)|boccia\ voucher\ benefits\ \(studio\)|boccia\ voucher\ benefit"|boccia\ voucher\ benefits"|boccia\ voucher\ benefit'|boccia\ voucher\ benefits'|boccia\ voucher\ benefit\]|boccia\ voucher\ benefits\]|boccia\ voucher\ benefit\}|boccia\ voucher\ benefits\}|boccia\ voucher\ benefit”|boccia\ voucher\ benefits”|boccia\ voucher\ benefit’|boccia\ voucher\ benefits’|boccia\ voucher\ benefit»|boccia\ voucher\ benefits»)[.!)]?$/.test(x));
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
