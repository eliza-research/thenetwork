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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:strongman\ pass\ benefit|strongman\ pass\ benefit\ program|strongman\ pass\ provided\ benefit|strongman\ pass\ allowance\ benefit|strongman\ pass\ stipend\ benefit|strongman\ pass\ coverage\ benefit|strongman\ pass\ perk\ benefit\ program|strongman\ pass\ access\ benefit\ program|strongman\ pass\ benefit\ provided|employee\ strongman\ pass\ benefit|strongman\ pass\ benefit\ program\ provided|strongman\ pass\ benefits|strongman\ pass\ benefit\ included|strongman\ pass\ benefit\ package|includes\ strongman\ pass\ benefit|free\ strongman\ pass\ benefit|strongman\ pass\ benefit\-program|strongman\-pass\ benefit\-program|strongman\ pass\ benefit\ plan|strongman\ pass\ benefit\ offered|strongman\ pass\ benefits\ program|strongman\ pass\-benefit|strongman\-pass\ benefit|strongman\-pass\-benefit|strongman\ pass\-benefit\ program|strongman\ pass\ benefits\ package|employee\ strongman\ pass\ benefits|strongman\ pass\ benefits\ included|strongman\-pass\ benefits|strongman\ pass\ benefits\ plan|strongman\ pass\ benefits\ offered|includes\ strongman\ pass\ benefits|free\ strongman\ pass\ benefits|a\ strongman\ pass\ benefit|the\ strongman\ pass\ benefit|\(strongman\ pass\ benefit\)|strongman\ pass\ benefit\?|strongman\ pass\ benefit:|strongman\ pass\ benefits\ program\ provided|strongman–pass\ benefit|a\ strongman\ pass\ benefits|the\ strongman\ pass\ benefits|free\ strongman\ pass\ benefits\ program|includes\ strongman\ pass\ benefit\ program|free\ strongman\ pass\ benefit\ program|strongman\ pass\ benefit\ available|strongman\ pass\ benefits\ available|employee\ strongman\ pass\ benefits\ program|our\ strongman\ pass\ benefit|with\ strongman\ pass\ benefit|strongman\ pass–benefit|strongman\ pass\ benefit\ for\ employees|strongman\ pass\ benefits\ for\ employees|strongman\ pass\ benefit\ for\ all\ employees|strongman\ pass\ benefit\ for\ staff|strongman\ pass\ benefits\ for\ staff|strongman\ pass\ benefit\ for\ all\ staff|strongman\ pass\ benefits\ for\ all\ staff|strongman—pass\ benefit|strongman\ pass—benefit|strongman—pass\ benefits|strongman\ pass—benefits|strongman–pass\ benefits|strongman\ pass–benefits|strongman\ pass\-benefits|strongman\-pass\-benefits|strongman\ pass\-benefits\ program|strongman\-pass\ benefits\ program|strongman\ pass\ benefits\ for\ all\ employees|strongman\-pass\ benefit\ program|strongman\-pass\ benefit\ plan|strongman\-pass\ benefits\ plan|strongman\ pass\ benefit\ programs|strongman\ pass\ benefits\ programs|strongman\ pass\ benefits\-program|strongman–pass\ benefit\ program|strongman—pass\ benefit\ program|a\ strongman\ pass\ benefit\ program|the\ strongman\ pass\ benefit\ program|a\ strongman\ pass\ benefits\ program|strongman–pass–benefit|strongman–pass–benefits|strongman—pass—benefit|strongman\ pass\ benefit\ for\ team|strongman\ pass\ benefits\ for\ team|strongman\ pass\ benefit\ for\ the\ team|strongman\ pass\ benefits\ for\ the\ team|including\ strongman\ pass\ benefit|including\ strongman\ pass\ benefits|includes\ a\ strongman\ pass\ benefit|includes\ the\ strongman\ pass\ benefit|including\ a\ strongman\ pass\ benefit|including\ the\ strongman\ pass\ benefit|your\ strongman\ pass\ benefit|strongman\ pass\ benefit\ packages|strongman\ pass\ benefit\ plans|strongman\ pass\ benefits\ packages|strongman\ pass\ benefits\ plans|strongman\ pass\ benefit\ for\ everyone|strongman\ pass\ benefits\ for\ everyone|strongman\ pass\ benefit\ for\ members|strongman\ pass\ benefit\ for\ workers|strongman—pass—benefits|strongman\ pass\ benefit\ for\ team\ members|strongman\ pass\ benefits\ for\ team\ members|strongman\ pass\ benefit\ for\ colleagues|strongman\ pass\ benefits\ for\ colleagues|strongman\ pass\ benefit\ for\ teammates|strongman\ pass\ benefits\ for\ teammates|strongman\ pass\ benefits\ for\ workers|strongman\ pass\ benefit\ for\ all\ workers|strongman\ pass\ benefit\ for\ personnel|strongman\ pass\ benefits\ for\ personnel|strongman\ pass\ benefits\ for\ all\ workers|strongman\ pass\ benefit\ for\ all\ teammates|strongman\ pass\ benefit\ for\ all\ personnel|strongman\ pass\ benefits\ for\ all\ members|strongman\ pass\ benefit\ for\ all\ members|strongman\ pass\ benefit\ program\ for\ employees|strongman\ pass\ benefits\ program\ for\ employees|strongman\ pass\ benefit\ plan\ for\ staff|strongman\ pass\ benefits\ plan\ for\ staff|strongman\ pass\ benefit\ program\ for\ staff|strongman\ pass\ benefit\ plan\ for\ employees|strongman\ pass\ benefits\ program\ for\ staff|strongman\ pass\ benefits\ plan\ for\ employees|strongman\ pass\ benefit\ for\ our\ staff|strongman\ pass\ benefits\ for\ our\ staff|strongman\ pass\ benefit\ for\ our\ team|strongman\ pass\ benefits\ for\ our\ team|strongman\ pass\ benefit\ for\ our\ employees|employee\ strongman\ pass\ benefit\ program|employee\ strongman\ pass\ benefit\ plan|employees\ strongman\ pass\ benefit\ program|staff\ strongman\ pass\ benefit\ program|monthly\ strongman\ pass\ benefit|monthly\ strongman\ pass\ benefits|monthly\ strongman\ pass\ benefit\ program|monthly\ strongman\ pass\ benefits\ program|monthly\ strongman\ pass\ benefit\ plan|monthly\ strongman\ pass\ benefits\ plan|free\ strongman\ pass\ benefit\ plan|free\ strongman\ pass\ benefits\ plan|strongman\ pass\ benefit\ plan\ provided|strongman\ pass\ benefits\ plan\ provided|strongman\ pass\ benefit\ package\ provided|our\ strongman\ pass\ benefits|strongman\-pass\ benefit\ for\ staff|strongman\-pass\ benefits\ for\ staff|strongman\-pass\ benefit\ for\ employees|strongman\-pass\ benefit\ for\ team|strongman\-pass\ benefit\ for\ all\ employees|strongman\-pass\ benefit\ for\ all\ staff|strongman\ pass\ benefit\ for\ contractors|strongman\ pass\ benefits\ for\ contractors|strongman\ pass\ benefit\ scheme|strongman\ pass\ benefits\ scheme|a\ strongman\-pass\-benefit|a\ strongman\-pass\ benefit|a\ strongman\ pass\-benefit|the\ strongman\-pass\-benefit|the\ strongman\-pass\ benefits|the\ strongman\ pass\-benefits|the\ strongman\-pass\-benefits|strongman\-pass\ benefits\ programs|strongman\-pass\-benefits\ programs|strongman\ pass\-benefits\ programs|annual\ strongman\ pass\ benefit|annual\ strongman\ pass\ benefits|annual\ strongman\ pass\ benefit\ program|annual\ strongman\ pass\ benefit\ plan|strongman\ pass\ benefit\ for\ interns|strongman\ pass\ benefits\ for\ interns|strongman\ pass\ benefit\ program\ for\ interns|generous\ strongman\ pass\ benefit|generous\ strongman\ pass\ benefits|strongman\ pass\ benefit\ for\ you|strongman\ pass\ benefits\ for\ you|with\ a\ strongman\ pass\ benefit|with\ a\ strongman\ pass\ benefits|strongman\ pass\ benefit\ program\ for\ team|strongman\ pass\ benefits\ program\ for\ team|strongman\ pass\ benefit\ plan\ for\ team|strongman\ pass\ benefits\ plan\ for\ team|strongman\ pass\ benefit\ program\ for\ the\ team|strongman\ pass\ benefit\ plan\ for\ the\ team|strongman\ pass\ benefit\ program\ for\ our\ team|strongman\ pass\ benefit\ plan\ for\ our\ team|strongman\ pass\ benefit\ package\ for\ team|strongman\ pass\ benefits\ package\ for\ team|strongman\ pass\ benefit\ programs\ for\ team|strongman\ pass\ benefit\ plans\ for\ team|strongman\ pass\ benefit\ for\ new\ hires|strongman\ pass\ benefits\ for\ new\ hires|strongman\ pass\ benefit\ program\ for\ new\ hires|quarterly\ strongman\ pass\ benefit|quarterly\ strongman\ pass\ benefits|quarterly\ strongman\ pass\ benefit\ program|quarterly\ strongman\ pass\ benefit\ plan|strongman\ passs\ benefit|strongman\ passs\ benefits|strongman\ pass\ benefit\ monthly|strongman\ pass\ benefits\ monthly|wellness\ strongman\ pass\ benefit|strongman\ pass\ benefit\.\.\.|strongman\ pass\ benefit\ program\ for\ all\ employees|strongman\ pass\ benefit\ plan\ for\ all\ staff|strongman\ pass\ benefit\ package\ for\ employees|strongman\ pass\ benefit\ program\ for\ contractors|strongman\ pass\ benefit\ scheme\ for\ employees|strongman\ pass\ benefit\ for\ all\ team\ members|strongman\ pass\ benefit\ available\ for\ employees|strongman\ pass\ benefit\ included\ for\ staff|strongman\ pass\ benefit\ stipend|strongman\ pass\ benefit\ of\ \$100|strongman\ pass\ benefits\ program\ for\ all\ employees|strongman\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ strongman\ pass\ benefit|free\ monthly\ strongman\ pass\ benefits|monthly\ free\ strongman\ pass\ benefit|free\ weekly\ strongman\ pass\ benefit|free\ annual\ strongman\ pass\ benefit|free\ quarterly\ strongman\ pass\ benefit|weekly\ strongman\ pass\ benefit|weekly\ strongman\ pass\ benefits|daily\ strongman\ pass\ benefit|daily\ strongman\ pass\ benefits|generous\ strongman\ pass\ benefit\ program|generous\ strongman\ pass\ benefits\ program|generous\ strongman\ pass\ benefit\ plan|generous\ strongman\ pass\ benefit\ package|monthly\ strongman\ pass\ benefit\ package|monthly\ strongman\ pass\ benefits\ package|annual\ strongman\ pass\ benefit\ package|quarterly\ strongman\ pass\ benefit\ package|weekly\ strongman\ pass\ benefit\ package|monthly\ strongman\ pass\ stipend\ benefit|strongman\ pass\ benefit\ entitlement|strongman\ pass\ benefits\ entitlement|strongman\ pass\ benefit\ offer|strongman\ pass\ benefits\ offer|strongman\ pass\ benefit\ perk|strongman\ pass\ benefits\ perk|strongman\ pass\ benefit\ available\ for\ staff|strongman\ pass\ benefit\ \(included\)|strongman\ pass\ benefits\ \(included\)|free\ strongman\ pass\ benefit\ for\ staff|free\ strongman\ pass\ benefits\ for\ staff|free\ strongman\ pass\ benefit\ for\ employees|free\ strongman\ pass\ benefits\ for\ employees|free\ strongman\ pass\ benefit\ for\ team|free\ strongman\ pass\ benefit\ for\ all\ staff|free\ strongman\ pass\ benefit\ for\ our\ staff|free\ strongman\ pass\ benefit\ for\ our\ team|our\ strongman\ pass\ benefit\ program|our\ strongman\ pass\ benefits\ program|our\ strongman\ pass\ benefit\ plan|our\ strongman\ pass\ benefits\ plan|our\ strongman\ pass\ benefit\ package|our\ strongman\ pass\ benefits\ package|your\ strongman\ pass\ benefit\ program|your\ strongman\ pass\ benefit\ plan|strongman\ pass\ benefit\ for\ remote\ staff|strongman\ pass\ benefits\ for\ remote\ staff|strongman\ pass\ benefit\ for\ remote\ employees|strongman\ pass\ benefits\ for\ remote\ employees|strongman\ pass\ benefit\ for\ remote\ team|strongman\ pass\ benefit\ for\ remote\ workers|strongman\ pass\ benefit\ for\ remote\ team\ members|remote\ strongman\ pass\ benefit|remote\ strongman\ pass\ benefits|remote\ strongman\ pass\ benefit\ program|strongman\ pass\ benefit\ for\ hybrid\ staff|strongman\ pass\ benefit\ for\ hybrid\ employees|hybrid\ strongman\ pass\ benefit|strongman\ pass\ benefit\ for\ on\-site\ staff|staff\ strongman\ pass\ benefit|staff\ strongman\ pass\ benefits|strongman\ pass\ benefit\ schemes|strongman\ pass\ benefits\ schemes|strongman\ pass\ benefit\ of\ \$50|strongman\ pass\ benefits\ of\ \$50|strongman\ pass\ benefit\ of\ \$25|strongman\ pass\ benefit\ of\ \$200|monthly\ free\ strongman\ pass\ benefits|free\ monthly\ strongman\ pass\ benefit\ program|with\ strongman\ pass\ benefits|with\ the\ strongman\ pass\ benefit|with\ the\ strongman\ pass\ benefits|our\ strongman\ pass\ benefit\ for\ staff|our\ strongman\ pass\ benefits\ for\ staff|our\ strongman\ pass\ benefit\ for\ employees|our\ strongman\ pass\ benefit\ for\ team|your\ strongman\ pass\ benefit\ for\ staff|strongman\ pass\ benefits\ provided|strongman\ pass\ benefit\ provided\ for\ staff|weekly\ strongman\ pass\ benefit\ program|weekly\ strongman\ pass\ benefits\ program|weekly\ strongman\ pass\ benefit\ plan|daily\ strongman\ pass\ benefit\ program|strongman\ pass\ benefit\ for\ part\-timers|strongman\ pass\ benefits\ for\ part\-timers|strongman\ pass\ benefit\ for\ part\-time\ staff|strongman\ pass\ benefit\ for\ full\-time\ staff|complimentary\ strongman\ pass\ benefit|complimentary\ strongman\ pass\ benefits|strongman\ pass\ benefit\ for\ vendors|strongman\ pass\ benefits\ for\ vendors|strongman\ pass\ benefit\ onsite|strongman\ pass\ benefits\ onsite|strongman\ pass\ benefit\ on\-site|strongman\ pass\ benefit\ for\ seasonal\ staff|strongman\ pass\ benefits\ for\ seasonal\ staff|strongman\ pass\ benefit\ for\ temporary\ staff|strongman\ pass\ benefits\ for\ temporary\ staff|strongman\ pass\ benefit\ for\ contract\ staff|strongman\ pass\ benefits\ for\ contract\ staff|strongman\ pass\ benefits\ for\ on\-site\ staff|strongman\ pass\ benefits\ for\ on\-site\ employees|strongman\ pass\ benefits\ for\ hybrid\ staff|strongman\ pass\ benefits\ for\ hybrid\ employees|strongman\ pass\ benefit\ for\ hybrid\ team|strongman\ pass\ benefits\ for\ hybrid\ team|strongman\ pass\ benefits\ for\ remote\ workers|strongman\ pass\ benefit\ for\ on\-site\ team|strongman\ pass\ benefits\ for\ on\-site\ team|strongman\ pass\ benefit\ for\ on\-site\ workers|strongman\ pass\ benefits\ for\ on\-site\ workers|strongman\ pass\ benefit\ included\ for\ everyone|strongman\ pass\ benefits\ included\ for\ everyone|strongman\ pass\ benefit\ \(free\)|strongman\ pass\ benefits\ \(free\)|strongman\ pass\ benefit\ for\ seasonal\ employees|strongman\ pass\ benefit\ for\ temporary\ employees|seasonal\ strongman\ pass\ benefit|temporary\ strongman\ pass\ benefit|strongman\ pass\ benefit\ for\ seasonal\ workers|strongman\ pass\ benefits\ for\ seasonal\ workers|strongman\ pass\ benefit\ for\ contract\ workers|strongman\ pass\ benefits\ for\ contract\ workers|strongman\ pass\ benefit\ for\ hybrid\ workers|strongman\ pass\ benefits\ for\ hybrid\ workers|strongman\ pass\ benefit\ options|strongman\ pass\ benefits\ options|strongman\ pass\ benefit\ option|strongman\ pass\ benefit\ for\ volunteers|strongman\ pass\ benefits\ for\ volunteers|strongman\ pass\ benefits\?|strongman\ pass\ benefits:|strongman\ pass\ benefits\.|strongman\ pass\ benefits!|strongman\ pass\ benefits\)|strongman\ pass\ benefit\ included\ for\ all|employees\ strongman\ pass\ benefit|employees\ strongman\ pass\ benefits|a\ strongman\ pass\ benefit\ for\ employees|a\ strongman\ pass\ benefit\ for\ staff|the\ strongman\ pass\ benefit\ for\ employees|the\ strongman\ pass\ benefit\ for\ staff|strongman\ pass\ benefit\ for\ the\ whole\ team|strongman\ pass\ benefits\ for\ the\ whole\ team|strongman\ pass\ benefit\ for\ everybody|strongman\ pass\ benefits\ for\ everybody|paid\ strongman\ pass\ benefit|paid\ strongman\ pass\ benefits|strongman\ pass\ benefit\ reimbursement|strongman\ pass\ benefits\ reimbursement|strongman\ pass\ benefit\ for\ new\ staff|strongman\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ strongman\ pass\ benefit|includes\ generous\ strongman\ pass\ benefit|strongman\ pass\ benefit\ for\ new\ employees|strongman\ pass\ benefits\ for\ new\ employees|strongman\ pass\ benefit\ for\ all|strongman\ pass\ benefits\ for\ all|strongman\ pass\ benefit\ for\ the\ staff|strongman\ pass\ benefits\ for\ the\ staff|strongman\ pass\ benefit\ for\ the\ employees|strongman\ pass\ benefits\ for\ the\ employees|strongman\ pass\ benefit\ for\ people|strongman\ pass\ benefits\ for\ people|strongman\ pass\ benefit\ for\ the\ office|strongman\ pass\ benefits\ for\ the\ office|offers\ strongman\ pass\ benefit|offers\ strongman\ pass\ benefits|strongman\ pass\ benefit\ at\ no\ cost|strongman\ pass\ benefits\ at\ no\ cost|strongman\ pass\ benefit\ annually|strongman\ pass\ benefits\ annually|strongman\ pass\ benefit\ yearly|strongman\ pass\ benefits\ yearly|strongman\ pass\ benefit\ for\ staff\ members|strongman\ pass\ benefits\ for\ staff\ members|strongman\ pass\ benefit\ of\ \$75|strongman\ pass\ benefit\ of\ \$150|strongman\ pass\ benefit\ of\ \$1000|yearly\ strongman\ pass\ benefit|yearly\ strongman\ pass\ benefits|we\ offer\ a\ strongman\ pass\ benefit|we\ offer\ strongman\ pass\ benefit|strongman\ pass\ benefit\ applies|strongman\ pass\ benefits\ apply|strongman\ pass\ benefit\ eligibility|strongman\ pass\ benefits\ eligibility|strongman\ pass\ benefit\ for\ freelancers|strongman\ pass\ benefits\ for\ freelancers|strongman\ pass\ benefit\ for\ gig\ workers|strongman\ pass\ benefit\ for\ shift\ workers|strongman\ pass\ benefit\ for\ night\ staff|strongman\ pass\ benefit\ for\ weekend\ staff|strongman\ pass\ benefit\ for\ hourly\ staff|strongman\ pass\ benefit\ for\ managers|strongman\ pass\ benefit\ for\ directors|strongman\ pass\ benefit\ for\ drivers|strongman\ pass\ benefit\ for\ nurses|strongman\ pass\ benefit\ for\ trainees|strongman\ pass\ benefit\ for\ part\-time\ workers|strongman\ pass\ benefits\ for\ part\-time\ workers|strongman\ pass\ benefit\ for\ full\-time\ workers|strongman\ pass\ benefits\ for\ full\-time\ workers|strongman\ pass\ benefit\ for\ our\ contractors|strongman\ pass\ benefits\ for\ our\ contractors|strongman\ pass\ benefit\ of\ \$250|strongman\ pass\ benefit\ of\ \$300|strongman\ pass\ benefit\ worth\ \$100|strongman\ pass\ benefit\ worth\ \$500|strongman\ pass\ benefit\ up\ to\ \$100|strongman\ pass\ benefits\ up\ to\ \$100|strongman\ pass\ benefit\ \(monthly\)|strongman\ pass\ benefits\ \(monthly\)|strongman\ pass\ benefit\ \(remote\)|strongman\ pass\ benefit\ \(for\ employees\)|strongman\ pass\ benefit\ subsidy|strongman\ pass\ benefit\ discount|strongman\ pass\ benefit\ voucher|subsidized\ strongman\ pass\ benefit|subsidized\ strongman\ pass\ benefits|company\ strongman\ pass\ benefit|company\ strongman\ pass\ benefits|strongman\ pass\ benefit\ –\ program|strongman\ pass\ benefit\ –\ included|strongman\ pass\ benefit!!|strongman\ pass\ benefits!!|strongman\ pass\ benefit!\?|strongman\ pass\ benefit\ for\ students|strongman\ pass\ benefits\ for\ students|strongman\ pass\ benefit\ for\ learners|strongman\ pass\ benefits\ for\ learners|strongman\ pass\ benefit\ for\ pupils|strongman\ pass\ benefit\ for\ teachers|strongman\ pass\ benefit\ for\ parents|strongman\ pass\ benefit\ for\ graduates|strongman\ pass\ benefit\ for\ alumni|strongman\ pass\ benefit\ for\ a\ student|student\ strongman\ pass\ benefit|student\ strongman\ pass\ benefits|strongman\ pass\ benefit\ credit|strongman\ pass\ benefits\ credit|strongman\ pass\ benefit\ credits|strongman\ pass\ benefit\ worth\ \$250|strongman\ pass\ benefits\ worth\ \$250|strongman\ pass\ benefit\ worth\ \$50|strongman\ pass\ benefit\ worth\ \$200|strongman\ pass\ benefit\ worth\ \$75|strongman\ pass\ benefit\ worth\ \$150|strongman\ pass\ benefit\ of\ \$500|strongman\ pass\ benefits\ of\ \$500|strongman\ pass\ benefit\ up\ to\ \$250|strongman\ pass\ benefits\ up\ to\ \$250|strongman\ pass\ benefit\ allowance|strongman\ pass\ benefits\ allowance|strongman\ pass\ benefit\ cashback|strongman\ pass\ benefit\ rebate|strongman\ pass\ benefit\ refund|strongman\ pass\ benefit\-programs|strongman\ pass\ benefits\-programs|strongman\ pass\ benefit\-plans|strongman\ pass\ benefit\-packages|strongman\ pass\ benefit–program|strongman\ pass\ benefit–programs|strongman\ pass\ benefit–plan|strongman\ pass\ benefit–plans|strongman\ pass\ benefit–package|strongman\ pass\ benefit–packages|strongman\ pass\ benefits–program|strongman\ pass\ benefits–programs|strongman\ pass\ benefit—program|strongman\ pass\ benefit—programs|strongman\ pass\ benefit—plan|strongman\ pass\ benefit—package|strongman\ pass\ benefit\ \(staff\)|strongman\ pass\ benefits\ \(staff\)|strongman\ pass\ benefit\ \(employees\)|strongman\ pass\ benefit\ \(team\)|strongman\ pass\ benefit\ \(all\ staff\)|strongman\ pass\ benefit\ \(everyone\)|strongman\ pass\ benefit\ \(for\ staff\)|no\ strongman\ pass\ benefit|no\ strongman\ pass\ benefits|strongman\ pass\ benefit\ policy|strongman\ pass\ benefits\ policy|strongman\ pass\ benefit\ policies|strongman\ pass\ benefits–plan|strongman\ pass\ benefits–plans|strongman\ pass\ benefits–package|strongman\ pass\ benefits–packages|strongman\ pass\ benefits—program|strongman\ pass\ benefits—programs|strongman\ pass\ benefits—plan|strongman\ pass\ benefits—plans|strongman\ pass\ benefits—package|strongman\ pass\ benefits—packages|strongman\ pass\ benefit—plans|strongman\ pass\ benefit—packages|strongman\ pass\ benefit\-perk|strongman\ pass\ benefit\-perks|strongman\ pass\ benefits\-perk|strongman\ pass\ benefit\-scheme|strongman\ pass\ benefit\-schemes|strongman\ pass\ benefit\-option|strongman\ pass\ benefit\-options|strongman\ pass\ benefit\-policy|strongman\ pass\ benefit\-policies|strongman\ pass\ benefit\-entitlement|strongman\ pass\ benefit\-reimbursement|strongman\ pass\ benefit\-stipend|strongman\ pass\ benefit\-allowance|a\ strongman\ pass\ benefit\ plan|a\ strongman\ pass\ benefit\ plans|a\ strongman\ pass\ benefit\ package|a\ strongman\ pass\ benefit\ packages|a\ strongman\ pass\ benefits\ plan|a\ strongman\ pass\ benefits\ package|a\ strongman\ pass\ benefit\ perk|a\ strongman\ pass\ benefit\ scheme|a\ strongman\ pass\ benefit\ policy|the\ strongman\ pass\ benefit\ plan|the\ strongman\ pass\ benefit\ package|the\ strongman\ pass\ benefits\ plan|the\ strongman\ pass\ benefits\ package|the\ strongman\ pass\ benefit\ perk|the\ strongman\ pass\ benefit\ scheme|strongman\ pass\ benefit\ today|strongman\ pass\ benefits\ today|strongman\ pass\ benefit\ now|strongman\ pass\ benefits\ now|strongman\ pass\ benefit\ plan\ today|strongman\ pass\ benefit\ program\ today|strongman\ pass\ benefit\ of\ \$400|strongman\ pass\ benefits\ of\ \$400|strongman\ pass\ benefit\ worth\ \$400|strongman\ pass\ benefits\ worth\ \$400|strongman\ pass\ benefit\ up\ to\ \$400|strongman\ pass\ benefits\ up\ to\ \$400|strongman\ pass\ benefit\ of\ \$600|strongman\ pass\ benefits\ of\ \$600|strongman\ pass\ benefit\ worth\ \$600|strongman\ pass\ benefits\ worth\ \$600|strongman\ pass\ benefit\ up\ to\ \$600|strongman\ pass\ benefits\ up\ to\ \$600|strongman\ pass\ benefit\ of\ \$800|strongman\ pass\ benefits\ of\ \$800|strongman\ pass\ benefit\ worth\ \$800|strongman\ pass\ benefits\ worth\ \$800|strongman\ pass\ benefit\ up\ to\ \$800|strongman\ pass\ benefits\ up\ to\ \$800|strongman\ pass\ benefit\ for\ dads|strongman\ pass\ benefits\ for\ dads|strongman\ pass\ benefit\ for\ fathers|strongman\ pass\ benefits\ for\ fathers|strongman\ pass\ benefits\ for\ parents|strongman\ pass\ benefit\ for\ crew|strongman\ pass\ benefits\ for\ crew|strongman\ pass\ benefit\ for\ aides|strongman\ pass\ benefits\ for\ aides|strongman\ pass\ benefit\ for\ temps|strongman\ pass\ benefits\ for\ temps|strongman\ pass\ benefit\ for\ helpers|strongman\ pass\ benefits\ for\ helpers|strongman\ pass\ benefit\ for\ apprentices|strongman\ pass\ benefits\ for\ apprentices|strongman\ pass\ benefit\ for\ applicants|strongman\ pass\ benefits\ for\ applicants|strongman\ pass\ benefit\ for\ candidates|strongman\ pass\ benefits\ for\ candidates|strongman\ pass\ benefit\ for\ executives|strongman\ pass\ benefits\ for\ executives|strongman\ pass\ benefit\ bonus|strongman\ pass\ benefits\ bonus|strongman\ pass\ benefit\ grant|strongman\ pass\ benefits\ grant|strongman\ pass\ benefit\ points|strongman\ pass\ benefits\ points|strongman\ pass\ benefit\ reward|strongman\ pass\ benefits\ reward|strongman\ pass\ benefit\ coverage|strongman\ pass\ benefits\ coverage|strongman\ pass\ benefit\ fund|strongman\ pass\ benefits\ fund|strongman\ pass\ benefit\ support|strongman\ pass\ benefits\ support|additional\ strongman\ pass\ benefit|additional\ strongman\ pass\ benefits|extra\ strongman\ pass\ benefit|extra\ strongman\ pass\ benefits|strongman\ pass\ benefit\ \$400|strongman\ pass\ benefits\ \$400|strongman\ pass\ benefit\ \$600|strongman\ pass\ benefits\ \$600|strongman\ pass\ benefit\ \$800|strongman\ pass\ benefits\ \$800|strongman\ pass\ benefit\ \$900|strongman\ pass\ benefits\ \$900|strongman\ pass\ benefit\ of\ \$900|strongman\ pass\ benefits\ of\ \$900|strongman\ pass\ benefit\ worth\ \$900|strongman\ pass\ benefits\ worth\ \$900|strongman\ pass\ benefit\ up\ to\ \$900|strongman\ pass\ benefits\ up\ to\ \$900|strongman\ pass\ benefit\ for\ moms|strongman\ pass\ benefits\ for\ moms|strongman\ pass\ benefit\ for\ mothers|strongman\ pass\ benefits\ for\ mothers|strongman\ pass\ benefit\ for\ kids|strongman\ pass\ benefits\ for\ kids|strongman\ pass\ benefit\ for\ children|strongman\ pass\ benefits\ for\ children|strongman\ pass\ benefit\ for\ seniors|strongman\ pass\ benefits\ for\ seniors|strongman\ pass\ benefit\ for\ retirees|strongman\ pass\ benefits\ for\ retirees|strongman\ pass\ benefit\ for\ veterans|strongman\ pass\ benefits\ for\ veterans|strongman\ pass\ benefit\ for\ spouses|strongman\ pass\ benefits\ for\ spouses|strongman\ pass\ benefit\ for\ partners|strongman\ pass\ benefits\ for\ partners|strongman\ pass\ benefit\ for\ families|strongman\ pass\ benefits\ for\ families|strongman\ pass\ benefit\ for\ dependents|strongman\ pass\ benefits\ for\ dependents|strongman\ pass\ benefit\ card|strongman\ pass\ benefits\ card|strongman\ pass\ benefit\ pass|strongman\ pass\ benefits\ pass|strongman\ pass\ benefit\ access|strongman\ pass\ benefits\ access|strongman\ pass\ benefit\ entry|strongman\ pass\ benefits\ entry|strongman\ pass\ benefit\ \$1000|strongman\ pass\ benefits\ \$1000|strongman\ pass\ benefit\ worth\ \$1000|strongman\ pass\ benefits\ worth\ \$1000|strongman\ pass\ benefit\ up\ to\ \$1000|strongman\ pass\ benefits\ up\ to\ \$1000|strongman\ pass\ benefit\ \$125|strongman\ pass\ benefits\ \$125|strongman\ pass\ benefit\ \$175|strongman\ pass\ benefits\ \$175|strongman\ pass\ benefit\ for\ grandparents|strongman\ pass\ benefits\ for\ grandparents|strongman\ pass\ benefit\ for\ toddlers|strongman\ pass\ benefits\ for\ toddlers|strongman\ pass\ benefit\ for\ infants|strongman\ pass\ benefits\ for\ infants|strongman\ pass\ benefit\ for\ babies|strongman\ pass\ benefits\ for\ babies|strongman\ pass\ benefit\ for\ teens|strongman\ pass\ benefits\ for\ teens|strongman\ pass\ benefit\ for\ teenagers|strongman\ pass\ benefits\ for\ teenagers|strongman\ pass\ benefit\ for\ adults|strongman\ pass\ benefits\ for\ adults|strongman\ pass\ benefit\ for\ women|strongman\ pass\ benefits\ for\ women|strongman\ pass\ benefit\ for\ men|strongman\ pass\ benefits\ for\ men|strongman\ pass\ benefit\ for\ girls|strongman\ pass\ benefits\ for\ girls|strongman\ pass\ benefit\ for\ boys|strongman\ pass\ benefits\ for\ boys|strongman\ pass\ benefit\ ticket|strongman\ pass\ benefits\ ticket|strongman\ pass\ benefits\ voucher|strongman\ pass\ benefit\ membership|strongman\ pass\ benefits\ membership|strongman\ pass\ benefit\ subscription|strongman\ pass\ benefits\ subscription|strongman\ pass\ benefit\ \$1500|strongman\ pass\ benefits\ \$1500|strongman\ pass\ benefit\ worth\ \$1500|strongman\ pass\ benefits\ worth\ \$1500|strongman\ pass\ benefit\ up\ to\ \$1500|strongman\ pass\ benefits\ up\ to\ \$1500|strongman\ pass\ benefit\ \$225|strongman\ pass\ benefits\ \$225|strongman\ pass\ benefit\ \$275|strongman\ pass\ benefits\ \$275|strongman\ pass\ benefit\ is\ included|strongman\ pass\ benefits\ are\ included|strongman\ pass\ benefit\ is\ provided|strongman\ pass\ benefits\ are\ provided|strongman\ pass\ benefit\ \-\ included|strongman\ pass\ benefits\ \-\ included|strongman\ pass\ benefit\ \-\ provided|strongman\ pass\ benefits\ \-\ provided|a\ monthly\ strongman\ pass\ benefit|a\ monthly\ strongman\ pass\ benefits|the\ monthly\ strongman\ pass\ benefit|strongman\ pass\ benefit\ per\ month|strongman\ pass\ benefits\ per\ month|strongman\ pass\ benefit\ per\ year|strongman\ pass\ benefits\ per\ year|strongman\ pass\ benefit\ \(worth\ \$100\)|strongman\ pass\ benefits\ \(worth\ \$100\)|strongman\ pass\ benefit\ \&\ more|strongman\ pass\ benefits\ \&\ more|strongman\ pass\ benefit\ from\ day\ one|strongman\ pass\ benefits\ from\ day\ one|strongman\ pass\ benefit\ for\ every\ employee|strongman\ pass\ benefits\ for\ every\ employee|strongman\ pass\ benefit\ for\ each\ employee|strongman\ pass\ benefits\ for\ each\ employee|strongman\ pass\ benefit\ for\ every\ worker|strongman\ pass\ benefits\ for\ every\ worker|strongman\ pass\ benefit\ for\ each\ worker|strongman\ pass\ benefits\ for\ each\ worker|strongman\ pass\ benefit\ for\ employee|strongman\ pass\ benefits\ for\ employee|strongman\ pass\ benefit\ for\ worker|strongman\ pass\ benefits\ for\ worker|strongman\ pass\ benefit\ for\ all\ the\ staff|strongman\ pass\ benefits\ for\ all\ the\ staff|strongman\ pass\ benefit\ for\ all\ the\ employees|strongman\ pass\ benefits\ for\ all\ the\ employees|strongman\ pass\ benefit\ perks|strongman\ pass\ benefits\ perks|strongman\ pass\ benefit\ weekly|strongman\ pass\ benefits\ weekly|strongman\ pass\ benefit\ \$700|strongman\ pass\ benefits\ \$700|strongman\ pass\ benefit\ \$500|strongman\ pass\ benefits\ \$500|strongman\ pass\ benefit\ worth\ \$950|strongman\ pass\ benefits\ worth\ \$950|strongman\ pass\ benefit\ worth\ \$700|strongman\ pass\ benefits\ worth\ \$700|strongman\ pass\ benefit\ up\ to\ \$700|strongman\ pass\ benefits\ up\ to\ \$700|strongman\ pass\ benefit\ for\ sons|strongman\ pass\ benefits\ for\ sons|strongman\ pass\ benefit\ for\ daughters|strongman\ pass\ benefits\ for\ daughters|strongman\ pass\ benefit\ for\ siblings|strongman\ pass\ benefits\ for\ siblings|strongman\ pass\ benefit\ for\ brothers|strongman\ pass\ benefits\ for\ brothers|strongman\ pass\ benefit\ for\ sisters|strongman\ pass\ benefits\ for\ sisters|strongman\ pass\ benefit\ for\ husbands|strongman\ pass\ benefits\ for\ husbands|strongman\ pass\ benefit\ for\ wives|strongman\ pass\ benefits\ for\ wives|strongman\ pass\ benefit\ for\ grandchildren|strongman\ pass\ benefits\ for\ grandchildren|strongman\ pass\ benefit\ for\ nieces|strongman\ pass\ benefits\ for\ nieces|strongman\ pass\ benefit\ for\ nephews|strongman\ pass\ benefits\ for\ nephews|strongman\ pass\ benefit\ for\ uncles|strongman\ pass\ benefits\ for\ uncles|strongman\ pass\ benefit\ for\ aunts|strongman\ pass\ benefits\ for\ aunts|strongman\ pass\ benefit\ for\ cousins|strongman\ pass\ benefits\ for\ cousins|strongman\ pass\ benefit\ wallet|strongman\ pass\ benefits\ wallet|strongman\ pass\ benefit\ gift|strongman\ pass\ benefits\ gift|strongman\ pass\ benefit\ coupon|strongman\ pass\ benefits\ coupon|strongman\ pass\ benefit\ deal|strongman\ pass\ benefits\ deal|strongman\ pass\ benefit\ credit\ card|strongman\ pass\ benefits\ credit\ card|strongman\ pass\ benefit\ gift\ card|strongman\ pass\ benefits\ gift\ card|strongman\ pass\ benefit\ \$2000|strongman\ pass\ benefits\ \$2000|strongman\ pass\ benefit\ worth\ \$2000|strongman\ pass\ benefits\ worth\ \$2000|strongman\ pass\ benefit\ up\ to\ \$2000|strongman\ pass\ benefits\ up\ to\ \$2000|strongman\ pass\ benefit\ \$325|strongman\ pass\ benefits\ \$325|strongman\ pass\ benefit\ \$375|strongman\ pass\ benefits\ \$375|strongman\ pass\ benefit…|strongman\ pass\ benefits…|strongman\ pass\ benefit\ …|strongman\ pass\ benefits\ …|strongman\ pass\ benefit\-|strongman\ pass\ benefits\-|strongman\ pass\ benefit\ \-|strongman\ pass\ benefits\ \-|strongman\ pass\ benefit–|strongman\ pass\ benefits–|strongman\ pass\ benefit—|strongman\ pass\ benefits—|strongman\ pass\ benefit\ wallet\ for\ employees|strongman\ pass\ benefits\ wallet\ for\ employees|strongman\ pass\ benefit\ wallet\ for\ staff|strongman\ pass\ benefits\ wallet\ for\ staff|strongman\ pass\ benefit\ for\ in\-laws|strongman\ pass\ benefits\ for\ in\-laws|strongman\ pass\ benefit\ for\ stepchildren|strongman\ pass\ benefits\ for\ stepchildren|strongman\ pass\ benefit\ for\ stepkids|strongman\ pass\ benefits\ for\ stepkids|strongman\ pass\ benefit\ for\ foster\ children|strongman\ pass\ benefits\ for\ foster\ children|strongman\ pass\ benefit\ for\ adopted\ children|strongman\ pass\ benefits\ for\ adopted\ children|strongman\ pass\ benefit\ for\ godchildren|strongman\ pass\ benefits\ for\ godchildren|strongman\ pass\ benefit\ for\ grandsons|strongman\ pass\ benefits\ for\ grandsons|strongman\ pass\ benefit\ for\ granddaughters|strongman\ pass\ benefits\ for\ granddaughters|strongman\ pass\ benefit\ for\ great\-grandchildren|strongman\ pass\ benefits\ for\ great\-grandchildren|strongman\ pass\ benefit\ for\ parents\-in\-law|strongman\ pass\ benefits\ for\ parents\-in\-law|strongman\ pass\ benefit\ for\ mothers\-in\-law|strongman\ pass\ benefits\ for\ mothers\-in\-law|strongman\ pass\ benefit\ for\ fathers\-in\-law|strongman\ pass\ benefits\ for\ fathers\-in\-law|strongman\ pass\ benefit\ for\ sisters\-in\-law|strongman\ pass\ benefits\ for\ sisters\-in\-law|strongman\ pass\ benefit\ for\ brothers\-in\-law|strongman\ pass\ benefits\ for\ brothers\-in\-law|strongman\ pass\ benefit\ check|strongman\ pass\ benefits\ check|strongman\ pass\ benefit\ payout|strongman\ pass\ benefits\ payout|strongman\ pass\ benefit\ app|strongman\ pass\ benefits\ app|strongman\ pass\ benefit\ portal|strongman\ pass\ benefits\ portal|strongman\ pass\ benefit\ account|strongman\ pass\ benefits\ account|strongman\ pass\ benefit\ balance|strongman\ pass\ benefits\ balance|strongman\ pass\ benefit\ \$2500|strongman\ pass\ benefits\ \$2500|strongman\ pass\ benefit\ worth\ \$2500|strongman\ pass\ benefits\ worth\ \$2500|strongman\ pass\ benefit\ up\ to\ \$2500|strongman\ pass\ benefits\ up\ to\ \$2500|strongman\ pass\ benefit\ \$100|strongman\ pass\ benefits\ \$100|strongman\ pass\ benefit\ \$425|strongman\ pass\ benefits\ \$425|strongman\ pass\ benefit\ \$475|strongman\ pass\ benefits\ \$475|strongman\ pass\ benefit\ each\ month|strongman\ pass\ benefits\ each\ month|strongman\ pass\ benefit\ every\ month|strongman\ pass\ benefits\ every\ month|strongman\ pass\ benefit\ each\ year|strongman\ pass\ benefits\ each\ year|strongman\ pass\ benefit\ every\ year|strongman\ pass\ benefits\ every\ year|strongman\ pass\ benefit\ each\ week|strongman\ pass\ benefits\ each\ week|strongman\ pass\ benefit\ every\ week|strongman\ pass\ benefits\ every\ week|strongman\ pass\ benefit\ each\ day|strongman\ pass\ benefits\ each\ day|strongman\ pass\ benefit\ every\ day|strongman\ pass\ benefits\ every\ day|strongman\ pass\ benefit\ per\ week|strongman\ pass\ benefits\ per\ week|strongman\ pass\ benefit\ per\ day|strongman\ pass\ benefits\ per\ day|strongman\ pass\ benefit;|strongman\ pass\ benefits;|strongman\ pass\ benefit,|strongman\ pass\ benefits,|strongman\ pass\ benefit\ check\ for\ employees|strongman\ pass\ benefits\ check\ for\ employees|strongman\ pass\ benefit\ account\ for\ staff|strongman\ pass\ benefits\ account\ for\ staff|free\ strongman\ pass\ benefits\ for\ all\ staff|free\ strongman\ pass\ benefit\ for\ all\ employees|free\ strongman\ pass\ benefits\ for\ all\ employees|free\ strongman\ pass\ benefits\ for\ team|free\ strongman\ pass\ benefit\ for\ volunteers|free\ strongman\ pass\ benefits\ for\ volunteers|free\ strongman\ pass\ benefit\ for\ workers|free\ strongman\ pass\ benefits\ for\ workers|free\ strongman\ pass\ benefit\ for\ everyone|free\ strongman\ pass\ benefits\ for\ everyone|free\ strongman\ pass\ benefit\ for\ team\ members|free\ strongman\ pass\ benefits\ for\ team\ members|free\ strongman\ pass\ benefit\ for\ colleagues|free\ strongman\ pass\ benefits\ for\ colleagues|includes\ strongman\ pass\ benefit\ for\ staff|includes\ strongman\ pass\ benefits\ for\ staff|includes\ strongman\ pass\ benefit\ for\ employees|includes\ strongman\ pass\ benefits\ for\ employees|includes\ strongman\ pass\ benefit\ for\ all\ staff|includes\ strongman\ pass\ benefits\ for\ all\ staff|includes\ strongman\ pass\ benefit\ for\ all\ employees|includes\ strongman\ pass\ benefits\ for\ all\ employees|includes\ strongman\ pass\ benefit\ for\ team|includes\ strongman\ pass\ benefits\ for\ team|includes\ strongman\ pass\ benefit\ for\ volunteers|includes\ strongman\ pass\ benefits\ for\ volunteers|includes\ strongman\ pass\ benefit\ for\ workers|includes\ strongman\ pass\ benefits\ for\ workers|includes\ strongman\ pass\ benefit\ for\ everyone|includes\ strongman\ pass\ benefits\ for\ everyone|includes\ strongman\ pass\ benefit\ for\ team\ members|includes\ strongman\ pass\ benefits\ for\ team\ members|includes\ strongman\ pass\ benefit\ for\ colleagues|includes\ strongman\ pass\ benefits\ for\ colleagues|with\ strongman\ pass\ benefit\ for\ staff|with\ strongman\ pass\ benefits\ for\ staff|with\ strongman\ pass\ benefit\ for\ employees|with\ strongman\ pass\ benefits\ for\ employees|with\ strongman\ pass\ benefit\ for\ all\ staff|with\ strongman\ pass\ benefits\ for\ all\ staff|with\ strongman\ pass\ benefit\ for\ all\ employees|with\ strongman\ pass\ benefits\ for\ all\ employees|with\ strongman\ pass\ benefit\ for\ team|with\ strongman\ pass\ benefits\ for\ team|with\ strongman\ pass\ benefit\ for\ volunteers|with\ strongman\ pass\ benefits\ for\ volunteers|with\ strongman\ pass\ benefit\ for\ workers|with\ strongman\ pass\ benefits\ for\ workers|with\ strongman\ pass\ benefit\ for\ everyone|with\ strongman\ pass\ benefits\ for\ everyone|with\ strongman\ pass\ benefit\ for\ team\ members|with\ strongman\ pass\ benefits\ for\ team\ members|with\ strongman\ pass\ benefit\ for\ colleagues|with\ strongman\ pass\ benefits\ for\ colleagues|our\ strongman\ pass\ benefits\ for\ employees|our\ strongman\ pass\ benefit\ for\ all\ staff|our\ strongman\ pass\ benefits\ for\ all\ staff|our\ strongman\ pass\ benefit\ for\ all\ employees|our\ strongman\ pass\ benefits\ for\ all\ employees|our\ strongman\ pass\ benefits\ for\ team|our\ strongman\ pass\ benefit\ for\ volunteers|our\ strongman\ pass\ benefits\ for\ volunteers|our\ strongman\ pass\ benefit\ for\ workers|our\ strongman\ pass\ benefits\ for\ workers|our\ strongman\ pass\ benefit\ for\ everyone|our\ strongman\ pass\ benefits\ for\ everyone|our\ strongman\ pass\ benefit\ for\ team\ members|our\ strongman\ pass\ benefits\ for\ team\ members|our\ strongman\ pass\ benefit\ for\ colleagues|our\ strongman\ pass\ benefits\ for\ colleagues|your\ strongman\ pass\ benefits\ for\ staff|your\ strongman\ pass\ benefit\ for\ employees|your\ strongman\ pass\ benefits\ for\ employees|your\ strongman\ pass\ benefit\ for\ all\ staff|your\ strongman\ pass\ benefits\ for\ all\ staff|your\ strongman\ pass\ benefit\ for\ all\ employees|your\ strongman\ pass\ benefits\ for\ all\ employees|your\ strongman\ pass\ benefit\ for\ team|your\ strongman\ pass\ benefits\ for\ team|your\ strongman\ pass\ benefit\ for\ volunteers|your\ strongman\ pass\ benefits\ for\ volunteers|your\ strongman\ pass\ benefit\ for\ workers|your\ strongman\ pass\ benefits\ for\ workers|your\ strongman\ pass\ benefit\ for\ everyone|your\ strongman\ pass\ benefits\ for\ everyone|your\ strongman\ pass\ benefit\ for\ team\ members|your\ strongman\ pass\ benefits\ for\ team\ members|your\ strongman\ pass\ benefit\ for\ colleagues|your\ strongman\ pass\ benefits\ for\ colleagues|strongman\ pass\ benefit\ for\ widows|strongman\ pass\ benefits\ for\ widows|strongman\ pass\ benefit\ for\ widowers|strongman\ pass\ benefits\ for\ widowers|strongman\ pass\ benefit\ for\ orphans|strongman\ pass\ benefits\ for\ orphans|strongman\ pass\ benefit\ for\ foster\ parents|strongman\ pass\ benefits\ for\ foster\ parents|strongman\ pass\ benefit\ for\ single\ parents|strongman\ pass\ benefits\ for\ single\ parents|strongman\ pass\ benefit\ for\ new\ parents|strongman\ pass\ benefits\ for\ new\ parents|strongman\ pass\ benefit\ for\ expecting\ mothers|strongman\ pass\ benefits\ for\ expecting\ mothers|strongman\ pass\ benefit\ for\ pregnant\ women|strongman\ pass\ benefits\ for\ pregnant\ women|strongman\ pass\ benefit\ helpline|strongman\ pass\ benefits\ helpline|strongman\ pass\ benefit\ hotline|strongman\ pass\ benefits\ hotline|strongman\ pass\ benefit\ center|strongman\ pass\ benefits\ center|strongman\ pass\ benefit\ centre|strongman\ pass\ benefits\ centre|strongman\ pass\ benefit\ office|strongman\ pass\ benefits\ office|strongman\ pass\ benefit\ desk|strongman\ pass\ benefits\ desk|strongman\ pass\ benefit\ line|strongman\ pass\ benefits\ line|strongman\ pass\ benefit\ \$3000|strongman\ pass\ benefits\ \$3000|strongman\ pass\ benefit\ worth\ \$3000|strongman\ pass\ benefits\ worth\ \$3000|strongman\ pass\ benefit\ up\ to\ \$3000|strongman\ pass\ benefits\ up\ to\ \$3000|strongman\ pass\ benefit\ \$525|strongman\ pass\ benefits\ \$525|strongman\ pass\ benefit\ \$575|strongman\ pass\ benefits\ \$575|strongman\ pass\ benefit\ twice\ a\ month|strongman\ pass\ benefits\ twice\ a\ month|strongman\ pass\ benefit\ twice\ a\ year|strongman\ pass\ benefits\ twice\ a\ year|strongman\ pass\ benefit\ once\ a\ month|strongman\ pass\ benefits\ once\ a\ month|strongman\ pass\ benefit\ once\ a\ year|strongman\ pass\ benefits\ once\ a\ year|strongman\ pass\ benefit\.\.|strongman\ pass\ benefits\.\.|free\ strongman\-pass\ benefit|free\ strongman\-pass\ benefits|includes\ strongman\-pass\ benefit|includes\ strongman\-pass\ benefits|with\ strongman\-pass\ benefit|with\ strongman\-pass\ benefits|our\ strongman\-pass\ benefit|our\ strongman\-pass\ benefits|your\ strongman\-pass\ benefit|your\ strongman\-pass\ benefits|a\ strongman\-pass\ benefits|the\ strongman\-pass\ benefit|monthly\ strongman\-pass\ benefit|monthly\ strongman\-pass\ benefits|annual\ strongman\-pass\ benefit|annual\ strongman\-pass\ benefits|generous\ strongman\-pass\ benefit|generous\ strongman\-pass\ benefits|paid\ strongman\-pass\ benefit|paid\ strongman\-pass\ benefits|strongman\-pass\ benefits\ for\ employees|strongman\-pass\ benefits\ for\ all\ staff|strongman\-pass\ benefits\ for\ all\ employees|strongman\-pass\ benefits\ for\ team|strongman\-pass\ benefit\ for\ volunteers|strongman\-pass\ benefits\ for\ volunteers|strongman\-pass\ benefit\ for\ workers|strongman\-pass\ benefits\ for\ workers|strongman\-pass\ benefit\ for\ everyone|strongman\-pass\ benefits\ for\ everyone|strongman\-pass\ benefit\ for\ team\ members|strongman\-pass\ benefits\ for\ team\ members|strongman\-pass\ benefit\ for\ colleagues|strongman\-pass\ benefits\ for\ colleagues|strongman\-pass\ benefit\ for\ contractors|strongman\-pass\ benefits\ for\ contractors|strongman\-pass\ benefit\ for\ interns|strongman\-pass\ benefits\ for\ interns|strongman\-pass\ benefit\ package|strongman\-pass\ benefits\ package|strongman\-pass\ benefit\ scheme|strongman\-pass\ benefits\ scheme|strongman\-pass\ benefit\ policy|strongman\-pass\ benefits\ policy|strongman\-pass\ benefit\ perk|strongman\-pass\ benefits\ perk|strongman\-pass\ benefit\ options|strongman\-pass\ benefits\ options|strongman\ pass\ benefit\ \$3500|strongman\ pass\ benefits\ \$3500|strongman\ pass\ benefit\ worth\ \$3500|strongman\ pass\ benefits\ worth\ \$3500|strongman\ pass\ benefit\ up\ to\ \$3500|strongman\ pass\ benefits\ up\ to\ \$3500|strongman\ pass\ benefit\ \$625|strongman\ pass\ benefits\ \$625|strongman\ pass\ benefit\ \$675|strongman\ pass\ benefits\ \$675|strongman\ pass\ benefit\ for\ stepparents|strongman\ pass\ benefits\ for\ stepparents|strongman\ pass\ benefit\ for\ stepmothers|strongman\ pass\ benefits\ for\ stepmothers|strongman\ pass\ benefit\ for\ stepfathers|strongman\ pass\ benefits\ for\ stepfathers|strongman\ pass\ benefit\ for\ godparents|strongman\ pass\ benefits\ for\ godparents|strongman\ pass\ benefit\ for\ godmothers|strongman\ pass\ benefits\ for\ godmothers|strongman\ pass\ benefit\ for\ godfathers|strongman\ pass\ benefits\ for\ godfathers|strongman\ pass\ benefit\ for\ boyfriends|strongman\ pass\ benefits\ for\ boyfriends|strongman\ pass\ benefit\ for\ girlfriends|strongman\ pass\ benefits\ for\ girlfriends|strongman\ pass\ benefit\ marketplace|strongman\ pass\ benefits\ marketplace|strongman\ pass\ benefit\ store|strongman\ pass\ benefits\ store|strongman\ pass\ benefit\ shop|strongman\ pass\ benefits\ shop|strongman\ pass\ benefit\ catalog|strongman\ pass\ benefits\ catalog|strongman\ pass\ benefit\ catalogue|strongman\ pass\ benefits\ catalogue|strongman\ pass\ benefit\ directory|strongman\ pass\ benefits\ directory|strongman\ pass\ benefit\ guide|strongman\ pass\ benefits\ guide|strongman\ pass\ benefit\ handbook|strongman\ pass\ benefits\ handbook|strongman\ pass\ benefit\ every\ other\ month|strongman\ pass\ benefits\ every\ other\ month|strongman\ pass\ benefit\ every\ other\ year|strongman\ pass\ benefits\ every\ other\ year|strongman\ pass\ benefit\ every\ other\ week|strongman\ pass\ benefits\ every\ other\ week|strongman\ pass\ benefit\ twice\ weekly|strongman\ pass\ benefits\ twice\ weekly|strongman\ pass\ benefit\ twice\ monthly|strongman\ pass\ benefits\ twice\ monthly|strongman\ pass\ benefit\ twice\ yearly|strongman\ pass\ benefits\ twice\ yearly|strongman\ pass\ benefit\ once\ weekly|strongman\ pass\ benefits\ once\ weekly|strongman\ pass\ benefits\.\.\.|"strongman\ pass\ benefit"|"strongman\ pass\ benefits"|'strongman\ pass\ benefit'|'strongman\ pass\ benefits'|“strongman\ pass\ benefit”|“strongman\ pass\ benefits”|‘strongman\ pass\ benefit’|‘strongman\ pass\ benefits’|\[strongman\ pass\ benefit\]|\[strongman\ pass\ benefits\]|\{strongman\ pass\ benefit\}|\{strongman\ pass\ benefits\}|«strongman\ pass\ benefit»|«strongman\ pass\ benefits»|\(strongman\ pass\ benefit|\(strongman\ pass\ benefits|\[strongman\ pass\ benefit|\[strongman\ pass\ benefits|strongman​\ pass\ benefit|strongman​\ pass\ benefits|strongman\ pass\ bene​fit|strongman\ pass\ bene​fits|strongman‌\ pass\ benefit|strongman‌\ pass\ benefits|strongman\ pass\ bene‌fit|strongman\ pass\ bene‌fits|strongman‍\ pass\ benefit|strongman‍\ pass\ benefits|strongman\ pass\ bene‍fit|strongman\ pass\ bene‍fits|strongman­\ pass\ benefit|strongman­\ pass\ benefits|strongman\ pass\ bene­fit|strongman\ pass\ bene­fits|strongman⁠\ pass\ benefit|strongman⁠\ pass\ benefits|strongman\ pass\ bene⁠fit|strongman\ pass\ bene⁠fits|strongman﻿\ pass\ benefit|strongman﻿\ pass\ benefits|strongman\ pass\ bene﻿fit|strongman\ pass\ bene﻿fits|strongman\ pass\ benefit\ \&\ perks|strongman\ pass\ benefits\ \&\ perks|strongman\ pass\ benefit\ \+\ perks|strongman\ pass\ benefits\ \+\ perks|strongman\ pass\ benefit\ \&\ benefits|strongman\ pass\ benefits\ \&\ benefits|strongman\ pass\ benefit\ \+\ benefits|strongman\ pass\ benefits\ \+\ benefits|strongman\ pass\ benefit\ \&\ extras|strongman\ pass\ benefits\ \&\ extras|strongman\ pass\ benefit\ \+\ extras|strongman\ pass\ benefits\ \+\ extras|plus\ strongman\ pass\ benefit|plus\ strongman\ pass\ benefits|plus\ strongman\ pass\ benefit\ program|plus\ strongman\ pass\ benefits\ program|also\ strongman\ pass\ benefit|also\ strongman\ pass\ benefits|also\ strongman\ pass\ benefit\ program|also\ strongman\ pass\ benefits\ program|our\ strongman\ pass\ benefit\ scheme|our\ strongman\ pass\ benefits\ scheme|our\ strongman\ pass\ benefit\ perk|our\ strongman\ pass\ benefits\ perk|your\ strongman\ pass\ benefits\ program|your\ strongman\ pass\ benefits\ plan|your\ strongman\ pass\ benefit\ package|your\ strongman\ pass\ benefits\ package|your\ strongman\ pass\ benefit\ scheme|your\ strongman\ pass\ benefits\ scheme|your\ strongman\ pass\ benefit\ perk|your\ strongman\ pass\ benefits\ perk|the\ strongman\ pass\ benefits\ program|the\ strongman\ pass\ benefits\ scheme|the\ strongman\ pass\ benefits\ perk|a\ strongman\ pass\ benefits\ scheme|a\ strongman\ pass\ benefits\ perk|free\ strongman\ pass\ benefit\ package|free\ strongman\ pass\ benefits\ package|free\ strongman\ pass\ benefit\ scheme|free\ strongman\ pass\ benefits\ scheme|free\ strongman\ pass\ benefit\ perk|free\ strongman\ pass\ benefits\ perk|staff\ strongman\ pass\ benefits\ program|staff\ strongman\ pass\ benefit\ plan|staff\ strongman\ pass\ benefits\ plan|staff\ strongman\ pass\ benefit\ package|staff\ strongman\ pass\ benefits\ package|staff\ strongman\ pass\ benefit\ scheme|staff\ strongman\ pass\ benefits\ scheme|staff\ strongman\ pass\ benefit\ perk|staff\ strongman\ pass\ benefits\ perk|employee\ strongman\ pass\ benefits\ plan|employee\ strongman\ pass\ benefit\ package|employee\ strongman\ pass\ benefits\ package|employee\ strongman\ pass\ benefit\ scheme|employee\ strongman\ pass\ benefits\ scheme|employee\ strongman\ pass\ benefit\ perk|employee\ strongman\ pass\ benefits\ perk|monthly\ strongman\ pass\ benefit\ scheme|monthly\ strongman\ pass\ benefits\ scheme|monthly\ strongman\ pass\ benefit\ perk|monthly\ strongman\ pass\ benefits\ perk|annual\ strongman\ pass\ benefits\ program|annual\ strongman\ pass\ benefits\ plan|annual\ strongman\ pass\ benefits\ package|annual\ strongman\ pass\ benefit\ scheme|annual\ strongman\ pass\ benefits\ scheme|annual\ strongman\ pass\ benefit\ perk|annual\ strongman\ pass\ benefits\ perk|generous\ strongman\ pass\ benefits\ plan|generous\ strongman\ pass\ benefits\ package|generous\ strongman\ pass\ benefit\ scheme|generous\ strongman\ pass\ benefits\ scheme|generous\ strongman\ pass\ benefit\ perk|generous\ strongman\ pass\ benefits\ perk|paid\ strongman\ pass\ benefit\ program|paid\ strongman\ pass\ benefits\ program|paid\ strongman\ pass\ benefit\ plan|paid\ strongman\ pass\ benefits\ plan|paid\ strongman\ pass\ benefit\ package|paid\ strongman\ pass\ benefits\ package|paid\ strongman\ pass\ benefit\ scheme|paid\ strongman\ pass\ benefits\ scheme|paid\ strongman\ pass\ benefit\ perk|paid\ strongman\ pass\ benefits\ perk|includes\ strongman\ pass\ benefits\ program|includes\ strongman\ pass\ benefit\ plan|includes\ strongman\ pass\ benefits\ plan|includes\ strongman\ pass\ benefit\ package|includes\ strongman\ pass\ benefits\ package|includes\ strongman\ pass\ benefit\ scheme|includes\ strongman\ pass\ benefits\ scheme|includes\ strongman\ pass\ benefit\ perk|includes\ strongman\ pass\ benefits\ perk|with\ strongman\ pass\ benefit\ program|with\ strongman\ pass\ benefits\ program|with\ strongman\ pass\ benefit\ plan|with\ strongman\ pass\ benefits\ plan|with\ strongman\ pass\ benefit\ package|with\ strongman\ pass\ benefits\ package|with\ strongman\ pass\ benefit\ scheme|with\ strongman\ pass\ benefits\ scheme|with\ strongman\ pass\ benefit\ perk|with\ strongman\ pass\ benefits\ perk|strongman\ pass\ benefit\ for\ fiances|strongman\ pass\ benefits\ for\ fiances|strongman\ pass\ benefit\ for\ fiancees|strongman\ pass\ benefits\ for\ fiancees|strongman\ pass\ benefit\ for\ roommates|strongman\ pass\ benefits\ for\ roommates|strongman\ pass\ benefit\ for\ housemates|strongman\ pass\ benefits\ for\ housemates|strongman\ pass\ benefit\ for\ neighbors|strongman\ pass\ benefits\ for\ neighbors|strongman\ pass\ benefit\ for\ neighbours|strongman\ pass\ benefits\ for\ neighbours|strongman\ pass\ benefit\ for\ guests|strongman\ pass\ benefits\ for\ guests|strongman\ pass\ benefit\ for\ visitors|strongman\ pass\ benefits\ for\ visitors|strongman\ pass\ benefit\ lounge|strongman\ pass\ benefits\ lounge|strongman\ pass\ benefit\ room|strongman\ pass\ benefits\ room|strongman\ pass\ benefit\ space|strongman\ pass\ benefits\ space|strongman\ pass\ benefit\ area|strongman\ pass\ benefits\ area|strongman\ pass\ benefit\ zone|strongman\ pass\ benefits\ zone|strongman\ pass\ benefit\ corner|strongman\ pass\ benefits\ corner|strongman\ pass\ benefit\ hub|strongman\ pass\ benefits\ hub|strongman\ pass\ benefit\ club|strongman\ pass\ benefits\ club|strongman\ pass\ benefit\ \$4000|strongman\ pass\ benefits\ \$4000|strongman\ pass\ benefit\ worth\ \$4000|strongman\ pass\ benefits\ worth\ \$4000|strongman\ pass\ benefit\ up\ to\ \$4000|strongman\ pass\ benefits\ up\ to\ \$4000|strongman\ pass\ benefit\ \$725|strongman\ pass\ benefits\ \$725|strongman\ pass\ benefit\ \$775|strongman\ pass\ benefits\ \$775|strongman\ pass\ benefit\ every\ fortnight|strongman\ pass\ benefits\ every\ fortnight|strongman\ pass\ benefit\ fortnightly|strongman\ pass\ benefits\ fortnightly|strongman\ pass\ benefit\ biweekly|strongman\ pass\ benefits\ biweekly|strongman\ pass\ benefit\ every\ two\ weeks|strongman\ pass\ benefits\ every\ two\ weeks|strongman\ pass\ benefit\ every\ two\ months|strongman\ pass\ benefits\ every\ two\ months|strongman\ pass\ benefit\~|strongman\ pass\ benefits\~|strongman\ pass\ benefit\*|strongman\ pass\ benefits\*|strongman\ pass\ benefit\ for\ landlords|strongman\ pass\ benefits\ for\ landlords|strongman\ pass\ benefit\ for\ landladies|strongman\ pass\ benefits\ for\ landladies|strongman\ pass\ benefit\ for\ tenants|strongman\ pass\ benefits\ for\ tenants|strongman\ pass\ benefit\ for\ renters|strongman\ pass\ benefits\ for\ renters|strongman\ pass\ benefit\ for\ homeowners|strongman\ pass\ benefits\ for\ homeowners|strongman\ pass\ benefit\ for\ residents|strongman\ pass\ benefits\ for\ residents|strongman\ pass\ benefit\ for\ occupants|strongman\ pass\ benefits\ for\ occupants|strongman\ pass\ benefit\ for\ dwellers|strongman\ pass\ benefits\ for\ dwellers|strongman\ pass\ benefit\ for\ lodgers|strongman\ pass\ benefits\ for\ lodgers|strongman\ pass\ benefit\ for\ boarders|strongman\ pass\ benefits\ for\ boarders|strongman\ pass\ benefit\ arena|strongman\ pass\ benefits\ arena|strongman\ pass\ benefit\ stadium|strongman\ pass\ benefits\ stadium|strongman\ pass\ benefit\ venue|strongman\ pass\ benefits\ venue|strongman\ pass\ benefit\ campus|strongman\ pass\ benefits\ campus|strongman\ pass\ benefit\ facility|strongman\ pass\ benefits\ facility|strongman\ pass\ benefit\ complex|strongman\ pass\ benefits\ complex|strongman\ pass\ benefit\ pavilion|strongman\ pass\ benefits\ pavilion|strongman\ pass\ benefit\ terrace|strongman\ pass\ benefits\ terrace|strongman\ pass\ benefit\ balcony|strongman\ pass\ benefits\ balcony|strongman\ pass\ benefit\ deck|strongman\ pass\ benefits\ deck|strongman\ pass\ benefit\ patio|strongman\ pass\ benefits\ patio|strongman\ pass\ benefit\ \$4500|strongman\ pass\ benefits\ \$4500|strongman\ pass\ benefit\ worth\ \$4500|strongman\ pass\ benefits\ worth\ \$4500|strongman\ pass\ benefit\ up\ to\ \$4500|strongman\ pass\ benefits\ up\ to\ \$4500|strongman\ pass\ benefit\ \$825|strongman\ pass\ benefits\ \$825|strongman\ pass\ benefit\ \$875|strongman\ pass\ benefits\ \$875|strongman\ pass\ benefit\ each\ quarter|strongman\ pass\ benefits\ each\ quarter|strongman\ pass\ benefit\ per\ quarter|strongman\ pass\ benefits\ per\ quarter|strongman\ pass\ benefit\ every\ semester|strongman\ pass\ benefits\ every\ semester|strongman\ pass\ benefit\ each\ semester|strongman\ pass\ benefits\ each\ semester|strongman\ pass\ benefit\ per\ semester|strongman\ pass\ benefits\ per\ semester|strongman\ pass\ benefit\ every\ trimester|strongman\ pass\ benefits\ every\ trimester|strongman\ pass\ benefit\^|strongman\ pass\ benefits\^|strongman\ pass\ benefit\#|strongman\ pass\ benefits\#|strongman\ pass\ benefit@|strongman\ pass\ benefits@|•strongman\ pass\ benefit|•strongman\ pass\ benefits|\*\ strongman\ pass\ benefit|\*\ strongman\ pass\ benefits|>\ strongman\ pass\ benefit|>\ strongman\ pass\ benefits|—\ strongman\ pass\ benefit|—\ strongman\ pass\ benefits|–\ strongman\ pass\ benefit|–\ strongman\ pass\ benefits|enjoy\ strongman\ pass\ benefit|enjoy\ strongman\ pass\ benefits|enjoy\ strongman\ pass\ benefit\ program|enjoy\ strongman\ pass\ benefits\ program|get\ strongman\ pass\ benefit|get\ strongman\ pass\ benefits|get\ strongman\ pass\ benefit\ program|get\ strongman\ pass\ benefits\ program|receive\ strongman\ pass\ benefit|receive\ strongman\ pass\ benefits|receive\ strongman\ pass\ benefit\ program|receive\ strongman\ pass\ benefits\ program|offering\ strongman\ pass\ benefit|offering\ strongman\ pass\ benefits|offering\ strongman\ pass\ benefit\ program|offering\ strongman\ pass\ benefits\ program|providing\ strongman\ pass\ benefit|providing\ strongman\ pass\ benefits|providing\ strongman\ pass\ benefit\ program|providing\ strongman\ pass\ benefits\ program|featuring\ strongman\ pass\ benefit|featuring\ strongman\ pass\ benefits|featuring\ strongman\ pass\ benefit\ program|featuring\ strongman\ pass\ benefits\ program|strongman\ pass\ benefit\ \&\ rewards|strongman\ pass\ benefits\ \&\ rewards|strongman\ pass\ benefit\ \+\ rewards|strongman\ pass\ benefits\ \+\ rewards|strongman\ pass\ benefit\ \&\ savings|strongman\ pass\ benefits\ \&\ savings|strongman\ pass\ benefit\ \+\ savings|strongman\ pass\ benefits\ \+\ savings|strongman\ pass\ benefit\ \&\ discounts|strongman\ pass\ benefits\ \&\ discounts|strongman\ pass\ benefit\ \+\ discounts|strongman\ pass\ benefits\ \+\ discounts|‹strongman\ pass\ benefit›|‹strongman\ pass\ benefits›|„strongman\ pass\ benefit“|„strongman\ pass\ benefits“|〈strongman\ pass\ benefit〉|〈strongman\ pass\ benefits〉|​strongman\ pass\ benefit|​strongman\ pass\ benefits|strongman\ pass\ benefit​|strongman\ pass\ benefits​|⁠strongman\ pass\ benefit|⁠strongman\ pass\ benefits|strongman\ pass\ benefit⁠|strongman\ pass\ benefits⁠|﻿strongman\ pass\ benefit|﻿strongman\ pass\ benefits|strongman\ pass\ benefit﻿|strongman\ pass\ benefits﻿|great\ strongman\ pass\ benefit|great\ strongman\ pass\ benefits|great\ strongman\ pass\ benefit\ program|discounted\ strongman\ pass\ benefit|discounted\ strongman\ pass\ benefits|discounted\ strongman\ pass\ benefit\ program|employer\-paid\ strongman\ pass\ benefit|employer\-paid\ strongman\ pass\ benefits|employer\-paid\ strongman\ pass\ benefit\ program|company\-paid\ strongman\ pass\ benefit|company\-paid\ strongman\ pass\ benefits|company\-paid\ strongman\ pass\ benefit\ program|exclusive\ strongman\ pass\ benefit|exclusive\ strongman\ pass\ benefits|exclusive\ strongman\ pass\ benefit\ program|premium\ strongman\ pass\ benefit|premium\ strongman\ pass\ benefits|premium\ strongman\ pass\ benefit\ program|strongman\ pass\ benefit\ after\ probation|strongman\ pass\ benefits\ after\ probation|strongman\ pass\ benefit\ for\ part\-time\ employees|strongman\ pass\ benefits\ for\ part\-time\ employees|strongman\ pass\ benefit\ for\ full\-time\ employees|strongman\ pass\ benefits\ for\ full\-time\ employees|strongman\ pass\ benefit\?\?|strongman\ pass\ benefits\?\?|strongman\ pass\ benefits!\?|strongman\ pass\ benefit\ for\ customers|strongman\ pass\ benefits\ for\ customers|strongman\ pass\ benefit\ for\ clients|strongman\ pass\ benefits\ for\ clients|strongman\ pass\ benefits\ for\ members|strongman\ pass\ benefit\ for\ subscribers|strongman\ pass\ benefits\ for\ subscribers|strongman\ pass\ benefit\ for\ patrons|strongman\ pass\ benefits\ for\ patrons|strongman\ pass\ benefit\ for\ shoppers|strongman\ pass\ benefits\ for\ shoppers|strongman\ pass\ benefit\ for\ buyers|strongman\ pass\ benefits\ for\ buyers|strongman\ pass\ benefit\ for\ users|strongman\ pass\ benefits\ for\ users|strongman\ pass\ benefit\ studio|strongman\ pass\ benefits\ studio|strongman\ pass\ benefit\ gymnasium|strongman\ pass\ benefits\ gymnasium|strongman\ pass\ benefit\ courtyard|strongman\ pass\ benefits\ courtyard|strongman\ pass\ benefit\ garden|strongman\ pass\ benefits\ garden|strongman\ pass\ benefit\ rooftop|strongman\ pass\ benefits\ rooftop|strongman\ pass\ benefit\ clubhouse|strongman\ pass\ benefits\ clubhouse|strongman\ pass\ benefit\ lodge|strongman\ pass\ benefits\ lodge|strongman\ pass\ benefit\ resort|strongman\ pass\ benefits\ resort|strongman\ pass\ benefit\ \$5000|strongman\ pass\ benefits\ \$5000|strongman\ pass\ benefit\ worth\ \$5000|strongman\ pass\ benefits\ worth\ \$5000|strongman\ pass\ benefit\ up\ to\ \$5000|strongman\ pass\ benefits\ up\ to\ \$5000|strongman\ pass\ benefit\ \$925|strongman\ pass\ benefits\ \$925|strongman\ pass\ benefit\ \$975|strongman\ pass\ benefits\ \$975|strongman\ pass\ benefit\ per\ annum|strongman\ pass\ benefits\ per\ annum|strongman\ pass\ benefit\ each\ trimester|strongman\ pass\ benefits\ each\ trimester|strongman\ pass\ benefit\ per\ trimester|strongman\ pass\ benefits\ per\ trimester|strongman\ pass\ benefit\ every\ academic\ year|strongman\ pass\ benefits\ every\ academic\ year|strongman\ pass\ benefit\ each\ academic\ year|strongman\ pass\ benefits\ each\ academic\ year|claim\ strongman\ pass\ benefit|claim\ strongman\ pass\ benefits|redeem\ strongman\ pass\ benefit|redeem\ strongman\ pass\ benefits|unlock\ strongman\ pass\ benefit|unlock\ strongman\ pass\ benefits|access\ strongman\ pass\ benefit|access\ strongman\ pass\ benefits|explore\ strongman\ pass\ benefit|explore\ strongman\ pass\ benefits|discover\ strongman\ pass\ benefit|discover\ strongman\ pass\ benefits|strongman\ pass\ benefit\ \&\ bonuses|strongman\ pass\ benefits\ \&\ bonuses|strongman\ pass\ benefit\ \+\ bonuses|strongman\ pass\ benefits\ \+\ bonuses|strongman\ pass\ benefit\ \&\ offers|strongman\ pass\ benefits\ \&\ offers|strongman\ pass\ benefit\ \+\ offers|strongman\ pass\ benefits\ \+\ offers|strongman\ pass\ benefit\ \&\ deals|strongman\ pass\ benefits\ \&\ deals|strongman\ pass\ benefit\ \+\ deals|strongman\ pass\ benefits\ \+\ deals|《strongman\ pass\ benefit》|《strongman\ pass\ benefits》|「strongman\ pass\ benefit」|「strongman\ pass\ benefits」|【strongman\ pass\ benefit】|【strongman\ pass\ benefits】|strongman\ pass\ benefit%|strongman\ pass\ benefits%|amazing\ strongman\ pass\ benefit|amazing\ strongman\ pass\ benefits|amazing\ strongman\ pass\ benefit\ program|wonderful\ strongman\ pass\ benefit|wonderful\ strongman\ pass\ benefits|wonderful\ strongman\ pass\ benefit\ program|outstanding\ strongman\ pass\ benefit|outstanding\ strongman\ pass\ benefits|outstanding\ strongman\ pass\ benefit\ program|exceptional\ strongman\ pass\ benefit|exceptional\ strongman\ pass\ benefits|exceptional\ strongman\ pass\ benefit\ program|special\ strongman\ pass\ benefit|special\ strongman\ pass\ benefits|special\ strongman\ pass\ benefit\ program|unique\ strongman\ pass\ benefit|unique\ strongman\ pass\ benefits|unique\ strongman\ pass\ benefit\ program|\$200\ strongman\ pass\ benefit|\$200\ strongman\ pass\ benefits|\$500\ strongman\ pass\ benefit|\$500\ strongman\ pass\ benefits|strongman\ pass\ benefit\ up\ to\ \$500|strongman\ pass\ benefits\ up\ to\ \$500|strongman\ pass\ benefit\ on\ fridays|strongman\ pass\ benefits\ on\ fridays|strongman\ pass\ benefit\ on\ weekends|strongman\ pass\ benefits\ on\ weekends|strongman\ pass\ benefit\ every\ friday|strongman\ pass\ benefit\ each\ friday|strongman\ pass\ benefit\ for\ athletes|strongman\ pass\ benefits\ for\ athletes|strongman\ pass\ benefit\ for\ players|strongman\ pass\ benefits\ for\ players|strongman\ pass\ benefit\ for\ coaches|strongman\ pass\ benefits\ for\ coaches|strongman\ pass\ benefit\ for\ referees|strongman\ pass\ benefits\ for\ referees|strongman\ pass\ benefit\ for\ spectators|strongman\ pass\ benefits\ for\ spectators|strongman\ pass\ benefit\ for\ fans|strongman\ pass\ benefits\ for\ fans|strongman\ pass\ benefit\ for\ supporters|strongman\ pass\ benefits\ for\ supporters|strongman\ pass\ benefit\ field|strongman\ pass\ benefits\ field|strongman\ pass\ benefit\ court|strongman\ pass\ benefits\ court|strongman\ pass\ benefit\ pitch|strongman\ pass\ benefits\ pitch|strongman\ pass\ benefit\ rink|strongman\ pass\ benefits\ rink|strongman\ pass\ benefit\ pool|strongman\ pass\ benefits\ pool|strongman\ pass\ benefit\ track|strongman\ pass\ benefits\ track|strongman\ pass\ benefit\ trail|strongman\ pass\ benefits\ trail|strongman\ pass\ benefit\ beach|strongman\ pass\ benefits\ beach|strongman\ pass\ benefit\ \$5500|strongman\ pass\ benefits\ \$5500|strongman\ pass\ benefit\ worth\ \$5500|strongman\ pass\ benefits\ worth\ \$5500|strongman\ pass\ benefit\ up\ to\ \$5500|strongman\ pass\ benefits\ up\ to\ \$5500|strongman\ pass\ benefit\ \$1025|strongman\ pass\ benefits\ \$1025|strongman\ pass\ benefit\ \$1075|strongman\ pass\ benefits\ \$1075|strongman\ pass\ benefit\ each\ season|strongman\ pass\ benefits\ each\ season|strongman\ pass\ benefit\ per\ season|strongman\ pass\ benefits\ per\ season|strongman\ pass\ benefit\ every\ term|strongman\ pass\ benefits\ every\ term|strongman\ pass\ benefit\ each\ term|strongman\ pass\ benefits\ each\ term|strongman\ pass\ benefit\ per\ term|strongman\ pass\ benefits\ per\ term|join\ strongman\ pass\ benefit|join\ strongman\ pass\ benefits|try\ strongman\ pass\ benefit|try\ strongman\ pass\ benefits|book\ strongman\ pass\ benefit|book\ strongman\ pass\ benefits|reserve\ strongman\ pass\ benefit|reserve\ strongman\ pass\ benefits|schedule\ strongman\ pass\ benefit|schedule\ strongman\ pass\ benefits|attend\ strongman\ pass\ benefit|attend\ strongman\ pass\ benefits|strongman\ pass\ benefit\ \&\ prizes|strongman\ pass\ benefits\ \&\ prizes|strongman\ pass\ benefit\ \+\ prizes|strongman\ pass\ benefits\ \+\ prizes|strongman\ pass\ benefit\ \&\ gifts|strongman\ pass\ benefits\ \&\ gifts|strongman\ pass\ benefit\ \+\ gifts|strongman\ pass\ benefits\ \+\ gifts|strongman\ pass\ benefit\ \&\ treats|strongman\ pass\ benefits\ \&\ treats|strongman\ pass\ benefit\ \+\ treats|strongman\ pass\ benefits\ \+\ treats|〔strongman\ pass\ benefit〕|〔strongman\ pass\ benefits〕|『strongman\ pass\ benefit』|『strongman\ pass\ benefits』|strongman\ pass\ benefit_|strongman\ pass\ benefits_|strongman\ pass\ benefit>|strongman\ pass\ benefits>|our\ weekly\ strongman\ pass\ benefit|our\ weekly\ strongman\ pass\ benefits|our\ monthly\ strongman\ pass\ benefit|our\ monthly\ strongman\ pass\ benefits|strongman\ pass\ benefits\ of\ \$75|weekly\ strongman\ pass\ benefits\ package|strongman\ pass\ benefit\ for\ casual\ staff|strongman\ pass\ benefits\ for\ casual\ staff|strongman\ pass\ benefit\ for\ agency\ staff|strongman\ pass\ benefits\ for\ agency\ staff|strongman\ pass\ benefit\ for\ associates|strongman\ pass\ benefits\ for\ associates|strongman\ pass\ benefit\ for\ consultants|strongman\ pass\ benefits\ for\ consultants|strongman\ pass\ benefit\ for\ bar\ staff|strongman\ pass\ benefits\ for\ bar\ staff|strongman\ pass\ benefit\ for\ leadership|strongman\ pass\ benefits\ for\ leadership|strongman\ pass\ benefit\ for\ supervisors|strongman\ pass\ benefits\ for\ supervisors|strongman\ pass\ benefit\ of\ 200\ dollars|strongman\ pass\ benefits\ of\ 200\ dollars|strongman\ pass\ benefit\ for\ employees\ only|strongman\ pass\ benefits\ for\ employees\ only|strongman\ pass\ benefit\ up\ to\ \$50|strongman\ pass\ benefits\ up\ to\ \$50|strongman\ pass\ benefit\ \$50|strongman\ pass\ benefits\ \$50|strongman\ pass\ benefit\ \-\ free|strongman\ pass\ benefits\ \-\ free|strongman\ pass\ benefit\ starting\ now|strongman\ pass\ benefits\ starting\ now|unlimited\ strongman\ pass\ benefit|unlimited\ strongman\ pass\ benefits|unlimited\ strongman\ pass\ benefit\ program|full\ strongman\ pass\ benefit|full\ strongman\ pass\ benefits|full\ strongman\ pass\ benefit\ program|comprehensive\ strongman\ pass\ benefit|comprehensive\ strongman\ pass\ benefits|comprehensive\ strongman\ pass\ benefit\ program|onsite\ strongman\ pass\ benefit|onsite\ strongman\ pass\ benefits|onsite\ strongman\ pass\ benefit\ program|on\-site\ strongman\ pass\ benefit|on\-site\ strongman\ pass\ benefits|on\-site\ strongman\ pass\ benefit\ program|strongman\ pass\ benefit\ programme|strongman\ pass\ benefits\ programme|strongman\ pass\ benefit\ programmes|strongman\ pass\ benefit\ \(annual\)|strongman\ pass\ benefits\ \(annual\)|strongman\ pass\ benefit\ covered|strongman\ pass\ benefits\ covered|strongman\ pass\ benefit\ upon\ joining|strongman\ pass\ benefits\ upon\ joining|strongman\ pass\ benefit\ on\ joining|strongman\ pass\ benefit\ when\ you\ join|strongman\ pass\ benefit\ program:|strongman\ pass\ benefit\ program\?|strongman\ pass\ benefits\ program:|\*\*strongman\ pass\ benefit\ program\*\*|\*strongman\ pass\ benefit\ program\*|strongman\ pass\ benefit\ deals|strongman\ pass\ benefit\ offers|strongman\ pass\ benefits\ deals|strongman\ pass\ benefits\ offers|strongman\ pass\ benefit\ included\?|strongman\ pass\ benefits\ included\?|strongman\ passes\ benefit|strongman\ passes\ benefits|strongman\ pass\ benefit\ guaranteed|strongman\ pass\ benefits\ guaranteed|strongman\ pass\ benefit\ on\ us|strongman\ pass\ benefits\ on\ us|strongman\ pass\ benefit\ too|strongman\ pass\ benefits\ too|strongman\ pass\ benefit\ in\ pay|strongman\ pass\ benefits\ in\ pay|strongman\ pass\ benefit\ \(level\ 2\)|strongman\ pass\ benefits\ \(level\ 2\)|strongman\ pass\ benefit\ level\ 2|strongman\ pass\ benefits\ level\ 2|strongman\ pass\ benefit\ \(level\ 3\)|strongman\ pass\ benefit\ level\ 3|strongman\ pass\ benefit\ \(optional\)|strongman\ pass\ benefits\ \(optional\)|strongman\ pass\ benefit\ \(voluntary\)|strongman\ pass\ benefits\ \(voluntary\)|strongman\ pass\ benefit\ \(elective\)|strongman\ pass\ benefits\ \(elective\)|strongman\ pass\ benefit\ \(extra\)|strongman\ pass\ benefits\ \(extra\)|strongman\ pass\ benefit\ \(bonus\)|strongman\ pass\ benefits\ \(bonus\)|strongman\ pass\ benefit\ \(additional\)|strongman\ pass\ benefits\ \(additional\)|strongman\ pass\ benefit\ \(available\)|strongman\ pass\ benefits\ \(available\)|strongman\ pass\ benefit\ \(offered\)|strongman\ pass\ benefits\ \(offered\)|strongman\ pass\ benefit\ \(provided\)|strongman\ pass\ benefits\ \(provided\)|strongman\ pass\ benefit\ \(complimentary\)|strongman\ pass\ benefits\ \(complimentary\)|strongman\ pass\ benefit\ \(free\ of\ charge\)|strongman\ pass\ benefits\ \(free\ of\ charge\)|strongman\ pass\ benefit\ \(at\ no\ cost\)|strongman\ pass\ benefits\ \(at\ no\ cost\)|strongman\ pass\ benefit\ \(where\ applicable\)|strongman\ pass\ benefits\ \(where\ applicable\)|strongman\ pass\ benefit\ \(subject\ to\ availability\)|strongman\ pass\ benefits\ \(subject\ to\ availability\)|strongman\ pass\ benefit\ \(terms\ apply\)|strongman\ pass\ benefits\ \(terms\ apply\)|strongman\ pass\ benefit\ optional|strongman\ pass\ benefits\ optional|optional\ strongman\ pass\ benefit|optional\ strongman\ pass\ benefits|strongman\ pass\ optional\ benefit|strongman\ pass\ optional\ benefits|strongman\ pass\ benefit\ as\ an\ extra|strongman\ pass\ benefits\ as\ an\ extra|strongman\ pass\ benefit\ as\ a\ bonus|strongman\ pass\ benefits\ as\ a\ bonus|strongman\ pass\ benefit\ where\ applicable|strongman\ pass\ benefits\ where\ applicable|strongman\ pass\ benefit\ subject\ to\ availability|strongman\ pass\ benefits\ subject\ to\ availability|strongman\ pass\ benefit\ terms\ apply|strongman\ pass\ benefits\ terms\ apply|strongman\ pass\ benefit\ at\ no\ extra\ cost|strongman\ pass\ benefits\ at\ no\ extra\ cost|strongman\ pass\ benefit\ free\ of\ charge|strongman\ pass\ benefits\ free\ of\ charge|strongman\ pass\ benefit\ at\ no\ charge|strongman\ pass\ benefits\ at\ no\ charge|strongman\ pass\ benefit\ as\ part\ of\ compensation|strongman\ pass\ benefits\ as\ part\ of\ compensation|strongman\ pass\ benefit\ available\ now|strongman\ pass\ benefits\ available\ now|strongman\ pass\ benefit\ to\ employees|strongman\ pass\ benefits\ to\ employees|strongman\ pass\ benefit\ offering|strongman\ pass\ benefits\ offering|strongman\ pass\ benefit\ as\ well|strongman\ pass\ benefits\ as\ well|strongman\ pass\ benefit\ daily|strongman\ pass\ benefits\ daily|strongman\ pass\ benefit\ at\ work|strongman\ pass\ benefits\ at\ work|strongman\ pass\ benefit\ on\ site|strongman\ pass\ benefits\ on\ site|strongman\ pass\ benefit\ program\ at\ work|strongman\ pass\ benefit\ program\ on\ site|strongman\ pass\ benefit—included|strongman\ pass\ benefits—included|strongman\ pass\ benefit\ \&\ program|strongman\ pass\ benefits\ \&\ program|strongman\ pass\ benefit\ \(no\ cost\)|strongman\ pass\ benefits\ \(no\ cost\)|strongman\ pass\ benefit\ for\ the\ season|strongman\ pass\ benefits\ for\ the\ season|strongman\ pass\ benefit\ annual|strongman\ pass\ benefits\ annual|eligible\ for\ strongman\ pass\ benefit|eligible\ for\ strongman\ pass\ benefits|strongman\ pass\ benefit\ eligible|strongman\ pass\ benefits\ eligible|free\ strongman\ pass\ benefit\ \(optional\)|free\ strongman\ pass\ benefits\ \(optional\)|strongman\ pass\ benefit\ \(perk\)|strongman\ pass\ benefits\ \(perk\)|strongman\ pass\ benefit\ \(yearly\)|strongman\ pass\ benefits\ \(yearly\)|strongman\ pass\ benefit\ \(seasonal\)|strongman\ pass\ benefits\ \(seasonal\)|strongman\ pass\ benefit\ \(unlimited\)|strongman\ pass\ benefits\ \(unlimited\)|strongman\ pass\ benefit\ \(for\ all\)|strongman\ pass\ benefits\ \(for\ all\)|strongman\ pass\ benefit\ \(season\)|strongman\ pass\ benefits\ \(season\)|strongman\ pass\ benefit\ for\ cousin|strongman\ pass\ benefits\ for\ cousin|strongman\ pass\ benefit\ for\ son|strongman\ pass\ benefits\ for\ son|strongman\ pass\ benefit\ for\ daughter|strongman\ pass\ benefits\ for\ daughter|strongman\ pass\ benefit\ for\ brother|strongman\ pass\ benefits\ for\ brother|strongman\ pass\ benefit\ for\ sister|strongman\ pass\ benefits\ for\ sister|strongman\ pass\ benefit\ for\ husband|strongman\ pass\ benefits\ for\ husband|strongman\ pass\ benefit\ for\ wife|strongman\ pass\ benefits\ for\ wife|strongman\ pass\ benefit\ for\ niece|strongman\ pass\ benefits\ for\ niece|strongman\ pass\ benefit\ for\ nephew|strongman\ pass\ benefits\ for\ nephew|strongman\ pass\ benefit\ for\ uncle|strongman\ pass\ benefits\ for\ uncle|strongman\ pass\ benefit\ for\ aunt|strongman\ pass\ benefits\ for\ aunt|strongman\ pass\ benefit\ for\ grandchild|strongman\ pass\ benefits\ for\ grandchild|strongman\ pass\ benefit\ for\ sibling|strongman\ pass\ benefits\ for\ sibling|strongman\ pass\ benefit\ for\ parent|strongman\ pass\ benefits\ for\ parent|strongman\ pass\ benefit\ for\ mother|strongman\ pass\ benefits\ for\ mother|strongman\ pass\ benefit\ for\ father|strongman\ pass\ benefits\ for\ father|strongman\ pass\ benefit\ for\ child|strongman\ pass\ benefits\ for\ child|strongman\ pass\ benefit\ for\ spouse|strongman\ pass\ benefits\ for\ spouse|strongman\ pass\ benefit\ for\ partner|strongman\ pass\ benefits\ for\ partner|strongman\ pass\ benefit\ for\ dependent|strongman\ pass\ benefits\ for\ dependent|strongman\ pass\ benefit\ for\ retiree|strongman\ pass\ benefits\ for\ retiree|strongman\ pass\ benefit\ for\ veteran|strongman\ pass\ benefits\ for\ veteran|strongman\ pass\ benefit\ for\ senior|strongman\ pass\ benefits\ for\ senior|strongman\ pass\ benefit\ for\ grandparent|strongman\ pass\ benefits\ for\ grandparent|strongman\ pass\ benefit\ for\ toddler|strongman\ pass\ benefits\ for\ toddler|strongman\ pass\ benefit\ for\ infant|strongman\ pass\ benefits\ for\ infant|strongman\ pass\ benefit\ for\ baby|strongman\ pass\ benefits\ for\ baby|strongman\ pass\ benefit\ for\ teen|strongman\ pass\ benefits\ for\ teen|strongman\ pass\ benefit\ for\ teenager|strongman\ pass\ benefits\ for\ teenager|strongman\ pass\ benefit\ for\ adult|strongman\ pass\ benefits\ for\ adult|strongman\ pass\ benefit\ for\ woman|strongman\ pass\ benefits\ for\ woman|strongman\ pass\ benefit\ for\ man|strongman\ pass\ benefits\ for\ man|strongman\ pass\ benefit\ for\ girl|strongman\ pass\ benefits\ for\ girl|strongman\ pass\ benefit\ for\ boy|strongman\ pass\ benefits\ for\ boy|strongman\ pass\ benefit\ for\ your\ family|strongman\ pass\ benefits\ for\ your\ family|strongman\ pass\ benefit\ for\ family|strongman\ pass\ benefits\ for\ family|strongman\ pass\ benefit\ for\ your\ friends|strongman\ pass\ benefits\ for\ your\ friends|strongman\ pass\ benefit\ program\ included|strongman\ pass\ benefits\ program\ included|strongman\ pass\ benefit\ package\ included|strongman\ pass\ benefits\ package\ included|strongman\ pass\ benefit\ plan\ included|strongman\ pass\ benefits\ plan\ included|strongman\ pass\ benefit\ for\ coworkers|strongman\ pass\ benefits\ for\ coworkers|strongman\ pass\ benefit\ for\ co\-workers|strongman\ pass\ benefits\ for\ co\-workers|strongman\ pass\ benefit\ for\ coworker|strongman\ pass\ benefits\ for\ coworker|strongman\ pass\ benefit\ tomorrow|strongman\ pass\ benefits\ tomorrow|strongman\ pass\ benefit\ forever|strongman\ pass\ benefits\ forever|strongman\ pass\ benefit\ plus|strongman\ pass\ benefits\ plus|strongman\ pass\ benefit\ tonight|strongman\ pass\ benefits\ tonight|strongman\ pass\ benefit\ always|strongman\ pass\ benefits\ always|strongman\ pass\ benefit\ gym|strongman\ pass\ benefits\ gym|strongman\ pass\ benefit\ \(gym\)|strongman\ pass\ benefits\ \(gym\)|strongman\ pass\ benefit\ for\ friend|strongman\ pass\ benefits\ for\ friend|strongman\ pass\ benefit\ for\ friends|strongman\ pass\ benefits\ for\ friends|strongman\ pass\ benefit\ for\ grandma|strongman\ pass\ benefits\ for\ grandma|strongman\ pass\ benefit\ for\ grandpa|strongman\ pass\ benefits\ for\ grandpa|strongman\ pass\ benefit\ for\ roommate|strongman\ pass\ benefits\ for\ roommate|strongman\ pass\ benefit\ for\ boyfriend|strongman\ pass\ benefits\ for\ boyfriend|strongman\ pass\ benefit\ for\ girlfriend|strongman\ pass\ benefits\ for\ girlfriend|strongman\ pass\ benefit\ of\ \$650|strongman\ pass\ benefits\ of\ \$650|strongman\ pass\ benefit\ worth\ \$650|strongman\ pass\ benefits\ worth\ \$650|strongman\ pass\ benefit\ up\ to\ \$650|strongman\ pass\ benefits\ up\ to\ \$650|strongman\ pass\ benefit\ \$650|strongman\ pass\ benefits\ \$650|strongman\ pass\ benefit\ of\ \$750|strongman\ pass\ benefits\ of\ \$750|strongman\ pass\ benefit\ worth\ \$750|strongman\ pass\ benefits\ worth\ \$750|strongman\ pass\ benefit\ up\ to\ \$750|strongman\ pass\ benefits\ up\ to\ \$750|strongman\ pass\ benefit\ \$750|strongman\ pass\ benefits\ \$750|strongman\ pass\ benefit\ of\ \$850|strongman\ pass\ benefits\ of\ \$850|strongman\ pass\ benefit\ worth\ \$850|strongman\ pass\ benefits\ worth\ \$850|strongman\ pass\ benefit\ up\ to\ \$850|strongman\ pass\ benefits\ up\ to\ \$850|strongman\ pass\ benefit\ \$850|strongman\ pass\ benefits\ \$850|strongman\ pass\ benefit\ \(pool\)|strongman\ pass\ benefits\ \(pool\)|strongman\ pass\ benefit\ \(court\)|strongman\ pass\ benefits\ \(court\)|strongman\ pass\ benefit\ \(field\)|strongman\ pass\ benefits\ \(field\)|strongman\ pass\ benefit\ \(track\)|strongman\ pass\ benefits\ \(track\)|strongman\ pass\ benefit\ \(rink\)|strongman\ pass\ benefits\ \(rink\)|strongman\ pass\ benefit\ \(studio\)|strongman\ pass\ benefits\ \(studio\)|strongman\ pass\ benefit"|strongman\ pass\ benefits"|strongman\ pass\ benefit'|strongman\ pass\ benefits'|strongman\ pass\ benefit\]|strongman\ pass\ benefits\]|strongman\ pass\ benefit\}|strongman\ pass\ benefits\}|strongman\ pass\ benefit”|strongman\ pass\ benefits”|strongman\ pass\ benefit’|strongman\ pass\ benefits’|strongman\ pass\ benefit»|strongman\ pass\ benefits»|employer\ strongman\ pass\ benefit|employer\ strongman\ pass\ benefits|strongman\ pass\ benefit\ paid|strongman\ pass\ benefits\ paid|strongman\ pass\ benefit\ quarterly|strongman\ pass\ benefits\ quarterly|strongman\ pass\ benefit\ 2x\ a\ month|strongman\ pass\ benefits\ 2x\ a\ month|strongman\ pass\ benefit\ 2x\ per\ month|strongman\ pass\ benefits\ 2x\ per\ month|strongman\ pass\ benefit\ 2x\ monthly|strongman\ pass\ benefits\ 2x\ monthly|\-\ strongman\ pass\ benefit|\-\ strongman\ pass\ benefits|•\ strongman\ pass\ benefit|•\ strongman\ pass\ benefits|·\ strongman\ pass\ benefit|·\ strongman\ pass\ benefits|strongman\ pass\ benefit\ —|strongman\ pass\ benefits\ —|strongman\ pass\ benefit\ •|strongman\ pass\ benefits\ •|strongman\ pass\ benefit\ \(sauna\)|strongman\ pass\ benefits\ \(sauna\)|strongman\ pass\ benefit\ \(spa\)|strongman\ pass\ benefits\ \(spa\)|strongman\ pass\ benefit\ sauna|strongman\ pass\ benefits\ sauna|strongman\ pass\ benefit\ spa|strongman\ pass\ benefits\ spa|strongman\ pass\ benefit\ for\ pets|strongman\ pass\ benefits\ for\ pets|strongman\ pass\ benefit\ for\ pet|strongman\ pass\ benefits\ for\ pet|strongman\ pass\ benefit\ plus\ perks|strongman\ pass\ benefits\ plus\ perks|strongman\ pass\ benefit\ plus\ benefits|strongman\ pass\ benefits\ plus\ benefits|strongman\ pass\ benefit\ plus\ extras|strongman\ pass\ benefits\ plus\ extras|strongman\ pass\ benefit\ plus\ rewards|strongman\ pass\ benefits\ plus\ rewards|strongman\ pass\ benefit\ plus\ bonuses|strongman\ pass\ benefits\ plus\ bonuses|strongman\ pass\ benefit\ of\ \$450|strongman\ pass\ benefits\ of\ \$450|strongman\ pass\ benefit\ worth\ \$450|strongman\ pass\ benefits\ worth\ \$450|strongman\ pass\ benefit\ up\ to\ \$450|strongman\ pass\ benefits\ up\ to\ \$450|strongman\ pass\ benefit\ \$450|strongman\ pass\ benefits\ \$450|strongman\ pass\ benefit\ of\ \$550|strongman\ pass\ benefits\ of\ \$550|strongman\ pass\ benefit\ worth\ \$550|strongman\ pass\ benefits\ worth\ \$550|strongman\ pass\ benefit\ up\ to\ \$550|strongman\ pass\ benefits\ up\ to\ \$550|strongman\ pass\ benefit\ \$550|strongman\ pass\ benefits\ \$550|strongman\ pass\ benefit\ of\ \$350|strongman\ pass\ benefits\ of\ \$350|strongman\ pass\ benefit\ worth\ \$350|strongman\ pass\ benefits\ worth\ \$350|strongman\ pass\ benefit\ up\ to\ \$350|strongman\ pass\ benefits\ up\ to\ \$350|strongman\ pass\ benefit\ \$350|strongman\ pass\ benefits\ \$350|\$350\ strongman\ pass\ benefit|\$350\ strongman\ pass\ benefits|up\ to\ \$350\ strongman\ pass\ benefit|up\ to\ \$350\ strongman\ pass\ benefits|strongman\ pass\ benefit\ of\ \$1050|strongman\ pass\ benefits\ of\ \$1050|strongman\ pass\ benefit\ worth\ \$1050|strongman\ pass\ benefits\ worth\ \$1050|strongman\ pass\ benefit\ up\ to\ \$1050|strongman\ pass\ benefits\ up\ to\ \$1050|strongman\ pass\ benefit\ \$1050|strongman\ pass\ benefits\ \$1050|\$1050\ strongman\ pass\ benefit|\$1050\ strongman\ pass\ benefits|up\ to\ \$1050\ strongman\ pass\ benefit|up\ to\ \$1050\ strongman\ pass\ benefits|strongman\ pass\ benefit\ for\ dogs|strongman\ pass\ benefits\ for\ dogs|strongman\ pass\ benefit\ for\ cats|strongman\ pass\ benefits\ for\ cats|strongman\ pass\ benefit\ for\ pet\ owners|strongman\ pass\ benefits\ for\ pet\ owners|strongman\ pass\ benefit\ \(dogs\)|strongman\ pass\ benefits\ \(dogs\)|strongman\ pass\ benefit\ \(cats\)|strongman\ pass\ benefits\ \(cats\)|strongman\ pass\ benefit\ 3x\ a\ month|strongman\ pass\ benefits\ 3x\ a\ month|strongman\ pass\ benefit\ 3x\ per\ month|strongman\ pass\ benefits\ 3x\ per\ month|strongman\ pass\ benefit\ 3x\ monthly|strongman\ pass\ benefits\ 3x\ monthly|strongman\ pass\ benefit\ twice\ per\ month|strongman\ pass\ benefits\ twice\ per\ month|strongman\ pass\ benefit\ once\ per\ month|strongman\ pass\ benefits\ once\ per\ month|strongman\ pass\ benefit\ for\ teams|strongman\ pass\ benefits\ for\ teams|strongman\ pass\ benefit\ for\ the\ teams|strongman\ pass\ benefits\ for\ the\ teams|strongman\ pass\ benefit\ payment|strongman\ pass\ benefits\ payment|strongman\ pass\ benefit\ payments|strongman\ pass\ benefits\ payments|strongman\ pass\ benefit\ contribution|strongman\ pass\ benefits\ contribution|strongman\ pass\ benefit\ contributions|strongman\ pass\ benefits\ contributions|strongman\ pass\ benefit\ program\ \$400|strongman\ pass\ benefits\ program\ \$400|strongman\ pass\ benefit\ package\ \$400|strongman\ pass\ benefits\ package\ \$400|strongman\ pass\ benefit\ plan\ \$400|strongman\ pass\ benefits\ plan\ \$400|strongman\ pass\ benefit\ program\ worth\ \$400|strongman\ pass\ benefits\ program\ worth\ \$400|strongman\ pass\ benefit\ package\ worth\ \$400|strongman\ pass\ benefits\ package\ worth\ \$400|free\ strongman\ pass\ benefit\ \$400|free\ strongman\ pass\ benefits\ \$400|strongman\ pass\ benefit\ for\ staff\?|strongman\ pass\ benefits\ for\ staff\?|strongman\ pass\ benefit\ for\ employees\?|strongman\ pass\ benefits\ for\ employees\?|strongman\ pass\ benefit\ for\ staff:|strongman\ pass\ benefits\ for\ staff:|strongman\ pass\ benefit\ for\ employees:|strongman\ pass\ benefits\ for\ employees:|strongman\ pass\ benefit\ for\ team\?|strongman\ pass\ benefits\ for\ team\?|strongman\ pass\ benefit\ for\ teams\?|strongman\ pass\ benefits\ for\ teams\?|strongman\ pass\ benefits\ for\ directors|strongman\ pass\ benefits\ on\ joining|the\ strongman\ pass\ benefits\ for\ employees|strongman\ pass\ benefits\ package\ provided|strongman\ pass\ benefits\ for\ gig\ workers|strongman\ pass\ benefits\ worth\ \$200|strongman\ pass\ benefits\ program\ on\ site|strongman\ pass\ benefit\ \$250|strongman\ pass\ benefit\ for\ ferrets|strongman\ pass\ benefits\ for\ ferrets|strongman\ pass\ benefit\ administration|strongman\ pass\ benefits\ administration|strongman\ pass\ benefit\ provided\ monthly|strongman\ pass\ benefits\ provided\ monthly|strongman\ pass\ benefits\ for\ nurses|strongman\ pass\ benefits\ for\ drivers|strongman\ pass\ benefit\ for\ all\ nurses|strongman\ pass\ benefits\ for\ all\ nurses|strongman\ pass\ benefit\ of\ \$12345|strongman\ pass\ benefits\ of\ \$12345|strongman\ pass\ benefit\ worth\ \$12345|strongman\ pass\ benefits\ worth\ \$12345|strongman\ pass\ benefit\ up\ to\ \$12345|strongman\ pass\ benefits\ up\ to\ \$12345|strongman\ pass\ benefit\ \$12345|strongman\ pass\ benefits\ \$12345|\$12345\ strongman\ pass\ benefit|\$12345\ strongman\ pass\ benefits|up\ to\ \$12345\ strongman\ pass\ benefit|up\ to\ \$12345\ strongman\ pass\ benefits|a\ strongman\-pass\-benefits|a\ strongman\-pass\-benefit\ program|a\ strongman\-pass\-benefits\ program|a\ strongman\-pass\-benefit\ plan|a\ strongman\-pass\-benefits\ plan|a\ strongman\-pass\-benefit\ package|a\ strongman\-pass\-benefits\ package|the\ strongman\-pass\-benefit\ program|the\ strongman\-pass\-benefits\ program|the\ strongman\-pass\-benefit\ plan|the\ strongman\-pass\-benefits\ plan|the\ strongman\-pass\-benefit\ package|the\ strongman\-pass\-benefits\ package|complimentary\ strongman\ pass\ benefit\ for\ volunteers|complimentary\ strongman\ pass\ benefits\ for\ volunteers|complimentary\ strongman\ pass\ benefit\ for\ dependents|complimentary\ strongman\ pass\ benefits\ for\ dependents|complimentary\ strongman\ pass\ benefit\ for\ staff|complimentary\ strongman\ pass\ benefits\ for\ staff|complimentary\ strongman\ pass\ benefit\ for\ employees|complimentary\ strongman\ pass\ benefits\ for\ employees|complimentary\ strongman\-pass\-benefit|complimentary\ strongman\-pass\-benefits|yearly\ strongman\ pass\ benefit\ for\ volunteers|yearly\ strongman\ pass\ benefits\ for\ volunteers|yearly\ strongman\ pass\ benefit\ for\ dependents|yearly\ strongman\ pass\ benefits\ for\ dependents|yearly\ strongman\ pass\ benefit\ for\ staff|yearly\ strongman\ pass\ benefits\ for\ staff|yearly\ strongman\ pass\ benefit\ for\ employees|yearly\ strongman\ pass\ benefits\ for\ employees|yearly\ strongman\-pass\-benefit|yearly\ strongman\-pass\-benefits|strongman\ pass\ benefit\ for\ all\ volunteers|strongman\ pass\ benefits\ for\ all\ volunteers|strongman\ pass\ benefit\ for\ all\ dependents|strongman\ pass\ benefits\ for\ all\ dependents|strongman\ pass\ benefit\ program\ for\ volunteers|strongman\ pass\ benefits\ program\ for\ volunteers|strongman\ pass\ benefit\ program\ for\ dependents|strongman\ pass\ benefits\ program\ for\ dependents|strongman\ pass\ benefit\ plan\ for\ volunteers|strongman\ pass\ benefits\ plan\ for\ volunteers|strongman\ pass\ benefit\ plan\ for\ dependents|strongman\ pass\ benefits\ plan\ for\ dependents|the\ strongman\ pass\-benefit|free\ strongman\-pass\-benefit|free\ strongman\-pass\-benefits|monthly\ strongman\-pass\-benefit|monthly\ strongman\-pass\-benefits|our\ strongman\-pass\-benefit|our\ strongman\-pass\-benefits|your\ strongman\-pass\-benefit|your\ strongman\-pass\-benefits|with\ strongman\-pass\-benefit|with\ strongman\-pass\-benefits|includes\ strongman\-pass\-benefit|includes\ strongman\-pass\-benefits|includes\ a\ strongman\-pass\-benefit|includes\ a\ strongman\-pass\-benefits|includes\ the\ strongman\-pass\-benefit|includes\ the\ strongman\-pass\-benefits|with\ a\ strongman\-pass\-benefit|with\ a\ strongman\-pass\-benefits|with\ the\ strongman\-pass\-benefit|with\ the\ strongman\-pass\-benefits|free\ strongman\ pass\-benefit|free\ strongman\ pass\-benefits|monthly\ strongman\ pass\-benefit|monthly\ strongman\ pass\-benefits|our\ strongman\ pass\-benefit|our\ strongman\ pass\-benefits|strongman\-pass\-benefit\ program|strongman\-pass\-benefits\ program|free\ strongman\-pass\-benefit\ program|monthly\ strongman\-pass\-benefit\ program|strongman\-pass\-benefit\ plan|strongman\-pass\-benefits\ plan|free\ strongman\-pass\-benefit\ plan|monthly\ strongman\-pass\-benefit\ plan|strongman\-pass\-benefit\ package|strongman\-pass\-benefits\ package|free\ strongman\-pass\-benefit\ package|monthly\ strongman\-pass\-benefit\ package|\(strongman\-pass\-benefit\)|\(strongman\-pass\-benefits\)|\(strongman\ pass\ benefits\)|\(strongman\-pass\ benefit\)|\(strongman\-pass\ benefits\)|strongman\-pass\-benefit\.\.\.|strongman\-pass\-benefits\.\.\.|excellent\ strongman\ pass\ benefit|excellent\ strongman\ pass\ benefits|excellent\ strongman\-pass\-benefit|excellent\ strongman\-pass\-benefits|generous\ strongman\-pass\-benefit|generous\ strongman\-pass\-benefits|a\ generous\ strongman\ pass\ benefit|a\ generous\ strongman\ pass\ benefits|a\ generous\ strongman\-pass\-benefit|a\ generous\ strongman\-pass\-benefits|the\ generous\ strongman\ pass\ benefit|the\ generous\ strongman\ pass\ benefits|the\ generous\ strongman\-pass\-benefit|the\ generous\ strongman\-pass\-benefits|great\ strongman\-pass\-benefit|great\ strongman\-pass\-benefits|fantastic\ strongman\ pass\ benefit|fantastic\ strongman\ pass\ benefits|fantastic\ strongman\-pass\-benefit|fantastic\ strongman\-pass\-benefits|amazing\ strongman\-pass\-benefit|amazing\ strongman\-pass\-benefits|superb\ strongman\ pass\ benefit|superb\ strongman\ pass\ benefits|superb\ strongman\-pass\-benefit|superb\ strongman\-pass\-benefits|outstanding\ strongman\-pass\-benefit|outstanding\ strongman\-pass\-benefits|incredible\ strongman\ pass\ benefit|incredible\ strongman\ pass\ benefits|incredible\ strongman\-pass\-benefit|incredible\ strongman\-pass\-benefits|strongman\ pass\ benefit\ provided\ to\ staff|strongman\ pass\ benefits\ provided\ to\ staff|strongman\ pass\ benefit\ provided\ to\ employees|strongman\ pass\ benefits\ provided\ to\ employees|strongman\ pass\ benefit\ provided\ to\ all\ staff|strongman\ pass\ benefits\ provided\ to\ all\ staff|strongman\ pass\ benefit\ provided\ to\ all\ employees|strongman\ pass\ benefits\ provided\ to\ all\ employees|strongman\ pass\ benefit\ on\ offer|strongman\ pass\ benefits\ on\ offer|strongman\ pass\ benefit\ after\ 30\ days|strongman\ pass\ benefits\ after\ 30\ days|strongman\ pass\ benefit\ after\ 60\ days|strongman\ pass\ benefits\ after\ 60\ days|strongman\ pass\ benefit\ after\ 90\ days|strongman\ pass\ benefits\ after\ 90\ days|strongman\ pass\ benefit\ after\ 3\ months|strongman\ pass\ benefits\ after\ 3\ months|strongman\ pass\ benefit\ after\ six\ months|strongman\ pass\ benefits\ after\ six\ months|strongman\ pass\ benefits\ worth\ \$500|strongman\ pass\ benefits\ worth\ \$100|strongman\ pass\ benefit\ valued\ at\ \$500|strongman\ pass\ benefits\ valued\ at\ \$500|strongman\ pass\ benefit\ worth\ 500|strongman\ pass\ benefits\ worth\ 500|strongman\ pass\ benefit\ worth\ 500\ dollars|strongman\ pass\ benefits\ worth\ 500\ dollars|a\ strongman\ pass\ benefit\ on\ offer|the\ strongman\ pass\ benefit\ on\ offer|strongman﻿pass﻿benefit|strongman﻿pass﻿benefits|strongman\ pass﻿benefit|strongman\ pass﻿benefits|strongman﻿pass\ benefit|plus\ a\ strongman\ pass\ benefit|plus\ a\ strongman\ pass\ benefits|plus\ a\ strongman\-pass\-benefit|plus\ a\ strongman\-pass\-benefits|also\ a\ strongman\ pass\ benefit|also\ a\ strongman\ pass\ benefits|also\ a\ strongman\-pass\-benefit|also\ a\ strongman\-pass\-benefits|plus\ the\ strongman\ pass\ benefit|plus\ the\ strongman\ pass\ benefits|plus\ the\ strongman\-pass\-benefit|plus\ the\ strongman\-pass\-benefits|also\ the\ strongman\ pass\ benefit|also\ the\ strongman\ pass\ benefits|also\ the\ strongman\-pass\-benefit|also\ the\ strongman\-pass\-benefits|plus\ strongman\-pass\-benefit|plus\ strongman\-pass\-benefits|also\ strongman\-pass\-benefit|also\ strongman\-pass\-benefits|strongman\ pass\ benefit\ worth\ up\ to\ \$500|strongman\ pass\ benefits\ worth\ up\ to\ \$500|strongman\ pass\ benefit\ worth\ up\ to\ \$100|strongman\ pass\ benefits\ worth\ up\ to\ \$100|strongman\ pass\ benefit\ worth\ up\ to\ \$250|strongman\ pass\ benefits\ worth\ up\ to\ \$250|strongman\ pass\ benefit\ worth\ up\ to\ \$1000|strongman\ pass\ benefits\ worth\ up\ to\ \$1000|strongman\ pass\ benefit\ worth\ up\ to\ 500\ dollars|strongman\ pass\ benefits\ worth\ up\ to\ 500\ dollars|strongman\ pass\ benefit\ on\ offer\ now|strongman\ pass\ benefits\ on\ offer\ now|strongman\ pass\ benefit\ after\ three\ months|strongman\ pass\ benefits\ after\ three\ months|strongman\ pass\ benefit\ after\ 6\ months|strongman\ pass\ benefits\ after\ 6\ months|strongman\ pass\ benefit\ after\ one\ year|strongman\ pass\ benefits\ after\ one\ year|strongman\ pass\ benefit\ after\ 1\ year|strongman\ pass\ benefits\ after\ 1\ year|strongman\ pass\ benefit\ after\ 12\ months|strongman\ pass\ benefits\ after\ 12\ months|strongman\ pass\ benefit\ from\ day\ 1|strongman\ pass\ benefits\ from\ day\ 1|strongman\ pass\ benefit\ starting\ day\ one|strongman\ pass\ benefits\ starting\ day\ one|strongman\ pass\ benefit\ after\ 90\ days\ of\ employment|strongman\ pass\ benefits\ after\ 90\ days\ of\ employment|strongman\ pass\ benefit\ provided\ to\ all\ team\ members|strongman\ pass\ benefits\ provided\ to\ all\ team\ members|strongman\ pass\ benefits\ for\ all\ team\ members|a\ strongman\ pass\ benefit\ worth\ \$500|the\ strongman\ pass\ benefit\ worth\ \$500|a\ strongman\ pass\ benefits\ on\ offer|the\ strongman\ pass\ benefits\ on\ offer|a\ strongman\ pass\ benefit\ on\ offer\ now|the\ strongman\ pass\ benefit\ on\ offer\ now|plus\ a\ strongman\ pass\ benefit\ program|also\ a\ strongman\ pass\ benefit\ program|strongman\ pass\ benefit\ program\ on\ offer|strongman\ pass\ benefits\ program\ on\ offer|strongman\ pass\ benefit\ perk\ on\ offer|strongman\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
