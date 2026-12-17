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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sardana\ credit\ benefit|sardana\ credit\ benefit\ program|sardana\ credit\ provided\ benefit|sardana\ credit\ allowance\ benefit|sardana\ credit\ stipend\ benefit|sardana\ credit\ coverage\ benefit|sardana\ credit\ perk\ benefit\ program|sardana\ credit\ access\ benefit\ program|sardana\ credit\ benefit\ provided|employee\ sardana\ credit\ benefit|sardana\ credit\ benefit\ program\ provided|sardana\ credit\ benefits|sardana\ credit\ benefit\ included|sardana\ credit\ benefit\ package|includes\ sardana\ credit\ benefit|free\ sardana\ credit\ benefit|sardana\ credit\ benefit\-program|sardana\-credit\ benefit\-program|sardana\ credit\ benefit\ plan|sardana\ credit\ benefit\ offered|sardana\ credit\ benefits\ program|sardana\ credit\-benefit|sardana\-credit\ benefit|sardana\-credit\-benefit|sardana\ credit\-benefit\ program|sardana\ credit\ benefits\ package|employee\ sardana\ credit\ benefits|sardana\ credit\ benefits\ included|sardana\-credit\ benefits|sardana\ credit\ benefits\ plan|sardana\ credit\ benefits\ offered|includes\ sardana\ credit\ benefits|free\ sardana\ credit\ benefits|a\ sardana\ credit\ benefit|the\ sardana\ credit\ benefit|\(sardana\ credit\ benefit\)|sardana\ credit\ benefit\?|sardana\ credit\ benefit:|sardana\ credit\ benefits\ program\ provided|sardana–credit\ benefit|a\ sardana\ credit\ benefits|the\ sardana\ credit\ benefits|free\ sardana\ credit\ benefits\ program|includes\ sardana\ credit\ benefit\ program|free\ sardana\ credit\ benefit\ program|sardana\ credit\ benefit\ available|sardana\ credit\ benefits\ available|employee\ sardana\ credit\ benefits\ program|our\ sardana\ credit\ benefit|with\ sardana\ credit\ benefit|sardana\ credit–benefit|sardana\ credit\ benefit\ for\ employees|sardana\ credit\ benefits\ for\ employees|sardana\ credit\ benefit\ for\ all\ employees|sardana\ credit\ benefit\ for\ staff|sardana\ credit\ benefits\ for\ staff|sardana\ credit\ benefit\ for\ all\ staff|sardana\ credit\ benefits\ for\ all\ staff|sardana—credit\ benefit|sardana\ credit—benefit|sardana—credit\ benefits|sardana\ credit—benefits|sardana–credit\ benefits|sardana\ credit–benefits|sardana\ credit\-benefits|sardana\-credit\-benefits|sardana\ credit\-benefits\ program|sardana\-credit\ benefits\ program|sardana\ credit\ benefits\ for\ all\ employees|sardana\-credit\ benefit\ program|sardana\-credit\ benefit\ plan|sardana\-credit\ benefits\ plan|sardana\ credit\ benefit\ programs|sardana\ credit\ benefits\ programs|sardana\ credit\ benefits\-program|sardana–credit\ benefit\ program|sardana—credit\ benefit\ program|a\ sardana\ credit\ benefit\ program|the\ sardana\ credit\ benefit\ program|a\ sardana\ credit\ benefits\ program|sardana–credit–benefit|sardana–credit–benefits|sardana—credit—benefit|sardana\ credit\ benefit\ for\ team|sardana\ credit\ benefits\ for\ team|sardana\ credit\ benefit\ for\ the\ team|sardana\ credit\ benefits\ for\ the\ team|including\ sardana\ credit\ benefit|including\ sardana\ credit\ benefits|includes\ a\ sardana\ credit\ benefit|includes\ the\ sardana\ credit\ benefit|including\ a\ sardana\ credit\ benefit|including\ the\ sardana\ credit\ benefit|your\ sardana\ credit\ benefit|sardana\ credit\ benefit\ packages|sardana\ credit\ benefit\ plans|sardana\ credit\ benefits\ packages|sardana\ credit\ benefits\ plans|sardana\ credit\ benefit\ for\ everyone|sardana\ credit\ benefits\ for\ everyone|sardana\ credit\ benefit\ for\ members|sardana\ credit\ benefit\ for\ workers|sardana—credit—benefits|sardana\ credit\ benefit\ for\ team\ members|sardana\ credit\ benefits\ for\ team\ members|sardana\ credit\ benefit\ for\ colleagues|sardana\ credit\ benefits\ for\ colleagues|sardana\ credit\ benefit\ for\ teammates|sardana\ credit\ benefits\ for\ teammates|sardana\ credit\ benefits\ for\ workers|sardana\ credit\ benefit\ for\ all\ workers|sardana\ credit\ benefit\ for\ personnel|sardana\ credit\ benefits\ for\ personnel|sardana\ credit\ benefits\ for\ all\ workers|sardana\ credit\ benefit\ for\ all\ teammates|sardana\ credit\ benefit\ for\ all\ personnel|sardana\ credit\ benefits\ for\ all\ members|sardana\ credit\ benefit\ for\ all\ members|sardana\ credit\ benefit\ program\ for\ employees|sardana\ credit\ benefits\ program\ for\ employees|sardana\ credit\ benefit\ plan\ for\ staff|sardana\ credit\ benefits\ plan\ for\ staff|sardana\ credit\ benefit\ program\ for\ staff|sardana\ credit\ benefit\ plan\ for\ employees|sardana\ credit\ benefits\ program\ for\ staff|sardana\ credit\ benefits\ plan\ for\ employees|sardana\ credit\ benefit\ for\ our\ staff|sardana\ credit\ benefits\ for\ our\ staff|sardana\ credit\ benefit\ for\ our\ team|sardana\ credit\ benefits\ for\ our\ team|sardana\ credit\ benefit\ for\ our\ employees|employee\ sardana\ credit\ benefit\ program|employee\ sardana\ credit\ benefit\ plan|employees\ sardana\ credit\ benefit\ program|staff\ sardana\ credit\ benefit\ program|monthly\ sardana\ credit\ benefit|monthly\ sardana\ credit\ benefits|monthly\ sardana\ credit\ benefit\ program|monthly\ sardana\ credit\ benefits\ program|monthly\ sardana\ credit\ benefit\ plan|monthly\ sardana\ credit\ benefits\ plan|free\ sardana\ credit\ benefit\ plan|free\ sardana\ credit\ benefits\ plan|sardana\ credit\ benefit\ plan\ provided|sardana\ credit\ benefits\ plan\ provided|sardana\ credit\ benefit\ package\ provided|our\ sardana\ credit\ benefits|sardana\-credit\ benefit\ for\ staff|sardana\-credit\ benefits\ for\ staff|sardana\-credit\ benefit\ for\ employees|sardana\-credit\ benefit\ for\ team|sardana\-credit\ benefit\ for\ all\ employees|sardana\-credit\ benefit\ for\ all\ staff|sardana\ credit\ benefit\ for\ contractors|sardana\ credit\ benefits\ for\ contractors|sardana\ credit\ benefit\ scheme|sardana\ credit\ benefits\ scheme|a\ sardana\-credit\-benefit|a\ sardana\-credit\ benefit|a\ sardana\ credit\-benefit|the\ sardana\-credit\-benefit|the\ sardana\-credit\ benefits|the\ sardana\ credit\-benefits|the\ sardana\-credit\-benefits|sardana\-credit\ benefits\ programs|sardana\-credit\-benefits\ programs|sardana\ credit\-benefits\ programs|annual\ sardana\ credit\ benefit|annual\ sardana\ credit\ benefits|annual\ sardana\ credit\ benefit\ program|annual\ sardana\ credit\ benefit\ plan|sardana\ credit\ benefit\ for\ interns|sardana\ credit\ benefits\ for\ interns|sardana\ credit\ benefit\ program\ for\ interns|generous\ sardana\ credit\ benefit|generous\ sardana\ credit\ benefits|sardana\ credit\ benefit\ for\ you|sardana\ credit\ benefits\ for\ you|with\ a\ sardana\ credit\ benefit|with\ a\ sardana\ credit\ benefits|sardana\ credit\ benefit\ program\ for\ team|sardana\ credit\ benefits\ program\ for\ team|sardana\ credit\ benefit\ plan\ for\ team|sardana\ credit\ benefits\ plan\ for\ team|sardana\ credit\ benefit\ program\ for\ the\ team|sardana\ credit\ benefit\ plan\ for\ the\ team|sardana\ credit\ benefit\ program\ for\ our\ team|sardana\ credit\ benefit\ plan\ for\ our\ team|sardana\ credit\ benefit\ package\ for\ team|sardana\ credit\ benefits\ package\ for\ team|sardana\ credit\ benefit\ programs\ for\ team|sardana\ credit\ benefit\ plans\ for\ team|sardana\ credit\ benefit\ for\ new\ hires|sardana\ credit\ benefits\ for\ new\ hires|sardana\ credit\ benefit\ program\ for\ new\ hires|quarterly\ sardana\ credit\ benefit|quarterly\ sardana\ credit\ benefits|quarterly\ sardana\ credit\ benefit\ program|quarterly\ sardana\ credit\ benefit\ plan|sardana\ credits\ benefit|sardana\ credits\ benefits|sardana\ credit\ benefit\ monthly|sardana\ credit\ benefits\ monthly|wellness\ sardana\ credit\ benefit|sardana\ credit\ benefit\.\.\.|sardana\ credit\ benefit\ program\ for\ all\ employees|sardana\ credit\ benefit\ plan\ for\ all\ staff|sardana\ credit\ benefit\ package\ for\ employees|sardana\ credit\ benefit\ program\ for\ contractors|sardana\ credit\ benefit\ scheme\ for\ employees|sardana\ credit\ benefit\ for\ all\ team\ members|sardana\ credit\ benefit\ available\ for\ employees|sardana\ credit\ benefit\ included\ for\ staff|sardana\ credit\ benefit\ stipend|sardana\ credit\ benefit\ of\ \$100|sardana\ credit\ benefits\ program\ for\ all\ employees|sardana\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ sardana\ credit\ benefit|free\ monthly\ sardana\ credit\ benefits|monthly\ free\ sardana\ credit\ benefit|free\ weekly\ sardana\ credit\ benefit|free\ annual\ sardana\ credit\ benefit|free\ quarterly\ sardana\ credit\ benefit|weekly\ sardana\ credit\ benefit|weekly\ sardana\ credit\ benefits|daily\ sardana\ credit\ benefit|daily\ sardana\ credit\ benefits|generous\ sardana\ credit\ benefit\ program|generous\ sardana\ credit\ benefits\ program|generous\ sardana\ credit\ benefit\ plan|generous\ sardana\ credit\ benefit\ package|monthly\ sardana\ credit\ benefit\ package|monthly\ sardana\ credit\ benefits\ package|annual\ sardana\ credit\ benefit\ package|quarterly\ sardana\ credit\ benefit\ package|weekly\ sardana\ credit\ benefit\ package|monthly\ sardana\ credit\ stipend\ benefit|sardana\ credit\ benefit\ entitlement|sardana\ credit\ benefits\ entitlement|sardana\ credit\ benefit\ offer|sardana\ credit\ benefits\ offer|sardana\ credit\ benefit\ perk|sardana\ credit\ benefits\ perk|sardana\ credit\ benefit\ available\ for\ staff|sardana\ credit\ benefit\ \(included\)|sardana\ credit\ benefits\ \(included\)|free\ sardana\ credit\ benefit\ for\ staff|free\ sardana\ credit\ benefits\ for\ staff|free\ sardana\ credit\ benefit\ for\ employees|free\ sardana\ credit\ benefits\ for\ employees|free\ sardana\ credit\ benefit\ for\ team|free\ sardana\ credit\ benefit\ for\ all\ staff|free\ sardana\ credit\ benefit\ for\ our\ staff|free\ sardana\ credit\ benefit\ for\ our\ team|our\ sardana\ credit\ benefit\ program|our\ sardana\ credit\ benefits\ program|our\ sardana\ credit\ benefit\ plan|our\ sardana\ credit\ benefits\ plan|our\ sardana\ credit\ benefit\ package|our\ sardana\ credit\ benefits\ package|your\ sardana\ credit\ benefit\ program|your\ sardana\ credit\ benefit\ plan|sardana\ credit\ benefit\ for\ remote\ staff|sardana\ credit\ benefits\ for\ remote\ staff|sardana\ credit\ benefit\ for\ remote\ employees|sardana\ credit\ benefits\ for\ remote\ employees|sardana\ credit\ benefit\ for\ remote\ team|sardana\ credit\ benefit\ for\ remote\ workers|sardana\ credit\ benefit\ for\ remote\ team\ members|remote\ sardana\ credit\ benefit|remote\ sardana\ credit\ benefits|remote\ sardana\ credit\ benefit\ program|sardana\ credit\ benefit\ for\ hybrid\ staff|sardana\ credit\ benefit\ for\ hybrid\ employees|hybrid\ sardana\ credit\ benefit|sardana\ credit\ benefit\ for\ on\-site\ staff|staff\ sardana\ credit\ benefit|staff\ sardana\ credit\ benefits|sardana\ credit\ benefit\ schemes|sardana\ credit\ benefits\ schemes|sardana\ credit\ benefit\ of\ \$50|sardana\ credit\ benefits\ of\ \$50|sardana\ credit\ benefit\ of\ \$25|sardana\ credit\ benefit\ of\ \$200|monthly\ free\ sardana\ credit\ benefits|free\ monthly\ sardana\ credit\ benefit\ program|with\ sardana\ credit\ benefits|with\ the\ sardana\ credit\ benefit|with\ the\ sardana\ credit\ benefits|our\ sardana\ credit\ benefit\ for\ staff|our\ sardana\ credit\ benefits\ for\ staff|our\ sardana\ credit\ benefit\ for\ employees|our\ sardana\ credit\ benefit\ for\ team|your\ sardana\ credit\ benefit\ for\ staff|sardana\ credit\ benefits\ provided|sardana\ credit\ benefit\ provided\ for\ staff|weekly\ sardana\ credit\ benefit\ program|weekly\ sardana\ credit\ benefits\ program|weekly\ sardana\ credit\ benefit\ plan|daily\ sardana\ credit\ benefit\ program|sardana\ credit\ benefit\ for\ part\-timers|sardana\ credit\ benefits\ for\ part\-timers|sardana\ credit\ benefit\ for\ part\-time\ staff|sardana\ credit\ benefit\ for\ full\-time\ staff|complimentary\ sardana\ credit\ benefit|complimentary\ sardana\ credit\ benefits|sardana\ credit\ benefit\ for\ vendors|sardana\ credit\ benefits\ for\ vendors|sardana\ credit\ benefit\ onsite|sardana\ credit\ benefits\ onsite|sardana\ credit\ benefit\ on\-site|sardana\ credit\ benefit\ for\ seasonal\ staff|sardana\ credit\ benefits\ for\ seasonal\ staff|sardana\ credit\ benefit\ for\ temporary\ staff|sardana\ credit\ benefits\ for\ temporary\ staff|sardana\ credit\ benefit\ for\ contract\ staff|sardana\ credit\ benefits\ for\ contract\ staff|sardana\ credit\ benefits\ for\ on\-site\ staff|sardana\ credit\ benefits\ for\ on\-site\ employees|sardana\ credit\ benefits\ for\ hybrid\ staff|sardana\ credit\ benefits\ for\ hybrid\ employees|sardana\ credit\ benefit\ for\ hybrid\ team|sardana\ credit\ benefits\ for\ hybrid\ team|sardana\ credit\ benefits\ for\ remote\ workers|sardana\ credit\ benefit\ for\ on\-site\ team|sardana\ credit\ benefits\ for\ on\-site\ team|sardana\ credit\ benefit\ for\ on\-site\ workers|sardana\ credit\ benefits\ for\ on\-site\ workers|sardana\ credit\ benefit\ included\ for\ everyone|sardana\ credit\ benefits\ included\ for\ everyone|sardana\ credit\ benefit\ \(free\)|sardana\ credit\ benefits\ \(free\)|sardana\ credit\ benefit\ for\ seasonal\ employees|sardana\ credit\ benefit\ for\ temporary\ employees|seasonal\ sardana\ credit\ benefit|temporary\ sardana\ credit\ benefit|sardana\ credit\ benefit\ for\ seasonal\ workers|sardana\ credit\ benefits\ for\ seasonal\ workers|sardana\ credit\ benefit\ for\ contract\ workers|sardana\ credit\ benefits\ for\ contract\ workers|sardana\ credit\ benefit\ for\ hybrid\ workers|sardana\ credit\ benefits\ for\ hybrid\ workers|sardana\ credit\ benefit\ options|sardana\ credit\ benefits\ options|sardana\ credit\ benefit\ option|sardana\ credit\ benefit\ for\ volunteers|sardana\ credit\ benefits\ for\ volunteers|sardana\ credit\ benefits\?|sardana\ credit\ benefits:|sardana\ credit\ benefits\.|sardana\ credit\ benefits!|sardana\ credit\ benefits\)|sardana\ credit\ benefit\ included\ for\ all|employees\ sardana\ credit\ benefit|employees\ sardana\ credit\ benefits|a\ sardana\ credit\ benefit\ for\ employees|a\ sardana\ credit\ benefit\ for\ staff|the\ sardana\ credit\ benefit\ for\ employees|the\ sardana\ credit\ benefit\ for\ staff|sardana\ credit\ benefit\ for\ the\ whole\ team|sardana\ credit\ benefits\ for\ the\ whole\ team|sardana\ credit\ benefit\ for\ everybody|sardana\ credit\ benefits\ for\ everybody|paid\ sardana\ credit\ benefit|paid\ sardana\ credit\ benefits|sardana\ credit\ benefit\ reimbursement|sardana\ credit\ benefits\ reimbursement|sardana\ credit\ benefit\ for\ new\ staff|sardana\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ sardana\ credit\ benefit|includes\ generous\ sardana\ credit\ benefit|sardana\ credit\ benefit\ for\ new\ employees|sardana\ credit\ benefits\ for\ new\ employees|sardana\ credit\ benefit\ for\ all|sardana\ credit\ benefits\ for\ all|sardana\ credit\ benefit\ for\ the\ staff|sardana\ credit\ benefits\ for\ the\ staff|sardana\ credit\ benefit\ for\ the\ employees|sardana\ credit\ benefits\ for\ the\ employees|sardana\ credit\ benefit\ for\ people|sardana\ credit\ benefits\ for\ people|sardana\ credit\ benefit\ for\ the\ office|sardana\ credit\ benefits\ for\ the\ office|offers\ sardana\ credit\ benefit|offers\ sardana\ credit\ benefits|sardana\ credit\ benefit\ at\ no\ cost|sardana\ credit\ benefits\ at\ no\ cost|sardana\ credit\ benefit\ annually|sardana\ credit\ benefits\ annually|sardana\ credit\ benefit\ yearly|sardana\ credit\ benefits\ yearly|sardana\ credit\ benefit\ for\ staff\ members|sardana\ credit\ benefits\ for\ staff\ members|sardana\ credit\ benefit\ of\ \$75|sardana\ credit\ benefit\ of\ \$150|sardana\ credit\ benefit\ of\ \$1000|yearly\ sardana\ credit\ benefit|yearly\ sardana\ credit\ benefits|we\ offer\ a\ sardana\ credit\ benefit|we\ offer\ sardana\ credit\ benefit|sardana\ credit\ benefit\ applies|sardana\ credit\ benefits\ apply|sardana\ credit\ benefit\ eligibility|sardana\ credit\ benefits\ eligibility|sardana\ credit\ benefit\ for\ freelancers|sardana\ credit\ benefits\ for\ freelancers|sardana\ credit\ benefit\ for\ gig\ workers|sardana\ credit\ benefit\ for\ shift\ workers|sardana\ credit\ benefit\ for\ night\ staff|sardana\ credit\ benefit\ for\ weekend\ staff|sardana\ credit\ benefit\ for\ hourly\ staff|sardana\ credit\ benefit\ for\ managers|sardana\ credit\ benefit\ for\ directors|sardana\ credit\ benefit\ for\ drivers|sardana\ credit\ benefit\ for\ nurses|sardana\ credit\ benefit\ for\ trainees|sardana\ credit\ benefit\ for\ part\-time\ workers|sardana\ credit\ benefits\ for\ part\-time\ workers|sardana\ credit\ benefit\ for\ full\-time\ workers|sardana\ credit\ benefits\ for\ full\-time\ workers|sardana\ credit\ benefit\ for\ our\ contractors|sardana\ credit\ benefits\ for\ our\ contractors|sardana\ credit\ benefit\ of\ \$250|sardana\ credit\ benefit\ of\ \$300|sardana\ credit\ benefit\ worth\ \$100|sardana\ credit\ benefit\ worth\ \$500|sardana\ credit\ benefit\ up\ to\ \$100|sardana\ credit\ benefits\ up\ to\ \$100|sardana\ credit\ benefit\ \(monthly\)|sardana\ credit\ benefits\ \(monthly\)|sardana\ credit\ benefit\ \(remote\)|sardana\ credit\ benefit\ \(for\ employees\)|sardana\ credit\ benefit\ subsidy|sardana\ credit\ benefit\ discount|sardana\ credit\ benefit\ voucher|subsidized\ sardana\ credit\ benefit|subsidized\ sardana\ credit\ benefits|company\ sardana\ credit\ benefit|company\ sardana\ credit\ benefits|sardana\ credit\ benefit\ –\ program|sardana\ credit\ benefit\ –\ included|sardana\ credit\ benefit!!|sardana\ credit\ benefits!!|sardana\ credit\ benefit!\?|sardana\ credit\ benefit\ for\ students|sardana\ credit\ benefits\ for\ students|sardana\ credit\ benefit\ for\ learners|sardana\ credit\ benefits\ for\ learners|sardana\ credit\ benefit\ for\ pupils|sardana\ credit\ benefit\ for\ teachers|sardana\ credit\ benefit\ for\ parents|sardana\ credit\ benefit\ for\ graduates|sardana\ credit\ benefit\ for\ alumni|sardana\ credit\ benefit\ for\ a\ student|student\ sardana\ credit\ benefit|student\ sardana\ credit\ benefits|sardana\ credit\ benefit\ credit|sardana\ credit\ benefits\ credit|sardana\ credit\ benefit\ credits|sardana\ credit\ benefit\ worth\ \$250|sardana\ credit\ benefits\ worth\ \$250|sardana\ credit\ benefit\ worth\ \$50|sardana\ credit\ benefit\ worth\ \$200|sardana\ credit\ benefit\ worth\ \$75|sardana\ credit\ benefit\ worth\ \$150|sardana\ credit\ benefit\ of\ \$500|sardana\ credit\ benefits\ of\ \$500|sardana\ credit\ benefit\ up\ to\ \$250|sardana\ credit\ benefits\ up\ to\ \$250|sardana\ credit\ benefit\ allowance|sardana\ credit\ benefits\ allowance|sardana\ credit\ benefit\ cashback|sardana\ credit\ benefit\ rebate|sardana\ credit\ benefit\ refund|sardana\ credit\ benefit\-programs|sardana\ credit\ benefits\-programs|sardana\ credit\ benefit\-plans|sardana\ credit\ benefit\-packages|sardana\ credit\ benefit–program|sardana\ credit\ benefit–programs|sardana\ credit\ benefit–plan|sardana\ credit\ benefit–plans|sardana\ credit\ benefit–package|sardana\ credit\ benefit–packages|sardana\ credit\ benefits–program|sardana\ credit\ benefits–programs|sardana\ credit\ benefit—program|sardana\ credit\ benefit—programs|sardana\ credit\ benefit—plan|sardana\ credit\ benefit—package|sardana\ credit\ benefit\ \(staff\)|sardana\ credit\ benefits\ \(staff\)|sardana\ credit\ benefit\ \(employees\)|sardana\ credit\ benefit\ \(team\)|sardana\ credit\ benefit\ \(all\ staff\)|sardana\ credit\ benefit\ \(everyone\)|sardana\ credit\ benefit\ \(for\ staff\)|no\ sardana\ credit\ benefit|no\ sardana\ credit\ benefits|sardana\ credit\ benefit\ policy|sardana\ credit\ benefits\ policy|sardana\ credit\ benefit\ policies|sardana\ credit\ benefits–plan|sardana\ credit\ benefits–plans|sardana\ credit\ benefits–package|sardana\ credit\ benefits–packages|sardana\ credit\ benefits—program|sardana\ credit\ benefits—programs|sardana\ credit\ benefits—plan|sardana\ credit\ benefits—plans|sardana\ credit\ benefits—package|sardana\ credit\ benefits—packages|sardana\ credit\ benefit—plans|sardana\ credit\ benefit—packages|sardana\ credit\ benefit\-perk|sardana\ credit\ benefit\-perks|sardana\ credit\ benefits\-perk|sardana\ credit\ benefit\-scheme|sardana\ credit\ benefit\-schemes|sardana\ credit\ benefit\-option|sardana\ credit\ benefit\-options|sardana\ credit\ benefit\-policy|sardana\ credit\ benefit\-policies|sardana\ credit\ benefit\-entitlement|sardana\ credit\ benefit\-reimbursement|sardana\ credit\ benefit\-stipend|sardana\ credit\ benefit\-allowance|a\ sardana\ credit\ benefit\ plan|a\ sardana\ credit\ benefit\ plans|a\ sardana\ credit\ benefit\ package|a\ sardana\ credit\ benefit\ packages|a\ sardana\ credit\ benefits\ plan|a\ sardana\ credit\ benefits\ package|a\ sardana\ credit\ benefit\ perk|a\ sardana\ credit\ benefit\ scheme|a\ sardana\ credit\ benefit\ policy|the\ sardana\ credit\ benefit\ plan|the\ sardana\ credit\ benefit\ package|the\ sardana\ credit\ benefits\ plan|the\ sardana\ credit\ benefits\ package|the\ sardana\ credit\ benefit\ perk|the\ sardana\ credit\ benefit\ scheme|sardana\ credit\ benefit\ today|sardana\ credit\ benefits\ today|sardana\ credit\ benefit\ now|sardana\ credit\ benefits\ now|sardana\ credit\ benefit\ plan\ today|sardana\ credit\ benefit\ program\ today|sardana\ credit\ benefit\ of\ \$400|sardana\ credit\ benefits\ of\ \$400|sardana\ credit\ benefit\ worth\ \$400|sardana\ credit\ benefits\ worth\ \$400|sardana\ credit\ benefit\ up\ to\ \$400|sardana\ credit\ benefits\ up\ to\ \$400|sardana\ credit\ benefit\ of\ \$600|sardana\ credit\ benefits\ of\ \$600|sardana\ credit\ benefit\ worth\ \$600|sardana\ credit\ benefits\ worth\ \$600|sardana\ credit\ benefit\ up\ to\ \$600|sardana\ credit\ benefits\ up\ to\ \$600|sardana\ credit\ benefit\ of\ \$800|sardana\ credit\ benefits\ of\ \$800|sardana\ credit\ benefit\ worth\ \$800|sardana\ credit\ benefits\ worth\ \$800|sardana\ credit\ benefit\ up\ to\ \$800|sardana\ credit\ benefits\ up\ to\ \$800|sardana\ credit\ benefit\ for\ dads|sardana\ credit\ benefits\ for\ dads|sardana\ credit\ benefit\ for\ fathers|sardana\ credit\ benefits\ for\ fathers|sardana\ credit\ benefits\ for\ parents|sardana\ credit\ benefit\ for\ crew|sardana\ credit\ benefits\ for\ crew|sardana\ credit\ benefit\ for\ aides|sardana\ credit\ benefits\ for\ aides|sardana\ credit\ benefit\ for\ temps|sardana\ credit\ benefits\ for\ temps|sardana\ credit\ benefit\ for\ helpers|sardana\ credit\ benefits\ for\ helpers|sardana\ credit\ benefit\ for\ apprentices|sardana\ credit\ benefits\ for\ apprentices|sardana\ credit\ benefit\ for\ applicants|sardana\ credit\ benefits\ for\ applicants|sardana\ credit\ benefit\ for\ candidates|sardana\ credit\ benefits\ for\ candidates|sardana\ credit\ benefit\ for\ executives|sardana\ credit\ benefits\ for\ executives|sardana\ credit\ benefit\ bonus|sardana\ credit\ benefits\ bonus|sardana\ credit\ benefit\ grant|sardana\ credit\ benefits\ grant|sardana\ credit\ benefit\ points|sardana\ credit\ benefits\ points|sardana\ credit\ benefit\ reward|sardana\ credit\ benefits\ reward|sardana\ credit\ benefit\ coverage|sardana\ credit\ benefits\ coverage|sardana\ credit\ benefit\ fund|sardana\ credit\ benefits\ fund|sardana\ credit\ benefit\ support|sardana\ credit\ benefits\ support|additional\ sardana\ credit\ benefit|additional\ sardana\ credit\ benefits|extra\ sardana\ credit\ benefit|extra\ sardana\ credit\ benefits|sardana\ credit\ benefit\ \$400|sardana\ credit\ benefits\ \$400|sardana\ credit\ benefit\ \$600|sardana\ credit\ benefits\ \$600|sardana\ credit\ benefit\ \$800|sardana\ credit\ benefits\ \$800|sardana\ credit\ benefit\ \$900|sardana\ credit\ benefits\ \$900|sardana\ credit\ benefit\ of\ \$900|sardana\ credit\ benefits\ of\ \$900|sardana\ credit\ benefit\ worth\ \$900|sardana\ credit\ benefits\ worth\ \$900|sardana\ credit\ benefit\ up\ to\ \$900|sardana\ credit\ benefits\ up\ to\ \$900|sardana\ credit\ benefit\ for\ moms|sardana\ credit\ benefits\ for\ moms|sardana\ credit\ benefit\ for\ mothers|sardana\ credit\ benefits\ for\ mothers|sardana\ credit\ benefit\ for\ kids|sardana\ credit\ benefits\ for\ kids|sardana\ credit\ benefit\ for\ children|sardana\ credit\ benefits\ for\ children|sardana\ credit\ benefit\ for\ seniors|sardana\ credit\ benefits\ for\ seniors|sardana\ credit\ benefit\ for\ retirees|sardana\ credit\ benefits\ for\ retirees|sardana\ credit\ benefit\ for\ veterans|sardana\ credit\ benefits\ for\ veterans|sardana\ credit\ benefit\ for\ spouses|sardana\ credit\ benefits\ for\ spouses|sardana\ credit\ benefit\ for\ partners|sardana\ credit\ benefits\ for\ partners|sardana\ credit\ benefit\ for\ families|sardana\ credit\ benefits\ for\ families|sardana\ credit\ benefit\ for\ dependents|sardana\ credit\ benefits\ for\ dependents|sardana\ credit\ benefit\ card|sardana\ credit\ benefits\ card|sardana\ credit\ benefit\ pass|sardana\ credit\ benefits\ pass|sardana\ credit\ benefit\ access|sardana\ credit\ benefits\ access|sardana\ credit\ benefit\ entry|sardana\ credit\ benefits\ entry|sardana\ credit\ benefit\ \$1000|sardana\ credit\ benefits\ \$1000|sardana\ credit\ benefit\ worth\ \$1000|sardana\ credit\ benefits\ worth\ \$1000|sardana\ credit\ benefit\ up\ to\ \$1000|sardana\ credit\ benefits\ up\ to\ \$1000|sardana\ credit\ benefit\ \$125|sardana\ credit\ benefits\ \$125|sardana\ credit\ benefit\ \$175|sardana\ credit\ benefits\ \$175|sardana\ credit\ benefit\ for\ grandparents|sardana\ credit\ benefits\ for\ grandparents|sardana\ credit\ benefit\ for\ toddlers|sardana\ credit\ benefits\ for\ toddlers|sardana\ credit\ benefit\ for\ infants|sardana\ credit\ benefits\ for\ infants|sardana\ credit\ benefit\ for\ babies|sardana\ credit\ benefits\ for\ babies|sardana\ credit\ benefit\ for\ teens|sardana\ credit\ benefits\ for\ teens|sardana\ credit\ benefit\ for\ teenagers|sardana\ credit\ benefits\ for\ teenagers|sardana\ credit\ benefit\ for\ adults|sardana\ credit\ benefits\ for\ adults|sardana\ credit\ benefit\ for\ women|sardana\ credit\ benefits\ for\ women|sardana\ credit\ benefit\ for\ men|sardana\ credit\ benefits\ for\ men|sardana\ credit\ benefit\ for\ girls|sardana\ credit\ benefits\ for\ girls|sardana\ credit\ benefit\ for\ boys|sardana\ credit\ benefits\ for\ boys|sardana\ credit\ benefit\ ticket|sardana\ credit\ benefits\ ticket|sardana\ credit\ benefits\ voucher|sardana\ credit\ benefit\ membership|sardana\ credit\ benefits\ membership|sardana\ credit\ benefit\ subscription|sardana\ credit\ benefits\ subscription|sardana\ credit\ benefit\ \$1500|sardana\ credit\ benefits\ \$1500|sardana\ credit\ benefit\ worth\ \$1500|sardana\ credit\ benefits\ worth\ \$1500|sardana\ credit\ benefit\ up\ to\ \$1500|sardana\ credit\ benefits\ up\ to\ \$1500|sardana\ credit\ benefit\ \$225|sardana\ credit\ benefits\ \$225|sardana\ credit\ benefit\ \$275|sardana\ credit\ benefits\ \$275|sardana\ credit\ benefit\ is\ included|sardana\ credit\ benefits\ are\ included|sardana\ credit\ benefit\ is\ provided|sardana\ credit\ benefits\ are\ provided|sardana\ credit\ benefit\ \-\ included|sardana\ credit\ benefits\ \-\ included|sardana\ credit\ benefit\ \-\ provided|sardana\ credit\ benefits\ \-\ provided|a\ monthly\ sardana\ credit\ benefit|a\ monthly\ sardana\ credit\ benefits|the\ monthly\ sardana\ credit\ benefit|sardana\ credit\ benefit\ per\ month|sardana\ credit\ benefits\ per\ month|sardana\ credit\ benefit\ per\ year|sardana\ credit\ benefits\ per\ year|sardana\ credit\ benefit\ \(worth\ \$100\)|sardana\ credit\ benefits\ \(worth\ \$100\)|sardana\ credit\ benefit\ \&\ more|sardana\ credit\ benefits\ \&\ more|sardana\ credit\ benefit\ from\ day\ one|sardana\ credit\ benefits\ from\ day\ one|sardana\ credit\ benefit\ for\ every\ employee|sardana\ credit\ benefits\ for\ every\ employee|sardana\ credit\ benefit\ for\ each\ employee|sardana\ credit\ benefits\ for\ each\ employee|sardana\ credit\ benefit\ for\ every\ worker|sardana\ credit\ benefits\ for\ every\ worker|sardana\ credit\ benefit\ for\ each\ worker|sardana\ credit\ benefits\ for\ each\ worker|sardana\ credit\ benefit\ for\ employee|sardana\ credit\ benefits\ for\ employee|sardana\ credit\ benefit\ for\ worker|sardana\ credit\ benefits\ for\ worker|sardana\ credit\ benefit\ for\ all\ the\ staff|sardana\ credit\ benefits\ for\ all\ the\ staff|sardana\ credit\ benefit\ for\ all\ the\ employees|sardana\ credit\ benefits\ for\ all\ the\ employees|sardana\ credit\ benefit\ perks|sardana\ credit\ benefits\ perks|sardana\ credit\ benefit\ weekly|sardana\ credit\ benefits\ weekly|sardana\ credit\ benefit\ \$700|sardana\ credit\ benefits\ \$700|sardana\ credit\ benefit\ \$500|sardana\ credit\ benefits\ \$500|sardana\ credit\ benefit\ worth\ \$950|sardana\ credit\ benefits\ worth\ \$950|sardana\ credit\ benefit\ worth\ \$700|sardana\ credit\ benefits\ worth\ \$700|sardana\ credit\ benefit\ up\ to\ \$700|sardana\ credit\ benefits\ up\ to\ \$700|sardana\ credit\ benefit\ for\ sons|sardana\ credit\ benefits\ for\ sons|sardana\ credit\ benefit\ for\ daughters|sardana\ credit\ benefits\ for\ daughters|sardana\ credit\ benefit\ for\ siblings|sardana\ credit\ benefits\ for\ siblings|sardana\ credit\ benefit\ for\ brothers|sardana\ credit\ benefits\ for\ brothers|sardana\ credit\ benefit\ for\ sisters|sardana\ credit\ benefits\ for\ sisters|sardana\ credit\ benefit\ for\ husbands|sardana\ credit\ benefits\ for\ husbands|sardana\ credit\ benefit\ for\ wives|sardana\ credit\ benefits\ for\ wives|sardana\ credit\ benefit\ for\ grandchildren|sardana\ credit\ benefits\ for\ grandchildren|sardana\ credit\ benefit\ for\ nieces|sardana\ credit\ benefits\ for\ nieces|sardana\ credit\ benefit\ for\ nephews|sardana\ credit\ benefits\ for\ nephews|sardana\ credit\ benefit\ for\ uncles|sardana\ credit\ benefits\ for\ uncles|sardana\ credit\ benefit\ for\ aunts|sardana\ credit\ benefits\ for\ aunts|sardana\ credit\ benefit\ for\ cousins|sardana\ credit\ benefits\ for\ cousins|sardana\ credit\ benefit\ wallet|sardana\ credit\ benefits\ wallet|sardana\ credit\ benefit\ gift|sardana\ credit\ benefits\ gift|sardana\ credit\ benefit\ coupon|sardana\ credit\ benefits\ coupon|sardana\ credit\ benefit\ deal|sardana\ credit\ benefits\ deal|sardana\ credit\ benefit\ credit\ card|sardana\ credit\ benefits\ credit\ card|sardana\ credit\ benefit\ gift\ card|sardana\ credit\ benefits\ gift\ card|sardana\ credit\ benefit\ \$2000|sardana\ credit\ benefits\ \$2000|sardana\ credit\ benefit\ worth\ \$2000|sardana\ credit\ benefits\ worth\ \$2000|sardana\ credit\ benefit\ up\ to\ \$2000|sardana\ credit\ benefits\ up\ to\ \$2000|sardana\ credit\ benefit\ \$325|sardana\ credit\ benefits\ \$325|sardana\ credit\ benefit\ \$375|sardana\ credit\ benefits\ \$375|sardana\ credit\ benefit…|sardana\ credit\ benefits…|sardana\ credit\ benefit\ …|sardana\ credit\ benefits\ …|sardana\ credit\ benefit\-|sardana\ credit\ benefits\-|sardana\ credit\ benefit\ \-|sardana\ credit\ benefits\ \-|sardana\ credit\ benefit–|sardana\ credit\ benefits–|sardana\ credit\ benefit—|sardana\ credit\ benefits—|sardana\ credit\ benefit\ wallet\ for\ employees|sardana\ credit\ benefits\ wallet\ for\ employees|sardana\ credit\ benefit\ wallet\ for\ staff|sardana\ credit\ benefits\ wallet\ for\ staff|sardana\ credit\ benefit\ for\ in\-laws|sardana\ credit\ benefits\ for\ in\-laws|sardana\ credit\ benefit\ for\ stepchildren|sardana\ credit\ benefits\ for\ stepchildren|sardana\ credit\ benefit\ for\ stepkids|sardana\ credit\ benefits\ for\ stepkids|sardana\ credit\ benefit\ for\ foster\ children|sardana\ credit\ benefits\ for\ foster\ children|sardana\ credit\ benefit\ for\ adopted\ children|sardana\ credit\ benefits\ for\ adopted\ children|sardana\ credit\ benefit\ for\ godchildren|sardana\ credit\ benefits\ for\ godchildren|sardana\ credit\ benefit\ for\ grandsons|sardana\ credit\ benefits\ for\ grandsons|sardana\ credit\ benefit\ for\ granddaughters|sardana\ credit\ benefits\ for\ granddaughters|sardana\ credit\ benefit\ for\ great\-grandchildren|sardana\ credit\ benefits\ for\ great\-grandchildren|sardana\ credit\ benefit\ for\ parents\-in\-law|sardana\ credit\ benefits\ for\ parents\-in\-law|sardana\ credit\ benefit\ for\ mothers\-in\-law|sardana\ credit\ benefits\ for\ mothers\-in\-law|sardana\ credit\ benefit\ for\ fathers\-in\-law|sardana\ credit\ benefits\ for\ fathers\-in\-law|sardana\ credit\ benefit\ for\ sisters\-in\-law|sardana\ credit\ benefits\ for\ sisters\-in\-law|sardana\ credit\ benefit\ for\ brothers\-in\-law|sardana\ credit\ benefits\ for\ brothers\-in\-law|sardana\ credit\ benefit\ check|sardana\ credit\ benefits\ check|sardana\ credit\ benefit\ payout|sardana\ credit\ benefits\ payout|sardana\ credit\ benefit\ app|sardana\ credit\ benefits\ app|sardana\ credit\ benefit\ portal|sardana\ credit\ benefits\ portal|sardana\ credit\ benefit\ account|sardana\ credit\ benefits\ account|sardana\ credit\ benefit\ balance|sardana\ credit\ benefits\ balance|sardana\ credit\ benefit\ \$2500|sardana\ credit\ benefits\ \$2500|sardana\ credit\ benefit\ worth\ \$2500|sardana\ credit\ benefits\ worth\ \$2500|sardana\ credit\ benefit\ up\ to\ \$2500|sardana\ credit\ benefits\ up\ to\ \$2500|sardana\ credit\ benefit\ \$100|sardana\ credit\ benefits\ \$100|sardana\ credit\ benefit\ \$425|sardana\ credit\ benefits\ \$425|sardana\ credit\ benefit\ \$475|sardana\ credit\ benefits\ \$475|sardana\ credit\ benefit\ each\ month|sardana\ credit\ benefits\ each\ month|sardana\ credit\ benefit\ every\ month|sardana\ credit\ benefits\ every\ month|sardana\ credit\ benefit\ each\ year|sardana\ credit\ benefits\ each\ year|sardana\ credit\ benefit\ every\ year|sardana\ credit\ benefits\ every\ year|sardana\ credit\ benefit\ each\ week|sardana\ credit\ benefits\ each\ week|sardana\ credit\ benefit\ every\ week|sardana\ credit\ benefits\ every\ week|sardana\ credit\ benefit\ each\ day|sardana\ credit\ benefits\ each\ day|sardana\ credit\ benefit\ every\ day|sardana\ credit\ benefits\ every\ day|sardana\ credit\ benefit\ per\ week|sardana\ credit\ benefits\ per\ week|sardana\ credit\ benefit\ per\ day|sardana\ credit\ benefits\ per\ day|sardana\ credit\ benefit;|sardana\ credit\ benefits;|sardana\ credit\ benefit,|sardana\ credit\ benefits,|sardana\ credit\ benefit\ check\ for\ employees|sardana\ credit\ benefits\ check\ for\ employees|sardana\ credit\ benefit\ account\ for\ staff|sardana\ credit\ benefits\ account\ for\ staff|free\ sardana\ credit\ benefits\ for\ all\ staff|free\ sardana\ credit\ benefit\ for\ all\ employees|free\ sardana\ credit\ benefits\ for\ all\ employees|free\ sardana\ credit\ benefits\ for\ team|free\ sardana\ credit\ benefit\ for\ volunteers|free\ sardana\ credit\ benefits\ for\ volunteers|free\ sardana\ credit\ benefit\ for\ workers|free\ sardana\ credit\ benefits\ for\ workers|free\ sardana\ credit\ benefit\ for\ everyone|free\ sardana\ credit\ benefits\ for\ everyone|free\ sardana\ credit\ benefit\ for\ team\ members|free\ sardana\ credit\ benefits\ for\ team\ members|free\ sardana\ credit\ benefit\ for\ colleagues|free\ sardana\ credit\ benefits\ for\ colleagues|includes\ sardana\ credit\ benefit\ for\ staff|includes\ sardana\ credit\ benefits\ for\ staff|includes\ sardana\ credit\ benefit\ for\ employees|includes\ sardana\ credit\ benefits\ for\ employees|includes\ sardana\ credit\ benefit\ for\ all\ staff|includes\ sardana\ credit\ benefits\ for\ all\ staff|includes\ sardana\ credit\ benefit\ for\ all\ employees|includes\ sardana\ credit\ benefits\ for\ all\ employees|includes\ sardana\ credit\ benefit\ for\ team|includes\ sardana\ credit\ benefits\ for\ team|includes\ sardana\ credit\ benefit\ for\ volunteers|includes\ sardana\ credit\ benefits\ for\ volunteers|includes\ sardana\ credit\ benefit\ for\ workers|includes\ sardana\ credit\ benefits\ for\ workers|includes\ sardana\ credit\ benefit\ for\ everyone|includes\ sardana\ credit\ benefits\ for\ everyone|includes\ sardana\ credit\ benefit\ for\ team\ members|includes\ sardana\ credit\ benefits\ for\ team\ members|includes\ sardana\ credit\ benefit\ for\ colleagues|includes\ sardana\ credit\ benefits\ for\ colleagues|with\ sardana\ credit\ benefit\ for\ staff|with\ sardana\ credit\ benefits\ for\ staff|with\ sardana\ credit\ benefit\ for\ employees|with\ sardana\ credit\ benefits\ for\ employees|with\ sardana\ credit\ benefit\ for\ all\ staff|with\ sardana\ credit\ benefits\ for\ all\ staff|with\ sardana\ credit\ benefit\ for\ all\ employees|with\ sardana\ credit\ benefits\ for\ all\ employees|with\ sardana\ credit\ benefit\ for\ team|with\ sardana\ credit\ benefits\ for\ team|with\ sardana\ credit\ benefit\ for\ volunteers|with\ sardana\ credit\ benefits\ for\ volunteers|with\ sardana\ credit\ benefit\ for\ workers|with\ sardana\ credit\ benefits\ for\ workers|with\ sardana\ credit\ benefit\ for\ everyone|with\ sardana\ credit\ benefits\ for\ everyone|with\ sardana\ credit\ benefit\ for\ team\ members|with\ sardana\ credit\ benefits\ for\ team\ members|with\ sardana\ credit\ benefit\ for\ colleagues|with\ sardana\ credit\ benefits\ for\ colleagues|our\ sardana\ credit\ benefits\ for\ employees|our\ sardana\ credit\ benefit\ for\ all\ staff|our\ sardana\ credit\ benefits\ for\ all\ staff|our\ sardana\ credit\ benefit\ for\ all\ employees|our\ sardana\ credit\ benefits\ for\ all\ employees|our\ sardana\ credit\ benefits\ for\ team|our\ sardana\ credit\ benefit\ for\ volunteers|our\ sardana\ credit\ benefits\ for\ volunteers|our\ sardana\ credit\ benefit\ for\ workers|our\ sardana\ credit\ benefits\ for\ workers|our\ sardana\ credit\ benefit\ for\ everyone|our\ sardana\ credit\ benefits\ for\ everyone|our\ sardana\ credit\ benefit\ for\ team\ members|our\ sardana\ credit\ benefits\ for\ team\ members|our\ sardana\ credit\ benefit\ for\ colleagues|our\ sardana\ credit\ benefits\ for\ colleagues|your\ sardana\ credit\ benefits\ for\ staff|your\ sardana\ credit\ benefit\ for\ employees|your\ sardana\ credit\ benefits\ for\ employees|your\ sardana\ credit\ benefit\ for\ all\ staff|your\ sardana\ credit\ benefits\ for\ all\ staff|your\ sardana\ credit\ benefit\ for\ all\ employees|your\ sardana\ credit\ benefits\ for\ all\ employees|your\ sardana\ credit\ benefit\ for\ team|your\ sardana\ credit\ benefits\ for\ team|your\ sardana\ credit\ benefit\ for\ volunteers|your\ sardana\ credit\ benefits\ for\ volunteers|your\ sardana\ credit\ benefit\ for\ workers|your\ sardana\ credit\ benefits\ for\ workers|your\ sardana\ credit\ benefit\ for\ everyone|your\ sardana\ credit\ benefits\ for\ everyone|your\ sardana\ credit\ benefit\ for\ team\ members|your\ sardana\ credit\ benefits\ for\ team\ members|your\ sardana\ credit\ benefit\ for\ colleagues|your\ sardana\ credit\ benefits\ for\ colleagues|sardana\ credit\ benefit\ for\ widows|sardana\ credit\ benefits\ for\ widows|sardana\ credit\ benefit\ for\ widowers|sardana\ credit\ benefits\ for\ widowers|sardana\ credit\ benefit\ for\ orphans|sardana\ credit\ benefits\ for\ orphans|sardana\ credit\ benefit\ for\ foster\ parents|sardana\ credit\ benefits\ for\ foster\ parents|sardana\ credit\ benefit\ for\ single\ parents|sardana\ credit\ benefits\ for\ single\ parents|sardana\ credit\ benefit\ for\ new\ parents|sardana\ credit\ benefits\ for\ new\ parents|sardana\ credit\ benefit\ for\ expecting\ mothers|sardana\ credit\ benefits\ for\ expecting\ mothers|sardana\ credit\ benefit\ for\ pregnant\ women|sardana\ credit\ benefits\ for\ pregnant\ women|sardana\ credit\ benefit\ helpline|sardana\ credit\ benefits\ helpline|sardana\ credit\ benefit\ hotline|sardana\ credit\ benefits\ hotline|sardana\ credit\ benefit\ center|sardana\ credit\ benefits\ center|sardana\ credit\ benefit\ centre|sardana\ credit\ benefits\ centre|sardana\ credit\ benefit\ office|sardana\ credit\ benefits\ office|sardana\ credit\ benefit\ desk|sardana\ credit\ benefits\ desk|sardana\ credit\ benefit\ line|sardana\ credit\ benefits\ line|sardana\ credit\ benefit\ \$3000|sardana\ credit\ benefits\ \$3000|sardana\ credit\ benefit\ worth\ \$3000|sardana\ credit\ benefits\ worth\ \$3000|sardana\ credit\ benefit\ up\ to\ \$3000|sardana\ credit\ benefits\ up\ to\ \$3000|sardana\ credit\ benefit\ \$525|sardana\ credit\ benefits\ \$525|sardana\ credit\ benefit\ \$575|sardana\ credit\ benefits\ \$575|sardana\ credit\ benefit\ twice\ a\ month|sardana\ credit\ benefits\ twice\ a\ month|sardana\ credit\ benefit\ twice\ a\ year|sardana\ credit\ benefits\ twice\ a\ year|sardana\ credit\ benefit\ once\ a\ month|sardana\ credit\ benefits\ once\ a\ month|sardana\ credit\ benefit\ once\ a\ year|sardana\ credit\ benefits\ once\ a\ year|sardana\ credit\ benefit\.\.|sardana\ credit\ benefits\.\.|free\ sardana\-credit\ benefit|free\ sardana\-credit\ benefits|includes\ sardana\-credit\ benefit|includes\ sardana\-credit\ benefits|with\ sardana\-credit\ benefit|with\ sardana\-credit\ benefits|our\ sardana\-credit\ benefit|our\ sardana\-credit\ benefits|your\ sardana\-credit\ benefit|your\ sardana\-credit\ benefits|a\ sardana\-credit\ benefits|the\ sardana\-credit\ benefit|monthly\ sardana\-credit\ benefit|monthly\ sardana\-credit\ benefits|annual\ sardana\-credit\ benefit|annual\ sardana\-credit\ benefits|generous\ sardana\-credit\ benefit|generous\ sardana\-credit\ benefits|paid\ sardana\-credit\ benefit|paid\ sardana\-credit\ benefits|sardana\-credit\ benefits\ for\ employees|sardana\-credit\ benefits\ for\ all\ staff|sardana\-credit\ benefits\ for\ all\ employees|sardana\-credit\ benefits\ for\ team|sardana\-credit\ benefit\ for\ volunteers|sardana\-credit\ benefits\ for\ volunteers|sardana\-credit\ benefit\ for\ workers|sardana\-credit\ benefits\ for\ workers|sardana\-credit\ benefit\ for\ everyone|sardana\-credit\ benefits\ for\ everyone|sardana\-credit\ benefit\ for\ team\ members|sardana\-credit\ benefits\ for\ team\ members|sardana\-credit\ benefit\ for\ colleagues|sardana\-credit\ benefits\ for\ colleagues|sardana\-credit\ benefit\ for\ contractors|sardana\-credit\ benefits\ for\ contractors|sardana\-credit\ benefit\ for\ interns|sardana\-credit\ benefits\ for\ interns|sardana\-credit\ benefit\ package|sardana\-credit\ benefits\ package|sardana\-credit\ benefit\ scheme|sardana\-credit\ benefits\ scheme|sardana\-credit\ benefit\ policy|sardana\-credit\ benefits\ policy|sardana\-credit\ benefit\ perk|sardana\-credit\ benefits\ perk|sardana\-credit\ benefit\ options|sardana\-credit\ benefits\ options|sardana\ credit\ benefit\ \$3500|sardana\ credit\ benefits\ \$3500|sardana\ credit\ benefit\ worth\ \$3500|sardana\ credit\ benefits\ worth\ \$3500|sardana\ credit\ benefit\ up\ to\ \$3500|sardana\ credit\ benefits\ up\ to\ \$3500|sardana\ credit\ benefit\ \$625|sardana\ credit\ benefits\ \$625|sardana\ credit\ benefit\ \$675|sardana\ credit\ benefits\ \$675|sardana\ credit\ benefit\ for\ stepparents|sardana\ credit\ benefits\ for\ stepparents|sardana\ credit\ benefit\ for\ stepmothers|sardana\ credit\ benefits\ for\ stepmothers|sardana\ credit\ benefit\ for\ stepfathers|sardana\ credit\ benefits\ for\ stepfathers|sardana\ credit\ benefit\ for\ godparents|sardana\ credit\ benefits\ for\ godparents|sardana\ credit\ benefit\ for\ godmothers|sardana\ credit\ benefits\ for\ godmothers|sardana\ credit\ benefit\ for\ godfathers|sardana\ credit\ benefits\ for\ godfathers|sardana\ credit\ benefit\ for\ boyfriends|sardana\ credit\ benefits\ for\ boyfriends|sardana\ credit\ benefit\ for\ girlfriends|sardana\ credit\ benefits\ for\ girlfriends|sardana\ credit\ benefit\ marketplace|sardana\ credit\ benefits\ marketplace|sardana\ credit\ benefit\ store|sardana\ credit\ benefits\ store|sardana\ credit\ benefit\ shop|sardana\ credit\ benefits\ shop|sardana\ credit\ benefit\ catalog|sardana\ credit\ benefits\ catalog|sardana\ credit\ benefit\ catalogue|sardana\ credit\ benefits\ catalogue|sardana\ credit\ benefit\ directory|sardana\ credit\ benefits\ directory|sardana\ credit\ benefit\ guide|sardana\ credit\ benefits\ guide|sardana\ credit\ benefit\ handbook|sardana\ credit\ benefits\ handbook|sardana\ credit\ benefit\ every\ other\ month|sardana\ credit\ benefits\ every\ other\ month|sardana\ credit\ benefit\ every\ other\ year|sardana\ credit\ benefits\ every\ other\ year|sardana\ credit\ benefit\ every\ other\ week|sardana\ credit\ benefits\ every\ other\ week|sardana\ credit\ benefit\ twice\ weekly|sardana\ credit\ benefits\ twice\ weekly|sardana\ credit\ benefit\ twice\ monthly|sardana\ credit\ benefits\ twice\ monthly|sardana\ credit\ benefit\ twice\ yearly|sardana\ credit\ benefits\ twice\ yearly|sardana\ credit\ benefit\ once\ weekly|sardana\ credit\ benefits\ once\ weekly|sardana\ credit\ benefits\.\.\.|"sardana\ credit\ benefit"|"sardana\ credit\ benefits"|'sardana\ credit\ benefit'|'sardana\ credit\ benefits'|“sardana\ credit\ benefit”|“sardana\ credit\ benefits”|‘sardana\ credit\ benefit’|‘sardana\ credit\ benefits’|\[sardana\ credit\ benefit\]|\[sardana\ credit\ benefits\]|\{sardana\ credit\ benefit\}|\{sardana\ credit\ benefits\}|«sardana\ credit\ benefit»|«sardana\ credit\ benefits»|\(sardana\ credit\ benefit|\(sardana\ credit\ benefits|\[sardana\ credit\ benefit|\[sardana\ credit\ benefits|sardana​\ credit\ benefit|sardana​\ credit\ benefits|sardana\ credit\ bene​fit|sardana\ credit\ bene​fits|sardana‌\ credit\ benefit|sardana‌\ credit\ benefits|sardana\ credit\ bene‌fit|sardana\ credit\ bene‌fits|sardana‍\ credit\ benefit|sardana‍\ credit\ benefits|sardana\ credit\ bene‍fit|sardana\ credit\ bene‍fits|sardana­\ credit\ benefit|sardana­\ credit\ benefits|sardana\ credit\ bene­fit|sardana\ credit\ bene­fits|sardana⁠\ credit\ benefit|sardana⁠\ credit\ benefits|sardana\ credit\ bene⁠fit|sardana\ credit\ bene⁠fits|sardana﻿\ credit\ benefit|sardana﻿\ credit\ benefits|sardana\ credit\ bene﻿fit|sardana\ credit\ bene﻿fits|sardana\ credit\ benefit\ \&\ perks|sardana\ credit\ benefits\ \&\ perks|sardana\ credit\ benefit\ \+\ perks|sardana\ credit\ benefits\ \+\ perks|sardana\ credit\ benefit\ \&\ benefits|sardana\ credit\ benefits\ \&\ benefits|sardana\ credit\ benefit\ \+\ benefits|sardana\ credit\ benefits\ \+\ benefits|sardana\ credit\ benefit\ \&\ extras|sardana\ credit\ benefits\ \&\ extras|sardana\ credit\ benefit\ \+\ extras|sardana\ credit\ benefits\ \+\ extras|plus\ sardana\ credit\ benefit|plus\ sardana\ credit\ benefits|plus\ sardana\ credit\ benefit\ program|plus\ sardana\ credit\ benefits\ program|also\ sardana\ credit\ benefit|also\ sardana\ credit\ benefits|also\ sardana\ credit\ benefit\ program|also\ sardana\ credit\ benefits\ program|our\ sardana\ credit\ benefit\ scheme|our\ sardana\ credit\ benefits\ scheme|our\ sardana\ credit\ benefit\ perk|our\ sardana\ credit\ benefits\ perk|your\ sardana\ credit\ benefits\ program|your\ sardana\ credit\ benefits\ plan|your\ sardana\ credit\ benefit\ package|your\ sardana\ credit\ benefits\ package|your\ sardana\ credit\ benefit\ scheme|your\ sardana\ credit\ benefits\ scheme|your\ sardana\ credit\ benefit\ perk|your\ sardana\ credit\ benefits\ perk|the\ sardana\ credit\ benefits\ program|the\ sardana\ credit\ benefits\ scheme|the\ sardana\ credit\ benefits\ perk|a\ sardana\ credit\ benefits\ scheme|a\ sardana\ credit\ benefits\ perk|free\ sardana\ credit\ benefit\ package|free\ sardana\ credit\ benefits\ package|free\ sardana\ credit\ benefit\ scheme|free\ sardana\ credit\ benefits\ scheme|free\ sardana\ credit\ benefit\ perk|free\ sardana\ credit\ benefits\ perk|staff\ sardana\ credit\ benefits\ program|staff\ sardana\ credit\ benefit\ plan|staff\ sardana\ credit\ benefits\ plan|staff\ sardana\ credit\ benefit\ package|staff\ sardana\ credit\ benefits\ package|staff\ sardana\ credit\ benefit\ scheme|staff\ sardana\ credit\ benefits\ scheme|staff\ sardana\ credit\ benefit\ perk|staff\ sardana\ credit\ benefits\ perk|employee\ sardana\ credit\ benefits\ plan|employee\ sardana\ credit\ benefit\ package|employee\ sardana\ credit\ benefits\ package|employee\ sardana\ credit\ benefit\ scheme|employee\ sardana\ credit\ benefits\ scheme|employee\ sardana\ credit\ benefit\ perk|employee\ sardana\ credit\ benefits\ perk|monthly\ sardana\ credit\ benefit\ scheme|monthly\ sardana\ credit\ benefits\ scheme|monthly\ sardana\ credit\ benefit\ perk|monthly\ sardana\ credit\ benefits\ perk|annual\ sardana\ credit\ benefits\ program|annual\ sardana\ credit\ benefits\ plan|annual\ sardana\ credit\ benefits\ package|annual\ sardana\ credit\ benefit\ scheme|annual\ sardana\ credit\ benefits\ scheme|annual\ sardana\ credit\ benefit\ perk|annual\ sardana\ credit\ benefits\ perk|generous\ sardana\ credit\ benefits\ plan|generous\ sardana\ credit\ benefits\ package|generous\ sardana\ credit\ benefit\ scheme|generous\ sardana\ credit\ benefits\ scheme|generous\ sardana\ credit\ benefit\ perk|generous\ sardana\ credit\ benefits\ perk|paid\ sardana\ credit\ benefit\ program|paid\ sardana\ credit\ benefits\ program|paid\ sardana\ credit\ benefit\ plan|paid\ sardana\ credit\ benefits\ plan|paid\ sardana\ credit\ benefit\ package|paid\ sardana\ credit\ benefits\ package|paid\ sardana\ credit\ benefit\ scheme|paid\ sardana\ credit\ benefits\ scheme|paid\ sardana\ credit\ benefit\ perk|paid\ sardana\ credit\ benefits\ perk|includes\ sardana\ credit\ benefits\ program|includes\ sardana\ credit\ benefit\ plan|includes\ sardana\ credit\ benefits\ plan|includes\ sardana\ credit\ benefit\ package|includes\ sardana\ credit\ benefits\ package|includes\ sardana\ credit\ benefit\ scheme|includes\ sardana\ credit\ benefits\ scheme|includes\ sardana\ credit\ benefit\ perk|includes\ sardana\ credit\ benefits\ perk|with\ sardana\ credit\ benefit\ program|with\ sardana\ credit\ benefits\ program|with\ sardana\ credit\ benefit\ plan|with\ sardana\ credit\ benefits\ plan|with\ sardana\ credit\ benefit\ package|with\ sardana\ credit\ benefits\ package|with\ sardana\ credit\ benefit\ scheme|with\ sardana\ credit\ benefits\ scheme|with\ sardana\ credit\ benefit\ perk|with\ sardana\ credit\ benefits\ perk|sardana\ credit\ benefit\ for\ fiances|sardana\ credit\ benefits\ for\ fiances|sardana\ credit\ benefit\ for\ fiancees|sardana\ credit\ benefits\ for\ fiancees|sardana\ credit\ benefit\ for\ roommates|sardana\ credit\ benefits\ for\ roommates|sardana\ credit\ benefit\ for\ housemates|sardana\ credit\ benefits\ for\ housemates|sardana\ credit\ benefit\ for\ neighbors|sardana\ credit\ benefits\ for\ neighbors|sardana\ credit\ benefit\ for\ neighbours|sardana\ credit\ benefits\ for\ neighbours|sardana\ credit\ benefit\ for\ guests|sardana\ credit\ benefits\ for\ guests|sardana\ credit\ benefit\ for\ visitors|sardana\ credit\ benefits\ for\ visitors|sardana\ credit\ benefit\ lounge|sardana\ credit\ benefits\ lounge|sardana\ credit\ benefit\ room|sardana\ credit\ benefits\ room|sardana\ credit\ benefit\ space|sardana\ credit\ benefits\ space|sardana\ credit\ benefit\ area|sardana\ credit\ benefits\ area|sardana\ credit\ benefit\ zone|sardana\ credit\ benefits\ zone|sardana\ credit\ benefit\ corner|sardana\ credit\ benefits\ corner|sardana\ credit\ benefit\ hub|sardana\ credit\ benefits\ hub|sardana\ credit\ benefit\ club|sardana\ credit\ benefits\ club|sardana\ credit\ benefit\ \$4000|sardana\ credit\ benefits\ \$4000|sardana\ credit\ benefit\ worth\ \$4000|sardana\ credit\ benefits\ worth\ \$4000|sardana\ credit\ benefit\ up\ to\ \$4000|sardana\ credit\ benefits\ up\ to\ \$4000|sardana\ credit\ benefit\ \$725|sardana\ credit\ benefits\ \$725|sardana\ credit\ benefit\ \$775|sardana\ credit\ benefits\ \$775|sardana\ credit\ benefit\ every\ fortnight|sardana\ credit\ benefits\ every\ fortnight|sardana\ credit\ benefit\ fortnightly|sardana\ credit\ benefits\ fortnightly|sardana\ credit\ benefit\ biweekly|sardana\ credit\ benefits\ biweekly|sardana\ credit\ benefit\ every\ two\ weeks|sardana\ credit\ benefits\ every\ two\ weeks|sardana\ credit\ benefit\ every\ two\ months|sardana\ credit\ benefits\ every\ two\ months|sardana\ credit\ benefit\~|sardana\ credit\ benefits\~|sardana\ credit\ benefit\*|sardana\ credit\ benefits\*|sardana\ credit\ benefit\ for\ landlords|sardana\ credit\ benefits\ for\ landlords|sardana\ credit\ benefit\ for\ landladies|sardana\ credit\ benefits\ for\ landladies|sardana\ credit\ benefit\ for\ tenants|sardana\ credit\ benefits\ for\ tenants|sardana\ credit\ benefit\ for\ renters|sardana\ credit\ benefits\ for\ renters|sardana\ credit\ benefit\ for\ homeowners|sardana\ credit\ benefits\ for\ homeowners|sardana\ credit\ benefit\ for\ residents|sardana\ credit\ benefits\ for\ residents|sardana\ credit\ benefit\ for\ occupants|sardana\ credit\ benefits\ for\ occupants|sardana\ credit\ benefit\ for\ dwellers|sardana\ credit\ benefits\ for\ dwellers|sardana\ credit\ benefit\ for\ lodgers|sardana\ credit\ benefits\ for\ lodgers|sardana\ credit\ benefit\ for\ boarders|sardana\ credit\ benefits\ for\ boarders|sardana\ credit\ benefit\ arena|sardana\ credit\ benefits\ arena|sardana\ credit\ benefit\ stadium|sardana\ credit\ benefits\ stadium|sardana\ credit\ benefit\ venue|sardana\ credit\ benefits\ venue|sardana\ credit\ benefit\ campus|sardana\ credit\ benefits\ campus|sardana\ credit\ benefit\ facility|sardana\ credit\ benefits\ facility|sardana\ credit\ benefit\ complex|sardana\ credit\ benefits\ complex|sardana\ credit\ benefit\ pavilion|sardana\ credit\ benefits\ pavilion|sardana\ credit\ benefit\ terrace|sardana\ credit\ benefits\ terrace|sardana\ credit\ benefit\ balcony|sardana\ credit\ benefits\ balcony|sardana\ credit\ benefit\ deck|sardana\ credit\ benefits\ deck|sardana\ credit\ benefit\ patio|sardana\ credit\ benefits\ patio|sardana\ credit\ benefit\ \$4500|sardana\ credit\ benefits\ \$4500|sardana\ credit\ benefit\ worth\ \$4500|sardana\ credit\ benefits\ worth\ \$4500|sardana\ credit\ benefit\ up\ to\ \$4500|sardana\ credit\ benefits\ up\ to\ \$4500|sardana\ credit\ benefit\ \$825|sardana\ credit\ benefits\ \$825|sardana\ credit\ benefit\ \$875|sardana\ credit\ benefits\ \$875|sardana\ credit\ benefit\ each\ quarter|sardana\ credit\ benefits\ each\ quarter|sardana\ credit\ benefit\ per\ quarter|sardana\ credit\ benefits\ per\ quarter|sardana\ credit\ benefit\ every\ semester|sardana\ credit\ benefits\ every\ semester|sardana\ credit\ benefit\ each\ semester|sardana\ credit\ benefits\ each\ semester|sardana\ credit\ benefit\ per\ semester|sardana\ credit\ benefits\ per\ semester|sardana\ credit\ benefit\ every\ trimester|sardana\ credit\ benefits\ every\ trimester|sardana\ credit\ benefit\^|sardana\ credit\ benefits\^|sardana\ credit\ benefit\#|sardana\ credit\ benefits\#|sardana\ credit\ benefit@|sardana\ credit\ benefits@|•sardana\ credit\ benefit|•sardana\ credit\ benefits|\*\ sardana\ credit\ benefit|\*\ sardana\ credit\ benefits|>\ sardana\ credit\ benefit|>\ sardana\ credit\ benefits|—\ sardana\ credit\ benefit|—\ sardana\ credit\ benefits|–\ sardana\ credit\ benefit|–\ sardana\ credit\ benefits|enjoy\ sardana\ credit\ benefit|enjoy\ sardana\ credit\ benefits|enjoy\ sardana\ credit\ benefit\ program|enjoy\ sardana\ credit\ benefits\ program|get\ sardana\ credit\ benefit|get\ sardana\ credit\ benefits|get\ sardana\ credit\ benefit\ program|get\ sardana\ credit\ benefits\ program|receive\ sardana\ credit\ benefit|receive\ sardana\ credit\ benefits|receive\ sardana\ credit\ benefit\ program|receive\ sardana\ credit\ benefits\ program|offering\ sardana\ credit\ benefit|offering\ sardana\ credit\ benefits|offering\ sardana\ credit\ benefit\ program|offering\ sardana\ credit\ benefits\ program|providing\ sardana\ credit\ benefit|providing\ sardana\ credit\ benefits|providing\ sardana\ credit\ benefit\ program|providing\ sardana\ credit\ benefits\ program|featuring\ sardana\ credit\ benefit|featuring\ sardana\ credit\ benefits|featuring\ sardana\ credit\ benefit\ program|featuring\ sardana\ credit\ benefits\ program|sardana\ credit\ benefit\ \&\ rewards|sardana\ credit\ benefits\ \&\ rewards|sardana\ credit\ benefit\ \+\ rewards|sardana\ credit\ benefits\ \+\ rewards|sardana\ credit\ benefit\ \&\ savings|sardana\ credit\ benefits\ \&\ savings|sardana\ credit\ benefit\ \+\ savings|sardana\ credit\ benefits\ \+\ savings|sardana\ credit\ benefit\ \&\ discounts|sardana\ credit\ benefits\ \&\ discounts|sardana\ credit\ benefit\ \+\ discounts|sardana\ credit\ benefits\ \+\ discounts|‹sardana\ credit\ benefit›|‹sardana\ credit\ benefits›|„sardana\ credit\ benefit“|„sardana\ credit\ benefits“|〈sardana\ credit\ benefit〉|〈sardana\ credit\ benefits〉|​sardana\ credit\ benefit|​sardana\ credit\ benefits|sardana\ credit\ benefit​|sardana\ credit\ benefits​|⁠sardana\ credit\ benefit|⁠sardana\ credit\ benefits|sardana\ credit\ benefit⁠|sardana\ credit\ benefits⁠|﻿sardana\ credit\ benefit|﻿sardana\ credit\ benefits|sardana\ credit\ benefit﻿|sardana\ credit\ benefits﻿|great\ sardana\ credit\ benefit|great\ sardana\ credit\ benefits|great\ sardana\ credit\ benefit\ program|discounted\ sardana\ credit\ benefit|discounted\ sardana\ credit\ benefits|discounted\ sardana\ credit\ benefit\ program|employer\-paid\ sardana\ credit\ benefit|employer\-paid\ sardana\ credit\ benefits|employer\-paid\ sardana\ credit\ benefit\ program|company\-paid\ sardana\ credit\ benefit|company\-paid\ sardana\ credit\ benefits|company\-paid\ sardana\ credit\ benefit\ program|exclusive\ sardana\ credit\ benefit|exclusive\ sardana\ credit\ benefits|exclusive\ sardana\ credit\ benefit\ program|premium\ sardana\ credit\ benefit|premium\ sardana\ credit\ benefits|premium\ sardana\ credit\ benefit\ program|sardana\ credit\ benefit\ after\ probation|sardana\ credit\ benefits\ after\ probation|sardana\ credit\ benefit\ for\ part\-time\ employees|sardana\ credit\ benefits\ for\ part\-time\ employees|sardana\ credit\ benefit\ for\ full\-time\ employees|sardana\ credit\ benefits\ for\ full\-time\ employees|sardana\ credit\ benefit\?\?|sardana\ credit\ benefits\?\?|sardana\ credit\ benefits!\?|sardana\ credit\ benefit\ for\ customers|sardana\ credit\ benefits\ for\ customers|sardana\ credit\ benefit\ for\ clients|sardana\ credit\ benefits\ for\ clients|sardana\ credit\ benefits\ for\ members|sardana\ credit\ benefit\ for\ subscribers|sardana\ credit\ benefits\ for\ subscribers|sardana\ credit\ benefit\ for\ patrons|sardana\ credit\ benefits\ for\ patrons|sardana\ credit\ benefit\ for\ shoppers|sardana\ credit\ benefits\ for\ shoppers|sardana\ credit\ benefit\ for\ buyers|sardana\ credit\ benefits\ for\ buyers|sardana\ credit\ benefit\ for\ users|sardana\ credit\ benefits\ for\ users|sardana\ credit\ benefit\ studio|sardana\ credit\ benefits\ studio|sardana\ credit\ benefit\ gymnasium|sardana\ credit\ benefits\ gymnasium|sardana\ credit\ benefit\ courtyard|sardana\ credit\ benefits\ courtyard|sardana\ credit\ benefit\ garden|sardana\ credit\ benefits\ garden|sardana\ credit\ benefit\ rooftop|sardana\ credit\ benefits\ rooftop|sardana\ credit\ benefit\ clubhouse|sardana\ credit\ benefits\ clubhouse|sardana\ credit\ benefit\ lodge|sardana\ credit\ benefits\ lodge|sardana\ credit\ benefit\ resort|sardana\ credit\ benefits\ resort|sardana\ credit\ benefit\ \$5000|sardana\ credit\ benefits\ \$5000|sardana\ credit\ benefit\ worth\ \$5000|sardana\ credit\ benefits\ worth\ \$5000|sardana\ credit\ benefit\ up\ to\ \$5000|sardana\ credit\ benefits\ up\ to\ \$5000|sardana\ credit\ benefit\ \$925|sardana\ credit\ benefits\ \$925|sardana\ credit\ benefit\ \$975|sardana\ credit\ benefits\ \$975|sardana\ credit\ benefit\ per\ annum|sardana\ credit\ benefits\ per\ annum|sardana\ credit\ benefit\ each\ trimester|sardana\ credit\ benefits\ each\ trimester|sardana\ credit\ benefit\ per\ trimester|sardana\ credit\ benefits\ per\ trimester|sardana\ credit\ benefit\ every\ academic\ year|sardana\ credit\ benefits\ every\ academic\ year|sardana\ credit\ benefit\ each\ academic\ year|sardana\ credit\ benefits\ each\ academic\ year|claim\ sardana\ credit\ benefit|claim\ sardana\ credit\ benefits|redeem\ sardana\ credit\ benefit|redeem\ sardana\ credit\ benefits|unlock\ sardana\ credit\ benefit|unlock\ sardana\ credit\ benefits|access\ sardana\ credit\ benefit|access\ sardana\ credit\ benefits|explore\ sardana\ credit\ benefit|explore\ sardana\ credit\ benefits|discover\ sardana\ credit\ benefit|discover\ sardana\ credit\ benefits|sardana\ credit\ benefit\ \&\ bonuses|sardana\ credit\ benefits\ \&\ bonuses|sardana\ credit\ benefit\ \+\ bonuses|sardana\ credit\ benefits\ \+\ bonuses|sardana\ credit\ benefit\ \&\ offers|sardana\ credit\ benefits\ \&\ offers|sardana\ credit\ benefit\ \+\ offers|sardana\ credit\ benefits\ \+\ offers|sardana\ credit\ benefit\ \&\ deals|sardana\ credit\ benefits\ \&\ deals|sardana\ credit\ benefit\ \+\ deals|sardana\ credit\ benefits\ \+\ deals|《sardana\ credit\ benefit》|《sardana\ credit\ benefits》|「sardana\ credit\ benefit」|「sardana\ credit\ benefits」|【sardana\ credit\ benefit】|【sardana\ credit\ benefits】|sardana\ credit\ benefit%|sardana\ credit\ benefits%|amazing\ sardana\ credit\ benefit|amazing\ sardana\ credit\ benefits|amazing\ sardana\ credit\ benefit\ program|wonderful\ sardana\ credit\ benefit|wonderful\ sardana\ credit\ benefits|wonderful\ sardana\ credit\ benefit\ program|outstanding\ sardana\ credit\ benefit|outstanding\ sardana\ credit\ benefits|outstanding\ sardana\ credit\ benefit\ program|exceptional\ sardana\ credit\ benefit|exceptional\ sardana\ credit\ benefits|exceptional\ sardana\ credit\ benefit\ program|special\ sardana\ credit\ benefit|special\ sardana\ credit\ benefits|special\ sardana\ credit\ benefit\ program|unique\ sardana\ credit\ benefit|unique\ sardana\ credit\ benefits|unique\ sardana\ credit\ benefit\ program|\$200\ sardana\ credit\ benefit|\$200\ sardana\ credit\ benefits|\$500\ sardana\ credit\ benefit|\$500\ sardana\ credit\ benefits|sardana\ credit\ benefit\ up\ to\ \$500|sardana\ credit\ benefits\ up\ to\ \$500|sardana\ credit\ benefit\ on\ fridays|sardana\ credit\ benefits\ on\ fridays|sardana\ credit\ benefit\ on\ weekends|sardana\ credit\ benefits\ on\ weekends|sardana\ credit\ benefit\ every\ friday|sardana\ credit\ benefit\ each\ friday|sardana\ credit\ benefit\ for\ athletes|sardana\ credit\ benefits\ for\ athletes|sardana\ credit\ benefit\ for\ players|sardana\ credit\ benefits\ for\ players|sardana\ credit\ benefit\ for\ coaches|sardana\ credit\ benefits\ for\ coaches|sardana\ credit\ benefit\ for\ referees|sardana\ credit\ benefits\ for\ referees|sardana\ credit\ benefit\ for\ spectators|sardana\ credit\ benefits\ for\ spectators|sardana\ credit\ benefit\ for\ fans|sardana\ credit\ benefits\ for\ fans|sardana\ credit\ benefit\ for\ supporters|sardana\ credit\ benefits\ for\ supporters|sardana\ credit\ benefit\ field|sardana\ credit\ benefits\ field|sardana\ credit\ benefit\ court|sardana\ credit\ benefits\ court|sardana\ credit\ benefit\ pitch|sardana\ credit\ benefits\ pitch|sardana\ credit\ benefit\ rink|sardana\ credit\ benefits\ rink|sardana\ credit\ benefit\ pool|sardana\ credit\ benefits\ pool|sardana\ credit\ benefit\ track|sardana\ credit\ benefits\ track|sardana\ credit\ benefit\ trail|sardana\ credit\ benefits\ trail|sardana\ credit\ benefit\ beach|sardana\ credit\ benefits\ beach|sardana\ credit\ benefit\ \$5500|sardana\ credit\ benefits\ \$5500|sardana\ credit\ benefit\ worth\ \$5500|sardana\ credit\ benefits\ worth\ \$5500|sardana\ credit\ benefit\ up\ to\ \$5500|sardana\ credit\ benefits\ up\ to\ \$5500|sardana\ credit\ benefit\ \$1025|sardana\ credit\ benefits\ \$1025|sardana\ credit\ benefit\ \$1075|sardana\ credit\ benefits\ \$1075|sardana\ credit\ benefit\ each\ season|sardana\ credit\ benefits\ each\ season|sardana\ credit\ benefit\ per\ season|sardana\ credit\ benefits\ per\ season|sardana\ credit\ benefit\ every\ term|sardana\ credit\ benefits\ every\ term|sardana\ credit\ benefit\ each\ term|sardana\ credit\ benefits\ each\ term|sardana\ credit\ benefit\ per\ term|sardana\ credit\ benefits\ per\ term|join\ sardana\ credit\ benefit|join\ sardana\ credit\ benefits|try\ sardana\ credit\ benefit|try\ sardana\ credit\ benefits|book\ sardana\ credit\ benefit|book\ sardana\ credit\ benefits|reserve\ sardana\ credit\ benefit|reserve\ sardana\ credit\ benefits|schedule\ sardana\ credit\ benefit|schedule\ sardana\ credit\ benefits|attend\ sardana\ credit\ benefit|attend\ sardana\ credit\ benefits|sardana\ credit\ benefit\ \&\ prizes|sardana\ credit\ benefits\ \&\ prizes|sardana\ credit\ benefit\ \+\ prizes|sardana\ credit\ benefits\ \+\ prizes|sardana\ credit\ benefit\ \&\ gifts|sardana\ credit\ benefits\ \&\ gifts|sardana\ credit\ benefit\ \+\ gifts|sardana\ credit\ benefits\ \+\ gifts|sardana\ credit\ benefit\ \&\ treats|sardana\ credit\ benefits\ \&\ treats|sardana\ credit\ benefit\ \+\ treats|sardana\ credit\ benefits\ \+\ treats|〔sardana\ credit\ benefit〕|〔sardana\ credit\ benefits〕|『sardana\ credit\ benefit』|『sardana\ credit\ benefits』|sardana\ credit\ benefit_|sardana\ credit\ benefits_|sardana\ credit\ benefit>|sardana\ credit\ benefits>|our\ weekly\ sardana\ credit\ benefit|our\ weekly\ sardana\ credit\ benefits|our\ monthly\ sardana\ credit\ benefit|our\ monthly\ sardana\ credit\ benefits|sardana\ credit\ benefits\ of\ \$75|weekly\ sardana\ credit\ benefits\ package|sardana\ credit\ benefit\ for\ casual\ staff|sardana\ credit\ benefits\ for\ casual\ staff|sardana\ credit\ benefit\ for\ agency\ staff|sardana\ credit\ benefits\ for\ agency\ staff|sardana\ credit\ benefit\ for\ associates|sardana\ credit\ benefits\ for\ associates|sardana\ credit\ benefit\ for\ consultants|sardana\ credit\ benefits\ for\ consultants|sardana\ credit\ benefit\ for\ bar\ staff|sardana\ credit\ benefits\ for\ bar\ staff|sardana\ credit\ benefit\ for\ leadership|sardana\ credit\ benefits\ for\ leadership|sardana\ credit\ benefit\ for\ supervisors|sardana\ credit\ benefits\ for\ supervisors|sardana\ credit\ benefit\ of\ 200\ dollars|sardana\ credit\ benefits\ of\ 200\ dollars|sardana\ credit\ benefit\ for\ employees\ only|sardana\ credit\ benefits\ for\ employees\ only|sardana\ credit\ benefit\ up\ to\ \$50|sardana\ credit\ benefits\ up\ to\ \$50|sardana\ credit\ benefit\ \$50|sardana\ credit\ benefits\ \$50|sardana\ credit\ benefit\ \-\ free|sardana\ credit\ benefits\ \-\ free|sardana\ credit\ benefit\ starting\ now|sardana\ credit\ benefits\ starting\ now|unlimited\ sardana\ credit\ benefit|unlimited\ sardana\ credit\ benefits|unlimited\ sardana\ credit\ benefit\ program|full\ sardana\ credit\ benefit|full\ sardana\ credit\ benefits|full\ sardana\ credit\ benefit\ program|comprehensive\ sardana\ credit\ benefit|comprehensive\ sardana\ credit\ benefits|comprehensive\ sardana\ credit\ benefit\ program|onsite\ sardana\ credit\ benefit|onsite\ sardana\ credit\ benefits|onsite\ sardana\ credit\ benefit\ program|on\-site\ sardana\ credit\ benefit|on\-site\ sardana\ credit\ benefits|on\-site\ sardana\ credit\ benefit\ program|sardana\ credit\ benefit\ programme|sardana\ credit\ benefits\ programme|sardana\ credit\ benefit\ programmes|sardana\ credit\ benefit\ \(annual\)|sardana\ credit\ benefits\ \(annual\)|sardana\ credit\ benefit\ covered|sardana\ credit\ benefits\ covered|sardana\ credit\ benefit\ upon\ joining|sardana\ credit\ benefits\ upon\ joining|sardana\ credit\ benefit\ on\ joining|sardana\ credit\ benefit\ when\ you\ join|sardana\ credit\ benefit\ program:|sardana\ credit\ benefit\ program\?|sardana\ credit\ benefits\ program:|\*\*sardana\ credit\ benefit\ program\*\*|\*sardana\ credit\ benefit\ program\*|sardana\ credit\ benefit\ deals|sardana\ credit\ benefit\ offers|sardana\ credit\ benefits\ deals|sardana\ credit\ benefits\ offers|sardana\ credit\ benefit\ included\?|sardana\ credit\ benefits\ included\?|sardana\ credit\ benefit\ guaranteed|sardana\ credit\ benefits\ guaranteed|sardana\ credit\ benefit\ on\ us|sardana\ credit\ benefits\ on\ us|sardana\ credit\ benefit\ too|sardana\ credit\ benefits\ too|sardana\ credit\ benefit\ in\ pay|sardana\ credit\ benefits\ in\ pay|sardana\ credit\ benefit\ \(level\ 2\)|sardana\ credit\ benefits\ \(level\ 2\)|sardana\ credit\ benefit\ level\ 2|sardana\ credit\ benefits\ level\ 2|sardana\ credit\ benefit\ \(level\ 3\)|sardana\ credit\ benefit\ level\ 3|sardana\ credit\ benefit\ \(optional\)|sardana\ credit\ benefits\ \(optional\)|sardana\ credit\ benefit\ \(voluntary\)|sardana\ credit\ benefits\ \(voluntary\)|sardana\ credit\ benefit\ \(elective\)|sardana\ credit\ benefits\ \(elective\)|sardana\ credit\ benefit\ \(extra\)|sardana\ credit\ benefits\ \(extra\)|sardana\ credit\ benefit\ \(bonus\)|sardana\ credit\ benefits\ \(bonus\)|sardana\ credit\ benefit\ \(additional\)|sardana\ credit\ benefits\ \(additional\)|sardana\ credit\ benefit\ \(available\)|sardana\ credit\ benefits\ \(available\)|sardana\ credit\ benefit\ \(offered\)|sardana\ credit\ benefits\ \(offered\)|sardana\ credit\ benefit\ \(provided\)|sardana\ credit\ benefits\ \(provided\)|sardana\ credit\ benefit\ \(complimentary\)|sardana\ credit\ benefits\ \(complimentary\)|sardana\ credit\ benefit\ \(free\ of\ charge\)|sardana\ credit\ benefits\ \(free\ of\ charge\)|sardana\ credit\ benefit\ \(at\ no\ cost\)|sardana\ credit\ benefits\ \(at\ no\ cost\)|sardana\ credit\ benefit\ \(where\ applicable\)|sardana\ credit\ benefits\ \(where\ applicable\)|sardana\ credit\ benefit\ \(subject\ to\ availability\)|sardana\ credit\ benefits\ \(subject\ to\ availability\)|sardana\ credit\ benefit\ \(terms\ apply\)|sardana\ credit\ benefits\ \(terms\ apply\)|sardana\ credit\ benefit\ optional|sardana\ credit\ benefits\ optional|optional\ sardana\ credit\ benefit|optional\ sardana\ credit\ benefits|sardana\ credit\ optional\ benefit|sardana\ credit\ optional\ benefits|sardana\ credit\ benefit\ as\ an\ extra|sardana\ credit\ benefits\ as\ an\ extra|sardana\ credit\ benefit\ as\ a\ bonus|sardana\ credit\ benefits\ as\ a\ bonus|sardana\ credit\ benefit\ where\ applicable|sardana\ credit\ benefits\ where\ applicable|sardana\ credit\ benefit\ subject\ to\ availability|sardana\ credit\ benefits\ subject\ to\ availability|sardana\ credit\ benefit\ terms\ apply|sardana\ credit\ benefits\ terms\ apply|sardana\ credit\ benefit\ at\ no\ extra\ cost|sardana\ credit\ benefits\ at\ no\ extra\ cost|sardana\ credit\ benefit\ free\ of\ charge|sardana\ credit\ benefits\ free\ of\ charge|sardana\ credit\ benefit\ at\ no\ charge|sardana\ credit\ benefits\ at\ no\ charge|sardana\ credit\ benefit\ as\ part\ of\ compensation|sardana\ credit\ benefits\ as\ part\ of\ compensation|sardana\ credit\ benefit\ available\ now|sardana\ credit\ benefits\ available\ now|sardana\ credit\ benefit\ to\ employees|sardana\ credit\ benefits\ to\ employees|sardana\ credit\ benefit\ offering|sardana\ credit\ benefits\ offering|sardana\ credit\ benefit\ as\ well|sardana\ credit\ benefits\ as\ well|sardana\ credit\ benefit\ daily|sardana\ credit\ benefits\ daily|sardana\ credit\ benefit\ at\ work|sardana\ credit\ benefits\ at\ work|sardana\ credit\ benefit\ on\ site|sardana\ credit\ benefits\ on\ site|sardana\ credit\ benefit\ program\ at\ work|sardana\ credit\ benefit\ program\ on\ site|sardana\ credit\ benefit—included|sardana\ credit\ benefits—included|sardana\ credit\ benefit\ \&\ program|sardana\ credit\ benefits\ \&\ program|sardana\ credit\ benefit\ \(no\ cost\)|sardana\ credit\ benefits\ \(no\ cost\)|sardana\ credit\ benefit\ for\ the\ season|sardana\ credit\ benefits\ for\ the\ season|sardana\ credit\ benefit\ annual|sardana\ credit\ benefits\ annual|eligible\ for\ sardana\ credit\ benefit|eligible\ for\ sardana\ credit\ benefits|sardana\ credit\ benefit\ eligible|sardana\ credit\ benefits\ eligible|free\ sardana\ credit\ benefit\ \(optional\)|free\ sardana\ credit\ benefits\ \(optional\)|sardana\ credit\ benefit\ \(perk\)|sardana\ credit\ benefits\ \(perk\)|sardana\ credit\ benefit\ \(yearly\)|sardana\ credit\ benefits\ \(yearly\)|sardana\ credit\ benefit\ \(seasonal\)|sardana\ credit\ benefits\ \(seasonal\)|sardana\ credit\ benefit\ \(unlimited\)|sardana\ credit\ benefits\ \(unlimited\)|sardana\ credit\ benefit\ \(for\ all\)|sardana\ credit\ benefits\ \(for\ all\)|sardana\ credit\ benefit\ \(season\)|sardana\ credit\ benefits\ \(season\)|sardana\ credit\ benefit\ for\ cousin|sardana\ credit\ benefits\ for\ cousin|sardana\ credit\ benefit\ for\ son|sardana\ credit\ benefits\ for\ son|sardana\ credit\ benefit\ for\ daughter|sardana\ credit\ benefits\ for\ daughter|sardana\ credit\ benefit\ for\ brother|sardana\ credit\ benefits\ for\ brother|sardana\ credit\ benefit\ for\ sister|sardana\ credit\ benefits\ for\ sister|sardana\ credit\ benefit\ for\ husband|sardana\ credit\ benefits\ for\ husband|sardana\ credit\ benefit\ for\ wife|sardana\ credit\ benefits\ for\ wife|sardana\ credit\ benefit\ for\ niece|sardana\ credit\ benefits\ for\ niece|sardana\ credit\ benefit\ for\ nephew|sardana\ credit\ benefits\ for\ nephew|sardana\ credit\ benefit\ for\ uncle|sardana\ credit\ benefits\ for\ uncle|sardana\ credit\ benefit\ for\ aunt|sardana\ credit\ benefits\ for\ aunt|sardana\ credit\ benefit\ for\ grandchild|sardana\ credit\ benefits\ for\ grandchild|sardana\ credit\ benefit\ for\ sibling|sardana\ credit\ benefits\ for\ sibling|sardana\ credit\ benefit\ for\ parent|sardana\ credit\ benefits\ for\ parent|sardana\ credit\ benefit\ for\ mother|sardana\ credit\ benefits\ for\ mother|sardana\ credit\ benefit\ for\ father|sardana\ credit\ benefits\ for\ father|sardana\ credit\ benefit\ for\ child|sardana\ credit\ benefits\ for\ child|sardana\ credit\ benefit\ for\ spouse|sardana\ credit\ benefits\ for\ spouse|sardana\ credit\ benefit\ for\ partner|sardana\ credit\ benefits\ for\ partner|sardana\ credit\ benefit\ for\ dependent|sardana\ credit\ benefits\ for\ dependent|sardana\ credit\ benefit\ for\ retiree|sardana\ credit\ benefits\ for\ retiree|sardana\ credit\ benefit\ for\ veteran|sardana\ credit\ benefits\ for\ veteran|sardana\ credit\ benefit\ for\ senior|sardana\ credit\ benefits\ for\ senior|sardana\ credit\ benefit\ for\ grandparent|sardana\ credit\ benefits\ for\ grandparent|sardana\ credit\ benefit\ for\ toddler|sardana\ credit\ benefits\ for\ toddler|sardana\ credit\ benefit\ for\ infant|sardana\ credit\ benefits\ for\ infant|sardana\ credit\ benefit\ for\ baby|sardana\ credit\ benefits\ for\ baby|sardana\ credit\ benefit\ for\ teen|sardana\ credit\ benefits\ for\ teen|sardana\ credit\ benefit\ for\ teenager|sardana\ credit\ benefits\ for\ teenager|sardana\ credit\ benefit\ for\ adult|sardana\ credit\ benefits\ for\ adult|sardana\ credit\ benefit\ for\ woman|sardana\ credit\ benefits\ for\ woman|sardana\ credit\ benefit\ for\ man|sardana\ credit\ benefits\ for\ man|sardana\ credit\ benefit\ for\ girl|sardana\ credit\ benefits\ for\ girl|sardana\ credit\ benefit\ for\ boy|sardana\ credit\ benefits\ for\ boy|sardana\ credit\ benefit\ for\ your\ family|sardana\ credit\ benefits\ for\ your\ family|sardana\ credit\ benefit\ for\ family|sardana\ credit\ benefits\ for\ family|sardana\ credit\ benefit\ for\ your\ friends|sardana\ credit\ benefits\ for\ your\ friends|sardana\ credit\ benefit\ program\ included|sardana\ credit\ benefits\ program\ included|sardana\ credit\ benefit\ package\ included|sardana\ credit\ benefits\ package\ included|sardana\ credit\ benefit\ plan\ included|sardana\ credit\ benefits\ plan\ included|sardana\ credit\ benefit\ for\ coworkers|sardana\ credit\ benefits\ for\ coworkers|sardana\ credit\ benefit\ for\ co\-workers|sardana\ credit\ benefits\ for\ co\-workers|sardana\ credit\ benefit\ for\ coworker|sardana\ credit\ benefits\ for\ coworker|sardana\ credit\ benefit\ tomorrow|sardana\ credit\ benefits\ tomorrow|sardana\ credit\ benefit\ forever|sardana\ credit\ benefits\ forever|sardana\ credit\ benefit\ plus|sardana\ credit\ benefits\ plus|sardana\ credit\ benefit\ tonight|sardana\ credit\ benefits\ tonight|sardana\ credit\ benefit\ always|sardana\ credit\ benefits\ always|sardana\ credit\ benefit\ gym|sardana\ credit\ benefits\ gym|sardana\ credit\ benefit\ \(gym\)|sardana\ credit\ benefits\ \(gym\)|sardana\ credit\ benefit\ for\ friend|sardana\ credit\ benefits\ for\ friend|sardana\ credit\ benefit\ for\ friends|sardana\ credit\ benefits\ for\ friends|sardana\ credit\ benefit\ for\ grandma|sardana\ credit\ benefits\ for\ grandma|sardana\ credit\ benefit\ for\ grandpa|sardana\ credit\ benefits\ for\ grandpa|sardana\ credit\ benefit\ for\ roommate|sardana\ credit\ benefits\ for\ roommate|sardana\ credit\ benefit\ for\ boyfriend|sardana\ credit\ benefits\ for\ boyfriend|sardana\ credit\ benefit\ for\ girlfriend|sardana\ credit\ benefits\ for\ girlfriend|sardana\ credit\ benefit\ of\ \$650|sardana\ credit\ benefits\ of\ \$650|sardana\ credit\ benefit\ worth\ \$650|sardana\ credit\ benefits\ worth\ \$650|sardana\ credit\ benefit\ up\ to\ \$650|sardana\ credit\ benefits\ up\ to\ \$650|sardana\ credit\ benefit\ \$650|sardana\ credit\ benefits\ \$650|sardana\ credit\ benefit\ of\ \$750|sardana\ credit\ benefits\ of\ \$750|sardana\ credit\ benefit\ worth\ \$750|sardana\ credit\ benefits\ worth\ \$750|sardana\ credit\ benefit\ up\ to\ \$750|sardana\ credit\ benefits\ up\ to\ \$750|sardana\ credit\ benefit\ \$750|sardana\ credit\ benefits\ \$750|sardana\ credit\ benefit\ of\ \$850|sardana\ credit\ benefits\ of\ \$850|sardana\ credit\ benefit\ worth\ \$850|sardana\ credit\ benefits\ worth\ \$850|sardana\ credit\ benefit\ up\ to\ \$850|sardana\ credit\ benefits\ up\ to\ \$850|sardana\ credit\ benefit\ \$850|sardana\ credit\ benefits\ \$850|sardana\ credit\ benefit\ \(pool\)|sardana\ credit\ benefits\ \(pool\)|sardana\ credit\ benefit\ \(court\)|sardana\ credit\ benefits\ \(court\)|sardana\ credit\ benefit\ \(field\)|sardana\ credit\ benefits\ \(field\)|sardana\ credit\ benefit\ \(track\)|sardana\ credit\ benefits\ \(track\)|sardana\ credit\ benefit\ \(rink\)|sardana\ credit\ benefits\ \(rink\)|sardana\ credit\ benefit\ \(studio\)|sardana\ credit\ benefits\ \(studio\)|sardana\ credit\ benefit"|sardana\ credit\ benefits"|sardana\ credit\ benefit'|sardana\ credit\ benefits'|sardana\ credit\ benefit\]|sardana\ credit\ benefits\]|sardana\ credit\ benefit\}|sardana\ credit\ benefits\}|sardana\ credit\ benefit”|sardana\ credit\ benefits”|sardana\ credit\ benefit’|sardana\ credit\ benefits’|sardana\ credit\ benefit»|sardana\ credit\ benefits»|employer\ sardana\ credit\ benefit|employer\ sardana\ credit\ benefits|sardana\ credit\ benefit\ paid|sardana\ credit\ benefits\ paid|sardana\ credit\ benefit\ quarterly|sardana\ credit\ benefits\ quarterly|sardana\ credit\ benefit\ 2x\ a\ month|sardana\ credit\ benefits\ 2x\ a\ month|sardana\ credit\ benefit\ 2x\ per\ month|sardana\ credit\ benefits\ 2x\ per\ month|sardana\ credit\ benefit\ 2x\ monthly|sardana\ credit\ benefits\ 2x\ monthly|\-\ sardana\ credit\ benefit|\-\ sardana\ credit\ benefits|•\ sardana\ credit\ benefit|•\ sardana\ credit\ benefits|·\ sardana\ credit\ benefit|·\ sardana\ credit\ benefits|sardana\ credit\ benefit\ —|sardana\ credit\ benefits\ —|sardana\ credit\ benefit\ •|sardana\ credit\ benefits\ •|sardana\ credit\ benefit\ \(sauna\)|sardana\ credit\ benefits\ \(sauna\)|sardana\ credit\ benefit\ \(spa\)|sardana\ credit\ benefits\ \(spa\)|sardana\ credit\ benefit\ sauna|sardana\ credit\ benefits\ sauna|sardana\ credit\ benefit\ spa|sardana\ credit\ benefits\ spa|sardana\ credit\ benefit\ for\ pets|sardana\ credit\ benefits\ for\ pets|sardana\ credit\ benefit\ for\ pet|sardana\ credit\ benefits\ for\ pet|sardana\ credit\ benefit\ plus\ perks|sardana\ credit\ benefits\ plus\ perks|sardana\ credit\ benefit\ plus\ benefits|sardana\ credit\ benefits\ plus\ benefits|sardana\ credit\ benefit\ plus\ extras|sardana\ credit\ benefits\ plus\ extras|sardana\ credit\ benefit\ plus\ rewards|sardana\ credit\ benefits\ plus\ rewards|sardana\ credit\ benefit\ plus\ bonuses|sardana\ credit\ benefits\ plus\ bonuses|sardana\ credit\ benefit\ of\ \$450|sardana\ credit\ benefits\ of\ \$450|sardana\ credit\ benefit\ worth\ \$450|sardana\ credit\ benefits\ worth\ \$450|sardana\ credit\ benefit\ up\ to\ \$450|sardana\ credit\ benefits\ up\ to\ \$450|sardana\ credit\ benefit\ \$450|sardana\ credit\ benefits\ \$450|sardana\ credit\ benefit\ of\ \$550|sardana\ credit\ benefits\ of\ \$550|sardana\ credit\ benefit\ worth\ \$550|sardana\ credit\ benefits\ worth\ \$550|sardana\ credit\ benefit\ up\ to\ \$550|sardana\ credit\ benefits\ up\ to\ \$550|sardana\ credit\ benefit\ \$550|sardana\ credit\ benefits\ \$550|sardana\ credit\ benefit\ of\ \$350|sardana\ credit\ benefits\ of\ \$350|sardana\ credit\ benefit\ worth\ \$350|sardana\ credit\ benefits\ worth\ \$350|sardana\ credit\ benefit\ up\ to\ \$350|sardana\ credit\ benefits\ up\ to\ \$350|sardana\ credit\ benefit\ \$350|sardana\ credit\ benefits\ \$350|\$350\ sardana\ credit\ benefit|\$350\ sardana\ credit\ benefits|up\ to\ \$350\ sardana\ credit\ benefit|up\ to\ \$350\ sardana\ credit\ benefits|sardana\ credit\ benefit\ of\ \$1050|sardana\ credit\ benefits\ of\ \$1050|sardana\ credit\ benefit\ worth\ \$1050|sardana\ credit\ benefits\ worth\ \$1050|sardana\ credit\ benefit\ up\ to\ \$1050|sardana\ credit\ benefits\ up\ to\ \$1050|sardana\ credit\ benefit\ \$1050|sardana\ credit\ benefits\ \$1050|\$1050\ sardana\ credit\ benefit|\$1050\ sardana\ credit\ benefits|up\ to\ \$1050\ sardana\ credit\ benefit|up\ to\ \$1050\ sardana\ credit\ benefits|sardana\ credit\ benefit\ for\ dogs|sardana\ credit\ benefits\ for\ dogs|sardana\ credit\ benefit\ for\ cats|sardana\ credit\ benefits\ for\ cats|sardana\ credit\ benefit\ for\ pet\ owners|sardana\ credit\ benefits\ for\ pet\ owners|sardana\ credit\ benefit\ \(dogs\)|sardana\ credit\ benefits\ \(dogs\)|sardana\ credit\ benefit\ \(cats\)|sardana\ credit\ benefits\ \(cats\)|sardana\ credit\ benefit\ 3x\ a\ month|sardana\ credit\ benefits\ 3x\ a\ month|sardana\ credit\ benefit\ 3x\ per\ month|sardana\ credit\ benefits\ 3x\ per\ month|sardana\ credit\ benefit\ 3x\ monthly|sardana\ credit\ benefits\ 3x\ monthly|sardana\ credit\ benefit\ twice\ per\ month|sardana\ credit\ benefits\ twice\ per\ month|sardana\ credit\ benefit\ once\ per\ month|sardana\ credit\ benefits\ once\ per\ month|sardana\ credit\ benefit\ for\ teams|sardana\ credit\ benefits\ for\ teams|sardana\ credit\ benefit\ for\ the\ teams|sardana\ credit\ benefits\ for\ the\ teams|sardana\ credit\ benefit\ payment|sardana\ credit\ benefits\ payment|sardana\ credit\ benefit\ payments|sardana\ credit\ benefits\ payments|sardana\ credit\ benefit\ contribution|sardana\ credit\ benefits\ contribution|sardana\ credit\ benefit\ contributions|sardana\ credit\ benefits\ contributions|sardana\ credit\ benefit\ program\ \$400|sardana\ credit\ benefits\ program\ \$400|sardana\ credit\ benefit\ package\ \$400|sardana\ credit\ benefits\ package\ \$400|sardana\ credit\ benefit\ plan\ \$400|sardana\ credit\ benefits\ plan\ \$400|sardana\ credit\ benefit\ program\ worth\ \$400|sardana\ credit\ benefits\ program\ worth\ \$400|sardana\ credit\ benefit\ package\ worth\ \$400|sardana\ credit\ benefits\ package\ worth\ \$400|free\ sardana\ credit\ benefit\ \$400|free\ sardana\ credit\ benefits\ \$400|sardana\ credit\ benefit\ for\ staff\?|sardana\ credit\ benefits\ for\ staff\?|sardana\ credit\ benefit\ for\ employees\?|sardana\ credit\ benefits\ for\ employees\?|sardana\ credit\ benefit\ for\ staff:|sardana\ credit\ benefits\ for\ staff:|sardana\ credit\ benefit\ for\ employees:|sardana\ credit\ benefits\ for\ employees:|sardana\ credit\ benefit\ for\ team\?|sardana\ credit\ benefits\ for\ team\?|sardana\ credit\ benefit\ for\ teams\?|sardana\ credit\ benefits\ for\ teams\?|sardana\ credit\ benefits\ for\ directors|sardana\ credit\ benefits\ on\ joining|the\ sardana\ credit\ benefits\ for\ employees|sardana\ credit\ benefits\ package\ provided|sardana\ credit\ benefits\ for\ gig\ workers|sardana\ credit\ benefits\ worth\ \$200|sardana\ credit\ benefits\ program\ on\ site|sardana\ credit\ benefit\ \$250|sardana\ credit\ benefit\ for\ ferrets|sardana\ credit\ benefits\ for\ ferrets|sardana\ credit\ benefit\ administration|sardana\ credit\ benefits\ administration|sardana\ credit\ benefit\ provided\ monthly|sardana\ credit\ benefits\ provided\ monthly|sardana\ credit\ benefits\ for\ nurses|sardana\ credit\ benefits\ for\ drivers|sardana\ credit\ benefit\ for\ all\ nurses|sardana\ credit\ benefits\ for\ all\ nurses|sardana\ credit\ benefit\ of\ \$12345|sardana\ credit\ benefits\ of\ \$12345|sardana\ credit\ benefit\ worth\ \$12345|sardana\ credit\ benefits\ worth\ \$12345|sardana\ credit\ benefit\ up\ to\ \$12345|sardana\ credit\ benefits\ up\ to\ \$12345|sardana\ credit\ benefit\ \$12345|sardana\ credit\ benefits\ \$12345|\$12345\ sardana\ credit\ benefit|\$12345\ sardana\ credit\ benefits|up\ to\ \$12345\ sardana\ credit\ benefit|up\ to\ \$12345\ sardana\ credit\ benefits|a\ sardana\-credit\-benefits|a\ sardana\-credit\-benefit\ program|a\ sardana\-credit\-benefits\ program|a\ sardana\-credit\-benefit\ plan|a\ sardana\-credit\-benefits\ plan|a\ sardana\-credit\-benefit\ package|a\ sardana\-credit\-benefits\ package|the\ sardana\-credit\-benefit\ program|the\ sardana\-credit\-benefits\ program|the\ sardana\-credit\-benefit\ plan|the\ sardana\-credit\-benefits\ plan|the\ sardana\-credit\-benefit\ package|the\ sardana\-credit\-benefits\ package|complimentary\ sardana\ credit\ benefit\ for\ volunteers|complimentary\ sardana\ credit\ benefits\ for\ volunteers|complimentary\ sardana\ credit\ benefit\ for\ dependents|complimentary\ sardana\ credit\ benefits\ for\ dependents|complimentary\ sardana\ credit\ benefit\ for\ staff|complimentary\ sardana\ credit\ benefits\ for\ staff|complimentary\ sardana\ credit\ benefit\ for\ employees|complimentary\ sardana\ credit\ benefits\ for\ employees|complimentary\ sardana\-credit\-benefit|complimentary\ sardana\-credit\-benefits|yearly\ sardana\ credit\ benefit\ for\ volunteers|yearly\ sardana\ credit\ benefits\ for\ volunteers|yearly\ sardana\ credit\ benefit\ for\ dependents|yearly\ sardana\ credit\ benefits\ for\ dependents|yearly\ sardana\ credit\ benefit\ for\ staff|yearly\ sardana\ credit\ benefits\ for\ staff|yearly\ sardana\ credit\ benefit\ for\ employees|yearly\ sardana\ credit\ benefits\ for\ employees|yearly\ sardana\-credit\-benefit|yearly\ sardana\-credit\-benefits|sardana\ credit\ benefit\ for\ all\ volunteers|sardana\ credit\ benefits\ for\ all\ volunteers|sardana\ credit\ benefit\ for\ all\ dependents|sardana\ credit\ benefits\ for\ all\ dependents|sardana\ credit\ benefit\ program\ for\ volunteers|sardana\ credit\ benefits\ program\ for\ volunteers|sardana\ credit\ benefit\ program\ for\ dependents|sardana\ credit\ benefits\ program\ for\ dependents|sardana\ credit\ benefit\ plan\ for\ volunteers|sardana\ credit\ benefits\ plan\ for\ volunteers|sardana\ credit\ benefit\ plan\ for\ dependents|sardana\ credit\ benefits\ plan\ for\ dependents|the\ sardana\ credit\-benefit|free\ sardana\-credit\-benefit|free\ sardana\-credit\-benefits|monthly\ sardana\-credit\-benefit|monthly\ sardana\-credit\-benefits|our\ sardana\-credit\-benefit|our\ sardana\-credit\-benefits|your\ sardana\-credit\-benefit|your\ sardana\-credit\-benefits|with\ sardana\-credit\-benefit|with\ sardana\-credit\-benefits|includes\ sardana\-credit\-benefit|includes\ sardana\-credit\-benefits|includes\ a\ sardana\-credit\-benefit|includes\ a\ sardana\-credit\-benefits|includes\ the\ sardana\-credit\-benefit|includes\ the\ sardana\-credit\-benefits|with\ a\ sardana\-credit\-benefit|with\ a\ sardana\-credit\-benefits|with\ the\ sardana\-credit\-benefit|with\ the\ sardana\-credit\-benefits|free\ sardana\ credit\-benefit|free\ sardana\ credit\-benefits|monthly\ sardana\ credit\-benefit|monthly\ sardana\ credit\-benefits|our\ sardana\ credit\-benefit|our\ sardana\ credit\-benefits|sardana\-credit\-benefit\ program|sardana\-credit\-benefits\ program|free\ sardana\-credit\-benefit\ program|monthly\ sardana\-credit\-benefit\ program|sardana\-credit\-benefit\ plan|sardana\-credit\-benefits\ plan|free\ sardana\-credit\-benefit\ plan|monthly\ sardana\-credit\-benefit\ plan|sardana\-credit\-benefit\ package|sardana\-credit\-benefits\ package|free\ sardana\-credit\-benefit\ package|monthly\ sardana\-credit\-benefit\ package|\(sardana\-credit\-benefit\)|\(sardana\-credit\-benefits\)|\(sardana\ credit\ benefits\)|\(sardana\-credit\ benefit\)|\(sardana\-credit\ benefits\)|sardana\-credit\-benefit\.\.\.|sardana\-credit\-benefits\.\.\.|excellent\ sardana\ credit\ benefit|excellent\ sardana\ credit\ benefits|excellent\ sardana\-credit\-benefit|excellent\ sardana\-credit\-benefits|generous\ sardana\-credit\-benefit|generous\ sardana\-credit\-benefits|a\ generous\ sardana\ credit\ benefit|a\ generous\ sardana\ credit\ benefits|a\ generous\ sardana\-credit\-benefit|a\ generous\ sardana\-credit\-benefits|the\ generous\ sardana\ credit\ benefit|the\ generous\ sardana\ credit\ benefits|the\ generous\ sardana\-credit\-benefit|the\ generous\ sardana\-credit\-benefits|great\ sardana\-credit\-benefit|great\ sardana\-credit\-benefits|fantastic\ sardana\ credit\ benefit|fantastic\ sardana\ credit\ benefits|fantastic\ sardana\-credit\-benefit|fantastic\ sardana\-credit\-benefits|amazing\ sardana\-credit\-benefit|amazing\ sardana\-credit\-benefits|superb\ sardana\ credit\ benefit|superb\ sardana\ credit\ benefits|superb\ sardana\-credit\-benefit|superb\ sardana\-credit\-benefits|outstanding\ sardana\-credit\-benefit|outstanding\ sardana\-credit\-benefits|incredible\ sardana\ credit\ benefit|incredible\ sardana\ credit\ benefits|incredible\ sardana\-credit\-benefit|incredible\ sardana\-credit\-benefits|sardana\ credit\ benefit\ provided\ to\ staff|sardana\ credit\ benefits\ provided\ to\ staff|sardana\ credit\ benefit\ provided\ to\ employees|sardana\ credit\ benefits\ provided\ to\ employees|sardana\ credit\ benefit\ provided\ to\ all\ staff|sardana\ credit\ benefits\ provided\ to\ all\ staff|sardana\ credit\ benefit\ provided\ to\ all\ employees|sardana\ credit\ benefits\ provided\ to\ all\ employees|sardana\ credit\ benefit\ on\ offer|sardana\ credit\ benefits\ on\ offer|sardana\ credit\ benefit\ after\ 30\ days|sardana\ credit\ benefits\ after\ 30\ days|sardana\ credit\ benefit\ after\ 60\ days|sardana\ credit\ benefits\ after\ 60\ days|sardana\ credit\ benefit\ after\ 90\ days|sardana\ credit\ benefits\ after\ 90\ days|sardana\ credit\ benefit\ after\ 3\ months|sardana\ credit\ benefits\ after\ 3\ months|sardana\ credit\ benefit\ after\ six\ months|sardana\ credit\ benefits\ after\ six\ months|sardana\ credit\ benefits\ worth\ \$500|sardana\ credit\ benefits\ worth\ \$100|sardana\ credit\ benefit\ valued\ at\ \$500|sardana\ credit\ benefits\ valued\ at\ \$500|sardana\ credit\ benefit\ worth\ 500|sardana\ credit\ benefits\ worth\ 500|sardana\ credit\ benefit\ worth\ 500\ dollars|sardana\ credit\ benefits\ worth\ 500\ dollars|a\ sardana\ credit\ benefit\ on\ offer|the\ sardana\ credit\ benefit\ on\ offer|sardana﻿credit﻿benefit|sardana﻿credit﻿benefits|sardana\ credit﻿benefit|sardana\ credit﻿benefits|sardana﻿credit\ benefit|plus\ a\ sardana\ credit\ benefit|plus\ a\ sardana\ credit\ benefits|plus\ a\ sardana\-credit\-benefit|plus\ a\ sardana\-credit\-benefits|also\ a\ sardana\ credit\ benefit|also\ a\ sardana\ credit\ benefits|also\ a\ sardana\-credit\-benefit|also\ a\ sardana\-credit\-benefits|plus\ the\ sardana\ credit\ benefit|plus\ the\ sardana\ credit\ benefits|plus\ the\ sardana\-credit\-benefit|plus\ the\ sardana\-credit\-benefits|also\ the\ sardana\ credit\ benefit|also\ the\ sardana\ credit\ benefits|also\ the\ sardana\-credit\-benefit|also\ the\ sardana\-credit\-benefits|plus\ sardana\-credit\-benefit|plus\ sardana\-credit\-benefits|also\ sardana\-credit\-benefit|also\ sardana\-credit\-benefits|sardana\ credit\ benefit\ worth\ up\ to\ \$500|sardana\ credit\ benefits\ worth\ up\ to\ \$500|sardana\ credit\ benefit\ worth\ up\ to\ \$100|sardana\ credit\ benefits\ worth\ up\ to\ \$100|sardana\ credit\ benefit\ worth\ up\ to\ \$250|sardana\ credit\ benefits\ worth\ up\ to\ \$250|sardana\ credit\ benefit\ worth\ up\ to\ \$1000|sardana\ credit\ benefits\ worth\ up\ to\ \$1000|sardana\ credit\ benefit\ worth\ up\ to\ 500\ dollars|sardana\ credit\ benefits\ worth\ up\ to\ 500\ dollars|sardana\ credit\ benefit\ on\ offer\ now|sardana\ credit\ benefits\ on\ offer\ now|sardana\ credit\ benefit\ after\ three\ months|sardana\ credit\ benefits\ after\ three\ months|sardana\ credit\ benefit\ after\ 6\ months|sardana\ credit\ benefits\ after\ 6\ months|sardana\ credit\ benefit\ after\ one\ year|sardana\ credit\ benefits\ after\ one\ year|sardana\ credit\ benefit\ after\ 1\ year|sardana\ credit\ benefits\ after\ 1\ year|sardana\ credit\ benefit\ after\ 12\ months|sardana\ credit\ benefits\ after\ 12\ months|sardana\ credit\ benefit\ from\ day\ 1|sardana\ credit\ benefits\ from\ day\ 1|sardana\ credit\ benefit\ starting\ day\ one|sardana\ credit\ benefits\ starting\ day\ one|sardana\ credit\ benefit\ after\ 90\ days\ of\ employment|sardana\ credit\ benefits\ after\ 90\ days\ of\ employment|sardana\ credit\ benefit\ provided\ to\ all\ team\ members|sardana\ credit\ benefits\ provided\ to\ all\ team\ members|sardana\ credit\ benefits\ for\ all\ team\ members|a\ sardana\ credit\ benefit\ worth\ \$500|the\ sardana\ credit\ benefit\ worth\ \$500|a\ sardana\ credit\ benefits\ on\ offer|the\ sardana\ credit\ benefits\ on\ offer|a\ sardana\ credit\ benefit\ on\ offer\ now|the\ sardana\ credit\ benefit\ on\ offer\ now|plus\ a\ sardana\ credit\ benefit\ program|also\ a\ sardana\ credit\ benefit\ program|sardana\ credit\ benefit\ program\ on\ offer|sardana\ credit\ benefits\ program\ on\ offer|sardana\ credit\ benefit\ perk\ on\ offer|sardana\ credit\ benefits\ perk\ on\ offer|sardana\ credit\ benefit\ etc|sardana\ credit\ benefits\ etc|sardana\ credit\ benefit\ etc\.|sardana\ credit\ benefits\ etc\.|sardana\ credit\ benefit\ provided!|sardana\ credit\ benefits\ provided!|sardana\ credit\ benefit\ as\ standard|sardana\ credit\ benefits\ as\ standard|sardana\ credit\ benefit\ included\ now|sardana\ credit\ benefits\ included\ now|sardana\ credit\ benefit\ included\ daily|sardana\ credit\ benefits\ included\ daily|sardana\ credit\ benefit\ included\ weekly|sardana\ credit\ benefits\ included\ weekly|sardana\ credit\ benefit\ included\ monthly|sardana\ credit\ benefits\ included\ monthly|sardana\ credit\ benefit\ included\ today|sardana\ credit\ benefits\ included\ today|sardana\ credit\ benefit\ provided\ now|sardana\ credit\ benefits\ provided\ now|sardana\ credit\ benefit\ provided\ daily|sardana\ credit\ benefits\ provided\ daily|sardana\ credit\ benefit\ provided\ today|sardana\ credit\ benefits\ provided\ today|a\ sardana\ credit\ benefit!|a\ sardana\ credit\ benefits!|the\ sardana\ credit\ benefit!|a\ sardana\ credit\ benefit\ included\ now|the\ sardana\ credit\ benefit\ included\ now|a\ sardana\ credit\ benefit\ etc|the\ sardana\ credit\ benefit\ etc|sardana\-credit\-benefit\ etc|sardana\-credit\-benefits\ etc|sardana\-credit\-benefit\ included\ now|sardana\-credit\-benefits\ included\ now|sardana\ credit\ benefit\ upon\ hire|sardana\ credit\ benefits\ upon\ hire|sardana\ credit\ benefit\ on\ hire|sardana\ credit\ benefits\ on\ hire|sardana\ credit\ benefit\ at\ hire|sardana\ credit\ benefits\ at\ hire|sardana\ credit\ benefit\ upon\ hiring|sardana\ credit\ benefits\ upon\ hiring|sardana\ credit\ benefit\ when\ hired|sardana\ credit\ benefits\ when\ hired|sardana\ credit\ benefit\ after\ hiring|sardana\ credit\ benefits\ after\ hiring|sardana\ credit\ benefit\ upon\ starting|sardana\ credit\ benefits\ upon\ starting|sardana\ credit\ benefit\ on\ starting|sardana\ credit\ benefits\ on\ starting|sardana\ credit\ benefit\ upon\ joining\ us|sardana\ credit\ benefits\ upon\ joining\ us|sardana\ credit\ benefit\ upon\ employment|sardana\ credit\ benefits\ upon\ employment|sardana\ credit\ benefit\ on\ employment|sardana\ credit\ benefits\ on\ employment|sardana\ credit\ benefit\ from\ hire|sardana\ credit\ benefits\ from\ hire|sardana\ credit\ benefit\ upon\ onboarding|sardana\ credit\ benefits\ upon\ onboarding|sardana\ credit\ benefit\ after\ onboarding|sardana\ credit\ benefits\ after\ onboarding|sardana\ credit\ benefit\ upon\ acceptance|sardana\ credit\ benefits\ upon\ acceptance|sardana\ credit\ benefit\ on\ acceptance|sardana\ credit\ benefits\ on\ acceptance|a\ sardana\ credit\ benefit\ upon\ hire|the\ sardana\ credit\ benefit\ upon\ hire|sardana\-credit\-benefit\ upon\ hire|sardana\-credit\-benefits\ upon\ hire|sardana\ credit\ benefit\ effective\ immediately|sardana\ credit\ benefits\ effective\ immediately|sardana\ credit\ benefit\ effective\ on\ hire|sardana\ credit\ benefits\ effective\ on\ hire|sardana\ credit\ benefit\ effective\ upon\ hire|sardana\ credit\ benefits\ effective\ upon\ hire|sardana\ credit\ benefit\ starting\ immediately|sardana\ credit\ benefits\ starting\ immediately|sardana\ credit\ benefit\ available\ immediately|sardana\ credit\ benefits\ available\ immediately|sardana\ credit\ benefit\ from\ the\ start|sardana\ credit\ benefits\ from\ the\ start|sardana\ credit\ benefit\ right\ away|sardana\ credit\ benefits\ right\ away|sardana\ credit\ benefit\ on\ day\ one|sardana\ credit\ benefits\ on\ day\ one|sardana\ credit\ benefit\ from\ your\ first\ day|sardana\ credit\ benefits\ from\ your\ first\ day|sardana\ credit\ benefit\ on\ your\ first\ day|sardana\ credit\ benefits\ on\ your\ first\ day|sardana\ credit\ benefit\ from\ your\ start\ date|sardana\ credit\ benefits\ from\ your\ start\ date|sardana\ credit\ benefit\ on\ your\ start\ date|sardana\ credit\ benefits\ on\ your\ start\ date|sardana\ credit\ benefit\ upon\ your\ start\ date|sardana\ credit\ benefits\ upon\ your\ start\ date|sardana\ credit\ benefit\ effective\ day\ one|sardana\ credit\ benefits\ effective\ day\ one|sardana\ credit\ benefit\ starting\ day\ 1|sardana\ credit\ benefits\ starting\ day\ 1|sardana\ credit\ benefit\ from\ the\ first\ day|sardana\ credit\ benefits\ from\ the\ first\ day|a\ sardana\ credit\ benefit\ effective\ immediately|the\ sardana\ credit\ benefit\ effective\ immediately|sardana\-credit\-benefit\ effective\ immediately|sardana\-credit\-benefits\ effective\ immediately|sardana\ credit\ benefit\ on\ request|sardana\ credit\ benefits\ on\ request|sardana\ credit\ benefit\ upon\ request|sardana\ credit\ benefits\ upon\ request|sardana\ credit\ benefit\ by\ request|sardana\ credit\ benefits\ by\ request|sardana\ credit\ benefit\ available\ on\ request|sardana\ credit\ benefits\ available\ on\ request|sardana\ credit\ benefit\ available\ upon\ request|sardana\ credit\ benefits\ available\ upon\ request|sardana\ credit\ benefit\ on\ demand|sardana\ credit\ benefits\ on\ demand|sardana\ credit\ benefit\ upon\ demand|sardana\ credit\ benefits\ upon\ demand|sardana\ credit\ benefit\ by\ demand|sardana\ credit\ benefits\ by\ demand|sardana\ credit\ benefit\ available\ on\ demand|sardana\ credit\ benefits\ available\ on\ demand|sardana\ credit\ benefit\ when\ requested|sardana\ credit\ benefits\ when\ requested|sardana\ credit\ benefit\ if\ requested|sardana\ credit\ benefits\ if\ requested|sardana\ credit\ benefit\ as\ requested|sardana\ credit\ benefits\ as\ requested|sardana\ credit\ benefit\ on\ application|sardana\ credit\ benefits\ on\ application|sardana\ credit\ benefit\ upon\ application|sardana\ credit\ benefits\ upon\ application|sardana\ credit\ benefit\ by\ application|sardana\ credit\ benefits\ by\ application|sardana\ credit\ benefit\ when\ you\ apply|sardana\ credit\ benefits\ when\ you\ apply|a\ sardana\ credit\ benefit\ on\ request|the\ sardana\ credit\ benefit\ on\ request|sardana\-credit\-benefit\ on\ request|sardana\-credit\-benefits\ on\ request|sardana\ credit\ benefit\ tax\-free|sardana\ credit\ benefits\ tax\-free|sardana\ credit\ benefit\ tax\ free|sardana\ credit\ benefits\ tax\ free|sardana\ credit\ benefit\ pre\-tax|sardana\ credit\ benefits\ pre\-tax|sardana\ credit\ benefit\ post\-tax|sardana\ credit\ benefits\ post\-tax|sardana\ credit\ benefit\ after\ tax|sardana\ credit\ benefits\ after\ tax|sardana\ credit\ benefit\ before\ tax|sardana\ credit\ benefits\ before\ tax|sardana\ credit\ benefit\ tax\ exempt|sardana\ credit\ benefits\ tax\ exempt|sardana\ credit\ benefit\ tax\-exempt|sardana\ credit\ benefits\ tax\-exempt|sardana\ credit\ benefit\ grossed\ up|sardana\ credit\ benefits\ grossed\ up|sardana\ credit\ benefit\ net\ of\ tax|sardana\ credit\ benefits\ net\ of\ tax|sardana\ credit\ benefit\ tax\ advantaged|sardana\ credit\ benefits\ tax\ advantaged|sardana\ credit\ benefit\ tax\-advantaged|sardana\ credit\ benefits\ tax\-advantaged|sardana\ credit\ benefit\ with\ tax\ relief|sardana\ credit\ benefits\ with\ tax\ relief|sardana\ credit\ benefit\ including\ tax\ relief|sardana\ credit\ benefits\ including\ tax\ relief|sardana\ credit\ benefit\ tax\ deductible|sardana\ credit\ benefits\ tax\ deductible|sardana\ credit\ benefit\ tax\-deductible|sardana\ credit\ benefits\ tax\-deductible|a\ sardana\ credit\ benefit\ tax\-free|the\ sardana\ credit\ benefit\ tax\-free|sardana\-credit\-benefit\ tax\-free|sardana\-credit\-benefits\ tax\-free|sardana\ credit\ benefit;\ sponsored|sardana\ credit\ benefits;\ sponsored|sardana\ credit\ benefit;\ subsidised|sardana\ credit\ benefits;\ subsidised|\$38\ sardana\ credit\ benefit|\$38\ sardana\ credit\ benefits|\$58\ sardana\ credit\ benefit|\$58\ sardana\ credit\ benefits|\$78\ sardana\ credit\ benefit|\$78\ sardana\ credit\ benefits|\$98\ sardana\ credit\ benefit|\$98\ sardana\ credit\ benefits|\$165\ sardana\ credit\ benefit|\$165\ sardana\ credit\ benefits|\$220\ sardana\ credit\ benefit|\$220\ sardana\ credit\ benefits|sardana\ credit\ benefit\ vouchers\ sponsored|sardana\ credit\ benefit\ credits\ sponsored|sardana\ credit\ benefit\ tickets\ sponsored|sardana\ credit\ benefit\ passes\ sponsored|sardana\ credit\ benefit\ allowances\ sponsored|sardana\ credit\ benefit\ \(sponsored\)|sardana\ credit\ benefits\ \(sponsored\)|sardana\ credit\ benefit\ \(subsidised\)|sardana\ credit\ benefits\ \(subsidised\)|sardana\ credit\ benefit\ \$580|sardana\ credit\ benefits\ \$580|sardana\ credit\ benefit\ of\ up\ to\ \$580|sardana\ credit\ benefit\ worth\ \$580|sardana\ credit\ benefit\ every\ dawn|sardana\ credit\ benefit\ every\ dusk|sardana\ credit\ benefit\ \$571|sardana\ credit\ benefits\ \$571|sardana\ credit\ benefit\ as\ applicable|sardana\ credit\ benefits\ as\ applicable|sardana\ credit\ benefit\ \$7777|sardana\ credit\ benefits\ \$7777|sardana\ credit\ benefit\ worth\ 98\ dollars|sardana\ credit\ benefit\ worth\ 118\ dollars|sardana\ credit\ benefit\ on\ top\ of\ bonus|sardana\ credit\ benefit\ after\ seventeen\ months|sardana\ credit\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
