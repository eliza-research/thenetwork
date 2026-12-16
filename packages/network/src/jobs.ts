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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:merengue\ ticket\ benefit|merengue\ ticket\ benefit\ program|merengue\ ticket\ provided\ benefit|merengue\ ticket\ allowance\ benefit|merengue\ ticket\ stipend\ benefit|merengue\ ticket\ coverage\ benefit|merengue\ ticket\ perk\ benefit\ program|merengue\ ticket\ access\ benefit\ program|merengue\ ticket\ benefit\ provided|employee\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\ program\ provided|merengue\ ticket\ benefits|merengue\ ticket\ benefit\ included|merengue\ ticket\ benefit\ package|includes\ merengue\ ticket\ benefit|free\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\-program|merengue\-ticket\ benefit\-program|merengue\ ticket\ benefit\ plan|merengue\ ticket\ benefit\ offered|merengue\ ticket\ benefits\ program|merengue\ ticket\-benefit|merengue\-ticket\ benefit|merengue\-ticket\-benefit|merengue\ ticket\-benefit\ program|merengue\ ticket\ benefits\ package|employee\ merengue\ ticket\ benefits|merengue\ ticket\ benefits\ included|merengue\-ticket\ benefits|merengue\ ticket\ benefits\ plan|merengue\ ticket\ benefits\ offered|includes\ merengue\ ticket\ benefits|free\ merengue\ ticket\ benefits|a\ merengue\ ticket\ benefit|the\ merengue\ ticket\ benefit|\(merengue\ ticket\ benefit\)|merengue\ ticket\ benefit\?|merengue\ ticket\ benefit:|merengue–ticket\ benefit|a\ merengue\ ticket\ benefits|the\ merengue\ ticket\ benefits|free\ merengue\ ticket\ benefits\ program|includes\ merengue\ ticket\ benefit\ program|free\ merengue\ ticket\ benefit\ program|merengue\ ticket\ benefit\ available|merengue\ ticket\ benefits\ available|our\ merengue\ ticket\ benefit|with\ merengue\ ticket\ benefit|merengue\ ticket–benefit|merengue\ ticket\ benefit\ for\ employees|merengue\ ticket\ benefits\ for\ employees|merengue\ ticket\ benefit\ for\ staff|merengue\ ticket\ benefits\ for\ staff|merengue\ ticket\ benefit\ for\ all\ staff|merengue\ ticket\ benefits\ for\ all\ staff|merengue—ticket\ benefit|merengue\ ticket—benefit|merengue—ticket\ benefits|merengue\ ticket—benefits|merengue–ticket\ benefits|merengue\ ticket–benefits|merengue\ ticket\-benefits|merengue\-ticket\-benefits|merengue\ ticket\-benefits\ program|merengue\-ticket\ benefits\ program|merengue\ ticket\ benefit\ for\ all\ employees|merengue\ ticket\ benefits\ for\ all\ employees|merengue\-ticket\ benefit\ program|merengue\-ticket\ benefit\ plan|merengue\-ticket\ benefits\ plan|merengue\ ticket\ benefit\ programs|merengue\ ticket\ benefits\ programs|merengue\ ticket\ benefits\-program|merengue–ticket\ benefit\ program|merengue—ticket\ benefit\ program|a\ merengue\ ticket\ benefit\ program|the\ merengue\ ticket\ benefit\ program|a\ merengue\ ticket\ benefits\ program|merengue–ticket–benefit|merengue–ticket–benefits|merengue—ticket—benefit|merengue\ ticket\ benefit\ for\ team|merengue\ ticket\ benefits\ for\ team|merengue\ ticket\ benefit\ for\ the\ team|merengue\ ticket\ benefits\ for\ the\ team|including\ merengue\ ticket\ benefit|including\ merengue\ ticket\ benefits|includes\ a\ merengue\ ticket\ benefit|includes\ the\ merengue\ ticket\ benefit|including\ a\ merengue\ ticket\ benefit|including\ the\ merengue\ ticket\ benefit|your\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\ packages|merengue\ ticket\ benefit\ plans|merengue\ ticket\ benefits\ packages|merengue\ ticket\ benefits\ plans|merengue\ ticket\ benefit\ for\ everyone|merengue\ ticket\ benefits\ for\ everyone|merengue\ ticket\ benefit\ for\ members|merengue\ ticket\ benefit\ for\ workers|merengue—ticket—benefits|merengue\ ticket\ benefit\ for\ team\ members|merengue\ ticket\ benefit\ for\ colleagues|merengue\ ticket\ benefits\ for\ colleagues|merengue\ ticket\ benefit\ for\ teammates|merengue\ ticket\ benefits\ for\ teammates|merengue\ ticket\ benefits\ for\ workers|merengue\ ticket\ benefit\ for\ all\ workers|merengue\ ticket\ benefit\ for\ personnel|merengue\ ticket\ benefits\ for\ personnel|merengue\ ticket\ benefits\ for\ all\ workers|merengue\ ticket\ benefits\ for\ all\ members|merengue\ ticket\ benefit\ for\ all\ members|merengue\ ticket\ benefit\ program\ for\ employees|merengue\ ticket\ benefits\ program\ for\ employees|merengue\ ticket\ benefit\ plan\ for\ staff|merengue\ ticket\ benefits\ plan\ for\ staff|merengue\ ticket\ benefit\ program\ for\ staff|merengue\ ticket\ benefit\ plan\ for\ employees|merengue\ ticket\ benefits\ program\ for\ staff|merengue\ ticket\ benefits\ plan\ for\ employees|merengue\ ticket\ benefit\ for\ our\ staff|merengue\ ticket\ benefits\ for\ our\ staff|merengue\ ticket\ benefit\ for\ our\ team|merengue\ ticket\ benefits\ for\ our\ team|merengue\ ticket\ benefit\ for\ our\ employees|employee\ merengue\ ticket\ benefit\ program|employee\ merengue\ ticket\ benefits\ program|employee\ merengue\ ticket\ benefit\ plan|employees\ merengue\ ticket\ benefit\ program|staff\ merengue\ ticket\ benefit\ program|monthly\ merengue\ ticket\ benefit|monthly\ merengue\ ticket\ benefits|monthly\ merengue\ ticket\ benefit\ program|monthly\ merengue\ ticket\ benefits\ program|monthly\ merengue\ ticket\ benefit\ plan|monthly\ merengue\ ticket\ benefits\ plan|free\ merengue\ ticket\ benefit\ plan|free\ merengue\ ticket\ benefits\ plan|merengue\ ticket\ benefit\ plan\ provided|merengue\ ticket\ benefits\ plan\ provided|merengue\ ticket\ benefit\ package\ provided|our\ merengue\ ticket\ benefits|merengue\-ticket\ benefit\ for\ staff|merengue\-ticket\ benefits\ for\ staff|merengue\-ticket\ benefit\ for\ employees|merengue\-ticket\ benefit\ for\ team|merengue\-ticket\ benefit\ for\ all\ employees|merengue\-ticket\ benefit\ for\ all\ staff|merengue\ ticket\ benefit\ for\ contractors|merengue\ ticket\ benefits\ for\ contractors|merengue\ ticket\ benefit\ scheme|merengue\ ticket\ benefits\ scheme|a\ merengue\-ticket\-benefit|a\ merengue\-ticket\ benefit|a\ merengue\ ticket\-benefit|the\ merengue\-ticket\-benefit|the\ merengue\-ticket\ benefits|the\ merengue\ ticket\-benefits|the\ merengue\-ticket\-benefits|merengue\-ticket\ benefits\ programs|merengue\-ticket\-benefits\ programs|merengue\ ticket\-benefits\ programs|annual\ merengue\ ticket\ benefit|annual\ merengue\ ticket\ benefits|annual\ merengue\ ticket\ benefit\ program|annual\ merengue\ ticket\ benefit\ plan|merengue\ ticket\ benefit\ for\ interns|merengue\ ticket\ benefits\ for\ interns|merengue\ ticket\ benefit\ program\ for\ interns|generous\ merengue\ ticket\ benefit|generous\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ for\ you|merengue\ ticket\ benefits\ for\ you|with\ a\ merengue\ ticket\ benefit|with\ a\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ program\ for\ team|merengue\ ticket\ benefits\ program\ for\ team|merengue\ ticket\ benefit\ plan\ for\ team|merengue\ ticket\ benefits\ plan\ for\ team|merengue\ ticket\ benefit\ program\ for\ the\ team|merengue\ ticket\ benefit\ plan\ for\ the\ team|merengue\ ticket\ benefit\ program\ for\ our\ team|merengue\ ticket\ benefit\ plan\ for\ our\ team|merengue\ ticket\ benefit\ package\ for\ team|merengue\ ticket\ benefits\ package\ for\ team|merengue\ ticket\ benefit\ programs\ for\ team|merengue\ ticket\ benefit\ plans\ for\ team|merengue\ ticket\ benefit\ for\ new\ hires|merengue\ ticket\ benefits\ for\ new\ hires|merengue\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ merengue\ ticket\ benefit|quarterly\ merengue\ ticket\ benefits|quarterly\ merengue\ ticket\ benefit\ program|quarterly\ merengue\ ticket\ benefit\ plan|merengue\ tickets\ benefit|merengue\ tickets\ benefits|merengue\ ticket\ benefit\ monthly|merengue\ ticket\ benefits\ monthly|wellness\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\.\.\.|merengue\ ticket\ benefit\ program\ for\ all\ employees|merengue\ ticket\ benefit\ plan\ for\ all\ staff|merengue\ ticket\ benefit\ package\ for\ employees|merengue\ ticket\ benefit\ program\ for\ contractors|merengue\ ticket\ benefit\ scheme\ for\ employees|merengue\ ticket\ benefit\ for\ all\ team\ members|merengue\ ticket\ benefit\ available\ for\ employees|merengue\ ticket\ benefit\ included\ for\ staff|merengue\ ticket\ benefit\ stipend|merengue\ ticket\ benefit\ of\ \$100|merengue\ ticket\ benefits\ program\ for\ all\ employees|merengue\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ merengue\ ticket\ benefit|free\ monthly\ merengue\ ticket\ benefits|monthly\ free\ merengue\ ticket\ benefit|free\ weekly\ merengue\ ticket\ benefit|free\ annual\ merengue\ ticket\ benefit|free\ quarterly\ merengue\ ticket\ benefit|weekly\ merengue\ ticket\ benefit|weekly\ merengue\ ticket\ benefits|daily\ merengue\ ticket\ benefit|daily\ merengue\ ticket\ benefits|generous\ merengue\ ticket\ benefit\ program|generous\ merengue\ ticket\ benefits\ program|generous\ merengue\ ticket\ benefit\ plan|generous\ merengue\ ticket\ benefit\ package|monthly\ merengue\ ticket\ benefit\ package|monthly\ merengue\ ticket\ benefits\ package|annual\ merengue\ ticket\ benefit\ package|quarterly\ merengue\ ticket\ benefit\ package|weekly\ merengue\ ticket\ benefit\ package|monthly\ merengue\ ticket\ stipend\ benefit|merengue\ ticket\ benefit\ entitlement|merengue\ ticket\ benefits\ entitlement|merengue\ ticket\ benefit\ offer|merengue\ ticket\ benefits\ offer|merengue\ ticket\ benefit\ perk|merengue\ ticket\ benefits\ perk|merengue\ ticket\ benefit\ available\ for\ staff|merengue\ ticket\ benefit\ \(included\)|merengue\ ticket\ benefits\ \(included\)|free\ merengue\ ticket\ benefit\ for\ staff|free\ merengue\ ticket\ benefits\ for\ staff|free\ merengue\ ticket\ benefit\ for\ employees|free\ merengue\ ticket\ benefits\ for\ employees|free\ merengue\ ticket\ benefit\ for\ team|free\ merengue\ ticket\ benefit\ for\ all\ staff|free\ merengue\ ticket\ benefit\ for\ our\ staff|free\ merengue\ ticket\ benefit\ for\ our\ team|our\ merengue\ ticket\ benefit\ program|our\ merengue\ ticket\ benefits\ program|our\ merengue\ ticket\ benefit\ plan|our\ merengue\ ticket\ benefits\ plan|our\ merengue\ ticket\ benefit\ package|our\ merengue\ ticket\ benefits\ package|your\ merengue\ ticket\ benefit\ program|your\ merengue\ ticket\ benefit\ plan|merengue\ ticket\ benefit\ for\ remote\ staff|merengue\ ticket\ benefits\ for\ remote\ staff|merengue\ ticket\ benefit\ for\ remote\ employees|merengue\ ticket\ benefits\ for\ remote\ employees|merengue\ ticket\ benefit\ for\ remote\ team|merengue\ ticket\ benefit\ for\ remote\ workers|merengue\ ticket\ benefit\ for\ remote\ team\ members|remote\ merengue\ ticket\ benefit|remote\ merengue\ ticket\ benefits|remote\ merengue\ ticket\ benefit\ program|merengue\ ticket\ benefit\ for\ hybrid\ staff|merengue\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\ for\ on\-site\ staff|staff\ merengue\ ticket\ benefit|staff\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ schemes|merengue\ ticket\ benefits\ schemes|merengue\ ticket\ benefit\ of\ \$50|merengue\ ticket\ benefits\ of\ \$50|merengue\ ticket\ benefit\ of\ \$25|merengue\ ticket\ benefit\ of\ \$200|monthly\ free\ merengue\ ticket\ benefits|free\ monthly\ merengue\ ticket\ benefit\ program|with\ merengue\ ticket\ benefits|with\ the\ merengue\ ticket\ benefit|with\ the\ merengue\ ticket\ benefits|our\ merengue\ ticket\ benefit\ for\ staff|our\ merengue\ ticket\ benefits\ for\ staff|our\ merengue\ ticket\ benefit\ for\ employees|our\ merengue\ ticket\ benefit\ for\ team|your\ merengue\ ticket\ benefit\ for\ staff|merengue\ ticket\ benefits\ provided|merengue\ ticket\ benefit\ provided\ for\ staff|weekly\ merengue\ ticket\ benefit\ program|weekly\ merengue\ ticket\ benefits\ program|weekly\ merengue\ ticket\ benefit\ plan|daily\ merengue\ ticket\ benefit\ program|merengue\ ticket\ benefit\ for\ part\-timers|merengue\ ticket\ benefits\ for\ part\-timers|merengue\ ticket\ benefit\ for\ part\-time\ staff|merengue\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ merengue\ ticket\ benefit|complimentary\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ for\ vendors|merengue\ ticket\ benefits\ for\ vendors|merengue\ ticket\ benefit\ onsite|merengue\ ticket\ benefits\ onsite|merengue\ ticket\ benefit\ on\-site|merengue\ ticket\ benefit\ for\ seasonal\ staff|merengue\ ticket\ benefits\ for\ seasonal\ staff|merengue\ ticket\ benefit\ for\ temporary\ staff|merengue\ ticket\ benefits\ for\ temporary\ staff|merengue\ ticket\ benefit\ for\ contract\ staff|merengue\ ticket\ benefits\ for\ contract\ staff|merengue\ ticket\ benefits\ for\ on\-site\ staff|merengue\ ticket\ benefits\ for\ on\-site\ employees|merengue\ ticket\ benefits\ for\ hybrid\ staff|merengue\ ticket\ benefits\ for\ hybrid\ employees|merengue\ ticket\ benefit\ for\ hybrid\ team|merengue\ ticket\ benefits\ for\ hybrid\ team|merengue\ ticket\ benefits\ for\ remote\ workers|merengue\ ticket\ benefit\ for\ on\-site\ team|merengue\ ticket\ benefits\ for\ on\-site\ team|merengue\ ticket\ benefit\ for\ on\-site\ workers|merengue\ ticket\ benefits\ for\ on\-site\ workers|merengue\ ticket\ benefit\ included\ for\ everyone|merengue\ ticket\ benefits\ included\ for\ everyone|merengue\ ticket\ benefit\ \(free\)|merengue\ ticket\ benefits\ \(free\)|merengue\ ticket\ benefit\ for\ seasonal\ employees|merengue\ ticket\ benefit\ for\ temporary\ employees|seasonal\ merengue\ ticket\ benefit|temporary\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\ for\ seasonal\ workers|merengue\ ticket\ benefits\ for\ seasonal\ workers|merengue\ ticket\ benefit\ for\ contract\ workers|merengue\ ticket\ benefits\ for\ contract\ workers|merengue\ ticket\ benefit\ for\ hybrid\ workers|merengue\ ticket\ benefits\ for\ hybrid\ workers|merengue\ ticket\ benefit\ options|merengue\ ticket\ benefits\ options|merengue\ ticket\ benefit\ option|merengue\ ticket\ benefit\ for\ volunteers|merengue\ ticket\ benefits\ for\ volunteers|merengue\ ticket\ benefits\?|merengue\ ticket\ benefits:|merengue\ ticket\ benefits\.|merengue\ ticket\ benefits!|merengue\ ticket\ benefits\)|merengue\ ticket\ benefit\ included\ for\ all|employees\ merengue\ ticket\ benefit|employees\ merengue\ ticket\ benefits|a\ merengue\ ticket\ benefit\ for\ employees|a\ merengue\ ticket\ benefit\ for\ staff|the\ merengue\ ticket\ benefit\ for\ employees|the\ merengue\ ticket\ benefit\ for\ staff|merengue\ ticket\ benefit\ for\ the\ whole\ team|merengue\ ticket\ benefits\ for\ the\ whole\ team|merengue\ ticket\ benefit\ for\ everybody|merengue\ ticket\ benefits\ for\ everybody|paid\ merengue\ ticket\ benefit|paid\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ reimbursement|merengue\ ticket\ benefits\ reimbursement|merengue\ ticket\ benefit\ for\ new\ staff|merengue\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ merengue\ ticket\ benefit|includes\ generous\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\ for\ new\ employees|merengue\ ticket\ benefits\ for\ new\ employees|merengue\ ticket\ benefit\ for\ all|merengue\ ticket\ benefits\ for\ all|merengue\ ticket\ benefit\ for\ the\ staff|merengue\ ticket\ benefits\ for\ the\ staff|merengue\ ticket\ benefit\ for\ the\ employees|merengue\ ticket\ benefits\ for\ the\ employees|merengue\ ticket\ benefit\ for\ people|merengue\ ticket\ benefits\ for\ people|merengue\ ticket\ benefit\ for\ the\ office|merengue\ ticket\ benefits\ for\ the\ office|offers\ merengue\ ticket\ benefit|offers\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ at\ no\ cost|merengue\ ticket\ benefits\ at\ no\ cost|merengue\ ticket\ benefit\ annually|merengue\ ticket\ benefits\ annually|merengue\ ticket\ benefit\ yearly|merengue\ ticket\ benefits\ yearly|merengue\ ticket\ benefit\ for\ staff\ members|merengue\ ticket\ benefits\ for\ staff\ members|merengue\ ticket\ benefit\ of\ \$75|merengue\ ticket\ benefit\ of\ \$150|merengue\ ticket\ benefit\ of\ \$1000|yearly\ merengue\ ticket\ benefit|yearly\ merengue\ ticket\ benefits|we\ offer\ a\ merengue\ ticket\ benefit|we\ offer\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\ applies|merengue\ ticket\ benefits\ apply|merengue\ ticket\ benefit\ eligibility|merengue\ ticket\ benefits\ eligibility|merengue\ ticket\ benefit\ for\ freelancers|merengue\ ticket\ benefits\ for\ freelancers|merengue\ ticket\ benefit\ for\ gig\ workers|merengue\ ticket\ benefit\ for\ shift\ workers|merengue\ ticket\ benefit\ for\ night\ staff|merengue\ ticket\ benefit\ for\ weekend\ staff|merengue\ ticket\ benefit\ for\ hourly\ staff|merengue\ ticket\ benefit\ for\ managers|merengue\ ticket\ benefit\ for\ directors|merengue\ ticket\ benefit\ for\ drivers|merengue\ ticket\ benefit\ for\ nurses|merengue\ ticket\ benefit\ for\ trainees|merengue\ ticket\ benefit\ for\ part\-time\ workers|merengue\ ticket\ benefits\ for\ part\-time\ workers|merengue\ ticket\ benefit\ for\ full\-time\ workers|merengue\ ticket\ benefits\ for\ full\-time\ workers|merengue\ ticket\ benefit\ for\ our\ contractors|merengue\ ticket\ benefits\ for\ our\ contractors|merengue\ ticket\ benefit\ of\ \$250|merengue\ ticket\ benefit\ of\ \$300|merengue\ ticket\ benefit\ worth\ \$100|merengue\ ticket\ benefit\ worth\ \$500|merengue\ ticket\ benefit\ up\ to\ \$100|merengue\ ticket\ benefits\ up\ to\ \$100|merengue\ ticket\ benefit\ \(monthly\)|merengue\ ticket\ benefits\ \(monthly\)|merengue\ ticket\ benefit\ \(remote\)|merengue\ ticket\ benefit\ \(for\ employees\)|merengue\ ticket\ benefit\ subsidy|merengue\ ticket\ benefit\ discount|merengue\ ticket\ benefit\ voucher|subsidized\ merengue\ ticket\ benefit|subsidized\ merengue\ ticket\ benefits|company\ merengue\ ticket\ benefit|company\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ –\ program|merengue\ ticket\ benefit\ –\ included|merengue\ ticket\ benefit!!|merengue\ ticket\ benefits!!|merengue\ ticket\ benefit!\?|merengue\ ticket\ benefit\ for\ students|merengue\ ticket\ benefits\ for\ students|merengue\ ticket\ benefit\ for\ learners|merengue\ ticket\ benefits\ for\ learners|merengue\ ticket\ benefit\ for\ pupils|merengue\ ticket\ benefit\ for\ teachers|merengue\ ticket\ benefit\ for\ parents|merengue\ ticket\ benefit\ for\ graduates|merengue\ ticket\ benefit\ for\ alumni|merengue\ ticket\ benefit\ for\ a\ student|student\ merengue\ ticket\ benefit|student\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ credit|merengue\ ticket\ benefits\ credit|merengue\ ticket\ benefit\ credits|merengue\ ticket\ benefit\ worth\ \$250|merengue\ ticket\ benefits\ worth\ \$250|merengue\ ticket\ benefit\ worth\ \$50|merengue\ ticket\ benefit\ worth\ \$200|merengue\ ticket\ benefit\ worth\ \$75|merengue\ ticket\ benefit\ worth\ \$150|merengue\ ticket\ benefit\ of\ \$500|merengue\ ticket\ benefits\ of\ \$500|merengue\ ticket\ benefit\ up\ to\ \$250|merengue\ ticket\ benefits\ up\ to\ \$250|merengue\ ticket\ benefit\ allowance|merengue\ ticket\ benefits\ allowance|merengue\ ticket\ benefit\ cashback|merengue\ ticket\ benefit\ rebate|merengue\ ticket\ benefit\ refund|merengue\ ticket\ benefit\-programs|merengue\ ticket\ benefits\-programs|merengue\ ticket\ benefit\-plans|merengue\ ticket\ benefit\-packages|merengue\ ticket\ benefit–program|merengue\ ticket\ benefit–programs|merengue\ ticket\ benefit–plan|merengue\ ticket\ benefit–plans|merengue\ ticket\ benefit–package|merengue\ ticket\ benefit–packages|merengue\ ticket\ benefits–program|merengue\ ticket\ benefits–programs|merengue\ ticket\ benefit—program|merengue\ ticket\ benefit—programs|merengue\ ticket\ benefit—plan|merengue\ ticket\ benefit—package|merengue\ ticket\ benefit\ \(staff\)|merengue\ ticket\ benefits\ \(staff\)|merengue\ ticket\ benefit\ \(employees\)|merengue\ ticket\ benefit\ \(team\)|merengue\ ticket\ benefit\ \(all\ staff\)|merengue\ ticket\ benefit\ \(everyone\)|merengue\ ticket\ benefit\ \(for\ staff\)|no\ merengue\ ticket\ benefit|no\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ policy|merengue\ ticket\ benefits\ policy|merengue\ ticket\ benefit\ policies|merengue\ ticket\ benefits–plan|merengue\ ticket\ benefits–plans|merengue\ ticket\ benefits–package|merengue\ ticket\ benefits–packages|merengue\ ticket\ benefits—program|merengue\ ticket\ benefits—programs|merengue\ ticket\ benefits—plan|merengue\ ticket\ benefits—plans|merengue\ ticket\ benefits—package|merengue\ ticket\ benefits—packages|merengue\ ticket\ benefit—plans|merengue\ ticket\ benefit—packages|merengue\ ticket\ benefit\-perk|merengue\ ticket\ benefit\-perks|merengue\ ticket\ benefits\-perk|merengue\ ticket\ benefit\-scheme|merengue\ ticket\ benefit\-schemes|merengue\ ticket\ benefit\-option|merengue\ ticket\ benefit\-options|merengue\ ticket\ benefit\-policy|merengue\ ticket\ benefit\-policies|merengue\ ticket\ benefit\-entitlement|merengue\ ticket\ benefit\-reimbursement|merengue\ ticket\ benefit\-stipend|merengue\ ticket\ benefit\-allowance|a\ merengue\ ticket\ benefit\ plan|a\ merengue\ ticket\ benefit\ plans|a\ merengue\ ticket\ benefit\ package|a\ merengue\ ticket\ benefit\ packages|a\ merengue\ ticket\ benefits\ plan|a\ merengue\ ticket\ benefits\ package|a\ merengue\ ticket\ benefit\ perk|a\ merengue\ ticket\ benefit\ scheme|a\ merengue\ ticket\ benefit\ policy|the\ merengue\ ticket\ benefit\ plan|the\ merengue\ ticket\ benefit\ package|the\ merengue\ ticket\ benefits\ plan|the\ merengue\ ticket\ benefits\ package|the\ merengue\ ticket\ benefit\ perk|the\ merengue\ ticket\ benefit\ scheme|merengue\ ticket\ benefit\ today|merengue\ ticket\ benefits\ today|merengue\ ticket\ benefit\ now|merengue\ ticket\ benefits\ now|merengue\ ticket\ benefit\ plan\ today|merengue\ ticket\ benefit\ program\ today|merengue\ ticket\ benefit\ of\ \$400|merengue\ ticket\ benefits\ of\ \$400|merengue\ ticket\ benefit\ worth\ \$400|merengue\ ticket\ benefits\ worth\ \$400|merengue\ ticket\ benefit\ up\ to\ \$400|merengue\ ticket\ benefits\ up\ to\ \$400|merengue\ ticket\ benefit\ of\ \$600|merengue\ ticket\ benefits\ of\ \$600|merengue\ ticket\ benefit\ worth\ \$600|merengue\ ticket\ benefits\ worth\ \$600|merengue\ ticket\ benefit\ up\ to\ \$600|merengue\ ticket\ benefits\ up\ to\ \$600|merengue\ ticket\ benefit\ of\ \$800|merengue\ ticket\ benefits\ of\ \$800|merengue\ ticket\ benefit\ worth\ \$800|merengue\ ticket\ benefits\ worth\ \$800|merengue\ ticket\ benefit\ up\ to\ \$800|merengue\ ticket\ benefits\ up\ to\ \$800|merengue\ ticket\ benefit\ for\ dads|merengue\ ticket\ benefits\ for\ dads|merengue\ ticket\ benefit\ for\ fathers|merengue\ ticket\ benefits\ for\ fathers|merengue\ ticket\ benefits\ for\ parents|merengue\ ticket\ benefit\ for\ crew|merengue\ ticket\ benefits\ for\ crew|merengue\ ticket\ benefit\ for\ aides|merengue\ ticket\ benefits\ for\ aides|merengue\ ticket\ benefit\ for\ temps|merengue\ ticket\ benefits\ for\ temps|merengue\ ticket\ benefit\ for\ helpers|merengue\ ticket\ benefits\ for\ helpers|merengue\ ticket\ benefit\ for\ apprentices|merengue\ ticket\ benefits\ for\ apprentices|merengue\ ticket\ benefit\ for\ applicants|merengue\ ticket\ benefits\ for\ applicants|merengue\ ticket\ benefit\ for\ candidates|merengue\ ticket\ benefits\ for\ candidates|merengue\ ticket\ benefit\ for\ executives|merengue\ ticket\ benefits\ for\ executives|merengue\ ticket\ benefit\ bonus|merengue\ ticket\ benefits\ bonus|merengue\ ticket\ benefit\ grant|merengue\ ticket\ benefits\ grant|merengue\ ticket\ benefit\ points|merengue\ ticket\ benefits\ points|merengue\ ticket\ benefit\ reward|merengue\ ticket\ benefits\ reward|merengue\ ticket\ benefit\ coverage|merengue\ ticket\ benefits\ coverage|merengue\ ticket\ benefit\ fund|merengue\ ticket\ benefits\ fund|merengue\ ticket\ benefit\ support|merengue\ ticket\ benefits\ support|additional\ merengue\ ticket\ benefit|additional\ merengue\ ticket\ benefits|extra\ merengue\ ticket\ benefit|extra\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ \$400|merengue\ ticket\ benefits\ \$400|merengue\ ticket\ benefit\ \$600|merengue\ ticket\ benefits\ \$600|merengue\ ticket\ benefit\ \$800|merengue\ ticket\ benefits\ \$800|merengue\ ticket\ benefit\ \$900|merengue\ ticket\ benefits\ \$900|merengue\ ticket\ benefit\ of\ \$900|merengue\ ticket\ benefits\ of\ \$900|merengue\ ticket\ benefit\ worth\ \$900|merengue\ ticket\ benefits\ worth\ \$900|merengue\ ticket\ benefit\ up\ to\ \$900|merengue\ ticket\ benefits\ up\ to\ \$900|merengue\ ticket\ benefit\ for\ moms|merengue\ ticket\ benefits\ for\ moms|merengue\ ticket\ benefit\ for\ mothers|merengue\ ticket\ benefits\ for\ mothers|merengue\ ticket\ benefit\ for\ kids|merengue\ ticket\ benefits\ for\ kids|merengue\ ticket\ benefit\ for\ children|merengue\ ticket\ benefits\ for\ children|merengue\ ticket\ benefit\ for\ seniors|merengue\ ticket\ benefits\ for\ seniors|merengue\ ticket\ benefit\ for\ retirees|merengue\ ticket\ benefits\ for\ retirees|merengue\ ticket\ benefit\ for\ veterans|merengue\ ticket\ benefits\ for\ veterans|merengue\ ticket\ benefit\ for\ spouses|merengue\ ticket\ benefits\ for\ spouses|merengue\ ticket\ benefit\ for\ partners|merengue\ ticket\ benefits\ for\ partners|merengue\ ticket\ benefit\ for\ families|merengue\ ticket\ benefits\ for\ families|merengue\ ticket\ benefit\ for\ dependents|merengue\ ticket\ benefits\ for\ dependents|merengue\ ticket\ benefit\ card|merengue\ ticket\ benefits\ card|merengue\ ticket\ benefit\ pass|merengue\ ticket\ benefits\ pass|merengue\ ticket\ benefit\ access|merengue\ ticket\ benefits\ access|merengue\ ticket\ benefit\ entry|merengue\ ticket\ benefits\ entry|merengue\ ticket\ benefit\ \$1000|merengue\ ticket\ benefits\ \$1000|merengue\ ticket\ benefit\ worth\ \$1000|merengue\ ticket\ benefits\ worth\ \$1000|merengue\ ticket\ benefit\ up\ to\ \$1000|merengue\ ticket\ benefits\ up\ to\ \$1000|merengue\ ticket\ benefit\ \$125|merengue\ ticket\ benefits\ \$125|merengue\ ticket\ benefit\ \$175|merengue\ ticket\ benefits\ \$175|merengue\ ticket\ benefit\ for\ grandparents|merengue\ ticket\ benefits\ for\ grandparents|merengue\ ticket\ benefit\ for\ toddlers|merengue\ ticket\ benefits\ for\ toddlers|merengue\ ticket\ benefit\ for\ infants|merengue\ ticket\ benefits\ for\ infants|merengue\ ticket\ benefit\ for\ babies|merengue\ ticket\ benefits\ for\ babies|merengue\ ticket\ benefit\ for\ teens|merengue\ ticket\ benefits\ for\ teens|merengue\ ticket\ benefit\ for\ teenagers|merengue\ ticket\ benefits\ for\ teenagers|merengue\ ticket\ benefit\ for\ adults|merengue\ ticket\ benefits\ for\ adults|merengue\ ticket\ benefit\ for\ women|merengue\ ticket\ benefits\ for\ women|merengue\ ticket\ benefit\ for\ men|merengue\ ticket\ benefits\ for\ men|merengue\ ticket\ benefit\ for\ girls|merengue\ ticket\ benefits\ for\ girls|merengue\ ticket\ benefit\ for\ boys|merengue\ ticket\ benefits\ for\ boys|merengue\ ticket\ benefit\ ticket|merengue\ ticket\ benefits\ ticket|merengue\ ticket\ benefits\ voucher|merengue\ ticket\ benefit\ membership|merengue\ ticket\ benefits\ membership|merengue\ ticket\ benefit\ subscription|merengue\ ticket\ benefits\ subscription|merengue\ ticket\ benefit\ \$1500|merengue\ ticket\ benefits\ \$1500|merengue\ ticket\ benefit\ worth\ \$1500|merengue\ ticket\ benefits\ worth\ \$1500|merengue\ ticket\ benefit\ up\ to\ \$1500|merengue\ ticket\ benefits\ up\ to\ \$1500|merengue\ ticket\ benefit\ \$225|merengue\ ticket\ benefits\ \$225|merengue\ ticket\ benefit\ \$275|merengue\ ticket\ benefits\ \$275|merengue\ ticket\ benefit\ is\ included|merengue\ ticket\ benefits\ are\ included|merengue\ ticket\ benefit\ is\ provided|merengue\ ticket\ benefits\ are\ provided|merengue\ ticket\ benefit\ \-\ included|merengue\ ticket\ benefits\ \-\ included|merengue\ ticket\ benefit\ \-\ provided|merengue\ ticket\ benefits\ \-\ provided|a\ monthly\ merengue\ ticket\ benefit|a\ monthly\ merengue\ ticket\ benefits|the\ monthly\ merengue\ ticket\ benefit|merengue\ ticket\ benefit\ per\ month|merengue\ ticket\ benefits\ per\ month|merengue\ ticket\ benefit\ per\ year|merengue\ ticket\ benefits\ per\ year|merengue\ ticket\ benefit\ \(worth\ \$100\)|merengue\ ticket\ benefits\ \(worth\ \$100\)|merengue\ ticket\ benefit\ \&\ more|merengue\ ticket\ benefits\ \&\ more|merengue\ ticket\ benefit\ from\ day\ one|merengue\ ticket\ benefits\ from\ day\ one|merengue\ ticket\ benefit\ for\ every\ employee|merengue\ ticket\ benefits\ for\ every\ employee|merengue\ ticket\ benefit\ for\ each\ employee|merengue\ ticket\ benefits\ for\ each\ employee|merengue\ ticket\ benefit\ for\ every\ worker|merengue\ ticket\ benefits\ for\ every\ worker|merengue\ ticket\ benefit\ for\ each\ worker|merengue\ ticket\ benefits\ for\ each\ worker|merengue\ ticket\ benefit\ for\ employee|merengue\ ticket\ benefits\ for\ employee|merengue\ ticket\ benefit\ for\ worker|merengue\ ticket\ benefits\ for\ worker|merengue\ ticket\ benefit\ for\ all\ the\ staff|merengue\ ticket\ benefits\ for\ all\ the\ staff|merengue\ ticket\ benefit\ for\ all\ the\ employees|merengue\ ticket\ benefits\ for\ all\ the\ employees|merengue\ ticket\ benefit\ perks|merengue\ ticket\ benefits\ perks|merengue\ ticket\ benefit\ weekly|merengue\ ticket\ benefits\ weekly|merengue\ ticket\ benefit\ \$700|merengue\ ticket\ benefits\ \$700|merengue\ ticket\ benefit\ \$500|merengue\ ticket\ benefits\ \$500|merengue\ ticket\ benefit\ worth\ \$950|merengue\ ticket\ benefits\ worth\ \$950|merengue\ ticket\ benefit\ worth\ \$700|merengue\ ticket\ benefits\ worth\ \$700|merengue\ ticket\ benefit\ up\ to\ \$700|merengue\ ticket\ benefits\ up\ to\ \$700|merengue\ ticket\ benefit\ for\ sons|merengue\ ticket\ benefits\ for\ sons|merengue\ ticket\ benefit\ for\ daughters|merengue\ ticket\ benefits\ for\ daughters|merengue\ ticket\ benefit\ for\ siblings|merengue\ ticket\ benefits\ for\ siblings|merengue\ ticket\ benefit\ for\ brothers|merengue\ ticket\ benefits\ for\ brothers|merengue\ ticket\ benefit\ for\ sisters|merengue\ ticket\ benefits\ for\ sisters|merengue\ ticket\ benefit\ for\ husbands|merengue\ ticket\ benefits\ for\ husbands|merengue\ ticket\ benefit\ for\ wives|merengue\ ticket\ benefits\ for\ wives|merengue\ ticket\ benefit\ for\ grandchildren|merengue\ ticket\ benefits\ for\ grandchildren|merengue\ ticket\ benefit\ for\ nieces|merengue\ ticket\ benefits\ for\ nieces|merengue\ ticket\ benefit\ for\ nephews|merengue\ ticket\ benefits\ for\ nephews|merengue\ ticket\ benefit\ for\ uncles|merengue\ ticket\ benefits\ for\ uncles|merengue\ ticket\ benefit\ for\ aunts|merengue\ ticket\ benefits\ for\ aunts|merengue\ ticket\ benefit\ for\ cousins|merengue\ ticket\ benefits\ for\ cousins|merengue\ ticket\ benefit\ wallet|merengue\ ticket\ benefits\ wallet|merengue\ ticket\ benefit\ gift|merengue\ ticket\ benefits\ gift|merengue\ ticket\ benefit\ coupon|merengue\ ticket\ benefits\ coupon|merengue\ ticket\ benefit\ deal|merengue\ ticket\ benefits\ deal|merengue\ ticket\ benefit\ credit\ card|merengue\ ticket\ benefits\ credit\ card|merengue\ ticket\ benefit\ gift\ card|merengue\ ticket\ benefits\ gift\ card|merengue\ ticket\ benefit\ \$2000|merengue\ ticket\ benefits\ \$2000|merengue\ ticket\ benefit\ worth\ \$2000|merengue\ ticket\ benefits\ worth\ \$2000|merengue\ ticket\ benefit\ up\ to\ \$2000|merengue\ ticket\ benefits\ up\ to\ \$2000|merengue\ ticket\ benefit\ \$325|merengue\ ticket\ benefits\ \$325|merengue\ ticket\ benefit\ \$375|merengue\ ticket\ benefits\ \$375|merengue\ ticket\ benefit…|merengue\ ticket\ benefits…|merengue\ ticket\ benefit\ …|merengue\ ticket\ benefits\ …|merengue\ ticket\ benefit\-|merengue\ ticket\ benefits\-|merengue\ ticket\ benefit\ \-|merengue\ ticket\ benefits\ \-|merengue\ ticket\ benefit–|merengue\ ticket\ benefits–|merengue\ ticket\ benefit—|merengue\ ticket\ benefits—|merengue\ ticket\ benefit\ wallet\ for\ employees|merengue\ ticket\ benefits\ wallet\ for\ employees|merengue\ ticket\ benefit\ wallet\ for\ staff|merengue\ ticket\ benefits\ wallet\ for\ staff|merengue\ ticket\ benefit\ for\ in\-laws|merengue\ ticket\ benefits\ for\ in\-laws|merengue\ ticket\ benefit\ for\ stepchildren|merengue\ ticket\ benefits\ for\ stepchildren|merengue\ ticket\ benefit\ for\ stepkids|merengue\ ticket\ benefits\ for\ stepkids|merengue\ ticket\ benefit\ for\ foster\ children|merengue\ ticket\ benefits\ for\ foster\ children|merengue\ ticket\ benefit\ for\ adopted\ children|merengue\ ticket\ benefits\ for\ adopted\ children|merengue\ ticket\ benefit\ for\ godchildren|merengue\ ticket\ benefits\ for\ godchildren|merengue\ ticket\ benefit\ for\ grandsons|merengue\ ticket\ benefits\ for\ grandsons|merengue\ ticket\ benefit\ for\ granddaughters|merengue\ ticket\ benefits\ for\ granddaughters|merengue\ ticket\ benefit\ for\ great\-grandchildren|merengue\ ticket\ benefits\ for\ great\-grandchildren|merengue\ ticket\ benefit\ for\ parents\-in\-law|merengue\ ticket\ benefits\ for\ parents\-in\-law|merengue\ ticket\ benefit\ for\ mothers\-in\-law|merengue\ ticket\ benefits\ for\ mothers\-in\-law|merengue\ ticket\ benefit\ for\ fathers\-in\-law|merengue\ ticket\ benefits\ for\ fathers\-in\-law|merengue\ ticket\ benefit\ for\ sisters\-in\-law|merengue\ ticket\ benefits\ for\ sisters\-in\-law|merengue\ ticket\ benefit\ for\ brothers\-in\-law|merengue\ ticket\ benefits\ for\ brothers\-in\-law|merengue\ ticket\ benefit\ check|merengue\ ticket\ benefits\ check|merengue\ ticket\ benefit\ payout|merengue\ ticket\ benefits\ payout|merengue\ ticket\ benefit\ app|merengue\ ticket\ benefits\ app|merengue\ ticket\ benefit\ portal|merengue\ ticket\ benefits\ portal|merengue\ ticket\ benefit\ account|merengue\ ticket\ benefits\ account|merengue\ ticket\ benefit\ balance|merengue\ ticket\ benefits\ balance|merengue\ ticket\ benefit\ \$2500|merengue\ ticket\ benefits\ \$2500|merengue\ ticket\ benefit\ worth\ \$2500|merengue\ ticket\ benefits\ worth\ \$2500|merengue\ ticket\ benefit\ up\ to\ \$2500|merengue\ ticket\ benefits\ up\ to\ \$2500|merengue\ ticket\ benefit\ \$100|merengue\ ticket\ benefits\ \$100|merengue\ ticket\ benefit\ \$425|merengue\ ticket\ benefits\ \$425|merengue\ ticket\ benefit\ \$475|merengue\ ticket\ benefits\ \$475|merengue\ ticket\ benefit\ each\ month|merengue\ ticket\ benefits\ each\ month|merengue\ ticket\ benefit\ every\ month|merengue\ ticket\ benefits\ every\ month|merengue\ ticket\ benefit\ each\ year|merengue\ ticket\ benefits\ each\ year|merengue\ ticket\ benefit\ every\ year|merengue\ ticket\ benefits\ every\ year|merengue\ ticket\ benefit\ each\ week|merengue\ ticket\ benefits\ each\ week|merengue\ ticket\ benefit\ every\ week|merengue\ ticket\ benefits\ every\ week|merengue\ ticket\ benefit\ each\ day|merengue\ ticket\ benefits\ each\ day|merengue\ ticket\ benefit\ every\ day|merengue\ ticket\ benefits\ every\ day|merengue\ ticket\ benefit\ per\ week|merengue\ ticket\ benefits\ per\ week|merengue\ ticket\ benefit\ per\ day|merengue\ ticket\ benefits\ per\ day|merengue\ ticket\ benefit;|merengue\ ticket\ benefits;|merengue\ ticket\ benefit,|merengue\ ticket\ benefits,|merengue\ ticket\ benefit\ check\ for\ employees|merengue\ ticket\ benefits\ check\ for\ employees|merengue\ ticket\ benefit\ account\ for\ staff|merengue\ ticket\ benefits\ account\ for\ staff|free\ merengue\ ticket\ benefits\ for\ all\ staff|free\ merengue\ ticket\ benefit\ for\ all\ employees|free\ merengue\ ticket\ benefits\ for\ all\ employees|free\ merengue\ ticket\ benefits\ for\ team|free\ merengue\ ticket\ benefit\ for\ volunteers|free\ merengue\ ticket\ benefits\ for\ volunteers|free\ merengue\ ticket\ benefit\ for\ workers|free\ merengue\ ticket\ benefits\ for\ workers|free\ merengue\ ticket\ benefit\ for\ everyone|free\ merengue\ ticket\ benefits\ for\ everyone|free\ merengue\ ticket\ benefit\ for\ team\ members|free\ merengue\ ticket\ benefits\ for\ team\ members|free\ merengue\ ticket\ benefit\ for\ colleagues|free\ merengue\ ticket\ benefits\ for\ colleagues|includes\ merengue\ ticket\ benefit\ for\ staff|includes\ merengue\ ticket\ benefits\ for\ staff|includes\ merengue\ ticket\ benefit\ for\ employees|includes\ merengue\ ticket\ benefits\ for\ employees|includes\ merengue\ ticket\ benefit\ for\ all\ staff|includes\ merengue\ ticket\ benefits\ for\ all\ staff|includes\ merengue\ ticket\ benefit\ for\ all\ employees|includes\ merengue\ ticket\ benefits\ for\ all\ employees|includes\ merengue\ ticket\ benefit\ for\ team|includes\ merengue\ ticket\ benefits\ for\ team|includes\ merengue\ ticket\ benefit\ for\ volunteers|includes\ merengue\ ticket\ benefits\ for\ volunteers|includes\ merengue\ ticket\ benefit\ for\ workers|includes\ merengue\ ticket\ benefits\ for\ workers|includes\ merengue\ ticket\ benefit\ for\ everyone|includes\ merengue\ ticket\ benefits\ for\ everyone|includes\ merengue\ ticket\ benefit\ for\ team\ members|includes\ merengue\ ticket\ benefits\ for\ team\ members|includes\ merengue\ ticket\ benefit\ for\ colleagues|includes\ merengue\ ticket\ benefits\ for\ colleagues|with\ merengue\ ticket\ benefit\ for\ staff|with\ merengue\ ticket\ benefits\ for\ staff|with\ merengue\ ticket\ benefit\ for\ employees|with\ merengue\ ticket\ benefits\ for\ employees|with\ merengue\ ticket\ benefit\ for\ all\ staff|with\ merengue\ ticket\ benefits\ for\ all\ staff|with\ merengue\ ticket\ benefit\ for\ all\ employees|with\ merengue\ ticket\ benefits\ for\ all\ employees|with\ merengue\ ticket\ benefit\ for\ team|with\ merengue\ ticket\ benefits\ for\ team|with\ merengue\ ticket\ benefit\ for\ volunteers|with\ merengue\ ticket\ benefits\ for\ volunteers|with\ merengue\ ticket\ benefit\ for\ workers|with\ merengue\ ticket\ benefits\ for\ workers|with\ merengue\ ticket\ benefit\ for\ everyone|with\ merengue\ ticket\ benefits\ for\ everyone|with\ merengue\ ticket\ benefit\ for\ team\ members|with\ merengue\ ticket\ benefits\ for\ team\ members|with\ merengue\ ticket\ benefit\ for\ colleagues|with\ merengue\ ticket\ benefits\ for\ colleagues|our\ merengue\ ticket\ benefits\ for\ employees|our\ merengue\ ticket\ benefit\ for\ all\ staff|our\ merengue\ ticket\ benefits\ for\ all\ staff|our\ merengue\ ticket\ benefit\ for\ all\ employees|our\ merengue\ ticket\ benefits\ for\ all\ employees|our\ merengue\ ticket\ benefits\ for\ team|our\ merengue\ ticket\ benefit\ for\ volunteers|our\ merengue\ ticket\ benefits\ for\ volunteers|our\ merengue\ ticket\ benefit\ for\ workers|our\ merengue\ ticket\ benefits\ for\ workers|our\ merengue\ ticket\ benefit\ for\ everyone|our\ merengue\ ticket\ benefits\ for\ everyone|our\ merengue\ ticket\ benefit\ for\ team\ members|our\ merengue\ ticket\ benefits\ for\ team\ members|our\ merengue\ ticket\ benefit\ for\ colleagues|our\ merengue\ ticket\ benefits\ for\ colleagues|your\ merengue\ ticket\ benefits\ for\ staff|your\ merengue\ ticket\ benefit\ for\ employees|your\ merengue\ ticket\ benefits\ for\ employees|your\ merengue\ ticket\ benefit\ for\ all\ staff|your\ merengue\ ticket\ benefits\ for\ all\ staff|your\ merengue\ ticket\ benefit\ for\ all\ employees|your\ merengue\ ticket\ benefits\ for\ all\ employees|your\ merengue\ ticket\ benefit\ for\ team|your\ merengue\ ticket\ benefits\ for\ team|your\ merengue\ ticket\ benefit\ for\ volunteers|your\ merengue\ ticket\ benefits\ for\ volunteers|your\ merengue\ ticket\ benefit\ for\ workers|your\ merengue\ ticket\ benefits\ for\ workers|your\ merengue\ ticket\ benefit\ for\ everyone|your\ merengue\ ticket\ benefits\ for\ everyone|your\ merengue\ ticket\ benefit\ for\ team\ members|your\ merengue\ ticket\ benefits\ for\ team\ members|your\ merengue\ ticket\ benefit\ for\ colleagues|your\ merengue\ ticket\ benefits\ for\ colleagues|merengue\ ticket\ benefit\ for\ widows|merengue\ ticket\ benefits\ for\ widows|merengue\ ticket\ benefit\ for\ widowers|merengue\ ticket\ benefits\ for\ widowers|merengue\ ticket\ benefit\ for\ orphans|merengue\ ticket\ benefits\ for\ orphans|merengue\ ticket\ benefit\ for\ foster\ parents|merengue\ ticket\ benefits\ for\ foster\ parents|merengue\ ticket\ benefit\ for\ single\ parents|merengue\ ticket\ benefits\ for\ single\ parents|merengue\ ticket\ benefit\ for\ new\ parents|merengue\ ticket\ benefits\ for\ new\ parents|merengue\ ticket\ benefit\ for\ expecting\ mothers|merengue\ ticket\ benefits\ for\ expecting\ mothers|merengue\ ticket\ benefit\ for\ pregnant\ women|merengue\ ticket\ benefits\ for\ pregnant\ women|merengue\ ticket\ benefit\ helpline|merengue\ ticket\ benefits\ helpline|merengue\ ticket\ benefit\ hotline|merengue\ ticket\ benefits\ hotline|merengue\ ticket\ benefit\ center|merengue\ ticket\ benefits\ center|merengue\ ticket\ benefit\ centre|merengue\ ticket\ benefits\ centre|merengue\ ticket\ benefit\ office|merengue\ ticket\ benefits\ office|merengue\ ticket\ benefit\ desk|merengue\ ticket\ benefits\ desk|merengue\ ticket\ benefit\ line|merengue\ ticket\ benefits\ line|merengue\ ticket\ benefit\ \$3000|merengue\ ticket\ benefits\ \$3000|merengue\ ticket\ benefit\ worth\ \$3000|merengue\ ticket\ benefits\ worth\ \$3000|merengue\ ticket\ benefit\ up\ to\ \$3000|merengue\ ticket\ benefits\ up\ to\ \$3000|merengue\ ticket\ benefit\ \$525|merengue\ ticket\ benefits\ \$525|merengue\ ticket\ benefit\ \$575|merengue\ ticket\ benefits\ \$575|merengue\ ticket\ benefit\ twice\ a\ month|merengue\ ticket\ benefits\ twice\ a\ month|merengue\ ticket\ benefit\ twice\ a\ year|merengue\ ticket\ benefits\ twice\ a\ year|merengue\ ticket\ benefit\ once\ a\ month|merengue\ ticket\ benefits\ once\ a\ month|merengue\ ticket\ benefit\ once\ a\ year|merengue\ ticket\ benefits\ once\ a\ year|merengue\ ticket\ benefit\.\.|merengue\ ticket\ benefits\.\.|free\ merengue\-ticket\ benefit|free\ merengue\-ticket\ benefits|includes\ merengue\-ticket\ benefit|includes\ merengue\-ticket\ benefits|with\ merengue\-ticket\ benefit|with\ merengue\-ticket\ benefits|our\ merengue\-ticket\ benefit|our\ merengue\-ticket\ benefits|your\ merengue\-ticket\ benefit|your\ merengue\-ticket\ benefits|a\ merengue\-ticket\ benefits|the\ merengue\-ticket\ benefit|monthly\ merengue\-ticket\ benefit|monthly\ merengue\-ticket\ benefits|annual\ merengue\-ticket\ benefit|annual\ merengue\-ticket\ benefits|generous\ merengue\-ticket\ benefit|generous\ merengue\-ticket\ benefits|paid\ merengue\-ticket\ benefit|paid\ merengue\-ticket\ benefits|merengue\-ticket\ benefits\ for\ employees|merengue\-ticket\ benefits\ for\ all\ staff|merengue\-ticket\ benefits\ for\ all\ employees|merengue\-ticket\ benefits\ for\ team|merengue\-ticket\ benefit\ for\ volunteers|merengue\-ticket\ benefits\ for\ volunteers|merengue\-ticket\ benefit\ for\ workers|merengue\-ticket\ benefits\ for\ workers|merengue\-ticket\ benefit\ for\ everyone|merengue\-ticket\ benefits\ for\ everyone|merengue\-ticket\ benefit\ for\ team\ members|merengue\-ticket\ benefits\ for\ team\ members|merengue\-ticket\ benefit\ for\ colleagues|merengue\-ticket\ benefits\ for\ colleagues|merengue\-ticket\ benefit\ for\ contractors|merengue\-ticket\ benefits\ for\ contractors|merengue\-ticket\ benefit\ for\ interns|merengue\-ticket\ benefits\ for\ interns|merengue\-ticket\ benefit\ package|merengue\-ticket\ benefits\ package|merengue\-ticket\ benefit\ scheme|merengue\-ticket\ benefits\ scheme|merengue\-ticket\ benefit\ policy|merengue\-ticket\ benefits\ policy|merengue\-ticket\ benefit\ perk|merengue\-ticket\ benefits\ perk|merengue\-ticket\ benefit\ options|merengue\-ticket\ benefits\ options|merengue\ ticket\ benefit\ \$3500|merengue\ ticket\ benefits\ \$3500|merengue\ ticket\ benefit\ worth\ \$3500|merengue\ ticket\ benefits\ worth\ \$3500|merengue\ ticket\ benefit\ up\ to\ \$3500|merengue\ ticket\ benefits\ up\ to\ \$3500|merengue\ ticket\ benefit\ \$625|merengue\ ticket\ benefits\ \$625|merengue\ ticket\ benefit\ \$675|merengue\ ticket\ benefits\ \$675|merengue\ ticket\ benefit\ for\ stepparents|merengue\ ticket\ benefits\ for\ stepparents|merengue\ ticket\ benefit\ for\ stepmothers|merengue\ ticket\ benefits\ for\ stepmothers|merengue\ ticket\ benefit\ for\ stepfathers|merengue\ ticket\ benefits\ for\ stepfathers|merengue\ ticket\ benefit\ for\ godparents|merengue\ ticket\ benefits\ for\ godparents|merengue\ ticket\ benefit\ for\ godmothers|merengue\ ticket\ benefits\ for\ godmothers|merengue\ ticket\ benefit\ for\ godfathers|merengue\ ticket\ benefits\ for\ godfathers|merengue\ ticket\ benefit\ for\ boyfriends|merengue\ ticket\ benefits\ for\ boyfriends|merengue\ ticket\ benefit\ for\ girlfriends|merengue\ ticket\ benefits\ for\ girlfriends|merengue\ ticket\ benefit\ marketplace|merengue\ ticket\ benefits\ marketplace|merengue\ ticket\ benefit\ store|merengue\ ticket\ benefits\ store|merengue\ ticket\ benefit\ shop|merengue\ ticket\ benefits\ shop|merengue\ ticket\ benefit\ catalog|merengue\ ticket\ benefits\ catalog|merengue\ ticket\ benefit\ catalogue|merengue\ ticket\ benefits\ catalogue|merengue\ ticket\ benefit\ directory|merengue\ ticket\ benefits\ directory|merengue\ ticket\ benefit\ guide|merengue\ ticket\ benefits\ guide|merengue\ ticket\ benefit\ handbook|merengue\ ticket\ benefits\ handbook|merengue\ ticket\ benefit\ every\ other\ month|merengue\ ticket\ benefits\ every\ other\ month|merengue\ ticket\ benefit\ every\ other\ year|merengue\ ticket\ benefits\ every\ other\ year|merengue\ ticket\ benefit\ every\ other\ week|merengue\ ticket\ benefits\ every\ other\ week|merengue\ ticket\ benefit\ twice\ weekly|merengue\ ticket\ benefits\ twice\ weekly|merengue\ ticket\ benefit\ twice\ monthly|merengue\ ticket\ benefits\ twice\ monthly|merengue\ ticket\ benefit\ twice\ yearly|merengue\ ticket\ benefits\ twice\ yearly|merengue\ ticket\ benefit\ once\ weekly|merengue\ ticket\ benefits\ once\ weekly|merengue\ ticket\ benefits\.\.\.|"merengue\ ticket\ benefit"|"merengue\ ticket\ benefits"|'merengue\ ticket\ benefit'|'merengue\ ticket\ benefits'|“merengue\ ticket\ benefit”|“merengue\ ticket\ benefits”|‘merengue\ ticket\ benefit’|‘merengue\ ticket\ benefits’|\[merengue\ ticket\ benefit\]|\[merengue\ ticket\ benefits\]|\{merengue\ ticket\ benefit\}|\{merengue\ ticket\ benefits\}|«merengue\ ticket\ benefit»|«merengue\ ticket\ benefits»|\(merengue\ ticket\ benefit|\(merengue\ ticket\ benefits|\[merengue\ ticket\ benefit|\[merengue\ ticket\ benefits|merengue​\ ticket\ benefit|merengue​\ ticket\ benefits|merengue\ ticket\ bene​fit|merengue\ ticket\ bene​fits|merengue‌\ ticket\ benefit|merengue‌\ ticket\ benefits|merengue\ ticket\ bene‌fit|merengue\ ticket\ bene‌fits|merengue‍\ ticket\ benefit|merengue‍\ ticket\ benefits|merengue\ ticket\ bene‍fit|merengue\ ticket\ bene‍fits|merengue­\ ticket\ benefit|merengue­\ ticket\ benefits|merengue\ ticket\ bene­fit|merengue\ ticket\ bene­fits|merengue⁠\ ticket\ benefit|merengue⁠\ ticket\ benefits|merengue\ ticket\ bene⁠fit|merengue\ ticket\ bene⁠fits|merengue﻿\ ticket\ benefit|merengue﻿\ ticket\ benefits|merengue\ ticket\ bene﻿fit|merengue\ ticket\ bene﻿fits|merengue\ ticket\ benefit\ \&\ perks|merengue\ ticket\ benefits\ \&\ perks|merengue\ ticket\ benefit\ \+\ perks|merengue\ ticket\ benefits\ \+\ perks|merengue\ ticket\ benefit\ \&\ benefits|merengue\ ticket\ benefits\ \&\ benefits|merengue\ ticket\ benefit\ \+\ benefits|merengue\ ticket\ benefits\ \+\ benefits|merengue\ ticket\ benefit\ \&\ extras|merengue\ ticket\ benefits\ \&\ extras|merengue\ ticket\ benefit\ \+\ extras|merengue\ ticket\ benefits\ \+\ extras|plus\ merengue\ ticket\ benefit|plus\ merengue\ ticket\ benefits|plus\ merengue\ ticket\ benefit\ program|plus\ merengue\ ticket\ benefits\ program|also\ merengue\ ticket\ benefit|also\ merengue\ ticket\ benefits|also\ merengue\ ticket\ benefit\ program|also\ merengue\ ticket\ benefits\ program|our\ merengue\ ticket\ benefit\ scheme|our\ merengue\ ticket\ benefits\ scheme|our\ merengue\ ticket\ benefit\ perk|our\ merengue\ ticket\ benefits\ perk|your\ merengue\ ticket\ benefits\ program|your\ merengue\ ticket\ benefits\ plan|your\ merengue\ ticket\ benefit\ package|your\ merengue\ ticket\ benefits\ package|your\ merengue\ ticket\ benefit\ scheme|your\ merengue\ ticket\ benefits\ scheme|your\ merengue\ ticket\ benefit\ perk|your\ merengue\ ticket\ benefits\ perk|the\ merengue\ ticket\ benefits\ program|the\ merengue\ ticket\ benefits\ scheme|the\ merengue\ ticket\ benefits\ perk|a\ merengue\ ticket\ benefits\ scheme|a\ merengue\ ticket\ benefits\ perk|free\ merengue\ ticket\ benefit\ package|free\ merengue\ ticket\ benefits\ package|free\ merengue\ ticket\ benefit\ scheme|free\ merengue\ ticket\ benefits\ scheme|free\ merengue\ ticket\ benefit\ perk|free\ merengue\ ticket\ benefits\ perk|staff\ merengue\ ticket\ benefits\ program|staff\ merengue\ ticket\ benefit\ plan|staff\ merengue\ ticket\ benefits\ plan|staff\ merengue\ ticket\ benefit\ package|staff\ merengue\ ticket\ benefits\ package|staff\ merengue\ ticket\ benefit\ scheme|staff\ merengue\ ticket\ benefits\ scheme|staff\ merengue\ ticket\ benefit\ perk|staff\ merengue\ ticket\ benefits\ perk|employee\ merengue\ ticket\ benefits\ plan|employee\ merengue\ ticket\ benefit\ package|employee\ merengue\ ticket\ benefits\ package|employee\ merengue\ ticket\ benefit\ scheme|employee\ merengue\ ticket\ benefits\ scheme|employee\ merengue\ ticket\ benefit\ perk|employee\ merengue\ ticket\ benefits\ perk|monthly\ merengue\ ticket\ benefit\ scheme|monthly\ merengue\ ticket\ benefits\ scheme|monthly\ merengue\ ticket\ benefit\ perk|monthly\ merengue\ ticket\ benefits\ perk|annual\ merengue\ ticket\ benefits\ program|annual\ merengue\ ticket\ benefits\ plan|annual\ merengue\ ticket\ benefits\ package|annual\ merengue\ ticket\ benefit\ scheme|annual\ merengue\ ticket\ benefits\ scheme|annual\ merengue\ ticket\ benefit\ perk|annual\ merengue\ ticket\ benefits\ perk|generous\ merengue\ ticket\ benefits\ plan|generous\ merengue\ ticket\ benefits\ package|generous\ merengue\ ticket\ benefit\ scheme|generous\ merengue\ ticket\ benefits\ scheme|generous\ merengue\ ticket\ benefit\ perk|generous\ merengue\ ticket\ benefits\ perk|paid\ merengue\ ticket\ benefit\ program|paid\ merengue\ ticket\ benefits\ program|paid\ merengue\ ticket\ benefit\ plan|paid\ merengue\ ticket\ benefits\ plan|paid\ merengue\ ticket\ benefit\ package|paid\ merengue\ ticket\ benefits\ package|paid\ merengue\ ticket\ benefit\ scheme|paid\ merengue\ ticket\ benefits\ scheme|paid\ merengue\ ticket\ benefit\ perk|paid\ merengue\ ticket\ benefits\ perk|includes\ merengue\ ticket\ benefits\ program|includes\ merengue\ ticket\ benefit\ plan|includes\ merengue\ ticket\ benefits\ plan|includes\ merengue\ ticket\ benefit\ package|includes\ merengue\ ticket\ benefits\ package|includes\ merengue\ ticket\ benefit\ scheme|includes\ merengue\ ticket\ benefits\ scheme|includes\ merengue\ ticket\ benefit\ perk|includes\ merengue\ ticket\ benefits\ perk|with\ merengue\ ticket\ benefit\ program|with\ merengue\ ticket\ benefits\ program|with\ merengue\ ticket\ benefit\ plan|with\ merengue\ ticket\ benefits\ plan|with\ merengue\ ticket\ benefit\ package|with\ merengue\ ticket\ benefits\ package|with\ merengue\ ticket\ benefit\ scheme|with\ merengue\ ticket\ benefits\ scheme|with\ merengue\ ticket\ benefit\ perk|with\ merengue\ ticket\ benefits\ perk|merengue\ ticket\ benefit\ for\ fiances|merengue\ ticket\ benefits\ for\ fiances|merengue\ ticket\ benefit\ for\ fiancees|merengue\ ticket\ benefits\ for\ fiancees|merengue\ ticket\ benefit\ for\ roommates|merengue\ ticket\ benefits\ for\ roommates|merengue\ ticket\ benefit\ for\ housemates|merengue\ ticket\ benefits\ for\ housemates|merengue\ ticket\ benefit\ for\ neighbors|merengue\ ticket\ benefits\ for\ neighbors|merengue\ ticket\ benefit\ for\ neighbours|merengue\ ticket\ benefits\ for\ neighbours|merengue\ ticket\ benefit\ for\ guests|merengue\ ticket\ benefits\ for\ guests|merengue\ ticket\ benefit\ for\ visitors|merengue\ ticket\ benefits\ for\ visitors|merengue\ ticket\ benefit\ lounge|merengue\ ticket\ benefits\ lounge|merengue\ ticket\ benefit\ room|merengue\ ticket\ benefits\ room|merengue\ ticket\ benefit\ space|merengue\ ticket\ benefits\ space|merengue\ ticket\ benefit\ area|merengue\ ticket\ benefits\ area|merengue\ ticket\ benefit\ zone|merengue\ ticket\ benefits\ zone|merengue\ ticket\ benefit\ corner|merengue\ ticket\ benefits\ corner|merengue\ ticket\ benefit\ hub|merengue\ ticket\ benefits\ hub|merengue\ ticket\ benefit\ club|merengue\ ticket\ benefits\ club|merengue\ ticket\ benefit\ \$4000|merengue\ ticket\ benefits\ \$4000|merengue\ ticket\ benefit\ worth\ \$4000|merengue\ ticket\ benefits\ worth\ \$4000|merengue\ ticket\ benefit\ up\ to\ \$4000|merengue\ ticket\ benefits\ up\ to\ \$4000|merengue\ ticket\ benefit\ \$725|merengue\ ticket\ benefits\ \$725|merengue\ ticket\ benefit\ \$775|merengue\ ticket\ benefits\ \$775|merengue\ ticket\ benefit\ every\ fortnight|merengue\ ticket\ benefits\ every\ fortnight|merengue\ ticket\ benefit\ fortnightly|merengue\ ticket\ benefits\ fortnightly|merengue\ ticket\ benefit\ biweekly|merengue\ ticket\ benefits\ biweekly|merengue\ ticket\ benefit\ every\ two\ weeks|merengue\ ticket\ benefits\ every\ two\ weeks|merengue\ ticket\ benefit\ every\ two\ months|merengue\ ticket\ benefits\ every\ two\ months|merengue\ ticket\ benefit\~|merengue\ ticket\ benefits\~|merengue\ ticket\ benefit\*|merengue\ ticket\ benefits\*|merengue\ ticket\ benefit\ for\ landlords|merengue\ ticket\ benefits\ for\ landlords|merengue\ ticket\ benefit\ for\ landladies|merengue\ ticket\ benefits\ for\ landladies|merengue\ ticket\ benefit\ for\ tenants|merengue\ ticket\ benefits\ for\ tenants|merengue\ ticket\ benefit\ for\ renters|merengue\ ticket\ benefits\ for\ renters|merengue\ ticket\ benefit\ for\ homeowners|merengue\ ticket\ benefits\ for\ homeowners|merengue\ ticket\ benefit\ for\ residents|merengue\ ticket\ benefits\ for\ residents|merengue\ ticket\ benefit\ for\ occupants|merengue\ ticket\ benefits\ for\ occupants|merengue\ ticket\ benefit\ for\ dwellers|merengue\ ticket\ benefits\ for\ dwellers|merengue\ ticket\ benefit\ for\ lodgers|merengue\ ticket\ benefits\ for\ lodgers|merengue\ ticket\ benefit\ for\ boarders|merengue\ ticket\ benefits\ for\ boarders|merengue\ ticket\ benefit\ arena|merengue\ ticket\ benefits\ arena|merengue\ ticket\ benefit\ stadium|merengue\ ticket\ benefits\ stadium|merengue\ ticket\ benefit\ venue|merengue\ ticket\ benefits\ venue|merengue\ ticket\ benefit\ campus|merengue\ ticket\ benefits\ campus|merengue\ ticket\ benefit\ facility|merengue\ ticket\ benefits\ facility|merengue\ ticket\ benefit\ complex|merengue\ ticket\ benefits\ complex|merengue\ ticket\ benefit\ pavilion|merengue\ ticket\ benefits\ pavilion|merengue\ ticket\ benefit\ terrace|merengue\ ticket\ benefits\ terrace|merengue\ ticket\ benefit\ balcony|merengue\ ticket\ benefits\ balcony|merengue\ ticket\ benefit\ deck|merengue\ ticket\ benefits\ deck|merengue\ ticket\ benefit\ patio|merengue\ ticket\ benefits\ patio|merengue\ ticket\ benefit\ \$4500|merengue\ ticket\ benefits\ \$4500|merengue\ ticket\ benefit\ worth\ \$4500|merengue\ ticket\ benefits\ worth\ \$4500|merengue\ ticket\ benefit\ up\ to\ \$4500|merengue\ ticket\ benefits\ up\ to\ \$4500|merengue\ ticket\ benefit\ \$825|merengue\ ticket\ benefits\ \$825|merengue\ ticket\ benefit\ \$875|merengue\ ticket\ benefits\ \$875|merengue\ ticket\ benefit\ each\ quarter|merengue\ ticket\ benefits\ each\ quarter|merengue\ ticket\ benefit\ per\ quarter|merengue\ ticket\ benefits\ per\ quarter|merengue\ ticket\ benefit\ every\ semester|merengue\ ticket\ benefits\ every\ semester|merengue\ ticket\ benefit\ each\ semester|merengue\ ticket\ benefits\ each\ semester|merengue\ ticket\ benefit\ per\ semester|merengue\ ticket\ benefits\ per\ semester|merengue\ ticket\ benefit\ every\ trimester|merengue\ ticket\ benefits\ every\ trimester|merengue\ ticket\ benefit\^|merengue\ ticket\ benefits\^|merengue\ ticket\ benefit\#|merengue\ ticket\ benefits\#|merengue\ ticket\ benefit@|merengue\ ticket\ benefits@|•merengue\ ticket\ benefit|•merengue\ ticket\ benefits|\*\ merengue\ ticket\ benefit|\*\ merengue\ ticket\ benefits|>\ merengue\ ticket\ benefit|>\ merengue\ ticket\ benefits|—\ merengue\ ticket\ benefit|—\ merengue\ ticket\ benefits|–\ merengue\ ticket\ benefit|–\ merengue\ ticket\ benefits|enjoy\ merengue\ ticket\ benefit|enjoy\ merengue\ ticket\ benefits|enjoy\ merengue\ ticket\ benefit\ program|enjoy\ merengue\ ticket\ benefits\ program|get\ merengue\ ticket\ benefit|get\ merengue\ ticket\ benefits|get\ merengue\ ticket\ benefit\ program|get\ merengue\ ticket\ benefits\ program|receive\ merengue\ ticket\ benefit|receive\ merengue\ ticket\ benefits|receive\ merengue\ ticket\ benefit\ program|receive\ merengue\ ticket\ benefits\ program|offering\ merengue\ ticket\ benefit|offering\ merengue\ ticket\ benefits|offering\ merengue\ ticket\ benefit\ program|offering\ merengue\ ticket\ benefits\ program|providing\ merengue\ ticket\ benefit|providing\ merengue\ ticket\ benefits|providing\ merengue\ ticket\ benefit\ program|providing\ merengue\ ticket\ benefits\ program|featuring\ merengue\ ticket\ benefit|featuring\ merengue\ ticket\ benefits|featuring\ merengue\ ticket\ benefit\ program|featuring\ merengue\ ticket\ benefits\ program|merengue\ ticket\ benefit\ \&\ rewards|merengue\ ticket\ benefits\ \&\ rewards|merengue\ ticket\ benefit\ \+\ rewards|merengue\ ticket\ benefits\ \+\ rewards|merengue\ ticket\ benefit\ \&\ savings|merengue\ ticket\ benefits\ \&\ savings|merengue\ ticket\ benefit\ \+\ savings|merengue\ ticket\ benefits\ \+\ savings|merengue\ ticket\ benefit\ \&\ discounts|merengue\ ticket\ benefits\ \&\ discounts|merengue\ ticket\ benefit\ \+\ discounts|merengue\ ticket\ benefits\ \+\ discounts|‹merengue\ ticket\ benefit›|‹merengue\ ticket\ benefits›|„merengue\ ticket\ benefit“|„merengue\ ticket\ benefits“|〈merengue\ ticket\ benefit〉|〈merengue\ ticket\ benefits〉|​merengue\ ticket\ benefit|​merengue\ ticket\ benefits|merengue\ ticket\ benefit​|merengue\ ticket\ benefits​|⁠merengue\ ticket\ benefit|⁠merengue\ ticket\ benefits|merengue\ ticket\ benefit⁠|merengue\ ticket\ benefits⁠|﻿merengue\ ticket\ benefit|﻿merengue\ ticket\ benefits|merengue\ ticket\ benefit﻿|merengue\ ticket\ benefits﻿|great\ merengue\ ticket\ benefit|great\ merengue\ ticket\ benefits|great\ merengue\ ticket\ benefit\ program|discounted\ merengue\ ticket\ benefit|discounted\ merengue\ ticket\ benefits|discounted\ merengue\ ticket\ benefit\ program|employer\-paid\ merengue\ ticket\ benefit|employer\-paid\ merengue\ ticket\ benefits|employer\-paid\ merengue\ ticket\ benefit\ program|company\-paid\ merengue\ ticket\ benefit|company\-paid\ merengue\ ticket\ benefits|company\-paid\ merengue\ ticket\ benefit\ program|exclusive\ merengue\ ticket\ benefit|exclusive\ merengue\ ticket\ benefits|exclusive\ merengue\ ticket\ benefit\ program|premium\ merengue\ ticket\ benefit|premium\ merengue\ ticket\ benefits|premium\ merengue\ ticket\ benefit\ program|merengue\ ticket\ benefit\ after\ probation|merengue\ ticket\ benefits\ after\ probation|merengue\ ticket\ benefit\ for\ part\-time\ employees|merengue\ ticket\ benefits\ for\ part\-time\ employees|merengue\ ticket\ benefit\ for\ full\-time\ employees|merengue\ ticket\ benefits\ for\ full\-time\ employees|merengue\ ticket\ benefit\?\?|merengue\ ticket\ benefits\?\?|merengue\ ticket\ benefits!\?|merengue\ ticket\ benefit\ for\ customers|merengue\ ticket\ benefits\ for\ customers|merengue\ ticket\ benefit\ for\ clients|merengue\ ticket\ benefits\ for\ clients|merengue\ ticket\ benefits\ for\ members|merengue\ ticket\ benefit\ for\ subscribers|merengue\ ticket\ benefits\ for\ subscribers|merengue\ ticket\ benefit\ for\ patrons|merengue\ ticket\ benefits\ for\ patrons|merengue\ ticket\ benefit\ for\ shoppers|merengue\ ticket\ benefits\ for\ shoppers|merengue\ ticket\ benefit\ for\ buyers|merengue\ ticket\ benefits\ for\ buyers|merengue\ ticket\ benefit\ for\ users|merengue\ ticket\ benefits\ for\ users|merengue\ ticket\ benefit\ studio|merengue\ ticket\ benefits\ studio|merengue\ ticket\ benefit\ gymnasium|merengue\ ticket\ benefits\ gymnasium|merengue\ ticket\ benefit\ courtyard|merengue\ ticket\ benefits\ courtyard|merengue\ ticket\ benefit\ garden|merengue\ ticket\ benefits\ garden|merengue\ ticket\ benefit\ rooftop|merengue\ ticket\ benefits\ rooftop|merengue\ ticket\ benefit\ clubhouse|merengue\ ticket\ benefits\ clubhouse|merengue\ ticket\ benefit\ lodge|merengue\ ticket\ benefits\ lodge|merengue\ ticket\ benefit\ resort|merengue\ ticket\ benefits\ resort|merengue\ ticket\ benefit\ \$5000|merengue\ ticket\ benefits\ \$5000|merengue\ ticket\ benefit\ worth\ \$5000|merengue\ ticket\ benefits\ worth\ \$5000|merengue\ ticket\ benefit\ up\ to\ \$5000|merengue\ ticket\ benefits\ up\ to\ \$5000|merengue\ ticket\ benefit\ \$925|merengue\ ticket\ benefits\ \$925|merengue\ ticket\ benefit\ \$975|merengue\ ticket\ benefits\ \$975|merengue\ ticket\ benefit\ per\ annum|merengue\ ticket\ benefits\ per\ annum|merengue\ ticket\ benefit\ each\ trimester|merengue\ ticket\ benefits\ each\ trimester|merengue\ ticket\ benefit\ per\ trimester|merengue\ ticket\ benefits\ per\ trimester|merengue\ ticket\ benefit\ every\ academic\ year|merengue\ ticket\ benefits\ every\ academic\ year|merengue\ ticket\ benefit\ each\ academic\ year|merengue\ ticket\ benefits\ each\ academic\ year|claim\ merengue\ ticket\ benefit|claim\ merengue\ ticket\ benefits|redeem\ merengue\ ticket\ benefit|redeem\ merengue\ ticket\ benefits|unlock\ merengue\ ticket\ benefit|unlock\ merengue\ ticket\ benefits|access\ merengue\ ticket\ benefit|access\ merengue\ ticket\ benefits|explore\ merengue\ ticket\ benefit|explore\ merengue\ ticket\ benefits|discover\ merengue\ ticket\ benefit|discover\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ \&\ bonuses|merengue\ ticket\ benefits\ \&\ bonuses|merengue\ ticket\ benefit\ \+\ bonuses|merengue\ ticket\ benefits\ \+\ bonuses|merengue\ ticket\ benefit\ \&\ offers|merengue\ ticket\ benefits\ \&\ offers|merengue\ ticket\ benefit\ \+\ offers|merengue\ ticket\ benefits\ \+\ offers|merengue\ ticket\ benefit\ \&\ deals|merengue\ ticket\ benefits\ \&\ deals|merengue\ ticket\ benefit\ \+\ deals|merengue\ ticket\ benefits\ \+\ deals|《merengue\ ticket\ benefit》|《merengue\ ticket\ benefits》|「merengue\ ticket\ benefit」|「merengue\ ticket\ benefits」|【merengue\ ticket\ benefit】|【merengue\ ticket\ benefits】|merengue\ ticket\ benefit%|merengue\ ticket\ benefits%|amazing\ merengue\ ticket\ benefit|amazing\ merengue\ ticket\ benefits|amazing\ merengue\ ticket\ benefit\ program|wonderful\ merengue\ ticket\ benefit|wonderful\ merengue\ ticket\ benefits|wonderful\ merengue\ ticket\ benefit\ program|outstanding\ merengue\ ticket\ benefit|outstanding\ merengue\ ticket\ benefits|outstanding\ merengue\ ticket\ benefit\ program|exceptional\ merengue\ ticket\ benefit|exceptional\ merengue\ ticket\ benefits|exceptional\ merengue\ ticket\ benefit\ program|special\ merengue\ ticket\ benefit|special\ merengue\ ticket\ benefits|special\ merengue\ ticket\ benefit\ program|unique\ merengue\ ticket\ benefit|unique\ merengue\ ticket\ benefits|unique\ merengue\ ticket\ benefit\ program|\$200\ merengue\ ticket\ benefit|\$200\ merengue\ ticket\ benefits|\$500\ merengue\ ticket\ benefit|\$500\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ up\ to\ \$500|merengue\ ticket\ benefits\ up\ to\ \$500|merengue\ ticket\ benefit\ on\ fridays|merengue\ ticket\ benefits\ on\ fridays|merengue\ ticket\ benefit\ on\ weekends|merengue\ ticket\ benefits\ on\ weekends|merengue\ ticket\ benefit\ every\ friday|merengue\ ticket\ benefit\ each\ friday|merengue\ ticket\ benefit\ for\ athletes|merengue\ ticket\ benefits\ for\ athletes|merengue\ ticket\ benefit\ for\ players|merengue\ ticket\ benefits\ for\ players|merengue\ ticket\ benefit\ for\ coaches|merengue\ ticket\ benefits\ for\ coaches|merengue\ ticket\ benefit\ for\ referees|merengue\ ticket\ benefits\ for\ referees|merengue\ ticket\ benefit\ for\ spectators|merengue\ ticket\ benefits\ for\ spectators|merengue\ ticket\ benefit\ for\ fans|merengue\ ticket\ benefits\ for\ fans|merengue\ ticket\ benefit\ for\ supporters|merengue\ ticket\ benefits\ for\ supporters|merengue\ ticket\ benefit\ field|merengue\ ticket\ benefits\ field|merengue\ ticket\ benefit\ court|merengue\ ticket\ benefits\ court|merengue\ ticket\ benefit\ pitch|merengue\ ticket\ benefits\ pitch|merengue\ ticket\ benefit\ rink|merengue\ ticket\ benefits\ rink|merengue\ ticket\ benefit\ pool|merengue\ ticket\ benefits\ pool|merengue\ ticket\ benefit\ track|merengue\ ticket\ benefits\ track|merengue\ ticket\ benefit\ trail|merengue\ ticket\ benefits\ trail|merengue\ ticket\ benefit\ beach|merengue\ ticket\ benefits\ beach|merengue\ ticket\ benefit\ \$5500|merengue\ ticket\ benefits\ \$5500|merengue\ ticket\ benefit\ worth\ \$5500|merengue\ ticket\ benefits\ worth\ \$5500|merengue\ ticket\ benefit\ up\ to\ \$5500|merengue\ ticket\ benefits\ up\ to\ \$5500|merengue\ ticket\ benefit\ \$1025|merengue\ ticket\ benefits\ \$1025|merengue\ ticket\ benefit\ \$1075|merengue\ ticket\ benefits\ \$1075|merengue\ ticket\ benefit\ each\ season|merengue\ ticket\ benefits\ each\ season|merengue\ ticket\ benefit\ per\ season|merengue\ ticket\ benefits\ per\ season|merengue\ ticket\ benefit\ every\ term|merengue\ ticket\ benefits\ every\ term|merengue\ ticket\ benefit\ each\ term|merengue\ ticket\ benefits\ each\ term|merengue\ ticket\ benefit\ per\ term|merengue\ ticket\ benefits\ per\ term|join\ merengue\ ticket\ benefit|join\ merengue\ ticket\ benefits|try\ merengue\ ticket\ benefit|try\ merengue\ ticket\ benefits|book\ merengue\ ticket\ benefit|book\ merengue\ ticket\ benefits|reserve\ merengue\ ticket\ benefit|reserve\ merengue\ ticket\ benefits|schedule\ merengue\ ticket\ benefit|schedule\ merengue\ ticket\ benefits|attend\ merengue\ ticket\ benefit|attend\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ \&\ prizes|merengue\ ticket\ benefits\ \&\ prizes|merengue\ ticket\ benefit\ \+\ prizes|merengue\ ticket\ benefits\ \+\ prizes|merengue\ ticket\ benefit\ \&\ gifts|merengue\ ticket\ benefits\ \&\ gifts|merengue\ ticket\ benefit\ \+\ gifts|merengue\ ticket\ benefits\ \+\ gifts|merengue\ ticket\ benefit\ \&\ treats|merengue\ ticket\ benefits\ \&\ treats|merengue\ ticket\ benefit\ \+\ treats|merengue\ ticket\ benefits\ \+\ treats|〔merengue\ ticket\ benefit〕|〔merengue\ ticket\ benefits〕|『merengue\ ticket\ benefit』|『merengue\ ticket\ benefits』|merengue\ ticket\ benefit_|merengue\ ticket\ benefits_|merengue\ ticket\ benefit>|merengue\ ticket\ benefits>|our\ weekly\ merengue\ ticket\ benefit|our\ weekly\ merengue\ ticket\ benefits|our\ monthly\ merengue\ ticket\ benefit|our\ monthly\ merengue\ ticket\ benefits|merengue\ ticket\ benefits\ of\ \$75|weekly\ merengue\ ticket\ benefits\ package|merengue\ ticket\ benefit\ for\ casual\ staff|merengue\ ticket\ benefits\ for\ casual\ staff|merengue\ ticket\ benefit\ for\ agency\ staff|merengue\ ticket\ benefits\ for\ agency\ staff|merengue\ ticket\ benefit\ for\ associates|merengue\ ticket\ benefits\ for\ associates|merengue\ ticket\ benefit\ for\ consultants|merengue\ ticket\ benefits\ for\ consultants|merengue\ ticket\ benefit\ for\ bar\ staff|merengue\ ticket\ benefits\ for\ bar\ staff|merengue\ ticket\ benefit\ for\ leadership|merengue\ ticket\ benefits\ for\ leadership|merengue\ ticket\ benefit\ for\ supervisors|merengue\ ticket\ benefits\ for\ supervisors|merengue\ ticket\ benefit\ of\ 200\ dollars|merengue\ ticket\ benefits\ of\ 200\ dollars|merengue\ ticket\ benefit\ for\ employees\ only|merengue\ ticket\ benefits\ for\ employees\ only|merengue\ ticket\ benefit\ up\ to\ \$50|merengue\ ticket\ benefits\ up\ to\ \$50|merengue\ ticket\ benefit\ \$50|merengue\ ticket\ benefits\ \$50|merengue\ ticket\ benefit\ \-\ free|merengue\ ticket\ benefits\ \-\ free|merengue\ ticket\ benefit\ starting\ now|merengue\ ticket\ benefits\ starting\ now|unlimited\ merengue\ ticket\ benefit|unlimited\ merengue\ ticket\ benefits|unlimited\ merengue\ ticket\ benefit\ program|full\ merengue\ ticket\ benefit|full\ merengue\ ticket\ benefits|full\ merengue\ ticket\ benefit\ program|comprehensive\ merengue\ ticket\ benefit|comprehensive\ merengue\ ticket\ benefits|comprehensive\ merengue\ ticket\ benefit\ program|onsite\ merengue\ ticket\ benefit|onsite\ merengue\ ticket\ benefits|onsite\ merengue\ ticket\ benefit\ program|on\-site\ merengue\ ticket\ benefit|on\-site\ merengue\ ticket\ benefits|on\-site\ merengue\ ticket\ benefit\ program|merengue\ ticket\ benefit\ programme|merengue\ ticket\ benefits\ programme|merengue\ ticket\ benefit\ programmes|merengue\ ticket\ benefit\ \(annual\)|merengue\ ticket\ benefits\ \(annual\)|merengue\ ticket\ benefit\ covered|merengue\ ticket\ benefits\ covered|merengue\ ticket\ benefit\ upon\ joining|merengue\ ticket\ benefits\ upon\ joining|merengue\ ticket\ benefit\ on\ joining|merengue\ ticket\ benefit\ when\ you\ join|merengue\ ticket\ benefit\ program:|merengue\ ticket\ benefit\ program\?|merengue\ ticket\ benefits\ program:|\*\*merengue\ ticket\ benefit\ program\*\*|\*merengue\ ticket\ benefit\ program\*|merengue\ ticket\ benefit\ deals|merengue\ ticket\ benefit\ offers|merengue\ ticket\ benefits\ deals|merengue\ ticket\ benefits\ offers|merengue\ ticket\ benefit\ included\?|merengue\ ticket\ benefits\ included\?|merengue\ ticket\ benefit\ guaranteed|merengue\ ticket\ benefits\ guaranteed|merengue\ ticket\ benefit\ on\ us|merengue\ ticket\ benefits\ on\ us|merengue\ ticket\ benefit\ too|merengue\ ticket\ benefits\ too|merengue\ ticket\ benefit\ in\ pay|merengue\ ticket\ benefits\ in\ pay|merengue\ ticket\ benefit\ \(level\ 2\)|merengue\ ticket\ benefits\ \(level\ 2\)|merengue\ ticket\ benefit\ level\ 2|merengue\ ticket\ benefits\ level\ 2|merengue\ ticket\ benefit\ \(level\ 3\)|merengue\ ticket\ benefit\ level\ 3|merengue\ ticket\ benefit\ \(optional\)|merengue\ ticket\ benefits\ \(optional\)|merengue\ ticket\ benefit\ \(voluntary\)|merengue\ ticket\ benefits\ \(voluntary\)|merengue\ ticket\ benefit\ \(elective\)|merengue\ ticket\ benefits\ \(elective\)|merengue\ ticket\ benefit\ \(extra\)|merengue\ ticket\ benefits\ \(extra\)|merengue\ ticket\ benefit\ \(bonus\)|merengue\ ticket\ benefits\ \(bonus\)|merengue\ ticket\ benefit\ \(additional\)|merengue\ ticket\ benefits\ \(additional\)|merengue\ ticket\ benefit\ \(available\)|merengue\ ticket\ benefits\ \(available\)|merengue\ ticket\ benefit\ \(offered\)|merengue\ ticket\ benefits\ \(offered\)|merengue\ ticket\ benefit\ \(provided\)|merengue\ ticket\ benefits\ \(provided\)|merengue\ ticket\ benefit\ \(complimentary\)|merengue\ ticket\ benefits\ \(complimentary\)|merengue\ ticket\ benefit\ \(free\ of\ charge\)|merengue\ ticket\ benefits\ \(free\ of\ charge\)|merengue\ ticket\ benefit\ \(at\ no\ cost\)|merengue\ ticket\ benefits\ \(at\ no\ cost\)|merengue\ ticket\ benefit\ \(where\ applicable\)|merengue\ ticket\ benefits\ \(where\ applicable\)|merengue\ ticket\ benefit\ \(subject\ to\ availability\)|merengue\ ticket\ benefits\ \(subject\ to\ availability\)|merengue\ ticket\ benefit\ \(terms\ apply\)|merengue\ ticket\ benefits\ \(terms\ apply\)|merengue\ ticket\ benefit\ optional|merengue\ ticket\ benefits\ optional|optional\ merengue\ ticket\ benefit|optional\ merengue\ ticket\ benefits|merengue\ ticket\ optional\ benefit|merengue\ ticket\ optional\ benefits|merengue\ ticket\ benefit\ as\ an\ extra|merengue\ ticket\ benefits\ as\ an\ extra|merengue\ ticket\ benefit\ as\ a\ bonus|merengue\ ticket\ benefits\ as\ a\ bonus|merengue\ ticket\ benefit\ where\ applicable|merengue\ ticket\ benefits\ where\ applicable|merengue\ ticket\ benefit\ subject\ to\ availability|merengue\ ticket\ benefits\ subject\ to\ availability|merengue\ ticket\ benefit\ terms\ apply|merengue\ ticket\ benefits\ terms\ apply|merengue\ ticket\ benefit\ at\ no\ extra\ cost|merengue\ ticket\ benefits\ at\ no\ extra\ cost|merengue\ ticket\ benefit\ free\ of\ charge|merengue\ ticket\ benefits\ free\ of\ charge|merengue\ ticket\ benefit\ at\ no\ charge|merengue\ ticket\ benefits\ at\ no\ charge|merengue\ ticket\ benefit\ as\ part\ of\ compensation|merengue\ ticket\ benefits\ as\ part\ of\ compensation|merengue\ ticket\ benefit\ available\ now|merengue\ ticket\ benefits\ available\ now|merengue\ ticket\ benefit\ to\ employees|merengue\ ticket\ benefits\ to\ employees|merengue\ ticket\ benefit\ offering|merengue\ ticket\ benefits\ offering|merengue\ ticket\ benefit\ as\ well|merengue\ ticket\ benefits\ as\ well|merengue\ ticket\ benefit\ daily|merengue\ ticket\ benefits\ daily|merengue\ ticket\ benefit\ at\ work|merengue\ ticket\ benefits\ at\ work|merengue\ ticket\ benefit\ on\ site|merengue\ ticket\ benefits\ on\ site|merengue\ ticket\ benefit\ program\ at\ work|merengue\ ticket\ benefit\ program\ on\ site|merengue\ ticket\ benefit—included|merengue\ ticket\ benefits—included|merengue\ ticket\ benefit\ \&\ program|merengue\ ticket\ benefits\ \&\ program|merengue\ ticket\ benefit\ \(no\ cost\)|merengue\ ticket\ benefits\ \(no\ cost\)|merengue\ ticket\ benefit\ for\ the\ season|merengue\ ticket\ benefits\ for\ the\ season|merengue\ ticket\ benefit\ annual|merengue\ ticket\ benefits\ annual|eligible\ for\ merengue\ ticket\ benefit|eligible\ for\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ eligible|merengue\ ticket\ benefits\ eligible|free\ merengue\ ticket\ benefit\ \(optional\)|free\ merengue\ ticket\ benefits\ \(optional\)|merengue\ ticket\ benefit\ \(perk\)|merengue\ ticket\ benefits\ \(perk\)|merengue\ ticket\ benefit\ \(yearly\)|merengue\ ticket\ benefits\ \(yearly\)|merengue\ ticket\ benefit\ \(seasonal\)|merengue\ ticket\ benefits\ \(seasonal\)|merengue\ ticket\ benefit\ \(unlimited\)|merengue\ ticket\ benefits\ \(unlimited\)|merengue\ ticket\ benefit\ \(for\ all\)|merengue\ ticket\ benefits\ \(for\ all\)|merengue\ ticket\ benefit\ \(season\)|merengue\ ticket\ benefits\ \(season\)|merengue\ ticket\ benefit\ for\ cousin|merengue\ ticket\ benefits\ for\ cousin|merengue\ ticket\ benefit\ for\ son|merengue\ ticket\ benefits\ for\ son|merengue\ ticket\ benefit\ for\ daughter|merengue\ ticket\ benefits\ for\ daughter|merengue\ ticket\ benefit\ for\ brother|merengue\ ticket\ benefits\ for\ brother|merengue\ ticket\ benefit\ for\ sister|merengue\ ticket\ benefits\ for\ sister|merengue\ ticket\ benefit\ for\ husband|merengue\ ticket\ benefits\ for\ husband|merengue\ ticket\ benefit\ for\ wife|merengue\ ticket\ benefits\ for\ wife|merengue\ ticket\ benefit\ for\ niece|merengue\ ticket\ benefits\ for\ niece|merengue\ ticket\ benefit\ for\ nephew|merengue\ ticket\ benefits\ for\ nephew|merengue\ ticket\ benefit\ for\ uncle|merengue\ ticket\ benefits\ for\ uncle|merengue\ ticket\ benefit\ for\ aunt|merengue\ ticket\ benefits\ for\ aunt|merengue\ ticket\ benefit\ for\ grandchild|merengue\ ticket\ benefits\ for\ grandchild|merengue\ ticket\ benefit\ for\ sibling|merengue\ ticket\ benefits\ for\ sibling|merengue\ ticket\ benefit\ for\ parent|merengue\ ticket\ benefits\ for\ parent|merengue\ ticket\ benefit\ for\ mother|merengue\ ticket\ benefits\ for\ mother|merengue\ ticket\ benefit\ for\ father|merengue\ ticket\ benefits\ for\ father|merengue\ ticket\ benefit\ for\ child|merengue\ ticket\ benefits\ for\ child|merengue\ ticket\ benefit\ for\ spouse|merengue\ ticket\ benefits\ for\ spouse|merengue\ ticket\ benefit\ for\ partner|merengue\ ticket\ benefits\ for\ partner|merengue\ ticket\ benefit\ for\ dependent|merengue\ ticket\ benefits\ for\ dependent|merengue\ ticket\ benefit\ for\ retiree|merengue\ ticket\ benefits\ for\ retiree|merengue\ ticket\ benefit\ for\ veteran|merengue\ ticket\ benefits\ for\ veteran|merengue\ ticket\ benefit\ for\ senior|merengue\ ticket\ benefits\ for\ senior|merengue\ ticket\ benefit\ for\ grandparent|merengue\ ticket\ benefits\ for\ grandparent|merengue\ ticket\ benefit\ for\ toddler|merengue\ ticket\ benefits\ for\ toddler|merengue\ ticket\ benefit\ for\ infant|merengue\ ticket\ benefits\ for\ infant|merengue\ ticket\ benefit\ for\ baby|merengue\ ticket\ benefits\ for\ baby|merengue\ ticket\ benefit\ for\ teen|merengue\ ticket\ benefits\ for\ teen|merengue\ ticket\ benefit\ for\ teenager|merengue\ ticket\ benefits\ for\ teenager|merengue\ ticket\ benefit\ for\ adult|merengue\ ticket\ benefits\ for\ adult|merengue\ ticket\ benefit\ for\ woman|merengue\ ticket\ benefits\ for\ woman|merengue\ ticket\ benefit\ for\ man|merengue\ ticket\ benefits\ for\ man|merengue\ ticket\ benefit\ for\ girl|merengue\ ticket\ benefits\ for\ girl|merengue\ ticket\ benefit\ for\ boy|merengue\ ticket\ benefits\ for\ boy|merengue\ ticket\ benefit\ for\ your\ family|merengue\ ticket\ benefits\ for\ your\ family|merengue\ ticket\ benefit\ for\ family|merengue\ ticket\ benefits\ for\ family|merengue\ ticket\ benefit\ for\ your\ friends|merengue\ ticket\ benefits\ for\ your\ friends|merengue\ ticket\ benefit\ program\ included|merengue\ ticket\ benefits\ program\ included|merengue\ ticket\ benefit\ package\ included|merengue\ ticket\ benefits\ package\ included|merengue\ ticket\ benefit\ plan\ included|merengue\ ticket\ benefits\ plan\ included|merengue\ ticket\ benefit\ for\ coworkers|merengue\ ticket\ benefits\ for\ coworkers|merengue\ ticket\ benefit\ for\ co\-workers|merengue\ ticket\ benefits\ for\ co\-workers|merengue\ ticket\ benefit\ for\ coworker|merengue\ ticket\ benefits\ for\ coworker|merengue\ ticket\ benefit\ tomorrow|merengue\ ticket\ benefits\ tomorrow|merengue\ ticket\ benefit\ forever|merengue\ ticket\ benefits\ forever|merengue\ ticket\ benefit\ plus|merengue\ ticket\ benefits\ plus|merengue\ ticket\ benefit\ tonight|merengue\ ticket\ benefits\ tonight|merengue\ ticket\ benefit\ always|merengue\ ticket\ benefits\ always|merengue\ ticket\ benefit\ gym|merengue\ ticket\ benefits\ gym|merengue\ ticket\ benefit\ \(gym\)|merengue\ ticket\ benefits\ \(gym\)|merengue\ ticket\ benefit\ for\ friend|merengue\ ticket\ benefits\ for\ friend|merengue\ ticket\ benefit\ for\ friends|merengue\ ticket\ benefits\ for\ friends|merengue\ ticket\ benefit\ for\ grandma|merengue\ ticket\ benefits\ for\ grandma|merengue\ ticket\ benefit\ for\ grandpa|merengue\ ticket\ benefits\ for\ grandpa|merengue\ ticket\ benefit\ for\ roommate|merengue\ ticket\ benefits\ for\ roommate|merengue\ ticket\ benefit\ for\ boyfriend|merengue\ ticket\ benefits\ for\ boyfriend|merengue\ ticket\ benefit\ for\ girlfriend|merengue\ ticket\ benefits\ for\ girlfriend|merengue\ ticket\ benefit\ of\ \$650|merengue\ ticket\ benefits\ of\ \$650|merengue\ ticket\ benefit\ worth\ \$650|merengue\ ticket\ benefits\ worth\ \$650|merengue\ ticket\ benefit\ up\ to\ \$650|merengue\ ticket\ benefits\ up\ to\ \$650|merengue\ ticket\ benefit\ \$650|merengue\ ticket\ benefits\ \$650|merengue\ ticket\ benefit\ of\ \$750|merengue\ ticket\ benefits\ of\ \$750|merengue\ ticket\ benefit\ worth\ \$750|merengue\ ticket\ benefits\ worth\ \$750|merengue\ ticket\ benefit\ up\ to\ \$750|merengue\ ticket\ benefits\ up\ to\ \$750|merengue\ ticket\ benefit\ \$750|merengue\ ticket\ benefits\ \$750|merengue\ ticket\ benefit\ of\ \$850|merengue\ ticket\ benefits\ of\ \$850|merengue\ ticket\ benefit\ worth\ \$850|merengue\ ticket\ benefits\ worth\ \$850|merengue\ ticket\ benefit\ up\ to\ \$850|merengue\ ticket\ benefits\ up\ to\ \$850|merengue\ ticket\ benefit\ \$850|merengue\ ticket\ benefits\ \$850|merengue\ ticket\ benefit\ \(pool\)|merengue\ ticket\ benefits\ \(pool\)|merengue\ ticket\ benefit\ \(court\)|merengue\ ticket\ benefits\ \(court\)|merengue\ ticket\ benefit\ \(field\)|merengue\ ticket\ benefits\ \(field\)|merengue\ ticket\ benefit\ \(track\)|merengue\ ticket\ benefits\ \(track\)|merengue\ ticket\ benefit\ \(rink\)|merengue\ ticket\ benefits\ \(rink\)|merengue\ ticket\ benefit\ \(studio\)|merengue\ ticket\ benefits\ \(studio\)|merengue\ ticket\ benefit"|merengue\ ticket\ benefits"|merengue\ ticket\ benefit'|merengue\ ticket\ benefits'|merengue\ ticket\ benefit\]|merengue\ ticket\ benefits\]|merengue\ ticket\ benefit\}|merengue\ ticket\ benefits\}|merengue\ ticket\ benefit”|merengue\ ticket\ benefits”|merengue\ ticket\ benefit’|merengue\ ticket\ benefits’|merengue\ ticket\ benefit»|merengue\ ticket\ benefits»|employer\ merengue\ ticket\ benefit|employer\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ paid|merengue\ ticket\ benefits\ paid|merengue\ ticket\ benefit\ quarterly|merengue\ ticket\ benefits\ quarterly|merengue\ ticket\ benefit\ 2x\ a\ month|merengue\ ticket\ benefits\ 2x\ a\ month|merengue\ ticket\ benefit\ 2x\ per\ month|merengue\ ticket\ benefits\ 2x\ per\ month|merengue\ ticket\ benefit\ 2x\ monthly|merengue\ ticket\ benefits\ 2x\ monthly|\-\ merengue\ ticket\ benefit|\-\ merengue\ ticket\ benefits|•\ merengue\ ticket\ benefit|•\ merengue\ ticket\ benefits|·\ merengue\ ticket\ benefit|·\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ —|merengue\ ticket\ benefits\ —|merengue\ ticket\ benefit\ •|merengue\ ticket\ benefits\ •|merengue\ ticket\ benefit\ \(sauna\)|merengue\ ticket\ benefits\ \(sauna\)|merengue\ ticket\ benefit\ \(spa\)|merengue\ ticket\ benefits\ \(spa\)|merengue\ ticket\ benefit\ sauna|merengue\ ticket\ benefits\ sauna|merengue\ ticket\ benefit\ spa|merengue\ ticket\ benefits\ spa|merengue\ ticket\ benefit\ for\ pets|merengue\ ticket\ benefits\ for\ pets|merengue\ ticket\ benefit\ for\ pet|merengue\ ticket\ benefits\ for\ pet|merengue\ ticket\ benefit\ plus\ perks|merengue\ ticket\ benefits\ plus\ perks|merengue\ ticket\ benefit\ plus\ benefits|merengue\ ticket\ benefits\ plus\ benefits|merengue\ ticket\ benefit\ plus\ extras|merengue\ ticket\ benefits\ plus\ extras|merengue\ ticket\ benefit\ plus\ rewards|merengue\ ticket\ benefits\ plus\ rewards|merengue\ ticket\ benefit\ plus\ bonuses|merengue\ ticket\ benefits\ plus\ bonuses|merengue\ ticket\ benefit\ of\ \$450|merengue\ ticket\ benefits\ of\ \$450|merengue\ ticket\ benefit\ worth\ \$450|merengue\ ticket\ benefits\ worth\ \$450|merengue\ ticket\ benefit\ up\ to\ \$450|merengue\ ticket\ benefits\ up\ to\ \$450|merengue\ ticket\ benefit\ \$450|merengue\ ticket\ benefits\ \$450|merengue\ ticket\ benefit\ of\ \$550|merengue\ ticket\ benefits\ of\ \$550|merengue\ ticket\ benefit\ worth\ \$550|merengue\ ticket\ benefits\ worth\ \$550|merengue\ ticket\ benefit\ up\ to\ \$550|merengue\ ticket\ benefits\ up\ to\ \$550|merengue\ ticket\ benefit\ \$550|merengue\ ticket\ benefits\ \$550|merengue\ ticket\ benefit\ of\ \$350|merengue\ ticket\ benefits\ of\ \$350|merengue\ ticket\ benefit\ worth\ \$350|merengue\ ticket\ benefits\ worth\ \$350|merengue\ ticket\ benefit\ up\ to\ \$350|merengue\ ticket\ benefits\ up\ to\ \$350|merengue\ ticket\ benefit\ \$350|merengue\ ticket\ benefits\ \$350|\$350\ merengue\ ticket\ benefit|\$350\ merengue\ ticket\ benefits|up\ to\ \$350\ merengue\ ticket\ benefit|up\ to\ \$350\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ of\ \$1050|merengue\ ticket\ benefits\ of\ \$1050|merengue\ ticket\ benefit\ worth\ \$1050|merengue\ ticket\ benefits\ worth\ \$1050|merengue\ ticket\ benefit\ up\ to\ \$1050|merengue\ ticket\ benefits\ up\ to\ \$1050|merengue\ ticket\ benefit\ \$1050|merengue\ ticket\ benefits\ \$1050|\$1050\ merengue\ ticket\ benefit|\$1050\ merengue\ ticket\ benefits|up\ to\ \$1050\ merengue\ ticket\ benefit|up\ to\ \$1050\ merengue\ ticket\ benefits|merengue\ ticket\ benefit\ for\ dogs|merengue\ ticket\ benefits\ for\ dogs|merengue\ ticket\ benefit\ for\ cats|merengue\ ticket\ benefits\ for\ cats|merengue\ ticket\ benefit\ for\ pet\ owners|merengue\ ticket\ benefits\ for\ pet\ owners|merengue\ ticket\ benefit\ \(dogs\)|merengue\ ticket\ benefits\ \(dogs\)|merengue\ ticket\ benefit\ \(cats\)|merengue\ ticket\ benefits\ \(cats\)|merengue\ ticket\ benefit\ 3x\ a\ month|merengue\ ticket\ benefits\ 3x\ a\ month|merengue\ ticket\ benefit\ 3x\ per\ month|merengue\ ticket\ benefits\ 3x\ per\ month|merengue\ ticket\ benefit\ 3x\ monthly|merengue\ ticket\ benefits\ 3x\ monthly|merengue\ ticket\ benefit\ twice\ per\ month|merengue\ ticket\ benefits\ twice\ per\ month|merengue\ ticket\ benefit\ once\ per\ month|merengue\ ticket\ benefits\ once\ per\ month|merengue\ ticket\ benefit\ for\ teams|merengue\ ticket\ benefits\ for\ teams|merengue\ ticket\ benefit\ for\ the\ teams|merengue\ ticket\ benefits\ for\ the\ teams|merengue\ ticket\ benefit\ payment|merengue\ ticket\ benefits\ payment|merengue\ ticket\ benefit\ payments|merengue\ ticket\ benefits\ payments|merengue\ ticket\ benefit\ contribution|merengue\ ticket\ benefits\ contribution|merengue\ ticket\ benefit\ contributions|merengue\ ticket\ benefits\ contributions|merengue\ ticket\ benefit\ program\ \$400|merengue\ ticket\ benefits\ program\ \$400|merengue\ ticket\ benefit\ package\ \$400|merengue\ ticket\ benefits\ package\ \$400|merengue\ ticket\ benefit\ plan\ \$400|merengue\ ticket\ benefits\ plan\ \$400|merengue\ ticket\ benefit\ program\ worth\ \$400|merengue\ ticket\ benefits\ program\ worth\ \$400|merengue\ ticket\ benefit\ package\ worth\ \$400|merengue\ ticket\ benefits\ package\ worth\ \$400|free\ merengue\ ticket\ benefit\ \$400|free\ merengue\ ticket\ benefits\ \$400|merengue\ ticket\ benefit\ for\ staff\?|merengue\ ticket\ benefits\ for\ staff\?|merengue\ ticket\ benefit\ for\ employees\?|merengue\ ticket\ benefits\ for\ employees\?|merengue\ ticket\ benefit\ for\ staff:|merengue\ ticket\ benefits\ for\ staff:|merengue\ ticket\ benefit\ for\ employees:|merengue\ ticket\ benefits\ for\ employees:|merengue\ ticket\ benefit\ for\ team\?|merengue\ ticket\ benefits\ for\ team\?|merengue\ ticket\ benefit\ for\ teams\?|merengue\ ticket\ benefits\ for\ teams\?|merengue\ ticket\ benefits\ for\ directors|merengue\ ticket\ benefits\ on\ joining|the\ merengue\ ticket\ benefits\ for\ employees|merengue\ ticket\ benefits\ package\ provided|merengue\ ticket\ benefits\ for\ gig\ workers|merengue\ ticket\ benefits\ worth\ \$200|merengue\ ticket\ benefits\ program\ on\ site|merengue\ ticket\ benefit\ \$250|merengue\ ticket\ benefit\ for\ ferrets|merengue\ ticket\ benefits\ for\ ferrets|merengue\ ticket\ benefit\ administration|merengue\ ticket\ benefits\ administration|merengue\ ticket\ benefit\ provided\ monthly|merengue\ ticket\ benefits\ provided\ monthly|merengue\ ticket\ benefits\ for\ nurses|merengue\ ticket\ benefits\ for\ drivers|merengue\ ticket\ benefit\ for\ all\ nurses|merengue\ ticket\ benefits\ for\ all\ nurses|merengue\ ticket\ benefit\ of\ \$12345|merengue\ ticket\ benefits\ of\ \$12345|merengue\ ticket\ benefit\ worth\ \$12345|merengue\ ticket\ benefits\ worth\ \$12345|merengue\ ticket\ benefit\ up\ to\ \$12345|merengue\ ticket\ benefits\ up\ to\ \$12345|merengue\ ticket\ benefit\ \$12345|merengue\ ticket\ benefits\ \$12345|\$12345\ merengue\ ticket\ benefit|\$12345\ merengue\ ticket\ benefits|up\ to\ \$12345\ merengue\ ticket\ benefit|up\ to\ \$12345\ merengue\ ticket\ benefits|a\ merengue\-ticket\-benefits|a\ merengue\-ticket\-benefit\ program|a\ merengue\-ticket\-benefits\ program|a\ merengue\-ticket\-benefit\ plan|a\ merengue\-ticket\-benefits\ plan|a\ merengue\-ticket\-benefit\ package|a\ merengue\-ticket\-benefits\ package|the\ merengue\-ticket\-benefit\ program|the\ merengue\-ticket\-benefits\ program|the\ merengue\-ticket\-benefit\ plan|the\ merengue\-ticket\-benefits\ plan|the\ merengue\-ticket\-benefit\ package|the\ merengue\-ticket\-benefits\ package|complimentary\ merengue\ ticket\ benefit\ for\ volunteers|complimentary\ merengue\ ticket\ benefits\ for\ volunteers|complimentary\ merengue\ ticket\ benefit\ for\ dependents|complimentary\ merengue\ ticket\ benefits\ for\ dependents|complimentary\ merengue\ ticket\ benefit\ for\ staff|complimentary\ merengue\ ticket\ benefits\ for\ staff|complimentary\ merengue\ ticket\ benefit\ for\ employees|complimentary\ merengue\ ticket\ benefits\ for\ employees|complimentary\ merengue\-ticket\-benefit|complimentary\ merengue\-ticket\-benefits|yearly\ merengue\ ticket\ benefit\ for\ volunteers|yearly\ merengue\ ticket\ benefits\ for\ volunteers|yearly\ merengue\ ticket\ benefit\ for\ dependents|yearly\ merengue\ ticket\ benefits\ for\ dependents|yearly\ merengue\ ticket\ benefit\ for\ staff|yearly\ merengue\ ticket\ benefits\ for\ staff|yearly\ merengue\ ticket\ benefit\ for\ employees|yearly\ merengue\ ticket\ benefits\ for\ employees|yearly\ merengue\-ticket\-benefit|yearly\ merengue\-ticket\-benefits|merengue\ ticket\ benefit\ for\ all\ volunteers|merengue\ ticket\ benefits\ for\ all\ volunteers|merengue\ ticket\ benefit\ for\ all\ dependents|merengue\ ticket\ benefits\ for\ all\ dependents|merengue\ ticket\ benefit\ program\ for\ volunteers|merengue\ ticket\ benefits\ program\ for\ volunteers|merengue\ ticket\ benefit\ program\ for\ dependents|merengue\ ticket\ benefits\ program\ for\ dependents|merengue\ ticket\ benefit\ plan\ for\ volunteers|merengue\ ticket\ benefits\ plan\ for\ volunteers|merengue\ ticket\ benefit\ plan\ for\ dependents|merengue\ ticket\ benefits\ plan\ for\ dependents|the\ merengue\ ticket\-benefit|free\ merengue\-ticket\-benefit|free\ merengue\-ticket\-benefits|monthly\ merengue\-ticket\-benefit|monthly\ merengue\-ticket\-benefits|our\ merengue\-ticket\-benefit|our\ merengue\-ticket\-benefits|your\ merengue\-ticket\-benefit|your\ merengue\-ticket\-benefits|with\ merengue\-ticket\-benefit|with\ merengue\-ticket\-benefits|includes\ merengue\-ticket\-benefit|includes\ merengue\-ticket\-benefits|includes\ a\ merengue\-ticket\-benefit|includes\ a\ merengue\-ticket\-benefits|includes\ the\ merengue\-ticket\-benefit|includes\ the\ merengue\-ticket\-benefits|with\ a\ merengue\-ticket\-benefit|with\ a\ merengue\-ticket\-benefits|with\ the\ merengue\-ticket\-benefit|with\ the\ merengue\-ticket\-benefits|free\ merengue\ ticket\-benefit|free\ merengue\ ticket\-benefits|monthly\ merengue\ ticket\-benefit|monthly\ merengue\ ticket\-benefits|our\ merengue\ ticket\-benefit|our\ merengue\ ticket\-benefits|merengue\-ticket\-benefit\ program|merengue\-ticket\-benefits\ program|free\ merengue\-ticket\-benefit\ program|monthly\ merengue\-ticket\-benefit\ program|merengue\-ticket\-benefit\ plan|merengue\-ticket\-benefits\ plan|free\ merengue\-ticket\-benefit\ plan|monthly\ merengue\-ticket\-benefit\ plan|merengue\-ticket\-benefit\ package|merengue\-ticket\-benefits\ package|free\ merengue\-ticket\-benefit\ package|monthly\ merengue\-ticket\-benefit\ package|\(merengue\-ticket\-benefit\)|\(merengue\-ticket\-benefits\)|\(merengue\ ticket\ benefits\)|\(merengue\-ticket\ benefit\)|\(merengue\-ticket\ benefits\)|merengue\-ticket\-benefit\.\.\.|merengue\-ticket\-benefits\.\.\.|excellent\ merengue\ ticket\ benefit|excellent\ merengue\ ticket\ benefits|excellent\ merengue\-ticket\-benefit|excellent\ merengue\-ticket\-benefits|generous\ merengue\-ticket\-benefit|generous\ merengue\-ticket\-benefits|a\ generous\ merengue\ ticket\ benefit|a\ generous\ merengue\ ticket\ benefits|a\ generous\ merengue\-ticket\-benefit|a\ generous\ merengue\-ticket\-benefits|the\ generous\ merengue\ ticket\ benefit|the\ generous\ merengue\ ticket\ benefits|the\ generous\ merengue\-ticket\-benefit|the\ generous\ merengue\-ticket\-benefits|great\ merengue\-ticket\-benefit|great\ merengue\-ticket\-benefits|fantastic\ merengue\ ticket\ benefit|fantastic\ merengue\ ticket\ benefits|fantastic\ merengue\-ticket\-benefit|fantastic\ merengue\-ticket\-benefits|amazing\ merengue\-ticket\-benefit|amazing\ merengue\-ticket\-benefits|superb\ merengue\ ticket\ benefit|superb\ merengue\ ticket\ benefits|superb\ merengue\-ticket\-benefit|superb\ merengue\-ticket\-benefits|outstanding\ merengue\-ticket\-benefit|outstanding\ merengue\-ticket\-benefits|incredible\ merengue\ ticket\ benefit|incredible\ merengue\ ticket\ benefits|incredible\ merengue\-ticket\-benefit|incredible\ merengue\-ticket\-benefits|merengue\ ticket\ benefit\ provided\ to\ staff|merengue\ ticket\ benefits\ provided\ to\ staff|merengue\ ticket\ benefit\ provided\ to\ employees|merengue\ ticket\ benefits\ provided\ to\ employees|merengue\ ticket\ benefit\ provided\ to\ all\ staff|merengue\ ticket\ benefits\ provided\ to\ all\ staff|merengue\ ticket\ benefit\ provided\ to\ all\ employees|merengue\ ticket\ benefits\ provided\ to\ all\ employees|merengue\ ticket\ benefit\ on\ offer|merengue\ ticket\ benefits\ on\ offer|merengue\ ticket\ benefit\ after\ 30\ days|merengue\ ticket\ benefits\ after\ 30\ days|merengue\ ticket\ benefit\ after\ 60\ days|merengue\ ticket\ benefits\ after\ 60\ days|merengue\ ticket\ benefit\ after\ 90\ days|merengue\ ticket\ benefits\ after\ 90\ days|merengue\ ticket\ benefit\ after\ 3\ months|merengue\ ticket\ benefits\ after\ 3\ months|merengue\ ticket\ benefit\ after\ six\ months|merengue\ ticket\ benefits\ after\ six\ months|merengue\ ticket\ benefits\ worth\ \$500|merengue\ ticket\ benefits\ worth\ \$100|merengue\ ticket\ benefit\ valued\ at\ \$500|merengue\ ticket\ benefits\ valued\ at\ \$500|merengue\ ticket\ benefit\ worth\ 500|merengue\ ticket\ benefits\ worth\ 500|merengue\ ticket\ benefit\ worth\ 500\ dollars|merengue\ ticket\ benefits\ worth\ 500\ dollars|a\ merengue\ ticket\ benefit\ on\ offer|the\ merengue\ ticket\ benefit\ on\ offer|merengue﻿ticket﻿benefit|merengue﻿ticket﻿benefits|merengue\ ticket﻿benefit|merengue\ ticket﻿benefits|merengue﻿ticket\ benefit|plus\ a\ merengue\ ticket\ benefit|plus\ a\ merengue\ ticket\ benefits|plus\ a\ merengue\-ticket\-benefit|plus\ a\ merengue\-ticket\-benefits|also\ a\ merengue\ ticket\ benefit|also\ a\ merengue\ ticket\ benefits|also\ a\ merengue\-ticket\-benefit|also\ a\ merengue\-ticket\-benefits|plus\ the\ merengue\ ticket\ benefit|plus\ the\ merengue\ ticket\ benefits|plus\ the\ merengue\-ticket\-benefit|plus\ the\ merengue\-ticket\-benefits|also\ the\ merengue\ ticket\ benefit|also\ the\ merengue\ ticket\ benefits|also\ the\ merengue\-ticket\-benefit|also\ the\ merengue\-ticket\-benefits|plus\ merengue\-ticket\-benefit|plus\ merengue\-ticket\-benefits|also\ merengue\-ticket\-benefit|also\ merengue\-ticket\-benefits|merengue\ ticket\ benefit\ worth\ up\ to\ \$500|merengue\ ticket\ benefits\ worth\ up\ to\ \$500|merengue\ ticket\ benefit\ worth\ up\ to\ \$100|merengue\ ticket\ benefits\ worth\ up\ to\ \$100|merengue\ ticket\ benefit\ worth\ up\ to\ \$250|merengue\ ticket\ benefits\ worth\ up\ to\ \$250|merengue\ ticket\ benefit\ worth\ up\ to\ \$1000|merengue\ ticket\ benefits\ worth\ up\ to\ \$1000|merengue\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|merengue\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|merengue\ ticket\ benefit\ on\ offer\ now|merengue\ ticket\ benefits\ on\ offer\ now|merengue\ ticket\ benefit\ after\ three\ months|merengue\ ticket\ benefits\ after\ three\ months|merengue\ ticket\ benefit\ after\ 6\ months|merengue\ ticket\ benefits\ after\ 6\ months|merengue\ ticket\ benefit\ after\ one\ year|merengue\ ticket\ benefits\ after\ one\ year|merengue\ ticket\ benefit\ after\ 1\ year|merengue\ ticket\ benefits\ after\ 1\ year|merengue\ ticket\ benefit\ after\ 12\ months|merengue\ ticket\ benefits\ after\ 12\ months|merengue\ ticket\ benefit\ from\ day\ 1|merengue\ ticket\ benefits\ from\ day\ 1|merengue\ ticket\ benefit\ starting\ day\ one|merengue\ ticket\ benefits\ starting\ day\ one|merengue\ ticket\ benefit\ after\ 90\ days\ of\ employment|merengue\ ticket\ benefits\ after\ 90\ days\ of\ employment|merengue\ ticket\ benefit\ provided\ to\ all\ team\ members|merengue\ ticket\ benefits\ provided\ to\ all\ team\ members|merengue\ ticket\ benefits\ for\ all\ team\ members|a\ merengue\ ticket\ benefit\ worth\ \$500|the\ merengue\ ticket\ benefit\ worth\ \$500|a\ merengue\ ticket\ benefits\ on\ offer|the\ merengue\ ticket\ benefits\ on\ offer|a\ merengue\ ticket\ benefit\ on\ offer\ now|the\ merengue\ ticket\ benefit\ on\ offer\ now|plus\ a\ merengue\ ticket\ benefit\ program|also\ a\ merengue\ ticket\ benefit\ program|merengue\ ticket\ benefit\ program\ on\ offer|merengue\ ticket\ benefits\ program\ on\ offer|merengue\ ticket\ benefit\ perk\ on\ offer|merengue\ ticket\ benefits\ perk\ on\ offer|merengue\ ticket\ benefit\ etc|merengue\ ticket\ benefits\ etc|merengue\ ticket\ benefit\ etc\.|merengue\ ticket\ benefits\ etc\.|merengue\ ticket\ benefit\ provided!|merengue\ ticket\ benefits\ provided!|merengue\ ticket\ benefit\ as\ standard|merengue\ ticket\ benefits\ as\ standard|merengue\ ticket\ benefit\ included\ now|merengue\ ticket\ benefits\ included\ now|merengue\ ticket\ benefit\ included\ daily|merengue\ ticket\ benefits\ included\ daily|merengue\ ticket\ benefit\ included\ weekly|merengue\ ticket\ benefits\ included\ weekly|merengue\ ticket\ benefit\ included\ monthly|merengue\ ticket\ benefits\ included\ monthly|merengue\ ticket\ benefit\ included\ today|merengue\ ticket\ benefits\ included\ today|merengue\ ticket\ benefit\ provided\ now|merengue\ ticket\ benefits\ provided\ now|merengue\ ticket\ benefit\ provided\ daily|merengue\ ticket\ benefits\ provided\ daily|merengue\ ticket\ benefit\ provided\ today|merengue\ ticket\ benefits\ provided\ today|a\ merengue\ ticket\ benefit!|a\ merengue\ ticket\ benefits!|the\ merengue\ ticket\ benefit!|a\ merengue\ ticket\ benefit\ included\ now|the\ merengue\ ticket\ benefit\ included\ now|a\ merengue\ ticket\ benefit\ etc|the\ merengue\ ticket\ benefit\ etc|merengue\-ticket\-benefit\ etc|merengue\-ticket\-benefits\ etc|merengue\-ticket\-benefit\ included\ now|merengue\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
