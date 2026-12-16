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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:korfball\ voucher\ benefit|korfball\ voucher\ benefit\ program|korfball\ voucher\ provided\ benefit|korfball\ voucher\ allowance\ benefit|korfball\ voucher\ stipend\ benefit|korfball\ voucher\ coverage\ benefit|korfball\ voucher\ perk\ benefit\ program|korfball\ voucher\ access\ benefit\ program|korfball\ voucher\ benefit\ provided|employee\ korfball\ voucher\ benefit|korfball\ voucher\ benefits|korfball\ voucher\ benefit\ included|korfball\ voucher\ benefit\ package|includes\ korfball\ voucher\ benefit|free\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\-program|korfball\-voucher\ benefit\-program|korfball\ voucher\ benefit\ plan|korfball\ voucher\ benefit\ offered|korfball\ voucher\ benefits\ program|korfball\ voucher\-benefit|korfball\-voucher\ benefit|korfball\-voucher\-benefit|korfball\ voucher\-benefit\ program|korfball\ voucher\ benefits\ package|employee\ korfball\ voucher\ benefits|korfball\ voucher\ benefits\ included|korfball\-voucher\ benefits|korfball\ voucher\ benefits\ plan|korfball\ voucher\ benefits\ offered|includes\ korfball\ voucher\ benefits|free\ korfball\ voucher\ benefits|a\ korfball\ voucher\ benefit|the\ korfball\ voucher\ benefit|\(korfball\ voucher\ benefit\)|korfball\ voucher\ benefit\?|korfball\ voucher\ benefit:|korfball–voucher\ benefit|a\ korfball\ voucher\ benefits|the\ korfball\ voucher\ benefits|free\ korfball\ voucher\ benefits\ program|free\ korfball\ voucher\ benefit\ program|korfball\ voucher\ benefit\ available|korfball\ voucher\ benefits\ available|our\ korfball\ voucher\ benefit|with\ korfball\ voucher\ benefit|korfball\ voucher–benefit|korfball\ voucher\ benefit\ for\ employees|korfball\ voucher\ benefits\ for\ employees|korfball\ voucher\ benefit\ for\ staff|korfball\ voucher\ benefits\ for\ staff|korfball\ voucher\ benefit\ for\ all\ staff|korfball\ voucher\ benefits\ for\ all\ staff|korfball—voucher\ benefit|korfball\ voucher—benefit|korfball—voucher\ benefits|korfball\ voucher—benefits|korfball–voucher\ benefits|korfball\ voucher–benefits|korfball\ voucher\-benefits|korfball\-voucher\-benefits|korfball\ voucher\-benefits\ program|korfball\-voucher\ benefits\ program|korfball\ voucher\ benefit\ for\ all\ employees|korfball\ voucher\ benefits\ for\ all\ employees|korfball\-voucher\ benefit\ program|korfball\-voucher\ benefit\ plan|korfball\-voucher\ benefits\ plan|korfball\ voucher\ benefit\ programs|korfball\ voucher\ benefits\ programs|korfball\ voucher\ benefits\-program|korfball–voucher\ benefit\ program|korfball—voucher\ benefit\ program|a\ korfball\ voucher\ benefit\ program|the\ korfball\ voucher\ benefit\ program|a\ korfball\ voucher\ benefits\ program|korfball–voucher–benefit|korfball–voucher–benefits|korfball—voucher—benefit|korfball\ voucher\ benefit\ for\ team|korfball\ voucher\ benefits\ for\ team|korfball\ voucher\ benefit\ for\ the\ team|korfball\ voucher\ benefits\ for\ the\ team|including\ korfball\ voucher\ benefit|including\ korfball\ voucher\ benefits|includes\ a\ korfball\ voucher\ benefit|includes\ the\ korfball\ voucher\ benefit|including\ a\ korfball\ voucher\ benefit|including\ the\ korfball\ voucher\ benefit|your\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\ packages|korfball\ voucher\ benefit\ plans|korfball\ voucher\ benefits\ packages|korfball\ voucher\ benefits\ plans|korfball\ voucher\ benefit\ for\ everyone|korfball\ voucher\ benefits\ for\ everyone|korfball\ voucher\ benefit\ for\ members|korfball\ voucher\ benefit\ for\ workers|korfball—voucher—benefits|korfball\ voucher\ benefit\ for\ colleagues|korfball\ voucher\ benefits\ for\ colleagues|korfball\ voucher\ benefit\ for\ teammates|korfball\ voucher\ benefits\ for\ teammates|korfball\ voucher\ benefits\ for\ workers|korfball\ voucher\ benefit\ for\ all\ workers|korfball\ voucher\ benefit\ for\ personnel|korfball\ voucher\ benefits\ for\ personnel|korfball\ voucher\ benefit\ for\ all\ members|korfball\ voucher\ benefit\ program\ for\ employees|korfball\ voucher\ benefits\ program\ for\ employees|korfball\ voucher\ benefit\ plan\ for\ staff|korfball\ voucher\ benefits\ plan\ for\ staff|korfball\ voucher\ benefit\ program\ for\ staff|korfball\ voucher\ benefit\ plan\ for\ employees|korfball\ voucher\ benefits\ program\ for\ staff|korfball\ voucher\ benefits\ plan\ for\ employees|korfball\ voucher\ benefit\ for\ our\ staff|korfball\ voucher\ benefits\ for\ our\ staff|korfball\ voucher\ benefit\ for\ our\ team|korfball\ voucher\ benefits\ for\ our\ team|korfball\ voucher\ benefit\ for\ our\ employees|employee\ korfball\ voucher\ benefit\ program|employee\ korfball\ voucher\ benefits\ program|employee\ korfball\ voucher\ benefit\ plan|employees\ korfball\ voucher\ benefit\ program|staff\ korfball\ voucher\ benefit\ program|monthly\ korfball\ voucher\ benefit|monthly\ korfball\ voucher\ benefits|monthly\ korfball\ voucher\ benefit\ program|monthly\ korfball\ voucher\ benefits\ program|monthly\ korfball\ voucher\ benefit\ plan|monthly\ korfball\ voucher\ benefits\ plan|free\ korfball\ voucher\ benefit\ plan|free\ korfball\ voucher\ benefits\ plan|korfball\ voucher\ benefit\ plan\ provided|korfball\ voucher\ benefits\ plan\ provided|korfball\ voucher\ benefit\ program\ provided|korfball\ voucher\ benefit\ package\ provided|our\ korfball\ voucher\ benefits|korfball\-voucher\ benefit\ for\ staff|korfball\-voucher\ benefits\ for\ staff|korfball\-voucher\ benefit\ for\ employees|korfball\-voucher\ benefit\ for\ team|korfball\-voucher\ benefit\ for\ all\ employees|korfball\-voucher\ benefit\ for\ all\ staff|korfball\ voucher\ benefit\ for\ contractors|korfball\ voucher\ benefits\ for\ contractors|korfball\ voucher\ benefit\ scheme|korfball\ voucher\ benefits\ scheme|a\ korfball\-voucher\-benefit|a\ korfball\-voucher\ benefit|a\ korfball\ voucher\-benefit|the\ korfball\-voucher\-benefit|the\ korfball\-voucher\ benefits|the\ korfball\ voucher\-benefits|the\ korfball\-voucher\-benefits|korfball\-voucher\ benefits\ programs|korfball\-voucher\-benefits\ programs|korfball\ voucher\-benefits\ programs|annual\ korfball\ voucher\ benefit|annual\ korfball\ voucher\ benefits|annual\ korfball\ voucher\ benefit\ program|annual\ korfball\ voucher\ benefit\ plan|korfball\ voucher\ benefit\ for\ interns|korfball\ voucher\ benefits\ for\ interns|korfball\ voucher\ benefit\ program\ for\ interns|generous\ korfball\ voucher\ benefit|generous\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ for\ you|korfball\ voucher\ benefits\ for\ you|with\ a\ korfball\ voucher\ benefit|with\ a\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ program\ for\ team|korfball\ voucher\ benefits\ program\ for\ team|korfball\ voucher\ benefit\ plan\ for\ team|korfball\ voucher\ benefits\ plan\ for\ team|korfball\ voucher\ benefit\ program\ for\ the\ team|korfball\ voucher\ benefit\ plan\ for\ the\ team|korfball\ voucher\ benefit\ program\ for\ our\ team|korfball\ voucher\ benefit\ plan\ for\ our\ team|korfball\ voucher\ benefit\ package\ for\ team|korfball\ voucher\ benefits\ package\ for\ team|korfball\ voucher\ benefit\ programs\ for\ team|korfball\ voucher\ benefit\ plans\ for\ team|korfball\ voucher\ benefit\ for\ new\ hires|korfball\ voucher\ benefits\ for\ new\ hires|korfball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ korfball\ voucher\ benefit|quarterly\ korfball\ voucher\ benefits|quarterly\ korfball\ voucher\ benefit\ program|quarterly\ korfball\ voucher\ benefit\ plan|korfball\ vouchers\ benefit|korfball\ vouchers\ benefits|korfball\ voucher\ benefit\ monthly|korfball\ voucher\ benefits\ monthly|wellness\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\.\.\.|korfball\ voucher\ benefit\ program\ for\ all\ employees|korfball\ voucher\ benefit\ plan\ for\ all\ staff|korfball\ voucher\ benefit\ package\ for\ employees|korfball\ voucher\ benefit\ program\ for\ contractors|korfball\ voucher\ benefit\ scheme\ for\ employees|korfball\ voucher\ benefit\ for\ all\ team\ members|korfball\ voucher\ benefit\ available\ for\ employees|korfball\ voucher\ benefit\ included\ for\ staff|korfball\ voucher\ benefit\ stipend|korfball\ voucher\ benefit\ of\ \$100|korfball\ voucher\ benefits\ program\ for\ all\ employees|korfball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ korfball\ voucher\ benefit|free\ monthly\ korfball\ voucher\ benefits|monthly\ free\ korfball\ voucher\ benefit|free\ weekly\ korfball\ voucher\ benefit|free\ annual\ korfball\ voucher\ benefit|free\ quarterly\ korfball\ voucher\ benefit|weekly\ korfball\ voucher\ benefit|weekly\ korfball\ voucher\ benefits|daily\ korfball\ voucher\ benefit|daily\ korfball\ voucher\ benefits|generous\ korfball\ voucher\ benefit\ program|generous\ korfball\ voucher\ benefits\ program|generous\ korfball\ voucher\ benefit\ plan|generous\ korfball\ voucher\ benefit\ package|monthly\ korfball\ voucher\ benefit\ package|monthly\ korfball\ voucher\ benefits\ package|annual\ korfball\ voucher\ benefit\ package|quarterly\ korfball\ voucher\ benefit\ package|weekly\ korfball\ voucher\ benefit\ package|monthly\ korfball\ voucher\ stipend\ benefit|korfball\ voucher\ benefit\ entitlement|korfball\ voucher\ benefits\ entitlement|korfball\ voucher\ benefit\ offer|korfball\ voucher\ benefits\ offer|korfball\ voucher\ benefit\ perk|korfball\ voucher\ benefits\ perk|korfball\ voucher\ benefit\ available\ for\ staff|korfball\ voucher\ benefit\ \(included\)|korfball\ voucher\ benefits\ \(included\)|free\ korfball\ voucher\ benefit\ for\ staff|free\ korfball\ voucher\ benefits\ for\ staff|free\ korfball\ voucher\ benefit\ for\ employees|free\ korfball\ voucher\ benefits\ for\ employees|free\ korfball\ voucher\ benefit\ for\ team|free\ korfball\ voucher\ benefit\ for\ all\ staff|free\ korfball\ voucher\ benefit\ for\ our\ staff|free\ korfball\ voucher\ benefit\ for\ our\ team|our\ korfball\ voucher\ benefit\ program|our\ korfball\ voucher\ benefits\ program|our\ korfball\ voucher\ benefit\ plan|our\ korfball\ voucher\ benefits\ plan|our\ korfball\ voucher\ benefit\ package|our\ korfball\ voucher\ benefits\ package|your\ korfball\ voucher\ benefit\ program|your\ korfball\ voucher\ benefit\ plan|korfball\ voucher\ benefit\ for\ remote\ staff|korfball\ voucher\ benefits\ for\ remote\ staff|korfball\ voucher\ benefit\ for\ remote\ employees|korfball\ voucher\ benefits\ for\ remote\ employees|korfball\ voucher\ benefit\ for\ remote\ team|korfball\ voucher\ benefit\ for\ remote\ workers|korfball\ voucher\ benefit\ for\ remote\ team\ members|remote\ korfball\ voucher\ benefit|remote\ korfball\ voucher\ benefits|remote\ korfball\ voucher\ benefit\ program|korfball\ voucher\ benefit\ for\ hybrid\ staff|korfball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\ for\ on\-site\ staff|staff\ korfball\ voucher\ benefit|staff\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ schemes|korfball\ voucher\ benefits\ schemes|korfball\ voucher\ benefit\ of\ \$50|korfball\ voucher\ benefits\ of\ \$50|korfball\ voucher\ benefit\ of\ \$25|korfball\ voucher\ benefit\ of\ \$200|monthly\ free\ korfball\ voucher\ benefits|free\ monthly\ korfball\ voucher\ benefit\ program|with\ korfball\ voucher\ benefits|with\ the\ korfball\ voucher\ benefit|with\ the\ korfball\ voucher\ benefits|our\ korfball\ voucher\ benefit\ for\ staff|our\ korfball\ voucher\ benefits\ for\ staff|our\ korfball\ voucher\ benefit\ for\ employees|our\ korfball\ voucher\ benefit\ for\ team|your\ korfball\ voucher\ benefit\ for\ staff|korfball\ voucher\ benefits\ provided|korfball\ voucher\ benefit\ provided\ for\ staff|weekly\ korfball\ voucher\ benefit\ program|weekly\ korfball\ voucher\ benefits\ program|weekly\ korfball\ voucher\ benefit\ plan|daily\ korfball\ voucher\ benefit\ program|korfball\ voucher\ benefit\ for\ part\-timers|korfball\ voucher\ benefits\ for\ part\-timers|korfball\ voucher\ benefit\ for\ part\-time\ staff|korfball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ korfball\ voucher\ benefit|complimentary\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ for\ vendors|korfball\ voucher\ benefits\ for\ vendors|korfball\ voucher\ benefit\ onsite|korfball\ voucher\ benefits\ onsite|korfball\ voucher\ benefit\ on\-site|korfball\ voucher\ benefit\ for\ seasonal\ staff|korfball\ voucher\ benefits\ for\ seasonal\ staff|korfball\ voucher\ benefit\ for\ temporary\ staff|korfball\ voucher\ benefits\ for\ temporary\ staff|korfball\ voucher\ benefit\ for\ contract\ staff|korfball\ voucher\ benefits\ for\ contract\ staff|korfball\ voucher\ benefits\ for\ on\-site\ staff|korfball\ voucher\ benefits\ for\ on\-site\ employees|korfball\ voucher\ benefits\ for\ hybrid\ staff|korfball\ voucher\ benefits\ for\ hybrid\ employees|korfball\ voucher\ benefit\ for\ hybrid\ team|korfball\ voucher\ benefits\ for\ hybrid\ team|korfball\ voucher\ benefits\ for\ remote\ workers|korfball\ voucher\ benefit\ for\ on\-site\ team|korfball\ voucher\ benefits\ for\ on\-site\ team|korfball\ voucher\ benefit\ for\ on\-site\ workers|korfball\ voucher\ benefits\ for\ on\-site\ workers|korfball\ voucher\ benefit\ included\ for\ everyone|korfball\ voucher\ benefits\ included\ for\ everyone|korfball\ voucher\ benefit\ \(free\)|korfball\ voucher\ benefits\ \(free\)|korfball\ voucher\ benefit\ for\ seasonal\ employees|korfball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ korfball\ voucher\ benefit|temporary\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\ for\ seasonal\ workers|korfball\ voucher\ benefits\ for\ seasonal\ workers|korfball\ voucher\ benefit\ for\ contract\ workers|korfball\ voucher\ benefits\ for\ contract\ workers|korfball\ voucher\ benefit\ for\ hybrid\ workers|korfball\ voucher\ benefits\ for\ hybrid\ workers|korfball\ voucher\ benefits\ for\ all\ workers|korfball\ voucher\ benefit\ options|korfball\ voucher\ benefits\ options|korfball\ voucher\ benefit\ option|korfball\ voucher\ benefit\ for\ volunteers|korfball\ voucher\ benefits\ for\ volunteers|korfball\ voucher\ benefits\?|korfball\ voucher\ benefits:|korfball\ voucher\ benefits\.|korfball\ voucher\ benefits!|korfball\ voucher\ benefits\)|korfball\ voucher\ benefit\ included\ for\ all|employees\ korfball\ voucher\ benefit|employees\ korfball\ voucher\ benefits|a\ korfball\ voucher\ benefit\ for\ employees|a\ korfball\ voucher\ benefit\ for\ staff|the\ korfball\ voucher\ benefit\ for\ employees|the\ korfball\ voucher\ benefit\ for\ staff|korfball\ voucher\ benefit\ for\ the\ whole\ team|korfball\ voucher\ benefits\ for\ the\ whole\ team|korfball\ voucher\ benefit\ for\ everybody|korfball\ voucher\ benefits\ for\ everybody|paid\ korfball\ voucher\ benefit|paid\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ reimbursement|korfball\ voucher\ benefits\ reimbursement|korfball\ voucher\ benefit\ for\ new\ staff|korfball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ korfball\ voucher\ benefit|includes\ generous\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\ for\ new\ employees|korfball\ voucher\ benefits\ for\ new\ employees|korfball\ voucher\ benefit\ for\ all|korfball\ voucher\ benefits\ for\ all|korfball\ voucher\ benefit\ for\ the\ staff|korfball\ voucher\ benefits\ for\ the\ staff|korfball\ voucher\ benefit\ for\ the\ employees|korfball\ voucher\ benefits\ for\ the\ employees|korfball\ voucher\ benefit\ for\ people|korfball\ voucher\ benefits\ for\ people|korfball\ voucher\ benefit\ for\ the\ office|korfball\ voucher\ benefits\ for\ the\ office|offers\ korfball\ voucher\ benefit|offers\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ at\ no\ cost|korfball\ voucher\ benefits\ at\ no\ cost|korfball\ voucher\ benefit\ annually|korfball\ voucher\ benefits\ annually|korfball\ voucher\ benefit\ yearly|korfball\ voucher\ benefits\ yearly|korfball\ voucher\ benefit\ for\ staff\ members|korfball\ voucher\ benefits\ for\ staff\ members|korfball\ voucher\ benefit\ of\ \$75|korfball\ voucher\ benefit\ of\ \$150|korfball\ voucher\ benefit\ of\ \$1000|yearly\ korfball\ voucher\ benefit|yearly\ korfball\ voucher\ benefits|we\ offer\ a\ korfball\ voucher\ benefit|we\ offer\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\ applies|korfball\ voucher\ benefits\ apply|korfball\ voucher\ benefit\ eligibility|korfball\ voucher\ benefits\ eligibility|korfball\ voucher\ benefit\ for\ freelancers|korfball\ voucher\ benefits\ for\ freelancers|korfball\ voucher\ benefit\ for\ gig\ workers|korfball\ voucher\ benefit\ for\ shift\ workers|korfball\ voucher\ benefit\ for\ night\ staff|korfball\ voucher\ benefit\ for\ weekend\ staff|korfball\ voucher\ benefit\ for\ hourly\ staff|korfball\ voucher\ benefit\ for\ managers|korfball\ voucher\ benefit\ for\ directors|korfball\ voucher\ benefit\ for\ drivers|korfball\ voucher\ benefit\ for\ nurses|korfball\ voucher\ benefit\ for\ trainees|korfball\ voucher\ benefit\ for\ part\-time\ workers|korfball\ voucher\ benefits\ for\ part\-time\ workers|korfball\ voucher\ benefit\ for\ full\-time\ workers|korfball\ voucher\ benefits\ for\ full\-time\ workers|korfball\ voucher\ benefit\ for\ our\ contractors|korfball\ voucher\ benefits\ for\ our\ contractors|korfball\ voucher\ benefit\ of\ \$250|korfball\ voucher\ benefit\ of\ \$300|korfball\ voucher\ benefit\ worth\ \$100|korfball\ voucher\ benefit\ worth\ \$500|korfball\ voucher\ benefit\ up\ to\ \$100|korfball\ voucher\ benefits\ up\ to\ \$100|korfball\ voucher\ benefit\ \(monthly\)|korfball\ voucher\ benefits\ \(monthly\)|korfball\ voucher\ benefit\ \(remote\)|korfball\ voucher\ benefit\ \(for\ employees\)|korfball\ voucher\ benefit\ subsidy|korfball\ voucher\ benefit\ discount|korfball\ voucher\ benefit\ voucher|subsidized\ korfball\ voucher\ benefit|subsidized\ korfball\ voucher\ benefits|company\ korfball\ voucher\ benefit|company\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ –\ program|korfball\ voucher\ benefit\ –\ included|korfball\ voucher\ benefit!!|korfball\ voucher\ benefits!!|korfball\ voucher\ benefit!\?|korfball\ voucher\ benefit\ for\ students|korfball\ voucher\ benefits\ for\ students|korfball\ voucher\ benefit\ for\ learners|korfball\ voucher\ benefits\ for\ learners|korfball\ voucher\ benefit\ for\ pupils|korfball\ voucher\ benefit\ for\ teachers|korfball\ voucher\ benefit\ for\ parents|korfball\ voucher\ benefit\ for\ graduates|korfball\ voucher\ benefit\ for\ alumni|korfball\ voucher\ benefit\ for\ a\ student|student\ korfball\ voucher\ benefit|student\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ credit|korfball\ voucher\ benefits\ credit|korfball\ voucher\ benefit\ credits|korfball\ voucher\ benefit\ worth\ \$250|korfball\ voucher\ benefits\ worth\ \$250|korfball\ voucher\ benefit\ worth\ \$50|korfball\ voucher\ benefit\ worth\ \$200|korfball\ voucher\ benefit\ worth\ \$75|korfball\ voucher\ benefit\ worth\ \$150|korfball\ voucher\ benefit\ of\ \$500|korfball\ voucher\ benefits\ of\ \$500|korfball\ voucher\ benefit\ up\ to\ \$250|korfball\ voucher\ benefits\ up\ to\ \$250|korfball\ voucher\ benefit\ allowance|korfball\ voucher\ benefits\ allowance|korfball\ voucher\ benefit\ cashback|korfball\ voucher\ benefit\ rebate|korfball\ voucher\ benefit\ refund|korfball\ voucher\ benefit\-programs|korfball\ voucher\ benefits\-programs|korfball\ voucher\ benefit\-plans|korfball\ voucher\ benefit\-packages|korfball\ voucher\ benefit–program|korfball\ voucher\ benefit–programs|korfball\ voucher\ benefit–plan|korfball\ voucher\ benefit–plans|korfball\ voucher\ benefit–package|korfball\ voucher\ benefit–packages|korfball\ voucher\ benefits–program|korfball\ voucher\ benefits–programs|korfball\ voucher\ benefit—program|korfball\ voucher\ benefit—programs|korfball\ voucher\ benefit—plan|korfball\ voucher\ benefit—package|korfball\ voucher\ benefit\ \(staff\)|korfball\ voucher\ benefits\ \(staff\)|korfball\ voucher\ benefit\ \(employees\)|korfball\ voucher\ benefit\ \(team\)|korfball\ voucher\ benefit\ \(all\ staff\)|korfball\ voucher\ benefit\ \(everyone\)|korfball\ voucher\ benefit\ \(for\ staff\)|no\ korfball\ voucher\ benefit|no\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ policy|korfball\ voucher\ benefits\ policy|korfball\ voucher\ benefit\ policies|korfball\ voucher\ benefits–plan|korfball\ voucher\ benefits–plans|korfball\ voucher\ benefits–package|korfball\ voucher\ benefits–packages|korfball\ voucher\ benefits—program|korfball\ voucher\ benefits—programs|korfball\ voucher\ benefits—plan|korfball\ voucher\ benefits—plans|korfball\ voucher\ benefits—package|korfball\ voucher\ benefits—packages|korfball\ voucher\ benefit—plans|korfball\ voucher\ benefit—packages|korfball\ voucher\ benefit\-perk|korfball\ voucher\ benefit\-perks|korfball\ voucher\ benefits\-perk|korfball\ voucher\ benefit\-scheme|korfball\ voucher\ benefit\-schemes|korfball\ voucher\ benefit\-option|korfball\ voucher\ benefit\-options|korfball\ voucher\ benefit\-policy|korfball\ voucher\ benefit\-policies|korfball\ voucher\ benefit\-entitlement|korfball\ voucher\ benefit\-reimbursement|korfball\ voucher\ benefit\-stipend|korfball\ voucher\ benefit\-allowance|a\ korfball\ voucher\ benefit\ plan|a\ korfball\ voucher\ benefit\ plans|a\ korfball\ voucher\ benefit\ package|a\ korfball\ voucher\ benefit\ packages|a\ korfball\ voucher\ benefits\ plan|a\ korfball\ voucher\ benefits\ package|a\ korfball\ voucher\ benefit\ perk|a\ korfball\ voucher\ benefit\ scheme|a\ korfball\ voucher\ benefit\ policy|the\ korfball\ voucher\ benefit\ plan|the\ korfball\ voucher\ benefit\ package|the\ korfball\ voucher\ benefits\ plan|the\ korfball\ voucher\ benefits\ package|the\ korfball\ voucher\ benefit\ perk|the\ korfball\ voucher\ benefit\ scheme|korfball\ voucher\ benefit\ today|korfball\ voucher\ benefits\ today|korfball\ voucher\ benefit\ now|korfball\ voucher\ benefits\ now|korfball\ voucher\ benefit\ plan\ today|korfball\ voucher\ benefit\ program\ today|korfball\ voucher\ benefit\ of\ \$400|korfball\ voucher\ benefits\ of\ \$400|korfball\ voucher\ benefit\ worth\ \$400|korfball\ voucher\ benefits\ worth\ \$400|korfball\ voucher\ benefit\ up\ to\ \$400|korfball\ voucher\ benefits\ up\ to\ \$400|korfball\ voucher\ benefit\ of\ \$600|korfball\ voucher\ benefits\ of\ \$600|korfball\ voucher\ benefit\ worth\ \$600|korfball\ voucher\ benefits\ worth\ \$600|korfball\ voucher\ benefit\ up\ to\ \$600|korfball\ voucher\ benefits\ up\ to\ \$600|korfball\ voucher\ benefit\ of\ \$800|korfball\ voucher\ benefits\ of\ \$800|korfball\ voucher\ benefit\ worth\ \$800|korfball\ voucher\ benefits\ worth\ \$800|korfball\ voucher\ benefit\ up\ to\ \$800|korfball\ voucher\ benefits\ up\ to\ \$800|korfball\ voucher\ benefit\ for\ dads|korfball\ voucher\ benefits\ for\ dads|korfball\ voucher\ benefit\ for\ fathers|korfball\ voucher\ benefits\ for\ fathers|korfball\ voucher\ benefits\ for\ parents|korfball\ voucher\ benefit\ for\ crew|korfball\ voucher\ benefits\ for\ crew|korfball\ voucher\ benefit\ for\ aides|korfball\ voucher\ benefits\ for\ aides|korfball\ voucher\ benefit\ for\ temps|korfball\ voucher\ benefits\ for\ temps|korfball\ voucher\ benefit\ for\ helpers|korfball\ voucher\ benefits\ for\ helpers|korfball\ voucher\ benefit\ for\ apprentices|korfball\ voucher\ benefits\ for\ apprentices|korfball\ voucher\ benefit\ for\ applicants|korfball\ voucher\ benefits\ for\ applicants|korfball\ voucher\ benefit\ for\ candidates|korfball\ voucher\ benefits\ for\ candidates|korfball\ voucher\ benefit\ for\ executives|korfball\ voucher\ benefits\ for\ executives|korfball\ voucher\ benefit\ bonus|korfball\ voucher\ benefits\ bonus|korfball\ voucher\ benefit\ grant|korfball\ voucher\ benefits\ grant|korfball\ voucher\ benefit\ points|korfball\ voucher\ benefits\ points|korfball\ voucher\ benefit\ reward|korfball\ voucher\ benefits\ reward|korfball\ voucher\ benefit\ coverage|korfball\ voucher\ benefits\ coverage|korfball\ voucher\ benefit\ fund|korfball\ voucher\ benefits\ fund|korfball\ voucher\ benefit\ support|korfball\ voucher\ benefits\ support|additional\ korfball\ voucher\ benefit|additional\ korfball\ voucher\ benefits|extra\ korfball\ voucher\ benefit|extra\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ \$400|korfball\ voucher\ benefits\ \$400|korfball\ voucher\ benefit\ \$600|korfball\ voucher\ benefits\ \$600|korfball\ voucher\ benefit\ \$800|korfball\ voucher\ benefits\ \$800|korfball\ voucher\ benefit\ \$900|korfball\ voucher\ benefits\ \$900|korfball\ voucher\ benefit\ of\ \$900|korfball\ voucher\ benefits\ of\ \$900|korfball\ voucher\ benefit\ worth\ \$900|korfball\ voucher\ benefits\ worth\ \$900|korfball\ voucher\ benefit\ up\ to\ \$900|korfball\ voucher\ benefits\ up\ to\ \$900|korfball\ voucher\ benefit\ for\ moms|korfball\ voucher\ benefits\ for\ moms|korfball\ voucher\ benefit\ for\ mothers|korfball\ voucher\ benefits\ for\ mothers|korfball\ voucher\ benefit\ for\ kids|korfball\ voucher\ benefits\ for\ kids|korfball\ voucher\ benefit\ for\ children|korfball\ voucher\ benefits\ for\ children|korfball\ voucher\ benefit\ for\ seniors|korfball\ voucher\ benefits\ for\ seniors|korfball\ voucher\ benefit\ for\ retirees|korfball\ voucher\ benefits\ for\ retirees|korfball\ voucher\ benefit\ for\ veterans|korfball\ voucher\ benefits\ for\ veterans|korfball\ voucher\ benefit\ for\ spouses|korfball\ voucher\ benefits\ for\ spouses|korfball\ voucher\ benefit\ for\ partners|korfball\ voucher\ benefits\ for\ partners|korfball\ voucher\ benefit\ for\ families|korfball\ voucher\ benefits\ for\ families|korfball\ voucher\ benefit\ for\ dependents|korfball\ voucher\ benefits\ for\ dependents|korfball\ voucher\ benefit\ card|korfball\ voucher\ benefits\ card|korfball\ voucher\ benefit\ pass|korfball\ voucher\ benefits\ pass|korfball\ voucher\ benefit\ access|korfball\ voucher\ benefits\ access|korfball\ voucher\ benefit\ entry|korfball\ voucher\ benefits\ entry|korfball\ voucher\ benefit\ \$1000|korfball\ voucher\ benefits\ \$1000|korfball\ voucher\ benefit\ worth\ \$1000|korfball\ voucher\ benefits\ worth\ \$1000|korfball\ voucher\ benefit\ up\ to\ \$1000|korfball\ voucher\ benefits\ up\ to\ \$1000|korfball\ voucher\ benefit\ \$125|korfball\ voucher\ benefits\ \$125|korfball\ voucher\ benefit\ \$175|korfball\ voucher\ benefits\ \$175|korfball\ voucher\ benefit\ for\ grandparents|korfball\ voucher\ benefits\ for\ grandparents|korfball\ voucher\ benefit\ for\ toddlers|korfball\ voucher\ benefits\ for\ toddlers|korfball\ voucher\ benefit\ for\ infants|korfball\ voucher\ benefits\ for\ infants|korfball\ voucher\ benefit\ for\ babies|korfball\ voucher\ benefits\ for\ babies|korfball\ voucher\ benefit\ for\ teens|korfball\ voucher\ benefits\ for\ teens|korfball\ voucher\ benefit\ for\ teenagers|korfball\ voucher\ benefits\ for\ teenagers|korfball\ voucher\ benefit\ for\ adults|korfball\ voucher\ benefits\ for\ adults|korfball\ voucher\ benefit\ for\ women|korfball\ voucher\ benefits\ for\ women|korfball\ voucher\ benefit\ for\ men|korfball\ voucher\ benefits\ for\ men|korfball\ voucher\ benefit\ for\ girls|korfball\ voucher\ benefits\ for\ girls|korfball\ voucher\ benefit\ for\ boys|korfball\ voucher\ benefits\ for\ boys|korfball\ voucher\ benefit\ ticket|korfball\ voucher\ benefits\ ticket|korfball\ voucher\ benefits\ voucher|korfball\ voucher\ benefit\ membership|korfball\ voucher\ benefits\ membership|korfball\ voucher\ benefit\ subscription|korfball\ voucher\ benefits\ subscription|korfball\ voucher\ benefit\ \$1500|korfball\ voucher\ benefits\ \$1500|korfball\ voucher\ benefit\ worth\ \$1500|korfball\ voucher\ benefits\ worth\ \$1500|korfball\ voucher\ benefit\ up\ to\ \$1500|korfball\ voucher\ benefits\ up\ to\ \$1500|korfball\ voucher\ benefit\ \$225|korfball\ voucher\ benefits\ \$225|korfball\ voucher\ benefit\ \$275|korfball\ voucher\ benefits\ \$275|korfball\ voucher\ benefit\ is\ included|korfball\ voucher\ benefits\ are\ included|korfball\ voucher\ benefit\ is\ provided|korfball\ voucher\ benefits\ are\ provided|korfball\ voucher\ benefit\ \-\ included|korfball\ voucher\ benefits\ \-\ included|korfball\ voucher\ benefit\ \-\ provided|korfball\ voucher\ benefits\ \-\ provided|a\ monthly\ korfball\ voucher\ benefit|a\ monthly\ korfball\ voucher\ benefits|the\ monthly\ korfball\ voucher\ benefit|korfball\ voucher\ benefit\ per\ month|korfball\ voucher\ benefits\ per\ month|korfball\ voucher\ benefit\ per\ year|korfball\ voucher\ benefits\ per\ year|korfball\ voucher\ benefit\ \(worth\ \$100\)|korfball\ voucher\ benefits\ \(worth\ \$100\)|korfball\ voucher\ benefit\ \&\ more|korfball\ voucher\ benefits\ \&\ more|korfball\ voucher\ benefit\ from\ day\ one|korfball\ voucher\ benefits\ from\ day\ one|korfball\ voucher\ benefit\ for\ every\ employee|korfball\ voucher\ benefits\ for\ every\ employee|korfball\ voucher\ benefit\ for\ each\ employee|korfball\ voucher\ benefits\ for\ each\ employee|korfball\ voucher\ benefit\ for\ every\ worker|korfball\ voucher\ benefits\ for\ every\ worker|korfball\ voucher\ benefit\ for\ each\ worker|korfball\ voucher\ benefits\ for\ each\ worker|korfball\ voucher\ benefit\ for\ employee|korfball\ voucher\ benefits\ for\ employee|korfball\ voucher\ benefit\ for\ worker|korfball\ voucher\ benefits\ for\ worker|korfball\ voucher\ benefit\ for\ all\ the\ staff|korfball\ voucher\ benefits\ for\ all\ the\ staff|korfball\ voucher\ benefit\ for\ all\ the\ employees|korfball\ voucher\ benefits\ for\ all\ the\ employees|korfball\ voucher\ benefit\ perks|korfball\ voucher\ benefits\ perks|korfball\ voucher\ benefit\ weekly|korfball\ voucher\ benefits\ weekly|korfball\ voucher\ benefit\ \$700|korfball\ voucher\ benefits\ \$700|korfball\ voucher\ benefit\ \$500|korfball\ voucher\ benefits\ \$500|korfball\ voucher\ benefit\ worth\ \$950|korfball\ voucher\ benefits\ worth\ \$950|korfball\ voucher\ benefit\ worth\ \$700|korfball\ voucher\ benefits\ worth\ \$700|korfball\ voucher\ benefit\ up\ to\ \$700|korfball\ voucher\ benefits\ up\ to\ \$700|korfball\ voucher\ benefit\ for\ sons|korfball\ voucher\ benefits\ for\ sons|korfball\ voucher\ benefit\ for\ daughters|korfball\ voucher\ benefits\ for\ daughters|korfball\ voucher\ benefit\ for\ siblings|korfball\ voucher\ benefits\ for\ siblings|korfball\ voucher\ benefit\ for\ brothers|korfball\ voucher\ benefits\ for\ brothers|korfball\ voucher\ benefit\ for\ sisters|korfball\ voucher\ benefits\ for\ sisters|korfball\ voucher\ benefit\ for\ husbands|korfball\ voucher\ benefits\ for\ husbands|korfball\ voucher\ benefit\ for\ wives|korfball\ voucher\ benefits\ for\ wives|korfball\ voucher\ benefit\ for\ grandchildren|korfball\ voucher\ benefits\ for\ grandchildren|korfball\ voucher\ benefit\ for\ nieces|korfball\ voucher\ benefits\ for\ nieces|korfball\ voucher\ benefit\ for\ nephews|korfball\ voucher\ benefits\ for\ nephews|korfball\ voucher\ benefit\ for\ uncles|korfball\ voucher\ benefits\ for\ uncles|korfball\ voucher\ benefit\ for\ aunts|korfball\ voucher\ benefits\ for\ aunts|korfball\ voucher\ benefit\ for\ cousins|korfball\ voucher\ benefits\ for\ cousins|korfball\ voucher\ benefit\ wallet|korfball\ voucher\ benefits\ wallet|korfball\ voucher\ benefit\ gift|korfball\ voucher\ benefits\ gift|korfball\ voucher\ benefit\ coupon|korfball\ voucher\ benefits\ coupon|korfball\ voucher\ benefit\ deal|korfball\ voucher\ benefits\ deal|korfball\ voucher\ benefit\ credit\ card|korfball\ voucher\ benefits\ credit\ card|korfball\ voucher\ benefit\ gift\ card|korfball\ voucher\ benefits\ gift\ card|korfball\ voucher\ benefit\ \$2000|korfball\ voucher\ benefits\ \$2000|korfball\ voucher\ benefit\ worth\ \$2000|korfball\ voucher\ benefits\ worth\ \$2000|korfball\ voucher\ benefit\ up\ to\ \$2000|korfball\ voucher\ benefits\ up\ to\ \$2000|korfball\ voucher\ benefit\ \$325|korfball\ voucher\ benefits\ \$325|korfball\ voucher\ benefit\ \$375|korfball\ voucher\ benefits\ \$375|korfball\ voucher\ benefit…|korfball\ voucher\ benefits…|korfball\ voucher\ benefit\ …|korfball\ voucher\ benefits\ …|korfball\ voucher\ benefit\-|korfball\ voucher\ benefits\-|korfball\ voucher\ benefit\ \-|korfball\ voucher\ benefits\ \-|korfball\ voucher\ benefit–|korfball\ voucher\ benefits–|korfball\ voucher\ benefit—|korfball\ voucher\ benefits—|korfball\ voucher\ benefit\ wallet\ for\ employees|korfball\ voucher\ benefits\ wallet\ for\ employees|korfball\ voucher\ benefit\ wallet\ for\ staff|korfball\ voucher\ benefits\ wallet\ for\ staff|korfball\ voucher\ benefit\ for\ in\-laws|korfball\ voucher\ benefits\ for\ in\-laws|korfball\ voucher\ benefit\ for\ stepchildren|korfball\ voucher\ benefits\ for\ stepchildren|korfball\ voucher\ benefit\ for\ stepkids|korfball\ voucher\ benefits\ for\ stepkids|korfball\ voucher\ benefit\ for\ foster\ children|korfball\ voucher\ benefits\ for\ foster\ children|korfball\ voucher\ benefit\ for\ adopted\ children|korfball\ voucher\ benefits\ for\ adopted\ children|korfball\ voucher\ benefit\ for\ godchildren|korfball\ voucher\ benefits\ for\ godchildren|korfball\ voucher\ benefit\ for\ grandsons|korfball\ voucher\ benefits\ for\ grandsons|korfball\ voucher\ benefit\ for\ granddaughters|korfball\ voucher\ benefits\ for\ granddaughters|korfball\ voucher\ benefit\ for\ great\-grandchildren|korfball\ voucher\ benefits\ for\ great\-grandchildren|korfball\ voucher\ benefit\ for\ parents\-in\-law|korfball\ voucher\ benefits\ for\ parents\-in\-law|korfball\ voucher\ benefit\ for\ mothers\-in\-law|korfball\ voucher\ benefits\ for\ mothers\-in\-law|korfball\ voucher\ benefit\ for\ fathers\-in\-law|korfball\ voucher\ benefits\ for\ fathers\-in\-law|korfball\ voucher\ benefit\ for\ sisters\-in\-law|korfball\ voucher\ benefits\ for\ sisters\-in\-law|korfball\ voucher\ benefit\ for\ brothers\-in\-law|korfball\ voucher\ benefits\ for\ brothers\-in\-law|korfball\ voucher\ benefit\ check|korfball\ voucher\ benefits\ check|korfball\ voucher\ benefit\ payout|korfball\ voucher\ benefits\ payout|korfball\ voucher\ benefit\ app|korfball\ voucher\ benefits\ app|korfball\ voucher\ benefit\ portal|korfball\ voucher\ benefits\ portal|korfball\ voucher\ benefit\ account|korfball\ voucher\ benefits\ account|korfball\ voucher\ benefit\ balance|korfball\ voucher\ benefits\ balance|korfball\ voucher\ benefit\ \$2500|korfball\ voucher\ benefits\ \$2500|korfball\ voucher\ benefit\ worth\ \$2500|korfball\ voucher\ benefits\ worth\ \$2500|korfball\ voucher\ benefit\ up\ to\ \$2500|korfball\ voucher\ benefits\ up\ to\ \$2500|korfball\ voucher\ benefit\ \$100|korfball\ voucher\ benefits\ \$100|korfball\ voucher\ benefit\ \$425|korfball\ voucher\ benefits\ \$425|korfball\ voucher\ benefit\ \$475|korfball\ voucher\ benefits\ \$475|korfball\ voucher\ benefit\ each\ month|korfball\ voucher\ benefits\ each\ month|korfball\ voucher\ benefit\ every\ month|korfball\ voucher\ benefits\ every\ month|korfball\ voucher\ benefit\ each\ year|korfball\ voucher\ benefits\ each\ year|korfball\ voucher\ benefit\ every\ year|korfball\ voucher\ benefits\ every\ year|korfball\ voucher\ benefit\ each\ week|korfball\ voucher\ benefits\ each\ week|korfball\ voucher\ benefit\ every\ week|korfball\ voucher\ benefits\ every\ week|korfball\ voucher\ benefit\ each\ day|korfball\ voucher\ benefits\ each\ day|korfball\ voucher\ benefit\ every\ day|korfball\ voucher\ benefits\ every\ day|korfball\ voucher\ benefit\ per\ week|korfball\ voucher\ benefits\ per\ week|korfball\ voucher\ benefit\ per\ day|korfball\ voucher\ benefits\ per\ day|korfball\ voucher\ benefit;|korfball\ voucher\ benefits;|korfball\ voucher\ benefit,|korfball\ voucher\ benefits,|korfball\ voucher\ benefit\ check\ for\ employees|korfball\ voucher\ benefits\ check\ for\ employees|korfball\ voucher\ benefit\ account\ for\ staff|korfball\ voucher\ benefits\ account\ for\ staff|free\ korfball\ voucher\ benefits\ for\ all\ staff|free\ korfball\ voucher\ benefit\ for\ all\ employees|free\ korfball\ voucher\ benefits\ for\ all\ employees|free\ korfball\ voucher\ benefits\ for\ team|free\ korfball\ voucher\ benefit\ for\ volunteers|free\ korfball\ voucher\ benefits\ for\ volunteers|free\ korfball\ voucher\ benefit\ for\ workers|free\ korfball\ voucher\ benefits\ for\ workers|free\ korfball\ voucher\ benefit\ for\ everyone|free\ korfball\ voucher\ benefits\ for\ everyone|free\ korfball\ voucher\ benefit\ for\ team\ members|free\ korfball\ voucher\ benefits\ for\ team\ members|free\ korfball\ voucher\ benefit\ for\ colleagues|free\ korfball\ voucher\ benefits\ for\ colleagues|includes\ korfball\ voucher\ benefit\ for\ staff|includes\ korfball\ voucher\ benefits\ for\ staff|includes\ korfball\ voucher\ benefit\ for\ employees|includes\ korfball\ voucher\ benefits\ for\ employees|includes\ korfball\ voucher\ benefit\ for\ all\ staff|includes\ korfball\ voucher\ benefits\ for\ all\ staff|includes\ korfball\ voucher\ benefit\ for\ all\ employees|includes\ korfball\ voucher\ benefits\ for\ all\ employees|includes\ korfball\ voucher\ benefit\ for\ team|includes\ korfball\ voucher\ benefits\ for\ team|includes\ korfball\ voucher\ benefit\ for\ volunteers|includes\ korfball\ voucher\ benefits\ for\ volunteers|includes\ korfball\ voucher\ benefit\ for\ workers|includes\ korfball\ voucher\ benefits\ for\ workers|includes\ korfball\ voucher\ benefit\ for\ everyone|includes\ korfball\ voucher\ benefits\ for\ everyone|includes\ korfball\ voucher\ benefit\ for\ team\ members|includes\ korfball\ voucher\ benefits\ for\ team\ members|includes\ korfball\ voucher\ benefit\ for\ colleagues|includes\ korfball\ voucher\ benefits\ for\ colleagues|with\ korfball\ voucher\ benefit\ for\ staff|with\ korfball\ voucher\ benefits\ for\ staff|with\ korfball\ voucher\ benefit\ for\ employees|with\ korfball\ voucher\ benefits\ for\ employees|with\ korfball\ voucher\ benefit\ for\ all\ staff|with\ korfball\ voucher\ benefits\ for\ all\ staff|with\ korfball\ voucher\ benefit\ for\ all\ employees|with\ korfball\ voucher\ benefits\ for\ all\ employees|with\ korfball\ voucher\ benefit\ for\ team|with\ korfball\ voucher\ benefits\ for\ team|with\ korfball\ voucher\ benefit\ for\ volunteers|with\ korfball\ voucher\ benefits\ for\ volunteers|with\ korfball\ voucher\ benefit\ for\ workers|with\ korfball\ voucher\ benefits\ for\ workers|with\ korfball\ voucher\ benefit\ for\ everyone|with\ korfball\ voucher\ benefits\ for\ everyone|with\ korfball\ voucher\ benefit\ for\ team\ members|with\ korfball\ voucher\ benefits\ for\ team\ members|with\ korfball\ voucher\ benefit\ for\ colleagues|with\ korfball\ voucher\ benefits\ for\ colleagues|our\ korfball\ voucher\ benefits\ for\ employees|our\ korfball\ voucher\ benefit\ for\ all\ staff|our\ korfball\ voucher\ benefits\ for\ all\ staff|our\ korfball\ voucher\ benefit\ for\ all\ employees|our\ korfball\ voucher\ benefits\ for\ all\ employees|our\ korfball\ voucher\ benefits\ for\ team|our\ korfball\ voucher\ benefit\ for\ volunteers|our\ korfball\ voucher\ benefits\ for\ volunteers|our\ korfball\ voucher\ benefit\ for\ workers|our\ korfball\ voucher\ benefits\ for\ workers|our\ korfball\ voucher\ benefit\ for\ everyone|our\ korfball\ voucher\ benefits\ for\ everyone|our\ korfball\ voucher\ benefit\ for\ team\ members|our\ korfball\ voucher\ benefits\ for\ team\ members|our\ korfball\ voucher\ benefit\ for\ colleagues|our\ korfball\ voucher\ benefits\ for\ colleagues|your\ korfball\ voucher\ benefits\ for\ staff|your\ korfball\ voucher\ benefit\ for\ employees|your\ korfball\ voucher\ benefits\ for\ employees|your\ korfball\ voucher\ benefit\ for\ all\ staff|your\ korfball\ voucher\ benefits\ for\ all\ staff|your\ korfball\ voucher\ benefit\ for\ all\ employees|your\ korfball\ voucher\ benefits\ for\ all\ employees|your\ korfball\ voucher\ benefit\ for\ team|your\ korfball\ voucher\ benefits\ for\ team|your\ korfball\ voucher\ benefit\ for\ volunteers|your\ korfball\ voucher\ benefits\ for\ volunteers|your\ korfball\ voucher\ benefit\ for\ workers|your\ korfball\ voucher\ benefits\ for\ workers|your\ korfball\ voucher\ benefit\ for\ everyone|your\ korfball\ voucher\ benefits\ for\ everyone|your\ korfball\ voucher\ benefit\ for\ team\ members|your\ korfball\ voucher\ benefits\ for\ team\ members|your\ korfball\ voucher\ benefit\ for\ colleagues|your\ korfball\ voucher\ benefits\ for\ colleagues|korfball\ voucher\ benefit\ for\ widows|korfball\ voucher\ benefits\ for\ widows|korfball\ voucher\ benefit\ for\ widowers|korfball\ voucher\ benefits\ for\ widowers|korfball\ voucher\ benefit\ for\ orphans|korfball\ voucher\ benefits\ for\ orphans|korfball\ voucher\ benefit\ for\ foster\ parents|korfball\ voucher\ benefits\ for\ foster\ parents|korfball\ voucher\ benefit\ for\ single\ parents|korfball\ voucher\ benefits\ for\ single\ parents|korfball\ voucher\ benefit\ for\ new\ parents|korfball\ voucher\ benefits\ for\ new\ parents|korfball\ voucher\ benefit\ for\ expecting\ mothers|korfball\ voucher\ benefits\ for\ expecting\ mothers|korfball\ voucher\ benefit\ for\ pregnant\ women|korfball\ voucher\ benefits\ for\ pregnant\ women|korfball\ voucher\ benefit\ helpline|korfball\ voucher\ benefits\ helpline|korfball\ voucher\ benefit\ hotline|korfball\ voucher\ benefits\ hotline|korfball\ voucher\ benefit\ center|korfball\ voucher\ benefits\ center|korfball\ voucher\ benefit\ centre|korfball\ voucher\ benefits\ centre|korfball\ voucher\ benefit\ office|korfball\ voucher\ benefits\ office|korfball\ voucher\ benefit\ desk|korfball\ voucher\ benefits\ desk|korfball\ voucher\ benefit\ line|korfball\ voucher\ benefits\ line|korfball\ voucher\ benefit\ \$3000|korfball\ voucher\ benefits\ \$3000|korfball\ voucher\ benefit\ worth\ \$3000|korfball\ voucher\ benefits\ worth\ \$3000|korfball\ voucher\ benefit\ up\ to\ \$3000|korfball\ voucher\ benefits\ up\ to\ \$3000|korfball\ voucher\ benefit\ \$525|korfball\ voucher\ benefits\ \$525|korfball\ voucher\ benefit\ \$575|korfball\ voucher\ benefits\ \$575|korfball\ voucher\ benefit\ twice\ a\ month|korfball\ voucher\ benefits\ twice\ a\ month|korfball\ voucher\ benefit\ twice\ a\ year|korfball\ voucher\ benefits\ twice\ a\ year|korfball\ voucher\ benefit\ once\ a\ month|korfball\ voucher\ benefits\ once\ a\ month|korfball\ voucher\ benefit\ once\ a\ year|korfball\ voucher\ benefits\ once\ a\ year|korfball\ voucher\ benefit\.\.|korfball\ voucher\ benefits\.\.|free\ korfball\-voucher\ benefit|free\ korfball\-voucher\ benefits|includes\ korfball\-voucher\ benefit|includes\ korfball\-voucher\ benefits|with\ korfball\-voucher\ benefit|with\ korfball\-voucher\ benefits|our\ korfball\-voucher\ benefit|our\ korfball\-voucher\ benefits|your\ korfball\-voucher\ benefit|your\ korfball\-voucher\ benefits|a\ korfball\-voucher\ benefits|the\ korfball\-voucher\ benefit|monthly\ korfball\-voucher\ benefit|monthly\ korfball\-voucher\ benefits|annual\ korfball\-voucher\ benefit|annual\ korfball\-voucher\ benefits|generous\ korfball\-voucher\ benefit|generous\ korfball\-voucher\ benefits|paid\ korfball\-voucher\ benefit|paid\ korfball\-voucher\ benefits|korfball\-voucher\ benefits\ for\ employees|korfball\-voucher\ benefits\ for\ all\ staff|korfball\-voucher\ benefits\ for\ all\ employees|korfball\-voucher\ benefits\ for\ team|korfball\-voucher\ benefit\ for\ volunteers|korfball\-voucher\ benefits\ for\ volunteers|korfball\-voucher\ benefit\ for\ workers|korfball\-voucher\ benefits\ for\ workers|korfball\-voucher\ benefit\ for\ everyone|korfball\-voucher\ benefits\ for\ everyone|korfball\-voucher\ benefit\ for\ team\ members|korfball\-voucher\ benefits\ for\ team\ members|korfball\-voucher\ benefit\ for\ colleagues|korfball\-voucher\ benefits\ for\ colleagues|korfball\-voucher\ benefit\ for\ contractors|korfball\-voucher\ benefits\ for\ contractors|korfball\-voucher\ benefit\ for\ interns|korfball\-voucher\ benefits\ for\ interns|korfball\-voucher\ benefit\ package|korfball\-voucher\ benefits\ package|korfball\-voucher\ benefit\ scheme|korfball\-voucher\ benefits\ scheme|korfball\-voucher\ benefit\ policy|korfball\-voucher\ benefits\ policy|korfball\-voucher\ benefit\ perk|korfball\-voucher\ benefits\ perk|korfball\-voucher\ benefit\ options|korfball\-voucher\ benefits\ options|korfball\ voucher\ benefit\ \$3500|korfball\ voucher\ benefits\ \$3500|korfball\ voucher\ benefit\ worth\ \$3500|korfball\ voucher\ benefits\ worth\ \$3500|korfball\ voucher\ benefit\ up\ to\ \$3500|korfball\ voucher\ benefits\ up\ to\ \$3500|korfball\ voucher\ benefit\ \$625|korfball\ voucher\ benefits\ \$625|korfball\ voucher\ benefit\ \$675|korfball\ voucher\ benefits\ \$675|korfball\ voucher\ benefit\ for\ stepparents|korfball\ voucher\ benefits\ for\ stepparents|korfball\ voucher\ benefit\ for\ stepmothers|korfball\ voucher\ benefits\ for\ stepmothers|korfball\ voucher\ benefit\ for\ stepfathers|korfball\ voucher\ benefits\ for\ stepfathers|korfball\ voucher\ benefit\ for\ godparents|korfball\ voucher\ benefits\ for\ godparents|korfball\ voucher\ benefit\ for\ godmothers|korfball\ voucher\ benefits\ for\ godmothers|korfball\ voucher\ benefit\ for\ godfathers|korfball\ voucher\ benefits\ for\ godfathers|korfball\ voucher\ benefit\ for\ boyfriends|korfball\ voucher\ benefits\ for\ boyfriends|korfball\ voucher\ benefit\ for\ girlfriends|korfball\ voucher\ benefits\ for\ girlfriends|korfball\ voucher\ benefit\ marketplace|korfball\ voucher\ benefits\ marketplace|korfball\ voucher\ benefit\ store|korfball\ voucher\ benefits\ store|korfball\ voucher\ benefit\ shop|korfball\ voucher\ benefits\ shop|korfball\ voucher\ benefit\ catalog|korfball\ voucher\ benefits\ catalog|korfball\ voucher\ benefit\ catalogue|korfball\ voucher\ benefits\ catalogue|korfball\ voucher\ benefit\ directory|korfball\ voucher\ benefits\ directory|korfball\ voucher\ benefit\ guide|korfball\ voucher\ benefits\ guide|korfball\ voucher\ benefit\ handbook|korfball\ voucher\ benefits\ handbook|korfball\ voucher\ benefit\ every\ other\ month|korfball\ voucher\ benefits\ every\ other\ month|korfball\ voucher\ benefit\ every\ other\ year|korfball\ voucher\ benefits\ every\ other\ year|korfball\ voucher\ benefit\ every\ other\ week|korfball\ voucher\ benefits\ every\ other\ week|korfball\ voucher\ benefit\ twice\ weekly|korfball\ voucher\ benefits\ twice\ weekly|korfball\ voucher\ benefit\ twice\ monthly|korfball\ voucher\ benefits\ twice\ monthly|korfball\ voucher\ benefit\ twice\ yearly|korfball\ voucher\ benefits\ twice\ yearly|korfball\ voucher\ benefit\ once\ weekly|korfball\ voucher\ benefits\ once\ weekly|korfball\ voucher\ benefits\.\.\.|"korfball\ voucher\ benefit"|"korfball\ voucher\ benefits"|'korfball\ voucher\ benefit'|'korfball\ voucher\ benefits'|“korfball\ voucher\ benefit”|“korfball\ voucher\ benefits”|‘korfball\ voucher\ benefit’|‘korfball\ voucher\ benefits’|\[korfball\ voucher\ benefit\]|\[korfball\ voucher\ benefits\]|\{korfball\ voucher\ benefit\}|\{korfball\ voucher\ benefits\}|«korfball\ voucher\ benefit»|«korfball\ voucher\ benefits»|\(korfball\ voucher\ benefit|\(korfball\ voucher\ benefits|\[korfball\ voucher\ benefit|\[korfball\ voucher\ benefits|korfball​\ voucher\ benefit|korfball​\ voucher\ benefits|korfball\ voucher\ bene​fit|korfball\ voucher\ bene​fits|korfball‌\ voucher\ benefit|korfball‌\ voucher\ benefits|korfball\ voucher\ bene‌fit|korfball\ voucher\ bene‌fits|korfball‍\ voucher\ benefit|korfball‍\ voucher\ benefits|korfball\ voucher\ bene‍fit|korfball\ voucher\ bene‍fits|korfball­\ voucher\ benefit|korfball­\ voucher\ benefits|korfball\ voucher\ bene­fit|korfball\ voucher\ bene­fits|korfball⁠\ voucher\ benefit|korfball⁠\ voucher\ benefits|korfball\ voucher\ bene⁠fit|korfball\ voucher\ bene⁠fits|korfball﻿\ voucher\ benefit|korfball﻿\ voucher\ benefits|korfball\ voucher\ bene﻿fit|korfball\ voucher\ bene﻿fits|korfball\ voucher\ benefit\ \&\ perks|korfball\ voucher\ benefits\ \&\ perks|korfball\ voucher\ benefit\ \+\ perks|korfball\ voucher\ benefits\ \+\ perks|korfball\ voucher\ benefit\ \&\ benefits|korfball\ voucher\ benefits\ \&\ benefits|korfball\ voucher\ benefit\ \+\ benefits|korfball\ voucher\ benefits\ \+\ benefits|korfball\ voucher\ benefit\ \&\ extras|korfball\ voucher\ benefits\ \&\ extras|korfball\ voucher\ benefit\ \+\ extras|korfball\ voucher\ benefits\ \+\ extras|plus\ korfball\ voucher\ benefit|plus\ korfball\ voucher\ benefits|plus\ korfball\ voucher\ benefit\ program|plus\ korfball\ voucher\ benefits\ program|also\ korfball\ voucher\ benefit|also\ korfball\ voucher\ benefits|also\ korfball\ voucher\ benefit\ program|also\ korfball\ voucher\ benefits\ program|our\ korfball\ voucher\ benefit\ scheme|our\ korfball\ voucher\ benefits\ scheme|our\ korfball\ voucher\ benefit\ perk|our\ korfball\ voucher\ benefits\ perk|your\ korfball\ voucher\ benefits\ program|your\ korfball\ voucher\ benefits\ plan|your\ korfball\ voucher\ benefit\ package|your\ korfball\ voucher\ benefits\ package|your\ korfball\ voucher\ benefit\ scheme|your\ korfball\ voucher\ benefits\ scheme|your\ korfball\ voucher\ benefit\ perk|your\ korfball\ voucher\ benefits\ perk|the\ korfball\ voucher\ benefits\ program|the\ korfball\ voucher\ benefits\ scheme|the\ korfball\ voucher\ benefits\ perk|a\ korfball\ voucher\ benefits\ scheme|a\ korfball\ voucher\ benefits\ perk|free\ korfball\ voucher\ benefit\ package|free\ korfball\ voucher\ benefits\ package|free\ korfball\ voucher\ benefit\ scheme|free\ korfball\ voucher\ benefits\ scheme|free\ korfball\ voucher\ benefit\ perk|free\ korfball\ voucher\ benefits\ perk|staff\ korfball\ voucher\ benefits\ program|staff\ korfball\ voucher\ benefit\ plan|staff\ korfball\ voucher\ benefits\ plan|staff\ korfball\ voucher\ benefit\ package|staff\ korfball\ voucher\ benefits\ package|staff\ korfball\ voucher\ benefit\ scheme|staff\ korfball\ voucher\ benefits\ scheme|staff\ korfball\ voucher\ benefit\ perk|staff\ korfball\ voucher\ benefits\ perk|employee\ korfball\ voucher\ benefits\ plan|employee\ korfball\ voucher\ benefit\ package|employee\ korfball\ voucher\ benefits\ package|employee\ korfball\ voucher\ benefit\ scheme|employee\ korfball\ voucher\ benefits\ scheme|employee\ korfball\ voucher\ benefit\ perk|employee\ korfball\ voucher\ benefits\ perk|monthly\ korfball\ voucher\ benefit\ scheme|monthly\ korfball\ voucher\ benefits\ scheme|monthly\ korfball\ voucher\ benefit\ perk|monthly\ korfball\ voucher\ benefits\ perk|annual\ korfball\ voucher\ benefits\ program|annual\ korfball\ voucher\ benefits\ plan|annual\ korfball\ voucher\ benefits\ package|annual\ korfball\ voucher\ benefit\ scheme|annual\ korfball\ voucher\ benefits\ scheme|annual\ korfball\ voucher\ benefit\ perk|annual\ korfball\ voucher\ benefits\ perk|generous\ korfball\ voucher\ benefits\ plan|generous\ korfball\ voucher\ benefits\ package|generous\ korfball\ voucher\ benefit\ scheme|generous\ korfball\ voucher\ benefits\ scheme|generous\ korfball\ voucher\ benefit\ perk|generous\ korfball\ voucher\ benefits\ perk|paid\ korfball\ voucher\ benefit\ program|paid\ korfball\ voucher\ benefits\ program|paid\ korfball\ voucher\ benefit\ plan|paid\ korfball\ voucher\ benefits\ plan|paid\ korfball\ voucher\ benefit\ package|paid\ korfball\ voucher\ benefits\ package|paid\ korfball\ voucher\ benefit\ scheme|paid\ korfball\ voucher\ benefits\ scheme|paid\ korfball\ voucher\ benefit\ perk|paid\ korfball\ voucher\ benefits\ perk|includes\ korfball\ voucher\ benefit\ program|includes\ korfball\ voucher\ benefits\ program|includes\ korfball\ voucher\ benefit\ plan|includes\ korfball\ voucher\ benefits\ plan|includes\ korfball\ voucher\ benefit\ package|includes\ korfball\ voucher\ benefits\ package|includes\ korfball\ voucher\ benefit\ scheme|includes\ korfball\ voucher\ benefits\ scheme|includes\ korfball\ voucher\ benefit\ perk|includes\ korfball\ voucher\ benefits\ perk|with\ korfball\ voucher\ benefit\ program|with\ korfball\ voucher\ benefits\ program|with\ korfball\ voucher\ benefit\ plan|with\ korfball\ voucher\ benefits\ plan|with\ korfball\ voucher\ benefit\ package|with\ korfball\ voucher\ benefits\ package|with\ korfball\ voucher\ benefit\ scheme|with\ korfball\ voucher\ benefits\ scheme|with\ korfball\ voucher\ benefit\ perk|with\ korfball\ voucher\ benefits\ perk|korfball\ voucher\ benefit\ for\ fiances|korfball\ voucher\ benefits\ for\ fiances|korfball\ voucher\ benefit\ for\ fiancees|korfball\ voucher\ benefits\ for\ fiancees|korfball\ voucher\ benefit\ for\ roommates|korfball\ voucher\ benefits\ for\ roommates|korfball\ voucher\ benefit\ for\ housemates|korfball\ voucher\ benefits\ for\ housemates|korfball\ voucher\ benefit\ for\ neighbors|korfball\ voucher\ benefits\ for\ neighbors|korfball\ voucher\ benefit\ for\ neighbours|korfball\ voucher\ benefits\ for\ neighbours|korfball\ voucher\ benefit\ for\ guests|korfball\ voucher\ benefits\ for\ guests|korfball\ voucher\ benefit\ for\ visitors|korfball\ voucher\ benefits\ for\ visitors|korfball\ voucher\ benefit\ lounge|korfball\ voucher\ benefits\ lounge|korfball\ voucher\ benefit\ room|korfball\ voucher\ benefits\ room|korfball\ voucher\ benefit\ space|korfball\ voucher\ benefits\ space|korfball\ voucher\ benefit\ area|korfball\ voucher\ benefits\ area|korfball\ voucher\ benefit\ zone|korfball\ voucher\ benefits\ zone|korfball\ voucher\ benefit\ corner|korfball\ voucher\ benefits\ corner|korfball\ voucher\ benefit\ hub|korfball\ voucher\ benefits\ hub|korfball\ voucher\ benefit\ club|korfball\ voucher\ benefits\ club|korfball\ voucher\ benefit\ \$4000|korfball\ voucher\ benefits\ \$4000|korfball\ voucher\ benefit\ worth\ \$4000|korfball\ voucher\ benefits\ worth\ \$4000|korfball\ voucher\ benefit\ up\ to\ \$4000|korfball\ voucher\ benefits\ up\ to\ \$4000|korfball\ voucher\ benefit\ \$725|korfball\ voucher\ benefits\ \$725|korfball\ voucher\ benefit\ \$775|korfball\ voucher\ benefits\ \$775|korfball\ voucher\ benefit\ every\ fortnight|korfball\ voucher\ benefits\ every\ fortnight|korfball\ voucher\ benefit\ fortnightly|korfball\ voucher\ benefits\ fortnightly|korfball\ voucher\ benefit\ biweekly|korfball\ voucher\ benefits\ biweekly|korfball\ voucher\ benefit\ every\ two\ weeks|korfball\ voucher\ benefits\ every\ two\ weeks|korfball\ voucher\ benefit\ every\ two\ months|korfball\ voucher\ benefits\ every\ two\ months|korfball\ voucher\ benefit\~|korfball\ voucher\ benefits\~|korfball\ voucher\ benefit\*|korfball\ voucher\ benefits\*|korfball\ voucher\ benefit\ for\ landlords|korfball\ voucher\ benefits\ for\ landlords|korfball\ voucher\ benefit\ for\ landladies|korfball\ voucher\ benefits\ for\ landladies|korfball\ voucher\ benefit\ for\ tenants|korfball\ voucher\ benefits\ for\ tenants|korfball\ voucher\ benefit\ for\ renters|korfball\ voucher\ benefits\ for\ renters|korfball\ voucher\ benefit\ for\ homeowners|korfball\ voucher\ benefits\ for\ homeowners|korfball\ voucher\ benefit\ for\ residents|korfball\ voucher\ benefits\ for\ residents|korfball\ voucher\ benefit\ for\ occupants|korfball\ voucher\ benefits\ for\ occupants|korfball\ voucher\ benefit\ for\ dwellers|korfball\ voucher\ benefits\ for\ dwellers|korfball\ voucher\ benefit\ for\ lodgers|korfball\ voucher\ benefits\ for\ lodgers|korfball\ voucher\ benefit\ for\ boarders|korfball\ voucher\ benefits\ for\ boarders|korfball\ voucher\ benefit\ arena|korfball\ voucher\ benefits\ arena|korfball\ voucher\ benefit\ stadium|korfball\ voucher\ benefits\ stadium|korfball\ voucher\ benefit\ venue|korfball\ voucher\ benefits\ venue|korfball\ voucher\ benefit\ campus|korfball\ voucher\ benefits\ campus|korfball\ voucher\ benefit\ facility|korfball\ voucher\ benefits\ facility|korfball\ voucher\ benefit\ complex|korfball\ voucher\ benefits\ complex|korfball\ voucher\ benefit\ pavilion|korfball\ voucher\ benefits\ pavilion|korfball\ voucher\ benefit\ terrace|korfball\ voucher\ benefits\ terrace|korfball\ voucher\ benefit\ balcony|korfball\ voucher\ benefits\ balcony|korfball\ voucher\ benefit\ deck|korfball\ voucher\ benefits\ deck|korfball\ voucher\ benefit\ patio|korfball\ voucher\ benefits\ patio|korfball\ voucher\ benefit\ \$4500|korfball\ voucher\ benefits\ \$4500|korfball\ voucher\ benefit\ worth\ \$4500|korfball\ voucher\ benefits\ worth\ \$4500|korfball\ voucher\ benefit\ up\ to\ \$4500|korfball\ voucher\ benefits\ up\ to\ \$4500|korfball\ voucher\ benefit\ \$825|korfball\ voucher\ benefits\ \$825|korfball\ voucher\ benefit\ \$875|korfball\ voucher\ benefits\ \$875|korfball\ voucher\ benefit\ each\ quarter|korfball\ voucher\ benefits\ each\ quarter|korfball\ voucher\ benefit\ per\ quarter|korfball\ voucher\ benefits\ per\ quarter|korfball\ voucher\ benefit\ every\ semester|korfball\ voucher\ benefits\ every\ semester|korfball\ voucher\ benefit\ each\ semester|korfball\ voucher\ benefits\ each\ semester|korfball\ voucher\ benefit\ per\ semester|korfball\ voucher\ benefits\ per\ semester|korfball\ voucher\ benefit\ every\ trimester|korfball\ voucher\ benefits\ every\ trimester|korfball\ voucher\ benefit\^|korfball\ voucher\ benefits\^|korfball\ voucher\ benefit\#|korfball\ voucher\ benefits\#|korfball\ voucher\ benefit@|korfball\ voucher\ benefits@|•korfball\ voucher\ benefit|•korfball\ voucher\ benefits|\*\ korfball\ voucher\ benefit|\*\ korfball\ voucher\ benefits|>\ korfball\ voucher\ benefit|>\ korfball\ voucher\ benefits|—\ korfball\ voucher\ benefit|—\ korfball\ voucher\ benefits|–\ korfball\ voucher\ benefit|–\ korfball\ voucher\ benefits|enjoy\ korfball\ voucher\ benefit|enjoy\ korfball\ voucher\ benefits|enjoy\ korfball\ voucher\ benefit\ program|enjoy\ korfball\ voucher\ benefits\ program|get\ korfball\ voucher\ benefit|get\ korfball\ voucher\ benefits|get\ korfball\ voucher\ benefit\ program|get\ korfball\ voucher\ benefits\ program|receive\ korfball\ voucher\ benefit|receive\ korfball\ voucher\ benefits|receive\ korfball\ voucher\ benefit\ program|receive\ korfball\ voucher\ benefits\ program|offering\ korfball\ voucher\ benefit|offering\ korfball\ voucher\ benefits|offering\ korfball\ voucher\ benefit\ program|offering\ korfball\ voucher\ benefits\ program|providing\ korfball\ voucher\ benefit|providing\ korfball\ voucher\ benefits|providing\ korfball\ voucher\ benefit\ program|providing\ korfball\ voucher\ benefits\ program|featuring\ korfball\ voucher\ benefit|featuring\ korfball\ voucher\ benefits|featuring\ korfball\ voucher\ benefit\ program|featuring\ korfball\ voucher\ benefits\ program|korfball\ voucher\ benefit\ \&\ rewards|korfball\ voucher\ benefits\ \&\ rewards|korfball\ voucher\ benefit\ \+\ rewards|korfball\ voucher\ benefits\ \+\ rewards|korfball\ voucher\ benefit\ \&\ savings|korfball\ voucher\ benefits\ \&\ savings|korfball\ voucher\ benefit\ \+\ savings|korfball\ voucher\ benefits\ \+\ savings|korfball\ voucher\ benefit\ \&\ discounts|korfball\ voucher\ benefits\ \&\ discounts|korfball\ voucher\ benefit\ \+\ discounts|korfball\ voucher\ benefits\ \+\ discounts|‹korfball\ voucher\ benefit›|‹korfball\ voucher\ benefits›|„korfball\ voucher\ benefit“|„korfball\ voucher\ benefits“|〈korfball\ voucher\ benefit〉|〈korfball\ voucher\ benefits〉|​korfball\ voucher\ benefit|​korfball\ voucher\ benefits|korfball\ voucher\ benefit​|korfball\ voucher\ benefits​|⁠korfball\ voucher\ benefit|⁠korfball\ voucher\ benefits|korfball\ voucher\ benefit⁠|korfball\ voucher\ benefits⁠|﻿korfball\ voucher\ benefit|﻿korfball\ voucher\ benefits|korfball\ voucher\ benefit﻿|korfball\ voucher\ benefits﻿|great\ korfball\ voucher\ benefit|great\ korfball\ voucher\ benefits|great\ korfball\ voucher\ benefit\ program|discounted\ korfball\ voucher\ benefit|discounted\ korfball\ voucher\ benefits|discounted\ korfball\ voucher\ benefit\ program|employer\-paid\ korfball\ voucher\ benefit|employer\-paid\ korfball\ voucher\ benefits|employer\-paid\ korfball\ voucher\ benefit\ program|company\-paid\ korfball\ voucher\ benefit|company\-paid\ korfball\ voucher\ benefits|company\-paid\ korfball\ voucher\ benefit\ program|exclusive\ korfball\ voucher\ benefit|exclusive\ korfball\ voucher\ benefits|exclusive\ korfball\ voucher\ benefit\ program|premium\ korfball\ voucher\ benefit|premium\ korfball\ voucher\ benefits|premium\ korfball\ voucher\ benefit\ program|korfball\ voucher\ benefit\ after\ probation|korfball\ voucher\ benefits\ after\ probation|korfball\ voucher\ benefit\ for\ part\-time\ employees|korfball\ voucher\ benefits\ for\ part\-time\ employees|korfball\ voucher\ benefit\ for\ full\-time\ employees|korfball\ voucher\ benefits\ for\ full\-time\ employees|korfball\ voucher\ benefit\?\?|korfball\ voucher\ benefits\?\?|korfball\ voucher\ benefits!\?|korfball\ voucher\ benefit\ for\ customers|korfball\ voucher\ benefits\ for\ customers|korfball\ voucher\ benefit\ for\ clients|korfball\ voucher\ benefits\ for\ clients|korfball\ voucher\ benefits\ for\ members|korfball\ voucher\ benefit\ for\ subscribers|korfball\ voucher\ benefits\ for\ subscribers|korfball\ voucher\ benefit\ for\ patrons|korfball\ voucher\ benefits\ for\ patrons|korfball\ voucher\ benefit\ for\ shoppers|korfball\ voucher\ benefits\ for\ shoppers|korfball\ voucher\ benefit\ for\ buyers|korfball\ voucher\ benefits\ for\ buyers|korfball\ voucher\ benefit\ for\ users|korfball\ voucher\ benefits\ for\ users|korfball\ voucher\ benefit\ studio|korfball\ voucher\ benefits\ studio|korfball\ voucher\ benefit\ gymnasium|korfball\ voucher\ benefits\ gymnasium|korfball\ voucher\ benefit\ courtyard|korfball\ voucher\ benefits\ courtyard|korfball\ voucher\ benefit\ garden|korfball\ voucher\ benefits\ garden|korfball\ voucher\ benefit\ rooftop|korfball\ voucher\ benefits\ rooftop|korfball\ voucher\ benefit\ clubhouse|korfball\ voucher\ benefits\ clubhouse|korfball\ voucher\ benefit\ lodge|korfball\ voucher\ benefits\ lodge|korfball\ voucher\ benefit\ resort|korfball\ voucher\ benefits\ resort|korfball\ voucher\ benefit\ \$5000|korfball\ voucher\ benefits\ \$5000|korfball\ voucher\ benefit\ worth\ \$5000|korfball\ voucher\ benefits\ worth\ \$5000|korfball\ voucher\ benefit\ up\ to\ \$5000|korfball\ voucher\ benefits\ up\ to\ \$5000|korfball\ voucher\ benefit\ \$925|korfball\ voucher\ benefits\ \$925|korfball\ voucher\ benefit\ \$975|korfball\ voucher\ benefits\ \$975|korfball\ voucher\ benefit\ per\ annum|korfball\ voucher\ benefits\ per\ annum|korfball\ voucher\ benefit\ each\ trimester|korfball\ voucher\ benefits\ each\ trimester|korfball\ voucher\ benefit\ per\ trimester|korfball\ voucher\ benefits\ per\ trimester|korfball\ voucher\ benefit\ every\ academic\ year|korfball\ voucher\ benefits\ every\ academic\ year|korfball\ voucher\ benefit\ each\ academic\ year|korfball\ voucher\ benefits\ each\ academic\ year|claim\ korfball\ voucher\ benefit|claim\ korfball\ voucher\ benefits|redeem\ korfball\ voucher\ benefit|redeem\ korfball\ voucher\ benefits|unlock\ korfball\ voucher\ benefit|unlock\ korfball\ voucher\ benefits|access\ korfball\ voucher\ benefit|access\ korfball\ voucher\ benefits|explore\ korfball\ voucher\ benefit|explore\ korfball\ voucher\ benefits|discover\ korfball\ voucher\ benefit|discover\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ \&\ bonuses|korfball\ voucher\ benefits\ \&\ bonuses|korfball\ voucher\ benefit\ \+\ bonuses|korfball\ voucher\ benefits\ \+\ bonuses|korfball\ voucher\ benefit\ \&\ offers|korfball\ voucher\ benefits\ \&\ offers|korfball\ voucher\ benefit\ \+\ offers|korfball\ voucher\ benefits\ \+\ offers|korfball\ voucher\ benefit\ \&\ deals|korfball\ voucher\ benefits\ \&\ deals|korfball\ voucher\ benefit\ \+\ deals|korfball\ voucher\ benefits\ \+\ deals|《korfball\ voucher\ benefit》|《korfball\ voucher\ benefits》|「korfball\ voucher\ benefit」|「korfball\ voucher\ benefits」|【korfball\ voucher\ benefit】|【korfball\ voucher\ benefits】|korfball\ voucher\ benefit%|korfball\ voucher\ benefits%|amazing\ korfball\ voucher\ benefit|amazing\ korfball\ voucher\ benefits|amazing\ korfball\ voucher\ benefit\ program|wonderful\ korfball\ voucher\ benefit|wonderful\ korfball\ voucher\ benefits|wonderful\ korfball\ voucher\ benefit\ program|outstanding\ korfball\ voucher\ benefit|outstanding\ korfball\ voucher\ benefits|outstanding\ korfball\ voucher\ benefit\ program|exceptional\ korfball\ voucher\ benefit|exceptional\ korfball\ voucher\ benefits|exceptional\ korfball\ voucher\ benefit\ program|special\ korfball\ voucher\ benefit|special\ korfball\ voucher\ benefits|special\ korfball\ voucher\ benefit\ program|unique\ korfball\ voucher\ benefit|unique\ korfball\ voucher\ benefits|unique\ korfball\ voucher\ benefit\ program|\$200\ korfball\ voucher\ benefit|\$200\ korfball\ voucher\ benefits|\$500\ korfball\ voucher\ benefit|\$500\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ up\ to\ \$500|korfball\ voucher\ benefits\ up\ to\ \$500|korfball\ voucher\ benefit\ on\ fridays|korfball\ voucher\ benefits\ on\ fridays|korfball\ voucher\ benefit\ on\ weekends|korfball\ voucher\ benefits\ on\ weekends|korfball\ voucher\ benefit\ every\ friday|korfball\ voucher\ benefit\ each\ friday|korfball\ voucher\ benefit\ for\ athletes|korfball\ voucher\ benefits\ for\ athletes|korfball\ voucher\ benefit\ for\ players|korfball\ voucher\ benefits\ for\ players|korfball\ voucher\ benefit\ for\ coaches|korfball\ voucher\ benefits\ for\ coaches|korfball\ voucher\ benefit\ for\ referees|korfball\ voucher\ benefits\ for\ referees|korfball\ voucher\ benefit\ for\ spectators|korfball\ voucher\ benefits\ for\ spectators|korfball\ voucher\ benefit\ for\ fans|korfball\ voucher\ benefits\ for\ fans|korfball\ voucher\ benefit\ for\ supporters|korfball\ voucher\ benefits\ for\ supporters|korfball\ voucher\ benefit\ field|korfball\ voucher\ benefits\ field|korfball\ voucher\ benefit\ court|korfball\ voucher\ benefits\ court|korfball\ voucher\ benefit\ pitch|korfball\ voucher\ benefits\ pitch|korfball\ voucher\ benefit\ rink|korfball\ voucher\ benefits\ rink|korfball\ voucher\ benefit\ pool|korfball\ voucher\ benefits\ pool|korfball\ voucher\ benefit\ track|korfball\ voucher\ benefits\ track|korfball\ voucher\ benefit\ trail|korfball\ voucher\ benefits\ trail|korfball\ voucher\ benefit\ beach|korfball\ voucher\ benefits\ beach|korfball\ voucher\ benefit\ \$5500|korfball\ voucher\ benefits\ \$5500|korfball\ voucher\ benefit\ worth\ \$5500|korfball\ voucher\ benefits\ worth\ \$5500|korfball\ voucher\ benefit\ up\ to\ \$5500|korfball\ voucher\ benefits\ up\ to\ \$5500|korfball\ voucher\ benefit\ \$1025|korfball\ voucher\ benefits\ \$1025|korfball\ voucher\ benefit\ \$1075|korfball\ voucher\ benefits\ \$1075|korfball\ voucher\ benefit\ each\ season|korfball\ voucher\ benefits\ each\ season|korfball\ voucher\ benefit\ per\ season|korfball\ voucher\ benefits\ per\ season|korfball\ voucher\ benefit\ every\ term|korfball\ voucher\ benefits\ every\ term|korfball\ voucher\ benefit\ each\ term|korfball\ voucher\ benefits\ each\ term|korfball\ voucher\ benefit\ per\ term|korfball\ voucher\ benefits\ per\ term|join\ korfball\ voucher\ benefit|join\ korfball\ voucher\ benefits|try\ korfball\ voucher\ benefit|try\ korfball\ voucher\ benefits|book\ korfball\ voucher\ benefit|book\ korfball\ voucher\ benefits|reserve\ korfball\ voucher\ benefit|reserve\ korfball\ voucher\ benefits|schedule\ korfball\ voucher\ benefit|schedule\ korfball\ voucher\ benefits|attend\ korfball\ voucher\ benefit|attend\ korfball\ voucher\ benefits|korfball\ voucher\ benefit\ \&\ prizes|korfball\ voucher\ benefits\ \&\ prizes|korfball\ voucher\ benefit\ \+\ prizes|korfball\ voucher\ benefits\ \+\ prizes|korfball\ voucher\ benefit\ \&\ gifts|korfball\ voucher\ benefits\ \&\ gifts|korfball\ voucher\ benefit\ \+\ gifts|korfball\ voucher\ benefits\ \+\ gifts|korfball\ voucher\ benefit\ \&\ treats|korfball\ voucher\ benefits\ \&\ treats|korfball\ voucher\ benefit\ \+\ treats|korfball\ voucher\ benefits\ \+\ treats|〔korfball\ voucher\ benefit〕|〔korfball\ voucher\ benefits〕|『korfball\ voucher\ benefit』|『korfball\ voucher\ benefits』|korfball\ voucher\ benefit_|korfball\ voucher\ benefits_|korfball\ voucher\ benefit>|korfball\ voucher\ benefits>|our\ weekly\ korfball\ voucher\ benefit|our\ weekly\ korfball\ voucher\ benefits|our\ monthly\ korfball\ voucher\ benefit|our\ monthly\ korfball\ voucher\ benefits|korfball\ voucher\ benefits\ of\ \$75|weekly\ korfball\ voucher\ benefits\ package|korfball\ voucher\ benefit\ for\ casual\ staff|korfball\ voucher\ benefits\ for\ casual\ staff|korfball\ voucher\ benefit\ for\ agency\ staff|korfball\ voucher\ benefits\ for\ agency\ staff|korfball\ voucher\ benefit\ for\ associates|korfball\ voucher\ benefits\ for\ associates|korfball\ voucher\ benefit\ for\ consultants|korfball\ voucher\ benefits\ for\ consultants|korfball\ voucher\ benefit\ for\ bar\ staff|korfball\ voucher\ benefits\ for\ bar\ staff|korfball\ voucher\ benefit\ for\ leadership|korfball\ voucher\ benefits\ for\ leadership|korfball\ voucher\ benefit\ for\ supervisors|korfball\ voucher\ benefits\ for\ supervisors|korfball\ voucher\ benefit\ of\ 200\ dollars|korfball\ voucher\ benefits\ of\ 200\ dollars|korfball\ voucher\ benefit\ for\ employees\ only|korfball\ voucher\ benefits\ for\ employees\ only|korfball\ voucher\ benefit\ up\ to\ \$50|korfball\ voucher\ benefits\ up\ to\ \$50|korfball\ voucher\ benefit\ \$50|korfball\ voucher\ benefits\ \$50|korfball\ voucher\ benefit\ \-\ free|korfball\ voucher\ benefits\ \-\ free|korfball\ voucher\ benefit\ starting\ now|korfball\ voucher\ benefits\ starting\ now|unlimited\ korfball\ voucher\ benefit|unlimited\ korfball\ voucher\ benefits|unlimited\ korfball\ voucher\ benefit\ program|full\ korfball\ voucher\ benefit|full\ korfball\ voucher\ benefits|full\ korfball\ voucher\ benefit\ program|comprehensive\ korfball\ voucher\ benefit|comprehensive\ korfball\ voucher\ benefits|comprehensive\ korfball\ voucher\ benefit\ program|onsite\ korfball\ voucher\ benefit|onsite\ korfball\ voucher\ benefits|onsite\ korfball\ voucher\ benefit\ program|on\-site\ korfball\ voucher\ benefit|on\-site\ korfball\ voucher\ benefits|on\-site\ korfball\ voucher\ benefit\ program|korfball\ voucher\ benefit\ programme|korfball\ voucher\ benefits\ programme|korfball\ voucher\ benefit\ programmes|korfball\ voucher\ benefit\ \(annual\)|korfball\ voucher\ benefits\ \(annual\)|korfball\ voucher\ benefit\ covered|korfball\ voucher\ benefits\ covered|korfball\ voucher\ benefit\ upon\ joining|korfball\ voucher\ benefits\ upon\ joining|korfball\ voucher\ benefit\ on\ joining|korfball\ voucher\ benefit\ when\ you\ join|korfball\ voucher\ benefit\ program:|korfball\ voucher\ benefit\ program\?|korfball\ voucher\ benefits\ program:|\*\*korfball\ voucher\ benefit\ program\*\*|\*korfball\ voucher\ benefit\ program\*|korfball\ voucher\ benefit\ deals|korfball\ voucher\ benefit\ offers|korfball\ voucher\ benefits\ deals|korfball\ voucher\ benefits\ offers|korfball\ voucher\ benefit\ included\?|korfball\ voucher\ benefits\ included\?|korfball\ voucher\ benefit\ guaranteed|korfball\ voucher\ benefits\ guaranteed|korfball\ voucher\ benefit\ on\ us|korfball\ voucher\ benefits\ on\ us|korfball\ voucher\ benefit\ too|korfball\ voucher\ benefits\ too|korfball\ voucher\ benefit\ in\ pay|korfball\ voucher\ benefits\ in\ pay|korfball\ voucher\ benefit\ \(level\ 2\)|korfball\ voucher\ benefits\ \(level\ 2\)|korfball\ voucher\ benefit\ level\ 2|korfball\ voucher\ benefits\ level\ 2|korfball\ voucher\ benefit\ \(level\ 3\)|korfball\ voucher\ benefit\ level\ 3)[.!)]?$/.test(x));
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
