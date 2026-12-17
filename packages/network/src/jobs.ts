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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:funk\ credit\ benefit|funk\ credit\ benefit\ program|funk\ credit\ provided\ benefit|funk\ credit\ allowance\ benefit|funk\ credit\ stipend\ benefit|funk\ credit\ coverage\ benefit|funk\ credit\ perk\ benefit\ program|funk\ credit\ access\ benefit\ program|funk\ credit\ benefit\ provided|employee\ funk\ credit\ benefit|funk\ credit\ benefit\ program\ provided|funk\ credit\ benefits|funk\ credit\ benefit\ included|funk\ credit\ benefit\ package|includes\ funk\ credit\ benefit|free\ funk\ credit\ benefit|funk\ credit\ benefit\-program|funk\-credit\ benefit\-program|funk\ credit\ benefit\ plan|funk\ credit\ benefit\ offered|funk\ credit\ benefits\ program|funk\ credit\-benefit|funk\-credit\ benefit|funk\-credit\-benefit|funk\ credit\-benefit\ program|funk\ credit\ benefits\ package|employee\ funk\ credit\ benefits|funk\ credit\ benefits\ included|funk\-credit\ benefits|funk\ credit\ benefits\ plan|funk\ credit\ benefits\ offered|includes\ funk\ credit\ benefits|free\ funk\ credit\ benefits|a\ funk\ credit\ benefit|the\ funk\ credit\ benefit|\(funk\ credit\ benefit\)|funk\ credit\ benefit\?|funk\ credit\ benefit:|funk\ credit\ benefits\ program\ provided|funk–credit\ benefit|a\ funk\ credit\ benefits|the\ funk\ credit\ benefits|free\ funk\ credit\ benefits\ program|includes\ funk\ credit\ benefit\ program|free\ funk\ credit\ benefit\ program|funk\ credit\ benefit\ available|funk\ credit\ benefits\ available|employee\ funk\ credit\ benefits\ program|our\ funk\ credit\ benefit|with\ funk\ credit\ benefit|funk\ credit–benefit|funk\ credit\ benefit\ for\ employees|funk\ credit\ benefits\ for\ employees|funk\ credit\ benefit\ for\ all\ employees|funk\ credit\ benefits\ for\ all\ employees|funk\ credit\ benefit\ for\ staff|funk\ credit\ benefits\ for\ staff|funk\ credit\ benefit\ for\ all\ staff|funk\ credit\ benefits\ for\ all\ staff|funk—credit\ benefit|funk\ credit—benefit|funk—credit\ benefits|funk\ credit—benefits|funk–credit\ benefits|funk\ credit–benefits|funk\ credit\-benefits|funk\-credit\-benefits|funk\ credit\-benefits\ program|funk\-credit\ benefits\ program|funk\-credit\ benefit\ program|funk\-credit\ benefit\ plan|funk\-credit\ benefits\ plan|funk\ credit\ benefit\ programs|funk\ credit\ benefits\ programs|funk\ credit\ benefits\-program|funk–credit\ benefit\ program|funk—credit\ benefit\ program|a\ funk\ credit\ benefit\ program|the\ funk\ credit\ benefit\ program|a\ funk\ credit\ benefits\ program|funk–credit–benefit|funk–credit–benefits|funk—credit—benefit|funk\ credit\ benefit\ for\ team|funk\ credit\ benefits\ for\ team|funk\ credit\ benefit\ for\ the\ team|funk\ credit\ benefits\ for\ the\ team|including\ funk\ credit\ benefit|including\ funk\ credit\ benefits|includes\ a\ funk\ credit\ benefit|includes\ the\ funk\ credit\ benefit|including\ a\ funk\ credit\ benefit|including\ the\ funk\ credit\ benefit|your\ funk\ credit\ benefit|funk\ credit\ benefit\ packages|funk\ credit\ benefit\ plans|funk\ credit\ benefits\ packages|funk\ credit\ benefits\ plans|funk\ credit\ benefit\ for\ everyone|funk\ credit\ benefits\ for\ everyone|funk\ credit\ benefit\ for\ members|funk\ credit\ benefit\ for\ workers|funk—credit—benefits|funk\ credit\ benefit\ for\ team\ members|funk\ credit\ benefits\ for\ team\ members|funk\ credit\ benefit\ for\ the\ team\ members|funk\ credit\ benefit\ for\ all\ team\ members|funk\ credit\ benefit\ for\ colleagues|funk\ credit\ benefits\ for\ colleagues|funk\ credit\ benefit\ for\ teammates|funk\ credit\ benefits\ for\ teammates|funk\ credit\ benefits\ for\ workers|funk\ credit\ benefit\ for\ all\ workers|funk\ credit\ benefit\ for\ personnel|funk\ credit\ benefits\ for\ personnel|funk\ credit\ benefits\ for\ all\ workers|funk\ credit\ benefit\ for\ all\ colleagues|funk\ credit\ benefits\ for\ all\ colleagues|funk\ credit\ benefit\ for\ all\ teammates|funk\ credit\ benefits\ for\ all\ teammates|funk\ credit\ benefit\ for\ all\ personnel|funk\ credit\ benefits\ for\ all\ personnel|funk\ credit\ benefits\ for\ all\ members|funk\ credit\ benefit\ for\ all\ members|funk\ credit\ benefit\ program\ for\ employees|funk\ credit\ benefits\ program\ for\ employees|funk\ credit\ benefit\ plan\ for\ staff|funk\ credit\ benefits\ plan\ for\ staff|funk\ credit\ benefit\ program\ for\ staff|funk\ credit\ benefit\ plan\ for\ employees|funk\ credit\ benefits\ program\ for\ staff|funk\ credit\ benefits\ plan\ for\ employees|funk\ credit\ benefit\ for\ our\ staff|funk\ credit\ benefits\ for\ our\ staff|funk\ credit\ benefit\ for\ our\ team|funk\ credit\ benefits\ for\ our\ team|funk\ credit\ benefit\ for\ our\ employees|employee\ funk\ credit\ benefit\ program|employee\ funk\ credit\ benefit\ plan|employees\ funk\ credit\ benefit\ program|staff\ funk\ credit\ benefit\ program|monthly\ funk\ credit\ benefit|monthly\ funk\ credit\ benefits|monthly\ funk\ credit\ benefit\ program|monthly\ funk\ credit\ benefits\ program|monthly\ funk\ credit\ benefit\ plan|monthly\ funk\ credit\ benefits\ plan|free\ funk\ credit\ benefit\ plan|free\ funk\ credit\ benefits\ plan|funk\ credit\ benefit\ plan\ provided|funk\ credit\ benefits\ plan\ provided|funk\ credit\ benefit\ package\ provided|our\ funk\ credit\ benefits|funk\-credit\ benefit\ for\ staff|funk\-credit\ benefits\ for\ staff|funk\-credit\ benefit\ for\ employees|funk\-credit\ benefit\ for\ team|funk\-credit\ benefit\ for\ all\ employees|funk\-credit\ benefit\ for\ all\ staff|funk\ credit\ benefit\ for\ contractors|funk\ credit\ benefits\ for\ contractors|funk\ credit\ benefit\ scheme|funk\ credit\ benefits\ scheme|a\ funk\-credit\-benefit|a\ funk\-credit\ benefit|a\ funk\ credit\-benefit|the\ funk\-credit\-benefit|the\ funk\-credit\ benefits|the\ funk\ credit\-benefits|the\ funk\-credit\-benefits|funk\-credit\ benefits\ programs|funk\-credit\-benefits\ programs|funk\ credit\-benefits\ programs|annual\ funk\ credit\ benefit|annual\ funk\ credit\ benefits|annual\ funk\ credit\ benefit\ program|annual\ funk\ credit\ benefit\ plan|funk\ credit\ benefit\ for\ interns|funk\ credit\ benefits\ for\ interns|funk\ credit\ benefit\ program\ for\ interns|generous\ funk\ credit\ benefit|generous\ funk\ credit\ benefits|funk\ credit\ benefit\ for\ you|funk\ credit\ benefits\ for\ you|with\ a\ funk\ credit\ benefit|with\ a\ funk\ credit\ benefits|funk\ credit\ benefit\ program\ for\ team|funk\ credit\ benefits\ program\ for\ team|funk\ credit\ benefit\ plan\ for\ team|funk\ credit\ benefits\ plan\ for\ team|funk\ credit\ benefit\ program\ for\ the\ team|funk\ credit\ benefit\ plan\ for\ the\ team|funk\ credit\ benefit\ program\ for\ our\ team|funk\ credit\ benefit\ plan\ for\ our\ team|funk\ credit\ benefit\ package\ for\ team|funk\ credit\ benefits\ package\ for\ team|funk\ credit\ benefit\ programs\ for\ team|funk\ credit\ benefit\ plans\ for\ team|funk\ credit\ benefit\ for\ new\ hires|funk\ credit\ benefits\ for\ new\ hires|funk\ credit\ benefit\ program\ for\ new\ hires|quarterly\ funk\ credit\ benefit|quarterly\ funk\ credit\ benefits|quarterly\ funk\ credit\ benefit\ program|quarterly\ funk\ credit\ benefit\ plan|funk\ credits\ benefit|funk\ credits\ benefits|funk\ credit\ benefit\ monthly|funk\ credit\ benefits\ monthly|wellness\ funk\ credit\ benefit|funk\ credit\ benefit\.\.\.|funk\ credit\ benefit\ program\ for\ all\ employees|funk\ credit\ benefit\ plan\ for\ all\ staff|funk\ credit\ benefit\ package\ for\ employees|funk\ credit\ benefit\ program\ for\ contractors|funk\ credit\ benefit\ scheme\ for\ employees|funk\ credit\ benefit\ available\ for\ employees|funk\ credit\ benefit\ included\ for\ staff|funk\ credit\ benefit\ stipend|funk\ credit\ benefit\ of\ \$100|funk\ credit\ benefits\ program\ for\ all\ employees|funk\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ funk\ credit\ benefit|free\ monthly\ funk\ credit\ benefits|monthly\ free\ funk\ credit\ benefit|free\ weekly\ funk\ credit\ benefit|free\ annual\ funk\ credit\ benefit|free\ quarterly\ funk\ credit\ benefit|weekly\ funk\ credit\ benefit|weekly\ funk\ credit\ benefits|daily\ funk\ credit\ benefit|daily\ funk\ credit\ benefits|generous\ funk\ credit\ benefit\ program|generous\ funk\ credit\ benefits\ program|generous\ funk\ credit\ benefit\ plan|generous\ funk\ credit\ benefit\ package|monthly\ funk\ credit\ benefit\ package|monthly\ funk\ credit\ benefits\ package|annual\ funk\ credit\ benefit\ package|quarterly\ funk\ credit\ benefit\ package|weekly\ funk\ credit\ benefit\ package|monthly\ funk\ credit\ stipend\ benefit|funk\ credit\ benefit\ entitlement|funk\ credit\ benefits\ entitlement|funk\ credit\ benefit\ offer|funk\ credit\ benefits\ offer|funk\ credit\ benefit\ perk|funk\ credit\ benefits\ perk|funk\ credit\ benefit\ available\ for\ staff|funk\ credit\ benefit\ \(included\)|funk\ credit\ benefits\ \(included\)|free\ funk\ credit\ benefit\ for\ staff|free\ funk\ credit\ benefits\ for\ staff|free\ funk\ credit\ benefit\ for\ employees|free\ funk\ credit\ benefits\ for\ employees|free\ funk\ credit\ benefit\ for\ team|free\ funk\ credit\ benefit\ for\ all\ staff|free\ funk\ credit\ benefit\ for\ our\ staff|free\ funk\ credit\ benefit\ for\ our\ team|our\ funk\ credit\ benefit\ program|our\ funk\ credit\ benefits\ program|our\ funk\ credit\ benefit\ plan|our\ funk\ credit\ benefits\ plan|our\ funk\ credit\ benefit\ package|our\ funk\ credit\ benefits\ package|your\ funk\ credit\ benefit\ program|your\ funk\ credit\ benefit\ plan|funk\ credit\ benefit\ for\ remote\ staff|funk\ credit\ benefits\ for\ remote\ staff|funk\ credit\ benefit\ for\ remote\ employees|funk\ credit\ benefits\ for\ remote\ employees|funk\ credit\ benefit\ for\ remote\ team|funk\ credit\ benefit\ for\ remote\ workers|funk\ credit\ benefit\ for\ remote\ team\ members|remote\ funk\ credit\ benefit|remote\ funk\ credit\ benefits|remote\ funk\ credit\ benefit\ program|funk\ credit\ benefit\ for\ hybrid\ staff|funk\ credit\ benefit\ for\ hybrid\ employees|hybrid\ funk\ credit\ benefit|funk\ credit\ benefit\ for\ on\-site\ staff|staff\ funk\ credit\ benefit|staff\ funk\ credit\ benefits|funk\ credit\ benefit\ schemes|funk\ credit\ benefits\ schemes|funk\ credit\ benefit\ of\ \$50|funk\ credit\ benefits\ of\ \$50|funk\ credit\ benefit\ of\ \$25|funk\ credit\ benefit\ of\ \$200|monthly\ free\ funk\ credit\ benefits|free\ monthly\ funk\ credit\ benefit\ program|with\ funk\ credit\ benefits|with\ the\ funk\ credit\ benefit|with\ the\ funk\ credit\ benefits|our\ funk\ credit\ benefit\ for\ staff|our\ funk\ credit\ benefits\ for\ staff|our\ funk\ credit\ benefit\ for\ employees|our\ funk\ credit\ benefit\ for\ team|your\ funk\ credit\ benefit\ for\ staff|funk\ credit\ benefits\ provided|funk\ credit\ benefit\ provided\ for\ staff|weekly\ funk\ credit\ benefit\ program|weekly\ funk\ credit\ benefits\ program|weekly\ funk\ credit\ benefit\ plan|daily\ funk\ credit\ benefit\ program|funk\ credit\ benefit\ for\ part\-timers|funk\ credit\ benefits\ for\ part\-timers|funk\ credit\ benefit\ for\ part\-time\ staff|funk\ credit\ benefit\ for\ full\-time\ staff|complimentary\ funk\ credit\ benefit|complimentary\ funk\ credit\ benefits|funk\ credit\ benefit\ for\ vendors|funk\ credit\ benefits\ for\ vendors|funk\ credit\ benefit\ onsite|funk\ credit\ benefits\ onsite|funk\ credit\ benefit\ on\-site|funk\ credit\ benefit\ for\ seasonal\ staff|funk\ credit\ benefits\ for\ seasonal\ staff|funk\ credit\ benefit\ for\ temporary\ staff|funk\ credit\ benefits\ for\ temporary\ staff|funk\ credit\ benefit\ for\ contract\ staff|funk\ credit\ benefits\ for\ contract\ staff|funk\ credit\ benefits\ for\ on\-site\ staff|funk\ credit\ benefits\ for\ on\-site\ employees|funk\ credit\ benefits\ for\ hybrid\ staff|funk\ credit\ benefits\ for\ hybrid\ employees|funk\ credit\ benefit\ for\ hybrid\ team|funk\ credit\ benefits\ for\ hybrid\ team|funk\ credit\ benefits\ for\ remote\ workers|funk\ credit\ benefit\ for\ on\-site\ team|funk\ credit\ benefits\ for\ on\-site\ team|funk\ credit\ benefit\ for\ on\-site\ workers|funk\ credit\ benefits\ for\ on\-site\ workers|funk\ credit\ benefit\ included\ for\ everyone|funk\ credit\ benefits\ included\ for\ everyone|funk\ credit\ benefit\ \(free\)|funk\ credit\ benefits\ \(free\)|funk\ credit\ benefit\ for\ seasonal\ employees|funk\ credit\ benefit\ for\ temporary\ employees|seasonal\ funk\ credit\ benefit|temporary\ funk\ credit\ benefit|funk\ credit\ benefit\ for\ seasonal\ workers|funk\ credit\ benefits\ for\ seasonal\ workers|funk\ credit\ benefit\ for\ contract\ workers|funk\ credit\ benefits\ for\ contract\ workers|funk\ credit\ benefit\ for\ hybrid\ workers|funk\ credit\ benefits\ for\ hybrid\ workers|funk\ credit\ benefit\ options|funk\ credit\ benefits\ options|funk\ credit\ benefit\ option|funk\ credit\ benefit\ for\ volunteers|funk\ credit\ benefits\ for\ volunteers|funk\ credit\ benefits\?|funk\ credit\ benefits:|funk\ credit\ benefits\.|funk\ credit\ benefits!|funk\ credit\ benefits\)|funk\ credit\ benefit\ included\ for\ all|employees\ funk\ credit\ benefit|employees\ funk\ credit\ benefits|a\ funk\ credit\ benefit\ for\ employees|a\ funk\ credit\ benefit\ for\ staff|the\ funk\ credit\ benefit\ for\ employees|the\ funk\ credit\ benefit\ for\ staff|funk\ credit\ benefit\ for\ the\ whole\ team|funk\ credit\ benefits\ for\ the\ whole\ team|funk\ credit\ benefit\ for\ everybody|funk\ credit\ benefits\ for\ everybody|paid\ funk\ credit\ benefit|paid\ funk\ credit\ benefits|funk\ credit\ benefit\ reimbursement|funk\ credit\ benefits\ reimbursement|funk\ credit\ benefit\ for\ new\ staff|funk\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ funk\ credit\ benefit|includes\ generous\ funk\ credit\ benefit|funk\ credit\ benefit\ for\ new\ employees|funk\ credit\ benefits\ for\ new\ employees|funk\ credit\ benefit\ for\ all|funk\ credit\ benefits\ for\ all|funk\ credit\ benefit\ for\ the\ staff|funk\ credit\ benefits\ for\ the\ staff|funk\ credit\ benefit\ for\ the\ employees|funk\ credit\ benefits\ for\ the\ employees|funk\ credit\ benefit\ for\ people|funk\ credit\ benefits\ for\ people|funk\ credit\ benefit\ for\ the\ office|funk\ credit\ benefits\ for\ the\ office|offers\ funk\ credit\ benefit|offers\ funk\ credit\ benefits|funk\ credit\ benefit\ at\ no\ cost|funk\ credit\ benefits\ at\ no\ cost|funk\ credit\ benefit\ annually|funk\ credit\ benefits\ annually|funk\ credit\ benefit\ yearly|funk\ credit\ benefits\ yearly|funk\ credit\ benefit\ for\ staff\ members|funk\ credit\ benefits\ for\ staff\ members|funk\ credit\ benefit\ of\ \$75|funk\ credit\ benefit\ of\ \$150|funk\ credit\ benefit\ of\ \$1000|yearly\ funk\ credit\ benefit|yearly\ funk\ credit\ benefits|we\ offer\ a\ funk\ credit\ benefit|we\ offer\ funk\ credit\ benefit|funk\ credit\ benefit\ applies|funk\ credit\ benefits\ apply|funk\ credit\ benefit\ eligibility|funk\ credit\ benefits\ eligibility|funk\ credit\ benefit\ for\ freelancers|funk\ credit\ benefits\ for\ freelancers|funk\ credit\ benefit\ for\ gig\ workers|funk\ credit\ benefit\ for\ shift\ workers|funk\ credit\ benefit\ for\ night\ staff|funk\ credit\ benefit\ for\ weekend\ staff|funk\ credit\ benefit\ for\ hourly\ staff|funk\ credit\ benefit\ for\ managers|funk\ credit\ benefit\ for\ directors|funk\ credit\ benefit\ for\ drivers|funk\ credit\ benefit\ for\ nurses|funk\ credit\ benefit\ for\ trainees|funk\ credit\ benefit\ for\ part\-time\ workers|funk\ credit\ benefits\ for\ part\-time\ workers|funk\ credit\ benefit\ for\ full\-time\ workers|funk\ credit\ benefits\ for\ full\-time\ workers|funk\ credit\ benefit\ for\ our\ contractors|funk\ credit\ benefits\ for\ our\ contractors|funk\ credit\ benefit\ of\ \$250|funk\ credit\ benefit\ of\ \$300|funk\ credit\ benefit\ worth\ \$100|funk\ credit\ benefit\ worth\ \$500|funk\ credit\ benefit\ up\ to\ \$100|funk\ credit\ benefits\ up\ to\ \$100|funk\ credit\ benefit\ \(monthly\)|funk\ credit\ benefits\ \(monthly\)|funk\ credit\ benefit\ \(remote\)|funk\ credit\ benefit\ \(for\ employees\)|funk\ credit\ benefit\ subsidy|funk\ credit\ benefit\ discount|funk\ credit\ benefit\ voucher|subsidized\ funk\ credit\ benefit|subsidized\ funk\ credit\ benefits|company\ funk\ credit\ benefit|company\ funk\ credit\ benefits|funk\ credit\ benefit\ –\ program|funk\ credit\ benefit\ –\ included|funk\ credit\ benefit!!|funk\ credit\ benefits!!|funk\ credit\ benefit!\?|funk\ credit\ benefit\ for\ students|funk\ credit\ benefits\ for\ students|funk\ credit\ benefit\ for\ learners|funk\ credit\ benefits\ for\ learners|funk\ credit\ benefit\ for\ pupils|funk\ credit\ benefit\ for\ teachers|funk\ credit\ benefit\ for\ parents|funk\ credit\ benefit\ for\ graduates|funk\ credit\ benefit\ for\ alumni|funk\ credit\ benefit\ for\ a\ student|student\ funk\ credit\ benefit|student\ funk\ credit\ benefits|funk\ credit\ benefit\ credit|funk\ credit\ benefits\ credit|funk\ credit\ benefit\ credits|funk\ credit\ benefit\ worth\ \$250|funk\ credit\ benefits\ worth\ \$250|funk\ credit\ benefit\ worth\ \$50|funk\ credit\ benefit\ worth\ \$200|funk\ credit\ benefit\ worth\ \$75|funk\ credit\ benefit\ worth\ \$150|funk\ credit\ benefit\ of\ \$500|funk\ credit\ benefits\ of\ \$500|funk\ credit\ benefit\ up\ to\ \$250|funk\ credit\ benefits\ up\ to\ \$250|funk\ credit\ benefit\ allowance|funk\ credit\ benefits\ allowance|funk\ credit\ benefit\ cashback|funk\ credit\ benefit\ rebate|funk\ credit\ benefit\ refund|funk\ credit\ benefit\-programs|funk\ credit\ benefits\-programs|funk\ credit\ benefit\-plans|funk\ credit\ benefit\-packages|funk\ credit\ benefit–program|funk\ credit\ benefit–programs|funk\ credit\ benefit–plan|funk\ credit\ benefit–plans|funk\ credit\ benefit–package|funk\ credit\ benefit–packages|funk\ credit\ benefits–program|funk\ credit\ benefits–programs|funk\ credit\ benefit—program|funk\ credit\ benefit—programs|funk\ credit\ benefit—plan|funk\ credit\ benefit—package|funk\ credit\ benefit\ \(staff\)|funk\ credit\ benefits\ \(staff\)|funk\ credit\ benefit\ \(employees\)|funk\ credit\ benefit\ \(team\)|funk\ credit\ benefit\ \(all\ staff\)|funk\ credit\ benefit\ \(everyone\)|funk\ credit\ benefit\ \(for\ staff\)|no\ funk\ credit\ benefit|no\ funk\ credit\ benefits|funk\ credit\ benefit\ policy|funk\ credit\ benefits\ policy|funk\ credit\ benefit\ policies|funk\ credit\ benefits–plan|funk\ credit\ benefits–plans|funk\ credit\ benefits–package|funk\ credit\ benefits–packages|funk\ credit\ benefits—program|funk\ credit\ benefits—programs|funk\ credit\ benefits—plan|funk\ credit\ benefits—plans|funk\ credit\ benefits—package|funk\ credit\ benefits—packages|funk\ credit\ benefit—plans|funk\ credit\ benefit—packages|funk\ credit\ benefit\-perk|funk\ credit\ benefit\-perks|funk\ credit\ benefits\-perk|funk\ credit\ benefit\-scheme|funk\ credit\ benefit\-schemes|funk\ credit\ benefit\-option|funk\ credit\ benefit\-options|funk\ credit\ benefit\-policy|funk\ credit\ benefit\-policies|funk\ credit\ benefit\-entitlement|funk\ credit\ benefit\-reimbursement|funk\ credit\ benefit\-stipend|funk\ credit\ benefit\-allowance|a\ funk\ credit\ benefit\ plan|a\ funk\ credit\ benefit\ plans|a\ funk\ credit\ benefit\ package|a\ funk\ credit\ benefit\ packages|a\ funk\ credit\ benefits\ plan|a\ funk\ credit\ benefits\ package|a\ funk\ credit\ benefit\ perk|a\ funk\ credit\ benefit\ scheme|a\ funk\ credit\ benefit\ policy|the\ funk\ credit\ benefit\ plan|the\ funk\ credit\ benefit\ package|the\ funk\ credit\ benefits\ plan|the\ funk\ credit\ benefits\ package|the\ funk\ credit\ benefit\ perk|the\ funk\ credit\ benefit\ scheme|funk\ credit\ benefit\ today|funk\ credit\ benefits\ today|funk\ credit\ benefit\ now|funk\ credit\ benefits\ now|funk\ credit\ benefit\ plan\ today|funk\ credit\ benefit\ program\ today|funk\ credit\ benefit\ of\ \$400|funk\ credit\ benefits\ of\ \$400|funk\ credit\ benefit\ worth\ \$400|funk\ credit\ benefits\ worth\ \$400|funk\ credit\ benefit\ up\ to\ \$400|funk\ credit\ benefits\ up\ to\ \$400|funk\ credit\ benefit\ of\ \$600|funk\ credit\ benefits\ of\ \$600|funk\ credit\ benefit\ worth\ \$600|funk\ credit\ benefits\ worth\ \$600|funk\ credit\ benefit\ up\ to\ \$600|funk\ credit\ benefits\ up\ to\ \$600|funk\ credit\ benefit\ of\ \$800|funk\ credit\ benefits\ of\ \$800|funk\ credit\ benefit\ worth\ \$800|funk\ credit\ benefits\ worth\ \$800|funk\ credit\ benefit\ up\ to\ \$800|funk\ credit\ benefits\ up\ to\ \$800|funk\ credit\ benefit\ for\ dads|funk\ credit\ benefits\ for\ dads|funk\ credit\ benefit\ for\ fathers|funk\ credit\ benefits\ for\ fathers|funk\ credit\ benefits\ for\ parents|funk\ credit\ benefit\ for\ crew|funk\ credit\ benefits\ for\ crew|funk\ credit\ benefit\ for\ aides|funk\ credit\ benefits\ for\ aides|funk\ credit\ benefit\ for\ temps|funk\ credit\ benefits\ for\ temps|funk\ credit\ benefit\ for\ helpers|funk\ credit\ benefits\ for\ helpers|funk\ credit\ benefit\ for\ apprentices|funk\ credit\ benefits\ for\ apprentices|funk\ credit\ benefit\ for\ applicants|funk\ credit\ benefits\ for\ applicants|funk\ credit\ benefit\ for\ candidates|funk\ credit\ benefits\ for\ candidates|funk\ credit\ benefit\ for\ executives|funk\ credit\ benefits\ for\ executives|funk\ credit\ benefit\ bonus|funk\ credit\ benefits\ bonus|funk\ credit\ benefit\ grant|funk\ credit\ benefits\ grant|funk\ credit\ benefit\ points|funk\ credit\ benefits\ points|funk\ credit\ benefit\ reward|funk\ credit\ benefits\ reward|funk\ credit\ benefit\ coverage|funk\ credit\ benefits\ coverage|funk\ credit\ benefit\ fund|funk\ credit\ benefits\ fund|funk\ credit\ benefit\ support|funk\ credit\ benefits\ support|additional\ funk\ credit\ benefit|additional\ funk\ credit\ benefits|extra\ funk\ credit\ benefit|extra\ funk\ credit\ benefits|funk\ credit\ benefit\ \$400|funk\ credit\ benefits\ \$400|funk\ credit\ benefit\ \$600|funk\ credit\ benefits\ \$600|funk\ credit\ benefit\ \$800|funk\ credit\ benefits\ \$800|funk\ credit\ benefit\ \$900|funk\ credit\ benefits\ \$900|funk\ credit\ benefit\ of\ \$900|funk\ credit\ benefits\ of\ \$900|funk\ credit\ benefit\ worth\ \$900|funk\ credit\ benefits\ worth\ \$900|funk\ credit\ benefit\ up\ to\ \$900|funk\ credit\ benefits\ up\ to\ \$900|funk\ credit\ benefit\ for\ moms|funk\ credit\ benefits\ for\ moms|funk\ credit\ benefit\ for\ mothers|funk\ credit\ benefits\ for\ mothers|funk\ credit\ benefit\ for\ kids|funk\ credit\ benefits\ for\ kids|funk\ credit\ benefit\ for\ children|funk\ credit\ benefits\ for\ children|funk\ credit\ benefit\ for\ seniors|funk\ credit\ benefits\ for\ seniors|funk\ credit\ benefit\ for\ retirees|funk\ credit\ benefits\ for\ retirees|funk\ credit\ benefit\ for\ veterans|funk\ credit\ benefits\ for\ veterans|funk\ credit\ benefit\ for\ spouses|funk\ credit\ benefits\ for\ spouses|funk\ credit\ benefit\ for\ partners|funk\ credit\ benefits\ for\ partners|funk\ credit\ benefit\ for\ families|funk\ credit\ benefits\ for\ families|funk\ credit\ benefit\ for\ dependents|funk\ credit\ benefits\ for\ dependents|funk\ credit\ benefit\ card|funk\ credit\ benefits\ card|funk\ credit\ benefit\ pass|funk\ credit\ benefits\ pass|funk\ credit\ benefit\ access|funk\ credit\ benefits\ access|funk\ credit\ benefit\ entry|funk\ credit\ benefits\ entry|funk\ credit\ benefit\ \$1000|funk\ credit\ benefits\ \$1000|funk\ credit\ benefit\ worth\ \$1000|funk\ credit\ benefits\ worth\ \$1000|funk\ credit\ benefit\ up\ to\ \$1000|funk\ credit\ benefits\ up\ to\ \$1000|funk\ credit\ benefit\ \$125|funk\ credit\ benefits\ \$125|funk\ credit\ benefit\ \$175|funk\ credit\ benefits\ \$175|funk\ credit\ benefit\ for\ grandparents|funk\ credit\ benefits\ for\ grandparents|funk\ credit\ benefit\ for\ toddlers|funk\ credit\ benefits\ for\ toddlers|funk\ credit\ benefit\ for\ infants|funk\ credit\ benefits\ for\ infants|funk\ credit\ benefit\ for\ babies|funk\ credit\ benefits\ for\ babies|funk\ credit\ benefit\ for\ teens|funk\ credit\ benefits\ for\ teens|funk\ credit\ benefit\ for\ teenagers|funk\ credit\ benefits\ for\ teenagers|funk\ credit\ benefit\ for\ adults|funk\ credit\ benefits\ for\ adults|funk\ credit\ benefit\ for\ women|funk\ credit\ benefits\ for\ women|funk\ credit\ benefit\ for\ men|funk\ credit\ benefits\ for\ men|funk\ credit\ benefit\ for\ girls|funk\ credit\ benefits\ for\ girls|funk\ credit\ benefit\ for\ boys|funk\ credit\ benefits\ for\ boys|funk\ credit\ benefit\ ticket|funk\ credit\ benefits\ ticket|funk\ credit\ benefits\ voucher|funk\ credit\ benefit\ membership|funk\ credit\ benefits\ membership|funk\ credit\ benefit\ subscription|funk\ credit\ benefits\ subscription|funk\ credit\ benefit\ \$1500|funk\ credit\ benefits\ \$1500|funk\ credit\ benefit\ worth\ \$1500|funk\ credit\ benefits\ worth\ \$1500|funk\ credit\ benefit\ up\ to\ \$1500|funk\ credit\ benefits\ up\ to\ \$1500|funk\ credit\ benefit\ \$225|funk\ credit\ benefits\ \$225|funk\ credit\ benefit\ \$275|funk\ credit\ benefits\ \$275|funk\ credit\ benefit\ is\ included|funk\ credit\ benefits\ are\ included|funk\ credit\ benefit\ is\ provided|funk\ credit\ benefits\ are\ provided|funk\ credit\ benefit\ \-\ included|funk\ credit\ benefits\ \-\ included|funk\ credit\ benefit\ \-\ provided|funk\ credit\ benefits\ \-\ provided|a\ monthly\ funk\ credit\ benefit|a\ monthly\ funk\ credit\ benefits|the\ monthly\ funk\ credit\ benefit|funk\ credit\ benefit\ per\ month|funk\ credit\ benefits\ per\ month|funk\ credit\ benefit\ per\ year|funk\ credit\ benefits\ per\ year|funk\ credit\ benefit\ \(worth\ \$100\)|funk\ credit\ benefits\ \(worth\ \$100\)|funk\ credit\ benefit\ \&\ more|funk\ credit\ benefits\ \&\ more|funk\ credit\ benefit\ from\ day\ one|funk\ credit\ benefits\ from\ day\ one|funk\ credit\ benefit\ for\ every\ employee|funk\ credit\ benefits\ for\ every\ employee|funk\ credit\ benefit\ for\ each\ employee|funk\ credit\ benefits\ for\ each\ employee|funk\ credit\ benefit\ for\ every\ worker|funk\ credit\ benefits\ for\ every\ worker|funk\ credit\ benefit\ for\ each\ worker|funk\ credit\ benefits\ for\ each\ worker|funk\ credit\ benefit\ for\ employee|funk\ credit\ benefits\ for\ employee|funk\ credit\ benefit\ for\ worker|funk\ credit\ benefits\ for\ worker|funk\ credit\ benefit\ for\ all\ the\ staff|funk\ credit\ benefits\ for\ all\ the\ staff|funk\ credit\ benefit\ for\ all\ the\ employees|funk\ credit\ benefits\ for\ all\ the\ employees|funk\ credit\ benefit\ perks|funk\ credit\ benefits\ perks|funk\ credit\ benefit\ weekly|funk\ credit\ benefits\ weekly|funk\ credit\ benefit\ \$700|funk\ credit\ benefits\ \$700|funk\ credit\ benefit\ \$500|funk\ credit\ benefits\ \$500|funk\ credit\ benefit\ worth\ \$950|funk\ credit\ benefits\ worth\ \$950|funk\ credit\ benefit\ worth\ \$700|funk\ credit\ benefits\ worth\ \$700|funk\ credit\ benefit\ up\ to\ \$700|funk\ credit\ benefits\ up\ to\ \$700|funk\ credit\ benefit\ for\ sons|funk\ credit\ benefits\ for\ sons|funk\ credit\ benefit\ for\ daughters|funk\ credit\ benefits\ for\ daughters|funk\ credit\ benefit\ for\ siblings|funk\ credit\ benefits\ for\ siblings|funk\ credit\ benefit\ for\ brothers|funk\ credit\ benefits\ for\ brothers|funk\ credit\ benefit\ for\ sisters|funk\ credit\ benefits\ for\ sisters|funk\ credit\ benefit\ for\ husbands|funk\ credit\ benefits\ for\ husbands|funk\ credit\ benefit\ for\ wives|funk\ credit\ benefits\ for\ wives|funk\ credit\ benefit\ for\ grandchildren|funk\ credit\ benefits\ for\ grandchildren|funk\ credit\ benefit\ for\ nieces|funk\ credit\ benefits\ for\ nieces|funk\ credit\ benefit\ for\ nephews|funk\ credit\ benefits\ for\ nephews|funk\ credit\ benefit\ for\ uncles|funk\ credit\ benefits\ for\ uncles|funk\ credit\ benefit\ for\ aunts|funk\ credit\ benefits\ for\ aunts|funk\ credit\ benefit\ for\ cousins|funk\ credit\ benefits\ for\ cousins|funk\ credit\ benefit\ wallet|funk\ credit\ benefits\ wallet|funk\ credit\ benefit\ gift|funk\ credit\ benefits\ gift|funk\ credit\ benefit\ coupon|funk\ credit\ benefits\ coupon|funk\ credit\ benefit\ deal|funk\ credit\ benefits\ deal|funk\ credit\ benefit\ credit\ card|funk\ credit\ benefits\ credit\ card|funk\ credit\ benefit\ gift\ card|funk\ credit\ benefits\ gift\ card|funk\ credit\ benefit\ \$2000|funk\ credit\ benefits\ \$2000|funk\ credit\ benefit\ worth\ \$2000|funk\ credit\ benefits\ worth\ \$2000|funk\ credit\ benefit\ up\ to\ \$2000|funk\ credit\ benefits\ up\ to\ \$2000|funk\ credit\ benefit\ \$325|funk\ credit\ benefits\ \$325|funk\ credit\ benefit\ \$375|funk\ credit\ benefits\ \$375|funk\ credit\ benefit…|funk\ credit\ benefits…|funk\ credit\ benefit\ …|funk\ credit\ benefits\ …|funk\ credit\ benefit\-|funk\ credit\ benefits\-|funk\ credit\ benefit\ \-|funk\ credit\ benefits\ \-|funk\ credit\ benefit–|funk\ credit\ benefits–|funk\ credit\ benefit—|funk\ credit\ benefits—|funk\ credit\ benefit\ wallet\ for\ employees|funk\ credit\ benefits\ wallet\ for\ employees|funk\ credit\ benefit\ wallet\ for\ staff|funk\ credit\ benefits\ wallet\ for\ staff|funk\ credit\ benefit\ for\ in\-laws|funk\ credit\ benefits\ for\ in\-laws|funk\ credit\ benefit\ for\ stepchildren|funk\ credit\ benefits\ for\ stepchildren|funk\ credit\ benefit\ for\ stepkids|funk\ credit\ benefits\ for\ stepkids|funk\ credit\ benefit\ for\ foster\ children|funk\ credit\ benefits\ for\ foster\ children|funk\ credit\ benefit\ for\ adopted\ children|funk\ credit\ benefits\ for\ adopted\ children|funk\ credit\ benefit\ for\ godchildren|funk\ credit\ benefits\ for\ godchildren|funk\ credit\ benefit\ for\ grandsons|funk\ credit\ benefits\ for\ grandsons|funk\ credit\ benefit\ for\ granddaughters|funk\ credit\ benefits\ for\ granddaughters|funk\ credit\ benefit\ for\ great\-grandchildren|funk\ credit\ benefits\ for\ great\-grandchildren|funk\ credit\ benefit\ for\ parents\-in\-law|funk\ credit\ benefits\ for\ parents\-in\-law|funk\ credit\ benefit\ for\ mothers\-in\-law|funk\ credit\ benefits\ for\ mothers\-in\-law|funk\ credit\ benefit\ for\ fathers\-in\-law|funk\ credit\ benefits\ for\ fathers\-in\-law|funk\ credit\ benefit\ for\ sisters\-in\-law|funk\ credit\ benefits\ for\ sisters\-in\-law|funk\ credit\ benefit\ for\ brothers\-in\-law|funk\ credit\ benefits\ for\ brothers\-in\-law|funk\ credit\ benefit\ check|funk\ credit\ benefits\ check|funk\ credit\ benefit\ payout|funk\ credit\ benefits\ payout|funk\ credit\ benefit\ app|funk\ credit\ benefits\ app|funk\ credit\ benefit\ portal|funk\ credit\ benefits\ portal|funk\ credit\ benefit\ account|funk\ credit\ benefits\ account|funk\ credit\ benefit\ balance|funk\ credit\ benefits\ balance|funk\ credit\ benefit\ \$2500|funk\ credit\ benefits\ \$2500|funk\ credit\ benefit\ worth\ \$2500|funk\ credit\ benefits\ worth\ \$2500|funk\ credit\ benefit\ up\ to\ \$2500|funk\ credit\ benefits\ up\ to\ \$2500|funk\ credit\ benefit\ \$100|funk\ credit\ benefits\ \$100|funk\ credit\ benefit\ \$425|funk\ credit\ benefits\ \$425|funk\ credit\ benefit\ \$475|funk\ credit\ benefits\ \$475|funk\ credit\ benefit\ each\ month|funk\ credit\ benefits\ each\ month|funk\ credit\ benefit\ every\ month|funk\ credit\ benefits\ every\ month|funk\ credit\ benefit\ each\ year|funk\ credit\ benefits\ each\ year|funk\ credit\ benefit\ every\ year|funk\ credit\ benefits\ every\ year|funk\ credit\ benefit\ each\ week|funk\ credit\ benefits\ each\ week|funk\ credit\ benefit\ every\ week|funk\ credit\ benefits\ every\ week|funk\ credit\ benefit\ each\ day|funk\ credit\ benefits\ each\ day|funk\ credit\ benefit\ every\ day|funk\ credit\ benefits\ every\ day|funk\ credit\ benefit\ per\ week|funk\ credit\ benefits\ per\ week|funk\ credit\ benefit\ per\ day|funk\ credit\ benefits\ per\ day|funk\ credit\ benefit;|funk\ credit\ benefits;|funk\ credit\ benefit,|funk\ credit\ benefits,|funk\ credit\ benefit\ check\ for\ employees|funk\ credit\ benefits\ check\ for\ employees|funk\ credit\ benefit\ account\ for\ staff|funk\ credit\ benefits\ account\ for\ staff|free\ funk\ credit\ benefits\ for\ all\ staff|free\ funk\ credit\ benefit\ for\ all\ employees|free\ funk\ credit\ benefits\ for\ all\ employees|free\ funk\ credit\ benefits\ for\ team|free\ funk\ credit\ benefit\ for\ volunteers|free\ funk\ credit\ benefits\ for\ volunteers|free\ funk\ credit\ benefit\ for\ workers|free\ funk\ credit\ benefits\ for\ workers|free\ funk\ credit\ benefit\ for\ everyone|free\ funk\ credit\ benefits\ for\ everyone|free\ funk\ credit\ benefit\ for\ team\ members|free\ funk\ credit\ benefits\ for\ team\ members|free\ funk\ credit\ benefit\ for\ colleagues|free\ funk\ credit\ benefits\ for\ colleagues|includes\ funk\ credit\ benefit\ for\ staff|includes\ funk\ credit\ benefits\ for\ staff|includes\ funk\ credit\ benefit\ for\ employees|includes\ funk\ credit\ benefits\ for\ employees|includes\ funk\ credit\ benefit\ for\ all\ staff|includes\ funk\ credit\ benefits\ for\ all\ staff|includes\ funk\ credit\ benefit\ for\ all\ employees|includes\ funk\ credit\ benefits\ for\ all\ employees|includes\ funk\ credit\ benefit\ for\ team|includes\ funk\ credit\ benefits\ for\ team|includes\ funk\ credit\ benefit\ for\ volunteers|includes\ funk\ credit\ benefits\ for\ volunteers|includes\ funk\ credit\ benefit\ for\ workers|includes\ funk\ credit\ benefits\ for\ workers|includes\ funk\ credit\ benefit\ for\ everyone|includes\ funk\ credit\ benefits\ for\ everyone|includes\ funk\ credit\ benefit\ for\ team\ members|includes\ funk\ credit\ benefits\ for\ team\ members|includes\ funk\ credit\ benefit\ for\ colleagues|includes\ funk\ credit\ benefits\ for\ colleagues|with\ funk\ credit\ benefit\ for\ staff|with\ funk\ credit\ benefits\ for\ staff|with\ funk\ credit\ benefit\ for\ employees|with\ funk\ credit\ benefits\ for\ employees|with\ funk\ credit\ benefit\ for\ all\ staff|with\ funk\ credit\ benefits\ for\ all\ staff|with\ funk\ credit\ benefit\ for\ all\ employees|with\ funk\ credit\ benefits\ for\ all\ employees|with\ funk\ credit\ benefit\ for\ team|with\ funk\ credit\ benefits\ for\ team|with\ funk\ credit\ benefit\ for\ volunteers|with\ funk\ credit\ benefits\ for\ volunteers|with\ funk\ credit\ benefit\ for\ workers|with\ funk\ credit\ benefits\ for\ workers|with\ funk\ credit\ benefit\ for\ everyone|with\ funk\ credit\ benefits\ for\ everyone|with\ funk\ credit\ benefit\ for\ team\ members|with\ funk\ credit\ benefits\ for\ team\ members|with\ funk\ credit\ benefit\ for\ colleagues|with\ funk\ credit\ benefits\ for\ colleagues|our\ funk\ credit\ benefits\ for\ employees|our\ funk\ credit\ benefit\ for\ all\ staff|our\ funk\ credit\ benefits\ for\ all\ staff|our\ funk\ credit\ benefit\ for\ all\ employees|our\ funk\ credit\ benefits\ for\ all\ employees|our\ funk\ credit\ benefits\ for\ team|our\ funk\ credit\ benefit\ for\ volunteers|our\ funk\ credit\ benefits\ for\ volunteers|our\ funk\ credit\ benefit\ for\ workers|our\ funk\ credit\ benefits\ for\ workers|our\ funk\ credit\ benefit\ for\ everyone|our\ funk\ credit\ benefits\ for\ everyone|our\ funk\ credit\ benefit\ for\ team\ members|our\ funk\ credit\ benefits\ for\ team\ members|our\ funk\ credit\ benefit\ for\ colleagues|our\ funk\ credit\ benefits\ for\ colleagues|your\ funk\ credit\ benefits\ for\ staff|your\ funk\ credit\ benefit\ for\ employees|your\ funk\ credit\ benefits\ for\ employees|your\ funk\ credit\ benefit\ for\ all\ staff|your\ funk\ credit\ benefits\ for\ all\ staff|your\ funk\ credit\ benefit\ for\ all\ employees|your\ funk\ credit\ benefits\ for\ all\ employees|your\ funk\ credit\ benefit\ for\ team|your\ funk\ credit\ benefits\ for\ team|your\ funk\ credit\ benefit\ for\ volunteers|your\ funk\ credit\ benefits\ for\ volunteers|your\ funk\ credit\ benefit\ for\ workers|your\ funk\ credit\ benefits\ for\ workers|your\ funk\ credit\ benefit\ for\ everyone|your\ funk\ credit\ benefits\ for\ everyone|your\ funk\ credit\ benefit\ for\ team\ members|your\ funk\ credit\ benefits\ for\ team\ members|your\ funk\ credit\ benefit\ for\ colleagues|your\ funk\ credit\ benefits\ for\ colleagues|funk\ credit\ benefit\ for\ widows|funk\ credit\ benefits\ for\ widows|funk\ credit\ benefit\ for\ widowers|funk\ credit\ benefits\ for\ widowers|funk\ credit\ benefit\ for\ orphans|funk\ credit\ benefits\ for\ orphans|funk\ credit\ benefit\ for\ foster\ parents|funk\ credit\ benefits\ for\ foster\ parents|funk\ credit\ benefit\ for\ single\ parents|funk\ credit\ benefits\ for\ single\ parents|funk\ credit\ benefit\ for\ new\ parents|funk\ credit\ benefits\ for\ new\ parents|funk\ credit\ benefit\ for\ expecting\ mothers|funk\ credit\ benefits\ for\ expecting\ mothers|funk\ credit\ benefit\ for\ pregnant\ women|funk\ credit\ benefits\ for\ pregnant\ women|funk\ credit\ benefit\ helpline|funk\ credit\ benefits\ helpline|funk\ credit\ benefit\ hotline|funk\ credit\ benefits\ hotline|funk\ credit\ benefit\ center|funk\ credit\ benefits\ center|funk\ credit\ benefit\ centre|funk\ credit\ benefits\ centre|funk\ credit\ benefit\ office|funk\ credit\ benefits\ office|funk\ credit\ benefit\ desk|funk\ credit\ benefits\ desk|funk\ credit\ benefit\ line|funk\ credit\ benefits\ line|funk\ credit\ benefit\ \$3000|funk\ credit\ benefits\ \$3000|funk\ credit\ benefit\ worth\ \$3000|funk\ credit\ benefits\ worth\ \$3000|funk\ credit\ benefit\ up\ to\ \$3000|funk\ credit\ benefits\ up\ to\ \$3000|funk\ credit\ benefit\ \$525|funk\ credit\ benefits\ \$525|funk\ credit\ benefit\ \$575|funk\ credit\ benefits\ \$575|funk\ credit\ benefit\ twice\ a\ month|funk\ credit\ benefits\ twice\ a\ month|funk\ credit\ benefit\ twice\ a\ year|funk\ credit\ benefits\ twice\ a\ year|funk\ credit\ benefit\ once\ a\ month|funk\ credit\ benefits\ once\ a\ month|funk\ credit\ benefit\ once\ a\ year|funk\ credit\ benefits\ once\ a\ year|funk\ credit\ benefit\.\.|funk\ credit\ benefits\.\.|free\ funk\-credit\ benefit|free\ funk\-credit\ benefits|includes\ funk\-credit\ benefit|includes\ funk\-credit\ benefits|with\ funk\-credit\ benefit|with\ funk\-credit\ benefits|our\ funk\-credit\ benefit|our\ funk\-credit\ benefits|your\ funk\-credit\ benefit|your\ funk\-credit\ benefits|a\ funk\-credit\ benefits|the\ funk\-credit\ benefit|monthly\ funk\-credit\ benefit|monthly\ funk\-credit\ benefits|annual\ funk\-credit\ benefit|annual\ funk\-credit\ benefits|generous\ funk\-credit\ benefit|generous\ funk\-credit\ benefits|paid\ funk\-credit\ benefit|paid\ funk\-credit\ benefits|funk\-credit\ benefits\ for\ employees|funk\-credit\ benefits\ for\ all\ staff|funk\-credit\ benefits\ for\ all\ employees|funk\-credit\ benefits\ for\ team|funk\-credit\ benefit\ for\ volunteers|funk\-credit\ benefits\ for\ volunteers|funk\-credit\ benefit\ for\ workers|funk\-credit\ benefits\ for\ workers|funk\-credit\ benefit\ for\ everyone|funk\-credit\ benefits\ for\ everyone|funk\-credit\ benefit\ for\ team\ members|funk\-credit\ benefits\ for\ team\ members|funk\-credit\ benefit\ for\ colleagues|funk\-credit\ benefits\ for\ colleagues|funk\-credit\ benefit\ for\ contractors|funk\-credit\ benefits\ for\ contractors|funk\-credit\ benefit\ for\ interns|funk\-credit\ benefits\ for\ interns|funk\-credit\ benefit\ package|funk\-credit\ benefits\ package|funk\-credit\ benefit\ scheme|funk\-credit\ benefits\ scheme|funk\-credit\ benefit\ policy|funk\-credit\ benefits\ policy|funk\-credit\ benefit\ perk|funk\-credit\ benefits\ perk|funk\-credit\ benefit\ options|funk\-credit\ benefits\ options|funk\ credit\ benefit\ \$3500|funk\ credit\ benefits\ \$3500|funk\ credit\ benefit\ worth\ \$3500|funk\ credit\ benefits\ worth\ \$3500|funk\ credit\ benefit\ up\ to\ \$3500|funk\ credit\ benefits\ up\ to\ \$3500|funk\ credit\ benefit\ \$625|funk\ credit\ benefits\ \$625|funk\ credit\ benefit\ \$675|funk\ credit\ benefits\ \$675|funk\ credit\ benefit\ for\ stepparents|funk\ credit\ benefits\ for\ stepparents|funk\ credit\ benefit\ for\ stepmothers|funk\ credit\ benefits\ for\ stepmothers|funk\ credit\ benefit\ for\ stepfathers|funk\ credit\ benefits\ for\ stepfathers|funk\ credit\ benefit\ for\ godparents|funk\ credit\ benefits\ for\ godparents|funk\ credit\ benefit\ for\ godmothers|funk\ credit\ benefits\ for\ godmothers|funk\ credit\ benefit\ for\ godfathers|funk\ credit\ benefits\ for\ godfathers|funk\ credit\ benefit\ for\ boyfriends|funk\ credit\ benefits\ for\ boyfriends|funk\ credit\ benefit\ for\ girlfriends|funk\ credit\ benefits\ for\ girlfriends|funk\ credit\ benefit\ marketplace|funk\ credit\ benefits\ marketplace|funk\ credit\ benefit\ store|funk\ credit\ benefits\ store|funk\ credit\ benefit\ shop|funk\ credit\ benefits\ shop|funk\ credit\ benefit\ catalog|funk\ credit\ benefits\ catalog|funk\ credit\ benefit\ catalogue|funk\ credit\ benefits\ catalogue|funk\ credit\ benefit\ directory|funk\ credit\ benefits\ directory|funk\ credit\ benefit\ guide|funk\ credit\ benefits\ guide|funk\ credit\ benefit\ handbook|funk\ credit\ benefits\ handbook|funk\ credit\ benefit\ every\ other\ month|funk\ credit\ benefits\ every\ other\ month|funk\ credit\ benefit\ every\ other\ year|funk\ credit\ benefits\ every\ other\ year|funk\ credit\ benefit\ every\ other\ week|funk\ credit\ benefits\ every\ other\ week|funk\ credit\ benefit\ twice\ weekly|funk\ credit\ benefits\ twice\ weekly|funk\ credit\ benefit\ twice\ monthly|funk\ credit\ benefits\ twice\ monthly|funk\ credit\ benefit\ twice\ yearly|funk\ credit\ benefits\ twice\ yearly|funk\ credit\ benefit\ once\ weekly|funk\ credit\ benefits\ once\ weekly|funk\ credit\ benefits\.\.\.|"funk\ credit\ benefit"|"funk\ credit\ benefits"|'funk\ credit\ benefit'|'funk\ credit\ benefits'|“funk\ credit\ benefit”|“funk\ credit\ benefits”|‘funk\ credit\ benefit’|‘funk\ credit\ benefits’|\[funk\ credit\ benefit\]|\[funk\ credit\ benefits\]|\{funk\ credit\ benefit\}|\{funk\ credit\ benefits\}|«funk\ credit\ benefit»|«funk\ credit\ benefits»|\(funk\ credit\ benefit|\(funk\ credit\ benefits|\[funk\ credit\ benefit|\[funk\ credit\ benefits|funk​\ credit\ benefit|funk​\ credit\ benefits|funk\ credit\ bene​fit|funk\ credit\ bene​fits|funk‌\ credit\ benefit|funk‌\ credit\ benefits|funk\ credit\ bene‌fit|funk\ credit\ bene‌fits|funk‍\ credit\ benefit|funk‍\ credit\ benefits|funk\ credit\ bene‍fit|funk\ credit\ bene‍fits|funk­\ credit\ benefit|funk­\ credit\ benefits|funk\ credit\ bene­fit|funk\ credit\ bene­fits|funk⁠\ credit\ benefit|funk⁠\ credit\ benefits|funk\ credit\ bene⁠fit|funk\ credit\ bene⁠fits|funk﻿\ credit\ benefit|funk﻿\ credit\ benefits|funk\ credit\ bene﻿fit|funk\ credit\ bene﻿fits|funk\ credit\ benefit\ \&\ perks|funk\ credit\ benefits\ \&\ perks|funk\ credit\ benefit\ \+\ perks|funk\ credit\ benefits\ \+\ perks|funk\ credit\ benefit\ \&\ benefits|funk\ credit\ benefits\ \&\ benefits|funk\ credit\ benefit\ \+\ benefits|funk\ credit\ benefits\ \+\ benefits|funk\ credit\ benefit\ \&\ extras|funk\ credit\ benefits\ \&\ extras|funk\ credit\ benefit\ \+\ extras|funk\ credit\ benefits\ \+\ extras|plus\ funk\ credit\ benefit|plus\ funk\ credit\ benefits|plus\ funk\ credit\ benefit\ program|plus\ funk\ credit\ benefits\ program|also\ funk\ credit\ benefit|also\ funk\ credit\ benefits|also\ funk\ credit\ benefit\ program|also\ funk\ credit\ benefits\ program|our\ funk\ credit\ benefit\ scheme|our\ funk\ credit\ benefits\ scheme|our\ funk\ credit\ benefit\ perk|our\ funk\ credit\ benefits\ perk|your\ funk\ credit\ benefits\ program|your\ funk\ credit\ benefits\ plan|your\ funk\ credit\ benefit\ package|your\ funk\ credit\ benefits\ package|your\ funk\ credit\ benefit\ scheme|your\ funk\ credit\ benefits\ scheme|your\ funk\ credit\ benefit\ perk|your\ funk\ credit\ benefits\ perk|the\ funk\ credit\ benefits\ program|the\ funk\ credit\ benefits\ scheme|the\ funk\ credit\ benefits\ perk|a\ funk\ credit\ benefits\ scheme|a\ funk\ credit\ benefits\ perk|free\ funk\ credit\ benefit\ package|free\ funk\ credit\ benefits\ package|free\ funk\ credit\ benefit\ scheme|free\ funk\ credit\ benefits\ scheme|free\ funk\ credit\ benefit\ perk|free\ funk\ credit\ benefits\ perk|staff\ funk\ credit\ benefits\ program|staff\ funk\ credit\ benefit\ plan|staff\ funk\ credit\ benefits\ plan|staff\ funk\ credit\ benefit\ package|staff\ funk\ credit\ benefits\ package|staff\ funk\ credit\ benefit\ scheme|staff\ funk\ credit\ benefits\ scheme|staff\ funk\ credit\ benefit\ perk|staff\ funk\ credit\ benefits\ perk|employee\ funk\ credit\ benefits\ plan|employee\ funk\ credit\ benefit\ package|employee\ funk\ credit\ benefits\ package|employee\ funk\ credit\ benefit\ scheme|employee\ funk\ credit\ benefits\ scheme|employee\ funk\ credit\ benefit\ perk|employee\ funk\ credit\ benefits\ perk|monthly\ funk\ credit\ benefit\ scheme|monthly\ funk\ credit\ benefits\ scheme|monthly\ funk\ credit\ benefit\ perk|monthly\ funk\ credit\ benefits\ perk|annual\ funk\ credit\ benefits\ program|annual\ funk\ credit\ benefits\ plan|annual\ funk\ credit\ benefits\ package|annual\ funk\ credit\ benefit\ scheme|annual\ funk\ credit\ benefits\ scheme|annual\ funk\ credit\ benefit\ perk|annual\ funk\ credit\ benefits\ perk|generous\ funk\ credit\ benefits\ plan|generous\ funk\ credit\ benefits\ package|generous\ funk\ credit\ benefit\ scheme|generous\ funk\ credit\ benefits\ scheme|generous\ funk\ credit\ benefit\ perk|generous\ funk\ credit\ benefits\ perk|paid\ funk\ credit\ benefit\ program|paid\ funk\ credit\ benefits\ program|paid\ funk\ credit\ benefit\ plan|paid\ funk\ credit\ benefits\ plan|paid\ funk\ credit\ benefit\ package|paid\ funk\ credit\ benefits\ package|paid\ funk\ credit\ benefit\ scheme|paid\ funk\ credit\ benefits\ scheme|paid\ funk\ credit\ benefit\ perk|paid\ funk\ credit\ benefits\ perk|includes\ funk\ credit\ benefits\ program|includes\ funk\ credit\ benefit\ plan|includes\ funk\ credit\ benefits\ plan|includes\ funk\ credit\ benefit\ package|includes\ funk\ credit\ benefits\ package|includes\ funk\ credit\ benefit\ scheme|includes\ funk\ credit\ benefits\ scheme|includes\ funk\ credit\ benefit\ perk|includes\ funk\ credit\ benefits\ perk|with\ funk\ credit\ benefit\ program|with\ funk\ credit\ benefits\ program|with\ funk\ credit\ benefit\ plan|with\ funk\ credit\ benefits\ plan|with\ funk\ credit\ benefit\ package|with\ funk\ credit\ benefits\ package|with\ funk\ credit\ benefit\ scheme|with\ funk\ credit\ benefits\ scheme|with\ funk\ credit\ benefit\ perk|with\ funk\ credit\ benefits\ perk|funk\ credit\ benefit\ for\ fiances|funk\ credit\ benefits\ for\ fiances|funk\ credit\ benefit\ for\ fiancees|funk\ credit\ benefits\ for\ fiancees|funk\ credit\ benefit\ for\ roommates|funk\ credit\ benefits\ for\ roommates|funk\ credit\ benefit\ for\ housemates|funk\ credit\ benefits\ for\ housemates|funk\ credit\ benefit\ for\ neighbors|funk\ credit\ benefits\ for\ neighbors|funk\ credit\ benefit\ for\ neighbours|funk\ credit\ benefits\ for\ neighbours|funk\ credit\ benefit\ for\ guests|funk\ credit\ benefits\ for\ guests|funk\ credit\ benefit\ for\ visitors|funk\ credit\ benefits\ for\ visitors|funk\ credit\ benefit\ lounge|funk\ credit\ benefits\ lounge|funk\ credit\ benefit\ room|funk\ credit\ benefits\ room|funk\ credit\ benefit\ space|funk\ credit\ benefits\ space|funk\ credit\ benefit\ area|funk\ credit\ benefits\ area|funk\ credit\ benefit\ zone|funk\ credit\ benefits\ zone|funk\ credit\ benefit\ corner|funk\ credit\ benefits\ corner|funk\ credit\ benefit\ hub|funk\ credit\ benefits\ hub|funk\ credit\ benefit\ club|funk\ credit\ benefits\ club|funk\ credit\ benefit\ \$4000|funk\ credit\ benefits\ \$4000|funk\ credit\ benefit\ worth\ \$4000|funk\ credit\ benefits\ worth\ \$4000|funk\ credit\ benefit\ up\ to\ \$4000|funk\ credit\ benefits\ up\ to\ \$4000|funk\ credit\ benefit\ \$725|funk\ credit\ benefits\ \$725|funk\ credit\ benefit\ \$775|funk\ credit\ benefits\ \$775|funk\ credit\ benefit\ every\ fortnight|funk\ credit\ benefits\ every\ fortnight|funk\ credit\ benefit\ fortnightly|funk\ credit\ benefits\ fortnightly|funk\ credit\ benefit\ biweekly|funk\ credit\ benefits\ biweekly|funk\ credit\ benefit\ every\ two\ weeks|funk\ credit\ benefits\ every\ two\ weeks|funk\ credit\ benefit\ every\ two\ months|funk\ credit\ benefits\ every\ two\ months|funk\ credit\ benefit\~|funk\ credit\ benefits\~|funk\ credit\ benefit\*|funk\ credit\ benefits\*|funk\ credit\ benefit\ for\ landlords|funk\ credit\ benefits\ for\ landlords|funk\ credit\ benefit\ for\ landladies|funk\ credit\ benefits\ for\ landladies|funk\ credit\ benefit\ for\ tenants|funk\ credit\ benefits\ for\ tenants|funk\ credit\ benefit\ for\ renters|funk\ credit\ benefits\ for\ renters|funk\ credit\ benefit\ for\ homeowners|funk\ credit\ benefits\ for\ homeowners|funk\ credit\ benefit\ for\ residents|funk\ credit\ benefits\ for\ residents|funk\ credit\ benefit\ for\ occupants|funk\ credit\ benefits\ for\ occupants|funk\ credit\ benefit\ for\ dwellers|funk\ credit\ benefits\ for\ dwellers|funk\ credit\ benefit\ for\ lodgers|funk\ credit\ benefits\ for\ lodgers|funk\ credit\ benefit\ for\ boarders|funk\ credit\ benefits\ for\ boarders|funk\ credit\ benefit\ arena|funk\ credit\ benefits\ arena|funk\ credit\ benefit\ stadium|funk\ credit\ benefits\ stadium|funk\ credit\ benefit\ venue|funk\ credit\ benefits\ venue|funk\ credit\ benefit\ campus|funk\ credit\ benefits\ campus|funk\ credit\ benefit\ facility|funk\ credit\ benefits\ facility|funk\ credit\ benefit\ complex|funk\ credit\ benefits\ complex|funk\ credit\ benefit\ pavilion|funk\ credit\ benefits\ pavilion|funk\ credit\ benefit\ terrace|funk\ credit\ benefits\ terrace|funk\ credit\ benefit\ balcony|funk\ credit\ benefits\ balcony|funk\ credit\ benefit\ deck|funk\ credit\ benefits\ deck|funk\ credit\ benefit\ patio|funk\ credit\ benefits\ patio|funk\ credit\ benefit\ \$4500|funk\ credit\ benefits\ \$4500|funk\ credit\ benefit\ worth\ \$4500|funk\ credit\ benefits\ worth\ \$4500|funk\ credit\ benefit\ up\ to\ \$4500|funk\ credit\ benefits\ up\ to\ \$4500|funk\ credit\ benefit\ \$825|funk\ credit\ benefits\ \$825|funk\ credit\ benefit\ \$875|funk\ credit\ benefits\ \$875|funk\ credit\ benefit\ each\ quarter|funk\ credit\ benefits\ each\ quarter|funk\ credit\ benefit\ per\ quarter|funk\ credit\ benefits\ per\ quarter|funk\ credit\ benefit\ every\ semester|funk\ credit\ benefits\ every\ semester|funk\ credit\ benefit\ each\ semester|funk\ credit\ benefits\ each\ semester|funk\ credit\ benefit\ per\ semester|funk\ credit\ benefits\ per\ semester|funk\ credit\ benefit\ every\ trimester|funk\ credit\ benefits\ every\ trimester|funk\ credit\ benefit\^|funk\ credit\ benefits\^|funk\ credit\ benefit\#|funk\ credit\ benefits\#|funk\ credit\ benefit@|funk\ credit\ benefits@|•funk\ credit\ benefit|•funk\ credit\ benefits|\*\ funk\ credit\ benefit|\*\ funk\ credit\ benefits|>\ funk\ credit\ benefit|>\ funk\ credit\ benefits|—\ funk\ credit\ benefit|—\ funk\ credit\ benefits|–\ funk\ credit\ benefit|–\ funk\ credit\ benefits|enjoy\ funk\ credit\ benefit|enjoy\ funk\ credit\ benefits|enjoy\ funk\ credit\ benefit\ program|enjoy\ funk\ credit\ benefits\ program|get\ funk\ credit\ benefit|get\ funk\ credit\ benefits|get\ funk\ credit\ benefit\ program|get\ funk\ credit\ benefits\ program|receive\ funk\ credit\ benefit|receive\ funk\ credit\ benefits|receive\ funk\ credit\ benefit\ program|receive\ funk\ credit\ benefits\ program|offering\ funk\ credit\ benefit|offering\ funk\ credit\ benefits|offering\ funk\ credit\ benefit\ program|offering\ funk\ credit\ benefits\ program|providing\ funk\ credit\ benefit|providing\ funk\ credit\ benefits|providing\ funk\ credit\ benefit\ program|providing\ funk\ credit\ benefits\ program|featuring\ funk\ credit\ benefit|featuring\ funk\ credit\ benefits|featuring\ funk\ credit\ benefit\ program|featuring\ funk\ credit\ benefits\ program|funk\ credit\ benefit\ \&\ rewards|funk\ credit\ benefits\ \&\ rewards|funk\ credit\ benefit\ \+\ rewards|funk\ credit\ benefits\ \+\ rewards|funk\ credit\ benefit\ \&\ savings|funk\ credit\ benefits\ \&\ savings|funk\ credit\ benefit\ \+\ savings|funk\ credit\ benefits\ \+\ savings|funk\ credit\ benefit\ \&\ discounts|funk\ credit\ benefits\ \&\ discounts|funk\ credit\ benefit\ \+\ discounts|funk\ credit\ benefits\ \+\ discounts|‹funk\ credit\ benefit›|‹funk\ credit\ benefits›|„funk\ credit\ benefit“|„funk\ credit\ benefits“|〈funk\ credit\ benefit〉|〈funk\ credit\ benefits〉|​funk\ credit\ benefit|​funk\ credit\ benefits|funk\ credit\ benefit​|funk\ credit\ benefits​|⁠funk\ credit\ benefit|⁠funk\ credit\ benefits|funk\ credit\ benefit⁠|funk\ credit\ benefits⁠|﻿funk\ credit\ benefit|﻿funk\ credit\ benefits|funk\ credit\ benefit﻿|funk\ credit\ benefits﻿|great\ funk\ credit\ benefit|great\ funk\ credit\ benefits|great\ funk\ credit\ benefit\ program|discounted\ funk\ credit\ benefit|discounted\ funk\ credit\ benefits|discounted\ funk\ credit\ benefit\ program|employer\-paid\ funk\ credit\ benefit|employer\-paid\ funk\ credit\ benefits|employer\-paid\ funk\ credit\ benefit\ program|company\-paid\ funk\ credit\ benefit|company\-paid\ funk\ credit\ benefits|company\-paid\ funk\ credit\ benefit\ program|exclusive\ funk\ credit\ benefit|exclusive\ funk\ credit\ benefits|exclusive\ funk\ credit\ benefit\ program|premium\ funk\ credit\ benefit|premium\ funk\ credit\ benefits|premium\ funk\ credit\ benefit\ program|funk\ credit\ benefit\ after\ probation|funk\ credit\ benefits\ after\ probation|funk\ credit\ benefit\ for\ part\-time\ employees|funk\ credit\ benefits\ for\ part\-time\ employees|funk\ credit\ benefit\ for\ full\-time\ employees|funk\ credit\ benefits\ for\ full\-time\ employees|funk\ credit\ benefit\?\?|funk\ credit\ benefits\?\?|funk\ credit\ benefits!\?|funk\ credit\ benefit\ for\ customers|funk\ credit\ benefits\ for\ customers|funk\ credit\ benefit\ for\ clients|funk\ credit\ benefits\ for\ clients|funk\ credit\ benefits\ for\ members|funk\ credit\ benefit\ for\ subscribers|funk\ credit\ benefits\ for\ subscribers|funk\ credit\ benefit\ for\ patrons|funk\ credit\ benefits\ for\ patrons|funk\ credit\ benefit\ for\ shoppers|funk\ credit\ benefits\ for\ shoppers|funk\ credit\ benefit\ for\ buyers|funk\ credit\ benefits\ for\ buyers|funk\ credit\ benefit\ for\ users|funk\ credit\ benefits\ for\ users|funk\ credit\ benefit\ studio|funk\ credit\ benefits\ studio|funk\ credit\ benefit\ gymnasium|funk\ credit\ benefits\ gymnasium|funk\ credit\ benefit\ courtyard|funk\ credit\ benefits\ courtyard|funk\ credit\ benefit\ garden|funk\ credit\ benefits\ garden|funk\ credit\ benefit\ rooftop|funk\ credit\ benefits\ rooftop|funk\ credit\ benefit\ clubhouse|funk\ credit\ benefits\ clubhouse|funk\ credit\ benefit\ lodge|funk\ credit\ benefits\ lodge|funk\ credit\ benefit\ resort|funk\ credit\ benefits\ resort|funk\ credit\ benefit\ \$5000|funk\ credit\ benefits\ \$5000|funk\ credit\ benefit\ worth\ \$5000|funk\ credit\ benefits\ worth\ \$5000|funk\ credit\ benefit\ up\ to\ \$5000|funk\ credit\ benefits\ up\ to\ \$5000|funk\ credit\ benefit\ \$925|funk\ credit\ benefits\ \$925|funk\ credit\ benefit\ \$975|funk\ credit\ benefits\ \$975|funk\ credit\ benefit\ per\ annum|funk\ credit\ benefits\ per\ annum|funk\ credit\ benefit\ each\ trimester|funk\ credit\ benefits\ each\ trimester|funk\ credit\ benefit\ per\ trimester|funk\ credit\ benefits\ per\ trimester|funk\ credit\ benefit\ every\ academic\ year|funk\ credit\ benefits\ every\ academic\ year|funk\ credit\ benefit\ each\ academic\ year|funk\ credit\ benefits\ each\ academic\ year|claim\ funk\ credit\ benefit|claim\ funk\ credit\ benefits|redeem\ funk\ credit\ benefit|redeem\ funk\ credit\ benefits|unlock\ funk\ credit\ benefit|unlock\ funk\ credit\ benefits|access\ funk\ credit\ benefit|access\ funk\ credit\ benefits|explore\ funk\ credit\ benefit|explore\ funk\ credit\ benefits|discover\ funk\ credit\ benefit|discover\ funk\ credit\ benefits|funk\ credit\ benefit\ \&\ bonuses|funk\ credit\ benefits\ \&\ bonuses|funk\ credit\ benefit\ \+\ bonuses|funk\ credit\ benefits\ \+\ bonuses|funk\ credit\ benefit\ \&\ offers|funk\ credit\ benefits\ \&\ offers|funk\ credit\ benefit\ \+\ offers|funk\ credit\ benefits\ \+\ offers|funk\ credit\ benefit\ \&\ deals|funk\ credit\ benefits\ \&\ deals|funk\ credit\ benefit\ \+\ deals|funk\ credit\ benefits\ \+\ deals|《funk\ credit\ benefit》|《funk\ credit\ benefits》|「funk\ credit\ benefit」|「funk\ credit\ benefits」|【funk\ credit\ benefit】|【funk\ credit\ benefits】|funk\ credit\ benefit%|funk\ credit\ benefits%|amazing\ funk\ credit\ benefit|amazing\ funk\ credit\ benefits|amazing\ funk\ credit\ benefit\ program|wonderful\ funk\ credit\ benefit|wonderful\ funk\ credit\ benefits|wonderful\ funk\ credit\ benefit\ program|outstanding\ funk\ credit\ benefit|outstanding\ funk\ credit\ benefits|outstanding\ funk\ credit\ benefit\ program|exceptional\ funk\ credit\ benefit|exceptional\ funk\ credit\ benefits|exceptional\ funk\ credit\ benefit\ program|special\ funk\ credit\ benefit|special\ funk\ credit\ benefits|special\ funk\ credit\ benefit\ program|unique\ funk\ credit\ benefit|unique\ funk\ credit\ benefits|unique\ funk\ credit\ benefit\ program|\$200\ funk\ credit\ benefit|\$200\ funk\ credit\ benefits|\$500\ funk\ credit\ benefit|\$500\ funk\ credit\ benefits|funk\ credit\ benefit\ up\ to\ \$500|funk\ credit\ benefits\ up\ to\ \$500|funk\ credit\ benefit\ on\ fridays|funk\ credit\ benefits\ on\ fridays|funk\ credit\ benefit\ on\ weekends|funk\ credit\ benefits\ on\ weekends|funk\ credit\ benefit\ every\ friday|funk\ credit\ benefit\ each\ friday|funk\ credit\ benefit\ for\ athletes|funk\ credit\ benefits\ for\ athletes|funk\ credit\ benefit\ for\ players|funk\ credit\ benefits\ for\ players|funk\ credit\ benefit\ for\ coaches|funk\ credit\ benefits\ for\ coaches|funk\ credit\ benefit\ for\ referees|funk\ credit\ benefits\ for\ referees|funk\ credit\ benefit\ for\ spectators|funk\ credit\ benefits\ for\ spectators|funk\ credit\ benefit\ for\ fans|funk\ credit\ benefits\ for\ fans|funk\ credit\ benefit\ for\ supporters|funk\ credit\ benefits\ for\ supporters|funk\ credit\ benefit\ field|funk\ credit\ benefits\ field|funk\ credit\ benefit\ court|funk\ credit\ benefits\ court|funk\ credit\ benefit\ pitch|funk\ credit\ benefits\ pitch|funk\ credit\ benefit\ rink|funk\ credit\ benefits\ rink|funk\ credit\ benefit\ pool|funk\ credit\ benefits\ pool|funk\ credit\ benefit\ track|funk\ credit\ benefits\ track|funk\ credit\ benefit\ trail|funk\ credit\ benefits\ trail|funk\ credit\ benefit\ beach|funk\ credit\ benefits\ beach|funk\ credit\ benefit\ \$5500|funk\ credit\ benefits\ \$5500|funk\ credit\ benefit\ worth\ \$5500|funk\ credit\ benefits\ worth\ \$5500|funk\ credit\ benefit\ up\ to\ \$5500|funk\ credit\ benefits\ up\ to\ \$5500|funk\ credit\ benefit\ \$1025|funk\ credit\ benefits\ \$1025|funk\ credit\ benefit\ \$1075|funk\ credit\ benefits\ \$1075|funk\ credit\ benefit\ each\ season|funk\ credit\ benefits\ each\ season|funk\ credit\ benefit\ per\ season|funk\ credit\ benefits\ per\ season|funk\ credit\ benefit\ every\ term|funk\ credit\ benefits\ every\ term|funk\ credit\ benefit\ each\ term|funk\ credit\ benefits\ each\ term|funk\ credit\ benefit\ per\ term|funk\ credit\ benefits\ per\ term|join\ funk\ credit\ benefit|join\ funk\ credit\ benefits|try\ funk\ credit\ benefit|try\ funk\ credit\ benefits|book\ funk\ credit\ benefit|book\ funk\ credit\ benefits|reserve\ funk\ credit\ benefit|reserve\ funk\ credit\ benefits|schedule\ funk\ credit\ benefit|schedule\ funk\ credit\ benefits|attend\ funk\ credit\ benefit|attend\ funk\ credit\ benefits|funk\ credit\ benefit\ \&\ prizes|funk\ credit\ benefits\ \&\ prizes|funk\ credit\ benefit\ \+\ prizes|funk\ credit\ benefits\ \+\ prizes|funk\ credit\ benefit\ \&\ gifts|funk\ credit\ benefits\ \&\ gifts|funk\ credit\ benefit\ \+\ gifts|funk\ credit\ benefits\ \+\ gifts|funk\ credit\ benefit\ \&\ treats|funk\ credit\ benefits\ \&\ treats|funk\ credit\ benefit\ \+\ treats|funk\ credit\ benefits\ \+\ treats|〔funk\ credit\ benefit〕|〔funk\ credit\ benefits〕|『funk\ credit\ benefit』|『funk\ credit\ benefits』|funk\ credit\ benefit_|funk\ credit\ benefits_|funk\ credit\ benefit>|funk\ credit\ benefits>|our\ weekly\ funk\ credit\ benefit|our\ weekly\ funk\ credit\ benefits|our\ monthly\ funk\ credit\ benefit|our\ monthly\ funk\ credit\ benefits|funk\ credit\ benefits\ of\ \$75|weekly\ funk\ credit\ benefits\ package|funk\ credit\ benefit\ for\ casual\ staff|funk\ credit\ benefits\ for\ casual\ staff|funk\ credit\ benefit\ for\ agency\ staff|funk\ credit\ benefits\ for\ agency\ staff|funk\ credit\ benefit\ for\ associates|funk\ credit\ benefits\ for\ associates|funk\ credit\ benefit\ for\ consultants|funk\ credit\ benefits\ for\ consultants|funk\ credit\ benefit\ for\ bar\ staff|funk\ credit\ benefits\ for\ bar\ staff|funk\ credit\ benefit\ for\ leadership|funk\ credit\ benefits\ for\ leadership|funk\ credit\ benefit\ for\ supervisors|funk\ credit\ benefits\ for\ supervisors|funk\ credit\ benefit\ of\ 200\ dollars|funk\ credit\ benefits\ of\ 200\ dollars|funk\ credit\ benefit\ for\ employees\ only|funk\ credit\ benefits\ for\ employees\ only|funk\ credit\ benefit\ up\ to\ \$50|funk\ credit\ benefits\ up\ to\ \$50|funk\ credit\ benefit\ \$50|funk\ credit\ benefits\ \$50|funk\ credit\ benefit\ \-\ free|funk\ credit\ benefits\ \-\ free|funk\ credit\ benefit\ starting\ now|funk\ credit\ benefits\ starting\ now|unlimited\ funk\ credit\ benefit|unlimited\ funk\ credit\ benefits|unlimited\ funk\ credit\ benefit\ program|full\ funk\ credit\ benefit|full\ funk\ credit\ benefits|full\ funk\ credit\ benefit\ program|comprehensive\ funk\ credit\ benefit|comprehensive\ funk\ credit\ benefits|comprehensive\ funk\ credit\ benefit\ program|onsite\ funk\ credit\ benefit|onsite\ funk\ credit\ benefits|onsite\ funk\ credit\ benefit\ program|on\-site\ funk\ credit\ benefit|on\-site\ funk\ credit\ benefits|on\-site\ funk\ credit\ benefit\ program|funk\ credit\ benefit\ programme|funk\ credit\ benefits\ programme|funk\ credit\ benefit\ programmes|funk\ credit\ benefit\ \(annual\)|funk\ credit\ benefits\ \(annual\)|funk\ credit\ benefit\ covered|funk\ credit\ benefits\ covered|funk\ credit\ benefit\ upon\ joining|funk\ credit\ benefits\ upon\ joining|funk\ credit\ benefit\ on\ joining|funk\ credit\ benefit\ when\ you\ join|funk\ credit\ benefit\ program:|funk\ credit\ benefit\ program\?|funk\ credit\ benefits\ program:|\*\*funk\ credit\ benefit\ program\*\*|\*funk\ credit\ benefit\ program\*|funk\ credit\ benefit\ deals|funk\ credit\ benefit\ offers|funk\ credit\ benefits\ deals|funk\ credit\ benefits\ offers|funk\ credit\ benefit\ included\?|funk\ credit\ benefits\ included\?|funk\ credit\ benefit\ guaranteed|funk\ credit\ benefits\ guaranteed|funk\ credit\ benefit\ on\ us|funk\ credit\ benefits\ on\ us|funk\ credit\ benefit\ too|funk\ credit\ benefits\ too|funk\ credit\ benefit\ in\ pay|funk\ credit\ benefits\ in\ pay|funk\ credit\ benefit\ \(level\ 2\)|funk\ credit\ benefits\ \(level\ 2\)|funk\ credit\ benefit\ level\ 2|funk\ credit\ benefits\ level\ 2|funk\ credit\ benefit\ \(level\ 3\)|funk\ credit\ benefit\ level\ 3|funk\ credit\ benefit\ \(optional\)|funk\ credit\ benefits\ \(optional\)|funk\ credit\ benefit\ \(voluntary\)|funk\ credit\ benefits\ \(voluntary\)|funk\ credit\ benefit\ \(elective\)|funk\ credit\ benefits\ \(elective\)|funk\ credit\ benefit\ \(extra\)|funk\ credit\ benefits\ \(extra\)|funk\ credit\ benefit\ \(bonus\)|funk\ credit\ benefits\ \(bonus\)|funk\ credit\ benefit\ \(additional\)|funk\ credit\ benefits\ \(additional\)|funk\ credit\ benefit\ \(available\)|funk\ credit\ benefits\ \(available\)|funk\ credit\ benefit\ \(offered\)|funk\ credit\ benefits\ \(offered\)|funk\ credit\ benefit\ \(provided\)|funk\ credit\ benefits\ \(provided\)|funk\ credit\ benefit\ \(complimentary\)|funk\ credit\ benefits\ \(complimentary\)|funk\ credit\ benefit\ \(free\ of\ charge\)|funk\ credit\ benefits\ \(free\ of\ charge\)|funk\ credit\ benefit\ \(at\ no\ cost\)|funk\ credit\ benefits\ \(at\ no\ cost\)|funk\ credit\ benefit\ \(where\ applicable\)|funk\ credit\ benefits\ \(where\ applicable\)|funk\ credit\ benefit\ \(subject\ to\ availability\)|funk\ credit\ benefits\ \(subject\ to\ availability\)|funk\ credit\ benefit\ \(terms\ apply\)|funk\ credit\ benefits\ \(terms\ apply\)|funk\ credit\ benefit\ optional|funk\ credit\ benefits\ optional|optional\ funk\ credit\ benefit|optional\ funk\ credit\ benefits|funk\ credit\ optional\ benefit|funk\ credit\ optional\ benefits|funk\ credit\ benefit\ as\ an\ extra|funk\ credit\ benefits\ as\ an\ extra|funk\ credit\ benefit\ as\ a\ bonus|funk\ credit\ benefits\ as\ a\ bonus|funk\ credit\ benefit\ where\ applicable|funk\ credit\ benefits\ where\ applicable|funk\ credit\ benefit\ subject\ to\ availability|funk\ credit\ benefits\ subject\ to\ availability|funk\ credit\ benefit\ terms\ apply|funk\ credit\ benefits\ terms\ apply|funk\ credit\ benefit\ at\ no\ extra\ cost|funk\ credit\ benefits\ at\ no\ extra\ cost|funk\ credit\ benefit\ free\ of\ charge|funk\ credit\ benefits\ free\ of\ charge|funk\ credit\ benefit\ at\ no\ charge|funk\ credit\ benefits\ at\ no\ charge|funk\ credit\ benefit\ as\ part\ of\ compensation|funk\ credit\ benefits\ as\ part\ of\ compensation|funk\ credit\ benefit\ available\ now|funk\ credit\ benefits\ available\ now|funk\ credit\ benefit\ to\ employees|funk\ credit\ benefits\ to\ employees|funk\ credit\ benefit\ offering|funk\ credit\ benefits\ offering|funk\ credit\ benefit\ as\ well|funk\ credit\ benefits\ as\ well|funk\ credit\ benefit\ daily|funk\ credit\ benefits\ daily|funk\ credit\ benefit\ at\ work|funk\ credit\ benefits\ at\ work|funk\ credit\ benefit\ on\ site|funk\ credit\ benefits\ on\ site|funk\ credit\ benefit\ program\ at\ work|funk\ credit\ benefit\ program\ on\ site|funk\ credit\ benefit—included|funk\ credit\ benefits—included|funk\ credit\ benefit\ \&\ program|funk\ credit\ benefits\ \&\ program|funk\ credit\ benefit\ \(no\ cost\)|funk\ credit\ benefits\ \(no\ cost\)|funk\ credit\ benefit\ for\ the\ season|funk\ credit\ benefits\ for\ the\ season|funk\ credit\ benefit\ annual|funk\ credit\ benefits\ annual|eligible\ for\ funk\ credit\ benefit|eligible\ for\ funk\ credit\ benefits|funk\ credit\ benefit\ eligible|funk\ credit\ benefits\ eligible|free\ funk\ credit\ benefit\ \(optional\)|free\ funk\ credit\ benefits\ \(optional\)|funk\ credit\ benefit\ \(perk\)|funk\ credit\ benefits\ \(perk\)|funk\ credit\ benefit\ \(yearly\)|funk\ credit\ benefits\ \(yearly\)|funk\ credit\ benefit\ \(seasonal\)|funk\ credit\ benefits\ \(seasonal\)|funk\ credit\ benefit\ \(unlimited\)|funk\ credit\ benefits\ \(unlimited\)|funk\ credit\ benefit\ \(for\ all\)|funk\ credit\ benefits\ \(for\ all\)|funk\ credit\ benefit\ \(season\)|funk\ credit\ benefits\ \(season\)|funk\ credit\ benefit\ for\ cousin|funk\ credit\ benefits\ for\ cousin|funk\ credit\ benefit\ for\ son|funk\ credit\ benefits\ for\ son|funk\ credit\ benefit\ for\ daughter|funk\ credit\ benefits\ for\ daughter|funk\ credit\ benefit\ for\ brother|funk\ credit\ benefits\ for\ brother|funk\ credit\ benefit\ for\ sister|funk\ credit\ benefits\ for\ sister|funk\ credit\ benefit\ for\ husband|funk\ credit\ benefits\ for\ husband|funk\ credit\ benefit\ for\ wife|funk\ credit\ benefits\ for\ wife|funk\ credit\ benefit\ for\ niece|funk\ credit\ benefits\ for\ niece|funk\ credit\ benefit\ for\ nephew|funk\ credit\ benefits\ for\ nephew|funk\ credit\ benefit\ for\ uncle|funk\ credit\ benefits\ for\ uncle|funk\ credit\ benefit\ for\ aunt|funk\ credit\ benefits\ for\ aunt|funk\ credit\ benefit\ for\ grandchild|funk\ credit\ benefits\ for\ grandchild|funk\ credit\ benefit\ for\ sibling|funk\ credit\ benefits\ for\ sibling|funk\ credit\ benefit\ for\ parent|funk\ credit\ benefits\ for\ parent|funk\ credit\ benefit\ for\ mother|funk\ credit\ benefits\ for\ mother|funk\ credit\ benefit\ for\ father|funk\ credit\ benefits\ for\ father|funk\ credit\ benefit\ for\ child|funk\ credit\ benefits\ for\ child|funk\ credit\ benefit\ for\ spouse|funk\ credit\ benefits\ for\ spouse|funk\ credit\ benefit\ for\ partner|funk\ credit\ benefits\ for\ partner|funk\ credit\ benefit\ for\ dependent|funk\ credit\ benefits\ for\ dependent|funk\ credit\ benefit\ for\ retiree|funk\ credit\ benefits\ for\ retiree|funk\ credit\ benefit\ for\ veteran|funk\ credit\ benefits\ for\ veteran|funk\ credit\ benefit\ for\ senior|funk\ credit\ benefits\ for\ senior|funk\ credit\ benefit\ for\ grandparent|funk\ credit\ benefits\ for\ grandparent|funk\ credit\ benefit\ for\ toddler|funk\ credit\ benefits\ for\ toddler|funk\ credit\ benefit\ for\ infant|funk\ credit\ benefits\ for\ infant|funk\ credit\ benefit\ for\ baby|funk\ credit\ benefits\ for\ baby|funk\ credit\ benefit\ for\ teen|funk\ credit\ benefits\ for\ teen|funk\ credit\ benefit\ for\ teenager|funk\ credit\ benefits\ for\ teenager|funk\ credit\ benefit\ for\ adult|funk\ credit\ benefits\ for\ adult|funk\ credit\ benefit\ for\ woman|funk\ credit\ benefits\ for\ woman|funk\ credit\ benefit\ for\ man|funk\ credit\ benefits\ for\ man|funk\ credit\ benefit\ for\ girl|funk\ credit\ benefits\ for\ girl|funk\ credit\ benefit\ for\ boy|funk\ credit\ benefits\ for\ boy|funk\ credit\ benefit\ for\ your\ family|funk\ credit\ benefits\ for\ your\ family|funk\ credit\ benefit\ for\ family|funk\ credit\ benefits\ for\ family|funk\ credit\ benefit\ for\ your\ friends|funk\ credit\ benefits\ for\ your\ friends|funk\ credit\ benefit\ program\ included|funk\ credit\ benefits\ program\ included|funk\ credit\ benefit\ package\ included|funk\ credit\ benefits\ package\ included|funk\ credit\ benefit\ plan\ included|funk\ credit\ benefits\ plan\ included|funk\ credit\ benefit\ for\ coworkers|funk\ credit\ benefits\ for\ coworkers|funk\ credit\ benefit\ for\ co\-workers|funk\ credit\ benefits\ for\ co\-workers|funk\ credit\ benefit\ for\ coworker|funk\ credit\ benefits\ for\ coworker|funk\ credit\ benefit\ tomorrow|funk\ credit\ benefits\ tomorrow|funk\ credit\ benefit\ forever|funk\ credit\ benefits\ forever|funk\ credit\ benefit\ plus|funk\ credit\ benefits\ plus|funk\ credit\ benefit\ tonight|funk\ credit\ benefits\ tonight|funk\ credit\ benefit\ always|funk\ credit\ benefits\ always|funk\ credit\ benefit\ gym|funk\ credit\ benefits\ gym|funk\ credit\ benefit\ \(gym\)|funk\ credit\ benefits\ \(gym\)|funk\ credit\ benefit\ for\ friend|funk\ credit\ benefits\ for\ friend|funk\ credit\ benefit\ for\ friends|funk\ credit\ benefits\ for\ friends|funk\ credit\ benefit\ for\ grandma|funk\ credit\ benefits\ for\ grandma|funk\ credit\ benefit\ for\ grandpa|funk\ credit\ benefits\ for\ grandpa|funk\ credit\ benefit\ for\ roommate|funk\ credit\ benefits\ for\ roommate|funk\ credit\ benefit\ for\ boyfriend|funk\ credit\ benefits\ for\ boyfriend|funk\ credit\ benefit\ for\ girlfriend|funk\ credit\ benefits\ for\ girlfriend|funk\ credit\ benefit\ of\ \$650|funk\ credit\ benefits\ of\ \$650|funk\ credit\ benefit\ worth\ \$650|funk\ credit\ benefits\ worth\ \$650|funk\ credit\ benefit\ up\ to\ \$650|funk\ credit\ benefits\ up\ to\ \$650|funk\ credit\ benefit\ \$650|funk\ credit\ benefits\ \$650|funk\ credit\ benefit\ of\ \$750|funk\ credit\ benefits\ of\ \$750|funk\ credit\ benefit\ worth\ \$750|funk\ credit\ benefits\ worth\ \$750|funk\ credit\ benefit\ up\ to\ \$750|funk\ credit\ benefits\ up\ to\ \$750|funk\ credit\ benefit\ \$750|funk\ credit\ benefits\ \$750|funk\ credit\ benefit\ of\ \$850|funk\ credit\ benefits\ of\ \$850|funk\ credit\ benefit\ worth\ \$850|funk\ credit\ benefits\ worth\ \$850|funk\ credit\ benefit\ up\ to\ \$850|funk\ credit\ benefits\ up\ to\ \$850|funk\ credit\ benefit\ \$850|funk\ credit\ benefits\ \$850|funk\ credit\ benefit\ \(pool\)|funk\ credit\ benefits\ \(pool\)|funk\ credit\ benefit\ \(court\)|funk\ credit\ benefits\ \(court\)|funk\ credit\ benefit\ \(field\)|funk\ credit\ benefits\ \(field\)|funk\ credit\ benefit\ \(track\)|funk\ credit\ benefits\ \(track\)|funk\ credit\ benefit\ \(rink\)|funk\ credit\ benefits\ \(rink\)|funk\ credit\ benefit\ \(studio\)|funk\ credit\ benefits\ \(studio\)|funk\ credit\ benefit"|funk\ credit\ benefits"|funk\ credit\ benefit'|funk\ credit\ benefits'|funk\ credit\ benefit\]|funk\ credit\ benefits\]|funk\ credit\ benefit\}|funk\ credit\ benefits\}|funk\ credit\ benefit”|funk\ credit\ benefits”|funk\ credit\ benefit’|funk\ credit\ benefits’|funk\ credit\ benefit»|funk\ credit\ benefits»|employer\ funk\ credit\ benefit|employer\ funk\ credit\ benefits|funk\ credit\ benefit\ paid|funk\ credit\ benefits\ paid|funk\ credit\ benefit\ quarterly|funk\ credit\ benefits\ quarterly|funk\ credit\ benefit\ 2x\ a\ month|funk\ credit\ benefits\ 2x\ a\ month|funk\ credit\ benefit\ 2x\ per\ month|funk\ credit\ benefits\ 2x\ per\ month|funk\ credit\ benefit\ 2x\ monthly|funk\ credit\ benefits\ 2x\ monthly|\-\ funk\ credit\ benefit|\-\ funk\ credit\ benefits|•\ funk\ credit\ benefit|•\ funk\ credit\ benefits|·\ funk\ credit\ benefit|·\ funk\ credit\ benefits|funk\ credit\ benefit\ —|funk\ credit\ benefits\ —|funk\ credit\ benefit\ •|funk\ credit\ benefits\ •|funk\ credit\ benefit\ \(sauna\)|funk\ credit\ benefits\ \(sauna\)|funk\ credit\ benefit\ \(spa\)|funk\ credit\ benefits\ \(spa\)|funk\ credit\ benefit\ sauna|funk\ credit\ benefits\ sauna|funk\ credit\ benefit\ spa|funk\ credit\ benefits\ spa|funk\ credit\ benefit\ for\ pets|funk\ credit\ benefits\ for\ pets|funk\ credit\ benefit\ for\ pet|funk\ credit\ benefits\ for\ pet|funk\ credit\ benefit\ plus\ perks|funk\ credit\ benefits\ plus\ perks|funk\ credit\ benefit\ plus\ benefits|funk\ credit\ benefits\ plus\ benefits|funk\ credit\ benefit\ plus\ extras|funk\ credit\ benefits\ plus\ extras|funk\ credit\ benefit\ plus\ rewards|funk\ credit\ benefits\ plus\ rewards|funk\ credit\ benefit\ plus\ bonuses|funk\ credit\ benefits\ plus\ bonuses|funk\ credit\ benefit\ of\ \$450|funk\ credit\ benefits\ of\ \$450|funk\ credit\ benefit\ worth\ \$450|funk\ credit\ benefits\ worth\ \$450|funk\ credit\ benefit\ up\ to\ \$450|funk\ credit\ benefits\ up\ to\ \$450|funk\ credit\ benefit\ \$450|funk\ credit\ benefits\ \$450|funk\ credit\ benefit\ of\ \$550|funk\ credit\ benefits\ of\ \$550|funk\ credit\ benefit\ worth\ \$550|funk\ credit\ benefits\ worth\ \$550|funk\ credit\ benefit\ up\ to\ \$550|funk\ credit\ benefits\ up\ to\ \$550|funk\ credit\ benefit\ \$550|funk\ credit\ benefits\ \$550|funk\ credit\ benefit\ of\ \$350|funk\ credit\ benefits\ of\ \$350|funk\ credit\ benefit\ worth\ \$350|funk\ credit\ benefits\ worth\ \$350|funk\ credit\ benefit\ up\ to\ \$350|funk\ credit\ benefits\ up\ to\ \$350|funk\ credit\ benefit\ \$350|funk\ credit\ benefits\ \$350|\$350\ funk\ credit\ benefit|\$350\ funk\ credit\ benefits|up\ to\ \$350\ funk\ credit\ benefit|up\ to\ \$350\ funk\ credit\ benefits|funk\ credit\ benefit\ of\ \$1050|funk\ credit\ benefits\ of\ \$1050|funk\ credit\ benefit\ worth\ \$1050|funk\ credit\ benefits\ worth\ \$1050|funk\ credit\ benefit\ up\ to\ \$1050|funk\ credit\ benefits\ up\ to\ \$1050|funk\ credit\ benefit\ \$1050|funk\ credit\ benefits\ \$1050|\$1050\ funk\ credit\ benefit|\$1050\ funk\ credit\ benefits|up\ to\ \$1050\ funk\ credit\ benefit|up\ to\ \$1050\ funk\ credit\ benefits|funk\ credit\ benefit\ for\ dogs|funk\ credit\ benefits\ for\ dogs|funk\ credit\ benefit\ for\ cats|funk\ credit\ benefits\ for\ cats|funk\ credit\ benefit\ for\ pet\ owners|funk\ credit\ benefits\ for\ pet\ owners|funk\ credit\ benefit\ \(dogs\)|funk\ credit\ benefits\ \(dogs\)|funk\ credit\ benefit\ \(cats\)|funk\ credit\ benefits\ \(cats\)|funk\ credit\ benefit\ 3x\ a\ month|funk\ credit\ benefits\ 3x\ a\ month|funk\ credit\ benefit\ 3x\ per\ month|funk\ credit\ benefits\ 3x\ per\ month|funk\ credit\ benefit\ 3x\ monthly|funk\ credit\ benefits\ 3x\ monthly|funk\ credit\ benefit\ twice\ per\ month|funk\ credit\ benefits\ twice\ per\ month|funk\ credit\ benefit\ once\ per\ month|funk\ credit\ benefits\ once\ per\ month|funk\ credit\ benefit\ for\ teams|funk\ credit\ benefits\ for\ teams|funk\ credit\ benefit\ for\ the\ teams|funk\ credit\ benefits\ for\ the\ teams|funk\ credit\ benefit\ payment|funk\ credit\ benefits\ payment|funk\ credit\ benefit\ payments|funk\ credit\ benefits\ payments|funk\ credit\ benefit\ contribution|funk\ credit\ benefits\ contribution|funk\ credit\ benefit\ contributions|funk\ credit\ benefits\ contributions|funk\ credit\ benefit\ program\ \$400|funk\ credit\ benefits\ program\ \$400|funk\ credit\ benefit\ package\ \$400|funk\ credit\ benefits\ package\ \$400|funk\ credit\ benefit\ plan\ \$400|funk\ credit\ benefits\ plan\ \$400|funk\ credit\ benefit\ program\ worth\ \$400|funk\ credit\ benefits\ program\ worth\ \$400|funk\ credit\ benefit\ package\ worth\ \$400|funk\ credit\ benefits\ package\ worth\ \$400|free\ funk\ credit\ benefit\ \$400|free\ funk\ credit\ benefits\ \$400|funk\ credit\ benefit\ for\ staff\?|funk\ credit\ benefits\ for\ staff\?|funk\ credit\ benefit\ for\ employees\?|funk\ credit\ benefits\ for\ employees\?|funk\ credit\ benefit\ for\ staff:|funk\ credit\ benefits\ for\ staff:|funk\ credit\ benefit\ for\ employees:|funk\ credit\ benefits\ for\ employees:|funk\ credit\ benefit\ for\ team\?|funk\ credit\ benefits\ for\ team\?|funk\ credit\ benefit\ for\ teams\?|funk\ credit\ benefits\ for\ teams\?|funk\ credit\ benefits\ for\ directors|funk\ credit\ benefits\ on\ joining|the\ funk\ credit\ benefits\ for\ employees|funk\ credit\ benefits\ package\ provided|funk\ credit\ benefits\ for\ gig\ workers|funk\ credit\ benefits\ worth\ \$200|funk\ credit\ benefits\ program\ on\ site|funk\ credit\ benefit\ \$250|funk\ credit\ benefit\ for\ ferrets|funk\ credit\ benefits\ for\ ferrets|funk\ credit\ benefit\ administration|funk\ credit\ benefits\ administration|funk\ credit\ benefit\ provided\ monthly|funk\ credit\ benefits\ provided\ monthly|funk\ credit\ benefits\ for\ nurses|funk\ credit\ benefits\ for\ drivers|funk\ credit\ benefit\ for\ all\ nurses|funk\ credit\ benefits\ for\ all\ nurses|funk\ credit\ benefit\ of\ \$12345|funk\ credit\ benefits\ of\ \$12345|funk\ credit\ benefit\ worth\ \$12345|funk\ credit\ benefits\ worth\ \$12345|funk\ credit\ benefit\ up\ to\ \$12345|funk\ credit\ benefits\ up\ to\ \$12345|funk\ credit\ benefit\ \$12345|funk\ credit\ benefits\ \$12345|\$12345\ funk\ credit\ benefit|\$12345\ funk\ credit\ benefits|up\ to\ \$12345\ funk\ credit\ benefit|up\ to\ \$12345\ funk\ credit\ benefits|a\ funk\-credit\-benefits|a\ funk\-credit\-benefit\ program|a\ funk\-credit\-benefits\ program|a\ funk\-credit\-benefit\ plan|a\ funk\-credit\-benefits\ plan|a\ funk\-credit\-benefit\ package|a\ funk\-credit\-benefits\ package|the\ funk\-credit\-benefit\ program|the\ funk\-credit\-benefits\ program|the\ funk\-credit\-benefit\ plan|the\ funk\-credit\-benefits\ plan|the\ funk\-credit\-benefit\ package|the\ funk\-credit\-benefits\ package|complimentary\ funk\ credit\ benefit\ for\ volunteers|complimentary\ funk\ credit\ benefits\ for\ volunteers|complimentary\ funk\ credit\ benefit\ for\ dependents|complimentary\ funk\ credit\ benefits\ for\ dependents|complimentary\ funk\ credit\ benefit\ for\ staff|complimentary\ funk\ credit\ benefits\ for\ staff|complimentary\ funk\ credit\ benefit\ for\ employees|complimentary\ funk\ credit\ benefits\ for\ employees|complimentary\ funk\-credit\-benefit|complimentary\ funk\-credit\-benefits|yearly\ funk\ credit\ benefit\ for\ volunteers|yearly\ funk\ credit\ benefits\ for\ volunteers|yearly\ funk\ credit\ benefit\ for\ dependents|yearly\ funk\ credit\ benefits\ for\ dependents|yearly\ funk\ credit\ benefit\ for\ staff|yearly\ funk\ credit\ benefits\ for\ staff|yearly\ funk\ credit\ benefit\ for\ employees|yearly\ funk\ credit\ benefits\ for\ employees|yearly\ funk\-credit\-benefit|yearly\ funk\-credit\-benefits|funk\ credit\ benefit\ for\ all\ volunteers|funk\ credit\ benefits\ for\ all\ volunteers|funk\ credit\ benefit\ for\ all\ dependents|funk\ credit\ benefits\ for\ all\ dependents|funk\ credit\ benefit\ program\ for\ volunteers|funk\ credit\ benefits\ program\ for\ volunteers|funk\ credit\ benefit\ program\ for\ dependents|funk\ credit\ benefits\ program\ for\ dependents|funk\ credit\ benefit\ plan\ for\ volunteers|funk\ credit\ benefits\ plan\ for\ volunteers|funk\ credit\ benefit\ plan\ for\ dependents|funk\ credit\ benefits\ plan\ for\ dependents|the\ funk\ credit\-benefit|free\ funk\-credit\-benefit|free\ funk\-credit\-benefits|monthly\ funk\-credit\-benefit|monthly\ funk\-credit\-benefits|our\ funk\-credit\-benefit|our\ funk\-credit\-benefits|your\ funk\-credit\-benefit|your\ funk\-credit\-benefits|with\ funk\-credit\-benefit|with\ funk\-credit\-benefits|includes\ funk\-credit\-benefit|includes\ funk\-credit\-benefits|includes\ a\ funk\-credit\-benefit|includes\ a\ funk\-credit\-benefits|includes\ the\ funk\-credit\-benefit|includes\ the\ funk\-credit\-benefits|with\ a\ funk\-credit\-benefit|with\ a\ funk\-credit\-benefits|with\ the\ funk\-credit\-benefit|with\ the\ funk\-credit\-benefits|free\ funk\ credit\-benefit|free\ funk\ credit\-benefits|monthly\ funk\ credit\-benefit|monthly\ funk\ credit\-benefits|our\ funk\ credit\-benefit|our\ funk\ credit\-benefits|funk\-credit\-benefit\ program|funk\-credit\-benefits\ program|free\ funk\-credit\-benefit\ program|monthly\ funk\-credit\-benefit\ program|funk\-credit\-benefit\ plan|funk\-credit\-benefits\ plan|free\ funk\-credit\-benefit\ plan|monthly\ funk\-credit\-benefit\ plan|funk\-credit\-benefit\ package|funk\-credit\-benefits\ package|free\ funk\-credit\-benefit\ package|monthly\ funk\-credit\-benefit\ package|\(funk\-credit\-benefit\)|\(funk\-credit\-benefits\)|\(funk\ credit\ benefits\)|\(funk\-credit\ benefit\)|\(funk\-credit\ benefits\)|funk\-credit\-benefit\.\.\.|funk\-credit\-benefits\.\.\.|excellent\ funk\ credit\ benefit|excellent\ funk\ credit\ benefits|excellent\ funk\-credit\-benefit|excellent\ funk\-credit\-benefits|generous\ funk\-credit\-benefit|generous\ funk\-credit\-benefits|a\ generous\ funk\ credit\ benefit|a\ generous\ funk\ credit\ benefits|a\ generous\ funk\-credit\-benefit|a\ generous\ funk\-credit\-benefits|the\ generous\ funk\ credit\ benefit|the\ generous\ funk\ credit\ benefits|the\ generous\ funk\-credit\-benefit|the\ generous\ funk\-credit\-benefits|great\ funk\-credit\-benefit|great\ funk\-credit\-benefits|fantastic\ funk\ credit\ benefit|fantastic\ funk\ credit\ benefits|fantastic\ funk\-credit\-benefit|fantastic\ funk\-credit\-benefits|amazing\ funk\-credit\-benefit|amazing\ funk\-credit\-benefits|superb\ funk\ credit\ benefit|superb\ funk\ credit\ benefits|superb\ funk\-credit\-benefit|superb\ funk\-credit\-benefits|outstanding\ funk\-credit\-benefit|outstanding\ funk\-credit\-benefits|incredible\ funk\ credit\ benefit|incredible\ funk\ credit\ benefits|incredible\ funk\-credit\-benefit|incredible\ funk\-credit\-benefits|funk\ credit\ benefit\ provided\ to\ staff|funk\ credit\ benefits\ provided\ to\ staff|funk\ credit\ benefit\ provided\ to\ employees|funk\ credit\ benefits\ provided\ to\ employees|funk\ credit\ benefit\ provided\ to\ all\ staff|funk\ credit\ benefits\ provided\ to\ all\ staff|funk\ credit\ benefit\ provided\ to\ all\ employees|funk\ credit\ benefits\ provided\ to\ all\ employees|funk\ credit\ benefit\ on\ offer|funk\ credit\ benefits\ on\ offer|funk\ credit\ benefit\ after\ 30\ days|funk\ credit\ benefits\ after\ 30\ days|funk\ credit\ benefit\ after\ 60\ days|funk\ credit\ benefits\ after\ 60\ days|funk\ credit\ benefit\ after\ 90\ days|funk\ credit\ benefits\ after\ 90\ days|funk\ credit\ benefit\ after\ 3\ months|funk\ credit\ benefits\ after\ 3\ months|funk\ credit\ benefit\ after\ six\ months|funk\ credit\ benefits\ after\ six\ months|funk\ credit\ benefits\ worth\ \$500|funk\ credit\ benefits\ worth\ \$100|funk\ credit\ benefit\ valued\ at\ \$500|funk\ credit\ benefits\ valued\ at\ \$500|funk\ credit\ benefit\ worth\ 500|funk\ credit\ benefits\ worth\ 500|funk\ credit\ benefit\ worth\ 500\ dollars|funk\ credit\ benefits\ worth\ 500\ dollars|a\ funk\ credit\ benefit\ on\ offer|the\ funk\ credit\ benefit\ on\ offer|funk﻿credit﻿benefit|funk﻿credit﻿benefits|funk\ credit﻿benefit|funk\ credit﻿benefits|funk﻿credit\ benefit|plus\ a\ funk\ credit\ benefit|plus\ a\ funk\ credit\ benefits|plus\ a\ funk\-credit\-benefit|plus\ a\ funk\-credit\-benefits|also\ a\ funk\ credit\ benefit|also\ a\ funk\ credit\ benefits|also\ a\ funk\-credit\-benefit|also\ a\ funk\-credit\-benefits|plus\ the\ funk\ credit\ benefit|plus\ the\ funk\ credit\ benefits|plus\ the\ funk\-credit\-benefit|plus\ the\ funk\-credit\-benefits|also\ the\ funk\ credit\ benefit|also\ the\ funk\ credit\ benefits|also\ the\ funk\-credit\-benefit|also\ the\ funk\-credit\-benefits|plus\ funk\-credit\-benefit|plus\ funk\-credit\-benefits|also\ funk\-credit\-benefit|also\ funk\-credit\-benefits|funk\ credit\ benefit\ worth\ up\ to\ \$500|funk\ credit\ benefits\ worth\ up\ to\ \$500|funk\ credit\ benefit\ worth\ up\ to\ \$100|funk\ credit\ benefits\ worth\ up\ to\ \$100|funk\ credit\ benefit\ worth\ up\ to\ \$250|funk\ credit\ benefits\ worth\ up\ to\ \$250|funk\ credit\ benefit\ worth\ up\ to\ \$1000|funk\ credit\ benefits\ worth\ up\ to\ \$1000|funk\ credit\ benefit\ worth\ up\ to\ 500\ dollars|funk\ credit\ benefits\ worth\ up\ to\ 500\ dollars|funk\ credit\ benefit\ on\ offer\ now|funk\ credit\ benefits\ on\ offer\ now|funk\ credit\ benefit\ after\ three\ months|funk\ credit\ benefits\ after\ three\ months|funk\ credit\ benefit\ after\ 6\ months|funk\ credit\ benefits\ after\ 6\ months|funk\ credit\ benefit\ after\ one\ year|funk\ credit\ benefits\ after\ one\ year|funk\ credit\ benefit\ after\ 1\ year|funk\ credit\ benefits\ after\ 1\ year|funk\ credit\ benefit\ after\ 12\ months|funk\ credit\ benefits\ after\ 12\ months|funk\ credit\ benefit\ from\ day\ 1|funk\ credit\ benefits\ from\ day\ 1|funk\ credit\ benefit\ starting\ day\ one|funk\ credit\ benefits\ starting\ day\ one|funk\ credit\ benefit\ after\ 90\ days\ of\ employment|funk\ credit\ benefits\ after\ 90\ days\ of\ employment|funk\ credit\ benefit\ provided\ to\ all\ team\ members|funk\ credit\ benefits\ provided\ to\ all\ team\ members|funk\ credit\ benefits\ for\ all\ team\ members|a\ funk\ credit\ benefit\ worth\ \$500|the\ funk\ credit\ benefit\ worth\ \$500|a\ funk\ credit\ benefits\ on\ offer|the\ funk\ credit\ benefits\ on\ offer|a\ funk\ credit\ benefit\ on\ offer\ now|the\ funk\ credit\ benefit\ on\ offer\ now|plus\ a\ funk\ credit\ benefit\ program|also\ a\ funk\ credit\ benefit\ program|funk\ credit\ benefit\ program\ on\ offer|funk\ credit\ benefits\ program\ on\ offer|funk\ credit\ benefit\ perk\ on\ offer|funk\ credit\ benefits\ perk\ on\ offer|funk\ credit\ benefit\ etc|funk\ credit\ benefits\ etc|funk\ credit\ benefit\ etc\.|funk\ credit\ benefits\ etc\.|funk\ credit\ benefit\ provided!|funk\ credit\ benefits\ provided!|funk\ credit\ benefit\ as\ standard|funk\ credit\ benefits\ as\ standard|funk\ credit\ benefit\ included\ now|funk\ credit\ benefits\ included\ now|funk\ credit\ benefit\ included\ daily|funk\ credit\ benefits\ included\ daily|funk\ credit\ benefit\ included\ weekly|funk\ credit\ benefits\ included\ weekly|funk\ credit\ benefit\ included\ monthly|funk\ credit\ benefits\ included\ monthly|funk\ credit\ benefit\ included\ today|funk\ credit\ benefits\ included\ today|funk\ credit\ benefit\ provided\ now|funk\ credit\ benefits\ provided\ now|funk\ credit\ benefit\ provided\ daily|funk\ credit\ benefits\ provided\ daily|funk\ credit\ benefit\ provided\ today|funk\ credit\ benefits\ provided\ today|a\ funk\ credit\ benefit!|a\ funk\ credit\ benefits!|the\ funk\ credit\ benefit!|a\ funk\ credit\ benefit\ included\ now|the\ funk\ credit\ benefit\ included\ now|a\ funk\ credit\ benefit\ etc|the\ funk\ credit\ benefit\ etc|funk\-credit\-benefit\ etc|funk\-credit\-benefits\ etc|funk\-credit\-benefit\ included\ now|funk\-credit\-benefits\ included\ now|funk\ credit\ benefit\ upon\ hire|funk\ credit\ benefits\ upon\ hire|funk\ credit\ benefit\ on\ hire|funk\ credit\ benefits\ on\ hire|funk\ credit\ benefit\ at\ hire|funk\ credit\ benefits\ at\ hire|funk\ credit\ benefit\ upon\ hiring|funk\ credit\ benefits\ upon\ hiring|funk\ credit\ benefit\ when\ hired|funk\ credit\ benefits\ when\ hired|funk\ credit\ benefit\ after\ hiring|funk\ credit\ benefits\ after\ hiring|funk\ credit\ benefit\ upon\ starting|funk\ credit\ benefits\ upon\ starting|funk\ credit\ benefit\ on\ starting|funk\ credit\ benefits\ on\ starting|funk\ credit\ benefit\ upon\ joining\ us|funk\ credit\ benefits\ upon\ joining\ us|funk\ credit\ benefit\ upon\ employment|funk\ credit\ benefits\ upon\ employment|funk\ credit\ benefit\ on\ employment|funk\ credit\ benefits\ on\ employment|funk\ credit\ benefit\ from\ hire|funk\ credit\ benefits\ from\ hire|funk\ credit\ benefit\ upon\ onboarding|funk\ credit\ benefits\ upon\ onboarding|funk\ credit\ benefit\ after\ onboarding|funk\ credit\ benefits\ after\ onboarding|funk\ credit\ benefit\ upon\ acceptance|funk\ credit\ benefits\ upon\ acceptance|funk\ credit\ benefit\ on\ acceptance|funk\ credit\ benefits\ on\ acceptance|a\ funk\ credit\ benefit\ upon\ hire|the\ funk\ credit\ benefit\ upon\ hire|funk\-credit\-benefit\ upon\ hire|funk\-credit\-benefits\ upon\ hire|funk\ credit\ benefit\ effective\ immediately|funk\ credit\ benefits\ effective\ immediately|funk\ credit\ benefit\ effective\ on\ hire|funk\ credit\ benefits\ effective\ on\ hire|funk\ credit\ benefit\ effective\ upon\ hire|funk\ credit\ benefits\ effective\ upon\ hire|funk\ credit\ benefit\ starting\ immediately|funk\ credit\ benefits\ starting\ immediately|funk\ credit\ benefit\ available\ immediately|funk\ credit\ benefits\ available\ immediately|funk\ credit\ benefit\ from\ the\ start|funk\ credit\ benefits\ from\ the\ start|funk\ credit\ benefit\ right\ away|funk\ credit\ benefits\ right\ away|funk\ credit\ benefit\ on\ day\ one|funk\ credit\ benefits\ on\ day\ one|funk\ credit\ benefit\ from\ your\ first\ day|funk\ credit\ benefits\ from\ your\ first\ day|funk\ credit\ benefit\ on\ your\ first\ day|funk\ credit\ benefits\ on\ your\ first\ day|funk\ credit\ benefit\ from\ your\ start\ date|funk\ credit\ benefits\ from\ your\ start\ date|funk\ credit\ benefit\ on\ your\ start\ date|funk\ credit\ benefits\ on\ your\ start\ date|funk\ credit\ benefit\ upon\ your\ start\ date|funk\ credit\ benefits\ upon\ your\ start\ date|funk\ credit\ benefit\ effective\ day\ one|funk\ credit\ benefits\ effective\ day\ one|funk\ credit\ benefit\ starting\ day\ 1|funk\ credit\ benefits\ starting\ day\ 1|funk\ credit\ benefit\ from\ the\ first\ day|funk\ credit\ benefits\ from\ the\ first\ day|a\ funk\ credit\ benefit\ effective\ immediately|the\ funk\ credit\ benefit\ effective\ immediately|funk\-credit\-benefit\ effective\ immediately|funk\-credit\-benefits\ effective\ immediately|funk\ credit\ benefit\ on\ request|funk\ credit\ benefits\ on\ request|funk\ credit\ benefit\ upon\ request|funk\ credit\ benefits\ upon\ request|funk\ credit\ benefit\ by\ request|funk\ credit\ benefits\ by\ request|funk\ credit\ benefit\ available\ on\ request|funk\ credit\ benefits\ available\ on\ request|funk\ credit\ benefit\ available\ upon\ request|funk\ credit\ benefits\ available\ upon\ request|funk\ credit\ benefit\ on\ demand|funk\ credit\ benefits\ on\ demand|funk\ credit\ benefit\ upon\ demand|funk\ credit\ benefits\ upon\ demand|funk\ credit\ benefit\ by\ demand|funk\ credit\ benefits\ by\ demand|funk\ credit\ benefit\ available\ on\ demand|funk\ credit\ benefits\ available\ on\ demand|funk\ credit\ benefit\ when\ requested|funk\ credit\ benefits\ when\ requested|funk\ credit\ benefit\ if\ requested|funk\ credit\ benefits\ if\ requested|funk\ credit\ benefit\ as\ requested|funk\ credit\ benefits\ as\ requested|funk\ credit\ benefit\ on\ application|funk\ credit\ benefits\ on\ application|funk\ credit\ benefit\ upon\ application|funk\ credit\ benefits\ upon\ application|funk\ credit\ benefit\ by\ application|funk\ credit\ benefits\ by\ application|funk\ credit\ benefit\ when\ you\ apply|funk\ credit\ benefits\ when\ you\ apply|a\ funk\ credit\ benefit\ on\ request|the\ funk\ credit\ benefit\ on\ request|funk\-credit\-benefit\ on\ request|funk\-credit\-benefits\ on\ request|funk\ credit\ benefit\ tax\-free|funk\ credit\ benefits\ tax\-free|funk\ credit\ benefit\ tax\ free|funk\ credit\ benefits\ tax\ free|funk\ credit\ benefit\ pre\-tax|funk\ credit\ benefits\ pre\-tax|funk\ credit\ benefit\ post\-tax|funk\ credit\ benefits\ post\-tax|funk\ credit\ benefit\ after\ tax|funk\ credit\ benefits\ after\ tax|funk\ credit\ benefit\ before\ tax|funk\ credit\ benefits\ before\ tax|funk\ credit\ benefit\ tax\ exempt|funk\ credit\ benefits\ tax\ exempt|funk\ credit\ benefit\ tax\-exempt|funk\ credit\ benefits\ tax\-exempt|funk\ credit\ benefit\ grossed\ up|funk\ credit\ benefits\ grossed\ up|funk\ credit\ benefit\ net\ of\ tax|funk\ credit\ benefits\ net\ of\ tax|funk\ credit\ benefit\ tax\ advantaged|funk\ credit\ benefits\ tax\ advantaged|funk\ credit\ benefit\ tax\-advantaged|funk\ credit\ benefits\ tax\-advantaged|funk\ credit\ benefit\ with\ tax\ relief|funk\ credit\ benefits\ with\ tax\ relief|funk\ credit\ benefit\ including\ tax\ relief|funk\ credit\ benefits\ including\ tax\ relief|funk\ credit\ benefit\ tax\ deductible|funk\ credit\ benefits\ tax\ deductible|funk\ credit\ benefit\ tax\-deductible|funk\ credit\ benefits\ tax\-deductible|a\ funk\ credit\ benefit\ tax\-free|the\ funk\ credit\ benefit\ tax\-free|funk\-credit\-benefit\ tax\-free|funk\-credit\-benefits\ tax\-free|funk\ credit\ benefit\ paid\ in\ cash|funk\ credit\ benefits\ paid\ in\ cash|funk\ credit\ benefit\ paid\ by\ card|funk\ credit\ benefits\ paid\ by\ card|funk\ credit\ benefit\ paid\ via\ payroll|funk\ credit\ benefits\ paid\ via\ payroll|funk\ credit\ benefit\ in\ cash|funk\ credit\ benefits\ in\ cash|funk\ credit\ benefit\ by\ cheque|funk\ credit\ benefits\ by\ cheque|funk\ credit\ benefit\ by\ check|funk\ credit\ benefits\ by\ check|funk\ credit\ benefit\ via\ bank\ transfer|funk\ credit\ benefits\ via\ bank\ transfer|funk\ credit\ benefit\ by\ bank\ transfer|funk\ credit\ benefits\ by\ bank\ transfer|funk\ credit\ benefit\ direct\ deposit|funk\ credit\ benefits\ direct\ deposit|funk\ credit\ benefit\ in\ advance|funk\ credit\ benefits\ in\ advance|funk\ credit\ benefit\ in\ arrears|funk\ credit\ benefits\ in\ arrears|funk\ credit\ benefit\ upfront|funk\ credit\ benefits\ upfront|funk\ credit\ benefit\ on\ payday|funk\ credit\ benefits\ on\ payday|funk\ credit\ benefit\ paid\ monthly|funk\ credit\ benefits\ paid\ monthly|funk\ credit\ benefit\ paid\ weekly|funk\ credit\ benefits\ paid\ weekly|funk\ credit\ benefit\ paid\ annually|funk\ credit\ benefits\ paid\ annually|a\ funk\ credit\ benefit\ paid\ in\ cash|the\ funk\ credit\ benefit\ paid\ in\ cash|funk\-credit\-benefit\ paid\ in\ cash|funk\-credit\-benefits\ paid\ in\ cash|funk\ credit\ benefit\ subject\ to\ approval|funk\ credit\ benefits\ subject\ to\ approval|funk\ credit\ benefit\ upon\ approval|funk\ credit\ benefits\ upon\ approval|funk\ credit\ benefit\ after\ approval|funk\ credit\ benefits\ after\ approval|funk\ credit\ benefit\ with\ manager\ approval|funk\ credit\ benefits\ with\ manager\ approval|funk\ credit\ benefit\ subject\ to\ eligibility|funk\ credit\ benefits\ subject\ to\ eligibility|funk\ credit\ benefit\ if\ eligible|funk\ credit\ benefits\ if\ eligible|funk\ credit\ benefit\ when\ eligible|funk\ credit\ benefits\ when\ eligible|funk\ credit\ benefit\ for\ eligible\ employees|funk\ credit\ benefits\ for\ eligible\ employees|funk\ credit\ benefit\ for\ eligible\ staff|funk\ credit\ benefits\ for\ eligible\ staff|funk\ credit\ benefit\ while\ supplies\ last|funk\ credit\ benefits\ while\ supplies\ last|funk\ credit\ benefit\ limited\ availability|funk\ credit\ benefits\ limited\ availability|funk\ credit\ benefit\ first\ come\ first\ served|funk\ credit\ benefits\ first\ come\ first\ served|funk\ credit\ benefit\ subject\ to\ change|funk\ credit\ benefits\ subject\ to\ change|funk\ credit\ benefit\ may\ change|funk\ credit\ benefits\ may\ change|funk\ credit\ benefit\ at\ company\ discretion|funk\ credit\ benefits\ at\ company\ discretion|funk\ credit\ benefit\ with\ approval|funk\ credit\ benefits\ with\ approval|a\ funk\ credit\ benefit\ subject\ to\ approval|the\ funk\ credit\ benefit\ subject\ to\ approval|funk\-credit\-benefit\ subject\ to\ approval|funk\-credit\-benefits\ subject\ to\ approval|funk\ credit\ benefit\ via\ payroll|funk\ credit\ benefits\ via\ payroll|funk\ credit\ benefit\ through\ payroll|funk\ credit\ benefits\ through\ payroll|funk\ credit\ benefit\ enrollment|funk\ credit\ benefits\ enrollment|funk\ credit\ benefit\ enrolment|funk\ credit\ benefits\ enrolment|funk\ credit\ benefit\ for\ households|funk\ credit\ benefits\ for\ households|funk\ credit\ benefit\ \(hybrid\)|funk\ credit\ benefits\ \(hybrid\)|funk\ credit\ benefits\ \(remote\)|funk\ credit\ benefit\ \(onsite\)|funk\ credit\ benefits\ \(onsite\)|funk\ credit\ benefit\ payroll\ deduction|funk\ credit\ benefits\ payroll\ deduction|competitive\ funk\ credit\ benefit|competitive\ funk\ credit\ benefits|a\ competitive\ funk\ credit\ benefit|the\ competitive\ funk\ credit\ benefit|funk\-credit\-benefit\ via\ payroll|funk\-credit\-benefits\ via\ payroll|funk\-credit\-benefit\ enrollment|funk\-credit\-benefits\ enrollment|competitive\ funk\-credit\-benefit|competitive\ funk\-credit\-benefits|funk\ credit\ benefit\ via\ direct\ deposit|funk\ credit\ benefits\ via\ direct\ deposit|funk\ credit\ benefit\ through\ direct\ deposit|funk\ credit\ benefits\ through\ direct\ deposit|funk\ credit\ benefit\ upon\ enrollment|funk\ credit\ benefits\ upon\ enrollment|funk\ credit\ benefit\ on\ enrollment|funk\ credit\ benefits\ on\ enrollment|funk\ credit\ benefit\ \(full\-time\)|funk\ credit\ benefits\ \(full\-time\)|funk\ credit\ benefit\ \(part\-time\)|funk\ credit\ benefits\ \(part\-time\)|an\ excellent\ funk\ credit\ benefit|the\ excellent\ funk\ credit\ benefit|funk\-credit\-benefit\ via\ direct\ deposit|funk\-credit\-benefits\ via\ direct\ deposit|funk\-credit\-benefit\ upon\ enrollment|funk\-credit\-benefits\ upon\ enrollment|funk\ credit\ benefit\ for\ union\ members|funk\ credit\ benefits\ for\ union\ members|funk\ credit\ benefit\ for\ caregivers|funk\ credit\ benefits\ for\ caregivers|funk\ credit\ benefit\ for\ owners|funk\ credit\ benefits\ for\ owners|funk\ credit\ benefit\ for\ founders|funk\ credit\ benefits\ for\ founders|funk\ credit\ benefit\ for\ coordinators|funk\ credit\ benefits\ for\ coordinators|funk\ credit\ benefit\ for\ specialists|funk\ credit\ benefits\ for\ specialists|funk\ credit\ benefit\ for\ analysts|funk\ credit\ benefits\ for\ analysts|funk\ credit\ benefit\ for\ engineers|funk\ credit\ benefits\ for\ engineers|funk\ credit\ benefit\ for\ designers|funk\ credit\ benefits\ for\ designers|funk\ credit\ benefit\ for\ developers|funk\ credit\ benefits\ for\ developers|funk\ credit\ benefit\ for\ operators|funk\ credit\ benefits\ for\ operators|funk\ credit\ benefit\ for\ technicians|funk\ credit\ benefits\ for\ technicians|funk\ credit\ benefit\ for\ hourly\ workers|funk\ credit\ benefits\ for\ hourly\ workers|funk\ credit\ benefit\ for\ onsite\ workers|funk\ credit\ benefits\ for\ onsite\ workers|funk\ credit\ benefit\ is\ available|funk\ credit\ benefit\ is\ offered|funk\ credit\ benefits\ are\ available|funk\ credit\ benefits\ are\ offered|comes\ with\ funk\ credit\ benefit|comes\ with\ funk\ credit\ benefits|funk\ credit\ benefit\ 100\ dollars|funk\ credit\ benefits\ 100\ dollars|funk\ credit\ benefit\ \+\ more|funk\ credit\ benefits\ \+\ more|free\ funk\ credit\ benefit\ included|free\ funk\ credit\ benefits\ included|free\ funk\ credit\ benefit\ provided|free\ funk\ credit\ benefits\ provided|free\ funk\ credit\ benefit\ offered|free\ funk\ credit\ benefits\ offered|free\ funk\ credit\ benefit\ available|free\ funk\ credit\ benefits\ available|monthly\ funk\ credit\ benefit\ included|monthly\ funk\ credit\ benefits\ included|monthly\ funk\ credit\ benefit\ provided|monthly\ funk\ credit\ benefits\ provided|monthly\ funk\ credit\ benefit\ offered|monthly\ funk\ credit\ benefits\ offered|monthly\ funk\ credit\ benefit\ available|monthly\ funk\ credit\ benefits\ available|funk\ credit\ benefit\ for\ travel|funk\ credit\ benefits\ for\ travel|funk\ credit\ benefit\ for\ gym|funk\ credit\ benefits\ for\ gym|funk\ credit\ benefit\ for\ transport|funk\ credit\ benefits\ for\ transport|funk\ credit\ benefit\ for\ commuting|funk\ credit\ benefits\ for\ commuting|funk\ credit\ benefit\ for\ parking|funk\ credit\ benefits\ for\ parking|funk\ credit\ benefit\ for\ meals|funk\ credit\ benefits\ for\ meals|funk\ credit\ benefit\ for\ food|funk\ credit\ benefits\ for\ food|funk\ credit\ benefit\ for\ health|funk\ credit\ benefits\ for\ health|funk\ credit\ benefit\ for\ wellness|funk\ credit\ benefits\ for\ wellness|funk\ credit\ benefit\ for\ fitness|funk\ credit\ benefits\ for\ fitness|funk\ credit\ benefit\ for\ childcare|funk\ credit\ benefits\ for\ childcare|funk\ credit\ benefit\ for\ education|funk\ credit\ benefits\ for\ education|funk\ credit\ benefit\ offered\ to\ all|funk\ credit\ benefits\ offered\ to\ all|funk\ credit\ benefit\ offered\ to\ everyone|funk\ credit\ benefits\ offered\ to\ everyone|funk\ credit\ benefit\ offered\ to\ staff|funk\ credit\ benefits\ offered\ to\ staff|funk\ credit\ benefit\ offered\ to\ employees|funk\ credit\ benefits\ offered\ to\ employees|funk\ credit\ benefit\ offered\ to\ the\ team|funk\ credit\ benefits\ offered\ to\ the\ team|funk\ credit\ benefit\ provided\ to\ team|funk\ credit\ benefits\ provided\ to\ team|funk\ credit\ benefit\ provided\ to\ the\ team|funk\ credit\ benefits\ provided\ to\ the\ team|funk\ credit\ benefit\ provided\ to\ all|funk\ credit\ benefits\ provided\ to\ all|funk\ credit\ benefit\ provided\ to\ everyone|funk\ credit\ benefits\ provided\ to\ everyone|funk\ credit\ benefit\ compensation|funk\ credit\ benefits\ compensation|funk\ credit\ benefit\ of\ up\ to\ \$50|funk\ credit\ benefits\ of\ up\ to\ \$50|funk\ credit\ benefit\ of\ up\ to\ \$100|funk\ credit\ benefits\ of\ up\ to\ \$100|funk\ credit\ benefit\ of\ up\ to\ \$200|funk\ credit\ benefits\ of\ up\ to\ \$200|funk\ credit\ benefit\ of\ up\ to\ \$250|funk\ credit\ benefits\ of\ up\ to\ \$250|funk\ credit\ benefit\ of\ up\ to\ \$500|funk\ credit\ benefits\ of\ up\ to\ \$500|funk\ credit\ benefit\ —\ included|funk\ credit\ benefits\ —\ included|funk\ credit\ benefit:\ included|funk\ credit\ benefits:\ included|funk\ credit\ benefit\ —\ provided|funk\ credit\ benefits\ —\ provided|funk\ credit\ benefit:\ provided|funk\ credit\ benefits:\ provided|\$25\ funk\ credit\ benefit|\$25\ funk\ credit\ benefits|\$50\ funk\ credit\ benefit|\$50\ funk\ credit\ benefits|\$75\ funk\ credit\ benefit|\$75\ funk\ credit\ benefits|\$100\ funk\ credit\ benefit|\$100\ funk\ credit\ benefits|\$150\ funk\ credit\ benefit|\$150\ funk\ credit\ benefits|funk\ credit\ benefit\ vouchers|funk\ credit\ benefits\ vouchers|funk\ credit\ benefits\ credits|funk\ credit\ benefit\ tickets|funk\ credit\ benefits\ tickets|funk\ credit\ benefit\ passes|funk\ credit\ benefits\ passes|funk\ credit\ benefit\ allowances|funk\ credit\ benefits\ allowances|free\ funk\ credit\ benefit\?|funk\ credit\ benefit\ \(worth\ \$100\)\?|\(funk\ credit\ benefit\ included\)|\(funk\ credit\ benefits\ included\)|funk\ credit\ benefit\ \$300|funk\ credit\ benefits\ \$300|funk\ credit\ benefit\ of\ up\ to\ \$300|funk\ credit\ benefit\ worth\ \$300|funk\ credit\ benefit\ on\ mondays|funk\ credit\ benefit\ on\ tuesdays|funk\ credit\ benefit\ on\ wednesdays|funk\ credit\ benefit\ on\ thursdays|funk\ credit\ benefit\ every\ monday|funk\ credit\ benefit\ every\ tuesday|funk\ credit\ benefit\ for\ full\ time\ staff|funk\ credit\ benefit\ worth\ 50\ dollars|funk\ credit\ benefit\ worth\ 75\ dollars|funk\ credit\ benefit\ on\ top\ of\ salary|funk\ credit\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
