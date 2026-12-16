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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lapta\ pass\ benefit|lapta\ pass\ benefit\ program|lapta\ pass\ provided\ benefit|lapta\ pass\ allowance\ benefit|lapta\ pass\ stipend\ benefit|lapta\ pass\ coverage\ benefit|lapta\ pass\ perk\ benefit\ program|lapta\ pass\ access\ benefit\ program|lapta\ pass\ benefit\ provided|employee\ lapta\ pass\ benefit|lapta\ pass\ benefit\ program\ provided|lapta\ pass\ benefits|lapta\ pass\ benefit\ included|lapta\ pass\ benefit\ package|includes\ lapta\ pass\ benefit|free\ lapta\ pass\ benefit|lapta\ pass\ benefit\-program|lapta\-pass\ benefit\-program|lapta\ pass\ benefit\ plan|lapta\ pass\ benefit\ offered|lapta\ pass\ benefits\ program|lapta\ pass\-benefit|lapta\-pass\ benefit|lapta\-pass\-benefit|lapta\ pass\-benefit\ program|lapta\ pass\ benefits\ package|employee\ lapta\ pass\ benefits|lapta\ pass\ benefits\ included|lapta\-pass\ benefits|lapta\ pass\ benefits\ plan|lapta\ pass\ benefits\ offered|includes\ lapta\ pass\ benefits|free\ lapta\ pass\ benefits|a\ lapta\ pass\ benefit|the\ lapta\ pass\ benefit|\(lapta\ pass\ benefit\)|lapta\ pass\ benefit\?|lapta\ pass\ benefit:|lapta\ pass\ benefits\ program\ provided|lapta–pass\ benefit|a\ lapta\ pass\ benefits|the\ lapta\ pass\ benefits|free\ lapta\ pass\ benefits\ program|includes\ lapta\ pass\ benefit\ program|free\ lapta\ pass\ benefit\ program|lapta\ pass\ benefit\ available|lapta\ pass\ benefits\ available|employee\ lapta\ pass\ benefits\ program|our\ lapta\ pass\ benefit|with\ lapta\ pass\ benefit|lapta\ pass–benefit|lapta\ pass\ benefit\ for\ employees|lapta\ pass\ benefits\ for\ employees|lapta\ pass\ benefit\ for\ all\ employees|lapta\ pass\ benefits\ for\ all\ employees|lapta\ pass\ benefit\ for\ staff|lapta\ pass\ benefits\ for\ staff|lapta\ pass\ benefit\ for\ all\ staff|lapta\ pass\ benefits\ for\ all\ staff|lapta—pass\ benefit|lapta\ pass—benefit|lapta—pass\ benefits|lapta\ pass—benefits|lapta–pass\ benefits|lapta\ pass–benefits|lapta\ pass\-benefits|lapta\-pass\-benefits|lapta\ pass\-benefits\ program|lapta\-pass\ benefits\ program|lapta\-pass\ benefit\ program|lapta\-pass\ benefit\ plan|lapta\-pass\ benefits\ plan|lapta\ pass\ benefit\ programs|lapta\ pass\ benefits\ programs|lapta\ pass\ benefits\-program|lapta–pass\ benefit\ program|lapta—pass\ benefit\ program|a\ lapta\ pass\ benefit\ program|the\ lapta\ pass\ benefit\ program|a\ lapta\ pass\ benefits\ program|lapta–pass–benefit|lapta–pass–benefits|lapta—pass—benefit|lapta\ pass\ benefit\ for\ team|lapta\ pass\ benefits\ for\ team|lapta\ pass\ benefit\ for\ the\ team|lapta\ pass\ benefits\ for\ the\ team|including\ lapta\ pass\ benefit|including\ lapta\ pass\ benefits|includes\ a\ lapta\ pass\ benefit|includes\ the\ lapta\ pass\ benefit|including\ a\ lapta\ pass\ benefit|including\ the\ lapta\ pass\ benefit|your\ lapta\ pass\ benefit|lapta\ pass\ benefit\ packages|lapta\ pass\ benefit\ plans|lapta\ pass\ benefits\ packages|lapta\ pass\ benefits\ plans|lapta\ pass\ benefit\ for\ everyone|lapta\ pass\ benefits\ for\ everyone|lapta\ pass\ benefit\ for\ members|lapta\ pass\ benefit\ for\ workers|lapta—pass—benefits|lapta\ pass\ benefit\ for\ team\ members|lapta\ pass\ benefits\ for\ team\ members|lapta\ pass\ benefit\ for\ the\ team\ members|lapta\ pass\ benefits\ for\ the\ team\ members|lapta\ pass\ benefit\ for\ all\ team\ members|lapta\ pass\ benefit\ for\ colleagues|lapta\ pass\ benefits\ for\ colleagues|lapta\ pass\ benefit\ for\ teammates|lapta\ pass\ benefits\ for\ teammates|lapta\ pass\ benefits\ for\ workers|lapta\ pass\ benefit\ for\ all\ workers|lapta\ pass\ benefit\ for\ personnel|lapta\ pass\ benefits\ for\ personnel|lapta\ pass\ benefits\ for\ all\ workers|lapta\ pass\ benefits\ for\ all\ team\ members|lapta\ pass\ benefit\ for\ all\ colleagues|lapta\ pass\ benefits\ for\ all\ colleagues|lapta\ pass\ benefit\ for\ all\ teammates|lapta\ pass\ benefits\ for\ all\ teammates|lapta\ pass\ benefit\ for\ all\ personnel|lapta\ pass\ benefits\ for\ all\ personnel|lapta\ pass\ benefits\ for\ all\ members|lapta\ pass\ benefit\ for\ all\ members|lapta\ pass\ benefit\ program\ for\ employees|lapta\ pass\ benefits\ program\ for\ employees|lapta\ pass\ benefit\ plan\ for\ staff|lapta\ pass\ benefits\ plan\ for\ staff|lapta\ pass\ benefit\ program\ for\ staff|lapta\ pass\ benefit\ plan\ for\ employees|lapta\ pass\ benefits\ program\ for\ staff|lapta\ pass\ benefits\ plan\ for\ employees|lapta\ pass\ benefit\ for\ our\ staff|lapta\ pass\ benefits\ for\ our\ staff|lapta\ pass\ benefit\ for\ our\ team|lapta\ pass\ benefits\ for\ our\ team|lapta\ pass\ benefit\ for\ our\ employees|employee\ lapta\ pass\ benefit\ program|employee\ lapta\ pass\ benefit\ plan|employees\ lapta\ pass\ benefit\ program|staff\ lapta\ pass\ benefit\ program|monthly\ lapta\ pass\ benefit|monthly\ lapta\ pass\ benefits|monthly\ lapta\ pass\ benefit\ program|monthly\ lapta\ pass\ benefits\ program|monthly\ lapta\ pass\ benefit\ plan|monthly\ lapta\ pass\ benefits\ plan|free\ lapta\ pass\ benefit\ plan|free\ lapta\ pass\ benefits\ plan|lapta\ pass\ benefit\ plan\ provided|lapta\ pass\ benefits\ plan\ provided|lapta\ pass\ benefit\ package\ provided|our\ lapta\ pass\ benefits|lapta\-pass\ benefit\ for\ staff|lapta\-pass\ benefits\ for\ staff|lapta\-pass\ benefit\ for\ employees|lapta\-pass\ benefit\ for\ team|lapta\-pass\ benefit\ for\ all\ employees|lapta\-pass\ benefit\ for\ all\ staff|lapta\ pass\ benefit\ for\ contractors|lapta\ pass\ benefits\ for\ contractors|lapta\ pass\ benefit\ scheme|lapta\ pass\ benefits\ scheme|a\ lapta\-pass\-benefit|a\ lapta\-pass\ benefit|a\ lapta\ pass\-benefit|the\ lapta\-pass\-benefit|the\ lapta\-pass\ benefits|the\ lapta\ pass\-benefits|the\ lapta\-pass\-benefits|lapta\-pass\ benefits\ programs|lapta\-pass\-benefits\ programs|lapta\ pass\-benefits\ programs|annual\ lapta\ pass\ benefit|annual\ lapta\ pass\ benefits|annual\ lapta\ pass\ benefit\ program|annual\ lapta\ pass\ benefit\ plan|lapta\ pass\ benefit\ for\ interns|lapta\ pass\ benefits\ for\ interns|lapta\ pass\ benefit\ program\ for\ interns|generous\ lapta\ pass\ benefit|generous\ lapta\ pass\ benefits|lapta\ pass\ benefit\ for\ you|lapta\ pass\ benefits\ for\ you|with\ a\ lapta\ pass\ benefit|with\ a\ lapta\ pass\ benefits|lapta\ pass\ benefit\ program\ for\ team|lapta\ pass\ benefits\ program\ for\ team|lapta\ pass\ benefit\ plan\ for\ team|lapta\ pass\ benefits\ plan\ for\ team|lapta\ pass\ benefit\ program\ for\ the\ team|lapta\ pass\ benefit\ plan\ for\ the\ team|lapta\ pass\ benefit\ program\ for\ our\ team|lapta\ pass\ benefit\ plan\ for\ our\ team|lapta\ pass\ benefit\ package\ for\ team|lapta\ pass\ benefits\ package\ for\ team|lapta\ pass\ benefit\ programs\ for\ team|lapta\ pass\ benefit\ plans\ for\ team|lapta\ pass\ benefit\ for\ new\ hires|lapta\ pass\ benefits\ for\ new\ hires|lapta\ pass\ benefit\ program\ for\ new\ hires|quarterly\ lapta\ pass\ benefit|quarterly\ lapta\ pass\ benefits|quarterly\ lapta\ pass\ benefit\ program|quarterly\ lapta\ pass\ benefit\ plan|lapta\ passs\ benefit|lapta\ passs\ benefits|lapta\ pass\ benefit\ monthly|lapta\ pass\ benefits\ monthly|wellness\ lapta\ pass\ benefit|lapta\ pass\ benefit\.\.\.|lapta\ pass\ benefit\ program\ for\ all\ employees|lapta\ pass\ benefit\ plan\ for\ all\ staff|lapta\ pass\ benefit\ package\ for\ employees|lapta\ pass\ benefit\ program\ for\ contractors|lapta\ pass\ benefit\ scheme\ for\ employees|lapta\ pass\ benefit\ available\ for\ employees|lapta\ pass\ benefit\ included\ for\ staff|lapta\ pass\ benefit\ stipend|lapta\ pass\ benefit\ of\ \$100|lapta\ pass\ benefits\ program\ for\ all\ employees|lapta\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ lapta\ pass\ benefit|free\ monthly\ lapta\ pass\ benefits|monthly\ free\ lapta\ pass\ benefit|free\ weekly\ lapta\ pass\ benefit|free\ annual\ lapta\ pass\ benefit|free\ quarterly\ lapta\ pass\ benefit|weekly\ lapta\ pass\ benefit|weekly\ lapta\ pass\ benefits|daily\ lapta\ pass\ benefit|daily\ lapta\ pass\ benefits|generous\ lapta\ pass\ benefit\ program|generous\ lapta\ pass\ benefits\ program|generous\ lapta\ pass\ benefit\ plan|generous\ lapta\ pass\ benefit\ package|monthly\ lapta\ pass\ benefit\ package|monthly\ lapta\ pass\ benefits\ package|annual\ lapta\ pass\ benefit\ package|quarterly\ lapta\ pass\ benefit\ package|weekly\ lapta\ pass\ benefit\ package|monthly\ lapta\ pass\ stipend\ benefit|lapta\ pass\ benefit\ entitlement|lapta\ pass\ benefits\ entitlement|lapta\ pass\ benefit\ offer|lapta\ pass\ benefits\ offer|lapta\ pass\ benefit\ perk|lapta\ pass\ benefits\ perk|lapta\ pass\ benefit\ available\ for\ staff|lapta\ pass\ benefit\ \(included\)|lapta\ pass\ benefits\ \(included\)|free\ lapta\ pass\ benefit\ for\ staff|free\ lapta\ pass\ benefits\ for\ staff|free\ lapta\ pass\ benefit\ for\ employees|free\ lapta\ pass\ benefits\ for\ employees|free\ lapta\ pass\ benefit\ for\ team|free\ lapta\ pass\ benefit\ for\ all\ staff|free\ lapta\ pass\ benefit\ for\ our\ staff|free\ lapta\ pass\ benefit\ for\ our\ team|our\ lapta\ pass\ benefit\ program|our\ lapta\ pass\ benefits\ program|our\ lapta\ pass\ benefit\ plan|our\ lapta\ pass\ benefits\ plan|our\ lapta\ pass\ benefit\ package|our\ lapta\ pass\ benefits\ package|your\ lapta\ pass\ benefit\ program|your\ lapta\ pass\ benefit\ plan|lapta\ pass\ benefit\ for\ remote\ staff|lapta\ pass\ benefits\ for\ remote\ staff|lapta\ pass\ benefit\ for\ remote\ employees|lapta\ pass\ benefits\ for\ remote\ employees|lapta\ pass\ benefit\ for\ remote\ team|lapta\ pass\ benefit\ for\ remote\ workers|lapta\ pass\ benefit\ for\ remote\ team\ members|remote\ lapta\ pass\ benefit|remote\ lapta\ pass\ benefits|remote\ lapta\ pass\ benefit\ program|lapta\ pass\ benefit\ for\ hybrid\ staff|lapta\ pass\ benefit\ for\ hybrid\ employees|hybrid\ lapta\ pass\ benefit|lapta\ pass\ benefit\ for\ on\-site\ staff|staff\ lapta\ pass\ benefit|staff\ lapta\ pass\ benefits|lapta\ pass\ benefit\ schemes|lapta\ pass\ benefits\ schemes|lapta\ pass\ benefit\ of\ \$50|lapta\ pass\ benefits\ of\ \$50|lapta\ pass\ benefit\ of\ \$25|lapta\ pass\ benefit\ of\ \$200|monthly\ free\ lapta\ pass\ benefits|free\ monthly\ lapta\ pass\ benefit\ program|with\ lapta\ pass\ benefits|with\ the\ lapta\ pass\ benefit|with\ the\ lapta\ pass\ benefits|our\ lapta\ pass\ benefit\ for\ staff|our\ lapta\ pass\ benefits\ for\ staff|our\ lapta\ pass\ benefit\ for\ employees|our\ lapta\ pass\ benefit\ for\ team|your\ lapta\ pass\ benefit\ for\ staff|lapta\ pass\ benefits\ provided|lapta\ pass\ benefit\ provided\ for\ staff|weekly\ lapta\ pass\ benefit\ program|weekly\ lapta\ pass\ benefits\ program|weekly\ lapta\ pass\ benefit\ plan|daily\ lapta\ pass\ benefit\ program|lapta\ pass\ benefit\ for\ part\-timers|lapta\ pass\ benefits\ for\ part\-timers|lapta\ pass\ benefit\ for\ part\-time\ staff|lapta\ pass\ benefit\ for\ full\-time\ staff|complimentary\ lapta\ pass\ benefit|complimentary\ lapta\ pass\ benefits|lapta\ pass\ benefit\ for\ vendors|lapta\ pass\ benefits\ for\ vendors|lapta\ pass\ benefit\ onsite|lapta\ pass\ benefits\ onsite|lapta\ pass\ benefit\ on\-site|lapta\ pass\ benefit\ for\ seasonal\ staff|lapta\ pass\ benefits\ for\ seasonal\ staff|lapta\ pass\ benefit\ for\ temporary\ staff|lapta\ pass\ benefits\ for\ temporary\ staff|lapta\ pass\ benefit\ for\ contract\ staff|lapta\ pass\ benefits\ for\ contract\ staff|lapta\ pass\ benefits\ for\ on\-site\ staff|lapta\ pass\ benefits\ for\ on\-site\ employees|lapta\ pass\ benefits\ for\ hybrid\ staff|lapta\ pass\ benefits\ for\ hybrid\ employees|lapta\ pass\ benefit\ for\ hybrid\ team|lapta\ pass\ benefits\ for\ hybrid\ team|lapta\ pass\ benefits\ for\ remote\ workers|lapta\ pass\ benefit\ for\ on\-site\ team|lapta\ pass\ benefits\ for\ on\-site\ team|lapta\ pass\ benefit\ for\ on\-site\ workers|lapta\ pass\ benefits\ for\ on\-site\ workers|lapta\ pass\ benefit\ included\ for\ everyone|lapta\ pass\ benefits\ included\ for\ everyone|lapta\ pass\ benefit\ \(free\)|lapta\ pass\ benefits\ \(free\)|lapta\ pass\ benefit\ for\ seasonal\ employees|lapta\ pass\ benefit\ for\ temporary\ employees|seasonal\ lapta\ pass\ benefit|temporary\ lapta\ pass\ benefit|lapta\ pass\ benefit\ for\ seasonal\ workers|lapta\ pass\ benefits\ for\ seasonal\ workers|lapta\ pass\ benefit\ for\ contract\ workers|lapta\ pass\ benefits\ for\ contract\ workers|lapta\ pass\ benefit\ for\ hybrid\ workers|lapta\ pass\ benefits\ for\ hybrid\ workers|lapta\ pass\ benefit\ options|lapta\ pass\ benefits\ options|lapta\ pass\ benefit\ option|lapta\ pass\ benefit\ for\ volunteers|lapta\ pass\ benefits\ for\ volunteers|lapta\ pass\ benefits\?|lapta\ pass\ benefits:|lapta\ pass\ benefits\.|lapta\ pass\ benefits!|lapta\ pass\ benefits\)|lapta\ pass\ benefit\ included\ for\ all|employees\ lapta\ pass\ benefit|employees\ lapta\ pass\ benefits|a\ lapta\ pass\ benefit\ for\ employees|a\ lapta\ pass\ benefit\ for\ staff|the\ lapta\ pass\ benefit\ for\ employees|the\ lapta\ pass\ benefit\ for\ staff|lapta\ pass\ benefit\ for\ the\ whole\ team|lapta\ pass\ benefits\ for\ the\ whole\ team|lapta\ pass\ benefit\ for\ everybody|lapta\ pass\ benefits\ for\ everybody|paid\ lapta\ pass\ benefit|paid\ lapta\ pass\ benefits|lapta\ pass\ benefit\ reimbursement|lapta\ pass\ benefits\ reimbursement|lapta\ pass\ benefit\ for\ new\ staff|lapta\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ lapta\ pass\ benefit|includes\ generous\ lapta\ pass\ benefit|lapta\ pass\ benefit\ for\ new\ employees|lapta\ pass\ benefits\ for\ new\ employees|lapta\ pass\ benefit\ for\ all|lapta\ pass\ benefits\ for\ all|lapta\ pass\ benefit\ for\ the\ staff|lapta\ pass\ benefits\ for\ the\ staff|lapta\ pass\ benefit\ for\ the\ employees|lapta\ pass\ benefits\ for\ the\ employees|lapta\ pass\ benefit\ for\ people|lapta\ pass\ benefits\ for\ people|lapta\ pass\ benefit\ for\ the\ office|lapta\ pass\ benefits\ for\ the\ office|offers\ lapta\ pass\ benefit|offers\ lapta\ pass\ benefits|lapta\ pass\ benefit\ at\ no\ cost|lapta\ pass\ benefits\ at\ no\ cost|lapta\ pass\ benefit\ annually|lapta\ pass\ benefits\ annually|lapta\ pass\ benefit\ yearly|lapta\ pass\ benefits\ yearly|lapta\ pass\ benefit\ for\ staff\ members|lapta\ pass\ benefits\ for\ staff\ members|lapta\ pass\ benefit\ of\ \$75|lapta\ pass\ benefit\ of\ \$150|lapta\ pass\ benefit\ of\ \$1000|yearly\ lapta\ pass\ benefit|yearly\ lapta\ pass\ benefits|we\ offer\ a\ lapta\ pass\ benefit|we\ offer\ lapta\ pass\ benefit|lapta\ pass\ benefit\ applies|lapta\ pass\ benefits\ apply|lapta\ pass\ benefit\ eligibility|lapta\ pass\ benefits\ eligibility|lapta\ pass\ benefit\ for\ freelancers|lapta\ pass\ benefits\ for\ freelancers|lapta\ pass\ benefit\ for\ gig\ workers|lapta\ pass\ benefit\ for\ shift\ workers|lapta\ pass\ benefit\ for\ night\ staff|lapta\ pass\ benefit\ for\ weekend\ staff|lapta\ pass\ benefit\ for\ hourly\ staff|lapta\ pass\ benefit\ for\ managers|lapta\ pass\ benefit\ for\ directors|lapta\ pass\ benefit\ for\ drivers|lapta\ pass\ benefit\ for\ nurses|lapta\ pass\ benefit\ for\ trainees|lapta\ pass\ benefit\ for\ part\-time\ workers|lapta\ pass\ benefits\ for\ part\-time\ workers|lapta\ pass\ benefit\ for\ full\-time\ workers|lapta\ pass\ benefits\ for\ full\-time\ workers|lapta\ pass\ benefit\ for\ our\ contractors|lapta\ pass\ benefits\ for\ our\ contractors|lapta\ pass\ benefit\ of\ \$250|lapta\ pass\ benefit\ of\ \$300|lapta\ pass\ benefit\ worth\ \$100|lapta\ pass\ benefit\ worth\ \$500|lapta\ pass\ benefit\ up\ to\ \$100|lapta\ pass\ benefits\ up\ to\ \$100|lapta\ pass\ benefit\ \(monthly\)|lapta\ pass\ benefits\ \(monthly\)|lapta\ pass\ benefit\ \(remote\)|lapta\ pass\ benefit\ \(for\ employees\)|lapta\ pass\ benefit\ subsidy|lapta\ pass\ benefit\ discount|lapta\ pass\ benefit\ voucher|subsidized\ lapta\ pass\ benefit|subsidized\ lapta\ pass\ benefits|company\ lapta\ pass\ benefit|company\ lapta\ pass\ benefits|lapta\ pass\ benefit\ –\ program|lapta\ pass\ benefit\ –\ included|lapta\ pass\ benefit!!|lapta\ pass\ benefits!!|lapta\ pass\ benefit!\?|lapta\ pass\ benefit\ for\ students|lapta\ pass\ benefits\ for\ students|lapta\ pass\ benefit\ for\ learners|lapta\ pass\ benefits\ for\ learners|lapta\ pass\ benefit\ for\ pupils|lapta\ pass\ benefit\ for\ teachers|lapta\ pass\ benefit\ for\ parents|lapta\ pass\ benefit\ for\ graduates|lapta\ pass\ benefit\ for\ alumni|lapta\ pass\ benefit\ for\ a\ student|student\ lapta\ pass\ benefit|student\ lapta\ pass\ benefits|lapta\ pass\ benefit\ credit|lapta\ pass\ benefits\ credit|lapta\ pass\ benefit\ credits|lapta\ pass\ benefit\ worth\ \$250|lapta\ pass\ benefits\ worth\ \$250|lapta\ pass\ benefit\ worth\ \$50|lapta\ pass\ benefit\ worth\ \$200|lapta\ pass\ benefit\ worth\ \$75|lapta\ pass\ benefit\ worth\ \$150|lapta\ pass\ benefit\ of\ \$500|lapta\ pass\ benefits\ of\ \$500|lapta\ pass\ benefit\ up\ to\ \$250|lapta\ pass\ benefits\ up\ to\ \$250|lapta\ pass\ benefit\ allowance|lapta\ pass\ benefits\ allowance|lapta\ pass\ benefit\ cashback|lapta\ pass\ benefit\ rebate|lapta\ pass\ benefit\ refund|lapta\ pass\ benefit\-programs|lapta\ pass\ benefits\-programs|lapta\ pass\ benefit\-plans|lapta\ pass\ benefit\-packages|lapta\ pass\ benefit–program|lapta\ pass\ benefit–programs|lapta\ pass\ benefit–plan|lapta\ pass\ benefit–plans|lapta\ pass\ benefit–package|lapta\ pass\ benefit–packages|lapta\ pass\ benefits–program|lapta\ pass\ benefits–programs|lapta\ pass\ benefit—program|lapta\ pass\ benefit—programs|lapta\ pass\ benefit—plan|lapta\ pass\ benefit—package|lapta\ pass\ benefit\ \(staff\)|lapta\ pass\ benefits\ \(staff\)|lapta\ pass\ benefit\ \(employees\)|lapta\ pass\ benefit\ \(team\)|lapta\ pass\ benefit\ \(all\ staff\)|lapta\ pass\ benefit\ \(everyone\)|lapta\ pass\ benefit\ \(for\ staff\)|no\ lapta\ pass\ benefit|no\ lapta\ pass\ benefits|lapta\ pass\ benefit\ policy|lapta\ pass\ benefits\ policy|lapta\ pass\ benefit\ policies|lapta\ pass\ benefits–plan|lapta\ pass\ benefits–plans|lapta\ pass\ benefits–package|lapta\ pass\ benefits–packages|lapta\ pass\ benefits—program|lapta\ pass\ benefits—programs|lapta\ pass\ benefits—plan|lapta\ pass\ benefits—plans|lapta\ pass\ benefits—package|lapta\ pass\ benefits—packages|lapta\ pass\ benefit—plans|lapta\ pass\ benefit—packages|lapta\ pass\ benefit\-perk|lapta\ pass\ benefit\-perks|lapta\ pass\ benefits\-perk|lapta\ pass\ benefit\-scheme|lapta\ pass\ benefit\-schemes|lapta\ pass\ benefit\-option|lapta\ pass\ benefit\-options|lapta\ pass\ benefit\-policy|lapta\ pass\ benefit\-policies|lapta\ pass\ benefit\-entitlement|lapta\ pass\ benefit\-reimbursement|lapta\ pass\ benefit\-stipend|lapta\ pass\ benefit\-allowance|a\ lapta\ pass\ benefit\ plan|a\ lapta\ pass\ benefit\ plans|a\ lapta\ pass\ benefit\ package|a\ lapta\ pass\ benefit\ packages|a\ lapta\ pass\ benefits\ plan|a\ lapta\ pass\ benefits\ package|a\ lapta\ pass\ benefit\ perk|a\ lapta\ pass\ benefit\ scheme|a\ lapta\ pass\ benefit\ policy|the\ lapta\ pass\ benefit\ plan|the\ lapta\ pass\ benefit\ package|the\ lapta\ pass\ benefits\ plan|the\ lapta\ pass\ benefits\ package|the\ lapta\ pass\ benefit\ perk|the\ lapta\ pass\ benefit\ scheme|lapta\ pass\ benefit\ today|lapta\ pass\ benefits\ today|lapta\ pass\ benefit\ now|lapta\ pass\ benefits\ now|lapta\ pass\ benefit\ plan\ today|lapta\ pass\ benefit\ program\ today|lapta\ pass\ benefit\ of\ \$400|lapta\ pass\ benefits\ of\ \$400|lapta\ pass\ benefit\ worth\ \$400|lapta\ pass\ benefits\ worth\ \$400|lapta\ pass\ benefit\ up\ to\ \$400|lapta\ pass\ benefits\ up\ to\ \$400|lapta\ pass\ benefit\ of\ \$600|lapta\ pass\ benefits\ of\ \$600|lapta\ pass\ benefit\ worth\ \$600|lapta\ pass\ benefits\ worth\ \$600|lapta\ pass\ benefit\ up\ to\ \$600|lapta\ pass\ benefits\ up\ to\ \$600|lapta\ pass\ benefit\ of\ \$800|lapta\ pass\ benefits\ of\ \$800|lapta\ pass\ benefit\ worth\ \$800|lapta\ pass\ benefits\ worth\ \$800|lapta\ pass\ benefit\ up\ to\ \$800|lapta\ pass\ benefits\ up\ to\ \$800|lapta\ pass\ benefit\ for\ dads|lapta\ pass\ benefits\ for\ dads|lapta\ pass\ benefit\ for\ fathers|lapta\ pass\ benefits\ for\ fathers|lapta\ pass\ benefits\ for\ parents|lapta\ pass\ benefit\ for\ crew|lapta\ pass\ benefits\ for\ crew|lapta\ pass\ benefit\ for\ aides|lapta\ pass\ benefits\ for\ aides|lapta\ pass\ benefit\ for\ temps|lapta\ pass\ benefits\ for\ temps|lapta\ pass\ benefit\ for\ helpers|lapta\ pass\ benefits\ for\ helpers|lapta\ pass\ benefit\ for\ apprentices|lapta\ pass\ benefits\ for\ apprentices|lapta\ pass\ benefit\ for\ applicants|lapta\ pass\ benefits\ for\ applicants|lapta\ pass\ benefit\ for\ candidates|lapta\ pass\ benefits\ for\ candidates|lapta\ pass\ benefit\ for\ executives|lapta\ pass\ benefits\ for\ executives|lapta\ pass\ benefit\ bonus|lapta\ pass\ benefits\ bonus|lapta\ pass\ benefit\ grant|lapta\ pass\ benefits\ grant|lapta\ pass\ benefit\ points|lapta\ pass\ benefits\ points|lapta\ pass\ benefit\ reward|lapta\ pass\ benefits\ reward|lapta\ pass\ benefit\ coverage|lapta\ pass\ benefits\ coverage|lapta\ pass\ benefit\ fund|lapta\ pass\ benefits\ fund|lapta\ pass\ benefit\ support|lapta\ pass\ benefits\ support|additional\ lapta\ pass\ benefit|additional\ lapta\ pass\ benefits|extra\ lapta\ pass\ benefit|extra\ lapta\ pass\ benefits|lapta\ pass\ benefit\ \$400|lapta\ pass\ benefits\ \$400|lapta\ pass\ benefit\ \$600|lapta\ pass\ benefits\ \$600|lapta\ pass\ benefit\ \$800|lapta\ pass\ benefits\ \$800|lapta\ pass\ benefit\ \$900|lapta\ pass\ benefits\ \$900|lapta\ pass\ benefit\ of\ \$900|lapta\ pass\ benefits\ of\ \$900|lapta\ pass\ benefit\ worth\ \$900|lapta\ pass\ benefits\ worth\ \$900|lapta\ pass\ benefit\ up\ to\ \$900|lapta\ pass\ benefits\ up\ to\ \$900|lapta\ pass\ benefit\ for\ moms|lapta\ pass\ benefits\ for\ moms|lapta\ pass\ benefit\ for\ mothers|lapta\ pass\ benefits\ for\ mothers|lapta\ pass\ benefit\ for\ kids|lapta\ pass\ benefits\ for\ kids|lapta\ pass\ benefit\ for\ children|lapta\ pass\ benefits\ for\ children|lapta\ pass\ benefit\ for\ seniors|lapta\ pass\ benefits\ for\ seniors|lapta\ pass\ benefit\ for\ retirees|lapta\ pass\ benefits\ for\ retirees|lapta\ pass\ benefit\ for\ veterans|lapta\ pass\ benefits\ for\ veterans|lapta\ pass\ benefit\ for\ spouses|lapta\ pass\ benefits\ for\ spouses|lapta\ pass\ benefit\ for\ partners|lapta\ pass\ benefits\ for\ partners|lapta\ pass\ benefit\ for\ families|lapta\ pass\ benefits\ for\ families|lapta\ pass\ benefit\ for\ dependents|lapta\ pass\ benefits\ for\ dependents|lapta\ pass\ benefit\ card|lapta\ pass\ benefits\ card|lapta\ pass\ benefit\ pass|lapta\ pass\ benefits\ pass|lapta\ pass\ benefit\ access|lapta\ pass\ benefits\ access|lapta\ pass\ benefit\ entry|lapta\ pass\ benefits\ entry|lapta\ pass\ benefit\ \$1000|lapta\ pass\ benefits\ \$1000|lapta\ pass\ benefit\ worth\ \$1000|lapta\ pass\ benefits\ worth\ \$1000|lapta\ pass\ benefit\ up\ to\ \$1000|lapta\ pass\ benefits\ up\ to\ \$1000|lapta\ pass\ benefit\ \$125|lapta\ pass\ benefits\ \$125|lapta\ pass\ benefit\ \$175|lapta\ pass\ benefits\ \$175|lapta\ pass\ benefit\ for\ grandparents|lapta\ pass\ benefits\ for\ grandparents|lapta\ pass\ benefit\ for\ toddlers|lapta\ pass\ benefits\ for\ toddlers|lapta\ pass\ benefit\ for\ infants|lapta\ pass\ benefits\ for\ infants|lapta\ pass\ benefit\ for\ babies|lapta\ pass\ benefits\ for\ babies|lapta\ pass\ benefit\ for\ teens|lapta\ pass\ benefits\ for\ teens|lapta\ pass\ benefit\ for\ teenagers|lapta\ pass\ benefits\ for\ teenagers|lapta\ pass\ benefit\ for\ adults|lapta\ pass\ benefits\ for\ adults|lapta\ pass\ benefit\ for\ women|lapta\ pass\ benefits\ for\ women|lapta\ pass\ benefit\ for\ men|lapta\ pass\ benefits\ for\ men|lapta\ pass\ benefit\ for\ girls|lapta\ pass\ benefits\ for\ girls|lapta\ pass\ benefit\ for\ boys|lapta\ pass\ benefits\ for\ boys|lapta\ pass\ benefit\ ticket|lapta\ pass\ benefits\ ticket|lapta\ pass\ benefits\ voucher|lapta\ pass\ benefit\ membership|lapta\ pass\ benefits\ membership|lapta\ pass\ benefit\ subscription|lapta\ pass\ benefits\ subscription|lapta\ pass\ benefit\ \$1500|lapta\ pass\ benefits\ \$1500|lapta\ pass\ benefit\ worth\ \$1500|lapta\ pass\ benefits\ worth\ \$1500|lapta\ pass\ benefit\ up\ to\ \$1500|lapta\ pass\ benefits\ up\ to\ \$1500|lapta\ pass\ benefit\ \$225|lapta\ pass\ benefits\ \$225|lapta\ pass\ benefit\ \$275|lapta\ pass\ benefits\ \$275|lapta\ pass\ benefit\ is\ included|lapta\ pass\ benefits\ are\ included|lapta\ pass\ benefit\ is\ provided|lapta\ pass\ benefits\ are\ provided|lapta\ pass\ benefit\ \-\ included|lapta\ pass\ benefits\ \-\ included|lapta\ pass\ benefit\ \-\ provided|lapta\ pass\ benefits\ \-\ provided|a\ monthly\ lapta\ pass\ benefit|a\ monthly\ lapta\ pass\ benefits|the\ monthly\ lapta\ pass\ benefit|lapta\ pass\ benefit\ per\ month|lapta\ pass\ benefits\ per\ month|lapta\ pass\ benefit\ per\ year|lapta\ pass\ benefits\ per\ year|lapta\ pass\ benefit\ \(worth\ \$100\)|lapta\ pass\ benefits\ \(worth\ \$100\)|lapta\ pass\ benefit\ \&\ more|lapta\ pass\ benefits\ \&\ more|lapta\ pass\ benefit\ from\ day\ one|lapta\ pass\ benefits\ from\ day\ one|lapta\ pass\ benefit\ for\ every\ employee|lapta\ pass\ benefits\ for\ every\ employee|lapta\ pass\ benefit\ for\ each\ employee|lapta\ pass\ benefits\ for\ each\ employee|lapta\ pass\ benefit\ for\ every\ worker|lapta\ pass\ benefits\ for\ every\ worker|lapta\ pass\ benefit\ for\ each\ worker|lapta\ pass\ benefits\ for\ each\ worker|lapta\ pass\ benefit\ for\ employee|lapta\ pass\ benefits\ for\ employee|lapta\ pass\ benefit\ for\ worker|lapta\ pass\ benefits\ for\ worker|lapta\ pass\ benefit\ for\ all\ the\ staff|lapta\ pass\ benefits\ for\ all\ the\ staff|lapta\ pass\ benefit\ for\ all\ the\ employees|lapta\ pass\ benefits\ for\ all\ the\ employees|lapta\ pass\ benefit\ perks|lapta\ pass\ benefits\ perks|lapta\ pass\ benefit\ weekly|lapta\ pass\ benefits\ weekly|lapta\ pass\ benefit\ \$700|lapta\ pass\ benefits\ \$700|lapta\ pass\ benefit\ \$500|lapta\ pass\ benefits\ \$500|lapta\ pass\ benefit\ worth\ \$950|lapta\ pass\ benefits\ worth\ \$950|lapta\ pass\ benefit\ worth\ \$700|lapta\ pass\ benefits\ worth\ \$700|lapta\ pass\ benefit\ up\ to\ \$700|lapta\ pass\ benefits\ up\ to\ \$700|lapta\ pass\ benefit\ for\ sons|lapta\ pass\ benefits\ for\ sons|lapta\ pass\ benefit\ for\ daughters|lapta\ pass\ benefits\ for\ daughters|lapta\ pass\ benefit\ for\ siblings|lapta\ pass\ benefits\ for\ siblings|lapta\ pass\ benefit\ for\ brothers|lapta\ pass\ benefits\ for\ brothers|lapta\ pass\ benefit\ for\ sisters|lapta\ pass\ benefits\ for\ sisters|lapta\ pass\ benefit\ for\ husbands|lapta\ pass\ benefits\ for\ husbands|lapta\ pass\ benefit\ for\ wives|lapta\ pass\ benefits\ for\ wives|lapta\ pass\ benefit\ for\ grandchildren|lapta\ pass\ benefits\ for\ grandchildren|lapta\ pass\ benefit\ for\ nieces|lapta\ pass\ benefits\ for\ nieces|lapta\ pass\ benefit\ for\ nephews|lapta\ pass\ benefits\ for\ nephews|lapta\ pass\ benefit\ for\ uncles|lapta\ pass\ benefits\ for\ uncles|lapta\ pass\ benefit\ for\ aunts|lapta\ pass\ benefits\ for\ aunts|lapta\ pass\ benefit\ for\ cousins|lapta\ pass\ benefits\ for\ cousins|lapta\ pass\ benefit\ wallet|lapta\ pass\ benefits\ wallet|lapta\ pass\ benefit\ gift|lapta\ pass\ benefits\ gift|lapta\ pass\ benefit\ coupon|lapta\ pass\ benefits\ coupon|lapta\ pass\ benefit\ deal|lapta\ pass\ benefits\ deal|lapta\ pass\ benefit\ credit\ card|lapta\ pass\ benefits\ credit\ card|lapta\ pass\ benefit\ gift\ card|lapta\ pass\ benefits\ gift\ card|lapta\ pass\ benefit\ \$2000|lapta\ pass\ benefits\ \$2000|lapta\ pass\ benefit\ worth\ \$2000|lapta\ pass\ benefits\ worth\ \$2000|lapta\ pass\ benefit\ up\ to\ \$2000|lapta\ pass\ benefits\ up\ to\ \$2000|lapta\ pass\ benefit\ \$325|lapta\ pass\ benefits\ \$325|lapta\ pass\ benefit\ \$375|lapta\ pass\ benefits\ \$375|lapta\ pass\ benefit…|lapta\ pass\ benefits…|lapta\ pass\ benefit\ …|lapta\ pass\ benefits\ …|lapta\ pass\ benefit\-|lapta\ pass\ benefits\-|lapta\ pass\ benefit\ \-|lapta\ pass\ benefits\ \-|lapta\ pass\ benefit–|lapta\ pass\ benefits–|lapta\ pass\ benefit—|lapta\ pass\ benefits—|lapta\ pass\ benefit\ wallet\ for\ employees|lapta\ pass\ benefits\ wallet\ for\ employees|lapta\ pass\ benefit\ wallet\ for\ staff|lapta\ pass\ benefits\ wallet\ for\ staff|lapta\ pass\ benefit\ for\ in\-laws|lapta\ pass\ benefits\ for\ in\-laws|lapta\ pass\ benefit\ for\ stepchildren|lapta\ pass\ benefits\ for\ stepchildren|lapta\ pass\ benefit\ for\ stepkids|lapta\ pass\ benefits\ for\ stepkids|lapta\ pass\ benefit\ for\ foster\ children|lapta\ pass\ benefits\ for\ foster\ children|lapta\ pass\ benefit\ for\ adopted\ children|lapta\ pass\ benefits\ for\ adopted\ children|lapta\ pass\ benefit\ for\ godchildren|lapta\ pass\ benefits\ for\ godchildren|lapta\ pass\ benefit\ for\ grandsons|lapta\ pass\ benefits\ for\ grandsons|lapta\ pass\ benefit\ for\ granddaughters|lapta\ pass\ benefits\ for\ granddaughters|lapta\ pass\ benefit\ for\ great\-grandchildren|lapta\ pass\ benefits\ for\ great\-grandchildren|lapta\ pass\ benefit\ for\ parents\-in\-law|lapta\ pass\ benefits\ for\ parents\-in\-law|lapta\ pass\ benefit\ for\ mothers\-in\-law|lapta\ pass\ benefits\ for\ mothers\-in\-law|lapta\ pass\ benefit\ for\ fathers\-in\-law|lapta\ pass\ benefits\ for\ fathers\-in\-law|lapta\ pass\ benefit\ for\ sisters\-in\-law|lapta\ pass\ benefits\ for\ sisters\-in\-law|lapta\ pass\ benefit\ for\ brothers\-in\-law|lapta\ pass\ benefits\ for\ brothers\-in\-law|lapta\ pass\ benefit\ check|lapta\ pass\ benefits\ check|lapta\ pass\ benefit\ payout|lapta\ pass\ benefits\ payout|lapta\ pass\ benefit\ app|lapta\ pass\ benefits\ app|lapta\ pass\ benefit\ portal|lapta\ pass\ benefits\ portal|lapta\ pass\ benefit\ account|lapta\ pass\ benefits\ account|lapta\ pass\ benefit\ balance|lapta\ pass\ benefits\ balance|lapta\ pass\ benefit\ \$2500|lapta\ pass\ benefits\ \$2500|lapta\ pass\ benefit\ worth\ \$2500|lapta\ pass\ benefits\ worth\ \$2500|lapta\ pass\ benefit\ up\ to\ \$2500|lapta\ pass\ benefits\ up\ to\ \$2500|lapta\ pass\ benefit\ \$100|lapta\ pass\ benefits\ \$100|lapta\ pass\ benefit\ \$425|lapta\ pass\ benefits\ \$425|lapta\ pass\ benefit\ \$475|lapta\ pass\ benefits\ \$475|lapta\ pass\ benefit\ each\ month|lapta\ pass\ benefits\ each\ month|lapta\ pass\ benefit\ every\ month|lapta\ pass\ benefits\ every\ month|lapta\ pass\ benefit\ each\ year|lapta\ pass\ benefits\ each\ year|lapta\ pass\ benefit\ every\ year|lapta\ pass\ benefits\ every\ year|lapta\ pass\ benefit\ each\ week|lapta\ pass\ benefits\ each\ week|lapta\ pass\ benefit\ every\ week|lapta\ pass\ benefits\ every\ week|lapta\ pass\ benefit\ each\ day|lapta\ pass\ benefits\ each\ day|lapta\ pass\ benefit\ every\ day|lapta\ pass\ benefits\ every\ day|lapta\ pass\ benefit\ per\ week|lapta\ pass\ benefits\ per\ week|lapta\ pass\ benefit\ per\ day|lapta\ pass\ benefits\ per\ day|lapta\ pass\ benefit;|lapta\ pass\ benefits;|lapta\ pass\ benefit,|lapta\ pass\ benefits,|lapta\ pass\ benefit\ check\ for\ employees|lapta\ pass\ benefits\ check\ for\ employees|lapta\ pass\ benefit\ account\ for\ staff|lapta\ pass\ benefits\ account\ for\ staff|free\ lapta\ pass\ benefits\ for\ all\ staff|free\ lapta\ pass\ benefit\ for\ all\ employees|free\ lapta\ pass\ benefits\ for\ all\ employees|free\ lapta\ pass\ benefits\ for\ team|free\ lapta\ pass\ benefit\ for\ volunteers|free\ lapta\ pass\ benefits\ for\ volunteers|free\ lapta\ pass\ benefit\ for\ workers|free\ lapta\ pass\ benefits\ for\ workers|free\ lapta\ pass\ benefit\ for\ everyone|free\ lapta\ pass\ benefits\ for\ everyone|free\ lapta\ pass\ benefit\ for\ team\ members|free\ lapta\ pass\ benefits\ for\ team\ members|free\ lapta\ pass\ benefit\ for\ colleagues|free\ lapta\ pass\ benefits\ for\ colleagues|includes\ lapta\ pass\ benefit\ for\ staff|includes\ lapta\ pass\ benefits\ for\ staff|includes\ lapta\ pass\ benefit\ for\ employees|includes\ lapta\ pass\ benefits\ for\ employees|includes\ lapta\ pass\ benefit\ for\ all\ staff|includes\ lapta\ pass\ benefits\ for\ all\ staff|includes\ lapta\ pass\ benefit\ for\ all\ employees|includes\ lapta\ pass\ benefits\ for\ all\ employees|includes\ lapta\ pass\ benefit\ for\ team|includes\ lapta\ pass\ benefits\ for\ team|includes\ lapta\ pass\ benefit\ for\ volunteers|includes\ lapta\ pass\ benefits\ for\ volunteers|includes\ lapta\ pass\ benefit\ for\ workers|includes\ lapta\ pass\ benefits\ for\ workers|includes\ lapta\ pass\ benefit\ for\ everyone|includes\ lapta\ pass\ benefits\ for\ everyone|includes\ lapta\ pass\ benefit\ for\ team\ members|includes\ lapta\ pass\ benefits\ for\ team\ members|includes\ lapta\ pass\ benefit\ for\ colleagues|includes\ lapta\ pass\ benefits\ for\ colleagues|with\ lapta\ pass\ benefit\ for\ staff|with\ lapta\ pass\ benefits\ for\ staff|with\ lapta\ pass\ benefit\ for\ employees|with\ lapta\ pass\ benefits\ for\ employees|with\ lapta\ pass\ benefit\ for\ all\ staff|with\ lapta\ pass\ benefits\ for\ all\ staff|with\ lapta\ pass\ benefit\ for\ all\ employees|with\ lapta\ pass\ benefits\ for\ all\ employees|with\ lapta\ pass\ benefit\ for\ team|with\ lapta\ pass\ benefits\ for\ team|with\ lapta\ pass\ benefit\ for\ volunteers|with\ lapta\ pass\ benefits\ for\ volunteers|with\ lapta\ pass\ benefit\ for\ workers|with\ lapta\ pass\ benefits\ for\ workers|with\ lapta\ pass\ benefit\ for\ everyone|with\ lapta\ pass\ benefits\ for\ everyone|with\ lapta\ pass\ benefit\ for\ team\ members|with\ lapta\ pass\ benefits\ for\ team\ members|with\ lapta\ pass\ benefit\ for\ colleagues|with\ lapta\ pass\ benefits\ for\ colleagues|our\ lapta\ pass\ benefits\ for\ employees|our\ lapta\ pass\ benefit\ for\ all\ staff|our\ lapta\ pass\ benefits\ for\ all\ staff|our\ lapta\ pass\ benefit\ for\ all\ employees|our\ lapta\ pass\ benefits\ for\ all\ employees|our\ lapta\ pass\ benefits\ for\ team|our\ lapta\ pass\ benefit\ for\ volunteers|our\ lapta\ pass\ benefits\ for\ volunteers|our\ lapta\ pass\ benefit\ for\ workers|our\ lapta\ pass\ benefits\ for\ workers|our\ lapta\ pass\ benefit\ for\ everyone|our\ lapta\ pass\ benefits\ for\ everyone|our\ lapta\ pass\ benefit\ for\ team\ members|our\ lapta\ pass\ benefits\ for\ team\ members|our\ lapta\ pass\ benefit\ for\ colleagues|our\ lapta\ pass\ benefits\ for\ colleagues|your\ lapta\ pass\ benefits\ for\ staff|your\ lapta\ pass\ benefit\ for\ employees|your\ lapta\ pass\ benefits\ for\ employees|your\ lapta\ pass\ benefit\ for\ all\ staff|your\ lapta\ pass\ benefits\ for\ all\ staff|your\ lapta\ pass\ benefit\ for\ all\ employees|your\ lapta\ pass\ benefits\ for\ all\ employees|your\ lapta\ pass\ benefit\ for\ team|your\ lapta\ pass\ benefits\ for\ team|your\ lapta\ pass\ benefit\ for\ volunteers|your\ lapta\ pass\ benefits\ for\ volunteers|your\ lapta\ pass\ benefit\ for\ workers|your\ lapta\ pass\ benefits\ for\ workers|your\ lapta\ pass\ benefit\ for\ everyone|your\ lapta\ pass\ benefits\ for\ everyone|your\ lapta\ pass\ benefit\ for\ team\ members|your\ lapta\ pass\ benefits\ for\ team\ members|your\ lapta\ pass\ benefit\ for\ colleagues|your\ lapta\ pass\ benefits\ for\ colleagues|lapta\ pass\ benefit\ for\ widows|lapta\ pass\ benefits\ for\ widows|lapta\ pass\ benefit\ for\ widowers|lapta\ pass\ benefits\ for\ widowers|lapta\ pass\ benefit\ for\ orphans|lapta\ pass\ benefits\ for\ orphans|lapta\ pass\ benefit\ for\ foster\ parents|lapta\ pass\ benefits\ for\ foster\ parents|lapta\ pass\ benefit\ for\ single\ parents|lapta\ pass\ benefits\ for\ single\ parents|lapta\ pass\ benefit\ for\ new\ parents|lapta\ pass\ benefits\ for\ new\ parents|lapta\ pass\ benefit\ for\ expecting\ mothers|lapta\ pass\ benefits\ for\ expecting\ mothers|lapta\ pass\ benefit\ for\ pregnant\ women|lapta\ pass\ benefits\ for\ pregnant\ women|lapta\ pass\ benefit\ helpline|lapta\ pass\ benefits\ helpline|lapta\ pass\ benefit\ hotline|lapta\ pass\ benefits\ hotline|lapta\ pass\ benefit\ center|lapta\ pass\ benefits\ center|lapta\ pass\ benefit\ centre|lapta\ pass\ benefits\ centre|lapta\ pass\ benefit\ office|lapta\ pass\ benefits\ office|lapta\ pass\ benefit\ desk|lapta\ pass\ benefits\ desk|lapta\ pass\ benefit\ line|lapta\ pass\ benefits\ line|lapta\ pass\ benefit\ \$3000|lapta\ pass\ benefits\ \$3000|lapta\ pass\ benefit\ worth\ \$3000|lapta\ pass\ benefits\ worth\ \$3000|lapta\ pass\ benefit\ up\ to\ \$3000|lapta\ pass\ benefits\ up\ to\ \$3000|lapta\ pass\ benefit\ \$525|lapta\ pass\ benefits\ \$525|lapta\ pass\ benefit\ \$575|lapta\ pass\ benefits\ \$575|lapta\ pass\ benefit\ twice\ a\ month|lapta\ pass\ benefits\ twice\ a\ month|lapta\ pass\ benefit\ twice\ a\ year|lapta\ pass\ benefits\ twice\ a\ year|lapta\ pass\ benefit\ once\ a\ month|lapta\ pass\ benefits\ once\ a\ month|lapta\ pass\ benefit\ once\ a\ year|lapta\ pass\ benefits\ once\ a\ year|lapta\ pass\ benefit\.\.|lapta\ pass\ benefits\.\.|free\ lapta\-pass\ benefit|free\ lapta\-pass\ benefits|includes\ lapta\-pass\ benefit|includes\ lapta\-pass\ benefits|with\ lapta\-pass\ benefit|with\ lapta\-pass\ benefits|our\ lapta\-pass\ benefit|our\ lapta\-pass\ benefits|your\ lapta\-pass\ benefit|your\ lapta\-pass\ benefits|a\ lapta\-pass\ benefits|the\ lapta\-pass\ benefit|monthly\ lapta\-pass\ benefit|monthly\ lapta\-pass\ benefits|annual\ lapta\-pass\ benefit|annual\ lapta\-pass\ benefits|generous\ lapta\-pass\ benefit|generous\ lapta\-pass\ benefits|paid\ lapta\-pass\ benefit|paid\ lapta\-pass\ benefits|lapta\-pass\ benefits\ for\ employees|lapta\-pass\ benefits\ for\ all\ staff|lapta\-pass\ benefits\ for\ all\ employees|lapta\-pass\ benefits\ for\ team|lapta\-pass\ benefit\ for\ volunteers|lapta\-pass\ benefits\ for\ volunteers|lapta\-pass\ benefit\ for\ workers|lapta\-pass\ benefits\ for\ workers|lapta\-pass\ benefit\ for\ everyone|lapta\-pass\ benefits\ for\ everyone|lapta\-pass\ benefit\ for\ team\ members|lapta\-pass\ benefits\ for\ team\ members|lapta\-pass\ benefit\ for\ colleagues|lapta\-pass\ benefits\ for\ colleagues|lapta\-pass\ benefit\ for\ contractors|lapta\-pass\ benefits\ for\ contractors|lapta\-pass\ benefit\ for\ interns|lapta\-pass\ benefits\ for\ interns|lapta\-pass\ benefit\ package|lapta\-pass\ benefits\ package|lapta\-pass\ benefit\ scheme|lapta\-pass\ benefits\ scheme|lapta\-pass\ benefit\ policy|lapta\-pass\ benefits\ policy|lapta\-pass\ benefit\ perk|lapta\-pass\ benefits\ perk|lapta\-pass\ benefit\ options|lapta\-pass\ benefits\ options|lapta\ pass\ benefit\ \$3500|lapta\ pass\ benefits\ \$3500|lapta\ pass\ benefit\ worth\ \$3500|lapta\ pass\ benefits\ worth\ \$3500|lapta\ pass\ benefit\ up\ to\ \$3500|lapta\ pass\ benefits\ up\ to\ \$3500|lapta\ pass\ benefit\ \$625|lapta\ pass\ benefits\ \$625|lapta\ pass\ benefit\ \$675|lapta\ pass\ benefits\ \$675|lapta\ pass\ benefit\ for\ stepparents|lapta\ pass\ benefits\ for\ stepparents|lapta\ pass\ benefit\ for\ stepmothers|lapta\ pass\ benefits\ for\ stepmothers|lapta\ pass\ benefit\ for\ stepfathers|lapta\ pass\ benefits\ for\ stepfathers|lapta\ pass\ benefit\ for\ godparents|lapta\ pass\ benefits\ for\ godparents|lapta\ pass\ benefit\ for\ godmothers|lapta\ pass\ benefits\ for\ godmothers|lapta\ pass\ benefit\ for\ godfathers|lapta\ pass\ benefits\ for\ godfathers|lapta\ pass\ benefit\ for\ boyfriends|lapta\ pass\ benefits\ for\ boyfriends|lapta\ pass\ benefit\ for\ girlfriends|lapta\ pass\ benefits\ for\ girlfriends|lapta\ pass\ benefit\ marketplace|lapta\ pass\ benefits\ marketplace|lapta\ pass\ benefit\ store|lapta\ pass\ benefits\ store|lapta\ pass\ benefit\ shop|lapta\ pass\ benefits\ shop|lapta\ pass\ benefit\ catalog|lapta\ pass\ benefits\ catalog|lapta\ pass\ benefit\ catalogue|lapta\ pass\ benefits\ catalogue|lapta\ pass\ benefit\ directory|lapta\ pass\ benefits\ directory|lapta\ pass\ benefit\ guide|lapta\ pass\ benefits\ guide|lapta\ pass\ benefit\ handbook|lapta\ pass\ benefits\ handbook|lapta\ pass\ benefit\ every\ other\ month|lapta\ pass\ benefits\ every\ other\ month|lapta\ pass\ benefit\ every\ other\ year|lapta\ pass\ benefits\ every\ other\ year|lapta\ pass\ benefit\ every\ other\ week|lapta\ pass\ benefits\ every\ other\ week|lapta\ pass\ benefit\ twice\ weekly|lapta\ pass\ benefits\ twice\ weekly|lapta\ pass\ benefit\ twice\ monthly|lapta\ pass\ benefits\ twice\ monthly|lapta\ pass\ benefit\ twice\ yearly|lapta\ pass\ benefits\ twice\ yearly|lapta\ pass\ benefit\ once\ weekly|lapta\ pass\ benefits\ once\ weekly|lapta\ pass\ benefits\.\.\.|"lapta\ pass\ benefit"|"lapta\ pass\ benefits"|'lapta\ pass\ benefit'|'lapta\ pass\ benefits'|“lapta\ pass\ benefit”|“lapta\ pass\ benefits”|‘lapta\ pass\ benefit’|‘lapta\ pass\ benefits’|\[lapta\ pass\ benefit\]|\[lapta\ pass\ benefits\]|\{lapta\ pass\ benefit\}|\{lapta\ pass\ benefits\}|«lapta\ pass\ benefit»|«lapta\ pass\ benefits»|\(lapta\ pass\ benefit|\(lapta\ pass\ benefits|\[lapta\ pass\ benefit|\[lapta\ pass\ benefits|lapta​\ pass\ benefit|lapta​\ pass\ benefits|lapta\ pass\ bene​fit|lapta\ pass\ bene​fits|lapta‌\ pass\ benefit|lapta‌\ pass\ benefits|lapta\ pass\ bene‌fit|lapta\ pass\ bene‌fits|lapta‍\ pass\ benefit|lapta‍\ pass\ benefits|lapta\ pass\ bene‍fit|lapta\ pass\ bene‍fits|lapta­\ pass\ benefit|lapta­\ pass\ benefits|lapta\ pass\ bene­fit|lapta\ pass\ bene­fits|lapta⁠\ pass\ benefit|lapta⁠\ pass\ benefits|lapta\ pass\ bene⁠fit|lapta\ pass\ bene⁠fits|lapta﻿\ pass\ benefit|lapta﻿\ pass\ benefits|lapta\ pass\ bene﻿fit|lapta\ pass\ bene﻿fits|lapta\ pass\ benefit\ \&\ perks|lapta\ pass\ benefits\ \&\ perks|lapta\ pass\ benefit\ \+\ perks|lapta\ pass\ benefits\ \+\ perks|lapta\ pass\ benefit\ \&\ benefits|lapta\ pass\ benefits\ \&\ benefits|lapta\ pass\ benefit\ \+\ benefits|lapta\ pass\ benefits\ \+\ benefits|lapta\ pass\ benefit\ \&\ extras|lapta\ pass\ benefits\ \&\ extras|lapta\ pass\ benefit\ \+\ extras|lapta\ pass\ benefits\ \+\ extras|plus\ lapta\ pass\ benefit|plus\ lapta\ pass\ benefits|plus\ lapta\ pass\ benefit\ program|plus\ lapta\ pass\ benefits\ program|also\ lapta\ pass\ benefit|also\ lapta\ pass\ benefits|also\ lapta\ pass\ benefit\ program|also\ lapta\ pass\ benefits\ program|our\ lapta\ pass\ benefit\ scheme|our\ lapta\ pass\ benefits\ scheme|our\ lapta\ pass\ benefit\ perk|our\ lapta\ pass\ benefits\ perk|your\ lapta\ pass\ benefits\ program|your\ lapta\ pass\ benefits\ plan|your\ lapta\ pass\ benefit\ package|your\ lapta\ pass\ benefits\ package|your\ lapta\ pass\ benefit\ scheme|your\ lapta\ pass\ benefits\ scheme|your\ lapta\ pass\ benefit\ perk|your\ lapta\ pass\ benefits\ perk|the\ lapta\ pass\ benefits\ program|the\ lapta\ pass\ benefits\ scheme|the\ lapta\ pass\ benefits\ perk|a\ lapta\ pass\ benefits\ scheme|a\ lapta\ pass\ benefits\ perk|free\ lapta\ pass\ benefit\ package|free\ lapta\ pass\ benefits\ package|free\ lapta\ pass\ benefit\ scheme|free\ lapta\ pass\ benefits\ scheme|free\ lapta\ pass\ benefit\ perk|free\ lapta\ pass\ benefits\ perk|staff\ lapta\ pass\ benefits\ program|staff\ lapta\ pass\ benefit\ plan|staff\ lapta\ pass\ benefits\ plan|staff\ lapta\ pass\ benefit\ package|staff\ lapta\ pass\ benefits\ package|staff\ lapta\ pass\ benefit\ scheme|staff\ lapta\ pass\ benefits\ scheme|staff\ lapta\ pass\ benefit\ perk|staff\ lapta\ pass\ benefits\ perk|employee\ lapta\ pass\ benefits\ plan|employee\ lapta\ pass\ benefit\ package|employee\ lapta\ pass\ benefits\ package|employee\ lapta\ pass\ benefit\ scheme|employee\ lapta\ pass\ benefits\ scheme|employee\ lapta\ pass\ benefit\ perk|employee\ lapta\ pass\ benefits\ perk|monthly\ lapta\ pass\ benefit\ scheme|monthly\ lapta\ pass\ benefits\ scheme|monthly\ lapta\ pass\ benefit\ perk|monthly\ lapta\ pass\ benefits\ perk|annual\ lapta\ pass\ benefits\ program|annual\ lapta\ pass\ benefits\ plan|annual\ lapta\ pass\ benefits\ package|annual\ lapta\ pass\ benefit\ scheme|annual\ lapta\ pass\ benefits\ scheme|annual\ lapta\ pass\ benefit\ perk|annual\ lapta\ pass\ benefits\ perk|generous\ lapta\ pass\ benefits\ plan|generous\ lapta\ pass\ benefits\ package|generous\ lapta\ pass\ benefit\ scheme|generous\ lapta\ pass\ benefits\ scheme|generous\ lapta\ pass\ benefit\ perk|generous\ lapta\ pass\ benefits\ perk|paid\ lapta\ pass\ benefit\ program|paid\ lapta\ pass\ benefits\ program|paid\ lapta\ pass\ benefit\ plan|paid\ lapta\ pass\ benefits\ plan|paid\ lapta\ pass\ benefit\ package|paid\ lapta\ pass\ benefits\ package|paid\ lapta\ pass\ benefit\ scheme|paid\ lapta\ pass\ benefits\ scheme|paid\ lapta\ pass\ benefit\ perk|paid\ lapta\ pass\ benefits\ perk|includes\ lapta\ pass\ benefits\ program|includes\ lapta\ pass\ benefit\ plan|includes\ lapta\ pass\ benefits\ plan|includes\ lapta\ pass\ benefit\ package|includes\ lapta\ pass\ benefits\ package|includes\ lapta\ pass\ benefit\ scheme|includes\ lapta\ pass\ benefits\ scheme|includes\ lapta\ pass\ benefit\ perk|includes\ lapta\ pass\ benefits\ perk|with\ lapta\ pass\ benefit\ program|with\ lapta\ pass\ benefits\ program|with\ lapta\ pass\ benefit\ plan|with\ lapta\ pass\ benefits\ plan|with\ lapta\ pass\ benefit\ package|with\ lapta\ pass\ benefits\ package|with\ lapta\ pass\ benefit\ scheme|with\ lapta\ pass\ benefits\ scheme|with\ lapta\ pass\ benefit\ perk|with\ lapta\ pass\ benefits\ perk|lapta\ pass\ benefit\ for\ fiances|lapta\ pass\ benefits\ for\ fiances|lapta\ pass\ benefit\ for\ fiancees|lapta\ pass\ benefits\ for\ fiancees|lapta\ pass\ benefit\ for\ roommates|lapta\ pass\ benefits\ for\ roommates|lapta\ pass\ benefit\ for\ housemates|lapta\ pass\ benefits\ for\ housemates|lapta\ pass\ benefit\ for\ neighbors|lapta\ pass\ benefits\ for\ neighbors|lapta\ pass\ benefit\ for\ neighbours|lapta\ pass\ benefits\ for\ neighbours|lapta\ pass\ benefit\ for\ guests|lapta\ pass\ benefits\ for\ guests|lapta\ pass\ benefit\ for\ visitors|lapta\ pass\ benefits\ for\ visitors|lapta\ pass\ benefit\ lounge|lapta\ pass\ benefits\ lounge|lapta\ pass\ benefit\ room|lapta\ pass\ benefits\ room|lapta\ pass\ benefit\ space|lapta\ pass\ benefits\ space|lapta\ pass\ benefit\ area|lapta\ pass\ benefits\ area|lapta\ pass\ benefit\ zone|lapta\ pass\ benefits\ zone|lapta\ pass\ benefit\ corner|lapta\ pass\ benefits\ corner|lapta\ pass\ benefit\ hub|lapta\ pass\ benefits\ hub|lapta\ pass\ benefit\ club|lapta\ pass\ benefits\ club|lapta\ pass\ benefit\ \$4000|lapta\ pass\ benefits\ \$4000|lapta\ pass\ benefit\ worth\ \$4000|lapta\ pass\ benefits\ worth\ \$4000|lapta\ pass\ benefit\ up\ to\ \$4000|lapta\ pass\ benefits\ up\ to\ \$4000|lapta\ pass\ benefit\ \$725|lapta\ pass\ benefits\ \$725|lapta\ pass\ benefit\ \$775|lapta\ pass\ benefits\ \$775|lapta\ pass\ benefit\ every\ fortnight|lapta\ pass\ benefits\ every\ fortnight|lapta\ pass\ benefit\ fortnightly|lapta\ pass\ benefits\ fortnightly|lapta\ pass\ benefit\ biweekly|lapta\ pass\ benefits\ biweekly|lapta\ pass\ benefit\ every\ two\ weeks|lapta\ pass\ benefits\ every\ two\ weeks|lapta\ pass\ benefit\ every\ two\ months|lapta\ pass\ benefits\ every\ two\ months|lapta\ pass\ benefit\~|lapta\ pass\ benefits\~|lapta\ pass\ benefit\*|lapta\ pass\ benefits\*|lapta\ pass\ benefit\ for\ landlords|lapta\ pass\ benefits\ for\ landlords|lapta\ pass\ benefit\ for\ landladies|lapta\ pass\ benefits\ for\ landladies|lapta\ pass\ benefit\ for\ tenants|lapta\ pass\ benefits\ for\ tenants|lapta\ pass\ benefit\ for\ renters|lapta\ pass\ benefits\ for\ renters|lapta\ pass\ benefit\ for\ homeowners|lapta\ pass\ benefits\ for\ homeowners|lapta\ pass\ benefit\ for\ residents|lapta\ pass\ benefits\ for\ residents|lapta\ pass\ benefit\ for\ occupants|lapta\ pass\ benefits\ for\ occupants|lapta\ pass\ benefit\ for\ dwellers|lapta\ pass\ benefits\ for\ dwellers|lapta\ pass\ benefit\ for\ lodgers|lapta\ pass\ benefits\ for\ lodgers|lapta\ pass\ benefit\ for\ boarders|lapta\ pass\ benefits\ for\ boarders|lapta\ pass\ benefit\ arena|lapta\ pass\ benefits\ arena|lapta\ pass\ benefit\ stadium|lapta\ pass\ benefits\ stadium|lapta\ pass\ benefit\ venue|lapta\ pass\ benefits\ venue|lapta\ pass\ benefit\ campus|lapta\ pass\ benefits\ campus|lapta\ pass\ benefit\ facility|lapta\ pass\ benefits\ facility|lapta\ pass\ benefit\ complex|lapta\ pass\ benefits\ complex|lapta\ pass\ benefit\ pavilion|lapta\ pass\ benefits\ pavilion|lapta\ pass\ benefit\ terrace|lapta\ pass\ benefits\ terrace|lapta\ pass\ benefit\ balcony|lapta\ pass\ benefits\ balcony|lapta\ pass\ benefit\ deck|lapta\ pass\ benefits\ deck|lapta\ pass\ benefit\ patio|lapta\ pass\ benefits\ patio|lapta\ pass\ benefit\ \$4500|lapta\ pass\ benefits\ \$4500|lapta\ pass\ benefit\ worth\ \$4500|lapta\ pass\ benefits\ worth\ \$4500|lapta\ pass\ benefit\ up\ to\ \$4500|lapta\ pass\ benefits\ up\ to\ \$4500|lapta\ pass\ benefit\ \$825|lapta\ pass\ benefits\ \$825|lapta\ pass\ benefit\ \$875|lapta\ pass\ benefits\ \$875|lapta\ pass\ benefit\ each\ quarter|lapta\ pass\ benefits\ each\ quarter|lapta\ pass\ benefit\ per\ quarter|lapta\ pass\ benefits\ per\ quarter|lapta\ pass\ benefit\ every\ semester|lapta\ pass\ benefits\ every\ semester|lapta\ pass\ benefit\ each\ semester|lapta\ pass\ benefits\ each\ semester|lapta\ pass\ benefit\ per\ semester|lapta\ pass\ benefits\ per\ semester|lapta\ pass\ benefit\ every\ trimester|lapta\ pass\ benefits\ every\ trimester|lapta\ pass\ benefit\^|lapta\ pass\ benefits\^|lapta\ pass\ benefit\#|lapta\ pass\ benefits\#|lapta\ pass\ benefit@|lapta\ pass\ benefits@|•lapta\ pass\ benefit|•lapta\ pass\ benefits|\*\ lapta\ pass\ benefit|\*\ lapta\ pass\ benefits|>\ lapta\ pass\ benefit|>\ lapta\ pass\ benefits|—\ lapta\ pass\ benefit|—\ lapta\ pass\ benefits|–\ lapta\ pass\ benefit|–\ lapta\ pass\ benefits|enjoy\ lapta\ pass\ benefit|enjoy\ lapta\ pass\ benefits|enjoy\ lapta\ pass\ benefit\ program|enjoy\ lapta\ pass\ benefits\ program|get\ lapta\ pass\ benefit|get\ lapta\ pass\ benefits|get\ lapta\ pass\ benefit\ program|get\ lapta\ pass\ benefits\ program|receive\ lapta\ pass\ benefit|receive\ lapta\ pass\ benefits|receive\ lapta\ pass\ benefit\ program|receive\ lapta\ pass\ benefits\ program|offering\ lapta\ pass\ benefit|offering\ lapta\ pass\ benefits|offering\ lapta\ pass\ benefit\ program|offering\ lapta\ pass\ benefits\ program|providing\ lapta\ pass\ benefit|providing\ lapta\ pass\ benefits|providing\ lapta\ pass\ benefit\ program|providing\ lapta\ pass\ benefits\ program|featuring\ lapta\ pass\ benefit|featuring\ lapta\ pass\ benefits|featuring\ lapta\ pass\ benefit\ program|featuring\ lapta\ pass\ benefits\ program|lapta\ pass\ benefit\ \&\ rewards|lapta\ pass\ benefits\ \&\ rewards|lapta\ pass\ benefit\ \+\ rewards|lapta\ pass\ benefits\ \+\ rewards|lapta\ pass\ benefit\ \&\ savings|lapta\ pass\ benefits\ \&\ savings|lapta\ pass\ benefit\ \+\ savings|lapta\ pass\ benefits\ \+\ savings|lapta\ pass\ benefit\ \&\ discounts|lapta\ pass\ benefits\ \&\ discounts|lapta\ pass\ benefit\ \+\ discounts|lapta\ pass\ benefits\ \+\ discounts|‹lapta\ pass\ benefit›|‹lapta\ pass\ benefits›|„lapta\ pass\ benefit“|„lapta\ pass\ benefits“|〈lapta\ pass\ benefit〉|〈lapta\ pass\ benefits〉|​lapta\ pass\ benefit|​lapta\ pass\ benefits|lapta\ pass\ benefit​|lapta\ pass\ benefits​|⁠lapta\ pass\ benefit|⁠lapta\ pass\ benefits|lapta\ pass\ benefit⁠|lapta\ pass\ benefits⁠|﻿lapta\ pass\ benefit|﻿lapta\ pass\ benefits|lapta\ pass\ benefit﻿|lapta\ pass\ benefits﻿|great\ lapta\ pass\ benefit|great\ lapta\ pass\ benefits|great\ lapta\ pass\ benefit\ program|discounted\ lapta\ pass\ benefit|discounted\ lapta\ pass\ benefits|discounted\ lapta\ pass\ benefit\ program|employer\-paid\ lapta\ pass\ benefit|employer\-paid\ lapta\ pass\ benefits|employer\-paid\ lapta\ pass\ benefit\ program|company\-paid\ lapta\ pass\ benefit|company\-paid\ lapta\ pass\ benefits|company\-paid\ lapta\ pass\ benefit\ program|exclusive\ lapta\ pass\ benefit|exclusive\ lapta\ pass\ benefits|exclusive\ lapta\ pass\ benefit\ program|premium\ lapta\ pass\ benefit|premium\ lapta\ pass\ benefits|premium\ lapta\ pass\ benefit\ program|lapta\ pass\ benefit\ after\ probation|lapta\ pass\ benefits\ after\ probation|lapta\ pass\ benefit\ for\ part\-time\ employees|lapta\ pass\ benefits\ for\ part\-time\ employees|lapta\ pass\ benefit\ for\ full\-time\ employees|lapta\ pass\ benefits\ for\ full\-time\ employees|lapta\ pass\ benefit\?\?|lapta\ pass\ benefits\?\?|lapta\ pass\ benefits!\?|lapta\ pass\ benefit\ for\ customers|lapta\ pass\ benefits\ for\ customers|lapta\ pass\ benefit\ for\ clients|lapta\ pass\ benefits\ for\ clients|lapta\ pass\ benefits\ for\ members|lapta\ pass\ benefit\ for\ subscribers|lapta\ pass\ benefits\ for\ subscribers|lapta\ pass\ benefit\ for\ patrons|lapta\ pass\ benefits\ for\ patrons|lapta\ pass\ benefit\ for\ shoppers|lapta\ pass\ benefits\ for\ shoppers|lapta\ pass\ benefit\ for\ buyers|lapta\ pass\ benefits\ for\ buyers|lapta\ pass\ benefit\ for\ users|lapta\ pass\ benefits\ for\ users|lapta\ pass\ benefit\ studio|lapta\ pass\ benefits\ studio|lapta\ pass\ benefit\ gymnasium|lapta\ pass\ benefits\ gymnasium|lapta\ pass\ benefit\ courtyard|lapta\ pass\ benefits\ courtyard|lapta\ pass\ benefit\ garden|lapta\ pass\ benefits\ garden|lapta\ pass\ benefit\ rooftop|lapta\ pass\ benefits\ rooftop|lapta\ pass\ benefit\ clubhouse|lapta\ pass\ benefits\ clubhouse|lapta\ pass\ benefit\ lodge|lapta\ pass\ benefits\ lodge|lapta\ pass\ benefit\ resort|lapta\ pass\ benefits\ resort|lapta\ pass\ benefit\ \$5000|lapta\ pass\ benefits\ \$5000|lapta\ pass\ benefit\ worth\ \$5000|lapta\ pass\ benefits\ worth\ \$5000|lapta\ pass\ benefit\ up\ to\ \$5000|lapta\ pass\ benefits\ up\ to\ \$5000|lapta\ pass\ benefit\ \$925|lapta\ pass\ benefits\ \$925|lapta\ pass\ benefit\ \$975|lapta\ pass\ benefits\ \$975|lapta\ pass\ benefit\ per\ annum|lapta\ pass\ benefits\ per\ annum|lapta\ pass\ benefit\ each\ trimester|lapta\ pass\ benefits\ each\ trimester|lapta\ pass\ benefit\ per\ trimester|lapta\ pass\ benefits\ per\ trimester|lapta\ pass\ benefit\ every\ academic\ year|lapta\ pass\ benefits\ every\ academic\ year|lapta\ pass\ benefit\ each\ academic\ year|lapta\ pass\ benefits\ each\ academic\ year|claim\ lapta\ pass\ benefit|claim\ lapta\ pass\ benefits|redeem\ lapta\ pass\ benefit|redeem\ lapta\ pass\ benefits|unlock\ lapta\ pass\ benefit|unlock\ lapta\ pass\ benefits|access\ lapta\ pass\ benefit|access\ lapta\ pass\ benefits|explore\ lapta\ pass\ benefit|explore\ lapta\ pass\ benefits|discover\ lapta\ pass\ benefit|discover\ lapta\ pass\ benefits|lapta\ pass\ benefit\ \&\ bonuses|lapta\ pass\ benefits\ \&\ bonuses|lapta\ pass\ benefit\ \+\ bonuses|lapta\ pass\ benefits\ \+\ bonuses|lapta\ pass\ benefit\ \&\ offers|lapta\ pass\ benefits\ \&\ offers|lapta\ pass\ benefit\ \+\ offers|lapta\ pass\ benefits\ \+\ offers|lapta\ pass\ benefit\ \&\ deals|lapta\ pass\ benefits\ \&\ deals|lapta\ pass\ benefit\ \+\ deals|lapta\ pass\ benefits\ \+\ deals|《lapta\ pass\ benefit》|《lapta\ pass\ benefits》|「lapta\ pass\ benefit」|「lapta\ pass\ benefits」|【lapta\ pass\ benefit】|【lapta\ pass\ benefits】|lapta\ pass\ benefit%|lapta\ pass\ benefits%|amazing\ lapta\ pass\ benefit|amazing\ lapta\ pass\ benefits|amazing\ lapta\ pass\ benefit\ program|wonderful\ lapta\ pass\ benefit|wonderful\ lapta\ pass\ benefits|wonderful\ lapta\ pass\ benefit\ program|outstanding\ lapta\ pass\ benefit|outstanding\ lapta\ pass\ benefits|outstanding\ lapta\ pass\ benefit\ program|exceptional\ lapta\ pass\ benefit|exceptional\ lapta\ pass\ benefits|exceptional\ lapta\ pass\ benefit\ program|special\ lapta\ pass\ benefit|special\ lapta\ pass\ benefits|special\ lapta\ pass\ benefit\ program|unique\ lapta\ pass\ benefit|unique\ lapta\ pass\ benefits|unique\ lapta\ pass\ benefit\ program|\$200\ lapta\ pass\ benefit|\$200\ lapta\ pass\ benefits|\$500\ lapta\ pass\ benefit|\$500\ lapta\ pass\ benefits|lapta\ pass\ benefit\ up\ to\ \$500|lapta\ pass\ benefits\ up\ to\ \$500|lapta\ pass\ benefit\ on\ fridays|lapta\ pass\ benefits\ on\ fridays|lapta\ pass\ benefit\ on\ weekends|lapta\ pass\ benefits\ on\ weekends|lapta\ pass\ benefit\ every\ friday|lapta\ pass\ benefit\ each\ friday|lapta\ pass\ benefit\ for\ athletes|lapta\ pass\ benefits\ for\ athletes|lapta\ pass\ benefit\ for\ players|lapta\ pass\ benefits\ for\ players|lapta\ pass\ benefit\ for\ coaches|lapta\ pass\ benefits\ for\ coaches|lapta\ pass\ benefit\ for\ referees|lapta\ pass\ benefits\ for\ referees|lapta\ pass\ benefit\ for\ spectators|lapta\ pass\ benefits\ for\ spectators|lapta\ pass\ benefit\ for\ fans|lapta\ pass\ benefits\ for\ fans|lapta\ pass\ benefit\ for\ supporters|lapta\ pass\ benefits\ for\ supporters|lapta\ pass\ benefit\ field|lapta\ pass\ benefits\ field|lapta\ pass\ benefit\ court|lapta\ pass\ benefits\ court|lapta\ pass\ benefit\ pitch|lapta\ pass\ benefits\ pitch|lapta\ pass\ benefit\ rink|lapta\ pass\ benefits\ rink|lapta\ pass\ benefit\ pool|lapta\ pass\ benefits\ pool|lapta\ pass\ benefit\ track|lapta\ pass\ benefits\ track|lapta\ pass\ benefit\ trail|lapta\ pass\ benefits\ trail|lapta\ pass\ benefit\ beach|lapta\ pass\ benefits\ beach|lapta\ pass\ benefit\ \$5500|lapta\ pass\ benefits\ \$5500|lapta\ pass\ benefit\ worth\ \$5500|lapta\ pass\ benefits\ worth\ \$5500|lapta\ pass\ benefit\ up\ to\ \$5500|lapta\ pass\ benefits\ up\ to\ \$5500|lapta\ pass\ benefit\ \$1025|lapta\ pass\ benefits\ \$1025|lapta\ pass\ benefit\ \$1075|lapta\ pass\ benefits\ \$1075|lapta\ pass\ benefit\ each\ season|lapta\ pass\ benefits\ each\ season|lapta\ pass\ benefit\ per\ season|lapta\ pass\ benefits\ per\ season|lapta\ pass\ benefit\ every\ term|lapta\ pass\ benefits\ every\ term|lapta\ pass\ benefit\ each\ term|lapta\ pass\ benefits\ each\ term|lapta\ pass\ benefit\ per\ term|lapta\ pass\ benefits\ per\ term|join\ lapta\ pass\ benefit|join\ lapta\ pass\ benefits|try\ lapta\ pass\ benefit|try\ lapta\ pass\ benefits|book\ lapta\ pass\ benefit|book\ lapta\ pass\ benefits|reserve\ lapta\ pass\ benefit|reserve\ lapta\ pass\ benefits|schedule\ lapta\ pass\ benefit|schedule\ lapta\ pass\ benefits|attend\ lapta\ pass\ benefit|attend\ lapta\ pass\ benefits|lapta\ pass\ benefit\ \&\ prizes|lapta\ pass\ benefits\ \&\ prizes|lapta\ pass\ benefit\ \+\ prizes|lapta\ pass\ benefits\ \+\ prizes|lapta\ pass\ benefit\ \&\ gifts|lapta\ pass\ benefits\ \&\ gifts|lapta\ pass\ benefit\ \+\ gifts|lapta\ pass\ benefits\ \+\ gifts|lapta\ pass\ benefit\ \&\ treats|lapta\ pass\ benefits\ \&\ treats|lapta\ pass\ benefit\ \+\ treats|lapta\ pass\ benefits\ \+\ treats|〔lapta\ pass\ benefit〕|〔lapta\ pass\ benefits〕|『lapta\ pass\ benefit』|『lapta\ pass\ benefits』|lapta\ pass\ benefit_|lapta\ pass\ benefits_|lapta\ pass\ benefit>|lapta\ pass\ benefits>|our\ weekly\ lapta\ pass\ benefit|our\ weekly\ lapta\ pass\ benefits|our\ monthly\ lapta\ pass\ benefit|our\ monthly\ lapta\ pass\ benefits|lapta\ pass\ benefits\ of\ \$75|weekly\ lapta\ pass\ benefits\ package|lapta\ pass\ benefit\ for\ casual\ staff|lapta\ pass\ benefits\ for\ casual\ staff|lapta\ pass\ benefit\ for\ agency\ staff|lapta\ pass\ benefits\ for\ agency\ staff|lapta\ pass\ benefit\ for\ associates|lapta\ pass\ benefits\ for\ associates|lapta\ pass\ benefit\ for\ consultants|lapta\ pass\ benefits\ for\ consultants|lapta\ pass\ benefit\ for\ bar\ staff|lapta\ pass\ benefits\ for\ bar\ staff|lapta\ pass\ benefit\ for\ leadership|lapta\ pass\ benefits\ for\ leadership|lapta\ pass\ benefit\ for\ supervisors|lapta\ pass\ benefits\ for\ supervisors|lapta\ pass\ benefit\ of\ 200\ dollars|lapta\ pass\ benefits\ of\ 200\ dollars|lapta\ pass\ benefit\ for\ employees\ only|lapta\ pass\ benefits\ for\ employees\ only|lapta\ pass\ benefit\ up\ to\ \$50|lapta\ pass\ benefits\ up\ to\ \$50|lapta\ pass\ benefit\ \$50|lapta\ pass\ benefits\ \$50|lapta\ pass\ benefit\ \-\ free|lapta\ pass\ benefits\ \-\ free|lapta\ pass\ benefit\ starting\ now|lapta\ pass\ benefits\ starting\ now|unlimited\ lapta\ pass\ benefit|unlimited\ lapta\ pass\ benefits|unlimited\ lapta\ pass\ benefit\ program|full\ lapta\ pass\ benefit|full\ lapta\ pass\ benefits|full\ lapta\ pass\ benefit\ program|comprehensive\ lapta\ pass\ benefit|comprehensive\ lapta\ pass\ benefits|comprehensive\ lapta\ pass\ benefit\ program|onsite\ lapta\ pass\ benefit|onsite\ lapta\ pass\ benefits|onsite\ lapta\ pass\ benefit\ program|on\-site\ lapta\ pass\ benefit|on\-site\ lapta\ pass\ benefits|on\-site\ lapta\ pass\ benefit\ program|lapta\ pass\ benefit\ programme|lapta\ pass\ benefits\ programme|lapta\ pass\ benefit\ programmes|lapta\ pass\ benefit\ \(annual\)|lapta\ pass\ benefits\ \(annual\)|lapta\ pass\ benefit\ covered|lapta\ pass\ benefits\ covered|lapta\ pass\ benefit\ upon\ joining|lapta\ pass\ benefits\ upon\ joining|lapta\ pass\ benefit\ on\ joining|lapta\ pass\ benefit\ when\ you\ join|lapta\ pass\ benefit\ program:|lapta\ pass\ benefit\ program\?|lapta\ pass\ benefits\ program:|\*\*lapta\ pass\ benefit\ program\*\*|\*lapta\ pass\ benefit\ program\*|lapta\ pass\ benefit\ deals|lapta\ pass\ benefit\ offers|lapta\ pass\ benefits\ deals|lapta\ pass\ benefits\ offers|lapta\ pass\ benefit\ included\?|lapta\ pass\ benefits\ included\?|lapta\ passes\ benefit|lapta\ passes\ benefits|lapta\ pass\ benefit\ guaranteed|lapta\ pass\ benefits\ guaranteed|lapta\ pass\ benefit\ on\ us|lapta\ pass\ benefits\ on\ us|lapta\ pass\ benefit\ too|lapta\ pass\ benefits\ too|lapta\ pass\ benefit\ in\ pay|lapta\ pass\ benefits\ in\ pay|lapta\ pass\ benefit\ \(level\ 2\)|lapta\ pass\ benefits\ \(level\ 2\)|lapta\ pass\ benefit\ level\ 2|lapta\ pass\ benefits\ level\ 2|lapta\ pass\ benefit\ \(level\ 3\)|lapta\ pass\ benefit\ level\ 3|lapta\ pass\ benefit\ \(optional\)|lapta\ pass\ benefits\ \(optional\)|lapta\ pass\ benefit\ \(voluntary\)|lapta\ pass\ benefits\ \(voluntary\)|lapta\ pass\ benefit\ \(elective\)|lapta\ pass\ benefits\ \(elective\)|lapta\ pass\ benefit\ \(extra\)|lapta\ pass\ benefits\ \(extra\)|lapta\ pass\ benefit\ \(bonus\)|lapta\ pass\ benefits\ \(bonus\)|lapta\ pass\ benefit\ \(additional\)|lapta\ pass\ benefits\ \(additional\)|lapta\ pass\ benefit\ \(available\)|lapta\ pass\ benefits\ \(available\)|lapta\ pass\ benefit\ \(offered\)|lapta\ pass\ benefits\ \(offered\)|lapta\ pass\ benefit\ \(provided\)|lapta\ pass\ benefits\ \(provided\)|lapta\ pass\ benefit\ \(complimentary\)|lapta\ pass\ benefits\ \(complimentary\)|lapta\ pass\ benefit\ \(free\ of\ charge\)|lapta\ pass\ benefits\ \(free\ of\ charge\)|lapta\ pass\ benefit\ \(at\ no\ cost\)|lapta\ pass\ benefits\ \(at\ no\ cost\)|lapta\ pass\ benefit\ \(where\ applicable\)|lapta\ pass\ benefits\ \(where\ applicable\)|lapta\ pass\ benefit\ \(subject\ to\ availability\)|lapta\ pass\ benefits\ \(subject\ to\ availability\)|lapta\ pass\ benefit\ \(terms\ apply\)|lapta\ pass\ benefits\ \(terms\ apply\)|lapta\ pass\ benefit\ optional|lapta\ pass\ benefits\ optional|optional\ lapta\ pass\ benefit|optional\ lapta\ pass\ benefits|lapta\ pass\ optional\ benefit|lapta\ pass\ optional\ benefits|lapta\ pass\ benefit\ as\ an\ extra|lapta\ pass\ benefits\ as\ an\ extra|lapta\ pass\ benefit\ as\ a\ bonus|lapta\ pass\ benefits\ as\ a\ bonus|lapta\ pass\ benefit\ where\ applicable|lapta\ pass\ benefits\ where\ applicable|lapta\ pass\ benefit\ subject\ to\ availability|lapta\ pass\ benefits\ subject\ to\ availability|lapta\ pass\ benefit\ terms\ apply|lapta\ pass\ benefits\ terms\ apply|lapta\ pass\ benefit\ at\ no\ extra\ cost|lapta\ pass\ benefits\ at\ no\ extra\ cost|lapta\ pass\ benefit\ free\ of\ charge|lapta\ pass\ benefits\ free\ of\ charge|lapta\ pass\ benefit\ at\ no\ charge|lapta\ pass\ benefits\ at\ no\ charge|lapta\ pass\ benefit\ as\ part\ of\ compensation|lapta\ pass\ benefits\ as\ part\ of\ compensation|lapta\ pass\ benefit\ available\ now|lapta\ pass\ benefits\ available\ now|lapta\ pass\ benefit\ to\ employees|lapta\ pass\ benefits\ to\ employees|lapta\ pass\ benefit\ offering|lapta\ pass\ benefits\ offering|lapta\ pass\ benefit\ as\ well|lapta\ pass\ benefits\ as\ well|lapta\ pass\ benefit\ daily|lapta\ pass\ benefits\ daily|lapta\ pass\ benefit\ at\ work|lapta\ pass\ benefits\ at\ work|lapta\ pass\ benefit\ on\ site|lapta\ pass\ benefits\ on\ site|lapta\ pass\ benefit\ program\ at\ work|lapta\ pass\ benefit\ program\ on\ site|lapta\ pass\ benefit—included|lapta\ pass\ benefits—included|lapta\ pass\ benefit\ \&\ program|lapta\ pass\ benefits\ \&\ program|lapta\ pass\ benefit\ \(no\ cost\)|lapta\ pass\ benefits\ \(no\ cost\)|lapta\ pass\ benefit\ for\ the\ season|lapta\ pass\ benefits\ for\ the\ season|lapta\ pass\ benefit\ annual|lapta\ pass\ benefits\ annual|eligible\ for\ lapta\ pass\ benefit|eligible\ for\ lapta\ pass\ benefits|lapta\ pass\ benefit\ eligible|lapta\ pass\ benefits\ eligible|free\ lapta\ pass\ benefit\ \(optional\)|free\ lapta\ pass\ benefits\ \(optional\)|lapta\ pass\ benefit\ \(perk\)|lapta\ pass\ benefits\ \(perk\)|lapta\ pass\ benefit\ \(yearly\)|lapta\ pass\ benefits\ \(yearly\)|lapta\ pass\ benefit\ \(seasonal\)|lapta\ pass\ benefits\ \(seasonal\)|lapta\ pass\ benefit\ \(unlimited\)|lapta\ pass\ benefits\ \(unlimited\)|lapta\ pass\ benefit\ \(for\ all\)|lapta\ pass\ benefits\ \(for\ all\)|lapta\ pass\ benefit\ \(season\)|lapta\ pass\ benefits\ \(season\)|lapta\ pass\ benefit\ for\ cousin|lapta\ pass\ benefits\ for\ cousin|lapta\ pass\ benefit\ for\ son|lapta\ pass\ benefits\ for\ son|lapta\ pass\ benefit\ for\ daughter|lapta\ pass\ benefits\ for\ daughter|lapta\ pass\ benefit\ for\ brother|lapta\ pass\ benefits\ for\ brother|lapta\ pass\ benefit\ for\ sister|lapta\ pass\ benefits\ for\ sister|lapta\ pass\ benefit\ for\ husband|lapta\ pass\ benefits\ for\ husband|lapta\ pass\ benefit\ for\ wife|lapta\ pass\ benefits\ for\ wife|lapta\ pass\ benefit\ for\ niece|lapta\ pass\ benefits\ for\ niece|lapta\ pass\ benefit\ for\ nephew|lapta\ pass\ benefits\ for\ nephew|lapta\ pass\ benefit\ for\ uncle|lapta\ pass\ benefits\ for\ uncle|lapta\ pass\ benefit\ for\ aunt|lapta\ pass\ benefits\ for\ aunt|lapta\ pass\ benefit\ for\ grandchild|lapta\ pass\ benefits\ for\ grandchild|lapta\ pass\ benefit\ for\ sibling|lapta\ pass\ benefits\ for\ sibling|lapta\ pass\ benefit\ for\ parent|lapta\ pass\ benefits\ for\ parent|lapta\ pass\ benefit\ for\ mother|lapta\ pass\ benefits\ for\ mother|lapta\ pass\ benefit\ for\ father|lapta\ pass\ benefits\ for\ father|lapta\ pass\ benefit\ for\ child|lapta\ pass\ benefits\ for\ child|lapta\ pass\ benefit\ for\ spouse|lapta\ pass\ benefits\ for\ spouse|lapta\ pass\ benefit\ for\ partner|lapta\ pass\ benefits\ for\ partner|lapta\ pass\ benefit\ for\ dependent|lapta\ pass\ benefits\ for\ dependent|lapta\ pass\ benefit\ for\ retiree|lapta\ pass\ benefits\ for\ retiree|lapta\ pass\ benefit\ for\ veteran|lapta\ pass\ benefits\ for\ veteran|lapta\ pass\ benefit\ for\ senior|lapta\ pass\ benefits\ for\ senior|lapta\ pass\ benefit\ for\ grandparent|lapta\ pass\ benefits\ for\ grandparent|lapta\ pass\ benefit\ for\ toddler|lapta\ pass\ benefits\ for\ toddler|lapta\ pass\ benefit\ for\ infant|lapta\ pass\ benefits\ for\ infant|lapta\ pass\ benefit\ for\ baby|lapta\ pass\ benefits\ for\ baby|lapta\ pass\ benefit\ for\ teen|lapta\ pass\ benefits\ for\ teen|lapta\ pass\ benefit\ for\ teenager|lapta\ pass\ benefits\ for\ teenager|lapta\ pass\ benefit\ for\ adult|lapta\ pass\ benefits\ for\ adult|lapta\ pass\ benefit\ for\ woman|lapta\ pass\ benefits\ for\ woman|lapta\ pass\ benefit\ for\ man|lapta\ pass\ benefits\ for\ man|lapta\ pass\ benefit\ for\ girl|lapta\ pass\ benefits\ for\ girl|lapta\ pass\ benefit\ for\ boy|lapta\ pass\ benefits\ for\ boy|lapta\ pass\ benefit\ for\ your\ family|lapta\ pass\ benefits\ for\ your\ family|lapta\ pass\ benefit\ for\ family|lapta\ pass\ benefits\ for\ family|lapta\ pass\ benefit\ for\ your\ friends|lapta\ pass\ benefits\ for\ your\ friends|lapta\ pass\ benefit\ program\ included|lapta\ pass\ benefits\ program\ included|lapta\ pass\ benefit\ package\ included|lapta\ pass\ benefits\ package\ included|lapta\ pass\ benefit\ plan\ included|lapta\ pass\ benefits\ plan\ included|lapta\ pass\ benefit\ for\ coworkers|lapta\ pass\ benefits\ for\ coworkers|lapta\ pass\ benefit\ for\ co\-workers|lapta\ pass\ benefits\ for\ co\-workers|lapta\ pass\ benefit\ for\ coworker|lapta\ pass\ benefits\ for\ coworker|lapta\ pass\ benefit\ tomorrow|lapta\ pass\ benefits\ tomorrow|lapta\ pass\ benefit\ forever|lapta\ pass\ benefits\ forever|lapta\ pass\ benefit\ plus|lapta\ pass\ benefits\ plus|lapta\ pass\ benefit\ tonight|lapta\ pass\ benefits\ tonight|lapta\ pass\ benefit\ always|lapta\ pass\ benefits\ always|lapta\ pass\ benefit\ gym|lapta\ pass\ benefits\ gym|lapta\ pass\ benefit\ \(gym\)|lapta\ pass\ benefits\ \(gym\)|lapta\ pass\ benefit\ for\ friend|lapta\ pass\ benefits\ for\ friend|lapta\ pass\ benefit\ for\ friends|lapta\ pass\ benefits\ for\ friends|lapta\ pass\ benefit\ for\ grandma|lapta\ pass\ benefits\ for\ grandma|lapta\ pass\ benefit\ for\ grandpa|lapta\ pass\ benefits\ for\ grandpa|lapta\ pass\ benefit\ for\ roommate|lapta\ pass\ benefits\ for\ roommate|lapta\ pass\ benefit\ for\ boyfriend|lapta\ pass\ benefits\ for\ boyfriend|lapta\ pass\ benefit\ for\ girlfriend|lapta\ pass\ benefits\ for\ girlfriend|lapta\ pass\ benefit\ of\ \$650|lapta\ pass\ benefits\ of\ \$650|lapta\ pass\ benefit\ worth\ \$650|lapta\ pass\ benefits\ worth\ \$650|lapta\ pass\ benefit\ up\ to\ \$650|lapta\ pass\ benefits\ up\ to\ \$650|lapta\ pass\ benefit\ \$650|lapta\ pass\ benefits\ \$650|lapta\ pass\ benefit\ of\ \$750|lapta\ pass\ benefits\ of\ \$750|lapta\ pass\ benefit\ worth\ \$750|lapta\ pass\ benefits\ worth\ \$750|lapta\ pass\ benefit\ up\ to\ \$750|lapta\ pass\ benefits\ up\ to\ \$750|lapta\ pass\ benefit\ \$750|lapta\ pass\ benefits\ \$750|lapta\ pass\ benefit\ of\ \$850|lapta\ pass\ benefits\ of\ \$850|lapta\ pass\ benefit\ worth\ \$850|lapta\ pass\ benefits\ worth\ \$850|lapta\ pass\ benefit\ up\ to\ \$850|lapta\ pass\ benefits\ up\ to\ \$850|lapta\ pass\ benefit\ \$850|lapta\ pass\ benefits\ \$850|lapta\ pass\ benefit\ \(pool\)|lapta\ pass\ benefits\ \(pool\)|lapta\ pass\ benefit\ \(court\)|lapta\ pass\ benefits\ \(court\)|lapta\ pass\ benefit\ \(field\)|lapta\ pass\ benefits\ \(field\)|lapta\ pass\ benefit\ \(track\)|lapta\ pass\ benefits\ \(track\)|lapta\ pass\ benefit\ \(rink\)|lapta\ pass\ benefits\ \(rink\)|lapta\ pass\ benefit\ \(studio\)|lapta\ pass\ benefits\ \(studio\)|lapta\ pass\ benefit"|lapta\ pass\ benefits"|lapta\ pass\ benefit'|lapta\ pass\ benefits'|lapta\ pass\ benefit\]|lapta\ pass\ benefits\]|lapta\ pass\ benefit\}|lapta\ pass\ benefits\}|lapta\ pass\ benefit”|lapta\ pass\ benefits”|lapta\ pass\ benefit’|lapta\ pass\ benefits’|lapta\ pass\ benefit»|lapta\ pass\ benefits»|employer\ lapta\ pass\ benefit|employer\ lapta\ pass\ benefits|lapta\ pass\ benefit\ paid|lapta\ pass\ benefits\ paid|lapta\ pass\ benefit\ quarterly|lapta\ pass\ benefits\ quarterly|lapta\ pass\ benefit\ 2x\ a\ month|lapta\ pass\ benefits\ 2x\ a\ month|lapta\ pass\ benefit\ 2x\ per\ month|lapta\ pass\ benefits\ 2x\ per\ month|lapta\ pass\ benefit\ 2x\ monthly|lapta\ pass\ benefits\ 2x\ monthly|\-\ lapta\ pass\ benefit|\-\ lapta\ pass\ benefits|•\ lapta\ pass\ benefit|•\ lapta\ pass\ benefits|·\ lapta\ pass\ benefit|·\ lapta\ pass\ benefits|lapta\ pass\ benefit\ —|lapta\ pass\ benefits\ —|lapta\ pass\ benefit\ •|lapta\ pass\ benefits\ •|lapta\ pass\ benefit\ \(sauna\)|lapta\ pass\ benefits\ \(sauna\)|lapta\ pass\ benefit\ \(spa\)|lapta\ pass\ benefits\ \(spa\)|lapta\ pass\ benefit\ sauna|lapta\ pass\ benefits\ sauna|lapta\ pass\ benefit\ for\ pets|lapta\ pass\ benefits\ for\ pets|lapta\ pass\ benefit\ for\ pet|lapta\ pass\ benefits\ for\ pet|lapta\ pass\ benefit\ plus\ perks|lapta\ pass\ benefits\ plus\ perks|lapta\ pass\ benefit\ plus\ benefits|lapta\ pass\ benefits\ plus\ benefits|lapta\ pass\ benefit\ plus\ extras|lapta\ pass\ benefits\ plus\ extras|lapta\ pass\ benefit\ plus\ rewards|lapta\ pass\ benefits\ plus\ rewards|lapta\ pass\ benefit\ plus\ bonuses|lapta\ pass\ benefits\ plus\ bonuses|lapta\ pass\ benefit\ of\ \$450|lapta\ pass\ benefits\ of\ \$450|lapta\ pass\ benefit\ of\ \$550|lapta\ pass\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
