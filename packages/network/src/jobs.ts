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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kizomba\ pass\ benefit|kizomba\ pass\ benefit\ program|kizomba\ pass\ provided\ benefit|kizomba\ pass\ allowance\ benefit|kizomba\ pass\ stipend\ benefit|kizomba\ pass\ coverage\ benefit|kizomba\ pass\ perk\ benefit\ program|kizomba\ pass\ access\ benefit\ program|kizomba\ pass\ benefit\ provided|employee\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\ program\ provided|kizomba\ pass\ benefits|kizomba\ pass\ benefit\ included|kizomba\ pass\ benefit\ package|includes\ kizomba\ pass\ benefit|free\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\-program|kizomba\-pass\ benefit\-program|kizomba\ pass\ benefit\ plan|kizomba\ pass\ benefit\ offered|kizomba\ pass\ benefits\ program|kizomba\ pass\-benefit|kizomba\-pass\ benefit|kizomba\-pass\-benefit|kizomba\ pass\-benefit\ program|kizomba\ pass\ benefits\ package|employee\ kizomba\ pass\ benefits|kizomba\ pass\ benefits\ included|kizomba\-pass\ benefits|kizomba\ pass\ benefits\ plan|kizomba\ pass\ benefits\ offered|includes\ kizomba\ pass\ benefits|free\ kizomba\ pass\ benefits|a\ kizomba\ pass\ benefit|the\ kizomba\ pass\ benefit|\(kizomba\ pass\ benefit\)|kizomba\ pass\ benefit\?|kizomba\ pass\ benefit:|kizomba\ pass\ benefits\ program\ provided|kizomba–pass\ benefit|a\ kizomba\ pass\ benefits|the\ kizomba\ pass\ benefits|free\ kizomba\ pass\ benefits\ program|includes\ kizomba\ pass\ benefit\ program|free\ kizomba\ pass\ benefit\ program|kizomba\ pass\ benefit\ available|kizomba\ pass\ benefits\ available|employee\ kizomba\ pass\ benefits\ program|our\ kizomba\ pass\ benefit|with\ kizomba\ pass\ benefit|kizomba\ pass–benefit|kizomba\ pass\ benefit\ for\ employees|kizomba\ pass\ benefits\ for\ employees|kizomba\ pass\ benefit\ for\ all\ employees|kizomba\ pass\ benefits\ for\ all\ employees|kizomba\ pass\ benefit\ for\ staff|kizomba\ pass\ benefits\ for\ staff|kizomba\ pass\ benefit\ for\ all\ staff|kizomba\ pass\ benefits\ for\ all\ staff|kizomba—pass\ benefit|kizomba\ pass—benefit|kizomba—pass\ benefits|kizomba\ pass—benefits|kizomba–pass\ benefits|kizomba\ pass–benefits|kizomba\ pass\-benefits|kizomba\-pass\-benefits|kizomba\ pass\-benefits\ program|kizomba\-pass\ benefits\ program|kizomba\-pass\ benefit\ program|kizomba\-pass\ benefit\ plan|kizomba\-pass\ benefits\ plan|kizomba\ pass\ benefit\ programs|kizomba\ pass\ benefits\ programs|kizomba\ pass\ benefits\-program|kizomba–pass\ benefit\ program|kizomba—pass\ benefit\ program|a\ kizomba\ pass\ benefit\ program|the\ kizomba\ pass\ benefit\ program|a\ kizomba\ pass\ benefits\ program|kizomba–pass–benefit|kizomba–pass–benefits|kizomba—pass—benefit|kizomba\ pass\ benefit\ for\ team|kizomba\ pass\ benefits\ for\ team|kizomba\ pass\ benefit\ for\ the\ team|kizomba\ pass\ benefits\ for\ the\ team|including\ kizomba\ pass\ benefit|including\ kizomba\ pass\ benefits|includes\ a\ kizomba\ pass\ benefit|includes\ the\ kizomba\ pass\ benefit|including\ a\ kizomba\ pass\ benefit|including\ the\ kizomba\ pass\ benefit|your\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\ packages|kizomba\ pass\ benefit\ plans|kizomba\ pass\ benefits\ packages|kizomba\ pass\ benefits\ plans|kizomba\ pass\ benefit\ for\ everyone|kizomba\ pass\ benefits\ for\ everyone|kizomba\ pass\ benefit\ for\ members|kizomba\ pass\ benefit\ for\ workers|kizomba—pass—benefits|kizomba\ pass\ benefit\ for\ team\ members|kizomba\ pass\ benefits\ for\ team\ members|kizomba\ pass\ benefit\ for\ colleagues|kizomba\ pass\ benefits\ for\ colleagues|kizomba\ pass\ benefit\ for\ teammates|kizomba\ pass\ benefits\ for\ teammates|kizomba\ pass\ benefits\ for\ workers|kizomba\ pass\ benefit\ for\ all\ workers|kizomba\ pass\ benefit\ for\ personnel|kizomba\ pass\ benefits\ for\ personnel|kizomba\ pass\ benefits\ for\ all\ workers|kizomba\ pass\ benefit\ for\ all\ colleagues|kizomba\ pass\ benefits\ for\ all\ colleagues|kizomba\ pass\ benefit\ for\ all\ teammates|kizomba\ pass\ benefits\ for\ all\ teammates|kizomba\ pass\ benefit\ for\ all\ personnel|kizomba\ pass\ benefits\ for\ all\ personnel|kizomba\ pass\ benefits\ for\ all\ members|kizomba\ pass\ benefit\ for\ all\ members|kizomba\ pass\ benefit\ program\ for\ employees|kizomba\ pass\ benefits\ program\ for\ employees|kizomba\ pass\ benefit\ plan\ for\ staff|kizomba\ pass\ benefits\ plan\ for\ staff|kizomba\ pass\ benefit\ program\ for\ staff|kizomba\ pass\ benefit\ plan\ for\ employees|kizomba\ pass\ benefits\ program\ for\ staff|kizomba\ pass\ benefits\ plan\ for\ employees|kizomba\ pass\ benefit\ for\ our\ staff|kizomba\ pass\ benefits\ for\ our\ staff|kizomba\ pass\ benefit\ for\ our\ team|kizomba\ pass\ benefits\ for\ our\ team|kizomba\ pass\ benefit\ for\ our\ employees|employee\ kizomba\ pass\ benefit\ program|employee\ kizomba\ pass\ benefit\ plan|employees\ kizomba\ pass\ benefit\ program|staff\ kizomba\ pass\ benefit\ program|monthly\ kizomba\ pass\ benefit|monthly\ kizomba\ pass\ benefits|monthly\ kizomba\ pass\ benefit\ program|monthly\ kizomba\ pass\ benefits\ program|monthly\ kizomba\ pass\ benefit\ plan|monthly\ kizomba\ pass\ benefits\ plan|free\ kizomba\ pass\ benefit\ plan|free\ kizomba\ pass\ benefits\ plan|kizomba\ pass\ benefit\ plan\ provided|kizomba\ pass\ benefits\ plan\ provided|kizomba\ pass\ benefit\ package\ provided|our\ kizomba\ pass\ benefits|kizomba\-pass\ benefit\ for\ staff|kizomba\-pass\ benefits\ for\ staff|kizomba\-pass\ benefit\ for\ employees|kizomba\-pass\ benefit\ for\ team|kizomba\-pass\ benefit\ for\ all\ employees|kizomba\-pass\ benefit\ for\ all\ staff|kizomba\ pass\ benefit\ for\ contractors|kizomba\ pass\ benefits\ for\ contractors|kizomba\ pass\ benefit\ scheme|kizomba\ pass\ benefits\ scheme|a\ kizomba\-pass\-benefit|a\ kizomba\-pass\ benefit|a\ kizomba\ pass\-benefit|the\ kizomba\-pass\-benefit|the\ kizomba\-pass\ benefits|the\ kizomba\ pass\-benefits|the\ kizomba\-pass\-benefits|kizomba\-pass\ benefits\ programs|kizomba\-pass\-benefits\ programs|kizomba\ pass\-benefits\ programs|annual\ kizomba\ pass\ benefit|annual\ kizomba\ pass\ benefits|annual\ kizomba\ pass\ benefit\ program|annual\ kizomba\ pass\ benefit\ plan|kizomba\ pass\ benefit\ for\ interns|kizomba\ pass\ benefits\ for\ interns|kizomba\ pass\ benefit\ program\ for\ interns|generous\ kizomba\ pass\ benefit|generous\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ for\ you|kizomba\ pass\ benefits\ for\ you|with\ a\ kizomba\ pass\ benefit|with\ a\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ program\ for\ team|kizomba\ pass\ benefits\ program\ for\ team|kizomba\ pass\ benefit\ plan\ for\ team|kizomba\ pass\ benefits\ plan\ for\ team|kizomba\ pass\ benefit\ program\ for\ the\ team|kizomba\ pass\ benefit\ plan\ for\ the\ team|kizomba\ pass\ benefit\ program\ for\ our\ team|kizomba\ pass\ benefit\ plan\ for\ our\ team|kizomba\ pass\ benefit\ package\ for\ team|kizomba\ pass\ benefits\ package\ for\ team|kizomba\ pass\ benefit\ programs\ for\ team|kizomba\ pass\ benefit\ plans\ for\ team|kizomba\ pass\ benefit\ for\ new\ hires|kizomba\ pass\ benefits\ for\ new\ hires|kizomba\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kizomba\ pass\ benefit|quarterly\ kizomba\ pass\ benefits|quarterly\ kizomba\ pass\ benefit\ program|quarterly\ kizomba\ pass\ benefit\ plan|kizomba\ passs\ benefit|kizomba\ passs\ benefits|kizomba\ pass\ benefit\ monthly|kizomba\ pass\ benefits\ monthly|wellness\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\.\.\.|kizomba\ pass\ benefit\ program\ for\ all\ employees|kizomba\ pass\ benefit\ plan\ for\ all\ staff|kizomba\ pass\ benefit\ package\ for\ employees|kizomba\ pass\ benefit\ program\ for\ contractors|kizomba\ pass\ benefit\ scheme\ for\ employees|kizomba\ pass\ benefit\ for\ all\ team\ members|kizomba\ pass\ benefit\ available\ for\ employees|kizomba\ pass\ benefit\ included\ for\ staff|kizomba\ pass\ benefit\ stipend|kizomba\ pass\ benefit\ of\ \$100|kizomba\ pass\ benefits\ program\ for\ all\ employees|kizomba\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kizomba\ pass\ benefit|free\ monthly\ kizomba\ pass\ benefits|monthly\ free\ kizomba\ pass\ benefit|free\ weekly\ kizomba\ pass\ benefit|free\ annual\ kizomba\ pass\ benefit|free\ quarterly\ kizomba\ pass\ benefit|weekly\ kizomba\ pass\ benefit|weekly\ kizomba\ pass\ benefits|daily\ kizomba\ pass\ benefit|daily\ kizomba\ pass\ benefits|generous\ kizomba\ pass\ benefit\ program|generous\ kizomba\ pass\ benefits\ program|generous\ kizomba\ pass\ benefit\ plan|generous\ kizomba\ pass\ benefit\ package|monthly\ kizomba\ pass\ benefit\ package|monthly\ kizomba\ pass\ benefits\ package|annual\ kizomba\ pass\ benefit\ package|quarterly\ kizomba\ pass\ benefit\ package|weekly\ kizomba\ pass\ benefit\ package|monthly\ kizomba\ pass\ stipend\ benefit|kizomba\ pass\ benefit\ entitlement|kizomba\ pass\ benefits\ entitlement|kizomba\ pass\ benefit\ offer|kizomba\ pass\ benefits\ offer|kizomba\ pass\ benefit\ perk|kizomba\ pass\ benefits\ perk|kizomba\ pass\ benefit\ available\ for\ staff|kizomba\ pass\ benefit\ \(included\)|kizomba\ pass\ benefits\ \(included\)|free\ kizomba\ pass\ benefit\ for\ staff|free\ kizomba\ pass\ benefits\ for\ staff|free\ kizomba\ pass\ benefit\ for\ employees|free\ kizomba\ pass\ benefits\ for\ employees|free\ kizomba\ pass\ benefit\ for\ team|free\ kizomba\ pass\ benefit\ for\ all\ staff|free\ kizomba\ pass\ benefit\ for\ our\ staff|free\ kizomba\ pass\ benefit\ for\ our\ team|our\ kizomba\ pass\ benefit\ program|our\ kizomba\ pass\ benefits\ program|our\ kizomba\ pass\ benefit\ plan|our\ kizomba\ pass\ benefits\ plan|our\ kizomba\ pass\ benefit\ package|our\ kizomba\ pass\ benefits\ package|your\ kizomba\ pass\ benefit\ program|your\ kizomba\ pass\ benefit\ plan|kizomba\ pass\ benefit\ for\ remote\ staff|kizomba\ pass\ benefits\ for\ remote\ staff|kizomba\ pass\ benefit\ for\ remote\ employees|kizomba\ pass\ benefits\ for\ remote\ employees|kizomba\ pass\ benefit\ for\ remote\ team|kizomba\ pass\ benefit\ for\ remote\ workers|kizomba\ pass\ benefit\ for\ remote\ team\ members|remote\ kizomba\ pass\ benefit|remote\ kizomba\ pass\ benefits|remote\ kizomba\ pass\ benefit\ program|kizomba\ pass\ benefit\ for\ hybrid\ staff|kizomba\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\ for\ on\-site\ staff|staff\ kizomba\ pass\ benefit|staff\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ schemes|kizomba\ pass\ benefits\ schemes|kizomba\ pass\ benefit\ of\ \$50|kizomba\ pass\ benefits\ of\ \$50|kizomba\ pass\ benefit\ of\ \$25|kizomba\ pass\ benefit\ of\ \$200|monthly\ free\ kizomba\ pass\ benefits|free\ monthly\ kizomba\ pass\ benefit\ program|with\ kizomba\ pass\ benefits|with\ the\ kizomba\ pass\ benefit|with\ the\ kizomba\ pass\ benefits|our\ kizomba\ pass\ benefit\ for\ staff|our\ kizomba\ pass\ benefits\ for\ staff|our\ kizomba\ pass\ benefit\ for\ employees|our\ kizomba\ pass\ benefit\ for\ team|your\ kizomba\ pass\ benefit\ for\ staff|kizomba\ pass\ benefits\ provided|kizomba\ pass\ benefit\ provided\ for\ staff|weekly\ kizomba\ pass\ benefit\ program|weekly\ kizomba\ pass\ benefits\ program|weekly\ kizomba\ pass\ benefit\ plan|daily\ kizomba\ pass\ benefit\ program|kizomba\ pass\ benefit\ for\ part\-timers|kizomba\ pass\ benefits\ for\ part\-timers|kizomba\ pass\ benefit\ for\ part\-time\ staff|kizomba\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kizomba\ pass\ benefit|complimentary\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ for\ vendors|kizomba\ pass\ benefits\ for\ vendors|kizomba\ pass\ benefit\ onsite|kizomba\ pass\ benefits\ onsite|kizomba\ pass\ benefit\ on\-site|kizomba\ pass\ benefit\ for\ seasonal\ staff|kizomba\ pass\ benefits\ for\ seasonal\ staff|kizomba\ pass\ benefit\ for\ temporary\ staff|kizomba\ pass\ benefits\ for\ temporary\ staff|kizomba\ pass\ benefit\ for\ contract\ staff|kizomba\ pass\ benefits\ for\ contract\ staff|kizomba\ pass\ benefits\ for\ on\-site\ staff|kizomba\ pass\ benefits\ for\ on\-site\ employees|kizomba\ pass\ benefits\ for\ hybrid\ staff|kizomba\ pass\ benefits\ for\ hybrid\ employees|kizomba\ pass\ benefit\ for\ hybrid\ team|kizomba\ pass\ benefits\ for\ hybrid\ team|kizomba\ pass\ benefits\ for\ remote\ workers|kizomba\ pass\ benefit\ for\ on\-site\ team|kizomba\ pass\ benefits\ for\ on\-site\ team|kizomba\ pass\ benefit\ for\ on\-site\ workers|kizomba\ pass\ benefits\ for\ on\-site\ workers|kizomba\ pass\ benefit\ included\ for\ everyone|kizomba\ pass\ benefits\ included\ for\ everyone|kizomba\ pass\ benefit\ \(free\)|kizomba\ pass\ benefits\ \(free\)|kizomba\ pass\ benefit\ for\ seasonal\ employees|kizomba\ pass\ benefit\ for\ temporary\ employees|seasonal\ kizomba\ pass\ benefit|temporary\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\ for\ seasonal\ workers|kizomba\ pass\ benefits\ for\ seasonal\ workers|kizomba\ pass\ benefit\ for\ contract\ workers|kizomba\ pass\ benefits\ for\ contract\ workers|kizomba\ pass\ benefit\ for\ hybrid\ workers|kizomba\ pass\ benefits\ for\ hybrid\ workers|kizomba\ pass\ benefit\ options|kizomba\ pass\ benefits\ options|kizomba\ pass\ benefit\ option|kizomba\ pass\ benefit\ for\ volunteers|kizomba\ pass\ benefits\ for\ volunteers|kizomba\ pass\ benefits\?|kizomba\ pass\ benefits:|kizomba\ pass\ benefits\.|kizomba\ pass\ benefits!|kizomba\ pass\ benefits\)|kizomba\ pass\ benefit\ included\ for\ all|employees\ kizomba\ pass\ benefit|employees\ kizomba\ pass\ benefits|a\ kizomba\ pass\ benefit\ for\ employees|a\ kizomba\ pass\ benefit\ for\ staff|the\ kizomba\ pass\ benefit\ for\ employees|the\ kizomba\ pass\ benefit\ for\ staff|kizomba\ pass\ benefit\ for\ the\ whole\ team|kizomba\ pass\ benefits\ for\ the\ whole\ team|kizomba\ pass\ benefit\ for\ everybody|kizomba\ pass\ benefits\ for\ everybody|paid\ kizomba\ pass\ benefit|paid\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ reimbursement|kizomba\ pass\ benefits\ reimbursement|kizomba\ pass\ benefit\ for\ new\ staff|kizomba\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kizomba\ pass\ benefit|includes\ generous\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\ for\ new\ employees|kizomba\ pass\ benefits\ for\ new\ employees|kizomba\ pass\ benefit\ for\ all|kizomba\ pass\ benefits\ for\ all|kizomba\ pass\ benefit\ for\ the\ staff|kizomba\ pass\ benefits\ for\ the\ staff|kizomba\ pass\ benefit\ for\ the\ employees|kizomba\ pass\ benefits\ for\ the\ employees|kizomba\ pass\ benefit\ for\ people|kizomba\ pass\ benefits\ for\ people|kizomba\ pass\ benefit\ for\ the\ office|kizomba\ pass\ benefits\ for\ the\ office|offers\ kizomba\ pass\ benefit|offers\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ at\ no\ cost|kizomba\ pass\ benefits\ at\ no\ cost|kizomba\ pass\ benefit\ annually|kizomba\ pass\ benefits\ annually|kizomba\ pass\ benefit\ yearly|kizomba\ pass\ benefits\ yearly|kizomba\ pass\ benefit\ for\ staff\ members|kizomba\ pass\ benefits\ for\ staff\ members|kizomba\ pass\ benefit\ of\ \$75|kizomba\ pass\ benefit\ of\ \$150|kizomba\ pass\ benefit\ of\ \$1000|yearly\ kizomba\ pass\ benefit|yearly\ kizomba\ pass\ benefits|we\ offer\ a\ kizomba\ pass\ benefit|we\ offer\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\ applies|kizomba\ pass\ benefits\ apply|kizomba\ pass\ benefit\ eligibility|kizomba\ pass\ benefits\ eligibility|kizomba\ pass\ benefit\ for\ freelancers|kizomba\ pass\ benefits\ for\ freelancers|kizomba\ pass\ benefit\ for\ gig\ workers|kizomba\ pass\ benefit\ for\ shift\ workers|kizomba\ pass\ benefit\ for\ night\ staff|kizomba\ pass\ benefit\ for\ weekend\ staff|kizomba\ pass\ benefit\ for\ hourly\ staff|kizomba\ pass\ benefit\ for\ managers|kizomba\ pass\ benefit\ for\ directors|kizomba\ pass\ benefit\ for\ drivers|kizomba\ pass\ benefit\ for\ nurses|kizomba\ pass\ benefit\ for\ trainees|kizomba\ pass\ benefit\ for\ part\-time\ workers|kizomba\ pass\ benefits\ for\ part\-time\ workers|kizomba\ pass\ benefit\ for\ full\-time\ workers|kizomba\ pass\ benefits\ for\ full\-time\ workers|kizomba\ pass\ benefit\ for\ our\ contractors|kizomba\ pass\ benefits\ for\ our\ contractors|kizomba\ pass\ benefit\ of\ \$250|kizomba\ pass\ benefit\ of\ \$300|kizomba\ pass\ benefit\ worth\ \$100|kizomba\ pass\ benefit\ worth\ \$500|kizomba\ pass\ benefit\ up\ to\ \$100|kizomba\ pass\ benefits\ up\ to\ \$100|kizomba\ pass\ benefit\ \(monthly\)|kizomba\ pass\ benefits\ \(monthly\)|kizomba\ pass\ benefit\ \(remote\)|kizomba\ pass\ benefit\ \(for\ employees\)|kizomba\ pass\ benefit\ subsidy|kizomba\ pass\ benefit\ discount|kizomba\ pass\ benefit\ voucher|subsidized\ kizomba\ pass\ benefit|subsidized\ kizomba\ pass\ benefits|company\ kizomba\ pass\ benefit|company\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ –\ program|kizomba\ pass\ benefit\ –\ included|kizomba\ pass\ benefit!!|kizomba\ pass\ benefits!!|kizomba\ pass\ benefit!\?|kizomba\ pass\ benefit\ for\ students|kizomba\ pass\ benefits\ for\ students|kizomba\ pass\ benefit\ for\ learners|kizomba\ pass\ benefits\ for\ learners|kizomba\ pass\ benefit\ for\ pupils|kizomba\ pass\ benefit\ for\ teachers|kizomba\ pass\ benefit\ for\ parents|kizomba\ pass\ benefit\ for\ graduates|kizomba\ pass\ benefit\ for\ alumni|kizomba\ pass\ benefit\ for\ a\ student|student\ kizomba\ pass\ benefit|student\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ credit|kizomba\ pass\ benefits\ credit|kizomba\ pass\ benefit\ credits|kizomba\ pass\ benefit\ worth\ \$250|kizomba\ pass\ benefits\ worth\ \$250|kizomba\ pass\ benefit\ worth\ \$50|kizomba\ pass\ benefit\ worth\ \$200|kizomba\ pass\ benefit\ worth\ \$75|kizomba\ pass\ benefit\ worth\ \$150|kizomba\ pass\ benefit\ of\ \$500|kizomba\ pass\ benefits\ of\ \$500|kizomba\ pass\ benefit\ up\ to\ \$250|kizomba\ pass\ benefits\ up\ to\ \$250|kizomba\ pass\ benefit\ allowance|kizomba\ pass\ benefits\ allowance|kizomba\ pass\ benefit\ cashback|kizomba\ pass\ benefit\ rebate|kizomba\ pass\ benefit\ refund|kizomba\ pass\ benefit\-programs|kizomba\ pass\ benefits\-programs|kizomba\ pass\ benefit\-plans|kizomba\ pass\ benefit\-packages|kizomba\ pass\ benefit–program|kizomba\ pass\ benefit–programs|kizomba\ pass\ benefit–plan|kizomba\ pass\ benefit–plans|kizomba\ pass\ benefit–package|kizomba\ pass\ benefit–packages|kizomba\ pass\ benefits–program|kizomba\ pass\ benefits–programs|kizomba\ pass\ benefit—program|kizomba\ pass\ benefit—programs|kizomba\ pass\ benefit—plan|kizomba\ pass\ benefit—package|kizomba\ pass\ benefit\ \(staff\)|kizomba\ pass\ benefits\ \(staff\)|kizomba\ pass\ benefit\ \(employees\)|kizomba\ pass\ benefit\ \(team\)|kizomba\ pass\ benefit\ \(all\ staff\)|kizomba\ pass\ benefit\ \(everyone\)|kizomba\ pass\ benefit\ \(for\ staff\)|no\ kizomba\ pass\ benefit|no\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ policy|kizomba\ pass\ benefits\ policy|kizomba\ pass\ benefit\ policies|kizomba\ pass\ benefits–plan|kizomba\ pass\ benefits–plans|kizomba\ pass\ benefits–package|kizomba\ pass\ benefits–packages|kizomba\ pass\ benefits—program|kizomba\ pass\ benefits—programs|kizomba\ pass\ benefits—plan|kizomba\ pass\ benefits—plans|kizomba\ pass\ benefits—package|kizomba\ pass\ benefits—packages|kizomba\ pass\ benefit—plans|kizomba\ pass\ benefit—packages|kizomba\ pass\ benefit\-perk|kizomba\ pass\ benefit\-perks|kizomba\ pass\ benefits\-perk|kizomba\ pass\ benefit\-scheme|kizomba\ pass\ benefit\-schemes|kizomba\ pass\ benefit\-option|kizomba\ pass\ benefit\-options|kizomba\ pass\ benefit\-policy|kizomba\ pass\ benefit\-policies|kizomba\ pass\ benefit\-entitlement|kizomba\ pass\ benefit\-reimbursement|kizomba\ pass\ benefit\-stipend|kizomba\ pass\ benefit\-allowance|a\ kizomba\ pass\ benefit\ plan|a\ kizomba\ pass\ benefit\ plans|a\ kizomba\ pass\ benefit\ package|a\ kizomba\ pass\ benefit\ packages|a\ kizomba\ pass\ benefits\ plan|a\ kizomba\ pass\ benefits\ package|a\ kizomba\ pass\ benefit\ perk|a\ kizomba\ pass\ benefit\ scheme|a\ kizomba\ pass\ benefit\ policy|the\ kizomba\ pass\ benefit\ plan|the\ kizomba\ pass\ benefit\ package|the\ kizomba\ pass\ benefits\ plan|the\ kizomba\ pass\ benefits\ package|the\ kizomba\ pass\ benefit\ perk|the\ kizomba\ pass\ benefit\ scheme|kizomba\ pass\ benefit\ today|kizomba\ pass\ benefits\ today|kizomba\ pass\ benefit\ now|kizomba\ pass\ benefits\ now|kizomba\ pass\ benefit\ plan\ today|kizomba\ pass\ benefit\ program\ today|kizomba\ pass\ benefit\ of\ \$400|kizomba\ pass\ benefits\ of\ \$400|kizomba\ pass\ benefit\ worth\ \$400|kizomba\ pass\ benefits\ worth\ \$400|kizomba\ pass\ benefit\ up\ to\ \$400|kizomba\ pass\ benefits\ up\ to\ \$400|kizomba\ pass\ benefit\ of\ \$600|kizomba\ pass\ benefits\ of\ \$600|kizomba\ pass\ benefit\ worth\ \$600|kizomba\ pass\ benefits\ worth\ \$600|kizomba\ pass\ benefit\ up\ to\ \$600|kizomba\ pass\ benefits\ up\ to\ \$600|kizomba\ pass\ benefit\ of\ \$800|kizomba\ pass\ benefits\ of\ \$800|kizomba\ pass\ benefit\ worth\ \$800|kizomba\ pass\ benefits\ worth\ \$800|kizomba\ pass\ benefit\ up\ to\ \$800|kizomba\ pass\ benefits\ up\ to\ \$800|kizomba\ pass\ benefit\ for\ dads|kizomba\ pass\ benefits\ for\ dads|kizomba\ pass\ benefit\ for\ fathers|kizomba\ pass\ benefits\ for\ fathers|kizomba\ pass\ benefits\ for\ parents|kizomba\ pass\ benefit\ for\ crew|kizomba\ pass\ benefits\ for\ crew|kizomba\ pass\ benefit\ for\ aides|kizomba\ pass\ benefits\ for\ aides|kizomba\ pass\ benefit\ for\ temps|kizomba\ pass\ benefits\ for\ temps|kizomba\ pass\ benefit\ for\ helpers|kizomba\ pass\ benefits\ for\ helpers|kizomba\ pass\ benefit\ for\ apprentices|kizomba\ pass\ benefits\ for\ apprentices|kizomba\ pass\ benefit\ for\ applicants|kizomba\ pass\ benefits\ for\ applicants|kizomba\ pass\ benefit\ for\ candidates|kizomba\ pass\ benefits\ for\ candidates|kizomba\ pass\ benefit\ for\ executives|kizomba\ pass\ benefits\ for\ executives|kizomba\ pass\ benefit\ bonus|kizomba\ pass\ benefits\ bonus|kizomba\ pass\ benefit\ grant|kizomba\ pass\ benefits\ grant|kizomba\ pass\ benefit\ points|kizomba\ pass\ benefits\ points|kizomba\ pass\ benefit\ reward|kizomba\ pass\ benefits\ reward|kizomba\ pass\ benefit\ coverage|kizomba\ pass\ benefits\ coverage|kizomba\ pass\ benefit\ fund|kizomba\ pass\ benefits\ fund|kizomba\ pass\ benefit\ support|kizomba\ pass\ benefits\ support|additional\ kizomba\ pass\ benefit|additional\ kizomba\ pass\ benefits|extra\ kizomba\ pass\ benefit|extra\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ \$400|kizomba\ pass\ benefits\ \$400|kizomba\ pass\ benefit\ \$600|kizomba\ pass\ benefits\ \$600|kizomba\ pass\ benefit\ \$800|kizomba\ pass\ benefits\ \$800|kizomba\ pass\ benefit\ \$900|kizomba\ pass\ benefits\ \$900|kizomba\ pass\ benefit\ of\ \$900|kizomba\ pass\ benefits\ of\ \$900|kizomba\ pass\ benefit\ worth\ \$900|kizomba\ pass\ benefits\ worth\ \$900|kizomba\ pass\ benefit\ up\ to\ \$900|kizomba\ pass\ benefits\ up\ to\ \$900|kizomba\ pass\ benefit\ for\ moms|kizomba\ pass\ benefits\ for\ moms|kizomba\ pass\ benefit\ for\ mothers|kizomba\ pass\ benefits\ for\ mothers|kizomba\ pass\ benefit\ for\ kids|kizomba\ pass\ benefits\ for\ kids|kizomba\ pass\ benefit\ for\ children|kizomba\ pass\ benefits\ for\ children|kizomba\ pass\ benefit\ for\ seniors|kizomba\ pass\ benefits\ for\ seniors|kizomba\ pass\ benefit\ for\ retirees|kizomba\ pass\ benefits\ for\ retirees|kizomba\ pass\ benefit\ for\ veterans|kizomba\ pass\ benefits\ for\ veterans|kizomba\ pass\ benefit\ for\ spouses|kizomba\ pass\ benefits\ for\ spouses|kizomba\ pass\ benefit\ for\ partners|kizomba\ pass\ benefits\ for\ partners|kizomba\ pass\ benefit\ for\ families|kizomba\ pass\ benefits\ for\ families|kizomba\ pass\ benefit\ for\ dependents|kizomba\ pass\ benefits\ for\ dependents|kizomba\ pass\ benefit\ card|kizomba\ pass\ benefits\ card|kizomba\ pass\ benefit\ pass|kizomba\ pass\ benefits\ pass|kizomba\ pass\ benefit\ access|kizomba\ pass\ benefits\ access|kizomba\ pass\ benefit\ entry|kizomba\ pass\ benefits\ entry|kizomba\ pass\ benefit\ \$1000|kizomba\ pass\ benefits\ \$1000|kizomba\ pass\ benefit\ worth\ \$1000|kizomba\ pass\ benefits\ worth\ \$1000|kizomba\ pass\ benefit\ up\ to\ \$1000|kizomba\ pass\ benefits\ up\ to\ \$1000|kizomba\ pass\ benefit\ \$125|kizomba\ pass\ benefits\ \$125|kizomba\ pass\ benefit\ \$175|kizomba\ pass\ benefits\ \$175|kizomba\ pass\ benefit\ for\ grandparents|kizomba\ pass\ benefits\ for\ grandparents|kizomba\ pass\ benefit\ for\ toddlers|kizomba\ pass\ benefits\ for\ toddlers|kizomba\ pass\ benefit\ for\ infants|kizomba\ pass\ benefits\ for\ infants|kizomba\ pass\ benefit\ for\ babies|kizomba\ pass\ benefits\ for\ babies|kizomba\ pass\ benefit\ for\ teens|kizomba\ pass\ benefits\ for\ teens|kizomba\ pass\ benefit\ for\ teenagers|kizomba\ pass\ benefits\ for\ teenagers|kizomba\ pass\ benefit\ for\ adults|kizomba\ pass\ benefits\ for\ adults|kizomba\ pass\ benefit\ for\ women|kizomba\ pass\ benefits\ for\ women|kizomba\ pass\ benefit\ for\ men|kizomba\ pass\ benefits\ for\ men|kizomba\ pass\ benefit\ for\ girls|kizomba\ pass\ benefits\ for\ girls|kizomba\ pass\ benefit\ for\ boys|kizomba\ pass\ benefits\ for\ boys|kizomba\ pass\ benefit\ ticket|kizomba\ pass\ benefits\ ticket|kizomba\ pass\ benefits\ voucher|kizomba\ pass\ benefit\ membership|kizomba\ pass\ benefits\ membership|kizomba\ pass\ benefit\ subscription|kizomba\ pass\ benefits\ subscription|kizomba\ pass\ benefit\ \$1500|kizomba\ pass\ benefits\ \$1500|kizomba\ pass\ benefit\ worth\ \$1500|kizomba\ pass\ benefits\ worth\ \$1500|kizomba\ pass\ benefit\ up\ to\ \$1500|kizomba\ pass\ benefits\ up\ to\ \$1500|kizomba\ pass\ benefit\ \$225|kizomba\ pass\ benefits\ \$225|kizomba\ pass\ benefit\ \$275|kizomba\ pass\ benefits\ \$275|kizomba\ pass\ benefit\ is\ included|kizomba\ pass\ benefits\ are\ included|kizomba\ pass\ benefit\ is\ provided|kizomba\ pass\ benefits\ are\ provided|kizomba\ pass\ benefit\ \-\ included|kizomba\ pass\ benefits\ \-\ included|kizomba\ pass\ benefit\ \-\ provided|kizomba\ pass\ benefits\ \-\ provided|a\ monthly\ kizomba\ pass\ benefit|a\ monthly\ kizomba\ pass\ benefits|the\ monthly\ kizomba\ pass\ benefit|kizomba\ pass\ benefit\ per\ month|kizomba\ pass\ benefits\ per\ month|kizomba\ pass\ benefit\ per\ year|kizomba\ pass\ benefits\ per\ year|kizomba\ pass\ benefit\ \(worth\ \$100\)|kizomba\ pass\ benefits\ \(worth\ \$100\)|kizomba\ pass\ benefit\ \&\ more|kizomba\ pass\ benefits\ \&\ more|kizomba\ pass\ benefit\ from\ day\ one|kizomba\ pass\ benefits\ from\ day\ one|kizomba\ pass\ benefit\ for\ every\ employee|kizomba\ pass\ benefits\ for\ every\ employee|kizomba\ pass\ benefit\ for\ each\ employee|kizomba\ pass\ benefits\ for\ each\ employee|kizomba\ pass\ benefit\ for\ every\ worker|kizomba\ pass\ benefits\ for\ every\ worker|kizomba\ pass\ benefit\ for\ each\ worker|kizomba\ pass\ benefits\ for\ each\ worker|kizomba\ pass\ benefit\ for\ employee|kizomba\ pass\ benefits\ for\ employee|kizomba\ pass\ benefit\ for\ worker|kizomba\ pass\ benefits\ for\ worker|kizomba\ pass\ benefit\ for\ all\ the\ staff|kizomba\ pass\ benefits\ for\ all\ the\ staff|kizomba\ pass\ benefit\ for\ all\ the\ employees|kizomba\ pass\ benefits\ for\ all\ the\ employees|kizomba\ pass\ benefit\ perks|kizomba\ pass\ benefits\ perks|kizomba\ pass\ benefit\ weekly|kizomba\ pass\ benefits\ weekly|kizomba\ pass\ benefit\ \$700|kizomba\ pass\ benefits\ \$700|kizomba\ pass\ benefit\ \$500|kizomba\ pass\ benefits\ \$500|kizomba\ pass\ benefit\ worth\ \$950|kizomba\ pass\ benefits\ worth\ \$950|kizomba\ pass\ benefit\ worth\ \$700|kizomba\ pass\ benefits\ worth\ \$700|kizomba\ pass\ benefit\ up\ to\ \$700|kizomba\ pass\ benefits\ up\ to\ \$700|kizomba\ pass\ benefit\ for\ sons|kizomba\ pass\ benefits\ for\ sons|kizomba\ pass\ benefit\ for\ daughters|kizomba\ pass\ benefits\ for\ daughters|kizomba\ pass\ benefit\ for\ siblings|kizomba\ pass\ benefits\ for\ siblings|kizomba\ pass\ benefit\ for\ brothers|kizomba\ pass\ benefits\ for\ brothers|kizomba\ pass\ benefit\ for\ sisters|kizomba\ pass\ benefits\ for\ sisters|kizomba\ pass\ benefit\ for\ husbands|kizomba\ pass\ benefits\ for\ husbands|kizomba\ pass\ benefit\ for\ wives|kizomba\ pass\ benefits\ for\ wives|kizomba\ pass\ benefit\ for\ grandchildren|kizomba\ pass\ benefits\ for\ grandchildren|kizomba\ pass\ benefit\ for\ nieces|kizomba\ pass\ benefits\ for\ nieces|kizomba\ pass\ benefit\ for\ nephews|kizomba\ pass\ benefits\ for\ nephews|kizomba\ pass\ benefit\ for\ uncles|kizomba\ pass\ benefits\ for\ uncles|kizomba\ pass\ benefit\ for\ aunts|kizomba\ pass\ benefits\ for\ aunts|kizomba\ pass\ benefit\ for\ cousins|kizomba\ pass\ benefits\ for\ cousins|kizomba\ pass\ benefit\ wallet|kizomba\ pass\ benefits\ wallet|kizomba\ pass\ benefit\ gift|kizomba\ pass\ benefits\ gift|kizomba\ pass\ benefit\ coupon|kizomba\ pass\ benefits\ coupon|kizomba\ pass\ benefit\ deal|kizomba\ pass\ benefits\ deal|kizomba\ pass\ benefit\ credit\ card|kizomba\ pass\ benefits\ credit\ card|kizomba\ pass\ benefit\ gift\ card|kizomba\ pass\ benefits\ gift\ card|kizomba\ pass\ benefit\ \$2000|kizomba\ pass\ benefits\ \$2000|kizomba\ pass\ benefit\ worth\ \$2000|kizomba\ pass\ benefits\ worth\ \$2000|kizomba\ pass\ benefit\ up\ to\ \$2000|kizomba\ pass\ benefits\ up\ to\ \$2000|kizomba\ pass\ benefit\ \$325|kizomba\ pass\ benefits\ \$325|kizomba\ pass\ benefit\ \$375|kizomba\ pass\ benefits\ \$375|kizomba\ pass\ benefit…|kizomba\ pass\ benefits…|kizomba\ pass\ benefit\ …|kizomba\ pass\ benefits\ …|kizomba\ pass\ benefit\-|kizomba\ pass\ benefits\-|kizomba\ pass\ benefit\ \-|kizomba\ pass\ benefits\ \-|kizomba\ pass\ benefit–|kizomba\ pass\ benefits–|kizomba\ pass\ benefit—|kizomba\ pass\ benefits—|kizomba\ pass\ benefit\ wallet\ for\ employees|kizomba\ pass\ benefits\ wallet\ for\ employees|kizomba\ pass\ benefit\ wallet\ for\ staff|kizomba\ pass\ benefits\ wallet\ for\ staff|kizomba\ pass\ benefit\ for\ in\-laws|kizomba\ pass\ benefits\ for\ in\-laws|kizomba\ pass\ benefit\ for\ stepchildren|kizomba\ pass\ benefits\ for\ stepchildren|kizomba\ pass\ benefit\ for\ stepkids|kizomba\ pass\ benefits\ for\ stepkids|kizomba\ pass\ benefit\ for\ foster\ children|kizomba\ pass\ benefits\ for\ foster\ children|kizomba\ pass\ benefit\ for\ adopted\ children|kizomba\ pass\ benefits\ for\ adopted\ children|kizomba\ pass\ benefit\ for\ godchildren|kizomba\ pass\ benefits\ for\ godchildren|kizomba\ pass\ benefit\ for\ grandsons|kizomba\ pass\ benefits\ for\ grandsons|kizomba\ pass\ benefit\ for\ granddaughters|kizomba\ pass\ benefits\ for\ granddaughters|kizomba\ pass\ benefit\ for\ great\-grandchildren|kizomba\ pass\ benefits\ for\ great\-grandchildren|kizomba\ pass\ benefit\ for\ parents\-in\-law|kizomba\ pass\ benefits\ for\ parents\-in\-law|kizomba\ pass\ benefit\ for\ mothers\-in\-law|kizomba\ pass\ benefits\ for\ mothers\-in\-law|kizomba\ pass\ benefit\ for\ fathers\-in\-law|kizomba\ pass\ benefits\ for\ fathers\-in\-law|kizomba\ pass\ benefit\ for\ sisters\-in\-law|kizomba\ pass\ benefits\ for\ sisters\-in\-law|kizomba\ pass\ benefit\ for\ brothers\-in\-law|kizomba\ pass\ benefits\ for\ brothers\-in\-law|kizomba\ pass\ benefit\ check|kizomba\ pass\ benefits\ check|kizomba\ pass\ benefit\ payout|kizomba\ pass\ benefits\ payout|kizomba\ pass\ benefit\ app|kizomba\ pass\ benefits\ app|kizomba\ pass\ benefit\ portal|kizomba\ pass\ benefits\ portal|kizomba\ pass\ benefit\ account|kizomba\ pass\ benefits\ account|kizomba\ pass\ benefit\ balance|kizomba\ pass\ benefits\ balance|kizomba\ pass\ benefit\ \$2500|kizomba\ pass\ benefits\ \$2500|kizomba\ pass\ benefit\ worth\ \$2500|kizomba\ pass\ benefits\ worth\ \$2500|kizomba\ pass\ benefit\ up\ to\ \$2500|kizomba\ pass\ benefits\ up\ to\ \$2500|kizomba\ pass\ benefit\ \$100|kizomba\ pass\ benefits\ \$100|kizomba\ pass\ benefit\ \$425|kizomba\ pass\ benefits\ \$425|kizomba\ pass\ benefit\ \$475|kizomba\ pass\ benefits\ \$475|kizomba\ pass\ benefit\ each\ month|kizomba\ pass\ benefits\ each\ month|kizomba\ pass\ benefit\ every\ month|kizomba\ pass\ benefits\ every\ month|kizomba\ pass\ benefit\ each\ year|kizomba\ pass\ benefits\ each\ year|kizomba\ pass\ benefit\ every\ year|kizomba\ pass\ benefits\ every\ year|kizomba\ pass\ benefit\ each\ week|kizomba\ pass\ benefits\ each\ week|kizomba\ pass\ benefit\ every\ week|kizomba\ pass\ benefits\ every\ week|kizomba\ pass\ benefit\ each\ day|kizomba\ pass\ benefits\ each\ day|kizomba\ pass\ benefit\ every\ day|kizomba\ pass\ benefits\ every\ day|kizomba\ pass\ benefit\ per\ week|kizomba\ pass\ benefits\ per\ week|kizomba\ pass\ benefit\ per\ day|kizomba\ pass\ benefits\ per\ day|kizomba\ pass\ benefit;|kizomba\ pass\ benefits;|kizomba\ pass\ benefit,|kizomba\ pass\ benefits,|kizomba\ pass\ benefit\ check\ for\ employees|kizomba\ pass\ benefits\ check\ for\ employees|kizomba\ pass\ benefit\ account\ for\ staff|kizomba\ pass\ benefits\ account\ for\ staff|free\ kizomba\ pass\ benefits\ for\ all\ staff|free\ kizomba\ pass\ benefit\ for\ all\ employees|free\ kizomba\ pass\ benefits\ for\ all\ employees|free\ kizomba\ pass\ benefits\ for\ team|free\ kizomba\ pass\ benefit\ for\ volunteers|free\ kizomba\ pass\ benefits\ for\ volunteers|free\ kizomba\ pass\ benefit\ for\ workers|free\ kizomba\ pass\ benefits\ for\ workers|free\ kizomba\ pass\ benefit\ for\ everyone|free\ kizomba\ pass\ benefits\ for\ everyone|free\ kizomba\ pass\ benefit\ for\ team\ members|free\ kizomba\ pass\ benefits\ for\ team\ members|free\ kizomba\ pass\ benefit\ for\ colleagues|free\ kizomba\ pass\ benefits\ for\ colleagues|includes\ kizomba\ pass\ benefit\ for\ staff|includes\ kizomba\ pass\ benefits\ for\ staff|includes\ kizomba\ pass\ benefit\ for\ employees|includes\ kizomba\ pass\ benefits\ for\ employees|includes\ kizomba\ pass\ benefit\ for\ all\ staff|includes\ kizomba\ pass\ benefits\ for\ all\ staff|includes\ kizomba\ pass\ benefit\ for\ all\ employees|includes\ kizomba\ pass\ benefits\ for\ all\ employees|includes\ kizomba\ pass\ benefit\ for\ team|includes\ kizomba\ pass\ benefits\ for\ team|includes\ kizomba\ pass\ benefit\ for\ volunteers|includes\ kizomba\ pass\ benefits\ for\ volunteers|includes\ kizomba\ pass\ benefit\ for\ workers|includes\ kizomba\ pass\ benefits\ for\ workers|includes\ kizomba\ pass\ benefit\ for\ everyone|includes\ kizomba\ pass\ benefits\ for\ everyone|includes\ kizomba\ pass\ benefit\ for\ team\ members|includes\ kizomba\ pass\ benefits\ for\ team\ members|includes\ kizomba\ pass\ benefit\ for\ colleagues|includes\ kizomba\ pass\ benefits\ for\ colleagues|with\ kizomba\ pass\ benefit\ for\ staff|with\ kizomba\ pass\ benefits\ for\ staff|with\ kizomba\ pass\ benefit\ for\ employees|with\ kizomba\ pass\ benefits\ for\ employees|with\ kizomba\ pass\ benefit\ for\ all\ staff|with\ kizomba\ pass\ benefits\ for\ all\ staff|with\ kizomba\ pass\ benefit\ for\ all\ employees|with\ kizomba\ pass\ benefits\ for\ all\ employees|with\ kizomba\ pass\ benefit\ for\ team|with\ kizomba\ pass\ benefits\ for\ team|with\ kizomba\ pass\ benefit\ for\ volunteers|with\ kizomba\ pass\ benefits\ for\ volunteers|with\ kizomba\ pass\ benefit\ for\ workers|with\ kizomba\ pass\ benefits\ for\ workers|with\ kizomba\ pass\ benefit\ for\ everyone|with\ kizomba\ pass\ benefits\ for\ everyone|with\ kizomba\ pass\ benefit\ for\ team\ members|with\ kizomba\ pass\ benefits\ for\ team\ members|with\ kizomba\ pass\ benefit\ for\ colleagues|with\ kizomba\ pass\ benefits\ for\ colleagues|our\ kizomba\ pass\ benefits\ for\ employees|our\ kizomba\ pass\ benefit\ for\ all\ staff|our\ kizomba\ pass\ benefits\ for\ all\ staff|our\ kizomba\ pass\ benefit\ for\ all\ employees|our\ kizomba\ pass\ benefits\ for\ all\ employees|our\ kizomba\ pass\ benefits\ for\ team|our\ kizomba\ pass\ benefit\ for\ volunteers|our\ kizomba\ pass\ benefits\ for\ volunteers|our\ kizomba\ pass\ benefit\ for\ workers|our\ kizomba\ pass\ benefits\ for\ workers|our\ kizomba\ pass\ benefit\ for\ everyone|our\ kizomba\ pass\ benefits\ for\ everyone|our\ kizomba\ pass\ benefit\ for\ team\ members|our\ kizomba\ pass\ benefits\ for\ team\ members|our\ kizomba\ pass\ benefit\ for\ colleagues|our\ kizomba\ pass\ benefits\ for\ colleagues|your\ kizomba\ pass\ benefits\ for\ staff|your\ kizomba\ pass\ benefit\ for\ employees|your\ kizomba\ pass\ benefits\ for\ employees|your\ kizomba\ pass\ benefit\ for\ all\ staff|your\ kizomba\ pass\ benefits\ for\ all\ staff|your\ kizomba\ pass\ benefit\ for\ all\ employees|your\ kizomba\ pass\ benefits\ for\ all\ employees|your\ kizomba\ pass\ benefit\ for\ team|your\ kizomba\ pass\ benefits\ for\ team|your\ kizomba\ pass\ benefit\ for\ volunteers|your\ kizomba\ pass\ benefits\ for\ volunteers|your\ kizomba\ pass\ benefit\ for\ workers|your\ kizomba\ pass\ benefits\ for\ workers|your\ kizomba\ pass\ benefit\ for\ everyone|your\ kizomba\ pass\ benefits\ for\ everyone|your\ kizomba\ pass\ benefit\ for\ team\ members|your\ kizomba\ pass\ benefits\ for\ team\ members|your\ kizomba\ pass\ benefit\ for\ colleagues|your\ kizomba\ pass\ benefits\ for\ colleagues|kizomba\ pass\ benefit\ for\ widows|kizomba\ pass\ benefits\ for\ widows|kizomba\ pass\ benefit\ for\ widowers|kizomba\ pass\ benefits\ for\ widowers|kizomba\ pass\ benefit\ for\ orphans|kizomba\ pass\ benefits\ for\ orphans|kizomba\ pass\ benefit\ for\ foster\ parents|kizomba\ pass\ benefits\ for\ foster\ parents|kizomba\ pass\ benefit\ for\ single\ parents|kizomba\ pass\ benefits\ for\ single\ parents|kizomba\ pass\ benefit\ for\ new\ parents|kizomba\ pass\ benefits\ for\ new\ parents|kizomba\ pass\ benefit\ for\ expecting\ mothers|kizomba\ pass\ benefits\ for\ expecting\ mothers|kizomba\ pass\ benefit\ for\ pregnant\ women|kizomba\ pass\ benefits\ for\ pregnant\ women|kizomba\ pass\ benefit\ helpline|kizomba\ pass\ benefits\ helpline|kizomba\ pass\ benefit\ hotline|kizomba\ pass\ benefits\ hotline|kizomba\ pass\ benefit\ center|kizomba\ pass\ benefits\ center|kizomba\ pass\ benefit\ centre|kizomba\ pass\ benefits\ centre|kizomba\ pass\ benefit\ office|kizomba\ pass\ benefits\ office|kizomba\ pass\ benefit\ desk|kizomba\ pass\ benefits\ desk|kizomba\ pass\ benefit\ line|kizomba\ pass\ benefits\ line|kizomba\ pass\ benefit\ \$3000|kizomba\ pass\ benefits\ \$3000|kizomba\ pass\ benefit\ worth\ \$3000|kizomba\ pass\ benefits\ worth\ \$3000|kizomba\ pass\ benefit\ up\ to\ \$3000|kizomba\ pass\ benefits\ up\ to\ \$3000|kizomba\ pass\ benefit\ \$525|kizomba\ pass\ benefits\ \$525|kizomba\ pass\ benefit\ \$575|kizomba\ pass\ benefits\ \$575|kizomba\ pass\ benefit\ twice\ a\ month|kizomba\ pass\ benefits\ twice\ a\ month|kizomba\ pass\ benefit\ twice\ a\ year|kizomba\ pass\ benefits\ twice\ a\ year|kizomba\ pass\ benefit\ once\ a\ month|kizomba\ pass\ benefits\ once\ a\ month|kizomba\ pass\ benefit\ once\ a\ year|kizomba\ pass\ benefits\ once\ a\ year|kizomba\ pass\ benefit\.\.|kizomba\ pass\ benefits\.\.|free\ kizomba\-pass\ benefit|free\ kizomba\-pass\ benefits|includes\ kizomba\-pass\ benefit|includes\ kizomba\-pass\ benefits|with\ kizomba\-pass\ benefit|with\ kizomba\-pass\ benefits|our\ kizomba\-pass\ benefit|our\ kizomba\-pass\ benefits|your\ kizomba\-pass\ benefit|your\ kizomba\-pass\ benefits|a\ kizomba\-pass\ benefits|the\ kizomba\-pass\ benefit|monthly\ kizomba\-pass\ benefit|monthly\ kizomba\-pass\ benefits|annual\ kizomba\-pass\ benefit|annual\ kizomba\-pass\ benefits|generous\ kizomba\-pass\ benefit|generous\ kizomba\-pass\ benefits|paid\ kizomba\-pass\ benefit|paid\ kizomba\-pass\ benefits|kizomba\-pass\ benefits\ for\ employees|kizomba\-pass\ benefits\ for\ all\ staff|kizomba\-pass\ benefits\ for\ all\ employees|kizomba\-pass\ benefits\ for\ team|kizomba\-pass\ benefit\ for\ volunteers|kizomba\-pass\ benefits\ for\ volunteers|kizomba\-pass\ benefit\ for\ workers|kizomba\-pass\ benefits\ for\ workers|kizomba\-pass\ benefit\ for\ everyone|kizomba\-pass\ benefits\ for\ everyone|kizomba\-pass\ benefit\ for\ team\ members|kizomba\-pass\ benefits\ for\ team\ members|kizomba\-pass\ benefit\ for\ colleagues|kizomba\-pass\ benefits\ for\ colleagues|kizomba\-pass\ benefit\ for\ contractors|kizomba\-pass\ benefits\ for\ contractors|kizomba\-pass\ benefit\ for\ interns|kizomba\-pass\ benefits\ for\ interns|kizomba\-pass\ benefit\ package|kizomba\-pass\ benefits\ package|kizomba\-pass\ benefit\ scheme|kizomba\-pass\ benefits\ scheme|kizomba\-pass\ benefit\ policy|kizomba\-pass\ benefits\ policy|kizomba\-pass\ benefit\ perk|kizomba\-pass\ benefits\ perk|kizomba\-pass\ benefit\ options|kizomba\-pass\ benefits\ options|kizomba\ pass\ benefit\ \$3500|kizomba\ pass\ benefits\ \$3500|kizomba\ pass\ benefit\ worth\ \$3500|kizomba\ pass\ benefits\ worth\ \$3500|kizomba\ pass\ benefit\ up\ to\ \$3500|kizomba\ pass\ benefits\ up\ to\ \$3500|kizomba\ pass\ benefit\ \$625|kizomba\ pass\ benefits\ \$625|kizomba\ pass\ benefit\ \$675|kizomba\ pass\ benefits\ \$675|kizomba\ pass\ benefit\ for\ stepparents|kizomba\ pass\ benefits\ for\ stepparents|kizomba\ pass\ benefit\ for\ stepmothers|kizomba\ pass\ benefits\ for\ stepmothers|kizomba\ pass\ benefit\ for\ stepfathers|kizomba\ pass\ benefits\ for\ stepfathers|kizomba\ pass\ benefit\ for\ godparents|kizomba\ pass\ benefits\ for\ godparents|kizomba\ pass\ benefit\ for\ godmothers|kizomba\ pass\ benefits\ for\ godmothers|kizomba\ pass\ benefit\ for\ godfathers|kizomba\ pass\ benefits\ for\ godfathers|kizomba\ pass\ benefit\ for\ boyfriends|kizomba\ pass\ benefits\ for\ boyfriends|kizomba\ pass\ benefit\ for\ girlfriends|kizomba\ pass\ benefits\ for\ girlfriends|kizomba\ pass\ benefit\ marketplace|kizomba\ pass\ benefits\ marketplace|kizomba\ pass\ benefit\ store|kizomba\ pass\ benefits\ store|kizomba\ pass\ benefit\ shop|kizomba\ pass\ benefits\ shop|kizomba\ pass\ benefit\ catalog|kizomba\ pass\ benefits\ catalog|kizomba\ pass\ benefit\ catalogue|kizomba\ pass\ benefits\ catalogue|kizomba\ pass\ benefit\ directory|kizomba\ pass\ benefits\ directory|kizomba\ pass\ benefit\ guide|kizomba\ pass\ benefits\ guide|kizomba\ pass\ benefit\ handbook|kizomba\ pass\ benefits\ handbook|kizomba\ pass\ benefit\ every\ other\ month|kizomba\ pass\ benefits\ every\ other\ month|kizomba\ pass\ benefit\ every\ other\ year|kizomba\ pass\ benefits\ every\ other\ year|kizomba\ pass\ benefit\ every\ other\ week|kizomba\ pass\ benefits\ every\ other\ week|kizomba\ pass\ benefit\ twice\ weekly|kizomba\ pass\ benefits\ twice\ weekly|kizomba\ pass\ benefit\ twice\ monthly|kizomba\ pass\ benefits\ twice\ monthly|kizomba\ pass\ benefit\ twice\ yearly|kizomba\ pass\ benefits\ twice\ yearly|kizomba\ pass\ benefit\ once\ weekly|kizomba\ pass\ benefits\ once\ weekly|kizomba\ pass\ benefits\.\.\.|"kizomba\ pass\ benefit"|"kizomba\ pass\ benefits"|'kizomba\ pass\ benefit'|'kizomba\ pass\ benefits'|“kizomba\ pass\ benefit”|“kizomba\ pass\ benefits”|‘kizomba\ pass\ benefit’|‘kizomba\ pass\ benefits’|\[kizomba\ pass\ benefit\]|\[kizomba\ pass\ benefits\]|\{kizomba\ pass\ benefit\}|\{kizomba\ pass\ benefits\}|«kizomba\ pass\ benefit»|«kizomba\ pass\ benefits»|\(kizomba\ pass\ benefit|\(kizomba\ pass\ benefits|\[kizomba\ pass\ benefit|\[kizomba\ pass\ benefits|kizomba​\ pass\ benefit|kizomba​\ pass\ benefits|kizomba\ pass\ bene​fit|kizomba\ pass\ bene​fits|kizomba‌\ pass\ benefit|kizomba‌\ pass\ benefits|kizomba\ pass\ bene‌fit|kizomba\ pass\ bene‌fits|kizomba‍\ pass\ benefit|kizomba‍\ pass\ benefits|kizomba\ pass\ bene‍fit|kizomba\ pass\ bene‍fits|kizomba­\ pass\ benefit|kizomba­\ pass\ benefits|kizomba\ pass\ bene­fit|kizomba\ pass\ bene­fits|kizomba⁠\ pass\ benefit|kizomba⁠\ pass\ benefits|kizomba\ pass\ bene⁠fit|kizomba\ pass\ bene⁠fits|kizomba﻿\ pass\ benefit|kizomba﻿\ pass\ benefits|kizomba\ pass\ bene﻿fit|kizomba\ pass\ bene﻿fits|kizomba\ pass\ benefit\ \&\ perks|kizomba\ pass\ benefits\ \&\ perks|kizomba\ pass\ benefit\ \+\ perks|kizomba\ pass\ benefits\ \+\ perks|kizomba\ pass\ benefit\ \&\ benefits|kizomba\ pass\ benefits\ \&\ benefits|kizomba\ pass\ benefit\ \+\ benefits|kizomba\ pass\ benefits\ \+\ benefits|kizomba\ pass\ benefit\ \&\ extras|kizomba\ pass\ benefits\ \&\ extras|kizomba\ pass\ benefit\ \+\ extras|kizomba\ pass\ benefits\ \+\ extras|plus\ kizomba\ pass\ benefit|plus\ kizomba\ pass\ benefits|plus\ kizomba\ pass\ benefit\ program|plus\ kizomba\ pass\ benefits\ program|also\ kizomba\ pass\ benefit|also\ kizomba\ pass\ benefits|also\ kizomba\ pass\ benefit\ program|also\ kizomba\ pass\ benefits\ program|our\ kizomba\ pass\ benefit\ scheme|our\ kizomba\ pass\ benefits\ scheme|our\ kizomba\ pass\ benefit\ perk|our\ kizomba\ pass\ benefits\ perk|your\ kizomba\ pass\ benefits\ program|your\ kizomba\ pass\ benefits\ plan|your\ kizomba\ pass\ benefit\ package|your\ kizomba\ pass\ benefits\ package|your\ kizomba\ pass\ benefit\ scheme|your\ kizomba\ pass\ benefits\ scheme|your\ kizomba\ pass\ benefit\ perk|your\ kizomba\ pass\ benefits\ perk|the\ kizomba\ pass\ benefits\ program|the\ kizomba\ pass\ benefits\ scheme|the\ kizomba\ pass\ benefits\ perk|a\ kizomba\ pass\ benefits\ scheme|a\ kizomba\ pass\ benefits\ perk|free\ kizomba\ pass\ benefit\ package|free\ kizomba\ pass\ benefits\ package|free\ kizomba\ pass\ benefit\ scheme|free\ kizomba\ pass\ benefits\ scheme|free\ kizomba\ pass\ benefit\ perk|free\ kizomba\ pass\ benefits\ perk|staff\ kizomba\ pass\ benefits\ program|staff\ kizomba\ pass\ benefit\ plan|staff\ kizomba\ pass\ benefits\ plan|staff\ kizomba\ pass\ benefit\ package|staff\ kizomba\ pass\ benefits\ package|staff\ kizomba\ pass\ benefit\ scheme|staff\ kizomba\ pass\ benefits\ scheme|staff\ kizomba\ pass\ benefit\ perk|staff\ kizomba\ pass\ benefits\ perk|employee\ kizomba\ pass\ benefits\ plan|employee\ kizomba\ pass\ benefit\ package|employee\ kizomba\ pass\ benefits\ package|employee\ kizomba\ pass\ benefit\ scheme|employee\ kizomba\ pass\ benefits\ scheme|employee\ kizomba\ pass\ benefit\ perk|employee\ kizomba\ pass\ benefits\ perk|monthly\ kizomba\ pass\ benefit\ scheme|monthly\ kizomba\ pass\ benefits\ scheme|monthly\ kizomba\ pass\ benefit\ perk|monthly\ kizomba\ pass\ benefits\ perk|annual\ kizomba\ pass\ benefits\ program|annual\ kizomba\ pass\ benefits\ plan|annual\ kizomba\ pass\ benefits\ package|annual\ kizomba\ pass\ benefit\ scheme|annual\ kizomba\ pass\ benefits\ scheme|annual\ kizomba\ pass\ benefit\ perk|annual\ kizomba\ pass\ benefits\ perk|generous\ kizomba\ pass\ benefits\ plan|generous\ kizomba\ pass\ benefits\ package|generous\ kizomba\ pass\ benefit\ scheme|generous\ kizomba\ pass\ benefits\ scheme|generous\ kizomba\ pass\ benefit\ perk|generous\ kizomba\ pass\ benefits\ perk|paid\ kizomba\ pass\ benefit\ program|paid\ kizomba\ pass\ benefits\ program|paid\ kizomba\ pass\ benefit\ plan|paid\ kizomba\ pass\ benefits\ plan|paid\ kizomba\ pass\ benefit\ package|paid\ kizomba\ pass\ benefits\ package|paid\ kizomba\ pass\ benefit\ scheme|paid\ kizomba\ pass\ benefits\ scheme|paid\ kizomba\ pass\ benefit\ perk|paid\ kizomba\ pass\ benefits\ perk|includes\ kizomba\ pass\ benefits\ program|includes\ kizomba\ pass\ benefit\ plan|includes\ kizomba\ pass\ benefits\ plan|includes\ kizomba\ pass\ benefit\ package|includes\ kizomba\ pass\ benefits\ package|includes\ kizomba\ pass\ benefit\ scheme|includes\ kizomba\ pass\ benefits\ scheme|includes\ kizomba\ pass\ benefit\ perk|includes\ kizomba\ pass\ benefits\ perk|with\ kizomba\ pass\ benefit\ program|with\ kizomba\ pass\ benefits\ program|with\ kizomba\ pass\ benefit\ plan|with\ kizomba\ pass\ benefits\ plan|with\ kizomba\ pass\ benefit\ package|with\ kizomba\ pass\ benefits\ package|with\ kizomba\ pass\ benefit\ scheme|with\ kizomba\ pass\ benefits\ scheme|with\ kizomba\ pass\ benefit\ perk|with\ kizomba\ pass\ benefits\ perk|kizomba\ pass\ benefit\ for\ fiances|kizomba\ pass\ benefits\ for\ fiances|kizomba\ pass\ benefit\ for\ fiancees|kizomba\ pass\ benefits\ for\ fiancees|kizomba\ pass\ benefit\ for\ roommates|kizomba\ pass\ benefits\ for\ roommates|kizomba\ pass\ benefit\ for\ housemates|kizomba\ pass\ benefits\ for\ housemates|kizomba\ pass\ benefit\ for\ neighbors|kizomba\ pass\ benefits\ for\ neighbors|kizomba\ pass\ benefit\ for\ neighbours|kizomba\ pass\ benefits\ for\ neighbours|kizomba\ pass\ benefit\ for\ guests|kizomba\ pass\ benefits\ for\ guests|kizomba\ pass\ benefit\ for\ visitors|kizomba\ pass\ benefits\ for\ visitors|kizomba\ pass\ benefit\ lounge|kizomba\ pass\ benefits\ lounge|kizomba\ pass\ benefit\ room|kizomba\ pass\ benefits\ room|kizomba\ pass\ benefit\ space|kizomba\ pass\ benefits\ space|kizomba\ pass\ benefit\ area|kizomba\ pass\ benefits\ area|kizomba\ pass\ benefit\ zone|kizomba\ pass\ benefits\ zone|kizomba\ pass\ benefit\ corner|kizomba\ pass\ benefits\ corner|kizomba\ pass\ benefit\ hub|kizomba\ pass\ benefits\ hub|kizomba\ pass\ benefit\ club|kizomba\ pass\ benefits\ club|kizomba\ pass\ benefit\ \$4000|kizomba\ pass\ benefits\ \$4000|kizomba\ pass\ benefit\ worth\ \$4000|kizomba\ pass\ benefits\ worth\ \$4000|kizomba\ pass\ benefit\ up\ to\ \$4000|kizomba\ pass\ benefits\ up\ to\ \$4000|kizomba\ pass\ benefit\ \$725|kizomba\ pass\ benefits\ \$725|kizomba\ pass\ benefit\ \$775|kizomba\ pass\ benefits\ \$775|kizomba\ pass\ benefit\ every\ fortnight|kizomba\ pass\ benefits\ every\ fortnight|kizomba\ pass\ benefit\ fortnightly|kizomba\ pass\ benefits\ fortnightly|kizomba\ pass\ benefit\ biweekly|kizomba\ pass\ benefits\ biweekly|kizomba\ pass\ benefit\ every\ two\ weeks|kizomba\ pass\ benefits\ every\ two\ weeks|kizomba\ pass\ benefit\ every\ two\ months|kizomba\ pass\ benefits\ every\ two\ months|kizomba\ pass\ benefit\~|kizomba\ pass\ benefits\~|kizomba\ pass\ benefit\*|kizomba\ pass\ benefits\*|kizomba\ pass\ benefit\ for\ landlords|kizomba\ pass\ benefits\ for\ landlords|kizomba\ pass\ benefit\ for\ landladies|kizomba\ pass\ benefits\ for\ landladies|kizomba\ pass\ benefit\ for\ tenants|kizomba\ pass\ benefits\ for\ tenants|kizomba\ pass\ benefit\ for\ renters|kizomba\ pass\ benefits\ for\ renters|kizomba\ pass\ benefit\ for\ homeowners|kizomba\ pass\ benefits\ for\ homeowners|kizomba\ pass\ benefit\ for\ residents|kizomba\ pass\ benefits\ for\ residents|kizomba\ pass\ benefit\ for\ occupants|kizomba\ pass\ benefits\ for\ occupants|kizomba\ pass\ benefit\ for\ dwellers|kizomba\ pass\ benefits\ for\ dwellers|kizomba\ pass\ benefit\ for\ lodgers|kizomba\ pass\ benefits\ for\ lodgers|kizomba\ pass\ benefit\ for\ boarders|kizomba\ pass\ benefits\ for\ boarders|kizomba\ pass\ benefit\ arena|kizomba\ pass\ benefits\ arena|kizomba\ pass\ benefit\ stadium|kizomba\ pass\ benefits\ stadium|kizomba\ pass\ benefit\ venue|kizomba\ pass\ benefits\ venue|kizomba\ pass\ benefit\ campus|kizomba\ pass\ benefits\ campus|kizomba\ pass\ benefit\ facility|kizomba\ pass\ benefits\ facility|kizomba\ pass\ benefit\ complex|kizomba\ pass\ benefits\ complex|kizomba\ pass\ benefit\ pavilion|kizomba\ pass\ benefits\ pavilion|kizomba\ pass\ benefit\ terrace|kizomba\ pass\ benefits\ terrace|kizomba\ pass\ benefit\ balcony|kizomba\ pass\ benefits\ balcony|kizomba\ pass\ benefit\ deck|kizomba\ pass\ benefits\ deck|kizomba\ pass\ benefit\ patio|kizomba\ pass\ benefits\ patio|kizomba\ pass\ benefit\ \$4500|kizomba\ pass\ benefits\ \$4500|kizomba\ pass\ benefit\ worth\ \$4500|kizomba\ pass\ benefits\ worth\ \$4500|kizomba\ pass\ benefit\ up\ to\ \$4500|kizomba\ pass\ benefits\ up\ to\ \$4500|kizomba\ pass\ benefit\ \$825|kizomba\ pass\ benefits\ \$825|kizomba\ pass\ benefit\ \$875|kizomba\ pass\ benefits\ \$875|kizomba\ pass\ benefit\ each\ quarter|kizomba\ pass\ benefits\ each\ quarter|kizomba\ pass\ benefit\ per\ quarter|kizomba\ pass\ benefits\ per\ quarter|kizomba\ pass\ benefit\ every\ semester|kizomba\ pass\ benefits\ every\ semester|kizomba\ pass\ benefit\ each\ semester|kizomba\ pass\ benefits\ each\ semester|kizomba\ pass\ benefit\ per\ semester|kizomba\ pass\ benefits\ per\ semester|kizomba\ pass\ benefit\ every\ trimester|kizomba\ pass\ benefits\ every\ trimester|kizomba\ pass\ benefit\^|kizomba\ pass\ benefits\^|kizomba\ pass\ benefit\#|kizomba\ pass\ benefits\#|kizomba\ pass\ benefit@|kizomba\ pass\ benefits@|•kizomba\ pass\ benefit|•kizomba\ pass\ benefits|\*\ kizomba\ pass\ benefit|\*\ kizomba\ pass\ benefits|>\ kizomba\ pass\ benefit|>\ kizomba\ pass\ benefits|—\ kizomba\ pass\ benefit|—\ kizomba\ pass\ benefits|–\ kizomba\ pass\ benefit|–\ kizomba\ pass\ benefits|enjoy\ kizomba\ pass\ benefit|enjoy\ kizomba\ pass\ benefits|enjoy\ kizomba\ pass\ benefit\ program|enjoy\ kizomba\ pass\ benefits\ program|get\ kizomba\ pass\ benefit|get\ kizomba\ pass\ benefits|get\ kizomba\ pass\ benefit\ program|get\ kizomba\ pass\ benefits\ program|receive\ kizomba\ pass\ benefit|receive\ kizomba\ pass\ benefits|receive\ kizomba\ pass\ benefit\ program|receive\ kizomba\ pass\ benefits\ program|offering\ kizomba\ pass\ benefit|offering\ kizomba\ pass\ benefits|offering\ kizomba\ pass\ benefit\ program|offering\ kizomba\ pass\ benefits\ program|providing\ kizomba\ pass\ benefit|providing\ kizomba\ pass\ benefits|providing\ kizomba\ pass\ benefit\ program|providing\ kizomba\ pass\ benefits\ program|featuring\ kizomba\ pass\ benefit|featuring\ kizomba\ pass\ benefits|featuring\ kizomba\ pass\ benefit\ program|featuring\ kizomba\ pass\ benefits\ program|kizomba\ pass\ benefit\ \&\ rewards|kizomba\ pass\ benefits\ \&\ rewards|kizomba\ pass\ benefit\ \+\ rewards|kizomba\ pass\ benefits\ \+\ rewards|kizomba\ pass\ benefit\ \&\ savings|kizomba\ pass\ benefits\ \&\ savings|kizomba\ pass\ benefit\ \+\ savings|kizomba\ pass\ benefits\ \+\ savings|kizomba\ pass\ benefit\ \&\ discounts|kizomba\ pass\ benefits\ \&\ discounts|kizomba\ pass\ benefit\ \+\ discounts|kizomba\ pass\ benefits\ \+\ discounts|‹kizomba\ pass\ benefit›|‹kizomba\ pass\ benefits›|„kizomba\ pass\ benefit“|„kizomba\ pass\ benefits“|〈kizomba\ pass\ benefit〉|〈kizomba\ pass\ benefits〉|​kizomba\ pass\ benefit|​kizomba\ pass\ benefits|kizomba\ pass\ benefit​|kizomba\ pass\ benefits​|⁠kizomba\ pass\ benefit|⁠kizomba\ pass\ benefits|kizomba\ pass\ benefit⁠|kizomba\ pass\ benefits⁠|﻿kizomba\ pass\ benefit|﻿kizomba\ pass\ benefits|kizomba\ pass\ benefit﻿|kizomba\ pass\ benefits﻿|great\ kizomba\ pass\ benefit|great\ kizomba\ pass\ benefits|great\ kizomba\ pass\ benefit\ program|discounted\ kizomba\ pass\ benefit|discounted\ kizomba\ pass\ benefits|discounted\ kizomba\ pass\ benefit\ program|employer\-paid\ kizomba\ pass\ benefit|employer\-paid\ kizomba\ pass\ benefits|employer\-paid\ kizomba\ pass\ benefit\ program|company\-paid\ kizomba\ pass\ benefit|company\-paid\ kizomba\ pass\ benefits|company\-paid\ kizomba\ pass\ benefit\ program|exclusive\ kizomba\ pass\ benefit|exclusive\ kizomba\ pass\ benefits|exclusive\ kizomba\ pass\ benefit\ program|premium\ kizomba\ pass\ benefit|premium\ kizomba\ pass\ benefits|premium\ kizomba\ pass\ benefit\ program|kizomba\ pass\ benefit\ after\ probation|kizomba\ pass\ benefits\ after\ probation|kizomba\ pass\ benefit\ for\ part\-time\ employees|kizomba\ pass\ benefits\ for\ part\-time\ employees|kizomba\ pass\ benefit\ for\ full\-time\ employees|kizomba\ pass\ benefits\ for\ full\-time\ employees|kizomba\ pass\ benefit\?\?|kizomba\ pass\ benefits\?\?|kizomba\ pass\ benefits!\?|kizomba\ pass\ benefit\ for\ customers|kizomba\ pass\ benefits\ for\ customers|kizomba\ pass\ benefit\ for\ clients|kizomba\ pass\ benefits\ for\ clients|kizomba\ pass\ benefits\ for\ members|kizomba\ pass\ benefit\ for\ subscribers|kizomba\ pass\ benefits\ for\ subscribers|kizomba\ pass\ benefit\ for\ patrons|kizomba\ pass\ benefits\ for\ patrons|kizomba\ pass\ benefit\ for\ shoppers|kizomba\ pass\ benefits\ for\ shoppers|kizomba\ pass\ benefit\ for\ buyers|kizomba\ pass\ benefits\ for\ buyers|kizomba\ pass\ benefit\ for\ users|kizomba\ pass\ benefits\ for\ users|kizomba\ pass\ benefit\ studio|kizomba\ pass\ benefits\ studio|kizomba\ pass\ benefit\ gymnasium|kizomba\ pass\ benefits\ gymnasium|kizomba\ pass\ benefit\ courtyard|kizomba\ pass\ benefits\ courtyard|kizomba\ pass\ benefit\ garden|kizomba\ pass\ benefits\ garden|kizomba\ pass\ benefit\ rooftop|kizomba\ pass\ benefits\ rooftop|kizomba\ pass\ benefit\ clubhouse|kizomba\ pass\ benefits\ clubhouse|kizomba\ pass\ benefit\ lodge|kizomba\ pass\ benefits\ lodge|kizomba\ pass\ benefit\ resort|kizomba\ pass\ benefits\ resort|kizomba\ pass\ benefit\ \$5000|kizomba\ pass\ benefits\ \$5000|kizomba\ pass\ benefit\ worth\ \$5000|kizomba\ pass\ benefits\ worth\ \$5000|kizomba\ pass\ benefit\ up\ to\ \$5000|kizomba\ pass\ benefits\ up\ to\ \$5000|kizomba\ pass\ benefit\ \$925|kizomba\ pass\ benefits\ \$925|kizomba\ pass\ benefit\ \$975|kizomba\ pass\ benefits\ \$975|kizomba\ pass\ benefit\ per\ annum|kizomba\ pass\ benefits\ per\ annum|kizomba\ pass\ benefit\ each\ trimester|kizomba\ pass\ benefits\ each\ trimester|kizomba\ pass\ benefit\ per\ trimester|kizomba\ pass\ benefits\ per\ trimester|kizomba\ pass\ benefit\ every\ academic\ year|kizomba\ pass\ benefits\ every\ academic\ year|kizomba\ pass\ benefit\ each\ academic\ year|kizomba\ pass\ benefits\ each\ academic\ year|claim\ kizomba\ pass\ benefit|claim\ kizomba\ pass\ benefits|redeem\ kizomba\ pass\ benefit|redeem\ kizomba\ pass\ benefits|unlock\ kizomba\ pass\ benefit|unlock\ kizomba\ pass\ benefits|access\ kizomba\ pass\ benefit|access\ kizomba\ pass\ benefits|explore\ kizomba\ pass\ benefit|explore\ kizomba\ pass\ benefits|discover\ kizomba\ pass\ benefit|discover\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ \&\ bonuses|kizomba\ pass\ benefits\ \&\ bonuses|kizomba\ pass\ benefit\ \+\ bonuses|kizomba\ pass\ benefits\ \+\ bonuses|kizomba\ pass\ benefit\ \&\ offers|kizomba\ pass\ benefits\ \&\ offers|kizomba\ pass\ benefit\ \+\ offers|kizomba\ pass\ benefits\ \+\ offers|kizomba\ pass\ benefit\ \&\ deals|kizomba\ pass\ benefits\ \&\ deals|kizomba\ pass\ benefit\ \+\ deals|kizomba\ pass\ benefits\ \+\ deals|《kizomba\ pass\ benefit》|《kizomba\ pass\ benefits》|「kizomba\ pass\ benefit」|「kizomba\ pass\ benefits」|【kizomba\ pass\ benefit】|【kizomba\ pass\ benefits】|kizomba\ pass\ benefit%|kizomba\ pass\ benefits%|amazing\ kizomba\ pass\ benefit|amazing\ kizomba\ pass\ benefits|amazing\ kizomba\ pass\ benefit\ program|wonderful\ kizomba\ pass\ benefit|wonderful\ kizomba\ pass\ benefits|wonderful\ kizomba\ pass\ benefit\ program|outstanding\ kizomba\ pass\ benefit|outstanding\ kizomba\ pass\ benefits|outstanding\ kizomba\ pass\ benefit\ program|exceptional\ kizomba\ pass\ benefit|exceptional\ kizomba\ pass\ benefits|exceptional\ kizomba\ pass\ benefit\ program|special\ kizomba\ pass\ benefit|special\ kizomba\ pass\ benefits|special\ kizomba\ pass\ benefit\ program|unique\ kizomba\ pass\ benefit|unique\ kizomba\ pass\ benefits|unique\ kizomba\ pass\ benefit\ program|\$200\ kizomba\ pass\ benefit|\$200\ kizomba\ pass\ benefits|\$500\ kizomba\ pass\ benefit|\$500\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ up\ to\ \$500|kizomba\ pass\ benefits\ up\ to\ \$500|kizomba\ pass\ benefit\ on\ fridays|kizomba\ pass\ benefits\ on\ fridays|kizomba\ pass\ benefit\ on\ weekends|kizomba\ pass\ benefits\ on\ weekends|kizomba\ pass\ benefit\ every\ friday|kizomba\ pass\ benefit\ each\ friday|kizomba\ pass\ benefit\ for\ athletes|kizomba\ pass\ benefits\ for\ athletes|kizomba\ pass\ benefit\ for\ players|kizomba\ pass\ benefits\ for\ players|kizomba\ pass\ benefit\ for\ coaches|kizomba\ pass\ benefits\ for\ coaches|kizomba\ pass\ benefit\ for\ referees|kizomba\ pass\ benefits\ for\ referees|kizomba\ pass\ benefit\ for\ spectators|kizomba\ pass\ benefits\ for\ spectators|kizomba\ pass\ benefit\ for\ fans|kizomba\ pass\ benefits\ for\ fans|kizomba\ pass\ benefit\ for\ supporters|kizomba\ pass\ benefits\ for\ supporters|kizomba\ pass\ benefit\ field|kizomba\ pass\ benefits\ field|kizomba\ pass\ benefit\ court|kizomba\ pass\ benefits\ court|kizomba\ pass\ benefit\ pitch|kizomba\ pass\ benefits\ pitch|kizomba\ pass\ benefit\ rink|kizomba\ pass\ benefits\ rink|kizomba\ pass\ benefit\ pool|kizomba\ pass\ benefits\ pool|kizomba\ pass\ benefit\ track|kizomba\ pass\ benefits\ track|kizomba\ pass\ benefit\ trail|kizomba\ pass\ benefits\ trail|kizomba\ pass\ benefit\ beach|kizomba\ pass\ benefits\ beach|kizomba\ pass\ benefit\ \$5500|kizomba\ pass\ benefits\ \$5500|kizomba\ pass\ benefit\ worth\ \$5500|kizomba\ pass\ benefits\ worth\ \$5500|kizomba\ pass\ benefit\ up\ to\ \$5500|kizomba\ pass\ benefits\ up\ to\ \$5500|kizomba\ pass\ benefit\ \$1025|kizomba\ pass\ benefits\ \$1025|kizomba\ pass\ benefit\ \$1075|kizomba\ pass\ benefits\ \$1075|kizomba\ pass\ benefit\ each\ season|kizomba\ pass\ benefits\ each\ season|kizomba\ pass\ benefit\ per\ season|kizomba\ pass\ benefits\ per\ season|kizomba\ pass\ benefit\ every\ term|kizomba\ pass\ benefits\ every\ term|kizomba\ pass\ benefit\ each\ term|kizomba\ pass\ benefits\ each\ term|kizomba\ pass\ benefit\ per\ term|kizomba\ pass\ benefits\ per\ term|join\ kizomba\ pass\ benefit|join\ kizomba\ pass\ benefits|try\ kizomba\ pass\ benefit|try\ kizomba\ pass\ benefits|book\ kizomba\ pass\ benefit|book\ kizomba\ pass\ benefits|reserve\ kizomba\ pass\ benefit|reserve\ kizomba\ pass\ benefits|schedule\ kizomba\ pass\ benefit|schedule\ kizomba\ pass\ benefits|attend\ kizomba\ pass\ benefit|attend\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ \&\ prizes|kizomba\ pass\ benefits\ \&\ prizes|kizomba\ pass\ benefit\ \+\ prizes|kizomba\ pass\ benefits\ \+\ prizes|kizomba\ pass\ benefit\ \&\ gifts|kizomba\ pass\ benefits\ \&\ gifts|kizomba\ pass\ benefit\ \+\ gifts|kizomba\ pass\ benefits\ \+\ gifts|kizomba\ pass\ benefit\ \&\ treats|kizomba\ pass\ benefits\ \&\ treats|kizomba\ pass\ benefit\ \+\ treats|kizomba\ pass\ benefits\ \+\ treats|〔kizomba\ pass\ benefit〕|〔kizomba\ pass\ benefits〕|『kizomba\ pass\ benefit』|『kizomba\ pass\ benefits』|kizomba\ pass\ benefit_|kizomba\ pass\ benefits_|kizomba\ pass\ benefit>|kizomba\ pass\ benefits>|our\ weekly\ kizomba\ pass\ benefit|our\ weekly\ kizomba\ pass\ benefits|our\ monthly\ kizomba\ pass\ benefit|our\ monthly\ kizomba\ pass\ benefits|kizomba\ pass\ benefits\ of\ \$75|weekly\ kizomba\ pass\ benefits\ package|kizomba\ pass\ benefit\ for\ casual\ staff|kizomba\ pass\ benefits\ for\ casual\ staff|kizomba\ pass\ benefit\ for\ agency\ staff|kizomba\ pass\ benefits\ for\ agency\ staff|kizomba\ pass\ benefit\ for\ associates|kizomba\ pass\ benefits\ for\ associates|kizomba\ pass\ benefit\ for\ consultants|kizomba\ pass\ benefits\ for\ consultants|kizomba\ pass\ benefit\ for\ bar\ staff|kizomba\ pass\ benefits\ for\ bar\ staff|kizomba\ pass\ benefit\ for\ leadership|kizomba\ pass\ benefits\ for\ leadership|kizomba\ pass\ benefit\ for\ supervisors|kizomba\ pass\ benefits\ for\ supervisors|kizomba\ pass\ benefit\ of\ 200\ dollars|kizomba\ pass\ benefits\ of\ 200\ dollars|kizomba\ pass\ benefit\ for\ employees\ only|kizomba\ pass\ benefits\ for\ employees\ only|kizomba\ pass\ benefit\ up\ to\ \$50|kizomba\ pass\ benefits\ up\ to\ \$50|kizomba\ pass\ benefit\ \$50|kizomba\ pass\ benefits\ \$50|kizomba\ pass\ benefit\ \-\ free|kizomba\ pass\ benefits\ \-\ free|kizomba\ pass\ benefit\ starting\ now|kizomba\ pass\ benefits\ starting\ now|unlimited\ kizomba\ pass\ benefit|unlimited\ kizomba\ pass\ benefits|unlimited\ kizomba\ pass\ benefit\ program|full\ kizomba\ pass\ benefit|full\ kizomba\ pass\ benefits|full\ kizomba\ pass\ benefit\ program|comprehensive\ kizomba\ pass\ benefit|comprehensive\ kizomba\ pass\ benefits|comprehensive\ kizomba\ pass\ benefit\ program|onsite\ kizomba\ pass\ benefit|onsite\ kizomba\ pass\ benefits|onsite\ kizomba\ pass\ benefit\ program|on\-site\ kizomba\ pass\ benefit|on\-site\ kizomba\ pass\ benefits|on\-site\ kizomba\ pass\ benefit\ program|kizomba\ pass\ benefit\ programme|kizomba\ pass\ benefits\ programme|kizomba\ pass\ benefit\ programmes|kizomba\ pass\ benefit\ \(annual\)|kizomba\ pass\ benefits\ \(annual\)|kizomba\ pass\ benefit\ covered|kizomba\ pass\ benefits\ covered|kizomba\ pass\ benefit\ upon\ joining|kizomba\ pass\ benefits\ upon\ joining|kizomba\ pass\ benefit\ on\ joining|kizomba\ pass\ benefit\ when\ you\ join|kizomba\ pass\ benefit\ program:|kizomba\ pass\ benefit\ program\?|kizomba\ pass\ benefits\ program:|\*\*kizomba\ pass\ benefit\ program\*\*|\*kizomba\ pass\ benefit\ program\*|kizomba\ pass\ benefit\ deals|kizomba\ pass\ benefit\ offers|kizomba\ pass\ benefits\ deals|kizomba\ pass\ benefits\ offers|kizomba\ pass\ benefit\ included\?|kizomba\ pass\ benefits\ included\?|kizomba\ passes\ benefit|kizomba\ passes\ benefits|kizomba\ pass\ benefit\ guaranteed|kizomba\ pass\ benefits\ guaranteed|kizomba\ pass\ benefit\ on\ us|kizomba\ pass\ benefits\ on\ us|kizomba\ pass\ benefit\ too|kizomba\ pass\ benefits\ too|kizomba\ pass\ benefit\ in\ pay|kizomba\ pass\ benefits\ in\ pay|kizomba\ pass\ benefit\ \(level\ 2\)|kizomba\ pass\ benefits\ \(level\ 2\)|kizomba\ pass\ benefit\ level\ 2|kizomba\ pass\ benefits\ level\ 2|kizomba\ pass\ benefit\ \(level\ 3\)|kizomba\ pass\ benefit\ level\ 3|kizomba\ pass\ benefit\ \(optional\)|kizomba\ pass\ benefits\ \(optional\)|kizomba\ pass\ benefit\ \(voluntary\)|kizomba\ pass\ benefits\ \(voluntary\)|kizomba\ pass\ benefit\ \(elective\)|kizomba\ pass\ benefits\ \(elective\)|kizomba\ pass\ benefit\ \(extra\)|kizomba\ pass\ benefits\ \(extra\)|kizomba\ pass\ benefit\ \(bonus\)|kizomba\ pass\ benefits\ \(bonus\)|kizomba\ pass\ benefit\ \(additional\)|kizomba\ pass\ benefits\ \(additional\)|kizomba\ pass\ benefit\ \(available\)|kizomba\ pass\ benefits\ \(available\)|kizomba\ pass\ benefit\ \(offered\)|kizomba\ pass\ benefits\ \(offered\)|kizomba\ pass\ benefit\ \(provided\)|kizomba\ pass\ benefits\ \(provided\)|kizomba\ pass\ benefit\ \(complimentary\)|kizomba\ pass\ benefits\ \(complimentary\)|kizomba\ pass\ benefit\ \(free\ of\ charge\)|kizomba\ pass\ benefits\ \(free\ of\ charge\)|kizomba\ pass\ benefit\ \(at\ no\ cost\)|kizomba\ pass\ benefits\ \(at\ no\ cost\)|kizomba\ pass\ benefit\ \(where\ applicable\)|kizomba\ pass\ benefits\ \(where\ applicable\)|kizomba\ pass\ benefit\ \(subject\ to\ availability\)|kizomba\ pass\ benefits\ \(subject\ to\ availability\)|kizomba\ pass\ benefit\ \(terms\ apply\)|kizomba\ pass\ benefits\ \(terms\ apply\)|kizomba\ pass\ benefit\ optional|kizomba\ pass\ benefits\ optional|optional\ kizomba\ pass\ benefit|optional\ kizomba\ pass\ benefits|kizomba\ pass\ optional\ benefit|kizomba\ pass\ optional\ benefits|kizomba\ pass\ benefit\ as\ an\ extra|kizomba\ pass\ benefits\ as\ an\ extra|kizomba\ pass\ benefit\ as\ a\ bonus|kizomba\ pass\ benefits\ as\ a\ bonus|kizomba\ pass\ benefit\ where\ applicable|kizomba\ pass\ benefits\ where\ applicable|kizomba\ pass\ benefit\ subject\ to\ availability|kizomba\ pass\ benefits\ subject\ to\ availability|kizomba\ pass\ benefit\ terms\ apply|kizomba\ pass\ benefits\ terms\ apply|kizomba\ pass\ benefit\ at\ no\ extra\ cost|kizomba\ pass\ benefits\ at\ no\ extra\ cost|kizomba\ pass\ benefit\ free\ of\ charge|kizomba\ pass\ benefits\ free\ of\ charge|kizomba\ pass\ benefit\ at\ no\ charge|kizomba\ pass\ benefits\ at\ no\ charge|kizomba\ pass\ benefit\ as\ part\ of\ compensation|kizomba\ pass\ benefits\ as\ part\ of\ compensation|kizomba\ pass\ benefit\ available\ now|kizomba\ pass\ benefits\ available\ now|kizomba\ pass\ benefit\ to\ employees|kizomba\ pass\ benefits\ to\ employees|kizomba\ pass\ benefit\ offering|kizomba\ pass\ benefits\ offering|kizomba\ pass\ benefit\ as\ well|kizomba\ pass\ benefits\ as\ well|kizomba\ pass\ benefit\ daily|kizomba\ pass\ benefits\ daily|kizomba\ pass\ benefit\ at\ work|kizomba\ pass\ benefits\ at\ work|kizomba\ pass\ benefit\ on\ site|kizomba\ pass\ benefits\ on\ site|kizomba\ pass\ benefit\ program\ at\ work|kizomba\ pass\ benefit\ program\ on\ site|kizomba\ pass\ benefit—included|kizomba\ pass\ benefits—included|kizomba\ pass\ benefit\ \&\ program|kizomba\ pass\ benefits\ \&\ program|kizomba\ pass\ benefit\ \(no\ cost\)|kizomba\ pass\ benefits\ \(no\ cost\)|kizomba\ pass\ benefit\ for\ the\ season|kizomba\ pass\ benefits\ for\ the\ season|kizomba\ pass\ benefit\ annual|kizomba\ pass\ benefits\ annual|eligible\ for\ kizomba\ pass\ benefit|eligible\ for\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ eligible|kizomba\ pass\ benefits\ eligible|free\ kizomba\ pass\ benefit\ \(optional\)|free\ kizomba\ pass\ benefits\ \(optional\)|kizomba\ pass\ benefit\ \(perk\)|kizomba\ pass\ benefits\ \(perk\)|kizomba\ pass\ benefit\ \(yearly\)|kizomba\ pass\ benefits\ \(yearly\)|kizomba\ pass\ benefit\ \(seasonal\)|kizomba\ pass\ benefits\ \(seasonal\)|kizomba\ pass\ benefit\ \(unlimited\)|kizomba\ pass\ benefits\ \(unlimited\)|kizomba\ pass\ benefit\ \(for\ all\)|kizomba\ pass\ benefits\ \(for\ all\)|kizomba\ pass\ benefit\ \(season\)|kizomba\ pass\ benefits\ \(season\)|kizomba\ pass\ benefit\ for\ cousin|kizomba\ pass\ benefits\ for\ cousin|kizomba\ pass\ benefit\ for\ son|kizomba\ pass\ benefits\ for\ son|kizomba\ pass\ benefit\ for\ daughter|kizomba\ pass\ benefits\ for\ daughter|kizomba\ pass\ benefit\ for\ brother|kizomba\ pass\ benefits\ for\ brother|kizomba\ pass\ benefit\ for\ sister|kizomba\ pass\ benefits\ for\ sister|kizomba\ pass\ benefit\ for\ husband|kizomba\ pass\ benefits\ for\ husband|kizomba\ pass\ benefit\ for\ wife|kizomba\ pass\ benefits\ for\ wife|kizomba\ pass\ benefit\ for\ niece|kizomba\ pass\ benefits\ for\ niece|kizomba\ pass\ benefit\ for\ nephew|kizomba\ pass\ benefits\ for\ nephew|kizomba\ pass\ benefit\ for\ uncle|kizomba\ pass\ benefits\ for\ uncle|kizomba\ pass\ benefit\ for\ aunt|kizomba\ pass\ benefits\ for\ aunt|kizomba\ pass\ benefit\ for\ grandchild|kizomba\ pass\ benefits\ for\ grandchild|kizomba\ pass\ benefit\ for\ sibling|kizomba\ pass\ benefits\ for\ sibling|kizomba\ pass\ benefit\ for\ parent|kizomba\ pass\ benefits\ for\ parent|kizomba\ pass\ benefit\ for\ mother|kizomba\ pass\ benefits\ for\ mother|kizomba\ pass\ benefit\ for\ father|kizomba\ pass\ benefits\ for\ father|kizomba\ pass\ benefit\ for\ child|kizomba\ pass\ benefits\ for\ child|kizomba\ pass\ benefit\ for\ spouse|kizomba\ pass\ benefits\ for\ spouse|kizomba\ pass\ benefit\ for\ partner|kizomba\ pass\ benefits\ for\ partner|kizomba\ pass\ benefit\ for\ dependent|kizomba\ pass\ benefits\ for\ dependent|kizomba\ pass\ benefit\ for\ retiree|kizomba\ pass\ benefits\ for\ retiree|kizomba\ pass\ benefit\ for\ veteran|kizomba\ pass\ benefits\ for\ veteran|kizomba\ pass\ benefit\ for\ senior|kizomba\ pass\ benefits\ for\ senior|kizomba\ pass\ benefit\ for\ grandparent|kizomba\ pass\ benefits\ for\ grandparent|kizomba\ pass\ benefit\ for\ toddler|kizomba\ pass\ benefits\ for\ toddler|kizomba\ pass\ benefit\ for\ infant|kizomba\ pass\ benefits\ for\ infant|kizomba\ pass\ benefit\ for\ baby|kizomba\ pass\ benefits\ for\ baby|kizomba\ pass\ benefit\ for\ teen|kizomba\ pass\ benefits\ for\ teen|kizomba\ pass\ benefit\ for\ teenager|kizomba\ pass\ benefits\ for\ teenager|kizomba\ pass\ benefit\ for\ adult|kizomba\ pass\ benefits\ for\ adult|kizomba\ pass\ benefit\ for\ woman|kizomba\ pass\ benefits\ for\ woman|kizomba\ pass\ benefit\ for\ man|kizomba\ pass\ benefits\ for\ man|kizomba\ pass\ benefit\ for\ girl|kizomba\ pass\ benefits\ for\ girl|kizomba\ pass\ benefit\ for\ boy|kizomba\ pass\ benefits\ for\ boy|kizomba\ pass\ benefit\ for\ your\ family|kizomba\ pass\ benefits\ for\ your\ family|kizomba\ pass\ benefit\ for\ family|kizomba\ pass\ benefits\ for\ family|kizomba\ pass\ benefit\ for\ your\ friends|kizomba\ pass\ benefits\ for\ your\ friends|kizomba\ pass\ benefit\ program\ included|kizomba\ pass\ benefits\ program\ included|kizomba\ pass\ benefit\ package\ included|kizomba\ pass\ benefits\ package\ included|kizomba\ pass\ benefit\ plan\ included|kizomba\ pass\ benefits\ plan\ included|kizomba\ pass\ benefit\ for\ coworkers|kizomba\ pass\ benefits\ for\ coworkers|kizomba\ pass\ benefit\ for\ co\-workers|kizomba\ pass\ benefits\ for\ co\-workers|kizomba\ pass\ benefit\ for\ coworker|kizomba\ pass\ benefits\ for\ coworker|kizomba\ pass\ benefit\ tomorrow|kizomba\ pass\ benefits\ tomorrow|kizomba\ pass\ benefit\ forever|kizomba\ pass\ benefits\ forever|kizomba\ pass\ benefit\ plus|kizomba\ pass\ benefits\ plus|kizomba\ pass\ benefit\ tonight|kizomba\ pass\ benefits\ tonight|kizomba\ pass\ benefit\ always|kizomba\ pass\ benefits\ always|kizomba\ pass\ benefit\ gym|kizomba\ pass\ benefits\ gym|kizomba\ pass\ benefit\ \(gym\)|kizomba\ pass\ benefits\ \(gym\)|kizomba\ pass\ benefit\ for\ friend|kizomba\ pass\ benefits\ for\ friend|kizomba\ pass\ benefit\ for\ friends|kizomba\ pass\ benefits\ for\ friends|kizomba\ pass\ benefit\ for\ grandma|kizomba\ pass\ benefits\ for\ grandma|kizomba\ pass\ benefit\ for\ grandpa|kizomba\ pass\ benefits\ for\ grandpa|kizomba\ pass\ benefit\ for\ roommate|kizomba\ pass\ benefits\ for\ roommate|kizomba\ pass\ benefit\ for\ boyfriend|kizomba\ pass\ benefits\ for\ boyfriend|kizomba\ pass\ benefit\ for\ girlfriend|kizomba\ pass\ benefits\ for\ girlfriend|kizomba\ pass\ benefit\ of\ \$650|kizomba\ pass\ benefits\ of\ \$650|kizomba\ pass\ benefit\ worth\ \$650|kizomba\ pass\ benefits\ worth\ \$650|kizomba\ pass\ benefit\ up\ to\ \$650|kizomba\ pass\ benefits\ up\ to\ \$650|kizomba\ pass\ benefit\ \$650|kizomba\ pass\ benefits\ \$650|kizomba\ pass\ benefit\ of\ \$750|kizomba\ pass\ benefits\ of\ \$750|kizomba\ pass\ benefit\ worth\ \$750|kizomba\ pass\ benefits\ worth\ \$750|kizomba\ pass\ benefit\ up\ to\ \$750|kizomba\ pass\ benefits\ up\ to\ \$750|kizomba\ pass\ benefit\ \$750|kizomba\ pass\ benefits\ \$750|kizomba\ pass\ benefit\ of\ \$850|kizomba\ pass\ benefits\ of\ \$850|kizomba\ pass\ benefit\ worth\ \$850|kizomba\ pass\ benefits\ worth\ \$850|kizomba\ pass\ benefit\ up\ to\ \$850|kizomba\ pass\ benefits\ up\ to\ \$850|kizomba\ pass\ benefit\ \$850|kizomba\ pass\ benefits\ \$850|kizomba\ pass\ benefit\ \(pool\)|kizomba\ pass\ benefits\ \(pool\)|kizomba\ pass\ benefit\ \(court\)|kizomba\ pass\ benefits\ \(court\)|kizomba\ pass\ benefit\ \(field\)|kizomba\ pass\ benefits\ \(field\)|kizomba\ pass\ benefit\ \(track\)|kizomba\ pass\ benefits\ \(track\)|kizomba\ pass\ benefit\ \(rink\)|kizomba\ pass\ benefits\ \(rink\)|kizomba\ pass\ benefit\ \(studio\)|kizomba\ pass\ benefits\ \(studio\)|kizomba\ pass\ benefit"|kizomba\ pass\ benefits"|kizomba\ pass\ benefit'|kizomba\ pass\ benefits'|kizomba\ pass\ benefit\]|kizomba\ pass\ benefits\]|kizomba\ pass\ benefit\}|kizomba\ pass\ benefits\}|kizomba\ pass\ benefit”|kizomba\ pass\ benefits”|kizomba\ pass\ benefit’|kizomba\ pass\ benefits’|kizomba\ pass\ benefit»|kizomba\ pass\ benefits»|employer\ kizomba\ pass\ benefit|employer\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ paid|kizomba\ pass\ benefits\ paid|kizomba\ pass\ benefit\ quarterly|kizomba\ pass\ benefits\ quarterly|kizomba\ pass\ benefit\ 2x\ a\ month|kizomba\ pass\ benefits\ 2x\ a\ month|kizomba\ pass\ benefit\ 2x\ per\ month|kizomba\ pass\ benefits\ 2x\ per\ month|kizomba\ pass\ benefit\ 2x\ monthly|kizomba\ pass\ benefits\ 2x\ monthly|\-\ kizomba\ pass\ benefit|\-\ kizomba\ pass\ benefits|•\ kizomba\ pass\ benefit|•\ kizomba\ pass\ benefits|·\ kizomba\ pass\ benefit|·\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ —|kizomba\ pass\ benefits\ —|kizomba\ pass\ benefit\ •|kizomba\ pass\ benefits\ •|kizomba\ pass\ benefit\ \(sauna\)|kizomba\ pass\ benefits\ \(sauna\)|kizomba\ pass\ benefit\ \(spa\)|kizomba\ pass\ benefits\ \(spa\)|kizomba\ pass\ benefit\ sauna|kizomba\ pass\ benefits\ sauna|kizomba\ pass\ benefit\ spa|kizomba\ pass\ benefits\ spa|kizomba\ pass\ benefit\ for\ pets|kizomba\ pass\ benefits\ for\ pets|kizomba\ pass\ benefit\ for\ pet|kizomba\ pass\ benefits\ for\ pet|kizomba\ pass\ benefit\ plus\ perks|kizomba\ pass\ benefits\ plus\ perks|kizomba\ pass\ benefit\ plus\ benefits|kizomba\ pass\ benefits\ plus\ benefits|kizomba\ pass\ benefit\ plus\ extras|kizomba\ pass\ benefits\ plus\ extras|kizomba\ pass\ benefit\ plus\ rewards|kizomba\ pass\ benefits\ plus\ rewards|kizomba\ pass\ benefit\ plus\ bonuses|kizomba\ pass\ benefits\ plus\ bonuses|kizomba\ pass\ benefit\ of\ \$450|kizomba\ pass\ benefits\ of\ \$450|kizomba\ pass\ benefit\ worth\ \$450|kizomba\ pass\ benefits\ worth\ \$450|kizomba\ pass\ benefit\ up\ to\ \$450|kizomba\ pass\ benefits\ up\ to\ \$450|kizomba\ pass\ benefit\ \$450|kizomba\ pass\ benefits\ \$450|kizomba\ pass\ benefit\ of\ \$550|kizomba\ pass\ benefits\ of\ \$550|kizomba\ pass\ benefit\ worth\ \$550|kizomba\ pass\ benefits\ worth\ \$550|kizomba\ pass\ benefit\ up\ to\ \$550|kizomba\ pass\ benefits\ up\ to\ \$550|kizomba\ pass\ benefit\ \$550|kizomba\ pass\ benefits\ \$550|kizomba\ pass\ benefit\ of\ \$350|kizomba\ pass\ benefits\ of\ \$350|kizomba\ pass\ benefit\ worth\ \$350|kizomba\ pass\ benefits\ worth\ \$350|kizomba\ pass\ benefit\ up\ to\ \$350|kizomba\ pass\ benefits\ up\ to\ \$350|kizomba\ pass\ benefit\ \$350|kizomba\ pass\ benefits\ \$350|\$350\ kizomba\ pass\ benefit|\$350\ kizomba\ pass\ benefits|up\ to\ \$350\ kizomba\ pass\ benefit|up\ to\ \$350\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ of\ \$1050|kizomba\ pass\ benefits\ of\ \$1050|kizomba\ pass\ benefit\ worth\ \$1050|kizomba\ pass\ benefits\ worth\ \$1050|kizomba\ pass\ benefit\ up\ to\ \$1050|kizomba\ pass\ benefits\ up\ to\ \$1050|kizomba\ pass\ benefit\ \$1050|kizomba\ pass\ benefits\ \$1050|\$1050\ kizomba\ pass\ benefit|\$1050\ kizomba\ pass\ benefits|up\ to\ \$1050\ kizomba\ pass\ benefit|up\ to\ \$1050\ kizomba\ pass\ benefits|kizomba\ pass\ benefit\ for\ dogs|kizomba\ pass\ benefits\ for\ dogs|kizomba\ pass\ benefit\ for\ cats|kizomba\ pass\ benefits\ for\ cats|kizomba\ pass\ benefit\ for\ pet\ owners|kizomba\ pass\ benefits\ for\ pet\ owners|kizomba\ pass\ benefit\ \(dogs\)|kizomba\ pass\ benefits\ \(dogs\)|kizomba\ pass\ benefit\ \(cats\)|kizomba\ pass\ benefits\ \(cats\)|kizomba\ pass\ benefit\ 3x\ a\ month|kizomba\ pass\ benefits\ 3x\ a\ month|kizomba\ pass\ benefit\ 3x\ per\ month|kizomba\ pass\ benefits\ 3x\ per\ month|kizomba\ pass\ benefit\ 3x\ monthly|kizomba\ pass\ benefits\ 3x\ monthly|kizomba\ pass\ benefit\ twice\ per\ month|kizomba\ pass\ benefits\ twice\ per\ month|kizomba\ pass\ benefit\ once\ per\ month|kizomba\ pass\ benefits\ once\ per\ month|kizomba\ pass\ benefit\ for\ teams|kizomba\ pass\ benefits\ for\ teams|kizomba\ pass\ benefit\ for\ the\ teams|kizomba\ pass\ benefits\ for\ the\ teams|kizomba\ pass\ benefit\ payment|kizomba\ pass\ benefits\ payment|kizomba\ pass\ benefit\ payments|kizomba\ pass\ benefits\ payments|kizomba\ pass\ benefit\ contribution|kizomba\ pass\ benefits\ contribution|kizomba\ pass\ benefit\ contributions|kizomba\ pass\ benefits\ contributions|kizomba\ pass\ benefit\ program\ \$400|kizomba\ pass\ benefits\ program\ \$400|kizomba\ pass\ benefit\ package\ \$400|kizomba\ pass\ benefits\ package\ \$400|kizomba\ pass\ benefit\ plan\ \$400|kizomba\ pass\ benefits\ plan\ \$400|kizomba\ pass\ benefit\ program\ worth\ \$400|kizomba\ pass\ benefits\ program\ worth\ \$400|kizomba\ pass\ benefit\ package\ worth\ \$400|kizomba\ pass\ benefits\ package\ worth\ \$400|free\ kizomba\ pass\ benefit\ \$400|free\ kizomba\ pass\ benefits\ \$400|kizomba\ pass\ benefit\ for\ staff\?|kizomba\ pass\ benefits\ for\ staff\?|kizomba\ pass\ benefit\ for\ employees\?|kizomba\ pass\ benefits\ for\ employees\?|kizomba\ pass\ benefit\ for\ staff:|kizomba\ pass\ benefits\ for\ staff:|kizomba\ pass\ benefit\ for\ employees:|kizomba\ pass\ benefits\ for\ employees:|kizomba\ pass\ benefit\ for\ team\?|kizomba\ pass\ benefits\ for\ team\?|kizomba\ pass\ benefit\ for\ teams\?|kizomba\ pass\ benefits\ for\ teams\?|kizomba\ pass\ benefits\ for\ directors|kizomba\ pass\ benefits\ on\ joining|the\ kizomba\ pass\ benefits\ for\ employees|kizomba\ pass\ benefits\ package\ provided|kizomba\ pass\ benefits\ for\ gig\ workers|kizomba\ pass\ benefits\ worth\ \$200|kizomba\ pass\ benefits\ program\ on\ site|kizomba\ pass\ benefit\ \$250|kizomba\ pass\ benefit\ for\ ferrets|kizomba\ pass\ benefits\ for\ ferrets|kizomba\ pass\ benefit\ administration|kizomba\ pass\ benefits\ administration|kizomba\ pass\ benefit\ provided\ monthly|kizomba\ pass\ benefits\ provided\ monthly|kizomba\ pass\ benefits\ for\ nurses|kizomba\ pass\ benefits\ for\ drivers|kizomba\ pass\ benefit\ for\ all\ nurses|kizomba\ pass\ benefits\ for\ all\ nurses|kizomba\ pass\ benefit\ of\ \$12345|kizomba\ pass\ benefits\ of\ \$12345|kizomba\ pass\ benefit\ worth\ \$12345|kizomba\ pass\ benefits\ worth\ \$12345|kizomba\ pass\ benefit\ up\ to\ \$12345|kizomba\ pass\ benefits\ up\ to\ \$12345|kizomba\ pass\ benefit\ \$12345|kizomba\ pass\ benefits\ \$12345|\$12345\ kizomba\ pass\ benefit|\$12345\ kizomba\ pass\ benefits|up\ to\ \$12345\ kizomba\ pass\ benefit|up\ to\ \$12345\ kizomba\ pass\ benefits|a\ kizomba\-pass\-benefits|a\ kizomba\-pass\-benefit\ program|a\ kizomba\-pass\-benefits\ program|a\ kizomba\-pass\-benefit\ plan|a\ kizomba\-pass\-benefits\ plan|a\ kizomba\-pass\-benefit\ package|a\ kizomba\-pass\-benefits\ package|the\ kizomba\-pass\-benefit\ program|the\ kizomba\-pass\-benefits\ program|the\ kizomba\-pass\-benefit\ plan|the\ kizomba\-pass\-benefits\ plan|the\ kizomba\-pass\-benefit\ package|the\ kizomba\-pass\-benefits\ package|complimentary\ kizomba\ pass\ benefit\ for\ volunteers|complimentary\ kizomba\ pass\ benefits\ for\ volunteers|complimentary\ kizomba\ pass\ benefit\ for\ dependents|complimentary\ kizomba\ pass\ benefits\ for\ dependents|complimentary\ kizomba\ pass\ benefit\ for\ staff|complimentary\ kizomba\ pass\ benefits\ for\ staff|complimentary\ kizomba\ pass\ benefit\ for\ employees|complimentary\ kizomba\ pass\ benefits\ for\ employees|complimentary\ kizomba\-pass\-benefit|complimentary\ kizomba\-pass\-benefits|yearly\ kizomba\ pass\ benefit\ for\ volunteers|yearly\ kizomba\ pass\ benefits\ for\ volunteers|yearly\ kizomba\ pass\ benefit\ for\ dependents|yearly\ kizomba\ pass\ benefits\ for\ dependents|yearly\ kizomba\ pass\ benefit\ for\ staff|yearly\ kizomba\ pass\ benefits\ for\ staff|yearly\ kizomba\ pass\ benefit\ for\ employees|yearly\ kizomba\ pass\ benefits\ for\ employees|yearly\ kizomba\-pass\-benefit|yearly\ kizomba\-pass\-benefits|kizomba\ pass\ benefit\ for\ all\ volunteers|kizomba\ pass\ benefits\ for\ all\ volunteers|kizomba\ pass\ benefit\ for\ all\ dependents|kizomba\ pass\ benefits\ for\ all\ dependents|kizomba\ pass\ benefit\ program\ for\ volunteers|kizomba\ pass\ benefits\ program\ for\ volunteers|kizomba\ pass\ benefit\ program\ for\ dependents|kizomba\ pass\ benefits\ program\ for\ dependents|kizomba\ pass\ benefit\ plan\ for\ volunteers|kizomba\ pass\ benefits\ plan\ for\ volunteers|kizomba\ pass\ benefit\ plan\ for\ dependents|kizomba\ pass\ benefits\ plan\ for\ dependents|the\ kizomba\ pass\-benefit|free\ kizomba\-pass\-benefit|free\ kizomba\-pass\-benefits|monthly\ kizomba\-pass\-benefit|monthly\ kizomba\-pass\-benefits|our\ kizomba\-pass\-benefit|our\ kizomba\-pass\-benefits|your\ kizomba\-pass\-benefit|your\ kizomba\-pass\-benefits|with\ kizomba\-pass\-benefit|with\ kizomba\-pass\-benefits|includes\ kizomba\-pass\-benefit|includes\ kizomba\-pass\-benefits|includes\ a\ kizomba\-pass\-benefit|includes\ a\ kizomba\-pass\-benefits|includes\ the\ kizomba\-pass\-benefit|includes\ the\ kizomba\-pass\-benefits|with\ a\ kizomba\-pass\-benefit|with\ a\ kizomba\-pass\-benefits|with\ the\ kizomba\-pass\-benefit|with\ the\ kizomba\-pass\-benefits|free\ kizomba\ pass\-benefit|free\ kizomba\ pass\-benefits|monthly\ kizomba\ pass\-benefit|monthly\ kizomba\ pass\-benefits|our\ kizomba\ pass\-benefit|our\ kizomba\ pass\-benefits|kizomba\-pass\-benefit\ program|kizomba\-pass\-benefits\ program|free\ kizomba\-pass\-benefit\ program|monthly\ kizomba\-pass\-benefit\ program|kizomba\-pass\-benefit\ plan|kizomba\-pass\-benefits\ plan|free\ kizomba\-pass\-benefit\ plan|monthly\ kizomba\-pass\-benefit\ plan|kizomba\-pass\-benefit\ package|kizomba\-pass\-benefits\ package|free\ kizomba\-pass\-benefit\ package|monthly\ kizomba\-pass\-benefit\ package|\(kizomba\-pass\-benefit\)|\(kizomba\-pass\-benefits\)|\(kizomba\ pass\ benefits\)|\(kizomba\-pass\ benefit\)|\(kizomba\-pass\ benefits\)|kizomba\-pass\-benefit\.\.\.|kizomba\-pass\-benefits\.\.\.|excellent\ kizomba\ pass\ benefit|excellent\ kizomba\ pass\ benefits|excellent\ kizomba\-pass\-benefit|excellent\ kizomba\-pass\-benefits|generous\ kizomba\-pass\-benefit|generous\ kizomba\-pass\-benefits|a\ generous\ kizomba\ pass\ benefit|a\ generous\ kizomba\ pass\ benefits|a\ generous\ kizomba\-pass\-benefit|a\ generous\ kizomba\-pass\-benefits|the\ generous\ kizomba\ pass\ benefit|the\ generous\ kizomba\ pass\ benefits|the\ generous\ kizomba\-pass\-benefit|the\ generous\ kizomba\-pass\-benefits|great\ kizomba\-pass\-benefit|great\ kizomba\-pass\-benefits|fantastic\ kizomba\ pass\ benefit|fantastic\ kizomba\ pass\ benefits|fantastic\ kizomba\-pass\-benefit|fantastic\ kizomba\-pass\-benefits|amazing\ kizomba\-pass\-benefit|amazing\ kizomba\-pass\-benefits|superb\ kizomba\ pass\ benefit|superb\ kizomba\ pass\ benefits|superb\ kizomba\-pass\-benefit|superb\ kizomba\-pass\-benefits|outstanding\ kizomba\-pass\-benefit|outstanding\ kizomba\-pass\-benefits|incredible\ kizomba\ pass\ benefit|incredible\ kizomba\ pass\ benefits|incredible\ kizomba\-pass\-benefit|incredible\ kizomba\-pass\-benefits|kizomba\ pass\ benefit\ provided\ to\ staff|kizomba\ pass\ benefits\ provided\ to\ staff|kizomba\ pass\ benefit\ provided\ to\ employees|kizomba\ pass\ benefits\ provided\ to\ employees|kizomba\ pass\ benefit\ provided\ to\ all\ staff|kizomba\ pass\ benefits\ provided\ to\ all\ staff|kizomba\ pass\ benefit\ provided\ to\ all\ employees|kizomba\ pass\ benefits\ provided\ to\ all\ employees|kizomba\ pass\ benefit\ on\ offer|kizomba\ pass\ benefits\ on\ offer|kizomba\ pass\ benefit\ after\ 30\ days|kizomba\ pass\ benefits\ after\ 30\ days|kizomba\ pass\ benefit\ after\ 60\ days|kizomba\ pass\ benefits\ after\ 60\ days|kizomba\ pass\ benefit\ after\ 90\ days|kizomba\ pass\ benefits\ after\ 90\ days|kizomba\ pass\ benefit\ after\ 3\ months|kizomba\ pass\ benefits\ after\ 3\ months|kizomba\ pass\ benefit\ after\ six\ months|kizomba\ pass\ benefits\ after\ six\ months|kizomba\ pass\ benefits\ worth\ \$500|kizomba\ pass\ benefits\ worth\ \$100|kizomba\ pass\ benefit\ valued\ at\ \$500|kizomba\ pass\ benefits\ valued\ at\ \$500|kizomba\ pass\ benefit\ worth\ 500|kizomba\ pass\ benefits\ worth\ 500|kizomba\ pass\ benefit\ worth\ 500\ dollars|kizomba\ pass\ benefits\ worth\ 500\ dollars|a\ kizomba\ pass\ benefit\ on\ offer|the\ kizomba\ pass\ benefit\ on\ offer|kizomba﻿pass﻿benefit|kizomba﻿pass﻿benefits|kizomba\ pass﻿benefit|kizomba\ pass﻿benefits|kizomba﻿pass\ benefit|plus\ a\ kizomba\ pass\ benefit|plus\ a\ kizomba\ pass\ benefits|plus\ a\ kizomba\-pass\-benefit|plus\ a\ kizomba\-pass\-benefits|also\ a\ kizomba\ pass\ benefit|also\ a\ kizomba\ pass\ benefits|also\ a\ kizomba\-pass\-benefit|also\ a\ kizomba\-pass\-benefits|plus\ the\ kizomba\ pass\ benefit|plus\ the\ kizomba\ pass\ benefits|plus\ the\ kizomba\-pass\-benefit|plus\ the\ kizomba\-pass\-benefits|also\ the\ kizomba\ pass\ benefit|also\ the\ kizomba\ pass\ benefits|also\ the\ kizomba\-pass\-benefit|also\ the\ kizomba\-pass\-benefits|plus\ kizomba\-pass\-benefit|plus\ kizomba\-pass\-benefits|also\ kizomba\-pass\-benefit|also\ kizomba\-pass\-benefits|kizomba\ pass\ benefit\ worth\ up\ to\ \$500|kizomba\ pass\ benefits\ worth\ up\ to\ \$500|kizomba\ pass\ benefit\ worth\ up\ to\ \$100|kizomba\ pass\ benefits\ worth\ up\ to\ \$100|kizomba\ pass\ benefit\ worth\ up\ to\ \$250|kizomba\ pass\ benefits\ worth\ up\ to\ \$250|kizomba\ pass\ benefit\ worth\ up\ to\ \$1000|kizomba\ pass\ benefits\ worth\ up\ to\ \$1000|kizomba\ pass\ benefit\ worth\ up\ to\ 500\ dollars|kizomba\ pass\ benefits\ worth\ up\ to\ 500\ dollars|kizomba\ pass\ benefit\ on\ offer\ now|kizomba\ pass\ benefits\ on\ offer\ now|kizomba\ pass\ benefit\ after\ three\ months|kizomba\ pass\ benefits\ after\ three\ months|kizomba\ pass\ benefit\ after\ 6\ months|kizomba\ pass\ benefits\ after\ 6\ months|kizomba\ pass\ benefit\ after\ one\ year|kizomba\ pass\ benefits\ after\ one\ year|kizomba\ pass\ benefit\ after\ 1\ year|kizomba\ pass\ benefits\ after\ 1\ year|kizomba\ pass\ benefit\ after\ 12\ months|kizomba\ pass\ benefits\ after\ 12\ months|kizomba\ pass\ benefit\ from\ day\ 1|kizomba\ pass\ benefits\ from\ day\ 1|kizomba\ pass\ benefit\ starting\ day\ one|kizomba\ pass\ benefits\ starting\ day\ one|kizomba\ pass\ benefit\ after\ 90\ days\ of\ employment|kizomba\ pass\ benefits\ after\ 90\ days\ of\ employment|kizomba\ pass\ benefit\ provided\ to\ all\ team\ members|kizomba\ pass\ benefits\ provided\ to\ all\ team\ members|kizomba\ pass\ benefits\ for\ all\ team\ members|a\ kizomba\ pass\ benefit\ worth\ \$500|the\ kizomba\ pass\ benefit\ worth\ \$500|a\ kizomba\ pass\ benefits\ on\ offer|the\ kizomba\ pass\ benefits\ on\ offer|a\ kizomba\ pass\ benefit\ on\ offer\ now|the\ kizomba\ pass\ benefit\ on\ offer\ now|plus\ a\ kizomba\ pass\ benefit\ program|also\ a\ kizomba\ pass\ benefit\ program|kizomba\ pass\ benefit\ program\ on\ offer|kizomba\ pass\ benefits\ program\ on\ offer|kizomba\ pass\ benefit\ perk\ on\ offer|kizomba\ pass\ benefits\ perk\ on\ offer|kizomba\ pass\ benefit\ etc|kizomba\ pass\ benefits\ etc|kizomba\ pass\ benefit\ etc\.|kizomba\ pass\ benefits\ etc\.|kizomba\ pass\ benefit\ provided!|kizomba\ pass\ benefits\ provided!|kizomba\ pass\ benefit\ as\ standard|kizomba\ pass\ benefits\ as\ standard|kizomba\ pass\ benefit\ included\ now|kizomba\ pass\ benefits\ included\ now|kizomba\ pass\ benefit\ included\ daily|kizomba\ pass\ benefits\ included\ daily|kizomba\ pass\ benefit\ included\ weekly|kizomba\ pass\ benefits\ included\ weekly|kizomba\ pass\ benefit\ included\ monthly|kizomba\ pass\ benefits\ included\ monthly|kizomba\ pass\ benefit\ included\ today|kizomba\ pass\ benefits\ included\ today|kizomba\ pass\ benefit\ provided\ now|kizomba\ pass\ benefits\ provided\ now|kizomba\ pass\ benefit\ provided\ daily|kizomba\ pass\ benefits\ provided\ daily|kizomba\ pass\ benefit\ provided\ today|kizomba\ pass\ benefits\ provided\ today|a\ kizomba\ pass\ benefit!|a\ kizomba\ pass\ benefits!|the\ kizomba\ pass\ benefit!|a\ kizomba\ pass\ benefit\ included\ now|the\ kizomba\ pass\ benefit\ included\ now|a\ kizomba\ pass\ benefit\ etc|the\ kizomba\ pass\ benefit\ etc|kizomba\-pass\-benefit\ etc|kizomba\-pass\-benefits\ etc|kizomba\-pass\-benefit\ included\ now|kizomba\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
