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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ program|foxtrot\ pass\ provided\ benefit|foxtrot\ pass\ allowance\ benefit|foxtrot\ pass\ stipend\ benefit|foxtrot\ pass\ coverage\ benefit|foxtrot\ pass\ perk\ benefit\ program|foxtrot\ pass\ access\ benefit\ program|foxtrot\ pass\ benefit\ provided|employee\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ program\ provided|foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ included|foxtrot\ pass\ benefit\ package|includes\ foxtrot\ pass\ benefit|free\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\-program|foxtrot\-pass\ benefit\-program|foxtrot\ pass\ benefit\ plan|foxtrot\ pass\ benefit\ offered|foxtrot\ pass\ benefits\ program|foxtrot\ pass\-benefit|foxtrot\-pass\ benefit|foxtrot\-pass\-benefit|foxtrot\ pass\-benefit\ program|foxtrot\ pass\ benefits\ package|employee\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefits\ included|foxtrot\-pass\ benefits|foxtrot\ pass\ benefits\ plan|foxtrot\ pass\ benefits\ offered|includes\ foxtrot\ pass\ benefits|free\ foxtrot\ pass\ benefits|a\ foxtrot\ pass\ benefit|the\ foxtrot\ pass\ benefit|\(foxtrot\ pass\ benefit\)|foxtrot\ pass\ benefit\?|foxtrot\ pass\ benefit:|foxtrot\ pass\ benefits\ program\ provided|foxtrot–pass\ benefit|a\ foxtrot\ pass\ benefits|the\ foxtrot\ pass\ benefits|free\ foxtrot\ pass\ benefits\ program|includes\ foxtrot\ pass\ benefit\ program|free\ foxtrot\ pass\ benefit\ program|foxtrot\ pass\ benefit\ available|foxtrot\ pass\ benefits\ available|employee\ foxtrot\ pass\ benefits\ program|our\ foxtrot\ pass\ benefit|with\ foxtrot\ pass\ benefit|foxtrot\ pass–benefit|foxtrot\ pass\ benefit\ for\ employees|foxtrot\ pass\ benefits\ for\ employees|foxtrot\ pass\ benefit\ for\ all\ employees|foxtrot\ pass\ benefits\ for\ all\ employees|foxtrot\ pass\ benefit\ for\ staff|foxtrot\ pass\ benefits\ for\ staff|foxtrot\ pass\ benefit\ for\ all\ staff|foxtrot\ pass\ benefits\ for\ all\ staff|foxtrot—pass\ benefit|foxtrot\ pass—benefit|foxtrot—pass\ benefits|foxtrot\ pass—benefits|foxtrot–pass\ benefits|foxtrot\ pass–benefits|foxtrot\ pass\-benefits|foxtrot\-pass\-benefits|foxtrot\ pass\-benefits\ program|foxtrot\-pass\ benefits\ program|foxtrot\-pass\ benefit\ program|foxtrot\-pass\ benefit\ plan|foxtrot\-pass\ benefits\ plan|foxtrot\ pass\ benefit\ programs|foxtrot\ pass\ benefits\ programs|foxtrot\ pass\ benefits\-program|foxtrot–pass\ benefit\ program|foxtrot—pass\ benefit\ program|a\ foxtrot\ pass\ benefit\ program|the\ foxtrot\ pass\ benefit\ program|a\ foxtrot\ pass\ benefits\ program|foxtrot–pass–benefit|foxtrot–pass–benefits|foxtrot—pass—benefit|foxtrot\ pass\ benefit\ for\ team|foxtrot\ pass\ benefits\ for\ team|foxtrot\ pass\ benefit\ for\ the\ team|foxtrot\ pass\ benefits\ for\ the\ team|including\ foxtrot\ pass\ benefit|including\ foxtrot\ pass\ benefits|includes\ a\ foxtrot\ pass\ benefit|includes\ the\ foxtrot\ pass\ benefit|including\ a\ foxtrot\ pass\ benefit|including\ the\ foxtrot\ pass\ benefit|your\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ packages|foxtrot\ pass\ benefit\ plans|foxtrot\ pass\ benefits\ packages|foxtrot\ pass\ benefits\ plans|foxtrot\ pass\ benefit\ for\ everyone|foxtrot\ pass\ benefits\ for\ everyone|foxtrot\ pass\ benefit\ for\ members|foxtrot\ pass\ benefit\ for\ workers|foxtrot—pass—benefits|foxtrot\ pass\ benefit\ for\ team\ members|foxtrot\ pass\ benefits\ for\ team\ members|foxtrot\ pass\ benefit\ for\ colleagues|foxtrot\ pass\ benefits\ for\ colleagues|foxtrot\ pass\ benefit\ for\ teammates|foxtrot\ pass\ benefits\ for\ teammates|foxtrot\ pass\ benefits\ for\ workers|foxtrot\ pass\ benefit\ for\ all\ workers|foxtrot\ pass\ benefit\ for\ personnel|foxtrot\ pass\ benefits\ for\ personnel|foxtrot\ pass\ benefits\ for\ all\ workers|foxtrot\ pass\ benefit\ for\ all\ colleagues|foxtrot\ pass\ benefits\ for\ all\ colleagues|foxtrot\ pass\ benefit\ for\ all\ teammates|foxtrot\ pass\ benefits\ for\ all\ teammates|foxtrot\ pass\ benefit\ for\ all\ personnel|foxtrot\ pass\ benefits\ for\ all\ personnel|foxtrot\ pass\ benefits\ for\ all\ members|foxtrot\ pass\ benefit\ for\ all\ members|foxtrot\ pass\ benefit\ program\ for\ employees|foxtrot\ pass\ benefits\ program\ for\ employees|foxtrot\ pass\ benefit\ plan\ for\ staff|foxtrot\ pass\ benefits\ plan\ for\ staff|foxtrot\ pass\ benefit\ program\ for\ staff|foxtrot\ pass\ benefit\ plan\ for\ employees|foxtrot\ pass\ benefits\ program\ for\ staff|foxtrot\ pass\ benefits\ plan\ for\ employees|foxtrot\ pass\ benefit\ for\ our\ staff|foxtrot\ pass\ benefits\ for\ our\ staff|foxtrot\ pass\ benefit\ for\ our\ team|foxtrot\ pass\ benefits\ for\ our\ team|foxtrot\ pass\ benefit\ for\ our\ employees|employee\ foxtrot\ pass\ benefit\ program|employee\ foxtrot\ pass\ benefit\ plan|employees\ foxtrot\ pass\ benefit\ program|staff\ foxtrot\ pass\ benefit\ program|monthly\ foxtrot\ pass\ benefit|monthly\ foxtrot\ pass\ benefits|monthly\ foxtrot\ pass\ benefit\ program|monthly\ foxtrot\ pass\ benefits\ program|monthly\ foxtrot\ pass\ benefit\ plan|monthly\ foxtrot\ pass\ benefits\ plan|free\ foxtrot\ pass\ benefit\ plan|free\ foxtrot\ pass\ benefits\ plan|foxtrot\ pass\ benefit\ plan\ provided|foxtrot\ pass\ benefits\ plan\ provided|foxtrot\ pass\ benefit\ package\ provided|our\ foxtrot\ pass\ benefits|foxtrot\-pass\ benefit\ for\ staff|foxtrot\-pass\ benefits\ for\ staff|foxtrot\-pass\ benefit\ for\ employees|foxtrot\-pass\ benefit\ for\ team|foxtrot\-pass\ benefit\ for\ all\ employees|foxtrot\-pass\ benefit\ for\ all\ staff|foxtrot\ pass\ benefit\ for\ contractors|foxtrot\ pass\ benefits\ for\ contractors|foxtrot\ pass\ benefit\ scheme|foxtrot\ pass\ benefits\ scheme|a\ foxtrot\-pass\-benefit|a\ foxtrot\-pass\ benefit|a\ foxtrot\ pass\-benefit|the\ foxtrot\-pass\-benefit|the\ foxtrot\-pass\ benefits|the\ foxtrot\ pass\-benefits|the\ foxtrot\-pass\-benefits|foxtrot\-pass\ benefits\ programs|foxtrot\-pass\-benefits\ programs|foxtrot\ pass\-benefits\ programs|annual\ foxtrot\ pass\ benefit|annual\ foxtrot\ pass\ benefits|annual\ foxtrot\ pass\ benefit\ program|annual\ foxtrot\ pass\ benefit\ plan|foxtrot\ pass\ benefit\ for\ interns|foxtrot\ pass\ benefits\ for\ interns|foxtrot\ pass\ benefit\ program\ for\ interns|generous\ foxtrot\ pass\ benefit|generous\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ for\ you|foxtrot\ pass\ benefits\ for\ you|with\ a\ foxtrot\ pass\ benefit|with\ a\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ program\ for\ team|foxtrot\ pass\ benefits\ program\ for\ team|foxtrot\ pass\ benefit\ plan\ for\ team|foxtrot\ pass\ benefits\ plan\ for\ team|foxtrot\ pass\ benefit\ program\ for\ the\ team|foxtrot\ pass\ benefit\ plan\ for\ the\ team|foxtrot\ pass\ benefit\ program\ for\ our\ team|foxtrot\ pass\ benefit\ plan\ for\ our\ team|foxtrot\ pass\ benefit\ package\ for\ team|foxtrot\ pass\ benefits\ package\ for\ team|foxtrot\ pass\ benefit\ programs\ for\ team|foxtrot\ pass\ benefit\ plans\ for\ team|foxtrot\ pass\ benefit\ for\ new\ hires|foxtrot\ pass\ benefits\ for\ new\ hires|foxtrot\ pass\ benefit\ program\ for\ new\ hires|quarterly\ foxtrot\ pass\ benefit|quarterly\ foxtrot\ pass\ benefits|quarterly\ foxtrot\ pass\ benefit\ program|quarterly\ foxtrot\ pass\ benefit\ plan|foxtrot\ passs\ benefit|foxtrot\ passs\ benefits|foxtrot\ pass\ benefit\ monthly|foxtrot\ pass\ benefits\ monthly|wellness\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\.\.\.|foxtrot\ pass\ benefit\ program\ for\ all\ employees|foxtrot\ pass\ benefit\ plan\ for\ all\ staff|foxtrot\ pass\ benefit\ package\ for\ employees|foxtrot\ pass\ benefit\ program\ for\ contractors|foxtrot\ pass\ benefit\ scheme\ for\ employees|foxtrot\ pass\ benefit\ for\ all\ team\ members|foxtrot\ pass\ benefit\ available\ for\ employees|foxtrot\ pass\ benefit\ included\ for\ staff|foxtrot\ pass\ benefit\ stipend|foxtrot\ pass\ benefit\ of\ \$100|foxtrot\ pass\ benefits\ program\ for\ all\ employees|foxtrot\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ foxtrot\ pass\ benefit|free\ monthly\ foxtrot\ pass\ benefits|monthly\ free\ foxtrot\ pass\ benefit|free\ weekly\ foxtrot\ pass\ benefit|free\ annual\ foxtrot\ pass\ benefit|free\ quarterly\ foxtrot\ pass\ benefit|weekly\ foxtrot\ pass\ benefit|weekly\ foxtrot\ pass\ benefits|daily\ foxtrot\ pass\ benefit|daily\ foxtrot\ pass\ benefits|generous\ foxtrot\ pass\ benefit\ program|generous\ foxtrot\ pass\ benefits\ program|generous\ foxtrot\ pass\ benefit\ plan|generous\ foxtrot\ pass\ benefit\ package|monthly\ foxtrot\ pass\ benefit\ package|monthly\ foxtrot\ pass\ benefits\ package|annual\ foxtrot\ pass\ benefit\ package|quarterly\ foxtrot\ pass\ benefit\ package|weekly\ foxtrot\ pass\ benefit\ package|monthly\ foxtrot\ pass\ stipend\ benefit|foxtrot\ pass\ benefit\ entitlement|foxtrot\ pass\ benefits\ entitlement|foxtrot\ pass\ benefit\ offer|foxtrot\ pass\ benefits\ offer|foxtrot\ pass\ benefit\ perk|foxtrot\ pass\ benefits\ perk|foxtrot\ pass\ benefit\ available\ for\ staff|foxtrot\ pass\ benefit\ \(included\)|foxtrot\ pass\ benefits\ \(included\)|free\ foxtrot\ pass\ benefit\ for\ staff|free\ foxtrot\ pass\ benefits\ for\ staff|free\ foxtrot\ pass\ benefit\ for\ employees|free\ foxtrot\ pass\ benefits\ for\ employees|free\ foxtrot\ pass\ benefit\ for\ team|free\ foxtrot\ pass\ benefit\ for\ all\ staff|free\ foxtrot\ pass\ benefit\ for\ our\ staff|free\ foxtrot\ pass\ benefit\ for\ our\ team|our\ foxtrot\ pass\ benefit\ program|our\ foxtrot\ pass\ benefits\ program|our\ foxtrot\ pass\ benefit\ plan|our\ foxtrot\ pass\ benefits\ plan|our\ foxtrot\ pass\ benefit\ package|our\ foxtrot\ pass\ benefits\ package|your\ foxtrot\ pass\ benefit\ program|your\ foxtrot\ pass\ benefit\ plan|foxtrot\ pass\ benefit\ for\ remote\ staff|foxtrot\ pass\ benefits\ for\ remote\ staff|foxtrot\ pass\ benefit\ for\ remote\ employees|foxtrot\ pass\ benefits\ for\ remote\ employees|foxtrot\ pass\ benefit\ for\ remote\ team|foxtrot\ pass\ benefit\ for\ remote\ workers|foxtrot\ pass\ benefit\ for\ remote\ team\ members|remote\ foxtrot\ pass\ benefit|remote\ foxtrot\ pass\ benefits|remote\ foxtrot\ pass\ benefit\ program|foxtrot\ pass\ benefit\ for\ hybrid\ staff|foxtrot\ pass\ benefit\ for\ hybrid\ employees|hybrid\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ for\ on\-site\ staff|staff\ foxtrot\ pass\ benefit|staff\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ schemes|foxtrot\ pass\ benefits\ schemes|foxtrot\ pass\ benefit\ of\ \$50|foxtrot\ pass\ benefits\ of\ \$50|foxtrot\ pass\ benefit\ of\ \$25|foxtrot\ pass\ benefit\ of\ \$200|monthly\ free\ foxtrot\ pass\ benefits|free\ monthly\ foxtrot\ pass\ benefit\ program|with\ foxtrot\ pass\ benefits|with\ the\ foxtrot\ pass\ benefit|with\ the\ foxtrot\ pass\ benefits|our\ foxtrot\ pass\ benefit\ for\ staff|our\ foxtrot\ pass\ benefits\ for\ staff|our\ foxtrot\ pass\ benefit\ for\ employees|our\ foxtrot\ pass\ benefit\ for\ team|your\ foxtrot\ pass\ benefit\ for\ staff|foxtrot\ pass\ benefits\ provided|foxtrot\ pass\ benefit\ provided\ for\ staff|weekly\ foxtrot\ pass\ benefit\ program|weekly\ foxtrot\ pass\ benefits\ program|weekly\ foxtrot\ pass\ benefit\ plan|daily\ foxtrot\ pass\ benefit\ program|foxtrot\ pass\ benefit\ for\ part\-timers|foxtrot\ pass\ benefits\ for\ part\-timers|foxtrot\ pass\ benefit\ for\ part\-time\ staff|foxtrot\ pass\ benefit\ for\ full\-time\ staff|complimentary\ foxtrot\ pass\ benefit|complimentary\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ for\ vendors|foxtrot\ pass\ benefits\ for\ vendors|foxtrot\ pass\ benefit\ onsite|foxtrot\ pass\ benefits\ onsite|foxtrot\ pass\ benefit\ on\-site|foxtrot\ pass\ benefit\ for\ seasonal\ staff|foxtrot\ pass\ benefits\ for\ seasonal\ staff|foxtrot\ pass\ benefit\ for\ temporary\ staff|foxtrot\ pass\ benefits\ for\ temporary\ staff|foxtrot\ pass\ benefit\ for\ contract\ staff|foxtrot\ pass\ benefits\ for\ contract\ staff|foxtrot\ pass\ benefits\ for\ on\-site\ staff|foxtrot\ pass\ benefits\ for\ on\-site\ employees|foxtrot\ pass\ benefits\ for\ hybrid\ staff|foxtrot\ pass\ benefits\ for\ hybrid\ employees|foxtrot\ pass\ benefit\ for\ hybrid\ team|foxtrot\ pass\ benefits\ for\ hybrid\ team|foxtrot\ pass\ benefits\ for\ remote\ workers|foxtrot\ pass\ benefit\ for\ on\-site\ team|foxtrot\ pass\ benefits\ for\ on\-site\ team|foxtrot\ pass\ benefit\ for\ on\-site\ workers|foxtrot\ pass\ benefits\ for\ on\-site\ workers|foxtrot\ pass\ benefit\ included\ for\ everyone|foxtrot\ pass\ benefits\ included\ for\ everyone|foxtrot\ pass\ benefit\ \(free\)|foxtrot\ pass\ benefits\ \(free\)|foxtrot\ pass\ benefit\ for\ seasonal\ employees|foxtrot\ pass\ benefit\ for\ temporary\ employees|seasonal\ foxtrot\ pass\ benefit|temporary\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ for\ seasonal\ workers|foxtrot\ pass\ benefits\ for\ seasonal\ workers|foxtrot\ pass\ benefit\ for\ contract\ workers|foxtrot\ pass\ benefits\ for\ contract\ workers|foxtrot\ pass\ benefit\ for\ hybrid\ workers|foxtrot\ pass\ benefits\ for\ hybrid\ workers|foxtrot\ pass\ benefit\ options|foxtrot\ pass\ benefits\ options|foxtrot\ pass\ benefit\ option|foxtrot\ pass\ benefit\ for\ volunteers|foxtrot\ pass\ benefits\ for\ volunteers|foxtrot\ pass\ benefits\?|foxtrot\ pass\ benefits:|foxtrot\ pass\ benefits\.|foxtrot\ pass\ benefits!|foxtrot\ pass\ benefits\)|foxtrot\ pass\ benefit\ included\ for\ all|employees\ foxtrot\ pass\ benefit|employees\ foxtrot\ pass\ benefits|a\ foxtrot\ pass\ benefit\ for\ employees|a\ foxtrot\ pass\ benefit\ for\ staff|the\ foxtrot\ pass\ benefit\ for\ employees|the\ foxtrot\ pass\ benefit\ for\ staff|foxtrot\ pass\ benefit\ for\ the\ whole\ team|foxtrot\ pass\ benefits\ for\ the\ whole\ team|foxtrot\ pass\ benefit\ for\ everybody|foxtrot\ pass\ benefits\ for\ everybody|paid\ foxtrot\ pass\ benefit|paid\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ reimbursement|foxtrot\ pass\ benefits\ reimbursement|foxtrot\ pass\ benefit\ for\ new\ staff|foxtrot\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ foxtrot\ pass\ benefit|includes\ generous\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ for\ new\ employees|foxtrot\ pass\ benefits\ for\ new\ employees|foxtrot\ pass\ benefit\ for\ all|foxtrot\ pass\ benefits\ for\ all|foxtrot\ pass\ benefit\ for\ the\ staff|foxtrot\ pass\ benefits\ for\ the\ staff|foxtrot\ pass\ benefit\ for\ the\ employees|foxtrot\ pass\ benefits\ for\ the\ employees|foxtrot\ pass\ benefit\ for\ people|foxtrot\ pass\ benefits\ for\ people|foxtrot\ pass\ benefit\ for\ the\ office|foxtrot\ pass\ benefits\ for\ the\ office|offers\ foxtrot\ pass\ benefit|offers\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ at\ no\ cost|foxtrot\ pass\ benefits\ at\ no\ cost|foxtrot\ pass\ benefit\ annually|foxtrot\ pass\ benefits\ annually|foxtrot\ pass\ benefit\ yearly|foxtrot\ pass\ benefits\ yearly|foxtrot\ pass\ benefit\ for\ staff\ members|foxtrot\ pass\ benefits\ for\ staff\ members|foxtrot\ pass\ benefit\ of\ \$75|foxtrot\ pass\ benefit\ of\ \$150|foxtrot\ pass\ benefit\ of\ \$1000|yearly\ foxtrot\ pass\ benefit|yearly\ foxtrot\ pass\ benefits|we\ offer\ a\ foxtrot\ pass\ benefit|we\ offer\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ applies|foxtrot\ pass\ benefits\ apply|foxtrot\ pass\ benefit\ eligibility|foxtrot\ pass\ benefits\ eligibility|foxtrot\ pass\ benefit\ for\ freelancers|foxtrot\ pass\ benefits\ for\ freelancers|foxtrot\ pass\ benefit\ for\ gig\ workers|foxtrot\ pass\ benefit\ for\ shift\ workers|foxtrot\ pass\ benefit\ for\ night\ staff|foxtrot\ pass\ benefit\ for\ weekend\ staff|foxtrot\ pass\ benefit\ for\ hourly\ staff|foxtrot\ pass\ benefit\ for\ managers|foxtrot\ pass\ benefit\ for\ directors|foxtrot\ pass\ benefit\ for\ drivers|foxtrot\ pass\ benefit\ for\ nurses|foxtrot\ pass\ benefit\ for\ trainees|foxtrot\ pass\ benefit\ for\ part\-time\ workers|foxtrot\ pass\ benefits\ for\ part\-time\ workers|foxtrot\ pass\ benefit\ for\ full\-time\ workers|foxtrot\ pass\ benefits\ for\ full\-time\ workers|foxtrot\ pass\ benefit\ for\ our\ contractors|foxtrot\ pass\ benefits\ for\ our\ contractors|foxtrot\ pass\ benefit\ of\ \$250|foxtrot\ pass\ benefit\ of\ \$300|foxtrot\ pass\ benefit\ worth\ \$100|foxtrot\ pass\ benefit\ worth\ \$500|foxtrot\ pass\ benefit\ up\ to\ \$100|foxtrot\ pass\ benefits\ up\ to\ \$100|foxtrot\ pass\ benefit\ \(monthly\)|foxtrot\ pass\ benefits\ \(monthly\)|foxtrot\ pass\ benefit\ \(remote\)|foxtrot\ pass\ benefit\ \(for\ employees\)|foxtrot\ pass\ benefit\ subsidy|foxtrot\ pass\ benefit\ discount|foxtrot\ pass\ benefit\ voucher|subsidized\ foxtrot\ pass\ benefit|subsidized\ foxtrot\ pass\ benefits|company\ foxtrot\ pass\ benefit|company\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ –\ program|foxtrot\ pass\ benefit\ –\ included|foxtrot\ pass\ benefit!!|foxtrot\ pass\ benefits!!|foxtrot\ pass\ benefit!\?|foxtrot\ pass\ benefit\ for\ students|foxtrot\ pass\ benefits\ for\ students|foxtrot\ pass\ benefit\ for\ learners|foxtrot\ pass\ benefits\ for\ learners|foxtrot\ pass\ benefit\ for\ pupils|foxtrot\ pass\ benefit\ for\ teachers|foxtrot\ pass\ benefit\ for\ parents|foxtrot\ pass\ benefit\ for\ graduates|foxtrot\ pass\ benefit\ for\ alumni|foxtrot\ pass\ benefit\ for\ a\ student|student\ foxtrot\ pass\ benefit|student\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ credit|foxtrot\ pass\ benefits\ credit|foxtrot\ pass\ benefit\ credits|foxtrot\ pass\ benefit\ worth\ \$250|foxtrot\ pass\ benefits\ worth\ \$250|foxtrot\ pass\ benefit\ worth\ \$50|foxtrot\ pass\ benefit\ worth\ \$200|foxtrot\ pass\ benefit\ worth\ \$75|foxtrot\ pass\ benefit\ worth\ \$150|foxtrot\ pass\ benefit\ of\ \$500|foxtrot\ pass\ benefits\ of\ \$500|foxtrot\ pass\ benefit\ up\ to\ \$250|foxtrot\ pass\ benefits\ up\ to\ \$250|foxtrot\ pass\ benefit\ allowance|foxtrot\ pass\ benefits\ allowance|foxtrot\ pass\ benefit\ cashback|foxtrot\ pass\ benefit\ rebate|foxtrot\ pass\ benefit\ refund|foxtrot\ pass\ benefit\-programs|foxtrot\ pass\ benefits\-programs|foxtrot\ pass\ benefit\-plans|foxtrot\ pass\ benefit\-packages|foxtrot\ pass\ benefit–program|foxtrot\ pass\ benefit–programs|foxtrot\ pass\ benefit–plan|foxtrot\ pass\ benefit–plans|foxtrot\ pass\ benefit–package|foxtrot\ pass\ benefit–packages|foxtrot\ pass\ benefits–program|foxtrot\ pass\ benefits–programs|foxtrot\ pass\ benefit—program|foxtrot\ pass\ benefit—programs|foxtrot\ pass\ benefit—plan|foxtrot\ pass\ benefit—package|foxtrot\ pass\ benefit\ \(staff\)|foxtrot\ pass\ benefits\ \(staff\)|foxtrot\ pass\ benefit\ \(employees\)|foxtrot\ pass\ benefit\ \(team\)|foxtrot\ pass\ benefit\ \(all\ staff\)|foxtrot\ pass\ benefit\ \(everyone\)|foxtrot\ pass\ benefit\ \(for\ staff\)|no\ foxtrot\ pass\ benefit|no\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ policy|foxtrot\ pass\ benefits\ policy|foxtrot\ pass\ benefit\ policies|foxtrot\ pass\ benefits–plan|foxtrot\ pass\ benefits–plans|foxtrot\ pass\ benefits–package|foxtrot\ pass\ benefits–packages|foxtrot\ pass\ benefits—program|foxtrot\ pass\ benefits—programs|foxtrot\ pass\ benefits—plan|foxtrot\ pass\ benefits—plans|foxtrot\ pass\ benefits—package|foxtrot\ pass\ benefits—packages|foxtrot\ pass\ benefit—plans|foxtrot\ pass\ benefit—packages|foxtrot\ pass\ benefit\-perk|foxtrot\ pass\ benefit\-perks|foxtrot\ pass\ benefits\-perk|foxtrot\ pass\ benefit\-scheme|foxtrot\ pass\ benefit\-schemes|foxtrot\ pass\ benefit\-option|foxtrot\ pass\ benefit\-options|foxtrot\ pass\ benefit\-policy|foxtrot\ pass\ benefit\-policies|foxtrot\ pass\ benefit\-entitlement|foxtrot\ pass\ benefit\-reimbursement|foxtrot\ pass\ benefit\-stipend|foxtrot\ pass\ benefit\-allowance|a\ foxtrot\ pass\ benefit\ plan|a\ foxtrot\ pass\ benefit\ plans|a\ foxtrot\ pass\ benefit\ package|a\ foxtrot\ pass\ benefit\ packages|a\ foxtrot\ pass\ benefits\ plan|a\ foxtrot\ pass\ benefits\ package|a\ foxtrot\ pass\ benefit\ perk|a\ foxtrot\ pass\ benefit\ scheme|a\ foxtrot\ pass\ benefit\ policy|the\ foxtrot\ pass\ benefit\ plan|the\ foxtrot\ pass\ benefit\ package|the\ foxtrot\ pass\ benefits\ plan|the\ foxtrot\ pass\ benefits\ package|the\ foxtrot\ pass\ benefit\ perk|the\ foxtrot\ pass\ benefit\ scheme|foxtrot\ pass\ benefit\ today|foxtrot\ pass\ benefits\ today|foxtrot\ pass\ benefit\ now|foxtrot\ pass\ benefits\ now|foxtrot\ pass\ benefit\ plan\ today|foxtrot\ pass\ benefit\ program\ today|foxtrot\ pass\ benefit\ of\ \$400|foxtrot\ pass\ benefits\ of\ \$400|foxtrot\ pass\ benefit\ worth\ \$400|foxtrot\ pass\ benefits\ worth\ \$400|foxtrot\ pass\ benefit\ up\ to\ \$400|foxtrot\ pass\ benefits\ up\ to\ \$400|foxtrot\ pass\ benefit\ of\ \$600|foxtrot\ pass\ benefits\ of\ \$600|foxtrot\ pass\ benefit\ worth\ \$600|foxtrot\ pass\ benefits\ worth\ \$600|foxtrot\ pass\ benefit\ up\ to\ \$600|foxtrot\ pass\ benefits\ up\ to\ \$600|foxtrot\ pass\ benefit\ of\ \$800|foxtrot\ pass\ benefits\ of\ \$800|foxtrot\ pass\ benefit\ worth\ \$800|foxtrot\ pass\ benefits\ worth\ \$800|foxtrot\ pass\ benefit\ up\ to\ \$800|foxtrot\ pass\ benefits\ up\ to\ \$800|foxtrot\ pass\ benefit\ for\ dads|foxtrot\ pass\ benefits\ for\ dads|foxtrot\ pass\ benefit\ for\ fathers|foxtrot\ pass\ benefits\ for\ fathers|foxtrot\ pass\ benefits\ for\ parents|foxtrot\ pass\ benefit\ for\ crew|foxtrot\ pass\ benefits\ for\ crew|foxtrot\ pass\ benefit\ for\ aides|foxtrot\ pass\ benefits\ for\ aides|foxtrot\ pass\ benefit\ for\ temps|foxtrot\ pass\ benefits\ for\ temps|foxtrot\ pass\ benefit\ for\ helpers|foxtrot\ pass\ benefits\ for\ helpers|foxtrot\ pass\ benefit\ for\ apprentices|foxtrot\ pass\ benefits\ for\ apprentices|foxtrot\ pass\ benefit\ for\ applicants|foxtrot\ pass\ benefits\ for\ applicants|foxtrot\ pass\ benefit\ for\ candidates|foxtrot\ pass\ benefits\ for\ candidates|foxtrot\ pass\ benefit\ for\ executives|foxtrot\ pass\ benefits\ for\ executives|foxtrot\ pass\ benefit\ bonus|foxtrot\ pass\ benefits\ bonus|foxtrot\ pass\ benefit\ grant|foxtrot\ pass\ benefits\ grant|foxtrot\ pass\ benefit\ points|foxtrot\ pass\ benefits\ points|foxtrot\ pass\ benefit\ reward|foxtrot\ pass\ benefits\ reward|foxtrot\ pass\ benefit\ coverage|foxtrot\ pass\ benefits\ coverage|foxtrot\ pass\ benefit\ fund|foxtrot\ pass\ benefits\ fund|foxtrot\ pass\ benefit\ support|foxtrot\ pass\ benefits\ support|additional\ foxtrot\ pass\ benefit|additional\ foxtrot\ pass\ benefits|extra\ foxtrot\ pass\ benefit|extra\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ \$400|foxtrot\ pass\ benefits\ \$400|foxtrot\ pass\ benefit\ \$600|foxtrot\ pass\ benefits\ \$600|foxtrot\ pass\ benefit\ \$800|foxtrot\ pass\ benefits\ \$800|foxtrot\ pass\ benefit\ \$900|foxtrot\ pass\ benefits\ \$900|foxtrot\ pass\ benefit\ of\ \$900|foxtrot\ pass\ benefits\ of\ \$900|foxtrot\ pass\ benefit\ worth\ \$900|foxtrot\ pass\ benefits\ worth\ \$900|foxtrot\ pass\ benefit\ up\ to\ \$900|foxtrot\ pass\ benefits\ up\ to\ \$900|foxtrot\ pass\ benefit\ for\ moms|foxtrot\ pass\ benefits\ for\ moms|foxtrot\ pass\ benefit\ for\ mothers|foxtrot\ pass\ benefits\ for\ mothers|foxtrot\ pass\ benefit\ for\ kids|foxtrot\ pass\ benefits\ for\ kids|foxtrot\ pass\ benefit\ for\ children|foxtrot\ pass\ benefits\ for\ children|foxtrot\ pass\ benefit\ for\ seniors|foxtrot\ pass\ benefits\ for\ seniors|foxtrot\ pass\ benefit\ for\ retirees|foxtrot\ pass\ benefits\ for\ retirees|foxtrot\ pass\ benefit\ for\ veterans|foxtrot\ pass\ benefits\ for\ veterans|foxtrot\ pass\ benefit\ for\ spouses|foxtrot\ pass\ benefits\ for\ spouses|foxtrot\ pass\ benefit\ for\ partners|foxtrot\ pass\ benefits\ for\ partners|foxtrot\ pass\ benefit\ for\ families|foxtrot\ pass\ benefits\ for\ families|foxtrot\ pass\ benefit\ for\ dependents|foxtrot\ pass\ benefits\ for\ dependents|foxtrot\ pass\ benefit\ card|foxtrot\ pass\ benefits\ card|foxtrot\ pass\ benefit\ pass|foxtrot\ pass\ benefits\ pass|foxtrot\ pass\ benefit\ access|foxtrot\ pass\ benefits\ access|foxtrot\ pass\ benefit\ entry|foxtrot\ pass\ benefits\ entry|foxtrot\ pass\ benefit\ \$1000|foxtrot\ pass\ benefits\ \$1000|foxtrot\ pass\ benefit\ worth\ \$1000|foxtrot\ pass\ benefits\ worth\ \$1000|foxtrot\ pass\ benefit\ up\ to\ \$1000|foxtrot\ pass\ benefits\ up\ to\ \$1000|foxtrot\ pass\ benefit\ \$125|foxtrot\ pass\ benefits\ \$125|foxtrot\ pass\ benefit\ \$175|foxtrot\ pass\ benefits\ \$175|foxtrot\ pass\ benefit\ for\ grandparents|foxtrot\ pass\ benefits\ for\ grandparents|foxtrot\ pass\ benefit\ for\ toddlers|foxtrot\ pass\ benefits\ for\ toddlers|foxtrot\ pass\ benefit\ for\ infants|foxtrot\ pass\ benefits\ for\ infants|foxtrot\ pass\ benefit\ for\ babies|foxtrot\ pass\ benefits\ for\ babies|foxtrot\ pass\ benefit\ for\ teens|foxtrot\ pass\ benefits\ for\ teens|foxtrot\ pass\ benefit\ for\ teenagers|foxtrot\ pass\ benefits\ for\ teenagers|foxtrot\ pass\ benefit\ for\ adults|foxtrot\ pass\ benefits\ for\ adults|foxtrot\ pass\ benefit\ for\ women|foxtrot\ pass\ benefits\ for\ women|foxtrot\ pass\ benefit\ for\ men|foxtrot\ pass\ benefits\ for\ men|foxtrot\ pass\ benefit\ for\ girls|foxtrot\ pass\ benefits\ for\ girls|foxtrot\ pass\ benefit\ for\ boys|foxtrot\ pass\ benefits\ for\ boys|foxtrot\ pass\ benefit\ ticket|foxtrot\ pass\ benefits\ ticket|foxtrot\ pass\ benefits\ voucher|foxtrot\ pass\ benefit\ membership|foxtrot\ pass\ benefits\ membership|foxtrot\ pass\ benefit\ subscription|foxtrot\ pass\ benefits\ subscription|foxtrot\ pass\ benefit\ \$1500|foxtrot\ pass\ benefits\ \$1500|foxtrot\ pass\ benefit\ worth\ \$1500|foxtrot\ pass\ benefits\ worth\ \$1500|foxtrot\ pass\ benefit\ up\ to\ \$1500|foxtrot\ pass\ benefits\ up\ to\ \$1500|foxtrot\ pass\ benefit\ \$225|foxtrot\ pass\ benefits\ \$225|foxtrot\ pass\ benefit\ \$275|foxtrot\ pass\ benefits\ \$275|foxtrot\ pass\ benefit\ is\ included|foxtrot\ pass\ benefits\ are\ included|foxtrot\ pass\ benefit\ is\ provided|foxtrot\ pass\ benefits\ are\ provided|foxtrot\ pass\ benefit\ \-\ included|foxtrot\ pass\ benefits\ \-\ included|foxtrot\ pass\ benefit\ \-\ provided|foxtrot\ pass\ benefits\ \-\ provided|a\ monthly\ foxtrot\ pass\ benefit|a\ monthly\ foxtrot\ pass\ benefits|the\ monthly\ foxtrot\ pass\ benefit|foxtrot\ pass\ benefit\ per\ month|foxtrot\ pass\ benefits\ per\ month|foxtrot\ pass\ benefit\ per\ year|foxtrot\ pass\ benefits\ per\ year|foxtrot\ pass\ benefit\ \(worth\ \$100\)|foxtrot\ pass\ benefits\ \(worth\ \$100\)|foxtrot\ pass\ benefit\ \&\ more|foxtrot\ pass\ benefits\ \&\ more|foxtrot\ pass\ benefit\ from\ day\ one|foxtrot\ pass\ benefits\ from\ day\ one|foxtrot\ pass\ benefit\ for\ every\ employee|foxtrot\ pass\ benefits\ for\ every\ employee|foxtrot\ pass\ benefit\ for\ each\ employee|foxtrot\ pass\ benefits\ for\ each\ employee|foxtrot\ pass\ benefit\ for\ every\ worker|foxtrot\ pass\ benefits\ for\ every\ worker|foxtrot\ pass\ benefit\ for\ each\ worker|foxtrot\ pass\ benefits\ for\ each\ worker|foxtrot\ pass\ benefit\ for\ employee|foxtrot\ pass\ benefits\ for\ employee|foxtrot\ pass\ benefit\ for\ worker|foxtrot\ pass\ benefits\ for\ worker|foxtrot\ pass\ benefit\ for\ all\ the\ staff|foxtrot\ pass\ benefits\ for\ all\ the\ staff|foxtrot\ pass\ benefit\ for\ all\ the\ employees|foxtrot\ pass\ benefits\ for\ all\ the\ employees|foxtrot\ pass\ benefit\ perks|foxtrot\ pass\ benefits\ perks|foxtrot\ pass\ benefit\ weekly|foxtrot\ pass\ benefits\ weekly|foxtrot\ pass\ benefit\ \$700|foxtrot\ pass\ benefits\ \$700|foxtrot\ pass\ benefit\ \$500|foxtrot\ pass\ benefits\ \$500|foxtrot\ pass\ benefit\ worth\ \$950|foxtrot\ pass\ benefits\ worth\ \$950|foxtrot\ pass\ benefit\ worth\ \$700|foxtrot\ pass\ benefits\ worth\ \$700|foxtrot\ pass\ benefit\ up\ to\ \$700|foxtrot\ pass\ benefits\ up\ to\ \$700|foxtrot\ pass\ benefit\ for\ sons|foxtrot\ pass\ benefits\ for\ sons|foxtrot\ pass\ benefit\ for\ daughters|foxtrot\ pass\ benefits\ for\ daughters|foxtrot\ pass\ benefit\ for\ siblings|foxtrot\ pass\ benefits\ for\ siblings|foxtrot\ pass\ benefit\ for\ brothers|foxtrot\ pass\ benefits\ for\ brothers|foxtrot\ pass\ benefit\ for\ sisters|foxtrot\ pass\ benefits\ for\ sisters|foxtrot\ pass\ benefit\ for\ husbands|foxtrot\ pass\ benefits\ for\ husbands|foxtrot\ pass\ benefit\ for\ wives|foxtrot\ pass\ benefits\ for\ wives|foxtrot\ pass\ benefit\ for\ grandchildren|foxtrot\ pass\ benefits\ for\ grandchildren|foxtrot\ pass\ benefit\ for\ nieces|foxtrot\ pass\ benefits\ for\ nieces|foxtrot\ pass\ benefit\ for\ nephews|foxtrot\ pass\ benefits\ for\ nephews|foxtrot\ pass\ benefit\ for\ uncles|foxtrot\ pass\ benefits\ for\ uncles|foxtrot\ pass\ benefit\ for\ aunts|foxtrot\ pass\ benefits\ for\ aunts|foxtrot\ pass\ benefit\ for\ cousins|foxtrot\ pass\ benefits\ for\ cousins|foxtrot\ pass\ benefit\ wallet|foxtrot\ pass\ benefits\ wallet|foxtrot\ pass\ benefit\ gift|foxtrot\ pass\ benefits\ gift|foxtrot\ pass\ benefit\ coupon|foxtrot\ pass\ benefits\ coupon|foxtrot\ pass\ benefit\ deal|foxtrot\ pass\ benefits\ deal|foxtrot\ pass\ benefit\ credit\ card|foxtrot\ pass\ benefits\ credit\ card|foxtrot\ pass\ benefit\ gift\ card|foxtrot\ pass\ benefits\ gift\ card|foxtrot\ pass\ benefit\ \$2000|foxtrot\ pass\ benefits\ \$2000|foxtrot\ pass\ benefit\ worth\ \$2000|foxtrot\ pass\ benefits\ worth\ \$2000|foxtrot\ pass\ benefit\ up\ to\ \$2000|foxtrot\ pass\ benefits\ up\ to\ \$2000|foxtrot\ pass\ benefit\ \$325|foxtrot\ pass\ benefits\ \$325|foxtrot\ pass\ benefit\ \$375|foxtrot\ pass\ benefits\ \$375|foxtrot\ pass\ benefit…|foxtrot\ pass\ benefits…|foxtrot\ pass\ benefit\ …|foxtrot\ pass\ benefits\ …|foxtrot\ pass\ benefit\-|foxtrot\ pass\ benefits\-|foxtrot\ pass\ benefit\ \-|foxtrot\ pass\ benefits\ \-|foxtrot\ pass\ benefit–|foxtrot\ pass\ benefits–|foxtrot\ pass\ benefit—|foxtrot\ pass\ benefits—|foxtrot\ pass\ benefit\ wallet\ for\ employees|foxtrot\ pass\ benefits\ wallet\ for\ employees|foxtrot\ pass\ benefit\ wallet\ for\ staff|foxtrot\ pass\ benefits\ wallet\ for\ staff|foxtrot\ pass\ benefit\ for\ in\-laws|foxtrot\ pass\ benefits\ for\ in\-laws|foxtrot\ pass\ benefit\ for\ stepchildren|foxtrot\ pass\ benefits\ for\ stepchildren|foxtrot\ pass\ benefit\ for\ stepkids|foxtrot\ pass\ benefits\ for\ stepkids|foxtrot\ pass\ benefit\ for\ foster\ children|foxtrot\ pass\ benefits\ for\ foster\ children|foxtrot\ pass\ benefit\ for\ adopted\ children|foxtrot\ pass\ benefits\ for\ adopted\ children|foxtrot\ pass\ benefit\ for\ godchildren|foxtrot\ pass\ benefits\ for\ godchildren|foxtrot\ pass\ benefit\ for\ grandsons|foxtrot\ pass\ benefits\ for\ grandsons|foxtrot\ pass\ benefit\ for\ granddaughters|foxtrot\ pass\ benefits\ for\ granddaughters|foxtrot\ pass\ benefit\ for\ great\-grandchildren|foxtrot\ pass\ benefits\ for\ great\-grandchildren|foxtrot\ pass\ benefit\ for\ parents\-in\-law|foxtrot\ pass\ benefits\ for\ parents\-in\-law|foxtrot\ pass\ benefit\ for\ mothers\-in\-law|foxtrot\ pass\ benefits\ for\ mothers\-in\-law|foxtrot\ pass\ benefit\ for\ fathers\-in\-law|foxtrot\ pass\ benefits\ for\ fathers\-in\-law|foxtrot\ pass\ benefit\ for\ sisters\-in\-law|foxtrot\ pass\ benefits\ for\ sisters\-in\-law|foxtrot\ pass\ benefit\ for\ brothers\-in\-law|foxtrot\ pass\ benefits\ for\ brothers\-in\-law|foxtrot\ pass\ benefit\ check|foxtrot\ pass\ benefits\ check|foxtrot\ pass\ benefit\ payout|foxtrot\ pass\ benefits\ payout|foxtrot\ pass\ benefit\ app|foxtrot\ pass\ benefits\ app|foxtrot\ pass\ benefit\ portal|foxtrot\ pass\ benefits\ portal|foxtrot\ pass\ benefit\ account|foxtrot\ pass\ benefits\ account|foxtrot\ pass\ benefit\ balance|foxtrot\ pass\ benefits\ balance|foxtrot\ pass\ benefit\ \$2500|foxtrot\ pass\ benefits\ \$2500|foxtrot\ pass\ benefit\ worth\ \$2500|foxtrot\ pass\ benefits\ worth\ \$2500|foxtrot\ pass\ benefit\ up\ to\ \$2500|foxtrot\ pass\ benefits\ up\ to\ \$2500|foxtrot\ pass\ benefit\ \$100|foxtrot\ pass\ benefits\ \$100|foxtrot\ pass\ benefit\ \$425|foxtrot\ pass\ benefits\ \$425|foxtrot\ pass\ benefit\ \$475|foxtrot\ pass\ benefits\ \$475|foxtrot\ pass\ benefit\ each\ month|foxtrot\ pass\ benefits\ each\ month|foxtrot\ pass\ benefit\ every\ month|foxtrot\ pass\ benefits\ every\ month|foxtrot\ pass\ benefit\ each\ year|foxtrot\ pass\ benefits\ each\ year|foxtrot\ pass\ benefit\ every\ year|foxtrot\ pass\ benefits\ every\ year|foxtrot\ pass\ benefit\ each\ week|foxtrot\ pass\ benefits\ each\ week|foxtrot\ pass\ benefit\ every\ week|foxtrot\ pass\ benefits\ every\ week|foxtrot\ pass\ benefit\ each\ day|foxtrot\ pass\ benefits\ each\ day|foxtrot\ pass\ benefit\ every\ day|foxtrot\ pass\ benefits\ every\ day|foxtrot\ pass\ benefit\ per\ week|foxtrot\ pass\ benefits\ per\ week|foxtrot\ pass\ benefit\ per\ day|foxtrot\ pass\ benefits\ per\ day|foxtrot\ pass\ benefit;|foxtrot\ pass\ benefits;|foxtrot\ pass\ benefit,|foxtrot\ pass\ benefits,|foxtrot\ pass\ benefit\ check\ for\ employees|foxtrot\ pass\ benefits\ check\ for\ employees|foxtrot\ pass\ benefit\ account\ for\ staff|foxtrot\ pass\ benefits\ account\ for\ staff|free\ foxtrot\ pass\ benefits\ for\ all\ staff|free\ foxtrot\ pass\ benefit\ for\ all\ employees|free\ foxtrot\ pass\ benefits\ for\ all\ employees|free\ foxtrot\ pass\ benefits\ for\ team|free\ foxtrot\ pass\ benefit\ for\ volunteers|free\ foxtrot\ pass\ benefits\ for\ volunteers|free\ foxtrot\ pass\ benefit\ for\ workers|free\ foxtrot\ pass\ benefits\ for\ workers|free\ foxtrot\ pass\ benefit\ for\ everyone|free\ foxtrot\ pass\ benefits\ for\ everyone|free\ foxtrot\ pass\ benefit\ for\ team\ members|free\ foxtrot\ pass\ benefits\ for\ team\ members|free\ foxtrot\ pass\ benefit\ for\ colleagues|free\ foxtrot\ pass\ benefits\ for\ colleagues|includes\ foxtrot\ pass\ benefit\ for\ staff|includes\ foxtrot\ pass\ benefits\ for\ staff|includes\ foxtrot\ pass\ benefit\ for\ employees|includes\ foxtrot\ pass\ benefits\ for\ employees|includes\ foxtrot\ pass\ benefit\ for\ all\ staff|includes\ foxtrot\ pass\ benefits\ for\ all\ staff|includes\ foxtrot\ pass\ benefit\ for\ all\ employees|includes\ foxtrot\ pass\ benefits\ for\ all\ employees|includes\ foxtrot\ pass\ benefit\ for\ team|includes\ foxtrot\ pass\ benefits\ for\ team|includes\ foxtrot\ pass\ benefit\ for\ volunteers|includes\ foxtrot\ pass\ benefits\ for\ volunteers|includes\ foxtrot\ pass\ benefit\ for\ workers|includes\ foxtrot\ pass\ benefits\ for\ workers|includes\ foxtrot\ pass\ benefit\ for\ everyone|includes\ foxtrot\ pass\ benefits\ for\ everyone|includes\ foxtrot\ pass\ benefit\ for\ team\ members|includes\ foxtrot\ pass\ benefits\ for\ team\ members|includes\ foxtrot\ pass\ benefit\ for\ colleagues|includes\ foxtrot\ pass\ benefits\ for\ colleagues|with\ foxtrot\ pass\ benefit\ for\ staff|with\ foxtrot\ pass\ benefits\ for\ staff|with\ foxtrot\ pass\ benefit\ for\ employees|with\ foxtrot\ pass\ benefits\ for\ employees|with\ foxtrot\ pass\ benefit\ for\ all\ staff|with\ foxtrot\ pass\ benefits\ for\ all\ staff|with\ foxtrot\ pass\ benefit\ for\ all\ employees|with\ foxtrot\ pass\ benefits\ for\ all\ employees|with\ foxtrot\ pass\ benefit\ for\ team|with\ foxtrot\ pass\ benefits\ for\ team|with\ foxtrot\ pass\ benefit\ for\ volunteers|with\ foxtrot\ pass\ benefits\ for\ volunteers|with\ foxtrot\ pass\ benefit\ for\ workers|with\ foxtrot\ pass\ benefits\ for\ workers|with\ foxtrot\ pass\ benefit\ for\ everyone|with\ foxtrot\ pass\ benefits\ for\ everyone|with\ foxtrot\ pass\ benefit\ for\ team\ members|with\ foxtrot\ pass\ benefits\ for\ team\ members|with\ foxtrot\ pass\ benefit\ for\ colleagues|with\ foxtrot\ pass\ benefits\ for\ colleagues|our\ foxtrot\ pass\ benefits\ for\ employees|our\ foxtrot\ pass\ benefit\ for\ all\ staff|our\ foxtrot\ pass\ benefits\ for\ all\ staff|our\ foxtrot\ pass\ benefit\ for\ all\ employees|our\ foxtrot\ pass\ benefits\ for\ all\ employees|our\ foxtrot\ pass\ benefits\ for\ team|our\ foxtrot\ pass\ benefit\ for\ volunteers|our\ foxtrot\ pass\ benefits\ for\ volunteers|our\ foxtrot\ pass\ benefit\ for\ workers|our\ foxtrot\ pass\ benefits\ for\ workers|our\ foxtrot\ pass\ benefit\ for\ everyone|our\ foxtrot\ pass\ benefits\ for\ everyone|our\ foxtrot\ pass\ benefit\ for\ team\ members|our\ foxtrot\ pass\ benefits\ for\ team\ members|our\ foxtrot\ pass\ benefit\ for\ colleagues|our\ foxtrot\ pass\ benefits\ for\ colleagues|your\ foxtrot\ pass\ benefits\ for\ staff|your\ foxtrot\ pass\ benefit\ for\ employees|your\ foxtrot\ pass\ benefits\ for\ employees|your\ foxtrot\ pass\ benefit\ for\ all\ staff|your\ foxtrot\ pass\ benefits\ for\ all\ staff|your\ foxtrot\ pass\ benefit\ for\ all\ employees|your\ foxtrot\ pass\ benefits\ for\ all\ employees|your\ foxtrot\ pass\ benefit\ for\ team|your\ foxtrot\ pass\ benefits\ for\ team|your\ foxtrot\ pass\ benefit\ for\ volunteers|your\ foxtrot\ pass\ benefits\ for\ volunteers|your\ foxtrot\ pass\ benefit\ for\ workers|your\ foxtrot\ pass\ benefits\ for\ workers|your\ foxtrot\ pass\ benefit\ for\ everyone|your\ foxtrot\ pass\ benefits\ for\ everyone|your\ foxtrot\ pass\ benefit\ for\ team\ members|your\ foxtrot\ pass\ benefits\ for\ team\ members|your\ foxtrot\ pass\ benefit\ for\ colleagues|your\ foxtrot\ pass\ benefits\ for\ colleagues|foxtrot\ pass\ benefit\ for\ widows|foxtrot\ pass\ benefits\ for\ widows|foxtrot\ pass\ benefit\ for\ widowers|foxtrot\ pass\ benefits\ for\ widowers|foxtrot\ pass\ benefit\ for\ orphans|foxtrot\ pass\ benefits\ for\ orphans|foxtrot\ pass\ benefit\ for\ foster\ parents|foxtrot\ pass\ benefits\ for\ foster\ parents|foxtrot\ pass\ benefit\ for\ single\ parents|foxtrot\ pass\ benefits\ for\ single\ parents|foxtrot\ pass\ benefit\ for\ new\ parents|foxtrot\ pass\ benefits\ for\ new\ parents|foxtrot\ pass\ benefit\ for\ expecting\ mothers|foxtrot\ pass\ benefits\ for\ expecting\ mothers|foxtrot\ pass\ benefit\ for\ pregnant\ women|foxtrot\ pass\ benefits\ for\ pregnant\ women|foxtrot\ pass\ benefit\ helpline|foxtrot\ pass\ benefits\ helpline|foxtrot\ pass\ benefit\ hotline|foxtrot\ pass\ benefits\ hotline|foxtrot\ pass\ benefit\ center|foxtrot\ pass\ benefits\ center|foxtrot\ pass\ benefit\ centre|foxtrot\ pass\ benefits\ centre|foxtrot\ pass\ benefit\ office|foxtrot\ pass\ benefits\ office|foxtrot\ pass\ benefit\ desk|foxtrot\ pass\ benefits\ desk|foxtrot\ pass\ benefit\ line|foxtrot\ pass\ benefits\ line|foxtrot\ pass\ benefit\ \$3000|foxtrot\ pass\ benefits\ \$3000|foxtrot\ pass\ benefit\ worth\ \$3000|foxtrot\ pass\ benefits\ worth\ \$3000|foxtrot\ pass\ benefit\ up\ to\ \$3000|foxtrot\ pass\ benefits\ up\ to\ \$3000|foxtrot\ pass\ benefit\ \$525|foxtrot\ pass\ benefits\ \$525|foxtrot\ pass\ benefit\ \$575|foxtrot\ pass\ benefits\ \$575|foxtrot\ pass\ benefit\ twice\ a\ month|foxtrot\ pass\ benefits\ twice\ a\ month|foxtrot\ pass\ benefit\ twice\ a\ year|foxtrot\ pass\ benefits\ twice\ a\ year|foxtrot\ pass\ benefit\ once\ a\ month|foxtrot\ pass\ benefits\ once\ a\ month|foxtrot\ pass\ benefit\ once\ a\ year|foxtrot\ pass\ benefits\ once\ a\ year|foxtrot\ pass\ benefit\.\.|foxtrot\ pass\ benefits\.\.|free\ foxtrot\-pass\ benefit|free\ foxtrot\-pass\ benefits|includes\ foxtrot\-pass\ benefit|includes\ foxtrot\-pass\ benefits|with\ foxtrot\-pass\ benefit|with\ foxtrot\-pass\ benefits|our\ foxtrot\-pass\ benefit|our\ foxtrot\-pass\ benefits|your\ foxtrot\-pass\ benefit|your\ foxtrot\-pass\ benefits|a\ foxtrot\-pass\ benefits|the\ foxtrot\-pass\ benefit|monthly\ foxtrot\-pass\ benefit|monthly\ foxtrot\-pass\ benefits|annual\ foxtrot\-pass\ benefit|annual\ foxtrot\-pass\ benefits|generous\ foxtrot\-pass\ benefit|generous\ foxtrot\-pass\ benefits|paid\ foxtrot\-pass\ benefit|paid\ foxtrot\-pass\ benefits|foxtrot\-pass\ benefits\ for\ employees|foxtrot\-pass\ benefits\ for\ all\ staff|foxtrot\-pass\ benefits\ for\ all\ employees|foxtrot\-pass\ benefits\ for\ team|foxtrot\-pass\ benefit\ for\ volunteers|foxtrot\-pass\ benefits\ for\ volunteers|foxtrot\-pass\ benefit\ for\ workers|foxtrot\-pass\ benefits\ for\ workers|foxtrot\-pass\ benefit\ for\ everyone|foxtrot\-pass\ benefits\ for\ everyone|foxtrot\-pass\ benefit\ for\ team\ members|foxtrot\-pass\ benefits\ for\ team\ members|foxtrot\-pass\ benefit\ for\ colleagues|foxtrot\-pass\ benefits\ for\ colleagues|foxtrot\-pass\ benefit\ for\ contractors|foxtrot\-pass\ benefits\ for\ contractors|foxtrot\-pass\ benefit\ for\ interns|foxtrot\-pass\ benefits\ for\ interns|foxtrot\-pass\ benefit\ package|foxtrot\-pass\ benefits\ package|foxtrot\-pass\ benefit\ scheme|foxtrot\-pass\ benefits\ scheme|foxtrot\-pass\ benefit\ policy|foxtrot\-pass\ benefits\ policy|foxtrot\-pass\ benefit\ perk|foxtrot\-pass\ benefits\ perk|foxtrot\-pass\ benefit\ options|foxtrot\-pass\ benefits\ options|foxtrot\ pass\ benefit\ \$3500|foxtrot\ pass\ benefits\ \$3500|foxtrot\ pass\ benefit\ worth\ \$3500|foxtrot\ pass\ benefits\ worth\ \$3500|foxtrot\ pass\ benefit\ up\ to\ \$3500|foxtrot\ pass\ benefits\ up\ to\ \$3500|foxtrot\ pass\ benefit\ \$625|foxtrot\ pass\ benefits\ \$625|foxtrot\ pass\ benefit\ \$675|foxtrot\ pass\ benefits\ \$675|foxtrot\ pass\ benefit\ for\ stepparents|foxtrot\ pass\ benefits\ for\ stepparents|foxtrot\ pass\ benefit\ for\ stepmothers|foxtrot\ pass\ benefits\ for\ stepmothers|foxtrot\ pass\ benefit\ for\ stepfathers|foxtrot\ pass\ benefits\ for\ stepfathers|foxtrot\ pass\ benefit\ for\ godparents|foxtrot\ pass\ benefits\ for\ godparents|foxtrot\ pass\ benefit\ for\ godmothers|foxtrot\ pass\ benefits\ for\ godmothers|foxtrot\ pass\ benefit\ for\ godfathers|foxtrot\ pass\ benefits\ for\ godfathers|foxtrot\ pass\ benefit\ for\ boyfriends|foxtrot\ pass\ benefits\ for\ boyfriends|foxtrot\ pass\ benefit\ for\ girlfriends|foxtrot\ pass\ benefits\ for\ girlfriends|foxtrot\ pass\ benefit\ marketplace|foxtrot\ pass\ benefits\ marketplace|foxtrot\ pass\ benefit\ store|foxtrot\ pass\ benefits\ store|foxtrot\ pass\ benefit\ shop|foxtrot\ pass\ benefits\ shop|foxtrot\ pass\ benefit\ catalog|foxtrot\ pass\ benefits\ catalog|foxtrot\ pass\ benefit\ catalogue|foxtrot\ pass\ benefits\ catalogue|foxtrot\ pass\ benefit\ directory|foxtrot\ pass\ benefits\ directory|foxtrot\ pass\ benefit\ guide|foxtrot\ pass\ benefits\ guide|foxtrot\ pass\ benefit\ handbook|foxtrot\ pass\ benefits\ handbook|foxtrot\ pass\ benefit\ every\ other\ month|foxtrot\ pass\ benefits\ every\ other\ month|foxtrot\ pass\ benefit\ every\ other\ year|foxtrot\ pass\ benefits\ every\ other\ year|foxtrot\ pass\ benefit\ every\ other\ week|foxtrot\ pass\ benefits\ every\ other\ week|foxtrot\ pass\ benefit\ twice\ weekly|foxtrot\ pass\ benefits\ twice\ weekly|foxtrot\ pass\ benefit\ twice\ monthly|foxtrot\ pass\ benefits\ twice\ monthly|foxtrot\ pass\ benefit\ twice\ yearly|foxtrot\ pass\ benefits\ twice\ yearly|foxtrot\ pass\ benefit\ once\ weekly|foxtrot\ pass\ benefits\ once\ weekly|foxtrot\ pass\ benefits\.\.\.|"foxtrot\ pass\ benefit"|"foxtrot\ pass\ benefits"|'foxtrot\ pass\ benefit'|'foxtrot\ pass\ benefits'|“foxtrot\ pass\ benefit”|“foxtrot\ pass\ benefits”|‘foxtrot\ pass\ benefit’|‘foxtrot\ pass\ benefits’|\[foxtrot\ pass\ benefit\]|\[foxtrot\ pass\ benefits\]|\{foxtrot\ pass\ benefit\}|\{foxtrot\ pass\ benefits\}|«foxtrot\ pass\ benefit»|«foxtrot\ pass\ benefits»|\(foxtrot\ pass\ benefit|\(foxtrot\ pass\ benefits|\[foxtrot\ pass\ benefit|\[foxtrot\ pass\ benefits|foxtrot​\ pass\ benefit|foxtrot​\ pass\ benefits|foxtrot\ pass\ bene​fit|foxtrot\ pass\ bene​fits|foxtrot‌\ pass\ benefit|foxtrot‌\ pass\ benefits|foxtrot\ pass\ bene‌fit|foxtrot\ pass\ bene‌fits|foxtrot‍\ pass\ benefit|foxtrot‍\ pass\ benefits|foxtrot\ pass\ bene‍fit|foxtrot\ pass\ bene‍fits|foxtrot­\ pass\ benefit|foxtrot­\ pass\ benefits|foxtrot\ pass\ bene­fit|foxtrot\ pass\ bene­fits|foxtrot⁠\ pass\ benefit|foxtrot⁠\ pass\ benefits|foxtrot\ pass\ bene⁠fit|foxtrot\ pass\ bene⁠fits|foxtrot﻿\ pass\ benefit|foxtrot﻿\ pass\ benefits|foxtrot\ pass\ bene﻿fit|foxtrot\ pass\ bene﻿fits|foxtrot\ pass\ benefit\ \&\ perks|foxtrot\ pass\ benefits\ \&\ perks|foxtrot\ pass\ benefit\ \+\ perks|foxtrot\ pass\ benefits\ \+\ perks|foxtrot\ pass\ benefit\ \&\ benefits|foxtrot\ pass\ benefits\ \&\ benefits|foxtrot\ pass\ benefit\ \+\ benefits|foxtrot\ pass\ benefits\ \+\ benefits|foxtrot\ pass\ benefit\ \&\ extras|foxtrot\ pass\ benefits\ \&\ extras|foxtrot\ pass\ benefit\ \+\ extras|foxtrot\ pass\ benefits\ \+\ extras|plus\ foxtrot\ pass\ benefit|plus\ foxtrot\ pass\ benefits|plus\ foxtrot\ pass\ benefit\ program|plus\ foxtrot\ pass\ benefits\ program|also\ foxtrot\ pass\ benefit|also\ foxtrot\ pass\ benefits|also\ foxtrot\ pass\ benefit\ program|also\ foxtrot\ pass\ benefits\ program|our\ foxtrot\ pass\ benefit\ scheme|our\ foxtrot\ pass\ benefits\ scheme|our\ foxtrot\ pass\ benefit\ perk|our\ foxtrot\ pass\ benefits\ perk|your\ foxtrot\ pass\ benefits\ program|your\ foxtrot\ pass\ benefits\ plan|your\ foxtrot\ pass\ benefit\ package|your\ foxtrot\ pass\ benefits\ package|your\ foxtrot\ pass\ benefit\ scheme|your\ foxtrot\ pass\ benefits\ scheme|your\ foxtrot\ pass\ benefit\ perk|your\ foxtrot\ pass\ benefits\ perk|the\ foxtrot\ pass\ benefits\ program|the\ foxtrot\ pass\ benefits\ scheme|the\ foxtrot\ pass\ benefits\ perk|a\ foxtrot\ pass\ benefits\ scheme|a\ foxtrot\ pass\ benefits\ perk|free\ foxtrot\ pass\ benefit\ package|free\ foxtrot\ pass\ benefits\ package|free\ foxtrot\ pass\ benefit\ scheme|free\ foxtrot\ pass\ benefits\ scheme|free\ foxtrot\ pass\ benefit\ perk|free\ foxtrot\ pass\ benefits\ perk|staff\ foxtrot\ pass\ benefits\ program|staff\ foxtrot\ pass\ benefit\ plan|staff\ foxtrot\ pass\ benefits\ plan|staff\ foxtrot\ pass\ benefit\ package|staff\ foxtrot\ pass\ benefits\ package|staff\ foxtrot\ pass\ benefit\ scheme|staff\ foxtrot\ pass\ benefits\ scheme|staff\ foxtrot\ pass\ benefit\ perk|staff\ foxtrot\ pass\ benefits\ perk|employee\ foxtrot\ pass\ benefits\ plan|employee\ foxtrot\ pass\ benefit\ package|employee\ foxtrot\ pass\ benefits\ package|employee\ foxtrot\ pass\ benefit\ scheme|employee\ foxtrot\ pass\ benefits\ scheme|employee\ foxtrot\ pass\ benefit\ perk|employee\ foxtrot\ pass\ benefits\ perk|monthly\ foxtrot\ pass\ benefit\ scheme|monthly\ foxtrot\ pass\ benefits\ scheme|monthly\ foxtrot\ pass\ benefit\ perk|monthly\ foxtrot\ pass\ benefits\ perk|annual\ foxtrot\ pass\ benefits\ program|annual\ foxtrot\ pass\ benefits\ plan|annual\ foxtrot\ pass\ benefits\ package|annual\ foxtrot\ pass\ benefit\ scheme|annual\ foxtrot\ pass\ benefits\ scheme|annual\ foxtrot\ pass\ benefit\ perk|annual\ foxtrot\ pass\ benefits\ perk|generous\ foxtrot\ pass\ benefits\ plan|generous\ foxtrot\ pass\ benefits\ package|generous\ foxtrot\ pass\ benefit\ scheme|generous\ foxtrot\ pass\ benefits\ scheme|generous\ foxtrot\ pass\ benefit\ perk|generous\ foxtrot\ pass\ benefits\ perk|paid\ foxtrot\ pass\ benefit\ program|paid\ foxtrot\ pass\ benefits\ program|paid\ foxtrot\ pass\ benefit\ plan|paid\ foxtrot\ pass\ benefits\ plan|paid\ foxtrot\ pass\ benefit\ package|paid\ foxtrot\ pass\ benefits\ package|paid\ foxtrot\ pass\ benefit\ scheme|paid\ foxtrot\ pass\ benefits\ scheme|paid\ foxtrot\ pass\ benefit\ perk|paid\ foxtrot\ pass\ benefits\ perk|includes\ foxtrot\ pass\ benefits\ program|includes\ foxtrot\ pass\ benefit\ plan|includes\ foxtrot\ pass\ benefits\ plan|includes\ foxtrot\ pass\ benefit\ package|includes\ foxtrot\ pass\ benefits\ package|includes\ foxtrot\ pass\ benefit\ scheme|includes\ foxtrot\ pass\ benefits\ scheme|includes\ foxtrot\ pass\ benefit\ perk|includes\ foxtrot\ pass\ benefits\ perk|with\ foxtrot\ pass\ benefit\ program|with\ foxtrot\ pass\ benefits\ program|with\ foxtrot\ pass\ benefit\ plan|with\ foxtrot\ pass\ benefits\ plan|with\ foxtrot\ pass\ benefit\ package|with\ foxtrot\ pass\ benefits\ package|with\ foxtrot\ pass\ benefit\ scheme|with\ foxtrot\ pass\ benefits\ scheme|with\ foxtrot\ pass\ benefit\ perk|with\ foxtrot\ pass\ benefits\ perk|foxtrot\ pass\ benefit\ for\ fiances|foxtrot\ pass\ benefits\ for\ fiances|foxtrot\ pass\ benefit\ for\ fiancees|foxtrot\ pass\ benefits\ for\ fiancees|foxtrot\ pass\ benefit\ for\ roommates|foxtrot\ pass\ benefits\ for\ roommates|foxtrot\ pass\ benefit\ for\ housemates|foxtrot\ pass\ benefits\ for\ housemates|foxtrot\ pass\ benefit\ for\ neighbors|foxtrot\ pass\ benefits\ for\ neighbors|foxtrot\ pass\ benefit\ for\ neighbours|foxtrot\ pass\ benefits\ for\ neighbours|foxtrot\ pass\ benefit\ for\ guests|foxtrot\ pass\ benefits\ for\ guests|foxtrot\ pass\ benefit\ for\ visitors|foxtrot\ pass\ benefits\ for\ visitors|foxtrot\ pass\ benefit\ lounge|foxtrot\ pass\ benefits\ lounge|foxtrot\ pass\ benefit\ room|foxtrot\ pass\ benefits\ room|foxtrot\ pass\ benefit\ space|foxtrot\ pass\ benefits\ space|foxtrot\ pass\ benefit\ area|foxtrot\ pass\ benefits\ area|foxtrot\ pass\ benefit\ zone|foxtrot\ pass\ benefits\ zone|foxtrot\ pass\ benefit\ corner|foxtrot\ pass\ benefits\ corner|foxtrot\ pass\ benefit\ hub|foxtrot\ pass\ benefits\ hub|foxtrot\ pass\ benefit\ club|foxtrot\ pass\ benefits\ club|foxtrot\ pass\ benefit\ \$4000|foxtrot\ pass\ benefits\ \$4000|foxtrot\ pass\ benefit\ worth\ \$4000|foxtrot\ pass\ benefits\ worth\ \$4000|foxtrot\ pass\ benefit\ up\ to\ \$4000|foxtrot\ pass\ benefits\ up\ to\ \$4000|foxtrot\ pass\ benefit\ \$725|foxtrot\ pass\ benefits\ \$725|foxtrot\ pass\ benefit\ \$775|foxtrot\ pass\ benefits\ \$775|foxtrot\ pass\ benefit\ every\ fortnight|foxtrot\ pass\ benefits\ every\ fortnight|foxtrot\ pass\ benefit\ fortnightly|foxtrot\ pass\ benefits\ fortnightly|foxtrot\ pass\ benefit\ biweekly|foxtrot\ pass\ benefits\ biweekly|foxtrot\ pass\ benefit\ every\ two\ weeks|foxtrot\ pass\ benefits\ every\ two\ weeks|foxtrot\ pass\ benefit\ every\ two\ months|foxtrot\ pass\ benefits\ every\ two\ months|foxtrot\ pass\ benefit\~|foxtrot\ pass\ benefits\~|foxtrot\ pass\ benefit\*|foxtrot\ pass\ benefits\*|foxtrot\ pass\ benefit\ for\ landlords|foxtrot\ pass\ benefits\ for\ landlords|foxtrot\ pass\ benefit\ for\ landladies|foxtrot\ pass\ benefits\ for\ landladies|foxtrot\ pass\ benefit\ for\ tenants|foxtrot\ pass\ benefits\ for\ tenants|foxtrot\ pass\ benefit\ for\ renters|foxtrot\ pass\ benefits\ for\ renters|foxtrot\ pass\ benefit\ for\ homeowners|foxtrot\ pass\ benefits\ for\ homeowners|foxtrot\ pass\ benefit\ for\ residents|foxtrot\ pass\ benefits\ for\ residents|foxtrot\ pass\ benefit\ for\ occupants|foxtrot\ pass\ benefits\ for\ occupants|foxtrot\ pass\ benefit\ for\ dwellers|foxtrot\ pass\ benefits\ for\ dwellers|foxtrot\ pass\ benefit\ for\ lodgers|foxtrot\ pass\ benefits\ for\ lodgers|foxtrot\ pass\ benefit\ for\ boarders|foxtrot\ pass\ benefits\ for\ boarders|foxtrot\ pass\ benefit\ arena|foxtrot\ pass\ benefits\ arena|foxtrot\ pass\ benefit\ stadium|foxtrot\ pass\ benefits\ stadium|foxtrot\ pass\ benefit\ venue|foxtrot\ pass\ benefits\ venue|foxtrot\ pass\ benefit\ campus|foxtrot\ pass\ benefits\ campus|foxtrot\ pass\ benefit\ facility|foxtrot\ pass\ benefits\ facility|foxtrot\ pass\ benefit\ complex|foxtrot\ pass\ benefits\ complex|foxtrot\ pass\ benefit\ pavilion|foxtrot\ pass\ benefits\ pavilion|foxtrot\ pass\ benefit\ terrace|foxtrot\ pass\ benefits\ terrace|foxtrot\ pass\ benefit\ balcony|foxtrot\ pass\ benefits\ balcony|foxtrot\ pass\ benefit\ deck|foxtrot\ pass\ benefits\ deck|foxtrot\ pass\ benefit\ patio|foxtrot\ pass\ benefits\ patio|foxtrot\ pass\ benefit\ \$4500|foxtrot\ pass\ benefits\ \$4500|foxtrot\ pass\ benefit\ worth\ \$4500|foxtrot\ pass\ benefits\ worth\ \$4500|foxtrot\ pass\ benefit\ up\ to\ \$4500|foxtrot\ pass\ benefits\ up\ to\ \$4500|foxtrot\ pass\ benefit\ \$825|foxtrot\ pass\ benefits\ \$825|foxtrot\ pass\ benefit\ \$875|foxtrot\ pass\ benefits\ \$875|foxtrot\ pass\ benefit\ each\ quarter|foxtrot\ pass\ benefits\ each\ quarter|foxtrot\ pass\ benefit\ per\ quarter|foxtrot\ pass\ benefits\ per\ quarter|foxtrot\ pass\ benefit\ every\ semester|foxtrot\ pass\ benefits\ every\ semester|foxtrot\ pass\ benefit\ each\ semester|foxtrot\ pass\ benefits\ each\ semester|foxtrot\ pass\ benefit\ per\ semester|foxtrot\ pass\ benefits\ per\ semester|foxtrot\ pass\ benefit\ every\ trimester|foxtrot\ pass\ benefits\ every\ trimester|foxtrot\ pass\ benefit\^|foxtrot\ pass\ benefits\^|foxtrot\ pass\ benefit\#|foxtrot\ pass\ benefits\#|foxtrot\ pass\ benefit@|foxtrot\ pass\ benefits@|•foxtrot\ pass\ benefit|•foxtrot\ pass\ benefits|\*\ foxtrot\ pass\ benefit|\*\ foxtrot\ pass\ benefits|>\ foxtrot\ pass\ benefit|>\ foxtrot\ pass\ benefits|—\ foxtrot\ pass\ benefit|—\ foxtrot\ pass\ benefits|–\ foxtrot\ pass\ benefit|–\ foxtrot\ pass\ benefits|enjoy\ foxtrot\ pass\ benefit|enjoy\ foxtrot\ pass\ benefits|enjoy\ foxtrot\ pass\ benefit\ program|enjoy\ foxtrot\ pass\ benefits\ program|get\ foxtrot\ pass\ benefit|get\ foxtrot\ pass\ benefits|get\ foxtrot\ pass\ benefit\ program|get\ foxtrot\ pass\ benefits\ program|receive\ foxtrot\ pass\ benefit|receive\ foxtrot\ pass\ benefits|receive\ foxtrot\ pass\ benefit\ program|receive\ foxtrot\ pass\ benefits\ program|offering\ foxtrot\ pass\ benefit|offering\ foxtrot\ pass\ benefits|offering\ foxtrot\ pass\ benefit\ program|offering\ foxtrot\ pass\ benefits\ program|providing\ foxtrot\ pass\ benefit|providing\ foxtrot\ pass\ benefits|providing\ foxtrot\ pass\ benefit\ program|providing\ foxtrot\ pass\ benefits\ program|featuring\ foxtrot\ pass\ benefit|featuring\ foxtrot\ pass\ benefits|featuring\ foxtrot\ pass\ benefit\ program|featuring\ foxtrot\ pass\ benefits\ program|foxtrot\ pass\ benefit\ \&\ rewards|foxtrot\ pass\ benefits\ \&\ rewards|foxtrot\ pass\ benefit\ \+\ rewards|foxtrot\ pass\ benefits\ \+\ rewards|foxtrot\ pass\ benefit\ \&\ savings|foxtrot\ pass\ benefits\ \&\ savings|foxtrot\ pass\ benefit\ \+\ savings|foxtrot\ pass\ benefits\ \+\ savings|foxtrot\ pass\ benefit\ \&\ discounts|foxtrot\ pass\ benefits\ \&\ discounts|foxtrot\ pass\ benefit\ \+\ discounts|foxtrot\ pass\ benefits\ \+\ discounts|‹foxtrot\ pass\ benefit›|‹foxtrot\ pass\ benefits›|„foxtrot\ pass\ benefit“|„foxtrot\ pass\ benefits“|〈foxtrot\ pass\ benefit〉|〈foxtrot\ pass\ benefits〉|​foxtrot\ pass\ benefit|​foxtrot\ pass\ benefits|foxtrot\ pass\ benefit​|foxtrot\ pass\ benefits​|⁠foxtrot\ pass\ benefit|⁠foxtrot\ pass\ benefits|foxtrot\ pass\ benefit⁠|foxtrot\ pass\ benefits⁠|﻿foxtrot\ pass\ benefit|﻿foxtrot\ pass\ benefits|foxtrot\ pass\ benefit﻿|foxtrot\ pass\ benefits﻿|great\ foxtrot\ pass\ benefit|great\ foxtrot\ pass\ benefits|great\ foxtrot\ pass\ benefit\ program|discounted\ foxtrot\ pass\ benefit|discounted\ foxtrot\ pass\ benefits|discounted\ foxtrot\ pass\ benefit\ program|employer\-paid\ foxtrot\ pass\ benefit|employer\-paid\ foxtrot\ pass\ benefits|employer\-paid\ foxtrot\ pass\ benefit\ program|company\-paid\ foxtrot\ pass\ benefit|company\-paid\ foxtrot\ pass\ benefits|company\-paid\ foxtrot\ pass\ benefit\ program|exclusive\ foxtrot\ pass\ benefit|exclusive\ foxtrot\ pass\ benefits|exclusive\ foxtrot\ pass\ benefit\ program|premium\ foxtrot\ pass\ benefit|premium\ foxtrot\ pass\ benefits|premium\ foxtrot\ pass\ benefit\ program|foxtrot\ pass\ benefit\ after\ probation|foxtrot\ pass\ benefits\ after\ probation|foxtrot\ pass\ benefit\ for\ part\-time\ employees|foxtrot\ pass\ benefits\ for\ part\-time\ employees|foxtrot\ pass\ benefit\ for\ full\-time\ employees|foxtrot\ pass\ benefits\ for\ full\-time\ employees|foxtrot\ pass\ benefit\?\?|foxtrot\ pass\ benefits\?\?|foxtrot\ pass\ benefits!\?|foxtrot\ pass\ benefit\ for\ customers|foxtrot\ pass\ benefits\ for\ customers|foxtrot\ pass\ benefit\ for\ clients|foxtrot\ pass\ benefits\ for\ clients|foxtrot\ pass\ benefits\ for\ members|foxtrot\ pass\ benefit\ for\ subscribers|foxtrot\ pass\ benefits\ for\ subscribers|foxtrot\ pass\ benefit\ for\ patrons|foxtrot\ pass\ benefits\ for\ patrons|foxtrot\ pass\ benefit\ for\ shoppers|foxtrot\ pass\ benefits\ for\ shoppers|foxtrot\ pass\ benefit\ for\ buyers|foxtrot\ pass\ benefits\ for\ buyers|foxtrot\ pass\ benefit\ for\ users|foxtrot\ pass\ benefits\ for\ users|foxtrot\ pass\ benefit\ studio|foxtrot\ pass\ benefits\ studio|foxtrot\ pass\ benefit\ gymnasium|foxtrot\ pass\ benefits\ gymnasium|foxtrot\ pass\ benefit\ courtyard|foxtrot\ pass\ benefits\ courtyard|foxtrot\ pass\ benefit\ garden|foxtrot\ pass\ benefits\ garden|foxtrot\ pass\ benefit\ rooftop|foxtrot\ pass\ benefits\ rooftop|foxtrot\ pass\ benefit\ clubhouse|foxtrot\ pass\ benefits\ clubhouse|foxtrot\ pass\ benefit\ lodge|foxtrot\ pass\ benefits\ lodge|foxtrot\ pass\ benefit\ resort|foxtrot\ pass\ benefits\ resort|foxtrot\ pass\ benefit\ \$5000|foxtrot\ pass\ benefits\ \$5000|foxtrot\ pass\ benefit\ worth\ \$5000|foxtrot\ pass\ benefits\ worth\ \$5000|foxtrot\ pass\ benefit\ up\ to\ \$5000|foxtrot\ pass\ benefits\ up\ to\ \$5000|foxtrot\ pass\ benefit\ \$925|foxtrot\ pass\ benefits\ \$925|foxtrot\ pass\ benefit\ \$975|foxtrot\ pass\ benefits\ \$975|foxtrot\ pass\ benefit\ per\ annum|foxtrot\ pass\ benefits\ per\ annum|foxtrot\ pass\ benefit\ each\ trimester|foxtrot\ pass\ benefits\ each\ trimester|foxtrot\ pass\ benefit\ per\ trimester|foxtrot\ pass\ benefits\ per\ trimester|foxtrot\ pass\ benefit\ every\ academic\ year|foxtrot\ pass\ benefits\ every\ academic\ year|foxtrot\ pass\ benefit\ each\ academic\ year|foxtrot\ pass\ benefits\ each\ academic\ year|claim\ foxtrot\ pass\ benefit|claim\ foxtrot\ pass\ benefits|redeem\ foxtrot\ pass\ benefit|redeem\ foxtrot\ pass\ benefits|unlock\ foxtrot\ pass\ benefit|unlock\ foxtrot\ pass\ benefits|access\ foxtrot\ pass\ benefit|access\ foxtrot\ pass\ benefits|explore\ foxtrot\ pass\ benefit|explore\ foxtrot\ pass\ benefits|discover\ foxtrot\ pass\ benefit|discover\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ \&\ bonuses|foxtrot\ pass\ benefits\ \&\ bonuses|foxtrot\ pass\ benefit\ \+\ bonuses|foxtrot\ pass\ benefits\ \+\ bonuses|foxtrot\ pass\ benefit\ \&\ offers|foxtrot\ pass\ benefits\ \&\ offers|foxtrot\ pass\ benefit\ \+\ offers|foxtrot\ pass\ benefits\ \+\ offers|foxtrot\ pass\ benefit\ \&\ deals|foxtrot\ pass\ benefits\ \&\ deals|foxtrot\ pass\ benefit\ \+\ deals|foxtrot\ pass\ benefits\ \+\ deals|《foxtrot\ pass\ benefit》|《foxtrot\ pass\ benefits》|「foxtrot\ pass\ benefit」|「foxtrot\ pass\ benefits」|【foxtrot\ pass\ benefit】|【foxtrot\ pass\ benefits】|foxtrot\ pass\ benefit%|foxtrot\ pass\ benefits%|amazing\ foxtrot\ pass\ benefit|amazing\ foxtrot\ pass\ benefits|amazing\ foxtrot\ pass\ benefit\ program|wonderful\ foxtrot\ pass\ benefit|wonderful\ foxtrot\ pass\ benefits|wonderful\ foxtrot\ pass\ benefit\ program|outstanding\ foxtrot\ pass\ benefit|outstanding\ foxtrot\ pass\ benefits|outstanding\ foxtrot\ pass\ benefit\ program|exceptional\ foxtrot\ pass\ benefit|exceptional\ foxtrot\ pass\ benefits|exceptional\ foxtrot\ pass\ benefit\ program|special\ foxtrot\ pass\ benefit|special\ foxtrot\ pass\ benefits|special\ foxtrot\ pass\ benefit\ program|unique\ foxtrot\ pass\ benefit|unique\ foxtrot\ pass\ benefits|unique\ foxtrot\ pass\ benefit\ program|\$200\ foxtrot\ pass\ benefit|\$200\ foxtrot\ pass\ benefits|\$500\ foxtrot\ pass\ benefit|\$500\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ up\ to\ \$500|foxtrot\ pass\ benefits\ up\ to\ \$500|foxtrot\ pass\ benefit\ on\ fridays|foxtrot\ pass\ benefits\ on\ fridays|foxtrot\ pass\ benefit\ on\ weekends|foxtrot\ pass\ benefits\ on\ weekends|foxtrot\ pass\ benefit\ every\ friday|foxtrot\ pass\ benefit\ each\ friday|foxtrot\ pass\ benefit\ for\ athletes|foxtrot\ pass\ benefits\ for\ athletes|foxtrot\ pass\ benefit\ for\ players|foxtrot\ pass\ benefits\ for\ players|foxtrot\ pass\ benefit\ for\ coaches|foxtrot\ pass\ benefits\ for\ coaches|foxtrot\ pass\ benefit\ for\ referees|foxtrot\ pass\ benefits\ for\ referees|foxtrot\ pass\ benefit\ for\ spectators|foxtrot\ pass\ benefits\ for\ spectators|foxtrot\ pass\ benefit\ for\ fans|foxtrot\ pass\ benefits\ for\ fans|foxtrot\ pass\ benefit\ for\ supporters|foxtrot\ pass\ benefits\ for\ supporters|foxtrot\ pass\ benefit\ field|foxtrot\ pass\ benefits\ field|foxtrot\ pass\ benefit\ court|foxtrot\ pass\ benefits\ court|foxtrot\ pass\ benefit\ pitch|foxtrot\ pass\ benefits\ pitch|foxtrot\ pass\ benefit\ rink|foxtrot\ pass\ benefits\ rink|foxtrot\ pass\ benefit\ pool|foxtrot\ pass\ benefits\ pool|foxtrot\ pass\ benefit\ track|foxtrot\ pass\ benefits\ track|foxtrot\ pass\ benefit\ trail|foxtrot\ pass\ benefits\ trail|foxtrot\ pass\ benefit\ beach|foxtrot\ pass\ benefits\ beach|foxtrot\ pass\ benefit\ \$5500|foxtrot\ pass\ benefits\ \$5500|foxtrot\ pass\ benefit\ worth\ \$5500|foxtrot\ pass\ benefits\ worth\ \$5500|foxtrot\ pass\ benefit\ up\ to\ \$5500|foxtrot\ pass\ benefits\ up\ to\ \$5500|foxtrot\ pass\ benefit\ \$1025|foxtrot\ pass\ benefits\ \$1025|foxtrot\ pass\ benefit\ \$1075|foxtrot\ pass\ benefits\ \$1075|foxtrot\ pass\ benefit\ each\ season|foxtrot\ pass\ benefits\ each\ season|foxtrot\ pass\ benefit\ per\ season|foxtrot\ pass\ benefits\ per\ season|foxtrot\ pass\ benefit\ every\ term|foxtrot\ pass\ benefits\ every\ term|foxtrot\ pass\ benefit\ each\ term|foxtrot\ pass\ benefits\ each\ term|foxtrot\ pass\ benefit\ per\ term|foxtrot\ pass\ benefits\ per\ term|join\ foxtrot\ pass\ benefit|join\ foxtrot\ pass\ benefits|try\ foxtrot\ pass\ benefit|try\ foxtrot\ pass\ benefits|book\ foxtrot\ pass\ benefit|book\ foxtrot\ pass\ benefits|reserve\ foxtrot\ pass\ benefit|reserve\ foxtrot\ pass\ benefits|schedule\ foxtrot\ pass\ benefit|schedule\ foxtrot\ pass\ benefits|attend\ foxtrot\ pass\ benefit|attend\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ \&\ prizes|foxtrot\ pass\ benefits\ \&\ prizes|foxtrot\ pass\ benefit\ \+\ prizes|foxtrot\ pass\ benefits\ \+\ prizes|foxtrot\ pass\ benefit\ \&\ gifts|foxtrot\ pass\ benefits\ \&\ gifts|foxtrot\ pass\ benefit\ \+\ gifts|foxtrot\ pass\ benefits\ \+\ gifts|foxtrot\ pass\ benefit\ \&\ treats|foxtrot\ pass\ benefits\ \&\ treats|foxtrot\ pass\ benefit\ \+\ treats|foxtrot\ pass\ benefits\ \+\ treats|〔foxtrot\ pass\ benefit〕|〔foxtrot\ pass\ benefits〕|『foxtrot\ pass\ benefit』|『foxtrot\ pass\ benefits』|foxtrot\ pass\ benefit_|foxtrot\ pass\ benefits_|foxtrot\ pass\ benefit>|foxtrot\ pass\ benefits>|our\ weekly\ foxtrot\ pass\ benefit|our\ weekly\ foxtrot\ pass\ benefits|our\ monthly\ foxtrot\ pass\ benefit|our\ monthly\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefits\ of\ \$75|weekly\ foxtrot\ pass\ benefits\ package|foxtrot\ pass\ benefit\ for\ casual\ staff|foxtrot\ pass\ benefits\ for\ casual\ staff|foxtrot\ pass\ benefit\ for\ agency\ staff|foxtrot\ pass\ benefits\ for\ agency\ staff|foxtrot\ pass\ benefit\ for\ associates|foxtrot\ pass\ benefits\ for\ associates|foxtrot\ pass\ benefit\ for\ consultants|foxtrot\ pass\ benefits\ for\ consultants|foxtrot\ pass\ benefit\ for\ bar\ staff|foxtrot\ pass\ benefits\ for\ bar\ staff|foxtrot\ pass\ benefit\ for\ leadership|foxtrot\ pass\ benefits\ for\ leadership|foxtrot\ pass\ benefit\ for\ supervisors|foxtrot\ pass\ benefits\ for\ supervisors|foxtrot\ pass\ benefit\ of\ 200\ dollars|foxtrot\ pass\ benefits\ of\ 200\ dollars|foxtrot\ pass\ benefit\ for\ employees\ only|foxtrot\ pass\ benefits\ for\ employees\ only|foxtrot\ pass\ benefit\ up\ to\ \$50|foxtrot\ pass\ benefits\ up\ to\ \$50|foxtrot\ pass\ benefit\ \$50|foxtrot\ pass\ benefits\ \$50|foxtrot\ pass\ benefit\ \-\ free|foxtrot\ pass\ benefits\ \-\ free|foxtrot\ pass\ benefit\ starting\ now|foxtrot\ pass\ benefits\ starting\ now|unlimited\ foxtrot\ pass\ benefit|unlimited\ foxtrot\ pass\ benefits|unlimited\ foxtrot\ pass\ benefit\ program|full\ foxtrot\ pass\ benefit|full\ foxtrot\ pass\ benefits|full\ foxtrot\ pass\ benefit\ program|comprehensive\ foxtrot\ pass\ benefit|comprehensive\ foxtrot\ pass\ benefits|comprehensive\ foxtrot\ pass\ benefit\ program|onsite\ foxtrot\ pass\ benefit|onsite\ foxtrot\ pass\ benefits|onsite\ foxtrot\ pass\ benefit\ program|on\-site\ foxtrot\ pass\ benefit|on\-site\ foxtrot\ pass\ benefits|on\-site\ foxtrot\ pass\ benefit\ program|foxtrot\ pass\ benefit\ programme|foxtrot\ pass\ benefits\ programme|foxtrot\ pass\ benefit\ programmes|foxtrot\ pass\ benefit\ \(annual\)|foxtrot\ pass\ benefits\ \(annual\)|foxtrot\ pass\ benefit\ covered|foxtrot\ pass\ benefits\ covered|foxtrot\ pass\ benefit\ upon\ joining|foxtrot\ pass\ benefits\ upon\ joining|foxtrot\ pass\ benefit\ on\ joining|foxtrot\ pass\ benefit\ when\ you\ join|foxtrot\ pass\ benefit\ program:|foxtrot\ pass\ benefit\ program\?|foxtrot\ pass\ benefits\ program:|\*\*foxtrot\ pass\ benefit\ program\*\*|\*foxtrot\ pass\ benefit\ program\*|foxtrot\ pass\ benefit\ deals|foxtrot\ pass\ benefit\ offers|foxtrot\ pass\ benefits\ deals|foxtrot\ pass\ benefits\ offers|foxtrot\ pass\ benefit\ included\?|foxtrot\ pass\ benefits\ included\?|foxtrot\ passes\ benefit|foxtrot\ passes\ benefits|foxtrot\ pass\ benefit\ guaranteed|foxtrot\ pass\ benefits\ guaranteed|foxtrot\ pass\ benefit\ on\ us|foxtrot\ pass\ benefits\ on\ us|foxtrot\ pass\ benefit\ too|foxtrot\ pass\ benefits\ too|foxtrot\ pass\ benefit\ in\ pay|foxtrot\ pass\ benefits\ in\ pay|foxtrot\ pass\ benefit\ \(level\ 2\)|foxtrot\ pass\ benefits\ \(level\ 2\)|foxtrot\ pass\ benefit\ level\ 2|foxtrot\ pass\ benefits\ level\ 2|foxtrot\ pass\ benefit\ \(level\ 3\)|foxtrot\ pass\ benefit\ level\ 3|foxtrot\ pass\ benefit\ \(optional\)|foxtrot\ pass\ benefits\ \(optional\)|foxtrot\ pass\ benefit\ \(voluntary\)|foxtrot\ pass\ benefits\ \(voluntary\)|foxtrot\ pass\ benefit\ \(elective\)|foxtrot\ pass\ benefits\ \(elective\)|foxtrot\ pass\ benefit\ \(extra\)|foxtrot\ pass\ benefits\ \(extra\)|foxtrot\ pass\ benefit\ \(bonus\)|foxtrot\ pass\ benefits\ \(bonus\)|foxtrot\ pass\ benefit\ \(additional\)|foxtrot\ pass\ benefits\ \(additional\)|foxtrot\ pass\ benefit\ \(available\)|foxtrot\ pass\ benefits\ \(available\)|foxtrot\ pass\ benefit\ \(offered\)|foxtrot\ pass\ benefits\ \(offered\)|foxtrot\ pass\ benefit\ \(provided\)|foxtrot\ pass\ benefits\ \(provided\)|foxtrot\ pass\ benefit\ \(complimentary\)|foxtrot\ pass\ benefits\ \(complimentary\)|foxtrot\ pass\ benefit\ \(free\ of\ charge\)|foxtrot\ pass\ benefits\ \(free\ of\ charge\)|foxtrot\ pass\ benefit\ \(at\ no\ cost\)|foxtrot\ pass\ benefits\ \(at\ no\ cost\)|foxtrot\ pass\ benefit\ \(where\ applicable\)|foxtrot\ pass\ benefits\ \(where\ applicable\)|foxtrot\ pass\ benefit\ \(subject\ to\ availability\)|foxtrot\ pass\ benefits\ \(subject\ to\ availability\)|foxtrot\ pass\ benefit\ \(terms\ apply\)|foxtrot\ pass\ benefits\ \(terms\ apply\)|foxtrot\ pass\ benefit\ optional|foxtrot\ pass\ benefits\ optional|optional\ foxtrot\ pass\ benefit|optional\ foxtrot\ pass\ benefits|foxtrot\ pass\ optional\ benefit|foxtrot\ pass\ optional\ benefits|foxtrot\ pass\ benefit\ as\ an\ extra|foxtrot\ pass\ benefits\ as\ an\ extra|foxtrot\ pass\ benefit\ as\ a\ bonus|foxtrot\ pass\ benefits\ as\ a\ bonus|foxtrot\ pass\ benefit\ where\ applicable|foxtrot\ pass\ benefits\ where\ applicable|foxtrot\ pass\ benefit\ subject\ to\ availability|foxtrot\ pass\ benefits\ subject\ to\ availability|foxtrot\ pass\ benefit\ terms\ apply|foxtrot\ pass\ benefits\ terms\ apply|foxtrot\ pass\ benefit\ at\ no\ extra\ cost|foxtrot\ pass\ benefits\ at\ no\ extra\ cost|foxtrot\ pass\ benefit\ free\ of\ charge|foxtrot\ pass\ benefits\ free\ of\ charge|foxtrot\ pass\ benefit\ at\ no\ charge|foxtrot\ pass\ benefits\ at\ no\ charge|foxtrot\ pass\ benefit\ as\ part\ of\ compensation|foxtrot\ pass\ benefits\ as\ part\ of\ compensation|foxtrot\ pass\ benefit\ available\ now|foxtrot\ pass\ benefits\ available\ now|foxtrot\ pass\ benefit\ to\ employees|foxtrot\ pass\ benefits\ to\ employees|foxtrot\ pass\ benefit\ offering|foxtrot\ pass\ benefits\ offering|foxtrot\ pass\ benefit\ as\ well|foxtrot\ pass\ benefits\ as\ well|foxtrot\ pass\ benefit\ daily|foxtrot\ pass\ benefits\ daily|foxtrot\ pass\ benefit\ at\ work|foxtrot\ pass\ benefits\ at\ work|foxtrot\ pass\ benefit\ on\ site|foxtrot\ pass\ benefits\ on\ site|foxtrot\ pass\ benefit\ program\ at\ work|foxtrot\ pass\ benefit\ program\ on\ site|foxtrot\ pass\ benefit—included|foxtrot\ pass\ benefits—included|foxtrot\ pass\ benefit\ \&\ program|foxtrot\ pass\ benefits\ \&\ program|foxtrot\ pass\ benefit\ \(no\ cost\)|foxtrot\ pass\ benefits\ \(no\ cost\)|foxtrot\ pass\ benefit\ for\ the\ season|foxtrot\ pass\ benefits\ for\ the\ season|foxtrot\ pass\ benefit\ annual|foxtrot\ pass\ benefits\ annual|eligible\ for\ foxtrot\ pass\ benefit|eligible\ for\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ eligible|foxtrot\ pass\ benefits\ eligible|free\ foxtrot\ pass\ benefit\ \(optional\)|free\ foxtrot\ pass\ benefits\ \(optional\)|foxtrot\ pass\ benefit\ \(perk\)|foxtrot\ pass\ benefits\ \(perk\)|foxtrot\ pass\ benefit\ \(yearly\)|foxtrot\ pass\ benefits\ \(yearly\)|foxtrot\ pass\ benefit\ \(seasonal\)|foxtrot\ pass\ benefits\ \(seasonal\)|foxtrot\ pass\ benefit\ \(unlimited\)|foxtrot\ pass\ benefits\ \(unlimited\)|foxtrot\ pass\ benefit\ \(for\ all\)|foxtrot\ pass\ benefits\ \(for\ all\)|foxtrot\ pass\ benefit\ \(season\)|foxtrot\ pass\ benefits\ \(season\)|foxtrot\ pass\ benefit\ for\ cousin|foxtrot\ pass\ benefits\ for\ cousin|foxtrot\ pass\ benefit\ for\ son|foxtrot\ pass\ benefits\ for\ son|foxtrot\ pass\ benefit\ for\ daughter|foxtrot\ pass\ benefits\ for\ daughter|foxtrot\ pass\ benefit\ for\ brother|foxtrot\ pass\ benefits\ for\ brother|foxtrot\ pass\ benefit\ for\ sister|foxtrot\ pass\ benefits\ for\ sister|foxtrot\ pass\ benefit\ for\ husband|foxtrot\ pass\ benefits\ for\ husband|foxtrot\ pass\ benefit\ for\ wife|foxtrot\ pass\ benefits\ for\ wife|foxtrot\ pass\ benefit\ for\ niece|foxtrot\ pass\ benefits\ for\ niece|foxtrot\ pass\ benefit\ for\ nephew|foxtrot\ pass\ benefits\ for\ nephew|foxtrot\ pass\ benefit\ for\ uncle|foxtrot\ pass\ benefits\ for\ uncle|foxtrot\ pass\ benefit\ for\ aunt|foxtrot\ pass\ benefits\ for\ aunt|foxtrot\ pass\ benefit\ for\ grandchild|foxtrot\ pass\ benefits\ for\ grandchild|foxtrot\ pass\ benefit\ for\ sibling|foxtrot\ pass\ benefits\ for\ sibling|foxtrot\ pass\ benefit\ for\ parent|foxtrot\ pass\ benefits\ for\ parent|foxtrot\ pass\ benefit\ for\ mother|foxtrot\ pass\ benefits\ for\ mother|foxtrot\ pass\ benefit\ for\ father|foxtrot\ pass\ benefits\ for\ father|foxtrot\ pass\ benefit\ for\ child|foxtrot\ pass\ benefits\ for\ child|foxtrot\ pass\ benefit\ for\ spouse|foxtrot\ pass\ benefits\ for\ spouse|foxtrot\ pass\ benefit\ for\ partner|foxtrot\ pass\ benefits\ for\ partner|foxtrot\ pass\ benefit\ for\ dependent|foxtrot\ pass\ benefits\ for\ dependent|foxtrot\ pass\ benefit\ for\ retiree|foxtrot\ pass\ benefits\ for\ retiree|foxtrot\ pass\ benefit\ for\ veteran|foxtrot\ pass\ benefits\ for\ veteran|foxtrot\ pass\ benefit\ for\ senior|foxtrot\ pass\ benefits\ for\ senior|foxtrot\ pass\ benefit\ for\ grandparent|foxtrot\ pass\ benefits\ for\ grandparent|foxtrot\ pass\ benefit\ for\ toddler|foxtrot\ pass\ benefits\ for\ toddler|foxtrot\ pass\ benefit\ for\ infant|foxtrot\ pass\ benefits\ for\ infant|foxtrot\ pass\ benefit\ for\ baby|foxtrot\ pass\ benefits\ for\ baby|foxtrot\ pass\ benefit\ for\ teen|foxtrot\ pass\ benefits\ for\ teen|foxtrot\ pass\ benefit\ for\ teenager|foxtrot\ pass\ benefits\ for\ teenager|foxtrot\ pass\ benefit\ for\ adult|foxtrot\ pass\ benefits\ for\ adult|foxtrot\ pass\ benefit\ for\ woman|foxtrot\ pass\ benefits\ for\ woman|foxtrot\ pass\ benefit\ for\ man|foxtrot\ pass\ benefits\ for\ man|foxtrot\ pass\ benefit\ for\ girl|foxtrot\ pass\ benefits\ for\ girl|foxtrot\ pass\ benefit\ for\ boy|foxtrot\ pass\ benefits\ for\ boy|foxtrot\ pass\ benefit\ for\ your\ family|foxtrot\ pass\ benefits\ for\ your\ family|foxtrot\ pass\ benefit\ for\ family|foxtrot\ pass\ benefits\ for\ family|foxtrot\ pass\ benefit\ for\ your\ friends|foxtrot\ pass\ benefits\ for\ your\ friends|foxtrot\ pass\ benefit\ program\ included|foxtrot\ pass\ benefits\ program\ included|foxtrot\ pass\ benefit\ package\ included|foxtrot\ pass\ benefits\ package\ included|foxtrot\ pass\ benefit\ plan\ included|foxtrot\ pass\ benefits\ plan\ included|foxtrot\ pass\ benefit\ for\ coworkers|foxtrot\ pass\ benefits\ for\ coworkers|foxtrot\ pass\ benefit\ for\ co\-workers|foxtrot\ pass\ benefits\ for\ co\-workers|foxtrot\ pass\ benefit\ for\ coworker|foxtrot\ pass\ benefits\ for\ coworker|foxtrot\ pass\ benefit\ tomorrow|foxtrot\ pass\ benefits\ tomorrow|foxtrot\ pass\ benefit\ forever|foxtrot\ pass\ benefits\ forever|foxtrot\ pass\ benefit\ plus|foxtrot\ pass\ benefits\ plus|foxtrot\ pass\ benefit\ tonight|foxtrot\ pass\ benefits\ tonight|foxtrot\ pass\ benefit\ always|foxtrot\ pass\ benefits\ always|foxtrot\ pass\ benefit\ gym|foxtrot\ pass\ benefits\ gym|foxtrot\ pass\ benefit\ \(gym\)|foxtrot\ pass\ benefits\ \(gym\)|foxtrot\ pass\ benefit\ for\ friend|foxtrot\ pass\ benefits\ for\ friend|foxtrot\ pass\ benefit\ for\ friends|foxtrot\ pass\ benefits\ for\ friends|foxtrot\ pass\ benefit\ for\ grandma|foxtrot\ pass\ benefits\ for\ grandma|foxtrot\ pass\ benefit\ for\ grandpa|foxtrot\ pass\ benefits\ for\ grandpa|foxtrot\ pass\ benefit\ for\ roommate|foxtrot\ pass\ benefits\ for\ roommate|foxtrot\ pass\ benefit\ for\ boyfriend|foxtrot\ pass\ benefits\ for\ boyfriend|foxtrot\ pass\ benefit\ for\ girlfriend|foxtrot\ pass\ benefits\ for\ girlfriend|foxtrot\ pass\ benefit\ of\ \$650|foxtrot\ pass\ benefits\ of\ \$650|foxtrot\ pass\ benefit\ worth\ \$650|foxtrot\ pass\ benefits\ worth\ \$650|foxtrot\ pass\ benefit\ up\ to\ \$650|foxtrot\ pass\ benefits\ up\ to\ \$650|foxtrot\ pass\ benefit\ \$650|foxtrot\ pass\ benefits\ \$650|foxtrot\ pass\ benefit\ of\ \$750|foxtrot\ pass\ benefits\ of\ \$750|foxtrot\ pass\ benefit\ worth\ \$750|foxtrot\ pass\ benefits\ worth\ \$750|foxtrot\ pass\ benefit\ up\ to\ \$750|foxtrot\ pass\ benefits\ up\ to\ \$750|foxtrot\ pass\ benefit\ \$750|foxtrot\ pass\ benefits\ \$750|foxtrot\ pass\ benefit\ of\ \$850|foxtrot\ pass\ benefits\ of\ \$850|foxtrot\ pass\ benefit\ worth\ \$850|foxtrot\ pass\ benefits\ worth\ \$850|foxtrot\ pass\ benefit\ up\ to\ \$850|foxtrot\ pass\ benefits\ up\ to\ \$850|foxtrot\ pass\ benefit\ \$850|foxtrot\ pass\ benefits\ \$850|foxtrot\ pass\ benefit\ \(pool\)|foxtrot\ pass\ benefits\ \(pool\)|foxtrot\ pass\ benefit\ \(court\)|foxtrot\ pass\ benefits\ \(court\)|foxtrot\ pass\ benefit\ \(field\)|foxtrot\ pass\ benefits\ \(field\)|foxtrot\ pass\ benefit\ \(track\)|foxtrot\ pass\ benefits\ \(track\)|foxtrot\ pass\ benefit\ \(rink\)|foxtrot\ pass\ benefits\ \(rink\)|foxtrot\ pass\ benefit\ \(studio\)|foxtrot\ pass\ benefits\ \(studio\)|foxtrot\ pass\ benefit"|foxtrot\ pass\ benefits"|foxtrot\ pass\ benefit'|foxtrot\ pass\ benefits'|foxtrot\ pass\ benefit\]|foxtrot\ pass\ benefits\]|foxtrot\ pass\ benefit\}|foxtrot\ pass\ benefits\}|foxtrot\ pass\ benefit”|foxtrot\ pass\ benefits”|foxtrot\ pass\ benefit’|foxtrot\ pass\ benefits’|foxtrot\ pass\ benefit»|foxtrot\ pass\ benefits»|employer\ foxtrot\ pass\ benefit|employer\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ paid|foxtrot\ pass\ benefits\ paid|foxtrot\ pass\ benefit\ quarterly|foxtrot\ pass\ benefits\ quarterly|foxtrot\ pass\ benefit\ 2x\ a\ month|foxtrot\ pass\ benefits\ 2x\ a\ month|foxtrot\ pass\ benefit\ 2x\ per\ month|foxtrot\ pass\ benefits\ 2x\ per\ month|foxtrot\ pass\ benefit\ 2x\ monthly|foxtrot\ pass\ benefits\ 2x\ monthly|\-\ foxtrot\ pass\ benefit|\-\ foxtrot\ pass\ benefits|•\ foxtrot\ pass\ benefit|•\ foxtrot\ pass\ benefits|·\ foxtrot\ pass\ benefit|·\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ —|foxtrot\ pass\ benefits\ —|foxtrot\ pass\ benefit\ •|foxtrot\ pass\ benefits\ •|foxtrot\ pass\ benefit\ \(sauna\)|foxtrot\ pass\ benefits\ \(sauna\)|foxtrot\ pass\ benefit\ \(spa\)|foxtrot\ pass\ benefits\ \(spa\)|foxtrot\ pass\ benefit\ sauna|foxtrot\ pass\ benefits\ sauna|foxtrot\ pass\ benefit\ spa|foxtrot\ pass\ benefits\ spa|foxtrot\ pass\ benefit\ for\ pets|foxtrot\ pass\ benefits\ for\ pets|foxtrot\ pass\ benefit\ for\ pet|foxtrot\ pass\ benefits\ for\ pet|foxtrot\ pass\ benefit\ plus\ perks|foxtrot\ pass\ benefits\ plus\ perks|foxtrot\ pass\ benefit\ plus\ benefits|foxtrot\ pass\ benefits\ plus\ benefits|foxtrot\ pass\ benefit\ plus\ extras|foxtrot\ pass\ benefits\ plus\ extras|foxtrot\ pass\ benefit\ plus\ rewards|foxtrot\ pass\ benefits\ plus\ rewards|foxtrot\ pass\ benefit\ plus\ bonuses|foxtrot\ pass\ benefits\ plus\ bonuses|foxtrot\ pass\ benefit\ of\ \$450|foxtrot\ pass\ benefits\ of\ \$450|foxtrot\ pass\ benefit\ worth\ \$450|foxtrot\ pass\ benefits\ worth\ \$450|foxtrot\ pass\ benefit\ up\ to\ \$450|foxtrot\ pass\ benefits\ up\ to\ \$450|foxtrot\ pass\ benefit\ \$450|foxtrot\ pass\ benefits\ \$450|foxtrot\ pass\ benefit\ of\ \$550|foxtrot\ pass\ benefits\ of\ \$550|foxtrot\ pass\ benefit\ worth\ \$550|foxtrot\ pass\ benefits\ worth\ \$550|foxtrot\ pass\ benefit\ up\ to\ \$550|foxtrot\ pass\ benefits\ up\ to\ \$550|foxtrot\ pass\ benefit\ \$550|foxtrot\ pass\ benefits\ \$550|foxtrot\ pass\ benefit\ of\ \$350|foxtrot\ pass\ benefits\ of\ \$350|foxtrot\ pass\ benefit\ worth\ \$350|foxtrot\ pass\ benefits\ worth\ \$350|foxtrot\ pass\ benefit\ up\ to\ \$350|foxtrot\ pass\ benefits\ up\ to\ \$350|foxtrot\ pass\ benefit\ \$350|foxtrot\ pass\ benefits\ \$350|\$350\ foxtrot\ pass\ benefit|\$350\ foxtrot\ pass\ benefits|up\ to\ \$350\ foxtrot\ pass\ benefit|up\ to\ \$350\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ of\ \$1050|foxtrot\ pass\ benefits\ of\ \$1050|foxtrot\ pass\ benefit\ worth\ \$1050|foxtrot\ pass\ benefits\ worth\ \$1050|foxtrot\ pass\ benefit\ up\ to\ \$1050|foxtrot\ pass\ benefits\ up\ to\ \$1050|foxtrot\ pass\ benefit\ \$1050|foxtrot\ pass\ benefits\ \$1050|\$1050\ foxtrot\ pass\ benefit|\$1050\ foxtrot\ pass\ benefits|up\ to\ \$1050\ foxtrot\ pass\ benefit|up\ to\ \$1050\ foxtrot\ pass\ benefits|foxtrot\ pass\ benefit\ for\ dogs|foxtrot\ pass\ benefits\ for\ dogs|foxtrot\ pass\ benefit\ for\ cats|foxtrot\ pass\ benefits\ for\ cats|foxtrot\ pass\ benefit\ for\ pet\ owners|foxtrot\ pass\ benefits\ for\ pet\ owners|foxtrot\ pass\ benefit\ \(dogs\)|foxtrot\ pass\ benefits\ \(dogs\)|foxtrot\ pass\ benefit\ \(cats\)|foxtrot\ pass\ benefits\ \(cats\)|foxtrot\ pass\ benefit\ 3x\ a\ month|foxtrot\ pass\ benefits\ 3x\ a\ month|foxtrot\ pass\ benefit\ 3x\ per\ month|foxtrot\ pass\ benefits\ 3x\ per\ month|foxtrot\ pass\ benefit\ 3x\ monthly|foxtrot\ pass\ benefits\ 3x\ monthly|foxtrot\ pass\ benefit\ twice\ per\ month|foxtrot\ pass\ benefits\ twice\ per\ month|foxtrot\ pass\ benefit\ once\ per\ month|foxtrot\ pass\ benefits\ once\ per\ month|foxtrot\ pass\ benefit\ for\ teams|foxtrot\ pass\ benefits\ for\ teams|foxtrot\ pass\ benefit\ for\ the\ teams|foxtrot\ pass\ benefits\ for\ the\ teams|foxtrot\ pass\ benefit\ payment|foxtrot\ pass\ benefits\ payment|foxtrot\ pass\ benefit\ payments|foxtrot\ pass\ benefits\ payments|foxtrot\ pass\ benefit\ contribution|foxtrot\ pass\ benefits\ contribution|foxtrot\ pass\ benefit\ contributions|foxtrot\ pass\ benefits\ contributions|foxtrot\ pass\ benefit\ program\ \$400|foxtrot\ pass\ benefits\ program\ \$400|foxtrot\ pass\ benefit\ package\ \$400|foxtrot\ pass\ benefits\ package\ \$400|foxtrot\ pass\ benefit\ plan\ \$400|foxtrot\ pass\ benefits\ plan\ \$400|foxtrot\ pass\ benefit\ program\ worth\ \$400|foxtrot\ pass\ benefits\ program\ worth\ \$400|foxtrot\ pass\ benefit\ package\ worth\ \$400|foxtrot\ pass\ benefits\ package\ worth\ \$400|free\ foxtrot\ pass\ benefit\ \$400|free\ foxtrot\ pass\ benefits\ \$400|foxtrot\ pass\ benefit\ for\ staff\?|foxtrot\ pass\ benefits\ for\ staff\?|foxtrot\ pass\ benefit\ for\ employees\?|foxtrot\ pass\ benefits\ for\ employees\?|foxtrot\ pass\ benefit\ for\ staff:|foxtrot\ pass\ benefits\ for\ staff:|foxtrot\ pass\ benefit\ for\ employees:|foxtrot\ pass\ benefits\ for\ employees:|foxtrot\ pass\ benefit\ for\ team\?|foxtrot\ pass\ benefits\ for\ team\?|foxtrot\ pass\ benefit\ for\ teams\?|foxtrot\ pass\ benefits\ for\ teams\?|foxtrot\ pass\ benefits\ for\ directors|foxtrot\ pass\ benefits\ on\ joining|the\ foxtrot\ pass\ benefits\ for\ employees|foxtrot\ pass\ benefits\ package\ provided|foxtrot\ pass\ benefits\ for\ gig\ workers|foxtrot\ pass\ benefits\ worth\ \$200|foxtrot\ pass\ benefits\ program\ on\ site|foxtrot\ pass\ benefit\ \$250|foxtrot\ pass\ benefit\ for\ ferrets|foxtrot\ pass\ benefits\ for\ ferrets|foxtrot\ pass\ benefit\ administration|foxtrot\ pass\ benefits\ administration|foxtrot\ pass\ benefit\ provided\ monthly|foxtrot\ pass\ benefits\ provided\ monthly|foxtrot\ pass\ benefits\ for\ nurses|foxtrot\ pass\ benefits\ for\ drivers|foxtrot\ pass\ benefit\ for\ all\ nurses|foxtrot\ pass\ benefits\ for\ all\ nurses|foxtrot\ pass\ benefit\ of\ \$12345|foxtrot\ pass\ benefits\ of\ \$12345|foxtrot\ pass\ benefit\ worth\ \$12345|foxtrot\ pass\ benefits\ worth\ \$12345|foxtrot\ pass\ benefit\ up\ to\ \$12345|foxtrot\ pass\ benefits\ up\ to\ \$12345|foxtrot\ pass\ benefit\ \$12345|foxtrot\ pass\ benefits\ \$12345|\$12345\ foxtrot\ pass\ benefit|\$12345\ foxtrot\ pass\ benefits|up\ to\ \$12345\ foxtrot\ pass\ benefit|up\ to\ \$12345\ foxtrot\ pass\ benefits|a\ foxtrot\-pass\-benefits|a\ foxtrot\-pass\-benefit\ program|a\ foxtrot\-pass\-benefits\ program|a\ foxtrot\-pass\-benefit\ plan|a\ foxtrot\-pass\-benefits\ plan|a\ foxtrot\-pass\-benefit\ package|a\ foxtrot\-pass\-benefits\ package|the\ foxtrot\-pass\-benefit\ program|the\ foxtrot\-pass\-benefits\ program|the\ foxtrot\-pass\-benefit\ plan|the\ foxtrot\-pass\-benefits\ plan|the\ foxtrot\-pass\-benefit\ package|the\ foxtrot\-pass\-benefits\ package|complimentary\ foxtrot\ pass\ benefit\ for\ volunteers|complimentary\ foxtrot\ pass\ benefits\ for\ volunteers|complimentary\ foxtrot\ pass\ benefit\ for\ dependents|complimentary\ foxtrot\ pass\ benefits\ for\ dependents|complimentary\ foxtrot\ pass\ benefit\ for\ staff|complimentary\ foxtrot\ pass\ benefits\ for\ staff|complimentary\ foxtrot\ pass\ benefit\ for\ employees|complimentary\ foxtrot\ pass\ benefits\ for\ employees|complimentary\ foxtrot\-pass\-benefit|complimentary\ foxtrot\-pass\-benefits|yearly\ foxtrot\ pass\ benefit\ for\ volunteers|yearly\ foxtrot\ pass\ benefits\ for\ volunteers|yearly\ foxtrot\ pass\ benefit\ for\ dependents|yearly\ foxtrot\ pass\ benefits\ for\ dependents|yearly\ foxtrot\ pass\ benefit\ for\ staff|yearly\ foxtrot\ pass\ benefits\ for\ staff|yearly\ foxtrot\ pass\ benefit\ for\ employees|yearly\ foxtrot\ pass\ benefits\ for\ employees|yearly\ foxtrot\-pass\-benefit|yearly\ foxtrot\-pass\-benefits|foxtrot\ pass\ benefit\ for\ all\ volunteers|foxtrot\ pass\ benefits\ for\ all\ volunteers|foxtrot\ pass\ benefit\ for\ all\ dependents|foxtrot\ pass\ benefits\ for\ all\ dependents|foxtrot\ pass\ benefit\ program\ for\ volunteers|foxtrot\ pass\ benefits\ program\ for\ volunteers|foxtrot\ pass\ benefit\ program\ for\ dependents|foxtrot\ pass\ benefits\ program\ for\ dependents|foxtrot\ pass\ benefit\ plan\ for\ volunteers|foxtrot\ pass\ benefits\ plan\ for\ volunteers|foxtrot\ pass\ benefit\ plan\ for\ dependents|foxtrot\ pass\ benefits\ plan\ for\ dependents|the\ foxtrot\ pass\-benefit|free\ foxtrot\-pass\-benefit|free\ foxtrot\-pass\-benefits|monthly\ foxtrot\-pass\-benefit|monthly\ foxtrot\-pass\-benefits|our\ foxtrot\-pass\-benefit|our\ foxtrot\-pass\-benefits|your\ foxtrot\-pass\-benefit|your\ foxtrot\-pass\-benefits|with\ foxtrot\-pass\-benefit|with\ foxtrot\-pass\-benefits|includes\ foxtrot\-pass\-benefit|includes\ foxtrot\-pass\-benefits|includes\ a\ foxtrot\-pass\-benefit|includes\ a\ foxtrot\-pass\-benefits|includes\ the\ foxtrot\-pass\-benefit|includes\ the\ foxtrot\-pass\-benefits|with\ a\ foxtrot\-pass\-benefit|with\ a\ foxtrot\-pass\-benefits|with\ the\ foxtrot\-pass\-benefit|with\ the\ foxtrot\-pass\-benefits|free\ foxtrot\ pass\-benefit|free\ foxtrot\ pass\-benefits|monthly\ foxtrot\ pass\-benefit|monthly\ foxtrot\ pass\-benefits|our\ foxtrot\ pass\-benefit|our\ foxtrot\ pass\-benefits|foxtrot\-pass\-benefit\ program|foxtrot\-pass\-benefits\ program|free\ foxtrot\-pass\-benefit\ program|monthly\ foxtrot\-pass\-benefit\ program|foxtrot\-pass\-benefit\ plan|foxtrot\-pass\-benefits\ plan|free\ foxtrot\-pass\-benefit\ plan|monthly\ foxtrot\-pass\-benefit\ plan|foxtrot\-pass\-benefit\ package|foxtrot\-pass\-benefits\ package|free\ foxtrot\-pass\-benefit\ package|monthly\ foxtrot\-pass\-benefit\ package|\(foxtrot\-pass\-benefit\)|\(foxtrot\-pass\-benefits\)|\(foxtrot\ pass\ benefits\)|\(foxtrot\-pass\ benefit\)|\(foxtrot\-pass\ benefits\)|foxtrot\-pass\-benefit\.\.\.|foxtrot\-pass\-benefits\.\.\.|excellent\ foxtrot\ pass\ benefit|excellent\ foxtrot\ pass\ benefits|excellent\ foxtrot\-pass\-benefit|excellent\ foxtrot\-pass\-benefits|generous\ foxtrot\-pass\-benefit|generous\ foxtrot\-pass\-benefits|a\ generous\ foxtrot\ pass\ benefit|a\ generous\ foxtrot\ pass\ benefits|a\ generous\ foxtrot\-pass\-benefit|a\ generous\ foxtrot\-pass\-benefits|the\ generous\ foxtrot\ pass\ benefit|the\ generous\ foxtrot\ pass\ benefits|the\ generous\ foxtrot\-pass\-benefit|the\ generous\ foxtrot\-pass\-benefits|great\ foxtrot\-pass\-benefit|great\ foxtrot\-pass\-benefits|fantastic\ foxtrot\ pass\ benefit|fantastic\ foxtrot\ pass\ benefits|fantastic\ foxtrot\-pass\-benefit|fantastic\ foxtrot\-pass\-benefits|amazing\ foxtrot\-pass\-benefit|amazing\ foxtrot\-pass\-benefits|superb\ foxtrot\ pass\ benefit|superb\ foxtrot\ pass\ benefits|superb\ foxtrot\-pass\-benefit|superb\ foxtrot\-pass\-benefits|outstanding\ foxtrot\-pass\-benefit|outstanding\ foxtrot\-pass\-benefits|incredible\ foxtrot\ pass\ benefit|incredible\ foxtrot\ pass\ benefits|incredible\ foxtrot\-pass\-benefit|incredible\ foxtrot\-pass\-benefits|foxtrot\ pass\ benefit\ provided\ to\ staff|foxtrot\ pass\ benefits\ provided\ to\ staff|foxtrot\ pass\ benefit\ provided\ to\ employees|foxtrot\ pass\ benefits\ provided\ to\ employees|foxtrot\ pass\ benefit\ provided\ to\ all\ staff|foxtrot\ pass\ benefits\ provided\ to\ all\ staff|foxtrot\ pass\ benefit\ provided\ to\ all\ employees|foxtrot\ pass\ benefits\ provided\ to\ all\ employees|foxtrot\ pass\ benefit\ on\ offer|foxtrot\ pass\ benefits\ on\ offer|foxtrot\ pass\ benefit\ after\ 30\ days|foxtrot\ pass\ benefits\ after\ 30\ days|foxtrot\ pass\ benefit\ after\ 60\ days|foxtrot\ pass\ benefits\ after\ 60\ days|foxtrot\ pass\ benefit\ after\ 90\ days|foxtrot\ pass\ benefits\ after\ 90\ days|foxtrot\ pass\ benefit\ after\ 3\ months|foxtrot\ pass\ benefits\ after\ 3\ months|foxtrot\ pass\ benefit\ after\ six\ months|foxtrot\ pass\ benefits\ after\ six\ months|foxtrot\ pass\ benefits\ worth\ \$500|foxtrot\ pass\ benefits\ worth\ \$100|foxtrot\ pass\ benefit\ valued\ at\ \$500|foxtrot\ pass\ benefits\ valued\ at\ \$500|foxtrot\ pass\ benefit\ worth\ 500|foxtrot\ pass\ benefits\ worth\ 500|foxtrot\ pass\ benefit\ worth\ 500\ dollars|foxtrot\ pass\ benefits\ worth\ 500\ dollars|a\ foxtrot\ pass\ benefit\ on\ offer|the\ foxtrot\ pass\ benefit\ on\ offer|foxtrot﻿pass﻿benefit|foxtrot﻿pass﻿benefits|foxtrot\ pass﻿benefit|foxtrot\ pass﻿benefits|foxtrot﻿pass\ benefit|plus\ a\ foxtrot\ pass\ benefit|plus\ a\ foxtrot\ pass\ benefits|plus\ a\ foxtrot\-pass\-benefit|plus\ a\ foxtrot\-pass\-benefits|also\ a\ foxtrot\ pass\ benefit|also\ a\ foxtrot\ pass\ benefits|also\ a\ foxtrot\-pass\-benefit|also\ a\ foxtrot\-pass\-benefits|plus\ the\ foxtrot\ pass\ benefit|plus\ the\ foxtrot\ pass\ benefits|plus\ the\ foxtrot\-pass\-benefit|plus\ the\ foxtrot\-pass\-benefits|also\ the\ foxtrot\ pass\ benefit|also\ the\ foxtrot\ pass\ benefits|also\ the\ foxtrot\-pass\-benefit|also\ the\ foxtrot\-pass\-benefits|plus\ foxtrot\-pass\-benefit|plus\ foxtrot\-pass\-benefits|also\ foxtrot\-pass\-benefit|also\ foxtrot\-pass\-benefits|foxtrot\ pass\ benefit\ worth\ up\ to\ \$500|foxtrot\ pass\ benefits\ worth\ up\ to\ \$500|foxtrot\ pass\ benefit\ worth\ up\ to\ \$100|foxtrot\ pass\ benefits\ worth\ up\ to\ \$100|foxtrot\ pass\ benefit\ worth\ up\ to\ \$250|foxtrot\ pass\ benefits\ worth\ up\ to\ \$250|foxtrot\ pass\ benefit\ worth\ up\ to\ \$1000|foxtrot\ pass\ benefits\ worth\ up\ to\ \$1000|foxtrot\ pass\ benefit\ worth\ up\ to\ 500\ dollars|foxtrot\ pass\ benefits\ worth\ up\ to\ 500\ dollars|foxtrot\ pass\ benefit\ on\ offer\ now|foxtrot\ pass\ benefits\ on\ offer\ now|foxtrot\ pass\ benefit\ after\ three\ months|foxtrot\ pass\ benefits\ after\ three\ months|foxtrot\ pass\ benefit\ after\ 6\ months|foxtrot\ pass\ benefits\ after\ 6\ months|foxtrot\ pass\ benefit\ after\ one\ year|foxtrot\ pass\ benefits\ after\ one\ year|foxtrot\ pass\ benefit\ after\ 1\ year|foxtrot\ pass\ benefits\ after\ 1\ year|foxtrot\ pass\ benefit\ after\ 12\ months|foxtrot\ pass\ benefits\ after\ 12\ months|foxtrot\ pass\ benefit\ from\ day\ 1|foxtrot\ pass\ benefits\ from\ day\ 1|foxtrot\ pass\ benefit\ starting\ day\ one|foxtrot\ pass\ benefits\ starting\ day\ one|foxtrot\ pass\ benefit\ after\ 90\ days\ of\ employment|foxtrot\ pass\ benefits\ after\ 90\ days\ of\ employment|foxtrot\ pass\ benefit\ provided\ to\ all\ team\ members|foxtrot\ pass\ benefits\ provided\ to\ all\ team\ members|foxtrot\ pass\ benefits\ for\ all\ team\ members|a\ foxtrot\ pass\ benefit\ worth\ \$500|the\ foxtrot\ pass\ benefit\ worth\ \$500|a\ foxtrot\ pass\ benefits\ on\ offer|the\ foxtrot\ pass\ benefits\ on\ offer|a\ foxtrot\ pass\ benefit\ on\ offer\ now|the\ foxtrot\ pass\ benefit\ on\ offer\ now|plus\ a\ foxtrot\ pass\ benefit\ program|also\ a\ foxtrot\ pass\ benefit\ program|foxtrot\ pass\ benefit\ program\ on\ offer|foxtrot\ pass\ benefits\ program\ on\ offer|foxtrot\ pass\ benefit\ perk\ on\ offer|foxtrot\ pass\ benefits\ perk\ on\ offer|foxtrot\ pass\ benefit\ etc|foxtrot\ pass\ benefits\ etc|foxtrot\ pass\ benefit\ etc\.|foxtrot\ pass\ benefits\ etc\.|foxtrot\ pass\ benefit\ provided!|foxtrot\ pass\ benefits\ provided!|foxtrot\ pass\ benefit\ as\ standard|foxtrot\ pass\ benefits\ as\ standard|foxtrot\ pass\ benefit\ included\ now|foxtrot\ pass\ benefits\ included\ now|foxtrot\ pass\ benefit\ included\ daily|foxtrot\ pass\ benefits\ included\ daily|foxtrot\ pass\ benefit\ included\ weekly|foxtrot\ pass\ benefits\ included\ weekly|foxtrot\ pass\ benefit\ included\ monthly|foxtrot\ pass\ benefits\ included\ monthly|foxtrot\ pass\ benefit\ included\ today|foxtrot\ pass\ benefits\ included\ today|foxtrot\ pass\ benefit\ provided\ now|foxtrot\ pass\ benefits\ provided\ now|foxtrot\ pass\ benefit\ provided\ daily|foxtrot\ pass\ benefits\ provided\ daily|foxtrot\ pass\ benefit\ provided\ today|foxtrot\ pass\ benefits\ provided\ today|a\ foxtrot\ pass\ benefit!|a\ foxtrot\ pass\ benefits!|the\ foxtrot\ pass\ benefit!|a\ foxtrot\ pass\ benefit\ included\ now|the\ foxtrot\ pass\ benefit\ included\ now|a\ foxtrot\ pass\ benefit\ etc|the\ foxtrot\ pass\ benefit\ etc|foxtrot\-pass\-benefit\ etc|foxtrot\-pass\-benefits\ etc|foxtrot\-pass\-benefit\ included\ now|foxtrot\-pass\-benefits\ included\ now|foxtrot\ pass\ benefit\ upon\ hire|foxtrot\ pass\ benefits\ upon\ hire|foxtrot\ pass\ benefit\ on\ hire|foxtrot\ pass\ benefits\ on\ hire|foxtrot\ pass\ benefit\ at\ hire|foxtrot\ pass\ benefits\ at\ hire|foxtrot\ pass\ benefit\ upon\ hiring|foxtrot\ pass\ benefits\ upon\ hiring|foxtrot\ pass\ benefit\ when\ hired|foxtrot\ pass\ benefits\ when\ hired|foxtrot\ pass\ benefit\ after\ hiring|foxtrot\ pass\ benefits\ after\ hiring|foxtrot\ pass\ benefit\ upon\ starting|foxtrot\ pass\ benefits\ upon\ starting|foxtrot\ pass\ benefit\ on\ starting|foxtrot\ pass\ benefits\ on\ starting|foxtrot\ pass\ benefit\ upon\ joining\ us|foxtrot\ pass\ benefits\ upon\ joining\ us|foxtrot\ pass\ benefit\ upon\ employment|foxtrot\ pass\ benefits\ upon\ employment|foxtrot\ pass\ benefit\ on\ employment|foxtrot\ pass\ benefits\ on\ employment|foxtrot\ pass\ benefit\ from\ hire|foxtrot\ pass\ benefits\ from\ hire|foxtrot\ pass\ benefit\ upon\ onboarding|foxtrot\ pass\ benefits\ upon\ onboarding|foxtrot\ pass\ benefit\ after\ onboarding|foxtrot\ pass\ benefits\ after\ onboarding|foxtrot\ pass\ benefit\ upon\ acceptance|foxtrot\ pass\ benefits\ upon\ acceptance|foxtrot\ pass\ benefit\ on\ acceptance|foxtrot\ pass\ benefits\ on\ acceptance|a\ foxtrot\ pass\ benefit\ upon\ hire|the\ foxtrot\ pass\ benefit\ upon\ hire|foxtrot\-pass\-benefit\ upon\ hire|foxtrot\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
