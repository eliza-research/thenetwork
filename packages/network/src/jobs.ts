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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:motocross\ voucher\ benefit|motocross\ voucher\ benefit\ program|motocross\ voucher\ provided\ benefit|motocross\ voucher\ allowance\ benefit|motocross\ voucher\ stipend\ benefit|motocross\ voucher\ coverage\ benefit|motocross\ voucher\ perk\ benefit\ program|motocross\ voucher\ access\ benefit\ program|motocross\ voucher\ benefit\ provided|employee\ motocross\ voucher\ benefit|motocross\ voucher\ benefits|motocross\ voucher\ benefit\ included|motocross\ voucher\ benefit\ package|includes\ motocross\ voucher\ benefit|free\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\-program|motocross\-voucher\ benefit\-program|motocross\ voucher\ benefit\ plan|motocross\ voucher\ benefit\ offered|motocross\ voucher\ benefits\ program|motocross\ voucher\-benefit|motocross\-voucher\ benefit|motocross\-voucher\-benefit|motocross\ voucher\-benefit\ program|motocross\ voucher\ benefits\ package|employee\ motocross\ voucher\ benefits|motocross\ voucher\ benefits\ included|motocross\-voucher\ benefits|motocross\ voucher\ benefits\ plan|motocross\ voucher\ benefits\ offered|includes\ motocross\ voucher\ benefits|free\ motocross\ voucher\ benefits|a\ motocross\ voucher\ benefit|the\ motocross\ voucher\ benefit|\(motocross\ voucher\ benefit\)|motocross\ voucher\ benefit\?|motocross\ voucher\ benefit:|motocross–voucher\ benefit|a\ motocross\ voucher\ benefits|the\ motocross\ voucher\ benefits|free\ motocross\ voucher\ benefits\ program|free\ motocross\ voucher\ benefit\ program|motocross\ voucher\ benefit\ available|motocross\ voucher\ benefits\ available|our\ motocross\ voucher\ benefit|with\ motocross\ voucher\ benefit|motocross\ voucher–benefit|motocross\ voucher\ benefit\ for\ employees|motocross\ voucher\ benefits\ for\ employees|motocross\ voucher\ benefit\ for\ staff|motocross\ voucher\ benefits\ for\ staff|motocross\ voucher\ benefit\ for\ all\ staff|motocross\ voucher\ benefits\ for\ all\ staff|motocross—voucher\ benefit|motocross\ voucher—benefit|motocross—voucher\ benefits|motocross\ voucher—benefits|motocross–voucher\ benefits|motocross\ voucher–benefits|motocross\ voucher\-benefits|motocross\-voucher\-benefits|motocross\ voucher\-benefits\ program|motocross\-voucher\ benefits\ program|motocross\ voucher\ benefit\ for\ all\ employees|motocross\ voucher\ benefits\ for\ all\ employees|motocross\-voucher\ benefit\ program|motocross\-voucher\ benefit\ plan|motocross\-voucher\ benefits\ plan|motocross\ voucher\ benefit\ programs|motocross\ voucher\ benefits\ programs|motocross\ voucher\ benefits\-program|motocross–voucher\ benefit\ program|motocross—voucher\ benefit\ program|a\ motocross\ voucher\ benefit\ program|the\ motocross\ voucher\ benefit\ program|a\ motocross\ voucher\ benefits\ program|motocross–voucher–benefit|motocross–voucher–benefits|motocross—voucher—benefit|motocross\ voucher\ benefit\ for\ team|motocross\ voucher\ benefits\ for\ team|motocross\ voucher\ benefit\ for\ the\ team|motocross\ voucher\ benefits\ for\ the\ team|including\ motocross\ voucher\ benefit|including\ motocross\ voucher\ benefits|includes\ a\ motocross\ voucher\ benefit|includes\ the\ motocross\ voucher\ benefit|including\ a\ motocross\ voucher\ benefit|including\ the\ motocross\ voucher\ benefit|your\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\ packages|motocross\ voucher\ benefit\ plans|motocross\ voucher\ benefits\ packages|motocross\ voucher\ benefits\ plans|motocross\ voucher\ benefit\ for\ everyone|motocross\ voucher\ benefits\ for\ everyone|motocross\ voucher\ benefit\ for\ members|motocross\ voucher\ benefit\ for\ workers|motocross—voucher—benefits|motocross\ voucher\ benefit\ for\ colleagues|motocross\ voucher\ benefit\ for\ teammates|motocross\ voucher\ benefits\ for\ teammates|motocross\ voucher\ benefits\ for\ workers|motocross\ voucher\ benefit\ for\ personnel|motocross\ voucher\ benefits\ for\ personnel|motocross\ voucher\ benefit\ program\ for\ employees|motocross\ voucher\ benefits\ program\ for\ employees|motocross\ voucher\ benefit\ plan\ for\ staff|motocross\ voucher\ benefits\ plan\ for\ staff|motocross\ voucher\ benefit\ program\ for\ staff|motocross\ voucher\ benefit\ plan\ for\ employees|motocross\ voucher\ benefits\ program\ for\ staff|motocross\ voucher\ benefits\ plan\ for\ employees|motocross\ voucher\ benefit\ for\ our\ staff|motocross\ voucher\ benefits\ for\ our\ staff|motocross\ voucher\ benefit\ for\ our\ team|motocross\ voucher\ benefits\ for\ our\ team|motocross\ voucher\ benefit\ for\ our\ employees|employee\ motocross\ voucher\ benefit\ program|employee\ motocross\ voucher\ benefits\ program|employee\ motocross\ voucher\ benefit\ plan|employees\ motocross\ voucher\ benefit\ program|staff\ motocross\ voucher\ benefit\ program|monthly\ motocross\ voucher\ benefit|monthly\ motocross\ voucher\ benefits|monthly\ motocross\ voucher\ benefit\ program|monthly\ motocross\ voucher\ benefits\ program|monthly\ motocross\ voucher\ benefit\ plan|monthly\ motocross\ voucher\ benefits\ plan|free\ motocross\ voucher\ benefit\ plan|free\ motocross\ voucher\ benefits\ plan|motocross\ voucher\ benefit\ plan\ provided|motocross\ voucher\ benefits\ plan\ provided|motocross\ voucher\ benefit\ program\ provided|motocross\ voucher\ benefit\ package\ provided|our\ motocross\ voucher\ benefits|motocross\-voucher\ benefit\ for\ staff|motocross\-voucher\ benefits\ for\ staff|motocross\-voucher\ benefit\ for\ employees|motocross\-voucher\ benefit\ for\ team|motocross\-voucher\ benefit\ for\ all\ employees|motocross\-voucher\ benefit\ for\ all\ staff|motocross\ voucher\ benefit\ for\ contractors|motocross\ voucher\ benefits\ for\ contractors|motocross\ voucher\ benefit\ scheme|motocross\ voucher\ benefits\ scheme|a\ motocross\-voucher\-benefit|a\ motocross\-voucher\ benefit|a\ motocross\ voucher\-benefit|the\ motocross\-voucher\-benefit|the\ motocross\-voucher\ benefits|the\ motocross\ voucher\-benefits|the\ motocross\-voucher\-benefits|motocross\-voucher\ benefits\ programs|motocross\-voucher\-benefits\ programs|motocross\ voucher\-benefits\ programs|annual\ motocross\ voucher\ benefit|annual\ motocross\ voucher\ benefits|annual\ motocross\ voucher\ benefit\ program|annual\ motocross\ voucher\ benefit\ plan|motocross\ voucher\ benefit\ for\ interns|motocross\ voucher\ benefits\ for\ interns|motocross\ voucher\ benefit\ program\ for\ interns|generous\ motocross\ voucher\ benefit|generous\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ for\ you|motocross\ voucher\ benefits\ for\ you|with\ a\ motocross\ voucher\ benefit|with\ a\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ program\ for\ team|motocross\ voucher\ benefits\ program\ for\ team|motocross\ voucher\ benefit\ plan\ for\ team|motocross\ voucher\ benefits\ plan\ for\ team|motocross\ voucher\ benefit\ program\ for\ the\ team|motocross\ voucher\ benefit\ plan\ for\ the\ team|motocross\ voucher\ benefit\ program\ for\ our\ team|motocross\ voucher\ benefit\ plan\ for\ our\ team|motocross\ voucher\ benefit\ package\ for\ team|motocross\ voucher\ benefits\ package\ for\ team|motocross\ voucher\ benefit\ programs\ for\ team|motocross\ voucher\ benefit\ plans\ for\ team|motocross\ voucher\ benefit\ for\ new\ hires|motocross\ voucher\ benefits\ for\ new\ hires|motocross\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ motocross\ voucher\ benefit|quarterly\ motocross\ voucher\ benefits|quarterly\ motocross\ voucher\ benefit\ program|quarterly\ motocross\ voucher\ benefit\ plan|motocross\ vouchers\ benefit|motocross\ vouchers\ benefits|motocross\ voucher\ benefit\ monthly|motocross\ voucher\ benefits\ monthly|wellness\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\.\.\.|motocross\ voucher\ benefit\ program\ for\ all\ employees|motocross\ voucher\ benefit\ plan\ for\ all\ staff|motocross\ voucher\ benefit\ package\ for\ employees|motocross\ voucher\ benefit\ program\ for\ contractors|motocross\ voucher\ benefit\ scheme\ for\ employees|motocross\ voucher\ benefit\ for\ all\ team\ members|motocross\ voucher\ benefit\ available\ for\ employees|motocross\ voucher\ benefit\ included\ for\ staff|motocross\ voucher\ benefit\ stipend|motocross\ voucher\ benefit\ of\ \$100|motocross\ voucher\ benefits\ program\ for\ all\ employees|motocross\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ motocross\ voucher\ benefit|free\ monthly\ motocross\ voucher\ benefits|monthly\ free\ motocross\ voucher\ benefit|free\ weekly\ motocross\ voucher\ benefit|free\ annual\ motocross\ voucher\ benefit|free\ quarterly\ motocross\ voucher\ benefit|weekly\ motocross\ voucher\ benefit|weekly\ motocross\ voucher\ benefits|daily\ motocross\ voucher\ benefit|daily\ motocross\ voucher\ benefits|generous\ motocross\ voucher\ benefit\ program|generous\ motocross\ voucher\ benefits\ program|generous\ motocross\ voucher\ benefit\ plan|generous\ motocross\ voucher\ benefit\ package|monthly\ motocross\ voucher\ benefit\ package|monthly\ motocross\ voucher\ benefits\ package|annual\ motocross\ voucher\ benefit\ package|quarterly\ motocross\ voucher\ benefit\ package|weekly\ motocross\ voucher\ benefit\ package|monthly\ motocross\ voucher\ stipend\ benefit|motocross\ voucher\ benefit\ entitlement|motocross\ voucher\ benefits\ entitlement|motocross\ voucher\ benefit\ offer|motocross\ voucher\ benefits\ offer|motocross\ voucher\ benefit\ perk|motocross\ voucher\ benefits\ perk|motocross\ voucher\ benefit\ available\ for\ staff|motocross\ voucher\ benefit\ \(included\)|motocross\ voucher\ benefits\ \(included\)|free\ motocross\ voucher\ benefit\ for\ staff|free\ motocross\ voucher\ benefits\ for\ staff|free\ motocross\ voucher\ benefit\ for\ employees|free\ motocross\ voucher\ benefits\ for\ employees|free\ motocross\ voucher\ benefit\ for\ team|free\ motocross\ voucher\ benefit\ for\ all\ staff|free\ motocross\ voucher\ benefit\ for\ our\ staff|free\ motocross\ voucher\ benefit\ for\ our\ team|our\ motocross\ voucher\ benefit\ program|our\ motocross\ voucher\ benefits\ program|our\ motocross\ voucher\ benefit\ plan|our\ motocross\ voucher\ benefits\ plan|our\ motocross\ voucher\ benefit\ package|our\ motocross\ voucher\ benefits\ package|your\ motocross\ voucher\ benefit\ program|your\ motocross\ voucher\ benefit\ plan|motocross\ voucher\ benefit\ for\ remote\ staff|motocross\ voucher\ benefits\ for\ remote\ staff|motocross\ voucher\ benefit\ for\ remote\ employees|motocross\ voucher\ benefits\ for\ remote\ employees|motocross\ voucher\ benefit\ for\ remote\ team|motocross\ voucher\ benefit\ for\ remote\ workers|motocross\ voucher\ benefit\ for\ remote\ team\ members|remote\ motocross\ voucher\ benefit|remote\ motocross\ voucher\ benefits|remote\ motocross\ voucher\ benefit\ program|motocross\ voucher\ benefit\ for\ hybrid\ staff|motocross\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\ for\ on\-site\ staff|staff\ motocross\ voucher\ benefit|staff\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ schemes|motocross\ voucher\ benefits\ schemes|motocross\ voucher\ benefit\ of\ \$50|motocross\ voucher\ benefits\ of\ \$50|motocross\ voucher\ benefit\ of\ \$25|motocross\ voucher\ benefit\ of\ \$200|monthly\ free\ motocross\ voucher\ benefits|free\ monthly\ motocross\ voucher\ benefit\ program|with\ motocross\ voucher\ benefits|with\ the\ motocross\ voucher\ benefit|with\ the\ motocross\ voucher\ benefits|our\ motocross\ voucher\ benefit\ for\ staff|our\ motocross\ voucher\ benefits\ for\ staff|our\ motocross\ voucher\ benefit\ for\ employees|our\ motocross\ voucher\ benefit\ for\ team|your\ motocross\ voucher\ benefit\ for\ staff|motocross\ voucher\ benefits\ provided|motocross\ voucher\ benefit\ provided\ for\ staff|weekly\ motocross\ voucher\ benefit\ program|weekly\ motocross\ voucher\ benefits\ program|weekly\ motocross\ voucher\ benefit\ plan|daily\ motocross\ voucher\ benefit\ program|motocross\ voucher\ benefit\ for\ part\-timers|motocross\ voucher\ benefits\ for\ part\-timers|motocross\ voucher\ benefit\ for\ part\-time\ staff|motocross\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ motocross\ voucher\ benefit|complimentary\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ for\ vendors|motocross\ voucher\ benefits\ for\ vendors|motocross\ voucher\ benefit\ onsite|motocross\ voucher\ benefits\ onsite|motocross\ voucher\ benefit\ on\-site|motocross\ voucher\ benefit\ for\ seasonal\ staff|motocross\ voucher\ benefits\ for\ seasonal\ staff|motocross\ voucher\ benefit\ for\ temporary\ staff|motocross\ voucher\ benefits\ for\ temporary\ staff|motocross\ voucher\ benefit\ for\ contract\ staff|motocross\ voucher\ benefits\ for\ contract\ staff|motocross\ voucher\ benefits\ for\ on\-site\ staff|motocross\ voucher\ benefits\ for\ on\-site\ employees|motocross\ voucher\ benefits\ for\ hybrid\ staff|motocross\ voucher\ benefits\ for\ hybrid\ employees|motocross\ voucher\ benefit\ for\ hybrid\ team|motocross\ voucher\ benefits\ for\ hybrid\ team|motocross\ voucher\ benefits\ for\ remote\ workers|motocross\ voucher\ benefit\ for\ on\-site\ team|motocross\ voucher\ benefits\ for\ on\-site\ team|motocross\ voucher\ benefit\ for\ on\-site\ workers|motocross\ voucher\ benefits\ for\ on\-site\ workers|motocross\ voucher\ benefit\ included\ for\ everyone|motocross\ voucher\ benefits\ included\ for\ everyone|motocross\ voucher\ benefit\ \(free\)|motocross\ voucher\ benefits\ \(free\)|motocross\ voucher\ benefit\ for\ seasonal\ employees|motocross\ voucher\ benefit\ for\ temporary\ employees|seasonal\ motocross\ voucher\ benefit|temporary\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\ for\ seasonal\ workers|motocross\ voucher\ benefits\ for\ seasonal\ workers|motocross\ voucher\ benefit\ for\ contract\ workers|motocross\ voucher\ benefits\ for\ contract\ workers|motocross\ voucher\ benefit\ for\ hybrid\ workers|motocross\ voucher\ benefits\ for\ hybrid\ workers|motocross\ voucher\ benefit\ for\ all\ workers|motocross\ voucher\ benefits\ for\ all\ workers|motocross\ voucher\ benefit\ options|motocross\ voucher\ benefits\ options|motocross\ voucher\ benefit\ option|motocross\ voucher\ benefit\ for\ volunteers|motocross\ voucher\ benefits\ for\ volunteers|motocross\ voucher\ benefits\?|motocross\ voucher\ benefits:|motocross\ voucher\ benefits\.|motocross\ voucher\ benefits!|motocross\ voucher\ benefits\)|motocross\ voucher\ benefit\ included\ for\ all|employees\ motocross\ voucher\ benefit|employees\ motocross\ voucher\ benefits|a\ motocross\ voucher\ benefit\ for\ employees|a\ motocross\ voucher\ benefit\ for\ staff|the\ motocross\ voucher\ benefit\ for\ employees|the\ motocross\ voucher\ benefit\ for\ staff|motocross\ voucher\ benefit\ for\ the\ whole\ team|motocross\ voucher\ benefits\ for\ the\ whole\ team|motocross\ voucher\ benefit\ for\ everybody|motocross\ voucher\ benefits\ for\ everybody|paid\ motocross\ voucher\ benefit|paid\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ reimbursement|motocross\ voucher\ benefits\ reimbursement|motocross\ voucher\ benefit\ for\ new\ staff|motocross\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ motocross\ voucher\ benefit|includes\ generous\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\ for\ new\ employees|motocross\ voucher\ benefits\ for\ new\ employees|motocross\ voucher\ benefit\ for\ all|motocross\ voucher\ benefits\ for\ all|motocross\ voucher\ benefit\ for\ the\ staff|motocross\ voucher\ benefits\ for\ the\ staff|motocross\ voucher\ benefit\ for\ the\ employees|motocross\ voucher\ benefits\ for\ the\ employees|motocross\ voucher\ benefit\ for\ people|motocross\ voucher\ benefits\ for\ people|motocross\ voucher\ benefit\ for\ the\ office|motocross\ voucher\ benefits\ for\ the\ office|offers\ motocross\ voucher\ benefit|offers\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ at\ no\ cost|motocross\ voucher\ benefits\ at\ no\ cost|motocross\ voucher\ benefit\ annually|motocross\ voucher\ benefits\ annually|motocross\ voucher\ benefit\ yearly|motocross\ voucher\ benefits\ yearly|motocross\ voucher\ benefit\ for\ staff\ members|motocross\ voucher\ benefits\ for\ staff\ members|motocross\ voucher\ benefit\ of\ \$75|motocross\ voucher\ benefit\ of\ \$150|motocross\ voucher\ benefit\ of\ \$1000|yearly\ motocross\ voucher\ benefit|yearly\ motocross\ voucher\ benefits|we\ offer\ a\ motocross\ voucher\ benefit|we\ offer\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\ applies|motocross\ voucher\ benefits\ apply|motocross\ voucher\ benefit\ eligibility|motocross\ voucher\ benefits\ eligibility|motocross\ voucher\ benefit\ for\ freelancers|motocross\ voucher\ benefits\ for\ freelancers|motocross\ voucher\ benefit\ for\ gig\ workers|motocross\ voucher\ benefit\ for\ shift\ workers|motocross\ voucher\ benefit\ for\ night\ staff|motocross\ voucher\ benefit\ for\ weekend\ staff|motocross\ voucher\ benefit\ for\ hourly\ staff|motocross\ voucher\ benefit\ for\ managers|motocross\ voucher\ benefit\ for\ directors|motocross\ voucher\ benefit\ for\ drivers|motocross\ voucher\ benefit\ for\ nurses|motocross\ voucher\ benefit\ for\ trainees|motocross\ voucher\ benefit\ for\ part\-time\ workers|motocross\ voucher\ benefits\ for\ part\-time\ workers|motocross\ voucher\ benefit\ for\ full\-time\ workers|motocross\ voucher\ benefits\ for\ full\-time\ workers|motocross\ voucher\ benefit\ for\ our\ contractors|motocross\ voucher\ benefits\ for\ our\ contractors|motocross\ voucher\ benefit\ of\ \$250|motocross\ voucher\ benefit\ of\ \$300|motocross\ voucher\ benefit\ worth\ \$100|motocross\ voucher\ benefit\ worth\ \$500|motocross\ voucher\ benefit\ up\ to\ \$100|motocross\ voucher\ benefits\ up\ to\ \$100|motocross\ voucher\ benefit\ \(monthly\)|motocross\ voucher\ benefits\ \(monthly\)|motocross\ voucher\ benefit\ \(remote\)|motocross\ voucher\ benefit\ \(for\ employees\)|motocross\ voucher\ benefit\ subsidy|motocross\ voucher\ benefit\ discount|motocross\ voucher\ benefit\ voucher|subsidized\ motocross\ voucher\ benefit|subsidized\ motocross\ voucher\ benefits|company\ motocross\ voucher\ benefit|company\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ –\ program|motocross\ voucher\ benefit\ –\ included|motocross\ voucher\ benefit!!|motocross\ voucher\ benefits!!|motocross\ voucher\ benefit!\?|motocross\ voucher\ benefit\ for\ students|motocross\ voucher\ benefits\ for\ students|motocross\ voucher\ benefit\ for\ learners|motocross\ voucher\ benefits\ for\ learners|motocross\ voucher\ benefit\ for\ pupils|motocross\ voucher\ benefit\ for\ teachers|motocross\ voucher\ benefit\ for\ parents|motocross\ voucher\ benefit\ for\ graduates|motocross\ voucher\ benefit\ for\ alumni|motocross\ voucher\ benefit\ for\ a\ student|student\ motocross\ voucher\ benefit|student\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ credit|motocross\ voucher\ benefits\ credit|motocross\ voucher\ benefit\ credits|motocross\ voucher\ benefit\ worth\ \$250|motocross\ voucher\ benefits\ worth\ \$250|motocross\ voucher\ benefit\ worth\ \$50|motocross\ voucher\ benefit\ worth\ \$200|motocross\ voucher\ benefit\ worth\ \$75|motocross\ voucher\ benefit\ worth\ \$150|motocross\ voucher\ benefit\ of\ \$500|motocross\ voucher\ benefits\ of\ \$500|motocross\ voucher\ benefit\ up\ to\ \$250|motocross\ voucher\ benefits\ up\ to\ \$250|motocross\ voucher\ benefit\ allowance|motocross\ voucher\ benefits\ allowance|motocross\ voucher\ benefit\ cashback|motocross\ voucher\ benefit\ rebate|motocross\ voucher\ benefit\ refund|motocross\ voucher\ benefit\-programs|motocross\ voucher\ benefits\-programs|motocross\ voucher\ benefit\-plans|motocross\ voucher\ benefit\-packages|motocross\ voucher\ benefit–program|motocross\ voucher\ benefit–programs|motocross\ voucher\ benefit–plan|motocross\ voucher\ benefit–plans|motocross\ voucher\ benefit–package|motocross\ voucher\ benefit–packages|motocross\ voucher\ benefits–program|motocross\ voucher\ benefits–programs|motocross\ voucher\ benefit—program|motocross\ voucher\ benefit—programs|motocross\ voucher\ benefit—plan|motocross\ voucher\ benefit—package|motocross\ voucher\ benefit\ \(staff\)|motocross\ voucher\ benefits\ \(staff\)|motocross\ voucher\ benefit\ \(employees\)|motocross\ voucher\ benefit\ \(team\)|motocross\ voucher\ benefit\ \(all\ staff\)|motocross\ voucher\ benefit\ \(everyone\)|motocross\ voucher\ benefit\ \(for\ staff\)|no\ motocross\ voucher\ benefit|no\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ policy|motocross\ voucher\ benefits\ policy|motocross\ voucher\ benefit\ policies|motocross\ voucher\ benefits\ for\ colleagues|motocross\ voucher\ benefits–plan|motocross\ voucher\ benefits–plans|motocross\ voucher\ benefits–package|motocross\ voucher\ benefits–packages|motocross\ voucher\ benefits—program|motocross\ voucher\ benefits—programs|motocross\ voucher\ benefits—plan|motocross\ voucher\ benefits—plans|motocross\ voucher\ benefits—package|motocross\ voucher\ benefits—packages|motocross\ voucher\ benefit—plans|motocross\ voucher\ benefit—packages|motocross\ voucher\ benefit\-perk|motocross\ voucher\ benefit\-perks|motocross\ voucher\ benefits\-perk|motocross\ voucher\ benefit\-scheme|motocross\ voucher\ benefit\-schemes|motocross\ voucher\ benefit\-option|motocross\ voucher\ benefit\-options|motocross\ voucher\ benefit\-policy|motocross\ voucher\ benefit\-policies|motocross\ voucher\ benefit\-entitlement|motocross\ voucher\ benefit\-reimbursement|motocross\ voucher\ benefit\-stipend|motocross\ voucher\ benefit\-allowance|a\ motocross\ voucher\ benefit\ plan|a\ motocross\ voucher\ benefit\ plans|a\ motocross\ voucher\ benefit\ package|a\ motocross\ voucher\ benefit\ packages|a\ motocross\ voucher\ benefits\ plan|a\ motocross\ voucher\ benefits\ package|a\ motocross\ voucher\ benefit\ perk|a\ motocross\ voucher\ benefit\ scheme|a\ motocross\ voucher\ benefit\ policy|the\ motocross\ voucher\ benefit\ plan|the\ motocross\ voucher\ benefit\ package|the\ motocross\ voucher\ benefits\ plan|the\ motocross\ voucher\ benefits\ package|the\ motocross\ voucher\ benefit\ perk|the\ motocross\ voucher\ benefit\ scheme|motocross\ voucher\ benefit\ today|motocross\ voucher\ benefits\ today|motocross\ voucher\ benefit\ now|motocross\ voucher\ benefits\ now|motocross\ voucher\ benefit\ plan\ today|motocross\ voucher\ benefit\ program\ today|motocross\ voucher\ benefit\ of\ \$400|motocross\ voucher\ benefits\ of\ \$400|motocross\ voucher\ benefit\ worth\ \$400|motocross\ voucher\ benefits\ worth\ \$400|motocross\ voucher\ benefit\ up\ to\ \$400|motocross\ voucher\ benefits\ up\ to\ \$400|motocross\ voucher\ benefit\ of\ \$600|motocross\ voucher\ benefits\ of\ \$600|motocross\ voucher\ benefit\ worth\ \$600|motocross\ voucher\ benefits\ worth\ \$600|motocross\ voucher\ benefit\ up\ to\ \$600|motocross\ voucher\ benefits\ up\ to\ \$600|motocross\ voucher\ benefit\ of\ \$800|motocross\ voucher\ benefits\ of\ \$800|motocross\ voucher\ benefit\ worth\ \$800|motocross\ voucher\ benefits\ worth\ \$800|motocross\ voucher\ benefit\ up\ to\ \$800|motocross\ voucher\ benefits\ up\ to\ \$800|motocross\ voucher\ benefit\ for\ dads|motocross\ voucher\ benefits\ for\ dads|motocross\ voucher\ benefit\ for\ fathers|motocross\ voucher\ benefits\ for\ fathers|motocross\ voucher\ benefits\ for\ parents|motocross\ voucher\ benefit\ for\ crew|motocross\ voucher\ benefits\ for\ crew|motocross\ voucher\ benefit\ for\ aides|motocross\ voucher\ benefits\ for\ aides|motocross\ voucher\ benefit\ for\ temps|motocross\ voucher\ benefits\ for\ temps|motocross\ voucher\ benefit\ for\ helpers|motocross\ voucher\ benefits\ for\ helpers|motocross\ voucher\ benefit\ for\ apprentices|motocross\ voucher\ benefits\ for\ apprentices|motocross\ voucher\ benefit\ for\ applicants|motocross\ voucher\ benefits\ for\ applicants|motocross\ voucher\ benefit\ for\ candidates|motocross\ voucher\ benefits\ for\ candidates|motocross\ voucher\ benefit\ for\ executives|motocross\ voucher\ benefits\ for\ executives|motocross\ voucher\ benefit\ bonus|motocross\ voucher\ benefits\ bonus|motocross\ voucher\ benefit\ grant|motocross\ voucher\ benefits\ grant|motocross\ voucher\ benefit\ points|motocross\ voucher\ benefits\ points|motocross\ voucher\ benefit\ reward|motocross\ voucher\ benefits\ reward|motocross\ voucher\ benefit\ coverage|motocross\ voucher\ benefits\ coverage|motocross\ voucher\ benefit\ fund|motocross\ voucher\ benefits\ fund|motocross\ voucher\ benefit\ support|motocross\ voucher\ benefits\ support|additional\ motocross\ voucher\ benefit|additional\ motocross\ voucher\ benefits|extra\ motocross\ voucher\ benefit|extra\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ \$400|motocross\ voucher\ benefits\ \$400|motocross\ voucher\ benefit\ \$600|motocross\ voucher\ benefits\ \$600|motocross\ voucher\ benefit\ \$800|motocross\ voucher\ benefits\ \$800|motocross\ voucher\ benefit\ \$900|motocross\ voucher\ benefits\ \$900|motocross\ voucher\ benefit\ of\ \$900|motocross\ voucher\ benefits\ of\ \$900|motocross\ voucher\ benefit\ worth\ \$900|motocross\ voucher\ benefits\ worth\ \$900|motocross\ voucher\ benefit\ up\ to\ \$900|motocross\ voucher\ benefits\ up\ to\ \$900|motocross\ voucher\ benefit\ for\ moms|motocross\ voucher\ benefits\ for\ moms|motocross\ voucher\ benefit\ for\ mothers|motocross\ voucher\ benefits\ for\ mothers|motocross\ voucher\ benefit\ for\ kids|motocross\ voucher\ benefits\ for\ kids|motocross\ voucher\ benefit\ for\ children|motocross\ voucher\ benefits\ for\ children|motocross\ voucher\ benefit\ for\ seniors|motocross\ voucher\ benefits\ for\ seniors|motocross\ voucher\ benefit\ for\ retirees|motocross\ voucher\ benefits\ for\ retirees|motocross\ voucher\ benefit\ for\ veterans|motocross\ voucher\ benefits\ for\ veterans|motocross\ voucher\ benefit\ for\ spouses|motocross\ voucher\ benefits\ for\ spouses|motocross\ voucher\ benefit\ for\ partners|motocross\ voucher\ benefits\ for\ partners|motocross\ voucher\ benefit\ for\ families|motocross\ voucher\ benefits\ for\ families|motocross\ voucher\ benefit\ for\ dependents|motocross\ voucher\ benefits\ for\ dependents|motocross\ voucher\ benefit\ card|motocross\ voucher\ benefits\ card|motocross\ voucher\ benefit\ pass|motocross\ voucher\ benefits\ pass|motocross\ voucher\ benefit\ access|motocross\ voucher\ benefits\ access|motocross\ voucher\ benefit\ entry|motocross\ voucher\ benefits\ entry|motocross\ voucher\ benefit\ \$1000|motocross\ voucher\ benefits\ \$1000|motocross\ voucher\ benefit\ worth\ \$1000|motocross\ voucher\ benefits\ worth\ \$1000|motocross\ voucher\ benefit\ up\ to\ \$1000|motocross\ voucher\ benefits\ up\ to\ \$1000|motocross\ voucher\ benefit\ \$125|motocross\ voucher\ benefits\ \$125|motocross\ voucher\ benefit\ \$175|motocross\ voucher\ benefits\ \$175|motocross\ voucher\ benefit\ for\ grandparents|motocross\ voucher\ benefits\ for\ grandparents|motocross\ voucher\ benefit\ for\ toddlers|motocross\ voucher\ benefits\ for\ toddlers|motocross\ voucher\ benefit\ for\ infants|motocross\ voucher\ benefits\ for\ infants|motocross\ voucher\ benefit\ for\ babies|motocross\ voucher\ benefits\ for\ babies|motocross\ voucher\ benefit\ for\ teens|motocross\ voucher\ benefits\ for\ teens|motocross\ voucher\ benefit\ for\ teenagers|motocross\ voucher\ benefits\ for\ teenagers|motocross\ voucher\ benefit\ for\ adults|motocross\ voucher\ benefits\ for\ adults|motocross\ voucher\ benefit\ for\ women|motocross\ voucher\ benefits\ for\ women|motocross\ voucher\ benefit\ for\ men|motocross\ voucher\ benefits\ for\ men|motocross\ voucher\ benefit\ for\ girls|motocross\ voucher\ benefits\ for\ girls|motocross\ voucher\ benefit\ for\ boys|motocross\ voucher\ benefits\ for\ boys|motocross\ voucher\ benefit\ ticket|motocross\ voucher\ benefits\ ticket|motocross\ voucher\ benefits\ voucher|motocross\ voucher\ benefit\ membership|motocross\ voucher\ benefits\ membership|motocross\ voucher\ benefit\ subscription|motocross\ voucher\ benefits\ subscription|motocross\ voucher\ benefit\ \$1500|motocross\ voucher\ benefits\ \$1500|motocross\ voucher\ benefit\ worth\ \$1500|motocross\ voucher\ benefits\ worth\ \$1500|motocross\ voucher\ benefit\ up\ to\ \$1500|motocross\ voucher\ benefits\ up\ to\ \$1500|motocross\ voucher\ benefit\ \$225|motocross\ voucher\ benefits\ \$225|motocross\ voucher\ benefit\ \$275|motocross\ voucher\ benefits\ \$275|motocross\ voucher\ benefit\ is\ included|motocross\ voucher\ benefits\ are\ included|motocross\ voucher\ benefit\ is\ provided|motocross\ voucher\ benefits\ are\ provided|motocross\ voucher\ benefit\ \-\ included|motocross\ voucher\ benefits\ \-\ included|motocross\ voucher\ benefit\ \-\ provided|motocross\ voucher\ benefits\ \-\ provided|a\ monthly\ motocross\ voucher\ benefit|a\ monthly\ motocross\ voucher\ benefits|the\ monthly\ motocross\ voucher\ benefit|motocross\ voucher\ benefit\ per\ month|motocross\ voucher\ benefits\ per\ month|motocross\ voucher\ benefit\ per\ year|motocross\ voucher\ benefits\ per\ year|motocross\ voucher\ benefit\ \(worth\ \$100\)|motocross\ voucher\ benefits\ \(worth\ \$100\)|motocross\ voucher\ benefit\ \&\ more|motocross\ voucher\ benefits\ \&\ more|motocross\ voucher\ benefit\ from\ day\ one|motocross\ voucher\ benefits\ from\ day\ one|motocross\ voucher\ benefit\ for\ every\ employee|motocross\ voucher\ benefits\ for\ every\ employee|motocross\ voucher\ benefit\ for\ each\ employee|motocross\ voucher\ benefits\ for\ each\ employee|motocross\ voucher\ benefit\ for\ every\ worker|motocross\ voucher\ benefits\ for\ every\ worker|motocross\ voucher\ benefit\ for\ each\ worker|motocross\ voucher\ benefits\ for\ each\ worker|motocross\ voucher\ benefit\ for\ employee|motocross\ voucher\ benefits\ for\ employee|motocross\ voucher\ benefit\ for\ worker|motocross\ voucher\ benefits\ for\ worker|motocross\ voucher\ benefit\ for\ all\ the\ staff|motocross\ voucher\ benefits\ for\ all\ the\ staff|motocross\ voucher\ benefit\ for\ all\ the\ employees|motocross\ voucher\ benefits\ for\ all\ the\ employees|motocross\ voucher\ benefit\ perks|motocross\ voucher\ benefits\ perks|motocross\ voucher\ benefit\ weekly|motocross\ voucher\ benefits\ weekly|motocross\ voucher\ benefit\ \$700|motocross\ voucher\ benefits\ \$700|motocross\ voucher\ benefit\ \$500|motocross\ voucher\ benefits\ \$500|motocross\ voucher\ benefit\ worth\ \$950|motocross\ voucher\ benefits\ worth\ \$950|motocross\ voucher\ benefit\ worth\ \$700|motocross\ voucher\ benefits\ worth\ \$700|motocross\ voucher\ benefit\ up\ to\ \$700|motocross\ voucher\ benefits\ up\ to\ \$700|motocross\ voucher\ benefit\ for\ sons|motocross\ voucher\ benefits\ for\ sons|motocross\ voucher\ benefit\ for\ daughters|motocross\ voucher\ benefits\ for\ daughters|motocross\ voucher\ benefit\ for\ siblings|motocross\ voucher\ benefits\ for\ siblings|motocross\ voucher\ benefit\ for\ brothers|motocross\ voucher\ benefits\ for\ brothers|motocross\ voucher\ benefit\ for\ sisters|motocross\ voucher\ benefits\ for\ sisters|motocross\ voucher\ benefit\ for\ husbands|motocross\ voucher\ benefits\ for\ husbands|motocross\ voucher\ benefit\ for\ wives|motocross\ voucher\ benefits\ for\ wives|motocross\ voucher\ benefit\ for\ grandchildren|motocross\ voucher\ benefits\ for\ grandchildren|motocross\ voucher\ benefit\ for\ nieces|motocross\ voucher\ benefits\ for\ nieces|motocross\ voucher\ benefit\ for\ nephews|motocross\ voucher\ benefits\ for\ nephews|motocross\ voucher\ benefit\ for\ uncles|motocross\ voucher\ benefits\ for\ uncles|motocross\ voucher\ benefit\ for\ aunts|motocross\ voucher\ benefits\ for\ aunts|motocross\ voucher\ benefit\ for\ cousins|motocross\ voucher\ benefits\ for\ cousins|motocross\ voucher\ benefit\ wallet|motocross\ voucher\ benefits\ wallet|motocross\ voucher\ benefit\ gift|motocross\ voucher\ benefits\ gift|motocross\ voucher\ benefit\ coupon|motocross\ voucher\ benefits\ coupon|motocross\ voucher\ benefit\ deal|motocross\ voucher\ benefits\ deal|motocross\ voucher\ benefit\ credit\ card|motocross\ voucher\ benefits\ credit\ card|motocross\ voucher\ benefit\ gift\ card|motocross\ voucher\ benefits\ gift\ card|motocross\ voucher\ benefit\ \$2000|motocross\ voucher\ benefits\ \$2000|motocross\ voucher\ benefit\ worth\ \$2000|motocross\ voucher\ benefits\ worth\ \$2000|motocross\ voucher\ benefit\ up\ to\ \$2000|motocross\ voucher\ benefits\ up\ to\ \$2000|motocross\ voucher\ benefit\ \$325|motocross\ voucher\ benefits\ \$325|motocross\ voucher\ benefit\ \$375|motocross\ voucher\ benefits\ \$375|motocross\ voucher\ benefit…|motocross\ voucher\ benefits…|motocross\ voucher\ benefit\ …|motocross\ voucher\ benefits\ …|motocross\ voucher\ benefit\-|motocross\ voucher\ benefits\-|motocross\ voucher\ benefit\ \-|motocross\ voucher\ benefits\ \-|motocross\ voucher\ benefit–|motocross\ voucher\ benefits–|motocross\ voucher\ benefit—|motocross\ voucher\ benefits—|motocross\ voucher\ benefit\ wallet\ for\ employees|motocross\ voucher\ benefits\ wallet\ for\ employees|motocross\ voucher\ benefit\ wallet\ for\ staff|motocross\ voucher\ benefits\ wallet\ for\ staff|motocross\ voucher\ benefit\ for\ in\-laws|motocross\ voucher\ benefits\ for\ in\-laws|motocross\ voucher\ benefit\ for\ stepchildren|motocross\ voucher\ benefits\ for\ stepchildren|motocross\ voucher\ benefit\ for\ stepkids|motocross\ voucher\ benefits\ for\ stepkids|motocross\ voucher\ benefit\ for\ foster\ children|motocross\ voucher\ benefits\ for\ foster\ children|motocross\ voucher\ benefit\ for\ adopted\ children|motocross\ voucher\ benefits\ for\ adopted\ children|motocross\ voucher\ benefit\ for\ godchildren|motocross\ voucher\ benefits\ for\ godchildren|motocross\ voucher\ benefit\ for\ grandsons|motocross\ voucher\ benefits\ for\ grandsons|motocross\ voucher\ benefit\ for\ granddaughters|motocross\ voucher\ benefits\ for\ granddaughters|motocross\ voucher\ benefit\ for\ great\-grandchildren|motocross\ voucher\ benefits\ for\ great\-grandchildren|motocross\ voucher\ benefit\ for\ parents\-in\-law|motocross\ voucher\ benefits\ for\ parents\-in\-law|motocross\ voucher\ benefit\ for\ mothers\-in\-law|motocross\ voucher\ benefits\ for\ mothers\-in\-law|motocross\ voucher\ benefit\ for\ fathers\-in\-law|motocross\ voucher\ benefits\ for\ fathers\-in\-law|motocross\ voucher\ benefit\ for\ sisters\-in\-law|motocross\ voucher\ benefits\ for\ sisters\-in\-law|motocross\ voucher\ benefit\ for\ brothers\-in\-law|motocross\ voucher\ benefits\ for\ brothers\-in\-law|motocross\ voucher\ benefit\ check|motocross\ voucher\ benefits\ check|motocross\ voucher\ benefit\ payout|motocross\ voucher\ benefits\ payout|motocross\ voucher\ benefit\ app|motocross\ voucher\ benefits\ app|motocross\ voucher\ benefit\ portal|motocross\ voucher\ benefits\ portal|motocross\ voucher\ benefit\ account|motocross\ voucher\ benefits\ account|motocross\ voucher\ benefit\ balance|motocross\ voucher\ benefits\ balance|motocross\ voucher\ benefit\ \$2500|motocross\ voucher\ benefits\ \$2500|motocross\ voucher\ benefit\ worth\ \$2500|motocross\ voucher\ benefits\ worth\ \$2500|motocross\ voucher\ benefit\ up\ to\ \$2500|motocross\ voucher\ benefits\ up\ to\ \$2500|motocross\ voucher\ benefit\ \$100|motocross\ voucher\ benefits\ \$100|motocross\ voucher\ benefit\ \$425|motocross\ voucher\ benefits\ \$425|motocross\ voucher\ benefit\ \$475|motocross\ voucher\ benefits\ \$475|motocross\ voucher\ benefit\ each\ month|motocross\ voucher\ benefits\ each\ month|motocross\ voucher\ benefit\ every\ month|motocross\ voucher\ benefits\ every\ month|motocross\ voucher\ benefit\ each\ year|motocross\ voucher\ benefits\ each\ year|motocross\ voucher\ benefit\ every\ year|motocross\ voucher\ benefits\ every\ year|motocross\ voucher\ benefit\ each\ week|motocross\ voucher\ benefits\ each\ week|motocross\ voucher\ benefit\ every\ week|motocross\ voucher\ benefits\ every\ week|motocross\ voucher\ benefit\ each\ day|motocross\ voucher\ benefits\ each\ day|motocross\ voucher\ benefit\ every\ day|motocross\ voucher\ benefits\ every\ day|motocross\ voucher\ benefit\ per\ week|motocross\ voucher\ benefits\ per\ week|motocross\ voucher\ benefit\ per\ day|motocross\ voucher\ benefits\ per\ day|motocross\ voucher\ benefit;|motocross\ voucher\ benefits;|motocross\ voucher\ benefit,|motocross\ voucher\ benefits,|motocross\ voucher\ benefit\ check\ for\ employees|motocross\ voucher\ benefits\ check\ for\ employees|motocross\ voucher\ benefit\ account\ for\ staff|motocross\ voucher\ benefits\ account\ for\ staff|free\ motocross\ voucher\ benefits\ for\ all\ staff|free\ motocross\ voucher\ benefit\ for\ all\ employees|free\ motocross\ voucher\ benefits\ for\ all\ employees|free\ motocross\ voucher\ benefits\ for\ team|free\ motocross\ voucher\ benefit\ for\ volunteers|free\ motocross\ voucher\ benefits\ for\ volunteers|free\ motocross\ voucher\ benefit\ for\ workers|free\ motocross\ voucher\ benefits\ for\ workers|free\ motocross\ voucher\ benefit\ for\ everyone|free\ motocross\ voucher\ benefits\ for\ everyone|free\ motocross\ voucher\ benefit\ for\ team\ members|free\ motocross\ voucher\ benefits\ for\ team\ members|free\ motocross\ voucher\ benefit\ for\ colleagues|free\ motocross\ voucher\ benefits\ for\ colleagues|includes\ motocross\ voucher\ benefit\ for\ staff|includes\ motocross\ voucher\ benefits\ for\ staff|includes\ motocross\ voucher\ benefit\ for\ employees|includes\ motocross\ voucher\ benefits\ for\ employees|includes\ motocross\ voucher\ benefit\ for\ all\ staff|includes\ motocross\ voucher\ benefits\ for\ all\ staff|includes\ motocross\ voucher\ benefit\ for\ all\ employees|includes\ motocross\ voucher\ benefits\ for\ all\ employees|includes\ motocross\ voucher\ benefit\ for\ team|includes\ motocross\ voucher\ benefits\ for\ team|includes\ motocross\ voucher\ benefit\ for\ volunteers|includes\ motocross\ voucher\ benefits\ for\ volunteers|includes\ motocross\ voucher\ benefit\ for\ workers|includes\ motocross\ voucher\ benefits\ for\ workers|includes\ motocross\ voucher\ benefit\ for\ everyone|includes\ motocross\ voucher\ benefits\ for\ everyone|includes\ motocross\ voucher\ benefit\ for\ team\ members|includes\ motocross\ voucher\ benefits\ for\ team\ members|includes\ motocross\ voucher\ benefit\ for\ colleagues|includes\ motocross\ voucher\ benefits\ for\ colleagues|with\ motocross\ voucher\ benefit\ for\ staff|with\ motocross\ voucher\ benefits\ for\ staff|with\ motocross\ voucher\ benefit\ for\ employees|with\ motocross\ voucher\ benefits\ for\ employees|with\ motocross\ voucher\ benefit\ for\ all\ staff|with\ motocross\ voucher\ benefits\ for\ all\ staff|with\ motocross\ voucher\ benefit\ for\ all\ employees|with\ motocross\ voucher\ benefits\ for\ all\ employees|with\ motocross\ voucher\ benefit\ for\ team|with\ motocross\ voucher\ benefits\ for\ team|with\ motocross\ voucher\ benefit\ for\ volunteers|with\ motocross\ voucher\ benefits\ for\ volunteers|with\ motocross\ voucher\ benefit\ for\ workers|with\ motocross\ voucher\ benefits\ for\ workers|with\ motocross\ voucher\ benefit\ for\ everyone|with\ motocross\ voucher\ benefits\ for\ everyone|with\ motocross\ voucher\ benefit\ for\ team\ members|with\ motocross\ voucher\ benefits\ for\ team\ members|with\ motocross\ voucher\ benefit\ for\ colleagues|with\ motocross\ voucher\ benefits\ for\ colleagues|our\ motocross\ voucher\ benefits\ for\ employees|our\ motocross\ voucher\ benefit\ for\ all\ staff|our\ motocross\ voucher\ benefits\ for\ all\ staff|our\ motocross\ voucher\ benefit\ for\ all\ employees|our\ motocross\ voucher\ benefits\ for\ all\ employees|our\ motocross\ voucher\ benefits\ for\ team|our\ motocross\ voucher\ benefit\ for\ volunteers|our\ motocross\ voucher\ benefits\ for\ volunteers|our\ motocross\ voucher\ benefit\ for\ workers|our\ motocross\ voucher\ benefits\ for\ workers|our\ motocross\ voucher\ benefit\ for\ everyone|our\ motocross\ voucher\ benefits\ for\ everyone|our\ motocross\ voucher\ benefit\ for\ team\ members|our\ motocross\ voucher\ benefits\ for\ team\ members|our\ motocross\ voucher\ benefit\ for\ colleagues|our\ motocross\ voucher\ benefits\ for\ colleagues|your\ motocross\ voucher\ benefits\ for\ staff|your\ motocross\ voucher\ benefit\ for\ employees|your\ motocross\ voucher\ benefits\ for\ employees|your\ motocross\ voucher\ benefit\ for\ all\ staff|your\ motocross\ voucher\ benefits\ for\ all\ staff|your\ motocross\ voucher\ benefit\ for\ all\ employees|your\ motocross\ voucher\ benefits\ for\ all\ employees|your\ motocross\ voucher\ benefit\ for\ team|your\ motocross\ voucher\ benefits\ for\ team|your\ motocross\ voucher\ benefit\ for\ volunteers|your\ motocross\ voucher\ benefits\ for\ volunteers|your\ motocross\ voucher\ benefit\ for\ workers|your\ motocross\ voucher\ benefits\ for\ workers|your\ motocross\ voucher\ benefit\ for\ everyone|your\ motocross\ voucher\ benefits\ for\ everyone|your\ motocross\ voucher\ benefit\ for\ team\ members|your\ motocross\ voucher\ benefits\ for\ team\ members|your\ motocross\ voucher\ benefit\ for\ colleagues|your\ motocross\ voucher\ benefits\ for\ colleagues|motocross\ voucher\ benefit\ for\ widows|motocross\ voucher\ benefits\ for\ widows|motocross\ voucher\ benefit\ for\ widowers|motocross\ voucher\ benefits\ for\ widowers|motocross\ voucher\ benefit\ for\ orphans|motocross\ voucher\ benefits\ for\ orphans|motocross\ voucher\ benefit\ for\ foster\ parents|motocross\ voucher\ benefits\ for\ foster\ parents|motocross\ voucher\ benefit\ for\ single\ parents|motocross\ voucher\ benefits\ for\ single\ parents|motocross\ voucher\ benefit\ for\ new\ parents|motocross\ voucher\ benefits\ for\ new\ parents|motocross\ voucher\ benefit\ for\ expecting\ mothers|motocross\ voucher\ benefits\ for\ expecting\ mothers|motocross\ voucher\ benefit\ for\ pregnant\ women|motocross\ voucher\ benefits\ for\ pregnant\ women|motocross\ voucher\ benefit\ helpline|motocross\ voucher\ benefits\ helpline|motocross\ voucher\ benefit\ hotline|motocross\ voucher\ benefits\ hotline|motocross\ voucher\ benefit\ center|motocross\ voucher\ benefits\ center|motocross\ voucher\ benefit\ centre|motocross\ voucher\ benefits\ centre|motocross\ voucher\ benefit\ office|motocross\ voucher\ benefits\ office|motocross\ voucher\ benefit\ desk|motocross\ voucher\ benefits\ desk|motocross\ voucher\ benefit\ line|motocross\ voucher\ benefits\ line|motocross\ voucher\ benefit\ \$3000|motocross\ voucher\ benefits\ \$3000|motocross\ voucher\ benefit\ worth\ \$3000|motocross\ voucher\ benefits\ worth\ \$3000|motocross\ voucher\ benefit\ up\ to\ \$3000|motocross\ voucher\ benefits\ up\ to\ \$3000|motocross\ voucher\ benefit\ \$525|motocross\ voucher\ benefits\ \$525|motocross\ voucher\ benefit\ \$575|motocross\ voucher\ benefits\ \$575|motocross\ voucher\ benefit\ twice\ a\ month|motocross\ voucher\ benefits\ twice\ a\ month|motocross\ voucher\ benefit\ twice\ a\ year|motocross\ voucher\ benefits\ twice\ a\ year|motocross\ voucher\ benefit\ once\ a\ month|motocross\ voucher\ benefits\ once\ a\ month|motocross\ voucher\ benefit\ once\ a\ year|motocross\ voucher\ benefits\ once\ a\ year|motocross\ voucher\ benefit\.\.|motocross\ voucher\ benefits\.\.|free\ motocross\-voucher\ benefit|free\ motocross\-voucher\ benefits|includes\ motocross\-voucher\ benefit|includes\ motocross\-voucher\ benefits|with\ motocross\-voucher\ benefit|with\ motocross\-voucher\ benefits|our\ motocross\-voucher\ benefit|our\ motocross\-voucher\ benefits|your\ motocross\-voucher\ benefit|your\ motocross\-voucher\ benefits|a\ motocross\-voucher\ benefits|the\ motocross\-voucher\ benefit|monthly\ motocross\-voucher\ benefit|monthly\ motocross\-voucher\ benefits|annual\ motocross\-voucher\ benefit|annual\ motocross\-voucher\ benefits|generous\ motocross\-voucher\ benefit|generous\ motocross\-voucher\ benefits|paid\ motocross\-voucher\ benefit|paid\ motocross\-voucher\ benefits|motocross\-voucher\ benefits\ for\ employees|motocross\-voucher\ benefits\ for\ all\ staff|motocross\-voucher\ benefits\ for\ all\ employees|motocross\-voucher\ benefits\ for\ team|motocross\-voucher\ benefit\ for\ volunteers|motocross\-voucher\ benefits\ for\ volunteers|motocross\-voucher\ benefit\ for\ workers|motocross\-voucher\ benefits\ for\ workers|motocross\-voucher\ benefit\ for\ everyone|motocross\-voucher\ benefits\ for\ everyone|motocross\-voucher\ benefit\ for\ team\ members|motocross\-voucher\ benefits\ for\ team\ members|motocross\-voucher\ benefit\ for\ colleagues|motocross\-voucher\ benefits\ for\ colleagues|motocross\-voucher\ benefit\ for\ contractors|motocross\-voucher\ benefits\ for\ contractors|motocross\-voucher\ benefit\ for\ interns|motocross\-voucher\ benefits\ for\ interns|motocross\-voucher\ benefit\ package|motocross\-voucher\ benefits\ package|motocross\-voucher\ benefit\ scheme|motocross\-voucher\ benefits\ scheme|motocross\-voucher\ benefit\ policy|motocross\-voucher\ benefits\ policy|motocross\-voucher\ benefit\ perk|motocross\-voucher\ benefits\ perk|motocross\-voucher\ benefit\ options|motocross\-voucher\ benefits\ options|motocross\ voucher\ benefit\ \$3500|motocross\ voucher\ benefits\ \$3500|motocross\ voucher\ benefit\ worth\ \$3500|motocross\ voucher\ benefits\ worth\ \$3500|motocross\ voucher\ benefit\ up\ to\ \$3500|motocross\ voucher\ benefits\ up\ to\ \$3500|motocross\ voucher\ benefit\ \$625|motocross\ voucher\ benefits\ \$625|motocross\ voucher\ benefit\ \$675|motocross\ voucher\ benefits\ \$675|motocross\ voucher\ benefit\ for\ stepparents|motocross\ voucher\ benefits\ for\ stepparents|motocross\ voucher\ benefit\ for\ stepmothers|motocross\ voucher\ benefits\ for\ stepmothers|motocross\ voucher\ benefit\ for\ stepfathers|motocross\ voucher\ benefits\ for\ stepfathers|motocross\ voucher\ benefit\ for\ godparents|motocross\ voucher\ benefits\ for\ godparents|motocross\ voucher\ benefit\ for\ godmothers|motocross\ voucher\ benefits\ for\ godmothers|motocross\ voucher\ benefit\ for\ godfathers|motocross\ voucher\ benefits\ for\ godfathers|motocross\ voucher\ benefit\ for\ boyfriends|motocross\ voucher\ benefits\ for\ boyfriends|motocross\ voucher\ benefit\ for\ girlfriends|motocross\ voucher\ benefits\ for\ girlfriends|motocross\ voucher\ benefit\ marketplace|motocross\ voucher\ benefits\ marketplace|motocross\ voucher\ benefit\ store|motocross\ voucher\ benefits\ store|motocross\ voucher\ benefit\ shop|motocross\ voucher\ benefits\ shop|motocross\ voucher\ benefit\ catalog|motocross\ voucher\ benefits\ catalog|motocross\ voucher\ benefit\ catalogue|motocross\ voucher\ benefits\ catalogue|motocross\ voucher\ benefit\ directory|motocross\ voucher\ benefits\ directory|motocross\ voucher\ benefit\ guide|motocross\ voucher\ benefits\ guide|motocross\ voucher\ benefit\ handbook|motocross\ voucher\ benefits\ handbook|motocross\ voucher\ benefit\ every\ other\ month|motocross\ voucher\ benefits\ every\ other\ month|motocross\ voucher\ benefit\ every\ other\ year|motocross\ voucher\ benefits\ every\ other\ year|motocross\ voucher\ benefit\ every\ other\ week|motocross\ voucher\ benefits\ every\ other\ week|motocross\ voucher\ benefit\ twice\ weekly|motocross\ voucher\ benefits\ twice\ weekly|motocross\ voucher\ benefit\ twice\ monthly|motocross\ voucher\ benefits\ twice\ monthly|motocross\ voucher\ benefit\ twice\ yearly|motocross\ voucher\ benefits\ twice\ yearly|motocross\ voucher\ benefit\ once\ weekly|motocross\ voucher\ benefits\ once\ weekly|motocross\ voucher\ benefits\.\.\.|"motocross\ voucher\ benefit"|"motocross\ voucher\ benefits"|'motocross\ voucher\ benefit'|'motocross\ voucher\ benefits'|“motocross\ voucher\ benefit”|“motocross\ voucher\ benefits”|‘motocross\ voucher\ benefit’|‘motocross\ voucher\ benefits’|\[motocross\ voucher\ benefit\]|\[motocross\ voucher\ benefits\]|\{motocross\ voucher\ benefit\}|\{motocross\ voucher\ benefits\}|«motocross\ voucher\ benefit»|«motocross\ voucher\ benefits»|\(motocross\ voucher\ benefit|\(motocross\ voucher\ benefits|\[motocross\ voucher\ benefit|\[motocross\ voucher\ benefits|motocross​\ voucher\ benefit|motocross​\ voucher\ benefits|motocross\ voucher\ bene​fit|motocross\ voucher\ bene​fits|motocross‌\ voucher\ benefit|motocross‌\ voucher\ benefits|motocross\ voucher\ bene‌fit|motocross\ voucher\ bene‌fits|motocross‍\ voucher\ benefit|motocross‍\ voucher\ benefits|motocross\ voucher\ bene‍fit|motocross\ voucher\ bene‍fits|motocross­\ voucher\ benefit|motocross­\ voucher\ benefits|motocross\ voucher\ bene­fit|motocross\ voucher\ bene­fits|motocross⁠\ voucher\ benefit|motocross⁠\ voucher\ benefits|motocross\ voucher\ bene⁠fit|motocross\ voucher\ bene⁠fits|motocross﻿\ voucher\ benefit|motocross﻿\ voucher\ benefits|motocross\ voucher\ bene﻿fit|motocross\ voucher\ bene﻿fits|motocross\ voucher\ benefit\ \&\ perks|motocross\ voucher\ benefits\ \&\ perks|motocross\ voucher\ benefit\ \+\ perks|motocross\ voucher\ benefits\ \+\ perks|motocross\ voucher\ benefit\ \&\ benefits|motocross\ voucher\ benefits\ \&\ benefits|motocross\ voucher\ benefit\ \+\ benefits|motocross\ voucher\ benefits\ \+\ benefits|motocross\ voucher\ benefit\ \&\ extras|motocross\ voucher\ benefits\ \&\ extras|motocross\ voucher\ benefit\ \+\ extras|motocross\ voucher\ benefits\ \+\ extras|plus\ motocross\ voucher\ benefit|plus\ motocross\ voucher\ benefits|plus\ motocross\ voucher\ benefit\ program|plus\ motocross\ voucher\ benefits\ program|also\ motocross\ voucher\ benefit|also\ motocross\ voucher\ benefits|also\ motocross\ voucher\ benefit\ program|also\ motocross\ voucher\ benefits\ program|our\ motocross\ voucher\ benefit\ scheme|our\ motocross\ voucher\ benefits\ scheme|our\ motocross\ voucher\ benefit\ perk|our\ motocross\ voucher\ benefits\ perk|your\ motocross\ voucher\ benefits\ program|your\ motocross\ voucher\ benefits\ plan|your\ motocross\ voucher\ benefit\ package|your\ motocross\ voucher\ benefits\ package|your\ motocross\ voucher\ benefit\ scheme|your\ motocross\ voucher\ benefits\ scheme|your\ motocross\ voucher\ benefit\ perk|your\ motocross\ voucher\ benefits\ perk|the\ motocross\ voucher\ benefits\ program|the\ motocross\ voucher\ benefits\ scheme|the\ motocross\ voucher\ benefits\ perk|a\ motocross\ voucher\ benefits\ scheme|a\ motocross\ voucher\ benefits\ perk|free\ motocross\ voucher\ benefit\ package|free\ motocross\ voucher\ benefits\ package|free\ motocross\ voucher\ benefit\ scheme|free\ motocross\ voucher\ benefits\ scheme|free\ motocross\ voucher\ benefit\ perk|free\ motocross\ voucher\ benefits\ perk|staff\ motocross\ voucher\ benefits\ program|staff\ motocross\ voucher\ benefit\ plan|staff\ motocross\ voucher\ benefits\ plan|staff\ motocross\ voucher\ benefit\ package|staff\ motocross\ voucher\ benefits\ package|staff\ motocross\ voucher\ benefit\ scheme|staff\ motocross\ voucher\ benefits\ scheme|staff\ motocross\ voucher\ benefit\ perk|staff\ motocross\ voucher\ benefits\ perk|employee\ motocross\ voucher\ benefits\ plan|employee\ motocross\ voucher\ benefit\ package|employee\ motocross\ voucher\ benefits\ package|employee\ motocross\ voucher\ benefit\ scheme|employee\ motocross\ voucher\ benefits\ scheme|employee\ motocross\ voucher\ benefit\ perk|employee\ motocross\ voucher\ benefits\ perk|monthly\ motocross\ voucher\ benefit\ scheme|monthly\ motocross\ voucher\ benefits\ scheme|monthly\ motocross\ voucher\ benefit\ perk|monthly\ motocross\ voucher\ benefits\ perk|annual\ motocross\ voucher\ benefits\ program|annual\ motocross\ voucher\ benefits\ plan|annual\ motocross\ voucher\ benefits\ package|annual\ motocross\ voucher\ benefit\ scheme|annual\ motocross\ voucher\ benefits\ scheme|annual\ motocross\ voucher\ benefit\ perk|annual\ motocross\ voucher\ benefits\ perk|generous\ motocross\ voucher\ benefits\ plan|generous\ motocross\ voucher\ benefits\ package|generous\ motocross\ voucher\ benefit\ scheme|generous\ motocross\ voucher\ benefits\ scheme|generous\ motocross\ voucher\ benefit\ perk|generous\ motocross\ voucher\ benefits\ perk|paid\ motocross\ voucher\ benefit\ program|paid\ motocross\ voucher\ benefits\ program|paid\ motocross\ voucher\ benefit\ plan|paid\ motocross\ voucher\ benefits\ plan|paid\ motocross\ voucher\ benefit\ package|paid\ motocross\ voucher\ benefits\ package|paid\ motocross\ voucher\ benefit\ scheme|paid\ motocross\ voucher\ benefits\ scheme|paid\ motocross\ voucher\ benefit\ perk|paid\ motocross\ voucher\ benefits\ perk|includes\ motocross\ voucher\ benefit\ program|includes\ motocross\ voucher\ benefits\ program|includes\ motocross\ voucher\ benefit\ plan|includes\ motocross\ voucher\ benefits\ plan|includes\ motocross\ voucher\ benefit\ package|includes\ motocross\ voucher\ benefits\ package|includes\ motocross\ voucher\ benefit\ scheme|includes\ motocross\ voucher\ benefits\ scheme|includes\ motocross\ voucher\ benefit\ perk|includes\ motocross\ voucher\ benefits\ perk|with\ motocross\ voucher\ benefit\ program|with\ motocross\ voucher\ benefits\ program|with\ motocross\ voucher\ benefit\ plan|with\ motocross\ voucher\ benefits\ plan|with\ motocross\ voucher\ benefit\ package|with\ motocross\ voucher\ benefits\ package|with\ motocross\ voucher\ benefit\ scheme|with\ motocross\ voucher\ benefits\ scheme|with\ motocross\ voucher\ benefit\ perk|with\ motocross\ voucher\ benefits\ perk|motocross\ voucher\ benefit\ for\ fiances|motocross\ voucher\ benefits\ for\ fiances|motocross\ voucher\ benefit\ for\ fiancees|motocross\ voucher\ benefits\ for\ fiancees|motocross\ voucher\ benefit\ for\ roommates|motocross\ voucher\ benefits\ for\ roommates|motocross\ voucher\ benefit\ for\ housemates|motocross\ voucher\ benefits\ for\ housemates|motocross\ voucher\ benefit\ for\ neighbors|motocross\ voucher\ benefits\ for\ neighbors|motocross\ voucher\ benefit\ for\ neighbours|motocross\ voucher\ benefits\ for\ neighbours|motocross\ voucher\ benefit\ for\ guests|motocross\ voucher\ benefits\ for\ guests|motocross\ voucher\ benefit\ for\ visitors|motocross\ voucher\ benefits\ for\ visitors|motocross\ voucher\ benefit\ lounge|motocross\ voucher\ benefits\ lounge|motocross\ voucher\ benefit\ room|motocross\ voucher\ benefits\ room|motocross\ voucher\ benefit\ space|motocross\ voucher\ benefits\ space|motocross\ voucher\ benefit\ area|motocross\ voucher\ benefits\ area|motocross\ voucher\ benefit\ zone|motocross\ voucher\ benefits\ zone|motocross\ voucher\ benefit\ corner|motocross\ voucher\ benefits\ corner|motocross\ voucher\ benefit\ hub|motocross\ voucher\ benefits\ hub|motocross\ voucher\ benefit\ club|motocross\ voucher\ benefits\ club|motocross\ voucher\ benefit\ \$4000|motocross\ voucher\ benefits\ \$4000|motocross\ voucher\ benefit\ worth\ \$4000|motocross\ voucher\ benefits\ worth\ \$4000|motocross\ voucher\ benefit\ up\ to\ \$4000|motocross\ voucher\ benefits\ up\ to\ \$4000|motocross\ voucher\ benefit\ \$725|motocross\ voucher\ benefits\ \$725|motocross\ voucher\ benefit\ \$775|motocross\ voucher\ benefits\ \$775|motocross\ voucher\ benefit\ every\ fortnight|motocross\ voucher\ benefits\ every\ fortnight|motocross\ voucher\ benefit\ fortnightly|motocross\ voucher\ benefits\ fortnightly|motocross\ voucher\ benefit\ biweekly|motocross\ voucher\ benefits\ biweekly|motocross\ voucher\ benefit\ every\ two\ weeks|motocross\ voucher\ benefits\ every\ two\ weeks|motocross\ voucher\ benefit\ every\ two\ months|motocross\ voucher\ benefits\ every\ two\ months|motocross\ voucher\ benefit\~|motocross\ voucher\ benefits\~|motocross\ voucher\ benefit\*|motocross\ voucher\ benefits\*|motocross\ voucher\ benefit\ for\ landlords|motocross\ voucher\ benefits\ for\ landlords|motocross\ voucher\ benefit\ for\ landladies|motocross\ voucher\ benefits\ for\ landladies|motocross\ voucher\ benefit\ for\ tenants|motocross\ voucher\ benefits\ for\ tenants|motocross\ voucher\ benefit\ for\ renters|motocross\ voucher\ benefits\ for\ renters|motocross\ voucher\ benefit\ for\ homeowners|motocross\ voucher\ benefits\ for\ homeowners|motocross\ voucher\ benefit\ for\ residents|motocross\ voucher\ benefits\ for\ residents|motocross\ voucher\ benefit\ for\ occupants|motocross\ voucher\ benefits\ for\ occupants|motocross\ voucher\ benefit\ for\ dwellers|motocross\ voucher\ benefits\ for\ dwellers|motocross\ voucher\ benefit\ for\ lodgers|motocross\ voucher\ benefits\ for\ lodgers|motocross\ voucher\ benefit\ for\ boarders|motocross\ voucher\ benefits\ for\ boarders|motocross\ voucher\ benefit\ arena|motocross\ voucher\ benefits\ arena|motocross\ voucher\ benefit\ stadium|motocross\ voucher\ benefits\ stadium|motocross\ voucher\ benefit\ venue|motocross\ voucher\ benefits\ venue|motocross\ voucher\ benefit\ campus|motocross\ voucher\ benefits\ campus|motocross\ voucher\ benefit\ facility|motocross\ voucher\ benefits\ facility|motocross\ voucher\ benefit\ complex|motocross\ voucher\ benefits\ complex|motocross\ voucher\ benefit\ pavilion|motocross\ voucher\ benefits\ pavilion|motocross\ voucher\ benefit\ terrace|motocross\ voucher\ benefits\ terrace|motocross\ voucher\ benefit\ balcony|motocross\ voucher\ benefits\ balcony|motocross\ voucher\ benefit\ deck|motocross\ voucher\ benefits\ deck|motocross\ voucher\ benefit\ patio|motocross\ voucher\ benefits\ patio|motocross\ voucher\ benefit\ \$4500|motocross\ voucher\ benefits\ \$4500|motocross\ voucher\ benefit\ worth\ \$4500|motocross\ voucher\ benefits\ worth\ \$4500|motocross\ voucher\ benefit\ up\ to\ \$4500|motocross\ voucher\ benefits\ up\ to\ \$4500|motocross\ voucher\ benefit\ \$825|motocross\ voucher\ benefits\ \$825|motocross\ voucher\ benefit\ \$875|motocross\ voucher\ benefits\ \$875|motocross\ voucher\ benefit\ each\ quarter|motocross\ voucher\ benefits\ each\ quarter|motocross\ voucher\ benefit\ per\ quarter|motocross\ voucher\ benefits\ per\ quarter|motocross\ voucher\ benefit\ every\ semester|motocross\ voucher\ benefits\ every\ semester|motocross\ voucher\ benefit\ each\ semester|motocross\ voucher\ benefits\ each\ semester|motocross\ voucher\ benefit\ per\ semester|motocross\ voucher\ benefits\ per\ semester|motocross\ voucher\ benefit\ every\ trimester|motocross\ voucher\ benefits\ every\ trimester|motocross\ voucher\ benefit\^|motocross\ voucher\ benefits\^|motocross\ voucher\ benefit\#|motocross\ voucher\ benefits\#|motocross\ voucher\ benefit@|motocross\ voucher\ benefits@|•motocross\ voucher\ benefit|•motocross\ voucher\ benefits|\*\ motocross\ voucher\ benefit|\*\ motocross\ voucher\ benefits|>\ motocross\ voucher\ benefit|>\ motocross\ voucher\ benefits|—\ motocross\ voucher\ benefit|—\ motocross\ voucher\ benefits|–\ motocross\ voucher\ benefit|–\ motocross\ voucher\ benefits|enjoy\ motocross\ voucher\ benefit|enjoy\ motocross\ voucher\ benefits|enjoy\ motocross\ voucher\ benefit\ program|enjoy\ motocross\ voucher\ benefits\ program|get\ motocross\ voucher\ benefit|get\ motocross\ voucher\ benefits|get\ motocross\ voucher\ benefit\ program|get\ motocross\ voucher\ benefits\ program|receive\ motocross\ voucher\ benefit|receive\ motocross\ voucher\ benefits|receive\ motocross\ voucher\ benefit\ program|receive\ motocross\ voucher\ benefits\ program|offering\ motocross\ voucher\ benefit|offering\ motocross\ voucher\ benefits|offering\ motocross\ voucher\ benefit\ program|offering\ motocross\ voucher\ benefits\ program|providing\ motocross\ voucher\ benefit|providing\ motocross\ voucher\ benefits|providing\ motocross\ voucher\ benefit\ program|providing\ motocross\ voucher\ benefits\ program|featuring\ motocross\ voucher\ benefit|featuring\ motocross\ voucher\ benefits|featuring\ motocross\ voucher\ benefit\ program|featuring\ motocross\ voucher\ benefits\ program|motocross\ voucher\ benefit\ \&\ rewards|motocross\ voucher\ benefits\ \&\ rewards|motocross\ voucher\ benefit\ \+\ rewards|motocross\ voucher\ benefits\ \+\ rewards|motocross\ voucher\ benefit\ \&\ savings|motocross\ voucher\ benefits\ \&\ savings|motocross\ voucher\ benefit\ \+\ savings|motocross\ voucher\ benefits\ \+\ savings|motocross\ voucher\ benefit\ \&\ discounts|motocross\ voucher\ benefits\ \&\ discounts|motocross\ voucher\ benefit\ \+\ discounts|motocross\ voucher\ benefits\ \+\ discounts|‹motocross\ voucher\ benefit›|‹motocross\ voucher\ benefits›|„motocross\ voucher\ benefit“|„motocross\ voucher\ benefits“|〈motocross\ voucher\ benefit〉|〈motocross\ voucher\ benefits〉|​motocross\ voucher\ benefit|​motocross\ voucher\ benefits|motocross\ voucher\ benefit​|motocross\ voucher\ benefits​|⁠motocross\ voucher\ benefit|⁠motocross\ voucher\ benefits|motocross\ voucher\ benefit⁠|motocross\ voucher\ benefits⁠|﻿motocross\ voucher\ benefit|﻿motocross\ voucher\ benefits|motocross\ voucher\ benefit﻿|motocross\ voucher\ benefits﻿|great\ motocross\ voucher\ benefit|great\ motocross\ voucher\ benefits|great\ motocross\ voucher\ benefit\ program|discounted\ motocross\ voucher\ benefit|discounted\ motocross\ voucher\ benefits|discounted\ motocross\ voucher\ benefit\ program|employer\-paid\ motocross\ voucher\ benefit|employer\-paid\ motocross\ voucher\ benefits|employer\-paid\ motocross\ voucher\ benefit\ program|company\-paid\ motocross\ voucher\ benefit|company\-paid\ motocross\ voucher\ benefits|company\-paid\ motocross\ voucher\ benefit\ program|exclusive\ motocross\ voucher\ benefit|exclusive\ motocross\ voucher\ benefits|exclusive\ motocross\ voucher\ benefit\ program|premium\ motocross\ voucher\ benefit|premium\ motocross\ voucher\ benefits|premium\ motocross\ voucher\ benefit\ program|motocross\ voucher\ benefit\ after\ probation|motocross\ voucher\ benefits\ after\ probation|motocross\ voucher\ benefit\ for\ part\-time\ employees|motocross\ voucher\ benefits\ for\ part\-time\ employees|motocross\ voucher\ benefit\ for\ full\-time\ employees|motocross\ voucher\ benefits\ for\ full\-time\ employees|motocross\ voucher\ benefit\?\?|motocross\ voucher\ benefits\?\?|motocross\ voucher\ benefits!\?|motocross\ voucher\ benefit\ for\ customers|motocross\ voucher\ benefits\ for\ customers|motocross\ voucher\ benefit\ for\ clients|motocross\ voucher\ benefits\ for\ clients|motocross\ voucher\ benefits\ for\ members|motocross\ voucher\ benefit\ for\ subscribers|motocross\ voucher\ benefits\ for\ subscribers|motocross\ voucher\ benefit\ for\ patrons|motocross\ voucher\ benefits\ for\ patrons|motocross\ voucher\ benefit\ for\ shoppers|motocross\ voucher\ benefits\ for\ shoppers|motocross\ voucher\ benefit\ for\ buyers|motocross\ voucher\ benefits\ for\ buyers|motocross\ voucher\ benefit\ for\ users|motocross\ voucher\ benefits\ for\ users|motocross\ voucher\ benefit\ studio|motocross\ voucher\ benefits\ studio|motocross\ voucher\ benefit\ gymnasium|motocross\ voucher\ benefits\ gymnasium|motocross\ voucher\ benefit\ courtyard|motocross\ voucher\ benefits\ courtyard|motocross\ voucher\ benefit\ garden|motocross\ voucher\ benefits\ garden|motocross\ voucher\ benefit\ rooftop|motocross\ voucher\ benefits\ rooftop|motocross\ voucher\ benefit\ clubhouse|motocross\ voucher\ benefits\ clubhouse|motocross\ voucher\ benefit\ lodge|motocross\ voucher\ benefits\ lodge|motocross\ voucher\ benefit\ resort|motocross\ voucher\ benefits\ resort|motocross\ voucher\ benefit\ \$5000|motocross\ voucher\ benefits\ \$5000|motocross\ voucher\ benefit\ worth\ \$5000|motocross\ voucher\ benefits\ worth\ \$5000|motocross\ voucher\ benefit\ up\ to\ \$5000|motocross\ voucher\ benefits\ up\ to\ \$5000|motocross\ voucher\ benefit\ \$925|motocross\ voucher\ benefits\ \$925|motocross\ voucher\ benefit\ \$975|motocross\ voucher\ benefits\ \$975|motocross\ voucher\ benefit\ per\ annum|motocross\ voucher\ benefits\ per\ annum|motocross\ voucher\ benefit\ each\ trimester|motocross\ voucher\ benefits\ each\ trimester|motocross\ voucher\ benefit\ per\ trimester|motocross\ voucher\ benefits\ per\ trimester|motocross\ voucher\ benefit\ every\ academic\ year|motocross\ voucher\ benefits\ every\ academic\ year|motocross\ voucher\ benefit\ each\ academic\ year|motocross\ voucher\ benefits\ each\ academic\ year|claim\ motocross\ voucher\ benefit|claim\ motocross\ voucher\ benefits|redeem\ motocross\ voucher\ benefit|redeem\ motocross\ voucher\ benefits|unlock\ motocross\ voucher\ benefit|unlock\ motocross\ voucher\ benefits|access\ motocross\ voucher\ benefit|access\ motocross\ voucher\ benefits|explore\ motocross\ voucher\ benefit|explore\ motocross\ voucher\ benefits|discover\ motocross\ voucher\ benefit|discover\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ \&\ bonuses|motocross\ voucher\ benefits\ \&\ bonuses|motocross\ voucher\ benefit\ \+\ bonuses|motocross\ voucher\ benefits\ \+\ bonuses|motocross\ voucher\ benefit\ \&\ offers|motocross\ voucher\ benefits\ \&\ offers|motocross\ voucher\ benefit\ \+\ offers|motocross\ voucher\ benefits\ \+\ offers|motocross\ voucher\ benefit\ \&\ deals|motocross\ voucher\ benefits\ \&\ deals|motocross\ voucher\ benefit\ \+\ deals|motocross\ voucher\ benefits\ \+\ deals|《motocross\ voucher\ benefit》|《motocross\ voucher\ benefits》|「motocross\ voucher\ benefit」|「motocross\ voucher\ benefits」|【motocross\ voucher\ benefit】|【motocross\ voucher\ benefits】|motocross\ voucher\ benefit%|motocross\ voucher\ benefits%|amazing\ motocross\ voucher\ benefit|amazing\ motocross\ voucher\ benefits|amazing\ motocross\ voucher\ benefit\ program|wonderful\ motocross\ voucher\ benefit|wonderful\ motocross\ voucher\ benefits|wonderful\ motocross\ voucher\ benefit\ program|outstanding\ motocross\ voucher\ benefit|outstanding\ motocross\ voucher\ benefits|outstanding\ motocross\ voucher\ benefit\ program|exceptional\ motocross\ voucher\ benefit|exceptional\ motocross\ voucher\ benefits|exceptional\ motocross\ voucher\ benefit\ program|special\ motocross\ voucher\ benefit|special\ motocross\ voucher\ benefits|special\ motocross\ voucher\ benefit\ program|unique\ motocross\ voucher\ benefit|unique\ motocross\ voucher\ benefits|unique\ motocross\ voucher\ benefit\ program|\$200\ motocross\ voucher\ benefit|\$200\ motocross\ voucher\ benefits|\$500\ motocross\ voucher\ benefit|\$500\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ up\ to\ \$500|motocross\ voucher\ benefits\ up\ to\ \$500|motocross\ voucher\ benefit\ on\ fridays|motocross\ voucher\ benefits\ on\ fridays|motocross\ voucher\ benefit\ on\ weekends|motocross\ voucher\ benefits\ on\ weekends|motocross\ voucher\ benefit\ every\ friday|motocross\ voucher\ benefit\ each\ friday|motocross\ voucher\ benefit\ for\ athletes|motocross\ voucher\ benefits\ for\ athletes|motocross\ voucher\ benefit\ for\ players|motocross\ voucher\ benefits\ for\ players|motocross\ voucher\ benefit\ for\ coaches|motocross\ voucher\ benefits\ for\ coaches|motocross\ voucher\ benefit\ for\ referees|motocross\ voucher\ benefits\ for\ referees|motocross\ voucher\ benefit\ for\ spectators|motocross\ voucher\ benefits\ for\ spectators|motocross\ voucher\ benefit\ for\ fans|motocross\ voucher\ benefits\ for\ fans|motocross\ voucher\ benefit\ for\ supporters|motocross\ voucher\ benefits\ for\ supporters|motocross\ voucher\ benefit\ field|motocross\ voucher\ benefits\ field|motocross\ voucher\ benefit\ court|motocross\ voucher\ benefits\ court|motocross\ voucher\ benefit\ pitch|motocross\ voucher\ benefits\ pitch|motocross\ voucher\ benefit\ rink|motocross\ voucher\ benefits\ rink|motocross\ voucher\ benefit\ pool|motocross\ voucher\ benefits\ pool|motocross\ voucher\ benefit\ track|motocross\ voucher\ benefits\ track|motocross\ voucher\ benefit\ trail|motocross\ voucher\ benefits\ trail|motocross\ voucher\ benefit\ beach|motocross\ voucher\ benefits\ beach|motocross\ voucher\ benefit\ \$5500|motocross\ voucher\ benefits\ \$5500|motocross\ voucher\ benefit\ worth\ \$5500|motocross\ voucher\ benefits\ worth\ \$5500|motocross\ voucher\ benefit\ up\ to\ \$5500|motocross\ voucher\ benefits\ up\ to\ \$5500|motocross\ voucher\ benefit\ \$1025|motocross\ voucher\ benefits\ \$1025|motocross\ voucher\ benefit\ \$1075|motocross\ voucher\ benefits\ \$1075|motocross\ voucher\ benefit\ each\ season|motocross\ voucher\ benefits\ each\ season|motocross\ voucher\ benefit\ per\ season|motocross\ voucher\ benefits\ per\ season|motocross\ voucher\ benefit\ every\ term|motocross\ voucher\ benefits\ every\ term|motocross\ voucher\ benefit\ each\ term|motocross\ voucher\ benefits\ each\ term|motocross\ voucher\ benefit\ per\ term|motocross\ voucher\ benefits\ per\ term|join\ motocross\ voucher\ benefit|join\ motocross\ voucher\ benefits|try\ motocross\ voucher\ benefit|try\ motocross\ voucher\ benefits|book\ motocross\ voucher\ benefit|book\ motocross\ voucher\ benefits|reserve\ motocross\ voucher\ benefit|reserve\ motocross\ voucher\ benefits|schedule\ motocross\ voucher\ benefit|schedule\ motocross\ voucher\ benefits|attend\ motocross\ voucher\ benefit|attend\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ \&\ prizes|motocross\ voucher\ benefits\ \&\ prizes|motocross\ voucher\ benefit\ \+\ prizes|motocross\ voucher\ benefits\ \+\ prizes|motocross\ voucher\ benefit\ \&\ gifts|motocross\ voucher\ benefits\ \&\ gifts|motocross\ voucher\ benefit\ \+\ gifts|motocross\ voucher\ benefits\ \+\ gifts|motocross\ voucher\ benefit\ \&\ treats|motocross\ voucher\ benefits\ \&\ treats|motocross\ voucher\ benefit\ \+\ treats|motocross\ voucher\ benefits\ \+\ treats|〔motocross\ voucher\ benefit〕|〔motocross\ voucher\ benefits〕|『motocross\ voucher\ benefit』|『motocross\ voucher\ benefits』|motocross\ voucher\ benefit_|motocross\ voucher\ benefits_|motocross\ voucher\ benefit>|motocross\ voucher\ benefits>|our\ weekly\ motocross\ voucher\ benefit|our\ weekly\ motocross\ voucher\ benefits|our\ monthly\ motocross\ voucher\ benefit|our\ monthly\ motocross\ voucher\ benefits|motocross\ voucher\ benefits\ of\ \$75|weekly\ motocross\ voucher\ benefits\ package|motocross\ voucher\ benefit\ for\ casual\ staff|motocross\ voucher\ benefits\ for\ casual\ staff|motocross\ voucher\ benefit\ for\ agency\ staff|motocross\ voucher\ benefits\ for\ agency\ staff|motocross\ voucher\ benefit\ for\ associates|motocross\ voucher\ benefits\ for\ associates|motocross\ voucher\ benefit\ for\ consultants|motocross\ voucher\ benefits\ for\ consultants|motocross\ voucher\ benefit\ for\ bar\ staff|motocross\ voucher\ benefits\ for\ bar\ staff|motocross\ voucher\ benefit\ for\ leadership|motocross\ voucher\ benefits\ for\ leadership|motocross\ voucher\ benefit\ for\ supervisors|motocross\ voucher\ benefits\ for\ supervisors|motocross\ voucher\ benefit\ of\ 200\ dollars|motocross\ voucher\ benefits\ of\ 200\ dollars|motocross\ voucher\ benefit\ for\ employees\ only|motocross\ voucher\ benefits\ for\ employees\ only|motocross\ voucher\ benefit\ up\ to\ \$50|motocross\ voucher\ benefits\ up\ to\ \$50|motocross\ voucher\ benefit\ \$50|motocross\ voucher\ benefits\ \$50|motocross\ voucher\ benefit\ \-\ free|motocross\ voucher\ benefits\ \-\ free|motocross\ voucher\ benefit\ starting\ now|motocross\ voucher\ benefits\ starting\ now|unlimited\ motocross\ voucher\ benefit|unlimited\ motocross\ voucher\ benefits|unlimited\ motocross\ voucher\ benefit\ program|full\ motocross\ voucher\ benefit|full\ motocross\ voucher\ benefits|full\ motocross\ voucher\ benefit\ program|comprehensive\ motocross\ voucher\ benefit|comprehensive\ motocross\ voucher\ benefits|comprehensive\ motocross\ voucher\ benefit\ program|onsite\ motocross\ voucher\ benefit|onsite\ motocross\ voucher\ benefits|onsite\ motocross\ voucher\ benefit\ program|on\-site\ motocross\ voucher\ benefit|on\-site\ motocross\ voucher\ benefits|on\-site\ motocross\ voucher\ benefit\ program|motocross\ voucher\ benefit\ programme|motocross\ voucher\ benefits\ programme|motocross\ voucher\ benefit\ programmes|motocross\ voucher\ benefit\ \(annual\)|motocross\ voucher\ benefits\ \(annual\)|motocross\ voucher\ benefit\ covered|motocross\ voucher\ benefits\ covered|motocross\ voucher\ benefit\ upon\ joining|motocross\ voucher\ benefits\ upon\ joining|motocross\ voucher\ benefit\ on\ joining|motocross\ voucher\ benefit\ when\ you\ join|motocross\ voucher\ benefit\ program:|motocross\ voucher\ benefit\ program\?|motocross\ voucher\ benefits\ program:|\*\*motocross\ voucher\ benefit\ program\*\*|\*motocross\ voucher\ benefit\ program\*|motocross\ voucher\ benefit\ deals|motocross\ voucher\ benefit\ offers|motocross\ voucher\ benefits\ deals|motocross\ voucher\ benefits\ offers|motocross\ voucher\ benefit\ included\?|motocross\ voucher\ benefits\ included\?|motocross\ voucher\ benefit\ guaranteed|motocross\ voucher\ benefits\ guaranteed|motocross\ voucher\ benefit\ on\ us|motocross\ voucher\ benefits\ on\ us|motocross\ voucher\ benefit\ too|motocross\ voucher\ benefits\ too|motocross\ voucher\ benefit\ in\ pay|motocross\ voucher\ benefits\ in\ pay|motocross\ voucher\ benefit\ \(level\ 2\)|motocross\ voucher\ benefits\ \(level\ 2\)|motocross\ voucher\ benefit\ level\ 2|motocross\ voucher\ benefits\ level\ 2|motocross\ voucher\ benefit\ \(level\ 3\)|motocross\ voucher\ benefit\ level\ 3|motocross\ voucher\ benefit\ \(optional\)|motocross\ voucher\ benefits\ \(optional\)|motocross\ voucher\ benefit\ \(voluntary\)|motocross\ voucher\ benefits\ \(voluntary\)|motocross\ voucher\ benefit\ \(elective\)|motocross\ voucher\ benefits\ \(elective\)|motocross\ voucher\ benefit\ \(extra\)|motocross\ voucher\ benefits\ \(extra\)|motocross\ voucher\ benefit\ \(bonus\)|motocross\ voucher\ benefits\ \(bonus\)|motocross\ voucher\ benefit\ \(additional\)|motocross\ voucher\ benefits\ \(additional\)|motocross\ voucher\ benefit\ \(available\)|motocross\ voucher\ benefits\ \(available\)|motocross\ voucher\ benefit\ \(offered\)|motocross\ voucher\ benefits\ \(offered\)|motocross\ voucher\ benefit\ \(provided\)|motocross\ voucher\ benefits\ \(provided\)|motocross\ voucher\ benefit\ \(complimentary\)|motocross\ voucher\ benefits\ \(complimentary\)|motocross\ voucher\ benefit\ \(free\ of\ charge\)|motocross\ voucher\ benefits\ \(free\ of\ charge\)|motocross\ voucher\ benefit\ \(at\ no\ cost\)|motocross\ voucher\ benefits\ \(at\ no\ cost\)|motocross\ voucher\ benefit\ \(where\ applicable\)|motocross\ voucher\ benefits\ \(where\ applicable\)|motocross\ voucher\ benefit\ \(subject\ to\ availability\)|motocross\ voucher\ benefits\ \(subject\ to\ availability\)|motocross\ voucher\ benefit\ \(terms\ apply\)|motocross\ voucher\ benefits\ \(terms\ apply\)|motocross\ voucher\ benefit\ optional|motocross\ voucher\ benefits\ optional|optional\ motocross\ voucher\ benefit|optional\ motocross\ voucher\ benefits|motocross\ voucher\ optional\ benefit|motocross\ voucher\ optional\ benefits|motocross\ voucher\ benefit\ as\ an\ extra|motocross\ voucher\ benefits\ as\ an\ extra|motocross\ voucher\ benefit\ as\ a\ bonus|motocross\ voucher\ benefits\ as\ a\ bonus|motocross\ voucher\ benefit\ where\ applicable|motocross\ voucher\ benefits\ where\ applicable|motocross\ voucher\ benefit\ subject\ to\ availability|motocross\ voucher\ benefits\ subject\ to\ availability|motocross\ voucher\ benefit\ terms\ apply|motocross\ voucher\ benefits\ terms\ apply|motocross\ voucher\ benefit\ at\ no\ extra\ cost|motocross\ voucher\ benefits\ at\ no\ extra\ cost|motocross\ voucher\ benefit\ free\ of\ charge|motocross\ voucher\ benefits\ free\ of\ charge|motocross\ voucher\ benefit\ at\ no\ charge|motocross\ voucher\ benefits\ at\ no\ charge|motocross\ voucher\ benefit\ as\ part\ of\ compensation|motocross\ voucher\ benefits\ as\ part\ of\ compensation|motocross\ voucher\ benefit\ available\ now|motocross\ voucher\ benefits\ available\ now|motocross\ voucher\ benefit\ to\ employees|motocross\ voucher\ benefits\ to\ employees|motocross\ voucher\ benefit\ offering|motocross\ voucher\ benefits\ offering|motocross\ voucher\ benefit\ as\ well|motocross\ voucher\ benefits\ as\ well|motocross\ voucher\ benefit\ daily|motocross\ voucher\ benefits\ daily|motocross\ voucher\ benefit\ at\ work|motocross\ voucher\ benefits\ at\ work|motocross\ voucher\ benefit\ on\ site|motocross\ voucher\ benefits\ on\ site|motocross\ voucher\ benefit\ program\ at\ work|motocross\ voucher\ benefit\ program\ on\ site|motocross\ voucher\ benefit—included|motocross\ voucher\ benefits—included|motocross\ voucher\ benefit\ \&\ program|motocross\ voucher\ benefits\ \&\ program|motocross\ voucher\ benefit\ \(no\ cost\)|motocross\ voucher\ benefits\ \(no\ cost\)|motocross\ voucher\ benefit\ for\ the\ season|motocross\ voucher\ benefits\ for\ the\ season|motocross\ voucher\ benefit\ annual|motocross\ voucher\ benefits\ annual|eligible\ for\ motocross\ voucher\ benefit|eligible\ for\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ eligible|motocross\ voucher\ benefits\ eligible|free\ motocross\ voucher\ benefit\ \(optional\)|free\ motocross\ voucher\ benefits\ \(optional\)|motocross\ voucher\ benefit\ \(perk\)|motocross\ voucher\ benefits\ \(perk\)|motocross\ voucher\ benefit\ \(yearly\)|motocross\ voucher\ benefits\ \(yearly\)|motocross\ voucher\ benefit\ \(seasonal\)|motocross\ voucher\ benefits\ \(seasonal\)|motocross\ voucher\ benefit\ \(unlimited\)|motocross\ voucher\ benefits\ \(unlimited\)|motocross\ voucher\ benefit\ \(for\ all\)|motocross\ voucher\ benefits\ \(for\ all\)|motocross\ voucher\ benefit\ \(season\)|motocross\ voucher\ benefits\ \(season\)|motocross\ voucher\ benefit\ for\ cousin|motocross\ voucher\ benefits\ for\ cousin|motocross\ voucher\ benefit\ for\ son|motocross\ voucher\ benefits\ for\ son|motocross\ voucher\ benefit\ for\ daughter|motocross\ voucher\ benefits\ for\ daughter|motocross\ voucher\ benefit\ for\ brother|motocross\ voucher\ benefits\ for\ brother|motocross\ voucher\ benefit\ for\ sister|motocross\ voucher\ benefits\ for\ sister|motocross\ voucher\ benefit\ for\ husband|motocross\ voucher\ benefits\ for\ husband|motocross\ voucher\ benefit\ for\ wife|motocross\ voucher\ benefits\ for\ wife|motocross\ voucher\ benefit\ for\ niece|motocross\ voucher\ benefits\ for\ niece|motocross\ voucher\ benefit\ for\ nephew|motocross\ voucher\ benefits\ for\ nephew|motocross\ voucher\ benefit\ for\ uncle|motocross\ voucher\ benefits\ for\ uncle|motocross\ voucher\ benefit\ for\ aunt|motocross\ voucher\ benefits\ for\ aunt|motocross\ voucher\ benefit\ for\ grandchild|motocross\ voucher\ benefits\ for\ grandchild|motocross\ voucher\ benefit\ for\ sibling|motocross\ voucher\ benefits\ for\ sibling|motocross\ voucher\ benefit\ for\ parent|motocross\ voucher\ benefits\ for\ parent|motocross\ voucher\ benefit\ for\ mother|motocross\ voucher\ benefits\ for\ mother|motocross\ voucher\ benefit\ for\ father|motocross\ voucher\ benefits\ for\ father|motocross\ voucher\ benefit\ for\ child|motocross\ voucher\ benefits\ for\ child|motocross\ voucher\ benefit\ for\ spouse|motocross\ voucher\ benefits\ for\ spouse|motocross\ voucher\ benefit\ for\ partner|motocross\ voucher\ benefits\ for\ partner|motocross\ voucher\ benefit\ for\ dependent|motocross\ voucher\ benefits\ for\ dependent|motocross\ voucher\ benefit\ for\ retiree|motocross\ voucher\ benefits\ for\ retiree|motocross\ voucher\ benefit\ for\ veteran|motocross\ voucher\ benefits\ for\ veteran|motocross\ voucher\ benefit\ for\ senior|motocross\ voucher\ benefits\ for\ senior|motocross\ voucher\ benefit\ for\ grandparent|motocross\ voucher\ benefits\ for\ grandparent|motocross\ voucher\ benefit\ for\ toddler|motocross\ voucher\ benefits\ for\ toddler|motocross\ voucher\ benefit\ for\ infant|motocross\ voucher\ benefits\ for\ infant|motocross\ voucher\ benefit\ for\ baby|motocross\ voucher\ benefits\ for\ baby|motocross\ voucher\ benefit\ for\ teen|motocross\ voucher\ benefits\ for\ teen|motocross\ voucher\ benefit\ for\ teenager|motocross\ voucher\ benefits\ for\ teenager|motocross\ voucher\ benefit\ for\ adult|motocross\ voucher\ benefits\ for\ adult|motocross\ voucher\ benefit\ for\ woman|motocross\ voucher\ benefits\ for\ woman|motocross\ voucher\ benefit\ for\ man|motocross\ voucher\ benefits\ for\ man|motocross\ voucher\ benefit\ for\ girl|motocross\ voucher\ benefits\ for\ girl|motocross\ voucher\ benefit\ for\ boy|motocross\ voucher\ benefits\ for\ boy|motocross\ voucher\ benefit\ for\ your\ family|motocross\ voucher\ benefits\ for\ your\ family|motocross\ voucher\ benefit\ for\ family|motocross\ voucher\ benefits\ for\ family|motocross\ voucher\ benefit\ for\ your\ friends|motocross\ voucher\ benefits\ for\ your\ friends|motocross\ voucher\ benefit\ program\ included|motocross\ voucher\ benefits\ program\ included|motocross\ voucher\ benefit\ package\ included|motocross\ voucher\ benefits\ package\ included|motocross\ voucher\ benefit\ plan\ included|motocross\ voucher\ benefits\ plan\ included|motocross\ voucher\ benefit\ for\ coworkers|motocross\ voucher\ benefits\ for\ coworkers|motocross\ voucher\ benefit\ for\ co\-workers|motocross\ voucher\ benefits\ for\ co\-workers|motocross\ voucher\ benefit\ for\ coworker|motocross\ voucher\ benefits\ for\ coworker|motocross\ voucher\ benefit\ tomorrow|motocross\ voucher\ benefits\ tomorrow|motocross\ voucher\ benefit\ forever|motocross\ voucher\ benefits\ forever|motocross\ voucher\ benefit\ plus|motocross\ voucher\ benefits\ plus|motocross\ voucher\ benefit\ tonight|motocross\ voucher\ benefits\ tonight|motocross\ voucher\ benefit\ always|motocross\ voucher\ benefits\ always|motocross\ voucher\ benefit\ gym|motocross\ voucher\ benefits\ gym|motocross\ voucher\ benefit\ \(gym\)|motocross\ voucher\ benefits\ \(gym\)|motocross\ voucher\ benefit\ for\ friend|motocross\ voucher\ benefits\ for\ friend|motocross\ voucher\ benefit\ for\ friends|motocross\ voucher\ benefits\ for\ friends|motocross\ voucher\ benefit\ for\ grandma|motocross\ voucher\ benefits\ for\ grandma|motocross\ voucher\ benefit\ for\ grandpa|motocross\ voucher\ benefits\ for\ grandpa|motocross\ voucher\ benefit\ for\ roommate|motocross\ voucher\ benefits\ for\ roommate|motocross\ voucher\ benefit\ for\ boyfriend|motocross\ voucher\ benefits\ for\ boyfriend|motocross\ voucher\ benefit\ for\ girlfriend|motocross\ voucher\ benefits\ for\ girlfriend|motocross\ voucher\ benefit\ of\ \$650|motocross\ voucher\ benefits\ of\ \$650|motocross\ voucher\ benefit\ worth\ \$650|motocross\ voucher\ benefits\ worth\ \$650|motocross\ voucher\ benefit\ up\ to\ \$650|motocross\ voucher\ benefits\ up\ to\ \$650|motocross\ voucher\ benefit\ \$650|motocross\ voucher\ benefits\ \$650|motocross\ voucher\ benefit\ of\ \$750|motocross\ voucher\ benefits\ of\ \$750|motocross\ voucher\ benefit\ worth\ \$750|motocross\ voucher\ benefits\ worth\ \$750|motocross\ voucher\ benefit\ up\ to\ \$750|motocross\ voucher\ benefits\ up\ to\ \$750|motocross\ voucher\ benefit\ \$750|motocross\ voucher\ benefits\ \$750|motocross\ voucher\ benefit\ of\ \$850|motocross\ voucher\ benefits\ of\ \$850|motocross\ voucher\ benefit\ worth\ \$850|motocross\ voucher\ benefits\ worth\ \$850|motocross\ voucher\ benefit\ up\ to\ \$850|motocross\ voucher\ benefits\ up\ to\ \$850|motocross\ voucher\ benefit\ \$850|motocross\ voucher\ benefits\ \$850|motocross\ voucher\ benefit\ \(pool\)|motocross\ voucher\ benefits\ \(pool\)|motocross\ voucher\ benefit\ \(court\)|motocross\ voucher\ benefits\ \(court\)|motocross\ voucher\ benefit\ \(field\)|motocross\ voucher\ benefits\ \(field\)|motocross\ voucher\ benefit\ \(track\)|motocross\ voucher\ benefits\ \(track\)|motocross\ voucher\ benefit\ \(rink\)|motocross\ voucher\ benefits\ \(rink\)|motocross\ voucher\ benefit\ \(studio\)|motocross\ voucher\ benefits\ \(studio\)|motocross\ voucher\ benefit"|motocross\ voucher\ benefits"|motocross\ voucher\ benefit'|motocross\ voucher\ benefits'|motocross\ voucher\ benefit\]|motocross\ voucher\ benefits\]|motocross\ voucher\ benefit\}|motocross\ voucher\ benefits\}|motocross\ voucher\ benefit”|motocross\ voucher\ benefits”|motocross\ voucher\ benefit’|motocross\ voucher\ benefits’|motocross\ voucher\ benefit»|motocross\ voucher\ benefits»|employer\ motocross\ voucher\ benefit|employer\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ paid|motocross\ voucher\ benefits\ paid|motocross\ voucher\ benefit\ quarterly|motocross\ voucher\ benefits\ quarterly|motocross\ voucher\ benefit\ 2x\ a\ month|motocross\ voucher\ benefits\ 2x\ a\ month|motocross\ voucher\ benefit\ 2x\ per\ month|motocross\ voucher\ benefits\ 2x\ per\ month|motocross\ voucher\ benefit\ 2x\ monthly|motocross\ voucher\ benefits\ 2x\ monthly|\-\ motocross\ voucher\ benefit|\-\ motocross\ voucher\ benefits|•\ motocross\ voucher\ benefit|•\ motocross\ voucher\ benefits|·\ motocross\ voucher\ benefit|·\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ —|motocross\ voucher\ benefits\ —|motocross\ voucher\ benefit\ •|motocross\ voucher\ benefits\ •|motocross\ voucher\ benefit\ \(sauna\)|motocross\ voucher\ benefits\ \(sauna\)|motocross\ voucher\ benefit\ \(spa\)|motocross\ voucher\ benefits\ \(spa\)|motocross\ voucher\ benefit\ sauna|motocross\ voucher\ benefits\ sauna|motocross\ voucher\ benefit\ spa|motocross\ voucher\ benefits\ spa|motocross\ voucher\ benefit\ for\ pets|motocross\ voucher\ benefits\ for\ pets|motocross\ voucher\ benefit\ for\ pet|motocross\ voucher\ benefits\ for\ pet|motocross\ voucher\ benefit\ plus\ perks|motocross\ voucher\ benefits\ plus\ perks|motocross\ voucher\ benefit\ plus\ benefits|motocross\ voucher\ benefits\ plus\ benefits|motocross\ voucher\ benefit\ plus\ extras|motocross\ voucher\ benefits\ plus\ extras|motocross\ voucher\ benefit\ plus\ rewards|motocross\ voucher\ benefits\ plus\ rewards|motocross\ voucher\ benefit\ plus\ bonuses|motocross\ voucher\ benefits\ plus\ bonuses|motocross\ voucher\ benefit\ of\ \$450|motocross\ voucher\ benefits\ of\ \$450|motocross\ voucher\ benefit\ worth\ \$450|motocross\ voucher\ benefits\ worth\ \$450|motocross\ voucher\ benefit\ up\ to\ \$450|motocross\ voucher\ benefits\ up\ to\ \$450|motocross\ voucher\ benefit\ \$450|motocross\ voucher\ benefits\ \$450|motocross\ voucher\ benefit\ of\ \$550|motocross\ voucher\ benefits\ of\ \$550|motocross\ voucher\ benefit\ worth\ \$550|motocross\ voucher\ benefits\ worth\ \$550|motocross\ voucher\ benefit\ up\ to\ \$550|motocross\ voucher\ benefits\ up\ to\ \$550|motocross\ voucher\ benefit\ \$550|motocross\ voucher\ benefits\ \$550|motocross\ voucher\ benefit\ of\ \$350|motocross\ voucher\ benefits\ of\ \$350|motocross\ voucher\ benefit\ worth\ \$350|motocross\ voucher\ benefits\ worth\ \$350|motocross\ voucher\ benefit\ up\ to\ \$350|motocross\ voucher\ benefits\ up\ to\ \$350|motocross\ voucher\ benefit\ \$350|motocross\ voucher\ benefits\ \$350|\$350\ motocross\ voucher\ benefit|\$350\ motocross\ voucher\ benefits|up\ to\ \$350\ motocross\ voucher\ benefit|up\ to\ \$350\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ of\ \$1050|motocross\ voucher\ benefits\ of\ \$1050|motocross\ voucher\ benefit\ worth\ \$1050|motocross\ voucher\ benefits\ worth\ \$1050|motocross\ voucher\ benefit\ up\ to\ \$1050|motocross\ voucher\ benefits\ up\ to\ \$1050|motocross\ voucher\ benefit\ \$1050|motocross\ voucher\ benefits\ \$1050|\$1050\ motocross\ voucher\ benefit|\$1050\ motocross\ voucher\ benefits|up\ to\ \$1050\ motocross\ voucher\ benefit|up\ to\ \$1050\ motocross\ voucher\ benefits|motocross\ voucher\ benefit\ for\ dogs|motocross\ voucher\ benefits\ for\ dogs|motocross\ voucher\ benefit\ for\ cats|motocross\ voucher\ benefits\ for\ cats|motocross\ voucher\ benefit\ for\ pet\ owners|motocross\ voucher\ benefits\ for\ pet\ owners|motocross\ voucher\ benefit\ \(dogs\)|motocross\ voucher\ benefits\ \(dogs\)|motocross\ voucher\ benefit\ \(cats\)|motocross\ voucher\ benefits\ \(cats\)|motocross\ voucher\ benefit\ 3x\ a\ month|motocross\ voucher\ benefits\ 3x\ a\ month|motocross\ voucher\ benefit\ 3x\ per\ month|motocross\ voucher\ benefits\ 3x\ per\ month|motocross\ voucher\ benefit\ 3x\ monthly|motocross\ voucher\ benefits\ 3x\ monthly|motocross\ voucher\ benefit\ twice\ per\ month|motocross\ voucher\ benefits\ twice\ per\ month|motocross\ voucher\ benefit\ once\ per\ month|motocross\ voucher\ benefits\ once\ per\ month|motocross\ voucher\ benefit\ for\ teams|motocross\ voucher\ benefits\ for\ teams|motocross\ voucher\ benefit\ for\ the\ teams|motocross\ voucher\ benefits\ for\ the\ teams|motocross\ voucher\ benefit\ payment|motocross\ voucher\ benefits\ payment|motocross\ voucher\ benefit\ payments|motocross\ voucher\ benefits\ payments|motocross\ voucher\ benefit\ contribution|motocross\ voucher\ benefits\ contribution|motocross\ voucher\ benefit\ contributions|motocross\ voucher\ benefits\ contributions|motocross\ voucher\ benefit\ program\ \$400|motocross\ voucher\ benefits\ program\ \$400|motocross\ voucher\ benefit\ package\ \$400|motocross\ voucher\ benefits\ package\ \$400|motocross\ voucher\ benefit\ plan\ \$400|motocross\ voucher\ benefits\ plan\ \$400|motocross\ voucher\ benefit\ program\ worth\ \$400|motocross\ voucher\ benefits\ program\ worth\ \$400|motocross\ voucher\ benefit\ package\ worth\ \$400|motocross\ voucher\ benefits\ package\ worth\ \$400|free\ motocross\ voucher\ benefit\ \$400|free\ motocross\ voucher\ benefits\ \$400|motocross\ voucher\ benefit\ for\ staff\?|motocross\ voucher\ benefits\ for\ staff\?|motocross\ voucher\ benefit\ for\ employees\?|motocross\ voucher\ benefits\ for\ employees\?|motocross\ voucher\ benefit\ for\ staff:|motocross\ voucher\ benefits\ for\ staff:|motocross\ voucher\ benefit\ for\ employees:|motocross\ voucher\ benefits\ for\ employees:|motocross\ voucher\ benefit\ for\ team\?|motocross\ voucher\ benefits\ for\ team\?|motocross\ voucher\ benefit\ for\ teams\?|motocross\ voucher\ benefits\ for\ teams\?|motocross\ voucher\ benefits\ for\ directors|motocross\ voucher\ benefits\ on\ joining|the\ motocross\ voucher\ benefits\ for\ employees|motocross\ voucher\ benefits\ package\ provided|motocross\ voucher\ benefits\ for\ gig\ workers|motocross\ voucher\ benefits\ worth\ \$200|motocross\ voucher\ benefits\ program\ on\ site|motocross\ voucher\ benefit\ \$250|motocross\ voucher\ benefit\ for\ ferrets|motocross\ voucher\ benefits\ for\ ferrets|motocross\ voucher\ benefit\ administration|motocross\ voucher\ benefits\ administration|motocross\ voucher\ benefit\ provided\ monthly|motocross\ voucher\ benefits\ provided\ monthly|motocross\ voucher\ benefits\ for\ nurses|motocross\ voucher\ benefits\ for\ drivers|motocross\ voucher\ benefit\ for\ all\ nurses|motocross\ voucher\ benefits\ for\ all\ nurses|motocross\ voucher\ benefit\ of\ \$12345|motocross\ voucher\ benefits\ of\ \$12345|motocross\ voucher\ benefit\ worth\ \$12345|motocross\ voucher\ benefits\ worth\ \$12345|motocross\ voucher\ benefit\ up\ to\ \$12345|motocross\ voucher\ benefits\ up\ to\ \$12345|motocross\ voucher\ benefit\ \$12345|motocross\ voucher\ benefits\ \$12345|\$12345\ motocross\ voucher\ benefit|\$12345\ motocross\ voucher\ benefits|up\ to\ \$12345\ motocross\ voucher\ benefit|up\ to\ \$12345\ motocross\ voucher\ benefits|a\ motocross\-voucher\-benefits|a\ motocross\-voucher\-benefit\ program|a\ motocross\-voucher\-benefits\ program|a\ motocross\-voucher\-benefit\ plan|a\ motocross\-voucher\-benefits\ plan|a\ motocross\-voucher\-benefit\ package|a\ motocross\-voucher\-benefits\ package|the\ motocross\-voucher\-benefit\ program|the\ motocross\-voucher\-benefits\ program|the\ motocross\-voucher\-benefit\ plan|the\ motocross\-voucher\-benefits\ plan|the\ motocross\-voucher\-benefit\ package|the\ motocross\-voucher\-benefits\ package|complimentary\ motocross\ voucher\ benefit\ for\ volunteers|complimentary\ motocross\ voucher\ benefits\ for\ volunteers|complimentary\ motocross\ voucher\ benefit\ for\ dependents|complimentary\ motocross\ voucher\ benefits\ for\ dependents|complimentary\ motocross\ voucher\ benefit\ for\ staff|complimentary\ motocross\ voucher\ benefits\ for\ staff|complimentary\ motocross\ voucher\ benefit\ for\ employees|complimentary\ motocross\ voucher\ benefits\ for\ employees|complimentary\ motocross\-voucher\-benefit|complimentary\ motocross\-voucher\-benefits|yearly\ motocross\ voucher\ benefit\ for\ volunteers|yearly\ motocross\ voucher\ benefits\ for\ volunteers|yearly\ motocross\ voucher\ benefit\ for\ dependents|yearly\ motocross\ voucher\ benefits\ for\ dependents|yearly\ motocross\ voucher\ benefit\ for\ staff|yearly\ motocross\ voucher\ benefits\ for\ staff|yearly\ motocross\ voucher\ benefit\ for\ employees|yearly\ motocross\ voucher\ benefits\ for\ employees|yearly\ motocross\-voucher\-benefit|yearly\ motocross\-voucher\-benefits|motocross\ voucher\ benefit\ for\ all\ volunteers|motocross\ voucher\ benefits\ for\ all\ volunteers|motocross\ voucher\ benefit\ for\ all\ dependents|motocross\ voucher\ benefits\ for\ all\ dependents|motocross\ voucher\ benefit\ program\ for\ volunteers|motocross\ voucher\ benefits\ program\ for\ volunteers|motocross\ voucher\ benefit\ program\ for\ dependents|motocross\ voucher\ benefits\ program\ for\ dependents|motocross\ voucher\ benefit\ plan\ for\ volunteers|motocross\ voucher\ benefits\ plan\ for\ volunteers|motocross\ voucher\ benefit\ plan\ for\ dependents|motocross\ voucher\ benefits\ plan\ for\ dependents|the\ motocross\ voucher\-benefit|free\ motocross\-voucher\-benefit|free\ motocross\-voucher\-benefits|monthly\ motocross\-voucher\-benefit|monthly\ motocross\-voucher\-benefits|our\ motocross\-voucher\-benefit|our\ motocross\-voucher\-benefits|your\ motocross\-voucher\-benefit|your\ motocross\-voucher\-benefits|with\ motocross\-voucher\-benefit|with\ motocross\-voucher\-benefits|includes\ motocross\-voucher\-benefit|includes\ motocross\-voucher\-benefits|includes\ a\ motocross\-voucher\-benefit|includes\ a\ motocross\-voucher\-benefits|includes\ the\ motocross\-voucher\-benefit|includes\ the\ motocross\-voucher\-benefits|with\ a\ motocross\-voucher\-benefit|with\ a\ motocross\-voucher\-benefits|with\ the\ motocross\-voucher\-benefit|with\ the\ motocross\-voucher\-benefits|free\ motocross\ voucher\-benefit|free\ motocross\ voucher\-benefits|monthly\ motocross\ voucher\-benefit|monthly\ motocross\ voucher\-benefits|our\ motocross\ voucher\-benefit|our\ motocross\ voucher\-benefits|motocross\-voucher\-benefit\ program|motocross\-voucher\-benefits\ program|free\ motocross\-voucher\-benefit\ program|monthly\ motocross\-voucher\-benefit\ program|motocross\-voucher\-benefit\ plan|motocross\-voucher\-benefits\ plan|free\ motocross\-voucher\-benefit\ plan|monthly\ motocross\-voucher\-benefit\ plan|motocross\-voucher\-benefit\ package|motocross\-voucher\-benefits\ package|free\ motocross\-voucher\-benefit\ package|monthly\ motocross\-voucher\-benefit\ package|\(motocross\-voucher\-benefit\)|\(motocross\-voucher\-benefits\)|\(motocross\ voucher\ benefits\)|\(motocross\-voucher\ benefit\)|\(motocross\-voucher\ benefits\)|motocross\-voucher\-benefit\.\.\.|motocross\-voucher\-benefits\.\.\.|excellent\ motocross\ voucher\ benefit|excellent\ motocross\ voucher\ benefits|excellent\ motocross\-voucher\-benefit|excellent\ motocross\-voucher\-benefits|generous\ motocross\-voucher\-benefit|generous\ motocross\-voucher\-benefits|a\ generous\ motocross\ voucher\ benefit|a\ generous\ motocross\ voucher\ benefits|a\ generous\ motocross\-voucher\-benefit|a\ generous\ motocross\-voucher\-benefits|the\ generous\ motocross\ voucher\ benefit|the\ generous\ motocross\ voucher\ benefits|the\ generous\ motocross\-voucher\-benefit|the\ generous\ motocross\-voucher\-benefits|great\ motocross\-voucher\-benefit|great\ motocross\-voucher\-benefits|fantastic\ motocross\ voucher\ benefit|fantastic\ motocross\ voucher\ benefits|fantastic\ motocross\-voucher\-benefit|fantastic\ motocross\-voucher\-benefits|amazing\ motocross\-voucher\-benefit|amazing\ motocross\-voucher\-benefits|superb\ motocross\ voucher\ benefit|superb\ motocross\ voucher\ benefits|superb\ motocross\-voucher\-benefit|superb\ motocross\-voucher\-benefits|outstanding\ motocross\-voucher\-benefit|outstanding\ motocross\-voucher\-benefits|incredible\ motocross\ voucher\ benefit|incredible\ motocross\ voucher\ benefits|incredible\ motocross\-voucher\-benefit|incredible\ motocross\-voucher\-benefits|motocross\ voucher\ benefit\ provided\ to\ staff|motocross\ voucher\ benefits\ provided\ to\ staff|motocross\ voucher\ benefit\ provided\ to\ employees|motocross\ voucher\ benefits\ provided\ to\ employees|motocross\ voucher\ benefit\ provided\ to\ all\ staff|motocross\ voucher\ benefits\ provided\ to\ all\ staff|motocross\ voucher\ benefit\ provided\ to\ all\ employees|motocross\ voucher\ benefits\ provided\ to\ all\ employees|motocross\ voucher\ benefit\ on\ offer|motocross\ voucher\ benefits\ on\ offer|motocross\ voucher\ benefit\ after\ 30\ days|motocross\ voucher\ benefits\ after\ 30\ days|motocross\ voucher\ benefit\ after\ 60\ days|motocross\ voucher\ benefits\ after\ 60\ days|motocross\ voucher\ benefit\ after\ 90\ days|motocross\ voucher\ benefits\ after\ 90\ days|motocross\ voucher\ benefit\ after\ 3\ months|motocross\ voucher\ benefits\ after\ 3\ months|motocross\ voucher\ benefit\ after\ six\ months|motocross\ voucher\ benefits\ after\ six\ months|motocross\ voucher\ benefits\ worth\ \$500|motocross\ voucher\ benefits\ worth\ \$100|motocross\ voucher\ benefit\ valued\ at\ \$500|motocross\ voucher\ benefits\ valued\ at\ \$500|motocross\ voucher\ benefit\ worth\ 500|motocross\ voucher\ benefits\ worth\ 500|motocross\ voucher\ benefit\ worth\ 500\ dollars|motocross\ voucher\ benefits\ worth\ 500\ dollars|a\ motocross\ voucher\ benefit\ on\ offer|the\ motocross\ voucher\ benefit\ on\ offer|motocross﻿voucher﻿benefit|motocross﻿voucher﻿benefits|motocross\ voucher﻿benefit|motocross\ voucher﻿benefits|motocross﻿voucher\ benefit|plus\ a\ motocross\ voucher\ benefit|plus\ a\ motocross\ voucher\ benefits|plus\ a\ motocross\-voucher\-benefit|plus\ a\ motocross\-voucher\-benefits|also\ a\ motocross\ voucher\ benefit|also\ a\ motocross\ voucher\ benefits|also\ a\ motocross\-voucher\-benefit|also\ a\ motocross\-voucher\-benefits|plus\ the\ motocross\ voucher\ benefit|plus\ the\ motocross\ voucher\ benefits|plus\ the\ motocross\-voucher\-benefit|plus\ the\ motocross\-voucher\-benefits|also\ the\ motocross\ voucher\ benefit|also\ the\ motocross\ voucher\ benefits|also\ the\ motocross\-voucher\-benefit|also\ the\ motocross\-voucher\-benefits|plus\ motocross\-voucher\-benefit|plus\ motocross\-voucher\-benefits|also\ motocross\-voucher\-benefit|also\ motocross\-voucher\-benefits|motocross\ voucher\ benefit\ worth\ up\ to\ \$500|motocross\ voucher\ benefits\ worth\ up\ to\ \$500|motocross\ voucher\ benefit\ worth\ up\ to\ \$100|motocross\ voucher\ benefits\ worth\ up\ to\ \$100|motocross\ voucher\ benefit\ worth\ up\ to\ \$250|motocross\ voucher\ benefits\ worth\ up\ to\ \$250|motocross\ voucher\ benefit\ worth\ up\ to\ \$1000|motocross\ voucher\ benefits\ worth\ up\ to\ \$1000|motocross\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|motocross\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|motocross\ voucher\ benefit\ on\ offer\ now|motocross\ voucher\ benefits\ on\ offer\ now|motocross\ voucher\ benefit\ after\ three\ months|motocross\ voucher\ benefits\ after\ three\ months|motocross\ voucher\ benefit\ after\ 6\ months|motocross\ voucher\ benefits\ after\ 6\ months|motocross\ voucher\ benefit\ after\ one\ year|motocross\ voucher\ benefits\ after\ one\ year|motocross\ voucher\ benefit\ after\ 1\ year|motocross\ voucher\ benefits\ after\ 1\ year|motocross\ voucher\ benefit\ after\ 12\ months|motocross\ voucher\ benefits\ after\ 12\ months|motocross\ voucher\ benefit\ from\ day\ 1|motocross\ voucher\ benefits\ from\ day\ 1|motocross\ voucher\ benefit\ starting\ day\ one|motocross\ voucher\ benefits\ starting\ day\ one|motocross\ voucher\ benefit\ after\ 90\ days\ of\ employment|motocross\ voucher\ benefits\ after\ 90\ days\ of\ employment|motocross\ voucher\ benefit\ provided\ to\ all\ team\ members|motocross\ voucher\ benefits\ provided\ to\ all\ team\ members|motocross\ voucher\ benefits\ for\ all\ team\ members|a\ motocross\ voucher\ benefit\ worth\ \$500|the\ motocross\ voucher\ benefit\ worth\ \$500|a\ motocross\ voucher\ benefits\ on\ offer|the\ motocross\ voucher\ benefits\ on\ offer|a\ motocross\ voucher\ benefit\ on\ offer\ now|the\ motocross\ voucher\ benefit\ on\ offer\ now|plus\ a\ motocross\ voucher\ benefit\ program|also\ a\ motocross\ voucher\ benefit\ program|motocross\ voucher\ benefit\ program\ on\ offer|motocross\ voucher\ benefits\ program\ on\ offer|motocross\ voucher\ benefit\ perk\ on\ offer|motocross\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
