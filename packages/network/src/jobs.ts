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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:discgolf\ credit\ benefit|discgolf\ credit\ benefit\ program|discgolf\ credit\ provided\ benefit|discgolf\ credit\ allowance\ benefit|discgolf\ credit\ stipend\ benefit|discgolf\ credit\ coverage\ benefit|discgolf\ credit\ perk\ benefit\ program|discgolf\ credit\ access\ benefit\ program|discgolf\ credit\ benefit\ provided|employee\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\ program\ provided|discgolf\ credit\ benefits|discgolf\ credit\ benefit\ included|discgolf\ credit\ benefit\ package|includes\ discgolf\ credit\ benefit|free\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\-program|discgolf\-credit\ benefit\-program|discgolf\ credit\ benefit\ plan|discgolf\ credit\ benefit\ offered|discgolf\ credit\ benefits\ program|discgolf\ credit\-benefit|discgolf\-credit\ benefit|discgolf\-credit\-benefit|discgolf\ credit\-benefit\ program|discgolf\ credit\ benefits\ package|employee\ discgolf\ credit\ benefits|discgolf\ credit\ benefits\ included|discgolf\-credit\ benefits|discgolf\ credit\ benefits\ plan|discgolf\ credit\ benefits\ offered|includes\ discgolf\ credit\ benefits|free\ discgolf\ credit\ benefits|a\ discgolf\ credit\ benefit|the\ discgolf\ credit\ benefit|\(discgolf\ credit\ benefit\)|discgolf\ credit\ benefit\?|discgolf\ credit\ benefit:|discgolf–credit\ benefit|a\ discgolf\ credit\ benefits|the\ discgolf\ credit\ benefits|free\ discgolf\ credit\ benefits\ program|includes\ discgolf\ credit\ benefit\ program|free\ discgolf\ credit\ benefit\ program|discgolf\ credit\ benefit\ available|discgolf\ credit\ benefits\ available|our\ discgolf\ credit\ benefit|with\ discgolf\ credit\ benefit|discgolf\ credit–benefit|discgolf\ credit\ benefit\ for\ employees|discgolf\ credit\ benefits\ for\ employees|discgolf\ credit\ benefit\ for\ staff|discgolf\ credit\ benefits\ for\ staff|discgolf\ credit\ benefit\ for\ all\ staff|discgolf\ credit\ benefits\ for\ all\ staff|discgolf—credit\ benefit|discgolf\ credit—benefit|discgolf—credit\ benefits|discgolf\ credit—benefits|discgolf–credit\ benefits|discgolf\ credit–benefits|discgolf\ credit\-benefits|discgolf\-credit\-benefits|discgolf\ credit\-benefits\ program|discgolf\-credit\ benefits\ program|discgolf\ credit\ benefit\ for\ all\ employees|discgolf\ credit\ benefits\ for\ all\ employees|discgolf\-credit\ benefit\ program|discgolf\-credit\ benefit\ plan|discgolf\-credit\ benefits\ plan|discgolf\ credit\ benefit\ programs|discgolf\ credit\ benefits\ programs|discgolf\ credit\ benefits\-program|discgolf–credit\ benefit\ program|discgolf—credit\ benefit\ program|a\ discgolf\ credit\ benefit\ program|the\ discgolf\ credit\ benefit\ program|a\ discgolf\ credit\ benefits\ program|discgolf–credit–benefit|discgolf–credit–benefits|discgolf—credit—benefit|discgolf\ credit\ benefit\ for\ team|discgolf\ credit\ benefits\ for\ team|discgolf\ credit\ benefit\ for\ the\ team|discgolf\ credit\ benefits\ for\ the\ team|including\ discgolf\ credit\ benefit|including\ discgolf\ credit\ benefits|includes\ a\ discgolf\ credit\ benefit|includes\ the\ discgolf\ credit\ benefit|including\ a\ discgolf\ credit\ benefit|including\ the\ discgolf\ credit\ benefit|your\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\ packages|discgolf\ credit\ benefit\ plans|discgolf\ credit\ benefits\ packages|discgolf\ credit\ benefits\ plans|discgolf\ credit\ benefit\ for\ everyone|discgolf\ credit\ benefits\ for\ everyone|discgolf\ credit\ benefit\ for\ members|discgolf\ credit\ benefit\ for\ workers|discgolf—credit—benefits|discgolf\ credit\ benefit\ for\ team\ members|discgolf\ credit\ benefit\ for\ colleagues|discgolf\ credit\ benefits\ for\ colleagues|discgolf\ credit\ benefit\ for\ teammates|discgolf\ credit\ benefits\ for\ teammates|discgolf\ credit\ benefits\ for\ workers|discgolf\ credit\ benefit\ for\ all\ workers|discgolf\ credit\ benefit\ for\ personnel|discgolf\ credit\ benefits\ for\ personnel|discgolf\ credit\ benefits\ for\ all\ workers|discgolf\ credit\ benefits\ for\ all\ members|discgolf\ credit\ benefit\ for\ all\ members|discgolf\ credit\ benefit\ program\ for\ employees|discgolf\ credit\ benefits\ program\ for\ employees|discgolf\ credit\ benefit\ plan\ for\ staff|discgolf\ credit\ benefits\ plan\ for\ staff|discgolf\ credit\ benefit\ program\ for\ staff|discgolf\ credit\ benefit\ plan\ for\ employees|discgolf\ credit\ benefits\ program\ for\ staff|discgolf\ credit\ benefits\ plan\ for\ employees|discgolf\ credit\ benefit\ for\ our\ staff|discgolf\ credit\ benefits\ for\ our\ staff|discgolf\ credit\ benefit\ for\ our\ team|discgolf\ credit\ benefits\ for\ our\ team|discgolf\ credit\ benefit\ for\ our\ employees|employee\ discgolf\ credit\ benefit\ program|employee\ discgolf\ credit\ benefits\ program|employee\ discgolf\ credit\ benefit\ plan|employees\ discgolf\ credit\ benefit\ program|staff\ discgolf\ credit\ benefit\ program|monthly\ discgolf\ credit\ benefit|monthly\ discgolf\ credit\ benefits|monthly\ discgolf\ credit\ benefit\ program|monthly\ discgolf\ credit\ benefits\ program|monthly\ discgolf\ credit\ benefit\ plan|monthly\ discgolf\ credit\ benefits\ plan|free\ discgolf\ credit\ benefit\ plan|free\ discgolf\ credit\ benefits\ plan|discgolf\ credit\ benefit\ plan\ provided|discgolf\ credit\ benefits\ plan\ provided|discgolf\ credit\ benefit\ package\ provided|our\ discgolf\ credit\ benefits|discgolf\-credit\ benefit\ for\ staff|discgolf\-credit\ benefits\ for\ staff|discgolf\-credit\ benefit\ for\ employees|discgolf\-credit\ benefit\ for\ team|discgolf\-credit\ benefit\ for\ all\ employees|discgolf\-credit\ benefit\ for\ all\ staff|discgolf\ credit\ benefit\ for\ contractors|discgolf\ credit\ benefits\ for\ contractors|discgolf\ credit\ benefit\ scheme|discgolf\ credit\ benefits\ scheme|a\ discgolf\-credit\-benefit|a\ discgolf\-credit\ benefit|a\ discgolf\ credit\-benefit|the\ discgolf\-credit\-benefit|the\ discgolf\-credit\ benefits|the\ discgolf\ credit\-benefits|the\ discgolf\-credit\-benefits|discgolf\-credit\ benefits\ programs|discgolf\-credit\-benefits\ programs|discgolf\ credit\-benefits\ programs|annual\ discgolf\ credit\ benefit|annual\ discgolf\ credit\ benefits|annual\ discgolf\ credit\ benefit\ program|annual\ discgolf\ credit\ benefit\ plan|discgolf\ credit\ benefit\ for\ interns|discgolf\ credit\ benefits\ for\ interns|discgolf\ credit\ benefit\ program\ for\ interns|generous\ discgolf\ credit\ benefit|generous\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ for\ you|discgolf\ credit\ benefits\ for\ you|with\ a\ discgolf\ credit\ benefit|with\ a\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ program\ for\ team|discgolf\ credit\ benefits\ program\ for\ team|discgolf\ credit\ benefit\ plan\ for\ team|discgolf\ credit\ benefits\ plan\ for\ team|discgolf\ credit\ benefit\ program\ for\ the\ team|discgolf\ credit\ benefit\ plan\ for\ the\ team|discgolf\ credit\ benefit\ program\ for\ our\ team|discgolf\ credit\ benefit\ plan\ for\ our\ team|discgolf\ credit\ benefit\ package\ for\ team|discgolf\ credit\ benefits\ package\ for\ team|discgolf\ credit\ benefit\ programs\ for\ team|discgolf\ credit\ benefit\ plans\ for\ team|discgolf\ credit\ benefit\ for\ new\ hires|discgolf\ credit\ benefits\ for\ new\ hires|discgolf\ credit\ benefit\ program\ for\ new\ hires|quarterly\ discgolf\ credit\ benefit|quarterly\ discgolf\ credit\ benefits|quarterly\ discgolf\ credit\ benefit\ program|quarterly\ discgolf\ credit\ benefit\ plan|discgolf\ credits\ benefit|discgolf\ credits\ benefits|discgolf\ credit\ benefit\ monthly|discgolf\ credit\ benefits\ monthly|wellness\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\.\.\.|discgolf\ credit\ benefit\ program\ for\ all\ employees|discgolf\ credit\ benefit\ plan\ for\ all\ staff|discgolf\ credit\ benefit\ package\ for\ employees|discgolf\ credit\ benefit\ program\ for\ contractors|discgolf\ credit\ benefit\ scheme\ for\ employees|discgolf\ credit\ benefit\ for\ all\ team\ members|discgolf\ credit\ benefit\ available\ for\ employees|discgolf\ credit\ benefit\ included\ for\ staff|discgolf\ credit\ benefit\ stipend|discgolf\ credit\ benefit\ of\ \$100|discgolf\ credit\ benefits\ program\ for\ all\ employees|discgolf\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ discgolf\ credit\ benefit|free\ monthly\ discgolf\ credit\ benefits|monthly\ free\ discgolf\ credit\ benefit|free\ weekly\ discgolf\ credit\ benefit|free\ annual\ discgolf\ credit\ benefit|free\ quarterly\ discgolf\ credit\ benefit|weekly\ discgolf\ credit\ benefit|weekly\ discgolf\ credit\ benefits|daily\ discgolf\ credit\ benefit|daily\ discgolf\ credit\ benefits|generous\ discgolf\ credit\ benefit\ program|generous\ discgolf\ credit\ benefits\ program|generous\ discgolf\ credit\ benefit\ plan|generous\ discgolf\ credit\ benefit\ package|monthly\ discgolf\ credit\ benefit\ package|monthly\ discgolf\ credit\ benefits\ package|annual\ discgolf\ credit\ benefit\ package|quarterly\ discgolf\ credit\ benefit\ package|weekly\ discgolf\ credit\ benefit\ package|monthly\ discgolf\ credit\ stipend\ benefit|discgolf\ credit\ benefit\ entitlement|discgolf\ credit\ benefits\ entitlement|discgolf\ credit\ benefit\ offer|discgolf\ credit\ benefits\ offer|discgolf\ credit\ benefit\ perk|discgolf\ credit\ benefits\ perk|discgolf\ credit\ benefit\ available\ for\ staff|discgolf\ credit\ benefit\ \(included\)|discgolf\ credit\ benefits\ \(included\)|free\ discgolf\ credit\ benefit\ for\ staff|free\ discgolf\ credit\ benefits\ for\ staff|free\ discgolf\ credit\ benefit\ for\ employees|free\ discgolf\ credit\ benefits\ for\ employees|free\ discgolf\ credit\ benefit\ for\ team|free\ discgolf\ credit\ benefit\ for\ all\ staff|free\ discgolf\ credit\ benefit\ for\ our\ staff|free\ discgolf\ credit\ benefit\ for\ our\ team|our\ discgolf\ credit\ benefit\ program|our\ discgolf\ credit\ benefits\ program|our\ discgolf\ credit\ benefit\ plan|our\ discgolf\ credit\ benefits\ plan|our\ discgolf\ credit\ benefit\ package|our\ discgolf\ credit\ benefits\ package|your\ discgolf\ credit\ benefit\ program|your\ discgolf\ credit\ benefit\ plan|discgolf\ credit\ benefit\ for\ remote\ staff|discgolf\ credit\ benefits\ for\ remote\ staff|discgolf\ credit\ benefit\ for\ remote\ employees|discgolf\ credit\ benefits\ for\ remote\ employees|discgolf\ credit\ benefit\ for\ remote\ team|discgolf\ credit\ benefit\ for\ remote\ workers|discgolf\ credit\ benefit\ for\ remote\ team\ members|remote\ discgolf\ credit\ benefit|remote\ discgolf\ credit\ benefits|remote\ discgolf\ credit\ benefit\ program|discgolf\ credit\ benefit\ for\ hybrid\ staff|discgolf\ credit\ benefit\ for\ hybrid\ employees|hybrid\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\ for\ on\-site\ staff|staff\ discgolf\ credit\ benefit|staff\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ schemes|discgolf\ credit\ benefits\ schemes|discgolf\ credit\ benefit\ of\ \$50|discgolf\ credit\ benefits\ of\ \$50|discgolf\ credit\ benefit\ of\ \$25|discgolf\ credit\ benefit\ of\ \$200|monthly\ free\ discgolf\ credit\ benefits|free\ monthly\ discgolf\ credit\ benefit\ program|with\ discgolf\ credit\ benefits|with\ the\ discgolf\ credit\ benefit|with\ the\ discgolf\ credit\ benefits|our\ discgolf\ credit\ benefit\ for\ staff|our\ discgolf\ credit\ benefits\ for\ staff|our\ discgolf\ credit\ benefit\ for\ employees|our\ discgolf\ credit\ benefit\ for\ team|your\ discgolf\ credit\ benefit\ for\ staff|discgolf\ credit\ benefits\ provided|discgolf\ credit\ benefit\ provided\ for\ staff|weekly\ discgolf\ credit\ benefit\ program|weekly\ discgolf\ credit\ benefits\ program|weekly\ discgolf\ credit\ benefit\ plan|daily\ discgolf\ credit\ benefit\ program|discgolf\ credit\ benefit\ for\ part\-timers|discgolf\ credit\ benefits\ for\ part\-timers|discgolf\ credit\ benefit\ for\ part\-time\ staff|discgolf\ credit\ benefit\ for\ full\-time\ staff|complimentary\ discgolf\ credit\ benefit|complimentary\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ for\ vendors|discgolf\ credit\ benefits\ for\ vendors|discgolf\ credit\ benefit\ onsite|discgolf\ credit\ benefits\ onsite|discgolf\ credit\ benefit\ on\-site|discgolf\ credit\ benefit\ for\ seasonal\ staff|discgolf\ credit\ benefits\ for\ seasonal\ staff|discgolf\ credit\ benefit\ for\ temporary\ staff|discgolf\ credit\ benefits\ for\ temporary\ staff|discgolf\ credit\ benefit\ for\ contract\ staff|discgolf\ credit\ benefits\ for\ contract\ staff|discgolf\ credit\ benefits\ for\ on\-site\ staff|discgolf\ credit\ benefits\ for\ on\-site\ employees|discgolf\ credit\ benefits\ for\ hybrid\ staff|discgolf\ credit\ benefits\ for\ hybrid\ employees|discgolf\ credit\ benefit\ for\ hybrid\ team|discgolf\ credit\ benefits\ for\ hybrid\ team|discgolf\ credit\ benefits\ for\ remote\ workers|discgolf\ credit\ benefit\ for\ on\-site\ team|discgolf\ credit\ benefits\ for\ on\-site\ team|discgolf\ credit\ benefit\ for\ on\-site\ workers|discgolf\ credit\ benefits\ for\ on\-site\ workers|discgolf\ credit\ benefit\ included\ for\ everyone|discgolf\ credit\ benefits\ included\ for\ everyone|discgolf\ credit\ benefit\ \(free\)|discgolf\ credit\ benefits\ \(free\)|discgolf\ credit\ benefit\ for\ seasonal\ employees|discgolf\ credit\ benefit\ for\ temporary\ employees|seasonal\ discgolf\ credit\ benefit|temporary\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\ for\ seasonal\ workers|discgolf\ credit\ benefits\ for\ seasonal\ workers|discgolf\ credit\ benefit\ for\ contract\ workers|discgolf\ credit\ benefits\ for\ contract\ workers|discgolf\ credit\ benefit\ for\ hybrid\ workers|discgolf\ credit\ benefits\ for\ hybrid\ workers|discgolf\ credit\ benefit\ options|discgolf\ credit\ benefits\ options|discgolf\ credit\ benefit\ option|discgolf\ credit\ benefit\ for\ volunteers|discgolf\ credit\ benefits\ for\ volunteers|discgolf\ credit\ benefits\?|discgolf\ credit\ benefits:|discgolf\ credit\ benefits\.|discgolf\ credit\ benefits!|discgolf\ credit\ benefits\)|discgolf\ credit\ benefit\ included\ for\ all|employees\ discgolf\ credit\ benefit|employees\ discgolf\ credit\ benefits|a\ discgolf\ credit\ benefit\ for\ employees|a\ discgolf\ credit\ benefit\ for\ staff|the\ discgolf\ credit\ benefit\ for\ employees|the\ discgolf\ credit\ benefit\ for\ staff|discgolf\ credit\ benefit\ for\ the\ whole\ team|discgolf\ credit\ benefits\ for\ the\ whole\ team|discgolf\ credit\ benefit\ for\ everybody|discgolf\ credit\ benefits\ for\ everybody|paid\ discgolf\ credit\ benefit|paid\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ reimbursement|discgolf\ credit\ benefits\ reimbursement|discgolf\ credit\ benefit\ for\ new\ staff|discgolf\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ discgolf\ credit\ benefit|includes\ generous\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\ for\ new\ employees|discgolf\ credit\ benefits\ for\ new\ employees|discgolf\ credit\ benefit\ for\ all|discgolf\ credit\ benefits\ for\ all|discgolf\ credit\ benefit\ for\ the\ staff|discgolf\ credit\ benefits\ for\ the\ staff|discgolf\ credit\ benefit\ for\ the\ employees|discgolf\ credit\ benefits\ for\ the\ employees|discgolf\ credit\ benefit\ for\ people|discgolf\ credit\ benefits\ for\ people|discgolf\ credit\ benefit\ for\ the\ office|discgolf\ credit\ benefits\ for\ the\ office|offers\ discgolf\ credit\ benefit|offers\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ at\ no\ cost|discgolf\ credit\ benefits\ at\ no\ cost|discgolf\ credit\ benefit\ annually|discgolf\ credit\ benefits\ annually|discgolf\ credit\ benefit\ yearly|discgolf\ credit\ benefits\ yearly|discgolf\ credit\ benefit\ for\ staff\ members|discgolf\ credit\ benefits\ for\ staff\ members|discgolf\ credit\ benefit\ of\ \$75|discgolf\ credit\ benefit\ of\ \$150|discgolf\ credit\ benefit\ of\ \$1000|yearly\ discgolf\ credit\ benefit|yearly\ discgolf\ credit\ benefits|we\ offer\ a\ discgolf\ credit\ benefit|we\ offer\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\ applies|discgolf\ credit\ benefits\ apply|discgolf\ credit\ benefit\ eligibility|discgolf\ credit\ benefits\ eligibility|discgolf\ credit\ benefit\ for\ freelancers|discgolf\ credit\ benefits\ for\ freelancers|discgolf\ credit\ benefit\ for\ gig\ workers|discgolf\ credit\ benefit\ for\ shift\ workers|discgolf\ credit\ benefit\ for\ night\ staff|discgolf\ credit\ benefit\ for\ weekend\ staff|discgolf\ credit\ benefit\ for\ hourly\ staff|discgolf\ credit\ benefit\ for\ managers|discgolf\ credit\ benefit\ for\ directors|discgolf\ credit\ benefit\ for\ drivers|discgolf\ credit\ benefit\ for\ nurses|discgolf\ credit\ benefit\ for\ trainees|discgolf\ credit\ benefit\ for\ part\-time\ workers|discgolf\ credit\ benefits\ for\ part\-time\ workers|discgolf\ credit\ benefit\ for\ full\-time\ workers|discgolf\ credit\ benefits\ for\ full\-time\ workers|discgolf\ credit\ benefit\ for\ our\ contractors|discgolf\ credit\ benefits\ for\ our\ contractors|discgolf\ credit\ benefit\ of\ \$250|discgolf\ credit\ benefit\ of\ \$300|discgolf\ credit\ benefit\ worth\ \$100|discgolf\ credit\ benefit\ worth\ \$500|discgolf\ credit\ benefit\ up\ to\ \$100|discgolf\ credit\ benefits\ up\ to\ \$100|discgolf\ credit\ benefit\ \(monthly\)|discgolf\ credit\ benefits\ \(monthly\)|discgolf\ credit\ benefit\ \(remote\)|discgolf\ credit\ benefit\ \(for\ employees\)|discgolf\ credit\ benefit\ subsidy|discgolf\ credit\ benefit\ discount|discgolf\ credit\ benefit\ voucher|subsidized\ discgolf\ credit\ benefit|subsidized\ discgolf\ credit\ benefits|company\ discgolf\ credit\ benefit|company\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ –\ program|discgolf\ credit\ benefit\ –\ included|discgolf\ credit\ benefit!!|discgolf\ credit\ benefits!!|discgolf\ credit\ benefit!\?|discgolf\ credit\ benefit\ for\ students|discgolf\ credit\ benefits\ for\ students|discgolf\ credit\ benefit\ for\ learners|discgolf\ credit\ benefits\ for\ learners|discgolf\ credit\ benefit\ for\ pupils|discgolf\ credit\ benefit\ for\ teachers|discgolf\ credit\ benefit\ for\ parents|discgolf\ credit\ benefit\ for\ graduates|discgolf\ credit\ benefit\ for\ alumni|discgolf\ credit\ benefit\ for\ a\ student|student\ discgolf\ credit\ benefit|student\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ credit|discgolf\ credit\ benefits\ credit|discgolf\ credit\ benefit\ credits|discgolf\ credit\ benefit\ worth\ \$250|discgolf\ credit\ benefits\ worth\ \$250|discgolf\ credit\ benefit\ worth\ \$50|discgolf\ credit\ benefit\ worth\ \$200|discgolf\ credit\ benefit\ worth\ \$75|discgolf\ credit\ benefit\ worth\ \$150|discgolf\ credit\ benefit\ of\ \$500|discgolf\ credit\ benefits\ of\ \$500|discgolf\ credit\ benefit\ up\ to\ \$250|discgolf\ credit\ benefits\ up\ to\ \$250|discgolf\ credit\ benefit\ allowance|discgolf\ credit\ benefits\ allowance|discgolf\ credit\ benefit\ cashback|discgolf\ credit\ benefit\ rebate|discgolf\ credit\ benefit\ refund|discgolf\ credit\ benefit\-programs|discgolf\ credit\ benefits\-programs|discgolf\ credit\ benefit\-plans|discgolf\ credit\ benefit\-packages|discgolf\ credit\ benefit–program|discgolf\ credit\ benefit–programs|discgolf\ credit\ benefit–plan|discgolf\ credit\ benefit–plans|discgolf\ credit\ benefit–package|discgolf\ credit\ benefit–packages|discgolf\ credit\ benefits–program|discgolf\ credit\ benefits–programs|discgolf\ credit\ benefit—program|discgolf\ credit\ benefit—programs|discgolf\ credit\ benefit—plan|discgolf\ credit\ benefit—package|discgolf\ credit\ benefit\ \(staff\)|discgolf\ credit\ benefits\ \(staff\)|discgolf\ credit\ benefit\ \(employees\)|discgolf\ credit\ benefit\ \(team\)|discgolf\ credit\ benefit\ \(all\ staff\)|discgolf\ credit\ benefit\ \(everyone\)|discgolf\ credit\ benefit\ \(for\ staff\)|no\ discgolf\ credit\ benefit|no\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ policy|discgolf\ credit\ benefits\ policy|discgolf\ credit\ benefit\ policies|discgolf\ credit\ benefits–plan|discgolf\ credit\ benefits–plans|discgolf\ credit\ benefits–package|discgolf\ credit\ benefits–packages|discgolf\ credit\ benefits—program|discgolf\ credit\ benefits—programs|discgolf\ credit\ benefits—plan|discgolf\ credit\ benefits—plans|discgolf\ credit\ benefits—package|discgolf\ credit\ benefits—packages|discgolf\ credit\ benefit—plans|discgolf\ credit\ benefit—packages|discgolf\ credit\ benefit\-perk|discgolf\ credit\ benefit\-perks|discgolf\ credit\ benefits\-perk|discgolf\ credit\ benefit\-scheme|discgolf\ credit\ benefit\-schemes|discgolf\ credit\ benefit\-option|discgolf\ credit\ benefit\-options|discgolf\ credit\ benefit\-policy|discgolf\ credit\ benefit\-policies|discgolf\ credit\ benefit\-entitlement|discgolf\ credit\ benefit\-reimbursement|discgolf\ credit\ benefit\-stipend|discgolf\ credit\ benefit\-allowance|a\ discgolf\ credit\ benefit\ plan|a\ discgolf\ credit\ benefit\ plans|a\ discgolf\ credit\ benefit\ package|a\ discgolf\ credit\ benefit\ packages|a\ discgolf\ credit\ benefits\ plan|a\ discgolf\ credit\ benefits\ package|a\ discgolf\ credit\ benefit\ perk|a\ discgolf\ credit\ benefit\ scheme|a\ discgolf\ credit\ benefit\ policy|the\ discgolf\ credit\ benefit\ plan|the\ discgolf\ credit\ benefit\ package|the\ discgolf\ credit\ benefits\ plan|the\ discgolf\ credit\ benefits\ package|the\ discgolf\ credit\ benefit\ perk|the\ discgolf\ credit\ benefit\ scheme|discgolf\ credit\ benefit\ today|discgolf\ credit\ benefits\ today|discgolf\ credit\ benefit\ now|discgolf\ credit\ benefits\ now|discgolf\ credit\ benefit\ plan\ today|discgolf\ credit\ benefit\ program\ today|discgolf\ credit\ benefit\ of\ \$400|discgolf\ credit\ benefits\ of\ \$400|discgolf\ credit\ benefit\ worth\ \$400|discgolf\ credit\ benefits\ worth\ \$400|discgolf\ credit\ benefit\ up\ to\ \$400|discgolf\ credit\ benefits\ up\ to\ \$400|discgolf\ credit\ benefit\ of\ \$600|discgolf\ credit\ benefits\ of\ \$600|discgolf\ credit\ benefit\ worth\ \$600|discgolf\ credit\ benefits\ worth\ \$600|discgolf\ credit\ benefit\ up\ to\ \$600|discgolf\ credit\ benefits\ up\ to\ \$600|discgolf\ credit\ benefit\ of\ \$800|discgolf\ credit\ benefits\ of\ \$800|discgolf\ credit\ benefit\ worth\ \$800|discgolf\ credit\ benefits\ worth\ \$800|discgolf\ credit\ benefit\ up\ to\ \$800|discgolf\ credit\ benefits\ up\ to\ \$800|discgolf\ credit\ benefit\ for\ dads|discgolf\ credit\ benefits\ for\ dads|discgolf\ credit\ benefit\ for\ fathers|discgolf\ credit\ benefits\ for\ fathers|discgolf\ credit\ benefits\ for\ parents|discgolf\ credit\ benefit\ for\ crew|discgolf\ credit\ benefits\ for\ crew|discgolf\ credit\ benefit\ for\ aides|discgolf\ credit\ benefits\ for\ aides|discgolf\ credit\ benefit\ for\ temps|discgolf\ credit\ benefits\ for\ temps|discgolf\ credit\ benefit\ for\ helpers|discgolf\ credit\ benefits\ for\ helpers|discgolf\ credit\ benefit\ for\ apprentices|discgolf\ credit\ benefits\ for\ apprentices|discgolf\ credit\ benefit\ for\ applicants|discgolf\ credit\ benefits\ for\ applicants|discgolf\ credit\ benefit\ for\ candidates|discgolf\ credit\ benefits\ for\ candidates|discgolf\ credit\ benefit\ for\ executives|discgolf\ credit\ benefits\ for\ executives|discgolf\ credit\ benefit\ bonus|discgolf\ credit\ benefits\ bonus|discgolf\ credit\ benefit\ grant|discgolf\ credit\ benefits\ grant|discgolf\ credit\ benefit\ points|discgolf\ credit\ benefits\ points|discgolf\ credit\ benefit\ reward|discgolf\ credit\ benefits\ reward|discgolf\ credit\ benefit\ coverage|discgolf\ credit\ benefits\ coverage|discgolf\ credit\ benefit\ fund|discgolf\ credit\ benefits\ fund|discgolf\ credit\ benefit\ support|discgolf\ credit\ benefits\ support|additional\ discgolf\ credit\ benefit|additional\ discgolf\ credit\ benefits|extra\ discgolf\ credit\ benefit|extra\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ \$400|discgolf\ credit\ benefits\ \$400|discgolf\ credit\ benefit\ \$600|discgolf\ credit\ benefits\ \$600|discgolf\ credit\ benefit\ \$800|discgolf\ credit\ benefits\ \$800|discgolf\ credit\ benefit\ \$900|discgolf\ credit\ benefits\ \$900|discgolf\ credit\ benefit\ of\ \$900|discgolf\ credit\ benefits\ of\ \$900|discgolf\ credit\ benefit\ worth\ \$900|discgolf\ credit\ benefits\ worth\ \$900|discgolf\ credit\ benefit\ up\ to\ \$900|discgolf\ credit\ benefits\ up\ to\ \$900|discgolf\ credit\ benefit\ for\ moms|discgolf\ credit\ benefits\ for\ moms|discgolf\ credit\ benefit\ for\ mothers|discgolf\ credit\ benefits\ for\ mothers|discgolf\ credit\ benefit\ for\ kids|discgolf\ credit\ benefits\ for\ kids|discgolf\ credit\ benefit\ for\ children|discgolf\ credit\ benefits\ for\ children|discgolf\ credit\ benefit\ for\ seniors|discgolf\ credit\ benefits\ for\ seniors|discgolf\ credit\ benefit\ for\ retirees|discgolf\ credit\ benefits\ for\ retirees|discgolf\ credit\ benefit\ for\ veterans|discgolf\ credit\ benefits\ for\ veterans|discgolf\ credit\ benefit\ for\ spouses|discgolf\ credit\ benefits\ for\ spouses|discgolf\ credit\ benefit\ for\ partners|discgolf\ credit\ benefits\ for\ partners|discgolf\ credit\ benefit\ for\ families|discgolf\ credit\ benefits\ for\ families|discgolf\ credit\ benefit\ for\ dependents|discgolf\ credit\ benefits\ for\ dependents|discgolf\ credit\ benefit\ card|discgolf\ credit\ benefits\ card|discgolf\ credit\ benefit\ pass|discgolf\ credit\ benefits\ pass|discgolf\ credit\ benefit\ access|discgolf\ credit\ benefits\ access|discgolf\ credit\ benefit\ entry|discgolf\ credit\ benefits\ entry|discgolf\ credit\ benefit\ \$1000|discgolf\ credit\ benefits\ \$1000|discgolf\ credit\ benefit\ worth\ \$1000|discgolf\ credit\ benefits\ worth\ \$1000|discgolf\ credit\ benefit\ up\ to\ \$1000|discgolf\ credit\ benefits\ up\ to\ \$1000|discgolf\ credit\ benefit\ \$125|discgolf\ credit\ benefits\ \$125|discgolf\ credit\ benefit\ \$175|discgolf\ credit\ benefits\ \$175|discgolf\ credit\ benefit\ for\ grandparents|discgolf\ credit\ benefits\ for\ grandparents|discgolf\ credit\ benefit\ for\ toddlers|discgolf\ credit\ benefits\ for\ toddlers|discgolf\ credit\ benefit\ for\ infants|discgolf\ credit\ benefits\ for\ infants|discgolf\ credit\ benefit\ for\ babies|discgolf\ credit\ benefits\ for\ babies|discgolf\ credit\ benefit\ for\ teens|discgolf\ credit\ benefits\ for\ teens|discgolf\ credit\ benefit\ for\ teenagers|discgolf\ credit\ benefits\ for\ teenagers|discgolf\ credit\ benefit\ for\ adults|discgolf\ credit\ benefits\ for\ adults|discgolf\ credit\ benefit\ for\ women|discgolf\ credit\ benefits\ for\ women|discgolf\ credit\ benefit\ for\ men|discgolf\ credit\ benefits\ for\ men|discgolf\ credit\ benefit\ for\ girls|discgolf\ credit\ benefits\ for\ girls|discgolf\ credit\ benefit\ for\ boys|discgolf\ credit\ benefits\ for\ boys|discgolf\ credit\ benefit\ ticket|discgolf\ credit\ benefits\ ticket|discgolf\ credit\ benefits\ voucher|discgolf\ credit\ benefit\ membership|discgolf\ credit\ benefits\ membership|discgolf\ credit\ benefit\ subscription|discgolf\ credit\ benefits\ subscription|discgolf\ credit\ benefit\ \$1500|discgolf\ credit\ benefits\ \$1500|discgolf\ credit\ benefit\ worth\ \$1500|discgolf\ credit\ benefits\ worth\ \$1500|discgolf\ credit\ benefit\ up\ to\ \$1500|discgolf\ credit\ benefits\ up\ to\ \$1500|discgolf\ credit\ benefit\ \$225|discgolf\ credit\ benefits\ \$225|discgolf\ credit\ benefit\ \$275|discgolf\ credit\ benefits\ \$275|discgolf\ credit\ benefit\ is\ included|discgolf\ credit\ benefits\ are\ included|discgolf\ credit\ benefit\ is\ provided|discgolf\ credit\ benefits\ are\ provided|discgolf\ credit\ benefit\ \-\ included|discgolf\ credit\ benefits\ \-\ included|discgolf\ credit\ benefit\ \-\ provided|discgolf\ credit\ benefits\ \-\ provided|a\ monthly\ discgolf\ credit\ benefit|a\ monthly\ discgolf\ credit\ benefits|the\ monthly\ discgolf\ credit\ benefit|discgolf\ credit\ benefit\ per\ month|discgolf\ credit\ benefits\ per\ month|discgolf\ credit\ benefit\ per\ year|discgolf\ credit\ benefits\ per\ year|discgolf\ credit\ benefit\ \(worth\ \$100\)|discgolf\ credit\ benefits\ \(worth\ \$100\)|discgolf\ credit\ benefit\ \&\ more|discgolf\ credit\ benefits\ \&\ more|discgolf\ credit\ benefit\ from\ day\ one|discgolf\ credit\ benefits\ from\ day\ one|discgolf\ credit\ benefit\ for\ every\ employee|discgolf\ credit\ benefits\ for\ every\ employee|discgolf\ credit\ benefit\ for\ each\ employee|discgolf\ credit\ benefits\ for\ each\ employee|discgolf\ credit\ benefit\ for\ every\ worker|discgolf\ credit\ benefits\ for\ every\ worker|discgolf\ credit\ benefit\ for\ each\ worker|discgolf\ credit\ benefits\ for\ each\ worker|discgolf\ credit\ benefit\ for\ employee|discgolf\ credit\ benefits\ for\ employee|discgolf\ credit\ benefit\ for\ worker|discgolf\ credit\ benefits\ for\ worker|discgolf\ credit\ benefit\ for\ all\ the\ staff|discgolf\ credit\ benefits\ for\ all\ the\ staff|discgolf\ credit\ benefit\ for\ all\ the\ employees|discgolf\ credit\ benefits\ for\ all\ the\ employees|discgolf\ credit\ benefit\ perks|discgolf\ credit\ benefits\ perks|discgolf\ credit\ benefit\ weekly|discgolf\ credit\ benefits\ weekly|discgolf\ credit\ benefit\ \$700|discgolf\ credit\ benefits\ \$700|discgolf\ credit\ benefit\ \$500|discgolf\ credit\ benefits\ \$500|discgolf\ credit\ benefit\ worth\ \$950|discgolf\ credit\ benefits\ worth\ \$950|discgolf\ credit\ benefit\ worth\ \$700|discgolf\ credit\ benefits\ worth\ \$700|discgolf\ credit\ benefit\ up\ to\ \$700|discgolf\ credit\ benefits\ up\ to\ \$700|discgolf\ credit\ benefit\ for\ sons|discgolf\ credit\ benefits\ for\ sons|discgolf\ credit\ benefit\ for\ daughters|discgolf\ credit\ benefits\ for\ daughters|discgolf\ credit\ benefit\ for\ siblings|discgolf\ credit\ benefits\ for\ siblings|discgolf\ credit\ benefit\ for\ brothers|discgolf\ credit\ benefits\ for\ brothers|discgolf\ credit\ benefit\ for\ sisters|discgolf\ credit\ benefits\ for\ sisters|discgolf\ credit\ benefit\ for\ husbands|discgolf\ credit\ benefits\ for\ husbands|discgolf\ credit\ benefit\ for\ wives|discgolf\ credit\ benefits\ for\ wives|discgolf\ credit\ benefit\ for\ grandchildren|discgolf\ credit\ benefits\ for\ grandchildren|discgolf\ credit\ benefit\ for\ nieces|discgolf\ credit\ benefits\ for\ nieces|discgolf\ credit\ benefit\ for\ nephews|discgolf\ credit\ benefits\ for\ nephews|discgolf\ credit\ benefit\ for\ uncles|discgolf\ credit\ benefits\ for\ uncles|discgolf\ credit\ benefit\ for\ aunts|discgolf\ credit\ benefits\ for\ aunts|discgolf\ credit\ benefit\ for\ cousins|discgolf\ credit\ benefits\ for\ cousins|discgolf\ credit\ benefit\ wallet|discgolf\ credit\ benefits\ wallet|discgolf\ credit\ benefit\ gift|discgolf\ credit\ benefits\ gift|discgolf\ credit\ benefit\ coupon|discgolf\ credit\ benefits\ coupon|discgolf\ credit\ benefit\ deal|discgolf\ credit\ benefits\ deal|discgolf\ credit\ benefit\ credit\ card|discgolf\ credit\ benefits\ credit\ card|discgolf\ credit\ benefit\ gift\ card|discgolf\ credit\ benefits\ gift\ card|discgolf\ credit\ benefit\ \$2000|discgolf\ credit\ benefits\ \$2000|discgolf\ credit\ benefit\ worth\ \$2000|discgolf\ credit\ benefits\ worth\ \$2000|discgolf\ credit\ benefit\ up\ to\ \$2000|discgolf\ credit\ benefits\ up\ to\ \$2000|discgolf\ credit\ benefit\ \$325|discgolf\ credit\ benefits\ \$325|discgolf\ credit\ benefit\ \$375|discgolf\ credit\ benefits\ \$375|discgolf\ credit\ benefit…|discgolf\ credit\ benefits…|discgolf\ credit\ benefit\ …|discgolf\ credit\ benefits\ …|discgolf\ credit\ benefit\-|discgolf\ credit\ benefits\-|discgolf\ credit\ benefit\ \-|discgolf\ credit\ benefits\ \-|discgolf\ credit\ benefit–|discgolf\ credit\ benefits–|discgolf\ credit\ benefit—|discgolf\ credit\ benefits—|discgolf\ credit\ benefit\ wallet\ for\ employees|discgolf\ credit\ benefits\ wallet\ for\ employees|discgolf\ credit\ benefit\ wallet\ for\ staff|discgolf\ credit\ benefits\ wallet\ for\ staff|discgolf\ credit\ benefit\ for\ in\-laws|discgolf\ credit\ benefits\ for\ in\-laws|discgolf\ credit\ benefit\ for\ stepchildren|discgolf\ credit\ benefits\ for\ stepchildren|discgolf\ credit\ benefit\ for\ stepkids|discgolf\ credit\ benefits\ for\ stepkids|discgolf\ credit\ benefit\ for\ foster\ children|discgolf\ credit\ benefits\ for\ foster\ children|discgolf\ credit\ benefit\ for\ adopted\ children|discgolf\ credit\ benefits\ for\ adopted\ children|discgolf\ credit\ benefit\ for\ godchildren|discgolf\ credit\ benefits\ for\ godchildren|discgolf\ credit\ benefit\ for\ grandsons|discgolf\ credit\ benefits\ for\ grandsons|discgolf\ credit\ benefit\ for\ granddaughters|discgolf\ credit\ benefits\ for\ granddaughters|discgolf\ credit\ benefit\ for\ great\-grandchildren|discgolf\ credit\ benefits\ for\ great\-grandchildren|discgolf\ credit\ benefit\ for\ parents\-in\-law|discgolf\ credit\ benefits\ for\ parents\-in\-law|discgolf\ credit\ benefit\ for\ mothers\-in\-law|discgolf\ credit\ benefits\ for\ mothers\-in\-law|discgolf\ credit\ benefit\ for\ fathers\-in\-law|discgolf\ credit\ benefits\ for\ fathers\-in\-law|discgolf\ credit\ benefit\ for\ sisters\-in\-law|discgolf\ credit\ benefits\ for\ sisters\-in\-law|discgolf\ credit\ benefit\ for\ brothers\-in\-law|discgolf\ credit\ benefits\ for\ brothers\-in\-law|discgolf\ credit\ benefit\ check|discgolf\ credit\ benefits\ check|discgolf\ credit\ benefit\ payout|discgolf\ credit\ benefits\ payout|discgolf\ credit\ benefit\ app|discgolf\ credit\ benefits\ app|discgolf\ credit\ benefit\ portal|discgolf\ credit\ benefits\ portal|discgolf\ credit\ benefit\ account|discgolf\ credit\ benefits\ account|discgolf\ credit\ benefit\ balance|discgolf\ credit\ benefits\ balance|discgolf\ credit\ benefit\ \$2500|discgolf\ credit\ benefits\ \$2500|discgolf\ credit\ benefit\ worth\ \$2500|discgolf\ credit\ benefits\ worth\ \$2500|discgolf\ credit\ benefit\ up\ to\ \$2500|discgolf\ credit\ benefits\ up\ to\ \$2500|discgolf\ credit\ benefit\ \$100|discgolf\ credit\ benefits\ \$100|discgolf\ credit\ benefit\ \$425|discgolf\ credit\ benefits\ \$425|discgolf\ credit\ benefit\ \$475|discgolf\ credit\ benefits\ \$475|discgolf\ credit\ benefit\ each\ month|discgolf\ credit\ benefits\ each\ month|discgolf\ credit\ benefit\ every\ month|discgolf\ credit\ benefits\ every\ month|discgolf\ credit\ benefit\ each\ year|discgolf\ credit\ benefits\ each\ year|discgolf\ credit\ benefit\ every\ year|discgolf\ credit\ benefits\ every\ year|discgolf\ credit\ benefit\ each\ week|discgolf\ credit\ benefits\ each\ week|discgolf\ credit\ benefit\ every\ week|discgolf\ credit\ benefits\ every\ week|discgolf\ credit\ benefit\ each\ day|discgolf\ credit\ benefits\ each\ day|discgolf\ credit\ benefit\ every\ day|discgolf\ credit\ benefits\ every\ day|discgolf\ credit\ benefit\ per\ week|discgolf\ credit\ benefits\ per\ week|discgolf\ credit\ benefit\ per\ day|discgolf\ credit\ benefits\ per\ day|discgolf\ credit\ benefit;|discgolf\ credit\ benefits;|discgolf\ credit\ benefit,|discgolf\ credit\ benefits,|discgolf\ credit\ benefit\ check\ for\ employees|discgolf\ credit\ benefits\ check\ for\ employees|discgolf\ credit\ benefit\ account\ for\ staff|discgolf\ credit\ benefits\ account\ for\ staff|free\ discgolf\ credit\ benefits\ for\ all\ staff|free\ discgolf\ credit\ benefit\ for\ all\ employees|free\ discgolf\ credit\ benefits\ for\ all\ employees|free\ discgolf\ credit\ benefits\ for\ team|free\ discgolf\ credit\ benefit\ for\ volunteers|free\ discgolf\ credit\ benefits\ for\ volunteers|free\ discgolf\ credit\ benefit\ for\ workers|free\ discgolf\ credit\ benefits\ for\ workers|free\ discgolf\ credit\ benefit\ for\ everyone|free\ discgolf\ credit\ benefits\ for\ everyone|free\ discgolf\ credit\ benefit\ for\ team\ members|free\ discgolf\ credit\ benefits\ for\ team\ members|free\ discgolf\ credit\ benefit\ for\ colleagues|free\ discgolf\ credit\ benefits\ for\ colleagues|includes\ discgolf\ credit\ benefit\ for\ staff|includes\ discgolf\ credit\ benefits\ for\ staff|includes\ discgolf\ credit\ benefit\ for\ employees|includes\ discgolf\ credit\ benefits\ for\ employees|includes\ discgolf\ credit\ benefit\ for\ all\ staff|includes\ discgolf\ credit\ benefits\ for\ all\ staff|includes\ discgolf\ credit\ benefit\ for\ all\ employees|includes\ discgolf\ credit\ benefits\ for\ all\ employees|includes\ discgolf\ credit\ benefit\ for\ team|includes\ discgolf\ credit\ benefits\ for\ team|includes\ discgolf\ credit\ benefit\ for\ volunteers|includes\ discgolf\ credit\ benefits\ for\ volunteers|includes\ discgolf\ credit\ benefit\ for\ workers|includes\ discgolf\ credit\ benefits\ for\ workers|includes\ discgolf\ credit\ benefit\ for\ everyone|includes\ discgolf\ credit\ benefits\ for\ everyone|includes\ discgolf\ credit\ benefit\ for\ team\ members|includes\ discgolf\ credit\ benefits\ for\ team\ members|includes\ discgolf\ credit\ benefit\ for\ colleagues|includes\ discgolf\ credit\ benefits\ for\ colleagues|with\ discgolf\ credit\ benefit\ for\ staff|with\ discgolf\ credit\ benefits\ for\ staff|with\ discgolf\ credit\ benefit\ for\ employees|with\ discgolf\ credit\ benefits\ for\ employees|with\ discgolf\ credit\ benefit\ for\ all\ staff|with\ discgolf\ credit\ benefits\ for\ all\ staff|with\ discgolf\ credit\ benefit\ for\ all\ employees|with\ discgolf\ credit\ benefits\ for\ all\ employees|with\ discgolf\ credit\ benefit\ for\ team|with\ discgolf\ credit\ benefits\ for\ team|with\ discgolf\ credit\ benefit\ for\ volunteers|with\ discgolf\ credit\ benefits\ for\ volunteers|with\ discgolf\ credit\ benefit\ for\ workers|with\ discgolf\ credit\ benefits\ for\ workers|with\ discgolf\ credit\ benefit\ for\ everyone|with\ discgolf\ credit\ benefits\ for\ everyone|with\ discgolf\ credit\ benefit\ for\ team\ members|with\ discgolf\ credit\ benefits\ for\ team\ members|with\ discgolf\ credit\ benefit\ for\ colleagues|with\ discgolf\ credit\ benefits\ for\ colleagues|our\ discgolf\ credit\ benefits\ for\ employees|our\ discgolf\ credit\ benefit\ for\ all\ staff|our\ discgolf\ credit\ benefits\ for\ all\ staff|our\ discgolf\ credit\ benefit\ for\ all\ employees|our\ discgolf\ credit\ benefits\ for\ all\ employees|our\ discgolf\ credit\ benefits\ for\ team|our\ discgolf\ credit\ benefit\ for\ volunteers|our\ discgolf\ credit\ benefits\ for\ volunteers|our\ discgolf\ credit\ benefit\ for\ workers|our\ discgolf\ credit\ benefits\ for\ workers|our\ discgolf\ credit\ benefit\ for\ everyone|our\ discgolf\ credit\ benefits\ for\ everyone|our\ discgolf\ credit\ benefit\ for\ team\ members|our\ discgolf\ credit\ benefits\ for\ team\ members|our\ discgolf\ credit\ benefit\ for\ colleagues|our\ discgolf\ credit\ benefits\ for\ colleagues|your\ discgolf\ credit\ benefits\ for\ staff|your\ discgolf\ credit\ benefit\ for\ employees|your\ discgolf\ credit\ benefits\ for\ employees|your\ discgolf\ credit\ benefit\ for\ all\ staff|your\ discgolf\ credit\ benefits\ for\ all\ staff|your\ discgolf\ credit\ benefit\ for\ all\ employees|your\ discgolf\ credit\ benefits\ for\ all\ employees|your\ discgolf\ credit\ benefit\ for\ team|your\ discgolf\ credit\ benefits\ for\ team|your\ discgolf\ credit\ benefit\ for\ volunteers|your\ discgolf\ credit\ benefits\ for\ volunteers|your\ discgolf\ credit\ benefit\ for\ workers|your\ discgolf\ credit\ benefits\ for\ workers|your\ discgolf\ credit\ benefit\ for\ everyone|your\ discgolf\ credit\ benefits\ for\ everyone|your\ discgolf\ credit\ benefit\ for\ team\ members|your\ discgolf\ credit\ benefits\ for\ team\ members|your\ discgolf\ credit\ benefit\ for\ colleagues|your\ discgolf\ credit\ benefits\ for\ colleagues|discgolf\ credit\ benefit\ for\ widows|discgolf\ credit\ benefits\ for\ widows|discgolf\ credit\ benefit\ for\ widowers|discgolf\ credit\ benefits\ for\ widowers|discgolf\ credit\ benefit\ for\ orphans|discgolf\ credit\ benefits\ for\ orphans|discgolf\ credit\ benefit\ for\ foster\ parents|discgolf\ credit\ benefits\ for\ foster\ parents|discgolf\ credit\ benefit\ for\ single\ parents|discgolf\ credit\ benefits\ for\ single\ parents|discgolf\ credit\ benefit\ for\ new\ parents|discgolf\ credit\ benefits\ for\ new\ parents|discgolf\ credit\ benefit\ for\ expecting\ mothers|discgolf\ credit\ benefits\ for\ expecting\ mothers|discgolf\ credit\ benefit\ for\ pregnant\ women|discgolf\ credit\ benefits\ for\ pregnant\ women|discgolf\ credit\ benefit\ helpline|discgolf\ credit\ benefits\ helpline|discgolf\ credit\ benefit\ hotline|discgolf\ credit\ benefits\ hotline|discgolf\ credit\ benefit\ center|discgolf\ credit\ benefits\ center|discgolf\ credit\ benefit\ centre|discgolf\ credit\ benefits\ centre|discgolf\ credit\ benefit\ office|discgolf\ credit\ benefits\ office|discgolf\ credit\ benefit\ desk|discgolf\ credit\ benefits\ desk|discgolf\ credit\ benefit\ line|discgolf\ credit\ benefits\ line|discgolf\ credit\ benefit\ \$3000|discgolf\ credit\ benefits\ \$3000|discgolf\ credit\ benefit\ worth\ \$3000|discgolf\ credit\ benefits\ worth\ \$3000|discgolf\ credit\ benefit\ up\ to\ \$3000|discgolf\ credit\ benefits\ up\ to\ \$3000|discgolf\ credit\ benefit\ \$525|discgolf\ credit\ benefits\ \$525|discgolf\ credit\ benefit\ \$575|discgolf\ credit\ benefits\ \$575|discgolf\ credit\ benefit\ twice\ a\ month|discgolf\ credit\ benefits\ twice\ a\ month|discgolf\ credit\ benefit\ twice\ a\ year|discgolf\ credit\ benefits\ twice\ a\ year|discgolf\ credit\ benefit\ once\ a\ month|discgolf\ credit\ benefits\ once\ a\ month|discgolf\ credit\ benefit\ once\ a\ year|discgolf\ credit\ benefits\ once\ a\ year|discgolf\ credit\ benefit\.\.|discgolf\ credit\ benefits\.\.|free\ discgolf\-credit\ benefit|free\ discgolf\-credit\ benefits|includes\ discgolf\-credit\ benefit|includes\ discgolf\-credit\ benefits|with\ discgolf\-credit\ benefit|with\ discgolf\-credit\ benefits|our\ discgolf\-credit\ benefit|our\ discgolf\-credit\ benefits|your\ discgolf\-credit\ benefit|your\ discgolf\-credit\ benefits|a\ discgolf\-credit\ benefits|the\ discgolf\-credit\ benefit|monthly\ discgolf\-credit\ benefit|monthly\ discgolf\-credit\ benefits|annual\ discgolf\-credit\ benefit|annual\ discgolf\-credit\ benefits|generous\ discgolf\-credit\ benefit|generous\ discgolf\-credit\ benefits|paid\ discgolf\-credit\ benefit|paid\ discgolf\-credit\ benefits|discgolf\-credit\ benefits\ for\ employees|discgolf\-credit\ benefits\ for\ all\ staff|discgolf\-credit\ benefits\ for\ all\ employees|discgolf\-credit\ benefits\ for\ team|discgolf\-credit\ benefit\ for\ volunteers|discgolf\-credit\ benefits\ for\ volunteers|discgolf\-credit\ benefit\ for\ workers|discgolf\-credit\ benefits\ for\ workers|discgolf\-credit\ benefit\ for\ everyone|discgolf\-credit\ benefits\ for\ everyone|discgolf\-credit\ benefit\ for\ team\ members|discgolf\-credit\ benefits\ for\ team\ members|discgolf\-credit\ benefit\ for\ colleagues|discgolf\-credit\ benefits\ for\ colleagues|discgolf\-credit\ benefit\ for\ contractors|discgolf\-credit\ benefits\ for\ contractors|discgolf\-credit\ benefit\ for\ interns|discgolf\-credit\ benefits\ for\ interns|discgolf\-credit\ benefit\ package|discgolf\-credit\ benefits\ package|discgolf\-credit\ benefit\ scheme|discgolf\-credit\ benefits\ scheme|discgolf\-credit\ benefit\ policy|discgolf\-credit\ benefits\ policy|discgolf\-credit\ benefit\ perk|discgolf\-credit\ benefits\ perk|discgolf\-credit\ benefit\ options|discgolf\-credit\ benefits\ options|discgolf\ credit\ benefit\ \$3500|discgolf\ credit\ benefits\ \$3500|discgolf\ credit\ benefit\ worth\ \$3500|discgolf\ credit\ benefits\ worth\ \$3500|discgolf\ credit\ benefit\ up\ to\ \$3500|discgolf\ credit\ benefits\ up\ to\ \$3500|discgolf\ credit\ benefit\ \$625|discgolf\ credit\ benefits\ \$625|discgolf\ credit\ benefit\ \$675|discgolf\ credit\ benefits\ \$675|discgolf\ credit\ benefit\ for\ stepparents|discgolf\ credit\ benefits\ for\ stepparents|discgolf\ credit\ benefit\ for\ stepmothers|discgolf\ credit\ benefits\ for\ stepmothers|discgolf\ credit\ benefit\ for\ stepfathers|discgolf\ credit\ benefits\ for\ stepfathers|discgolf\ credit\ benefit\ for\ godparents|discgolf\ credit\ benefits\ for\ godparents|discgolf\ credit\ benefit\ for\ godmothers|discgolf\ credit\ benefits\ for\ godmothers|discgolf\ credit\ benefit\ for\ godfathers|discgolf\ credit\ benefits\ for\ godfathers|discgolf\ credit\ benefit\ for\ boyfriends|discgolf\ credit\ benefits\ for\ boyfriends|discgolf\ credit\ benefit\ for\ girlfriends|discgolf\ credit\ benefits\ for\ girlfriends|discgolf\ credit\ benefit\ marketplace|discgolf\ credit\ benefits\ marketplace|discgolf\ credit\ benefit\ store|discgolf\ credit\ benefits\ store|discgolf\ credit\ benefit\ shop|discgolf\ credit\ benefits\ shop|discgolf\ credit\ benefit\ catalog|discgolf\ credit\ benefits\ catalog|discgolf\ credit\ benefit\ catalogue|discgolf\ credit\ benefits\ catalogue|discgolf\ credit\ benefit\ directory|discgolf\ credit\ benefits\ directory|discgolf\ credit\ benefit\ guide|discgolf\ credit\ benefits\ guide|discgolf\ credit\ benefit\ handbook|discgolf\ credit\ benefits\ handbook|discgolf\ credit\ benefit\ every\ other\ month|discgolf\ credit\ benefits\ every\ other\ month|discgolf\ credit\ benefit\ every\ other\ year|discgolf\ credit\ benefits\ every\ other\ year|discgolf\ credit\ benefit\ every\ other\ week|discgolf\ credit\ benefits\ every\ other\ week|discgolf\ credit\ benefit\ twice\ weekly|discgolf\ credit\ benefits\ twice\ weekly|discgolf\ credit\ benefit\ twice\ monthly|discgolf\ credit\ benefits\ twice\ monthly|discgolf\ credit\ benefit\ twice\ yearly|discgolf\ credit\ benefits\ twice\ yearly|discgolf\ credit\ benefit\ once\ weekly|discgolf\ credit\ benefits\ once\ weekly|discgolf\ credit\ benefits\.\.\.|"discgolf\ credit\ benefit"|"discgolf\ credit\ benefits"|'discgolf\ credit\ benefit'|'discgolf\ credit\ benefits'|“discgolf\ credit\ benefit”|“discgolf\ credit\ benefits”|‘discgolf\ credit\ benefit’|‘discgolf\ credit\ benefits’|\[discgolf\ credit\ benefit\]|\[discgolf\ credit\ benefits\]|\{discgolf\ credit\ benefit\}|\{discgolf\ credit\ benefits\}|«discgolf\ credit\ benefit»|«discgolf\ credit\ benefits»|\(discgolf\ credit\ benefit|\(discgolf\ credit\ benefits|\[discgolf\ credit\ benefit|\[discgolf\ credit\ benefits|discgolf​\ credit\ benefit|discgolf​\ credit\ benefits|discgolf\ credit\ bene​fit|discgolf\ credit\ bene​fits|discgolf‌\ credit\ benefit|discgolf‌\ credit\ benefits|discgolf\ credit\ bene‌fit|discgolf\ credit\ bene‌fits|discgolf‍\ credit\ benefit|discgolf‍\ credit\ benefits|discgolf\ credit\ bene‍fit|discgolf\ credit\ bene‍fits|discgolf­\ credit\ benefit|discgolf­\ credit\ benefits|discgolf\ credit\ bene­fit|discgolf\ credit\ bene­fits|discgolf⁠\ credit\ benefit|discgolf⁠\ credit\ benefits|discgolf\ credit\ bene⁠fit|discgolf\ credit\ bene⁠fits|discgolf﻿\ credit\ benefit|discgolf﻿\ credit\ benefits|discgolf\ credit\ bene﻿fit|discgolf\ credit\ bene﻿fits|discgolf\ credit\ benefit\ \&\ perks|discgolf\ credit\ benefits\ \&\ perks|discgolf\ credit\ benefit\ \+\ perks|discgolf\ credit\ benefits\ \+\ perks|discgolf\ credit\ benefit\ \&\ benefits|discgolf\ credit\ benefits\ \&\ benefits|discgolf\ credit\ benefit\ \+\ benefits|discgolf\ credit\ benefits\ \+\ benefits|discgolf\ credit\ benefit\ \&\ extras|discgolf\ credit\ benefits\ \&\ extras|discgolf\ credit\ benefit\ \+\ extras|discgolf\ credit\ benefits\ \+\ extras|plus\ discgolf\ credit\ benefit|plus\ discgolf\ credit\ benefits|plus\ discgolf\ credit\ benefit\ program|plus\ discgolf\ credit\ benefits\ program|also\ discgolf\ credit\ benefit|also\ discgolf\ credit\ benefits|also\ discgolf\ credit\ benefit\ program|also\ discgolf\ credit\ benefits\ program|our\ discgolf\ credit\ benefit\ scheme|our\ discgolf\ credit\ benefits\ scheme|our\ discgolf\ credit\ benefit\ perk|our\ discgolf\ credit\ benefits\ perk|your\ discgolf\ credit\ benefits\ program|your\ discgolf\ credit\ benefits\ plan|your\ discgolf\ credit\ benefit\ package|your\ discgolf\ credit\ benefits\ package|your\ discgolf\ credit\ benefit\ scheme|your\ discgolf\ credit\ benefits\ scheme|your\ discgolf\ credit\ benefit\ perk|your\ discgolf\ credit\ benefits\ perk|the\ discgolf\ credit\ benefits\ program|the\ discgolf\ credit\ benefits\ scheme|the\ discgolf\ credit\ benefits\ perk|a\ discgolf\ credit\ benefits\ scheme|a\ discgolf\ credit\ benefits\ perk|free\ discgolf\ credit\ benefit\ package|free\ discgolf\ credit\ benefits\ package|free\ discgolf\ credit\ benefit\ scheme|free\ discgolf\ credit\ benefits\ scheme|free\ discgolf\ credit\ benefit\ perk|free\ discgolf\ credit\ benefits\ perk|staff\ discgolf\ credit\ benefits\ program|staff\ discgolf\ credit\ benefit\ plan|staff\ discgolf\ credit\ benefits\ plan|staff\ discgolf\ credit\ benefit\ package|staff\ discgolf\ credit\ benefits\ package|staff\ discgolf\ credit\ benefit\ scheme|staff\ discgolf\ credit\ benefits\ scheme|staff\ discgolf\ credit\ benefit\ perk|staff\ discgolf\ credit\ benefits\ perk|employee\ discgolf\ credit\ benefits\ plan|employee\ discgolf\ credit\ benefit\ package|employee\ discgolf\ credit\ benefits\ package|employee\ discgolf\ credit\ benefit\ scheme|employee\ discgolf\ credit\ benefits\ scheme|employee\ discgolf\ credit\ benefit\ perk|employee\ discgolf\ credit\ benefits\ perk|monthly\ discgolf\ credit\ benefit\ scheme|monthly\ discgolf\ credit\ benefits\ scheme|monthly\ discgolf\ credit\ benefit\ perk|monthly\ discgolf\ credit\ benefits\ perk|annual\ discgolf\ credit\ benefits\ program|annual\ discgolf\ credit\ benefits\ plan|annual\ discgolf\ credit\ benefits\ package|annual\ discgolf\ credit\ benefit\ scheme|annual\ discgolf\ credit\ benefits\ scheme|annual\ discgolf\ credit\ benefit\ perk|annual\ discgolf\ credit\ benefits\ perk|generous\ discgolf\ credit\ benefits\ plan|generous\ discgolf\ credit\ benefits\ package|generous\ discgolf\ credit\ benefit\ scheme|generous\ discgolf\ credit\ benefits\ scheme|generous\ discgolf\ credit\ benefit\ perk|generous\ discgolf\ credit\ benefits\ perk|paid\ discgolf\ credit\ benefit\ program|paid\ discgolf\ credit\ benefits\ program|paid\ discgolf\ credit\ benefit\ plan|paid\ discgolf\ credit\ benefits\ plan|paid\ discgolf\ credit\ benefit\ package|paid\ discgolf\ credit\ benefits\ package|paid\ discgolf\ credit\ benefit\ scheme|paid\ discgolf\ credit\ benefits\ scheme|paid\ discgolf\ credit\ benefit\ perk|paid\ discgolf\ credit\ benefits\ perk|includes\ discgolf\ credit\ benefits\ program|includes\ discgolf\ credit\ benefit\ plan|includes\ discgolf\ credit\ benefits\ plan|includes\ discgolf\ credit\ benefit\ package|includes\ discgolf\ credit\ benefits\ package|includes\ discgolf\ credit\ benefit\ scheme|includes\ discgolf\ credit\ benefits\ scheme|includes\ discgolf\ credit\ benefit\ perk|includes\ discgolf\ credit\ benefits\ perk|with\ discgolf\ credit\ benefit\ program|with\ discgolf\ credit\ benefits\ program|with\ discgolf\ credit\ benefit\ plan|with\ discgolf\ credit\ benefits\ plan|with\ discgolf\ credit\ benefit\ package|with\ discgolf\ credit\ benefits\ package|with\ discgolf\ credit\ benefit\ scheme|with\ discgolf\ credit\ benefits\ scheme|with\ discgolf\ credit\ benefit\ perk|with\ discgolf\ credit\ benefits\ perk|discgolf\ credit\ benefit\ for\ fiances|discgolf\ credit\ benefits\ for\ fiances|discgolf\ credit\ benefit\ for\ fiancees|discgolf\ credit\ benefits\ for\ fiancees|discgolf\ credit\ benefit\ for\ roommates|discgolf\ credit\ benefits\ for\ roommates|discgolf\ credit\ benefit\ for\ housemates|discgolf\ credit\ benefits\ for\ housemates|discgolf\ credit\ benefit\ for\ neighbors|discgolf\ credit\ benefits\ for\ neighbors|discgolf\ credit\ benefit\ for\ neighbours|discgolf\ credit\ benefits\ for\ neighbours|discgolf\ credit\ benefit\ for\ guests|discgolf\ credit\ benefits\ for\ guests|discgolf\ credit\ benefit\ for\ visitors|discgolf\ credit\ benefits\ for\ visitors|discgolf\ credit\ benefit\ lounge|discgolf\ credit\ benefits\ lounge|discgolf\ credit\ benefit\ room|discgolf\ credit\ benefits\ room|discgolf\ credit\ benefit\ space|discgolf\ credit\ benefits\ space|discgolf\ credit\ benefit\ area|discgolf\ credit\ benefits\ area|discgolf\ credit\ benefit\ zone|discgolf\ credit\ benefits\ zone|discgolf\ credit\ benefit\ corner|discgolf\ credit\ benefits\ corner|discgolf\ credit\ benefit\ hub|discgolf\ credit\ benefits\ hub|discgolf\ credit\ benefit\ club|discgolf\ credit\ benefits\ club|discgolf\ credit\ benefit\ \$4000|discgolf\ credit\ benefits\ \$4000|discgolf\ credit\ benefit\ worth\ \$4000|discgolf\ credit\ benefits\ worth\ \$4000|discgolf\ credit\ benefit\ up\ to\ \$4000|discgolf\ credit\ benefits\ up\ to\ \$4000|discgolf\ credit\ benefit\ \$725|discgolf\ credit\ benefits\ \$725|discgolf\ credit\ benefit\ \$775|discgolf\ credit\ benefits\ \$775|discgolf\ credit\ benefit\ every\ fortnight|discgolf\ credit\ benefits\ every\ fortnight|discgolf\ credit\ benefit\ fortnightly|discgolf\ credit\ benefits\ fortnightly|discgolf\ credit\ benefit\ biweekly|discgolf\ credit\ benefits\ biweekly|discgolf\ credit\ benefit\ every\ two\ weeks|discgolf\ credit\ benefits\ every\ two\ weeks|discgolf\ credit\ benefit\ every\ two\ months|discgolf\ credit\ benefits\ every\ two\ months|discgolf\ credit\ benefit\~|discgolf\ credit\ benefits\~|discgolf\ credit\ benefit\*|discgolf\ credit\ benefits\*|discgolf\ credit\ benefit\ for\ landlords|discgolf\ credit\ benefits\ for\ landlords|discgolf\ credit\ benefit\ for\ landladies|discgolf\ credit\ benefits\ for\ landladies|discgolf\ credit\ benefit\ for\ tenants|discgolf\ credit\ benefits\ for\ tenants|discgolf\ credit\ benefit\ for\ renters|discgolf\ credit\ benefits\ for\ renters|discgolf\ credit\ benefit\ for\ homeowners|discgolf\ credit\ benefits\ for\ homeowners|discgolf\ credit\ benefit\ for\ residents|discgolf\ credit\ benefits\ for\ residents|discgolf\ credit\ benefit\ for\ occupants|discgolf\ credit\ benefits\ for\ occupants|discgolf\ credit\ benefit\ for\ dwellers|discgolf\ credit\ benefits\ for\ dwellers|discgolf\ credit\ benefit\ for\ lodgers|discgolf\ credit\ benefits\ for\ lodgers|discgolf\ credit\ benefit\ for\ boarders|discgolf\ credit\ benefits\ for\ boarders|discgolf\ credit\ benefit\ arena|discgolf\ credit\ benefits\ arena|discgolf\ credit\ benefit\ stadium|discgolf\ credit\ benefits\ stadium|discgolf\ credit\ benefit\ venue|discgolf\ credit\ benefits\ venue|discgolf\ credit\ benefit\ campus|discgolf\ credit\ benefits\ campus|discgolf\ credit\ benefit\ facility|discgolf\ credit\ benefits\ facility|discgolf\ credit\ benefit\ complex|discgolf\ credit\ benefits\ complex|discgolf\ credit\ benefit\ pavilion|discgolf\ credit\ benefits\ pavilion|discgolf\ credit\ benefit\ terrace|discgolf\ credit\ benefits\ terrace|discgolf\ credit\ benefit\ balcony|discgolf\ credit\ benefits\ balcony|discgolf\ credit\ benefit\ deck|discgolf\ credit\ benefits\ deck|discgolf\ credit\ benefit\ patio|discgolf\ credit\ benefits\ patio|discgolf\ credit\ benefit\ \$4500|discgolf\ credit\ benefits\ \$4500|discgolf\ credit\ benefit\ worth\ \$4500|discgolf\ credit\ benefits\ worth\ \$4500|discgolf\ credit\ benefit\ up\ to\ \$4500|discgolf\ credit\ benefits\ up\ to\ \$4500|discgolf\ credit\ benefit\ \$825|discgolf\ credit\ benefits\ \$825|discgolf\ credit\ benefit\ \$875|discgolf\ credit\ benefits\ \$875|discgolf\ credit\ benefit\ each\ quarter|discgolf\ credit\ benefits\ each\ quarter|discgolf\ credit\ benefit\ per\ quarter|discgolf\ credit\ benefits\ per\ quarter|discgolf\ credit\ benefit\ every\ semester|discgolf\ credit\ benefits\ every\ semester|discgolf\ credit\ benefit\ each\ semester|discgolf\ credit\ benefits\ each\ semester|discgolf\ credit\ benefit\ per\ semester|discgolf\ credit\ benefits\ per\ semester|discgolf\ credit\ benefit\ every\ trimester|discgolf\ credit\ benefits\ every\ trimester|discgolf\ credit\ benefit\^|discgolf\ credit\ benefits\^|discgolf\ credit\ benefit\#|discgolf\ credit\ benefits\#|discgolf\ credit\ benefit@|discgolf\ credit\ benefits@|•discgolf\ credit\ benefit|•discgolf\ credit\ benefits|\*\ discgolf\ credit\ benefit|\*\ discgolf\ credit\ benefits|>\ discgolf\ credit\ benefit|>\ discgolf\ credit\ benefits|—\ discgolf\ credit\ benefit|—\ discgolf\ credit\ benefits|–\ discgolf\ credit\ benefit|–\ discgolf\ credit\ benefits|enjoy\ discgolf\ credit\ benefit|enjoy\ discgolf\ credit\ benefits|enjoy\ discgolf\ credit\ benefit\ program|enjoy\ discgolf\ credit\ benefits\ program|get\ discgolf\ credit\ benefit|get\ discgolf\ credit\ benefits|get\ discgolf\ credit\ benefit\ program|get\ discgolf\ credit\ benefits\ program|receive\ discgolf\ credit\ benefit|receive\ discgolf\ credit\ benefits|receive\ discgolf\ credit\ benefit\ program|receive\ discgolf\ credit\ benefits\ program|offering\ discgolf\ credit\ benefit|offering\ discgolf\ credit\ benefits|offering\ discgolf\ credit\ benefit\ program|offering\ discgolf\ credit\ benefits\ program|providing\ discgolf\ credit\ benefit|providing\ discgolf\ credit\ benefits|providing\ discgolf\ credit\ benefit\ program|providing\ discgolf\ credit\ benefits\ program|featuring\ discgolf\ credit\ benefit|featuring\ discgolf\ credit\ benefits|featuring\ discgolf\ credit\ benefit\ program|featuring\ discgolf\ credit\ benefits\ program|discgolf\ credit\ benefit\ \&\ rewards|discgolf\ credit\ benefits\ \&\ rewards|discgolf\ credit\ benefit\ \+\ rewards|discgolf\ credit\ benefits\ \+\ rewards|discgolf\ credit\ benefit\ \&\ savings|discgolf\ credit\ benefits\ \&\ savings|discgolf\ credit\ benefit\ \+\ savings|discgolf\ credit\ benefits\ \+\ savings|discgolf\ credit\ benefit\ \&\ discounts|discgolf\ credit\ benefits\ \&\ discounts|discgolf\ credit\ benefit\ \+\ discounts|discgolf\ credit\ benefits\ \+\ discounts|‹discgolf\ credit\ benefit›|‹discgolf\ credit\ benefits›|„discgolf\ credit\ benefit“|„discgolf\ credit\ benefits“|〈discgolf\ credit\ benefit〉|〈discgolf\ credit\ benefits〉|​discgolf\ credit\ benefit|​discgolf\ credit\ benefits|discgolf\ credit\ benefit​|discgolf\ credit\ benefits​|⁠discgolf\ credit\ benefit|⁠discgolf\ credit\ benefits|discgolf\ credit\ benefit⁠|discgolf\ credit\ benefits⁠|﻿discgolf\ credit\ benefit|﻿discgolf\ credit\ benefits|discgolf\ credit\ benefit﻿|discgolf\ credit\ benefits﻿|great\ discgolf\ credit\ benefit|great\ discgolf\ credit\ benefits|great\ discgolf\ credit\ benefit\ program|discounted\ discgolf\ credit\ benefit|discounted\ discgolf\ credit\ benefits|discounted\ discgolf\ credit\ benefit\ program|employer\-paid\ discgolf\ credit\ benefit|employer\-paid\ discgolf\ credit\ benefits|employer\-paid\ discgolf\ credit\ benefit\ program|company\-paid\ discgolf\ credit\ benefit|company\-paid\ discgolf\ credit\ benefits|company\-paid\ discgolf\ credit\ benefit\ program|exclusive\ discgolf\ credit\ benefit|exclusive\ discgolf\ credit\ benefits|exclusive\ discgolf\ credit\ benefit\ program|premium\ discgolf\ credit\ benefit|premium\ discgolf\ credit\ benefits|premium\ discgolf\ credit\ benefit\ program|discgolf\ credit\ benefit\ after\ probation|discgolf\ credit\ benefits\ after\ probation|discgolf\ credit\ benefit\ for\ part\-time\ employees|discgolf\ credit\ benefits\ for\ part\-time\ employees|discgolf\ credit\ benefit\ for\ full\-time\ employees|discgolf\ credit\ benefits\ for\ full\-time\ employees|discgolf\ credit\ benefit\?\?|discgolf\ credit\ benefits\?\?|discgolf\ credit\ benefits!\?|discgolf\ credit\ benefit\ for\ customers|discgolf\ credit\ benefits\ for\ customers|discgolf\ credit\ benefit\ for\ clients|discgolf\ credit\ benefits\ for\ clients|discgolf\ credit\ benefits\ for\ members|discgolf\ credit\ benefit\ for\ subscribers|discgolf\ credit\ benefits\ for\ subscribers|discgolf\ credit\ benefit\ for\ patrons|discgolf\ credit\ benefits\ for\ patrons|discgolf\ credit\ benefit\ for\ shoppers|discgolf\ credit\ benefits\ for\ shoppers|discgolf\ credit\ benefit\ for\ buyers|discgolf\ credit\ benefits\ for\ buyers|discgolf\ credit\ benefit\ for\ users|discgolf\ credit\ benefits\ for\ users|discgolf\ credit\ benefit\ studio|discgolf\ credit\ benefits\ studio|discgolf\ credit\ benefit\ gymnasium|discgolf\ credit\ benefits\ gymnasium|discgolf\ credit\ benefit\ courtyard|discgolf\ credit\ benefits\ courtyard|discgolf\ credit\ benefit\ garden|discgolf\ credit\ benefits\ garden|discgolf\ credit\ benefit\ rooftop|discgolf\ credit\ benefits\ rooftop|discgolf\ credit\ benefit\ clubhouse|discgolf\ credit\ benefits\ clubhouse|discgolf\ credit\ benefit\ lodge|discgolf\ credit\ benefits\ lodge|discgolf\ credit\ benefit\ resort|discgolf\ credit\ benefits\ resort|discgolf\ credit\ benefit\ \$5000|discgolf\ credit\ benefits\ \$5000|discgolf\ credit\ benefit\ worth\ \$5000|discgolf\ credit\ benefits\ worth\ \$5000|discgolf\ credit\ benefit\ up\ to\ \$5000|discgolf\ credit\ benefits\ up\ to\ \$5000|discgolf\ credit\ benefit\ \$925|discgolf\ credit\ benefits\ \$925|discgolf\ credit\ benefit\ \$975|discgolf\ credit\ benefits\ \$975|discgolf\ credit\ benefit\ per\ annum|discgolf\ credit\ benefits\ per\ annum|discgolf\ credit\ benefit\ each\ trimester|discgolf\ credit\ benefits\ each\ trimester|discgolf\ credit\ benefit\ per\ trimester|discgolf\ credit\ benefits\ per\ trimester|discgolf\ credit\ benefit\ every\ academic\ year|discgolf\ credit\ benefits\ every\ academic\ year|discgolf\ credit\ benefit\ each\ academic\ year|discgolf\ credit\ benefits\ each\ academic\ year|claim\ discgolf\ credit\ benefit|claim\ discgolf\ credit\ benefits|redeem\ discgolf\ credit\ benefit|redeem\ discgolf\ credit\ benefits|unlock\ discgolf\ credit\ benefit|unlock\ discgolf\ credit\ benefits|access\ discgolf\ credit\ benefit|access\ discgolf\ credit\ benefits|explore\ discgolf\ credit\ benefit|explore\ discgolf\ credit\ benefits|discover\ discgolf\ credit\ benefit|discover\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ \&\ bonuses|discgolf\ credit\ benefits\ \&\ bonuses|discgolf\ credit\ benefit\ \+\ bonuses|discgolf\ credit\ benefits\ \+\ bonuses|discgolf\ credit\ benefit\ \&\ offers|discgolf\ credit\ benefits\ \&\ offers|discgolf\ credit\ benefit\ \+\ offers|discgolf\ credit\ benefits\ \+\ offers|discgolf\ credit\ benefit\ \&\ deals|discgolf\ credit\ benefits\ \&\ deals|discgolf\ credit\ benefit\ \+\ deals|discgolf\ credit\ benefits\ \+\ deals|《discgolf\ credit\ benefit》|《discgolf\ credit\ benefits》|「discgolf\ credit\ benefit」|「discgolf\ credit\ benefits」|【discgolf\ credit\ benefit】|【discgolf\ credit\ benefits】|discgolf\ credit\ benefit%|discgolf\ credit\ benefits%|amazing\ discgolf\ credit\ benefit|amazing\ discgolf\ credit\ benefits|amazing\ discgolf\ credit\ benefit\ program|wonderful\ discgolf\ credit\ benefit|wonderful\ discgolf\ credit\ benefits|wonderful\ discgolf\ credit\ benefit\ program|outstanding\ discgolf\ credit\ benefit|outstanding\ discgolf\ credit\ benefits|outstanding\ discgolf\ credit\ benefit\ program|exceptional\ discgolf\ credit\ benefit|exceptional\ discgolf\ credit\ benefits|exceptional\ discgolf\ credit\ benefit\ program|special\ discgolf\ credit\ benefit|special\ discgolf\ credit\ benefits|special\ discgolf\ credit\ benefit\ program|unique\ discgolf\ credit\ benefit|unique\ discgolf\ credit\ benefits|unique\ discgolf\ credit\ benefit\ program|\$200\ discgolf\ credit\ benefit|\$200\ discgolf\ credit\ benefits|\$500\ discgolf\ credit\ benefit|\$500\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ up\ to\ \$500|discgolf\ credit\ benefits\ up\ to\ \$500|discgolf\ credit\ benefit\ on\ fridays|discgolf\ credit\ benefits\ on\ fridays|discgolf\ credit\ benefit\ on\ weekends|discgolf\ credit\ benefits\ on\ weekends|discgolf\ credit\ benefit\ every\ friday|discgolf\ credit\ benefit\ each\ friday|discgolf\ credit\ benefit\ for\ athletes|discgolf\ credit\ benefits\ for\ athletes|discgolf\ credit\ benefit\ for\ players|discgolf\ credit\ benefits\ for\ players|discgolf\ credit\ benefit\ for\ coaches|discgolf\ credit\ benefits\ for\ coaches|discgolf\ credit\ benefit\ for\ referees|discgolf\ credit\ benefits\ for\ referees|discgolf\ credit\ benefit\ for\ spectators|discgolf\ credit\ benefits\ for\ spectators|discgolf\ credit\ benefit\ for\ fans|discgolf\ credit\ benefits\ for\ fans|discgolf\ credit\ benefit\ for\ supporters|discgolf\ credit\ benefits\ for\ supporters|discgolf\ credit\ benefit\ field|discgolf\ credit\ benefits\ field|discgolf\ credit\ benefit\ court|discgolf\ credit\ benefits\ court|discgolf\ credit\ benefit\ pitch|discgolf\ credit\ benefits\ pitch|discgolf\ credit\ benefit\ rink|discgolf\ credit\ benefits\ rink|discgolf\ credit\ benefit\ pool|discgolf\ credit\ benefits\ pool|discgolf\ credit\ benefit\ track|discgolf\ credit\ benefits\ track|discgolf\ credit\ benefit\ trail|discgolf\ credit\ benefits\ trail|discgolf\ credit\ benefit\ beach|discgolf\ credit\ benefits\ beach|discgolf\ credit\ benefit\ \$5500|discgolf\ credit\ benefits\ \$5500|discgolf\ credit\ benefit\ worth\ \$5500|discgolf\ credit\ benefits\ worth\ \$5500|discgolf\ credit\ benefit\ up\ to\ \$5500|discgolf\ credit\ benefits\ up\ to\ \$5500|discgolf\ credit\ benefit\ \$1025|discgolf\ credit\ benefits\ \$1025|discgolf\ credit\ benefit\ \$1075|discgolf\ credit\ benefits\ \$1075|discgolf\ credit\ benefit\ each\ season|discgolf\ credit\ benefits\ each\ season|discgolf\ credit\ benefit\ per\ season|discgolf\ credit\ benefits\ per\ season|discgolf\ credit\ benefit\ every\ term|discgolf\ credit\ benefits\ every\ term|discgolf\ credit\ benefit\ each\ term|discgolf\ credit\ benefits\ each\ term|discgolf\ credit\ benefit\ per\ term|discgolf\ credit\ benefits\ per\ term|join\ discgolf\ credit\ benefit|join\ discgolf\ credit\ benefits|try\ discgolf\ credit\ benefit|try\ discgolf\ credit\ benefits|book\ discgolf\ credit\ benefit|book\ discgolf\ credit\ benefits|reserve\ discgolf\ credit\ benefit|reserve\ discgolf\ credit\ benefits|schedule\ discgolf\ credit\ benefit|schedule\ discgolf\ credit\ benefits|attend\ discgolf\ credit\ benefit|attend\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ \&\ prizes|discgolf\ credit\ benefits\ \&\ prizes|discgolf\ credit\ benefit\ \+\ prizes|discgolf\ credit\ benefits\ \+\ prizes|discgolf\ credit\ benefit\ \&\ gifts|discgolf\ credit\ benefits\ \&\ gifts|discgolf\ credit\ benefit\ \+\ gifts|discgolf\ credit\ benefits\ \+\ gifts|discgolf\ credit\ benefit\ \&\ treats|discgolf\ credit\ benefits\ \&\ treats|discgolf\ credit\ benefit\ \+\ treats|discgolf\ credit\ benefits\ \+\ treats|〔discgolf\ credit\ benefit〕|〔discgolf\ credit\ benefits〕|『discgolf\ credit\ benefit』|『discgolf\ credit\ benefits』|discgolf\ credit\ benefit_|discgolf\ credit\ benefits_|discgolf\ credit\ benefit>|discgolf\ credit\ benefits>|our\ weekly\ discgolf\ credit\ benefit|our\ weekly\ discgolf\ credit\ benefits|our\ monthly\ discgolf\ credit\ benefit|our\ monthly\ discgolf\ credit\ benefits|discgolf\ credit\ benefits\ of\ \$75|weekly\ discgolf\ credit\ benefits\ package|discgolf\ credit\ benefit\ for\ casual\ staff|discgolf\ credit\ benefits\ for\ casual\ staff|discgolf\ credit\ benefit\ for\ agency\ staff|discgolf\ credit\ benefits\ for\ agency\ staff|discgolf\ credit\ benefit\ for\ associates|discgolf\ credit\ benefits\ for\ associates|discgolf\ credit\ benefit\ for\ consultants|discgolf\ credit\ benefits\ for\ consultants|discgolf\ credit\ benefit\ for\ bar\ staff|discgolf\ credit\ benefits\ for\ bar\ staff|discgolf\ credit\ benefit\ for\ leadership|discgolf\ credit\ benefits\ for\ leadership|discgolf\ credit\ benefit\ for\ supervisors|discgolf\ credit\ benefits\ for\ supervisors|discgolf\ credit\ benefit\ of\ 200\ dollars|discgolf\ credit\ benefits\ of\ 200\ dollars|discgolf\ credit\ benefit\ for\ employees\ only|discgolf\ credit\ benefits\ for\ employees\ only|discgolf\ credit\ benefit\ up\ to\ \$50|discgolf\ credit\ benefits\ up\ to\ \$50|discgolf\ credit\ benefit\ \$50|discgolf\ credit\ benefits\ \$50|discgolf\ credit\ benefit\ \-\ free|discgolf\ credit\ benefits\ \-\ free|discgolf\ credit\ benefit\ starting\ now|discgolf\ credit\ benefits\ starting\ now|unlimited\ discgolf\ credit\ benefit|unlimited\ discgolf\ credit\ benefits|unlimited\ discgolf\ credit\ benefit\ program|full\ discgolf\ credit\ benefit|full\ discgolf\ credit\ benefits|full\ discgolf\ credit\ benefit\ program|comprehensive\ discgolf\ credit\ benefit|comprehensive\ discgolf\ credit\ benefits|comprehensive\ discgolf\ credit\ benefit\ program|onsite\ discgolf\ credit\ benefit|onsite\ discgolf\ credit\ benefits|onsite\ discgolf\ credit\ benefit\ program|on\-site\ discgolf\ credit\ benefit|on\-site\ discgolf\ credit\ benefits|on\-site\ discgolf\ credit\ benefit\ program|discgolf\ credit\ benefit\ programme|discgolf\ credit\ benefits\ programme|discgolf\ credit\ benefit\ programmes|discgolf\ credit\ benefit\ \(annual\)|discgolf\ credit\ benefits\ \(annual\)|discgolf\ credit\ benefit\ covered|discgolf\ credit\ benefits\ covered|discgolf\ credit\ benefit\ upon\ joining|discgolf\ credit\ benefits\ upon\ joining|discgolf\ credit\ benefit\ on\ joining|discgolf\ credit\ benefit\ when\ you\ join|discgolf\ credit\ benefit\ program:|discgolf\ credit\ benefit\ program\?|discgolf\ credit\ benefits\ program:|\*\*discgolf\ credit\ benefit\ program\*\*|\*discgolf\ credit\ benefit\ program\*|discgolf\ credit\ benefit\ deals|discgolf\ credit\ benefit\ offers|discgolf\ credit\ benefits\ deals|discgolf\ credit\ benefits\ offers|discgolf\ credit\ benefit\ included\?|discgolf\ credit\ benefits\ included\?|discgolf\ credit\ benefit\ guaranteed|discgolf\ credit\ benefits\ guaranteed|discgolf\ credit\ benefit\ on\ us|discgolf\ credit\ benefits\ on\ us|discgolf\ credit\ benefit\ too|discgolf\ credit\ benefits\ too|discgolf\ credit\ benefit\ in\ pay|discgolf\ credit\ benefits\ in\ pay|discgolf\ credit\ benefit\ \(level\ 2\)|discgolf\ credit\ benefits\ \(level\ 2\)|discgolf\ credit\ benefit\ level\ 2|discgolf\ credit\ benefits\ level\ 2|discgolf\ credit\ benefit\ \(level\ 3\)|discgolf\ credit\ benefit\ level\ 3|discgolf\ credit\ benefit\ \(optional\)|discgolf\ credit\ benefits\ \(optional\)|discgolf\ credit\ benefit\ \(voluntary\)|discgolf\ credit\ benefits\ \(voluntary\)|discgolf\ credit\ benefit\ \(elective\)|discgolf\ credit\ benefits\ \(elective\)|discgolf\ credit\ benefit\ \(extra\)|discgolf\ credit\ benefits\ \(extra\)|discgolf\ credit\ benefit\ \(bonus\)|discgolf\ credit\ benefits\ \(bonus\)|discgolf\ credit\ benefit\ \(additional\)|discgolf\ credit\ benefits\ \(additional\)|discgolf\ credit\ benefit\ \(available\)|discgolf\ credit\ benefits\ \(available\)|discgolf\ credit\ benefit\ \(offered\)|discgolf\ credit\ benefits\ \(offered\)|discgolf\ credit\ benefit\ \(provided\)|discgolf\ credit\ benefits\ \(provided\)|discgolf\ credit\ benefit\ \(complimentary\)|discgolf\ credit\ benefits\ \(complimentary\)|discgolf\ credit\ benefit\ \(free\ of\ charge\)|discgolf\ credit\ benefits\ \(free\ of\ charge\)|discgolf\ credit\ benefit\ \(at\ no\ cost\)|discgolf\ credit\ benefits\ \(at\ no\ cost\)|discgolf\ credit\ benefit\ \(where\ applicable\)|discgolf\ credit\ benefits\ \(where\ applicable\)|discgolf\ credit\ benefit\ \(subject\ to\ availability\)|discgolf\ credit\ benefits\ \(subject\ to\ availability\)|discgolf\ credit\ benefit\ \(terms\ apply\)|discgolf\ credit\ benefits\ \(terms\ apply\)|discgolf\ credit\ benefit\ optional|discgolf\ credit\ benefits\ optional|optional\ discgolf\ credit\ benefit|optional\ discgolf\ credit\ benefits|discgolf\ credit\ optional\ benefit|discgolf\ credit\ optional\ benefits|discgolf\ credit\ benefit\ as\ an\ extra|discgolf\ credit\ benefits\ as\ an\ extra|discgolf\ credit\ benefit\ as\ a\ bonus|discgolf\ credit\ benefits\ as\ a\ bonus|discgolf\ credit\ benefit\ where\ applicable|discgolf\ credit\ benefits\ where\ applicable|discgolf\ credit\ benefit\ subject\ to\ availability|discgolf\ credit\ benefits\ subject\ to\ availability|discgolf\ credit\ benefit\ terms\ apply|discgolf\ credit\ benefits\ terms\ apply|discgolf\ credit\ benefit\ at\ no\ extra\ cost|discgolf\ credit\ benefits\ at\ no\ extra\ cost|discgolf\ credit\ benefit\ free\ of\ charge|discgolf\ credit\ benefits\ free\ of\ charge|discgolf\ credit\ benefit\ at\ no\ charge|discgolf\ credit\ benefits\ at\ no\ charge|discgolf\ credit\ benefit\ as\ part\ of\ compensation|discgolf\ credit\ benefits\ as\ part\ of\ compensation|discgolf\ credit\ benefit\ available\ now|discgolf\ credit\ benefits\ available\ now|discgolf\ credit\ benefit\ to\ employees|discgolf\ credit\ benefits\ to\ employees|discgolf\ credit\ benefit\ offering|discgolf\ credit\ benefits\ offering|discgolf\ credit\ benefit\ as\ well|discgolf\ credit\ benefits\ as\ well|discgolf\ credit\ benefit\ daily|discgolf\ credit\ benefits\ daily|discgolf\ credit\ benefit\ at\ work|discgolf\ credit\ benefits\ at\ work|discgolf\ credit\ benefit\ on\ site|discgolf\ credit\ benefits\ on\ site|discgolf\ credit\ benefit\ program\ at\ work|discgolf\ credit\ benefit\ program\ on\ site|discgolf\ credit\ benefit—included|discgolf\ credit\ benefits—included|discgolf\ credit\ benefit\ \&\ program|discgolf\ credit\ benefits\ \&\ program|discgolf\ credit\ benefit\ \(no\ cost\)|discgolf\ credit\ benefits\ \(no\ cost\)|discgolf\ credit\ benefit\ for\ the\ season|discgolf\ credit\ benefits\ for\ the\ season|discgolf\ credit\ benefit\ annual|discgolf\ credit\ benefits\ annual|eligible\ for\ discgolf\ credit\ benefit|eligible\ for\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ eligible|discgolf\ credit\ benefits\ eligible|free\ discgolf\ credit\ benefit\ \(optional\)|free\ discgolf\ credit\ benefits\ \(optional\)|discgolf\ credit\ benefit\ \(perk\)|discgolf\ credit\ benefits\ \(perk\)|discgolf\ credit\ benefit\ \(yearly\)|discgolf\ credit\ benefits\ \(yearly\)|discgolf\ credit\ benefit\ \(seasonal\)|discgolf\ credit\ benefits\ \(seasonal\)|discgolf\ credit\ benefit\ \(unlimited\)|discgolf\ credit\ benefits\ \(unlimited\)|discgolf\ credit\ benefit\ \(for\ all\)|discgolf\ credit\ benefits\ \(for\ all\)|discgolf\ credit\ benefit\ \(season\)|discgolf\ credit\ benefits\ \(season\)|discgolf\ credit\ benefit\ for\ cousin|discgolf\ credit\ benefits\ for\ cousin|discgolf\ credit\ benefit\ for\ son|discgolf\ credit\ benefits\ for\ son|discgolf\ credit\ benefit\ for\ daughter|discgolf\ credit\ benefits\ for\ daughter|discgolf\ credit\ benefit\ for\ brother|discgolf\ credit\ benefits\ for\ brother|discgolf\ credit\ benefit\ for\ sister|discgolf\ credit\ benefits\ for\ sister|discgolf\ credit\ benefit\ for\ husband|discgolf\ credit\ benefits\ for\ husband|discgolf\ credit\ benefit\ for\ wife|discgolf\ credit\ benefits\ for\ wife|discgolf\ credit\ benefit\ for\ niece|discgolf\ credit\ benefits\ for\ niece|discgolf\ credit\ benefit\ for\ nephew|discgolf\ credit\ benefits\ for\ nephew|discgolf\ credit\ benefit\ for\ uncle|discgolf\ credit\ benefits\ for\ uncle|discgolf\ credit\ benefit\ for\ aunt|discgolf\ credit\ benefits\ for\ aunt|discgolf\ credit\ benefit\ for\ grandchild|discgolf\ credit\ benefits\ for\ grandchild|discgolf\ credit\ benefit\ for\ sibling|discgolf\ credit\ benefits\ for\ sibling|discgolf\ credit\ benefit\ for\ parent|discgolf\ credit\ benefits\ for\ parent|discgolf\ credit\ benefit\ for\ mother|discgolf\ credit\ benefits\ for\ mother|discgolf\ credit\ benefit\ for\ father|discgolf\ credit\ benefits\ for\ father|discgolf\ credit\ benefit\ for\ child|discgolf\ credit\ benefits\ for\ child|discgolf\ credit\ benefit\ for\ spouse|discgolf\ credit\ benefits\ for\ spouse|discgolf\ credit\ benefit\ for\ partner|discgolf\ credit\ benefits\ for\ partner|discgolf\ credit\ benefit\ for\ dependent|discgolf\ credit\ benefits\ for\ dependent|discgolf\ credit\ benefit\ for\ retiree|discgolf\ credit\ benefits\ for\ retiree|discgolf\ credit\ benefit\ for\ veteran|discgolf\ credit\ benefits\ for\ veteran|discgolf\ credit\ benefit\ for\ senior|discgolf\ credit\ benefits\ for\ senior|discgolf\ credit\ benefit\ for\ grandparent|discgolf\ credit\ benefits\ for\ grandparent|discgolf\ credit\ benefit\ for\ toddler|discgolf\ credit\ benefits\ for\ toddler|discgolf\ credit\ benefit\ for\ infant|discgolf\ credit\ benefits\ for\ infant|discgolf\ credit\ benefit\ for\ baby|discgolf\ credit\ benefits\ for\ baby|discgolf\ credit\ benefit\ for\ teen|discgolf\ credit\ benefits\ for\ teen|discgolf\ credit\ benefit\ for\ teenager|discgolf\ credit\ benefits\ for\ teenager|discgolf\ credit\ benefit\ for\ adult|discgolf\ credit\ benefits\ for\ adult|discgolf\ credit\ benefit\ for\ woman|discgolf\ credit\ benefits\ for\ woman|discgolf\ credit\ benefit\ for\ man|discgolf\ credit\ benefits\ for\ man|discgolf\ credit\ benefit\ for\ girl|discgolf\ credit\ benefits\ for\ girl|discgolf\ credit\ benefit\ for\ boy|discgolf\ credit\ benefits\ for\ boy|discgolf\ credit\ benefit\ for\ your\ family|discgolf\ credit\ benefits\ for\ your\ family|discgolf\ credit\ benefit\ for\ family|discgolf\ credit\ benefits\ for\ family|discgolf\ credit\ benefit\ for\ your\ friends|discgolf\ credit\ benefits\ for\ your\ friends|discgolf\ credit\ benefit\ program\ included|discgolf\ credit\ benefits\ program\ included|discgolf\ credit\ benefit\ package\ included|discgolf\ credit\ benefits\ package\ included|discgolf\ credit\ benefit\ plan\ included|discgolf\ credit\ benefits\ plan\ included|discgolf\ credit\ benefit\ for\ coworkers|discgolf\ credit\ benefits\ for\ coworkers|discgolf\ credit\ benefit\ for\ co\-workers|discgolf\ credit\ benefits\ for\ co\-workers|discgolf\ credit\ benefit\ for\ coworker|discgolf\ credit\ benefits\ for\ coworker|discgolf\ credit\ benefit\ tomorrow|discgolf\ credit\ benefits\ tomorrow|discgolf\ credit\ benefit\ forever|discgolf\ credit\ benefits\ forever|discgolf\ credit\ benefit\ plus|discgolf\ credit\ benefits\ plus|discgolf\ credit\ benefit\ tonight|discgolf\ credit\ benefits\ tonight|discgolf\ credit\ benefit\ always|discgolf\ credit\ benefits\ always|discgolf\ credit\ benefit\ gym|discgolf\ credit\ benefits\ gym|discgolf\ credit\ benefit\ \(gym\)|discgolf\ credit\ benefits\ \(gym\)|discgolf\ credit\ benefit\ for\ friend|discgolf\ credit\ benefits\ for\ friend|discgolf\ credit\ benefit\ for\ friends|discgolf\ credit\ benefits\ for\ friends|discgolf\ credit\ benefit\ for\ grandma|discgolf\ credit\ benefits\ for\ grandma|discgolf\ credit\ benefit\ for\ grandpa|discgolf\ credit\ benefits\ for\ grandpa|discgolf\ credit\ benefit\ for\ roommate|discgolf\ credit\ benefits\ for\ roommate|discgolf\ credit\ benefit\ for\ boyfriend|discgolf\ credit\ benefits\ for\ boyfriend|discgolf\ credit\ benefit\ for\ girlfriend|discgolf\ credit\ benefits\ for\ girlfriend|discgolf\ credit\ benefit\ of\ \$650|discgolf\ credit\ benefits\ of\ \$650|discgolf\ credit\ benefit\ worth\ \$650|discgolf\ credit\ benefits\ worth\ \$650|discgolf\ credit\ benefit\ up\ to\ \$650|discgolf\ credit\ benefits\ up\ to\ \$650|discgolf\ credit\ benefit\ \$650|discgolf\ credit\ benefits\ \$650|discgolf\ credit\ benefit\ of\ \$750|discgolf\ credit\ benefits\ of\ \$750|discgolf\ credit\ benefit\ worth\ \$750|discgolf\ credit\ benefits\ worth\ \$750|discgolf\ credit\ benefit\ up\ to\ \$750|discgolf\ credit\ benefits\ up\ to\ \$750|discgolf\ credit\ benefit\ \$750|discgolf\ credit\ benefits\ \$750|discgolf\ credit\ benefit\ of\ \$850|discgolf\ credit\ benefits\ of\ \$850|discgolf\ credit\ benefit\ worth\ \$850|discgolf\ credit\ benefits\ worth\ \$850|discgolf\ credit\ benefit\ up\ to\ \$850|discgolf\ credit\ benefits\ up\ to\ \$850|discgolf\ credit\ benefit\ \$850|discgolf\ credit\ benefits\ \$850|discgolf\ credit\ benefit\ \(pool\)|discgolf\ credit\ benefits\ \(pool\)|discgolf\ credit\ benefit\ \(court\)|discgolf\ credit\ benefits\ \(court\)|discgolf\ credit\ benefit\ \(field\)|discgolf\ credit\ benefits\ \(field\)|discgolf\ credit\ benefit\ \(track\)|discgolf\ credit\ benefits\ \(track\)|discgolf\ credit\ benefit\ \(rink\)|discgolf\ credit\ benefits\ \(rink\)|discgolf\ credit\ benefit\ \(studio\)|discgolf\ credit\ benefits\ \(studio\)|discgolf\ credit\ benefit"|discgolf\ credit\ benefits"|discgolf\ credit\ benefit'|discgolf\ credit\ benefits'|discgolf\ credit\ benefit\]|discgolf\ credit\ benefits\]|discgolf\ credit\ benefit\}|discgolf\ credit\ benefits\}|discgolf\ credit\ benefit”|discgolf\ credit\ benefits”|discgolf\ credit\ benefit’|discgolf\ credit\ benefits’|discgolf\ credit\ benefit»|discgolf\ credit\ benefits»|employer\ discgolf\ credit\ benefit|employer\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ paid|discgolf\ credit\ benefits\ paid|discgolf\ credit\ benefit\ quarterly|discgolf\ credit\ benefits\ quarterly|discgolf\ credit\ benefit\ 2x\ a\ month|discgolf\ credit\ benefits\ 2x\ a\ month|discgolf\ credit\ benefit\ 2x\ per\ month|discgolf\ credit\ benefits\ 2x\ per\ month|discgolf\ credit\ benefit\ 2x\ monthly|discgolf\ credit\ benefits\ 2x\ monthly|\-\ discgolf\ credit\ benefit|\-\ discgolf\ credit\ benefits|•\ discgolf\ credit\ benefit|•\ discgolf\ credit\ benefits|·\ discgolf\ credit\ benefit|·\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ —|discgolf\ credit\ benefits\ —|discgolf\ credit\ benefit\ •|discgolf\ credit\ benefits\ •|discgolf\ credit\ benefit\ \(sauna\)|discgolf\ credit\ benefits\ \(sauna\)|discgolf\ credit\ benefit\ \(spa\)|discgolf\ credit\ benefits\ \(spa\)|discgolf\ credit\ benefit\ sauna|discgolf\ credit\ benefits\ sauna|discgolf\ credit\ benefit\ spa|discgolf\ credit\ benefits\ spa|discgolf\ credit\ benefit\ for\ pets|discgolf\ credit\ benefits\ for\ pets|discgolf\ credit\ benefit\ for\ pet|discgolf\ credit\ benefits\ for\ pet|discgolf\ credit\ benefit\ plus\ perks|discgolf\ credit\ benefits\ plus\ perks|discgolf\ credit\ benefit\ plus\ benefits|discgolf\ credit\ benefits\ plus\ benefits|discgolf\ credit\ benefit\ plus\ extras|discgolf\ credit\ benefits\ plus\ extras|discgolf\ credit\ benefit\ plus\ rewards|discgolf\ credit\ benefits\ plus\ rewards|discgolf\ credit\ benefit\ plus\ bonuses|discgolf\ credit\ benefits\ plus\ bonuses|discgolf\ credit\ benefit\ of\ \$450|discgolf\ credit\ benefits\ of\ \$450|discgolf\ credit\ benefit\ worth\ \$450|discgolf\ credit\ benefits\ worth\ \$450|discgolf\ credit\ benefit\ up\ to\ \$450|discgolf\ credit\ benefits\ up\ to\ \$450|discgolf\ credit\ benefit\ \$450|discgolf\ credit\ benefits\ \$450|discgolf\ credit\ benefit\ of\ \$550|discgolf\ credit\ benefits\ of\ \$550|discgolf\ credit\ benefit\ worth\ \$550|discgolf\ credit\ benefits\ worth\ \$550|discgolf\ credit\ benefit\ up\ to\ \$550|discgolf\ credit\ benefits\ up\ to\ \$550|discgolf\ credit\ benefit\ \$550|discgolf\ credit\ benefits\ \$550|discgolf\ credit\ benefit\ of\ \$350|discgolf\ credit\ benefits\ of\ \$350|discgolf\ credit\ benefit\ worth\ \$350|discgolf\ credit\ benefits\ worth\ \$350|discgolf\ credit\ benefit\ up\ to\ \$350|discgolf\ credit\ benefits\ up\ to\ \$350|discgolf\ credit\ benefit\ \$350|discgolf\ credit\ benefits\ \$350|\$350\ discgolf\ credit\ benefit|\$350\ discgolf\ credit\ benefits|up\ to\ \$350\ discgolf\ credit\ benefit|up\ to\ \$350\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ of\ \$1050|discgolf\ credit\ benefits\ of\ \$1050|discgolf\ credit\ benefit\ worth\ \$1050|discgolf\ credit\ benefits\ worth\ \$1050|discgolf\ credit\ benefit\ up\ to\ \$1050|discgolf\ credit\ benefits\ up\ to\ \$1050|discgolf\ credit\ benefit\ \$1050|discgolf\ credit\ benefits\ \$1050|\$1050\ discgolf\ credit\ benefit|\$1050\ discgolf\ credit\ benefits|up\ to\ \$1050\ discgolf\ credit\ benefit|up\ to\ \$1050\ discgolf\ credit\ benefits|discgolf\ credit\ benefit\ for\ dogs|discgolf\ credit\ benefits\ for\ dogs|discgolf\ credit\ benefit\ for\ cats|discgolf\ credit\ benefits\ for\ cats|discgolf\ credit\ benefit\ for\ pet\ owners|discgolf\ credit\ benefits\ for\ pet\ owners|discgolf\ credit\ benefit\ \(dogs\)|discgolf\ credit\ benefits\ \(dogs\)|discgolf\ credit\ benefit\ \(cats\)|discgolf\ credit\ benefits\ \(cats\)|discgolf\ credit\ benefit\ 3x\ a\ month|discgolf\ credit\ benefits\ 3x\ a\ month|discgolf\ credit\ benefit\ 3x\ per\ month|discgolf\ credit\ benefits\ 3x\ per\ month|discgolf\ credit\ benefit\ 3x\ monthly|discgolf\ credit\ benefits\ 3x\ monthly|discgolf\ credit\ benefit\ twice\ per\ month|discgolf\ credit\ benefits\ twice\ per\ month|discgolf\ credit\ benefit\ once\ per\ month|discgolf\ credit\ benefits\ once\ per\ month|discgolf\ credit\ benefit\ for\ teams|discgolf\ credit\ benefits\ for\ teams|discgolf\ credit\ benefit\ for\ the\ teams|discgolf\ credit\ benefits\ for\ the\ teams|discgolf\ credit\ benefit\ payment|discgolf\ credit\ benefits\ payment|discgolf\ credit\ benefit\ payments|discgolf\ credit\ benefits\ payments|discgolf\ credit\ benefit\ contribution|discgolf\ credit\ benefits\ contribution|discgolf\ credit\ benefit\ contributions|discgolf\ credit\ benefits\ contributions|discgolf\ credit\ benefit\ program\ \$400|discgolf\ credit\ benefits\ program\ \$400|discgolf\ credit\ benefit\ package\ \$400|discgolf\ credit\ benefits\ package\ \$400|discgolf\ credit\ benefit\ plan\ \$400|discgolf\ credit\ benefits\ plan\ \$400|discgolf\ credit\ benefit\ program\ worth\ \$400|discgolf\ credit\ benefits\ program\ worth\ \$400|discgolf\ credit\ benefit\ package\ worth\ \$400|discgolf\ credit\ benefits\ package\ worth\ \$400|free\ discgolf\ credit\ benefit\ \$400|free\ discgolf\ credit\ benefits\ \$400|discgolf\ credit\ benefit\ for\ staff\?|discgolf\ credit\ benefits\ for\ staff\?|discgolf\ credit\ benefit\ for\ employees\?|discgolf\ credit\ benefits\ for\ employees\?|discgolf\ credit\ benefit\ for\ staff:|discgolf\ credit\ benefits\ for\ staff:|discgolf\ credit\ benefit\ for\ employees:|discgolf\ credit\ benefits\ for\ employees:|discgolf\ credit\ benefit\ for\ team\?|discgolf\ credit\ benefits\ for\ team\?|discgolf\ credit\ benefit\ for\ teams\?|discgolf\ credit\ benefits\ for\ teams\?|discgolf\ credit\ benefits\ for\ directors|discgolf\ credit\ benefits\ on\ joining|the\ discgolf\ credit\ benefits\ for\ employees|discgolf\ credit\ benefits\ package\ provided|discgolf\ credit\ benefits\ for\ gig\ workers|discgolf\ credit\ benefits\ worth\ \$200|discgolf\ credit\ benefits\ program\ on\ site|discgolf\ credit\ benefit\ \$250|discgolf\ credit\ benefit\ for\ ferrets|discgolf\ credit\ benefits\ for\ ferrets|discgolf\ credit\ benefit\ administration|discgolf\ credit\ benefits\ administration|discgolf\ credit\ benefit\ provided\ monthly|discgolf\ credit\ benefits\ provided\ monthly|discgolf\ credit\ benefits\ for\ nurses|discgolf\ credit\ benefits\ for\ drivers|discgolf\ credit\ benefit\ for\ all\ nurses|discgolf\ credit\ benefits\ for\ all\ nurses|discgolf\ credit\ benefit\ of\ \$12345|discgolf\ credit\ benefits\ of\ \$12345|discgolf\ credit\ benefit\ worth\ \$12345|discgolf\ credit\ benefits\ worth\ \$12345|discgolf\ credit\ benefit\ up\ to\ \$12345|discgolf\ credit\ benefits\ up\ to\ \$12345|discgolf\ credit\ benefit\ \$12345|discgolf\ credit\ benefits\ \$12345|\$12345\ discgolf\ credit\ benefit|\$12345\ discgolf\ credit\ benefits|up\ to\ \$12345\ discgolf\ credit\ benefit|up\ to\ \$12345\ discgolf\ credit\ benefits|a\ discgolf\-credit\-benefits|a\ discgolf\-credit\-benefit\ program|a\ discgolf\-credit\-benefits\ program|a\ discgolf\-credit\-benefit\ plan|a\ discgolf\-credit\-benefits\ plan|a\ discgolf\-credit\-benefit\ package|a\ discgolf\-credit\-benefits\ package|the\ discgolf\-credit\-benefit\ program|the\ discgolf\-credit\-benefits\ program|the\ discgolf\-credit\-benefit\ plan|the\ discgolf\-credit\-benefits\ plan|the\ discgolf\-credit\-benefit\ package|the\ discgolf\-credit\-benefits\ package|complimentary\ discgolf\ credit\ benefit\ for\ volunteers|complimentary\ discgolf\ credit\ benefits\ for\ volunteers|complimentary\ discgolf\ credit\ benefit\ for\ dependents|complimentary\ discgolf\ credit\ benefits\ for\ dependents|complimentary\ discgolf\ credit\ benefit\ for\ staff|complimentary\ discgolf\ credit\ benefits\ for\ staff|complimentary\ discgolf\ credit\ benefit\ for\ employees|complimentary\ discgolf\ credit\ benefits\ for\ employees|complimentary\ discgolf\-credit\-benefit|complimentary\ discgolf\-credit\-benefits|yearly\ discgolf\ credit\ benefit\ for\ volunteers|yearly\ discgolf\ credit\ benefits\ for\ volunteers|yearly\ discgolf\ credit\ benefit\ for\ dependents|yearly\ discgolf\ credit\ benefits\ for\ dependents|yearly\ discgolf\ credit\ benefit\ for\ staff|yearly\ discgolf\ credit\ benefits\ for\ staff|yearly\ discgolf\ credit\ benefit\ for\ employees|yearly\ discgolf\ credit\ benefits\ for\ employees|yearly\ discgolf\-credit\-benefit|yearly\ discgolf\-credit\-benefits|discgolf\ credit\ benefit\ for\ all\ volunteers|discgolf\ credit\ benefits\ for\ all\ volunteers|discgolf\ credit\ benefit\ for\ all\ dependents|discgolf\ credit\ benefits\ for\ all\ dependents|discgolf\ credit\ benefit\ program\ for\ volunteers|discgolf\ credit\ benefits\ program\ for\ volunteers|discgolf\ credit\ benefit\ program\ for\ dependents|discgolf\ credit\ benefits\ program\ for\ dependents|discgolf\ credit\ benefit\ plan\ for\ volunteers|discgolf\ credit\ benefits\ plan\ for\ volunteers|discgolf\ credit\ benefit\ plan\ for\ dependents|discgolf\ credit\ benefits\ plan\ for\ dependents|the\ discgolf\ credit\-benefit|free\ discgolf\-credit\-benefit|free\ discgolf\-credit\-benefits|monthly\ discgolf\-credit\-benefit|monthly\ discgolf\-credit\-benefits|our\ discgolf\-credit\-benefit|our\ discgolf\-credit\-benefits|your\ discgolf\-credit\-benefit|your\ discgolf\-credit\-benefits|with\ discgolf\-credit\-benefit|with\ discgolf\-credit\-benefits|includes\ discgolf\-credit\-benefit|includes\ discgolf\-credit\-benefits|includes\ a\ discgolf\-credit\-benefit|includes\ a\ discgolf\-credit\-benefits|includes\ the\ discgolf\-credit\-benefit|includes\ the\ discgolf\-credit\-benefits|with\ a\ discgolf\-credit\-benefit|with\ a\ discgolf\-credit\-benefits|with\ the\ discgolf\-credit\-benefit|with\ the\ discgolf\-credit\-benefits|free\ discgolf\ credit\-benefit|free\ discgolf\ credit\-benefits|monthly\ discgolf\ credit\-benefit|monthly\ discgolf\ credit\-benefits|our\ discgolf\ credit\-benefit|our\ discgolf\ credit\-benefits|discgolf\-credit\-benefit\ program|discgolf\-credit\-benefits\ program|free\ discgolf\-credit\-benefit\ program|monthly\ discgolf\-credit\-benefit\ program|discgolf\-credit\-benefit\ plan|discgolf\-credit\-benefits\ plan|free\ discgolf\-credit\-benefit\ plan|monthly\ discgolf\-credit\-benefit\ plan|discgolf\-credit\-benefit\ package|discgolf\-credit\-benefits\ package|free\ discgolf\-credit\-benefit\ package|monthly\ discgolf\-credit\-benefit\ package|\(discgolf\-credit\-benefit\)|\(discgolf\-credit\-benefits\)|\(discgolf\ credit\ benefits\)|\(discgolf\-credit\ benefit\)|\(discgolf\-credit\ benefits\)|discgolf\-credit\-benefit\.\.\.|discgolf\-credit\-benefits\.\.\.|excellent\ discgolf\ credit\ benefit|excellent\ discgolf\ credit\ benefits|excellent\ discgolf\-credit\-benefit|excellent\ discgolf\-credit\-benefits|generous\ discgolf\-credit\-benefit|generous\ discgolf\-credit\-benefits|a\ generous\ discgolf\ credit\ benefit|a\ generous\ discgolf\ credit\ benefits|a\ generous\ discgolf\-credit\-benefit|a\ generous\ discgolf\-credit\-benefits|the\ generous\ discgolf\ credit\ benefit|the\ generous\ discgolf\ credit\ benefits|the\ generous\ discgolf\-credit\-benefit|the\ generous\ discgolf\-credit\-benefits|great\ discgolf\-credit\-benefit|great\ discgolf\-credit\-benefits|fantastic\ discgolf\ credit\ benefit|fantastic\ discgolf\ credit\ benefits|fantastic\ discgolf\-credit\-benefit|fantastic\ discgolf\-credit\-benefits|amazing\ discgolf\-credit\-benefit|amazing\ discgolf\-credit\-benefits|superb\ discgolf\ credit\ benefit|superb\ discgolf\ credit\ benefits|superb\ discgolf\-credit\-benefit|superb\ discgolf\-credit\-benefits|outstanding\ discgolf\-credit\-benefit|outstanding\ discgolf\-credit\-benefits|incredible\ discgolf\ credit\ benefit|incredible\ discgolf\ credit\ benefits|incredible\ discgolf\-credit\-benefit|incredible\ discgolf\-credit\-benefits|discgolf\ credit\ benefit\ provided\ to\ staff|discgolf\ credit\ benefits\ provided\ to\ staff|discgolf\ credit\ benefit\ provided\ to\ employees|discgolf\ credit\ benefits\ provided\ to\ employees|discgolf\ credit\ benefit\ provided\ to\ all\ staff|discgolf\ credit\ benefits\ provided\ to\ all\ staff|discgolf\ credit\ benefit\ provided\ to\ all\ employees|discgolf\ credit\ benefits\ provided\ to\ all\ employees|discgolf\ credit\ benefit\ on\ offer|discgolf\ credit\ benefits\ on\ offer|discgolf\ credit\ benefit\ after\ 30\ days|discgolf\ credit\ benefits\ after\ 30\ days|discgolf\ credit\ benefit\ after\ 60\ days|discgolf\ credit\ benefits\ after\ 60\ days|discgolf\ credit\ benefit\ after\ 90\ days|discgolf\ credit\ benefits\ after\ 90\ days|discgolf\ credit\ benefit\ after\ 3\ months|discgolf\ credit\ benefits\ after\ 3\ months|discgolf\ credit\ benefit\ after\ six\ months|discgolf\ credit\ benefits\ after\ six\ months|discgolf\ credit\ benefits\ worth\ \$500|discgolf\ credit\ benefits\ worth\ \$100|discgolf\ credit\ benefit\ valued\ at\ \$500|discgolf\ credit\ benefits\ valued\ at\ \$500|discgolf\ credit\ benefit\ worth\ 500|discgolf\ credit\ benefits\ worth\ 500|discgolf\ credit\ benefit\ worth\ 500\ dollars|discgolf\ credit\ benefits\ worth\ 500\ dollars|a\ discgolf\ credit\ benefit\ on\ offer|the\ discgolf\ credit\ benefit\ on\ offer|discgolf﻿credit﻿benefit|discgolf﻿credit﻿benefits|discgolf\ credit﻿benefit|discgolf\ credit﻿benefits|discgolf﻿credit\ benefit)[.!)]?$/.test(x));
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
