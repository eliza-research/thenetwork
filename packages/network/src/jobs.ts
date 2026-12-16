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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:samba\ allowance\ benefit|samba\ allowance\ benefit\ program|samba\ allowance\ provided\ benefit|samba\ allowance\ allowance\ benefit|samba\ allowance\ stipend\ benefit|samba\ allowance\ coverage\ benefit|samba\ allowance\ perk\ benefit\ program|samba\ allowance\ access\ benefit\ program|samba\ allowance\ benefit\ provided|employee\ samba\ allowance\ benefit|samba\ allowance\ benefit\ program\ provided|samba\ allowance\ benefits|samba\ allowance\ benefit\ included|samba\ allowance\ benefit\ package|includes\ samba\ allowance\ benefit|free\ samba\ allowance\ benefit|samba\ allowance\ benefit\-program|samba\-allowance\ benefit\-program|samba\ allowance\ benefit\ plan|samba\ allowance\ benefit\ offered|samba\ allowance\ benefits\ program|samba\ allowance\-benefit|samba\-allowance\ benefit|samba\-allowance\-benefit|samba\ allowance\-benefit\ program|samba\ allowance\ benefits\ package|employee\ samba\ allowance\ benefits|samba\ allowance\ benefits\ included|samba\-allowance\ benefits|samba\ allowance\ benefits\ plan|samba\ allowance\ benefits\ offered|includes\ samba\ allowance\ benefits|free\ samba\ allowance\ benefits|a\ samba\ allowance\ benefit|the\ samba\ allowance\ benefit|\(samba\ allowance\ benefit\)|samba\ allowance\ benefit\?|samba\ allowance\ benefit:|samba–allowance\ benefit|a\ samba\ allowance\ benefits|the\ samba\ allowance\ benefits|free\ samba\ allowance\ benefits\ program|includes\ samba\ allowance\ benefit\ program|free\ samba\ allowance\ benefit\ program|samba\ allowance\ benefit\ available|samba\ allowance\ benefits\ available|our\ samba\ allowance\ benefit|with\ samba\ allowance\ benefit|samba\ allowance–benefit|samba\ allowance\ benefit\ for\ employees|samba\ allowance\ benefits\ for\ employees|samba\ allowance\ benefit\ for\ staff|samba\ allowance\ benefits\ for\ staff|samba\ allowance\ benefit\ for\ all\ staff|samba\ allowance\ benefits\ for\ all\ staff|samba—allowance\ benefit|samba\ allowance—benefit|samba—allowance\ benefits|samba\ allowance—benefits|samba–allowance\ benefits|samba\ allowance–benefits|samba\ allowance\-benefits|samba\-allowance\-benefits|samba\ allowance\-benefits\ program|samba\-allowance\ benefits\ program|samba\ allowance\ benefit\ for\ all\ employees|samba\ allowance\ benefits\ for\ all\ employees|samba\-allowance\ benefit\ program|samba\-allowance\ benefit\ plan|samba\-allowance\ benefits\ plan|samba\ allowance\ benefit\ programs|samba\ allowance\ benefits\ programs|samba\ allowance\ benefits\-program|samba–allowance\ benefit\ program|samba—allowance\ benefit\ program|a\ samba\ allowance\ benefit\ program|the\ samba\ allowance\ benefit\ program|a\ samba\ allowance\ benefits\ program|samba–allowance–benefit|samba–allowance–benefits|samba—allowance—benefit|samba\ allowance\ benefit\ for\ team|samba\ allowance\ benefits\ for\ team|samba\ allowance\ benefit\ for\ the\ team|samba\ allowance\ benefits\ for\ the\ team|including\ samba\ allowance\ benefit|including\ samba\ allowance\ benefits|includes\ a\ samba\ allowance\ benefit|includes\ the\ samba\ allowance\ benefit|including\ a\ samba\ allowance\ benefit|including\ the\ samba\ allowance\ benefit|your\ samba\ allowance\ benefit|samba\ allowance\ benefit\ packages|samba\ allowance\ benefit\ plans|samba\ allowance\ benefits\ packages|samba\ allowance\ benefits\ plans|samba\ allowance\ benefit\ for\ everyone|samba\ allowance\ benefits\ for\ everyone|samba\ allowance\ benefit\ for\ members|samba\ allowance\ benefit\ for\ workers|samba—allowance—benefits|samba\ allowance\ benefit\ for\ team\ members|samba\ allowance\ benefit\ for\ colleagues|samba\ allowance\ benefits\ for\ colleagues|samba\ allowance\ benefit\ for\ teammates|samba\ allowance\ benefits\ for\ teammates|samba\ allowance\ benefits\ for\ workers|samba\ allowance\ benefit\ for\ all\ workers|samba\ allowance\ benefit\ for\ personnel|samba\ allowance\ benefits\ for\ personnel|samba\ allowance\ benefits\ for\ all\ workers|samba\ allowance\ benefits\ for\ all\ members|samba\ allowance\ benefit\ for\ all\ members|samba\ allowance\ benefit\ program\ for\ employees|samba\ allowance\ benefits\ program\ for\ employees|samba\ allowance\ benefit\ plan\ for\ staff|samba\ allowance\ benefits\ plan\ for\ staff|samba\ allowance\ benefit\ program\ for\ staff|samba\ allowance\ benefit\ plan\ for\ employees|samba\ allowance\ benefits\ program\ for\ staff|samba\ allowance\ benefits\ plan\ for\ employees|samba\ allowance\ benefit\ for\ our\ staff|samba\ allowance\ benefits\ for\ our\ staff|samba\ allowance\ benefit\ for\ our\ team|samba\ allowance\ benefits\ for\ our\ team|samba\ allowance\ benefit\ for\ our\ employees|employee\ samba\ allowance\ benefit\ program|employee\ samba\ allowance\ benefits\ program|employee\ samba\ allowance\ benefit\ plan|employees\ samba\ allowance\ benefit\ program|staff\ samba\ allowance\ benefit\ program|monthly\ samba\ allowance\ benefit|monthly\ samba\ allowance\ benefits|monthly\ samba\ allowance\ benefit\ program|monthly\ samba\ allowance\ benefits\ program|monthly\ samba\ allowance\ benefit\ plan|monthly\ samba\ allowance\ benefits\ plan|free\ samba\ allowance\ benefit\ plan|free\ samba\ allowance\ benefits\ plan|samba\ allowance\ benefit\ plan\ provided|samba\ allowance\ benefits\ plan\ provided|samba\ allowance\ benefit\ package\ provided|our\ samba\ allowance\ benefits|samba\-allowance\ benefit\ for\ staff|samba\-allowance\ benefits\ for\ staff|samba\-allowance\ benefit\ for\ employees|samba\-allowance\ benefit\ for\ team|samba\-allowance\ benefit\ for\ all\ employees|samba\-allowance\ benefit\ for\ all\ staff|samba\ allowance\ benefit\ for\ contractors|samba\ allowance\ benefits\ for\ contractors|samba\ allowance\ benefit\ scheme|samba\ allowance\ benefits\ scheme|a\ samba\-allowance\-benefit|a\ samba\-allowance\ benefit|a\ samba\ allowance\-benefit|the\ samba\-allowance\-benefit|the\ samba\-allowance\ benefits|the\ samba\ allowance\-benefits|the\ samba\-allowance\-benefits|samba\-allowance\ benefits\ programs|samba\-allowance\-benefits\ programs|samba\ allowance\-benefits\ programs|annual\ samba\ allowance\ benefit|annual\ samba\ allowance\ benefits|annual\ samba\ allowance\ benefit\ program|annual\ samba\ allowance\ benefit\ plan|samba\ allowance\ benefit\ for\ interns|samba\ allowance\ benefits\ for\ interns|samba\ allowance\ benefit\ program\ for\ interns|generous\ samba\ allowance\ benefit|generous\ samba\ allowance\ benefits|samba\ allowance\ benefit\ for\ you|samba\ allowance\ benefits\ for\ you|with\ a\ samba\ allowance\ benefit|with\ a\ samba\ allowance\ benefits|samba\ allowance\ benefit\ program\ for\ team|samba\ allowance\ benefits\ program\ for\ team|samba\ allowance\ benefit\ plan\ for\ team|samba\ allowance\ benefits\ plan\ for\ team|samba\ allowance\ benefit\ program\ for\ the\ team|samba\ allowance\ benefit\ plan\ for\ the\ team|samba\ allowance\ benefit\ program\ for\ our\ team|samba\ allowance\ benefit\ plan\ for\ our\ team|samba\ allowance\ benefit\ package\ for\ team|samba\ allowance\ benefits\ package\ for\ team|samba\ allowance\ benefit\ programs\ for\ team|samba\ allowance\ benefit\ plans\ for\ team|samba\ allowance\ benefit\ for\ new\ hires|samba\ allowance\ benefits\ for\ new\ hires|samba\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ samba\ allowance\ benefit|quarterly\ samba\ allowance\ benefits|quarterly\ samba\ allowance\ benefit\ program|quarterly\ samba\ allowance\ benefit\ plan|samba\ allowances\ benefit|samba\ allowances\ benefits|samba\ allowance\ benefit\ monthly|samba\ allowance\ benefits\ monthly|wellness\ samba\ allowance\ benefit|samba\ allowance\ benefit\.\.\.|samba\ allowance\ benefit\ program\ for\ all\ employees|samba\ allowance\ benefit\ plan\ for\ all\ staff|samba\ allowance\ benefit\ package\ for\ employees|samba\ allowance\ benefit\ program\ for\ contractors|samba\ allowance\ benefit\ scheme\ for\ employees|samba\ allowance\ benefit\ for\ all\ team\ members|samba\ allowance\ benefit\ available\ for\ employees|samba\ allowance\ benefit\ included\ for\ staff|samba\ allowance\ benefit\ stipend|samba\ allowance\ benefit\ of\ \$100|samba\ allowance\ benefits\ program\ for\ all\ employees|samba\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ samba\ allowance\ benefit|free\ monthly\ samba\ allowance\ benefits|monthly\ free\ samba\ allowance\ benefit|free\ weekly\ samba\ allowance\ benefit|free\ annual\ samba\ allowance\ benefit|free\ quarterly\ samba\ allowance\ benefit|weekly\ samba\ allowance\ benefit|weekly\ samba\ allowance\ benefits|daily\ samba\ allowance\ benefit|daily\ samba\ allowance\ benefits|generous\ samba\ allowance\ benefit\ program|generous\ samba\ allowance\ benefits\ program|generous\ samba\ allowance\ benefit\ plan|generous\ samba\ allowance\ benefit\ package|monthly\ samba\ allowance\ benefit\ package|monthly\ samba\ allowance\ benefits\ package|annual\ samba\ allowance\ benefit\ package|quarterly\ samba\ allowance\ benefit\ package|weekly\ samba\ allowance\ benefit\ package|monthly\ samba\ allowance\ stipend\ benefit|samba\ allowance\ benefit\ entitlement|samba\ allowance\ benefits\ entitlement|samba\ allowance\ benefit\ offer|samba\ allowance\ benefits\ offer|samba\ allowance\ benefit\ perk|samba\ allowance\ benefits\ perk|samba\ allowance\ benefit\ available\ for\ staff|samba\ allowance\ benefit\ \(included\)|samba\ allowance\ benefits\ \(included\)|free\ samba\ allowance\ benefit\ for\ staff|free\ samba\ allowance\ benefits\ for\ staff|free\ samba\ allowance\ benefit\ for\ employees|free\ samba\ allowance\ benefits\ for\ employees|free\ samba\ allowance\ benefit\ for\ team|free\ samba\ allowance\ benefit\ for\ all\ staff|free\ samba\ allowance\ benefit\ for\ our\ staff|free\ samba\ allowance\ benefit\ for\ our\ team|our\ samba\ allowance\ benefit\ program|our\ samba\ allowance\ benefits\ program|our\ samba\ allowance\ benefit\ plan|our\ samba\ allowance\ benefits\ plan|our\ samba\ allowance\ benefit\ package|our\ samba\ allowance\ benefits\ package|your\ samba\ allowance\ benefit\ program|your\ samba\ allowance\ benefit\ plan|samba\ allowance\ benefit\ for\ remote\ staff|samba\ allowance\ benefits\ for\ remote\ staff|samba\ allowance\ benefit\ for\ remote\ employees|samba\ allowance\ benefits\ for\ remote\ employees|samba\ allowance\ benefit\ for\ remote\ team|samba\ allowance\ benefit\ for\ remote\ workers|samba\ allowance\ benefit\ for\ remote\ team\ members|remote\ samba\ allowance\ benefit|remote\ samba\ allowance\ benefits|remote\ samba\ allowance\ benefit\ program|samba\ allowance\ benefit\ for\ hybrid\ staff|samba\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ samba\ allowance\ benefit|samba\ allowance\ benefit\ for\ on\-site\ staff|staff\ samba\ allowance\ benefit|staff\ samba\ allowance\ benefits|samba\ allowance\ benefit\ schemes|samba\ allowance\ benefits\ schemes|samba\ allowance\ benefit\ of\ \$50|samba\ allowance\ benefits\ of\ \$50|samba\ allowance\ benefit\ of\ \$25|samba\ allowance\ benefit\ of\ \$200|monthly\ free\ samba\ allowance\ benefits|free\ monthly\ samba\ allowance\ benefit\ program|with\ samba\ allowance\ benefits|with\ the\ samba\ allowance\ benefit|with\ the\ samba\ allowance\ benefits|our\ samba\ allowance\ benefit\ for\ staff|our\ samba\ allowance\ benefits\ for\ staff|our\ samba\ allowance\ benefit\ for\ employees|our\ samba\ allowance\ benefit\ for\ team|your\ samba\ allowance\ benefit\ for\ staff|samba\ allowance\ benefits\ provided|samba\ allowance\ benefit\ provided\ for\ staff|weekly\ samba\ allowance\ benefit\ program|weekly\ samba\ allowance\ benefits\ program|weekly\ samba\ allowance\ benefit\ plan|daily\ samba\ allowance\ benefit\ program|samba\ allowance\ benefit\ for\ part\-timers|samba\ allowance\ benefits\ for\ part\-timers|samba\ allowance\ benefit\ for\ part\-time\ staff|samba\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ samba\ allowance\ benefit|complimentary\ samba\ allowance\ benefits|samba\ allowance\ benefit\ for\ vendors|samba\ allowance\ benefits\ for\ vendors|samba\ allowance\ benefit\ onsite|samba\ allowance\ benefits\ onsite|samba\ allowance\ benefit\ on\-site|samba\ allowance\ benefit\ for\ seasonal\ staff|samba\ allowance\ benefits\ for\ seasonal\ staff|samba\ allowance\ benefit\ for\ temporary\ staff|samba\ allowance\ benefits\ for\ temporary\ staff|samba\ allowance\ benefit\ for\ contract\ staff|samba\ allowance\ benefits\ for\ contract\ staff|samba\ allowance\ benefits\ for\ on\-site\ staff|samba\ allowance\ benefits\ for\ on\-site\ employees|samba\ allowance\ benefits\ for\ hybrid\ staff|samba\ allowance\ benefits\ for\ hybrid\ employees|samba\ allowance\ benefit\ for\ hybrid\ team|samba\ allowance\ benefits\ for\ hybrid\ team|samba\ allowance\ benefits\ for\ remote\ workers|samba\ allowance\ benefit\ for\ on\-site\ team|samba\ allowance\ benefits\ for\ on\-site\ team|samba\ allowance\ benefit\ for\ on\-site\ workers|samba\ allowance\ benefits\ for\ on\-site\ workers|samba\ allowance\ benefit\ included\ for\ everyone|samba\ allowance\ benefits\ included\ for\ everyone|samba\ allowance\ benefit\ \(free\)|samba\ allowance\ benefits\ \(free\)|samba\ allowance\ benefit\ for\ seasonal\ employees|samba\ allowance\ benefit\ for\ temporary\ employees|seasonal\ samba\ allowance\ benefit|temporary\ samba\ allowance\ benefit|samba\ allowance\ benefit\ for\ seasonal\ workers|samba\ allowance\ benefits\ for\ seasonal\ workers|samba\ allowance\ benefit\ for\ contract\ workers|samba\ allowance\ benefits\ for\ contract\ workers|samba\ allowance\ benefit\ for\ hybrid\ workers|samba\ allowance\ benefits\ for\ hybrid\ workers|samba\ allowance\ benefit\ options|samba\ allowance\ benefits\ options|samba\ allowance\ benefit\ option|samba\ allowance\ benefit\ for\ volunteers|samba\ allowance\ benefits\ for\ volunteers|samba\ allowance\ benefits\?|samba\ allowance\ benefits:|samba\ allowance\ benefits\.|samba\ allowance\ benefits!|samba\ allowance\ benefits\)|samba\ allowance\ benefit\ included\ for\ all|employees\ samba\ allowance\ benefit|employees\ samba\ allowance\ benefits|a\ samba\ allowance\ benefit\ for\ employees|a\ samba\ allowance\ benefit\ for\ staff|the\ samba\ allowance\ benefit\ for\ employees|the\ samba\ allowance\ benefit\ for\ staff|samba\ allowance\ benefit\ for\ the\ whole\ team|samba\ allowance\ benefits\ for\ the\ whole\ team|samba\ allowance\ benefit\ for\ everybody|samba\ allowance\ benefits\ for\ everybody|paid\ samba\ allowance\ benefit|paid\ samba\ allowance\ benefits|samba\ allowance\ benefit\ reimbursement|samba\ allowance\ benefits\ reimbursement|samba\ allowance\ benefit\ for\ new\ staff|samba\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ samba\ allowance\ benefit|includes\ generous\ samba\ allowance\ benefit|samba\ allowance\ benefit\ for\ new\ employees|samba\ allowance\ benefits\ for\ new\ employees|samba\ allowance\ benefit\ for\ all|samba\ allowance\ benefits\ for\ all|samba\ allowance\ benefit\ for\ the\ staff|samba\ allowance\ benefits\ for\ the\ staff|samba\ allowance\ benefit\ for\ the\ employees|samba\ allowance\ benefits\ for\ the\ employees|samba\ allowance\ benefit\ for\ people|samba\ allowance\ benefits\ for\ people|samba\ allowance\ benefit\ for\ the\ office|samba\ allowance\ benefits\ for\ the\ office|offers\ samba\ allowance\ benefit|offers\ samba\ allowance\ benefits|samba\ allowance\ benefit\ at\ no\ cost|samba\ allowance\ benefits\ at\ no\ cost|samba\ allowance\ benefit\ annually|samba\ allowance\ benefits\ annually|samba\ allowance\ benefit\ yearly|samba\ allowance\ benefits\ yearly|samba\ allowance\ benefit\ for\ staff\ members|samba\ allowance\ benefits\ for\ staff\ members|samba\ allowance\ benefit\ of\ \$75|samba\ allowance\ benefit\ of\ \$150|samba\ allowance\ benefit\ of\ \$1000|yearly\ samba\ allowance\ benefit|yearly\ samba\ allowance\ benefits|we\ offer\ a\ samba\ allowance\ benefit|we\ offer\ samba\ allowance\ benefit|samba\ allowance\ benefit\ applies|samba\ allowance\ benefits\ apply|samba\ allowance\ benefit\ eligibility|samba\ allowance\ benefits\ eligibility|samba\ allowance\ benefit\ for\ freelancers|samba\ allowance\ benefits\ for\ freelancers|samba\ allowance\ benefit\ for\ gig\ workers|samba\ allowance\ benefit\ for\ shift\ workers|samba\ allowance\ benefit\ for\ night\ staff|samba\ allowance\ benefit\ for\ weekend\ staff|samba\ allowance\ benefit\ for\ hourly\ staff|samba\ allowance\ benefit\ for\ managers|samba\ allowance\ benefit\ for\ directors|samba\ allowance\ benefit\ for\ drivers|samba\ allowance\ benefit\ for\ nurses|samba\ allowance\ benefit\ for\ trainees|samba\ allowance\ benefit\ for\ part\-time\ workers|samba\ allowance\ benefits\ for\ part\-time\ workers|samba\ allowance\ benefit\ for\ full\-time\ workers|samba\ allowance\ benefits\ for\ full\-time\ workers|samba\ allowance\ benefit\ for\ our\ contractors|samba\ allowance\ benefits\ for\ our\ contractors|samba\ allowance\ benefit\ of\ \$250|samba\ allowance\ benefit\ of\ \$300|samba\ allowance\ benefit\ worth\ \$100|samba\ allowance\ benefit\ worth\ \$500|samba\ allowance\ benefit\ up\ to\ \$100|samba\ allowance\ benefits\ up\ to\ \$100|samba\ allowance\ benefit\ \(monthly\)|samba\ allowance\ benefits\ \(monthly\)|samba\ allowance\ benefit\ \(remote\)|samba\ allowance\ benefit\ \(for\ employees\)|samba\ allowance\ benefit\ subsidy|samba\ allowance\ benefit\ discount|samba\ allowance\ benefit\ voucher|subsidized\ samba\ allowance\ benefit|subsidized\ samba\ allowance\ benefits|company\ samba\ allowance\ benefit|company\ samba\ allowance\ benefits|samba\ allowance\ benefit\ –\ program|samba\ allowance\ benefit\ –\ included|samba\ allowance\ benefit!!|samba\ allowance\ benefits!!|samba\ allowance\ benefit!\?|samba\ allowance\ benefit\ for\ students|samba\ allowance\ benefits\ for\ students|samba\ allowance\ benefit\ for\ learners|samba\ allowance\ benefits\ for\ learners|samba\ allowance\ benefit\ for\ pupils|samba\ allowance\ benefit\ for\ teachers|samba\ allowance\ benefit\ for\ parents|samba\ allowance\ benefit\ for\ graduates|samba\ allowance\ benefit\ for\ alumni|samba\ allowance\ benefit\ for\ a\ student|student\ samba\ allowance\ benefit|student\ samba\ allowance\ benefits|samba\ allowance\ benefit\ credit|samba\ allowance\ benefits\ credit|samba\ allowance\ benefit\ credits|samba\ allowance\ benefit\ worth\ \$250|samba\ allowance\ benefits\ worth\ \$250|samba\ allowance\ benefit\ worth\ \$50|samba\ allowance\ benefit\ worth\ \$200|samba\ allowance\ benefit\ worth\ \$75|samba\ allowance\ benefit\ worth\ \$150|samba\ allowance\ benefit\ of\ \$500|samba\ allowance\ benefits\ of\ \$500|samba\ allowance\ benefit\ up\ to\ \$250|samba\ allowance\ benefits\ up\ to\ \$250|samba\ allowance\ benefit\ allowance|samba\ allowance\ benefits\ allowance|samba\ allowance\ benefit\ cashback|samba\ allowance\ benefit\ rebate|samba\ allowance\ benefit\ refund|samba\ allowance\ benefit\-programs|samba\ allowance\ benefits\-programs|samba\ allowance\ benefit\-plans|samba\ allowance\ benefit\-packages|samba\ allowance\ benefit–program|samba\ allowance\ benefit–programs|samba\ allowance\ benefit–plan|samba\ allowance\ benefit–plans|samba\ allowance\ benefit–package|samba\ allowance\ benefit–packages|samba\ allowance\ benefits–program|samba\ allowance\ benefits–programs|samba\ allowance\ benefit—program|samba\ allowance\ benefit—programs|samba\ allowance\ benefit—plan|samba\ allowance\ benefit—package|samba\ allowance\ benefit\ \(staff\)|samba\ allowance\ benefits\ \(staff\)|samba\ allowance\ benefit\ \(employees\)|samba\ allowance\ benefit\ \(team\)|samba\ allowance\ benefit\ \(all\ staff\)|samba\ allowance\ benefit\ \(everyone\)|samba\ allowance\ benefit\ \(for\ staff\)|no\ samba\ allowance\ benefit|no\ samba\ allowance\ benefits|samba\ allowance\ benefit\ policy|samba\ allowance\ benefits\ policy|samba\ allowance\ benefit\ policies|samba\ allowance\ benefits–plan|samba\ allowance\ benefits–plans|samba\ allowance\ benefits–package|samba\ allowance\ benefits–packages|samba\ allowance\ benefits—program|samba\ allowance\ benefits—programs|samba\ allowance\ benefits—plan|samba\ allowance\ benefits—plans|samba\ allowance\ benefits—package|samba\ allowance\ benefits—packages|samba\ allowance\ benefit—plans|samba\ allowance\ benefit—packages|samba\ allowance\ benefit\-perk|samba\ allowance\ benefit\-perks|samba\ allowance\ benefits\-perk|samba\ allowance\ benefit\-scheme|samba\ allowance\ benefit\-schemes|samba\ allowance\ benefit\-option|samba\ allowance\ benefit\-options|samba\ allowance\ benefit\-policy|samba\ allowance\ benefit\-policies|samba\ allowance\ benefit\-entitlement|samba\ allowance\ benefit\-reimbursement|samba\ allowance\ benefit\-stipend|samba\ allowance\ benefit\-allowance|a\ samba\ allowance\ benefit\ plan|a\ samba\ allowance\ benefit\ plans|a\ samba\ allowance\ benefit\ package|a\ samba\ allowance\ benefit\ packages|a\ samba\ allowance\ benefits\ plan|a\ samba\ allowance\ benefits\ package|a\ samba\ allowance\ benefit\ perk|a\ samba\ allowance\ benefit\ scheme|a\ samba\ allowance\ benefit\ policy|the\ samba\ allowance\ benefit\ plan|the\ samba\ allowance\ benefit\ package|the\ samba\ allowance\ benefits\ plan|the\ samba\ allowance\ benefits\ package|the\ samba\ allowance\ benefit\ perk|the\ samba\ allowance\ benefit\ scheme|samba\ allowance\ benefit\ today|samba\ allowance\ benefits\ today|samba\ allowance\ benefit\ now|samba\ allowance\ benefits\ now|samba\ allowance\ benefit\ plan\ today|samba\ allowance\ benefit\ program\ today|samba\ allowance\ benefit\ of\ \$400|samba\ allowance\ benefits\ of\ \$400|samba\ allowance\ benefit\ worth\ \$400|samba\ allowance\ benefits\ worth\ \$400|samba\ allowance\ benefit\ up\ to\ \$400|samba\ allowance\ benefits\ up\ to\ \$400|samba\ allowance\ benefit\ of\ \$600|samba\ allowance\ benefits\ of\ \$600|samba\ allowance\ benefit\ worth\ \$600|samba\ allowance\ benefits\ worth\ \$600|samba\ allowance\ benefit\ up\ to\ \$600|samba\ allowance\ benefits\ up\ to\ \$600|samba\ allowance\ benefit\ of\ \$800|samba\ allowance\ benefits\ of\ \$800|samba\ allowance\ benefit\ worth\ \$800|samba\ allowance\ benefits\ worth\ \$800|samba\ allowance\ benefit\ up\ to\ \$800|samba\ allowance\ benefits\ up\ to\ \$800|samba\ allowance\ benefit\ for\ dads|samba\ allowance\ benefits\ for\ dads|samba\ allowance\ benefit\ for\ fathers|samba\ allowance\ benefits\ for\ fathers|samba\ allowance\ benefits\ for\ parents|samba\ allowance\ benefit\ for\ crew|samba\ allowance\ benefits\ for\ crew|samba\ allowance\ benefit\ for\ aides|samba\ allowance\ benefits\ for\ aides|samba\ allowance\ benefit\ for\ temps|samba\ allowance\ benefits\ for\ temps|samba\ allowance\ benefit\ for\ helpers|samba\ allowance\ benefits\ for\ helpers|samba\ allowance\ benefit\ for\ apprentices|samba\ allowance\ benefits\ for\ apprentices|samba\ allowance\ benefit\ for\ applicants|samba\ allowance\ benefits\ for\ applicants|samba\ allowance\ benefit\ for\ candidates|samba\ allowance\ benefits\ for\ candidates|samba\ allowance\ benefit\ for\ executives|samba\ allowance\ benefits\ for\ executives|samba\ allowance\ benefit\ bonus|samba\ allowance\ benefits\ bonus|samba\ allowance\ benefit\ grant|samba\ allowance\ benefits\ grant|samba\ allowance\ benefit\ points|samba\ allowance\ benefits\ points|samba\ allowance\ benefit\ reward|samba\ allowance\ benefits\ reward|samba\ allowance\ benefit\ coverage|samba\ allowance\ benefits\ coverage|samba\ allowance\ benefit\ fund|samba\ allowance\ benefits\ fund|samba\ allowance\ benefit\ support|samba\ allowance\ benefits\ support|additional\ samba\ allowance\ benefit|additional\ samba\ allowance\ benefits|extra\ samba\ allowance\ benefit|extra\ samba\ allowance\ benefits|samba\ allowance\ benefit\ \$400|samba\ allowance\ benefits\ \$400|samba\ allowance\ benefit\ \$600|samba\ allowance\ benefits\ \$600|samba\ allowance\ benefit\ \$800|samba\ allowance\ benefits\ \$800|samba\ allowance\ benefit\ \$900|samba\ allowance\ benefits\ \$900|samba\ allowance\ benefit\ of\ \$900|samba\ allowance\ benefits\ of\ \$900|samba\ allowance\ benefit\ worth\ \$900|samba\ allowance\ benefits\ worth\ \$900|samba\ allowance\ benefit\ up\ to\ \$900|samba\ allowance\ benefits\ up\ to\ \$900|samba\ allowance\ benefit\ for\ moms|samba\ allowance\ benefits\ for\ moms|samba\ allowance\ benefit\ for\ mothers|samba\ allowance\ benefits\ for\ mothers|samba\ allowance\ benefit\ for\ kids|samba\ allowance\ benefits\ for\ kids|samba\ allowance\ benefit\ for\ children|samba\ allowance\ benefits\ for\ children|samba\ allowance\ benefit\ for\ seniors|samba\ allowance\ benefits\ for\ seniors|samba\ allowance\ benefit\ for\ retirees|samba\ allowance\ benefits\ for\ retirees|samba\ allowance\ benefit\ for\ veterans|samba\ allowance\ benefits\ for\ veterans|samba\ allowance\ benefit\ for\ spouses|samba\ allowance\ benefits\ for\ spouses|samba\ allowance\ benefit\ for\ partners|samba\ allowance\ benefits\ for\ partners|samba\ allowance\ benefit\ for\ families|samba\ allowance\ benefits\ for\ families|samba\ allowance\ benefit\ for\ dependents|samba\ allowance\ benefits\ for\ dependents|samba\ allowance\ benefit\ card|samba\ allowance\ benefits\ card|samba\ allowance\ benefit\ pass|samba\ allowance\ benefits\ pass|samba\ allowance\ benefit\ access|samba\ allowance\ benefits\ access|samba\ allowance\ benefit\ entry|samba\ allowance\ benefits\ entry|samba\ allowance\ benefit\ \$1000|samba\ allowance\ benefits\ \$1000|samba\ allowance\ benefit\ worth\ \$1000|samba\ allowance\ benefits\ worth\ \$1000|samba\ allowance\ benefit\ up\ to\ \$1000|samba\ allowance\ benefits\ up\ to\ \$1000|samba\ allowance\ benefit\ \$125|samba\ allowance\ benefits\ \$125|samba\ allowance\ benefit\ \$175|samba\ allowance\ benefits\ \$175|samba\ allowance\ benefit\ for\ grandparents|samba\ allowance\ benefits\ for\ grandparents|samba\ allowance\ benefit\ for\ toddlers|samba\ allowance\ benefits\ for\ toddlers|samba\ allowance\ benefit\ for\ infants|samba\ allowance\ benefits\ for\ infants|samba\ allowance\ benefit\ for\ babies|samba\ allowance\ benefits\ for\ babies|samba\ allowance\ benefit\ for\ teens|samba\ allowance\ benefits\ for\ teens|samba\ allowance\ benefit\ for\ teenagers|samba\ allowance\ benefits\ for\ teenagers|samba\ allowance\ benefit\ for\ adults|samba\ allowance\ benefits\ for\ adults|samba\ allowance\ benefit\ for\ women|samba\ allowance\ benefits\ for\ women|samba\ allowance\ benefit\ for\ men|samba\ allowance\ benefits\ for\ men|samba\ allowance\ benefit\ for\ girls|samba\ allowance\ benefits\ for\ girls|samba\ allowance\ benefit\ for\ boys|samba\ allowance\ benefits\ for\ boys|samba\ allowance\ benefit\ ticket|samba\ allowance\ benefits\ ticket|samba\ allowance\ benefits\ voucher|samba\ allowance\ benefit\ membership|samba\ allowance\ benefits\ membership|samba\ allowance\ benefit\ subscription|samba\ allowance\ benefits\ subscription|samba\ allowance\ benefit\ \$1500|samba\ allowance\ benefits\ \$1500|samba\ allowance\ benefit\ worth\ \$1500|samba\ allowance\ benefits\ worth\ \$1500|samba\ allowance\ benefit\ up\ to\ \$1500|samba\ allowance\ benefits\ up\ to\ \$1500|samba\ allowance\ benefit\ \$225|samba\ allowance\ benefits\ \$225|samba\ allowance\ benefit\ \$275|samba\ allowance\ benefits\ \$275|samba\ allowance\ benefit\ is\ included|samba\ allowance\ benefits\ are\ included|samba\ allowance\ benefit\ is\ provided|samba\ allowance\ benefits\ are\ provided|samba\ allowance\ benefit\ \-\ included|samba\ allowance\ benefits\ \-\ included|samba\ allowance\ benefit\ \-\ provided|samba\ allowance\ benefits\ \-\ provided|a\ monthly\ samba\ allowance\ benefit|a\ monthly\ samba\ allowance\ benefits|the\ monthly\ samba\ allowance\ benefit|samba\ allowance\ benefit\ per\ month|samba\ allowance\ benefits\ per\ month|samba\ allowance\ benefit\ per\ year|samba\ allowance\ benefits\ per\ year|samba\ allowance\ benefit\ \(worth\ \$100\)|samba\ allowance\ benefits\ \(worth\ \$100\)|samba\ allowance\ benefit\ \&\ more|samba\ allowance\ benefits\ \&\ more|samba\ allowance\ benefit\ from\ day\ one|samba\ allowance\ benefits\ from\ day\ one|samba\ allowance\ benefit\ for\ every\ employee|samba\ allowance\ benefits\ for\ every\ employee|samba\ allowance\ benefit\ for\ each\ employee|samba\ allowance\ benefits\ for\ each\ employee|samba\ allowance\ benefit\ for\ every\ worker|samba\ allowance\ benefits\ for\ every\ worker|samba\ allowance\ benefit\ for\ each\ worker|samba\ allowance\ benefits\ for\ each\ worker|samba\ allowance\ benefit\ for\ employee|samba\ allowance\ benefits\ for\ employee|samba\ allowance\ benefit\ for\ worker|samba\ allowance\ benefits\ for\ worker|samba\ allowance\ benefit\ for\ all\ the\ staff|samba\ allowance\ benefits\ for\ all\ the\ staff|samba\ allowance\ benefit\ for\ all\ the\ employees|samba\ allowance\ benefits\ for\ all\ the\ employees|samba\ allowance\ benefit\ perks|samba\ allowance\ benefits\ perks|samba\ allowance\ benefit\ weekly|samba\ allowance\ benefits\ weekly|samba\ allowance\ benefit\ \$700|samba\ allowance\ benefits\ \$700|samba\ allowance\ benefit\ \$500|samba\ allowance\ benefits\ \$500|samba\ allowance\ benefit\ worth\ \$950|samba\ allowance\ benefits\ worth\ \$950|samba\ allowance\ benefit\ worth\ \$700|samba\ allowance\ benefits\ worth\ \$700|samba\ allowance\ benefit\ up\ to\ \$700|samba\ allowance\ benefits\ up\ to\ \$700|samba\ allowance\ benefit\ for\ sons|samba\ allowance\ benefits\ for\ sons|samba\ allowance\ benefit\ for\ daughters|samba\ allowance\ benefits\ for\ daughters|samba\ allowance\ benefit\ for\ siblings|samba\ allowance\ benefits\ for\ siblings|samba\ allowance\ benefit\ for\ brothers|samba\ allowance\ benefits\ for\ brothers|samba\ allowance\ benefit\ for\ sisters|samba\ allowance\ benefits\ for\ sisters|samba\ allowance\ benefit\ for\ husbands|samba\ allowance\ benefits\ for\ husbands|samba\ allowance\ benefit\ for\ wives|samba\ allowance\ benefits\ for\ wives|samba\ allowance\ benefit\ for\ grandchildren|samba\ allowance\ benefits\ for\ grandchildren|samba\ allowance\ benefit\ for\ nieces|samba\ allowance\ benefits\ for\ nieces|samba\ allowance\ benefit\ for\ nephews|samba\ allowance\ benefits\ for\ nephews|samba\ allowance\ benefit\ for\ uncles|samba\ allowance\ benefits\ for\ uncles|samba\ allowance\ benefit\ for\ aunts|samba\ allowance\ benefits\ for\ aunts|samba\ allowance\ benefit\ for\ cousins|samba\ allowance\ benefits\ for\ cousins|samba\ allowance\ benefit\ wallet|samba\ allowance\ benefits\ wallet|samba\ allowance\ benefit\ gift|samba\ allowance\ benefits\ gift|samba\ allowance\ benefit\ coupon|samba\ allowance\ benefits\ coupon|samba\ allowance\ benefit\ deal|samba\ allowance\ benefits\ deal|samba\ allowance\ benefit\ credit\ card|samba\ allowance\ benefits\ credit\ card|samba\ allowance\ benefit\ gift\ card|samba\ allowance\ benefits\ gift\ card|samba\ allowance\ benefit\ \$2000|samba\ allowance\ benefits\ \$2000|samba\ allowance\ benefit\ worth\ \$2000|samba\ allowance\ benefits\ worth\ \$2000|samba\ allowance\ benefit\ up\ to\ \$2000|samba\ allowance\ benefits\ up\ to\ \$2000|samba\ allowance\ benefit\ \$325|samba\ allowance\ benefits\ \$325|samba\ allowance\ benefit\ \$375|samba\ allowance\ benefits\ \$375|samba\ allowance\ benefit…|samba\ allowance\ benefits…|samba\ allowance\ benefit\ …|samba\ allowance\ benefits\ …|samba\ allowance\ benefit\-|samba\ allowance\ benefits\-|samba\ allowance\ benefit\ \-|samba\ allowance\ benefits\ \-|samba\ allowance\ benefit–|samba\ allowance\ benefits–|samba\ allowance\ benefit—|samba\ allowance\ benefits—|samba\ allowance\ benefit\ wallet\ for\ employees|samba\ allowance\ benefits\ wallet\ for\ employees|samba\ allowance\ benefit\ wallet\ for\ staff|samba\ allowance\ benefits\ wallet\ for\ staff|samba\ allowance\ benefit\ for\ in\-laws|samba\ allowance\ benefits\ for\ in\-laws|samba\ allowance\ benefit\ for\ stepchildren|samba\ allowance\ benefits\ for\ stepchildren|samba\ allowance\ benefit\ for\ stepkids|samba\ allowance\ benefits\ for\ stepkids|samba\ allowance\ benefit\ for\ foster\ children|samba\ allowance\ benefits\ for\ foster\ children|samba\ allowance\ benefit\ for\ adopted\ children|samba\ allowance\ benefits\ for\ adopted\ children|samba\ allowance\ benefit\ for\ godchildren|samba\ allowance\ benefits\ for\ godchildren|samba\ allowance\ benefit\ for\ grandsons|samba\ allowance\ benefits\ for\ grandsons|samba\ allowance\ benefit\ for\ granddaughters|samba\ allowance\ benefits\ for\ granddaughters|samba\ allowance\ benefit\ for\ great\-grandchildren|samba\ allowance\ benefits\ for\ great\-grandchildren|samba\ allowance\ benefit\ for\ parents\-in\-law|samba\ allowance\ benefits\ for\ parents\-in\-law|samba\ allowance\ benefit\ for\ mothers\-in\-law|samba\ allowance\ benefits\ for\ mothers\-in\-law|samba\ allowance\ benefit\ for\ fathers\-in\-law|samba\ allowance\ benefits\ for\ fathers\-in\-law|samba\ allowance\ benefit\ for\ sisters\-in\-law|samba\ allowance\ benefits\ for\ sisters\-in\-law|samba\ allowance\ benefit\ for\ brothers\-in\-law|samba\ allowance\ benefits\ for\ brothers\-in\-law|samba\ allowance\ benefit\ check|samba\ allowance\ benefits\ check|samba\ allowance\ benefit\ payout|samba\ allowance\ benefits\ payout|samba\ allowance\ benefit\ app|samba\ allowance\ benefits\ app|samba\ allowance\ benefit\ portal|samba\ allowance\ benefits\ portal|samba\ allowance\ benefit\ account|samba\ allowance\ benefits\ account|samba\ allowance\ benefit\ balance|samba\ allowance\ benefits\ balance|samba\ allowance\ benefit\ \$2500|samba\ allowance\ benefits\ \$2500|samba\ allowance\ benefit\ worth\ \$2500|samba\ allowance\ benefits\ worth\ \$2500|samba\ allowance\ benefit\ up\ to\ \$2500|samba\ allowance\ benefits\ up\ to\ \$2500|samba\ allowance\ benefit\ \$100|samba\ allowance\ benefits\ \$100|samba\ allowance\ benefit\ \$425|samba\ allowance\ benefits\ \$425|samba\ allowance\ benefit\ \$475|samba\ allowance\ benefits\ \$475|samba\ allowance\ benefit\ each\ month|samba\ allowance\ benefits\ each\ month|samba\ allowance\ benefit\ every\ month|samba\ allowance\ benefits\ every\ month|samba\ allowance\ benefit\ each\ year|samba\ allowance\ benefits\ each\ year|samba\ allowance\ benefit\ every\ year|samba\ allowance\ benefits\ every\ year|samba\ allowance\ benefit\ each\ week|samba\ allowance\ benefits\ each\ week|samba\ allowance\ benefit\ every\ week|samba\ allowance\ benefits\ every\ week|samba\ allowance\ benefit\ each\ day|samba\ allowance\ benefits\ each\ day|samba\ allowance\ benefit\ every\ day|samba\ allowance\ benefits\ every\ day|samba\ allowance\ benefit\ per\ week|samba\ allowance\ benefits\ per\ week|samba\ allowance\ benefit\ per\ day|samba\ allowance\ benefits\ per\ day|samba\ allowance\ benefit;|samba\ allowance\ benefits;|samba\ allowance\ benefit,|samba\ allowance\ benefits,|samba\ allowance\ benefit\ check\ for\ employees|samba\ allowance\ benefits\ check\ for\ employees|samba\ allowance\ benefit\ account\ for\ staff|samba\ allowance\ benefits\ account\ for\ staff|free\ samba\ allowance\ benefits\ for\ all\ staff|free\ samba\ allowance\ benefit\ for\ all\ employees|free\ samba\ allowance\ benefits\ for\ all\ employees|free\ samba\ allowance\ benefits\ for\ team|free\ samba\ allowance\ benefit\ for\ volunteers|free\ samba\ allowance\ benefits\ for\ volunteers|free\ samba\ allowance\ benefit\ for\ workers|free\ samba\ allowance\ benefits\ for\ workers|free\ samba\ allowance\ benefit\ for\ everyone|free\ samba\ allowance\ benefits\ for\ everyone|free\ samba\ allowance\ benefit\ for\ team\ members|free\ samba\ allowance\ benefits\ for\ team\ members|free\ samba\ allowance\ benefit\ for\ colleagues|free\ samba\ allowance\ benefits\ for\ colleagues|includes\ samba\ allowance\ benefit\ for\ staff|includes\ samba\ allowance\ benefits\ for\ staff|includes\ samba\ allowance\ benefit\ for\ employees|includes\ samba\ allowance\ benefits\ for\ employees|includes\ samba\ allowance\ benefit\ for\ all\ staff|includes\ samba\ allowance\ benefits\ for\ all\ staff|includes\ samba\ allowance\ benefit\ for\ all\ employees|includes\ samba\ allowance\ benefits\ for\ all\ employees|includes\ samba\ allowance\ benefit\ for\ team|includes\ samba\ allowance\ benefits\ for\ team|includes\ samba\ allowance\ benefit\ for\ volunteers|includes\ samba\ allowance\ benefits\ for\ volunteers|includes\ samba\ allowance\ benefit\ for\ workers|includes\ samba\ allowance\ benefits\ for\ workers|includes\ samba\ allowance\ benefit\ for\ everyone|includes\ samba\ allowance\ benefits\ for\ everyone|includes\ samba\ allowance\ benefit\ for\ team\ members|includes\ samba\ allowance\ benefits\ for\ team\ members|includes\ samba\ allowance\ benefit\ for\ colleagues|includes\ samba\ allowance\ benefits\ for\ colleagues|with\ samba\ allowance\ benefit\ for\ staff|with\ samba\ allowance\ benefits\ for\ staff|with\ samba\ allowance\ benefit\ for\ employees|with\ samba\ allowance\ benefits\ for\ employees|with\ samba\ allowance\ benefit\ for\ all\ staff|with\ samba\ allowance\ benefits\ for\ all\ staff|with\ samba\ allowance\ benefit\ for\ all\ employees|with\ samba\ allowance\ benefits\ for\ all\ employees|with\ samba\ allowance\ benefit\ for\ team|with\ samba\ allowance\ benefits\ for\ team|with\ samba\ allowance\ benefit\ for\ volunteers|with\ samba\ allowance\ benefits\ for\ volunteers|with\ samba\ allowance\ benefit\ for\ workers|with\ samba\ allowance\ benefits\ for\ workers|with\ samba\ allowance\ benefit\ for\ everyone|with\ samba\ allowance\ benefits\ for\ everyone|with\ samba\ allowance\ benefit\ for\ team\ members|with\ samba\ allowance\ benefits\ for\ team\ members|with\ samba\ allowance\ benefit\ for\ colleagues|with\ samba\ allowance\ benefits\ for\ colleagues|our\ samba\ allowance\ benefits\ for\ employees|our\ samba\ allowance\ benefit\ for\ all\ staff|our\ samba\ allowance\ benefits\ for\ all\ staff|our\ samba\ allowance\ benefit\ for\ all\ employees|our\ samba\ allowance\ benefits\ for\ all\ employees|our\ samba\ allowance\ benefits\ for\ team|our\ samba\ allowance\ benefit\ for\ volunteers|our\ samba\ allowance\ benefits\ for\ volunteers|our\ samba\ allowance\ benefit\ for\ workers|our\ samba\ allowance\ benefits\ for\ workers|our\ samba\ allowance\ benefit\ for\ everyone|our\ samba\ allowance\ benefits\ for\ everyone|our\ samba\ allowance\ benefit\ for\ team\ members|our\ samba\ allowance\ benefits\ for\ team\ members|our\ samba\ allowance\ benefit\ for\ colleagues|our\ samba\ allowance\ benefits\ for\ colleagues|your\ samba\ allowance\ benefits\ for\ staff|your\ samba\ allowance\ benefit\ for\ employees|your\ samba\ allowance\ benefits\ for\ employees|your\ samba\ allowance\ benefit\ for\ all\ staff|your\ samba\ allowance\ benefits\ for\ all\ staff|your\ samba\ allowance\ benefit\ for\ all\ employees|your\ samba\ allowance\ benefits\ for\ all\ employees|your\ samba\ allowance\ benefit\ for\ team|your\ samba\ allowance\ benefits\ for\ team|your\ samba\ allowance\ benefit\ for\ volunteers|your\ samba\ allowance\ benefits\ for\ volunteers|your\ samba\ allowance\ benefit\ for\ workers|your\ samba\ allowance\ benefits\ for\ workers|your\ samba\ allowance\ benefit\ for\ everyone|your\ samba\ allowance\ benefits\ for\ everyone|your\ samba\ allowance\ benefit\ for\ team\ members|your\ samba\ allowance\ benefits\ for\ team\ members|your\ samba\ allowance\ benefit\ for\ colleagues|your\ samba\ allowance\ benefits\ for\ colleagues|samba\ allowance\ benefit\ for\ widows|samba\ allowance\ benefits\ for\ widows|samba\ allowance\ benefit\ for\ widowers|samba\ allowance\ benefits\ for\ widowers|samba\ allowance\ benefit\ for\ orphans|samba\ allowance\ benefits\ for\ orphans|samba\ allowance\ benefit\ for\ foster\ parents|samba\ allowance\ benefits\ for\ foster\ parents|samba\ allowance\ benefit\ for\ single\ parents|samba\ allowance\ benefits\ for\ single\ parents|samba\ allowance\ benefit\ for\ new\ parents|samba\ allowance\ benefits\ for\ new\ parents|samba\ allowance\ benefit\ for\ expecting\ mothers|samba\ allowance\ benefits\ for\ expecting\ mothers|samba\ allowance\ benefit\ for\ pregnant\ women|samba\ allowance\ benefits\ for\ pregnant\ women|samba\ allowance\ benefit\ helpline|samba\ allowance\ benefits\ helpline|samba\ allowance\ benefit\ hotline|samba\ allowance\ benefits\ hotline|samba\ allowance\ benefit\ center|samba\ allowance\ benefits\ center|samba\ allowance\ benefit\ centre|samba\ allowance\ benefits\ centre|samba\ allowance\ benefit\ office|samba\ allowance\ benefits\ office|samba\ allowance\ benefit\ desk|samba\ allowance\ benefits\ desk|samba\ allowance\ benefit\ line|samba\ allowance\ benefits\ line|samba\ allowance\ benefit\ \$3000|samba\ allowance\ benefits\ \$3000|samba\ allowance\ benefit\ worth\ \$3000|samba\ allowance\ benefits\ worth\ \$3000|samba\ allowance\ benefit\ up\ to\ \$3000|samba\ allowance\ benefits\ up\ to\ \$3000|samba\ allowance\ benefit\ \$525|samba\ allowance\ benefits\ \$525|samba\ allowance\ benefit\ \$575|samba\ allowance\ benefits\ \$575|samba\ allowance\ benefit\ twice\ a\ month|samba\ allowance\ benefits\ twice\ a\ month|samba\ allowance\ benefit\ twice\ a\ year|samba\ allowance\ benefits\ twice\ a\ year|samba\ allowance\ benefit\ once\ a\ month|samba\ allowance\ benefits\ once\ a\ month|samba\ allowance\ benefit\ once\ a\ year|samba\ allowance\ benefits\ once\ a\ year|samba\ allowance\ benefit\.\.|samba\ allowance\ benefits\.\.|free\ samba\-allowance\ benefit|free\ samba\-allowance\ benefits|includes\ samba\-allowance\ benefit|includes\ samba\-allowance\ benefits|with\ samba\-allowance\ benefit|with\ samba\-allowance\ benefits|our\ samba\-allowance\ benefit|our\ samba\-allowance\ benefits|your\ samba\-allowance\ benefit|your\ samba\-allowance\ benefits|a\ samba\-allowance\ benefits|the\ samba\-allowance\ benefit|monthly\ samba\-allowance\ benefit|monthly\ samba\-allowance\ benefits|annual\ samba\-allowance\ benefit|annual\ samba\-allowance\ benefits|generous\ samba\-allowance\ benefit|generous\ samba\-allowance\ benefits|paid\ samba\-allowance\ benefit|paid\ samba\-allowance\ benefits|samba\-allowance\ benefits\ for\ employees|samba\-allowance\ benefits\ for\ all\ staff|samba\-allowance\ benefits\ for\ all\ employees|samba\-allowance\ benefits\ for\ team|samba\-allowance\ benefit\ for\ volunteers|samba\-allowance\ benefits\ for\ volunteers|samba\-allowance\ benefit\ for\ workers|samba\-allowance\ benefits\ for\ workers|samba\-allowance\ benefit\ for\ everyone|samba\-allowance\ benefits\ for\ everyone|samba\-allowance\ benefit\ for\ team\ members|samba\-allowance\ benefits\ for\ team\ members|samba\-allowance\ benefit\ for\ colleagues|samba\-allowance\ benefits\ for\ colleagues|samba\-allowance\ benefit\ for\ contractors|samba\-allowance\ benefits\ for\ contractors|samba\-allowance\ benefit\ for\ interns|samba\-allowance\ benefits\ for\ interns|samba\-allowance\ benefit\ package|samba\-allowance\ benefits\ package|samba\-allowance\ benefit\ scheme|samba\-allowance\ benefits\ scheme|samba\-allowance\ benefit\ policy|samba\-allowance\ benefits\ policy|samba\-allowance\ benefit\ perk|samba\-allowance\ benefits\ perk|samba\-allowance\ benefit\ options|samba\-allowance\ benefits\ options|samba\ allowance\ benefit\ \$3500|samba\ allowance\ benefits\ \$3500|samba\ allowance\ benefit\ worth\ \$3500|samba\ allowance\ benefits\ worth\ \$3500|samba\ allowance\ benefit\ up\ to\ \$3500|samba\ allowance\ benefits\ up\ to\ \$3500|samba\ allowance\ benefit\ \$625|samba\ allowance\ benefits\ \$625|samba\ allowance\ benefit\ \$675|samba\ allowance\ benefits\ \$675|samba\ allowance\ benefit\ for\ stepparents|samba\ allowance\ benefits\ for\ stepparents|samba\ allowance\ benefit\ for\ stepmothers|samba\ allowance\ benefits\ for\ stepmothers|samba\ allowance\ benefit\ for\ stepfathers|samba\ allowance\ benefits\ for\ stepfathers|samba\ allowance\ benefit\ for\ godparents|samba\ allowance\ benefits\ for\ godparents|samba\ allowance\ benefit\ for\ godmothers|samba\ allowance\ benefits\ for\ godmothers|samba\ allowance\ benefit\ for\ godfathers|samba\ allowance\ benefits\ for\ godfathers|samba\ allowance\ benefit\ for\ boyfriends|samba\ allowance\ benefits\ for\ boyfriends|samba\ allowance\ benefit\ for\ girlfriends|samba\ allowance\ benefits\ for\ girlfriends|samba\ allowance\ benefit\ marketplace|samba\ allowance\ benefits\ marketplace|samba\ allowance\ benefit\ store|samba\ allowance\ benefits\ store|samba\ allowance\ benefit\ shop|samba\ allowance\ benefits\ shop|samba\ allowance\ benefit\ catalog|samba\ allowance\ benefits\ catalog|samba\ allowance\ benefit\ catalogue|samba\ allowance\ benefits\ catalogue|samba\ allowance\ benefit\ directory|samba\ allowance\ benefits\ directory|samba\ allowance\ benefit\ guide|samba\ allowance\ benefits\ guide|samba\ allowance\ benefit\ handbook|samba\ allowance\ benefits\ handbook|samba\ allowance\ benefit\ every\ other\ month|samba\ allowance\ benefits\ every\ other\ month|samba\ allowance\ benefit\ every\ other\ year|samba\ allowance\ benefits\ every\ other\ year|samba\ allowance\ benefit\ every\ other\ week|samba\ allowance\ benefits\ every\ other\ week|samba\ allowance\ benefit\ twice\ weekly|samba\ allowance\ benefits\ twice\ weekly|samba\ allowance\ benefit\ twice\ monthly|samba\ allowance\ benefits\ twice\ monthly|samba\ allowance\ benefit\ twice\ yearly|samba\ allowance\ benefits\ twice\ yearly|samba\ allowance\ benefit\ once\ weekly|samba\ allowance\ benefits\ once\ weekly|samba\ allowance\ benefits\.\.\.|"samba\ allowance\ benefit"|"samba\ allowance\ benefits"|'samba\ allowance\ benefit'|'samba\ allowance\ benefits'|“samba\ allowance\ benefit”|“samba\ allowance\ benefits”|‘samba\ allowance\ benefit’|‘samba\ allowance\ benefits’|\[samba\ allowance\ benefit\]|\[samba\ allowance\ benefits\]|\{samba\ allowance\ benefit\}|\{samba\ allowance\ benefits\}|«samba\ allowance\ benefit»|«samba\ allowance\ benefits»|\(samba\ allowance\ benefit|\(samba\ allowance\ benefits|\[samba\ allowance\ benefit|\[samba\ allowance\ benefits|samba​\ allowance\ benefit|samba​\ allowance\ benefits|samba\ allowance\ bene​fit|samba\ allowance\ bene​fits|samba‌\ allowance\ benefit|samba‌\ allowance\ benefits|samba\ allowance\ bene‌fit|samba\ allowance\ bene‌fits|samba‍\ allowance\ benefit|samba‍\ allowance\ benefits|samba\ allowance\ bene‍fit|samba\ allowance\ bene‍fits|samba­\ allowance\ benefit|samba­\ allowance\ benefits|samba\ allowance\ bene­fit|samba\ allowance\ bene­fits|samba⁠\ allowance\ benefit|samba⁠\ allowance\ benefits|samba\ allowance\ bene⁠fit|samba\ allowance\ bene⁠fits|samba﻿\ allowance\ benefit|samba﻿\ allowance\ benefits|samba\ allowance\ bene﻿fit|samba\ allowance\ bene﻿fits|samba\ allowance\ benefit\ \&\ perks|samba\ allowance\ benefits\ \&\ perks|samba\ allowance\ benefit\ \+\ perks|samba\ allowance\ benefits\ \+\ perks|samba\ allowance\ benefit\ \&\ benefits|samba\ allowance\ benefits\ \&\ benefits|samba\ allowance\ benefit\ \+\ benefits|samba\ allowance\ benefits\ \+\ benefits|samba\ allowance\ benefit\ \&\ extras|samba\ allowance\ benefits\ \&\ extras|samba\ allowance\ benefit\ \+\ extras|samba\ allowance\ benefits\ \+\ extras|plus\ samba\ allowance\ benefit|plus\ samba\ allowance\ benefits|plus\ samba\ allowance\ benefit\ program|plus\ samba\ allowance\ benefits\ program|also\ samba\ allowance\ benefit|also\ samba\ allowance\ benefits|also\ samba\ allowance\ benefit\ program|also\ samba\ allowance\ benefits\ program|our\ samba\ allowance\ benefit\ scheme|our\ samba\ allowance\ benefits\ scheme|our\ samba\ allowance\ benefit\ perk|our\ samba\ allowance\ benefits\ perk|your\ samba\ allowance\ benefits\ program|your\ samba\ allowance\ benefits\ plan|your\ samba\ allowance\ benefit\ package|your\ samba\ allowance\ benefits\ package|your\ samba\ allowance\ benefit\ scheme|your\ samba\ allowance\ benefits\ scheme|your\ samba\ allowance\ benefit\ perk|your\ samba\ allowance\ benefits\ perk|the\ samba\ allowance\ benefits\ program|the\ samba\ allowance\ benefits\ scheme|the\ samba\ allowance\ benefits\ perk|a\ samba\ allowance\ benefits\ scheme|a\ samba\ allowance\ benefits\ perk|free\ samba\ allowance\ benefit\ package|free\ samba\ allowance\ benefits\ package|free\ samba\ allowance\ benefit\ scheme|free\ samba\ allowance\ benefits\ scheme|free\ samba\ allowance\ benefit\ perk|free\ samba\ allowance\ benefits\ perk|staff\ samba\ allowance\ benefits\ program|staff\ samba\ allowance\ benefit\ plan|staff\ samba\ allowance\ benefits\ plan|staff\ samba\ allowance\ benefit\ package|staff\ samba\ allowance\ benefits\ package|staff\ samba\ allowance\ benefit\ scheme|staff\ samba\ allowance\ benefits\ scheme|staff\ samba\ allowance\ benefit\ perk|staff\ samba\ allowance\ benefits\ perk|employee\ samba\ allowance\ benefits\ plan|employee\ samba\ allowance\ benefit\ package|employee\ samba\ allowance\ benefits\ package|employee\ samba\ allowance\ benefit\ scheme|employee\ samba\ allowance\ benefits\ scheme|employee\ samba\ allowance\ benefit\ perk|employee\ samba\ allowance\ benefits\ perk|monthly\ samba\ allowance\ benefit\ scheme|monthly\ samba\ allowance\ benefits\ scheme|monthly\ samba\ allowance\ benefit\ perk|monthly\ samba\ allowance\ benefits\ perk|annual\ samba\ allowance\ benefits\ program|annual\ samba\ allowance\ benefits\ plan|annual\ samba\ allowance\ benefits\ package|annual\ samba\ allowance\ benefit\ scheme|annual\ samba\ allowance\ benefits\ scheme|annual\ samba\ allowance\ benefit\ perk|annual\ samba\ allowance\ benefits\ perk|generous\ samba\ allowance\ benefits\ plan|generous\ samba\ allowance\ benefits\ package|generous\ samba\ allowance\ benefit\ scheme|generous\ samba\ allowance\ benefits\ scheme|generous\ samba\ allowance\ benefit\ perk|generous\ samba\ allowance\ benefits\ perk|paid\ samba\ allowance\ benefit\ program|paid\ samba\ allowance\ benefits\ program|paid\ samba\ allowance\ benefit\ plan|paid\ samba\ allowance\ benefits\ plan|paid\ samba\ allowance\ benefit\ package|paid\ samba\ allowance\ benefits\ package|paid\ samba\ allowance\ benefit\ scheme|paid\ samba\ allowance\ benefits\ scheme|paid\ samba\ allowance\ benefit\ perk|paid\ samba\ allowance\ benefits\ perk|includes\ samba\ allowance\ benefits\ program|includes\ samba\ allowance\ benefit\ plan|includes\ samba\ allowance\ benefits\ plan|includes\ samba\ allowance\ benefit\ package|includes\ samba\ allowance\ benefits\ package|includes\ samba\ allowance\ benefit\ scheme|includes\ samba\ allowance\ benefits\ scheme|includes\ samba\ allowance\ benefit\ perk|includes\ samba\ allowance\ benefits\ perk|with\ samba\ allowance\ benefit\ program|with\ samba\ allowance\ benefits\ program|with\ samba\ allowance\ benefit\ plan|with\ samba\ allowance\ benefits\ plan|with\ samba\ allowance\ benefit\ package|with\ samba\ allowance\ benefits\ package|with\ samba\ allowance\ benefit\ scheme|with\ samba\ allowance\ benefits\ scheme|with\ samba\ allowance\ benefit\ perk|with\ samba\ allowance\ benefits\ perk|samba\ allowance\ benefit\ for\ fiances|samba\ allowance\ benefits\ for\ fiances|samba\ allowance\ benefit\ for\ fiancees|samba\ allowance\ benefits\ for\ fiancees|samba\ allowance\ benefit\ for\ roommates|samba\ allowance\ benefits\ for\ roommates|samba\ allowance\ benefit\ for\ housemates|samba\ allowance\ benefits\ for\ housemates|samba\ allowance\ benefit\ for\ neighbors|samba\ allowance\ benefits\ for\ neighbors|samba\ allowance\ benefit\ for\ neighbours|samba\ allowance\ benefits\ for\ neighbours|samba\ allowance\ benefit\ for\ guests|samba\ allowance\ benefits\ for\ guests|samba\ allowance\ benefit\ for\ visitors|samba\ allowance\ benefits\ for\ visitors|samba\ allowance\ benefit\ lounge|samba\ allowance\ benefits\ lounge|samba\ allowance\ benefit\ room|samba\ allowance\ benefits\ room|samba\ allowance\ benefit\ space|samba\ allowance\ benefits\ space|samba\ allowance\ benefit\ area|samba\ allowance\ benefits\ area|samba\ allowance\ benefit\ zone|samba\ allowance\ benefits\ zone|samba\ allowance\ benefit\ corner|samba\ allowance\ benefits\ corner|samba\ allowance\ benefit\ hub|samba\ allowance\ benefits\ hub|samba\ allowance\ benefit\ club|samba\ allowance\ benefits\ club|samba\ allowance\ benefit\ \$4000|samba\ allowance\ benefits\ \$4000|samba\ allowance\ benefit\ worth\ \$4000|samba\ allowance\ benefits\ worth\ \$4000|samba\ allowance\ benefit\ up\ to\ \$4000|samba\ allowance\ benefits\ up\ to\ \$4000|samba\ allowance\ benefit\ \$725|samba\ allowance\ benefits\ \$725|samba\ allowance\ benefit\ \$775|samba\ allowance\ benefits\ \$775|samba\ allowance\ benefit\ every\ fortnight|samba\ allowance\ benefits\ every\ fortnight|samba\ allowance\ benefit\ fortnightly|samba\ allowance\ benefits\ fortnightly|samba\ allowance\ benefit\ biweekly|samba\ allowance\ benefits\ biweekly|samba\ allowance\ benefit\ every\ two\ weeks|samba\ allowance\ benefits\ every\ two\ weeks|samba\ allowance\ benefit\ every\ two\ months|samba\ allowance\ benefits\ every\ two\ months|samba\ allowance\ benefit\~|samba\ allowance\ benefits\~|samba\ allowance\ benefit\*|samba\ allowance\ benefits\*|samba\ allowance\ benefit\ for\ landlords|samba\ allowance\ benefits\ for\ landlords|samba\ allowance\ benefit\ for\ landladies|samba\ allowance\ benefits\ for\ landladies|samba\ allowance\ benefit\ for\ tenants|samba\ allowance\ benefits\ for\ tenants|samba\ allowance\ benefit\ for\ renters|samba\ allowance\ benefits\ for\ renters|samba\ allowance\ benefit\ for\ homeowners|samba\ allowance\ benefits\ for\ homeowners|samba\ allowance\ benefit\ for\ residents|samba\ allowance\ benefits\ for\ residents|samba\ allowance\ benefit\ for\ occupants|samba\ allowance\ benefits\ for\ occupants|samba\ allowance\ benefit\ for\ dwellers|samba\ allowance\ benefits\ for\ dwellers|samba\ allowance\ benefit\ for\ lodgers|samba\ allowance\ benefits\ for\ lodgers|samba\ allowance\ benefit\ for\ boarders|samba\ allowance\ benefits\ for\ boarders|samba\ allowance\ benefit\ arena|samba\ allowance\ benefits\ arena|samba\ allowance\ benefit\ stadium|samba\ allowance\ benefits\ stadium|samba\ allowance\ benefit\ venue|samba\ allowance\ benefits\ venue|samba\ allowance\ benefit\ campus|samba\ allowance\ benefits\ campus|samba\ allowance\ benefit\ facility|samba\ allowance\ benefits\ facility|samba\ allowance\ benefit\ complex|samba\ allowance\ benefits\ complex|samba\ allowance\ benefit\ pavilion|samba\ allowance\ benefits\ pavilion|samba\ allowance\ benefit\ terrace|samba\ allowance\ benefits\ terrace|samba\ allowance\ benefit\ balcony|samba\ allowance\ benefits\ balcony|samba\ allowance\ benefit\ deck|samba\ allowance\ benefits\ deck|samba\ allowance\ benefit\ patio|samba\ allowance\ benefits\ patio|samba\ allowance\ benefit\ \$4500|samba\ allowance\ benefits\ \$4500|samba\ allowance\ benefit\ worth\ \$4500|samba\ allowance\ benefits\ worth\ \$4500|samba\ allowance\ benefit\ up\ to\ \$4500|samba\ allowance\ benefits\ up\ to\ \$4500|samba\ allowance\ benefit\ \$825|samba\ allowance\ benefits\ \$825|samba\ allowance\ benefit\ \$875|samba\ allowance\ benefits\ \$875|samba\ allowance\ benefit\ each\ quarter|samba\ allowance\ benefits\ each\ quarter|samba\ allowance\ benefit\ per\ quarter|samba\ allowance\ benefits\ per\ quarter|samba\ allowance\ benefit\ every\ semester|samba\ allowance\ benefits\ every\ semester|samba\ allowance\ benefit\ each\ semester|samba\ allowance\ benefits\ each\ semester|samba\ allowance\ benefit\ per\ semester|samba\ allowance\ benefits\ per\ semester|samba\ allowance\ benefit\ every\ trimester|samba\ allowance\ benefits\ every\ trimester|samba\ allowance\ benefit\^|samba\ allowance\ benefits\^|samba\ allowance\ benefit\#|samba\ allowance\ benefits\#|samba\ allowance\ benefit@|samba\ allowance\ benefits@|•samba\ allowance\ benefit|•samba\ allowance\ benefits|\*\ samba\ allowance\ benefit|\*\ samba\ allowance\ benefits|>\ samba\ allowance\ benefit|>\ samba\ allowance\ benefits|—\ samba\ allowance\ benefit|—\ samba\ allowance\ benefits|–\ samba\ allowance\ benefit|–\ samba\ allowance\ benefits|enjoy\ samba\ allowance\ benefit|enjoy\ samba\ allowance\ benefits|enjoy\ samba\ allowance\ benefit\ program|enjoy\ samba\ allowance\ benefits\ program|get\ samba\ allowance\ benefit|get\ samba\ allowance\ benefits|get\ samba\ allowance\ benefit\ program|get\ samba\ allowance\ benefits\ program|receive\ samba\ allowance\ benefit|receive\ samba\ allowance\ benefits|receive\ samba\ allowance\ benefit\ program|receive\ samba\ allowance\ benefits\ program|offering\ samba\ allowance\ benefit|offering\ samba\ allowance\ benefits|offering\ samba\ allowance\ benefit\ program|offering\ samba\ allowance\ benefits\ program|providing\ samba\ allowance\ benefit|providing\ samba\ allowance\ benefits|providing\ samba\ allowance\ benefit\ program|providing\ samba\ allowance\ benefits\ program|featuring\ samba\ allowance\ benefit|featuring\ samba\ allowance\ benefits|featuring\ samba\ allowance\ benefit\ program|featuring\ samba\ allowance\ benefits\ program|samba\ allowance\ benefit\ \&\ rewards|samba\ allowance\ benefits\ \&\ rewards|samba\ allowance\ benefit\ \+\ rewards|samba\ allowance\ benefits\ \+\ rewards|samba\ allowance\ benefit\ \&\ savings|samba\ allowance\ benefits\ \&\ savings|samba\ allowance\ benefit\ \+\ savings|samba\ allowance\ benefits\ \+\ savings|samba\ allowance\ benefit\ \&\ discounts|samba\ allowance\ benefits\ \&\ discounts|samba\ allowance\ benefit\ \+\ discounts|samba\ allowance\ benefits\ \+\ discounts|‹samba\ allowance\ benefit›|‹samba\ allowance\ benefits›|„samba\ allowance\ benefit“|„samba\ allowance\ benefits“|〈samba\ allowance\ benefit〉|〈samba\ allowance\ benefits〉|​samba\ allowance\ benefit|​samba\ allowance\ benefits|samba\ allowance\ benefit​|samba\ allowance\ benefits​|⁠samba\ allowance\ benefit|⁠samba\ allowance\ benefits|samba\ allowance\ benefit⁠|samba\ allowance\ benefits⁠|﻿samba\ allowance\ benefit|﻿samba\ allowance\ benefits|samba\ allowance\ benefit﻿|samba\ allowance\ benefits﻿|great\ samba\ allowance\ benefit|great\ samba\ allowance\ benefits|great\ samba\ allowance\ benefit\ program|discounted\ samba\ allowance\ benefit|discounted\ samba\ allowance\ benefits|discounted\ samba\ allowance\ benefit\ program|employer\-paid\ samba\ allowance\ benefit|employer\-paid\ samba\ allowance\ benefits|employer\-paid\ samba\ allowance\ benefit\ program|company\-paid\ samba\ allowance\ benefit|company\-paid\ samba\ allowance\ benefits|company\-paid\ samba\ allowance\ benefit\ program|exclusive\ samba\ allowance\ benefit|exclusive\ samba\ allowance\ benefits|exclusive\ samba\ allowance\ benefit\ program|premium\ samba\ allowance\ benefit|premium\ samba\ allowance\ benefits|premium\ samba\ allowance\ benefit\ program|samba\ allowance\ benefit\ after\ probation|samba\ allowance\ benefits\ after\ probation|samba\ allowance\ benefit\ for\ part\-time\ employees|samba\ allowance\ benefits\ for\ part\-time\ employees|samba\ allowance\ benefit\ for\ full\-time\ employees|samba\ allowance\ benefits\ for\ full\-time\ employees|samba\ allowance\ benefit\?\?|samba\ allowance\ benefits\?\?|samba\ allowance\ benefits!\?|samba\ allowance\ benefit\ for\ customers|samba\ allowance\ benefits\ for\ customers|samba\ allowance\ benefit\ for\ clients|samba\ allowance\ benefits\ for\ clients|samba\ allowance\ benefits\ for\ members|samba\ allowance\ benefit\ for\ subscribers|samba\ allowance\ benefits\ for\ subscribers|samba\ allowance\ benefit\ for\ patrons|samba\ allowance\ benefits\ for\ patrons|samba\ allowance\ benefit\ for\ shoppers|samba\ allowance\ benefits\ for\ shoppers|samba\ allowance\ benefit\ for\ buyers|samba\ allowance\ benefits\ for\ buyers|samba\ allowance\ benefit\ for\ users|samba\ allowance\ benefits\ for\ users|samba\ allowance\ benefit\ studio|samba\ allowance\ benefits\ studio|samba\ allowance\ benefit\ gymnasium|samba\ allowance\ benefits\ gymnasium|samba\ allowance\ benefit\ courtyard|samba\ allowance\ benefits\ courtyard|samba\ allowance\ benefit\ garden|samba\ allowance\ benefits\ garden|samba\ allowance\ benefit\ rooftop|samba\ allowance\ benefits\ rooftop|samba\ allowance\ benefit\ clubhouse|samba\ allowance\ benefits\ clubhouse|samba\ allowance\ benefit\ lodge|samba\ allowance\ benefits\ lodge|samba\ allowance\ benefit\ resort|samba\ allowance\ benefits\ resort|samba\ allowance\ benefit\ \$5000|samba\ allowance\ benefits\ \$5000|samba\ allowance\ benefit\ worth\ \$5000|samba\ allowance\ benefits\ worth\ \$5000|samba\ allowance\ benefit\ up\ to\ \$5000|samba\ allowance\ benefits\ up\ to\ \$5000|samba\ allowance\ benefit\ \$925|samba\ allowance\ benefits\ \$925|samba\ allowance\ benefit\ \$975|samba\ allowance\ benefits\ \$975|samba\ allowance\ benefit\ per\ annum|samba\ allowance\ benefits\ per\ annum|samba\ allowance\ benefit\ each\ trimester|samba\ allowance\ benefits\ each\ trimester|samba\ allowance\ benefit\ per\ trimester|samba\ allowance\ benefits\ per\ trimester|samba\ allowance\ benefit\ every\ academic\ year|samba\ allowance\ benefits\ every\ academic\ year|samba\ allowance\ benefit\ each\ academic\ year|samba\ allowance\ benefits\ each\ academic\ year|claim\ samba\ allowance\ benefit|claim\ samba\ allowance\ benefits|redeem\ samba\ allowance\ benefit|redeem\ samba\ allowance\ benefits|unlock\ samba\ allowance\ benefit|unlock\ samba\ allowance\ benefits|access\ samba\ allowance\ benefit|access\ samba\ allowance\ benefits|explore\ samba\ allowance\ benefit|explore\ samba\ allowance\ benefits|discover\ samba\ allowance\ benefit|discover\ samba\ allowance\ benefits|samba\ allowance\ benefit\ \&\ bonuses|samba\ allowance\ benefits\ \&\ bonuses|samba\ allowance\ benefit\ \+\ bonuses|samba\ allowance\ benefits\ \+\ bonuses|samba\ allowance\ benefit\ \&\ offers|samba\ allowance\ benefits\ \&\ offers|samba\ allowance\ benefit\ \+\ offers|samba\ allowance\ benefits\ \+\ offers|samba\ allowance\ benefit\ \&\ deals|samba\ allowance\ benefits\ \&\ deals|samba\ allowance\ benefit\ \+\ deals|samba\ allowance\ benefits\ \+\ deals|《samba\ allowance\ benefit》|《samba\ allowance\ benefits》|「samba\ allowance\ benefit」|「samba\ allowance\ benefits」|【samba\ allowance\ benefit】|【samba\ allowance\ benefits】|samba\ allowance\ benefit%|samba\ allowance\ benefits%|amazing\ samba\ allowance\ benefit|amazing\ samba\ allowance\ benefits|amazing\ samba\ allowance\ benefit\ program|wonderful\ samba\ allowance\ benefit|wonderful\ samba\ allowance\ benefits|wonderful\ samba\ allowance\ benefit\ program|outstanding\ samba\ allowance\ benefit|outstanding\ samba\ allowance\ benefits|outstanding\ samba\ allowance\ benefit\ program|exceptional\ samba\ allowance\ benefit|exceptional\ samba\ allowance\ benefits|exceptional\ samba\ allowance\ benefit\ program|special\ samba\ allowance\ benefit|special\ samba\ allowance\ benefits|special\ samba\ allowance\ benefit\ program|unique\ samba\ allowance\ benefit|unique\ samba\ allowance\ benefits|unique\ samba\ allowance\ benefit\ program|\$200\ samba\ allowance\ benefit|\$200\ samba\ allowance\ benefits|\$500\ samba\ allowance\ benefit|\$500\ samba\ allowance\ benefits|samba\ allowance\ benefit\ up\ to\ \$500|samba\ allowance\ benefits\ up\ to\ \$500|samba\ allowance\ benefit\ on\ fridays|samba\ allowance\ benefits\ on\ fridays|samba\ allowance\ benefit\ on\ weekends|samba\ allowance\ benefits\ on\ weekends|samba\ allowance\ benefit\ every\ friday|samba\ allowance\ benefit\ each\ friday|samba\ allowance\ benefit\ for\ athletes|samba\ allowance\ benefits\ for\ athletes|samba\ allowance\ benefit\ for\ players|samba\ allowance\ benefits\ for\ players|samba\ allowance\ benefit\ for\ coaches|samba\ allowance\ benefits\ for\ coaches|samba\ allowance\ benefit\ for\ referees|samba\ allowance\ benefits\ for\ referees|samba\ allowance\ benefit\ for\ spectators|samba\ allowance\ benefits\ for\ spectators|samba\ allowance\ benefit\ for\ fans|samba\ allowance\ benefits\ for\ fans|samba\ allowance\ benefit\ for\ supporters|samba\ allowance\ benefits\ for\ supporters|samba\ allowance\ benefit\ field|samba\ allowance\ benefits\ field|samba\ allowance\ benefit\ court|samba\ allowance\ benefits\ court|samba\ allowance\ benefit\ pitch|samba\ allowance\ benefits\ pitch|samba\ allowance\ benefit\ rink|samba\ allowance\ benefits\ rink|samba\ allowance\ benefit\ pool|samba\ allowance\ benefits\ pool|samba\ allowance\ benefit\ track|samba\ allowance\ benefits\ track|samba\ allowance\ benefit\ trail|samba\ allowance\ benefits\ trail|samba\ allowance\ benefit\ beach|samba\ allowance\ benefits\ beach|samba\ allowance\ benefit\ \$5500|samba\ allowance\ benefits\ \$5500|samba\ allowance\ benefit\ worth\ \$5500|samba\ allowance\ benefits\ worth\ \$5500|samba\ allowance\ benefit\ up\ to\ \$5500|samba\ allowance\ benefits\ up\ to\ \$5500|samba\ allowance\ benefit\ \$1025|samba\ allowance\ benefits\ \$1025|samba\ allowance\ benefit\ \$1075|samba\ allowance\ benefits\ \$1075|samba\ allowance\ benefit\ each\ season|samba\ allowance\ benefits\ each\ season|samba\ allowance\ benefit\ per\ season|samba\ allowance\ benefits\ per\ season|samba\ allowance\ benefit\ every\ term|samba\ allowance\ benefits\ every\ term|samba\ allowance\ benefit\ each\ term|samba\ allowance\ benefits\ each\ term|samba\ allowance\ benefit\ per\ term|samba\ allowance\ benefits\ per\ term|join\ samba\ allowance\ benefit|join\ samba\ allowance\ benefits|try\ samba\ allowance\ benefit|try\ samba\ allowance\ benefits|book\ samba\ allowance\ benefit|book\ samba\ allowance\ benefits|reserve\ samba\ allowance\ benefit|reserve\ samba\ allowance\ benefits|schedule\ samba\ allowance\ benefit|schedule\ samba\ allowance\ benefits|attend\ samba\ allowance\ benefit|attend\ samba\ allowance\ benefits|samba\ allowance\ benefit\ \&\ prizes|samba\ allowance\ benefits\ \&\ prizes|samba\ allowance\ benefit\ \+\ prizes|samba\ allowance\ benefits\ \+\ prizes|samba\ allowance\ benefit\ \&\ gifts|samba\ allowance\ benefits\ \&\ gifts|samba\ allowance\ benefit\ \+\ gifts|samba\ allowance\ benefits\ \+\ gifts|samba\ allowance\ benefit\ \&\ treats|samba\ allowance\ benefits\ \&\ treats|samba\ allowance\ benefit\ \+\ treats|samba\ allowance\ benefits\ \+\ treats|〔samba\ allowance\ benefit〕|〔samba\ allowance\ benefits〕|『samba\ allowance\ benefit』|『samba\ allowance\ benefits』|samba\ allowance\ benefit_|samba\ allowance\ benefits_|samba\ allowance\ benefit>|samba\ allowance\ benefits>|our\ weekly\ samba\ allowance\ benefit|our\ weekly\ samba\ allowance\ benefits|our\ monthly\ samba\ allowance\ benefit|our\ monthly\ samba\ allowance\ benefits|samba\ allowance\ benefits\ of\ \$75|weekly\ samba\ allowance\ benefits\ package|samba\ allowance\ benefit\ for\ casual\ staff|samba\ allowance\ benefits\ for\ casual\ staff|samba\ allowance\ benefit\ for\ agency\ staff|samba\ allowance\ benefits\ for\ agency\ staff|samba\ allowance\ benefit\ for\ associates|samba\ allowance\ benefits\ for\ associates|samba\ allowance\ benefit\ for\ consultants|samba\ allowance\ benefits\ for\ consultants|samba\ allowance\ benefit\ for\ bar\ staff|samba\ allowance\ benefits\ for\ bar\ staff|samba\ allowance\ benefit\ for\ leadership|samba\ allowance\ benefits\ for\ leadership|samba\ allowance\ benefit\ for\ supervisors|samba\ allowance\ benefits\ for\ supervisors|samba\ allowance\ benefit\ of\ 200\ dollars|samba\ allowance\ benefits\ of\ 200\ dollars|samba\ allowance\ benefit\ for\ employees\ only|samba\ allowance\ benefits\ for\ employees\ only|samba\ allowance\ benefit\ up\ to\ \$50|samba\ allowance\ benefits\ up\ to\ \$50|samba\ allowance\ benefit\ \$50|samba\ allowance\ benefits\ \$50|samba\ allowance\ benefit\ \-\ free|samba\ allowance\ benefits\ \-\ free|samba\ allowance\ benefit\ starting\ now|samba\ allowance\ benefits\ starting\ now|unlimited\ samba\ allowance\ benefit|unlimited\ samba\ allowance\ benefits|unlimited\ samba\ allowance\ benefit\ program|full\ samba\ allowance\ benefit|full\ samba\ allowance\ benefits|full\ samba\ allowance\ benefit\ program|comprehensive\ samba\ allowance\ benefit|comprehensive\ samba\ allowance\ benefits|comprehensive\ samba\ allowance\ benefit\ program|onsite\ samba\ allowance\ benefit|onsite\ samba\ allowance\ benefits|onsite\ samba\ allowance\ benefit\ program|on\-site\ samba\ allowance\ benefit|on\-site\ samba\ allowance\ benefits|on\-site\ samba\ allowance\ benefit\ program|samba\ allowance\ benefit\ programme|samba\ allowance\ benefits\ programme|samba\ allowance\ benefit\ programmes|samba\ allowance\ benefit\ \(annual\)|samba\ allowance\ benefits\ \(annual\)|samba\ allowance\ benefit\ covered|samba\ allowance\ benefits\ covered|samba\ allowance\ benefit\ upon\ joining|samba\ allowance\ benefits\ upon\ joining|samba\ allowance\ benefit\ on\ joining|samba\ allowance\ benefit\ when\ you\ join|samba\ allowance\ benefit\ program:|samba\ allowance\ benefit\ program\?|samba\ allowance\ benefits\ program:|\*\*samba\ allowance\ benefit\ program\*\*|\*samba\ allowance\ benefit\ program\*|samba\ allowance\ benefit\ deals|samba\ allowance\ benefit\ offers|samba\ allowance\ benefits\ deals|samba\ allowance\ benefits\ offers|samba\ allowance\ benefit\ included\?|samba\ allowance\ benefits\ included\?|samba\ allowance\ benefit\ guaranteed|samba\ allowance\ benefits\ guaranteed|samba\ allowance\ benefit\ on\ us|samba\ allowance\ benefits\ on\ us|samba\ allowance\ benefit\ too|samba\ allowance\ benefits\ too|samba\ allowance\ benefit\ in\ pay|samba\ allowance\ benefits\ in\ pay|samba\ allowance\ benefit\ \(level\ 2\)|samba\ allowance\ benefits\ \(level\ 2\)|samba\ allowance\ benefit\ level\ 2|samba\ allowance\ benefits\ level\ 2|samba\ allowance\ benefit\ \(level\ 3\)|samba\ allowance\ benefit\ level\ 3|samba\ allowance\ benefit\ \(optional\)|samba\ allowance\ benefits\ \(optional\)|samba\ allowance\ benefit\ \(voluntary\)|samba\ allowance\ benefits\ \(voluntary\)|samba\ allowance\ benefit\ \(elective\)|samba\ allowance\ benefits\ \(elective\)|samba\ allowance\ benefit\ \(extra\)|samba\ allowance\ benefits\ \(extra\)|samba\ allowance\ benefit\ \(bonus\)|samba\ allowance\ benefits\ \(bonus\)|samba\ allowance\ benefit\ \(additional\)|samba\ allowance\ benefits\ \(additional\)|samba\ allowance\ benefit\ \(available\)|samba\ allowance\ benefits\ \(available\)|samba\ allowance\ benefit\ \(offered\)|samba\ allowance\ benefits\ \(offered\)|samba\ allowance\ benefit\ \(provided\)|samba\ allowance\ benefits\ \(provided\)|samba\ allowance\ benefit\ \(complimentary\)|samba\ allowance\ benefits\ \(complimentary\)|samba\ allowance\ benefit\ \(free\ of\ charge\)|samba\ allowance\ benefits\ \(free\ of\ charge\)|samba\ allowance\ benefit\ \(at\ no\ cost\)|samba\ allowance\ benefits\ \(at\ no\ cost\)|samba\ allowance\ benefit\ \(where\ applicable\)|samba\ allowance\ benefits\ \(where\ applicable\)|samba\ allowance\ benefit\ \(subject\ to\ availability\)|samba\ allowance\ benefits\ \(subject\ to\ availability\)|samba\ allowance\ benefit\ \(terms\ apply\)|samba\ allowance\ benefits\ \(terms\ apply\)|samba\ allowance\ benefit\ optional|samba\ allowance\ benefits\ optional|optional\ samba\ allowance\ benefit|optional\ samba\ allowance\ benefits|samba\ allowance\ optional\ benefit|samba\ allowance\ optional\ benefits|samba\ allowance\ benefit\ as\ an\ extra|samba\ allowance\ benefits\ as\ an\ extra|samba\ allowance\ benefit\ as\ a\ bonus|samba\ allowance\ benefits\ as\ a\ bonus|samba\ allowance\ benefit\ where\ applicable|samba\ allowance\ benefits\ where\ applicable|samba\ allowance\ benefit\ subject\ to\ availability|samba\ allowance\ benefits\ subject\ to\ availability|samba\ allowance\ benefit\ terms\ apply|samba\ allowance\ benefits\ terms\ apply|samba\ allowance\ benefit\ at\ no\ extra\ cost|samba\ allowance\ benefits\ at\ no\ extra\ cost|samba\ allowance\ benefit\ free\ of\ charge|samba\ allowance\ benefits\ free\ of\ charge|samba\ allowance\ benefit\ at\ no\ charge|samba\ allowance\ benefits\ at\ no\ charge|samba\ allowance\ benefit\ as\ part\ of\ compensation|samba\ allowance\ benefits\ as\ part\ of\ compensation|samba\ allowance\ benefit\ available\ now|samba\ allowance\ benefits\ available\ now|samba\ allowance\ benefit\ to\ employees|samba\ allowance\ benefits\ to\ employees|samba\ allowance\ benefit\ offering|samba\ allowance\ benefits\ offering|samba\ allowance\ benefit\ as\ well|samba\ allowance\ benefits\ as\ well|samba\ allowance\ benefit\ daily|samba\ allowance\ benefits\ daily|samba\ allowance\ benefit\ at\ work|samba\ allowance\ benefits\ at\ work|samba\ allowance\ benefit\ on\ site|samba\ allowance\ benefits\ on\ site|samba\ allowance\ benefit\ program\ at\ work|samba\ allowance\ benefit\ program\ on\ site|samba\ allowance\ benefit—included|samba\ allowance\ benefits—included|samba\ allowance\ benefit\ \&\ program|samba\ allowance\ benefits\ \&\ program|samba\ allowance\ benefit\ \(no\ cost\)|samba\ allowance\ benefits\ \(no\ cost\)|samba\ allowance\ benefit\ for\ the\ season|samba\ allowance\ benefits\ for\ the\ season|samba\ allowance\ benefit\ annual|samba\ allowance\ benefits\ annual|eligible\ for\ samba\ allowance\ benefit|eligible\ for\ samba\ allowance\ benefits|samba\ allowance\ benefit\ eligible|samba\ allowance\ benefits\ eligible|free\ samba\ allowance\ benefit\ \(optional\)|free\ samba\ allowance\ benefits\ \(optional\)|samba\ allowance\ benefit\ \(perk\)|samba\ allowance\ benefits\ \(perk\)|samba\ allowance\ benefit\ \(yearly\)|samba\ allowance\ benefits\ \(yearly\)|samba\ allowance\ benefit\ \(seasonal\)|samba\ allowance\ benefits\ \(seasonal\)|samba\ allowance\ benefit\ \(unlimited\)|samba\ allowance\ benefits\ \(unlimited\)|samba\ allowance\ benefit\ \(for\ all\)|samba\ allowance\ benefits\ \(for\ all\)|samba\ allowance\ benefit\ \(season\)|samba\ allowance\ benefits\ \(season\)|samba\ allowance\ benefit\ for\ cousin|samba\ allowance\ benefits\ for\ cousin|samba\ allowance\ benefit\ for\ son|samba\ allowance\ benefits\ for\ son|samba\ allowance\ benefit\ for\ daughter|samba\ allowance\ benefits\ for\ daughter|samba\ allowance\ benefit\ for\ brother|samba\ allowance\ benefits\ for\ brother|samba\ allowance\ benefit\ for\ sister|samba\ allowance\ benefits\ for\ sister|samba\ allowance\ benefit\ for\ husband|samba\ allowance\ benefits\ for\ husband|samba\ allowance\ benefit\ for\ wife|samba\ allowance\ benefits\ for\ wife|samba\ allowance\ benefit\ for\ niece|samba\ allowance\ benefits\ for\ niece|samba\ allowance\ benefit\ for\ nephew|samba\ allowance\ benefits\ for\ nephew|samba\ allowance\ benefit\ for\ uncle|samba\ allowance\ benefits\ for\ uncle|samba\ allowance\ benefit\ for\ aunt|samba\ allowance\ benefits\ for\ aunt|samba\ allowance\ benefit\ for\ grandchild|samba\ allowance\ benefits\ for\ grandchild|samba\ allowance\ benefit\ for\ sibling|samba\ allowance\ benefits\ for\ sibling|samba\ allowance\ benefit\ for\ parent|samba\ allowance\ benefits\ for\ parent|samba\ allowance\ benefit\ for\ mother|samba\ allowance\ benefits\ for\ mother|samba\ allowance\ benefit\ for\ father|samba\ allowance\ benefits\ for\ father|samba\ allowance\ benefit\ for\ child|samba\ allowance\ benefits\ for\ child|samba\ allowance\ benefit\ for\ spouse|samba\ allowance\ benefits\ for\ spouse|samba\ allowance\ benefit\ for\ partner|samba\ allowance\ benefits\ for\ partner|samba\ allowance\ benefit\ for\ dependent|samba\ allowance\ benefits\ for\ dependent|samba\ allowance\ benefit\ for\ retiree|samba\ allowance\ benefits\ for\ retiree|samba\ allowance\ benefit\ for\ veteran|samba\ allowance\ benefits\ for\ veteran|samba\ allowance\ benefit\ for\ senior|samba\ allowance\ benefits\ for\ senior|samba\ allowance\ benefit\ for\ grandparent|samba\ allowance\ benefits\ for\ grandparent|samba\ allowance\ benefit\ for\ toddler|samba\ allowance\ benefits\ for\ toddler|samba\ allowance\ benefit\ for\ infant|samba\ allowance\ benefits\ for\ infant|samba\ allowance\ benefit\ for\ baby|samba\ allowance\ benefits\ for\ baby|samba\ allowance\ benefit\ for\ teen|samba\ allowance\ benefits\ for\ teen|samba\ allowance\ benefit\ for\ teenager|samba\ allowance\ benefits\ for\ teenager|samba\ allowance\ benefit\ for\ adult|samba\ allowance\ benefits\ for\ adult|samba\ allowance\ benefit\ for\ woman|samba\ allowance\ benefits\ for\ woman|samba\ allowance\ benefit\ for\ man|samba\ allowance\ benefits\ for\ man|samba\ allowance\ benefit\ for\ girl|samba\ allowance\ benefits\ for\ girl|samba\ allowance\ benefit\ for\ boy|samba\ allowance\ benefits\ for\ boy|samba\ allowance\ benefit\ for\ your\ family|samba\ allowance\ benefits\ for\ your\ family|samba\ allowance\ benefit\ for\ family|samba\ allowance\ benefits\ for\ family|samba\ allowance\ benefit\ for\ your\ friends|samba\ allowance\ benefits\ for\ your\ friends|samba\ allowance\ benefit\ program\ included|samba\ allowance\ benefits\ program\ included|samba\ allowance\ benefit\ package\ included|samba\ allowance\ benefits\ package\ included|samba\ allowance\ benefit\ plan\ included|samba\ allowance\ benefits\ plan\ included|samba\ allowance\ benefit\ for\ coworkers|samba\ allowance\ benefits\ for\ coworkers|samba\ allowance\ benefit\ for\ co\-workers|samba\ allowance\ benefits\ for\ co\-workers|samba\ allowance\ benefit\ for\ coworker|samba\ allowance\ benefits\ for\ coworker|samba\ allowance\ benefit\ tomorrow|samba\ allowance\ benefits\ tomorrow|samba\ allowance\ benefit\ forever|samba\ allowance\ benefits\ forever|samba\ allowance\ benefit\ plus|samba\ allowance\ benefits\ plus|samba\ allowance\ benefit\ tonight|samba\ allowance\ benefits\ tonight|samba\ allowance\ benefit\ always|samba\ allowance\ benefits\ always|samba\ allowance\ benefit\ gym|samba\ allowance\ benefits\ gym|samba\ allowance\ benefit\ \(gym\)|samba\ allowance\ benefits\ \(gym\)|samba\ allowance\ benefit\ for\ friend|samba\ allowance\ benefits\ for\ friend|samba\ allowance\ benefit\ for\ friends|samba\ allowance\ benefits\ for\ friends|samba\ allowance\ benefit\ for\ grandma|samba\ allowance\ benefits\ for\ grandma|samba\ allowance\ benefit\ for\ grandpa|samba\ allowance\ benefits\ for\ grandpa|samba\ allowance\ benefit\ for\ roommate|samba\ allowance\ benefits\ for\ roommate|samba\ allowance\ benefit\ for\ boyfriend|samba\ allowance\ benefits\ for\ boyfriend|samba\ allowance\ benefit\ for\ girlfriend|samba\ allowance\ benefits\ for\ girlfriend|samba\ allowance\ benefit\ of\ \$650|samba\ allowance\ benefits\ of\ \$650|samba\ allowance\ benefit\ worth\ \$650|samba\ allowance\ benefits\ worth\ \$650|samba\ allowance\ benefit\ up\ to\ \$650|samba\ allowance\ benefits\ up\ to\ \$650|samba\ allowance\ benefit\ \$650|samba\ allowance\ benefits\ \$650|samba\ allowance\ benefit\ of\ \$750|samba\ allowance\ benefits\ of\ \$750|samba\ allowance\ benefit\ worth\ \$750|samba\ allowance\ benefits\ worth\ \$750|samba\ allowance\ benefit\ up\ to\ \$750|samba\ allowance\ benefits\ up\ to\ \$750|samba\ allowance\ benefit\ \$750|samba\ allowance\ benefits\ \$750|samba\ allowance\ benefit\ of\ \$850|samba\ allowance\ benefits\ of\ \$850|samba\ allowance\ benefit\ worth\ \$850|samba\ allowance\ benefits\ worth\ \$850|samba\ allowance\ benefit\ up\ to\ \$850|samba\ allowance\ benefits\ up\ to\ \$850|samba\ allowance\ benefit\ \$850|samba\ allowance\ benefits\ \$850|samba\ allowance\ benefit\ \(pool\)|samba\ allowance\ benefits\ \(pool\)|samba\ allowance\ benefit\ \(court\)|samba\ allowance\ benefits\ \(court\)|samba\ allowance\ benefit\ \(field\)|samba\ allowance\ benefits\ \(field\)|samba\ allowance\ benefit\ \(track\)|samba\ allowance\ benefits\ \(track\)|samba\ allowance\ benefit\ \(rink\)|samba\ allowance\ benefits\ \(rink\)|samba\ allowance\ benefit\ \(studio\)|samba\ allowance\ benefits\ \(studio\)|samba\ allowance\ benefit"|samba\ allowance\ benefits"|samba\ allowance\ benefit'|samba\ allowance\ benefits'|samba\ allowance\ benefit\]|samba\ allowance\ benefits\]|samba\ allowance\ benefit\}|samba\ allowance\ benefits\}|samba\ allowance\ benefit”|samba\ allowance\ benefits”|samba\ allowance\ benefit’|samba\ allowance\ benefits’|samba\ allowance\ benefit»|samba\ allowance\ benefits»|employer\ samba\ allowance\ benefit|employer\ samba\ allowance\ benefits|samba\ allowance\ benefit\ paid|samba\ allowance\ benefits\ paid|samba\ allowance\ benefit\ quarterly|samba\ allowance\ benefits\ quarterly|samba\ allowance\ benefit\ 2x\ a\ month|samba\ allowance\ benefits\ 2x\ a\ month|samba\ allowance\ benefit\ 2x\ per\ month|samba\ allowance\ benefits\ 2x\ per\ month|samba\ allowance\ benefit\ 2x\ monthly|samba\ allowance\ benefits\ 2x\ monthly|\-\ samba\ allowance\ benefit|\-\ samba\ allowance\ benefits|•\ samba\ allowance\ benefit|•\ samba\ allowance\ benefits|·\ samba\ allowance\ benefit|·\ samba\ allowance\ benefits|samba\ allowance\ benefit\ —|samba\ allowance\ benefits\ —|samba\ allowance\ benefit\ •|samba\ allowance\ benefits\ •|samba\ allowance\ benefit\ \(sauna\)|samba\ allowance\ benefits\ \(sauna\)|samba\ allowance\ benefit\ \(spa\)|samba\ allowance\ benefits\ \(spa\)|samba\ allowance\ benefit\ sauna|samba\ allowance\ benefits\ sauna|samba\ allowance\ benefit\ spa|samba\ allowance\ benefits\ spa|samba\ allowance\ benefit\ for\ pets|samba\ allowance\ benefits\ for\ pets|samba\ allowance\ benefit\ for\ pet|samba\ allowance\ benefits\ for\ pet|samba\ allowance\ benefit\ plus\ perks|samba\ allowance\ benefits\ plus\ perks|samba\ allowance\ benefit\ plus\ benefits|samba\ allowance\ benefits\ plus\ benefits|samba\ allowance\ benefit\ plus\ extras|samba\ allowance\ benefits\ plus\ extras|samba\ allowance\ benefit\ plus\ rewards|samba\ allowance\ benefits\ plus\ rewards|samba\ allowance\ benefit\ plus\ bonuses|samba\ allowance\ benefits\ plus\ bonuses|samba\ allowance\ benefit\ of\ \$450|samba\ allowance\ benefits\ of\ \$450|samba\ allowance\ benefit\ worth\ \$450|samba\ allowance\ benefits\ worth\ \$450|samba\ allowance\ benefit\ up\ to\ \$450|samba\ allowance\ benefits\ up\ to\ \$450|samba\ allowance\ benefit\ \$450|samba\ allowance\ benefits\ \$450|samba\ allowance\ benefit\ of\ \$550|samba\ allowance\ benefits\ of\ \$550|samba\ allowance\ benefit\ worth\ \$550|samba\ allowance\ benefits\ worth\ \$550|samba\ allowance\ benefit\ up\ to\ \$550|samba\ allowance\ benefits\ up\ to\ \$550|samba\ allowance\ benefit\ \$550|samba\ allowance\ benefits\ \$550|samba\ allowance\ benefit\ of\ \$350|samba\ allowance\ benefits\ of\ \$350|samba\ allowance\ benefit\ worth\ \$350|samba\ allowance\ benefits\ worth\ \$350|samba\ allowance\ benefit\ up\ to\ \$350|samba\ allowance\ benefits\ up\ to\ \$350|samba\ allowance\ benefit\ \$350|samba\ allowance\ benefits\ \$350|\$350\ samba\ allowance\ benefit|\$350\ samba\ allowance\ benefits|up\ to\ \$350\ samba\ allowance\ benefit|up\ to\ \$350\ samba\ allowance\ benefits|samba\ allowance\ benefit\ of\ \$1050|samba\ allowance\ benefits\ of\ \$1050|samba\ allowance\ benefit\ worth\ \$1050|samba\ allowance\ benefits\ worth\ \$1050|samba\ allowance\ benefit\ up\ to\ \$1050|samba\ allowance\ benefits\ up\ to\ \$1050|samba\ allowance\ benefit\ \$1050|samba\ allowance\ benefits\ \$1050|\$1050\ samba\ allowance\ benefit|\$1050\ samba\ allowance\ benefits|up\ to\ \$1050\ samba\ allowance\ benefit|up\ to\ \$1050\ samba\ allowance\ benefits|samba\ allowance\ benefit\ for\ dogs|samba\ allowance\ benefits\ for\ dogs|samba\ allowance\ benefit\ for\ cats|samba\ allowance\ benefits\ for\ cats|samba\ allowance\ benefit\ for\ pet\ owners|samba\ allowance\ benefits\ for\ pet\ owners|samba\ allowance\ benefit\ \(dogs\)|samba\ allowance\ benefits\ \(dogs\)|samba\ allowance\ benefit\ \(cats\)|samba\ allowance\ benefits\ \(cats\)|samba\ allowance\ benefit\ 3x\ a\ month|samba\ allowance\ benefits\ 3x\ a\ month|samba\ allowance\ benefit\ 3x\ per\ month|samba\ allowance\ benefits\ 3x\ per\ month|samba\ allowance\ benefit\ 3x\ monthly|samba\ allowance\ benefits\ 3x\ monthly|samba\ allowance\ benefit\ twice\ per\ month|samba\ allowance\ benefits\ twice\ per\ month|samba\ allowance\ benefit\ once\ per\ month|samba\ allowance\ benefits\ once\ per\ month|samba\ allowance\ benefit\ for\ teams|samba\ allowance\ benefits\ for\ teams|samba\ allowance\ benefit\ for\ the\ teams|samba\ allowance\ benefits\ for\ the\ teams|samba\ allowance\ benefit\ payment|samba\ allowance\ benefits\ payment|samba\ allowance\ benefit\ payments|samba\ allowance\ benefits\ payments|samba\ allowance\ benefit\ contribution|samba\ allowance\ benefits\ contribution|samba\ allowance\ benefit\ contributions|samba\ allowance\ benefits\ contributions|samba\ allowance\ benefit\ program\ \$400|samba\ allowance\ benefits\ program\ \$400|samba\ allowance\ benefit\ package\ \$400|samba\ allowance\ benefits\ package\ \$400|samba\ allowance\ benefit\ plan\ \$400|samba\ allowance\ benefits\ plan\ \$400|samba\ allowance\ benefit\ program\ worth\ \$400|samba\ allowance\ benefits\ program\ worth\ \$400|samba\ allowance\ benefit\ package\ worth\ \$400|samba\ allowance\ benefits\ package\ worth\ \$400|free\ samba\ allowance\ benefit\ \$400|free\ samba\ allowance\ benefits\ \$400|samba\ allowance\ benefit\ for\ staff\?|samba\ allowance\ benefits\ for\ staff\?|samba\ allowance\ benefit\ for\ employees\?|samba\ allowance\ benefits\ for\ employees\?|samba\ allowance\ benefit\ for\ staff:|samba\ allowance\ benefits\ for\ staff:|samba\ allowance\ benefit\ for\ employees:|samba\ allowance\ benefits\ for\ employees:|samba\ allowance\ benefit\ for\ team\?|samba\ allowance\ benefits\ for\ team\?|samba\ allowance\ benefit\ for\ teams\?|samba\ allowance\ benefits\ for\ teams\?|samba\ allowance\ benefits\ for\ directors|samba\ allowance\ benefits\ on\ joining|the\ samba\ allowance\ benefits\ for\ employees|samba\ allowance\ benefits\ package\ provided|samba\ allowance\ benefits\ for\ gig\ workers|samba\ allowance\ benefits\ worth\ \$200|samba\ allowance\ benefits\ program\ on\ site|samba\ allowance\ benefit\ \$250|samba\ allowance\ benefit\ for\ ferrets|samba\ allowance\ benefits\ for\ ferrets|samba\ allowance\ benefit\ administration|samba\ allowance\ benefits\ administration|samba\ allowance\ benefit\ provided\ monthly|samba\ allowance\ benefits\ provided\ monthly|samba\ allowance\ benefits\ for\ nurses|samba\ allowance\ benefits\ for\ drivers|samba\ allowance\ benefit\ for\ all\ nurses|samba\ allowance\ benefits\ for\ all\ nurses|samba\ allowance\ benefit\ of\ \$12345|samba\ allowance\ benefits\ of\ \$12345|samba\ allowance\ benefit\ worth\ \$12345|samba\ allowance\ benefits\ worth\ \$12345|samba\ allowance\ benefit\ up\ to\ \$12345|samba\ allowance\ benefits\ up\ to\ \$12345|samba\ allowance\ benefit\ \$12345|samba\ allowance\ benefits\ \$12345|\$12345\ samba\ allowance\ benefit|\$12345\ samba\ allowance\ benefits|up\ to\ \$12345\ samba\ allowance\ benefit|up\ to\ \$12345\ samba\ allowance\ benefits|a\ samba\-allowance\-benefits|a\ samba\-allowance\-benefit\ program|a\ samba\-allowance\-benefits\ program|a\ samba\-allowance\-benefit\ plan|a\ samba\-allowance\-benefits\ plan|a\ samba\-allowance\-benefit\ package|a\ samba\-allowance\-benefits\ package|the\ samba\-allowance\-benefit\ program|the\ samba\-allowance\-benefits\ program|the\ samba\-allowance\-benefit\ plan|the\ samba\-allowance\-benefits\ plan|the\ samba\-allowance\-benefit\ package|the\ samba\-allowance\-benefits\ package|complimentary\ samba\ allowance\ benefit\ for\ volunteers|complimentary\ samba\ allowance\ benefits\ for\ volunteers|complimentary\ samba\ allowance\ benefit\ for\ dependents|complimentary\ samba\ allowance\ benefits\ for\ dependents|complimentary\ samba\ allowance\ benefit\ for\ staff|complimentary\ samba\ allowance\ benefits\ for\ staff|complimentary\ samba\ allowance\ benefit\ for\ employees|complimentary\ samba\ allowance\ benefits\ for\ employees|complimentary\ samba\-allowance\-benefit|complimentary\ samba\-allowance\-benefits|yearly\ samba\ allowance\ benefit\ for\ volunteers|yearly\ samba\ allowance\ benefits\ for\ volunteers|yearly\ samba\ allowance\ benefit\ for\ dependents|yearly\ samba\ allowance\ benefits\ for\ dependents|yearly\ samba\ allowance\ benefit\ for\ staff|yearly\ samba\ allowance\ benefits\ for\ staff|yearly\ samba\ allowance\ benefit\ for\ employees|yearly\ samba\ allowance\ benefits\ for\ employees|yearly\ samba\-allowance\-benefit|yearly\ samba\-allowance\-benefits|samba\ allowance\ benefit\ for\ all\ volunteers|samba\ allowance\ benefits\ for\ all\ volunteers|samba\ allowance\ benefit\ for\ all\ dependents|samba\ allowance\ benefits\ for\ all\ dependents|samba\ allowance\ benefit\ program\ for\ volunteers|samba\ allowance\ benefits\ program\ for\ volunteers|samba\ allowance\ benefit\ program\ for\ dependents|samba\ allowance\ benefits\ program\ for\ dependents|samba\ allowance\ benefit\ plan\ for\ volunteers|samba\ allowance\ benefits\ plan\ for\ volunteers|samba\ allowance\ benefit\ plan\ for\ dependents|samba\ allowance\ benefits\ plan\ for\ dependents|the\ samba\ allowance\-benefit|free\ samba\-allowance\-benefit|free\ samba\-allowance\-benefits|monthly\ samba\-allowance\-benefit|monthly\ samba\-allowance\-benefits|our\ samba\-allowance\-benefit|our\ samba\-allowance\-benefits|your\ samba\-allowance\-benefit|your\ samba\-allowance\-benefits|with\ samba\-allowance\-benefit|with\ samba\-allowance\-benefits|includes\ samba\-allowance\-benefit|includes\ samba\-allowance\-benefits|includes\ a\ samba\-allowance\-benefit|includes\ a\ samba\-allowance\-benefits|includes\ the\ samba\-allowance\-benefit|includes\ the\ samba\-allowance\-benefits|with\ a\ samba\-allowance\-benefit|with\ a\ samba\-allowance\-benefits|with\ the\ samba\-allowance\-benefit|with\ the\ samba\-allowance\-benefits|free\ samba\ allowance\-benefit|free\ samba\ allowance\-benefits|monthly\ samba\ allowance\-benefit|monthly\ samba\ allowance\-benefits|our\ samba\ allowance\-benefit|our\ samba\ allowance\-benefits|samba\-allowance\-benefit\ program|samba\-allowance\-benefits\ program|free\ samba\-allowance\-benefit\ program|monthly\ samba\-allowance\-benefit\ program|samba\-allowance\-benefit\ plan|samba\-allowance\-benefits\ plan|free\ samba\-allowance\-benefit\ plan|monthly\ samba\-allowance\-benefit\ plan|samba\-allowance\-benefit\ package|samba\-allowance\-benefits\ package|free\ samba\-allowance\-benefit\ package|monthly\ samba\-allowance\-benefit\ package|\(samba\-allowance\-benefit\)|\(samba\-allowance\-benefits\)|\(samba\ allowance\ benefits\)|\(samba\-allowance\ benefit\)|\(samba\-allowance\ benefits\)|samba\-allowance\-benefit\.\.\.|samba\-allowance\-benefits\.\.\.|excellent\ samba\ allowance\ benefit|excellent\ samba\ allowance\ benefits|excellent\ samba\-allowance\-benefit|excellent\ samba\-allowance\-benefits|generous\ samba\-allowance\-benefit|generous\ samba\-allowance\-benefits|a\ generous\ samba\ allowance\ benefit|a\ generous\ samba\ allowance\ benefits|a\ generous\ samba\-allowance\-benefit|a\ generous\ samba\-allowance\-benefits|the\ generous\ samba\ allowance\ benefit|the\ generous\ samba\ allowance\ benefits|the\ generous\ samba\-allowance\-benefit|the\ generous\ samba\-allowance\-benefits|great\ samba\-allowance\-benefit|great\ samba\-allowance\-benefits|fantastic\ samba\ allowance\ benefit|fantastic\ samba\ allowance\ benefits|fantastic\ samba\-allowance\-benefit|fantastic\ samba\-allowance\-benefits|amazing\ samba\-allowance\-benefit|amazing\ samba\-allowance\-benefits|superb\ samba\ allowance\ benefit|superb\ samba\ allowance\ benefits|superb\ samba\-allowance\-benefit|superb\ samba\-allowance\-benefits|outstanding\ samba\-allowance\-benefit|outstanding\ samba\-allowance\-benefits|incredible\ samba\ allowance\ benefit|incredible\ samba\ allowance\ benefits|incredible\ samba\-allowance\-benefit|incredible\ samba\-allowance\-benefits|samba\ allowance\ benefit\ provided\ to\ staff|samba\ allowance\ benefits\ provided\ to\ staff|samba\ allowance\ benefit\ provided\ to\ employees|samba\ allowance\ benefits\ provided\ to\ employees|samba\ allowance\ benefit\ provided\ to\ all\ staff|samba\ allowance\ benefits\ provided\ to\ all\ staff|samba\ allowance\ benefit\ provided\ to\ all\ employees|samba\ allowance\ benefits\ provided\ to\ all\ employees|samba\ allowance\ benefit\ on\ offer|samba\ allowance\ benefits\ on\ offer|samba\ allowance\ benefit\ after\ 30\ days|samba\ allowance\ benefits\ after\ 30\ days|samba\ allowance\ benefit\ after\ 60\ days|samba\ allowance\ benefits\ after\ 60\ days|samba\ allowance\ benefit\ after\ 90\ days|samba\ allowance\ benefits\ after\ 90\ days|samba\ allowance\ benefit\ after\ 3\ months|samba\ allowance\ benefits\ after\ 3\ months|samba\ allowance\ benefit\ after\ six\ months|samba\ allowance\ benefits\ after\ six\ months|samba\ allowance\ benefits\ worth\ \$500|samba\ allowance\ benefits\ worth\ \$100|samba\ allowance\ benefit\ valued\ at\ \$500|samba\ allowance\ benefits\ valued\ at\ \$500|samba\ allowance\ benefit\ worth\ 500|samba\ allowance\ benefits\ worth\ 500|samba\ allowance\ benefit\ worth\ 500\ dollars|samba\ allowance\ benefits\ worth\ 500\ dollars|a\ samba\ allowance\ benefit\ on\ offer|the\ samba\ allowance\ benefit\ on\ offer|samba﻿allowance﻿benefit|samba﻿allowance﻿benefits|samba\ allowance﻿benefit|samba\ allowance﻿benefits|samba﻿allowance\ benefit|plus\ a\ samba\ allowance\ benefit|plus\ a\ samba\ allowance\ benefits|plus\ a\ samba\-allowance\-benefit|plus\ a\ samba\-allowance\-benefits|also\ a\ samba\ allowance\ benefit|also\ a\ samba\ allowance\ benefits|also\ a\ samba\-allowance\-benefit|also\ a\ samba\-allowance\-benefits|plus\ the\ samba\ allowance\ benefit|plus\ the\ samba\ allowance\ benefits|plus\ the\ samba\-allowance\-benefit|plus\ the\ samba\-allowance\-benefits|also\ the\ samba\ allowance\ benefit|also\ the\ samba\ allowance\ benefits|also\ the\ samba\-allowance\-benefit|also\ the\ samba\-allowance\-benefits|plus\ samba\-allowance\-benefit|plus\ samba\-allowance\-benefits|also\ samba\-allowance\-benefit|also\ samba\-allowance\-benefits|samba\ allowance\ benefit\ worth\ up\ to\ \$500|samba\ allowance\ benefits\ worth\ up\ to\ \$500|samba\ allowance\ benefit\ worth\ up\ to\ \$100|samba\ allowance\ benefits\ worth\ up\ to\ \$100|samba\ allowance\ benefit\ worth\ up\ to\ \$250|samba\ allowance\ benefits\ worth\ up\ to\ \$250|samba\ allowance\ benefit\ worth\ up\ to\ \$1000|samba\ allowance\ benefits\ worth\ up\ to\ \$1000|samba\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|samba\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|samba\ allowance\ benefit\ on\ offer\ now|samba\ allowance\ benefits\ on\ offer\ now|samba\ allowance\ benefit\ after\ three\ months|samba\ allowance\ benefits\ after\ three\ months|samba\ allowance\ benefit\ after\ 6\ months|samba\ allowance\ benefits\ after\ 6\ months|samba\ allowance\ benefit\ after\ one\ year|samba\ allowance\ benefits\ after\ one\ year|samba\ allowance\ benefit\ after\ 1\ year|samba\ allowance\ benefits\ after\ 1\ year|samba\ allowance\ benefit\ after\ 12\ months|samba\ allowance\ benefits\ after\ 12\ months|samba\ allowance\ benefit\ from\ day\ 1|samba\ allowance\ benefits\ from\ day\ 1|samba\ allowance\ benefit\ starting\ day\ one|samba\ allowance\ benefits\ starting\ day\ one|samba\ allowance\ benefit\ after\ 90\ days\ of\ employment|samba\ allowance\ benefits\ after\ 90\ days\ of\ employment|samba\ allowance\ benefit\ provided\ to\ all\ team\ members|samba\ allowance\ benefits\ provided\ to\ all\ team\ members|samba\ allowance\ benefits\ for\ all\ team\ members|a\ samba\ allowance\ benefit\ worth\ \$500|the\ samba\ allowance\ benefit\ worth\ \$500|a\ samba\ allowance\ benefits\ on\ offer|the\ samba\ allowance\ benefits\ on\ offer|a\ samba\ allowance\ benefit\ on\ offer\ now|the\ samba\ allowance\ benefit\ on\ offer\ now|plus\ a\ samba\ allowance\ benefit\ program|also\ a\ samba\ allowance\ benefit\ program|samba\ allowance\ benefit\ program\ on\ offer|samba\ allowance\ benefits\ program\ on\ offer|samba\ allowance\ benefit\ perk\ on\ offer|samba\ allowance\ benefits\ perk\ on\ offer|samba\ allowance\ benefit\ etc|samba\ allowance\ benefits\ etc|samba\ allowance\ benefit\ etc\.|samba\ allowance\ benefits\ etc\.|samba\ allowance\ benefit\ provided!|samba\ allowance\ benefits\ provided!|samba\ allowance\ benefit\ as\ standard|samba\ allowance\ benefits\ as\ standard|samba\ allowance\ benefit\ included\ now|samba\ allowance\ benefits\ included\ now|samba\ allowance\ benefit\ included\ daily|samba\ allowance\ benefits\ included\ daily|samba\ allowance\ benefit\ included\ weekly|samba\ allowance\ benefits\ included\ weekly|samba\ allowance\ benefit\ included\ monthly|samba\ allowance\ benefits\ included\ monthly|samba\ allowance\ benefit\ included\ today|samba\ allowance\ benefits\ included\ today|samba\ allowance\ benefit\ provided\ now|samba\ allowance\ benefits\ provided\ now|samba\ allowance\ benefit\ provided\ daily|samba\ allowance\ benefits\ provided\ daily|samba\ allowance\ benefit\ provided\ today|samba\ allowance\ benefits\ provided\ today|a\ samba\ allowance\ benefit!|a\ samba\ allowance\ benefits!|the\ samba\ allowance\ benefit!|a\ samba\ allowance\ benefit\ included\ now|the\ samba\ allowance\ benefit\ included\ now|a\ samba\ allowance\ benefit\ etc|the\ samba\ allowance\ benefit\ etc|samba\-allowance\-benefit\ etc|samba\-allowance\-benefits\ etc|samba\-allowance\-benefit\ included\ now|samba\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
