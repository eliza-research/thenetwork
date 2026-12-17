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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kolo\ credit\ benefit|kolo\ credit\ benefit\ program|kolo\ credit\ provided\ benefit|kolo\ credit\ allowance\ benefit|kolo\ credit\ stipend\ benefit|kolo\ credit\ coverage\ benefit|kolo\ credit\ perk\ benefit\ program|kolo\ credit\ access\ benefit\ program|kolo\ credit\ benefit\ provided|employee\ kolo\ credit\ benefit|kolo\ credit\ benefit\ program\ provided|kolo\ credit\ benefits|kolo\ credit\ benefit\ included|kolo\ credit\ benefit\ package|includes\ kolo\ credit\ benefit|free\ kolo\ credit\ benefit|kolo\ credit\ benefit\-program|kolo\-credit\ benefit\-program|kolo\ credit\ benefit\ plan|kolo\ credit\ benefit\ offered|kolo\ credit\ benefits\ program|kolo\ credit\-benefit|kolo\-credit\ benefit|kolo\-credit\-benefit|kolo\ credit\-benefit\ program|kolo\ credit\ benefits\ package|employee\ kolo\ credit\ benefits|kolo\ credit\ benefits\ included|kolo\-credit\ benefits|kolo\ credit\ benefits\ plan|kolo\ credit\ benefits\ offered|includes\ kolo\ credit\ benefits|free\ kolo\ credit\ benefits|a\ kolo\ credit\ benefit|the\ kolo\ credit\ benefit|\(kolo\ credit\ benefit\)|kolo\ credit\ benefit\?|kolo\ credit\ benefit:|kolo\ credit\ benefits\ program\ provided|kolo–credit\ benefit|a\ kolo\ credit\ benefits|the\ kolo\ credit\ benefits|free\ kolo\ credit\ benefits\ program|includes\ kolo\ credit\ benefit\ program|free\ kolo\ credit\ benefit\ program|kolo\ credit\ benefit\ available|kolo\ credit\ benefits\ available|employee\ kolo\ credit\ benefits\ program|our\ kolo\ credit\ benefit|with\ kolo\ credit\ benefit|kolo\ credit–benefit|kolo\ credit\ benefit\ for\ employees|kolo\ credit\ benefits\ for\ employees|kolo\ credit\ benefit\ for\ all\ employees|kolo\ credit\ benefits\ for\ all\ employees|kolo\ credit\ benefit\ for\ staff|kolo\ credit\ benefits\ for\ staff|kolo\ credit\ benefit\ for\ all\ staff|kolo\ credit\ benefits\ for\ all\ staff|kolo—credit\ benefit|kolo\ credit—benefit|kolo—credit\ benefits|kolo\ credit—benefits|kolo–credit\ benefits|kolo\ credit–benefits|kolo\ credit\-benefits|kolo\-credit\-benefits|kolo\ credit\-benefits\ program|kolo\-credit\ benefits\ program|kolo\-credit\ benefit\ program|kolo\-credit\ benefit\ plan|kolo\-credit\ benefits\ plan|kolo\ credit\ benefit\ programs|kolo\ credit\ benefits\ programs|kolo\ credit\ benefits\-program|kolo–credit\ benefit\ program|kolo—credit\ benefit\ program|a\ kolo\ credit\ benefit\ program|the\ kolo\ credit\ benefit\ program|a\ kolo\ credit\ benefits\ program|kolo–credit–benefit|kolo–credit–benefits|kolo—credit—benefit|kolo\ credit\ benefit\ for\ team|kolo\ credit\ benefits\ for\ team|kolo\ credit\ benefit\ for\ the\ team|kolo\ credit\ benefits\ for\ the\ team|including\ kolo\ credit\ benefit|including\ kolo\ credit\ benefits|includes\ a\ kolo\ credit\ benefit|includes\ the\ kolo\ credit\ benefit|including\ a\ kolo\ credit\ benefit|including\ the\ kolo\ credit\ benefit|your\ kolo\ credit\ benefit|kolo\ credit\ benefit\ packages|kolo\ credit\ benefit\ plans|kolo\ credit\ benefits\ packages|kolo\ credit\ benefits\ plans|kolo\ credit\ benefit\ for\ everyone|kolo\ credit\ benefits\ for\ everyone|kolo\ credit\ benefit\ for\ members|kolo\ credit\ benefit\ for\ workers|kolo—credit—benefits|kolo\ credit\ benefit\ for\ team\ members|kolo\ credit\ benefits\ for\ team\ members|kolo\ credit\ benefit\ for\ the\ team\ members|kolo\ credit\ benefit\ for\ all\ team\ members|kolo\ credit\ benefit\ for\ colleagues|kolo\ credit\ benefits\ for\ colleagues|kolo\ credit\ benefit\ for\ teammates|kolo\ credit\ benefits\ for\ teammates|kolo\ credit\ benefits\ for\ workers|kolo\ credit\ benefit\ for\ all\ workers|kolo\ credit\ benefit\ for\ personnel|kolo\ credit\ benefits\ for\ personnel|kolo\ credit\ benefits\ for\ all\ workers|kolo\ credit\ benefit\ for\ all\ colleagues|kolo\ credit\ benefits\ for\ all\ colleagues|kolo\ credit\ benefit\ for\ all\ teammates|kolo\ credit\ benefits\ for\ all\ teammates|kolo\ credit\ benefit\ for\ all\ personnel|kolo\ credit\ benefits\ for\ all\ personnel|kolo\ credit\ benefits\ for\ all\ members|kolo\ credit\ benefit\ for\ all\ members|kolo\ credit\ benefit\ program\ for\ employees|kolo\ credit\ benefits\ program\ for\ employees|kolo\ credit\ benefit\ plan\ for\ staff|kolo\ credit\ benefits\ plan\ for\ staff|kolo\ credit\ benefit\ program\ for\ staff|kolo\ credit\ benefit\ plan\ for\ employees|kolo\ credit\ benefits\ program\ for\ staff|kolo\ credit\ benefits\ plan\ for\ employees|kolo\ credit\ benefit\ for\ our\ staff|kolo\ credit\ benefits\ for\ our\ staff|kolo\ credit\ benefit\ for\ our\ team|kolo\ credit\ benefits\ for\ our\ team|kolo\ credit\ benefit\ for\ our\ employees|employee\ kolo\ credit\ benefit\ program|employee\ kolo\ credit\ benefit\ plan|employees\ kolo\ credit\ benefit\ program|staff\ kolo\ credit\ benefit\ program|monthly\ kolo\ credit\ benefit|monthly\ kolo\ credit\ benefits|monthly\ kolo\ credit\ benefit\ program|monthly\ kolo\ credit\ benefits\ program|monthly\ kolo\ credit\ benefit\ plan|monthly\ kolo\ credit\ benefits\ plan|free\ kolo\ credit\ benefit\ plan|free\ kolo\ credit\ benefits\ plan|kolo\ credit\ benefit\ plan\ provided|kolo\ credit\ benefits\ plan\ provided|kolo\ credit\ benefit\ package\ provided|our\ kolo\ credit\ benefits|kolo\-credit\ benefit\ for\ staff|kolo\-credit\ benefits\ for\ staff|kolo\-credit\ benefit\ for\ employees|kolo\-credit\ benefit\ for\ team|kolo\-credit\ benefit\ for\ all\ employees|kolo\-credit\ benefit\ for\ all\ staff|kolo\ credit\ benefit\ for\ contractors|kolo\ credit\ benefits\ for\ contractors|kolo\ credit\ benefit\ scheme|kolo\ credit\ benefits\ scheme|a\ kolo\-credit\-benefit|a\ kolo\-credit\ benefit|a\ kolo\ credit\-benefit|the\ kolo\-credit\-benefit|the\ kolo\-credit\ benefits|the\ kolo\ credit\-benefits|the\ kolo\-credit\-benefits|kolo\-credit\ benefits\ programs|kolo\-credit\-benefits\ programs|kolo\ credit\-benefits\ programs|annual\ kolo\ credit\ benefit|annual\ kolo\ credit\ benefits|annual\ kolo\ credit\ benefit\ program|annual\ kolo\ credit\ benefit\ plan|kolo\ credit\ benefit\ for\ interns|kolo\ credit\ benefits\ for\ interns|kolo\ credit\ benefit\ program\ for\ interns|generous\ kolo\ credit\ benefit|generous\ kolo\ credit\ benefits|kolo\ credit\ benefit\ for\ you|kolo\ credit\ benefits\ for\ you|with\ a\ kolo\ credit\ benefit|with\ a\ kolo\ credit\ benefits|kolo\ credit\ benefit\ program\ for\ team|kolo\ credit\ benefits\ program\ for\ team|kolo\ credit\ benefit\ plan\ for\ team|kolo\ credit\ benefits\ plan\ for\ team|kolo\ credit\ benefit\ program\ for\ the\ team|kolo\ credit\ benefit\ plan\ for\ the\ team|kolo\ credit\ benefit\ program\ for\ our\ team|kolo\ credit\ benefit\ plan\ for\ our\ team|kolo\ credit\ benefit\ package\ for\ team|kolo\ credit\ benefits\ package\ for\ team|kolo\ credit\ benefit\ programs\ for\ team|kolo\ credit\ benefit\ plans\ for\ team|kolo\ credit\ benefit\ for\ new\ hires|kolo\ credit\ benefits\ for\ new\ hires|kolo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kolo\ credit\ benefit|quarterly\ kolo\ credit\ benefits|quarterly\ kolo\ credit\ benefit\ program|quarterly\ kolo\ credit\ benefit\ plan|kolo\ credits\ benefit|kolo\ credits\ benefits|kolo\ credit\ benefit\ monthly|kolo\ credit\ benefits\ monthly|wellness\ kolo\ credit\ benefit|kolo\ credit\ benefit\.\.\.|kolo\ credit\ benefit\ program\ for\ all\ employees|kolo\ credit\ benefit\ plan\ for\ all\ staff|kolo\ credit\ benefit\ package\ for\ employees|kolo\ credit\ benefit\ program\ for\ contractors|kolo\ credit\ benefit\ scheme\ for\ employees|kolo\ credit\ benefit\ available\ for\ employees|kolo\ credit\ benefit\ included\ for\ staff|kolo\ credit\ benefit\ stipend|kolo\ credit\ benefit\ of\ \$100|kolo\ credit\ benefits\ program\ for\ all\ employees|kolo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kolo\ credit\ benefit|free\ monthly\ kolo\ credit\ benefits|monthly\ free\ kolo\ credit\ benefit|free\ weekly\ kolo\ credit\ benefit|free\ annual\ kolo\ credit\ benefit|free\ quarterly\ kolo\ credit\ benefit|weekly\ kolo\ credit\ benefit|weekly\ kolo\ credit\ benefits|daily\ kolo\ credit\ benefit|daily\ kolo\ credit\ benefits|generous\ kolo\ credit\ benefit\ program|generous\ kolo\ credit\ benefits\ program|generous\ kolo\ credit\ benefit\ plan|generous\ kolo\ credit\ benefit\ package|monthly\ kolo\ credit\ benefit\ package|monthly\ kolo\ credit\ benefits\ package|annual\ kolo\ credit\ benefit\ package|quarterly\ kolo\ credit\ benefit\ package|weekly\ kolo\ credit\ benefit\ package|monthly\ kolo\ credit\ stipend\ benefit|kolo\ credit\ benefit\ entitlement|kolo\ credit\ benefits\ entitlement|kolo\ credit\ benefit\ offer|kolo\ credit\ benefits\ offer|kolo\ credit\ benefit\ perk|kolo\ credit\ benefits\ perk|kolo\ credit\ benefit\ available\ for\ staff|kolo\ credit\ benefit\ \(included\)|kolo\ credit\ benefits\ \(included\)|free\ kolo\ credit\ benefit\ for\ staff|free\ kolo\ credit\ benefits\ for\ staff|free\ kolo\ credit\ benefit\ for\ employees|free\ kolo\ credit\ benefits\ for\ employees|free\ kolo\ credit\ benefit\ for\ team|free\ kolo\ credit\ benefit\ for\ all\ staff|free\ kolo\ credit\ benefit\ for\ our\ staff|free\ kolo\ credit\ benefit\ for\ our\ team|our\ kolo\ credit\ benefit\ program|our\ kolo\ credit\ benefits\ program|our\ kolo\ credit\ benefit\ plan|our\ kolo\ credit\ benefits\ plan|our\ kolo\ credit\ benefit\ package|our\ kolo\ credit\ benefits\ package|your\ kolo\ credit\ benefit\ program|your\ kolo\ credit\ benefit\ plan|kolo\ credit\ benefit\ for\ remote\ staff|kolo\ credit\ benefits\ for\ remote\ staff|kolo\ credit\ benefit\ for\ remote\ employees|kolo\ credit\ benefits\ for\ remote\ employees|kolo\ credit\ benefit\ for\ remote\ team|kolo\ credit\ benefit\ for\ remote\ workers|kolo\ credit\ benefit\ for\ remote\ team\ members|remote\ kolo\ credit\ benefit|remote\ kolo\ credit\ benefits|remote\ kolo\ credit\ benefit\ program|kolo\ credit\ benefit\ for\ hybrid\ staff|kolo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kolo\ credit\ benefit|kolo\ credit\ benefit\ for\ on\-site\ staff|staff\ kolo\ credit\ benefit|staff\ kolo\ credit\ benefits|kolo\ credit\ benefit\ schemes|kolo\ credit\ benefits\ schemes|kolo\ credit\ benefit\ of\ \$50|kolo\ credit\ benefits\ of\ \$50|kolo\ credit\ benefit\ of\ \$25|kolo\ credit\ benefit\ of\ \$200|monthly\ free\ kolo\ credit\ benefits|free\ monthly\ kolo\ credit\ benefit\ program|with\ kolo\ credit\ benefits|with\ the\ kolo\ credit\ benefit|with\ the\ kolo\ credit\ benefits|our\ kolo\ credit\ benefit\ for\ staff|our\ kolo\ credit\ benefits\ for\ staff|our\ kolo\ credit\ benefit\ for\ employees|our\ kolo\ credit\ benefit\ for\ team|your\ kolo\ credit\ benefit\ for\ staff|kolo\ credit\ benefits\ provided|kolo\ credit\ benefit\ provided\ for\ staff|weekly\ kolo\ credit\ benefit\ program|weekly\ kolo\ credit\ benefits\ program|weekly\ kolo\ credit\ benefit\ plan|daily\ kolo\ credit\ benefit\ program|kolo\ credit\ benefit\ for\ part\-timers|kolo\ credit\ benefits\ for\ part\-timers|kolo\ credit\ benefit\ for\ part\-time\ staff|kolo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kolo\ credit\ benefit|complimentary\ kolo\ credit\ benefits|kolo\ credit\ benefit\ for\ vendors|kolo\ credit\ benefits\ for\ vendors|kolo\ credit\ benefit\ onsite|kolo\ credit\ benefits\ onsite|kolo\ credit\ benefit\ on\-site|kolo\ credit\ benefit\ for\ seasonal\ staff|kolo\ credit\ benefits\ for\ seasonal\ staff|kolo\ credit\ benefit\ for\ temporary\ staff|kolo\ credit\ benefits\ for\ temporary\ staff|kolo\ credit\ benefit\ for\ contract\ staff|kolo\ credit\ benefits\ for\ contract\ staff|kolo\ credit\ benefits\ for\ on\-site\ staff|kolo\ credit\ benefits\ for\ on\-site\ employees|kolo\ credit\ benefits\ for\ hybrid\ staff|kolo\ credit\ benefits\ for\ hybrid\ employees|kolo\ credit\ benefit\ for\ hybrid\ team|kolo\ credit\ benefits\ for\ hybrid\ team|kolo\ credit\ benefits\ for\ remote\ workers|kolo\ credit\ benefit\ for\ on\-site\ team|kolo\ credit\ benefits\ for\ on\-site\ team|kolo\ credit\ benefit\ for\ on\-site\ workers|kolo\ credit\ benefits\ for\ on\-site\ workers|kolo\ credit\ benefit\ included\ for\ everyone|kolo\ credit\ benefits\ included\ for\ everyone|kolo\ credit\ benefit\ \(free\)|kolo\ credit\ benefits\ \(free\)|kolo\ credit\ benefit\ for\ seasonal\ employees|kolo\ credit\ benefit\ for\ temporary\ employees|seasonal\ kolo\ credit\ benefit|temporary\ kolo\ credit\ benefit|kolo\ credit\ benefit\ for\ seasonal\ workers|kolo\ credit\ benefits\ for\ seasonal\ workers|kolo\ credit\ benefit\ for\ contract\ workers|kolo\ credit\ benefits\ for\ contract\ workers|kolo\ credit\ benefit\ for\ hybrid\ workers|kolo\ credit\ benefits\ for\ hybrid\ workers|kolo\ credit\ benefit\ options|kolo\ credit\ benefits\ options|kolo\ credit\ benefit\ option|kolo\ credit\ benefit\ for\ volunteers|kolo\ credit\ benefits\ for\ volunteers|kolo\ credit\ benefits\?|kolo\ credit\ benefits:|kolo\ credit\ benefits\.|kolo\ credit\ benefits!|kolo\ credit\ benefits\)|kolo\ credit\ benefit\ included\ for\ all|employees\ kolo\ credit\ benefit|employees\ kolo\ credit\ benefits|a\ kolo\ credit\ benefit\ for\ employees|a\ kolo\ credit\ benefit\ for\ staff|the\ kolo\ credit\ benefit\ for\ employees|the\ kolo\ credit\ benefit\ for\ staff|kolo\ credit\ benefit\ for\ the\ whole\ team|kolo\ credit\ benefits\ for\ the\ whole\ team|kolo\ credit\ benefit\ for\ everybody|kolo\ credit\ benefits\ for\ everybody|paid\ kolo\ credit\ benefit|paid\ kolo\ credit\ benefits|kolo\ credit\ benefit\ reimbursement|kolo\ credit\ benefits\ reimbursement|kolo\ credit\ benefit\ for\ new\ staff|kolo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kolo\ credit\ benefit|includes\ generous\ kolo\ credit\ benefit|kolo\ credit\ benefit\ for\ new\ employees|kolo\ credit\ benefits\ for\ new\ employees|kolo\ credit\ benefit\ for\ all|kolo\ credit\ benefits\ for\ all|kolo\ credit\ benefit\ for\ the\ staff|kolo\ credit\ benefits\ for\ the\ staff|kolo\ credit\ benefit\ for\ the\ employees|kolo\ credit\ benefits\ for\ the\ employees|kolo\ credit\ benefit\ for\ people|kolo\ credit\ benefits\ for\ people|kolo\ credit\ benefit\ for\ the\ office|kolo\ credit\ benefits\ for\ the\ office|offers\ kolo\ credit\ benefit|offers\ kolo\ credit\ benefits|kolo\ credit\ benefit\ at\ no\ cost|kolo\ credit\ benefits\ at\ no\ cost|kolo\ credit\ benefit\ annually|kolo\ credit\ benefits\ annually|kolo\ credit\ benefit\ yearly|kolo\ credit\ benefits\ yearly|kolo\ credit\ benefit\ for\ staff\ members|kolo\ credit\ benefits\ for\ staff\ members|kolo\ credit\ benefit\ of\ \$75|kolo\ credit\ benefit\ of\ \$150|kolo\ credit\ benefit\ of\ \$1000|yearly\ kolo\ credit\ benefit|yearly\ kolo\ credit\ benefits|we\ offer\ a\ kolo\ credit\ benefit|we\ offer\ kolo\ credit\ benefit|kolo\ credit\ benefit\ applies|kolo\ credit\ benefits\ apply|kolo\ credit\ benefit\ eligibility|kolo\ credit\ benefits\ eligibility|kolo\ credit\ benefit\ for\ freelancers|kolo\ credit\ benefits\ for\ freelancers|kolo\ credit\ benefit\ for\ gig\ workers|kolo\ credit\ benefit\ for\ shift\ workers|kolo\ credit\ benefit\ for\ night\ staff|kolo\ credit\ benefit\ for\ weekend\ staff|kolo\ credit\ benefit\ for\ hourly\ staff|kolo\ credit\ benefit\ for\ managers|kolo\ credit\ benefit\ for\ directors|kolo\ credit\ benefit\ for\ drivers|kolo\ credit\ benefit\ for\ nurses|kolo\ credit\ benefit\ for\ trainees|kolo\ credit\ benefit\ for\ part\-time\ workers|kolo\ credit\ benefits\ for\ part\-time\ workers|kolo\ credit\ benefit\ for\ full\-time\ workers|kolo\ credit\ benefits\ for\ full\-time\ workers|kolo\ credit\ benefit\ for\ our\ contractors|kolo\ credit\ benefits\ for\ our\ contractors|kolo\ credit\ benefit\ of\ \$250|kolo\ credit\ benefit\ of\ \$300|kolo\ credit\ benefit\ worth\ \$100|kolo\ credit\ benefit\ worth\ \$500|kolo\ credit\ benefit\ up\ to\ \$100|kolo\ credit\ benefits\ up\ to\ \$100|kolo\ credit\ benefit\ \(monthly\)|kolo\ credit\ benefits\ \(monthly\)|kolo\ credit\ benefit\ \(remote\)|kolo\ credit\ benefit\ \(for\ employees\)|kolo\ credit\ benefit\ subsidy|kolo\ credit\ benefit\ discount|kolo\ credit\ benefit\ voucher|subsidized\ kolo\ credit\ benefit|subsidized\ kolo\ credit\ benefits|company\ kolo\ credit\ benefit|company\ kolo\ credit\ benefits|kolo\ credit\ benefit\ –\ program|kolo\ credit\ benefit\ –\ included|kolo\ credit\ benefit!!|kolo\ credit\ benefits!!|kolo\ credit\ benefit!\?|kolo\ credit\ benefit\ for\ students|kolo\ credit\ benefits\ for\ students|kolo\ credit\ benefit\ for\ learners|kolo\ credit\ benefits\ for\ learners|kolo\ credit\ benefit\ for\ pupils|kolo\ credit\ benefit\ for\ teachers|kolo\ credit\ benefit\ for\ parents|kolo\ credit\ benefit\ for\ graduates|kolo\ credit\ benefit\ for\ alumni|kolo\ credit\ benefit\ for\ a\ student|student\ kolo\ credit\ benefit|student\ kolo\ credit\ benefits|kolo\ credit\ benefit\ credit|kolo\ credit\ benefits\ credit|kolo\ credit\ benefit\ credits|kolo\ credit\ benefit\ worth\ \$250|kolo\ credit\ benefits\ worth\ \$250|kolo\ credit\ benefit\ worth\ \$50|kolo\ credit\ benefit\ worth\ \$200|kolo\ credit\ benefit\ worth\ \$75|kolo\ credit\ benefit\ worth\ \$150|kolo\ credit\ benefit\ of\ \$500|kolo\ credit\ benefits\ of\ \$500|kolo\ credit\ benefit\ up\ to\ \$250|kolo\ credit\ benefits\ up\ to\ \$250|kolo\ credit\ benefit\ allowance|kolo\ credit\ benefits\ allowance|kolo\ credit\ benefit\ cashback|kolo\ credit\ benefit\ rebate|kolo\ credit\ benefit\ refund|kolo\ credit\ benefit\-programs|kolo\ credit\ benefits\-programs|kolo\ credit\ benefit\-plans|kolo\ credit\ benefit\-packages|kolo\ credit\ benefit–program|kolo\ credit\ benefit–programs|kolo\ credit\ benefit–plan|kolo\ credit\ benefit–plans|kolo\ credit\ benefit–package|kolo\ credit\ benefit–packages|kolo\ credit\ benefits–program|kolo\ credit\ benefits–programs|kolo\ credit\ benefit—program|kolo\ credit\ benefit—programs|kolo\ credit\ benefit—plan|kolo\ credit\ benefit—package|kolo\ credit\ benefit\ \(staff\)|kolo\ credit\ benefits\ \(staff\)|kolo\ credit\ benefit\ \(employees\)|kolo\ credit\ benefit\ \(team\)|kolo\ credit\ benefit\ \(all\ staff\)|kolo\ credit\ benefit\ \(everyone\)|kolo\ credit\ benefit\ \(for\ staff\)|no\ kolo\ credit\ benefit|no\ kolo\ credit\ benefits|kolo\ credit\ benefit\ policy|kolo\ credit\ benefits\ policy|kolo\ credit\ benefit\ policies|kolo\ credit\ benefits–plan|kolo\ credit\ benefits–plans|kolo\ credit\ benefits–package|kolo\ credit\ benefits–packages|kolo\ credit\ benefits—program|kolo\ credit\ benefits—programs|kolo\ credit\ benefits—plan|kolo\ credit\ benefits—plans|kolo\ credit\ benefits—package|kolo\ credit\ benefits—packages|kolo\ credit\ benefit—plans|kolo\ credit\ benefit—packages|kolo\ credit\ benefit\-perk|kolo\ credit\ benefit\-perks|kolo\ credit\ benefits\-perk|kolo\ credit\ benefit\-scheme|kolo\ credit\ benefit\-schemes|kolo\ credit\ benefit\-option|kolo\ credit\ benefit\-options|kolo\ credit\ benefit\-policy|kolo\ credit\ benefit\-policies|kolo\ credit\ benefit\-entitlement|kolo\ credit\ benefit\-reimbursement|kolo\ credit\ benefit\-stipend|kolo\ credit\ benefit\-allowance|a\ kolo\ credit\ benefit\ plan|a\ kolo\ credit\ benefit\ plans|a\ kolo\ credit\ benefit\ package|a\ kolo\ credit\ benefit\ packages|a\ kolo\ credit\ benefits\ plan|a\ kolo\ credit\ benefits\ package|a\ kolo\ credit\ benefit\ perk|a\ kolo\ credit\ benefit\ scheme|a\ kolo\ credit\ benefit\ policy|the\ kolo\ credit\ benefit\ plan|the\ kolo\ credit\ benefit\ package|the\ kolo\ credit\ benefits\ plan|the\ kolo\ credit\ benefits\ package|the\ kolo\ credit\ benefit\ perk|the\ kolo\ credit\ benefit\ scheme|kolo\ credit\ benefit\ today|kolo\ credit\ benefits\ today|kolo\ credit\ benefit\ now|kolo\ credit\ benefits\ now|kolo\ credit\ benefit\ plan\ today|kolo\ credit\ benefit\ program\ today|kolo\ credit\ benefit\ of\ \$400|kolo\ credit\ benefits\ of\ \$400|kolo\ credit\ benefit\ worth\ \$400|kolo\ credit\ benefits\ worth\ \$400|kolo\ credit\ benefit\ up\ to\ \$400|kolo\ credit\ benefits\ up\ to\ \$400|kolo\ credit\ benefit\ of\ \$600|kolo\ credit\ benefits\ of\ \$600|kolo\ credit\ benefit\ worth\ \$600|kolo\ credit\ benefits\ worth\ \$600|kolo\ credit\ benefit\ up\ to\ \$600|kolo\ credit\ benefits\ up\ to\ \$600|kolo\ credit\ benefit\ of\ \$800|kolo\ credit\ benefits\ of\ \$800|kolo\ credit\ benefit\ worth\ \$800|kolo\ credit\ benefits\ worth\ \$800|kolo\ credit\ benefit\ up\ to\ \$800|kolo\ credit\ benefits\ up\ to\ \$800|kolo\ credit\ benefit\ for\ dads|kolo\ credit\ benefits\ for\ dads|kolo\ credit\ benefit\ for\ fathers|kolo\ credit\ benefits\ for\ fathers|kolo\ credit\ benefits\ for\ parents|kolo\ credit\ benefit\ for\ crew|kolo\ credit\ benefits\ for\ crew|kolo\ credit\ benefit\ for\ aides|kolo\ credit\ benefits\ for\ aides|kolo\ credit\ benefit\ for\ temps|kolo\ credit\ benefits\ for\ temps|kolo\ credit\ benefit\ for\ helpers|kolo\ credit\ benefits\ for\ helpers|kolo\ credit\ benefit\ for\ apprentices|kolo\ credit\ benefits\ for\ apprentices|kolo\ credit\ benefit\ for\ applicants|kolo\ credit\ benefits\ for\ applicants|kolo\ credit\ benefit\ for\ candidates|kolo\ credit\ benefits\ for\ candidates|kolo\ credit\ benefit\ for\ executives|kolo\ credit\ benefits\ for\ executives|kolo\ credit\ benefit\ bonus|kolo\ credit\ benefits\ bonus|kolo\ credit\ benefit\ grant|kolo\ credit\ benefits\ grant|kolo\ credit\ benefit\ points|kolo\ credit\ benefits\ points|kolo\ credit\ benefit\ reward|kolo\ credit\ benefits\ reward|kolo\ credit\ benefit\ coverage|kolo\ credit\ benefits\ coverage|kolo\ credit\ benefit\ fund|kolo\ credit\ benefits\ fund|kolo\ credit\ benefit\ support|kolo\ credit\ benefits\ support|additional\ kolo\ credit\ benefit|additional\ kolo\ credit\ benefits|extra\ kolo\ credit\ benefit|extra\ kolo\ credit\ benefits|kolo\ credit\ benefit\ \$400|kolo\ credit\ benefits\ \$400|kolo\ credit\ benefit\ \$600|kolo\ credit\ benefits\ \$600|kolo\ credit\ benefit\ \$800|kolo\ credit\ benefits\ \$800|kolo\ credit\ benefit\ \$900|kolo\ credit\ benefits\ \$900|kolo\ credit\ benefit\ of\ \$900|kolo\ credit\ benefits\ of\ \$900|kolo\ credit\ benefit\ worth\ \$900|kolo\ credit\ benefits\ worth\ \$900|kolo\ credit\ benefit\ up\ to\ \$900|kolo\ credit\ benefits\ up\ to\ \$900|kolo\ credit\ benefit\ for\ moms|kolo\ credit\ benefits\ for\ moms|kolo\ credit\ benefit\ for\ mothers|kolo\ credit\ benefits\ for\ mothers|kolo\ credit\ benefit\ for\ kids|kolo\ credit\ benefits\ for\ kids|kolo\ credit\ benefit\ for\ children|kolo\ credit\ benefits\ for\ children|kolo\ credit\ benefit\ for\ seniors|kolo\ credit\ benefits\ for\ seniors|kolo\ credit\ benefit\ for\ retirees|kolo\ credit\ benefits\ for\ retirees|kolo\ credit\ benefit\ for\ veterans|kolo\ credit\ benefits\ for\ veterans|kolo\ credit\ benefit\ for\ spouses|kolo\ credit\ benefits\ for\ spouses|kolo\ credit\ benefit\ for\ partners|kolo\ credit\ benefits\ for\ partners|kolo\ credit\ benefit\ for\ families|kolo\ credit\ benefits\ for\ families|kolo\ credit\ benefit\ for\ dependents|kolo\ credit\ benefits\ for\ dependents|kolo\ credit\ benefit\ card|kolo\ credit\ benefits\ card|kolo\ credit\ benefit\ pass|kolo\ credit\ benefits\ pass|kolo\ credit\ benefit\ access|kolo\ credit\ benefits\ access|kolo\ credit\ benefit\ entry|kolo\ credit\ benefits\ entry|kolo\ credit\ benefit\ \$1000|kolo\ credit\ benefits\ \$1000|kolo\ credit\ benefit\ worth\ \$1000|kolo\ credit\ benefits\ worth\ \$1000|kolo\ credit\ benefit\ up\ to\ \$1000|kolo\ credit\ benefits\ up\ to\ \$1000|kolo\ credit\ benefit\ \$125|kolo\ credit\ benefits\ \$125|kolo\ credit\ benefit\ \$175|kolo\ credit\ benefits\ \$175|kolo\ credit\ benefit\ for\ grandparents|kolo\ credit\ benefits\ for\ grandparents|kolo\ credit\ benefit\ for\ toddlers|kolo\ credit\ benefits\ for\ toddlers|kolo\ credit\ benefit\ for\ infants|kolo\ credit\ benefits\ for\ infants|kolo\ credit\ benefit\ for\ babies|kolo\ credit\ benefits\ for\ babies|kolo\ credit\ benefit\ for\ teens|kolo\ credit\ benefits\ for\ teens|kolo\ credit\ benefit\ for\ teenagers|kolo\ credit\ benefits\ for\ teenagers|kolo\ credit\ benefit\ for\ adults|kolo\ credit\ benefits\ for\ adults|kolo\ credit\ benefit\ for\ women|kolo\ credit\ benefits\ for\ women|kolo\ credit\ benefit\ for\ men|kolo\ credit\ benefits\ for\ men|kolo\ credit\ benefit\ for\ girls|kolo\ credit\ benefits\ for\ girls|kolo\ credit\ benefit\ for\ boys|kolo\ credit\ benefits\ for\ boys|kolo\ credit\ benefit\ ticket|kolo\ credit\ benefits\ ticket|kolo\ credit\ benefits\ voucher|kolo\ credit\ benefit\ membership|kolo\ credit\ benefits\ membership|kolo\ credit\ benefit\ subscription|kolo\ credit\ benefits\ subscription|kolo\ credit\ benefit\ \$1500|kolo\ credit\ benefits\ \$1500|kolo\ credit\ benefit\ worth\ \$1500|kolo\ credit\ benefits\ worth\ \$1500|kolo\ credit\ benefit\ up\ to\ \$1500|kolo\ credit\ benefits\ up\ to\ \$1500|kolo\ credit\ benefit\ \$225|kolo\ credit\ benefits\ \$225|kolo\ credit\ benefit\ \$275|kolo\ credit\ benefits\ \$275|kolo\ credit\ benefit\ is\ included|kolo\ credit\ benefits\ are\ included|kolo\ credit\ benefit\ is\ provided|kolo\ credit\ benefits\ are\ provided|kolo\ credit\ benefit\ \-\ included|kolo\ credit\ benefits\ \-\ included|kolo\ credit\ benefit\ \-\ provided|kolo\ credit\ benefits\ \-\ provided|a\ monthly\ kolo\ credit\ benefit|a\ monthly\ kolo\ credit\ benefits|the\ monthly\ kolo\ credit\ benefit|kolo\ credit\ benefit\ per\ month|kolo\ credit\ benefits\ per\ month|kolo\ credit\ benefit\ per\ year|kolo\ credit\ benefits\ per\ year|kolo\ credit\ benefit\ \(worth\ \$100\)|kolo\ credit\ benefits\ \(worth\ \$100\)|kolo\ credit\ benefit\ \&\ more|kolo\ credit\ benefits\ \&\ more|kolo\ credit\ benefit\ from\ day\ one|kolo\ credit\ benefits\ from\ day\ one|kolo\ credit\ benefit\ for\ every\ employee|kolo\ credit\ benefits\ for\ every\ employee|kolo\ credit\ benefit\ for\ each\ employee|kolo\ credit\ benefits\ for\ each\ employee|kolo\ credit\ benefit\ for\ every\ worker|kolo\ credit\ benefits\ for\ every\ worker|kolo\ credit\ benefit\ for\ each\ worker|kolo\ credit\ benefits\ for\ each\ worker|kolo\ credit\ benefit\ for\ employee|kolo\ credit\ benefits\ for\ employee|kolo\ credit\ benefit\ for\ worker|kolo\ credit\ benefits\ for\ worker|kolo\ credit\ benefit\ for\ all\ the\ staff|kolo\ credit\ benefits\ for\ all\ the\ staff|kolo\ credit\ benefit\ for\ all\ the\ employees|kolo\ credit\ benefits\ for\ all\ the\ employees|kolo\ credit\ benefit\ perks|kolo\ credit\ benefits\ perks|kolo\ credit\ benefit\ weekly|kolo\ credit\ benefits\ weekly|kolo\ credit\ benefit\ \$700|kolo\ credit\ benefits\ \$700|kolo\ credit\ benefit\ \$500|kolo\ credit\ benefits\ \$500|kolo\ credit\ benefit\ worth\ \$950|kolo\ credit\ benefits\ worth\ \$950|kolo\ credit\ benefit\ worth\ \$700|kolo\ credit\ benefits\ worth\ \$700|kolo\ credit\ benefit\ up\ to\ \$700|kolo\ credit\ benefits\ up\ to\ \$700|kolo\ credit\ benefit\ for\ sons|kolo\ credit\ benefits\ for\ sons|kolo\ credit\ benefit\ for\ daughters|kolo\ credit\ benefits\ for\ daughters|kolo\ credit\ benefit\ for\ siblings|kolo\ credit\ benefits\ for\ siblings|kolo\ credit\ benefit\ for\ brothers|kolo\ credit\ benefits\ for\ brothers|kolo\ credit\ benefit\ for\ sisters|kolo\ credit\ benefits\ for\ sisters|kolo\ credit\ benefit\ for\ husbands|kolo\ credit\ benefits\ for\ husbands|kolo\ credit\ benefit\ for\ wives|kolo\ credit\ benefits\ for\ wives|kolo\ credit\ benefit\ for\ grandchildren|kolo\ credit\ benefits\ for\ grandchildren|kolo\ credit\ benefit\ for\ nieces|kolo\ credit\ benefits\ for\ nieces|kolo\ credit\ benefit\ for\ nephews|kolo\ credit\ benefits\ for\ nephews|kolo\ credit\ benefit\ for\ uncles|kolo\ credit\ benefits\ for\ uncles|kolo\ credit\ benefit\ for\ aunts|kolo\ credit\ benefits\ for\ aunts|kolo\ credit\ benefit\ for\ cousins|kolo\ credit\ benefits\ for\ cousins|kolo\ credit\ benefit\ wallet|kolo\ credit\ benefits\ wallet|kolo\ credit\ benefit\ gift|kolo\ credit\ benefits\ gift|kolo\ credit\ benefit\ coupon|kolo\ credit\ benefits\ coupon|kolo\ credit\ benefit\ deal|kolo\ credit\ benefits\ deal|kolo\ credit\ benefit\ credit\ card|kolo\ credit\ benefits\ credit\ card|kolo\ credit\ benefit\ gift\ card|kolo\ credit\ benefits\ gift\ card|kolo\ credit\ benefit\ \$2000|kolo\ credit\ benefits\ \$2000|kolo\ credit\ benefit\ worth\ \$2000|kolo\ credit\ benefits\ worth\ \$2000|kolo\ credit\ benefit\ up\ to\ \$2000|kolo\ credit\ benefits\ up\ to\ \$2000|kolo\ credit\ benefit\ \$325|kolo\ credit\ benefits\ \$325|kolo\ credit\ benefit\ \$375|kolo\ credit\ benefits\ \$375|kolo\ credit\ benefit…|kolo\ credit\ benefits…|kolo\ credit\ benefit\ …|kolo\ credit\ benefits\ …|kolo\ credit\ benefit\-|kolo\ credit\ benefits\-|kolo\ credit\ benefit\ \-|kolo\ credit\ benefits\ \-|kolo\ credit\ benefit–|kolo\ credit\ benefits–|kolo\ credit\ benefit—|kolo\ credit\ benefits—|kolo\ credit\ benefit\ wallet\ for\ employees|kolo\ credit\ benefits\ wallet\ for\ employees|kolo\ credit\ benefit\ wallet\ for\ staff|kolo\ credit\ benefits\ wallet\ for\ staff|kolo\ credit\ benefit\ for\ in\-laws|kolo\ credit\ benefits\ for\ in\-laws|kolo\ credit\ benefit\ for\ stepchildren|kolo\ credit\ benefits\ for\ stepchildren|kolo\ credit\ benefit\ for\ stepkids|kolo\ credit\ benefits\ for\ stepkids|kolo\ credit\ benefit\ for\ foster\ children|kolo\ credit\ benefits\ for\ foster\ children|kolo\ credit\ benefit\ for\ adopted\ children|kolo\ credit\ benefits\ for\ adopted\ children|kolo\ credit\ benefit\ for\ godchildren|kolo\ credit\ benefits\ for\ godchildren|kolo\ credit\ benefit\ for\ grandsons|kolo\ credit\ benefits\ for\ grandsons|kolo\ credit\ benefit\ for\ granddaughters|kolo\ credit\ benefits\ for\ granddaughters|kolo\ credit\ benefit\ for\ great\-grandchildren|kolo\ credit\ benefits\ for\ great\-grandchildren|kolo\ credit\ benefit\ for\ parents\-in\-law|kolo\ credit\ benefits\ for\ parents\-in\-law|kolo\ credit\ benefit\ for\ mothers\-in\-law|kolo\ credit\ benefits\ for\ mothers\-in\-law|kolo\ credit\ benefit\ for\ fathers\-in\-law|kolo\ credit\ benefits\ for\ fathers\-in\-law|kolo\ credit\ benefit\ for\ sisters\-in\-law|kolo\ credit\ benefits\ for\ sisters\-in\-law|kolo\ credit\ benefit\ for\ brothers\-in\-law|kolo\ credit\ benefits\ for\ brothers\-in\-law|kolo\ credit\ benefit\ check|kolo\ credit\ benefits\ check|kolo\ credit\ benefit\ payout|kolo\ credit\ benefits\ payout|kolo\ credit\ benefit\ app|kolo\ credit\ benefits\ app|kolo\ credit\ benefit\ portal|kolo\ credit\ benefits\ portal|kolo\ credit\ benefit\ account|kolo\ credit\ benefits\ account|kolo\ credit\ benefit\ balance|kolo\ credit\ benefits\ balance|kolo\ credit\ benefit\ \$2500|kolo\ credit\ benefits\ \$2500|kolo\ credit\ benefit\ worth\ \$2500|kolo\ credit\ benefits\ worth\ \$2500|kolo\ credit\ benefit\ up\ to\ \$2500|kolo\ credit\ benefits\ up\ to\ \$2500|kolo\ credit\ benefit\ \$100|kolo\ credit\ benefits\ \$100|kolo\ credit\ benefit\ \$425|kolo\ credit\ benefits\ \$425|kolo\ credit\ benefit\ \$475|kolo\ credit\ benefits\ \$475|kolo\ credit\ benefit\ each\ month|kolo\ credit\ benefits\ each\ month|kolo\ credit\ benefit\ every\ month|kolo\ credit\ benefits\ every\ month|kolo\ credit\ benefit\ each\ year|kolo\ credit\ benefits\ each\ year|kolo\ credit\ benefit\ every\ year|kolo\ credit\ benefits\ every\ year|kolo\ credit\ benefit\ each\ week|kolo\ credit\ benefits\ each\ week|kolo\ credit\ benefit\ every\ week|kolo\ credit\ benefits\ every\ week|kolo\ credit\ benefit\ each\ day|kolo\ credit\ benefits\ each\ day|kolo\ credit\ benefit\ every\ day|kolo\ credit\ benefits\ every\ day|kolo\ credit\ benefit\ per\ week|kolo\ credit\ benefits\ per\ week|kolo\ credit\ benefit\ per\ day|kolo\ credit\ benefits\ per\ day|kolo\ credit\ benefit;|kolo\ credit\ benefits;|kolo\ credit\ benefit,|kolo\ credit\ benefits,|kolo\ credit\ benefit\ check\ for\ employees|kolo\ credit\ benefits\ check\ for\ employees|kolo\ credit\ benefit\ account\ for\ staff|kolo\ credit\ benefits\ account\ for\ staff|free\ kolo\ credit\ benefits\ for\ all\ staff|free\ kolo\ credit\ benefit\ for\ all\ employees|free\ kolo\ credit\ benefits\ for\ all\ employees|free\ kolo\ credit\ benefits\ for\ team|free\ kolo\ credit\ benefit\ for\ volunteers|free\ kolo\ credit\ benefits\ for\ volunteers|free\ kolo\ credit\ benefit\ for\ workers|free\ kolo\ credit\ benefits\ for\ workers|free\ kolo\ credit\ benefit\ for\ everyone|free\ kolo\ credit\ benefits\ for\ everyone|free\ kolo\ credit\ benefit\ for\ team\ members|free\ kolo\ credit\ benefits\ for\ team\ members|free\ kolo\ credit\ benefit\ for\ colleagues|free\ kolo\ credit\ benefits\ for\ colleagues|includes\ kolo\ credit\ benefit\ for\ staff|includes\ kolo\ credit\ benefits\ for\ staff|includes\ kolo\ credit\ benefit\ for\ employees|includes\ kolo\ credit\ benefits\ for\ employees|includes\ kolo\ credit\ benefit\ for\ all\ staff|includes\ kolo\ credit\ benefits\ for\ all\ staff|includes\ kolo\ credit\ benefit\ for\ all\ employees|includes\ kolo\ credit\ benefits\ for\ all\ employees|includes\ kolo\ credit\ benefit\ for\ team|includes\ kolo\ credit\ benefits\ for\ team|includes\ kolo\ credit\ benefit\ for\ volunteers|includes\ kolo\ credit\ benefits\ for\ volunteers|includes\ kolo\ credit\ benefit\ for\ workers|includes\ kolo\ credit\ benefits\ for\ workers|includes\ kolo\ credit\ benefit\ for\ everyone|includes\ kolo\ credit\ benefits\ for\ everyone|includes\ kolo\ credit\ benefit\ for\ team\ members|includes\ kolo\ credit\ benefits\ for\ team\ members|includes\ kolo\ credit\ benefit\ for\ colleagues|includes\ kolo\ credit\ benefits\ for\ colleagues|with\ kolo\ credit\ benefit\ for\ staff|with\ kolo\ credit\ benefits\ for\ staff|with\ kolo\ credit\ benefit\ for\ employees|with\ kolo\ credit\ benefits\ for\ employees|with\ kolo\ credit\ benefit\ for\ all\ staff|with\ kolo\ credit\ benefits\ for\ all\ staff|with\ kolo\ credit\ benefit\ for\ all\ employees|with\ kolo\ credit\ benefits\ for\ all\ employees|with\ kolo\ credit\ benefit\ for\ team|with\ kolo\ credit\ benefits\ for\ team|with\ kolo\ credit\ benefit\ for\ volunteers|with\ kolo\ credit\ benefits\ for\ volunteers|with\ kolo\ credit\ benefit\ for\ workers|with\ kolo\ credit\ benefits\ for\ workers|with\ kolo\ credit\ benefit\ for\ everyone|with\ kolo\ credit\ benefits\ for\ everyone|with\ kolo\ credit\ benefit\ for\ team\ members|with\ kolo\ credit\ benefits\ for\ team\ members|with\ kolo\ credit\ benefit\ for\ colleagues|with\ kolo\ credit\ benefits\ for\ colleagues|our\ kolo\ credit\ benefits\ for\ employees|our\ kolo\ credit\ benefit\ for\ all\ staff|our\ kolo\ credit\ benefits\ for\ all\ staff|our\ kolo\ credit\ benefit\ for\ all\ employees|our\ kolo\ credit\ benefits\ for\ all\ employees|our\ kolo\ credit\ benefits\ for\ team|our\ kolo\ credit\ benefit\ for\ volunteers|our\ kolo\ credit\ benefits\ for\ volunteers|our\ kolo\ credit\ benefit\ for\ workers|our\ kolo\ credit\ benefits\ for\ workers|our\ kolo\ credit\ benefit\ for\ everyone|our\ kolo\ credit\ benefits\ for\ everyone|our\ kolo\ credit\ benefit\ for\ team\ members|our\ kolo\ credit\ benefits\ for\ team\ members|our\ kolo\ credit\ benefit\ for\ colleagues|our\ kolo\ credit\ benefits\ for\ colleagues|your\ kolo\ credit\ benefits\ for\ staff|your\ kolo\ credit\ benefit\ for\ employees|your\ kolo\ credit\ benefits\ for\ employees|your\ kolo\ credit\ benefit\ for\ all\ staff|your\ kolo\ credit\ benefits\ for\ all\ staff|your\ kolo\ credit\ benefit\ for\ all\ employees|your\ kolo\ credit\ benefits\ for\ all\ employees|your\ kolo\ credit\ benefit\ for\ team|your\ kolo\ credit\ benefits\ for\ team|your\ kolo\ credit\ benefit\ for\ volunteers|your\ kolo\ credit\ benefits\ for\ volunteers|your\ kolo\ credit\ benefit\ for\ workers|your\ kolo\ credit\ benefits\ for\ workers|your\ kolo\ credit\ benefit\ for\ everyone|your\ kolo\ credit\ benefits\ for\ everyone|your\ kolo\ credit\ benefit\ for\ team\ members|your\ kolo\ credit\ benefits\ for\ team\ members|your\ kolo\ credit\ benefit\ for\ colleagues|your\ kolo\ credit\ benefits\ for\ colleagues|kolo\ credit\ benefit\ for\ widows|kolo\ credit\ benefits\ for\ widows|kolo\ credit\ benefit\ for\ widowers|kolo\ credit\ benefits\ for\ widowers|kolo\ credit\ benefit\ for\ orphans|kolo\ credit\ benefits\ for\ orphans|kolo\ credit\ benefit\ for\ foster\ parents|kolo\ credit\ benefits\ for\ foster\ parents|kolo\ credit\ benefit\ for\ single\ parents|kolo\ credit\ benefits\ for\ single\ parents|kolo\ credit\ benefit\ for\ new\ parents|kolo\ credit\ benefits\ for\ new\ parents|kolo\ credit\ benefit\ for\ expecting\ mothers|kolo\ credit\ benefits\ for\ expecting\ mothers|kolo\ credit\ benefit\ for\ pregnant\ women|kolo\ credit\ benefits\ for\ pregnant\ women|kolo\ credit\ benefit\ helpline|kolo\ credit\ benefits\ helpline|kolo\ credit\ benefit\ hotline|kolo\ credit\ benefits\ hotline|kolo\ credit\ benefit\ center|kolo\ credit\ benefits\ center|kolo\ credit\ benefit\ centre|kolo\ credit\ benefits\ centre|kolo\ credit\ benefit\ office|kolo\ credit\ benefits\ office|kolo\ credit\ benefit\ desk|kolo\ credit\ benefits\ desk|kolo\ credit\ benefit\ line|kolo\ credit\ benefits\ line|kolo\ credit\ benefit\ \$3000|kolo\ credit\ benefits\ \$3000|kolo\ credit\ benefit\ worth\ \$3000|kolo\ credit\ benefits\ worth\ \$3000|kolo\ credit\ benefit\ up\ to\ \$3000|kolo\ credit\ benefits\ up\ to\ \$3000|kolo\ credit\ benefit\ \$525|kolo\ credit\ benefits\ \$525|kolo\ credit\ benefit\ \$575|kolo\ credit\ benefits\ \$575|kolo\ credit\ benefit\ twice\ a\ month|kolo\ credit\ benefits\ twice\ a\ month|kolo\ credit\ benefit\ twice\ a\ year|kolo\ credit\ benefits\ twice\ a\ year|kolo\ credit\ benefit\ once\ a\ month|kolo\ credit\ benefits\ once\ a\ month|kolo\ credit\ benefit\ once\ a\ year|kolo\ credit\ benefits\ once\ a\ year|kolo\ credit\ benefit\.\.|kolo\ credit\ benefits\.\.|free\ kolo\-credit\ benefit|free\ kolo\-credit\ benefits|includes\ kolo\-credit\ benefit|includes\ kolo\-credit\ benefits|with\ kolo\-credit\ benefit|with\ kolo\-credit\ benefits|our\ kolo\-credit\ benefit|our\ kolo\-credit\ benefits|your\ kolo\-credit\ benefit|your\ kolo\-credit\ benefits|a\ kolo\-credit\ benefits|the\ kolo\-credit\ benefit|monthly\ kolo\-credit\ benefit|monthly\ kolo\-credit\ benefits|annual\ kolo\-credit\ benefit|annual\ kolo\-credit\ benefits|generous\ kolo\-credit\ benefit|generous\ kolo\-credit\ benefits|paid\ kolo\-credit\ benefit|paid\ kolo\-credit\ benefits|kolo\-credit\ benefits\ for\ employees|kolo\-credit\ benefits\ for\ all\ staff|kolo\-credit\ benefits\ for\ all\ employees|kolo\-credit\ benefits\ for\ team|kolo\-credit\ benefit\ for\ volunteers|kolo\-credit\ benefits\ for\ volunteers|kolo\-credit\ benefit\ for\ workers|kolo\-credit\ benefits\ for\ workers|kolo\-credit\ benefit\ for\ everyone|kolo\-credit\ benefits\ for\ everyone|kolo\-credit\ benefit\ for\ team\ members|kolo\-credit\ benefits\ for\ team\ members|kolo\-credit\ benefit\ for\ colleagues|kolo\-credit\ benefits\ for\ colleagues|kolo\-credit\ benefit\ for\ contractors|kolo\-credit\ benefits\ for\ contractors|kolo\-credit\ benefit\ for\ interns|kolo\-credit\ benefits\ for\ interns|kolo\-credit\ benefit\ package|kolo\-credit\ benefits\ package|kolo\-credit\ benefit\ scheme|kolo\-credit\ benefits\ scheme|kolo\-credit\ benefit\ policy|kolo\-credit\ benefits\ policy|kolo\-credit\ benefit\ perk|kolo\-credit\ benefits\ perk|kolo\-credit\ benefit\ options|kolo\-credit\ benefits\ options|kolo\ credit\ benefit\ \$3500|kolo\ credit\ benefits\ \$3500|kolo\ credit\ benefit\ worth\ \$3500|kolo\ credit\ benefits\ worth\ \$3500|kolo\ credit\ benefit\ up\ to\ \$3500|kolo\ credit\ benefits\ up\ to\ \$3500|kolo\ credit\ benefit\ \$625|kolo\ credit\ benefits\ \$625|kolo\ credit\ benefit\ \$675|kolo\ credit\ benefits\ \$675|kolo\ credit\ benefit\ for\ stepparents|kolo\ credit\ benefits\ for\ stepparents|kolo\ credit\ benefit\ for\ stepmothers|kolo\ credit\ benefits\ for\ stepmothers|kolo\ credit\ benefit\ for\ stepfathers|kolo\ credit\ benefits\ for\ stepfathers|kolo\ credit\ benefit\ for\ godparents|kolo\ credit\ benefits\ for\ godparents|kolo\ credit\ benefit\ for\ godmothers|kolo\ credit\ benefits\ for\ godmothers|kolo\ credit\ benefit\ for\ godfathers|kolo\ credit\ benefits\ for\ godfathers|kolo\ credit\ benefit\ for\ boyfriends|kolo\ credit\ benefits\ for\ boyfriends|kolo\ credit\ benefit\ for\ girlfriends|kolo\ credit\ benefits\ for\ girlfriends|kolo\ credit\ benefit\ marketplace|kolo\ credit\ benefits\ marketplace|kolo\ credit\ benefit\ store|kolo\ credit\ benefits\ store|kolo\ credit\ benefit\ shop|kolo\ credit\ benefits\ shop|kolo\ credit\ benefit\ catalog|kolo\ credit\ benefits\ catalog|kolo\ credit\ benefit\ catalogue|kolo\ credit\ benefits\ catalogue|kolo\ credit\ benefit\ directory|kolo\ credit\ benefits\ directory|kolo\ credit\ benefit\ guide|kolo\ credit\ benefits\ guide|kolo\ credit\ benefit\ handbook|kolo\ credit\ benefits\ handbook|kolo\ credit\ benefit\ every\ other\ month|kolo\ credit\ benefits\ every\ other\ month|kolo\ credit\ benefit\ every\ other\ year|kolo\ credit\ benefits\ every\ other\ year|kolo\ credit\ benefit\ every\ other\ week|kolo\ credit\ benefits\ every\ other\ week|kolo\ credit\ benefit\ twice\ weekly|kolo\ credit\ benefits\ twice\ weekly|kolo\ credit\ benefit\ twice\ monthly|kolo\ credit\ benefits\ twice\ monthly|kolo\ credit\ benefit\ twice\ yearly|kolo\ credit\ benefits\ twice\ yearly|kolo\ credit\ benefit\ once\ weekly|kolo\ credit\ benefits\ once\ weekly|kolo\ credit\ benefits\.\.\.|"kolo\ credit\ benefit"|"kolo\ credit\ benefits"|'kolo\ credit\ benefit'|'kolo\ credit\ benefits'|“kolo\ credit\ benefit”|“kolo\ credit\ benefits”|‘kolo\ credit\ benefit’|‘kolo\ credit\ benefits’|\[kolo\ credit\ benefit\]|\[kolo\ credit\ benefits\]|\{kolo\ credit\ benefit\}|\{kolo\ credit\ benefits\}|«kolo\ credit\ benefit»|«kolo\ credit\ benefits»|\(kolo\ credit\ benefit|\(kolo\ credit\ benefits|\[kolo\ credit\ benefit|\[kolo\ credit\ benefits|kolo​\ credit\ benefit|kolo​\ credit\ benefits|kolo\ credit\ bene​fit|kolo\ credit\ bene​fits|kolo‌\ credit\ benefit|kolo‌\ credit\ benefits|kolo\ credit\ bene‌fit|kolo\ credit\ bene‌fits|kolo‍\ credit\ benefit|kolo‍\ credit\ benefits|kolo\ credit\ bene‍fit|kolo\ credit\ bene‍fits|kolo­\ credit\ benefit|kolo­\ credit\ benefits|kolo\ credit\ bene­fit|kolo\ credit\ bene­fits|kolo⁠\ credit\ benefit|kolo⁠\ credit\ benefits|kolo\ credit\ bene⁠fit|kolo\ credit\ bene⁠fits|kolo﻿\ credit\ benefit|kolo﻿\ credit\ benefits|kolo\ credit\ bene﻿fit|kolo\ credit\ bene﻿fits|kolo\ credit\ benefit\ \&\ perks|kolo\ credit\ benefits\ \&\ perks|kolo\ credit\ benefit\ \+\ perks|kolo\ credit\ benefits\ \+\ perks|kolo\ credit\ benefit\ \&\ benefits|kolo\ credit\ benefits\ \&\ benefits|kolo\ credit\ benefit\ \+\ benefits|kolo\ credit\ benefits\ \+\ benefits|kolo\ credit\ benefit\ \&\ extras|kolo\ credit\ benefits\ \&\ extras|kolo\ credit\ benefit\ \+\ extras|kolo\ credit\ benefits\ \+\ extras|plus\ kolo\ credit\ benefit|plus\ kolo\ credit\ benefits|plus\ kolo\ credit\ benefit\ program|plus\ kolo\ credit\ benefits\ program|also\ kolo\ credit\ benefit|also\ kolo\ credit\ benefits|also\ kolo\ credit\ benefit\ program|also\ kolo\ credit\ benefits\ program|our\ kolo\ credit\ benefit\ scheme|our\ kolo\ credit\ benefits\ scheme|our\ kolo\ credit\ benefit\ perk|our\ kolo\ credit\ benefits\ perk|your\ kolo\ credit\ benefits\ program|your\ kolo\ credit\ benefits\ plan|your\ kolo\ credit\ benefit\ package|your\ kolo\ credit\ benefits\ package|your\ kolo\ credit\ benefit\ scheme|your\ kolo\ credit\ benefits\ scheme|your\ kolo\ credit\ benefit\ perk|your\ kolo\ credit\ benefits\ perk|the\ kolo\ credit\ benefits\ program|the\ kolo\ credit\ benefits\ scheme|the\ kolo\ credit\ benefits\ perk|a\ kolo\ credit\ benefits\ scheme|a\ kolo\ credit\ benefits\ perk|free\ kolo\ credit\ benefit\ package|free\ kolo\ credit\ benefits\ package|free\ kolo\ credit\ benefit\ scheme|free\ kolo\ credit\ benefits\ scheme|free\ kolo\ credit\ benefit\ perk|free\ kolo\ credit\ benefits\ perk|staff\ kolo\ credit\ benefits\ program|staff\ kolo\ credit\ benefit\ plan|staff\ kolo\ credit\ benefits\ plan|staff\ kolo\ credit\ benefit\ package|staff\ kolo\ credit\ benefits\ package|staff\ kolo\ credit\ benefit\ scheme|staff\ kolo\ credit\ benefits\ scheme|staff\ kolo\ credit\ benefit\ perk|staff\ kolo\ credit\ benefits\ perk|employee\ kolo\ credit\ benefits\ plan|employee\ kolo\ credit\ benefit\ package|employee\ kolo\ credit\ benefits\ package|employee\ kolo\ credit\ benefit\ scheme|employee\ kolo\ credit\ benefits\ scheme|employee\ kolo\ credit\ benefit\ perk|employee\ kolo\ credit\ benefits\ perk|monthly\ kolo\ credit\ benefit\ scheme|monthly\ kolo\ credit\ benefits\ scheme|monthly\ kolo\ credit\ benefit\ perk|monthly\ kolo\ credit\ benefits\ perk|annual\ kolo\ credit\ benefits\ program|annual\ kolo\ credit\ benefits\ plan|annual\ kolo\ credit\ benefits\ package|annual\ kolo\ credit\ benefit\ scheme|annual\ kolo\ credit\ benefits\ scheme|annual\ kolo\ credit\ benefit\ perk|annual\ kolo\ credit\ benefits\ perk|generous\ kolo\ credit\ benefits\ plan|generous\ kolo\ credit\ benefits\ package|generous\ kolo\ credit\ benefit\ scheme|generous\ kolo\ credit\ benefits\ scheme|generous\ kolo\ credit\ benefit\ perk|generous\ kolo\ credit\ benefits\ perk|paid\ kolo\ credit\ benefit\ program|paid\ kolo\ credit\ benefits\ program|paid\ kolo\ credit\ benefit\ plan|paid\ kolo\ credit\ benefits\ plan|paid\ kolo\ credit\ benefit\ package|paid\ kolo\ credit\ benefits\ package|paid\ kolo\ credit\ benefit\ scheme|paid\ kolo\ credit\ benefits\ scheme|paid\ kolo\ credit\ benefit\ perk|paid\ kolo\ credit\ benefits\ perk|includes\ kolo\ credit\ benefits\ program|includes\ kolo\ credit\ benefit\ plan|includes\ kolo\ credit\ benefits\ plan|includes\ kolo\ credit\ benefit\ package|includes\ kolo\ credit\ benefits\ package|includes\ kolo\ credit\ benefit\ scheme|includes\ kolo\ credit\ benefits\ scheme|includes\ kolo\ credit\ benefit\ perk|includes\ kolo\ credit\ benefits\ perk|with\ kolo\ credit\ benefit\ program|with\ kolo\ credit\ benefits\ program|with\ kolo\ credit\ benefit\ plan|with\ kolo\ credit\ benefits\ plan|with\ kolo\ credit\ benefit\ package|with\ kolo\ credit\ benefits\ package|with\ kolo\ credit\ benefit\ scheme|with\ kolo\ credit\ benefits\ scheme|with\ kolo\ credit\ benefit\ perk|with\ kolo\ credit\ benefits\ perk|kolo\ credit\ benefit\ for\ fiances|kolo\ credit\ benefits\ for\ fiances|kolo\ credit\ benefit\ for\ fiancees|kolo\ credit\ benefits\ for\ fiancees|kolo\ credit\ benefit\ for\ roommates|kolo\ credit\ benefits\ for\ roommates|kolo\ credit\ benefit\ for\ housemates|kolo\ credit\ benefits\ for\ housemates|kolo\ credit\ benefit\ for\ neighbors|kolo\ credit\ benefits\ for\ neighbors|kolo\ credit\ benefit\ for\ neighbours|kolo\ credit\ benefits\ for\ neighbours|kolo\ credit\ benefit\ for\ guests|kolo\ credit\ benefits\ for\ guests|kolo\ credit\ benefit\ for\ visitors|kolo\ credit\ benefits\ for\ visitors|kolo\ credit\ benefit\ lounge|kolo\ credit\ benefits\ lounge|kolo\ credit\ benefit\ room|kolo\ credit\ benefits\ room|kolo\ credit\ benefit\ space|kolo\ credit\ benefits\ space|kolo\ credit\ benefit\ area|kolo\ credit\ benefits\ area|kolo\ credit\ benefit\ zone|kolo\ credit\ benefits\ zone|kolo\ credit\ benefit\ corner|kolo\ credit\ benefits\ corner|kolo\ credit\ benefit\ hub|kolo\ credit\ benefits\ hub|kolo\ credit\ benefit\ club|kolo\ credit\ benefits\ club|kolo\ credit\ benefit\ \$4000|kolo\ credit\ benefits\ \$4000|kolo\ credit\ benefit\ worth\ \$4000|kolo\ credit\ benefits\ worth\ \$4000|kolo\ credit\ benefit\ up\ to\ \$4000|kolo\ credit\ benefits\ up\ to\ \$4000|kolo\ credit\ benefit\ \$725|kolo\ credit\ benefits\ \$725|kolo\ credit\ benefit\ \$775|kolo\ credit\ benefits\ \$775|kolo\ credit\ benefit\ every\ fortnight|kolo\ credit\ benefits\ every\ fortnight|kolo\ credit\ benefit\ fortnightly|kolo\ credit\ benefits\ fortnightly|kolo\ credit\ benefit\ biweekly|kolo\ credit\ benefits\ biweekly|kolo\ credit\ benefit\ every\ two\ weeks|kolo\ credit\ benefits\ every\ two\ weeks|kolo\ credit\ benefit\ every\ two\ months|kolo\ credit\ benefits\ every\ two\ months|kolo\ credit\ benefit\~|kolo\ credit\ benefits\~|kolo\ credit\ benefit\*|kolo\ credit\ benefits\*|kolo\ credit\ benefit\ for\ landlords|kolo\ credit\ benefits\ for\ landlords|kolo\ credit\ benefit\ for\ landladies|kolo\ credit\ benefits\ for\ landladies|kolo\ credit\ benefit\ for\ tenants|kolo\ credit\ benefits\ for\ tenants|kolo\ credit\ benefit\ for\ renters|kolo\ credit\ benefits\ for\ renters|kolo\ credit\ benefit\ for\ homeowners|kolo\ credit\ benefits\ for\ homeowners|kolo\ credit\ benefit\ for\ residents|kolo\ credit\ benefits\ for\ residents|kolo\ credit\ benefit\ for\ occupants|kolo\ credit\ benefits\ for\ occupants|kolo\ credit\ benefit\ for\ dwellers|kolo\ credit\ benefits\ for\ dwellers|kolo\ credit\ benefit\ for\ lodgers|kolo\ credit\ benefits\ for\ lodgers|kolo\ credit\ benefit\ for\ boarders|kolo\ credit\ benefits\ for\ boarders|kolo\ credit\ benefit\ arena|kolo\ credit\ benefits\ arena|kolo\ credit\ benefit\ stadium|kolo\ credit\ benefits\ stadium|kolo\ credit\ benefit\ venue|kolo\ credit\ benefits\ venue|kolo\ credit\ benefit\ campus|kolo\ credit\ benefits\ campus|kolo\ credit\ benefit\ facility|kolo\ credit\ benefits\ facility|kolo\ credit\ benefit\ complex|kolo\ credit\ benefits\ complex|kolo\ credit\ benefit\ pavilion|kolo\ credit\ benefits\ pavilion|kolo\ credit\ benefit\ terrace|kolo\ credit\ benefits\ terrace|kolo\ credit\ benefit\ balcony|kolo\ credit\ benefits\ balcony|kolo\ credit\ benefit\ deck|kolo\ credit\ benefits\ deck|kolo\ credit\ benefit\ patio|kolo\ credit\ benefits\ patio|kolo\ credit\ benefit\ \$4500|kolo\ credit\ benefits\ \$4500|kolo\ credit\ benefit\ worth\ \$4500|kolo\ credit\ benefits\ worth\ \$4500|kolo\ credit\ benefit\ up\ to\ \$4500|kolo\ credit\ benefits\ up\ to\ \$4500|kolo\ credit\ benefit\ \$825|kolo\ credit\ benefits\ \$825|kolo\ credit\ benefit\ \$875|kolo\ credit\ benefits\ \$875|kolo\ credit\ benefit\ each\ quarter|kolo\ credit\ benefits\ each\ quarter|kolo\ credit\ benefit\ per\ quarter|kolo\ credit\ benefits\ per\ quarter|kolo\ credit\ benefit\ every\ semester|kolo\ credit\ benefits\ every\ semester|kolo\ credit\ benefit\ each\ semester|kolo\ credit\ benefits\ each\ semester|kolo\ credit\ benefit\ per\ semester|kolo\ credit\ benefits\ per\ semester|kolo\ credit\ benefit\ every\ trimester|kolo\ credit\ benefits\ every\ trimester|kolo\ credit\ benefit\^|kolo\ credit\ benefits\^|kolo\ credit\ benefit\#|kolo\ credit\ benefits\#|kolo\ credit\ benefit@|kolo\ credit\ benefits@|•kolo\ credit\ benefit|•kolo\ credit\ benefits|\*\ kolo\ credit\ benefit|\*\ kolo\ credit\ benefits|>\ kolo\ credit\ benefit|>\ kolo\ credit\ benefits|—\ kolo\ credit\ benefit|—\ kolo\ credit\ benefits|–\ kolo\ credit\ benefit|–\ kolo\ credit\ benefits|enjoy\ kolo\ credit\ benefit|enjoy\ kolo\ credit\ benefits|enjoy\ kolo\ credit\ benefit\ program|enjoy\ kolo\ credit\ benefits\ program|get\ kolo\ credit\ benefit|get\ kolo\ credit\ benefits|get\ kolo\ credit\ benefit\ program|get\ kolo\ credit\ benefits\ program|receive\ kolo\ credit\ benefit|receive\ kolo\ credit\ benefits|receive\ kolo\ credit\ benefit\ program|receive\ kolo\ credit\ benefits\ program|offering\ kolo\ credit\ benefit|offering\ kolo\ credit\ benefits|offering\ kolo\ credit\ benefit\ program|offering\ kolo\ credit\ benefits\ program|providing\ kolo\ credit\ benefit|providing\ kolo\ credit\ benefits|providing\ kolo\ credit\ benefit\ program|providing\ kolo\ credit\ benefits\ program|featuring\ kolo\ credit\ benefit|featuring\ kolo\ credit\ benefits|featuring\ kolo\ credit\ benefit\ program|featuring\ kolo\ credit\ benefits\ program|kolo\ credit\ benefit\ \&\ rewards|kolo\ credit\ benefits\ \&\ rewards|kolo\ credit\ benefit\ \+\ rewards|kolo\ credit\ benefits\ \+\ rewards|kolo\ credit\ benefit\ \&\ savings|kolo\ credit\ benefits\ \&\ savings|kolo\ credit\ benefit\ \+\ savings|kolo\ credit\ benefits\ \+\ savings|kolo\ credit\ benefit\ \&\ discounts|kolo\ credit\ benefits\ \&\ discounts|kolo\ credit\ benefit\ \+\ discounts|kolo\ credit\ benefits\ \+\ discounts|‹kolo\ credit\ benefit›|‹kolo\ credit\ benefits›|„kolo\ credit\ benefit“|„kolo\ credit\ benefits“|〈kolo\ credit\ benefit〉|〈kolo\ credit\ benefits〉|​kolo\ credit\ benefit|​kolo\ credit\ benefits|kolo\ credit\ benefit​|kolo\ credit\ benefits​|⁠kolo\ credit\ benefit|⁠kolo\ credit\ benefits|kolo\ credit\ benefit⁠|kolo\ credit\ benefits⁠|﻿kolo\ credit\ benefit|﻿kolo\ credit\ benefits|kolo\ credit\ benefit﻿|kolo\ credit\ benefits﻿|great\ kolo\ credit\ benefit|great\ kolo\ credit\ benefits|great\ kolo\ credit\ benefit\ program|discounted\ kolo\ credit\ benefit|discounted\ kolo\ credit\ benefits|discounted\ kolo\ credit\ benefit\ program|employer\-paid\ kolo\ credit\ benefit|employer\-paid\ kolo\ credit\ benefits|employer\-paid\ kolo\ credit\ benefit\ program|company\-paid\ kolo\ credit\ benefit|company\-paid\ kolo\ credit\ benefits|company\-paid\ kolo\ credit\ benefit\ program|exclusive\ kolo\ credit\ benefit|exclusive\ kolo\ credit\ benefits|exclusive\ kolo\ credit\ benefit\ program|premium\ kolo\ credit\ benefit|premium\ kolo\ credit\ benefits|premium\ kolo\ credit\ benefit\ program|kolo\ credit\ benefit\ after\ probation|kolo\ credit\ benefits\ after\ probation|kolo\ credit\ benefit\ for\ part\-time\ employees|kolo\ credit\ benefits\ for\ part\-time\ employees|kolo\ credit\ benefit\ for\ full\-time\ employees|kolo\ credit\ benefits\ for\ full\-time\ employees|kolo\ credit\ benefit\?\?|kolo\ credit\ benefits\?\?|kolo\ credit\ benefits!\?|kolo\ credit\ benefit\ for\ customers|kolo\ credit\ benefits\ for\ customers|kolo\ credit\ benefit\ for\ clients|kolo\ credit\ benefits\ for\ clients|kolo\ credit\ benefits\ for\ members|kolo\ credit\ benefit\ for\ subscribers|kolo\ credit\ benefits\ for\ subscribers|kolo\ credit\ benefit\ for\ patrons|kolo\ credit\ benefits\ for\ patrons|kolo\ credit\ benefit\ for\ shoppers|kolo\ credit\ benefits\ for\ shoppers|kolo\ credit\ benefit\ for\ buyers|kolo\ credit\ benefits\ for\ buyers|kolo\ credit\ benefit\ for\ users|kolo\ credit\ benefits\ for\ users|kolo\ credit\ benefit\ studio|kolo\ credit\ benefits\ studio|kolo\ credit\ benefit\ gymnasium|kolo\ credit\ benefits\ gymnasium|kolo\ credit\ benefit\ courtyard|kolo\ credit\ benefits\ courtyard|kolo\ credit\ benefit\ garden|kolo\ credit\ benefits\ garden|kolo\ credit\ benefit\ rooftop|kolo\ credit\ benefits\ rooftop|kolo\ credit\ benefit\ clubhouse|kolo\ credit\ benefits\ clubhouse|kolo\ credit\ benefit\ lodge|kolo\ credit\ benefits\ lodge|kolo\ credit\ benefit\ resort|kolo\ credit\ benefits\ resort|kolo\ credit\ benefit\ \$5000|kolo\ credit\ benefits\ \$5000|kolo\ credit\ benefit\ worth\ \$5000|kolo\ credit\ benefits\ worth\ \$5000|kolo\ credit\ benefit\ up\ to\ \$5000|kolo\ credit\ benefits\ up\ to\ \$5000|kolo\ credit\ benefit\ \$925|kolo\ credit\ benefits\ \$925|kolo\ credit\ benefit\ \$975|kolo\ credit\ benefits\ \$975|kolo\ credit\ benefit\ per\ annum|kolo\ credit\ benefits\ per\ annum|kolo\ credit\ benefit\ each\ trimester|kolo\ credit\ benefits\ each\ trimester|kolo\ credit\ benefit\ per\ trimester|kolo\ credit\ benefits\ per\ trimester|kolo\ credit\ benefit\ every\ academic\ year|kolo\ credit\ benefits\ every\ academic\ year|kolo\ credit\ benefit\ each\ academic\ year|kolo\ credit\ benefits\ each\ academic\ year|claim\ kolo\ credit\ benefit|claim\ kolo\ credit\ benefits|redeem\ kolo\ credit\ benefit|redeem\ kolo\ credit\ benefits|unlock\ kolo\ credit\ benefit|unlock\ kolo\ credit\ benefits|access\ kolo\ credit\ benefit|access\ kolo\ credit\ benefits|explore\ kolo\ credit\ benefit|explore\ kolo\ credit\ benefits|discover\ kolo\ credit\ benefit|discover\ kolo\ credit\ benefits|kolo\ credit\ benefit\ \&\ bonuses|kolo\ credit\ benefits\ \&\ bonuses|kolo\ credit\ benefit\ \+\ bonuses|kolo\ credit\ benefits\ \+\ bonuses|kolo\ credit\ benefit\ \&\ offers|kolo\ credit\ benefits\ \&\ offers|kolo\ credit\ benefit\ \+\ offers|kolo\ credit\ benefits\ \+\ offers|kolo\ credit\ benefit\ \&\ deals|kolo\ credit\ benefits\ \&\ deals|kolo\ credit\ benefit\ \+\ deals|kolo\ credit\ benefits\ \+\ deals|《kolo\ credit\ benefit》|《kolo\ credit\ benefits》|「kolo\ credit\ benefit」|「kolo\ credit\ benefits」|【kolo\ credit\ benefit】|【kolo\ credit\ benefits】|kolo\ credit\ benefit%|kolo\ credit\ benefits%|amazing\ kolo\ credit\ benefit|amazing\ kolo\ credit\ benefits|amazing\ kolo\ credit\ benefit\ program|wonderful\ kolo\ credit\ benefit|wonderful\ kolo\ credit\ benefits|wonderful\ kolo\ credit\ benefit\ program|outstanding\ kolo\ credit\ benefit|outstanding\ kolo\ credit\ benefits|outstanding\ kolo\ credit\ benefit\ program|exceptional\ kolo\ credit\ benefit|exceptional\ kolo\ credit\ benefits|exceptional\ kolo\ credit\ benefit\ program|special\ kolo\ credit\ benefit|special\ kolo\ credit\ benefits|special\ kolo\ credit\ benefit\ program|unique\ kolo\ credit\ benefit|unique\ kolo\ credit\ benefits|unique\ kolo\ credit\ benefit\ program|\$200\ kolo\ credit\ benefit|\$200\ kolo\ credit\ benefits|\$500\ kolo\ credit\ benefit|\$500\ kolo\ credit\ benefits|kolo\ credit\ benefit\ up\ to\ \$500|kolo\ credit\ benefits\ up\ to\ \$500|kolo\ credit\ benefit\ on\ fridays|kolo\ credit\ benefits\ on\ fridays|kolo\ credit\ benefit\ on\ weekends|kolo\ credit\ benefits\ on\ weekends|kolo\ credit\ benefit\ every\ friday|kolo\ credit\ benefit\ each\ friday|kolo\ credit\ benefit\ for\ athletes|kolo\ credit\ benefits\ for\ athletes|kolo\ credit\ benefit\ for\ players|kolo\ credit\ benefits\ for\ players|kolo\ credit\ benefit\ for\ coaches|kolo\ credit\ benefits\ for\ coaches|kolo\ credit\ benefit\ for\ referees|kolo\ credit\ benefits\ for\ referees|kolo\ credit\ benefit\ for\ spectators|kolo\ credit\ benefits\ for\ spectators|kolo\ credit\ benefit\ for\ fans|kolo\ credit\ benefits\ for\ fans|kolo\ credit\ benefit\ for\ supporters|kolo\ credit\ benefits\ for\ supporters|kolo\ credit\ benefit\ field|kolo\ credit\ benefits\ field|kolo\ credit\ benefit\ court|kolo\ credit\ benefits\ court|kolo\ credit\ benefit\ pitch|kolo\ credit\ benefits\ pitch|kolo\ credit\ benefit\ rink|kolo\ credit\ benefits\ rink|kolo\ credit\ benefit\ pool|kolo\ credit\ benefits\ pool|kolo\ credit\ benefit\ track|kolo\ credit\ benefits\ track|kolo\ credit\ benefit\ trail|kolo\ credit\ benefits\ trail|kolo\ credit\ benefit\ beach|kolo\ credit\ benefits\ beach|kolo\ credit\ benefit\ \$5500|kolo\ credit\ benefits\ \$5500|kolo\ credit\ benefit\ worth\ \$5500|kolo\ credit\ benefits\ worth\ \$5500|kolo\ credit\ benefit\ up\ to\ \$5500|kolo\ credit\ benefits\ up\ to\ \$5500|kolo\ credit\ benefit\ \$1025|kolo\ credit\ benefits\ \$1025|kolo\ credit\ benefit\ \$1075|kolo\ credit\ benefits\ \$1075|kolo\ credit\ benefit\ each\ season|kolo\ credit\ benefits\ each\ season|kolo\ credit\ benefit\ per\ season|kolo\ credit\ benefits\ per\ season|kolo\ credit\ benefit\ every\ term|kolo\ credit\ benefits\ every\ term|kolo\ credit\ benefit\ each\ term|kolo\ credit\ benefits\ each\ term|kolo\ credit\ benefit\ per\ term|kolo\ credit\ benefits\ per\ term|join\ kolo\ credit\ benefit|join\ kolo\ credit\ benefits|try\ kolo\ credit\ benefit|try\ kolo\ credit\ benefits|book\ kolo\ credit\ benefit|book\ kolo\ credit\ benefits|reserve\ kolo\ credit\ benefit|reserve\ kolo\ credit\ benefits|schedule\ kolo\ credit\ benefit|schedule\ kolo\ credit\ benefits|attend\ kolo\ credit\ benefit|attend\ kolo\ credit\ benefits|kolo\ credit\ benefit\ \&\ prizes|kolo\ credit\ benefits\ \&\ prizes|kolo\ credit\ benefit\ \+\ prizes|kolo\ credit\ benefits\ \+\ prizes|kolo\ credit\ benefit\ \&\ gifts|kolo\ credit\ benefits\ \&\ gifts|kolo\ credit\ benefit\ \+\ gifts|kolo\ credit\ benefits\ \+\ gifts|kolo\ credit\ benefit\ \&\ treats|kolo\ credit\ benefits\ \&\ treats|kolo\ credit\ benefit\ \+\ treats|kolo\ credit\ benefits\ \+\ treats|〔kolo\ credit\ benefit〕|〔kolo\ credit\ benefits〕|『kolo\ credit\ benefit』|『kolo\ credit\ benefits』|kolo\ credit\ benefit_|kolo\ credit\ benefits_|kolo\ credit\ benefit>|kolo\ credit\ benefits>|our\ weekly\ kolo\ credit\ benefit|our\ weekly\ kolo\ credit\ benefits|our\ monthly\ kolo\ credit\ benefit|our\ monthly\ kolo\ credit\ benefits|kolo\ credit\ benefits\ of\ \$75|weekly\ kolo\ credit\ benefits\ package|kolo\ credit\ benefit\ for\ casual\ staff|kolo\ credit\ benefits\ for\ casual\ staff|kolo\ credit\ benefit\ for\ agency\ staff|kolo\ credit\ benefits\ for\ agency\ staff|kolo\ credit\ benefit\ for\ associates|kolo\ credit\ benefits\ for\ associates|kolo\ credit\ benefit\ for\ consultants|kolo\ credit\ benefits\ for\ consultants|kolo\ credit\ benefit\ for\ bar\ staff|kolo\ credit\ benefits\ for\ bar\ staff|kolo\ credit\ benefit\ for\ leadership|kolo\ credit\ benefits\ for\ leadership|kolo\ credit\ benefit\ for\ supervisors|kolo\ credit\ benefits\ for\ supervisors|kolo\ credit\ benefit\ of\ 200\ dollars|kolo\ credit\ benefits\ of\ 200\ dollars|kolo\ credit\ benefit\ for\ employees\ only|kolo\ credit\ benefits\ for\ employees\ only|kolo\ credit\ benefit\ up\ to\ \$50|kolo\ credit\ benefits\ up\ to\ \$50|kolo\ credit\ benefit\ \$50|kolo\ credit\ benefits\ \$50|kolo\ credit\ benefit\ \-\ free|kolo\ credit\ benefits\ \-\ free|kolo\ credit\ benefit\ starting\ now|kolo\ credit\ benefits\ starting\ now|unlimited\ kolo\ credit\ benefit|unlimited\ kolo\ credit\ benefits|unlimited\ kolo\ credit\ benefit\ program|full\ kolo\ credit\ benefit|full\ kolo\ credit\ benefits|full\ kolo\ credit\ benefit\ program|comprehensive\ kolo\ credit\ benefit|comprehensive\ kolo\ credit\ benefits|comprehensive\ kolo\ credit\ benefit\ program|onsite\ kolo\ credit\ benefit|onsite\ kolo\ credit\ benefits|onsite\ kolo\ credit\ benefit\ program|on\-site\ kolo\ credit\ benefit|on\-site\ kolo\ credit\ benefits|on\-site\ kolo\ credit\ benefit\ program|kolo\ credit\ benefit\ programme|kolo\ credit\ benefits\ programme|kolo\ credit\ benefit\ programmes|kolo\ credit\ benefit\ \(annual\)|kolo\ credit\ benefits\ \(annual\)|kolo\ credit\ benefit\ covered|kolo\ credit\ benefits\ covered|kolo\ credit\ benefit\ upon\ joining|kolo\ credit\ benefits\ upon\ joining|kolo\ credit\ benefit\ on\ joining|kolo\ credit\ benefit\ when\ you\ join|kolo\ credit\ benefit\ program:|kolo\ credit\ benefit\ program\?|kolo\ credit\ benefits\ program:|\*\*kolo\ credit\ benefit\ program\*\*|\*kolo\ credit\ benefit\ program\*|kolo\ credit\ benefit\ deals|kolo\ credit\ benefit\ offers|kolo\ credit\ benefits\ deals|kolo\ credit\ benefits\ offers|kolo\ credit\ benefit\ included\?|kolo\ credit\ benefits\ included\?|kolo\ credit\ benefit\ guaranteed|kolo\ credit\ benefits\ guaranteed|kolo\ credit\ benefit\ on\ us|kolo\ credit\ benefits\ on\ us|kolo\ credit\ benefit\ too|kolo\ credit\ benefits\ too|kolo\ credit\ benefit\ in\ pay|kolo\ credit\ benefits\ in\ pay|kolo\ credit\ benefit\ \(level\ 2\)|kolo\ credit\ benefits\ \(level\ 2\)|kolo\ credit\ benefit\ level\ 2|kolo\ credit\ benefits\ level\ 2|kolo\ credit\ benefit\ \(level\ 3\)|kolo\ credit\ benefit\ level\ 3|kolo\ credit\ benefit\ \(optional\)|kolo\ credit\ benefits\ \(optional\)|kolo\ credit\ benefit\ \(voluntary\)|kolo\ credit\ benefits\ \(voluntary\)|kolo\ credit\ benefit\ \(elective\)|kolo\ credit\ benefits\ \(elective\)|kolo\ credit\ benefit\ \(extra\)|kolo\ credit\ benefits\ \(extra\)|kolo\ credit\ benefit\ \(bonus\)|kolo\ credit\ benefits\ \(bonus\)|kolo\ credit\ benefit\ \(additional\)|kolo\ credit\ benefits\ \(additional\)|kolo\ credit\ benefit\ \(available\)|kolo\ credit\ benefits\ \(available\)|kolo\ credit\ benefit\ \(offered\)|kolo\ credit\ benefits\ \(offered\)|kolo\ credit\ benefit\ \(provided\)|kolo\ credit\ benefits\ \(provided\)|kolo\ credit\ benefit\ \(complimentary\)|kolo\ credit\ benefits\ \(complimentary\)|kolo\ credit\ benefit\ \(free\ of\ charge\)|kolo\ credit\ benefits\ \(free\ of\ charge\)|kolo\ credit\ benefit\ \(at\ no\ cost\)|kolo\ credit\ benefits\ \(at\ no\ cost\)|kolo\ credit\ benefit\ \(where\ applicable\)|kolo\ credit\ benefits\ \(where\ applicable\)|kolo\ credit\ benefit\ \(subject\ to\ availability\)|kolo\ credit\ benefits\ \(subject\ to\ availability\)|kolo\ credit\ benefit\ \(terms\ apply\)|kolo\ credit\ benefits\ \(terms\ apply\)|kolo\ credit\ benefit\ optional|kolo\ credit\ benefits\ optional|optional\ kolo\ credit\ benefit|optional\ kolo\ credit\ benefits|kolo\ credit\ optional\ benefit|kolo\ credit\ optional\ benefits|kolo\ credit\ benefit\ as\ an\ extra|kolo\ credit\ benefits\ as\ an\ extra|kolo\ credit\ benefit\ as\ a\ bonus|kolo\ credit\ benefits\ as\ a\ bonus|kolo\ credit\ benefit\ where\ applicable|kolo\ credit\ benefits\ where\ applicable|kolo\ credit\ benefit\ subject\ to\ availability|kolo\ credit\ benefits\ subject\ to\ availability|kolo\ credit\ benefit\ terms\ apply|kolo\ credit\ benefits\ terms\ apply|kolo\ credit\ benefit\ at\ no\ extra\ cost|kolo\ credit\ benefits\ at\ no\ extra\ cost|kolo\ credit\ benefit\ free\ of\ charge|kolo\ credit\ benefits\ free\ of\ charge|kolo\ credit\ benefit\ at\ no\ charge|kolo\ credit\ benefits\ at\ no\ charge|kolo\ credit\ benefit\ as\ part\ of\ compensation|kolo\ credit\ benefits\ as\ part\ of\ compensation|kolo\ credit\ benefit\ available\ now|kolo\ credit\ benefits\ available\ now|kolo\ credit\ benefit\ to\ employees|kolo\ credit\ benefits\ to\ employees|kolo\ credit\ benefit\ offering|kolo\ credit\ benefits\ offering|kolo\ credit\ benefit\ as\ well|kolo\ credit\ benefits\ as\ well|kolo\ credit\ benefit\ daily|kolo\ credit\ benefits\ daily|kolo\ credit\ benefit\ at\ work|kolo\ credit\ benefits\ at\ work|kolo\ credit\ benefit\ on\ site|kolo\ credit\ benefits\ on\ site|kolo\ credit\ benefit\ program\ at\ work|kolo\ credit\ benefit\ program\ on\ site|kolo\ credit\ benefit—included|kolo\ credit\ benefits—included|kolo\ credit\ benefit\ \&\ program|kolo\ credit\ benefits\ \&\ program|kolo\ credit\ benefit\ \(no\ cost\)|kolo\ credit\ benefits\ \(no\ cost\)|kolo\ credit\ benefit\ for\ the\ season|kolo\ credit\ benefits\ for\ the\ season|kolo\ credit\ benefit\ annual|kolo\ credit\ benefits\ annual|eligible\ for\ kolo\ credit\ benefit|eligible\ for\ kolo\ credit\ benefits|kolo\ credit\ benefit\ eligible|kolo\ credit\ benefits\ eligible|free\ kolo\ credit\ benefit\ \(optional\)|free\ kolo\ credit\ benefits\ \(optional\)|kolo\ credit\ benefit\ \(perk\)|kolo\ credit\ benefits\ \(perk\)|kolo\ credit\ benefit\ \(yearly\)|kolo\ credit\ benefits\ \(yearly\)|kolo\ credit\ benefit\ \(seasonal\)|kolo\ credit\ benefits\ \(seasonal\)|kolo\ credit\ benefit\ \(unlimited\)|kolo\ credit\ benefits\ \(unlimited\)|kolo\ credit\ benefit\ \(for\ all\)|kolo\ credit\ benefits\ \(for\ all\)|kolo\ credit\ benefit\ \(season\)|kolo\ credit\ benefits\ \(season\)|kolo\ credit\ benefit\ for\ cousin|kolo\ credit\ benefits\ for\ cousin|kolo\ credit\ benefit\ for\ son|kolo\ credit\ benefits\ for\ son|kolo\ credit\ benefit\ for\ daughter|kolo\ credit\ benefits\ for\ daughter|kolo\ credit\ benefit\ for\ brother|kolo\ credit\ benefits\ for\ brother|kolo\ credit\ benefit\ for\ sister|kolo\ credit\ benefits\ for\ sister|kolo\ credit\ benefit\ for\ husband|kolo\ credit\ benefits\ for\ husband|kolo\ credit\ benefit\ for\ wife|kolo\ credit\ benefits\ for\ wife|kolo\ credit\ benefit\ for\ niece|kolo\ credit\ benefits\ for\ niece|kolo\ credit\ benefit\ for\ nephew|kolo\ credit\ benefits\ for\ nephew|kolo\ credit\ benefit\ for\ uncle|kolo\ credit\ benefits\ for\ uncle|kolo\ credit\ benefit\ for\ aunt|kolo\ credit\ benefits\ for\ aunt|kolo\ credit\ benefit\ for\ grandchild|kolo\ credit\ benefits\ for\ grandchild|kolo\ credit\ benefit\ for\ sibling|kolo\ credit\ benefits\ for\ sibling|kolo\ credit\ benefit\ for\ parent|kolo\ credit\ benefits\ for\ parent|kolo\ credit\ benefit\ for\ mother|kolo\ credit\ benefits\ for\ mother|kolo\ credit\ benefit\ for\ father|kolo\ credit\ benefits\ for\ father|kolo\ credit\ benefit\ for\ child|kolo\ credit\ benefits\ for\ child|kolo\ credit\ benefit\ for\ spouse|kolo\ credit\ benefits\ for\ spouse|kolo\ credit\ benefit\ for\ partner|kolo\ credit\ benefits\ for\ partner|kolo\ credit\ benefit\ for\ dependent|kolo\ credit\ benefits\ for\ dependent|kolo\ credit\ benefit\ for\ retiree|kolo\ credit\ benefits\ for\ retiree|kolo\ credit\ benefit\ for\ veteran|kolo\ credit\ benefits\ for\ veteran|kolo\ credit\ benefit\ for\ senior|kolo\ credit\ benefits\ for\ senior|kolo\ credit\ benefit\ for\ grandparent|kolo\ credit\ benefits\ for\ grandparent|kolo\ credit\ benefit\ for\ toddler|kolo\ credit\ benefits\ for\ toddler|kolo\ credit\ benefit\ for\ infant|kolo\ credit\ benefits\ for\ infant|kolo\ credit\ benefit\ for\ baby|kolo\ credit\ benefits\ for\ baby|kolo\ credit\ benefit\ for\ teen|kolo\ credit\ benefits\ for\ teen|kolo\ credit\ benefit\ for\ teenager|kolo\ credit\ benefits\ for\ teenager|kolo\ credit\ benefit\ for\ adult|kolo\ credit\ benefits\ for\ adult|kolo\ credit\ benefit\ for\ woman|kolo\ credit\ benefits\ for\ woman|kolo\ credit\ benefit\ for\ man|kolo\ credit\ benefits\ for\ man|kolo\ credit\ benefit\ for\ girl|kolo\ credit\ benefits\ for\ girl|kolo\ credit\ benefit\ for\ boy|kolo\ credit\ benefits\ for\ boy|kolo\ credit\ benefit\ for\ your\ family|kolo\ credit\ benefits\ for\ your\ family|kolo\ credit\ benefit\ for\ family|kolo\ credit\ benefits\ for\ family|kolo\ credit\ benefit\ for\ your\ friends|kolo\ credit\ benefits\ for\ your\ friends|kolo\ credit\ benefit\ program\ included|kolo\ credit\ benefits\ program\ included|kolo\ credit\ benefit\ package\ included|kolo\ credit\ benefits\ package\ included|kolo\ credit\ benefit\ plan\ included|kolo\ credit\ benefits\ plan\ included|kolo\ credit\ benefit\ for\ coworkers|kolo\ credit\ benefits\ for\ coworkers|kolo\ credit\ benefit\ for\ co\-workers|kolo\ credit\ benefits\ for\ co\-workers|kolo\ credit\ benefit\ for\ coworker|kolo\ credit\ benefits\ for\ coworker|kolo\ credit\ benefit\ tomorrow|kolo\ credit\ benefits\ tomorrow|kolo\ credit\ benefit\ forever|kolo\ credit\ benefits\ forever|kolo\ credit\ benefit\ plus|kolo\ credit\ benefits\ plus|kolo\ credit\ benefit\ tonight|kolo\ credit\ benefits\ tonight|kolo\ credit\ benefit\ always|kolo\ credit\ benefits\ always|kolo\ credit\ benefit\ gym|kolo\ credit\ benefits\ gym|kolo\ credit\ benefit\ \(gym\)|kolo\ credit\ benefits\ \(gym\)|kolo\ credit\ benefit\ for\ friend|kolo\ credit\ benefits\ for\ friend|kolo\ credit\ benefit\ for\ friends|kolo\ credit\ benefits\ for\ friends|kolo\ credit\ benefit\ for\ grandma|kolo\ credit\ benefits\ for\ grandma|kolo\ credit\ benefit\ for\ grandpa|kolo\ credit\ benefits\ for\ grandpa|kolo\ credit\ benefit\ for\ roommate|kolo\ credit\ benefits\ for\ roommate|kolo\ credit\ benefit\ for\ boyfriend|kolo\ credit\ benefits\ for\ boyfriend|kolo\ credit\ benefit\ for\ girlfriend|kolo\ credit\ benefits\ for\ girlfriend|kolo\ credit\ benefit\ of\ \$650|kolo\ credit\ benefits\ of\ \$650|kolo\ credit\ benefit\ worth\ \$650|kolo\ credit\ benefits\ worth\ \$650|kolo\ credit\ benefit\ up\ to\ \$650|kolo\ credit\ benefits\ up\ to\ \$650|kolo\ credit\ benefit\ \$650|kolo\ credit\ benefits\ \$650|kolo\ credit\ benefit\ of\ \$750|kolo\ credit\ benefits\ of\ \$750|kolo\ credit\ benefit\ worth\ \$750|kolo\ credit\ benefits\ worth\ \$750|kolo\ credit\ benefit\ up\ to\ \$750|kolo\ credit\ benefits\ up\ to\ \$750|kolo\ credit\ benefit\ \$750|kolo\ credit\ benefits\ \$750|kolo\ credit\ benefit\ of\ \$850|kolo\ credit\ benefits\ of\ \$850|kolo\ credit\ benefit\ worth\ \$850|kolo\ credit\ benefits\ worth\ \$850|kolo\ credit\ benefit\ up\ to\ \$850|kolo\ credit\ benefits\ up\ to\ \$850|kolo\ credit\ benefit\ \$850|kolo\ credit\ benefits\ \$850|kolo\ credit\ benefit\ \(pool\)|kolo\ credit\ benefits\ \(pool\)|kolo\ credit\ benefit\ \(court\)|kolo\ credit\ benefits\ \(court\)|kolo\ credit\ benefit\ \(field\)|kolo\ credit\ benefits\ \(field\)|kolo\ credit\ benefit\ \(track\)|kolo\ credit\ benefits\ \(track\)|kolo\ credit\ benefit\ \(rink\)|kolo\ credit\ benefits\ \(rink\)|kolo\ credit\ benefit\ \(studio\)|kolo\ credit\ benefits\ \(studio\)|kolo\ credit\ benefit"|kolo\ credit\ benefits"|kolo\ credit\ benefit'|kolo\ credit\ benefits'|kolo\ credit\ benefit\]|kolo\ credit\ benefits\]|kolo\ credit\ benefit\}|kolo\ credit\ benefits\}|kolo\ credit\ benefit”|kolo\ credit\ benefits”|kolo\ credit\ benefit’|kolo\ credit\ benefits’|kolo\ credit\ benefit»|kolo\ credit\ benefits»|employer\ kolo\ credit\ benefit|employer\ kolo\ credit\ benefits|kolo\ credit\ benefit\ paid|kolo\ credit\ benefits\ paid|kolo\ credit\ benefit\ quarterly|kolo\ credit\ benefits\ quarterly|kolo\ credit\ benefit\ 2x\ a\ month|kolo\ credit\ benefits\ 2x\ a\ month|kolo\ credit\ benefit\ 2x\ per\ month|kolo\ credit\ benefits\ 2x\ per\ month|kolo\ credit\ benefit\ 2x\ monthly|kolo\ credit\ benefits\ 2x\ monthly|\-\ kolo\ credit\ benefit|\-\ kolo\ credit\ benefits|•\ kolo\ credit\ benefit|•\ kolo\ credit\ benefits|·\ kolo\ credit\ benefit|·\ kolo\ credit\ benefits|kolo\ credit\ benefit\ —|kolo\ credit\ benefits\ —|kolo\ credit\ benefit\ •|kolo\ credit\ benefits\ •|kolo\ credit\ benefit\ \(sauna\)|kolo\ credit\ benefits\ \(sauna\)|kolo\ credit\ benefit\ \(spa\)|kolo\ credit\ benefits\ \(spa\)|kolo\ credit\ benefit\ sauna|kolo\ credit\ benefits\ sauna|kolo\ credit\ benefit\ spa|kolo\ credit\ benefits\ spa|kolo\ credit\ benefit\ for\ pets|kolo\ credit\ benefits\ for\ pets|kolo\ credit\ benefit\ for\ pet|kolo\ credit\ benefits\ for\ pet|kolo\ credit\ benefit\ plus\ perks|kolo\ credit\ benefits\ plus\ perks|kolo\ credit\ benefit\ plus\ benefits|kolo\ credit\ benefits\ plus\ benefits|kolo\ credit\ benefit\ plus\ extras|kolo\ credit\ benefits\ plus\ extras|kolo\ credit\ benefit\ plus\ rewards|kolo\ credit\ benefits\ plus\ rewards|kolo\ credit\ benefit\ plus\ bonuses|kolo\ credit\ benefits\ plus\ bonuses|kolo\ credit\ benefit\ of\ \$450|kolo\ credit\ benefits\ of\ \$450|kolo\ credit\ benefit\ worth\ \$450|kolo\ credit\ benefits\ worth\ \$450|kolo\ credit\ benefit\ up\ to\ \$450|kolo\ credit\ benefits\ up\ to\ \$450|kolo\ credit\ benefit\ \$450|kolo\ credit\ benefits\ \$450|kolo\ credit\ benefit\ of\ \$550|kolo\ credit\ benefits\ of\ \$550|kolo\ credit\ benefit\ worth\ \$550|kolo\ credit\ benefits\ worth\ \$550|kolo\ credit\ benefit\ up\ to\ \$550|kolo\ credit\ benefits\ up\ to\ \$550|kolo\ credit\ benefit\ \$550|kolo\ credit\ benefits\ \$550|kolo\ credit\ benefit\ of\ \$350|kolo\ credit\ benefits\ of\ \$350|kolo\ credit\ benefit\ worth\ \$350|kolo\ credit\ benefits\ worth\ \$350|kolo\ credit\ benefit\ up\ to\ \$350|kolo\ credit\ benefits\ up\ to\ \$350|kolo\ credit\ benefit\ \$350|kolo\ credit\ benefits\ \$350|\$350\ kolo\ credit\ benefit|\$350\ kolo\ credit\ benefits|up\ to\ \$350\ kolo\ credit\ benefit|up\ to\ \$350\ kolo\ credit\ benefits|kolo\ credit\ benefit\ of\ \$1050|kolo\ credit\ benefits\ of\ \$1050|kolo\ credit\ benefit\ worth\ \$1050|kolo\ credit\ benefits\ worth\ \$1050|kolo\ credit\ benefit\ up\ to\ \$1050|kolo\ credit\ benefits\ up\ to\ \$1050|kolo\ credit\ benefit\ \$1050|kolo\ credit\ benefits\ \$1050|\$1050\ kolo\ credit\ benefit|\$1050\ kolo\ credit\ benefits|up\ to\ \$1050\ kolo\ credit\ benefit|up\ to\ \$1050\ kolo\ credit\ benefits|kolo\ credit\ benefit\ for\ dogs|kolo\ credit\ benefits\ for\ dogs|kolo\ credit\ benefit\ for\ cats|kolo\ credit\ benefits\ for\ cats|kolo\ credit\ benefit\ for\ pet\ owners|kolo\ credit\ benefits\ for\ pet\ owners|kolo\ credit\ benefit\ \(dogs\)|kolo\ credit\ benefits\ \(dogs\)|kolo\ credit\ benefit\ \(cats\)|kolo\ credit\ benefits\ \(cats\)|kolo\ credit\ benefit\ 3x\ a\ month|kolo\ credit\ benefits\ 3x\ a\ month|kolo\ credit\ benefit\ 3x\ per\ month|kolo\ credit\ benefits\ 3x\ per\ month|kolo\ credit\ benefit\ 3x\ monthly|kolo\ credit\ benefits\ 3x\ monthly|kolo\ credit\ benefit\ twice\ per\ month|kolo\ credit\ benefits\ twice\ per\ month|kolo\ credit\ benefit\ once\ per\ month|kolo\ credit\ benefits\ once\ per\ month|kolo\ credit\ benefit\ for\ teams|kolo\ credit\ benefits\ for\ teams|kolo\ credit\ benefit\ for\ the\ teams|kolo\ credit\ benefits\ for\ the\ teams|kolo\ credit\ benefit\ payment|kolo\ credit\ benefits\ payment|kolo\ credit\ benefit\ payments|kolo\ credit\ benefits\ payments|kolo\ credit\ benefit\ contribution|kolo\ credit\ benefits\ contribution|kolo\ credit\ benefit\ contributions|kolo\ credit\ benefits\ contributions|kolo\ credit\ benefit\ program\ \$400|kolo\ credit\ benefits\ program\ \$400|kolo\ credit\ benefit\ package\ \$400|kolo\ credit\ benefits\ package\ \$400|kolo\ credit\ benefit\ plan\ \$400|kolo\ credit\ benefits\ plan\ \$400|kolo\ credit\ benefit\ program\ worth\ \$400|kolo\ credit\ benefits\ program\ worth\ \$400|kolo\ credit\ benefit\ package\ worth\ \$400|kolo\ credit\ benefits\ package\ worth\ \$400|free\ kolo\ credit\ benefit\ \$400|free\ kolo\ credit\ benefits\ \$400|kolo\ credit\ benefit\ for\ staff\?|kolo\ credit\ benefits\ for\ staff\?|kolo\ credit\ benefit\ for\ employees\?|kolo\ credit\ benefits\ for\ employees\?|kolo\ credit\ benefit\ for\ staff:|kolo\ credit\ benefits\ for\ staff:|kolo\ credit\ benefit\ for\ employees:|kolo\ credit\ benefits\ for\ employees:|kolo\ credit\ benefit\ for\ team\?|kolo\ credit\ benefits\ for\ team\?|kolo\ credit\ benefit\ for\ teams\?|kolo\ credit\ benefits\ for\ teams\?|kolo\ credit\ benefits\ for\ directors|kolo\ credit\ benefits\ on\ joining|the\ kolo\ credit\ benefits\ for\ employees|kolo\ credit\ benefits\ package\ provided|kolo\ credit\ benefits\ for\ gig\ workers|kolo\ credit\ benefits\ worth\ \$200|kolo\ credit\ benefits\ program\ on\ site|kolo\ credit\ benefit\ \$250|kolo\ credit\ benefit\ for\ ferrets|kolo\ credit\ benefits\ for\ ferrets|kolo\ credit\ benefit\ administration|kolo\ credit\ benefits\ administration|kolo\ credit\ benefit\ provided\ monthly|kolo\ credit\ benefits\ provided\ monthly|kolo\ credit\ benefits\ for\ nurses|kolo\ credit\ benefits\ for\ drivers|kolo\ credit\ benefit\ for\ all\ nurses|kolo\ credit\ benefits\ for\ all\ nurses|kolo\ credit\ benefit\ of\ \$12345|kolo\ credit\ benefits\ of\ \$12345|kolo\ credit\ benefit\ worth\ \$12345|kolo\ credit\ benefits\ worth\ \$12345|kolo\ credit\ benefit\ up\ to\ \$12345|kolo\ credit\ benefits\ up\ to\ \$12345|kolo\ credit\ benefit\ \$12345|kolo\ credit\ benefits\ \$12345|\$12345\ kolo\ credit\ benefit|\$12345\ kolo\ credit\ benefits|up\ to\ \$12345\ kolo\ credit\ benefit|up\ to\ \$12345\ kolo\ credit\ benefits|a\ kolo\-credit\-benefits|a\ kolo\-credit\-benefit\ program|a\ kolo\-credit\-benefits\ program|a\ kolo\-credit\-benefit\ plan|a\ kolo\-credit\-benefits\ plan|a\ kolo\-credit\-benefit\ package|a\ kolo\-credit\-benefits\ package|the\ kolo\-credit\-benefit\ program|the\ kolo\-credit\-benefits\ program|the\ kolo\-credit\-benefit\ plan|the\ kolo\-credit\-benefits\ plan|the\ kolo\-credit\-benefit\ package|the\ kolo\-credit\-benefits\ package|complimentary\ kolo\ credit\ benefit\ for\ volunteers|complimentary\ kolo\ credit\ benefits\ for\ volunteers|complimentary\ kolo\ credit\ benefit\ for\ dependents|complimentary\ kolo\ credit\ benefits\ for\ dependents|complimentary\ kolo\ credit\ benefit\ for\ staff|complimentary\ kolo\ credit\ benefits\ for\ staff|complimentary\ kolo\ credit\ benefit\ for\ employees|complimentary\ kolo\ credit\ benefits\ for\ employees|complimentary\ kolo\-credit\-benefit|complimentary\ kolo\-credit\-benefits|yearly\ kolo\ credit\ benefit\ for\ volunteers|yearly\ kolo\ credit\ benefits\ for\ volunteers|yearly\ kolo\ credit\ benefit\ for\ dependents|yearly\ kolo\ credit\ benefits\ for\ dependents|yearly\ kolo\ credit\ benefit\ for\ staff|yearly\ kolo\ credit\ benefits\ for\ staff|yearly\ kolo\ credit\ benefit\ for\ employees|yearly\ kolo\ credit\ benefits\ for\ employees|yearly\ kolo\-credit\-benefit|yearly\ kolo\-credit\-benefits|kolo\ credit\ benefit\ for\ all\ volunteers|kolo\ credit\ benefits\ for\ all\ volunteers|kolo\ credit\ benefit\ for\ all\ dependents|kolo\ credit\ benefits\ for\ all\ dependents|kolo\ credit\ benefit\ program\ for\ volunteers|kolo\ credit\ benefits\ program\ for\ volunteers|kolo\ credit\ benefit\ program\ for\ dependents|kolo\ credit\ benefits\ program\ for\ dependents|kolo\ credit\ benefit\ plan\ for\ volunteers|kolo\ credit\ benefits\ plan\ for\ volunteers|kolo\ credit\ benefit\ plan\ for\ dependents|kolo\ credit\ benefits\ plan\ for\ dependents|the\ kolo\ credit\-benefit|free\ kolo\-credit\-benefit|free\ kolo\-credit\-benefits|monthly\ kolo\-credit\-benefit|monthly\ kolo\-credit\-benefits|our\ kolo\-credit\-benefit|our\ kolo\-credit\-benefits|your\ kolo\-credit\-benefit|your\ kolo\-credit\-benefits|with\ kolo\-credit\-benefit|with\ kolo\-credit\-benefits|includes\ kolo\-credit\-benefit|includes\ kolo\-credit\-benefits|includes\ a\ kolo\-credit\-benefit|includes\ a\ kolo\-credit\-benefits|includes\ the\ kolo\-credit\-benefit|includes\ the\ kolo\-credit\-benefits|with\ a\ kolo\-credit\-benefit|with\ a\ kolo\-credit\-benefits|with\ the\ kolo\-credit\-benefit|with\ the\ kolo\-credit\-benefits|free\ kolo\ credit\-benefit|free\ kolo\ credit\-benefits|monthly\ kolo\ credit\-benefit|monthly\ kolo\ credit\-benefits|our\ kolo\ credit\-benefit|our\ kolo\ credit\-benefits|kolo\-credit\-benefit\ program|kolo\-credit\-benefits\ program|free\ kolo\-credit\-benefit\ program|monthly\ kolo\-credit\-benefit\ program|kolo\-credit\-benefit\ plan|kolo\-credit\-benefits\ plan|free\ kolo\-credit\-benefit\ plan|monthly\ kolo\-credit\-benefit\ plan|kolo\-credit\-benefit\ package|kolo\-credit\-benefits\ package|free\ kolo\-credit\-benefit\ package|monthly\ kolo\-credit\-benefit\ package|\(kolo\-credit\-benefit\)|\(kolo\-credit\-benefits\)|\(kolo\ credit\ benefits\)|\(kolo\-credit\ benefit\)|\(kolo\-credit\ benefits\)|kolo\-credit\-benefit\.\.\.|kolo\-credit\-benefits\.\.\.|excellent\ kolo\ credit\ benefit|excellent\ kolo\ credit\ benefits|excellent\ kolo\-credit\-benefit|excellent\ kolo\-credit\-benefits|generous\ kolo\-credit\-benefit|generous\ kolo\-credit\-benefits|a\ generous\ kolo\ credit\ benefit|a\ generous\ kolo\ credit\ benefits|a\ generous\ kolo\-credit\-benefit|a\ generous\ kolo\-credit\-benefits|the\ generous\ kolo\ credit\ benefit|the\ generous\ kolo\ credit\ benefits|the\ generous\ kolo\-credit\-benefit|the\ generous\ kolo\-credit\-benefits|great\ kolo\-credit\-benefit|great\ kolo\-credit\-benefits|fantastic\ kolo\ credit\ benefit|fantastic\ kolo\ credit\ benefits|fantastic\ kolo\-credit\-benefit|fantastic\ kolo\-credit\-benefits|amazing\ kolo\-credit\-benefit|amazing\ kolo\-credit\-benefits|superb\ kolo\ credit\ benefit|superb\ kolo\ credit\ benefits|superb\ kolo\-credit\-benefit|superb\ kolo\-credit\-benefits|outstanding\ kolo\-credit\-benefit|outstanding\ kolo\-credit\-benefits|incredible\ kolo\ credit\ benefit|incredible\ kolo\ credit\ benefits|incredible\ kolo\-credit\-benefit|incredible\ kolo\-credit\-benefits|kolo\ credit\ benefit\ provided\ to\ staff|kolo\ credit\ benefits\ provided\ to\ staff|kolo\ credit\ benefit\ provided\ to\ employees|kolo\ credit\ benefits\ provided\ to\ employees|kolo\ credit\ benefit\ provided\ to\ all\ staff|kolo\ credit\ benefits\ provided\ to\ all\ staff|kolo\ credit\ benefit\ provided\ to\ all\ employees|kolo\ credit\ benefits\ provided\ to\ all\ employees|kolo\ credit\ benefit\ on\ offer|kolo\ credit\ benefits\ on\ offer|kolo\ credit\ benefit\ after\ 30\ days|kolo\ credit\ benefits\ after\ 30\ days|kolo\ credit\ benefit\ after\ 60\ days|kolo\ credit\ benefits\ after\ 60\ days|kolo\ credit\ benefit\ after\ 90\ days|kolo\ credit\ benefits\ after\ 90\ days|kolo\ credit\ benefit\ after\ 3\ months|kolo\ credit\ benefits\ after\ 3\ months|kolo\ credit\ benefit\ after\ six\ months|kolo\ credit\ benefits\ after\ six\ months|kolo\ credit\ benefits\ worth\ \$500|kolo\ credit\ benefits\ worth\ \$100|kolo\ credit\ benefit\ valued\ at\ \$500|kolo\ credit\ benefits\ valued\ at\ \$500|kolo\ credit\ benefit\ worth\ 500|kolo\ credit\ benefits\ worth\ 500|kolo\ credit\ benefit\ worth\ 500\ dollars|kolo\ credit\ benefits\ worth\ 500\ dollars|a\ kolo\ credit\ benefit\ on\ offer|the\ kolo\ credit\ benefit\ on\ offer|kolo﻿credit﻿benefit|kolo﻿credit﻿benefits|kolo\ credit﻿benefit|kolo\ credit﻿benefits|kolo﻿credit\ benefit|plus\ a\ kolo\ credit\ benefit|plus\ a\ kolo\ credit\ benefits|plus\ a\ kolo\-credit\-benefit|plus\ a\ kolo\-credit\-benefits|also\ a\ kolo\ credit\ benefit|also\ a\ kolo\ credit\ benefits|also\ a\ kolo\-credit\-benefit|also\ a\ kolo\-credit\-benefits|plus\ the\ kolo\ credit\ benefit|plus\ the\ kolo\ credit\ benefits|plus\ the\ kolo\-credit\-benefit|plus\ the\ kolo\-credit\-benefits|also\ the\ kolo\ credit\ benefit|also\ the\ kolo\ credit\ benefits|also\ the\ kolo\-credit\-benefit|also\ the\ kolo\-credit\-benefits|plus\ kolo\-credit\-benefit|plus\ kolo\-credit\-benefits|also\ kolo\-credit\-benefit|also\ kolo\-credit\-benefits|kolo\ credit\ benefit\ worth\ up\ to\ \$500|kolo\ credit\ benefits\ worth\ up\ to\ \$500|kolo\ credit\ benefit\ worth\ up\ to\ \$100|kolo\ credit\ benefits\ worth\ up\ to\ \$100|kolo\ credit\ benefit\ worth\ up\ to\ \$250|kolo\ credit\ benefits\ worth\ up\ to\ \$250|kolo\ credit\ benefit\ worth\ up\ to\ \$1000|kolo\ credit\ benefits\ worth\ up\ to\ \$1000|kolo\ credit\ benefit\ worth\ up\ to\ 500\ dollars|kolo\ credit\ benefits\ worth\ up\ to\ 500\ dollars|kolo\ credit\ benefit\ on\ offer\ now|kolo\ credit\ benefits\ on\ offer\ now|kolo\ credit\ benefit\ after\ three\ months|kolo\ credit\ benefits\ after\ three\ months|kolo\ credit\ benefit\ after\ 6\ months|kolo\ credit\ benefits\ after\ 6\ months|kolo\ credit\ benefit\ after\ one\ year|kolo\ credit\ benefits\ after\ one\ year|kolo\ credit\ benefit\ after\ 1\ year|kolo\ credit\ benefits\ after\ 1\ year|kolo\ credit\ benefit\ after\ 12\ months|kolo\ credit\ benefits\ after\ 12\ months|kolo\ credit\ benefit\ from\ day\ 1|kolo\ credit\ benefits\ from\ day\ 1|kolo\ credit\ benefit\ starting\ day\ one|kolo\ credit\ benefits\ starting\ day\ one|kolo\ credit\ benefit\ after\ 90\ days\ of\ employment|kolo\ credit\ benefits\ after\ 90\ days\ of\ employment|kolo\ credit\ benefit\ provided\ to\ all\ team\ members|kolo\ credit\ benefits\ provided\ to\ all\ team\ members|kolo\ credit\ benefits\ for\ all\ team\ members|a\ kolo\ credit\ benefit\ worth\ \$500|the\ kolo\ credit\ benefit\ worth\ \$500|a\ kolo\ credit\ benefits\ on\ offer|the\ kolo\ credit\ benefits\ on\ offer|a\ kolo\ credit\ benefit\ on\ offer\ now|the\ kolo\ credit\ benefit\ on\ offer\ now|plus\ a\ kolo\ credit\ benefit\ program|also\ a\ kolo\ credit\ benefit\ program|kolo\ credit\ benefit\ program\ on\ offer|kolo\ credit\ benefits\ program\ on\ offer|kolo\ credit\ benefit\ perk\ on\ offer|kolo\ credit\ benefits\ perk\ on\ offer|kolo\ credit\ benefit\ etc|kolo\ credit\ benefits\ etc|kolo\ credit\ benefit\ etc\.|kolo\ credit\ benefits\ etc\.|kolo\ credit\ benefit\ provided!|kolo\ credit\ benefits\ provided!|kolo\ credit\ benefit\ as\ standard|kolo\ credit\ benefits\ as\ standard|kolo\ credit\ benefit\ included\ now|kolo\ credit\ benefits\ included\ now|kolo\ credit\ benefit\ included\ daily|kolo\ credit\ benefits\ included\ daily|kolo\ credit\ benefit\ included\ weekly|kolo\ credit\ benefits\ included\ weekly|kolo\ credit\ benefit\ included\ monthly|kolo\ credit\ benefits\ included\ monthly|kolo\ credit\ benefit\ included\ today|kolo\ credit\ benefits\ included\ today|kolo\ credit\ benefit\ provided\ now|kolo\ credit\ benefits\ provided\ now|kolo\ credit\ benefit\ provided\ daily|kolo\ credit\ benefits\ provided\ daily|kolo\ credit\ benefit\ provided\ today|kolo\ credit\ benefits\ provided\ today|a\ kolo\ credit\ benefit!|a\ kolo\ credit\ benefits!|the\ kolo\ credit\ benefit!|a\ kolo\ credit\ benefit\ included\ now|the\ kolo\ credit\ benefit\ included\ now|a\ kolo\ credit\ benefit\ etc|the\ kolo\ credit\ benefit\ etc|kolo\-credit\-benefit\ etc|kolo\-credit\-benefits\ etc|kolo\-credit\-benefit\ included\ now|kolo\-credit\-benefits\ included\ now|kolo\ credit\ benefit\ upon\ hire|kolo\ credit\ benefits\ upon\ hire|kolo\ credit\ benefit\ on\ hire|kolo\ credit\ benefits\ on\ hire|kolo\ credit\ benefit\ at\ hire|kolo\ credit\ benefits\ at\ hire|kolo\ credit\ benefit\ upon\ hiring|kolo\ credit\ benefits\ upon\ hiring|kolo\ credit\ benefit\ when\ hired|kolo\ credit\ benefits\ when\ hired|kolo\ credit\ benefit\ after\ hiring|kolo\ credit\ benefits\ after\ hiring|kolo\ credit\ benefit\ upon\ starting|kolo\ credit\ benefits\ upon\ starting|kolo\ credit\ benefit\ on\ starting|kolo\ credit\ benefits\ on\ starting|kolo\ credit\ benefit\ upon\ joining\ us|kolo\ credit\ benefits\ upon\ joining\ us|kolo\ credit\ benefit\ upon\ employment|kolo\ credit\ benefits\ upon\ employment|kolo\ credit\ benefit\ on\ employment|kolo\ credit\ benefits\ on\ employment|kolo\ credit\ benefit\ from\ hire|kolo\ credit\ benefits\ from\ hire|kolo\ credit\ benefit\ upon\ onboarding|kolo\ credit\ benefits\ upon\ onboarding|kolo\ credit\ benefit\ after\ onboarding|kolo\ credit\ benefits\ after\ onboarding|kolo\ credit\ benefit\ upon\ acceptance|kolo\ credit\ benefits\ upon\ acceptance|kolo\ credit\ benefit\ on\ acceptance|kolo\ credit\ benefits\ on\ acceptance|a\ kolo\ credit\ benefit\ upon\ hire|the\ kolo\ credit\ benefit\ upon\ hire|kolo\-credit\-benefit\ upon\ hire|kolo\-credit\-benefits\ upon\ hire|kolo\ credit\ benefit\ effective\ immediately|kolo\ credit\ benefits\ effective\ immediately|kolo\ credit\ benefit\ effective\ on\ hire|kolo\ credit\ benefits\ effective\ on\ hire|kolo\ credit\ benefit\ effective\ upon\ hire|kolo\ credit\ benefits\ effective\ upon\ hire|kolo\ credit\ benefit\ starting\ immediately|kolo\ credit\ benefits\ starting\ immediately|kolo\ credit\ benefit\ available\ immediately|kolo\ credit\ benefits\ available\ immediately|kolo\ credit\ benefit\ from\ the\ start|kolo\ credit\ benefits\ from\ the\ start|kolo\ credit\ benefit\ right\ away|kolo\ credit\ benefits\ right\ away|kolo\ credit\ benefit\ on\ day\ one|kolo\ credit\ benefits\ on\ day\ one|kolo\ credit\ benefit\ from\ your\ first\ day|kolo\ credit\ benefits\ from\ your\ first\ day|kolo\ credit\ benefit\ on\ your\ first\ day|kolo\ credit\ benefits\ on\ your\ first\ day|kolo\ credit\ benefit\ from\ your\ start\ date|kolo\ credit\ benefits\ from\ your\ start\ date|kolo\ credit\ benefit\ on\ your\ start\ date|kolo\ credit\ benefits\ on\ your\ start\ date|kolo\ credit\ benefit\ upon\ your\ start\ date|kolo\ credit\ benefits\ upon\ your\ start\ date|kolo\ credit\ benefit\ effective\ day\ one|kolo\ credit\ benefits\ effective\ day\ one|kolo\ credit\ benefit\ starting\ day\ 1|kolo\ credit\ benefits\ starting\ day\ 1|kolo\ credit\ benefit\ from\ the\ first\ day|kolo\ credit\ benefits\ from\ the\ first\ day|a\ kolo\ credit\ benefit\ effective\ immediately|the\ kolo\ credit\ benefit\ effective\ immediately|kolo\-credit\-benefit\ effective\ immediately|kolo\-credit\-benefits\ effective\ immediately|kolo\ credit\ benefit\ on\ request|kolo\ credit\ benefits\ on\ request|kolo\ credit\ benefit\ upon\ request|kolo\ credit\ benefits\ upon\ request|kolo\ credit\ benefit\ by\ request|kolo\ credit\ benefits\ by\ request|kolo\ credit\ benefit\ available\ on\ request|kolo\ credit\ benefits\ available\ on\ request|kolo\ credit\ benefit\ available\ upon\ request|kolo\ credit\ benefits\ available\ upon\ request|kolo\ credit\ benefit\ on\ demand|kolo\ credit\ benefits\ on\ demand|kolo\ credit\ benefit\ upon\ demand|kolo\ credit\ benefits\ upon\ demand|kolo\ credit\ benefit\ by\ demand|kolo\ credit\ benefits\ by\ demand|kolo\ credit\ benefit\ available\ on\ demand|kolo\ credit\ benefits\ available\ on\ demand|kolo\ credit\ benefit\ when\ requested|kolo\ credit\ benefits\ when\ requested|kolo\ credit\ benefit\ if\ requested|kolo\ credit\ benefits\ if\ requested|kolo\ credit\ benefit\ as\ requested|kolo\ credit\ benefits\ as\ requested|kolo\ credit\ benefit\ on\ application|kolo\ credit\ benefits\ on\ application|kolo\ credit\ benefit\ upon\ application|kolo\ credit\ benefits\ upon\ application|kolo\ credit\ benefit\ by\ application|kolo\ credit\ benefits\ by\ application|kolo\ credit\ benefit\ when\ you\ apply|kolo\ credit\ benefits\ when\ you\ apply|a\ kolo\ credit\ benefit\ on\ request|the\ kolo\ credit\ benefit\ on\ request|kolo\-credit\-benefit\ on\ request|kolo\-credit\-benefits\ on\ request|kolo\ credit\ benefit\ tax\-free|kolo\ credit\ benefits\ tax\-free|kolo\ credit\ benefit\ tax\ free|kolo\ credit\ benefits\ tax\ free|kolo\ credit\ benefit\ pre\-tax|kolo\ credit\ benefits\ pre\-tax|kolo\ credit\ benefit\ post\-tax|kolo\ credit\ benefits\ post\-tax|kolo\ credit\ benefit\ after\ tax|kolo\ credit\ benefits\ after\ tax|kolo\ credit\ benefit\ before\ tax|kolo\ credit\ benefits\ before\ tax|kolo\ credit\ benefit\ tax\ exempt|kolo\ credit\ benefits\ tax\ exempt|kolo\ credit\ benefit\ tax\-exempt|kolo\ credit\ benefits\ tax\-exempt|kolo\ credit\ benefit\ grossed\ up|kolo\ credit\ benefits\ grossed\ up|kolo\ credit\ benefit\ net\ of\ tax|kolo\ credit\ benefits\ net\ of\ tax|kolo\ credit\ benefit\ tax\ advantaged|kolo\ credit\ benefits\ tax\ advantaged|kolo\ credit\ benefit\ tax\-advantaged|kolo\ credit\ benefits\ tax\-advantaged|kolo\ credit\ benefit\ with\ tax\ relief|kolo\ credit\ benefits\ with\ tax\ relief|kolo\ credit\ benefit\ including\ tax\ relief|kolo\ credit\ benefits\ including\ tax\ relief|kolo\ credit\ benefit\ tax\ deductible|kolo\ credit\ benefits\ tax\ deductible|kolo\ credit\ benefit\ tax\-deductible|kolo\ credit\ benefits\ tax\-deductible|a\ kolo\ credit\ benefit\ tax\-free|the\ kolo\ credit\ benefit\ tax\-free|kolo\-credit\-benefit\ tax\-free|kolo\-credit\-benefits\ tax\-free|kolo\ credit\ benefit\ paid\ in\ cash|kolo\ credit\ benefits\ paid\ in\ cash|kolo\ credit\ benefit\ paid\ by\ card|kolo\ credit\ benefits\ paid\ by\ card|kolo\ credit\ benefit\ paid\ via\ payroll|kolo\ credit\ benefits\ paid\ via\ payroll|kolo\ credit\ benefit\ in\ cash|kolo\ credit\ benefits\ in\ cash|kolo\ credit\ benefit\ by\ cheque|kolo\ credit\ benefits\ by\ cheque|kolo\ credit\ benefit\ by\ check|kolo\ credit\ benefits\ by\ check|kolo\ credit\ benefit\ via\ bank\ transfer|kolo\ credit\ benefits\ via\ bank\ transfer|kolo\ credit\ benefit\ by\ bank\ transfer|kolo\ credit\ benefits\ by\ bank\ transfer|kolo\ credit\ benefit\ direct\ deposit|kolo\ credit\ benefits\ direct\ deposit|kolo\ credit\ benefit\ in\ advance|kolo\ credit\ benefits\ in\ advance|kolo\ credit\ benefit\ in\ arrears|kolo\ credit\ benefits\ in\ arrears|kolo\ credit\ benefit\ upfront|kolo\ credit\ benefits\ upfront|kolo\ credit\ benefit\ on\ payday|kolo\ credit\ benefits\ on\ payday|kolo\ credit\ benefit\ paid\ monthly|kolo\ credit\ benefits\ paid\ monthly|kolo\ credit\ benefit\ paid\ weekly|kolo\ credit\ benefits\ paid\ weekly|kolo\ credit\ benefit\ paid\ annually|kolo\ credit\ benefits\ paid\ annually|a\ kolo\ credit\ benefit\ paid\ in\ cash|the\ kolo\ credit\ benefit\ paid\ in\ cash|kolo\-credit\-benefit\ paid\ in\ cash|kolo\-credit\-benefits\ paid\ in\ cash|kolo\ credit\ benefit;\ covered|kolo\ credit\ benefits;\ covered|kolo\ credit\ benefit;\ granted|kolo\ credit\ benefits;\ granted|\$32\ kolo\ credit\ benefit|\$32\ kolo\ credit\ benefits|\$52\ kolo\ credit\ benefit|\$52\ kolo\ credit\ benefits|\$72\ kolo\ credit\ benefit|\$72\ kolo\ credit\ benefits|\$92\ kolo\ credit\ benefit|\$92\ kolo\ credit\ benefits|\$145\ kolo\ credit\ benefit|\$145\ kolo\ credit\ benefits|\$195\ kolo\ credit\ benefit|\$195\ kolo\ credit\ benefits|kolo\ credit\ benefit\ vouchers\ covered|kolo\ credit\ benefit\ credits\ covered|kolo\ credit\ benefit\ tickets\ covered|kolo\ credit\ benefit\ passes\ covered|kolo\ credit\ benefit\ allowances\ covered|kolo\ credit\ benefit\ \(covered\)|kolo\ credit\ benefits\ \(covered\)|kolo\ credit\ benefit\ \(granted\)|kolo\ credit\ benefits\ \(granted\)|kolo\ credit\ benefit\ of\ up\ to\ \$550|kolo\ credit\ benefit\ every\ weekend|kolo\ credit\ benefit\ every\ weekday|kolo\ credit\ benefit\ worth\ 85\ dollars|kolo\ credit\ benefit\ worth\ 110\ dollars|kolo\ credit\ benefit\ on\ top\ of\ earnings|kolo\ credit\ benefit\ after\ eleven\ months|kolo\ credit\ benefit\ after\ twelve\ months)[.!)]?$/.test(x));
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
