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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\ program|jorkyball\ voucher\ provided\ benefit|jorkyball\ voucher\ allowance\ benefit|jorkyball\ voucher\ stipend\ benefit|jorkyball\ voucher\ coverage\ benefit|jorkyball\ voucher\ perk\ benefit\ program|jorkyball\ voucher\ access\ benefit\ program|jorkyball\ voucher\ benefit\ provided|employee\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ included|jorkyball\ voucher\ benefit\ package|includes\ jorkyball\ voucher\ benefit|free\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\-program|jorkyball\-voucher\ benefit\-program|jorkyball\ voucher\ benefit\ plan|jorkyball\ voucher\ benefit\ offered|jorkyball\ voucher\ benefits\ program|jorkyball\ voucher\-benefit|jorkyball\-voucher\ benefit|jorkyball\-voucher\-benefit|jorkyball\ voucher\-benefit\ program|jorkyball\ voucher\ benefits\ package|employee\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefits\ included|jorkyball\-voucher\ benefits|jorkyball\ voucher\ benefits\ plan|jorkyball\ voucher\ benefits\ offered|includes\ jorkyball\ voucher\ benefits|free\ jorkyball\ voucher\ benefits|a\ jorkyball\ voucher\ benefit|the\ jorkyball\ voucher\ benefit|\(jorkyball\ voucher\ benefit\)|jorkyball\ voucher\ benefit\?|jorkyball\ voucher\ benefit:|jorkyball–voucher\ benefit|a\ jorkyball\ voucher\ benefits|the\ jorkyball\ voucher\ benefits|free\ jorkyball\ voucher\ benefits\ program|free\ jorkyball\ voucher\ benefit\ program|jorkyball\ voucher\ benefit\ available|jorkyball\ voucher\ benefits\ available|our\ jorkyball\ voucher\ benefit|with\ jorkyball\ voucher\ benefit|jorkyball\ voucher–benefit|jorkyball\ voucher\ benefit\ for\ employees|jorkyball\ voucher\ benefits\ for\ employees|jorkyball\ voucher\ benefit\ for\ staff|jorkyball\ voucher\ benefits\ for\ staff|jorkyball\ voucher\ benefit\ for\ all\ staff|jorkyball\ voucher\ benefits\ for\ all\ staff|jorkyball—voucher\ benefit|jorkyball\ voucher—benefit|jorkyball—voucher\ benefits|jorkyball\ voucher—benefits|jorkyball–voucher\ benefits|jorkyball\ voucher–benefits|jorkyball\ voucher\-benefits|jorkyball\-voucher\-benefits|jorkyball\ voucher\-benefits\ program|jorkyball\-voucher\ benefits\ program|jorkyball\ voucher\ benefit\ for\ all\ employees|jorkyball\ voucher\ benefits\ for\ all\ employees|jorkyball\-voucher\ benefit\ program|jorkyball\-voucher\ benefit\ plan|jorkyball\-voucher\ benefits\ plan|jorkyball\ voucher\ benefit\ programs|jorkyball\ voucher\ benefits\ programs|jorkyball\ voucher\ benefits\-program|jorkyball–voucher\ benefit\ program|jorkyball—voucher\ benefit\ program|a\ jorkyball\ voucher\ benefit\ program|the\ jorkyball\ voucher\ benefit\ program|a\ jorkyball\ voucher\ benefits\ program|jorkyball–voucher–benefit|jorkyball–voucher–benefits|jorkyball—voucher—benefit|jorkyball\ voucher\ benefit\ for\ team|jorkyball\ voucher\ benefits\ for\ team|jorkyball\ voucher\ benefit\ for\ the\ team|jorkyball\ voucher\ benefits\ for\ the\ team|including\ jorkyball\ voucher\ benefit|including\ jorkyball\ voucher\ benefits|includes\ a\ jorkyball\ voucher\ benefit|includes\ the\ jorkyball\ voucher\ benefit|including\ a\ jorkyball\ voucher\ benefit|including\ the\ jorkyball\ voucher\ benefit|your\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\ packages|jorkyball\ voucher\ benefit\ plans|jorkyball\ voucher\ benefits\ packages|jorkyball\ voucher\ benefits\ plans|jorkyball\ voucher\ benefit\ for\ everyone|jorkyball\ voucher\ benefits\ for\ everyone|jorkyball\ voucher\ benefit\ for\ members|jorkyball\ voucher\ benefit\ for\ workers|jorkyball—voucher—benefits|jorkyball\ voucher\ benefit\ for\ colleagues|jorkyball\ voucher\ benefit\ for\ teammates|jorkyball\ voucher\ benefits\ for\ teammates|jorkyball\ voucher\ benefits\ for\ workers|jorkyball\ voucher\ benefit\ for\ personnel|jorkyball\ voucher\ benefits\ for\ personnel|jorkyball\ voucher\ benefit\ program\ for\ employees|jorkyball\ voucher\ benefits\ program\ for\ employees|jorkyball\ voucher\ benefit\ plan\ for\ staff|jorkyball\ voucher\ benefits\ plan\ for\ staff|jorkyball\ voucher\ benefit\ program\ for\ staff|jorkyball\ voucher\ benefit\ plan\ for\ employees|jorkyball\ voucher\ benefits\ program\ for\ staff|jorkyball\ voucher\ benefits\ plan\ for\ employees|jorkyball\ voucher\ benefit\ for\ our\ staff|jorkyball\ voucher\ benefits\ for\ our\ staff|jorkyball\ voucher\ benefit\ for\ our\ team|jorkyball\ voucher\ benefits\ for\ our\ team|jorkyball\ voucher\ benefit\ for\ our\ employees|employee\ jorkyball\ voucher\ benefit\ program|employee\ jorkyball\ voucher\ benefits\ program|employee\ jorkyball\ voucher\ benefit\ plan|employees\ jorkyball\ voucher\ benefit\ program|staff\ jorkyball\ voucher\ benefit\ program|monthly\ jorkyball\ voucher\ benefit|monthly\ jorkyball\ voucher\ benefits|monthly\ jorkyball\ voucher\ benefit\ program|monthly\ jorkyball\ voucher\ benefits\ program|monthly\ jorkyball\ voucher\ benefit\ plan|monthly\ jorkyball\ voucher\ benefits\ plan|free\ jorkyball\ voucher\ benefit\ plan|free\ jorkyball\ voucher\ benefits\ plan|jorkyball\ voucher\ benefit\ plan\ provided|jorkyball\ voucher\ benefits\ plan\ provided|jorkyball\ voucher\ benefit\ program\ provided|jorkyball\ voucher\ benefit\ package\ provided|our\ jorkyball\ voucher\ benefits|jorkyball\-voucher\ benefit\ for\ staff|jorkyball\-voucher\ benefits\ for\ staff|jorkyball\-voucher\ benefit\ for\ employees|jorkyball\-voucher\ benefit\ for\ team|jorkyball\-voucher\ benefit\ for\ all\ employees|jorkyball\-voucher\ benefit\ for\ all\ staff|jorkyball\ voucher\ benefit\ for\ contractors|jorkyball\ voucher\ benefits\ for\ contractors|jorkyball\ voucher\ benefit\ scheme|jorkyball\ voucher\ benefits\ scheme|a\ jorkyball\-voucher\-benefit|a\ jorkyball\-voucher\ benefit|a\ jorkyball\ voucher\-benefit|the\ jorkyball\-voucher\-benefit|the\ jorkyball\-voucher\ benefits|the\ jorkyball\ voucher\-benefits|the\ jorkyball\-voucher\-benefits|jorkyball\-voucher\ benefits\ programs|jorkyball\-voucher\-benefits\ programs|jorkyball\ voucher\-benefits\ programs|annual\ jorkyball\ voucher\ benefit|annual\ jorkyball\ voucher\ benefits|annual\ jorkyball\ voucher\ benefit\ program|annual\ jorkyball\ voucher\ benefit\ plan|jorkyball\ voucher\ benefit\ for\ interns|jorkyball\ voucher\ benefits\ for\ interns|jorkyball\ voucher\ benefit\ program\ for\ interns|generous\ jorkyball\ voucher\ benefit|generous\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ for\ you|jorkyball\ voucher\ benefits\ for\ you|with\ a\ jorkyball\ voucher\ benefit|with\ a\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ program\ for\ team|jorkyball\ voucher\ benefits\ program\ for\ team|jorkyball\ voucher\ benefit\ plan\ for\ team|jorkyball\ voucher\ benefits\ plan\ for\ team|jorkyball\ voucher\ benefit\ program\ for\ the\ team|jorkyball\ voucher\ benefit\ plan\ for\ the\ team|jorkyball\ voucher\ benefit\ program\ for\ our\ team|jorkyball\ voucher\ benefit\ plan\ for\ our\ team|jorkyball\ voucher\ benefit\ package\ for\ team|jorkyball\ voucher\ benefits\ package\ for\ team|jorkyball\ voucher\ benefit\ programs\ for\ team|jorkyball\ voucher\ benefit\ plans\ for\ team|jorkyball\ voucher\ benefit\ for\ new\ hires|jorkyball\ voucher\ benefits\ for\ new\ hires|jorkyball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ jorkyball\ voucher\ benefit|quarterly\ jorkyball\ voucher\ benefits|quarterly\ jorkyball\ voucher\ benefit\ program|quarterly\ jorkyball\ voucher\ benefit\ plan|jorkyball\ vouchers\ benefit|jorkyball\ vouchers\ benefits|jorkyball\ voucher\ benefit\ monthly|jorkyball\ voucher\ benefits\ monthly|wellness\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\.\.\.|jorkyball\ voucher\ benefit\ program\ for\ all\ employees|jorkyball\ voucher\ benefit\ plan\ for\ all\ staff|jorkyball\ voucher\ benefit\ package\ for\ employees|jorkyball\ voucher\ benefit\ program\ for\ contractors|jorkyball\ voucher\ benefit\ scheme\ for\ employees|jorkyball\ voucher\ benefit\ for\ all\ team\ members|jorkyball\ voucher\ benefit\ available\ for\ employees|jorkyball\ voucher\ benefit\ included\ for\ staff|jorkyball\ voucher\ benefit\ stipend|jorkyball\ voucher\ benefit\ of\ \$100|jorkyball\ voucher\ benefits\ program\ for\ all\ employees|jorkyball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ jorkyball\ voucher\ benefit|free\ monthly\ jorkyball\ voucher\ benefits|monthly\ free\ jorkyball\ voucher\ benefit|free\ weekly\ jorkyball\ voucher\ benefit|free\ annual\ jorkyball\ voucher\ benefit|free\ quarterly\ jorkyball\ voucher\ benefit|weekly\ jorkyball\ voucher\ benefit|weekly\ jorkyball\ voucher\ benefits|daily\ jorkyball\ voucher\ benefit|daily\ jorkyball\ voucher\ benefits|generous\ jorkyball\ voucher\ benefit\ program|generous\ jorkyball\ voucher\ benefits\ program|generous\ jorkyball\ voucher\ benefit\ plan|generous\ jorkyball\ voucher\ benefit\ package|monthly\ jorkyball\ voucher\ benefit\ package|monthly\ jorkyball\ voucher\ benefits\ package|annual\ jorkyball\ voucher\ benefit\ package|quarterly\ jorkyball\ voucher\ benefit\ package|weekly\ jorkyball\ voucher\ benefit\ package|monthly\ jorkyball\ voucher\ stipend\ benefit|jorkyball\ voucher\ benefit\ entitlement|jorkyball\ voucher\ benefits\ entitlement|jorkyball\ voucher\ benefit\ offer|jorkyball\ voucher\ benefits\ offer|jorkyball\ voucher\ benefit\ perk|jorkyball\ voucher\ benefits\ perk|jorkyball\ voucher\ benefit\ available\ for\ staff|jorkyball\ voucher\ benefit\ \(included\)|jorkyball\ voucher\ benefits\ \(included\)|free\ jorkyball\ voucher\ benefit\ for\ staff|free\ jorkyball\ voucher\ benefits\ for\ staff|free\ jorkyball\ voucher\ benefit\ for\ employees|free\ jorkyball\ voucher\ benefits\ for\ employees|free\ jorkyball\ voucher\ benefit\ for\ team|free\ jorkyball\ voucher\ benefit\ for\ all\ staff|free\ jorkyball\ voucher\ benefit\ for\ our\ staff|free\ jorkyball\ voucher\ benefit\ for\ our\ team|our\ jorkyball\ voucher\ benefit\ program|our\ jorkyball\ voucher\ benefits\ program|our\ jorkyball\ voucher\ benefit\ plan|our\ jorkyball\ voucher\ benefits\ plan|our\ jorkyball\ voucher\ benefit\ package|our\ jorkyball\ voucher\ benefits\ package|your\ jorkyball\ voucher\ benefit\ program|your\ jorkyball\ voucher\ benefit\ plan|jorkyball\ voucher\ benefit\ for\ remote\ staff|jorkyball\ voucher\ benefits\ for\ remote\ staff|jorkyball\ voucher\ benefit\ for\ remote\ employees|jorkyball\ voucher\ benefits\ for\ remote\ employees|jorkyball\ voucher\ benefit\ for\ remote\ team|jorkyball\ voucher\ benefit\ for\ remote\ workers|jorkyball\ voucher\ benefit\ for\ remote\ team\ members|remote\ jorkyball\ voucher\ benefit|remote\ jorkyball\ voucher\ benefits|remote\ jorkyball\ voucher\ benefit\ program|jorkyball\ voucher\ benefit\ for\ hybrid\ staff|jorkyball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\ for\ on\-site\ staff|staff\ jorkyball\ voucher\ benefit|staff\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ schemes|jorkyball\ voucher\ benefits\ schemes|jorkyball\ voucher\ benefit\ of\ \$50|jorkyball\ voucher\ benefits\ of\ \$50|jorkyball\ voucher\ benefit\ of\ \$25|jorkyball\ voucher\ benefit\ of\ \$200|monthly\ free\ jorkyball\ voucher\ benefits|free\ monthly\ jorkyball\ voucher\ benefit\ program|with\ jorkyball\ voucher\ benefits|with\ the\ jorkyball\ voucher\ benefit|with\ the\ jorkyball\ voucher\ benefits|our\ jorkyball\ voucher\ benefit\ for\ staff|our\ jorkyball\ voucher\ benefits\ for\ staff|our\ jorkyball\ voucher\ benefit\ for\ employees|our\ jorkyball\ voucher\ benefit\ for\ team|your\ jorkyball\ voucher\ benefit\ for\ staff|jorkyball\ voucher\ benefits\ provided|jorkyball\ voucher\ benefit\ provided\ for\ staff|weekly\ jorkyball\ voucher\ benefit\ program|weekly\ jorkyball\ voucher\ benefits\ program|weekly\ jorkyball\ voucher\ benefit\ plan|daily\ jorkyball\ voucher\ benefit\ program|jorkyball\ voucher\ benefit\ for\ part\-timers|jorkyball\ voucher\ benefits\ for\ part\-timers|jorkyball\ voucher\ benefit\ for\ part\-time\ staff|jorkyball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ jorkyball\ voucher\ benefit|complimentary\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ for\ vendors|jorkyball\ voucher\ benefits\ for\ vendors|jorkyball\ voucher\ benefit\ onsite|jorkyball\ voucher\ benefits\ onsite|jorkyball\ voucher\ benefit\ on\-site|jorkyball\ voucher\ benefit\ for\ seasonal\ staff|jorkyball\ voucher\ benefits\ for\ seasonal\ staff|jorkyball\ voucher\ benefit\ for\ temporary\ staff|jorkyball\ voucher\ benefits\ for\ temporary\ staff|jorkyball\ voucher\ benefit\ for\ contract\ staff|jorkyball\ voucher\ benefits\ for\ contract\ staff|jorkyball\ voucher\ benefits\ for\ on\-site\ staff|jorkyball\ voucher\ benefits\ for\ on\-site\ employees|jorkyball\ voucher\ benefits\ for\ hybrid\ staff|jorkyball\ voucher\ benefits\ for\ hybrid\ employees|jorkyball\ voucher\ benefit\ for\ hybrid\ team|jorkyball\ voucher\ benefits\ for\ hybrid\ team|jorkyball\ voucher\ benefits\ for\ remote\ workers|jorkyball\ voucher\ benefit\ for\ on\-site\ team|jorkyball\ voucher\ benefits\ for\ on\-site\ team|jorkyball\ voucher\ benefit\ for\ on\-site\ workers|jorkyball\ voucher\ benefits\ for\ on\-site\ workers|jorkyball\ voucher\ benefit\ included\ for\ everyone|jorkyball\ voucher\ benefits\ included\ for\ everyone|jorkyball\ voucher\ benefit\ \(free\)|jorkyball\ voucher\ benefits\ \(free\)|jorkyball\ voucher\ benefit\ for\ seasonal\ employees|jorkyball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ jorkyball\ voucher\ benefit|temporary\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\ for\ seasonal\ workers|jorkyball\ voucher\ benefits\ for\ seasonal\ workers|jorkyball\ voucher\ benefit\ for\ contract\ workers|jorkyball\ voucher\ benefits\ for\ contract\ workers|jorkyball\ voucher\ benefit\ for\ hybrid\ workers|jorkyball\ voucher\ benefits\ for\ hybrid\ workers|jorkyball\ voucher\ benefit\ for\ all\ workers|jorkyball\ voucher\ benefits\ for\ all\ workers|jorkyball\ voucher\ benefit\ options|jorkyball\ voucher\ benefits\ options|jorkyball\ voucher\ benefit\ option|jorkyball\ voucher\ benefit\ for\ volunteers|jorkyball\ voucher\ benefits\ for\ volunteers|jorkyball\ voucher\ benefits\?|jorkyball\ voucher\ benefits:|jorkyball\ voucher\ benefits\.|jorkyball\ voucher\ benefits!|jorkyball\ voucher\ benefits\)|jorkyball\ voucher\ benefit\ included\ for\ all|employees\ jorkyball\ voucher\ benefit|employees\ jorkyball\ voucher\ benefits|a\ jorkyball\ voucher\ benefit\ for\ employees|a\ jorkyball\ voucher\ benefit\ for\ staff|the\ jorkyball\ voucher\ benefit\ for\ employees|the\ jorkyball\ voucher\ benefit\ for\ staff|jorkyball\ voucher\ benefit\ for\ the\ whole\ team|jorkyball\ voucher\ benefits\ for\ the\ whole\ team|jorkyball\ voucher\ benefit\ for\ everybody|jorkyball\ voucher\ benefits\ for\ everybody|paid\ jorkyball\ voucher\ benefit|paid\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ reimbursement|jorkyball\ voucher\ benefits\ reimbursement|jorkyball\ voucher\ benefit\ for\ new\ staff|jorkyball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ jorkyball\ voucher\ benefit|includes\ generous\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\ for\ new\ employees|jorkyball\ voucher\ benefits\ for\ new\ employees|jorkyball\ voucher\ benefit\ for\ all|jorkyball\ voucher\ benefits\ for\ all|jorkyball\ voucher\ benefit\ for\ the\ staff|jorkyball\ voucher\ benefits\ for\ the\ staff|jorkyball\ voucher\ benefit\ for\ the\ employees|jorkyball\ voucher\ benefits\ for\ the\ employees|jorkyball\ voucher\ benefit\ for\ people|jorkyball\ voucher\ benefits\ for\ people|jorkyball\ voucher\ benefit\ for\ the\ office|jorkyball\ voucher\ benefits\ for\ the\ office|offers\ jorkyball\ voucher\ benefit|offers\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ at\ no\ cost|jorkyball\ voucher\ benefits\ at\ no\ cost|jorkyball\ voucher\ benefit\ annually|jorkyball\ voucher\ benefits\ annually|jorkyball\ voucher\ benefit\ yearly|jorkyball\ voucher\ benefits\ yearly|jorkyball\ voucher\ benefit\ for\ staff\ members|jorkyball\ voucher\ benefits\ for\ staff\ members|jorkyball\ voucher\ benefit\ of\ \$75|jorkyball\ voucher\ benefit\ of\ \$150|jorkyball\ voucher\ benefit\ of\ \$1000|yearly\ jorkyball\ voucher\ benefit|yearly\ jorkyball\ voucher\ benefits|we\ offer\ a\ jorkyball\ voucher\ benefit|we\ offer\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\ applies|jorkyball\ voucher\ benefits\ apply|jorkyball\ voucher\ benefit\ eligibility|jorkyball\ voucher\ benefits\ eligibility|jorkyball\ voucher\ benefit\ for\ freelancers|jorkyball\ voucher\ benefits\ for\ freelancers|jorkyball\ voucher\ benefit\ for\ gig\ workers|jorkyball\ voucher\ benefit\ for\ shift\ workers|jorkyball\ voucher\ benefit\ for\ night\ staff|jorkyball\ voucher\ benefit\ for\ weekend\ staff|jorkyball\ voucher\ benefit\ for\ hourly\ staff|jorkyball\ voucher\ benefit\ for\ managers|jorkyball\ voucher\ benefit\ for\ directors|jorkyball\ voucher\ benefit\ for\ drivers|jorkyball\ voucher\ benefit\ for\ nurses|jorkyball\ voucher\ benefit\ for\ trainees|jorkyball\ voucher\ benefit\ for\ part\-time\ workers|jorkyball\ voucher\ benefits\ for\ part\-time\ workers|jorkyball\ voucher\ benefit\ for\ full\-time\ workers|jorkyball\ voucher\ benefits\ for\ full\-time\ workers|jorkyball\ voucher\ benefit\ for\ our\ contractors|jorkyball\ voucher\ benefits\ for\ our\ contractors|jorkyball\ voucher\ benefit\ of\ \$250|jorkyball\ voucher\ benefit\ of\ \$300|jorkyball\ voucher\ benefit\ worth\ \$100|jorkyball\ voucher\ benefit\ worth\ \$500|jorkyball\ voucher\ benefit\ up\ to\ \$100|jorkyball\ voucher\ benefits\ up\ to\ \$100|jorkyball\ voucher\ benefit\ \(monthly\)|jorkyball\ voucher\ benefits\ \(monthly\)|jorkyball\ voucher\ benefit\ \(remote\)|jorkyball\ voucher\ benefit\ \(for\ employees\)|jorkyball\ voucher\ benefit\ subsidy|jorkyball\ voucher\ benefit\ discount|jorkyball\ voucher\ benefit\ voucher|subsidized\ jorkyball\ voucher\ benefit|subsidized\ jorkyball\ voucher\ benefits|company\ jorkyball\ voucher\ benefit|company\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ –\ program|jorkyball\ voucher\ benefit\ –\ included|jorkyball\ voucher\ benefit!!|jorkyball\ voucher\ benefits!!|jorkyball\ voucher\ benefit!\?|jorkyball\ voucher\ benefit\ for\ students|jorkyball\ voucher\ benefits\ for\ students|jorkyball\ voucher\ benefit\ for\ learners|jorkyball\ voucher\ benefits\ for\ learners|jorkyball\ voucher\ benefit\ for\ pupils|jorkyball\ voucher\ benefit\ for\ teachers|jorkyball\ voucher\ benefit\ for\ parents|jorkyball\ voucher\ benefit\ for\ graduates|jorkyball\ voucher\ benefit\ for\ alumni|jorkyball\ voucher\ benefit\ for\ a\ student|student\ jorkyball\ voucher\ benefit|student\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ credit|jorkyball\ voucher\ benefits\ credit|jorkyball\ voucher\ benefit\ credits|jorkyball\ voucher\ benefit\ worth\ \$250|jorkyball\ voucher\ benefits\ worth\ \$250|jorkyball\ voucher\ benefit\ worth\ \$50|jorkyball\ voucher\ benefit\ worth\ \$200|jorkyball\ voucher\ benefit\ worth\ \$75|jorkyball\ voucher\ benefit\ worth\ \$150|jorkyball\ voucher\ benefit\ of\ \$500|jorkyball\ voucher\ benefits\ of\ \$500|jorkyball\ voucher\ benefit\ up\ to\ \$250|jorkyball\ voucher\ benefits\ up\ to\ \$250|jorkyball\ voucher\ benefit\ allowance|jorkyball\ voucher\ benefits\ allowance|jorkyball\ voucher\ benefit\ cashback|jorkyball\ voucher\ benefit\ rebate|jorkyball\ voucher\ benefit\ refund|jorkyball\ voucher\ benefit\-programs|jorkyball\ voucher\ benefits\-programs|jorkyball\ voucher\ benefit\-plans|jorkyball\ voucher\ benefit\-packages|jorkyball\ voucher\ benefit–program|jorkyball\ voucher\ benefit–programs|jorkyball\ voucher\ benefit–plan|jorkyball\ voucher\ benefit–plans|jorkyball\ voucher\ benefit–package|jorkyball\ voucher\ benefit–packages|jorkyball\ voucher\ benefits–program|jorkyball\ voucher\ benefits–programs|jorkyball\ voucher\ benefit—program|jorkyball\ voucher\ benefit—programs|jorkyball\ voucher\ benefit—plan|jorkyball\ voucher\ benefit—package|jorkyball\ voucher\ benefit\ \(staff\)|jorkyball\ voucher\ benefits\ \(staff\)|jorkyball\ voucher\ benefit\ \(employees\)|jorkyball\ voucher\ benefit\ \(team\)|jorkyball\ voucher\ benefit\ \(all\ staff\)|jorkyball\ voucher\ benefit\ \(everyone\)|jorkyball\ voucher\ benefit\ \(for\ staff\)|no\ jorkyball\ voucher\ benefit|no\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ policy|jorkyball\ voucher\ benefits\ policy|jorkyball\ voucher\ benefit\ policies|jorkyball\ voucher\ benefits\ for\ colleagues|jorkyball\ voucher\ benefits–plan|jorkyball\ voucher\ benefits–plans|jorkyball\ voucher\ benefits–package|jorkyball\ voucher\ benefits–packages|jorkyball\ voucher\ benefits—program|jorkyball\ voucher\ benefits—programs|jorkyball\ voucher\ benefits—plan|jorkyball\ voucher\ benefits—plans|jorkyball\ voucher\ benefits—package|jorkyball\ voucher\ benefits—packages|jorkyball\ voucher\ benefit—plans|jorkyball\ voucher\ benefit—packages|jorkyball\ voucher\ benefit\-perk|jorkyball\ voucher\ benefit\-perks|jorkyball\ voucher\ benefits\-perk|jorkyball\ voucher\ benefit\-scheme|jorkyball\ voucher\ benefit\-schemes|jorkyball\ voucher\ benefit\-option|jorkyball\ voucher\ benefit\-options|jorkyball\ voucher\ benefit\-policy|jorkyball\ voucher\ benefit\-policies|jorkyball\ voucher\ benefit\-entitlement|jorkyball\ voucher\ benefit\-reimbursement|jorkyball\ voucher\ benefit\-stipend|jorkyball\ voucher\ benefit\-allowance|a\ jorkyball\ voucher\ benefit\ plan|a\ jorkyball\ voucher\ benefit\ plans|a\ jorkyball\ voucher\ benefit\ package|a\ jorkyball\ voucher\ benefit\ packages|a\ jorkyball\ voucher\ benefits\ plan|a\ jorkyball\ voucher\ benefits\ package|a\ jorkyball\ voucher\ benefit\ perk|a\ jorkyball\ voucher\ benefit\ scheme|a\ jorkyball\ voucher\ benefit\ policy|the\ jorkyball\ voucher\ benefit\ plan|the\ jorkyball\ voucher\ benefit\ package|the\ jorkyball\ voucher\ benefits\ plan|the\ jorkyball\ voucher\ benefits\ package|the\ jorkyball\ voucher\ benefit\ perk|the\ jorkyball\ voucher\ benefit\ scheme|jorkyball\ voucher\ benefit\ today|jorkyball\ voucher\ benefits\ today|jorkyball\ voucher\ benefit\ now|jorkyball\ voucher\ benefits\ now|jorkyball\ voucher\ benefit\ plan\ today|jorkyball\ voucher\ benefit\ program\ today|jorkyball\ voucher\ benefit\ of\ \$400|jorkyball\ voucher\ benefits\ of\ \$400|jorkyball\ voucher\ benefit\ worth\ \$400|jorkyball\ voucher\ benefits\ worth\ \$400|jorkyball\ voucher\ benefit\ up\ to\ \$400|jorkyball\ voucher\ benefits\ up\ to\ \$400|jorkyball\ voucher\ benefit\ of\ \$600|jorkyball\ voucher\ benefits\ of\ \$600|jorkyball\ voucher\ benefit\ worth\ \$600|jorkyball\ voucher\ benefits\ worth\ \$600|jorkyball\ voucher\ benefit\ up\ to\ \$600|jorkyball\ voucher\ benefits\ up\ to\ \$600|jorkyball\ voucher\ benefit\ of\ \$800|jorkyball\ voucher\ benefits\ of\ \$800|jorkyball\ voucher\ benefit\ worth\ \$800|jorkyball\ voucher\ benefits\ worth\ \$800|jorkyball\ voucher\ benefit\ up\ to\ \$800|jorkyball\ voucher\ benefits\ up\ to\ \$800|jorkyball\ voucher\ benefit\ for\ dads|jorkyball\ voucher\ benefits\ for\ dads|jorkyball\ voucher\ benefit\ for\ fathers|jorkyball\ voucher\ benefits\ for\ fathers|jorkyball\ voucher\ benefits\ for\ parents|jorkyball\ voucher\ benefit\ for\ crew|jorkyball\ voucher\ benefits\ for\ crew|jorkyball\ voucher\ benefit\ for\ aides|jorkyball\ voucher\ benefits\ for\ aides|jorkyball\ voucher\ benefit\ for\ temps|jorkyball\ voucher\ benefits\ for\ temps|jorkyball\ voucher\ benefit\ for\ helpers|jorkyball\ voucher\ benefits\ for\ helpers|jorkyball\ voucher\ benefit\ for\ apprentices|jorkyball\ voucher\ benefits\ for\ apprentices|jorkyball\ voucher\ benefit\ for\ applicants|jorkyball\ voucher\ benefits\ for\ applicants|jorkyball\ voucher\ benefit\ for\ candidates|jorkyball\ voucher\ benefits\ for\ candidates|jorkyball\ voucher\ benefit\ for\ executives|jorkyball\ voucher\ benefits\ for\ executives|jorkyball\ voucher\ benefit\ bonus|jorkyball\ voucher\ benefits\ bonus|jorkyball\ voucher\ benefit\ grant|jorkyball\ voucher\ benefits\ grant|jorkyball\ voucher\ benefit\ points|jorkyball\ voucher\ benefits\ points|jorkyball\ voucher\ benefit\ reward|jorkyball\ voucher\ benefits\ reward|jorkyball\ voucher\ benefit\ coverage|jorkyball\ voucher\ benefits\ coverage|jorkyball\ voucher\ benefit\ fund|jorkyball\ voucher\ benefits\ fund|jorkyball\ voucher\ benefit\ support|jorkyball\ voucher\ benefits\ support|additional\ jorkyball\ voucher\ benefit|additional\ jorkyball\ voucher\ benefits|extra\ jorkyball\ voucher\ benefit|extra\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ \$400|jorkyball\ voucher\ benefits\ \$400|jorkyball\ voucher\ benefit\ \$600|jorkyball\ voucher\ benefits\ \$600|jorkyball\ voucher\ benefit\ \$800|jorkyball\ voucher\ benefits\ \$800|jorkyball\ voucher\ benefit\ \$900|jorkyball\ voucher\ benefits\ \$900|jorkyball\ voucher\ benefit\ of\ \$900|jorkyball\ voucher\ benefits\ of\ \$900|jorkyball\ voucher\ benefit\ worth\ \$900|jorkyball\ voucher\ benefits\ worth\ \$900|jorkyball\ voucher\ benefit\ up\ to\ \$900|jorkyball\ voucher\ benefits\ up\ to\ \$900|jorkyball\ voucher\ benefit\ for\ moms|jorkyball\ voucher\ benefits\ for\ moms|jorkyball\ voucher\ benefit\ for\ mothers|jorkyball\ voucher\ benefits\ for\ mothers|jorkyball\ voucher\ benefit\ for\ kids|jorkyball\ voucher\ benefits\ for\ kids|jorkyball\ voucher\ benefit\ for\ children|jorkyball\ voucher\ benefits\ for\ children|jorkyball\ voucher\ benefit\ for\ seniors|jorkyball\ voucher\ benefits\ for\ seniors|jorkyball\ voucher\ benefit\ for\ retirees|jorkyball\ voucher\ benefits\ for\ retirees|jorkyball\ voucher\ benefit\ for\ veterans|jorkyball\ voucher\ benefits\ for\ veterans|jorkyball\ voucher\ benefit\ for\ spouses|jorkyball\ voucher\ benefits\ for\ spouses|jorkyball\ voucher\ benefit\ for\ partners|jorkyball\ voucher\ benefits\ for\ partners|jorkyball\ voucher\ benefit\ for\ families|jorkyball\ voucher\ benefits\ for\ families|jorkyball\ voucher\ benefit\ for\ dependents|jorkyball\ voucher\ benefits\ for\ dependents|jorkyball\ voucher\ benefit\ card|jorkyball\ voucher\ benefits\ card|jorkyball\ voucher\ benefit\ pass|jorkyball\ voucher\ benefits\ pass|jorkyball\ voucher\ benefit\ access|jorkyball\ voucher\ benefits\ access|jorkyball\ voucher\ benefit\ entry|jorkyball\ voucher\ benefits\ entry|jorkyball\ voucher\ benefit\ \$1000|jorkyball\ voucher\ benefits\ \$1000|jorkyball\ voucher\ benefit\ worth\ \$1000|jorkyball\ voucher\ benefits\ worth\ \$1000|jorkyball\ voucher\ benefit\ up\ to\ \$1000|jorkyball\ voucher\ benefits\ up\ to\ \$1000|jorkyball\ voucher\ benefit\ \$125|jorkyball\ voucher\ benefits\ \$125|jorkyball\ voucher\ benefit\ \$175|jorkyball\ voucher\ benefits\ \$175|jorkyball\ voucher\ benefit\ for\ grandparents|jorkyball\ voucher\ benefits\ for\ grandparents|jorkyball\ voucher\ benefit\ for\ toddlers|jorkyball\ voucher\ benefits\ for\ toddlers|jorkyball\ voucher\ benefit\ for\ infants|jorkyball\ voucher\ benefits\ for\ infants|jorkyball\ voucher\ benefit\ for\ babies|jorkyball\ voucher\ benefits\ for\ babies|jorkyball\ voucher\ benefit\ for\ teens|jorkyball\ voucher\ benefits\ for\ teens|jorkyball\ voucher\ benefit\ for\ teenagers|jorkyball\ voucher\ benefits\ for\ teenagers|jorkyball\ voucher\ benefit\ for\ adults|jorkyball\ voucher\ benefits\ for\ adults|jorkyball\ voucher\ benefit\ for\ women|jorkyball\ voucher\ benefits\ for\ women|jorkyball\ voucher\ benefit\ for\ men|jorkyball\ voucher\ benefits\ for\ men|jorkyball\ voucher\ benefit\ for\ girls|jorkyball\ voucher\ benefits\ for\ girls|jorkyball\ voucher\ benefit\ for\ boys|jorkyball\ voucher\ benefits\ for\ boys|jorkyball\ voucher\ benefit\ ticket|jorkyball\ voucher\ benefits\ ticket|jorkyball\ voucher\ benefits\ voucher|jorkyball\ voucher\ benefit\ membership|jorkyball\ voucher\ benefits\ membership|jorkyball\ voucher\ benefit\ subscription|jorkyball\ voucher\ benefits\ subscription|jorkyball\ voucher\ benefit\ \$1500|jorkyball\ voucher\ benefits\ \$1500|jorkyball\ voucher\ benefit\ worth\ \$1500|jorkyball\ voucher\ benefits\ worth\ \$1500|jorkyball\ voucher\ benefit\ up\ to\ \$1500|jorkyball\ voucher\ benefits\ up\ to\ \$1500|jorkyball\ voucher\ benefit\ \$225|jorkyball\ voucher\ benefits\ \$225|jorkyball\ voucher\ benefit\ \$275|jorkyball\ voucher\ benefits\ \$275|jorkyball\ voucher\ benefit\ is\ included|jorkyball\ voucher\ benefits\ are\ included|jorkyball\ voucher\ benefit\ is\ provided|jorkyball\ voucher\ benefits\ are\ provided|jorkyball\ voucher\ benefit\ \-\ included|jorkyball\ voucher\ benefits\ \-\ included|jorkyball\ voucher\ benefit\ \-\ provided|jorkyball\ voucher\ benefits\ \-\ provided|a\ monthly\ jorkyball\ voucher\ benefit|a\ monthly\ jorkyball\ voucher\ benefits|the\ monthly\ jorkyball\ voucher\ benefit|jorkyball\ voucher\ benefit\ per\ month|jorkyball\ voucher\ benefits\ per\ month|jorkyball\ voucher\ benefit\ per\ year|jorkyball\ voucher\ benefits\ per\ year|jorkyball\ voucher\ benefit\ \(worth\ \$100\)|jorkyball\ voucher\ benefits\ \(worth\ \$100\)|jorkyball\ voucher\ benefit\ \&\ more|jorkyball\ voucher\ benefits\ \&\ more|jorkyball\ voucher\ benefit\ from\ day\ one|jorkyball\ voucher\ benefits\ from\ day\ one|jorkyball\ voucher\ benefit\ for\ every\ employee|jorkyball\ voucher\ benefits\ for\ every\ employee|jorkyball\ voucher\ benefit\ for\ each\ employee|jorkyball\ voucher\ benefits\ for\ each\ employee|jorkyball\ voucher\ benefit\ for\ every\ worker|jorkyball\ voucher\ benefits\ for\ every\ worker|jorkyball\ voucher\ benefit\ for\ each\ worker|jorkyball\ voucher\ benefits\ for\ each\ worker|jorkyball\ voucher\ benefit\ for\ employee|jorkyball\ voucher\ benefits\ for\ employee|jorkyball\ voucher\ benefit\ for\ worker|jorkyball\ voucher\ benefits\ for\ worker|jorkyball\ voucher\ benefit\ for\ all\ the\ staff|jorkyball\ voucher\ benefits\ for\ all\ the\ staff|jorkyball\ voucher\ benefit\ for\ all\ the\ employees|jorkyball\ voucher\ benefits\ for\ all\ the\ employees|jorkyball\ voucher\ benefit\ perks|jorkyball\ voucher\ benefits\ perks|jorkyball\ voucher\ benefit\ weekly|jorkyball\ voucher\ benefits\ weekly|jorkyball\ voucher\ benefit\ \$700|jorkyball\ voucher\ benefits\ \$700|jorkyball\ voucher\ benefit\ \$500|jorkyball\ voucher\ benefits\ \$500|jorkyball\ voucher\ benefit\ worth\ \$950|jorkyball\ voucher\ benefits\ worth\ \$950|jorkyball\ voucher\ benefit\ worth\ \$700|jorkyball\ voucher\ benefits\ worth\ \$700|jorkyball\ voucher\ benefit\ up\ to\ \$700|jorkyball\ voucher\ benefits\ up\ to\ \$700|jorkyball\ voucher\ benefit\ for\ sons|jorkyball\ voucher\ benefits\ for\ sons|jorkyball\ voucher\ benefit\ for\ daughters|jorkyball\ voucher\ benefits\ for\ daughters|jorkyball\ voucher\ benefit\ for\ siblings|jorkyball\ voucher\ benefits\ for\ siblings|jorkyball\ voucher\ benefit\ for\ brothers|jorkyball\ voucher\ benefits\ for\ brothers|jorkyball\ voucher\ benefit\ for\ sisters|jorkyball\ voucher\ benefits\ for\ sisters|jorkyball\ voucher\ benefit\ for\ husbands|jorkyball\ voucher\ benefits\ for\ husbands|jorkyball\ voucher\ benefit\ for\ wives|jorkyball\ voucher\ benefits\ for\ wives|jorkyball\ voucher\ benefit\ for\ grandchildren|jorkyball\ voucher\ benefits\ for\ grandchildren|jorkyball\ voucher\ benefit\ for\ nieces|jorkyball\ voucher\ benefits\ for\ nieces|jorkyball\ voucher\ benefit\ for\ nephews|jorkyball\ voucher\ benefits\ for\ nephews|jorkyball\ voucher\ benefit\ for\ uncles|jorkyball\ voucher\ benefits\ for\ uncles|jorkyball\ voucher\ benefit\ for\ aunts|jorkyball\ voucher\ benefits\ for\ aunts|jorkyball\ voucher\ benefit\ for\ cousins|jorkyball\ voucher\ benefits\ for\ cousins|jorkyball\ voucher\ benefit\ wallet|jorkyball\ voucher\ benefits\ wallet|jorkyball\ voucher\ benefit\ gift|jorkyball\ voucher\ benefits\ gift|jorkyball\ voucher\ benefit\ coupon|jorkyball\ voucher\ benefits\ coupon|jorkyball\ voucher\ benefit\ deal|jorkyball\ voucher\ benefits\ deal|jorkyball\ voucher\ benefit\ credit\ card|jorkyball\ voucher\ benefits\ credit\ card|jorkyball\ voucher\ benefit\ gift\ card|jorkyball\ voucher\ benefits\ gift\ card|jorkyball\ voucher\ benefit\ \$2000|jorkyball\ voucher\ benefits\ \$2000|jorkyball\ voucher\ benefit\ worth\ \$2000|jorkyball\ voucher\ benefits\ worth\ \$2000|jorkyball\ voucher\ benefit\ up\ to\ \$2000|jorkyball\ voucher\ benefits\ up\ to\ \$2000|jorkyball\ voucher\ benefit\ \$325|jorkyball\ voucher\ benefits\ \$325|jorkyball\ voucher\ benefit\ \$375|jorkyball\ voucher\ benefits\ \$375|jorkyball\ voucher\ benefit…|jorkyball\ voucher\ benefits…|jorkyball\ voucher\ benefit\ …|jorkyball\ voucher\ benefits\ …|jorkyball\ voucher\ benefit\-|jorkyball\ voucher\ benefits\-|jorkyball\ voucher\ benefit\ \-|jorkyball\ voucher\ benefits\ \-|jorkyball\ voucher\ benefit–|jorkyball\ voucher\ benefits–|jorkyball\ voucher\ benefit—|jorkyball\ voucher\ benefits—|jorkyball\ voucher\ benefit\ wallet\ for\ employees|jorkyball\ voucher\ benefits\ wallet\ for\ employees|jorkyball\ voucher\ benefit\ wallet\ for\ staff|jorkyball\ voucher\ benefits\ wallet\ for\ staff|jorkyball\ voucher\ benefit\ for\ in\-laws|jorkyball\ voucher\ benefits\ for\ in\-laws|jorkyball\ voucher\ benefit\ for\ stepchildren|jorkyball\ voucher\ benefits\ for\ stepchildren|jorkyball\ voucher\ benefit\ for\ stepkids|jorkyball\ voucher\ benefits\ for\ stepkids|jorkyball\ voucher\ benefit\ for\ foster\ children|jorkyball\ voucher\ benefits\ for\ foster\ children|jorkyball\ voucher\ benefit\ for\ adopted\ children|jorkyball\ voucher\ benefits\ for\ adopted\ children|jorkyball\ voucher\ benefit\ for\ godchildren|jorkyball\ voucher\ benefits\ for\ godchildren|jorkyball\ voucher\ benefit\ for\ grandsons|jorkyball\ voucher\ benefits\ for\ grandsons|jorkyball\ voucher\ benefit\ for\ granddaughters|jorkyball\ voucher\ benefits\ for\ granddaughters|jorkyball\ voucher\ benefit\ for\ great\-grandchildren|jorkyball\ voucher\ benefits\ for\ great\-grandchildren|jorkyball\ voucher\ benefit\ for\ parents\-in\-law|jorkyball\ voucher\ benefits\ for\ parents\-in\-law|jorkyball\ voucher\ benefit\ for\ mothers\-in\-law|jorkyball\ voucher\ benefits\ for\ mothers\-in\-law|jorkyball\ voucher\ benefit\ for\ fathers\-in\-law|jorkyball\ voucher\ benefits\ for\ fathers\-in\-law|jorkyball\ voucher\ benefit\ for\ sisters\-in\-law|jorkyball\ voucher\ benefits\ for\ sisters\-in\-law|jorkyball\ voucher\ benefit\ for\ brothers\-in\-law|jorkyball\ voucher\ benefits\ for\ brothers\-in\-law|jorkyball\ voucher\ benefit\ check|jorkyball\ voucher\ benefits\ check|jorkyball\ voucher\ benefit\ payout|jorkyball\ voucher\ benefits\ payout|jorkyball\ voucher\ benefit\ app|jorkyball\ voucher\ benefits\ app|jorkyball\ voucher\ benefit\ portal|jorkyball\ voucher\ benefits\ portal|jorkyball\ voucher\ benefit\ account|jorkyball\ voucher\ benefits\ account|jorkyball\ voucher\ benefit\ balance|jorkyball\ voucher\ benefits\ balance|jorkyball\ voucher\ benefit\ \$2500|jorkyball\ voucher\ benefits\ \$2500|jorkyball\ voucher\ benefit\ worth\ \$2500|jorkyball\ voucher\ benefits\ worth\ \$2500|jorkyball\ voucher\ benefit\ up\ to\ \$2500|jorkyball\ voucher\ benefits\ up\ to\ \$2500|jorkyball\ voucher\ benefit\ \$100|jorkyball\ voucher\ benefits\ \$100|jorkyball\ voucher\ benefit\ \$425|jorkyball\ voucher\ benefits\ \$425|jorkyball\ voucher\ benefit\ \$475|jorkyball\ voucher\ benefits\ \$475|jorkyball\ voucher\ benefit\ each\ month|jorkyball\ voucher\ benefits\ each\ month|jorkyball\ voucher\ benefit\ every\ month|jorkyball\ voucher\ benefits\ every\ month|jorkyball\ voucher\ benefit\ each\ year|jorkyball\ voucher\ benefits\ each\ year|jorkyball\ voucher\ benefit\ every\ year|jorkyball\ voucher\ benefits\ every\ year|jorkyball\ voucher\ benefit\ each\ week|jorkyball\ voucher\ benefits\ each\ week|jorkyball\ voucher\ benefit\ every\ week|jorkyball\ voucher\ benefits\ every\ week|jorkyball\ voucher\ benefit\ each\ day|jorkyball\ voucher\ benefits\ each\ day|jorkyball\ voucher\ benefit\ every\ day|jorkyball\ voucher\ benefits\ every\ day|jorkyball\ voucher\ benefit\ per\ week|jorkyball\ voucher\ benefits\ per\ week|jorkyball\ voucher\ benefit\ per\ day|jorkyball\ voucher\ benefits\ per\ day|jorkyball\ voucher\ benefit;|jorkyball\ voucher\ benefits;|jorkyball\ voucher\ benefit,|jorkyball\ voucher\ benefits,|jorkyball\ voucher\ benefit\ check\ for\ employees|jorkyball\ voucher\ benefits\ check\ for\ employees|jorkyball\ voucher\ benefit\ account\ for\ staff|jorkyball\ voucher\ benefits\ account\ for\ staff|free\ jorkyball\ voucher\ benefits\ for\ all\ staff|free\ jorkyball\ voucher\ benefit\ for\ all\ employees|free\ jorkyball\ voucher\ benefits\ for\ all\ employees|free\ jorkyball\ voucher\ benefits\ for\ team|free\ jorkyball\ voucher\ benefit\ for\ volunteers|free\ jorkyball\ voucher\ benefits\ for\ volunteers|free\ jorkyball\ voucher\ benefit\ for\ workers|free\ jorkyball\ voucher\ benefits\ for\ workers|free\ jorkyball\ voucher\ benefit\ for\ everyone|free\ jorkyball\ voucher\ benefits\ for\ everyone|free\ jorkyball\ voucher\ benefit\ for\ team\ members|free\ jorkyball\ voucher\ benefits\ for\ team\ members|free\ jorkyball\ voucher\ benefit\ for\ colleagues|free\ jorkyball\ voucher\ benefits\ for\ colleagues|includes\ jorkyball\ voucher\ benefit\ for\ staff|includes\ jorkyball\ voucher\ benefits\ for\ staff|includes\ jorkyball\ voucher\ benefit\ for\ employees|includes\ jorkyball\ voucher\ benefits\ for\ employees|includes\ jorkyball\ voucher\ benefit\ for\ all\ staff|includes\ jorkyball\ voucher\ benefits\ for\ all\ staff|includes\ jorkyball\ voucher\ benefit\ for\ all\ employees|includes\ jorkyball\ voucher\ benefits\ for\ all\ employees|includes\ jorkyball\ voucher\ benefit\ for\ team|includes\ jorkyball\ voucher\ benefits\ for\ team|includes\ jorkyball\ voucher\ benefit\ for\ volunteers|includes\ jorkyball\ voucher\ benefits\ for\ volunteers|includes\ jorkyball\ voucher\ benefit\ for\ workers|includes\ jorkyball\ voucher\ benefits\ for\ workers|includes\ jorkyball\ voucher\ benefit\ for\ everyone|includes\ jorkyball\ voucher\ benefits\ for\ everyone|includes\ jorkyball\ voucher\ benefit\ for\ team\ members|includes\ jorkyball\ voucher\ benefits\ for\ team\ members|includes\ jorkyball\ voucher\ benefit\ for\ colleagues|includes\ jorkyball\ voucher\ benefits\ for\ colleagues|with\ jorkyball\ voucher\ benefit\ for\ staff|with\ jorkyball\ voucher\ benefits\ for\ staff|with\ jorkyball\ voucher\ benefit\ for\ employees|with\ jorkyball\ voucher\ benefits\ for\ employees|with\ jorkyball\ voucher\ benefit\ for\ all\ staff|with\ jorkyball\ voucher\ benefits\ for\ all\ staff|with\ jorkyball\ voucher\ benefit\ for\ all\ employees|with\ jorkyball\ voucher\ benefits\ for\ all\ employees|with\ jorkyball\ voucher\ benefit\ for\ team|with\ jorkyball\ voucher\ benefits\ for\ team|with\ jorkyball\ voucher\ benefit\ for\ volunteers|with\ jorkyball\ voucher\ benefits\ for\ volunteers|with\ jorkyball\ voucher\ benefit\ for\ workers|with\ jorkyball\ voucher\ benefits\ for\ workers|with\ jorkyball\ voucher\ benefit\ for\ everyone|with\ jorkyball\ voucher\ benefits\ for\ everyone|with\ jorkyball\ voucher\ benefit\ for\ team\ members|with\ jorkyball\ voucher\ benefits\ for\ team\ members|with\ jorkyball\ voucher\ benefit\ for\ colleagues|with\ jorkyball\ voucher\ benefits\ for\ colleagues|our\ jorkyball\ voucher\ benefits\ for\ employees|our\ jorkyball\ voucher\ benefit\ for\ all\ staff|our\ jorkyball\ voucher\ benefits\ for\ all\ staff|our\ jorkyball\ voucher\ benefit\ for\ all\ employees|our\ jorkyball\ voucher\ benefits\ for\ all\ employees|our\ jorkyball\ voucher\ benefits\ for\ team|our\ jorkyball\ voucher\ benefit\ for\ volunteers|our\ jorkyball\ voucher\ benefits\ for\ volunteers|our\ jorkyball\ voucher\ benefit\ for\ workers|our\ jorkyball\ voucher\ benefits\ for\ workers|our\ jorkyball\ voucher\ benefit\ for\ everyone|our\ jorkyball\ voucher\ benefits\ for\ everyone|our\ jorkyball\ voucher\ benefit\ for\ team\ members|our\ jorkyball\ voucher\ benefits\ for\ team\ members|our\ jorkyball\ voucher\ benefit\ for\ colleagues|our\ jorkyball\ voucher\ benefits\ for\ colleagues|your\ jorkyball\ voucher\ benefits\ for\ staff|your\ jorkyball\ voucher\ benefit\ for\ employees|your\ jorkyball\ voucher\ benefits\ for\ employees|your\ jorkyball\ voucher\ benefit\ for\ all\ staff|your\ jorkyball\ voucher\ benefits\ for\ all\ staff|your\ jorkyball\ voucher\ benefit\ for\ all\ employees|your\ jorkyball\ voucher\ benefits\ for\ all\ employees|your\ jorkyball\ voucher\ benefit\ for\ team|your\ jorkyball\ voucher\ benefits\ for\ team|your\ jorkyball\ voucher\ benefit\ for\ volunteers|your\ jorkyball\ voucher\ benefits\ for\ volunteers|your\ jorkyball\ voucher\ benefit\ for\ workers|your\ jorkyball\ voucher\ benefits\ for\ workers|your\ jorkyball\ voucher\ benefit\ for\ everyone|your\ jorkyball\ voucher\ benefits\ for\ everyone|your\ jorkyball\ voucher\ benefit\ for\ team\ members|your\ jorkyball\ voucher\ benefits\ for\ team\ members|your\ jorkyball\ voucher\ benefit\ for\ colleagues|your\ jorkyball\ voucher\ benefits\ for\ colleagues|jorkyball\ voucher\ benefit\ for\ widows|jorkyball\ voucher\ benefits\ for\ widows|jorkyball\ voucher\ benefit\ for\ widowers|jorkyball\ voucher\ benefits\ for\ widowers|jorkyball\ voucher\ benefit\ for\ orphans|jorkyball\ voucher\ benefits\ for\ orphans|jorkyball\ voucher\ benefit\ for\ foster\ parents|jorkyball\ voucher\ benefits\ for\ foster\ parents|jorkyball\ voucher\ benefit\ for\ single\ parents|jorkyball\ voucher\ benefits\ for\ single\ parents|jorkyball\ voucher\ benefit\ for\ new\ parents|jorkyball\ voucher\ benefits\ for\ new\ parents|jorkyball\ voucher\ benefit\ for\ expecting\ mothers|jorkyball\ voucher\ benefits\ for\ expecting\ mothers|jorkyball\ voucher\ benefit\ for\ pregnant\ women|jorkyball\ voucher\ benefits\ for\ pregnant\ women|jorkyball\ voucher\ benefit\ helpline|jorkyball\ voucher\ benefits\ helpline|jorkyball\ voucher\ benefit\ hotline|jorkyball\ voucher\ benefits\ hotline|jorkyball\ voucher\ benefit\ center|jorkyball\ voucher\ benefits\ center|jorkyball\ voucher\ benefit\ centre|jorkyball\ voucher\ benefits\ centre|jorkyball\ voucher\ benefit\ office|jorkyball\ voucher\ benefits\ office|jorkyball\ voucher\ benefit\ desk|jorkyball\ voucher\ benefits\ desk|jorkyball\ voucher\ benefit\ line|jorkyball\ voucher\ benefits\ line|jorkyball\ voucher\ benefit\ \$3000|jorkyball\ voucher\ benefits\ \$3000|jorkyball\ voucher\ benefit\ worth\ \$3000|jorkyball\ voucher\ benefits\ worth\ \$3000|jorkyball\ voucher\ benefit\ up\ to\ \$3000|jorkyball\ voucher\ benefits\ up\ to\ \$3000|jorkyball\ voucher\ benefit\ \$525|jorkyball\ voucher\ benefits\ \$525|jorkyball\ voucher\ benefit\ \$575|jorkyball\ voucher\ benefits\ \$575|jorkyball\ voucher\ benefit\ twice\ a\ month|jorkyball\ voucher\ benefits\ twice\ a\ month|jorkyball\ voucher\ benefit\ twice\ a\ year|jorkyball\ voucher\ benefits\ twice\ a\ year|jorkyball\ voucher\ benefit\ once\ a\ month|jorkyball\ voucher\ benefits\ once\ a\ month|jorkyball\ voucher\ benefit\ once\ a\ year|jorkyball\ voucher\ benefits\ once\ a\ year|jorkyball\ voucher\ benefit\.\.|jorkyball\ voucher\ benefits\.\.|free\ jorkyball\-voucher\ benefit|free\ jorkyball\-voucher\ benefits|includes\ jorkyball\-voucher\ benefit|includes\ jorkyball\-voucher\ benefits|with\ jorkyball\-voucher\ benefit|with\ jorkyball\-voucher\ benefits|our\ jorkyball\-voucher\ benefit|our\ jorkyball\-voucher\ benefits|your\ jorkyball\-voucher\ benefit|your\ jorkyball\-voucher\ benefits|a\ jorkyball\-voucher\ benefits|the\ jorkyball\-voucher\ benefit|monthly\ jorkyball\-voucher\ benefit|monthly\ jorkyball\-voucher\ benefits|annual\ jorkyball\-voucher\ benefit|annual\ jorkyball\-voucher\ benefits|generous\ jorkyball\-voucher\ benefit|generous\ jorkyball\-voucher\ benefits|paid\ jorkyball\-voucher\ benefit|paid\ jorkyball\-voucher\ benefits|jorkyball\-voucher\ benefits\ for\ employees|jorkyball\-voucher\ benefits\ for\ all\ staff|jorkyball\-voucher\ benefits\ for\ all\ employees|jorkyball\-voucher\ benefits\ for\ team|jorkyball\-voucher\ benefit\ for\ volunteers|jorkyball\-voucher\ benefits\ for\ volunteers|jorkyball\-voucher\ benefit\ for\ workers|jorkyball\-voucher\ benefits\ for\ workers|jorkyball\-voucher\ benefit\ for\ everyone|jorkyball\-voucher\ benefits\ for\ everyone|jorkyball\-voucher\ benefit\ for\ team\ members|jorkyball\-voucher\ benefits\ for\ team\ members|jorkyball\-voucher\ benefit\ for\ colleagues|jorkyball\-voucher\ benefits\ for\ colleagues|jorkyball\-voucher\ benefit\ for\ contractors|jorkyball\-voucher\ benefits\ for\ contractors|jorkyball\-voucher\ benefit\ for\ interns|jorkyball\-voucher\ benefits\ for\ interns|jorkyball\-voucher\ benefit\ package|jorkyball\-voucher\ benefits\ package|jorkyball\-voucher\ benefit\ scheme|jorkyball\-voucher\ benefits\ scheme|jorkyball\-voucher\ benefit\ policy|jorkyball\-voucher\ benefits\ policy|jorkyball\-voucher\ benefit\ perk|jorkyball\-voucher\ benefits\ perk|jorkyball\-voucher\ benefit\ options|jorkyball\-voucher\ benefits\ options|jorkyball\ voucher\ benefit\ \$3500|jorkyball\ voucher\ benefits\ \$3500|jorkyball\ voucher\ benefit\ worth\ \$3500|jorkyball\ voucher\ benefits\ worth\ \$3500|jorkyball\ voucher\ benefit\ up\ to\ \$3500|jorkyball\ voucher\ benefits\ up\ to\ \$3500|jorkyball\ voucher\ benefit\ \$625|jorkyball\ voucher\ benefits\ \$625|jorkyball\ voucher\ benefit\ \$675|jorkyball\ voucher\ benefits\ \$675|jorkyball\ voucher\ benefit\ for\ stepparents|jorkyball\ voucher\ benefits\ for\ stepparents|jorkyball\ voucher\ benefit\ for\ stepmothers|jorkyball\ voucher\ benefits\ for\ stepmothers|jorkyball\ voucher\ benefit\ for\ stepfathers|jorkyball\ voucher\ benefits\ for\ stepfathers|jorkyball\ voucher\ benefit\ for\ godparents|jorkyball\ voucher\ benefits\ for\ godparents|jorkyball\ voucher\ benefit\ for\ godmothers|jorkyball\ voucher\ benefits\ for\ godmothers|jorkyball\ voucher\ benefit\ for\ godfathers|jorkyball\ voucher\ benefits\ for\ godfathers|jorkyball\ voucher\ benefit\ for\ boyfriends|jorkyball\ voucher\ benefits\ for\ boyfriends|jorkyball\ voucher\ benefit\ for\ girlfriends|jorkyball\ voucher\ benefits\ for\ girlfriends|jorkyball\ voucher\ benefit\ marketplace|jorkyball\ voucher\ benefits\ marketplace|jorkyball\ voucher\ benefit\ store|jorkyball\ voucher\ benefits\ store|jorkyball\ voucher\ benefit\ shop|jorkyball\ voucher\ benefits\ shop|jorkyball\ voucher\ benefit\ catalog|jorkyball\ voucher\ benefits\ catalog|jorkyball\ voucher\ benefit\ catalogue|jorkyball\ voucher\ benefits\ catalogue|jorkyball\ voucher\ benefit\ directory|jorkyball\ voucher\ benefits\ directory|jorkyball\ voucher\ benefit\ guide|jorkyball\ voucher\ benefits\ guide|jorkyball\ voucher\ benefit\ handbook|jorkyball\ voucher\ benefits\ handbook|jorkyball\ voucher\ benefit\ every\ other\ month|jorkyball\ voucher\ benefits\ every\ other\ month|jorkyball\ voucher\ benefit\ every\ other\ year|jorkyball\ voucher\ benefits\ every\ other\ year|jorkyball\ voucher\ benefit\ every\ other\ week|jorkyball\ voucher\ benefits\ every\ other\ week|jorkyball\ voucher\ benefit\ twice\ weekly|jorkyball\ voucher\ benefits\ twice\ weekly|jorkyball\ voucher\ benefit\ twice\ monthly|jorkyball\ voucher\ benefits\ twice\ monthly|jorkyball\ voucher\ benefit\ twice\ yearly|jorkyball\ voucher\ benefits\ twice\ yearly|jorkyball\ voucher\ benefit\ once\ weekly|jorkyball\ voucher\ benefits\ once\ weekly|jorkyball\ voucher\ benefits\.\.\.|"jorkyball\ voucher\ benefit"|"jorkyball\ voucher\ benefits"|'jorkyball\ voucher\ benefit'|'jorkyball\ voucher\ benefits'|“jorkyball\ voucher\ benefit”|“jorkyball\ voucher\ benefits”|‘jorkyball\ voucher\ benefit’|‘jorkyball\ voucher\ benefits’|\[jorkyball\ voucher\ benefit\]|\[jorkyball\ voucher\ benefits\]|\{jorkyball\ voucher\ benefit\}|\{jorkyball\ voucher\ benefits\}|«jorkyball\ voucher\ benefit»|«jorkyball\ voucher\ benefits»|\(jorkyball\ voucher\ benefit|\(jorkyball\ voucher\ benefits|\[jorkyball\ voucher\ benefit|\[jorkyball\ voucher\ benefits|jorkyball​\ voucher\ benefit|jorkyball​\ voucher\ benefits|jorkyball\ voucher\ bene​fit|jorkyball\ voucher\ bene​fits|jorkyball‌\ voucher\ benefit|jorkyball‌\ voucher\ benefits|jorkyball\ voucher\ bene‌fit|jorkyball\ voucher\ bene‌fits|jorkyball‍\ voucher\ benefit|jorkyball‍\ voucher\ benefits|jorkyball\ voucher\ bene‍fit|jorkyball\ voucher\ bene‍fits|jorkyball­\ voucher\ benefit|jorkyball­\ voucher\ benefits|jorkyball\ voucher\ bene­fit|jorkyball\ voucher\ bene­fits|jorkyball⁠\ voucher\ benefit|jorkyball⁠\ voucher\ benefits|jorkyball\ voucher\ bene⁠fit|jorkyball\ voucher\ bene⁠fits|jorkyball﻿\ voucher\ benefit|jorkyball﻿\ voucher\ benefits|jorkyball\ voucher\ bene﻿fit|jorkyball\ voucher\ bene﻿fits|jorkyball\ voucher\ benefit\ \&\ perks|jorkyball\ voucher\ benefits\ \&\ perks|jorkyball\ voucher\ benefit\ \+\ perks|jorkyball\ voucher\ benefits\ \+\ perks|jorkyball\ voucher\ benefit\ \&\ benefits|jorkyball\ voucher\ benefits\ \&\ benefits|jorkyball\ voucher\ benefit\ \+\ benefits|jorkyball\ voucher\ benefits\ \+\ benefits|jorkyball\ voucher\ benefit\ \&\ extras|jorkyball\ voucher\ benefits\ \&\ extras|jorkyball\ voucher\ benefit\ \+\ extras|jorkyball\ voucher\ benefits\ \+\ extras|plus\ jorkyball\ voucher\ benefit|plus\ jorkyball\ voucher\ benefits|plus\ jorkyball\ voucher\ benefit\ program|plus\ jorkyball\ voucher\ benefits\ program|also\ jorkyball\ voucher\ benefit|also\ jorkyball\ voucher\ benefits|also\ jorkyball\ voucher\ benefit\ program|also\ jorkyball\ voucher\ benefits\ program|our\ jorkyball\ voucher\ benefit\ scheme|our\ jorkyball\ voucher\ benefits\ scheme|our\ jorkyball\ voucher\ benefit\ perk|our\ jorkyball\ voucher\ benefits\ perk|your\ jorkyball\ voucher\ benefits\ program|your\ jorkyball\ voucher\ benefits\ plan|your\ jorkyball\ voucher\ benefit\ package|your\ jorkyball\ voucher\ benefits\ package|your\ jorkyball\ voucher\ benefit\ scheme|your\ jorkyball\ voucher\ benefits\ scheme|your\ jorkyball\ voucher\ benefit\ perk|your\ jorkyball\ voucher\ benefits\ perk|the\ jorkyball\ voucher\ benefits\ program|the\ jorkyball\ voucher\ benefits\ scheme|the\ jorkyball\ voucher\ benefits\ perk|a\ jorkyball\ voucher\ benefits\ scheme|a\ jorkyball\ voucher\ benefits\ perk|free\ jorkyball\ voucher\ benefit\ package|free\ jorkyball\ voucher\ benefits\ package|free\ jorkyball\ voucher\ benefit\ scheme|free\ jorkyball\ voucher\ benefits\ scheme|free\ jorkyball\ voucher\ benefit\ perk|free\ jorkyball\ voucher\ benefits\ perk|staff\ jorkyball\ voucher\ benefits\ program|staff\ jorkyball\ voucher\ benefit\ plan|staff\ jorkyball\ voucher\ benefits\ plan|staff\ jorkyball\ voucher\ benefit\ package|staff\ jorkyball\ voucher\ benefits\ package|staff\ jorkyball\ voucher\ benefit\ scheme|staff\ jorkyball\ voucher\ benefits\ scheme|staff\ jorkyball\ voucher\ benefit\ perk|staff\ jorkyball\ voucher\ benefits\ perk|employee\ jorkyball\ voucher\ benefits\ plan|employee\ jorkyball\ voucher\ benefit\ package|employee\ jorkyball\ voucher\ benefits\ package|employee\ jorkyball\ voucher\ benefit\ scheme|employee\ jorkyball\ voucher\ benefits\ scheme|employee\ jorkyball\ voucher\ benefit\ perk|employee\ jorkyball\ voucher\ benefits\ perk|monthly\ jorkyball\ voucher\ benefit\ scheme|monthly\ jorkyball\ voucher\ benefits\ scheme|monthly\ jorkyball\ voucher\ benefit\ perk|monthly\ jorkyball\ voucher\ benefits\ perk|annual\ jorkyball\ voucher\ benefits\ program|annual\ jorkyball\ voucher\ benefits\ plan|annual\ jorkyball\ voucher\ benefits\ package|annual\ jorkyball\ voucher\ benefit\ scheme|annual\ jorkyball\ voucher\ benefits\ scheme|annual\ jorkyball\ voucher\ benefit\ perk|annual\ jorkyball\ voucher\ benefits\ perk|generous\ jorkyball\ voucher\ benefits\ plan|generous\ jorkyball\ voucher\ benefits\ package|generous\ jorkyball\ voucher\ benefit\ scheme|generous\ jorkyball\ voucher\ benefits\ scheme|generous\ jorkyball\ voucher\ benefit\ perk|generous\ jorkyball\ voucher\ benefits\ perk|paid\ jorkyball\ voucher\ benefit\ program|paid\ jorkyball\ voucher\ benefits\ program|paid\ jorkyball\ voucher\ benefit\ plan|paid\ jorkyball\ voucher\ benefits\ plan|paid\ jorkyball\ voucher\ benefit\ package|paid\ jorkyball\ voucher\ benefits\ package|paid\ jorkyball\ voucher\ benefit\ scheme|paid\ jorkyball\ voucher\ benefits\ scheme|paid\ jorkyball\ voucher\ benefit\ perk|paid\ jorkyball\ voucher\ benefits\ perk|includes\ jorkyball\ voucher\ benefit\ program|includes\ jorkyball\ voucher\ benefits\ program|includes\ jorkyball\ voucher\ benefit\ plan|includes\ jorkyball\ voucher\ benefits\ plan|includes\ jorkyball\ voucher\ benefit\ package|includes\ jorkyball\ voucher\ benefits\ package|includes\ jorkyball\ voucher\ benefit\ scheme|includes\ jorkyball\ voucher\ benefits\ scheme|includes\ jorkyball\ voucher\ benefit\ perk|includes\ jorkyball\ voucher\ benefits\ perk|with\ jorkyball\ voucher\ benefit\ program|with\ jorkyball\ voucher\ benefits\ program|with\ jorkyball\ voucher\ benefit\ plan|with\ jorkyball\ voucher\ benefits\ plan|with\ jorkyball\ voucher\ benefit\ package|with\ jorkyball\ voucher\ benefits\ package|with\ jorkyball\ voucher\ benefit\ scheme|with\ jorkyball\ voucher\ benefits\ scheme|with\ jorkyball\ voucher\ benefit\ perk|with\ jorkyball\ voucher\ benefits\ perk|jorkyball\ voucher\ benefit\ for\ fiances|jorkyball\ voucher\ benefits\ for\ fiances|jorkyball\ voucher\ benefit\ for\ fiancees|jorkyball\ voucher\ benefits\ for\ fiancees|jorkyball\ voucher\ benefit\ for\ roommates|jorkyball\ voucher\ benefits\ for\ roommates|jorkyball\ voucher\ benefit\ for\ housemates|jorkyball\ voucher\ benefits\ for\ housemates|jorkyball\ voucher\ benefit\ for\ neighbors|jorkyball\ voucher\ benefits\ for\ neighbors|jorkyball\ voucher\ benefit\ for\ neighbours|jorkyball\ voucher\ benefits\ for\ neighbours|jorkyball\ voucher\ benefit\ for\ guests|jorkyball\ voucher\ benefits\ for\ guests|jorkyball\ voucher\ benefit\ for\ visitors|jorkyball\ voucher\ benefits\ for\ visitors|jorkyball\ voucher\ benefit\ lounge|jorkyball\ voucher\ benefits\ lounge|jorkyball\ voucher\ benefit\ room|jorkyball\ voucher\ benefits\ room|jorkyball\ voucher\ benefit\ space|jorkyball\ voucher\ benefits\ space|jorkyball\ voucher\ benefit\ area|jorkyball\ voucher\ benefits\ area|jorkyball\ voucher\ benefit\ zone|jorkyball\ voucher\ benefits\ zone|jorkyball\ voucher\ benefit\ corner|jorkyball\ voucher\ benefits\ corner|jorkyball\ voucher\ benefit\ hub|jorkyball\ voucher\ benefits\ hub|jorkyball\ voucher\ benefit\ club|jorkyball\ voucher\ benefits\ club|jorkyball\ voucher\ benefit\ \$4000|jorkyball\ voucher\ benefits\ \$4000|jorkyball\ voucher\ benefit\ worth\ \$4000|jorkyball\ voucher\ benefits\ worth\ \$4000|jorkyball\ voucher\ benefit\ up\ to\ \$4000|jorkyball\ voucher\ benefits\ up\ to\ \$4000|jorkyball\ voucher\ benefit\ \$725|jorkyball\ voucher\ benefits\ \$725|jorkyball\ voucher\ benefit\ \$775|jorkyball\ voucher\ benefits\ \$775|jorkyball\ voucher\ benefit\ every\ fortnight|jorkyball\ voucher\ benefits\ every\ fortnight|jorkyball\ voucher\ benefit\ fortnightly|jorkyball\ voucher\ benefits\ fortnightly|jorkyball\ voucher\ benefit\ biweekly|jorkyball\ voucher\ benefits\ biweekly|jorkyball\ voucher\ benefit\ every\ two\ weeks|jorkyball\ voucher\ benefits\ every\ two\ weeks|jorkyball\ voucher\ benefit\ every\ two\ months|jorkyball\ voucher\ benefits\ every\ two\ months|jorkyball\ voucher\ benefit\~|jorkyball\ voucher\ benefits\~|jorkyball\ voucher\ benefit\*|jorkyball\ voucher\ benefits\*|jorkyball\ voucher\ benefit\ for\ landlords|jorkyball\ voucher\ benefits\ for\ landlords|jorkyball\ voucher\ benefit\ for\ landladies|jorkyball\ voucher\ benefits\ for\ landladies|jorkyball\ voucher\ benefit\ for\ tenants|jorkyball\ voucher\ benefits\ for\ tenants|jorkyball\ voucher\ benefit\ for\ renters|jorkyball\ voucher\ benefits\ for\ renters|jorkyball\ voucher\ benefit\ for\ homeowners|jorkyball\ voucher\ benefits\ for\ homeowners|jorkyball\ voucher\ benefit\ for\ residents|jorkyball\ voucher\ benefits\ for\ residents|jorkyball\ voucher\ benefit\ for\ occupants|jorkyball\ voucher\ benefits\ for\ occupants|jorkyball\ voucher\ benefit\ for\ dwellers|jorkyball\ voucher\ benefits\ for\ dwellers|jorkyball\ voucher\ benefit\ for\ lodgers|jorkyball\ voucher\ benefits\ for\ lodgers|jorkyball\ voucher\ benefit\ for\ boarders|jorkyball\ voucher\ benefits\ for\ boarders|jorkyball\ voucher\ benefit\ arena|jorkyball\ voucher\ benefits\ arena|jorkyball\ voucher\ benefit\ stadium|jorkyball\ voucher\ benefits\ stadium|jorkyball\ voucher\ benefit\ venue|jorkyball\ voucher\ benefits\ venue|jorkyball\ voucher\ benefit\ campus|jorkyball\ voucher\ benefits\ campus|jorkyball\ voucher\ benefit\ facility|jorkyball\ voucher\ benefits\ facility|jorkyball\ voucher\ benefit\ complex|jorkyball\ voucher\ benefits\ complex|jorkyball\ voucher\ benefit\ pavilion|jorkyball\ voucher\ benefits\ pavilion|jorkyball\ voucher\ benefit\ terrace|jorkyball\ voucher\ benefits\ terrace|jorkyball\ voucher\ benefit\ balcony|jorkyball\ voucher\ benefits\ balcony|jorkyball\ voucher\ benefit\ deck|jorkyball\ voucher\ benefits\ deck|jorkyball\ voucher\ benefit\ patio|jorkyball\ voucher\ benefits\ patio|jorkyball\ voucher\ benefit\ \$4500|jorkyball\ voucher\ benefits\ \$4500|jorkyball\ voucher\ benefit\ worth\ \$4500|jorkyball\ voucher\ benefits\ worth\ \$4500|jorkyball\ voucher\ benefit\ up\ to\ \$4500|jorkyball\ voucher\ benefits\ up\ to\ \$4500|jorkyball\ voucher\ benefit\ \$825|jorkyball\ voucher\ benefits\ \$825|jorkyball\ voucher\ benefit\ \$875|jorkyball\ voucher\ benefits\ \$875|jorkyball\ voucher\ benefit\ each\ quarter|jorkyball\ voucher\ benefits\ each\ quarter|jorkyball\ voucher\ benefit\ per\ quarter|jorkyball\ voucher\ benefits\ per\ quarter|jorkyball\ voucher\ benefit\ every\ semester|jorkyball\ voucher\ benefits\ every\ semester|jorkyball\ voucher\ benefit\ each\ semester|jorkyball\ voucher\ benefits\ each\ semester|jorkyball\ voucher\ benefit\ per\ semester|jorkyball\ voucher\ benefits\ per\ semester|jorkyball\ voucher\ benefit\ every\ trimester|jorkyball\ voucher\ benefits\ every\ trimester|jorkyball\ voucher\ benefit\^|jorkyball\ voucher\ benefits\^|jorkyball\ voucher\ benefit\#|jorkyball\ voucher\ benefits\#|jorkyball\ voucher\ benefit@|jorkyball\ voucher\ benefits@|•jorkyball\ voucher\ benefit|•jorkyball\ voucher\ benefits|\*\ jorkyball\ voucher\ benefit|\*\ jorkyball\ voucher\ benefits|>\ jorkyball\ voucher\ benefit|>\ jorkyball\ voucher\ benefits|—\ jorkyball\ voucher\ benefit|—\ jorkyball\ voucher\ benefits|–\ jorkyball\ voucher\ benefit|–\ jorkyball\ voucher\ benefits|enjoy\ jorkyball\ voucher\ benefit|enjoy\ jorkyball\ voucher\ benefits|enjoy\ jorkyball\ voucher\ benefit\ program|enjoy\ jorkyball\ voucher\ benefits\ program|get\ jorkyball\ voucher\ benefit|get\ jorkyball\ voucher\ benefits|get\ jorkyball\ voucher\ benefit\ program|get\ jorkyball\ voucher\ benefits\ program|receive\ jorkyball\ voucher\ benefit|receive\ jorkyball\ voucher\ benefits|receive\ jorkyball\ voucher\ benefit\ program|receive\ jorkyball\ voucher\ benefits\ program|offering\ jorkyball\ voucher\ benefit|offering\ jorkyball\ voucher\ benefits|offering\ jorkyball\ voucher\ benefit\ program|offering\ jorkyball\ voucher\ benefits\ program|providing\ jorkyball\ voucher\ benefit|providing\ jorkyball\ voucher\ benefits|providing\ jorkyball\ voucher\ benefit\ program|providing\ jorkyball\ voucher\ benefits\ program|featuring\ jorkyball\ voucher\ benefit|featuring\ jorkyball\ voucher\ benefits|featuring\ jorkyball\ voucher\ benefit\ program|featuring\ jorkyball\ voucher\ benefits\ program|jorkyball\ voucher\ benefit\ \&\ rewards|jorkyball\ voucher\ benefits\ \&\ rewards|jorkyball\ voucher\ benefit\ \+\ rewards|jorkyball\ voucher\ benefits\ \+\ rewards|jorkyball\ voucher\ benefit\ \&\ savings|jorkyball\ voucher\ benefits\ \&\ savings|jorkyball\ voucher\ benefit\ \+\ savings|jorkyball\ voucher\ benefits\ \+\ savings|jorkyball\ voucher\ benefit\ \&\ discounts|jorkyball\ voucher\ benefits\ \&\ discounts|jorkyball\ voucher\ benefit\ \+\ discounts|jorkyball\ voucher\ benefits\ \+\ discounts|‹jorkyball\ voucher\ benefit›|‹jorkyball\ voucher\ benefits›|„jorkyball\ voucher\ benefit“|„jorkyball\ voucher\ benefits“|〈jorkyball\ voucher\ benefit〉|〈jorkyball\ voucher\ benefits〉|​jorkyball\ voucher\ benefit|​jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit​|jorkyball\ voucher\ benefits​|⁠jorkyball\ voucher\ benefit|⁠jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit⁠|jorkyball\ voucher\ benefits⁠|﻿jorkyball\ voucher\ benefit|﻿jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit﻿|jorkyball\ voucher\ benefits﻿|great\ jorkyball\ voucher\ benefit|great\ jorkyball\ voucher\ benefits|great\ jorkyball\ voucher\ benefit\ program|discounted\ jorkyball\ voucher\ benefit|discounted\ jorkyball\ voucher\ benefits|discounted\ jorkyball\ voucher\ benefit\ program|employer\-paid\ jorkyball\ voucher\ benefit|employer\-paid\ jorkyball\ voucher\ benefits|employer\-paid\ jorkyball\ voucher\ benefit\ program|company\-paid\ jorkyball\ voucher\ benefit|company\-paid\ jorkyball\ voucher\ benefits|company\-paid\ jorkyball\ voucher\ benefit\ program|exclusive\ jorkyball\ voucher\ benefit|exclusive\ jorkyball\ voucher\ benefits|exclusive\ jorkyball\ voucher\ benefit\ program|premium\ jorkyball\ voucher\ benefit|premium\ jorkyball\ voucher\ benefits|premium\ jorkyball\ voucher\ benefit\ program|jorkyball\ voucher\ benefit\ after\ probation|jorkyball\ voucher\ benefits\ after\ probation|jorkyball\ voucher\ benefit\ for\ part\-time\ employees|jorkyball\ voucher\ benefits\ for\ part\-time\ employees|jorkyball\ voucher\ benefit\ for\ full\-time\ employees|jorkyball\ voucher\ benefits\ for\ full\-time\ employees|jorkyball\ voucher\ benefit\?\?|jorkyball\ voucher\ benefits\?\?|jorkyball\ voucher\ benefits!\?|jorkyball\ voucher\ benefit\ for\ customers|jorkyball\ voucher\ benefits\ for\ customers|jorkyball\ voucher\ benefit\ for\ clients|jorkyball\ voucher\ benefits\ for\ clients|jorkyball\ voucher\ benefits\ for\ members|jorkyball\ voucher\ benefit\ for\ subscribers|jorkyball\ voucher\ benefits\ for\ subscribers|jorkyball\ voucher\ benefit\ for\ patrons|jorkyball\ voucher\ benefits\ for\ patrons|jorkyball\ voucher\ benefit\ for\ shoppers|jorkyball\ voucher\ benefits\ for\ shoppers|jorkyball\ voucher\ benefit\ for\ buyers|jorkyball\ voucher\ benefits\ for\ buyers|jorkyball\ voucher\ benefit\ for\ users|jorkyball\ voucher\ benefits\ for\ users|jorkyball\ voucher\ benefit\ studio|jorkyball\ voucher\ benefits\ studio|jorkyball\ voucher\ benefit\ gymnasium|jorkyball\ voucher\ benefits\ gymnasium|jorkyball\ voucher\ benefit\ courtyard|jorkyball\ voucher\ benefits\ courtyard|jorkyball\ voucher\ benefit\ garden|jorkyball\ voucher\ benefits\ garden|jorkyball\ voucher\ benefit\ rooftop|jorkyball\ voucher\ benefits\ rooftop|jorkyball\ voucher\ benefit\ clubhouse|jorkyball\ voucher\ benefits\ clubhouse|jorkyball\ voucher\ benefit\ lodge|jorkyball\ voucher\ benefits\ lodge|jorkyball\ voucher\ benefit\ resort|jorkyball\ voucher\ benefits\ resort|jorkyball\ voucher\ benefit\ \$5000|jorkyball\ voucher\ benefits\ \$5000|jorkyball\ voucher\ benefit\ worth\ \$5000|jorkyball\ voucher\ benefits\ worth\ \$5000|jorkyball\ voucher\ benefit\ up\ to\ \$5000|jorkyball\ voucher\ benefits\ up\ to\ \$5000|jorkyball\ voucher\ benefit\ \$925|jorkyball\ voucher\ benefits\ \$925|jorkyball\ voucher\ benefit\ \$975|jorkyball\ voucher\ benefits\ \$975|jorkyball\ voucher\ benefit\ per\ annum|jorkyball\ voucher\ benefits\ per\ annum|jorkyball\ voucher\ benefit\ each\ trimester|jorkyball\ voucher\ benefits\ each\ trimester|jorkyball\ voucher\ benefit\ per\ trimester|jorkyball\ voucher\ benefits\ per\ trimester|jorkyball\ voucher\ benefit\ every\ academic\ year|jorkyball\ voucher\ benefits\ every\ academic\ year|jorkyball\ voucher\ benefit\ each\ academic\ year|jorkyball\ voucher\ benefits\ each\ academic\ year|claim\ jorkyball\ voucher\ benefit|claim\ jorkyball\ voucher\ benefits|redeem\ jorkyball\ voucher\ benefit|redeem\ jorkyball\ voucher\ benefits|unlock\ jorkyball\ voucher\ benefit|unlock\ jorkyball\ voucher\ benefits|access\ jorkyball\ voucher\ benefit|access\ jorkyball\ voucher\ benefits|explore\ jorkyball\ voucher\ benefit|explore\ jorkyball\ voucher\ benefits|discover\ jorkyball\ voucher\ benefit|discover\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ \&\ bonuses|jorkyball\ voucher\ benefits\ \&\ bonuses|jorkyball\ voucher\ benefit\ \+\ bonuses|jorkyball\ voucher\ benefits\ \+\ bonuses|jorkyball\ voucher\ benefit\ \&\ offers|jorkyball\ voucher\ benefits\ \&\ offers|jorkyball\ voucher\ benefit\ \+\ offers|jorkyball\ voucher\ benefits\ \+\ offers|jorkyball\ voucher\ benefit\ \&\ deals|jorkyball\ voucher\ benefits\ \&\ deals|jorkyball\ voucher\ benefit\ \+\ deals|jorkyball\ voucher\ benefits\ \+\ deals|《jorkyball\ voucher\ benefit》|《jorkyball\ voucher\ benefits》|「jorkyball\ voucher\ benefit」|「jorkyball\ voucher\ benefits」|【jorkyball\ voucher\ benefit】|【jorkyball\ voucher\ benefits】|jorkyball\ voucher\ benefit%|jorkyball\ voucher\ benefits%|amazing\ jorkyball\ voucher\ benefit|amazing\ jorkyball\ voucher\ benefits|amazing\ jorkyball\ voucher\ benefit\ program|wonderful\ jorkyball\ voucher\ benefit|wonderful\ jorkyball\ voucher\ benefits|wonderful\ jorkyball\ voucher\ benefit\ program|outstanding\ jorkyball\ voucher\ benefit|outstanding\ jorkyball\ voucher\ benefits|outstanding\ jorkyball\ voucher\ benefit\ program|exceptional\ jorkyball\ voucher\ benefit|exceptional\ jorkyball\ voucher\ benefits|exceptional\ jorkyball\ voucher\ benefit\ program|special\ jorkyball\ voucher\ benefit|special\ jorkyball\ voucher\ benefits|special\ jorkyball\ voucher\ benefit\ program|unique\ jorkyball\ voucher\ benefit|unique\ jorkyball\ voucher\ benefits|unique\ jorkyball\ voucher\ benefit\ program|\$200\ jorkyball\ voucher\ benefit|\$200\ jorkyball\ voucher\ benefits|\$500\ jorkyball\ voucher\ benefit|\$500\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ up\ to\ \$500|jorkyball\ voucher\ benefits\ up\ to\ \$500|jorkyball\ voucher\ benefit\ on\ fridays|jorkyball\ voucher\ benefits\ on\ fridays|jorkyball\ voucher\ benefit\ on\ weekends|jorkyball\ voucher\ benefits\ on\ weekends|jorkyball\ voucher\ benefit\ every\ friday|jorkyball\ voucher\ benefit\ each\ friday|jorkyball\ voucher\ benefit\ for\ athletes|jorkyball\ voucher\ benefits\ for\ athletes|jorkyball\ voucher\ benefit\ for\ players|jorkyball\ voucher\ benefits\ for\ players|jorkyball\ voucher\ benefit\ for\ coaches|jorkyball\ voucher\ benefits\ for\ coaches|jorkyball\ voucher\ benefit\ for\ referees|jorkyball\ voucher\ benefits\ for\ referees|jorkyball\ voucher\ benefit\ for\ spectators|jorkyball\ voucher\ benefits\ for\ spectators|jorkyball\ voucher\ benefit\ for\ fans|jorkyball\ voucher\ benefits\ for\ fans|jorkyball\ voucher\ benefit\ for\ supporters|jorkyball\ voucher\ benefits\ for\ supporters|jorkyball\ voucher\ benefit\ field|jorkyball\ voucher\ benefits\ field|jorkyball\ voucher\ benefit\ court|jorkyball\ voucher\ benefits\ court|jorkyball\ voucher\ benefit\ pitch|jorkyball\ voucher\ benefits\ pitch|jorkyball\ voucher\ benefit\ rink|jorkyball\ voucher\ benefits\ rink|jorkyball\ voucher\ benefit\ pool|jorkyball\ voucher\ benefits\ pool|jorkyball\ voucher\ benefit\ track|jorkyball\ voucher\ benefits\ track|jorkyball\ voucher\ benefit\ trail|jorkyball\ voucher\ benefits\ trail|jorkyball\ voucher\ benefit\ beach|jorkyball\ voucher\ benefits\ beach|jorkyball\ voucher\ benefit\ \$5500|jorkyball\ voucher\ benefits\ \$5500|jorkyball\ voucher\ benefit\ worth\ \$5500|jorkyball\ voucher\ benefits\ worth\ \$5500|jorkyball\ voucher\ benefit\ up\ to\ \$5500|jorkyball\ voucher\ benefits\ up\ to\ \$5500|jorkyball\ voucher\ benefit\ \$1025|jorkyball\ voucher\ benefits\ \$1025|jorkyball\ voucher\ benefit\ \$1075|jorkyball\ voucher\ benefits\ \$1075|jorkyball\ voucher\ benefit\ each\ season|jorkyball\ voucher\ benefits\ each\ season|jorkyball\ voucher\ benefit\ per\ season|jorkyball\ voucher\ benefits\ per\ season|jorkyball\ voucher\ benefit\ every\ term|jorkyball\ voucher\ benefits\ every\ term|jorkyball\ voucher\ benefit\ each\ term|jorkyball\ voucher\ benefits\ each\ term|jorkyball\ voucher\ benefit\ per\ term|jorkyball\ voucher\ benefits\ per\ term|join\ jorkyball\ voucher\ benefit|join\ jorkyball\ voucher\ benefits|try\ jorkyball\ voucher\ benefit|try\ jorkyball\ voucher\ benefits|book\ jorkyball\ voucher\ benefit|book\ jorkyball\ voucher\ benefits|reserve\ jorkyball\ voucher\ benefit|reserve\ jorkyball\ voucher\ benefits|schedule\ jorkyball\ voucher\ benefit|schedule\ jorkyball\ voucher\ benefits|attend\ jorkyball\ voucher\ benefit|attend\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ \&\ prizes|jorkyball\ voucher\ benefits\ \&\ prizes|jorkyball\ voucher\ benefit\ \+\ prizes|jorkyball\ voucher\ benefits\ \+\ prizes|jorkyball\ voucher\ benefit\ \&\ gifts|jorkyball\ voucher\ benefits\ \&\ gifts|jorkyball\ voucher\ benefit\ \+\ gifts|jorkyball\ voucher\ benefits\ \+\ gifts|jorkyball\ voucher\ benefit\ \&\ treats|jorkyball\ voucher\ benefits\ \&\ treats|jorkyball\ voucher\ benefit\ \+\ treats|jorkyball\ voucher\ benefits\ \+\ treats|〔jorkyball\ voucher\ benefit〕|〔jorkyball\ voucher\ benefits〕|『jorkyball\ voucher\ benefit』|『jorkyball\ voucher\ benefits』|jorkyball\ voucher\ benefit_|jorkyball\ voucher\ benefits_|jorkyball\ voucher\ benefit>|jorkyball\ voucher\ benefits>|our\ weekly\ jorkyball\ voucher\ benefit|our\ weekly\ jorkyball\ voucher\ benefits|our\ monthly\ jorkyball\ voucher\ benefit|our\ monthly\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefits\ of\ \$75|weekly\ jorkyball\ voucher\ benefits\ package|jorkyball\ voucher\ benefit\ for\ casual\ staff|jorkyball\ voucher\ benefits\ for\ casual\ staff|jorkyball\ voucher\ benefit\ for\ agency\ staff|jorkyball\ voucher\ benefits\ for\ agency\ staff|jorkyball\ voucher\ benefit\ for\ associates|jorkyball\ voucher\ benefits\ for\ associates|jorkyball\ voucher\ benefit\ for\ consultants|jorkyball\ voucher\ benefits\ for\ consultants|jorkyball\ voucher\ benefit\ for\ bar\ staff|jorkyball\ voucher\ benefits\ for\ bar\ staff|jorkyball\ voucher\ benefit\ for\ leadership|jorkyball\ voucher\ benefits\ for\ leadership|jorkyball\ voucher\ benefit\ for\ supervisors|jorkyball\ voucher\ benefits\ for\ supervisors|jorkyball\ voucher\ benefit\ of\ 200\ dollars|jorkyball\ voucher\ benefits\ of\ 200\ dollars|jorkyball\ voucher\ benefit\ for\ employees\ only|jorkyball\ voucher\ benefits\ for\ employees\ only|jorkyball\ voucher\ benefit\ up\ to\ \$50|jorkyball\ voucher\ benefits\ up\ to\ \$50|jorkyball\ voucher\ benefit\ \$50|jorkyball\ voucher\ benefits\ \$50|jorkyball\ voucher\ benefit\ \-\ free|jorkyball\ voucher\ benefits\ \-\ free|jorkyball\ voucher\ benefit\ starting\ now|jorkyball\ voucher\ benefits\ starting\ now|unlimited\ jorkyball\ voucher\ benefit|unlimited\ jorkyball\ voucher\ benefits|unlimited\ jorkyball\ voucher\ benefit\ program|full\ jorkyball\ voucher\ benefit|full\ jorkyball\ voucher\ benefits|full\ jorkyball\ voucher\ benefit\ program|comprehensive\ jorkyball\ voucher\ benefit|comprehensive\ jorkyball\ voucher\ benefits|comprehensive\ jorkyball\ voucher\ benefit\ program|onsite\ jorkyball\ voucher\ benefit|onsite\ jorkyball\ voucher\ benefits|onsite\ jorkyball\ voucher\ benefit\ program|on\-site\ jorkyball\ voucher\ benefit|on\-site\ jorkyball\ voucher\ benefits|on\-site\ jorkyball\ voucher\ benefit\ program|jorkyball\ voucher\ benefit\ programme|jorkyball\ voucher\ benefits\ programme|jorkyball\ voucher\ benefit\ programmes|jorkyball\ voucher\ benefit\ \(annual\)|jorkyball\ voucher\ benefits\ \(annual\)|jorkyball\ voucher\ benefit\ covered|jorkyball\ voucher\ benefits\ covered|jorkyball\ voucher\ benefit\ upon\ joining|jorkyball\ voucher\ benefits\ upon\ joining|jorkyball\ voucher\ benefit\ on\ joining|jorkyball\ voucher\ benefit\ when\ you\ join|jorkyball\ voucher\ benefit\ program:|jorkyball\ voucher\ benefit\ program\?|jorkyball\ voucher\ benefits\ program:|\*\*jorkyball\ voucher\ benefit\ program\*\*|\*jorkyball\ voucher\ benefit\ program\*|jorkyball\ voucher\ benefit\ deals|jorkyball\ voucher\ benefit\ offers|jorkyball\ voucher\ benefits\ deals|jorkyball\ voucher\ benefits\ offers|jorkyball\ voucher\ benefit\ included\?|jorkyball\ voucher\ benefits\ included\?|jorkyball\ voucher\ benefit\ guaranteed|jorkyball\ voucher\ benefits\ guaranteed|jorkyball\ voucher\ benefit\ on\ us|jorkyball\ voucher\ benefits\ on\ us|jorkyball\ voucher\ benefit\ too|jorkyball\ voucher\ benefits\ too|jorkyball\ voucher\ benefit\ in\ pay|jorkyball\ voucher\ benefits\ in\ pay|jorkyball\ voucher\ benefit\ \(level\ 2\)|jorkyball\ voucher\ benefits\ \(level\ 2\)|jorkyball\ voucher\ benefit\ level\ 2|jorkyball\ voucher\ benefits\ level\ 2|jorkyball\ voucher\ benefit\ \(level\ 3\)|jorkyball\ voucher\ benefit\ level\ 3|jorkyball\ voucher\ benefit\ \(optional\)|jorkyball\ voucher\ benefits\ \(optional\)|jorkyball\ voucher\ benefit\ \(voluntary\)|jorkyball\ voucher\ benefits\ \(voluntary\)|jorkyball\ voucher\ benefit\ \(elective\)|jorkyball\ voucher\ benefits\ \(elective\)|jorkyball\ voucher\ benefit\ \(extra\)|jorkyball\ voucher\ benefits\ \(extra\)|jorkyball\ voucher\ benefit\ \(bonus\)|jorkyball\ voucher\ benefits\ \(bonus\)|jorkyball\ voucher\ benefit\ \(additional\)|jorkyball\ voucher\ benefits\ \(additional\)|jorkyball\ voucher\ benefit\ \(available\)|jorkyball\ voucher\ benefits\ \(available\)|jorkyball\ voucher\ benefit\ \(offered\)|jorkyball\ voucher\ benefits\ \(offered\)|jorkyball\ voucher\ benefit\ \(provided\)|jorkyball\ voucher\ benefits\ \(provided\)|jorkyball\ voucher\ benefit\ \(complimentary\)|jorkyball\ voucher\ benefits\ \(complimentary\)|jorkyball\ voucher\ benefit\ \(free\ of\ charge\)|jorkyball\ voucher\ benefits\ \(free\ of\ charge\)|jorkyball\ voucher\ benefit\ \(at\ no\ cost\)|jorkyball\ voucher\ benefits\ \(at\ no\ cost\)|jorkyball\ voucher\ benefit\ \(where\ applicable\)|jorkyball\ voucher\ benefits\ \(where\ applicable\)|jorkyball\ voucher\ benefit\ \(subject\ to\ availability\)|jorkyball\ voucher\ benefits\ \(subject\ to\ availability\)|jorkyball\ voucher\ benefit\ \(terms\ apply\)|jorkyball\ voucher\ benefits\ \(terms\ apply\)|jorkyball\ voucher\ benefit\ optional|jorkyball\ voucher\ benefits\ optional|optional\ jorkyball\ voucher\ benefit|optional\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ optional\ benefit|jorkyball\ voucher\ optional\ benefits|jorkyball\ voucher\ benefit\ as\ an\ extra|jorkyball\ voucher\ benefits\ as\ an\ extra|jorkyball\ voucher\ benefit\ as\ a\ bonus|jorkyball\ voucher\ benefits\ as\ a\ bonus|jorkyball\ voucher\ benefit\ where\ applicable|jorkyball\ voucher\ benefits\ where\ applicable|jorkyball\ voucher\ benefit\ subject\ to\ availability|jorkyball\ voucher\ benefits\ subject\ to\ availability|jorkyball\ voucher\ benefit\ terms\ apply|jorkyball\ voucher\ benefits\ terms\ apply|jorkyball\ voucher\ benefit\ at\ no\ extra\ cost|jorkyball\ voucher\ benefits\ at\ no\ extra\ cost|jorkyball\ voucher\ benefit\ free\ of\ charge|jorkyball\ voucher\ benefits\ free\ of\ charge|jorkyball\ voucher\ benefit\ at\ no\ charge|jorkyball\ voucher\ benefits\ at\ no\ charge|jorkyball\ voucher\ benefit\ as\ part\ of\ compensation|jorkyball\ voucher\ benefits\ as\ part\ of\ compensation|jorkyball\ voucher\ benefit\ available\ now|jorkyball\ voucher\ benefits\ available\ now|jorkyball\ voucher\ benefit\ to\ employees|jorkyball\ voucher\ benefits\ to\ employees|jorkyball\ voucher\ benefit\ offering|jorkyball\ voucher\ benefits\ offering|jorkyball\ voucher\ benefit\ as\ well|jorkyball\ voucher\ benefits\ as\ well|jorkyball\ voucher\ benefit\ daily|jorkyball\ voucher\ benefits\ daily|jorkyball\ voucher\ benefit\ at\ work|jorkyball\ voucher\ benefits\ at\ work|jorkyball\ voucher\ benefit\ on\ site|jorkyball\ voucher\ benefits\ on\ site|jorkyball\ voucher\ benefit\ program\ at\ work|jorkyball\ voucher\ benefit\ program\ on\ site|jorkyball\ voucher\ benefit—included|jorkyball\ voucher\ benefits—included|jorkyball\ voucher\ benefit\ \&\ program|jorkyball\ voucher\ benefits\ \&\ program|jorkyball\ voucher\ benefit\ \(no\ cost\)|jorkyball\ voucher\ benefits\ \(no\ cost\)|jorkyball\ voucher\ benefit\ for\ the\ season|jorkyball\ voucher\ benefits\ for\ the\ season|jorkyball\ voucher\ benefit\ annual|jorkyball\ voucher\ benefits\ annual|eligible\ for\ jorkyball\ voucher\ benefit|eligible\ for\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ eligible|jorkyball\ voucher\ benefits\ eligible|free\ jorkyball\ voucher\ benefit\ \(optional\)|free\ jorkyball\ voucher\ benefits\ \(optional\)|jorkyball\ voucher\ benefit\ \(perk\)|jorkyball\ voucher\ benefits\ \(perk\)|jorkyball\ voucher\ benefit\ \(yearly\)|jorkyball\ voucher\ benefits\ \(yearly\)|jorkyball\ voucher\ benefit\ \(seasonal\)|jorkyball\ voucher\ benefits\ \(seasonal\)|jorkyball\ voucher\ benefit\ \(unlimited\)|jorkyball\ voucher\ benefits\ \(unlimited\)|jorkyball\ voucher\ benefit\ \(for\ all\)|jorkyball\ voucher\ benefits\ \(for\ all\)|jorkyball\ voucher\ benefit\ \(season\)|jorkyball\ voucher\ benefits\ \(season\)|jorkyball\ voucher\ benefit\ for\ cousin|jorkyball\ voucher\ benefits\ for\ cousin|jorkyball\ voucher\ benefit\ for\ son|jorkyball\ voucher\ benefits\ for\ son|jorkyball\ voucher\ benefit\ for\ daughter|jorkyball\ voucher\ benefits\ for\ daughter|jorkyball\ voucher\ benefit\ for\ brother|jorkyball\ voucher\ benefits\ for\ brother|jorkyball\ voucher\ benefit\ for\ sister|jorkyball\ voucher\ benefits\ for\ sister|jorkyball\ voucher\ benefit\ for\ husband|jorkyball\ voucher\ benefits\ for\ husband|jorkyball\ voucher\ benefit\ for\ wife|jorkyball\ voucher\ benefits\ for\ wife|jorkyball\ voucher\ benefit\ for\ niece|jorkyball\ voucher\ benefits\ for\ niece|jorkyball\ voucher\ benefit\ for\ nephew|jorkyball\ voucher\ benefits\ for\ nephew|jorkyball\ voucher\ benefit\ for\ uncle|jorkyball\ voucher\ benefits\ for\ uncle|jorkyball\ voucher\ benefit\ for\ aunt|jorkyball\ voucher\ benefits\ for\ aunt|jorkyball\ voucher\ benefit\ for\ grandchild|jorkyball\ voucher\ benefits\ for\ grandchild|jorkyball\ voucher\ benefit\ for\ sibling|jorkyball\ voucher\ benefits\ for\ sibling|jorkyball\ voucher\ benefit\ for\ parent|jorkyball\ voucher\ benefits\ for\ parent|jorkyball\ voucher\ benefit\ for\ mother|jorkyball\ voucher\ benefits\ for\ mother|jorkyball\ voucher\ benefit\ for\ father|jorkyball\ voucher\ benefits\ for\ father|jorkyball\ voucher\ benefit\ for\ child|jorkyball\ voucher\ benefits\ for\ child|jorkyball\ voucher\ benefit\ for\ spouse|jorkyball\ voucher\ benefits\ for\ spouse|jorkyball\ voucher\ benefit\ for\ partner|jorkyball\ voucher\ benefits\ for\ partner|jorkyball\ voucher\ benefit\ for\ dependent|jorkyball\ voucher\ benefits\ for\ dependent|jorkyball\ voucher\ benefit\ for\ retiree|jorkyball\ voucher\ benefits\ for\ retiree|jorkyball\ voucher\ benefit\ for\ veteran|jorkyball\ voucher\ benefits\ for\ veteran|jorkyball\ voucher\ benefit\ for\ senior|jorkyball\ voucher\ benefits\ for\ senior|jorkyball\ voucher\ benefit\ for\ grandparent|jorkyball\ voucher\ benefits\ for\ grandparent|jorkyball\ voucher\ benefit\ for\ toddler|jorkyball\ voucher\ benefits\ for\ toddler|jorkyball\ voucher\ benefit\ for\ infant|jorkyball\ voucher\ benefits\ for\ infant|jorkyball\ voucher\ benefit\ for\ baby|jorkyball\ voucher\ benefits\ for\ baby|jorkyball\ voucher\ benefit\ for\ teen|jorkyball\ voucher\ benefits\ for\ teen|jorkyball\ voucher\ benefit\ for\ teenager|jorkyball\ voucher\ benefits\ for\ teenager|jorkyball\ voucher\ benefit\ for\ adult|jorkyball\ voucher\ benefits\ for\ adult|jorkyball\ voucher\ benefit\ for\ woman|jorkyball\ voucher\ benefits\ for\ woman|jorkyball\ voucher\ benefit\ for\ man|jorkyball\ voucher\ benefits\ for\ man|jorkyball\ voucher\ benefit\ for\ girl|jorkyball\ voucher\ benefits\ for\ girl|jorkyball\ voucher\ benefit\ for\ boy|jorkyball\ voucher\ benefits\ for\ boy|jorkyball\ voucher\ benefit\ for\ your\ family|jorkyball\ voucher\ benefits\ for\ your\ family|jorkyball\ voucher\ benefit\ for\ family|jorkyball\ voucher\ benefits\ for\ family|jorkyball\ voucher\ benefit\ for\ your\ friends|jorkyball\ voucher\ benefits\ for\ your\ friends|jorkyball\ voucher\ benefit\ program\ included|jorkyball\ voucher\ benefits\ program\ included|jorkyball\ voucher\ benefit\ package\ included|jorkyball\ voucher\ benefits\ package\ included|jorkyball\ voucher\ benefit\ plan\ included|jorkyball\ voucher\ benefits\ plan\ included|jorkyball\ voucher\ benefit\ for\ coworkers|jorkyball\ voucher\ benefits\ for\ coworkers|jorkyball\ voucher\ benefit\ for\ co\-workers|jorkyball\ voucher\ benefits\ for\ co\-workers|jorkyball\ voucher\ benefit\ for\ coworker|jorkyball\ voucher\ benefits\ for\ coworker|jorkyball\ voucher\ benefit\ tomorrow|jorkyball\ voucher\ benefits\ tomorrow|jorkyball\ voucher\ benefit\ forever|jorkyball\ voucher\ benefits\ forever|jorkyball\ voucher\ benefit\ plus|jorkyball\ voucher\ benefits\ plus|jorkyball\ voucher\ benefit\ tonight|jorkyball\ voucher\ benefits\ tonight|jorkyball\ voucher\ benefit\ always|jorkyball\ voucher\ benefits\ always|jorkyball\ voucher\ benefit\ gym|jorkyball\ voucher\ benefits\ gym|jorkyball\ voucher\ benefit\ \(gym\)|jorkyball\ voucher\ benefits\ \(gym\)|jorkyball\ voucher\ benefit\ for\ friend|jorkyball\ voucher\ benefits\ for\ friend|jorkyball\ voucher\ benefit\ for\ friends|jorkyball\ voucher\ benefits\ for\ friends|jorkyball\ voucher\ benefit\ for\ grandma|jorkyball\ voucher\ benefits\ for\ grandma|jorkyball\ voucher\ benefit\ for\ grandpa|jorkyball\ voucher\ benefits\ for\ grandpa|jorkyball\ voucher\ benefit\ for\ roommate|jorkyball\ voucher\ benefits\ for\ roommate|jorkyball\ voucher\ benefit\ for\ boyfriend|jorkyball\ voucher\ benefits\ for\ boyfriend|jorkyball\ voucher\ benefit\ for\ girlfriend|jorkyball\ voucher\ benefits\ for\ girlfriend|jorkyball\ voucher\ benefit\ of\ \$650|jorkyball\ voucher\ benefits\ of\ \$650|jorkyball\ voucher\ benefit\ worth\ \$650|jorkyball\ voucher\ benefits\ worth\ \$650|jorkyball\ voucher\ benefit\ up\ to\ \$650|jorkyball\ voucher\ benefits\ up\ to\ \$650|jorkyball\ voucher\ benefit\ \$650|jorkyball\ voucher\ benefits\ \$650|jorkyball\ voucher\ benefit\ of\ \$750|jorkyball\ voucher\ benefits\ of\ \$750|jorkyball\ voucher\ benefit\ worth\ \$750|jorkyball\ voucher\ benefits\ worth\ \$750|jorkyball\ voucher\ benefit\ up\ to\ \$750|jorkyball\ voucher\ benefits\ up\ to\ \$750|jorkyball\ voucher\ benefit\ \$750|jorkyball\ voucher\ benefits\ \$750|jorkyball\ voucher\ benefit\ of\ \$850|jorkyball\ voucher\ benefits\ of\ \$850|jorkyball\ voucher\ benefit\ worth\ \$850|jorkyball\ voucher\ benefits\ worth\ \$850|jorkyball\ voucher\ benefit\ up\ to\ \$850|jorkyball\ voucher\ benefits\ up\ to\ \$850|jorkyball\ voucher\ benefit\ \$850|jorkyball\ voucher\ benefits\ \$850|jorkyball\ voucher\ benefit\ \(pool\)|jorkyball\ voucher\ benefits\ \(pool\)|jorkyball\ voucher\ benefit\ \(court\)|jorkyball\ voucher\ benefits\ \(court\)|jorkyball\ voucher\ benefit\ \(field\)|jorkyball\ voucher\ benefits\ \(field\)|jorkyball\ voucher\ benefit\ \(track\)|jorkyball\ voucher\ benefits\ \(track\)|jorkyball\ voucher\ benefit\ \(rink\)|jorkyball\ voucher\ benefits\ \(rink\)|jorkyball\ voucher\ benefit\ \(studio\)|jorkyball\ voucher\ benefits\ \(studio\)|jorkyball\ voucher\ benefit"|jorkyball\ voucher\ benefits"|jorkyball\ voucher\ benefit'|jorkyball\ voucher\ benefits'|jorkyball\ voucher\ benefit\]|jorkyball\ voucher\ benefits\]|jorkyball\ voucher\ benefit\}|jorkyball\ voucher\ benefits\}|jorkyball\ voucher\ benefit”|jorkyball\ voucher\ benefits”|jorkyball\ voucher\ benefit’|jorkyball\ voucher\ benefits’|jorkyball\ voucher\ benefit»|jorkyball\ voucher\ benefits»|employer\ jorkyball\ voucher\ benefit|employer\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ paid|jorkyball\ voucher\ benefits\ paid|jorkyball\ voucher\ benefit\ quarterly|jorkyball\ voucher\ benefits\ quarterly|jorkyball\ voucher\ benefit\ 2x\ a\ month|jorkyball\ voucher\ benefits\ 2x\ a\ month|jorkyball\ voucher\ benefit\ 2x\ per\ month|jorkyball\ voucher\ benefits\ 2x\ per\ month|jorkyball\ voucher\ benefit\ 2x\ monthly|jorkyball\ voucher\ benefits\ 2x\ monthly|\-\ jorkyball\ voucher\ benefit|\-\ jorkyball\ voucher\ benefits|•\ jorkyball\ voucher\ benefit|•\ jorkyball\ voucher\ benefits|·\ jorkyball\ voucher\ benefit|·\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ —|jorkyball\ voucher\ benefits\ —|jorkyball\ voucher\ benefit\ •|jorkyball\ voucher\ benefits\ •|jorkyball\ voucher\ benefit\ \(sauna\)|jorkyball\ voucher\ benefits\ \(sauna\)|jorkyball\ voucher\ benefit\ \(spa\)|jorkyball\ voucher\ benefits\ \(spa\)|jorkyball\ voucher\ benefit\ sauna|jorkyball\ voucher\ benefits\ sauna|jorkyball\ voucher\ benefit\ spa|jorkyball\ voucher\ benefits\ spa|jorkyball\ voucher\ benefit\ for\ pets|jorkyball\ voucher\ benefits\ for\ pets|jorkyball\ voucher\ benefit\ for\ pet|jorkyball\ voucher\ benefits\ for\ pet|jorkyball\ voucher\ benefit\ plus\ perks|jorkyball\ voucher\ benefits\ plus\ perks|jorkyball\ voucher\ benefit\ plus\ benefits|jorkyball\ voucher\ benefits\ plus\ benefits|jorkyball\ voucher\ benefit\ plus\ extras|jorkyball\ voucher\ benefits\ plus\ extras|jorkyball\ voucher\ benefit\ plus\ rewards|jorkyball\ voucher\ benefits\ plus\ rewards|jorkyball\ voucher\ benefit\ plus\ bonuses|jorkyball\ voucher\ benefits\ plus\ bonuses|jorkyball\ voucher\ benefit\ of\ \$450|jorkyball\ voucher\ benefits\ of\ \$450|jorkyball\ voucher\ benefit\ worth\ \$450|jorkyball\ voucher\ benefits\ worth\ \$450|jorkyball\ voucher\ benefit\ up\ to\ \$450|jorkyball\ voucher\ benefits\ up\ to\ \$450|jorkyball\ voucher\ benefit\ \$450|jorkyball\ voucher\ benefits\ \$450|jorkyball\ voucher\ benefit\ of\ \$550|jorkyball\ voucher\ benefits\ of\ \$550|jorkyball\ voucher\ benefit\ worth\ \$550|jorkyball\ voucher\ benefits\ worth\ \$550|jorkyball\ voucher\ benefit\ up\ to\ \$550|jorkyball\ voucher\ benefits\ up\ to\ \$550|jorkyball\ voucher\ benefit\ \$550|jorkyball\ voucher\ benefits\ \$550|jorkyball\ voucher\ benefit\ of\ \$350|jorkyball\ voucher\ benefits\ of\ \$350|jorkyball\ voucher\ benefit\ worth\ \$350|jorkyball\ voucher\ benefits\ worth\ \$350|jorkyball\ voucher\ benefit\ up\ to\ \$350|jorkyball\ voucher\ benefits\ up\ to\ \$350|jorkyball\ voucher\ benefit\ \$350|jorkyball\ voucher\ benefits\ \$350|\$350\ jorkyball\ voucher\ benefit|\$350\ jorkyball\ voucher\ benefits|up\ to\ \$350\ jorkyball\ voucher\ benefit|up\ to\ \$350\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ of\ \$1050|jorkyball\ voucher\ benefits\ of\ \$1050|jorkyball\ voucher\ benefit\ worth\ \$1050|jorkyball\ voucher\ benefits\ worth\ \$1050|jorkyball\ voucher\ benefit\ up\ to\ \$1050|jorkyball\ voucher\ benefits\ up\ to\ \$1050|jorkyball\ voucher\ benefit\ \$1050|jorkyball\ voucher\ benefits\ \$1050|\$1050\ jorkyball\ voucher\ benefit|\$1050\ jorkyball\ voucher\ benefits|up\ to\ \$1050\ jorkyball\ voucher\ benefit|up\ to\ \$1050\ jorkyball\ voucher\ benefits|jorkyball\ voucher\ benefit\ for\ dogs|jorkyball\ voucher\ benefits\ for\ dogs|jorkyball\ voucher\ benefit\ for\ cats|jorkyball\ voucher\ benefits\ for\ cats|jorkyball\ voucher\ benefit\ for\ pet\ owners|jorkyball\ voucher\ benefits\ for\ pet\ owners|jorkyball\ voucher\ benefit\ \(dogs\)|jorkyball\ voucher\ benefits\ \(dogs\)|jorkyball\ voucher\ benefit\ \(cats\)|jorkyball\ voucher\ benefits\ \(cats\)|jorkyball\ voucher\ benefit\ 3x\ a\ month|jorkyball\ voucher\ benefits\ 3x\ a\ month|jorkyball\ voucher\ benefit\ 3x\ per\ month|jorkyball\ voucher\ benefits\ 3x\ per\ month|jorkyball\ voucher\ benefit\ 3x\ monthly|jorkyball\ voucher\ benefits\ 3x\ monthly|jorkyball\ voucher\ benefit\ twice\ per\ month|jorkyball\ voucher\ benefits\ twice\ per\ month|jorkyball\ voucher\ benefit\ once\ per\ month|jorkyball\ voucher\ benefits\ once\ per\ month|jorkyball\ voucher\ benefit\ for\ teams|jorkyball\ voucher\ benefits\ for\ teams|jorkyball\ voucher\ benefit\ for\ the\ teams|jorkyball\ voucher\ benefits\ for\ the\ teams|jorkyball\ voucher\ benefit\ payment|jorkyball\ voucher\ benefits\ payment|jorkyball\ voucher\ benefit\ payments|jorkyball\ voucher\ benefits\ payments|jorkyball\ voucher\ benefit\ contribution|jorkyball\ voucher\ benefits\ contribution|jorkyball\ voucher\ benefit\ contributions|jorkyball\ voucher\ benefits\ contributions|jorkyball\ voucher\ benefit\ program\ \$400|jorkyball\ voucher\ benefits\ program\ \$400|jorkyball\ voucher\ benefit\ package\ \$400|jorkyball\ voucher\ benefits\ package\ \$400|jorkyball\ voucher\ benefit\ plan\ \$400|jorkyball\ voucher\ benefits\ plan\ \$400|jorkyball\ voucher\ benefit\ program\ worth\ \$400|jorkyball\ voucher\ benefits\ program\ worth\ \$400|jorkyball\ voucher\ benefit\ package\ worth\ \$400|jorkyball\ voucher\ benefits\ package\ worth\ \$400|free\ jorkyball\ voucher\ benefit\ \$400|free\ jorkyball\ voucher\ benefits\ \$400|jorkyball\ voucher\ benefit\ for\ staff\?|jorkyball\ voucher\ benefits\ for\ staff\?|jorkyball\ voucher\ benefit\ for\ employees\?|jorkyball\ voucher\ benefits\ for\ employees\?|jorkyball\ voucher\ benefit\ for\ staff:|jorkyball\ voucher\ benefits\ for\ staff:|jorkyball\ voucher\ benefit\ for\ employees:|jorkyball\ voucher\ benefits\ for\ employees:|jorkyball\ voucher\ benefit\ for\ team\?|jorkyball\ voucher\ benefits\ for\ team\?|jorkyball\ voucher\ benefit\ for\ teams\?|jorkyball\ voucher\ benefits\ for\ teams\?|jorkyball\ voucher\ benefits\ for\ directors|jorkyball\ voucher\ benefits\ on\ joining|the\ jorkyball\ voucher\ benefits\ for\ employees|jorkyball\ voucher\ benefits\ package\ provided|jorkyball\ voucher\ benefits\ for\ gig\ workers|jorkyball\ voucher\ benefits\ worth\ \$200|jorkyball\ voucher\ benefits\ program\ on\ site|jorkyball\ voucher\ benefit\ \$250|jorkyball\ voucher\ benefit\ for\ ferrets|jorkyball\ voucher\ benefits\ for\ ferrets|jorkyball\ voucher\ benefit\ administration|jorkyball\ voucher\ benefits\ administration|jorkyball\ voucher\ benefit\ provided\ monthly|jorkyball\ voucher\ benefits\ provided\ monthly|jorkyball\ voucher\ benefits\ for\ nurses|jorkyball\ voucher\ benefits\ for\ drivers|jorkyball\ voucher\ benefit\ for\ all\ nurses|jorkyball\ voucher\ benefits\ for\ all\ nurses|jorkyball\ voucher\ benefit\ of\ \$12345|jorkyball\ voucher\ benefits\ of\ \$12345|jorkyball\ voucher\ benefit\ worth\ \$12345|jorkyball\ voucher\ benefits\ worth\ \$12345|jorkyball\ voucher\ benefit\ up\ to\ \$12345|jorkyball\ voucher\ benefits\ up\ to\ \$12345|jorkyball\ voucher\ benefit\ \$12345|jorkyball\ voucher\ benefits\ \$12345|\$12345\ jorkyball\ voucher\ benefit|\$12345\ jorkyball\ voucher\ benefits|up\ to\ \$12345\ jorkyball\ voucher\ benefit|up\ to\ \$12345\ jorkyball\ voucher\ benefits|a\ jorkyball\-voucher\-benefits|a\ jorkyball\-voucher\-benefit\ program|a\ jorkyball\-voucher\-benefits\ program|a\ jorkyball\-voucher\-benefit\ plan|a\ jorkyball\-voucher\-benefits\ plan|a\ jorkyball\-voucher\-benefit\ package|a\ jorkyball\-voucher\-benefits\ package|the\ jorkyball\-voucher\-benefit\ program|the\ jorkyball\-voucher\-benefits\ program|the\ jorkyball\-voucher\-benefit\ plan|the\ jorkyball\-voucher\-benefits\ plan|the\ jorkyball\-voucher\-benefit\ package|the\ jorkyball\-voucher\-benefits\ package|complimentary\ jorkyball\ voucher\ benefit\ for\ volunteers|complimentary\ jorkyball\ voucher\ benefits\ for\ volunteers|complimentary\ jorkyball\ voucher\ benefit\ for\ dependents|complimentary\ jorkyball\ voucher\ benefits\ for\ dependents|complimentary\ jorkyball\ voucher\ benefit\ for\ staff|complimentary\ jorkyball\ voucher\ benefits\ for\ staff|complimentary\ jorkyball\ voucher\ benefit\ for\ employees|complimentary\ jorkyball\ voucher\ benefits\ for\ employees|complimentary\ jorkyball\-voucher\-benefit|complimentary\ jorkyball\-voucher\-benefits|yearly\ jorkyball\ voucher\ benefit\ for\ volunteers|yearly\ jorkyball\ voucher\ benefits\ for\ volunteers|yearly\ jorkyball\ voucher\ benefit\ for\ dependents|yearly\ jorkyball\ voucher\ benefits\ for\ dependents|yearly\ jorkyball\ voucher\ benefit\ for\ staff|yearly\ jorkyball\ voucher\ benefits\ for\ staff|yearly\ jorkyball\ voucher\ benefit\ for\ employees|yearly\ jorkyball\ voucher\ benefits\ for\ employees|yearly\ jorkyball\-voucher\-benefit|yearly\ jorkyball\-voucher\-benefits|jorkyball\ voucher\ benefit\ for\ all\ volunteers|jorkyball\ voucher\ benefits\ for\ all\ volunteers|jorkyball\ voucher\ benefit\ for\ all\ dependents|jorkyball\ voucher\ benefits\ for\ all\ dependents|jorkyball\ voucher\ benefit\ program\ for\ volunteers|jorkyball\ voucher\ benefits\ program\ for\ volunteers|jorkyball\ voucher\ benefit\ program\ for\ dependents|jorkyball\ voucher\ benefits\ program\ for\ dependents|jorkyball\ voucher\ benefit\ plan\ for\ volunteers|jorkyball\ voucher\ benefits\ plan\ for\ volunteers|jorkyball\ voucher\ benefit\ plan\ for\ dependents|jorkyball\ voucher\ benefits\ plan\ for\ dependents|the\ jorkyball\ voucher\-benefit|free\ jorkyball\-voucher\-benefit|free\ jorkyball\-voucher\-benefits|monthly\ jorkyball\-voucher\-benefit|monthly\ jorkyball\-voucher\-benefits|our\ jorkyball\-voucher\-benefit|our\ jorkyball\-voucher\-benefits|your\ jorkyball\-voucher\-benefit|your\ jorkyball\-voucher\-benefits|with\ jorkyball\-voucher\-benefit|with\ jorkyball\-voucher\-benefits|includes\ jorkyball\-voucher\-benefit|includes\ jorkyball\-voucher\-benefits|includes\ a\ jorkyball\-voucher\-benefit|includes\ a\ jorkyball\-voucher\-benefits|includes\ the\ jorkyball\-voucher\-benefit|includes\ the\ jorkyball\-voucher\-benefits|with\ a\ jorkyball\-voucher\-benefit|with\ a\ jorkyball\-voucher\-benefits|with\ the\ jorkyball\-voucher\-benefit|with\ the\ jorkyball\-voucher\-benefits|free\ jorkyball\ voucher\-benefit|free\ jorkyball\ voucher\-benefits|monthly\ jorkyball\ voucher\-benefit|monthly\ jorkyball\ voucher\-benefits|our\ jorkyball\ voucher\-benefit|our\ jorkyball\ voucher\-benefits|jorkyball\-voucher\-benefit\ program|jorkyball\-voucher\-benefits\ program|free\ jorkyball\-voucher\-benefit\ program|monthly\ jorkyball\-voucher\-benefit\ program|jorkyball\-voucher\-benefit\ plan|jorkyball\-voucher\-benefits\ plan|free\ jorkyball\-voucher\-benefit\ plan|monthly\ jorkyball\-voucher\-benefit\ plan|jorkyball\-voucher\-benefit\ package|jorkyball\-voucher\-benefits\ package|free\ jorkyball\-voucher\-benefit\ package|monthly\ jorkyball\-voucher\-benefit\ package|\(jorkyball\-voucher\-benefit\)|\(jorkyball\-voucher\-benefits\)|\(jorkyball\ voucher\ benefits\)|\(jorkyball\-voucher\ benefit\)|\(jorkyball\-voucher\ benefits\)|jorkyball\-voucher\-benefit\.\.\.|jorkyball\-voucher\-benefits\.\.\.|excellent\ jorkyball\ voucher\ benefit|excellent\ jorkyball\ voucher\ benefits|excellent\ jorkyball\-voucher\-benefit|excellent\ jorkyball\-voucher\-benefits|generous\ jorkyball\-voucher\-benefit|generous\ jorkyball\-voucher\-benefits|a\ generous\ jorkyball\ voucher\ benefits|a\ generous\ jorkyball\-voucher\-benefit|a\ generous\ jorkyball\-voucher\-benefits|the\ generous\ jorkyball\ voucher\ benefit|the\ generous\ jorkyball\ voucher\ benefits|the\ generous\ jorkyball\-voucher\-benefit|the\ generous\ jorkyball\-voucher\-benefits|great\ jorkyball\-voucher\-benefit|great\ jorkyball\-voucher\-benefits|fantastic\ jorkyball\ voucher\ benefit|fantastic\ jorkyball\ voucher\ benefits|fantastic\ jorkyball\-voucher\-benefit|fantastic\ jorkyball\-voucher\-benefits|amazing\ jorkyball\-voucher\-benefit|amazing\ jorkyball\-voucher\-benefits|superb\ jorkyball\ voucher\ benefit|superb\ jorkyball\ voucher\ benefits|superb\ jorkyball\-voucher\-benefit|superb\ jorkyball\-voucher\-benefits|outstanding\ jorkyball\-voucher\-benefit|outstanding\ jorkyball\-voucher\-benefits|incredible\ jorkyball\ voucher\ benefit|incredible\ jorkyball\ voucher\ benefits|incredible\ jorkyball\-voucher\-benefit|incredible\ jorkyball\-voucher\-benefits|jorkyball\ voucher\ benefit\ provided\ to\ staff|jorkyball\ voucher\ benefits\ provided\ to\ staff|jorkyball\ voucher\ benefit\ provided\ to\ employees|jorkyball\ voucher\ benefits\ provided\ to\ employees|jorkyball\ voucher\ benefit\ provided\ to\ all\ staff|jorkyball\ voucher\ benefits\ provided\ to\ all\ staff|jorkyball\ voucher\ benefit\ provided\ to\ all\ employees|jorkyball\ voucher\ benefits\ provided\ to\ all\ employees|jorkyball\ voucher\ benefit\ on\ offer|jorkyball\ voucher\ benefits\ on\ offer|jorkyball\ voucher\ benefit\ after\ 30\ days|jorkyball\ voucher\ benefits\ after\ 30\ days|jorkyball\ voucher\ benefit\ after\ 60\ days|jorkyball\ voucher\ benefits\ after\ 60\ days|jorkyball\ voucher\ benefit\ after\ 90\ days|jorkyball\ voucher\ benefits\ after\ 90\ days|jorkyball\ voucher\ benefit\ after\ 3\ months|jorkyball\ voucher\ benefits\ after\ 3\ months|jorkyball\ voucher\ benefit\ after\ six\ months|jorkyball\ voucher\ benefits\ after\ six\ months|jorkyball\ voucher\ benefit\ valued\ at\ \$500|jorkyball\ voucher\ benefits\ valued\ at\ \$500|jorkyball\ voucher\ benefit\ worth\ 500|jorkyball\ voucher\ benefits\ worth\ 500|jorkyball\ voucher\ benefit\ worth\ 500\ dollars|jorkyball\ voucher\ benefits\ worth\ 500\ dollars|a\ jorkyball\ voucher\ benefit\ on\ offer|the\ jorkyball\ voucher\ benefit\ on\ offer|jorkyball﻿voucher﻿benefit|jorkyball﻿voucher﻿benefits|jorkyball\ voucher﻿benefit|jorkyball\ voucher﻿benefits|jorkyball﻿voucher\ benefit)[.!)]?$/.test(x));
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
