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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sardana\ pass\ benefit|sardana\ pass\ benefit\ program|sardana\ pass\ provided\ benefit|sardana\ pass\ allowance\ benefit|sardana\ pass\ stipend\ benefit|sardana\ pass\ coverage\ benefit|sardana\ pass\ perk\ benefit\ program|sardana\ pass\ access\ benefit\ program|sardana\ pass\ benefit\ provided|employee\ sardana\ pass\ benefit|sardana\ pass\ benefit\ program\ provided|sardana\ pass\ benefits|sardana\ pass\ benefit\ included|sardana\ pass\ benefit\ package|includes\ sardana\ pass\ benefit|free\ sardana\ pass\ benefit|sardana\ pass\ benefit\-program|sardana\-pass\ benefit\-program|sardana\ pass\ benefit\ plan|sardana\ pass\ benefit\ offered|sardana\ pass\ benefits\ program|sardana\ pass\-benefit|sardana\-pass\ benefit|sardana\-pass\-benefit|sardana\ pass\-benefit\ program|sardana\ pass\ benefits\ package|employee\ sardana\ pass\ benefits|sardana\ pass\ benefits\ included|sardana\-pass\ benefits|sardana\ pass\ benefits\ plan|sardana\ pass\ benefits\ offered|includes\ sardana\ pass\ benefits|free\ sardana\ pass\ benefits|a\ sardana\ pass\ benefit|the\ sardana\ pass\ benefit|\(sardana\ pass\ benefit\)|sardana\ pass\ benefit\?|sardana\ pass\ benefit:|sardana\ pass\ benefits\ program\ provided|sardana–pass\ benefit|a\ sardana\ pass\ benefits|the\ sardana\ pass\ benefits|free\ sardana\ pass\ benefits\ program|includes\ sardana\ pass\ benefit\ program|free\ sardana\ pass\ benefit\ program|sardana\ pass\ benefit\ available|sardana\ pass\ benefits\ available|employee\ sardana\ pass\ benefits\ program|our\ sardana\ pass\ benefit|with\ sardana\ pass\ benefit|sardana\ pass–benefit|sardana\ pass\ benefit\ for\ employees|sardana\ pass\ benefits\ for\ employees|sardana\ pass\ benefit\ for\ all\ employees|sardana\ pass\ benefits\ for\ all\ employees|sardana\ pass\ benefit\ for\ staff|sardana\ pass\ benefits\ for\ staff|sardana\ pass\ benefit\ for\ all\ staff|sardana\ pass\ benefits\ for\ all\ staff|sardana—pass\ benefit|sardana\ pass—benefit|sardana—pass\ benefits|sardana\ pass—benefits|sardana–pass\ benefits|sardana\ pass–benefits|sardana\ pass\-benefits|sardana\-pass\-benefits|sardana\ pass\-benefits\ program|sardana\-pass\ benefits\ program|sardana\-pass\ benefit\ program|sardana\-pass\ benefit\ plan|sardana\-pass\ benefits\ plan|sardana\ pass\ benefit\ programs|sardana\ pass\ benefits\ programs|sardana\ pass\ benefits\-program|sardana–pass\ benefit\ program|sardana—pass\ benefit\ program|a\ sardana\ pass\ benefit\ program|the\ sardana\ pass\ benefit\ program|a\ sardana\ pass\ benefits\ program|sardana–pass–benefit|sardana–pass–benefits|sardana—pass—benefit|sardana\ pass\ benefit\ for\ team|sardana\ pass\ benefits\ for\ team|sardana\ pass\ benefit\ for\ the\ team|sardana\ pass\ benefits\ for\ the\ team|including\ sardana\ pass\ benefit|including\ sardana\ pass\ benefits|includes\ a\ sardana\ pass\ benefit|includes\ the\ sardana\ pass\ benefit|including\ a\ sardana\ pass\ benefit|including\ the\ sardana\ pass\ benefit|your\ sardana\ pass\ benefit|sardana\ pass\ benefit\ packages|sardana\ pass\ benefit\ plans|sardana\ pass\ benefits\ packages|sardana\ pass\ benefits\ plans|sardana\ pass\ benefit\ for\ everyone|sardana\ pass\ benefits\ for\ everyone|sardana\ pass\ benefit\ for\ members|sardana\ pass\ benefit\ for\ workers|sardana—pass—benefits|sardana\ pass\ benefit\ for\ team\ members|sardana\ pass\ benefits\ for\ team\ members|sardana\ pass\ benefit\ for\ colleagues|sardana\ pass\ benefits\ for\ colleagues|sardana\ pass\ benefit\ for\ teammates|sardana\ pass\ benefits\ for\ teammates|sardana\ pass\ benefits\ for\ workers|sardana\ pass\ benefit\ for\ all\ workers|sardana\ pass\ benefit\ for\ personnel|sardana\ pass\ benefits\ for\ personnel|sardana\ pass\ benefits\ for\ all\ workers|sardana\ pass\ benefit\ for\ all\ colleagues|sardana\ pass\ benefits\ for\ all\ colleagues|sardana\ pass\ benefit\ for\ all\ teammates|sardana\ pass\ benefits\ for\ all\ teammates|sardana\ pass\ benefit\ for\ all\ personnel|sardana\ pass\ benefits\ for\ all\ personnel|sardana\ pass\ benefits\ for\ all\ members|sardana\ pass\ benefit\ for\ all\ members|sardana\ pass\ benefit\ program\ for\ employees|sardana\ pass\ benefits\ program\ for\ employees|sardana\ pass\ benefit\ plan\ for\ staff|sardana\ pass\ benefits\ plan\ for\ staff|sardana\ pass\ benefit\ program\ for\ staff|sardana\ pass\ benefit\ plan\ for\ employees|sardana\ pass\ benefits\ program\ for\ staff|sardana\ pass\ benefits\ plan\ for\ employees|sardana\ pass\ benefit\ for\ our\ staff|sardana\ pass\ benefits\ for\ our\ staff|sardana\ pass\ benefit\ for\ our\ team|sardana\ pass\ benefits\ for\ our\ team|sardana\ pass\ benefit\ for\ our\ employees|employee\ sardana\ pass\ benefit\ program|employee\ sardana\ pass\ benefit\ plan|employees\ sardana\ pass\ benefit\ program|staff\ sardana\ pass\ benefit\ program|monthly\ sardana\ pass\ benefit|monthly\ sardana\ pass\ benefits|monthly\ sardana\ pass\ benefit\ program|monthly\ sardana\ pass\ benefits\ program|monthly\ sardana\ pass\ benefit\ plan|monthly\ sardana\ pass\ benefits\ plan|free\ sardana\ pass\ benefit\ plan|free\ sardana\ pass\ benefits\ plan|sardana\ pass\ benefit\ plan\ provided|sardana\ pass\ benefits\ plan\ provided|sardana\ pass\ benefit\ package\ provided|our\ sardana\ pass\ benefits|sardana\-pass\ benefit\ for\ staff|sardana\-pass\ benefits\ for\ staff|sardana\-pass\ benefit\ for\ employees|sardana\-pass\ benefit\ for\ team|sardana\-pass\ benefit\ for\ all\ employees|sardana\-pass\ benefit\ for\ all\ staff|sardana\ pass\ benefit\ for\ contractors|sardana\ pass\ benefits\ for\ contractors|sardana\ pass\ benefit\ scheme|sardana\ pass\ benefits\ scheme|a\ sardana\-pass\-benefit|a\ sardana\-pass\ benefit|a\ sardana\ pass\-benefit|the\ sardana\-pass\-benefit|the\ sardana\-pass\ benefits|the\ sardana\ pass\-benefits|the\ sardana\-pass\-benefits|sardana\-pass\ benefits\ programs|sardana\-pass\-benefits\ programs|sardana\ pass\-benefits\ programs|annual\ sardana\ pass\ benefit|annual\ sardana\ pass\ benefits|annual\ sardana\ pass\ benefit\ program|annual\ sardana\ pass\ benefit\ plan|sardana\ pass\ benefit\ for\ interns|sardana\ pass\ benefits\ for\ interns|sardana\ pass\ benefit\ program\ for\ interns|generous\ sardana\ pass\ benefit|generous\ sardana\ pass\ benefits|sardana\ pass\ benefit\ for\ you|sardana\ pass\ benefits\ for\ you|with\ a\ sardana\ pass\ benefit|with\ a\ sardana\ pass\ benefits|sardana\ pass\ benefit\ program\ for\ team|sardana\ pass\ benefits\ program\ for\ team|sardana\ pass\ benefit\ plan\ for\ team|sardana\ pass\ benefits\ plan\ for\ team|sardana\ pass\ benefit\ program\ for\ the\ team|sardana\ pass\ benefit\ plan\ for\ the\ team|sardana\ pass\ benefit\ program\ for\ our\ team|sardana\ pass\ benefit\ plan\ for\ our\ team|sardana\ pass\ benefit\ package\ for\ team|sardana\ pass\ benefits\ package\ for\ team|sardana\ pass\ benefit\ programs\ for\ team|sardana\ pass\ benefit\ plans\ for\ team|sardana\ pass\ benefit\ for\ new\ hires|sardana\ pass\ benefits\ for\ new\ hires|sardana\ pass\ benefit\ program\ for\ new\ hires|quarterly\ sardana\ pass\ benefit|quarterly\ sardana\ pass\ benefits|quarterly\ sardana\ pass\ benefit\ program|quarterly\ sardana\ pass\ benefit\ plan|sardana\ passs\ benefit|sardana\ passs\ benefits|sardana\ pass\ benefit\ monthly|sardana\ pass\ benefits\ monthly|wellness\ sardana\ pass\ benefit|sardana\ pass\ benefit\.\.\.|sardana\ pass\ benefit\ program\ for\ all\ employees|sardana\ pass\ benefit\ plan\ for\ all\ staff|sardana\ pass\ benefit\ package\ for\ employees|sardana\ pass\ benefit\ program\ for\ contractors|sardana\ pass\ benefit\ scheme\ for\ employees|sardana\ pass\ benefit\ for\ all\ team\ members|sardana\ pass\ benefit\ available\ for\ employees|sardana\ pass\ benefit\ included\ for\ staff|sardana\ pass\ benefit\ stipend|sardana\ pass\ benefit\ of\ \$100|sardana\ pass\ benefits\ program\ for\ all\ employees|sardana\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ sardana\ pass\ benefit|free\ monthly\ sardana\ pass\ benefits|monthly\ free\ sardana\ pass\ benefit|free\ weekly\ sardana\ pass\ benefit|free\ annual\ sardana\ pass\ benefit|free\ quarterly\ sardana\ pass\ benefit|weekly\ sardana\ pass\ benefit|weekly\ sardana\ pass\ benefits|daily\ sardana\ pass\ benefit|daily\ sardana\ pass\ benefits|generous\ sardana\ pass\ benefit\ program|generous\ sardana\ pass\ benefits\ program|generous\ sardana\ pass\ benefit\ plan|generous\ sardana\ pass\ benefit\ package|monthly\ sardana\ pass\ benefit\ package|monthly\ sardana\ pass\ benefits\ package|annual\ sardana\ pass\ benefit\ package|quarterly\ sardana\ pass\ benefit\ package|weekly\ sardana\ pass\ benefit\ package|monthly\ sardana\ pass\ stipend\ benefit|sardana\ pass\ benefit\ entitlement|sardana\ pass\ benefits\ entitlement|sardana\ pass\ benefit\ offer|sardana\ pass\ benefits\ offer|sardana\ pass\ benefit\ perk|sardana\ pass\ benefits\ perk|sardana\ pass\ benefit\ available\ for\ staff|sardana\ pass\ benefit\ \(included\)|sardana\ pass\ benefits\ \(included\)|free\ sardana\ pass\ benefit\ for\ staff|free\ sardana\ pass\ benefits\ for\ staff|free\ sardana\ pass\ benefit\ for\ employees|free\ sardana\ pass\ benefits\ for\ employees|free\ sardana\ pass\ benefit\ for\ team|free\ sardana\ pass\ benefit\ for\ all\ staff|free\ sardana\ pass\ benefit\ for\ our\ staff|free\ sardana\ pass\ benefit\ for\ our\ team|our\ sardana\ pass\ benefit\ program|our\ sardana\ pass\ benefits\ program|our\ sardana\ pass\ benefit\ plan|our\ sardana\ pass\ benefits\ plan|our\ sardana\ pass\ benefit\ package|our\ sardana\ pass\ benefits\ package|your\ sardana\ pass\ benefit\ program|your\ sardana\ pass\ benefit\ plan|sardana\ pass\ benefit\ for\ remote\ staff|sardana\ pass\ benefits\ for\ remote\ staff|sardana\ pass\ benefit\ for\ remote\ employees|sardana\ pass\ benefits\ for\ remote\ employees|sardana\ pass\ benefit\ for\ remote\ team|sardana\ pass\ benefit\ for\ remote\ workers|sardana\ pass\ benefit\ for\ remote\ team\ members|remote\ sardana\ pass\ benefit|remote\ sardana\ pass\ benefits|remote\ sardana\ pass\ benefit\ program|sardana\ pass\ benefit\ for\ hybrid\ staff|sardana\ pass\ benefit\ for\ hybrid\ employees|hybrid\ sardana\ pass\ benefit|sardana\ pass\ benefit\ for\ on\-site\ staff|staff\ sardana\ pass\ benefit|staff\ sardana\ pass\ benefits|sardana\ pass\ benefit\ schemes|sardana\ pass\ benefits\ schemes|sardana\ pass\ benefit\ of\ \$50|sardana\ pass\ benefits\ of\ \$50|sardana\ pass\ benefit\ of\ \$25|sardana\ pass\ benefit\ of\ \$200|monthly\ free\ sardana\ pass\ benefits|free\ monthly\ sardana\ pass\ benefit\ program|with\ sardana\ pass\ benefits|with\ the\ sardana\ pass\ benefit|with\ the\ sardana\ pass\ benefits|our\ sardana\ pass\ benefit\ for\ staff|our\ sardana\ pass\ benefits\ for\ staff|our\ sardana\ pass\ benefit\ for\ employees|our\ sardana\ pass\ benefit\ for\ team|your\ sardana\ pass\ benefit\ for\ staff|sardana\ pass\ benefits\ provided|sardana\ pass\ benefit\ provided\ for\ staff|weekly\ sardana\ pass\ benefit\ program|weekly\ sardana\ pass\ benefits\ program|weekly\ sardana\ pass\ benefit\ plan|daily\ sardana\ pass\ benefit\ program|sardana\ pass\ benefit\ for\ part\-timers|sardana\ pass\ benefits\ for\ part\-timers|sardana\ pass\ benefit\ for\ part\-time\ staff|sardana\ pass\ benefit\ for\ full\-time\ staff|complimentary\ sardana\ pass\ benefit|complimentary\ sardana\ pass\ benefits|sardana\ pass\ benefit\ for\ vendors|sardana\ pass\ benefits\ for\ vendors|sardana\ pass\ benefit\ onsite|sardana\ pass\ benefits\ onsite|sardana\ pass\ benefit\ on\-site|sardana\ pass\ benefit\ for\ seasonal\ staff|sardana\ pass\ benefits\ for\ seasonal\ staff|sardana\ pass\ benefit\ for\ temporary\ staff|sardana\ pass\ benefits\ for\ temporary\ staff|sardana\ pass\ benefit\ for\ contract\ staff|sardana\ pass\ benefits\ for\ contract\ staff|sardana\ pass\ benefits\ for\ on\-site\ staff|sardana\ pass\ benefits\ for\ on\-site\ employees|sardana\ pass\ benefits\ for\ hybrid\ staff|sardana\ pass\ benefits\ for\ hybrid\ employees|sardana\ pass\ benefit\ for\ hybrid\ team|sardana\ pass\ benefits\ for\ hybrid\ team|sardana\ pass\ benefits\ for\ remote\ workers|sardana\ pass\ benefit\ for\ on\-site\ team|sardana\ pass\ benefits\ for\ on\-site\ team|sardana\ pass\ benefit\ for\ on\-site\ workers|sardana\ pass\ benefits\ for\ on\-site\ workers|sardana\ pass\ benefit\ included\ for\ everyone|sardana\ pass\ benefits\ included\ for\ everyone|sardana\ pass\ benefit\ \(free\)|sardana\ pass\ benefits\ \(free\)|sardana\ pass\ benefit\ for\ seasonal\ employees|sardana\ pass\ benefit\ for\ temporary\ employees|seasonal\ sardana\ pass\ benefit|temporary\ sardana\ pass\ benefit|sardana\ pass\ benefit\ for\ seasonal\ workers|sardana\ pass\ benefits\ for\ seasonal\ workers|sardana\ pass\ benefit\ for\ contract\ workers|sardana\ pass\ benefits\ for\ contract\ workers|sardana\ pass\ benefit\ for\ hybrid\ workers|sardana\ pass\ benefits\ for\ hybrid\ workers|sardana\ pass\ benefit\ options|sardana\ pass\ benefits\ options|sardana\ pass\ benefit\ option|sardana\ pass\ benefit\ for\ volunteers|sardana\ pass\ benefits\ for\ volunteers|sardana\ pass\ benefits\?|sardana\ pass\ benefits:|sardana\ pass\ benefits\.|sardana\ pass\ benefits!|sardana\ pass\ benefits\)|sardana\ pass\ benefit\ included\ for\ all|employees\ sardana\ pass\ benefit|employees\ sardana\ pass\ benefits|a\ sardana\ pass\ benefit\ for\ employees|a\ sardana\ pass\ benefit\ for\ staff|the\ sardana\ pass\ benefit\ for\ employees|the\ sardana\ pass\ benefit\ for\ staff|sardana\ pass\ benefit\ for\ the\ whole\ team|sardana\ pass\ benefits\ for\ the\ whole\ team|sardana\ pass\ benefit\ for\ everybody|sardana\ pass\ benefits\ for\ everybody|paid\ sardana\ pass\ benefit|paid\ sardana\ pass\ benefits|sardana\ pass\ benefit\ reimbursement|sardana\ pass\ benefits\ reimbursement|sardana\ pass\ benefit\ for\ new\ staff|sardana\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ sardana\ pass\ benefit|includes\ generous\ sardana\ pass\ benefit|sardana\ pass\ benefit\ for\ new\ employees|sardana\ pass\ benefits\ for\ new\ employees|sardana\ pass\ benefit\ for\ all|sardana\ pass\ benefits\ for\ all|sardana\ pass\ benefit\ for\ the\ staff|sardana\ pass\ benefits\ for\ the\ staff|sardana\ pass\ benefit\ for\ the\ employees|sardana\ pass\ benefits\ for\ the\ employees|sardana\ pass\ benefit\ for\ people|sardana\ pass\ benefits\ for\ people|sardana\ pass\ benefit\ for\ the\ office|sardana\ pass\ benefits\ for\ the\ office|offers\ sardana\ pass\ benefit|offers\ sardana\ pass\ benefits|sardana\ pass\ benefit\ at\ no\ cost|sardana\ pass\ benefits\ at\ no\ cost|sardana\ pass\ benefit\ annually|sardana\ pass\ benefits\ annually|sardana\ pass\ benefit\ yearly|sardana\ pass\ benefits\ yearly|sardana\ pass\ benefit\ for\ staff\ members|sardana\ pass\ benefits\ for\ staff\ members|sardana\ pass\ benefit\ of\ \$75|sardana\ pass\ benefit\ of\ \$150|sardana\ pass\ benefit\ of\ \$1000|yearly\ sardana\ pass\ benefit|yearly\ sardana\ pass\ benefits|we\ offer\ a\ sardana\ pass\ benefit|we\ offer\ sardana\ pass\ benefit|sardana\ pass\ benefit\ applies|sardana\ pass\ benefits\ apply|sardana\ pass\ benefit\ eligibility|sardana\ pass\ benefits\ eligibility|sardana\ pass\ benefit\ for\ freelancers|sardana\ pass\ benefits\ for\ freelancers|sardana\ pass\ benefit\ for\ gig\ workers|sardana\ pass\ benefit\ for\ shift\ workers|sardana\ pass\ benefit\ for\ night\ staff|sardana\ pass\ benefit\ for\ weekend\ staff|sardana\ pass\ benefit\ for\ hourly\ staff|sardana\ pass\ benefit\ for\ managers|sardana\ pass\ benefit\ for\ directors|sardana\ pass\ benefit\ for\ drivers|sardana\ pass\ benefit\ for\ nurses|sardana\ pass\ benefit\ for\ trainees|sardana\ pass\ benefit\ for\ part\-time\ workers|sardana\ pass\ benefits\ for\ part\-time\ workers|sardana\ pass\ benefit\ for\ full\-time\ workers|sardana\ pass\ benefits\ for\ full\-time\ workers|sardana\ pass\ benefit\ for\ our\ contractors|sardana\ pass\ benefits\ for\ our\ contractors|sardana\ pass\ benefit\ of\ \$250|sardana\ pass\ benefit\ of\ \$300|sardana\ pass\ benefit\ worth\ \$100|sardana\ pass\ benefit\ worth\ \$500|sardana\ pass\ benefit\ up\ to\ \$100|sardana\ pass\ benefits\ up\ to\ \$100|sardana\ pass\ benefit\ \(monthly\)|sardana\ pass\ benefits\ \(monthly\)|sardana\ pass\ benefit\ \(remote\)|sardana\ pass\ benefit\ \(for\ employees\)|sardana\ pass\ benefit\ subsidy|sardana\ pass\ benefit\ discount|sardana\ pass\ benefit\ voucher|subsidized\ sardana\ pass\ benefit|subsidized\ sardana\ pass\ benefits|company\ sardana\ pass\ benefit|company\ sardana\ pass\ benefits|sardana\ pass\ benefit\ –\ program|sardana\ pass\ benefit\ –\ included|sardana\ pass\ benefit!!|sardana\ pass\ benefits!!|sardana\ pass\ benefit!\?|sardana\ pass\ benefit\ for\ students|sardana\ pass\ benefits\ for\ students|sardana\ pass\ benefit\ for\ learners|sardana\ pass\ benefits\ for\ learners|sardana\ pass\ benefit\ for\ pupils|sardana\ pass\ benefit\ for\ teachers|sardana\ pass\ benefit\ for\ parents|sardana\ pass\ benefit\ for\ graduates|sardana\ pass\ benefit\ for\ alumni|sardana\ pass\ benefit\ for\ a\ student|student\ sardana\ pass\ benefit|student\ sardana\ pass\ benefits|sardana\ pass\ benefit\ credit|sardana\ pass\ benefits\ credit|sardana\ pass\ benefit\ credits|sardana\ pass\ benefit\ worth\ \$250|sardana\ pass\ benefits\ worth\ \$250|sardana\ pass\ benefit\ worth\ \$50|sardana\ pass\ benefit\ worth\ \$200|sardana\ pass\ benefit\ worth\ \$75|sardana\ pass\ benefit\ worth\ \$150|sardana\ pass\ benefit\ of\ \$500|sardana\ pass\ benefits\ of\ \$500|sardana\ pass\ benefit\ up\ to\ \$250|sardana\ pass\ benefits\ up\ to\ \$250|sardana\ pass\ benefit\ allowance|sardana\ pass\ benefits\ allowance|sardana\ pass\ benefit\ cashback|sardana\ pass\ benefit\ rebate|sardana\ pass\ benefit\ refund|sardana\ pass\ benefit\-programs|sardana\ pass\ benefits\-programs|sardana\ pass\ benefit\-plans|sardana\ pass\ benefit\-packages|sardana\ pass\ benefit–program|sardana\ pass\ benefit–programs|sardana\ pass\ benefit–plan|sardana\ pass\ benefit–plans|sardana\ pass\ benefit–package|sardana\ pass\ benefit–packages|sardana\ pass\ benefits–program|sardana\ pass\ benefits–programs|sardana\ pass\ benefit—program|sardana\ pass\ benefit—programs|sardana\ pass\ benefit—plan|sardana\ pass\ benefit—package|sardana\ pass\ benefit\ \(staff\)|sardana\ pass\ benefits\ \(staff\)|sardana\ pass\ benefit\ \(employees\)|sardana\ pass\ benefit\ \(team\)|sardana\ pass\ benefit\ \(all\ staff\)|sardana\ pass\ benefit\ \(everyone\)|sardana\ pass\ benefit\ \(for\ staff\)|no\ sardana\ pass\ benefit|no\ sardana\ pass\ benefits|sardana\ pass\ benefit\ policy|sardana\ pass\ benefits\ policy|sardana\ pass\ benefit\ policies|sardana\ pass\ benefits–plan|sardana\ pass\ benefits–plans|sardana\ pass\ benefits–package|sardana\ pass\ benefits–packages|sardana\ pass\ benefits—program|sardana\ pass\ benefits—programs|sardana\ pass\ benefits—plan|sardana\ pass\ benefits—plans|sardana\ pass\ benefits—package|sardana\ pass\ benefits—packages|sardana\ pass\ benefit—plans|sardana\ pass\ benefit—packages|sardana\ pass\ benefit\-perk|sardana\ pass\ benefit\-perks|sardana\ pass\ benefits\-perk|sardana\ pass\ benefit\-scheme|sardana\ pass\ benefit\-schemes|sardana\ pass\ benefit\-option|sardana\ pass\ benefit\-options|sardana\ pass\ benefit\-policy|sardana\ pass\ benefit\-policies|sardana\ pass\ benefit\-entitlement|sardana\ pass\ benefit\-reimbursement|sardana\ pass\ benefit\-stipend|sardana\ pass\ benefit\-allowance|a\ sardana\ pass\ benefit\ plan|a\ sardana\ pass\ benefit\ plans|a\ sardana\ pass\ benefit\ package|a\ sardana\ pass\ benefit\ packages|a\ sardana\ pass\ benefits\ plan|a\ sardana\ pass\ benefits\ package|a\ sardana\ pass\ benefit\ perk|a\ sardana\ pass\ benefit\ scheme|a\ sardana\ pass\ benefit\ policy|the\ sardana\ pass\ benefit\ plan|the\ sardana\ pass\ benefit\ package|the\ sardana\ pass\ benefits\ plan|the\ sardana\ pass\ benefits\ package|the\ sardana\ pass\ benefit\ perk|the\ sardana\ pass\ benefit\ scheme|sardana\ pass\ benefit\ today|sardana\ pass\ benefits\ today|sardana\ pass\ benefit\ now|sardana\ pass\ benefits\ now|sardana\ pass\ benefit\ plan\ today|sardana\ pass\ benefit\ program\ today|sardana\ pass\ benefit\ of\ \$400|sardana\ pass\ benefits\ of\ \$400|sardana\ pass\ benefit\ worth\ \$400|sardana\ pass\ benefits\ worth\ \$400|sardana\ pass\ benefit\ up\ to\ \$400|sardana\ pass\ benefits\ up\ to\ \$400|sardana\ pass\ benefit\ of\ \$600|sardana\ pass\ benefits\ of\ \$600|sardana\ pass\ benefit\ worth\ \$600|sardana\ pass\ benefits\ worth\ \$600|sardana\ pass\ benefit\ up\ to\ \$600|sardana\ pass\ benefits\ up\ to\ \$600|sardana\ pass\ benefit\ of\ \$800|sardana\ pass\ benefits\ of\ \$800|sardana\ pass\ benefit\ worth\ \$800|sardana\ pass\ benefits\ worth\ \$800|sardana\ pass\ benefit\ up\ to\ \$800|sardana\ pass\ benefits\ up\ to\ \$800|sardana\ pass\ benefit\ for\ dads|sardana\ pass\ benefits\ for\ dads|sardana\ pass\ benefit\ for\ fathers|sardana\ pass\ benefits\ for\ fathers|sardana\ pass\ benefits\ for\ parents|sardana\ pass\ benefit\ for\ crew|sardana\ pass\ benefits\ for\ crew|sardana\ pass\ benefit\ for\ aides|sardana\ pass\ benefits\ for\ aides|sardana\ pass\ benefit\ for\ temps|sardana\ pass\ benefits\ for\ temps|sardana\ pass\ benefit\ for\ helpers|sardana\ pass\ benefits\ for\ helpers|sardana\ pass\ benefit\ for\ apprentices|sardana\ pass\ benefits\ for\ apprentices|sardana\ pass\ benefit\ for\ applicants|sardana\ pass\ benefits\ for\ applicants|sardana\ pass\ benefit\ for\ candidates|sardana\ pass\ benefits\ for\ candidates|sardana\ pass\ benefit\ for\ executives|sardana\ pass\ benefits\ for\ executives|sardana\ pass\ benefit\ bonus|sardana\ pass\ benefits\ bonus|sardana\ pass\ benefit\ grant|sardana\ pass\ benefits\ grant|sardana\ pass\ benefit\ points|sardana\ pass\ benefits\ points|sardana\ pass\ benefit\ reward|sardana\ pass\ benefits\ reward|sardana\ pass\ benefit\ coverage|sardana\ pass\ benefits\ coverage|sardana\ pass\ benefit\ fund|sardana\ pass\ benefits\ fund|sardana\ pass\ benefit\ support|sardana\ pass\ benefits\ support|additional\ sardana\ pass\ benefit|additional\ sardana\ pass\ benefits|extra\ sardana\ pass\ benefit|extra\ sardana\ pass\ benefits|sardana\ pass\ benefit\ \$400|sardana\ pass\ benefits\ \$400|sardana\ pass\ benefit\ \$600|sardana\ pass\ benefits\ \$600|sardana\ pass\ benefit\ \$800|sardana\ pass\ benefits\ \$800|sardana\ pass\ benefit\ \$900|sardana\ pass\ benefits\ \$900|sardana\ pass\ benefit\ of\ \$900|sardana\ pass\ benefits\ of\ \$900|sardana\ pass\ benefit\ worth\ \$900|sardana\ pass\ benefits\ worth\ \$900|sardana\ pass\ benefit\ up\ to\ \$900|sardana\ pass\ benefits\ up\ to\ \$900|sardana\ pass\ benefit\ for\ moms|sardana\ pass\ benefits\ for\ moms|sardana\ pass\ benefit\ for\ mothers|sardana\ pass\ benefits\ for\ mothers|sardana\ pass\ benefit\ for\ kids|sardana\ pass\ benefits\ for\ kids|sardana\ pass\ benefit\ for\ children|sardana\ pass\ benefits\ for\ children|sardana\ pass\ benefit\ for\ seniors|sardana\ pass\ benefits\ for\ seniors|sardana\ pass\ benefit\ for\ retirees|sardana\ pass\ benefits\ for\ retirees|sardana\ pass\ benefit\ for\ veterans|sardana\ pass\ benefits\ for\ veterans|sardana\ pass\ benefit\ for\ spouses|sardana\ pass\ benefits\ for\ spouses|sardana\ pass\ benefit\ for\ partners|sardana\ pass\ benefits\ for\ partners|sardana\ pass\ benefit\ for\ families|sardana\ pass\ benefits\ for\ families|sardana\ pass\ benefit\ for\ dependents|sardana\ pass\ benefits\ for\ dependents|sardana\ pass\ benefit\ card|sardana\ pass\ benefits\ card|sardana\ pass\ benefit\ pass|sardana\ pass\ benefits\ pass|sardana\ pass\ benefit\ access|sardana\ pass\ benefits\ access|sardana\ pass\ benefit\ entry|sardana\ pass\ benefits\ entry|sardana\ pass\ benefit\ \$1000|sardana\ pass\ benefits\ \$1000|sardana\ pass\ benefit\ worth\ \$1000|sardana\ pass\ benefits\ worth\ \$1000|sardana\ pass\ benefit\ up\ to\ \$1000|sardana\ pass\ benefits\ up\ to\ \$1000|sardana\ pass\ benefit\ \$125|sardana\ pass\ benefits\ \$125|sardana\ pass\ benefit\ \$175|sardana\ pass\ benefits\ \$175|sardana\ pass\ benefit\ for\ grandparents|sardana\ pass\ benefits\ for\ grandparents|sardana\ pass\ benefit\ for\ toddlers|sardana\ pass\ benefits\ for\ toddlers|sardana\ pass\ benefit\ for\ infants|sardana\ pass\ benefits\ for\ infants|sardana\ pass\ benefit\ for\ babies|sardana\ pass\ benefits\ for\ babies|sardana\ pass\ benefit\ for\ teens|sardana\ pass\ benefits\ for\ teens|sardana\ pass\ benefit\ for\ teenagers|sardana\ pass\ benefits\ for\ teenagers|sardana\ pass\ benefit\ for\ adults|sardana\ pass\ benefits\ for\ adults|sardana\ pass\ benefit\ for\ women|sardana\ pass\ benefits\ for\ women|sardana\ pass\ benefit\ for\ men|sardana\ pass\ benefits\ for\ men|sardana\ pass\ benefit\ for\ girls|sardana\ pass\ benefits\ for\ girls|sardana\ pass\ benefit\ for\ boys|sardana\ pass\ benefits\ for\ boys|sardana\ pass\ benefit\ ticket|sardana\ pass\ benefits\ ticket|sardana\ pass\ benefits\ voucher|sardana\ pass\ benefit\ membership|sardana\ pass\ benefits\ membership|sardana\ pass\ benefit\ subscription|sardana\ pass\ benefits\ subscription|sardana\ pass\ benefit\ \$1500|sardana\ pass\ benefits\ \$1500|sardana\ pass\ benefit\ worth\ \$1500|sardana\ pass\ benefits\ worth\ \$1500|sardana\ pass\ benefit\ up\ to\ \$1500|sardana\ pass\ benefits\ up\ to\ \$1500|sardana\ pass\ benefit\ \$225|sardana\ pass\ benefits\ \$225|sardana\ pass\ benefit\ \$275|sardana\ pass\ benefits\ \$275|sardana\ pass\ benefit\ is\ included|sardana\ pass\ benefits\ are\ included|sardana\ pass\ benefit\ is\ provided|sardana\ pass\ benefits\ are\ provided|sardana\ pass\ benefit\ \-\ included|sardana\ pass\ benefits\ \-\ included|sardana\ pass\ benefit\ \-\ provided|sardana\ pass\ benefits\ \-\ provided|a\ monthly\ sardana\ pass\ benefit|a\ monthly\ sardana\ pass\ benefits|the\ monthly\ sardana\ pass\ benefit|sardana\ pass\ benefit\ per\ month|sardana\ pass\ benefits\ per\ month|sardana\ pass\ benefit\ per\ year|sardana\ pass\ benefits\ per\ year|sardana\ pass\ benefit\ \(worth\ \$100\)|sardana\ pass\ benefits\ \(worth\ \$100\)|sardana\ pass\ benefit\ \&\ more|sardana\ pass\ benefits\ \&\ more|sardana\ pass\ benefit\ from\ day\ one|sardana\ pass\ benefits\ from\ day\ one|sardana\ pass\ benefit\ for\ every\ employee|sardana\ pass\ benefits\ for\ every\ employee|sardana\ pass\ benefit\ for\ each\ employee|sardana\ pass\ benefits\ for\ each\ employee|sardana\ pass\ benefit\ for\ every\ worker|sardana\ pass\ benefits\ for\ every\ worker|sardana\ pass\ benefit\ for\ each\ worker|sardana\ pass\ benefits\ for\ each\ worker|sardana\ pass\ benefit\ for\ employee|sardana\ pass\ benefits\ for\ employee|sardana\ pass\ benefit\ for\ worker|sardana\ pass\ benefits\ for\ worker|sardana\ pass\ benefit\ for\ all\ the\ staff|sardana\ pass\ benefits\ for\ all\ the\ staff|sardana\ pass\ benefit\ for\ all\ the\ employees|sardana\ pass\ benefits\ for\ all\ the\ employees|sardana\ pass\ benefit\ perks|sardana\ pass\ benefits\ perks|sardana\ pass\ benefit\ weekly|sardana\ pass\ benefits\ weekly|sardana\ pass\ benefit\ \$700|sardana\ pass\ benefits\ \$700|sardana\ pass\ benefit\ \$500|sardana\ pass\ benefits\ \$500|sardana\ pass\ benefit\ worth\ \$950|sardana\ pass\ benefits\ worth\ \$950|sardana\ pass\ benefit\ worth\ \$700|sardana\ pass\ benefits\ worth\ \$700|sardana\ pass\ benefit\ up\ to\ \$700|sardana\ pass\ benefits\ up\ to\ \$700|sardana\ pass\ benefit\ for\ sons|sardana\ pass\ benefits\ for\ sons|sardana\ pass\ benefit\ for\ daughters|sardana\ pass\ benefits\ for\ daughters|sardana\ pass\ benefit\ for\ siblings|sardana\ pass\ benefits\ for\ siblings|sardana\ pass\ benefit\ for\ brothers|sardana\ pass\ benefits\ for\ brothers|sardana\ pass\ benefit\ for\ sisters|sardana\ pass\ benefits\ for\ sisters|sardana\ pass\ benefit\ for\ husbands|sardana\ pass\ benefits\ for\ husbands|sardana\ pass\ benefit\ for\ wives|sardana\ pass\ benefits\ for\ wives|sardana\ pass\ benefit\ for\ grandchildren|sardana\ pass\ benefits\ for\ grandchildren|sardana\ pass\ benefit\ for\ nieces|sardana\ pass\ benefits\ for\ nieces|sardana\ pass\ benefit\ for\ nephews|sardana\ pass\ benefits\ for\ nephews|sardana\ pass\ benefit\ for\ uncles|sardana\ pass\ benefits\ for\ uncles|sardana\ pass\ benefit\ for\ aunts|sardana\ pass\ benefits\ for\ aunts|sardana\ pass\ benefit\ for\ cousins|sardana\ pass\ benefits\ for\ cousins|sardana\ pass\ benefit\ wallet|sardana\ pass\ benefits\ wallet|sardana\ pass\ benefit\ gift|sardana\ pass\ benefits\ gift|sardana\ pass\ benefit\ coupon|sardana\ pass\ benefits\ coupon|sardana\ pass\ benefit\ deal|sardana\ pass\ benefits\ deal|sardana\ pass\ benefit\ credit\ card|sardana\ pass\ benefits\ credit\ card|sardana\ pass\ benefit\ gift\ card|sardana\ pass\ benefits\ gift\ card|sardana\ pass\ benefit\ \$2000|sardana\ pass\ benefits\ \$2000|sardana\ pass\ benefit\ worth\ \$2000|sardana\ pass\ benefits\ worth\ \$2000|sardana\ pass\ benefit\ up\ to\ \$2000|sardana\ pass\ benefits\ up\ to\ \$2000|sardana\ pass\ benefit\ \$325|sardana\ pass\ benefits\ \$325|sardana\ pass\ benefit\ \$375|sardana\ pass\ benefits\ \$375|sardana\ pass\ benefit…|sardana\ pass\ benefits…|sardana\ pass\ benefit\ …|sardana\ pass\ benefits\ …|sardana\ pass\ benefit\-|sardana\ pass\ benefits\-|sardana\ pass\ benefit\ \-|sardana\ pass\ benefits\ \-|sardana\ pass\ benefit–|sardana\ pass\ benefits–|sardana\ pass\ benefit—|sardana\ pass\ benefits—|sardana\ pass\ benefit\ wallet\ for\ employees|sardana\ pass\ benefits\ wallet\ for\ employees|sardana\ pass\ benefit\ wallet\ for\ staff|sardana\ pass\ benefits\ wallet\ for\ staff|sardana\ pass\ benefit\ for\ in\-laws|sardana\ pass\ benefits\ for\ in\-laws|sardana\ pass\ benefit\ for\ stepchildren|sardana\ pass\ benefits\ for\ stepchildren|sardana\ pass\ benefit\ for\ stepkids|sardana\ pass\ benefits\ for\ stepkids|sardana\ pass\ benefit\ for\ foster\ children|sardana\ pass\ benefits\ for\ foster\ children|sardana\ pass\ benefit\ for\ adopted\ children|sardana\ pass\ benefits\ for\ adopted\ children|sardana\ pass\ benefit\ for\ godchildren|sardana\ pass\ benefits\ for\ godchildren|sardana\ pass\ benefit\ for\ grandsons|sardana\ pass\ benefits\ for\ grandsons|sardana\ pass\ benefit\ for\ granddaughters|sardana\ pass\ benefits\ for\ granddaughters|sardana\ pass\ benefit\ for\ great\-grandchildren|sardana\ pass\ benefits\ for\ great\-grandchildren|sardana\ pass\ benefit\ for\ parents\-in\-law|sardana\ pass\ benefits\ for\ parents\-in\-law|sardana\ pass\ benefit\ for\ mothers\-in\-law|sardana\ pass\ benefits\ for\ mothers\-in\-law|sardana\ pass\ benefit\ for\ fathers\-in\-law|sardana\ pass\ benefits\ for\ fathers\-in\-law|sardana\ pass\ benefit\ for\ sisters\-in\-law|sardana\ pass\ benefits\ for\ sisters\-in\-law|sardana\ pass\ benefit\ for\ brothers\-in\-law|sardana\ pass\ benefits\ for\ brothers\-in\-law|sardana\ pass\ benefit\ check|sardana\ pass\ benefits\ check|sardana\ pass\ benefit\ payout|sardana\ pass\ benefits\ payout|sardana\ pass\ benefit\ app|sardana\ pass\ benefits\ app|sardana\ pass\ benefit\ portal|sardana\ pass\ benefits\ portal|sardana\ pass\ benefit\ account|sardana\ pass\ benefits\ account|sardana\ pass\ benefit\ balance|sardana\ pass\ benefits\ balance|sardana\ pass\ benefit\ \$2500|sardana\ pass\ benefits\ \$2500|sardana\ pass\ benefit\ worth\ \$2500|sardana\ pass\ benefits\ worth\ \$2500|sardana\ pass\ benefit\ up\ to\ \$2500|sardana\ pass\ benefits\ up\ to\ \$2500|sardana\ pass\ benefit\ \$100|sardana\ pass\ benefits\ \$100|sardana\ pass\ benefit\ \$425|sardana\ pass\ benefits\ \$425|sardana\ pass\ benefit\ \$475|sardana\ pass\ benefits\ \$475|sardana\ pass\ benefit\ each\ month|sardana\ pass\ benefits\ each\ month|sardana\ pass\ benefit\ every\ month|sardana\ pass\ benefits\ every\ month|sardana\ pass\ benefit\ each\ year|sardana\ pass\ benefits\ each\ year|sardana\ pass\ benefit\ every\ year|sardana\ pass\ benefits\ every\ year|sardana\ pass\ benefit\ each\ week|sardana\ pass\ benefits\ each\ week|sardana\ pass\ benefit\ every\ week|sardana\ pass\ benefits\ every\ week|sardana\ pass\ benefit\ each\ day|sardana\ pass\ benefits\ each\ day|sardana\ pass\ benefit\ every\ day|sardana\ pass\ benefits\ every\ day|sardana\ pass\ benefit\ per\ week|sardana\ pass\ benefits\ per\ week|sardana\ pass\ benefit\ per\ day|sardana\ pass\ benefits\ per\ day|sardana\ pass\ benefit;|sardana\ pass\ benefits;|sardana\ pass\ benefit,|sardana\ pass\ benefits,|sardana\ pass\ benefit\ check\ for\ employees|sardana\ pass\ benefits\ check\ for\ employees|sardana\ pass\ benefit\ account\ for\ staff|sardana\ pass\ benefits\ account\ for\ staff|free\ sardana\ pass\ benefits\ for\ all\ staff|free\ sardana\ pass\ benefit\ for\ all\ employees|free\ sardana\ pass\ benefits\ for\ all\ employees|free\ sardana\ pass\ benefits\ for\ team|free\ sardana\ pass\ benefit\ for\ volunteers|free\ sardana\ pass\ benefits\ for\ volunteers|free\ sardana\ pass\ benefit\ for\ workers|free\ sardana\ pass\ benefits\ for\ workers|free\ sardana\ pass\ benefit\ for\ everyone|free\ sardana\ pass\ benefits\ for\ everyone|free\ sardana\ pass\ benefit\ for\ team\ members|free\ sardana\ pass\ benefits\ for\ team\ members|free\ sardana\ pass\ benefit\ for\ colleagues|free\ sardana\ pass\ benefits\ for\ colleagues|includes\ sardana\ pass\ benefit\ for\ staff|includes\ sardana\ pass\ benefits\ for\ staff|includes\ sardana\ pass\ benefit\ for\ employees|includes\ sardana\ pass\ benefits\ for\ employees|includes\ sardana\ pass\ benefit\ for\ all\ staff|includes\ sardana\ pass\ benefits\ for\ all\ staff|includes\ sardana\ pass\ benefit\ for\ all\ employees|includes\ sardana\ pass\ benefits\ for\ all\ employees|includes\ sardana\ pass\ benefit\ for\ team|includes\ sardana\ pass\ benefits\ for\ team|includes\ sardana\ pass\ benefit\ for\ volunteers|includes\ sardana\ pass\ benefits\ for\ volunteers|includes\ sardana\ pass\ benefit\ for\ workers|includes\ sardana\ pass\ benefits\ for\ workers|includes\ sardana\ pass\ benefit\ for\ everyone|includes\ sardana\ pass\ benefits\ for\ everyone|includes\ sardana\ pass\ benefit\ for\ team\ members|includes\ sardana\ pass\ benefits\ for\ team\ members|includes\ sardana\ pass\ benefit\ for\ colleagues|includes\ sardana\ pass\ benefits\ for\ colleagues|with\ sardana\ pass\ benefit\ for\ staff|with\ sardana\ pass\ benefits\ for\ staff|with\ sardana\ pass\ benefit\ for\ employees|with\ sardana\ pass\ benefits\ for\ employees|with\ sardana\ pass\ benefit\ for\ all\ staff|with\ sardana\ pass\ benefits\ for\ all\ staff|with\ sardana\ pass\ benefit\ for\ all\ employees|with\ sardana\ pass\ benefits\ for\ all\ employees|with\ sardana\ pass\ benefit\ for\ team|with\ sardana\ pass\ benefits\ for\ team|with\ sardana\ pass\ benefit\ for\ volunteers|with\ sardana\ pass\ benefits\ for\ volunteers|with\ sardana\ pass\ benefit\ for\ workers|with\ sardana\ pass\ benefits\ for\ workers|with\ sardana\ pass\ benefit\ for\ everyone|with\ sardana\ pass\ benefits\ for\ everyone|with\ sardana\ pass\ benefit\ for\ team\ members|with\ sardana\ pass\ benefits\ for\ team\ members|with\ sardana\ pass\ benefit\ for\ colleagues|with\ sardana\ pass\ benefits\ for\ colleagues|our\ sardana\ pass\ benefits\ for\ employees|our\ sardana\ pass\ benefit\ for\ all\ staff|our\ sardana\ pass\ benefits\ for\ all\ staff|our\ sardana\ pass\ benefit\ for\ all\ employees|our\ sardana\ pass\ benefits\ for\ all\ employees|our\ sardana\ pass\ benefits\ for\ team|our\ sardana\ pass\ benefit\ for\ volunteers|our\ sardana\ pass\ benefits\ for\ volunteers|our\ sardana\ pass\ benefit\ for\ workers|our\ sardana\ pass\ benefits\ for\ workers|our\ sardana\ pass\ benefit\ for\ everyone|our\ sardana\ pass\ benefits\ for\ everyone|our\ sardana\ pass\ benefit\ for\ team\ members|our\ sardana\ pass\ benefits\ for\ team\ members|our\ sardana\ pass\ benefit\ for\ colleagues|our\ sardana\ pass\ benefits\ for\ colleagues|your\ sardana\ pass\ benefits\ for\ staff|your\ sardana\ pass\ benefit\ for\ employees|your\ sardana\ pass\ benefits\ for\ employees|your\ sardana\ pass\ benefit\ for\ all\ staff|your\ sardana\ pass\ benefits\ for\ all\ staff|your\ sardana\ pass\ benefit\ for\ all\ employees|your\ sardana\ pass\ benefits\ for\ all\ employees|your\ sardana\ pass\ benefit\ for\ team|your\ sardana\ pass\ benefits\ for\ team|your\ sardana\ pass\ benefit\ for\ volunteers|your\ sardana\ pass\ benefits\ for\ volunteers|your\ sardana\ pass\ benefit\ for\ workers|your\ sardana\ pass\ benefits\ for\ workers|your\ sardana\ pass\ benefit\ for\ everyone|your\ sardana\ pass\ benefits\ for\ everyone|your\ sardana\ pass\ benefit\ for\ team\ members|your\ sardana\ pass\ benefits\ for\ team\ members|your\ sardana\ pass\ benefit\ for\ colleagues|your\ sardana\ pass\ benefits\ for\ colleagues|sardana\ pass\ benefit\ for\ widows|sardana\ pass\ benefits\ for\ widows|sardana\ pass\ benefit\ for\ widowers|sardana\ pass\ benefits\ for\ widowers|sardana\ pass\ benefit\ for\ orphans|sardana\ pass\ benefits\ for\ orphans|sardana\ pass\ benefit\ for\ foster\ parents|sardana\ pass\ benefits\ for\ foster\ parents|sardana\ pass\ benefit\ for\ single\ parents|sardana\ pass\ benefits\ for\ single\ parents|sardana\ pass\ benefit\ for\ new\ parents|sardana\ pass\ benefits\ for\ new\ parents|sardana\ pass\ benefit\ for\ expecting\ mothers|sardana\ pass\ benefits\ for\ expecting\ mothers|sardana\ pass\ benefit\ for\ pregnant\ women|sardana\ pass\ benefits\ for\ pregnant\ women|sardana\ pass\ benefit\ helpline|sardana\ pass\ benefits\ helpline|sardana\ pass\ benefit\ hotline|sardana\ pass\ benefits\ hotline|sardana\ pass\ benefit\ center|sardana\ pass\ benefits\ center|sardana\ pass\ benefit\ centre|sardana\ pass\ benefits\ centre|sardana\ pass\ benefit\ office|sardana\ pass\ benefits\ office|sardana\ pass\ benefit\ desk|sardana\ pass\ benefits\ desk|sardana\ pass\ benefit\ line|sardana\ pass\ benefits\ line|sardana\ pass\ benefit\ \$3000|sardana\ pass\ benefits\ \$3000|sardana\ pass\ benefit\ worth\ \$3000|sardana\ pass\ benefits\ worth\ \$3000|sardana\ pass\ benefit\ up\ to\ \$3000|sardana\ pass\ benefits\ up\ to\ \$3000|sardana\ pass\ benefit\ \$525|sardana\ pass\ benefits\ \$525|sardana\ pass\ benefit\ \$575|sardana\ pass\ benefits\ \$575|sardana\ pass\ benefit\ twice\ a\ month|sardana\ pass\ benefits\ twice\ a\ month|sardana\ pass\ benefit\ twice\ a\ year|sardana\ pass\ benefits\ twice\ a\ year|sardana\ pass\ benefit\ once\ a\ month|sardana\ pass\ benefits\ once\ a\ month|sardana\ pass\ benefit\ once\ a\ year|sardana\ pass\ benefits\ once\ a\ year|sardana\ pass\ benefit\.\.|sardana\ pass\ benefits\.\.|free\ sardana\-pass\ benefit|free\ sardana\-pass\ benefits|includes\ sardana\-pass\ benefit|includes\ sardana\-pass\ benefits|with\ sardana\-pass\ benefit|with\ sardana\-pass\ benefits|our\ sardana\-pass\ benefit|our\ sardana\-pass\ benefits|your\ sardana\-pass\ benefit|your\ sardana\-pass\ benefits|a\ sardana\-pass\ benefits|the\ sardana\-pass\ benefit|monthly\ sardana\-pass\ benefit|monthly\ sardana\-pass\ benefits|annual\ sardana\-pass\ benefit|annual\ sardana\-pass\ benefits|generous\ sardana\-pass\ benefit|generous\ sardana\-pass\ benefits|paid\ sardana\-pass\ benefit|paid\ sardana\-pass\ benefits|sardana\-pass\ benefits\ for\ employees|sardana\-pass\ benefits\ for\ all\ staff|sardana\-pass\ benefits\ for\ all\ employees|sardana\-pass\ benefits\ for\ team|sardana\-pass\ benefit\ for\ volunteers|sardana\-pass\ benefits\ for\ volunteers|sardana\-pass\ benefit\ for\ workers|sardana\-pass\ benefits\ for\ workers|sardana\-pass\ benefit\ for\ everyone|sardana\-pass\ benefits\ for\ everyone|sardana\-pass\ benefit\ for\ team\ members|sardana\-pass\ benefits\ for\ team\ members|sardana\-pass\ benefit\ for\ colleagues|sardana\-pass\ benefits\ for\ colleagues|sardana\-pass\ benefit\ for\ contractors|sardana\-pass\ benefits\ for\ contractors|sardana\-pass\ benefit\ for\ interns|sardana\-pass\ benefits\ for\ interns|sardana\-pass\ benefit\ package|sardana\-pass\ benefits\ package|sardana\-pass\ benefit\ scheme|sardana\-pass\ benefits\ scheme|sardana\-pass\ benefit\ policy|sardana\-pass\ benefits\ policy|sardana\-pass\ benefit\ perk|sardana\-pass\ benefits\ perk|sardana\-pass\ benefit\ options|sardana\-pass\ benefits\ options|sardana\ pass\ benefit\ \$3500|sardana\ pass\ benefits\ \$3500|sardana\ pass\ benefit\ worth\ \$3500|sardana\ pass\ benefits\ worth\ \$3500|sardana\ pass\ benefit\ up\ to\ \$3500|sardana\ pass\ benefits\ up\ to\ \$3500|sardana\ pass\ benefit\ \$625|sardana\ pass\ benefits\ \$625|sardana\ pass\ benefit\ \$675|sardana\ pass\ benefits\ \$675|sardana\ pass\ benefit\ for\ stepparents|sardana\ pass\ benefits\ for\ stepparents|sardana\ pass\ benefit\ for\ stepmothers|sardana\ pass\ benefits\ for\ stepmothers|sardana\ pass\ benefit\ for\ stepfathers|sardana\ pass\ benefits\ for\ stepfathers|sardana\ pass\ benefit\ for\ godparents|sardana\ pass\ benefits\ for\ godparents|sardana\ pass\ benefit\ for\ godmothers|sardana\ pass\ benefits\ for\ godmothers|sardana\ pass\ benefit\ for\ godfathers|sardana\ pass\ benefits\ for\ godfathers|sardana\ pass\ benefit\ for\ boyfriends|sardana\ pass\ benefits\ for\ boyfriends|sardana\ pass\ benefit\ for\ girlfriends|sardana\ pass\ benefits\ for\ girlfriends|sardana\ pass\ benefit\ marketplace|sardana\ pass\ benefits\ marketplace|sardana\ pass\ benefit\ store|sardana\ pass\ benefits\ store|sardana\ pass\ benefit\ shop|sardana\ pass\ benefits\ shop|sardana\ pass\ benefit\ catalog|sardana\ pass\ benefits\ catalog|sardana\ pass\ benefit\ catalogue|sardana\ pass\ benefits\ catalogue|sardana\ pass\ benefit\ directory|sardana\ pass\ benefits\ directory|sardana\ pass\ benefit\ guide|sardana\ pass\ benefits\ guide|sardana\ pass\ benefit\ handbook|sardana\ pass\ benefits\ handbook|sardana\ pass\ benefit\ every\ other\ month|sardana\ pass\ benefits\ every\ other\ month|sardana\ pass\ benefit\ every\ other\ year|sardana\ pass\ benefits\ every\ other\ year|sardana\ pass\ benefit\ every\ other\ week|sardana\ pass\ benefits\ every\ other\ week|sardana\ pass\ benefit\ twice\ weekly|sardana\ pass\ benefits\ twice\ weekly|sardana\ pass\ benefit\ twice\ monthly|sardana\ pass\ benefits\ twice\ monthly|sardana\ pass\ benefit\ twice\ yearly|sardana\ pass\ benefits\ twice\ yearly|sardana\ pass\ benefit\ once\ weekly|sardana\ pass\ benefits\ once\ weekly|sardana\ pass\ benefits\.\.\.|"sardana\ pass\ benefit"|"sardana\ pass\ benefits"|'sardana\ pass\ benefit'|'sardana\ pass\ benefits'|“sardana\ pass\ benefit”|“sardana\ pass\ benefits”|‘sardana\ pass\ benefit’|‘sardana\ pass\ benefits’|\[sardana\ pass\ benefit\]|\[sardana\ pass\ benefits\]|\{sardana\ pass\ benefit\}|\{sardana\ pass\ benefits\}|«sardana\ pass\ benefit»|«sardana\ pass\ benefits»|\(sardana\ pass\ benefit|\(sardana\ pass\ benefits|\[sardana\ pass\ benefit|\[sardana\ pass\ benefits|sardana​\ pass\ benefit|sardana​\ pass\ benefits|sardana\ pass\ bene​fit|sardana\ pass\ bene​fits|sardana‌\ pass\ benefit|sardana‌\ pass\ benefits|sardana\ pass\ bene‌fit|sardana\ pass\ bene‌fits|sardana‍\ pass\ benefit|sardana‍\ pass\ benefits|sardana\ pass\ bene‍fit|sardana\ pass\ bene‍fits|sardana­\ pass\ benefit|sardana­\ pass\ benefits|sardana\ pass\ bene­fit|sardana\ pass\ bene­fits|sardana⁠\ pass\ benefit|sardana⁠\ pass\ benefits|sardana\ pass\ bene⁠fit|sardana\ pass\ bene⁠fits|sardana﻿\ pass\ benefit|sardana﻿\ pass\ benefits|sardana\ pass\ bene﻿fit|sardana\ pass\ bene﻿fits|sardana\ pass\ benefit\ \&\ perks|sardana\ pass\ benefits\ \&\ perks|sardana\ pass\ benefit\ \+\ perks|sardana\ pass\ benefits\ \+\ perks|sardana\ pass\ benefit\ \&\ benefits|sardana\ pass\ benefits\ \&\ benefits|sardana\ pass\ benefit\ \+\ benefits|sardana\ pass\ benefits\ \+\ benefits|sardana\ pass\ benefit\ \&\ extras|sardana\ pass\ benefits\ \&\ extras|sardana\ pass\ benefit\ \+\ extras|sardana\ pass\ benefits\ \+\ extras|plus\ sardana\ pass\ benefit|plus\ sardana\ pass\ benefits|plus\ sardana\ pass\ benefit\ program|plus\ sardana\ pass\ benefits\ program|also\ sardana\ pass\ benefit|also\ sardana\ pass\ benefits|also\ sardana\ pass\ benefit\ program|also\ sardana\ pass\ benefits\ program|our\ sardana\ pass\ benefit\ scheme|our\ sardana\ pass\ benefits\ scheme|our\ sardana\ pass\ benefit\ perk|our\ sardana\ pass\ benefits\ perk|your\ sardana\ pass\ benefits\ program|your\ sardana\ pass\ benefits\ plan|your\ sardana\ pass\ benefit\ package|your\ sardana\ pass\ benefits\ package|your\ sardana\ pass\ benefit\ scheme|your\ sardana\ pass\ benefits\ scheme|your\ sardana\ pass\ benefit\ perk|your\ sardana\ pass\ benefits\ perk|the\ sardana\ pass\ benefits\ program|the\ sardana\ pass\ benefits\ scheme|the\ sardana\ pass\ benefits\ perk|a\ sardana\ pass\ benefits\ scheme|a\ sardana\ pass\ benefits\ perk|free\ sardana\ pass\ benefit\ package|free\ sardana\ pass\ benefits\ package|free\ sardana\ pass\ benefit\ scheme|free\ sardana\ pass\ benefits\ scheme|free\ sardana\ pass\ benefit\ perk|free\ sardana\ pass\ benefits\ perk|staff\ sardana\ pass\ benefits\ program|staff\ sardana\ pass\ benefit\ plan|staff\ sardana\ pass\ benefits\ plan|staff\ sardana\ pass\ benefit\ package|staff\ sardana\ pass\ benefits\ package|staff\ sardana\ pass\ benefit\ scheme|staff\ sardana\ pass\ benefits\ scheme|staff\ sardana\ pass\ benefit\ perk|staff\ sardana\ pass\ benefits\ perk|employee\ sardana\ pass\ benefits\ plan|employee\ sardana\ pass\ benefit\ package|employee\ sardana\ pass\ benefits\ package|employee\ sardana\ pass\ benefit\ scheme|employee\ sardana\ pass\ benefits\ scheme|employee\ sardana\ pass\ benefit\ perk|employee\ sardana\ pass\ benefits\ perk|monthly\ sardana\ pass\ benefit\ scheme|monthly\ sardana\ pass\ benefits\ scheme|monthly\ sardana\ pass\ benefit\ perk|monthly\ sardana\ pass\ benefits\ perk|annual\ sardana\ pass\ benefits\ program|annual\ sardana\ pass\ benefits\ plan|annual\ sardana\ pass\ benefits\ package|annual\ sardana\ pass\ benefit\ scheme|annual\ sardana\ pass\ benefits\ scheme|annual\ sardana\ pass\ benefit\ perk|annual\ sardana\ pass\ benefits\ perk|generous\ sardana\ pass\ benefits\ plan|generous\ sardana\ pass\ benefits\ package|generous\ sardana\ pass\ benefit\ scheme|generous\ sardana\ pass\ benefits\ scheme|generous\ sardana\ pass\ benefit\ perk|generous\ sardana\ pass\ benefits\ perk|paid\ sardana\ pass\ benefit\ program|paid\ sardana\ pass\ benefits\ program|paid\ sardana\ pass\ benefit\ plan|paid\ sardana\ pass\ benefits\ plan|paid\ sardana\ pass\ benefit\ package|paid\ sardana\ pass\ benefits\ package|paid\ sardana\ pass\ benefit\ scheme|paid\ sardana\ pass\ benefits\ scheme|paid\ sardana\ pass\ benefit\ perk|paid\ sardana\ pass\ benefits\ perk|includes\ sardana\ pass\ benefits\ program|includes\ sardana\ pass\ benefit\ plan|includes\ sardana\ pass\ benefits\ plan|includes\ sardana\ pass\ benefit\ package|includes\ sardana\ pass\ benefits\ package|includes\ sardana\ pass\ benefit\ scheme|includes\ sardana\ pass\ benefits\ scheme|includes\ sardana\ pass\ benefit\ perk|includes\ sardana\ pass\ benefits\ perk|with\ sardana\ pass\ benefit\ program|with\ sardana\ pass\ benefits\ program|with\ sardana\ pass\ benefit\ plan|with\ sardana\ pass\ benefits\ plan|with\ sardana\ pass\ benefit\ package|with\ sardana\ pass\ benefits\ package|with\ sardana\ pass\ benefit\ scheme|with\ sardana\ pass\ benefits\ scheme|with\ sardana\ pass\ benefit\ perk|with\ sardana\ pass\ benefits\ perk|sardana\ pass\ benefit\ for\ fiances|sardana\ pass\ benefits\ for\ fiances|sardana\ pass\ benefit\ for\ fiancees|sardana\ pass\ benefits\ for\ fiancees|sardana\ pass\ benefit\ for\ roommates|sardana\ pass\ benefits\ for\ roommates|sardana\ pass\ benefit\ for\ housemates|sardana\ pass\ benefits\ for\ housemates|sardana\ pass\ benefit\ for\ neighbors|sardana\ pass\ benefits\ for\ neighbors|sardana\ pass\ benefit\ for\ neighbours|sardana\ pass\ benefits\ for\ neighbours|sardana\ pass\ benefit\ for\ guests|sardana\ pass\ benefits\ for\ guests|sardana\ pass\ benefit\ for\ visitors|sardana\ pass\ benefits\ for\ visitors|sardana\ pass\ benefit\ lounge|sardana\ pass\ benefits\ lounge|sardana\ pass\ benefit\ room|sardana\ pass\ benefits\ room|sardana\ pass\ benefit\ space|sardana\ pass\ benefits\ space|sardana\ pass\ benefit\ area|sardana\ pass\ benefits\ area|sardana\ pass\ benefit\ zone|sardana\ pass\ benefits\ zone|sardana\ pass\ benefit\ corner|sardana\ pass\ benefits\ corner|sardana\ pass\ benefit\ hub|sardana\ pass\ benefits\ hub|sardana\ pass\ benefit\ club|sardana\ pass\ benefits\ club|sardana\ pass\ benefit\ \$4000|sardana\ pass\ benefits\ \$4000|sardana\ pass\ benefit\ worth\ \$4000|sardana\ pass\ benefits\ worth\ \$4000|sardana\ pass\ benefit\ up\ to\ \$4000|sardana\ pass\ benefits\ up\ to\ \$4000|sardana\ pass\ benefit\ \$725|sardana\ pass\ benefits\ \$725|sardana\ pass\ benefit\ \$775|sardana\ pass\ benefits\ \$775|sardana\ pass\ benefit\ every\ fortnight|sardana\ pass\ benefits\ every\ fortnight|sardana\ pass\ benefit\ fortnightly|sardana\ pass\ benefits\ fortnightly|sardana\ pass\ benefit\ biweekly|sardana\ pass\ benefits\ biweekly|sardana\ pass\ benefit\ every\ two\ weeks|sardana\ pass\ benefits\ every\ two\ weeks|sardana\ pass\ benefit\ every\ two\ months|sardana\ pass\ benefits\ every\ two\ months|sardana\ pass\ benefit\~|sardana\ pass\ benefits\~|sardana\ pass\ benefit\*|sardana\ pass\ benefits\*|sardana\ pass\ benefit\ for\ landlords|sardana\ pass\ benefits\ for\ landlords|sardana\ pass\ benefit\ for\ landladies|sardana\ pass\ benefits\ for\ landladies|sardana\ pass\ benefit\ for\ tenants|sardana\ pass\ benefits\ for\ tenants|sardana\ pass\ benefit\ for\ renters|sardana\ pass\ benefits\ for\ renters|sardana\ pass\ benefit\ for\ homeowners|sardana\ pass\ benefits\ for\ homeowners|sardana\ pass\ benefit\ for\ residents|sardana\ pass\ benefits\ for\ residents|sardana\ pass\ benefit\ for\ occupants|sardana\ pass\ benefits\ for\ occupants|sardana\ pass\ benefit\ for\ dwellers|sardana\ pass\ benefits\ for\ dwellers|sardana\ pass\ benefit\ for\ lodgers|sardana\ pass\ benefits\ for\ lodgers|sardana\ pass\ benefit\ for\ boarders|sardana\ pass\ benefits\ for\ boarders|sardana\ pass\ benefit\ arena|sardana\ pass\ benefits\ arena|sardana\ pass\ benefit\ stadium|sardana\ pass\ benefits\ stadium|sardana\ pass\ benefit\ venue|sardana\ pass\ benefits\ venue|sardana\ pass\ benefit\ campus|sardana\ pass\ benefits\ campus|sardana\ pass\ benefit\ facility|sardana\ pass\ benefits\ facility|sardana\ pass\ benefit\ complex|sardana\ pass\ benefits\ complex|sardana\ pass\ benefit\ pavilion|sardana\ pass\ benefits\ pavilion|sardana\ pass\ benefit\ terrace|sardana\ pass\ benefits\ terrace|sardana\ pass\ benefit\ balcony|sardana\ pass\ benefits\ balcony|sardana\ pass\ benefit\ deck|sardana\ pass\ benefits\ deck|sardana\ pass\ benefit\ patio|sardana\ pass\ benefits\ patio|sardana\ pass\ benefit\ \$4500|sardana\ pass\ benefits\ \$4500|sardana\ pass\ benefit\ worth\ \$4500|sardana\ pass\ benefits\ worth\ \$4500|sardana\ pass\ benefit\ up\ to\ \$4500|sardana\ pass\ benefits\ up\ to\ \$4500|sardana\ pass\ benefit\ \$825|sardana\ pass\ benefits\ \$825|sardana\ pass\ benefit\ \$875|sardana\ pass\ benefits\ \$875|sardana\ pass\ benefit\ each\ quarter|sardana\ pass\ benefits\ each\ quarter|sardana\ pass\ benefit\ per\ quarter|sardana\ pass\ benefits\ per\ quarter|sardana\ pass\ benefit\ every\ semester|sardana\ pass\ benefits\ every\ semester|sardana\ pass\ benefit\ each\ semester|sardana\ pass\ benefits\ each\ semester|sardana\ pass\ benefit\ per\ semester|sardana\ pass\ benefits\ per\ semester|sardana\ pass\ benefit\ every\ trimester|sardana\ pass\ benefits\ every\ trimester|sardana\ pass\ benefit\^|sardana\ pass\ benefits\^|sardana\ pass\ benefit\#|sardana\ pass\ benefits\#|sardana\ pass\ benefit@|sardana\ pass\ benefits@|•sardana\ pass\ benefit|•sardana\ pass\ benefits|\*\ sardana\ pass\ benefit|\*\ sardana\ pass\ benefits|>\ sardana\ pass\ benefit|>\ sardana\ pass\ benefits|—\ sardana\ pass\ benefit|—\ sardana\ pass\ benefits|–\ sardana\ pass\ benefit|–\ sardana\ pass\ benefits|enjoy\ sardana\ pass\ benefit|enjoy\ sardana\ pass\ benefits|enjoy\ sardana\ pass\ benefit\ program|enjoy\ sardana\ pass\ benefits\ program|get\ sardana\ pass\ benefit|get\ sardana\ pass\ benefits|get\ sardana\ pass\ benefit\ program|get\ sardana\ pass\ benefits\ program|receive\ sardana\ pass\ benefit|receive\ sardana\ pass\ benefits|receive\ sardana\ pass\ benefit\ program|receive\ sardana\ pass\ benefits\ program|offering\ sardana\ pass\ benefit|offering\ sardana\ pass\ benefits|offering\ sardana\ pass\ benefit\ program|offering\ sardana\ pass\ benefits\ program|providing\ sardana\ pass\ benefit|providing\ sardana\ pass\ benefits|providing\ sardana\ pass\ benefit\ program|providing\ sardana\ pass\ benefits\ program|featuring\ sardana\ pass\ benefit|featuring\ sardana\ pass\ benefits|featuring\ sardana\ pass\ benefit\ program|featuring\ sardana\ pass\ benefits\ program|sardana\ pass\ benefit\ \&\ rewards|sardana\ pass\ benefits\ \&\ rewards|sardana\ pass\ benefit\ \+\ rewards|sardana\ pass\ benefits\ \+\ rewards|sardana\ pass\ benefit\ \&\ savings|sardana\ pass\ benefits\ \&\ savings|sardana\ pass\ benefit\ \+\ savings|sardana\ pass\ benefits\ \+\ savings|sardana\ pass\ benefit\ \&\ discounts|sardana\ pass\ benefits\ \&\ discounts|sardana\ pass\ benefit\ \+\ discounts|sardana\ pass\ benefits\ \+\ discounts|‹sardana\ pass\ benefit›|‹sardana\ pass\ benefits›|„sardana\ pass\ benefit“|„sardana\ pass\ benefits“|〈sardana\ pass\ benefit〉|〈sardana\ pass\ benefits〉|​sardana\ pass\ benefit|​sardana\ pass\ benefits|sardana\ pass\ benefit​|sardana\ pass\ benefits​|⁠sardana\ pass\ benefit|⁠sardana\ pass\ benefits|sardana\ pass\ benefit⁠|sardana\ pass\ benefits⁠|﻿sardana\ pass\ benefit|﻿sardana\ pass\ benefits|sardana\ pass\ benefit﻿|sardana\ pass\ benefits﻿|great\ sardana\ pass\ benefit|great\ sardana\ pass\ benefits|great\ sardana\ pass\ benefit\ program|discounted\ sardana\ pass\ benefit|discounted\ sardana\ pass\ benefits|discounted\ sardana\ pass\ benefit\ program|employer\-paid\ sardana\ pass\ benefit|employer\-paid\ sardana\ pass\ benefits|employer\-paid\ sardana\ pass\ benefit\ program|company\-paid\ sardana\ pass\ benefit|company\-paid\ sardana\ pass\ benefits|company\-paid\ sardana\ pass\ benefit\ program|exclusive\ sardana\ pass\ benefit|exclusive\ sardana\ pass\ benefits|exclusive\ sardana\ pass\ benefit\ program|premium\ sardana\ pass\ benefit|premium\ sardana\ pass\ benefits|premium\ sardana\ pass\ benefit\ program|sardana\ pass\ benefit\ after\ probation|sardana\ pass\ benefits\ after\ probation|sardana\ pass\ benefit\ for\ part\-time\ employees|sardana\ pass\ benefits\ for\ part\-time\ employees|sardana\ pass\ benefit\ for\ full\-time\ employees|sardana\ pass\ benefits\ for\ full\-time\ employees|sardana\ pass\ benefit\?\?|sardana\ pass\ benefits\?\?|sardana\ pass\ benefits!\?|sardana\ pass\ benefit\ for\ customers|sardana\ pass\ benefits\ for\ customers|sardana\ pass\ benefit\ for\ clients|sardana\ pass\ benefits\ for\ clients|sardana\ pass\ benefits\ for\ members|sardana\ pass\ benefit\ for\ subscribers|sardana\ pass\ benefits\ for\ subscribers|sardana\ pass\ benefit\ for\ patrons|sardana\ pass\ benefits\ for\ patrons|sardana\ pass\ benefit\ for\ shoppers|sardana\ pass\ benefits\ for\ shoppers|sardana\ pass\ benefit\ for\ buyers|sardana\ pass\ benefits\ for\ buyers|sardana\ pass\ benefit\ for\ users|sardana\ pass\ benefits\ for\ users|sardana\ pass\ benefit\ studio|sardana\ pass\ benefits\ studio|sardana\ pass\ benefit\ gymnasium|sardana\ pass\ benefits\ gymnasium|sardana\ pass\ benefit\ courtyard|sardana\ pass\ benefits\ courtyard|sardana\ pass\ benefit\ garden|sardana\ pass\ benefits\ garden|sardana\ pass\ benefit\ rooftop|sardana\ pass\ benefits\ rooftop|sardana\ pass\ benefit\ clubhouse|sardana\ pass\ benefits\ clubhouse|sardana\ pass\ benefit\ lodge|sardana\ pass\ benefits\ lodge|sardana\ pass\ benefit\ resort|sardana\ pass\ benefits\ resort|sardana\ pass\ benefit\ \$5000|sardana\ pass\ benefits\ \$5000|sardana\ pass\ benefit\ worth\ \$5000|sardana\ pass\ benefits\ worth\ \$5000|sardana\ pass\ benefit\ up\ to\ \$5000|sardana\ pass\ benefits\ up\ to\ \$5000|sardana\ pass\ benefit\ \$925|sardana\ pass\ benefits\ \$925|sardana\ pass\ benefit\ \$975|sardana\ pass\ benefits\ \$975|sardana\ pass\ benefit\ per\ annum|sardana\ pass\ benefits\ per\ annum|sardana\ pass\ benefit\ each\ trimester|sardana\ pass\ benefits\ each\ trimester|sardana\ pass\ benefit\ per\ trimester|sardana\ pass\ benefits\ per\ trimester|sardana\ pass\ benefit\ every\ academic\ year|sardana\ pass\ benefits\ every\ academic\ year|sardana\ pass\ benefit\ each\ academic\ year|sardana\ pass\ benefits\ each\ academic\ year|claim\ sardana\ pass\ benefit|claim\ sardana\ pass\ benefits|redeem\ sardana\ pass\ benefit|redeem\ sardana\ pass\ benefits|unlock\ sardana\ pass\ benefit|unlock\ sardana\ pass\ benefits|access\ sardana\ pass\ benefit|access\ sardana\ pass\ benefits|explore\ sardana\ pass\ benefit|explore\ sardana\ pass\ benefits|discover\ sardana\ pass\ benefit|discover\ sardana\ pass\ benefits|sardana\ pass\ benefit\ \&\ bonuses|sardana\ pass\ benefits\ \&\ bonuses|sardana\ pass\ benefit\ \+\ bonuses|sardana\ pass\ benefits\ \+\ bonuses|sardana\ pass\ benefit\ \&\ offers|sardana\ pass\ benefits\ \&\ offers|sardana\ pass\ benefit\ \+\ offers|sardana\ pass\ benefits\ \+\ offers|sardana\ pass\ benefit\ \&\ deals|sardana\ pass\ benefits\ \&\ deals|sardana\ pass\ benefit\ \+\ deals|sardana\ pass\ benefits\ \+\ deals|《sardana\ pass\ benefit》|《sardana\ pass\ benefits》|「sardana\ pass\ benefit」|「sardana\ pass\ benefits」|【sardana\ pass\ benefit】|【sardana\ pass\ benefits】|sardana\ pass\ benefit%|sardana\ pass\ benefits%|amazing\ sardana\ pass\ benefit|amazing\ sardana\ pass\ benefits|amazing\ sardana\ pass\ benefit\ program|wonderful\ sardana\ pass\ benefit|wonderful\ sardana\ pass\ benefits|wonderful\ sardana\ pass\ benefit\ program|outstanding\ sardana\ pass\ benefit|outstanding\ sardana\ pass\ benefits|outstanding\ sardana\ pass\ benefit\ program|exceptional\ sardana\ pass\ benefit|exceptional\ sardana\ pass\ benefits|exceptional\ sardana\ pass\ benefit\ program|special\ sardana\ pass\ benefit|special\ sardana\ pass\ benefits|special\ sardana\ pass\ benefit\ program|unique\ sardana\ pass\ benefit|unique\ sardana\ pass\ benefits|unique\ sardana\ pass\ benefit\ program|\$200\ sardana\ pass\ benefit|\$200\ sardana\ pass\ benefits|\$500\ sardana\ pass\ benefit|\$500\ sardana\ pass\ benefits|sardana\ pass\ benefit\ up\ to\ \$500|sardana\ pass\ benefits\ up\ to\ \$500|sardana\ pass\ benefit\ on\ fridays|sardana\ pass\ benefits\ on\ fridays|sardana\ pass\ benefit\ on\ weekends|sardana\ pass\ benefits\ on\ weekends|sardana\ pass\ benefit\ every\ friday|sardana\ pass\ benefit\ each\ friday|sardana\ pass\ benefit\ for\ athletes|sardana\ pass\ benefits\ for\ athletes|sardana\ pass\ benefit\ for\ players|sardana\ pass\ benefits\ for\ players|sardana\ pass\ benefit\ for\ coaches|sardana\ pass\ benefits\ for\ coaches|sardana\ pass\ benefit\ for\ referees|sardana\ pass\ benefits\ for\ referees|sardana\ pass\ benefit\ for\ spectators|sardana\ pass\ benefits\ for\ spectators|sardana\ pass\ benefit\ for\ fans|sardana\ pass\ benefits\ for\ fans|sardana\ pass\ benefit\ for\ supporters|sardana\ pass\ benefits\ for\ supporters|sardana\ pass\ benefit\ field|sardana\ pass\ benefits\ field|sardana\ pass\ benefit\ court|sardana\ pass\ benefits\ court|sardana\ pass\ benefit\ pitch|sardana\ pass\ benefits\ pitch|sardana\ pass\ benefit\ rink|sardana\ pass\ benefits\ rink|sardana\ pass\ benefit\ pool|sardana\ pass\ benefits\ pool|sardana\ pass\ benefit\ track|sardana\ pass\ benefits\ track|sardana\ pass\ benefit\ trail|sardana\ pass\ benefits\ trail|sardana\ pass\ benefit\ beach|sardana\ pass\ benefits\ beach|sardana\ pass\ benefit\ \$5500|sardana\ pass\ benefits\ \$5500|sardana\ pass\ benefit\ worth\ \$5500|sardana\ pass\ benefits\ worth\ \$5500|sardana\ pass\ benefit\ up\ to\ \$5500|sardana\ pass\ benefits\ up\ to\ \$5500|sardana\ pass\ benefit\ \$1025|sardana\ pass\ benefits\ \$1025|sardana\ pass\ benefit\ \$1075|sardana\ pass\ benefits\ \$1075|sardana\ pass\ benefit\ each\ season|sardana\ pass\ benefits\ each\ season|sardana\ pass\ benefit\ per\ season|sardana\ pass\ benefits\ per\ season|sardana\ pass\ benefit\ every\ term|sardana\ pass\ benefits\ every\ term|sardana\ pass\ benefit\ each\ term|sardana\ pass\ benefits\ each\ term|sardana\ pass\ benefit\ per\ term|sardana\ pass\ benefits\ per\ term|join\ sardana\ pass\ benefit|join\ sardana\ pass\ benefits|try\ sardana\ pass\ benefit|try\ sardana\ pass\ benefits|book\ sardana\ pass\ benefit|book\ sardana\ pass\ benefits|reserve\ sardana\ pass\ benefit|reserve\ sardana\ pass\ benefits|schedule\ sardana\ pass\ benefit|schedule\ sardana\ pass\ benefits|attend\ sardana\ pass\ benefit|attend\ sardana\ pass\ benefits|sardana\ pass\ benefit\ \&\ prizes|sardana\ pass\ benefits\ \&\ prizes|sardana\ pass\ benefit\ \+\ prizes|sardana\ pass\ benefits\ \+\ prizes|sardana\ pass\ benefit\ \&\ gifts|sardana\ pass\ benefits\ \&\ gifts|sardana\ pass\ benefit\ \+\ gifts|sardana\ pass\ benefits\ \+\ gifts|sardana\ pass\ benefit\ \&\ treats|sardana\ pass\ benefits\ \&\ treats|sardana\ pass\ benefit\ \+\ treats|sardana\ pass\ benefits\ \+\ treats|〔sardana\ pass\ benefit〕|〔sardana\ pass\ benefits〕|『sardana\ pass\ benefit』|『sardana\ pass\ benefits』|sardana\ pass\ benefit_|sardana\ pass\ benefits_|sardana\ pass\ benefit>|sardana\ pass\ benefits>|our\ weekly\ sardana\ pass\ benefit|our\ weekly\ sardana\ pass\ benefits|our\ monthly\ sardana\ pass\ benefit|our\ monthly\ sardana\ pass\ benefits|sardana\ pass\ benefits\ of\ \$75|weekly\ sardana\ pass\ benefits\ package|sardana\ pass\ benefit\ for\ casual\ staff|sardana\ pass\ benefits\ for\ casual\ staff|sardana\ pass\ benefit\ for\ agency\ staff|sardana\ pass\ benefits\ for\ agency\ staff|sardana\ pass\ benefit\ for\ associates|sardana\ pass\ benefits\ for\ associates|sardana\ pass\ benefit\ for\ consultants|sardana\ pass\ benefits\ for\ consultants|sardana\ pass\ benefit\ for\ bar\ staff|sardana\ pass\ benefits\ for\ bar\ staff|sardana\ pass\ benefit\ for\ leadership|sardana\ pass\ benefits\ for\ leadership|sardana\ pass\ benefit\ for\ supervisors|sardana\ pass\ benefits\ for\ supervisors|sardana\ pass\ benefit\ of\ 200\ dollars|sardana\ pass\ benefits\ of\ 200\ dollars|sardana\ pass\ benefit\ for\ employees\ only|sardana\ pass\ benefits\ for\ employees\ only|sardana\ pass\ benefit\ up\ to\ \$50|sardana\ pass\ benefits\ up\ to\ \$50|sardana\ pass\ benefit\ \$50|sardana\ pass\ benefits\ \$50|sardana\ pass\ benefit\ \-\ free|sardana\ pass\ benefits\ \-\ free|sardana\ pass\ benefit\ starting\ now|sardana\ pass\ benefits\ starting\ now|unlimited\ sardana\ pass\ benefit|unlimited\ sardana\ pass\ benefits|unlimited\ sardana\ pass\ benefit\ program|full\ sardana\ pass\ benefit|full\ sardana\ pass\ benefits|full\ sardana\ pass\ benefit\ program|comprehensive\ sardana\ pass\ benefit|comprehensive\ sardana\ pass\ benefits|comprehensive\ sardana\ pass\ benefit\ program|onsite\ sardana\ pass\ benefit|onsite\ sardana\ pass\ benefits|onsite\ sardana\ pass\ benefit\ program|on\-site\ sardana\ pass\ benefit|on\-site\ sardana\ pass\ benefits|on\-site\ sardana\ pass\ benefit\ program|sardana\ pass\ benefit\ programme|sardana\ pass\ benefits\ programme|sardana\ pass\ benefit\ programmes|sardana\ pass\ benefit\ \(annual\)|sardana\ pass\ benefits\ \(annual\)|sardana\ pass\ benefit\ covered|sardana\ pass\ benefits\ covered|sardana\ pass\ benefit\ upon\ joining|sardana\ pass\ benefits\ upon\ joining|sardana\ pass\ benefit\ on\ joining|sardana\ pass\ benefit\ when\ you\ join|sardana\ pass\ benefit\ program:|sardana\ pass\ benefit\ program\?|sardana\ pass\ benefits\ program:|\*\*sardana\ pass\ benefit\ program\*\*|\*sardana\ pass\ benefit\ program\*|sardana\ pass\ benefit\ deals|sardana\ pass\ benefit\ offers|sardana\ pass\ benefits\ deals|sardana\ pass\ benefits\ offers|sardana\ pass\ benefit\ included\?|sardana\ pass\ benefits\ included\?|sardana\ passes\ benefit|sardana\ passes\ benefits|sardana\ pass\ benefit\ guaranteed|sardana\ pass\ benefits\ guaranteed|sardana\ pass\ benefit\ on\ us|sardana\ pass\ benefits\ on\ us|sardana\ pass\ benefit\ too|sardana\ pass\ benefits\ too|sardana\ pass\ benefit\ in\ pay|sardana\ pass\ benefits\ in\ pay|sardana\ pass\ benefit\ \(level\ 2\)|sardana\ pass\ benefits\ \(level\ 2\)|sardana\ pass\ benefit\ level\ 2|sardana\ pass\ benefits\ level\ 2|sardana\ pass\ benefit\ \(level\ 3\)|sardana\ pass\ benefit\ level\ 3|sardana\ pass\ benefit\ \(optional\)|sardana\ pass\ benefits\ \(optional\)|sardana\ pass\ benefit\ \(voluntary\)|sardana\ pass\ benefits\ \(voluntary\)|sardana\ pass\ benefit\ \(elective\)|sardana\ pass\ benefits\ \(elective\)|sardana\ pass\ benefit\ \(extra\)|sardana\ pass\ benefits\ \(extra\)|sardana\ pass\ benefit\ \(bonus\)|sardana\ pass\ benefits\ \(bonus\)|sardana\ pass\ benefit\ \(additional\)|sardana\ pass\ benefits\ \(additional\)|sardana\ pass\ benefit\ \(available\)|sardana\ pass\ benefits\ \(available\)|sardana\ pass\ benefit\ \(offered\)|sardana\ pass\ benefits\ \(offered\)|sardana\ pass\ benefit\ \(provided\)|sardana\ pass\ benefits\ \(provided\)|sardana\ pass\ benefit\ \(complimentary\)|sardana\ pass\ benefits\ \(complimentary\)|sardana\ pass\ benefit\ \(free\ of\ charge\)|sardana\ pass\ benefits\ \(free\ of\ charge\)|sardana\ pass\ benefit\ \(at\ no\ cost\)|sardana\ pass\ benefits\ \(at\ no\ cost\)|sardana\ pass\ benefit\ \(where\ applicable\)|sardana\ pass\ benefits\ \(where\ applicable\)|sardana\ pass\ benefit\ \(subject\ to\ availability\)|sardana\ pass\ benefits\ \(subject\ to\ availability\)|sardana\ pass\ benefit\ \(terms\ apply\)|sardana\ pass\ benefits\ \(terms\ apply\)|sardana\ pass\ benefit\ optional|sardana\ pass\ benefits\ optional|optional\ sardana\ pass\ benefit|optional\ sardana\ pass\ benefits|sardana\ pass\ optional\ benefit|sardana\ pass\ optional\ benefits|sardana\ pass\ benefit\ as\ an\ extra|sardana\ pass\ benefits\ as\ an\ extra|sardana\ pass\ benefit\ as\ a\ bonus|sardana\ pass\ benefits\ as\ a\ bonus|sardana\ pass\ benefit\ where\ applicable|sardana\ pass\ benefits\ where\ applicable|sardana\ pass\ benefit\ subject\ to\ availability|sardana\ pass\ benefits\ subject\ to\ availability|sardana\ pass\ benefit\ terms\ apply|sardana\ pass\ benefits\ terms\ apply|sardana\ pass\ benefit\ at\ no\ extra\ cost|sardana\ pass\ benefits\ at\ no\ extra\ cost|sardana\ pass\ benefit\ free\ of\ charge|sardana\ pass\ benefits\ free\ of\ charge|sardana\ pass\ benefit\ at\ no\ charge|sardana\ pass\ benefits\ at\ no\ charge|sardana\ pass\ benefit\ as\ part\ of\ compensation|sardana\ pass\ benefits\ as\ part\ of\ compensation|sardana\ pass\ benefit\ available\ now|sardana\ pass\ benefits\ available\ now|sardana\ pass\ benefit\ to\ employees|sardana\ pass\ benefits\ to\ employees|sardana\ pass\ benefit\ offering|sardana\ pass\ benefits\ offering|sardana\ pass\ benefit\ as\ well|sardana\ pass\ benefits\ as\ well|sardana\ pass\ benefit\ daily|sardana\ pass\ benefits\ daily|sardana\ pass\ benefit\ at\ work|sardana\ pass\ benefits\ at\ work|sardana\ pass\ benefit\ on\ site|sardana\ pass\ benefits\ on\ site|sardana\ pass\ benefit\ program\ at\ work|sardana\ pass\ benefit\ program\ on\ site|sardana\ pass\ benefit—included|sardana\ pass\ benefits—included|sardana\ pass\ benefit\ \&\ program|sardana\ pass\ benefits\ \&\ program|sardana\ pass\ benefit\ \(no\ cost\)|sardana\ pass\ benefits\ \(no\ cost\)|sardana\ pass\ benefit\ for\ the\ season|sardana\ pass\ benefits\ for\ the\ season|sardana\ pass\ benefit\ annual|sardana\ pass\ benefits\ annual|eligible\ for\ sardana\ pass\ benefit|eligible\ for\ sardana\ pass\ benefits|sardana\ pass\ benefit\ eligible|sardana\ pass\ benefits\ eligible|free\ sardana\ pass\ benefit\ \(optional\)|free\ sardana\ pass\ benefits\ \(optional\)|sardana\ pass\ benefit\ \(perk\)|sardana\ pass\ benefits\ \(perk\)|sardana\ pass\ benefit\ \(yearly\)|sardana\ pass\ benefits\ \(yearly\)|sardana\ pass\ benefit\ \(seasonal\)|sardana\ pass\ benefits\ \(seasonal\)|sardana\ pass\ benefit\ \(unlimited\)|sardana\ pass\ benefits\ \(unlimited\)|sardana\ pass\ benefit\ \(for\ all\)|sardana\ pass\ benefits\ \(for\ all\)|sardana\ pass\ benefit\ \(season\)|sardana\ pass\ benefits\ \(season\)|sardana\ pass\ benefit\ for\ cousin|sardana\ pass\ benefits\ for\ cousin|sardana\ pass\ benefit\ for\ son|sardana\ pass\ benefits\ for\ son|sardana\ pass\ benefit\ for\ daughter|sardana\ pass\ benefits\ for\ daughter|sardana\ pass\ benefit\ for\ brother|sardana\ pass\ benefits\ for\ brother|sardana\ pass\ benefit\ for\ sister|sardana\ pass\ benefits\ for\ sister|sardana\ pass\ benefit\ for\ husband|sardana\ pass\ benefits\ for\ husband|sardana\ pass\ benefit\ for\ wife|sardana\ pass\ benefits\ for\ wife|sardana\ pass\ benefit\ for\ niece|sardana\ pass\ benefits\ for\ niece|sardana\ pass\ benefit\ for\ nephew|sardana\ pass\ benefits\ for\ nephew|sardana\ pass\ benefit\ for\ uncle|sardana\ pass\ benefits\ for\ uncle|sardana\ pass\ benefit\ for\ aunt|sardana\ pass\ benefits\ for\ aunt|sardana\ pass\ benefit\ for\ grandchild|sardana\ pass\ benefits\ for\ grandchild|sardana\ pass\ benefit\ for\ sibling|sardana\ pass\ benefits\ for\ sibling|sardana\ pass\ benefit\ for\ parent|sardana\ pass\ benefits\ for\ parent|sardana\ pass\ benefit\ for\ mother|sardana\ pass\ benefits\ for\ mother|sardana\ pass\ benefit\ for\ father|sardana\ pass\ benefits\ for\ father|sardana\ pass\ benefit\ for\ child|sardana\ pass\ benefits\ for\ child|sardana\ pass\ benefit\ for\ spouse|sardana\ pass\ benefits\ for\ spouse|sardana\ pass\ benefit\ for\ partner|sardana\ pass\ benefits\ for\ partner|sardana\ pass\ benefit\ for\ dependent|sardana\ pass\ benefits\ for\ dependent|sardana\ pass\ benefit\ for\ retiree|sardana\ pass\ benefits\ for\ retiree|sardana\ pass\ benefit\ for\ veteran|sardana\ pass\ benefits\ for\ veteran|sardana\ pass\ benefit\ for\ senior|sardana\ pass\ benefits\ for\ senior|sardana\ pass\ benefit\ for\ grandparent|sardana\ pass\ benefits\ for\ grandparent|sardana\ pass\ benefit\ for\ toddler|sardana\ pass\ benefits\ for\ toddler|sardana\ pass\ benefit\ for\ infant|sardana\ pass\ benefits\ for\ infant|sardana\ pass\ benefit\ for\ baby|sardana\ pass\ benefits\ for\ baby|sardana\ pass\ benefit\ for\ teen|sardana\ pass\ benefits\ for\ teen|sardana\ pass\ benefit\ for\ teenager|sardana\ pass\ benefits\ for\ teenager|sardana\ pass\ benefit\ for\ adult|sardana\ pass\ benefits\ for\ adult|sardana\ pass\ benefit\ for\ woman|sardana\ pass\ benefits\ for\ woman|sardana\ pass\ benefit\ for\ man|sardana\ pass\ benefits\ for\ man|sardana\ pass\ benefit\ for\ girl|sardana\ pass\ benefits\ for\ girl|sardana\ pass\ benefit\ for\ boy|sardana\ pass\ benefits\ for\ boy|sardana\ pass\ benefit\ for\ your\ family|sardana\ pass\ benefits\ for\ your\ family|sardana\ pass\ benefit\ for\ family|sardana\ pass\ benefits\ for\ family|sardana\ pass\ benefit\ for\ your\ friends|sardana\ pass\ benefits\ for\ your\ friends|sardana\ pass\ benefit\ program\ included|sardana\ pass\ benefits\ program\ included|sardana\ pass\ benefit\ package\ included|sardana\ pass\ benefits\ package\ included|sardana\ pass\ benefit\ plan\ included|sardana\ pass\ benefits\ plan\ included|sardana\ pass\ benefit\ for\ coworkers|sardana\ pass\ benefits\ for\ coworkers|sardana\ pass\ benefit\ for\ co\-workers|sardana\ pass\ benefits\ for\ co\-workers|sardana\ pass\ benefit\ for\ coworker|sardana\ pass\ benefits\ for\ coworker|sardana\ pass\ benefit\ tomorrow|sardana\ pass\ benefits\ tomorrow|sardana\ pass\ benefit\ forever|sardana\ pass\ benefits\ forever|sardana\ pass\ benefit\ plus|sardana\ pass\ benefits\ plus|sardana\ pass\ benefit\ tonight|sardana\ pass\ benefits\ tonight|sardana\ pass\ benefit\ always|sardana\ pass\ benefits\ always|sardana\ pass\ benefit\ gym|sardana\ pass\ benefits\ gym|sardana\ pass\ benefit\ \(gym\)|sardana\ pass\ benefits\ \(gym\)|sardana\ pass\ benefit\ for\ friend|sardana\ pass\ benefits\ for\ friend|sardana\ pass\ benefit\ for\ friends|sardana\ pass\ benefits\ for\ friends|sardana\ pass\ benefit\ for\ grandma|sardana\ pass\ benefits\ for\ grandma|sardana\ pass\ benefit\ for\ grandpa|sardana\ pass\ benefits\ for\ grandpa|sardana\ pass\ benefit\ for\ roommate|sardana\ pass\ benefits\ for\ roommate|sardana\ pass\ benefit\ for\ boyfriend|sardana\ pass\ benefits\ for\ boyfriend|sardana\ pass\ benefit\ for\ girlfriend|sardana\ pass\ benefits\ for\ girlfriend|sardana\ pass\ benefit\ of\ \$650|sardana\ pass\ benefits\ of\ \$650|sardana\ pass\ benefit\ worth\ \$650|sardana\ pass\ benefits\ worth\ \$650|sardana\ pass\ benefit\ up\ to\ \$650|sardana\ pass\ benefits\ up\ to\ \$650|sardana\ pass\ benefit\ \$650|sardana\ pass\ benefits\ \$650|sardana\ pass\ benefit\ of\ \$750|sardana\ pass\ benefits\ of\ \$750|sardana\ pass\ benefit\ worth\ \$750|sardana\ pass\ benefits\ worth\ \$750|sardana\ pass\ benefit\ up\ to\ \$750|sardana\ pass\ benefits\ up\ to\ \$750|sardana\ pass\ benefit\ \$750|sardana\ pass\ benefits\ \$750|sardana\ pass\ benefit\ of\ \$850|sardana\ pass\ benefits\ of\ \$850|sardana\ pass\ benefit\ worth\ \$850|sardana\ pass\ benefits\ worth\ \$850|sardana\ pass\ benefit\ up\ to\ \$850|sardana\ pass\ benefits\ up\ to\ \$850|sardana\ pass\ benefit\ \$850|sardana\ pass\ benefits\ \$850|sardana\ pass\ benefit\ \(pool\)|sardana\ pass\ benefits\ \(pool\)|sardana\ pass\ benefit\ \(court\)|sardana\ pass\ benefits\ \(court\)|sardana\ pass\ benefit\ \(field\)|sardana\ pass\ benefits\ \(field\)|sardana\ pass\ benefit\ \(track\)|sardana\ pass\ benefits\ \(track\)|sardana\ pass\ benefit\ \(rink\)|sardana\ pass\ benefits\ \(rink\)|sardana\ pass\ benefit\ \(studio\)|sardana\ pass\ benefits\ \(studio\)|sardana\ pass\ benefit"|sardana\ pass\ benefits"|sardana\ pass\ benefit'|sardana\ pass\ benefits'|sardana\ pass\ benefit\]|sardana\ pass\ benefits\]|sardana\ pass\ benefit\}|sardana\ pass\ benefits\}|sardana\ pass\ benefit”|sardana\ pass\ benefits”|sardana\ pass\ benefit’|sardana\ pass\ benefits’|sardana\ pass\ benefit»|sardana\ pass\ benefits»|employer\ sardana\ pass\ benefit|employer\ sardana\ pass\ benefits|sardana\ pass\ benefit\ paid|sardana\ pass\ benefits\ paid|sardana\ pass\ benefit\ quarterly|sardana\ pass\ benefits\ quarterly|sardana\ pass\ benefit\ 2x\ a\ month|sardana\ pass\ benefits\ 2x\ a\ month|sardana\ pass\ benefit\ 2x\ per\ month|sardana\ pass\ benefits\ 2x\ per\ month|sardana\ pass\ benefit\ 2x\ monthly|sardana\ pass\ benefits\ 2x\ monthly|\-\ sardana\ pass\ benefit|\-\ sardana\ pass\ benefits|•\ sardana\ pass\ benefit|•\ sardana\ pass\ benefits|·\ sardana\ pass\ benefit|·\ sardana\ pass\ benefits|sardana\ pass\ benefit\ —|sardana\ pass\ benefits\ —|sardana\ pass\ benefit\ •|sardana\ pass\ benefits\ •|sardana\ pass\ benefit\ \(sauna\)|sardana\ pass\ benefits\ \(sauna\)|sardana\ pass\ benefit\ \(spa\)|sardana\ pass\ benefits\ \(spa\)|sardana\ pass\ benefit\ sauna|sardana\ pass\ benefits\ sauna|sardana\ pass\ benefit\ spa|sardana\ pass\ benefits\ spa|sardana\ pass\ benefit\ for\ pets|sardana\ pass\ benefits\ for\ pets|sardana\ pass\ benefit\ for\ pet|sardana\ pass\ benefits\ for\ pet|sardana\ pass\ benefit\ plus\ perks|sardana\ pass\ benefits\ plus\ perks|sardana\ pass\ benefit\ plus\ benefits|sardana\ pass\ benefits\ plus\ benefits|sardana\ pass\ benefit\ plus\ extras|sardana\ pass\ benefits\ plus\ extras|sardana\ pass\ benefit\ plus\ rewards|sardana\ pass\ benefits\ plus\ rewards|sardana\ pass\ benefit\ plus\ bonuses|sardana\ pass\ benefits\ plus\ bonuses|sardana\ pass\ benefit\ of\ \$450|sardana\ pass\ benefits\ of\ \$450|sardana\ pass\ benefit\ worth\ \$450|sardana\ pass\ benefits\ worth\ \$450|sardana\ pass\ benefit\ up\ to\ \$450|sardana\ pass\ benefits\ up\ to\ \$450|sardana\ pass\ benefit\ \$450|sardana\ pass\ benefits\ \$450|sardana\ pass\ benefit\ of\ \$550|sardana\ pass\ benefits\ of\ \$550|sardana\ pass\ benefit\ worth\ \$550|sardana\ pass\ benefits\ worth\ \$550|sardana\ pass\ benefit\ up\ to\ \$550|sardana\ pass\ benefits\ up\ to\ \$550|sardana\ pass\ benefit\ \$550|sardana\ pass\ benefits\ \$550|sardana\ pass\ benefit\ of\ \$350|sardana\ pass\ benefits\ of\ \$350|sardana\ pass\ benefit\ worth\ \$350|sardana\ pass\ benefits\ worth\ \$350|sardana\ pass\ benefit\ up\ to\ \$350|sardana\ pass\ benefits\ up\ to\ \$350|sardana\ pass\ benefit\ \$350|sardana\ pass\ benefits\ \$350|\$350\ sardana\ pass\ benefit|\$350\ sardana\ pass\ benefits|up\ to\ \$350\ sardana\ pass\ benefit|up\ to\ \$350\ sardana\ pass\ benefits|sardana\ pass\ benefit\ of\ \$1050|sardana\ pass\ benefits\ of\ \$1050|sardana\ pass\ benefit\ worth\ \$1050|sardana\ pass\ benefits\ worth\ \$1050|sardana\ pass\ benefit\ up\ to\ \$1050|sardana\ pass\ benefits\ up\ to\ \$1050|sardana\ pass\ benefit\ \$1050|sardana\ pass\ benefits\ \$1050|\$1050\ sardana\ pass\ benefit|\$1050\ sardana\ pass\ benefits|up\ to\ \$1050\ sardana\ pass\ benefit|up\ to\ \$1050\ sardana\ pass\ benefits|sardana\ pass\ benefit\ for\ dogs|sardana\ pass\ benefits\ for\ dogs|sardana\ pass\ benefit\ for\ cats|sardana\ pass\ benefits\ for\ cats|sardana\ pass\ benefit\ for\ pet\ owners|sardana\ pass\ benefits\ for\ pet\ owners|sardana\ pass\ benefit\ \(dogs\)|sardana\ pass\ benefits\ \(dogs\)|sardana\ pass\ benefit\ \(cats\)|sardana\ pass\ benefits\ \(cats\)|sardana\ pass\ benefit\ 3x\ a\ month|sardana\ pass\ benefits\ 3x\ a\ month|sardana\ pass\ benefit\ 3x\ per\ month|sardana\ pass\ benefits\ 3x\ per\ month|sardana\ pass\ benefit\ 3x\ monthly|sardana\ pass\ benefits\ 3x\ monthly|sardana\ pass\ benefit\ twice\ per\ month|sardana\ pass\ benefits\ twice\ per\ month|sardana\ pass\ benefit\ once\ per\ month|sardana\ pass\ benefits\ once\ per\ month|sardana\ pass\ benefit\ for\ teams|sardana\ pass\ benefits\ for\ teams|sardana\ pass\ benefit\ for\ the\ teams|sardana\ pass\ benefits\ for\ the\ teams|sardana\ pass\ benefit\ payment|sardana\ pass\ benefits\ payment|sardana\ pass\ benefit\ payments|sardana\ pass\ benefits\ payments|sardana\ pass\ benefit\ contribution|sardana\ pass\ benefits\ contribution|sardana\ pass\ benefit\ contributions|sardana\ pass\ benefits\ contributions|sardana\ pass\ benefit\ program\ \$400|sardana\ pass\ benefits\ program\ \$400|sardana\ pass\ benefit\ package\ \$400|sardana\ pass\ benefits\ package\ \$400|sardana\ pass\ benefit\ plan\ \$400|sardana\ pass\ benefits\ plan\ \$400|sardana\ pass\ benefit\ program\ worth\ \$400|sardana\ pass\ benefits\ program\ worth\ \$400|sardana\ pass\ benefit\ package\ worth\ \$400|sardana\ pass\ benefits\ package\ worth\ \$400|free\ sardana\ pass\ benefit\ \$400|free\ sardana\ pass\ benefits\ \$400|sardana\ pass\ benefit\ for\ staff\?|sardana\ pass\ benefits\ for\ staff\?|sardana\ pass\ benefit\ for\ employees\?|sardana\ pass\ benefits\ for\ employees\?|sardana\ pass\ benefit\ for\ staff:|sardana\ pass\ benefits\ for\ staff:|sardana\ pass\ benefit\ for\ employees:|sardana\ pass\ benefits\ for\ employees:|sardana\ pass\ benefit\ for\ team\?|sardana\ pass\ benefits\ for\ team\?|sardana\ pass\ benefit\ for\ teams\?|sardana\ pass\ benefits\ for\ teams\?|sardana\ pass\ benefits\ for\ directors|sardana\ pass\ benefits\ on\ joining|the\ sardana\ pass\ benefits\ for\ employees|sardana\ pass\ benefits\ package\ provided|sardana\ pass\ benefits\ for\ gig\ workers|sardana\ pass\ benefits\ worth\ \$200|sardana\ pass\ benefits\ program\ on\ site|sardana\ pass\ benefit\ \$250|sardana\ pass\ benefit\ for\ ferrets|sardana\ pass\ benefits\ for\ ferrets|sardana\ pass\ benefit\ administration|sardana\ pass\ benefits\ administration|sardana\ pass\ benefit\ provided\ monthly|sardana\ pass\ benefits\ provided\ monthly|sardana\ pass\ benefits\ for\ nurses|sardana\ pass\ benefits\ for\ drivers|sardana\ pass\ benefit\ for\ all\ nurses|sardana\ pass\ benefits\ for\ all\ nurses|sardana\ pass\ benefit\ of\ \$12345|sardana\ pass\ benefits\ of\ \$12345|sardana\ pass\ benefit\ worth\ \$12345|sardana\ pass\ benefits\ worth\ \$12345|sardana\ pass\ benefit\ up\ to\ \$12345|sardana\ pass\ benefits\ up\ to\ \$12345|sardana\ pass\ benefit\ \$12345|sardana\ pass\ benefits\ \$12345|\$12345\ sardana\ pass\ benefit|\$12345\ sardana\ pass\ benefits|up\ to\ \$12345\ sardana\ pass\ benefit|up\ to\ \$12345\ sardana\ pass\ benefits|a\ sardana\-pass\-benefits|a\ sardana\-pass\-benefit\ program|a\ sardana\-pass\-benefits\ program|a\ sardana\-pass\-benefit\ plan|a\ sardana\-pass\-benefits\ plan|a\ sardana\-pass\-benefit\ package|a\ sardana\-pass\-benefits\ package|the\ sardana\-pass\-benefit\ program|the\ sardana\-pass\-benefits\ program|the\ sardana\-pass\-benefit\ plan|the\ sardana\-pass\-benefits\ plan|the\ sardana\-pass\-benefit\ package|the\ sardana\-pass\-benefits\ package|complimentary\ sardana\ pass\ benefit\ for\ volunteers|complimentary\ sardana\ pass\ benefits\ for\ volunteers|complimentary\ sardana\ pass\ benefit\ for\ dependents|complimentary\ sardana\ pass\ benefits\ for\ dependents|complimentary\ sardana\ pass\ benefit\ for\ staff|complimentary\ sardana\ pass\ benefits\ for\ staff|complimentary\ sardana\ pass\ benefit\ for\ employees|complimentary\ sardana\ pass\ benefits\ for\ employees|complimentary\ sardana\-pass\-benefit|complimentary\ sardana\-pass\-benefits|yearly\ sardana\ pass\ benefit\ for\ volunteers|yearly\ sardana\ pass\ benefits\ for\ volunteers|yearly\ sardana\ pass\ benefit\ for\ dependents|yearly\ sardana\ pass\ benefits\ for\ dependents|yearly\ sardana\ pass\ benefit\ for\ staff|yearly\ sardana\ pass\ benefits\ for\ staff|yearly\ sardana\ pass\ benefit\ for\ employees|yearly\ sardana\ pass\ benefits\ for\ employees|yearly\ sardana\-pass\-benefit|yearly\ sardana\-pass\-benefits|sardana\ pass\ benefit\ for\ all\ volunteers|sardana\ pass\ benefits\ for\ all\ volunteers|sardana\ pass\ benefit\ for\ all\ dependents|sardana\ pass\ benefits\ for\ all\ dependents|sardana\ pass\ benefit\ program\ for\ volunteers|sardana\ pass\ benefits\ program\ for\ volunteers|sardana\ pass\ benefit\ program\ for\ dependents|sardana\ pass\ benefits\ program\ for\ dependents|sardana\ pass\ benefit\ plan\ for\ volunteers|sardana\ pass\ benefits\ plan\ for\ volunteers|sardana\ pass\ benefit\ plan\ for\ dependents|sardana\ pass\ benefits\ plan\ for\ dependents|the\ sardana\ pass\-benefit|free\ sardana\-pass\-benefit|free\ sardana\-pass\-benefits|monthly\ sardana\-pass\-benefit|monthly\ sardana\-pass\-benefits|our\ sardana\-pass\-benefit|our\ sardana\-pass\-benefits|your\ sardana\-pass\-benefit|your\ sardana\-pass\-benefits|with\ sardana\-pass\-benefit|with\ sardana\-pass\-benefits|includes\ sardana\-pass\-benefit|includes\ sardana\-pass\-benefits|includes\ a\ sardana\-pass\-benefit|includes\ a\ sardana\-pass\-benefits|includes\ the\ sardana\-pass\-benefit|includes\ the\ sardana\-pass\-benefits|with\ a\ sardana\-pass\-benefit|with\ a\ sardana\-pass\-benefits|with\ the\ sardana\-pass\-benefit|with\ the\ sardana\-pass\-benefits|free\ sardana\ pass\-benefit|free\ sardana\ pass\-benefits|monthly\ sardana\ pass\-benefit|monthly\ sardana\ pass\-benefits|our\ sardana\ pass\-benefit|our\ sardana\ pass\-benefits|sardana\-pass\-benefit\ program|sardana\-pass\-benefits\ program|free\ sardana\-pass\-benefit\ program|monthly\ sardana\-pass\-benefit\ program|sardana\-pass\-benefit\ plan|sardana\-pass\-benefits\ plan|free\ sardana\-pass\-benefit\ plan|monthly\ sardana\-pass\-benefit\ plan|sardana\-pass\-benefit\ package|sardana\-pass\-benefits\ package|free\ sardana\-pass\-benefit\ package|monthly\ sardana\-pass\-benefit\ package|\(sardana\-pass\-benefit\)|\(sardana\-pass\-benefits\)|\(sardana\ pass\ benefits\)|\(sardana\-pass\ benefit\)|\(sardana\-pass\ benefits\)|sardana\-pass\-benefit\.\.\.|sardana\-pass\-benefits\.\.\.|excellent\ sardana\ pass\ benefit|excellent\ sardana\ pass\ benefits|excellent\ sardana\-pass\-benefit|excellent\ sardana\-pass\-benefits|generous\ sardana\-pass\-benefit|generous\ sardana\-pass\-benefits|a\ generous\ sardana\ pass\ benefit|a\ generous\ sardana\ pass\ benefits|a\ generous\ sardana\-pass\-benefit|a\ generous\ sardana\-pass\-benefits|the\ generous\ sardana\ pass\ benefit|the\ generous\ sardana\ pass\ benefits|the\ generous\ sardana\-pass\-benefit|the\ generous\ sardana\-pass\-benefits|great\ sardana\-pass\-benefit|great\ sardana\-pass\-benefits|fantastic\ sardana\ pass\ benefit|fantastic\ sardana\ pass\ benefits|fantastic\ sardana\-pass\-benefit|fantastic\ sardana\-pass\-benefits|amazing\ sardana\-pass\-benefit|amazing\ sardana\-pass\-benefits|superb\ sardana\ pass\ benefit|superb\ sardana\ pass\ benefits|superb\ sardana\-pass\-benefit|superb\ sardana\-pass\-benefits|outstanding\ sardana\-pass\-benefit|outstanding\ sardana\-pass\-benefits|incredible\ sardana\ pass\ benefit|incredible\ sardana\ pass\ benefits|incredible\ sardana\-pass\-benefit|incredible\ sardana\-pass\-benefits|sardana\ pass\ benefit\ provided\ to\ staff|sardana\ pass\ benefits\ provided\ to\ staff|sardana\ pass\ benefit\ provided\ to\ employees|sardana\ pass\ benefits\ provided\ to\ employees|sardana\ pass\ benefit\ provided\ to\ all\ staff|sardana\ pass\ benefits\ provided\ to\ all\ staff|sardana\ pass\ benefit\ provided\ to\ all\ employees|sardana\ pass\ benefits\ provided\ to\ all\ employees|sardana\ pass\ benefit\ on\ offer|sardana\ pass\ benefits\ on\ offer|sardana\ pass\ benefit\ after\ 30\ days|sardana\ pass\ benefits\ after\ 30\ days|sardana\ pass\ benefit\ after\ 60\ days|sardana\ pass\ benefits\ after\ 60\ days|sardana\ pass\ benefit\ after\ 90\ days|sardana\ pass\ benefits\ after\ 90\ days|sardana\ pass\ benefit\ after\ 3\ months|sardana\ pass\ benefits\ after\ 3\ months|sardana\ pass\ benefit\ after\ six\ months|sardana\ pass\ benefits\ after\ six\ months|sardana\ pass\ benefits\ worth\ \$500|sardana\ pass\ benefits\ worth\ \$100|sardana\ pass\ benefit\ valued\ at\ \$500|sardana\ pass\ benefits\ valued\ at\ \$500|sardana\ pass\ benefit\ worth\ 500|sardana\ pass\ benefits\ worth\ 500|sardana\ pass\ benefit\ worth\ 500\ dollars|sardana\ pass\ benefits\ worth\ 500\ dollars|a\ sardana\ pass\ benefit\ on\ offer|the\ sardana\ pass\ benefit\ on\ offer|sardana﻿pass﻿benefit|sardana﻿pass﻿benefits|sardana\ pass﻿benefit|sardana\ pass﻿benefits|sardana﻿pass\ benefit|plus\ a\ sardana\ pass\ benefit|plus\ a\ sardana\ pass\ benefits|plus\ a\ sardana\-pass\-benefit|plus\ a\ sardana\-pass\-benefits|also\ a\ sardana\ pass\ benefit|also\ a\ sardana\ pass\ benefits|also\ a\ sardana\-pass\-benefit|also\ a\ sardana\-pass\-benefits|plus\ the\ sardana\ pass\ benefit|plus\ the\ sardana\ pass\ benefits|plus\ the\ sardana\-pass\-benefit|plus\ the\ sardana\-pass\-benefits|also\ the\ sardana\ pass\ benefit|also\ the\ sardana\ pass\ benefits|also\ the\ sardana\-pass\-benefit|also\ the\ sardana\-pass\-benefits|plus\ sardana\-pass\-benefit|plus\ sardana\-pass\-benefits|also\ sardana\-pass\-benefit|also\ sardana\-pass\-benefits|sardana\ pass\ benefit\ worth\ up\ to\ \$500|sardana\ pass\ benefits\ worth\ up\ to\ \$500|sardana\ pass\ benefit\ worth\ up\ to\ \$100|sardana\ pass\ benefits\ worth\ up\ to\ \$100|sardana\ pass\ benefit\ worth\ up\ to\ \$250|sardana\ pass\ benefits\ worth\ up\ to\ \$250|sardana\ pass\ benefit\ worth\ up\ to\ \$1000|sardana\ pass\ benefits\ worth\ up\ to\ \$1000|sardana\ pass\ benefit\ worth\ up\ to\ 500\ dollars|sardana\ pass\ benefits\ worth\ up\ to\ 500\ dollars|sardana\ pass\ benefit\ on\ offer\ now|sardana\ pass\ benefits\ on\ offer\ now|sardana\ pass\ benefit\ after\ three\ months|sardana\ pass\ benefits\ after\ three\ months|sardana\ pass\ benefit\ after\ 6\ months|sardana\ pass\ benefits\ after\ 6\ months|sardana\ pass\ benefit\ after\ one\ year|sardana\ pass\ benefits\ after\ one\ year|sardana\ pass\ benefit\ after\ 1\ year|sardana\ pass\ benefits\ after\ 1\ year|sardana\ pass\ benefit\ after\ 12\ months|sardana\ pass\ benefits\ after\ 12\ months|sardana\ pass\ benefit\ from\ day\ 1|sardana\ pass\ benefits\ from\ day\ 1|sardana\ pass\ benefit\ starting\ day\ one|sardana\ pass\ benefits\ starting\ day\ one|sardana\ pass\ benefit\ after\ 90\ days\ of\ employment|sardana\ pass\ benefits\ after\ 90\ days\ of\ employment|sardana\ pass\ benefit\ provided\ to\ all\ team\ members|sardana\ pass\ benefits\ provided\ to\ all\ team\ members|sardana\ pass\ benefits\ for\ all\ team\ members|a\ sardana\ pass\ benefit\ worth\ \$500|the\ sardana\ pass\ benefit\ worth\ \$500|a\ sardana\ pass\ benefits\ on\ offer|the\ sardana\ pass\ benefits\ on\ offer|a\ sardana\ pass\ benefit\ on\ offer\ now|the\ sardana\ pass\ benefit\ on\ offer\ now|plus\ a\ sardana\ pass\ benefit\ program|also\ a\ sardana\ pass\ benefit\ program|sardana\ pass\ benefit\ program\ on\ offer|sardana\ pass\ benefits\ program\ on\ offer|sardana\ pass\ benefit\ perk\ on\ offer|sardana\ pass\ benefits\ perk\ on\ offer|sardana\ pass\ benefit\ etc|sardana\ pass\ benefits\ etc|sardana\ pass\ benefit\ etc\.|sardana\ pass\ benefits\ etc\.|sardana\ pass\ benefit\ provided!|sardana\ pass\ benefits\ provided!|sardana\ pass\ benefit\ as\ standard|sardana\ pass\ benefits\ as\ standard|sardana\ pass\ benefit\ included\ now|sardana\ pass\ benefits\ included\ now|sardana\ pass\ benefit\ included\ daily|sardana\ pass\ benefits\ included\ daily|sardana\ pass\ benefit\ included\ weekly|sardana\ pass\ benefits\ included\ weekly|sardana\ pass\ benefit\ included\ monthly|sardana\ pass\ benefits\ included\ monthly|sardana\ pass\ benefit\ included\ today|sardana\ pass\ benefits\ included\ today|sardana\ pass\ benefit\ provided\ now|sardana\ pass\ benefits\ provided\ now|sardana\ pass\ benefit\ provided\ daily|sardana\ pass\ benefits\ provided\ daily|sardana\ pass\ benefit\ provided\ today|sardana\ pass\ benefits\ provided\ today|a\ sardana\ pass\ benefit!|a\ sardana\ pass\ benefits!|the\ sardana\ pass\ benefit!|a\ sardana\ pass\ benefit\ included\ now|the\ sardana\ pass\ benefit\ included\ now|a\ sardana\ pass\ benefit\ etc|the\ sardana\ pass\ benefit\ etc|sardana\-pass\-benefit\ etc|sardana\-pass\-benefits\ etc|sardana\-pass\-benefit\ included\ now|sardana\-pass\-benefits\ included\ now|sardana\ pass\ benefit\ upon\ hire|sardana\ pass\ benefits\ upon\ hire|sardana\ pass\ benefit\ on\ hire|sardana\ pass\ benefits\ on\ hire|sardana\ pass\ benefit\ at\ hire|sardana\ pass\ benefits\ at\ hire|sardana\ pass\ benefit\ upon\ hiring|sardana\ pass\ benefits\ upon\ hiring|sardana\ pass\ benefit\ when\ hired|sardana\ pass\ benefits\ when\ hired|sardana\ pass\ benefit\ after\ hiring|sardana\ pass\ benefits\ after\ hiring|sardana\ pass\ benefit\ upon\ starting|sardana\ pass\ benefits\ upon\ starting|sardana\ pass\ benefit\ on\ starting|sardana\ pass\ benefits\ on\ starting|sardana\ pass\ benefit\ upon\ joining\ us|sardana\ pass\ benefits\ upon\ joining\ us|sardana\ pass\ benefit\ upon\ employment|sardana\ pass\ benefits\ upon\ employment|sardana\ pass\ benefit\ on\ employment|sardana\ pass\ benefits\ on\ employment|sardana\ pass\ benefit\ from\ hire|sardana\ pass\ benefits\ from\ hire|sardana\ pass\ benefit\ upon\ onboarding|sardana\ pass\ benefits\ upon\ onboarding|sardana\ pass\ benefit\ after\ onboarding|sardana\ pass\ benefits\ after\ onboarding|sardana\ pass\ benefit\ upon\ acceptance|sardana\ pass\ benefits\ upon\ acceptance|sardana\ pass\ benefit\ on\ acceptance|sardana\ pass\ benefits\ on\ acceptance|a\ sardana\ pass\ benefit\ upon\ hire|the\ sardana\ pass\ benefit\ upon\ hire|sardana\-pass\-benefit\ upon\ hire|sardana\-pass\-benefits\ upon\ hire|sardana\ pass\ benefit\ effective\ immediately|sardana\ pass\ benefits\ effective\ immediately|sardana\ pass\ benefit\ effective\ on\ hire|sardana\ pass\ benefits\ effective\ on\ hire|sardana\ pass\ benefit\ effective\ upon\ hire|sardana\ pass\ benefits\ effective\ upon\ hire|sardana\ pass\ benefit\ starting\ immediately|sardana\ pass\ benefits\ starting\ immediately|sardana\ pass\ benefit\ available\ immediately|sardana\ pass\ benefits\ available\ immediately|sardana\ pass\ benefit\ from\ the\ start|sardana\ pass\ benefits\ from\ the\ start|sardana\ pass\ benefit\ right\ away|sardana\ pass\ benefits\ right\ away|sardana\ pass\ benefit\ on\ day\ one|sardana\ pass\ benefits\ on\ day\ one|sardana\ pass\ benefit\ from\ your\ first\ day|sardana\ pass\ benefits\ from\ your\ first\ day|sardana\ pass\ benefit\ on\ your\ first\ day|sardana\ pass\ benefits\ on\ your\ first\ day|sardana\ pass\ benefit\ from\ your\ start\ date|sardana\ pass\ benefits\ from\ your\ start\ date|sardana\ pass\ benefit\ on\ your\ start\ date|sardana\ pass\ benefits\ on\ your\ start\ date|sardana\ pass\ benefit\ upon\ your\ start\ date|sardana\ pass\ benefits\ upon\ your\ start\ date|sardana\ pass\ benefit\ effective\ day\ one|sardana\ pass\ benefits\ effective\ day\ one|sardana\ pass\ benefit\ starting\ day\ 1|sardana\ pass\ benefits\ starting\ day\ 1|sardana\ pass\ benefit\ from\ the\ first\ day|sardana\ pass\ benefits\ from\ the\ first\ day|a\ sardana\ pass\ benefit\ effective\ immediately|the\ sardana\ pass\ benefit\ effective\ immediately|sardana\-pass\-benefit\ effective\ immediately|sardana\-pass\-benefits\ effective\ immediately|sardana\ pass\ benefit\ on\ request|sardana\ pass\ benefits\ on\ request|sardana\ pass\ benefit\ upon\ request|sardana\ pass\ benefits\ upon\ request|sardana\ pass\ benefit\ by\ request|sardana\ pass\ benefits\ by\ request|sardana\ pass\ benefit\ available\ on\ request|sardana\ pass\ benefits\ available\ on\ request|sardana\ pass\ benefit\ available\ upon\ request|sardana\ pass\ benefits\ available\ upon\ request|sardana\ pass\ benefit\ on\ demand|sardana\ pass\ benefits\ on\ demand|sardana\ pass\ benefit\ upon\ demand|sardana\ pass\ benefits\ upon\ demand|sardana\ pass\ benefit\ by\ demand|sardana\ pass\ benefits\ by\ demand|sardana\ pass\ benefit\ available\ on\ demand|sardana\ pass\ benefits\ available\ on\ demand|sardana\ pass\ benefit\ when\ requested|sardana\ pass\ benefits\ when\ requested|sardana\ pass\ benefit\ if\ requested|sardana\ pass\ benefits\ if\ requested|sardana\ pass\ benefit\ as\ requested|sardana\ pass\ benefits\ as\ requested|sardana\ pass\ benefit\ on\ application|sardana\ pass\ benefits\ on\ application|sardana\ pass\ benefit\ upon\ application|sardana\ pass\ benefits\ upon\ application|sardana\ pass\ benefit\ by\ application|sardana\ pass\ benefits\ by\ application|sardana\ pass\ benefit\ when\ you\ apply|sardana\ pass\ benefits\ when\ you\ apply|a\ sardana\ pass\ benefit\ on\ request|the\ sardana\ pass\ benefit\ on\ request|sardana\-pass\-benefit\ on\ request|sardana\-pass\-benefits\ on\ request|sardana\ pass\ benefit\ tax\-free|sardana\ pass\ benefits\ tax\-free|sardana\ pass\ benefit\ tax\ free|sardana\ pass\ benefits\ tax\ free|sardana\ pass\ benefit\ pre\-tax|sardana\ pass\ benefits\ pre\-tax|sardana\ pass\ benefit\ post\-tax|sardana\ pass\ benefits\ post\-tax|sardana\ pass\ benefit\ after\ tax|sardana\ pass\ benefits\ after\ tax|sardana\ pass\ benefit\ before\ tax|sardana\ pass\ benefits\ before\ tax|sardana\ pass\ benefit\ tax\ exempt|sardana\ pass\ benefits\ tax\ exempt|sardana\ pass\ benefit\ tax\-exempt|sardana\ pass\ benefits\ tax\-exempt|sardana\ pass\ benefit\ grossed\ up|sardana\ pass\ benefits\ grossed\ up|sardana\ pass\ benefit\ net\ of\ tax|sardana\ pass\ benefits\ net\ of\ tax|sardana\ pass\ benefit\ tax\ advantaged|sardana\ pass\ benefits\ tax\ advantaged|sardana\ pass\ benefit\ tax\-advantaged|sardana\ pass\ benefits\ tax\-advantaged|sardana\ pass\ benefit\ with\ tax\ relief|sardana\ pass\ benefits\ with\ tax\ relief|sardana\ pass\ benefit\ including\ tax\ relief|sardana\ pass\ benefits\ including\ tax\ relief|sardana\ pass\ benefit\ tax\ deductible|sardana\ pass\ benefits\ tax\ deductible|sardana\ pass\ benefit\ tax\-deductible|sardana\ pass\ benefits\ tax\-deductible|a\ sardana\ pass\ benefit\ tax\-free|the\ sardana\ pass\ benefit\ tax\-free|sardana\-pass\-benefit\ tax\-free|sardana\-pass\-benefits\ tax\-free|sardana\ pass\ benefit\ paid\ in\ cash|sardana\ pass\ benefits\ paid\ in\ cash|sardana\ pass\ benefit\ paid\ by\ card|sardana\ pass\ benefits\ paid\ by\ card|sardana\ pass\ benefit\ paid\ via\ payroll|sardana\ pass\ benefits\ paid\ via\ payroll|sardana\ pass\ benefit\ in\ cash|sardana\ pass\ benefits\ in\ cash|sardana\ pass\ benefit\ by\ cheque|sardana\ pass\ benefits\ by\ cheque|sardana\ pass\ benefit\ by\ check|sardana\ pass\ benefits\ by\ check|sardana\ pass\ benefit\ via\ bank\ transfer|sardana\ pass\ benefits\ via\ bank\ transfer|sardana\ pass\ benefit\ by\ bank\ transfer|sardana\ pass\ benefits\ by\ bank\ transfer|sardana\ pass\ benefit\ direct\ deposit|sardana\ pass\ benefits\ direct\ deposit|sardana\ pass\ benefit\ in\ advance|sardana\ pass\ benefits\ in\ advance|sardana\ pass\ benefit\ in\ arrears|sardana\ pass\ benefits\ in\ arrears|sardana\ pass\ benefit\ upfront|sardana\ pass\ benefits\ upfront|sardana\ pass\ benefit\ on\ payday|sardana\ pass\ benefits\ on\ payday|sardana\ pass\ benefit\ paid\ monthly|sardana\ pass\ benefits\ paid\ monthly|sardana\ pass\ benefit\ paid\ weekly|sardana\ pass\ benefits\ paid\ weekly|sardana\ pass\ benefit\ paid\ annually|sardana\ pass\ benefits\ paid\ annually|a\ sardana\ pass\ benefit\ paid\ in\ cash|the\ sardana\ pass\ benefit\ paid\ in\ cash|sardana\-pass\-benefit\ paid\ in\ cash|sardana\-pass\-benefits\ paid\ in\ cash|sardana\ pass\ benefit\ subject\ to\ approval|sardana\ pass\ benefits\ subject\ to\ approval|sardana\ pass\ benefit\ upon\ approval|sardana\ pass\ benefits\ upon\ approval|sardana\ pass\ benefit\ after\ approval|sardana\ pass\ benefits\ after\ approval|sardana\ pass\ benefit\ with\ manager\ approval|sardana\ pass\ benefits\ with\ manager\ approval|sardana\ pass\ benefit\ subject\ to\ eligibility|sardana\ pass\ benefits\ subject\ to\ eligibility|sardana\ pass\ benefit\ if\ eligible|sardana\ pass\ benefits\ if\ eligible|sardana\ pass\ benefit\ when\ eligible|sardana\ pass\ benefits\ when\ eligible|sardana\ pass\ benefit\ for\ eligible\ employees|sardana\ pass\ benefits\ for\ eligible\ employees|sardana\ pass\ benefit\ for\ eligible\ staff|sardana\ pass\ benefits\ for\ eligible\ staff|sardana\ pass\ benefit\ while\ supplies\ last|sardana\ pass\ benefits\ while\ supplies\ last|sardana\ pass\ benefit\ limited\ availability|sardana\ pass\ benefits\ limited\ availability|sardana\ pass\ benefit\ first\ come\ first\ served|sardana\ pass\ benefits\ first\ come\ first\ served|sardana\ pass\ benefit\ subject\ to\ change|sardana\ pass\ benefits\ subject\ to\ change|sardana\ pass\ benefit\ may\ change|sardana\ pass\ benefits\ may\ change|sardana\ pass\ benefit\ at\ company\ discretion|sardana\ pass\ benefits\ at\ company\ discretion|sardana\ pass\ benefit\ with\ approval|sardana\ pass\ benefits\ with\ approval|a\ sardana\ pass\ benefit\ subject\ to\ approval|the\ sardana\ pass\ benefit\ subject\ to\ approval|sardana\-pass\-benefit\ subject\ to\ approval|sardana\-pass\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
