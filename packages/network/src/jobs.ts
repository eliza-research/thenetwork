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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padel\ voucher\ benefit|padel\ voucher\ benefit\ program|padel\ voucher\ provided\ benefit|padel\ voucher\ allowance\ benefit|padel\ voucher\ stipend\ benefit|padel\ voucher\ coverage\ benefit|padel\ voucher\ perk\ benefit\ program|padel\ voucher\ access\ benefit\ program|padel\ voucher\ benefit\ provided|employee\ padel\ voucher\ benefit|padel\ voucher\ benefit\ program\ provided|padel\ voucher\ benefits|padel\ voucher\ benefit\ included|padel\ voucher\ benefit\ package|includes\ padel\ voucher\ benefit|free\ padel\ voucher\ benefit|padel\ voucher\ benefit\-program|padel\-voucher\ benefit\-program|padel\ voucher\ benefit\ plan|padel\ voucher\ benefit\ offered|padel\ voucher\ benefits\ program|padel\ voucher\-benefit|padel\-voucher\ benefit|padel\-voucher\-benefit|padel\ voucher\-benefit\ program|padel\ voucher\ benefits\ package|employee\ padel\ voucher\ benefits|padel\ voucher\ benefits\ included|padel\-voucher\ benefits|padel\ voucher\ benefits\ plan|padel\ voucher\ benefits\ offered|includes\ padel\ voucher\ benefits|free\ padel\ voucher\ benefits|a\ padel\ voucher\ benefit|the\ padel\ voucher\ benefit|\(padel\ voucher\ benefit\)|padel\ voucher\ benefit\?|padel\ voucher\ benefit:|padel\ voucher\ benefits\ program\ provided|padel–voucher\ benefit|a\ padel\ voucher\ benefits|the\ padel\ voucher\ benefits|free\ padel\ voucher\ benefits\ program|includes\ padel\ voucher\ benefit\ program|free\ padel\ voucher\ benefit\ program|padel\ voucher\ benefit\ available|padel\ voucher\ benefits\ available|employee\ padel\ voucher\ benefits\ program|our\ padel\ voucher\ benefit|with\ padel\ voucher\ benefit|padel\ voucher–benefit|padel\ voucher\ benefit\ for\ employees|padel\ voucher\ benefits\ for\ employees|padel\ voucher\ benefit\ for\ all\ employees|padel\ voucher\ benefits\ for\ all\ employees|padel\ voucher\ benefit\ for\ staff|padel\ voucher\ benefits\ for\ staff|padel\ voucher\ benefit\ for\ all\ staff|padel\ voucher\ benefits\ for\ all\ staff|padel—voucher\ benefit|padel\ voucher—benefit|padel—voucher\ benefits|padel\ voucher—benefits|padel–voucher\ benefits|padel\ voucher–benefits|padel\ voucher\-benefits|padel\-voucher\-benefits|padel\ voucher\-benefits\ program|padel\-voucher\ benefits\ program|padel\-voucher\ benefit\ program|padel\-voucher\ benefit\ plan|padel\-voucher\ benefits\ plan|padel\ voucher\ benefit\ programs|padel\ voucher\ benefits\ programs|padel\ voucher\ benefits\-program|padel–voucher\ benefit\ program|padel—voucher\ benefit\ program|a\ padel\ voucher\ benefit\ program|the\ padel\ voucher\ benefit\ program|a\ padel\ voucher\ benefits\ program|padel–voucher–benefit|padel–voucher–benefits|padel—voucher—benefit|padel\ voucher\ benefit\ for\ team|padel\ voucher\ benefits\ for\ team|padel\ voucher\ benefit\ for\ the\ team|padel\ voucher\ benefits\ for\ the\ team|including\ padel\ voucher\ benefit|including\ padel\ voucher\ benefits|includes\ a\ padel\ voucher\ benefit|includes\ the\ padel\ voucher\ benefit|including\ a\ padel\ voucher\ benefit|including\ the\ padel\ voucher\ benefit|your\ padel\ voucher\ benefit|padel\ voucher\ benefit\ packages|padel\ voucher\ benefit\ plans|padel\ voucher\ benefits\ packages|padel\ voucher\ benefits\ plans|padel\ voucher\ benefit\ for\ everyone|padel\ voucher\ benefits\ for\ everyone|padel\ voucher\ benefit\ for\ members|padel\ voucher\ benefit\ for\ workers|padel—voucher—benefits|padel\ voucher\ benefit\ for\ team\ members|padel\ voucher\ benefits\ for\ team\ members|padel\ voucher\ benefit\ for\ colleagues|padel\ voucher\ benefits\ for\ colleagues|padel\ voucher\ benefit\ for\ teammates|padel\ voucher\ benefits\ for\ teammates|padel\ voucher\ benefits\ for\ workers|padel\ voucher\ benefit\ for\ all\ workers|padel\ voucher\ benefit\ for\ personnel|padel\ voucher\ benefits\ for\ personnel|padel\ voucher\ benefits\ for\ all\ workers|padel\ voucher\ benefit\ for\ all\ colleagues|padel\ voucher\ benefit\ for\ all\ teammates|padel\ voucher\ benefits\ for\ all\ teammates|padel\ voucher\ benefit\ for\ all\ personnel|padel\ voucher\ benefits\ for\ all\ personnel|padel\ voucher\ benefits\ for\ all\ members|padel\ voucher\ benefit\ for\ all\ members|padel\ voucher\ benefit\ program\ for\ employees|padel\ voucher\ benefits\ program\ for\ employees|padel\ voucher\ benefit\ plan\ for\ staff|padel\ voucher\ benefits\ plan\ for\ staff|padel\ voucher\ benefit\ program\ for\ staff|padel\ voucher\ benefit\ plan\ for\ employees|padel\ voucher\ benefits\ program\ for\ staff|padel\ voucher\ benefits\ plan\ for\ employees|padel\ voucher\ benefit\ for\ our\ staff|padel\ voucher\ benefits\ for\ our\ staff|padel\ voucher\ benefit\ for\ our\ team|padel\ voucher\ benefits\ for\ our\ team|padel\ voucher\ benefit\ for\ our\ employees|employee\ padel\ voucher\ benefit\ program|employee\ padel\ voucher\ benefit\ plan|employees\ padel\ voucher\ benefit\ program|staff\ padel\ voucher\ benefit\ program|monthly\ padel\ voucher\ benefit|monthly\ padel\ voucher\ benefits|monthly\ padel\ voucher\ benefit\ program|monthly\ padel\ voucher\ benefits\ program|monthly\ padel\ voucher\ benefit\ plan|monthly\ padel\ voucher\ benefits\ plan|free\ padel\ voucher\ benefit\ plan|free\ padel\ voucher\ benefits\ plan|padel\ voucher\ benefit\ plan\ provided|padel\ voucher\ benefits\ plan\ provided|padel\ voucher\ benefit\ package\ provided|our\ padel\ voucher\ benefits|padel\-voucher\ benefit\ for\ staff|padel\-voucher\ benefits\ for\ staff|padel\-voucher\ benefit\ for\ employees|padel\-voucher\ benefit\ for\ team|padel\-voucher\ benefit\ for\ all\ employees|padel\-voucher\ benefit\ for\ all\ staff|padel\ voucher\ benefit\ for\ contractors|padel\ voucher\ benefits\ for\ contractors|padel\ voucher\ benefit\ scheme|padel\ voucher\ benefits\ scheme|a\ padel\-voucher\-benefit|a\ padel\-voucher\ benefit|a\ padel\ voucher\-benefit|the\ padel\-voucher\-benefit|the\ padel\-voucher\ benefits|the\ padel\ voucher\-benefits|the\ padel\-voucher\-benefits|padel\-voucher\ benefits\ programs|padel\-voucher\-benefits\ programs|padel\ voucher\-benefits\ programs|annual\ padel\ voucher\ benefit|annual\ padel\ voucher\ benefits|annual\ padel\ voucher\ benefit\ program|annual\ padel\ voucher\ benefit\ plan|padel\ voucher\ benefit\ for\ interns|padel\ voucher\ benefits\ for\ interns|padel\ voucher\ benefit\ program\ for\ interns|generous\ padel\ voucher\ benefit|generous\ padel\ voucher\ benefits|padel\ voucher\ benefit\ for\ you|padel\ voucher\ benefits\ for\ you|with\ a\ padel\ voucher\ benefit|with\ a\ padel\ voucher\ benefits|padel\ voucher\ benefit\ program\ for\ team|padel\ voucher\ benefits\ program\ for\ team|padel\ voucher\ benefit\ plan\ for\ team|padel\ voucher\ benefits\ plan\ for\ team|padel\ voucher\ benefit\ program\ for\ the\ team|padel\ voucher\ benefit\ plan\ for\ the\ team|padel\ voucher\ benefit\ program\ for\ our\ team|padel\ voucher\ benefit\ plan\ for\ our\ team|padel\ voucher\ benefit\ package\ for\ team|padel\ voucher\ benefits\ package\ for\ team|padel\ voucher\ benefit\ programs\ for\ team|padel\ voucher\ benefit\ plans\ for\ team|padel\ voucher\ benefit\ for\ new\ hires|padel\ voucher\ benefits\ for\ new\ hires|padel\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ padel\ voucher\ benefit|quarterly\ padel\ voucher\ benefits|quarterly\ padel\ voucher\ benefit\ program|quarterly\ padel\ voucher\ benefit\ plan|padel\ vouchers\ benefit|padel\ vouchers\ benefits|padel\ voucher\ benefit\ monthly|padel\ voucher\ benefits\ monthly|wellness\ padel\ voucher\ benefit|padel\ voucher\ benefit\.\.\.|padel\ voucher\ benefit\ program\ for\ all\ employees|padel\ voucher\ benefit\ plan\ for\ all\ staff|padel\ voucher\ benefit\ package\ for\ employees|padel\ voucher\ benefit\ program\ for\ contractors|padel\ voucher\ benefit\ scheme\ for\ employees|padel\ voucher\ benefit\ for\ all\ team\ members|padel\ voucher\ benefit\ available\ for\ employees|padel\ voucher\ benefit\ included\ for\ staff|padel\ voucher\ benefit\ stipend|padel\ voucher\ benefit\ of\ \$100|padel\ voucher\ benefits\ program\ for\ all\ employees|padel\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ padel\ voucher\ benefit|free\ monthly\ padel\ voucher\ benefits|monthly\ free\ padel\ voucher\ benefit|free\ weekly\ padel\ voucher\ benefit|free\ annual\ padel\ voucher\ benefit|free\ quarterly\ padel\ voucher\ benefit|weekly\ padel\ voucher\ benefit|weekly\ padel\ voucher\ benefits|daily\ padel\ voucher\ benefit|daily\ padel\ voucher\ benefits|generous\ padel\ voucher\ benefit\ program|generous\ padel\ voucher\ benefits\ program|generous\ padel\ voucher\ benefit\ plan|generous\ padel\ voucher\ benefit\ package|monthly\ padel\ voucher\ benefit\ package|monthly\ padel\ voucher\ benefits\ package|annual\ padel\ voucher\ benefit\ package|quarterly\ padel\ voucher\ benefit\ package|weekly\ padel\ voucher\ benefit\ package|monthly\ padel\ voucher\ stipend\ benefit|padel\ voucher\ benefit\ entitlement|padel\ voucher\ benefits\ entitlement|padel\ voucher\ benefit\ offer|padel\ voucher\ benefits\ offer|padel\ voucher\ benefit\ perk|padel\ voucher\ benefits\ perk|padel\ voucher\ benefit\ available\ for\ staff|padel\ voucher\ benefit\ \(included\)|padel\ voucher\ benefits\ \(included\)|free\ padel\ voucher\ benefit\ for\ staff|free\ padel\ voucher\ benefits\ for\ staff|free\ padel\ voucher\ benefit\ for\ employees|free\ padel\ voucher\ benefits\ for\ employees|free\ padel\ voucher\ benefit\ for\ team|free\ padel\ voucher\ benefit\ for\ all\ staff|free\ padel\ voucher\ benefit\ for\ our\ staff|free\ padel\ voucher\ benefit\ for\ our\ team|our\ padel\ voucher\ benefit\ program|our\ padel\ voucher\ benefits\ program|our\ padel\ voucher\ benefit\ plan|our\ padel\ voucher\ benefits\ plan|our\ padel\ voucher\ benefit\ package|our\ padel\ voucher\ benefits\ package|your\ padel\ voucher\ benefit\ program|your\ padel\ voucher\ benefit\ plan|padel\ voucher\ benefit\ for\ remote\ staff|padel\ voucher\ benefits\ for\ remote\ staff|padel\ voucher\ benefit\ for\ remote\ employees|padel\ voucher\ benefits\ for\ remote\ employees|padel\ voucher\ benefit\ for\ remote\ team|padel\ voucher\ benefit\ for\ remote\ workers|padel\ voucher\ benefit\ for\ remote\ team\ members|remote\ padel\ voucher\ benefit|remote\ padel\ voucher\ benefits|remote\ padel\ voucher\ benefit\ program|padel\ voucher\ benefit\ for\ hybrid\ staff|padel\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ padel\ voucher\ benefit|padel\ voucher\ benefit\ for\ on\-site\ staff|staff\ padel\ voucher\ benefit|staff\ padel\ voucher\ benefits|padel\ voucher\ benefit\ schemes|padel\ voucher\ benefits\ schemes|padel\ voucher\ benefit\ of\ \$50|padel\ voucher\ benefits\ of\ \$50|padel\ voucher\ benefit\ of\ \$25|padel\ voucher\ benefit\ of\ \$200|monthly\ free\ padel\ voucher\ benefits|free\ monthly\ padel\ voucher\ benefit\ program|with\ padel\ voucher\ benefits|with\ the\ padel\ voucher\ benefit|with\ the\ padel\ voucher\ benefits|our\ padel\ voucher\ benefit\ for\ staff|our\ padel\ voucher\ benefits\ for\ staff|our\ padel\ voucher\ benefit\ for\ employees|our\ padel\ voucher\ benefit\ for\ team|your\ padel\ voucher\ benefit\ for\ staff|padel\ voucher\ benefits\ provided|padel\ voucher\ benefit\ provided\ for\ staff|weekly\ padel\ voucher\ benefit\ program|weekly\ padel\ voucher\ benefits\ program|weekly\ padel\ voucher\ benefit\ plan|daily\ padel\ voucher\ benefit\ program|padel\ voucher\ benefit\ for\ part\-timers|padel\ voucher\ benefits\ for\ part\-timers|padel\ voucher\ benefit\ for\ part\-time\ staff|padel\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ padel\ voucher\ benefit|complimentary\ padel\ voucher\ benefits|padel\ voucher\ benefit\ for\ vendors|padel\ voucher\ benefits\ for\ vendors|padel\ voucher\ benefit\ onsite|padel\ voucher\ benefits\ onsite|padel\ voucher\ benefit\ on\-site|padel\ voucher\ benefit\ for\ seasonal\ staff|padel\ voucher\ benefits\ for\ seasonal\ staff|padel\ voucher\ benefit\ for\ temporary\ staff|padel\ voucher\ benefits\ for\ temporary\ staff|padel\ voucher\ benefit\ for\ contract\ staff|padel\ voucher\ benefits\ for\ contract\ staff|padel\ voucher\ benefits\ for\ on\-site\ staff|padel\ voucher\ benefits\ for\ on\-site\ employees|padel\ voucher\ benefits\ for\ hybrid\ staff|padel\ voucher\ benefits\ for\ hybrid\ employees|padel\ voucher\ benefit\ for\ hybrid\ team|padel\ voucher\ benefits\ for\ hybrid\ team|padel\ voucher\ benefits\ for\ remote\ workers|padel\ voucher\ benefit\ for\ on\-site\ team|padel\ voucher\ benefits\ for\ on\-site\ team|padel\ voucher\ benefit\ for\ on\-site\ workers|padel\ voucher\ benefits\ for\ on\-site\ workers|padel\ voucher\ benefit\ included\ for\ everyone|padel\ voucher\ benefits\ included\ for\ everyone|padel\ voucher\ benefit\ \(free\)|padel\ voucher\ benefits\ \(free\)|padel\ voucher\ benefit\ for\ seasonal\ employees|padel\ voucher\ benefit\ for\ temporary\ employees|seasonal\ padel\ voucher\ benefit|temporary\ padel\ voucher\ benefit|padel\ voucher\ benefit\ for\ seasonal\ workers|padel\ voucher\ benefits\ for\ seasonal\ workers|padel\ voucher\ benefit\ for\ contract\ workers|padel\ voucher\ benefits\ for\ contract\ workers|padel\ voucher\ benefit\ for\ hybrid\ workers|padel\ voucher\ benefits\ for\ hybrid\ workers|padel\ voucher\ benefit\ options|padel\ voucher\ benefits\ options|padel\ voucher\ benefit\ option|padel\ voucher\ benefit\ for\ volunteers|padel\ voucher\ benefits\ for\ volunteers|padel\ voucher\ benefits\?|padel\ voucher\ benefits:|padel\ voucher\ benefits\.|padel\ voucher\ benefits!|padel\ voucher\ benefits\)|padel\ voucher\ benefit\ included\ for\ all|employees\ padel\ voucher\ benefit|employees\ padel\ voucher\ benefits|a\ padel\ voucher\ benefit\ for\ employees|a\ padel\ voucher\ benefit\ for\ staff|the\ padel\ voucher\ benefit\ for\ employees|the\ padel\ voucher\ benefit\ for\ staff|padel\ voucher\ benefit\ for\ the\ whole\ team|padel\ voucher\ benefits\ for\ the\ whole\ team|padel\ voucher\ benefit\ for\ everybody|padel\ voucher\ benefits\ for\ everybody|paid\ padel\ voucher\ benefit|paid\ padel\ voucher\ benefits|padel\ voucher\ benefit\ reimbursement|padel\ voucher\ benefits\ reimbursement|padel\ voucher\ benefit\ for\ new\ staff|padel\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ padel\ voucher\ benefit|includes\ generous\ padel\ voucher\ benefit|padel\ voucher\ benefit\ for\ new\ employees|padel\ voucher\ benefits\ for\ new\ employees|padel\ voucher\ benefit\ for\ all|padel\ voucher\ benefits\ for\ all|padel\ voucher\ benefit\ for\ the\ staff|padel\ voucher\ benefits\ for\ the\ staff|padel\ voucher\ benefit\ for\ the\ employees|padel\ voucher\ benefits\ for\ the\ employees|padel\ voucher\ benefit\ for\ people|padel\ voucher\ benefits\ for\ people|padel\ voucher\ benefit\ for\ the\ office|padel\ voucher\ benefits\ for\ the\ office|offers\ padel\ voucher\ benefit|offers\ padel\ voucher\ benefits|padel\ voucher\ benefit\ at\ no\ cost|padel\ voucher\ benefits\ at\ no\ cost|padel\ voucher\ benefit\ annually|padel\ voucher\ benefits\ annually|padel\ voucher\ benefit\ yearly|padel\ voucher\ benefits\ yearly|padel\ voucher\ benefit\ for\ staff\ members|padel\ voucher\ benefits\ for\ staff\ members|padel\ voucher\ benefit\ of\ \$75|padel\ voucher\ benefit\ of\ \$150|padel\ voucher\ benefit\ of\ \$1000|yearly\ padel\ voucher\ benefit|yearly\ padel\ voucher\ benefits|we\ offer\ a\ padel\ voucher\ benefit|we\ offer\ padel\ voucher\ benefit|padel\ voucher\ benefit\ applies|padel\ voucher\ benefits\ apply|padel\ voucher\ benefit\ eligibility|padel\ voucher\ benefits\ eligibility|padel\ voucher\ benefit\ for\ freelancers|padel\ voucher\ benefits\ for\ freelancers|padel\ voucher\ benefit\ for\ gig\ workers|padel\ voucher\ benefit\ for\ shift\ workers|padel\ voucher\ benefit\ for\ night\ staff|padel\ voucher\ benefit\ for\ weekend\ staff|padel\ voucher\ benefit\ for\ hourly\ staff|padel\ voucher\ benefit\ for\ managers|padel\ voucher\ benefit\ for\ directors|padel\ voucher\ benefit\ for\ drivers|padel\ voucher\ benefit\ for\ nurses|padel\ voucher\ benefit\ for\ trainees|padel\ voucher\ benefit\ for\ part\-time\ workers|padel\ voucher\ benefits\ for\ part\-time\ workers|padel\ voucher\ benefit\ for\ full\-time\ workers|padel\ voucher\ benefits\ for\ full\-time\ workers|padel\ voucher\ benefit\ for\ our\ contractors|padel\ voucher\ benefits\ for\ our\ contractors|padel\ voucher\ benefit\ of\ \$250|padel\ voucher\ benefit\ of\ \$300|padel\ voucher\ benefit\ worth\ \$100|padel\ voucher\ benefit\ worth\ \$500|padel\ voucher\ benefit\ up\ to\ \$100|padel\ voucher\ benefits\ up\ to\ \$100|padel\ voucher\ benefit\ \(monthly\)|padel\ voucher\ benefits\ \(monthly\)|padel\ voucher\ benefit\ \(remote\)|padel\ voucher\ benefit\ \(for\ employees\)|padel\ voucher\ benefit\ subsidy|padel\ voucher\ benefit\ discount|padel\ voucher\ benefit\ voucher|subsidized\ padel\ voucher\ benefit|subsidized\ padel\ voucher\ benefits|company\ padel\ voucher\ benefit|company\ padel\ voucher\ benefits|padel\ voucher\ benefit\ –\ program|padel\ voucher\ benefit\ –\ included|padel\ voucher\ benefit!!|padel\ voucher\ benefits!!|padel\ voucher\ benefit!\?|padel\ voucher\ benefit\ for\ students|padel\ voucher\ benefits\ for\ students|padel\ voucher\ benefit\ for\ learners|padel\ voucher\ benefits\ for\ learners|padel\ voucher\ benefit\ for\ pupils|padel\ voucher\ benefit\ for\ teachers|padel\ voucher\ benefit\ for\ parents|padel\ voucher\ benefit\ for\ graduates|padel\ voucher\ benefit\ for\ alumni|padel\ voucher\ benefit\ for\ a\ student|student\ padel\ voucher\ benefit|student\ padel\ voucher\ benefits|padel\ voucher\ benefit\ credit|padel\ voucher\ benefits\ credit|padel\ voucher\ benefit\ credits|padel\ voucher\ benefit\ worth\ \$250|padel\ voucher\ benefits\ worth\ \$250|padel\ voucher\ benefit\ worth\ \$50|padel\ voucher\ benefit\ worth\ \$200|padel\ voucher\ benefit\ worth\ \$75|padel\ voucher\ benefit\ worth\ \$150|padel\ voucher\ benefit\ of\ \$500|padel\ voucher\ benefits\ of\ \$500|padel\ voucher\ benefit\ up\ to\ \$250|padel\ voucher\ benefits\ up\ to\ \$250|padel\ voucher\ benefit\ allowance|padel\ voucher\ benefits\ allowance|padel\ voucher\ benefit\ cashback|padel\ voucher\ benefit\ rebate|padel\ voucher\ benefit\ refund|padel\ voucher\ benefit\-programs|padel\ voucher\ benefits\-programs|padel\ voucher\ benefit\-plans|padel\ voucher\ benefit\-packages|padel\ voucher\ benefit–program|padel\ voucher\ benefit–programs|padel\ voucher\ benefit–plan|padel\ voucher\ benefit–plans|padel\ voucher\ benefit–package|padel\ voucher\ benefit–packages|padel\ voucher\ benefits–program|padel\ voucher\ benefits–programs|padel\ voucher\ benefit—program|padel\ voucher\ benefit—programs|padel\ voucher\ benefit—plan|padel\ voucher\ benefit—package|padel\ voucher\ benefit\ \(staff\)|padel\ voucher\ benefits\ \(staff\)|padel\ voucher\ benefit\ \(employees\)|padel\ voucher\ benefit\ \(team\)|padel\ voucher\ benefit\ \(all\ staff\)|padel\ voucher\ benefit\ \(everyone\)|padel\ voucher\ benefit\ \(for\ staff\)|no\ padel\ voucher\ benefit|no\ padel\ voucher\ benefits|padel\ voucher\ benefit\ policy|padel\ voucher\ benefits\ policy|padel\ voucher\ benefit\ policies|padel\ voucher\ benefits–plan|padel\ voucher\ benefits–plans|padel\ voucher\ benefits–package|padel\ voucher\ benefits–packages|padel\ voucher\ benefits—program|padel\ voucher\ benefits—programs|padel\ voucher\ benefits—plan|padel\ voucher\ benefits—plans|padel\ voucher\ benefits—package|padel\ voucher\ benefits—packages|padel\ voucher\ benefit—plans|padel\ voucher\ benefit—packages|padel\ voucher\ benefit\-perk|padel\ voucher\ benefit\-perks|padel\ voucher\ benefits\-perk|padel\ voucher\ benefit\-scheme|padel\ voucher\ benefit\-schemes|padel\ voucher\ benefit\-option|padel\ voucher\ benefit\-options|padel\ voucher\ benefit\-policy|padel\ voucher\ benefit\-policies|padel\ voucher\ benefit\-entitlement|padel\ voucher\ benefit\-reimbursement|padel\ voucher\ benefit\-stipend|padel\ voucher\ benefit\-allowance|a\ padel\ voucher\ benefit\ plan|a\ padel\ voucher\ benefit\ plans|a\ padel\ voucher\ benefit\ package|a\ padel\ voucher\ benefit\ packages|a\ padel\ voucher\ benefits\ plan|a\ padel\ voucher\ benefits\ package|a\ padel\ voucher\ benefit\ perk|a\ padel\ voucher\ benefit\ scheme|a\ padel\ voucher\ benefit\ policy|the\ padel\ voucher\ benefit\ plan|the\ padel\ voucher\ benefit\ package|the\ padel\ voucher\ benefits\ plan|the\ padel\ voucher\ benefits\ package|the\ padel\ voucher\ benefit\ perk|the\ padel\ voucher\ benefit\ scheme|padel\ voucher\ benefit\ today|padel\ voucher\ benefits\ today|padel\ voucher\ benefit\ now|padel\ voucher\ benefits\ now|padel\ voucher\ benefit\ plan\ today|padel\ voucher\ benefit\ program\ today|padel\ voucher\ benefit\ of\ \$400|padel\ voucher\ benefits\ of\ \$400|padel\ voucher\ benefit\ worth\ \$400|padel\ voucher\ benefits\ worth\ \$400|padel\ voucher\ benefit\ up\ to\ \$400|padel\ voucher\ benefits\ up\ to\ \$400|padel\ voucher\ benefit\ of\ \$600|padel\ voucher\ benefits\ of\ \$600|padel\ voucher\ benefit\ worth\ \$600|padel\ voucher\ benefits\ worth\ \$600|padel\ voucher\ benefit\ up\ to\ \$600|padel\ voucher\ benefits\ up\ to\ \$600|padel\ voucher\ benefit\ of\ \$800|padel\ voucher\ benefits\ of\ \$800|padel\ voucher\ benefit\ worth\ \$800|padel\ voucher\ benefits\ worth\ \$800|padel\ voucher\ benefit\ up\ to\ \$800|padel\ voucher\ benefits\ up\ to\ \$800|padel\ voucher\ benefit\ for\ dads|padel\ voucher\ benefits\ for\ dads|padel\ voucher\ benefit\ for\ fathers|padel\ voucher\ benefits\ for\ fathers|padel\ voucher\ benefits\ for\ parents|padel\ voucher\ benefit\ for\ crew|padel\ voucher\ benefits\ for\ crew|padel\ voucher\ benefit\ for\ aides|padel\ voucher\ benefits\ for\ aides|padel\ voucher\ benefit\ for\ temps|padel\ voucher\ benefits\ for\ temps|padel\ voucher\ benefit\ for\ helpers|padel\ voucher\ benefits\ for\ helpers|padel\ voucher\ benefit\ for\ apprentices|padel\ voucher\ benefits\ for\ apprentices|padel\ voucher\ benefit\ for\ applicants|padel\ voucher\ benefits\ for\ applicants|padel\ voucher\ benefit\ for\ candidates|padel\ voucher\ benefits\ for\ candidates|padel\ voucher\ benefit\ for\ executives|padel\ voucher\ benefits\ for\ executives|padel\ voucher\ benefit\ bonus|padel\ voucher\ benefits\ bonus|padel\ voucher\ benefit\ grant|padel\ voucher\ benefits\ grant|padel\ voucher\ benefit\ points|padel\ voucher\ benefits\ points|padel\ voucher\ benefit\ reward|padel\ voucher\ benefits\ reward|padel\ voucher\ benefit\ coverage|padel\ voucher\ benefits\ coverage|padel\ voucher\ benefit\ fund|padel\ voucher\ benefits\ fund|padel\ voucher\ benefit\ support|padel\ voucher\ benefits\ support|additional\ padel\ voucher\ benefit|additional\ padel\ voucher\ benefits|extra\ padel\ voucher\ benefit|extra\ padel\ voucher\ benefits|padel\ voucher\ benefit\ \$400|padel\ voucher\ benefits\ \$400|padel\ voucher\ benefit\ \$600|padel\ voucher\ benefits\ \$600|padel\ voucher\ benefit\ \$800|padel\ voucher\ benefits\ \$800|padel\ voucher\ benefit\ \$900|padel\ voucher\ benefits\ \$900|padel\ voucher\ benefit\ of\ \$900|padel\ voucher\ benefits\ of\ \$900|padel\ voucher\ benefit\ worth\ \$900|padel\ voucher\ benefits\ worth\ \$900|padel\ voucher\ benefit\ up\ to\ \$900|padel\ voucher\ benefits\ up\ to\ \$900|padel\ voucher\ benefit\ for\ moms|padel\ voucher\ benefits\ for\ moms|padel\ voucher\ benefit\ for\ mothers|padel\ voucher\ benefits\ for\ mothers|padel\ voucher\ benefit\ for\ kids|padel\ voucher\ benefits\ for\ kids|padel\ voucher\ benefit\ for\ children|padel\ voucher\ benefits\ for\ children|padel\ voucher\ benefit\ for\ seniors|padel\ voucher\ benefits\ for\ seniors|padel\ voucher\ benefit\ for\ retirees|padel\ voucher\ benefits\ for\ retirees|padel\ voucher\ benefit\ for\ veterans|padel\ voucher\ benefits\ for\ veterans|padel\ voucher\ benefit\ for\ spouses|padel\ voucher\ benefits\ for\ spouses|padel\ voucher\ benefit\ for\ partners|padel\ voucher\ benefits\ for\ partners|padel\ voucher\ benefit\ for\ families|padel\ voucher\ benefits\ for\ families|padel\ voucher\ benefit\ for\ dependents|padel\ voucher\ benefits\ for\ dependents|padel\ voucher\ benefit\ card|padel\ voucher\ benefits\ card|padel\ voucher\ benefit\ pass|padel\ voucher\ benefits\ pass|padel\ voucher\ benefit\ access|padel\ voucher\ benefits\ access|padel\ voucher\ benefit\ entry|padel\ voucher\ benefits\ entry|padel\ voucher\ benefit\ \$1000|padel\ voucher\ benefits\ \$1000|padel\ voucher\ benefit\ worth\ \$1000|padel\ voucher\ benefits\ worth\ \$1000|padel\ voucher\ benefit\ up\ to\ \$1000|padel\ voucher\ benefits\ up\ to\ \$1000|padel\ voucher\ benefit\ \$125|padel\ voucher\ benefits\ \$125|padel\ voucher\ benefit\ \$175|padel\ voucher\ benefits\ \$175|padel\ voucher\ benefit\ for\ grandparents|padel\ voucher\ benefits\ for\ grandparents|padel\ voucher\ benefit\ for\ toddlers|padel\ voucher\ benefits\ for\ toddlers|padel\ voucher\ benefit\ for\ infants|padel\ voucher\ benefits\ for\ infants|padel\ voucher\ benefit\ for\ babies|padel\ voucher\ benefits\ for\ babies|padel\ voucher\ benefit\ for\ teens|padel\ voucher\ benefits\ for\ teens|padel\ voucher\ benefit\ for\ teenagers|padel\ voucher\ benefits\ for\ teenagers|padel\ voucher\ benefit\ for\ adults|padel\ voucher\ benefits\ for\ adults|padel\ voucher\ benefit\ for\ women|padel\ voucher\ benefits\ for\ women|padel\ voucher\ benefit\ for\ men|padel\ voucher\ benefits\ for\ men|padel\ voucher\ benefit\ for\ girls|padel\ voucher\ benefits\ for\ girls|padel\ voucher\ benefit\ for\ boys|padel\ voucher\ benefits\ for\ boys|padel\ voucher\ benefit\ ticket|padel\ voucher\ benefits\ ticket|padel\ voucher\ benefits\ voucher|padel\ voucher\ benefit\ membership|padel\ voucher\ benefits\ membership|padel\ voucher\ benefit\ subscription|padel\ voucher\ benefits\ subscription|padel\ voucher\ benefit\ \$1500|padel\ voucher\ benefits\ \$1500|padel\ voucher\ benefit\ worth\ \$1500|padel\ voucher\ benefits\ worth\ \$1500|padel\ voucher\ benefit\ up\ to\ \$1500|padel\ voucher\ benefits\ up\ to\ \$1500|padel\ voucher\ benefit\ \$225|padel\ voucher\ benefits\ \$225|padel\ voucher\ benefit\ \$275|padel\ voucher\ benefits\ \$275|padel\ voucher\ benefit\ is\ included|padel\ voucher\ benefits\ are\ included|padel\ voucher\ benefit\ is\ provided|padel\ voucher\ benefits\ are\ provided|padel\ voucher\ benefit\ \-\ included|padel\ voucher\ benefits\ \-\ included|padel\ voucher\ benefit\ \-\ provided|padel\ voucher\ benefits\ \-\ provided|a\ monthly\ padel\ voucher\ benefit|a\ monthly\ padel\ voucher\ benefits|the\ monthly\ padel\ voucher\ benefit|padel\ voucher\ benefit\ per\ month|padel\ voucher\ benefits\ per\ month|padel\ voucher\ benefit\ per\ year|padel\ voucher\ benefits\ per\ year|padel\ voucher\ benefit\ \(worth\ \$100\)|padel\ voucher\ benefits\ \(worth\ \$100\)|padel\ voucher\ benefit\ \&\ more|padel\ voucher\ benefits\ \&\ more|padel\ voucher\ benefit\ from\ day\ one|padel\ voucher\ benefits\ from\ day\ one|padel\ voucher\ benefit\ for\ every\ employee|padel\ voucher\ benefits\ for\ every\ employee|padel\ voucher\ benefit\ for\ each\ employee|padel\ voucher\ benefits\ for\ each\ employee|padel\ voucher\ benefit\ for\ every\ worker|padel\ voucher\ benefits\ for\ every\ worker|padel\ voucher\ benefit\ for\ each\ worker|padel\ voucher\ benefits\ for\ each\ worker|padel\ voucher\ benefit\ for\ employee|padel\ voucher\ benefits\ for\ employee|padel\ voucher\ benefit\ for\ worker|padel\ voucher\ benefits\ for\ worker|padel\ voucher\ benefit\ for\ all\ the\ staff|padel\ voucher\ benefits\ for\ all\ the\ staff|padel\ voucher\ benefit\ for\ all\ the\ employees|padel\ voucher\ benefits\ for\ all\ the\ employees|padel\ voucher\ benefit\ perks|padel\ voucher\ benefits\ perks|padel\ voucher\ benefit\ weekly|padel\ voucher\ benefits\ weekly|padel\ voucher\ benefit\ \$700|padel\ voucher\ benefits\ \$700|padel\ voucher\ benefit\ \$500|padel\ voucher\ benefits\ \$500|padel\ voucher\ benefit\ worth\ \$950|padel\ voucher\ benefits\ worth\ \$950|padel\ voucher\ benefit\ worth\ \$700|padel\ voucher\ benefits\ worth\ \$700|padel\ voucher\ benefit\ up\ to\ \$700|padel\ voucher\ benefits\ up\ to\ \$700|padel\ voucher\ benefit\ for\ sons|padel\ voucher\ benefits\ for\ sons|padel\ voucher\ benefit\ for\ daughters|padel\ voucher\ benefits\ for\ daughters|padel\ voucher\ benefit\ for\ siblings|padel\ voucher\ benefits\ for\ siblings|padel\ voucher\ benefit\ for\ brothers|padel\ voucher\ benefits\ for\ brothers|padel\ voucher\ benefit\ for\ sisters|padel\ voucher\ benefits\ for\ sisters|padel\ voucher\ benefit\ for\ husbands|padel\ voucher\ benefits\ for\ husbands|padel\ voucher\ benefit\ for\ wives|padel\ voucher\ benefits\ for\ wives|padel\ voucher\ benefit\ for\ grandchildren|padel\ voucher\ benefits\ for\ grandchildren|padel\ voucher\ benefit\ for\ nieces|padel\ voucher\ benefits\ for\ nieces|padel\ voucher\ benefit\ for\ nephews|padel\ voucher\ benefits\ for\ nephews|padel\ voucher\ benefit\ for\ uncles|padel\ voucher\ benefits\ for\ uncles|padel\ voucher\ benefit\ for\ aunts|padel\ voucher\ benefits\ for\ aunts|padel\ voucher\ benefit\ for\ cousins|padel\ voucher\ benefits\ for\ cousins|padel\ voucher\ benefit\ wallet|padel\ voucher\ benefits\ wallet|padel\ voucher\ benefit\ gift|padel\ voucher\ benefits\ gift|padel\ voucher\ benefit\ coupon|padel\ voucher\ benefits\ coupon|padel\ voucher\ benefit\ deal|padel\ voucher\ benefits\ deal|padel\ voucher\ benefit\ credit\ card|padel\ voucher\ benefits\ credit\ card|padel\ voucher\ benefit\ gift\ card|padel\ voucher\ benefits\ gift\ card|padel\ voucher\ benefit\ \$2000|padel\ voucher\ benefits\ \$2000|padel\ voucher\ benefit\ worth\ \$2000|padel\ voucher\ benefits\ worth\ \$2000|padel\ voucher\ benefit\ up\ to\ \$2000|padel\ voucher\ benefits\ up\ to\ \$2000|padel\ voucher\ benefit\ \$325|padel\ voucher\ benefits\ \$325|padel\ voucher\ benefit\ \$375|padel\ voucher\ benefits\ \$375|padel\ voucher\ benefit…|padel\ voucher\ benefits…|padel\ voucher\ benefit\ …|padel\ voucher\ benefits\ …|padel\ voucher\ benefit\-|padel\ voucher\ benefits\-|padel\ voucher\ benefit\ \-|padel\ voucher\ benefits\ \-|padel\ voucher\ benefit–|padel\ voucher\ benefits–|padel\ voucher\ benefit—|padel\ voucher\ benefits—|padel\ voucher\ benefit\ wallet\ for\ employees|padel\ voucher\ benefits\ wallet\ for\ employees|padel\ voucher\ benefit\ wallet\ for\ staff|padel\ voucher\ benefits\ wallet\ for\ staff|padel\ voucher\ benefit\ for\ in\-laws|padel\ voucher\ benefits\ for\ in\-laws|padel\ voucher\ benefit\ for\ stepchildren|padel\ voucher\ benefits\ for\ stepchildren|padel\ voucher\ benefit\ for\ stepkids|padel\ voucher\ benefits\ for\ stepkids|padel\ voucher\ benefit\ for\ foster\ children|padel\ voucher\ benefits\ for\ foster\ children|padel\ voucher\ benefit\ for\ adopted\ children|padel\ voucher\ benefits\ for\ adopted\ children|padel\ voucher\ benefit\ for\ godchildren|padel\ voucher\ benefits\ for\ godchildren|padel\ voucher\ benefit\ for\ grandsons|padel\ voucher\ benefits\ for\ grandsons|padel\ voucher\ benefit\ for\ granddaughters|padel\ voucher\ benefits\ for\ granddaughters|padel\ voucher\ benefit\ for\ great\-grandchildren|padel\ voucher\ benefits\ for\ great\-grandchildren|padel\ voucher\ benefit\ for\ parents\-in\-law|padel\ voucher\ benefits\ for\ parents\-in\-law|padel\ voucher\ benefit\ for\ mothers\-in\-law|padel\ voucher\ benefits\ for\ mothers\-in\-law|padel\ voucher\ benefit\ for\ fathers\-in\-law|padel\ voucher\ benefits\ for\ fathers\-in\-law|padel\ voucher\ benefit\ for\ sisters\-in\-law|padel\ voucher\ benefits\ for\ sisters\-in\-law|padel\ voucher\ benefit\ for\ brothers\-in\-law|padel\ voucher\ benefits\ for\ brothers\-in\-law|padel\ voucher\ benefit\ check|padel\ voucher\ benefits\ check|padel\ voucher\ benefit\ payout|padel\ voucher\ benefits\ payout|padel\ voucher\ benefit\ app|padel\ voucher\ benefits\ app|padel\ voucher\ benefit\ portal|padel\ voucher\ benefits\ portal|padel\ voucher\ benefit\ account|padel\ voucher\ benefits\ account|padel\ voucher\ benefit\ balance|padel\ voucher\ benefits\ balance|padel\ voucher\ benefit\ \$2500|padel\ voucher\ benefits\ \$2500|padel\ voucher\ benefit\ worth\ \$2500|padel\ voucher\ benefits\ worth\ \$2500|padel\ voucher\ benefit\ up\ to\ \$2500|padel\ voucher\ benefits\ up\ to\ \$2500|padel\ voucher\ benefit\ \$100|padel\ voucher\ benefits\ \$100|padel\ voucher\ benefit\ \$425|padel\ voucher\ benefits\ \$425|padel\ voucher\ benefit\ \$475|padel\ voucher\ benefits\ \$475|padel\ voucher\ benefit\ each\ month|padel\ voucher\ benefits\ each\ month|padel\ voucher\ benefit\ every\ month|padel\ voucher\ benefits\ every\ month|padel\ voucher\ benefit\ each\ year|padel\ voucher\ benefits\ each\ year|padel\ voucher\ benefit\ every\ year|padel\ voucher\ benefits\ every\ year|padel\ voucher\ benefit\ each\ week|padel\ voucher\ benefits\ each\ week|padel\ voucher\ benefit\ every\ week|padel\ voucher\ benefits\ every\ week|padel\ voucher\ benefit\ each\ day|padel\ voucher\ benefits\ each\ day|padel\ voucher\ benefit\ every\ day|padel\ voucher\ benefits\ every\ day|padel\ voucher\ benefit\ per\ week|padel\ voucher\ benefits\ per\ week|padel\ voucher\ benefit\ per\ day|padel\ voucher\ benefits\ per\ day|padel\ voucher\ benefit;|padel\ voucher\ benefits;|padel\ voucher\ benefit,|padel\ voucher\ benefits,|padel\ voucher\ benefit\ check\ for\ employees|padel\ voucher\ benefits\ check\ for\ employees|padel\ voucher\ benefit\ account\ for\ staff|padel\ voucher\ benefits\ account\ for\ staff|free\ padel\ voucher\ benefits\ for\ all\ staff|free\ padel\ voucher\ benefit\ for\ all\ employees|free\ padel\ voucher\ benefits\ for\ all\ employees|free\ padel\ voucher\ benefits\ for\ team|free\ padel\ voucher\ benefit\ for\ volunteers|free\ padel\ voucher\ benefits\ for\ volunteers|free\ padel\ voucher\ benefit\ for\ workers|free\ padel\ voucher\ benefits\ for\ workers|free\ padel\ voucher\ benefit\ for\ everyone|free\ padel\ voucher\ benefits\ for\ everyone|free\ padel\ voucher\ benefit\ for\ team\ members|free\ padel\ voucher\ benefits\ for\ team\ members|free\ padel\ voucher\ benefit\ for\ colleagues|free\ padel\ voucher\ benefits\ for\ colleagues|includes\ padel\ voucher\ benefit\ for\ staff|includes\ padel\ voucher\ benefits\ for\ staff|includes\ padel\ voucher\ benefit\ for\ employees|includes\ padel\ voucher\ benefits\ for\ employees|includes\ padel\ voucher\ benefit\ for\ all\ staff|includes\ padel\ voucher\ benefits\ for\ all\ staff|includes\ padel\ voucher\ benefit\ for\ all\ employees|includes\ padel\ voucher\ benefits\ for\ all\ employees|includes\ padel\ voucher\ benefit\ for\ team|includes\ padel\ voucher\ benefits\ for\ team|includes\ padel\ voucher\ benefit\ for\ volunteers|includes\ padel\ voucher\ benefits\ for\ volunteers|includes\ padel\ voucher\ benefit\ for\ workers|includes\ padel\ voucher\ benefits\ for\ workers|includes\ padel\ voucher\ benefit\ for\ everyone|includes\ padel\ voucher\ benefits\ for\ everyone|includes\ padel\ voucher\ benefit\ for\ team\ members|includes\ padel\ voucher\ benefits\ for\ team\ members|includes\ padel\ voucher\ benefit\ for\ colleagues|includes\ padel\ voucher\ benefits\ for\ colleagues|with\ padel\ voucher\ benefit\ for\ staff|with\ padel\ voucher\ benefits\ for\ staff|with\ padel\ voucher\ benefit\ for\ employees|with\ padel\ voucher\ benefits\ for\ employees|with\ padel\ voucher\ benefit\ for\ all\ staff|with\ padel\ voucher\ benefits\ for\ all\ staff|with\ padel\ voucher\ benefit\ for\ all\ employees|with\ padel\ voucher\ benefits\ for\ all\ employees|with\ padel\ voucher\ benefit\ for\ team|with\ padel\ voucher\ benefits\ for\ team|with\ padel\ voucher\ benefit\ for\ volunteers|with\ padel\ voucher\ benefits\ for\ volunteers|with\ padel\ voucher\ benefit\ for\ workers|with\ padel\ voucher\ benefits\ for\ workers|with\ padel\ voucher\ benefit\ for\ everyone|with\ padel\ voucher\ benefits\ for\ everyone|with\ padel\ voucher\ benefit\ for\ team\ members|with\ padel\ voucher\ benefits\ for\ team\ members|with\ padel\ voucher\ benefit\ for\ colleagues|with\ padel\ voucher\ benefits\ for\ colleagues|our\ padel\ voucher\ benefits\ for\ employees|our\ padel\ voucher\ benefit\ for\ all\ staff|our\ padel\ voucher\ benefits\ for\ all\ staff|our\ padel\ voucher\ benefit\ for\ all\ employees|our\ padel\ voucher\ benefits\ for\ all\ employees|our\ padel\ voucher\ benefits\ for\ team|our\ padel\ voucher\ benefit\ for\ volunteers|our\ padel\ voucher\ benefits\ for\ volunteers|our\ padel\ voucher\ benefit\ for\ workers|our\ padel\ voucher\ benefits\ for\ workers|our\ padel\ voucher\ benefit\ for\ everyone|our\ padel\ voucher\ benefits\ for\ everyone|our\ padel\ voucher\ benefit\ for\ team\ members|our\ padel\ voucher\ benefits\ for\ team\ members|our\ padel\ voucher\ benefit\ for\ colleagues|our\ padel\ voucher\ benefits\ for\ colleagues|your\ padel\ voucher\ benefits\ for\ staff|your\ padel\ voucher\ benefit\ for\ employees|your\ padel\ voucher\ benefits\ for\ employees|your\ padel\ voucher\ benefit\ for\ all\ staff|your\ padel\ voucher\ benefits\ for\ all\ staff|your\ padel\ voucher\ benefit\ for\ all\ employees|your\ padel\ voucher\ benefits\ for\ all\ employees|your\ padel\ voucher\ benefit\ for\ team|your\ padel\ voucher\ benefits\ for\ team|your\ padel\ voucher\ benefit\ for\ volunteers|your\ padel\ voucher\ benefits\ for\ volunteers|your\ padel\ voucher\ benefit\ for\ workers|your\ padel\ voucher\ benefits\ for\ workers|your\ padel\ voucher\ benefit\ for\ everyone|your\ padel\ voucher\ benefits\ for\ everyone|your\ padel\ voucher\ benefit\ for\ team\ members|your\ padel\ voucher\ benefits\ for\ team\ members|your\ padel\ voucher\ benefit\ for\ colleagues|your\ padel\ voucher\ benefits\ for\ colleagues|padel\ voucher\ benefit\ for\ widows|padel\ voucher\ benefits\ for\ widows|padel\ voucher\ benefit\ for\ widowers|padel\ voucher\ benefits\ for\ widowers|padel\ voucher\ benefit\ for\ orphans|padel\ voucher\ benefits\ for\ orphans|padel\ voucher\ benefit\ for\ foster\ parents|padel\ voucher\ benefits\ for\ foster\ parents|padel\ voucher\ benefit\ for\ single\ parents|padel\ voucher\ benefits\ for\ single\ parents|padel\ voucher\ benefit\ for\ new\ parents|padel\ voucher\ benefits\ for\ new\ parents|padel\ voucher\ benefit\ for\ expecting\ mothers|padel\ voucher\ benefits\ for\ expecting\ mothers|padel\ voucher\ benefit\ for\ pregnant\ women|padel\ voucher\ benefits\ for\ pregnant\ women|padel\ voucher\ benefit\ helpline|padel\ voucher\ benefits\ helpline|padel\ voucher\ benefit\ hotline|padel\ voucher\ benefits\ hotline|padel\ voucher\ benefit\ center|padel\ voucher\ benefits\ center|padel\ voucher\ benefit\ centre|padel\ voucher\ benefits\ centre|padel\ voucher\ benefit\ office|padel\ voucher\ benefits\ office|padel\ voucher\ benefit\ desk|padel\ voucher\ benefits\ desk|padel\ voucher\ benefit\ line|padel\ voucher\ benefits\ line|padel\ voucher\ benefit\ \$3000|padel\ voucher\ benefits\ \$3000|padel\ voucher\ benefit\ worth\ \$3000|padel\ voucher\ benefits\ worth\ \$3000|padel\ voucher\ benefit\ up\ to\ \$3000|padel\ voucher\ benefits\ up\ to\ \$3000|padel\ voucher\ benefit\ \$525|padel\ voucher\ benefits\ \$525|padel\ voucher\ benefit\ \$575|padel\ voucher\ benefits\ \$575|padel\ voucher\ benefit\ twice\ a\ month|padel\ voucher\ benefits\ twice\ a\ month|padel\ voucher\ benefit\ twice\ a\ year|padel\ voucher\ benefits\ twice\ a\ year|padel\ voucher\ benefit\ once\ a\ month|padel\ voucher\ benefits\ once\ a\ month|padel\ voucher\ benefit\ once\ a\ year|padel\ voucher\ benefits\ once\ a\ year|padel\ voucher\ benefit\.\.|padel\ voucher\ benefits\.\.|free\ padel\-voucher\ benefit|free\ padel\-voucher\ benefits|includes\ padel\-voucher\ benefit|includes\ padel\-voucher\ benefits|with\ padel\-voucher\ benefit|with\ padel\-voucher\ benefits|our\ padel\-voucher\ benefit|our\ padel\-voucher\ benefits|your\ padel\-voucher\ benefit|your\ padel\-voucher\ benefits|a\ padel\-voucher\ benefits|the\ padel\-voucher\ benefit|monthly\ padel\-voucher\ benefit|monthly\ padel\-voucher\ benefits|annual\ padel\-voucher\ benefit|annual\ padel\-voucher\ benefits|generous\ padel\-voucher\ benefit|generous\ padel\-voucher\ benefits|paid\ padel\-voucher\ benefit|paid\ padel\-voucher\ benefits|padel\-voucher\ benefits\ for\ employees|padel\-voucher\ benefits\ for\ all\ staff|padel\-voucher\ benefits\ for\ all\ employees|padel\-voucher\ benefits\ for\ team|padel\-voucher\ benefit\ for\ volunteers|padel\-voucher\ benefits\ for\ volunteers|padel\-voucher\ benefit\ for\ workers|padel\-voucher\ benefits\ for\ workers|padel\-voucher\ benefit\ for\ everyone|padel\-voucher\ benefits\ for\ everyone|padel\-voucher\ benefit\ for\ team\ members|padel\-voucher\ benefits\ for\ team\ members|padel\-voucher\ benefit\ for\ colleagues|padel\-voucher\ benefits\ for\ colleagues|padel\-voucher\ benefit\ for\ contractors|padel\-voucher\ benefits\ for\ contractors|padel\-voucher\ benefit\ for\ interns|padel\-voucher\ benefits\ for\ interns|padel\-voucher\ benefit\ package|padel\-voucher\ benefits\ package|padel\-voucher\ benefit\ scheme|padel\-voucher\ benefits\ scheme|padel\-voucher\ benefit\ policy|padel\-voucher\ benefits\ policy|padel\-voucher\ benefit\ perk|padel\-voucher\ benefits\ perk|padel\-voucher\ benefit\ options|padel\-voucher\ benefits\ options|padel\ voucher\ benefit\ \$3500|padel\ voucher\ benefits\ \$3500|padel\ voucher\ benefit\ worth\ \$3500|padel\ voucher\ benefits\ worth\ \$3500|padel\ voucher\ benefit\ up\ to\ \$3500|padel\ voucher\ benefits\ up\ to\ \$3500|padel\ voucher\ benefit\ \$625|padel\ voucher\ benefits\ \$625|padel\ voucher\ benefit\ \$675|padel\ voucher\ benefits\ \$675|padel\ voucher\ benefit\ for\ stepparents|padel\ voucher\ benefits\ for\ stepparents|padel\ voucher\ benefit\ for\ stepmothers|padel\ voucher\ benefits\ for\ stepmothers|padel\ voucher\ benefit\ for\ stepfathers|padel\ voucher\ benefits\ for\ stepfathers|padel\ voucher\ benefit\ for\ godparents|padel\ voucher\ benefits\ for\ godparents|padel\ voucher\ benefit\ for\ godmothers|padel\ voucher\ benefits\ for\ godmothers|padel\ voucher\ benefit\ for\ godfathers|padel\ voucher\ benefits\ for\ godfathers|padel\ voucher\ benefit\ for\ boyfriends|padel\ voucher\ benefits\ for\ boyfriends|padel\ voucher\ benefit\ for\ girlfriends|padel\ voucher\ benefits\ for\ girlfriends|padel\ voucher\ benefit\ marketplace|padel\ voucher\ benefits\ marketplace|padel\ voucher\ benefit\ store|padel\ voucher\ benefits\ store|padel\ voucher\ benefit\ shop|padel\ voucher\ benefits\ shop|padel\ voucher\ benefit\ catalog|padel\ voucher\ benefits\ catalog|padel\ voucher\ benefit\ catalogue|padel\ voucher\ benefits\ catalogue|padel\ voucher\ benefit\ directory|padel\ voucher\ benefits\ directory|padel\ voucher\ benefit\ guide|padel\ voucher\ benefits\ guide|padel\ voucher\ benefit\ handbook|padel\ voucher\ benefits\ handbook|padel\ voucher\ benefit\ every\ other\ month|padel\ voucher\ benefits\ every\ other\ month|padel\ voucher\ benefit\ every\ other\ year|padel\ voucher\ benefits\ every\ other\ year|padel\ voucher\ benefit\ every\ other\ week|padel\ voucher\ benefits\ every\ other\ week|padel\ voucher\ benefit\ twice\ weekly|padel\ voucher\ benefits\ twice\ weekly|padel\ voucher\ benefit\ twice\ monthly|padel\ voucher\ benefits\ twice\ monthly|padel\ voucher\ benefit\ twice\ yearly|padel\ voucher\ benefits\ twice\ yearly|padel\ voucher\ benefit\ once\ weekly|padel\ voucher\ benefits\ once\ weekly|padel\ voucher\ benefits\.\.\.|"padel\ voucher\ benefit"|"padel\ voucher\ benefits"|'padel\ voucher\ benefit'|'padel\ voucher\ benefits'|“padel\ voucher\ benefit”|“padel\ voucher\ benefits”|‘padel\ voucher\ benefit’|‘padel\ voucher\ benefits’|\[padel\ voucher\ benefit\]|\[padel\ voucher\ benefits\]|\{padel\ voucher\ benefit\}|\{padel\ voucher\ benefits\}|«padel\ voucher\ benefit»|«padel\ voucher\ benefits»|\(padel\ voucher\ benefit|\(padel\ voucher\ benefits|\[padel\ voucher\ benefit|\[padel\ voucher\ benefits|padel​\ voucher\ benefit|padel​\ voucher\ benefits|padel\ voucher\ bene​fit|padel\ voucher\ bene​fits|padel‌\ voucher\ benefit|padel‌\ voucher\ benefits|padel\ voucher\ bene‌fit|padel\ voucher\ bene‌fits|padel‍\ voucher\ benefit|padel‍\ voucher\ benefits|padel\ voucher\ bene‍fit|padel\ voucher\ bene‍fits|padel­\ voucher\ benefit|padel­\ voucher\ benefits|padel\ voucher\ bene­fit|padel\ voucher\ bene­fits|padel⁠\ voucher\ benefit|padel⁠\ voucher\ benefits|padel\ voucher\ bene⁠fit|padel\ voucher\ bene⁠fits|padel﻿\ voucher\ benefit|padel﻿\ voucher\ benefits|padel\ voucher\ bene﻿fit|padel\ voucher\ bene﻿fits|padel\ voucher\ benefit\ \&\ perks|padel\ voucher\ benefits\ \&\ perks|padel\ voucher\ benefit\ \+\ perks|padel\ voucher\ benefits\ \+\ perks|padel\ voucher\ benefit\ \&\ benefits|padel\ voucher\ benefits\ \&\ benefits|padel\ voucher\ benefit\ \+\ benefits|padel\ voucher\ benefits\ \+\ benefits|padel\ voucher\ benefit\ \&\ extras|padel\ voucher\ benefits\ \&\ extras|padel\ voucher\ benefit\ \+\ extras|padel\ voucher\ benefits\ \+\ extras|plus\ padel\ voucher\ benefit|plus\ padel\ voucher\ benefits|plus\ padel\ voucher\ benefit\ program|plus\ padel\ voucher\ benefits\ program|also\ padel\ voucher\ benefit|also\ padel\ voucher\ benefits|also\ padel\ voucher\ benefit\ program|also\ padel\ voucher\ benefits\ program|our\ padel\ voucher\ benefit\ scheme|our\ padel\ voucher\ benefits\ scheme|our\ padel\ voucher\ benefit\ perk|our\ padel\ voucher\ benefits\ perk|your\ padel\ voucher\ benefits\ program|your\ padel\ voucher\ benefits\ plan|your\ padel\ voucher\ benefit\ package|your\ padel\ voucher\ benefits\ package|your\ padel\ voucher\ benefit\ scheme|your\ padel\ voucher\ benefits\ scheme|your\ padel\ voucher\ benefit\ perk|your\ padel\ voucher\ benefits\ perk|the\ padel\ voucher\ benefits\ program|the\ padel\ voucher\ benefits\ scheme|the\ padel\ voucher\ benefits\ perk|a\ padel\ voucher\ benefits\ scheme|a\ padel\ voucher\ benefits\ perk|free\ padel\ voucher\ benefit\ package|free\ padel\ voucher\ benefits\ package|free\ padel\ voucher\ benefit\ scheme|free\ padel\ voucher\ benefits\ scheme|free\ padel\ voucher\ benefit\ perk|free\ padel\ voucher\ benefits\ perk|staff\ padel\ voucher\ benefits\ program|staff\ padel\ voucher\ benefit\ plan|staff\ padel\ voucher\ benefits\ plan|staff\ padel\ voucher\ benefit\ package|staff\ padel\ voucher\ benefits\ package|staff\ padel\ voucher\ benefit\ scheme|staff\ padel\ voucher\ benefits\ scheme|staff\ padel\ voucher\ benefit\ perk|staff\ padel\ voucher\ benefits\ perk|employee\ padel\ voucher\ benefits\ plan|employee\ padel\ voucher\ benefit\ package|employee\ padel\ voucher\ benefits\ package|employee\ padel\ voucher\ benefit\ scheme|employee\ padel\ voucher\ benefits\ scheme|employee\ padel\ voucher\ benefit\ perk|employee\ padel\ voucher\ benefits\ perk|monthly\ padel\ voucher\ benefit\ scheme|monthly\ padel\ voucher\ benefits\ scheme|monthly\ padel\ voucher\ benefit\ perk|monthly\ padel\ voucher\ benefits\ perk|annual\ padel\ voucher\ benefits\ program|annual\ padel\ voucher\ benefits\ plan|annual\ padel\ voucher\ benefits\ package|annual\ padel\ voucher\ benefit\ scheme|annual\ padel\ voucher\ benefits\ scheme|annual\ padel\ voucher\ benefit\ perk|annual\ padel\ voucher\ benefits\ perk|generous\ padel\ voucher\ benefits\ plan|generous\ padel\ voucher\ benefits\ package|generous\ padel\ voucher\ benefit\ scheme|generous\ padel\ voucher\ benefits\ scheme|generous\ padel\ voucher\ benefit\ perk|generous\ padel\ voucher\ benefits\ perk|paid\ padel\ voucher\ benefit\ program|paid\ padel\ voucher\ benefits\ program|paid\ padel\ voucher\ benefit\ plan|paid\ padel\ voucher\ benefits\ plan|paid\ padel\ voucher\ benefit\ package|paid\ padel\ voucher\ benefits\ package|paid\ padel\ voucher\ benefit\ scheme|paid\ padel\ voucher\ benefits\ scheme|paid\ padel\ voucher\ benefit\ perk|paid\ padel\ voucher\ benefits\ perk|includes\ padel\ voucher\ benefits\ program|includes\ padel\ voucher\ benefit\ plan|includes\ padel\ voucher\ benefits\ plan|includes\ padel\ voucher\ benefit\ package|includes\ padel\ voucher\ benefits\ package|includes\ padel\ voucher\ benefit\ scheme|includes\ padel\ voucher\ benefits\ scheme|includes\ padel\ voucher\ benefit\ perk|includes\ padel\ voucher\ benefits\ perk|with\ padel\ voucher\ benefit\ program|with\ padel\ voucher\ benefits\ program|with\ padel\ voucher\ benefit\ plan|with\ padel\ voucher\ benefits\ plan|with\ padel\ voucher\ benefit\ package|with\ padel\ voucher\ benefits\ package|with\ padel\ voucher\ benefit\ scheme|with\ padel\ voucher\ benefits\ scheme|with\ padel\ voucher\ benefit\ perk|with\ padel\ voucher\ benefits\ perk|padel\ voucher\ benefit\ for\ fiances|padel\ voucher\ benefits\ for\ fiances|padel\ voucher\ benefit\ for\ fiancees|padel\ voucher\ benefits\ for\ fiancees|padel\ voucher\ benefit\ for\ roommates|padel\ voucher\ benefits\ for\ roommates|padel\ voucher\ benefit\ for\ housemates|padel\ voucher\ benefits\ for\ housemates|padel\ voucher\ benefit\ for\ neighbors|padel\ voucher\ benefits\ for\ neighbors|padel\ voucher\ benefit\ for\ neighbours|padel\ voucher\ benefits\ for\ neighbours|padel\ voucher\ benefit\ for\ guests|padel\ voucher\ benefits\ for\ guests|padel\ voucher\ benefit\ for\ visitors|padel\ voucher\ benefits\ for\ visitors|padel\ voucher\ benefit\ lounge|padel\ voucher\ benefits\ lounge|padel\ voucher\ benefit\ room|padel\ voucher\ benefits\ room|padel\ voucher\ benefit\ space|padel\ voucher\ benefits\ space|padel\ voucher\ benefit\ area|padel\ voucher\ benefits\ area|padel\ voucher\ benefit\ zone|padel\ voucher\ benefits\ zone|padel\ voucher\ benefit\ corner|padel\ voucher\ benefits\ corner|padel\ voucher\ benefit\ hub|padel\ voucher\ benefits\ hub|padel\ voucher\ benefit\ club|padel\ voucher\ benefits\ club|padel\ voucher\ benefit\ \$4000|padel\ voucher\ benefits\ \$4000|padel\ voucher\ benefit\ worth\ \$4000|padel\ voucher\ benefits\ worth\ \$4000|padel\ voucher\ benefit\ up\ to\ \$4000|padel\ voucher\ benefits\ up\ to\ \$4000|padel\ voucher\ benefit\ \$725|padel\ voucher\ benefits\ \$725|padel\ voucher\ benefit\ \$775|padel\ voucher\ benefits\ \$775|padel\ voucher\ benefit\ every\ fortnight|padel\ voucher\ benefits\ every\ fortnight|padel\ voucher\ benefit\ fortnightly|padel\ voucher\ benefits\ fortnightly|padel\ voucher\ benefit\ biweekly|padel\ voucher\ benefits\ biweekly|padel\ voucher\ benefit\ every\ two\ weeks|padel\ voucher\ benefits\ every\ two\ weeks|padel\ voucher\ benefit\ every\ two\ months|padel\ voucher\ benefits\ every\ two\ months|padel\ voucher\ benefit\~|padel\ voucher\ benefits\~|padel\ voucher\ benefit\*|padel\ voucher\ benefits\*|padel\ voucher\ benefit\ for\ landlords|padel\ voucher\ benefits\ for\ landlords|padel\ voucher\ benefit\ for\ landladies|padel\ voucher\ benefits\ for\ landladies|padel\ voucher\ benefit\ for\ tenants|padel\ voucher\ benefits\ for\ tenants|padel\ voucher\ benefit\ for\ renters|padel\ voucher\ benefits\ for\ renters|padel\ voucher\ benefit\ for\ homeowners|padel\ voucher\ benefits\ for\ homeowners|padel\ voucher\ benefit\ for\ residents|padel\ voucher\ benefits\ for\ residents|padel\ voucher\ benefit\ for\ occupants|padel\ voucher\ benefits\ for\ occupants|padel\ voucher\ benefit\ for\ dwellers|padel\ voucher\ benefits\ for\ dwellers|padel\ voucher\ benefit\ for\ lodgers|padel\ voucher\ benefits\ for\ lodgers|padel\ voucher\ benefit\ for\ boarders|padel\ voucher\ benefits\ for\ boarders|padel\ voucher\ benefit\ arena|padel\ voucher\ benefits\ arena|padel\ voucher\ benefit\ stadium|padel\ voucher\ benefits\ stadium|padel\ voucher\ benefit\ venue|padel\ voucher\ benefits\ venue|padel\ voucher\ benefit\ campus|padel\ voucher\ benefits\ campus|padel\ voucher\ benefit\ facility|padel\ voucher\ benefits\ facility|padel\ voucher\ benefit\ complex|padel\ voucher\ benefits\ complex|padel\ voucher\ benefit\ pavilion|padel\ voucher\ benefits\ pavilion|padel\ voucher\ benefit\ terrace|padel\ voucher\ benefits\ terrace|padel\ voucher\ benefit\ balcony|padel\ voucher\ benefits\ balcony|padel\ voucher\ benefit\ deck|padel\ voucher\ benefits\ deck|padel\ voucher\ benefit\ patio|padel\ voucher\ benefits\ patio|padel\ voucher\ benefit\ \$4500|padel\ voucher\ benefits\ \$4500|padel\ voucher\ benefit\ worth\ \$4500|padel\ voucher\ benefits\ worth\ \$4500|padel\ voucher\ benefit\ up\ to\ \$4500|padel\ voucher\ benefits\ up\ to\ \$4500|padel\ voucher\ benefit\ \$825|padel\ voucher\ benefits\ \$825|padel\ voucher\ benefit\ \$875|padel\ voucher\ benefits\ \$875|padel\ voucher\ benefit\ each\ quarter|padel\ voucher\ benefits\ each\ quarter|padel\ voucher\ benefit\ per\ quarter|padel\ voucher\ benefits\ per\ quarter|padel\ voucher\ benefit\ every\ semester|padel\ voucher\ benefits\ every\ semester|padel\ voucher\ benefit\ each\ semester|padel\ voucher\ benefits\ each\ semester|padel\ voucher\ benefit\ per\ semester|padel\ voucher\ benefits\ per\ semester|padel\ voucher\ benefit\ every\ trimester|padel\ voucher\ benefits\ every\ trimester|padel\ voucher\ benefit\^|padel\ voucher\ benefits\^|padel\ voucher\ benefit\#|padel\ voucher\ benefits\#|padel\ voucher\ benefit@|padel\ voucher\ benefits@|•padel\ voucher\ benefit|•padel\ voucher\ benefits|\*\ padel\ voucher\ benefit|\*\ padel\ voucher\ benefits|>\ padel\ voucher\ benefit|>\ padel\ voucher\ benefits|—\ padel\ voucher\ benefit|—\ padel\ voucher\ benefits|–\ padel\ voucher\ benefit|–\ padel\ voucher\ benefits|enjoy\ padel\ voucher\ benefit|enjoy\ padel\ voucher\ benefits|enjoy\ padel\ voucher\ benefit\ program|enjoy\ padel\ voucher\ benefits\ program|get\ padel\ voucher\ benefit|get\ padel\ voucher\ benefits|get\ padel\ voucher\ benefit\ program|get\ padel\ voucher\ benefits\ program|receive\ padel\ voucher\ benefit|receive\ padel\ voucher\ benefits|receive\ padel\ voucher\ benefit\ program|receive\ padel\ voucher\ benefits\ program|offering\ padel\ voucher\ benefit|offering\ padel\ voucher\ benefits|offering\ padel\ voucher\ benefit\ program|offering\ padel\ voucher\ benefits\ program|providing\ padel\ voucher\ benefit|providing\ padel\ voucher\ benefits|providing\ padel\ voucher\ benefit\ program|providing\ padel\ voucher\ benefits\ program|featuring\ padel\ voucher\ benefit|featuring\ padel\ voucher\ benefits|featuring\ padel\ voucher\ benefit\ program|featuring\ padel\ voucher\ benefits\ program|padel\ voucher\ benefit\ \&\ rewards|padel\ voucher\ benefits\ \&\ rewards|padel\ voucher\ benefit\ \+\ rewards|padel\ voucher\ benefits\ \+\ rewards|padel\ voucher\ benefit\ \&\ savings|padel\ voucher\ benefits\ \&\ savings|padel\ voucher\ benefit\ \+\ savings|padel\ voucher\ benefits\ \+\ savings|padel\ voucher\ benefit\ \&\ discounts|padel\ voucher\ benefits\ \&\ discounts|padel\ voucher\ benefit\ \+\ discounts|padel\ voucher\ benefits\ \+\ discounts|‹padel\ voucher\ benefit›|‹padel\ voucher\ benefits›|„padel\ voucher\ benefit“|„padel\ voucher\ benefits“|〈padel\ voucher\ benefit〉|〈padel\ voucher\ benefits〉|​padel\ voucher\ benefit|​padel\ voucher\ benefits|padel\ voucher\ benefit​|padel\ voucher\ benefits​|⁠padel\ voucher\ benefit|⁠padel\ voucher\ benefits|padel\ voucher\ benefit⁠|padel\ voucher\ benefits⁠|﻿padel\ voucher\ benefit|﻿padel\ voucher\ benefits|padel\ voucher\ benefit﻿|padel\ voucher\ benefits﻿|great\ padel\ voucher\ benefit|great\ padel\ voucher\ benefits|great\ padel\ voucher\ benefit\ program|discounted\ padel\ voucher\ benefit|discounted\ padel\ voucher\ benefits|discounted\ padel\ voucher\ benefit\ program|employer\-paid\ padel\ voucher\ benefit|employer\-paid\ padel\ voucher\ benefits|employer\-paid\ padel\ voucher\ benefit\ program|company\-paid\ padel\ voucher\ benefit|company\-paid\ padel\ voucher\ benefits|company\-paid\ padel\ voucher\ benefit\ program|exclusive\ padel\ voucher\ benefit|exclusive\ padel\ voucher\ benefits|exclusive\ padel\ voucher\ benefit\ program|premium\ padel\ voucher\ benefit|premium\ padel\ voucher\ benefits|premium\ padel\ voucher\ benefit\ program|padel\ voucher\ benefit\ after\ probation|padel\ voucher\ benefits\ after\ probation|padel\ voucher\ benefit\ for\ part\-time\ employees|padel\ voucher\ benefits\ for\ part\-time\ employees|padel\ voucher\ benefit\ for\ full\-time\ employees|padel\ voucher\ benefits\ for\ full\-time\ employees|padel\ voucher\ benefit\?\?|padel\ voucher\ benefits\?\?|padel\ voucher\ benefits!\?|padel\ voucher\ benefit\ for\ customers|padel\ voucher\ benefits\ for\ customers|padel\ voucher\ benefit\ for\ clients|padel\ voucher\ benefits\ for\ clients|padel\ voucher\ benefits\ for\ members|padel\ voucher\ benefit\ for\ subscribers|padel\ voucher\ benefits\ for\ subscribers|padel\ voucher\ benefit\ for\ patrons|padel\ voucher\ benefits\ for\ patrons|padel\ voucher\ benefit\ for\ shoppers|padel\ voucher\ benefits\ for\ shoppers|padel\ voucher\ benefit\ for\ buyers|padel\ voucher\ benefits\ for\ buyers|padel\ voucher\ benefit\ for\ users|padel\ voucher\ benefits\ for\ users|padel\ voucher\ benefit\ studio|padel\ voucher\ benefits\ studio|padel\ voucher\ benefit\ gymnasium|padel\ voucher\ benefits\ gymnasium|padel\ voucher\ benefit\ courtyard|padel\ voucher\ benefits\ courtyard|padel\ voucher\ benefit\ garden|padel\ voucher\ benefits\ garden|padel\ voucher\ benefit\ rooftop|padel\ voucher\ benefits\ rooftop|padel\ voucher\ benefit\ clubhouse|padel\ voucher\ benefits\ clubhouse|padel\ voucher\ benefit\ lodge|padel\ voucher\ benefits\ lodge|padel\ voucher\ benefit\ resort|padel\ voucher\ benefits\ resort|padel\ voucher\ benefit\ \$5000|padel\ voucher\ benefits\ \$5000|padel\ voucher\ benefit\ worth\ \$5000|padel\ voucher\ benefits\ worth\ \$5000|padel\ voucher\ benefit\ up\ to\ \$5000|padel\ voucher\ benefits\ up\ to\ \$5000|padel\ voucher\ benefit\ \$925|padel\ voucher\ benefits\ \$925|padel\ voucher\ benefit\ \$975|padel\ voucher\ benefits\ \$975|padel\ voucher\ benefit\ per\ annum|padel\ voucher\ benefits\ per\ annum|padel\ voucher\ benefit\ each\ trimester|padel\ voucher\ benefits\ each\ trimester|padel\ voucher\ benefit\ per\ trimester|padel\ voucher\ benefits\ per\ trimester|padel\ voucher\ benefit\ every\ academic\ year|padel\ voucher\ benefits\ every\ academic\ year|padel\ voucher\ benefit\ each\ academic\ year|padel\ voucher\ benefits\ each\ academic\ year|claim\ padel\ voucher\ benefit|claim\ padel\ voucher\ benefits|redeem\ padel\ voucher\ benefit|redeem\ padel\ voucher\ benefits|unlock\ padel\ voucher\ benefit|unlock\ padel\ voucher\ benefits|access\ padel\ voucher\ benefit|access\ padel\ voucher\ benefits|explore\ padel\ voucher\ benefit|explore\ padel\ voucher\ benefits|discover\ padel\ voucher\ benefit|discover\ padel\ voucher\ benefits|padel\ voucher\ benefit\ \&\ bonuses|padel\ voucher\ benefits\ \&\ bonuses|padel\ voucher\ benefit\ \+\ bonuses|padel\ voucher\ benefits\ \+\ bonuses|padel\ voucher\ benefit\ \&\ offers|padel\ voucher\ benefits\ \&\ offers|padel\ voucher\ benefit\ \+\ offers|padel\ voucher\ benefits\ \+\ offers|padel\ voucher\ benefit\ \&\ deals|padel\ voucher\ benefits\ \&\ deals|padel\ voucher\ benefit\ \+\ deals|padel\ voucher\ benefits\ \+\ deals|《padel\ voucher\ benefit》|《padel\ voucher\ benefits》|「padel\ voucher\ benefit」|「padel\ voucher\ benefits」|【padel\ voucher\ benefit】|【padel\ voucher\ benefits】|padel\ voucher\ benefit%|padel\ voucher\ benefits%|padel\ voucher\ benefit\ worth\ \$5001|padel\ voucher\ benefits\ worth\ \$5001|padel\ voucher\ benefit\ worth\ \$5002|redeem\ padel\ voucher\ benefit\ program|redeem\ padel\ voucher\ benefits\ program|redeem\ padel\ voucher\ benefit\ plan|padel\ voucher\ benefit\ program\ worth\ \$580|padel\ voucher\ benefits\ program\ worth\ \$580|padel\ voucher\ benefit\ plan\ worth\ \$580|festive\ padel\ voucher\ benefit|festive\ padel\ voucher\ benefits|festive\ padel\ voucher\ benefit\ program|padel\ voucher\ benefit\ opt\-in|padel\ voucher\ benefits\ opt\-in|padel\ voucher\ benefit\ opt\ in|padel\ voucher\ benefit\ subject\ to\ policy|padel\ voucher\ benefits\ subject\ to\ policy|padel\ voucher\ benefit\ \$999|padel\ voucher\ benefits\ \$999|padel\ voucher\ benefit\ worth\ \$999|the\ padel\ voucher\ benefit\ provided|the\ padel\ voucher\ benefits\ provided|claim\ padel\ voucher\ benefit\ program|padel\ voucher\ benefit\ program\ \$580|padel\ voucher\ benefit\ worth\ \$5001\.|padel\ voucher\ benefit\ for\ gig\-workers|padel\ voucher\ benefit\ for\ shift\-workers|padel\ voucher\ benefit\ program\ onsite|padel\ voucher\ benefits\ program\ onsite|padel\ voucher\ benefit\ plan\ onsite|padel\ voucher\ benefit\ package\ onsite|padel\ voucher\ benefit\ program\ on\-site|padel\ voucher\ benefits\ program\ on\-site|padel\ voucher\ benefit\ worth\ \$5003|padel\ voucher\ benefits\ worth\ \$5003|padel\ voucher\ benefit\ worth\ \$5004|padel\ voucher\ benefit\ worth\ having|padel\ voucher\ benefits\ worth\ having|padel\ voucher\ benefit—included|padel\ voucher\ benefits—included|padel\ voucher\ benefit\ \-\ program|padel\ voucher\ benefits\ \-\ program|padel\ voucher\ benefit\ —\ program|padel\ voucher\ benefits\ —\ program|padel\ voucher\ benefit\ \-\ plan|padel\ voucher\ benefit\ —\ plan|padel\ voucher\ benefit\ \-\ package|padel\ voucher\ benefit\ —\ included|padel\ ﻿voucher\ benefit|padel\ ﻿\ voucher\ benefit|padel\ voucher\ ﻿benefit|padel\ voucher\ ﻿\ benefits|padel\ voucher\ benefit﻿program|padel\ voucher\ benefits﻿program|padel\ voucher\ benefit​program|padel\ voucher\ benefit\ ​program|padel\ voucher\ benefit\ worth\ \$5003\.|padel\ voucher\ benefit\ program\ worth\ \$581|redeem\ padel\ voucher\ benefit\ package|claim\ padel\ voucher\ benefit\ plan|padel\ voucher\ benefit\ program\ hybrid|padel\ voucher\ benefit\ plan\ hybrid|padel\ voucher\ benefit\ worth\ \$5005|padel\ voucher\ benefits\ worth\ \$5005|padel\ voucher\ benefit\ worth\ \$5006|padel\ voucher\ benefit\ worth\ claiming|padel\ voucher\ benefits\ worth\ claiming|padel\ voucher\ benefit–included|padel\ voucher\ benefits–included|padel\ voucher\ benefit\ \-\ scheme|padel\ voucher\ benefit\ —\ scheme|padel\ voucher\ benefit\ \-\ policy|padel\ voucher\ benefit﻿plan|padel\ voucher\ benefits﻿plan|padel\ voucher\ benefit​plan|padel\ voucher\ benefit\ ​plan|padel\ voucher\ ﻿benefits|padel\ voucher\ benefit\ ﻿program|padel\ voucher\ benefits\ ﻿\ program|redeem\ padel\ voucher\ benefit\ scheme|claim\ padel\ voucher\ benefit\ package|padel\ voucher\ benefit\ program\ worth\ \$582|padel\ voucher\ benefit\ plan\ worth\ \$582|padel\ voucher\ benefit\ package\ hybrid|padel\ voucher\ benefits\ program\ hybrid|padel\ voucher\ benefit\ worth\ \$5005\.|padel\ voucher\ benefit\ worth\ \$5007|padel\ voucher\ benefits\ worth\ \$5007|padel\ voucher\ benefit\ worth\ \$5008|padel\ voucher\ benefit\ worth\ redeeming|padel\ voucher\ benefits\ worth\ redeeming|padel\ voucher\ benefit–scheme|padel\ voucher\ benefits–scheme|padel\ voucher\ benefit\ \-\ offer|padel\ voucher\ benefit\ —\ offer|padel\ voucher\ benefit\ \-\ perk|padel\ voucher\ benefit\ —\ perk|padel\ voucher\ benefit﻿package|padel\ voucher\ benefits﻿package|padel\ voucher\ benefit​package|padel\ voucher\ benefit\ ​package|padel\ voucher\ benefit\ ﻿package|padel\ voucher\ benefits\ ﻿\ package|redeem\ padel\ voucher\ benefits\ scheme|claim\ padel\ voucher\ benefits\ package|padel\ voucher\ benefit\ package\ worth\ \$583|padel\ voucher\ benefit\ scheme\ worth\ \$583|padel\ voucher\ benefit\ for\ temporary\ workers|padel\ voucher\ benefits\ for\ temporary\ workers|padel\ voucher\ benefit\ scheme\ hybrid|padel\ voucher\ benefits\ package\ hybrid|padel\ voucher\ benefit\ worth\ \$5007\.|padel\ voucher\ benefit\ worth\ \$5009|padel\ voucher\ benefits\ worth\ \$5009|padel\ voucher\ benefit\ worth\ \$5010|padel\ voucher\ benefit\ worth\ taking|padel\ voucher\ benefits\ worth\ taking|padel\ voucher\ benefit–offer|padel\ voucher\ benefits–offer|padel\ voucher\ benefit\ \-\ bonus|padel\ voucher\ benefit\ —\ bonus|padel\ voucher\ benefit\ \-\ reward|padel\ voucher\ benefit\ —\ reward|padel\ voucher\ benefit﻿scheme|padel\ voucher\ benefits﻿scheme|padel\ voucher\ benefit​scheme|padel\ voucher\ benefit\ ​scheme|padel\ voucher\ benefit\ ﻿scheme|padel\ voucher\ benefits\ ﻿\ scheme|redeem\ padel\ voucher\ benefits\ plan|claim\ padel\ voucher\ benefits\ scheme|padel\ voucher\ benefit\ plan\ worth\ \$584|padel\ voucher\ benefit\ program\ worth\ \$584|padel\ voucher\ benefit\ for\ casual\ workers|padel\ voucher\ benefits\ for\ casual\ workers|padel\ voucher\ benefit\ policy\ hybrid|padel\ voucher\ benefits\ scheme\ hybrid|padel\ voucher\ benefit\ worth\ \$5009\.|padel\ voucher\ benefit\ worth\ \$5011|padel\ voucher\ benefits\ worth\ \$5011|padel\ voucher\ benefit\ worth\ \$5012|padel\ voucher\ benefit\ worth\ using|padel\ voucher\ benefits\ worth\ using|padel\ voucher\ benefit–perk|padel\ voucher\ benefits–perk|padel\ voucher\ benefit\ \-\ gift|padel\ voucher\ benefit\ —\ gift|padel\ voucher\ benefit\ \-\ grant|padel\ voucher\ benefit\ —\ grant|padel\ voucher\ benefit﻿policy|padel\ voucher\ benefits﻿policy|padel\ voucher\ benefit​policy|padel\ voucher\ benefit\ ​policy|padel\ voucher\ benefit\ ﻿policy|padel\ voucher\ benefits\ ﻿\ policy|redeem\ padel\ voucher\ benefits\ package|claim\ padel\ voucher\ benefits\ plan|padel\ voucher\ benefit\ scheme\ worth\ \$585|padel\ voucher\ benefit\ package\ worth\ \$585|padel\ voucher\ benefit\ for\ agency\ workers|padel\ voucher\ benefits\ for\ agency\ workers|padel\ voucher\ benefit\ offer\ hybrid|padel\ voucher\ benefits\ policy\ hybrid|padel\ voucher\ benefit\ worth\ \$5011\.|padel\ voucher\ benefit\ worth\ \$5013|padel\ voucher\ benefits\ worth\ \$5013|padel\ voucher\ benefit\ worth\ \$5014|padel\ voucher\ benefit\ worth\ keeping|padel\ voucher\ benefits\ worth\ keeping|padel\ voucher\ benefit–reward|padel\ voucher\ benefits–reward|padel\ voucher\ benefit\ \-\ award|padel\ voucher\ benefit\ —\ award|padel\ voucher\ benefit\ \-\ prize|padel\ voucher\ benefit\ —\ prize|padel\ voucher\ benefit﻿offer|padel\ voucher\ benefits﻿offer|padel\ voucher\ benefit​offer|padel\ voucher\ benefit\ ​offer|padel\ voucher\ benefit\ ﻿offer|padel\ voucher\ benefits\ ﻿\ offer|redeem\ padel\ voucher\ benefit\ policy|claim\ padel\ voucher\ benefit\ offer|padel\ voucher\ benefit\ policy\ worth\ \$586|padel\ voucher\ benefit\ offer\ worth\ \$586|padel\ voucher\ benefit\ for\ freelance\ workers|padel\ voucher\ benefits\ for\ freelance\ workers|padel\ voucher\ benefit\ bonus\ hybrid|padel\ voucher\ benefits\ reward\ hybrid|padel\ voucher\ benefit\ worth\ \$5013\.|padel\ voucher\ benefit\ worth\ \$5015|padel\ voucher\ benefits\ worth\ \$5015|padel\ voucher\ benefit\ worth\ \$5016|padel\ voucher\ benefit\ worth\ retaining|padel\ voucher\ benefits\ worth\ retaining|padel\ voucher\ benefit–award|padel\ voucher\ benefits–award|padel\ voucher\ benefit\ \-\ stipend|padel\ voucher\ benefit\ —\ stipend|padel\ voucher\ benefit\ \-\ allowance|padel\ voucher\ benefit\ —\ allowance|padel\ voucher\ benefit﻿bonus|padel\ voucher\ benefits﻿bonus|padel\ voucher\ benefit​bonus|padel\ voucher\ benefit\ ​bonus|padel\ voucher\ benefit\ ﻿bonus|padel\ voucher\ benefits\ ﻿\ bonus|redeem\ padel\ voucher\ benefit\ bonus|claim\ padel\ voucher\ benefit\ voucher|padel\ voucher\ benefit\ bonus\ worth\ \$587|padel\ voucher\ benefit\ voucher\ worth\ \$587|padel\ voucher\ benefit\ for\ salaried\ workers|padel\ voucher\ benefits\ for\ salaried\ workers|padel\ voucher\ benefit\ voucher\ hybrid|padel\ voucher\ benefits\ bonus\ hybrid|padel\ voucher\ benefit\ worth\ \$5015\.|padel\ voucher\ benefit\ worth\ \$5017|padel\ voucher\ benefits\ worth\ \$5017|padel\ voucher\ benefit\ worth\ \$5018|padel\ voucher\ benefit\ worth\ collecting|padel\ voucher\ benefits\ worth\ collecting|padel\ voucher\ benefit–prize|padel\ voucher\ benefits–prize|padel\ voucher\ benefit\ \-\ voucher|padel\ voucher\ benefit\ —\ voucher|padel\ voucher\ benefit\ \-\ ticket|padel\ voucher\ benefit\ —\ ticket|padel\ voucher\ benefit﻿voucher|padel\ voucher\ benefits﻿voucher|padel\ voucher\ benefit​voucher|padel\ voucher\ benefit\ ​voucher|padel\ voucher\ benefit\ ﻿voucher|padel\ voucher\ benefits\ ﻿\ voucher|redeem\ padel\ voucher\ benefit\ voucher|claim\ padel\ voucher\ benefit\ ticket|padel\ voucher\ benefit\ voucher\ worth\ \$588|padel\ voucher\ benefit\ ticket\ worth\ \$588|padel\ voucher\ benefit\ ticket\ hybrid|padel\ voucher\ benefits\ voucher\ hybrid|padel\ voucher\ benefit\ worth\ \$5017\.|padel\ voucher\ benefit\ worth\ \$5019|padel\ voucher\ benefits\ worth\ \$5019|padel\ voucher\ benefit\ worth\ \$5020|padel\ voucher\ benefit\ worth\ gathering|padel\ voucher\ benefits\ worth\ gathering|padel\ voucher\ benefit–ticket|padel\ voucher\ benefits–ticket|padel\ voucher\ benefit\ \-\ pass|padel\ voucher\ benefit\ —\ pass|padel\ voucher\ benefit\ \-\ credit|padel\ voucher\ benefit\ —\ credit|padel\ voucher\ benefit﻿ticket|padel\ voucher\ benefits﻿ticket|padel\ voucher\ benefit​ticket|padel\ voucher\ benefit\ ​ticket|padel\ voucher\ benefit\ ﻿ticket|padel\ voucher\ benefits\ ﻿\ ticket|redeem\ padel\ voucher\ benefit\ ticket|claim\ padel\ voucher\ benefit\ pass|padel\ voucher\ benefit\ pass\ worth\ \$589|padel\ voucher\ benefit\ credit\ worth\ \$589|padel\ voucher\ benefit\ pass\ hybrid|padel\ voucher\ benefits\ ticket\ hybrid|padel\ voucher\ benefit\ worth\ \$5019\.|padel\ voucher\ benefit\ worth\ \$5021|padel\ voucher\ benefits\ worth\ \$5021|padel\ voucher\ benefit\ worth\ \$5022|padel\ voucher\ benefit\ worth\ harvesting|padel\ voucher\ benefits\ worth\ harvesting|padel\ voucher\ benefit–pass|padel\ voucher\ benefits–pass|padel\ voucher\ benefit\ \-\ rental|padel\ voucher\ benefit\ —\ rental|padel\ voucher\ benefit﻿pass|padel\ voucher\ benefits﻿pass|padel\ voucher\ benefit​pass|padel\ voucher\ benefit\ ​pass|padel\ voucher\ benefit\ ﻿pass|padel\ voucher\ benefits\ ﻿\ pass|redeem\ padel\ voucher\ benefit\ pass|claim\ padel\ voucher\ benefit\ allowance|padel\ voucher\ benefit\ allowance\ worth\ \$590|padel\ voucher\ benefit\ rental\ worth\ \$590|padel\ voucher\ benefit\ for\ permanent\ workers|padel\ voucher\ benefits\ for\ permanent\ workers|padel\ voucher\ benefit\ allowance\ hybrid|padel\ voucher\ benefits\ pass\ hybrid|padel\ voucher\ benefit\ worth\ \$5021\.|padel\ voucher\ benefit\ worth\ \$5023|padel\ voucher\ benefits\ worth\ \$5023|padel\ voucher\ benefit\ worth\ \$5024|padel\ voucher\ benefit\ worth\ storing|padel\ voucher\ benefits\ worth\ storing|padel\ voucher\ benefit–rental|padel\ voucher\ benefits–rental|padel\ voucher\ benefit\ \-\ lease|padel\ voucher\ benefit\ —\ lease|padel\ voucher\ benefit\ \-\ hire|padel\ voucher\ benefit\ —\ hire|padel\ voucher\ benefit﻿rental|padel\ voucher\ benefits﻿rental|padel\ voucher\ benefit​rental|padel\ voucher\ benefit\ ​rental|padel\ voucher\ benefit\ ﻿rental|padel\ voucher\ benefits\ ﻿\ rental|redeem\ padel\ voucher\ benefit\ rental|claim\ padel\ voucher\ benefit\ lease|padel\ voucher\ benefit\ lease\ worth\ \$591|padel\ voucher\ benefit\ hire\ worth\ \$591|padel\ voucher\ benefit\ for\ union\ workers|padel\ voucher\ benefits\ for\ union\ workers|padel\ voucher\ benefit\ lease\ hybrid|padel\ voucher\ benefits\ rental\ hybrid|padel\ voucher\ benefit\ worth\ \$5023\.|padel\ voucher\ benefit\ worth\ \$5025|padel\ voucher\ benefits\ worth\ \$5025|padel\ voucher\ benefit\ worth\ \$5026|padel\ voucher\ benefit\ worth\ banking|padel\ voucher\ benefits\ worth\ banking|padel\ voucher\ benefit–lease|padel\ voucher\ benefits–lease|padel\ voucher\ benefit\ \-\ deposit|padel\ voucher\ benefit\ —\ deposit|padel\ voucher\ benefit\ \-\ subsidy|padel\ voucher\ benefit\ —\ subsidy|padel\ voucher\ benefit﻿lease|padel\ voucher\ benefits﻿lease|padel\ voucher\ benefit​lease|padel\ voucher\ benefit\ ​lease|padel\ voucher\ benefit\ ﻿lease|padel\ voucher\ benefits\ ﻿\ lease|redeem\ padel\ voucher\ benefit\ lease|claim\ padel\ voucher\ benefit\ deposit|padel\ voucher\ benefit\ deposit\ worth\ \$592|padel\ voucher\ benefit\ subsidy\ worth\ \$592|padel\ voucher\ benefit\ for\ night\ workers|padel\ voucher\ benefits\ for\ night\ workers|padel\ voucher\ benefit\ deposit\ hybrid|padel\ voucher\ benefits\ lease\ hybrid|padel\ voucher\ benefit\ worth\ \$5025\.|padel\ voucher\ benefit\ worth\ \$5027|padel\ voucher\ benefits\ worth\ \$5027|padel\ voucher\ benefit\ worth\ \$5028|padel\ voucher\ benefit\ worth\ saving|padel\ voucher\ benefits\ worth\ saving|padel\ voucher\ benefit–deposit|padel\ voucher\ benefits–deposit|padel\ voucher\ benefit﻿deposit|padel\ voucher\ benefits﻿deposit|padel\ voucher\ benefit​deposit|padel\ voucher\ benefit\ ​deposit|padel\ voucher\ benefit\ ﻿deposit|padel\ voucher\ benefits\ ﻿\ deposit|redeem\ padel\ voucher\ benefit\ deposit|padel\ voucher\ benefit\ lease\ worth\ \$593|padel\ voucher\ benefit\ credit\ worth\ \$593|padel\ voucher\ benefit\ for\ day\ workers|padel\ voucher\ benefits\ for\ day\ workers|padel\ voucher\ benefits\ deposit\ hybrid|padel\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
