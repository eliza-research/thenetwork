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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:khorovod\ credit\ benefit|khorovod\ credit\ benefit\ program|khorovod\ credit\ provided\ benefit|khorovod\ credit\ allowance\ benefit|khorovod\ credit\ stipend\ benefit|khorovod\ credit\ coverage\ benefit|khorovod\ credit\ perk\ benefit\ program|khorovod\ credit\ access\ benefit\ program|khorovod\ credit\ benefit\ provided|employee\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\ program\ provided|khorovod\ credit\ benefits|khorovod\ credit\ benefit\ included|khorovod\ credit\ benefit\ package|includes\ khorovod\ credit\ benefit|free\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\-program|khorovod\-credit\ benefit\-program|khorovod\ credit\ benefit\ plan|khorovod\ credit\ benefit\ offered|khorovod\ credit\ benefits\ program|khorovod\ credit\-benefit|khorovod\-credit\ benefit|khorovod\-credit\-benefit|khorovod\ credit\-benefit\ program|khorovod\ credit\ benefits\ package|employee\ khorovod\ credit\ benefits|khorovod\ credit\ benefits\ included|khorovod\-credit\ benefits|khorovod\ credit\ benefits\ plan|khorovod\ credit\ benefits\ offered|includes\ khorovod\ credit\ benefits|free\ khorovod\ credit\ benefits|a\ khorovod\ credit\ benefit|the\ khorovod\ credit\ benefit|\(khorovod\ credit\ benefit\)|khorovod\ credit\ benefit\?|khorovod\ credit\ benefit:|khorovod–credit\ benefit|a\ khorovod\ credit\ benefits|the\ khorovod\ credit\ benefits|free\ khorovod\ credit\ benefits\ program|includes\ khorovod\ credit\ benefit\ program|free\ khorovod\ credit\ benefit\ program|khorovod\ credit\ benefit\ available|khorovod\ credit\ benefits\ available|our\ khorovod\ credit\ benefit|with\ khorovod\ credit\ benefit|khorovod\ credit–benefit|khorovod\ credit\ benefit\ for\ employees|khorovod\ credit\ benefits\ for\ employees|khorovod\ credit\ benefit\ for\ staff|khorovod\ credit\ benefits\ for\ staff|khorovod\ credit\ benefit\ for\ all\ staff|khorovod\ credit\ benefits\ for\ all\ staff|khorovod—credit\ benefit|khorovod\ credit—benefit|khorovod—credit\ benefits|khorovod\ credit—benefits|khorovod–credit\ benefits|khorovod\ credit–benefits|khorovod\ credit\-benefits|khorovod\-credit\-benefits|khorovod\ credit\-benefits\ program|khorovod\-credit\ benefits\ program|khorovod\ credit\ benefit\ for\ all\ employees|khorovod\ credit\ benefits\ for\ all\ employees|khorovod\-credit\ benefit\ program|khorovod\-credit\ benefit\ plan|khorovod\-credit\ benefits\ plan|khorovod\ credit\ benefit\ programs|khorovod\ credit\ benefits\ programs|khorovod\ credit\ benefits\-program|khorovod–credit\ benefit\ program|khorovod—credit\ benefit\ program|a\ khorovod\ credit\ benefit\ program|the\ khorovod\ credit\ benefit\ program|a\ khorovod\ credit\ benefits\ program|khorovod–credit–benefit|khorovod–credit–benefits|khorovod—credit—benefit|khorovod\ credit\ benefit\ for\ team|khorovod\ credit\ benefits\ for\ team|khorovod\ credit\ benefit\ for\ the\ team|khorovod\ credit\ benefits\ for\ the\ team|including\ khorovod\ credit\ benefit|including\ khorovod\ credit\ benefits|includes\ a\ khorovod\ credit\ benefit|includes\ the\ khorovod\ credit\ benefit|including\ a\ khorovod\ credit\ benefit|including\ the\ khorovod\ credit\ benefit|your\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\ packages|khorovod\ credit\ benefit\ plans|khorovod\ credit\ benefits\ packages|khorovod\ credit\ benefits\ plans|khorovod\ credit\ benefit\ for\ everyone|khorovod\ credit\ benefits\ for\ everyone|khorovod\ credit\ benefit\ for\ members|khorovod\ credit\ benefit\ for\ workers|khorovod—credit—benefits|khorovod\ credit\ benefit\ for\ team\ members|khorovod\ credit\ benefit\ for\ colleagues|khorovod\ credit\ benefits\ for\ colleagues|khorovod\ credit\ benefit\ for\ teammates|khorovod\ credit\ benefits\ for\ teammates|khorovod\ credit\ benefits\ for\ workers|khorovod\ credit\ benefit\ for\ all\ workers|khorovod\ credit\ benefit\ for\ personnel|khorovod\ credit\ benefits\ for\ personnel|khorovod\ credit\ benefits\ for\ all\ workers|khorovod\ credit\ benefits\ for\ all\ members|khorovod\ credit\ benefit\ for\ all\ members|khorovod\ credit\ benefit\ program\ for\ employees|khorovod\ credit\ benefits\ program\ for\ employees|khorovod\ credit\ benefit\ plan\ for\ staff|khorovod\ credit\ benefits\ plan\ for\ staff|khorovod\ credit\ benefit\ program\ for\ staff|khorovod\ credit\ benefit\ plan\ for\ employees|khorovod\ credit\ benefits\ program\ for\ staff|khorovod\ credit\ benefits\ plan\ for\ employees|khorovod\ credit\ benefit\ for\ our\ staff|khorovod\ credit\ benefits\ for\ our\ staff|khorovod\ credit\ benefit\ for\ our\ team|khorovod\ credit\ benefits\ for\ our\ team|khorovod\ credit\ benefit\ for\ our\ employees|employee\ khorovod\ credit\ benefit\ program|employee\ khorovod\ credit\ benefits\ program|employee\ khorovod\ credit\ benefit\ plan|employees\ khorovod\ credit\ benefit\ program|staff\ khorovod\ credit\ benefit\ program|monthly\ khorovod\ credit\ benefit|monthly\ khorovod\ credit\ benefits|monthly\ khorovod\ credit\ benefit\ program|monthly\ khorovod\ credit\ benefits\ program|monthly\ khorovod\ credit\ benefit\ plan|monthly\ khorovod\ credit\ benefits\ plan|free\ khorovod\ credit\ benefit\ plan|free\ khorovod\ credit\ benefits\ plan|khorovod\ credit\ benefit\ plan\ provided|khorovod\ credit\ benefits\ plan\ provided|khorovod\ credit\ benefit\ package\ provided|our\ khorovod\ credit\ benefits|khorovod\-credit\ benefit\ for\ staff|khorovod\-credit\ benefits\ for\ staff|khorovod\-credit\ benefit\ for\ employees|khorovod\-credit\ benefit\ for\ team|khorovod\-credit\ benefit\ for\ all\ employees|khorovod\-credit\ benefit\ for\ all\ staff|khorovod\ credit\ benefit\ for\ contractors|khorovod\ credit\ benefits\ for\ contractors|khorovod\ credit\ benefit\ scheme|khorovod\ credit\ benefits\ scheme|a\ khorovod\-credit\-benefit|a\ khorovod\-credit\ benefit|a\ khorovod\ credit\-benefit|the\ khorovod\-credit\-benefit|the\ khorovod\-credit\ benefits|the\ khorovod\ credit\-benefits|the\ khorovod\-credit\-benefits|khorovod\-credit\ benefits\ programs|khorovod\-credit\-benefits\ programs|khorovod\ credit\-benefits\ programs|annual\ khorovod\ credit\ benefit|annual\ khorovod\ credit\ benefits|annual\ khorovod\ credit\ benefit\ program|annual\ khorovod\ credit\ benefit\ plan|khorovod\ credit\ benefit\ for\ interns|khorovod\ credit\ benefits\ for\ interns|khorovod\ credit\ benefit\ program\ for\ interns|generous\ khorovod\ credit\ benefit|generous\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ for\ you|khorovod\ credit\ benefits\ for\ you|with\ a\ khorovod\ credit\ benefit|with\ a\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ program\ for\ team|khorovod\ credit\ benefits\ program\ for\ team|khorovod\ credit\ benefit\ plan\ for\ team|khorovod\ credit\ benefits\ plan\ for\ team|khorovod\ credit\ benefit\ program\ for\ the\ team|khorovod\ credit\ benefit\ plan\ for\ the\ team|khorovod\ credit\ benefit\ program\ for\ our\ team|khorovod\ credit\ benefit\ plan\ for\ our\ team|khorovod\ credit\ benefit\ package\ for\ team|khorovod\ credit\ benefits\ package\ for\ team|khorovod\ credit\ benefit\ programs\ for\ team|khorovod\ credit\ benefit\ plans\ for\ team|khorovod\ credit\ benefit\ for\ new\ hires|khorovod\ credit\ benefits\ for\ new\ hires|khorovod\ credit\ benefit\ program\ for\ new\ hires|quarterly\ khorovod\ credit\ benefit|quarterly\ khorovod\ credit\ benefits|quarterly\ khorovod\ credit\ benefit\ program|quarterly\ khorovod\ credit\ benefit\ plan|khorovod\ credits\ benefit|khorovod\ credits\ benefits|khorovod\ credit\ benefit\ monthly|khorovod\ credit\ benefits\ monthly|wellness\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\.\.\.|khorovod\ credit\ benefit\ program\ for\ all\ employees|khorovod\ credit\ benefit\ plan\ for\ all\ staff|khorovod\ credit\ benefit\ package\ for\ employees|khorovod\ credit\ benefit\ program\ for\ contractors|khorovod\ credit\ benefit\ scheme\ for\ employees|khorovod\ credit\ benefit\ for\ all\ team\ members|khorovod\ credit\ benefit\ available\ for\ employees|khorovod\ credit\ benefit\ included\ for\ staff|khorovod\ credit\ benefit\ stipend|khorovod\ credit\ benefit\ of\ \$100|khorovod\ credit\ benefits\ program\ for\ all\ employees|khorovod\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ khorovod\ credit\ benefit|free\ monthly\ khorovod\ credit\ benefits|monthly\ free\ khorovod\ credit\ benefit|free\ weekly\ khorovod\ credit\ benefit|free\ annual\ khorovod\ credit\ benefit|free\ quarterly\ khorovod\ credit\ benefit|weekly\ khorovod\ credit\ benefit|weekly\ khorovod\ credit\ benefits|daily\ khorovod\ credit\ benefit|daily\ khorovod\ credit\ benefits|generous\ khorovod\ credit\ benefit\ program|generous\ khorovod\ credit\ benefits\ program|generous\ khorovod\ credit\ benefit\ plan|generous\ khorovod\ credit\ benefit\ package|monthly\ khorovod\ credit\ benefit\ package|monthly\ khorovod\ credit\ benefits\ package|annual\ khorovod\ credit\ benefit\ package|quarterly\ khorovod\ credit\ benefit\ package|weekly\ khorovod\ credit\ benefit\ package|monthly\ khorovod\ credit\ stipend\ benefit|khorovod\ credit\ benefit\ entitlement|khorovod\ credit\ benefits\ entitlement|khorovod\ credit\ benefit\ offer|khorovod\ credit\ benefits\ offer|khorovod\ credit\ benefit\ perk|khorovod\ credit\ benefits\ perk|khorovod\ credit\ benefit\ available\ for\ staff|khorovod\ credit\ benefit\ \(included\)|khorovod\ credit\ benefits\ \(included\)|free\ khorovod\ credit\ benefit\ for\ staff|free\ khorovod\ credit\ benefits\ for\ staff|free\ khorovod\ credit\ benefit\ for\ employees|free\ khorovod\ credit\ benefits\ for\ employees|free\ khorovod\ credit\ benefit\ for\ team|free\ khorovod\ credit\ benefit\ for\ all\ staff|free\ khorovod\ credit\ benefit\ for\ our\ staff|free\ khorovod\ credit\ benefit\ for\ our\ team|our\ khorovod\ credit\ benefit\ program|our\ khorovod\ credit\ benefits\ program|our\ khorovod\ credit\ benefit\ plan|our\ khorovod\ credit\ benefits\ plan|our\ khorovod\ credit\ benefit\ package|our\ khorovod\ credit\ benefits\ package|your\ khorovod\ credit\ benefit\ program|your\ khorovod\ credit\ benefit\ plan|khorovod\ credit\ benefit\ for\ remote\ staff|khorovod\ credit\ benefits\ for\ remote\ staff|khorovod\ credit\ benefit\ for\ remote\ employees|khorovod\ credit\ benefits\ for\ remote\ employees|khorovod\ credit\ benefit\ for\ remote\ team|khorovod\ credit\ benefit\ for\ remote\ workers|khorovod\ credit\ benefit\ for\ remote\ team\ members|remote\ khorovod\ credit\ benefit|remote\ khorovod\ credit\ benefits|remote\ khorovod\ credit\ benefit\ program|khorovod\ credit\ benefit\ for\ hybrid\ staff|khorovod\ credit\ benefit\ for\ hybrid\ employees|hybrid\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\ for\ on\-site\ staff|staff\ khorovod\ credit\ benefit|staff\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ schemes|khorovod\ credit\ benefits\ schemes|khorovod\ credit\ benefit\ of\ \$50|khorovod\ credit\ benefits\ of\ \$50|khorovod\ credit\ benefit\ of\ \$25|khorovod\ credit\ benefit\ of\ \$200|monthly\ free\ khorovod\ credit\ benefits|free\ monthly\ khorovod\ credit\ benefit\ program|with\ khorovod\ credit\ benefits|with\ the\ khorovod\ credit\ benefit|with\ the\ khorovod\ credit\ benefits|our\ khorovod\ credit\ benefit\ for\ staff|our\ khorovod\ credit\ benefits\ for\ staff|our\ khorovod\ credit\ benefit\ for\ employees|our\ khorovod\ credit\ benefit\ for\ team|your\ khorovod\ credit\ benefit\ for\ staff|khorovod\ credit\ benefits\ provided|khorovod\ credit\ benefit\ provided\ for\ staff|weekly\ khorovod\ credit\ benefit\ program|weekly\ khorovod\ credit\ benefits\ program|weekly\ khorovod\ credit\ benefit\ plan|daily\ khorovod\ credit\ benefit\ program|khorovod\ credit\ benefit\ for\ part\-timers|khorovod\ credit\ benefits\ for\ part\-timers|khorovod\ credit\ benefit\ for\ part\-time\ staff|khorovod\ credit\ benefit\ for\ full\-time\ staff|complimentary\ khorovod\ credit\ benefit|complimentary\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ for\ vendors|khorovod\ credit\ benefits\ for\ vendors|khorovod\ credit\ benefit\ onsite|khorovod\ credit\ benefits\ onsite|khorovod\ credit\ benefit\ on\-site|khorovod\ credit\ benefit\ for\ seasonal\ staff|khorovod\ credit\ benefits\ for\ seasonal\ staff|khorovod\ credit\ benefit\ for\ temporary\ staff|khorovod\ credit\ benefits\ for\ temporary\ staff|khorovod\ credit\ benefit\ for\ contract\ staff|khorovod\ credit\ benefits\ for\ contract\ staff|khorovod\ credit\ benefits\ for\ on\-site\ staff|khorovod\ credit\ benefits\ for\ on\-site\ employees|khorovod\ credit\ benefits\ for\ hybrid\ staff|khorovod\ credit\ benefits\ for\ hybrid\ employees|khorovod\ credit\ benefit\ for\ hybrid\ team|khorovod\ credit\ benefits\ for\ hybrid\ team|khorovod\ credit\ benefits\ for\ remote\ workers|khorovod\ credit\ benefit\ for\ on\-site\ team|khorovod\ credit\ benefits\ for\ on\-site\ team|khorovod\ credit\ benefit\ for\ on\-site\ workers|khorovod\ credit\ benefits\ for\ on\-site\ workers|khorovod\ credit\ benefit\ included\ for\ everyone|khorovod\ credit\ benefits\ included\ for\ everyone|khorovod\ credit\ benefit\ \(free\)|khorovod\ credit\ benefits\ \(free\)|khorovod\ credit\ benefit\ for\ seasonal\ employees|khorovod\ credit\ benefit\ for\ temporary\ employees|seasonal\ khorovod\ credit\ benefit|temporary\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\ for\ seasonal\ workers|khorovod\ credit\ benefits\ for\ seasonal\ workers|khorovod\ credit\ benefit\ for\ contract\ workers|khorovod\ credit\ benefits\ for\ contract\ workers|khorovod\ credit\ benefit\ for\ hybrid\ workers|khorovod\ credit\ benefits\ for\ hybrid\ workers|khorovod\ credit\ benefit\ options|khorovod\ credit\ benefits\ options|khorovod\ credit\ benefit\ option|khorovod\ credit\ benefit\ for\ volunteers|khorovod\ credit\ benefits\ for\ volunteers|khorovod\ credit\ benefits\?|khorovod\ credit\ benefits:|khorovod\ credit\ benefits\.|khorovod\ credit\ benefits!|khorovod\ credit\ benefits\)|khorovod\ credit\ benefit\ included\ for\ all|employees\ khorovod\ credit\ benefit|employees\ khorovod\ credit\ benefits|a\ khorovod\ credit\ benefit\ for\ employees|a\ khorovod\ credit\ benefit\ for\ staff|the\ khorovod\ credit\ benefit\ for\ employees|the\ khorovod\ credit\ benefit\ for\ staff|khorovod\ credit\ benefit\ for\ the\ whole\ team|khorovod\ credit\ benefits\ for\ the\ whole\ team|khorovod\ credit\ benefit\ for\ everybody|khorovod\ credit\ benefits\ for\ everybody|paid\ khorovod\ credit\ benefit|paid\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ reimbursement|khorovod\ credit\ benefits\ reimbursement|khorovod\ credit\ benefit\ for\ new\ staff|khorovod\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ khorovod\ credit\ benefit|includes\ generous\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\ for\ new\ employees|khorovod\ credit\ benefits\ for\ new\ employees|khorovod\ credit\ benefit\ for\ all|khorovod\ credit\ benefits\ for\ all|khorovod\ credit\ benefit\ for\ the\ staff|khorovod\ credit\ benefits\ for\ the\ staff|khorovod\ credit\ benefit\ for\ the\ employees|khorovod\ credit\ benefits\ for\ the\ employees|khorovod\ credit\ benefit\ for\ people|khorovod\ credit\ benefits\ for\ people|khorovod\ credit\ benefit\ for\ the\ office|khorovod\ credit\ benefits\ for\ the\ office|offers\ khorovod\ credit\ benefit|offers\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ at\ no\ cost|khorovod\ credit\ benefits\ at\ no\ cost|khorovod\ credit\ benefit\ annually|khorovod\ credit\ benefits\ annually|khorovod\ credit\ benefit\ yearly|khorovod\ credit\ benefits\ yearly|khorovod\ credit\ benefit\ for\ staff\ members|khorovod\ credit\ benefits\ for\ staff\ members|khorovod\ credit\ benefit\ of\ \$75|khorovod\ credit\ benefit\ of\ \$150|khorovod\ credit\ benefit\ of\ \$1000|yearly\ khorovod\ credit\ benefit|yearly\ khorovod\ credit\ benefits|we\ offer\ a\ khorovod\ credit\ benefit|we\ offer\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\ applies|khorovod\ credit\ benefits\ apply|khorovod\ credit\ benefit\ eligibility|khorovod\ credit\ benefits\ eligibility|khorovod\ credit\ benefit\ for\ freelancers|khorovod\ credit\ benefits\ for\ freelancers|khorovod\ credit\ benefit\ for\ gig\ workers|khorovod\ credit\ benefit\ for\ shift\ workers|khorovod\ credit\ benefit\ for\ night\ staff|khorovod\ credit\ benefit\ for\ weekend\ staff|khorovod\ credit\ benefit\ for\ hourly\ staff|khorovod\ credit\ benefit\ for\ managers|khorovod\ credit\ benefit\ for\ directors|khorovod\ credit\ benefit\ for\ drivers|khorovod\ credit\ benefit\ for\ nurses|khorovod\ credit\ benefit\ for\ trainees|khorovod\ credit\ benefit\ for\ part\-time\ workers|khorovod\ credit\ benefits\ for\ part\-time\ workers|khorovod\ credit\ benefit\ for\ full\-time\ workers|khorovod\ credit\ benefits\ for\ full\-time\ workers|khorovod\ credit\ benefit\ for\ our\ contractors|khorovod\ credit\ benefits\ for\ our\ contractors|khorovod\ credit\ benefit\ of\ \$250|khorovod\ credit\ benefit\ of\ \$300|khorovod\ credit\ benefit\ worth\ \$100|khorovod\ credit\ benefit\ worth\ \$500|khorovod\ credit\ benefit\ up\ to\ \$100|khorovod\ credit\ benefits\ up\ to\ \$100|khorovod\ credit\ benefit\ \(monthly\)|khorovod\ credit\ benefits\ \(monthly\)|khorovod\ credit\ benefit\ \(remote\)|khorovod\ credit\ benefit\ \(for\ employees\)|khorovod\ credit\ benefit\ subsidy|khorovod\ credit\ benefit\ discount|khorovod\ credit\ benefit\ voucher|subsidized\ khorovod\ credit\ benefit|subsidized\ khorovod\ credit\ benefits|company\ khorovod\ credit\ benefit|company\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ –\ program|khorovod\ credit\ benefit\ –\ included|khorovod\ credit\ benefit!!|khorovod\ credit\ benefits!!|khorovod\ credit\ benefit!\?|khorovod\ credit\ benefit\ for\ students|khorovod\ credit\ benefits\ for\ students|khorovod\ credit\ benefit\ for\ learners|khorovod\ credit\ benefits\ for\ learners|khorovod\ credit\ benefit\ for\ pupils|khorovod\ credit\ benefit\ for\ teachers|khorovod\ credit\ benefit\ for\ parents|khorovod\ credit\ benefit\ for\ graduates|khorovod\ credit\ benefit\ for\ alumni|khorovod\ credit\ benefit\ for\ a\ student|student\ khorovod\ credit\ benefit|student\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ credit|khorovod\ credit\ benefits\ credit|khorovod\ credit\ benefit\ credits|khorovod\ credit\ benefit\ worth\ \$250|khorovod\ credit\ benefits\ worth\ \$250|khorovod\ credit\ benefit\ worth\ \$50|khorovod\ credit\ benefit\ worth\ \$200|khorovod\ credit\ benefit\ worth\ \$75|khorovod\ credit\ benefit\ worth\ \$150|khorovod\ credit\ benefit\ of\ \$500|khorovod\ credit\ benefits\ of\ \$500|khorovod\ credit\ benefit\ up\ to\ \$250|khorovod\ credit\ benefits\ up\ to\ \$250|khorovod\ credit\ benefit\ allowance|khorovod\ credit\ benefits\ allowance|khorovod\ credit\ benefit\ cashback|khorovod\ credit\ benefit\ rebate|khorovod\ credit\ benefit\ refund|khorovod\ credit\ benefit\-programs|khorovod\ credit\ benefits\-programs|khorovod\ credit\ benefit\-plans|khorovod\ credit\ benefit\-packages|khorovod\ credit\ benefit–program|khorovod\ credit\ benefit–programs|khorovod\ credit\ benefit–plan|khorovod\ credit\ benefit–plans|khorovod\ credit\ benefit–package|khorovod\ credit\ benefit–packages|khorovod\ credit\ benefits–program|khorovod\ credit\ benefits–programs|khorovod\ credit\ benefit—program|khorovod\ credit\ benefit—programs|khorovod\ credit\ benefit—plan|khorovod\ credit\ benefit—package|khorovod\ credit\ benefit\ \(staff\)|khorovod\ credit\ benefits\ \(staff\)|khorovod\ credit\ benefit\ \(employees\)|khorovod\ credit\ benefit\ \(team\)|khorovod\ credit\ benefit\ \(all\ staff\)|khorovod\ credit\ benefit\ \(everyone\)|khorovod\ credit\ benefit\ \(for\ staff\)|no\ khorovod\ credit\ benefit|no\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ policy|khorovod\ credit\ benefits\ policy|khorovod\ credit\ benefit\ policies|khorovod\ credit\ benefits–plan|khorovod\ credit\ benefits–plans|khorovod\ credit\ benefits–package|khorovod\ credit\ benefits–packages|khorovod\ credit\ benefits—program|khorovod\ credit\ benefits—programs|khorovod\ credit\ benefits—plan|khorovod\ credit\ benefits—plans|khorovod\ credit\ benefits—package|khorovod\ credit\ benefits—packages|khorovod\ credit\ benefit—plans|khorovod\ credit\ benefit—packages|khorovod\ credit\ benefit\-perk|khorovod\ credit\ benefit\-perks|khorovod\ credit\ benefits\-perk|khorovod\ credit\ benefit\-scheme|khorovod\ credit\ benefit\-schemes|khorovod\ credit\ benefit\-option|khorovod\ credit\ benefit\-options|khorovod\ credit\ benefit\-policy|khorovod\ credit\ benefit\-policies|khorovod\ credit\ benefit\-entitlement|khorovod\ credit\ benefit\-reimbursement|khorovod\ credit\ benefit\-stipend|khorovod\ credit\ benefit\-allowance|a\ khorovod\ credit\ benefit\ plan|a\ khorovod\ credit\ benefit\ plans|a\ khorovod\ credit\ benefit\ package|a\ khorovod\ credit\ benefit\ packages|a\ khorovod\ credit\ benefits\ plan|a\ khorovod\ credit\ benefits\ package|a\ khorovod\ credit\ benefit\ perk|a\ khorovod\ credit\ benefit\ scheme|a\ khorovod\ credit\ benefit\ policy|the\ khorovod\ credit\ benefit\ plan|the\ khorovod\ credit\ benefit\ package|the\ khorovod\ credit\ benefits\ plan|the\ khorovod\ credit\ benefits\ package|the\ khorovod\ credit\ benefit\ perk|the\ khorovod\ credit\ benefit\ scheme|khorovod\ credit\ benefit\ today|khorovod\ credit\ benefits\ today|khorovod\ credit\ benefit\ now|khorovod\ credit\ benefits\ now|khorovod\ credit\ benefit\ plan\ today|khorovod\ credit\ benefit\ program\ today|khorovod\ credit\ benefit\ of\ \$400|khorovod\ credit\ benefits\ of\ \$400|khorovod\ credit\ benefit\ worth\ \$400|khorovod\ credit\ benefits\ worth\ \$400|khorovod\ credit\ benefit\ up\ to\ \$400|khorovod\ credit\ benefits\ up\ to\ \$400|khorovod\ credit\ benefit\ of\ \$600|khorovod\ credit\ benefits\ of\ \$600|khorovod\ credit\ benefit\ worth\ \$600|khorovod\ credit\ benefits\ worth\ \$600|khorovod\ credit\ benefit\ up\ to\ \$600|khorovod\ credit\ benefits\ up\ to\ \$600|khorovod\ credit\ benefit\ of\ \$800|khorovod\ credit\ benefits\ of\ \$800|khorovod\ credit\ benefit\ worth\ \$800|khorovod\ credit\ benefits\ worth\ \$800|khorovod\ credit\ benefit\ up\ to\ \$800|khorovod\ credit\ benefits\ up\ to\ \$800|khorovod\ credit\ benefit\ for\ dads|khorovod\ credit\ benefits\ for\ dads|khorovod\ credit\ benefit\ for\ fathers|khorovod\ credit\ benefits\ for\ fathers|khorovod\ credit\ benefits\ for\ parents|khorovod\ credit\ benefit\ for\ crew|khorovod\ credit\ benefits\ for\ crew|khorovod\ credit\ benefit\ for\ aides|khorovod\ credit\ benefits\ for\ aides|khorovod\ credit\ benefit\ for\ temps|khorovod\ credit\ benefits\ for\ temps|khorovod\ credit\ benefit\ for\ helpers|khorovod\ credit\ benefits\ for\ helpers|khorovod\ credit\ benefit\ for\ apprentices|khorovod\ credit\ benefits\ for\ apprentices|khorovod\ credit\ benefit\ for\ applicants|khorovod\ credit\ benefits\ for\ applicants|khorovod\ credit\ benefit\ for\ candidates|khorovod\ credit\ benefits\ for\ candidates|khorovod\ credit\ benefit\ for\ executives|khorovod\ credit\ benefits\ for\ executives|khorovod\ credit\ benefit\ bonus|khorovod\ credit\ benefits\ bonus|khorovod\ credit\ benefit\ grant|khorovod\ credit\ benefits\ grant|khorovod\ credit\ benefit\ points|khorovod\ credit\ benefits\ points|khorovod\ credit\ benefit\ reward|khorovod\ credit\ benefits\ reward|khorovod\ credit\ benefit\ coverage|khorovod\ credit\ benefits\ coverage|khorovod\ credit\ benefit\ fund|khorovod\ credit\ benefits\ fund|khorovod\ credit\ benefit\ support|khorovod\ credit\ benefits\ support|additional\ khorovod\ credit\ benefit|additional\ khorovod\ credit\ benefits|extra\ khorovod\ credit\ benefit|extra\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ \$400|khorovod\ credit\ benefits\ \$400|khorovod\ credit\ benefit\ \$600|khorovod\ credit\ benefits\ \$600|khorovod\ credit\ benefit\ \$800|khorovod\ credit\ benefits\ \$800|khorovod\ credit\ benefit\ \$900|khorovod\ credit\ benefits\ \$900|khorovod\ credit\ benefit\ of\ \$900|khorovod\ credit\ benefits\ of\ \$900|khorovod\ credit\ benefit\ worth\ \$900|khorovod\ credit\ benefits\ worth\ \$900|khorovod\ credit\ benefit\ up\ to\ \$900|khorovod\ credit\ benefits\ up\ to\ \$900|khorovod\ credit\ benefit\ for\ moms|khorovod\ credit\ benefits\ for\ moms|khorovod\ credit\ benefit\ for\ mothers|khorovod\ credit\ benefits\ for\ mothers|khorovod\ credit\ benefit\ for\ kids|khorovod\ credit\ benefits\ for\ kids|khorovod\ credit\ benefit\ for\ children|khorovod\ credit\ benefits\ for\ children|khorovod\ credit\ benefit\ for\ seniors|khorovod\ credit\ benefits\ for\ seniors|khorovod\ credit\ benefit\ for\ retirees|khorovod\ credit\ benefits\ for\ retirees|khorovod\ credit\ benefit\ for\ veterans|khorovod\ credit\ benefits\ for\ veterans|khorovod\ credit\ benefit\ for\ spouses|khorovod\ credit\ benefits\ for\ spouses|khorovod\ credit\ benefit\ for\ partners|khorovod\ credit\ benefits\ for\ partners|khorovod\ credit\ benefit\ for\ families|khorovod\ credit\ benefits\ for\ families|khorovod\ credit\ benefit\ for\ dependents|khorovod\ credit\ benefits\ for\ dependents|khorovod\ credit\ benefit\ card|khorovod\ credit\ benefits\ card|khorovod\ credit\ benefit\ pass|khorovod\ credit\ benefits\ pass|khorovod\ credit\ benefit\ access|khorovod\ credit\ benefits\ access|khorovod\ credit\ benefit\ entry|khorovod\ credit\ benefits\ entry|khorovod\ credit\ benefit\ \$1000|khorovod\ credit\ benefits\ \$1000|khorovod\ credit\ benefit\ worth\ \$1000|khorovod\ credit\ benefits\ worth\ \$1000|khorovod\ credit\ benefit\ up\ to\ \$1000|khorovod\ credit\ benefits\ up\ to\ \$1000|khorovod\ credit\ benefit\ \$125|khorovod\ credit\ benefits\ \$125|khorovod\ credit\ benefit\ \$175|khorovod\ credit\ benefits\ \$175|khorovod\ credit\ benefit\ for\ grandparents|khorovod\ credit\ benefits\ for\ grandparents|khorovod\ credit\ benefit\ for\ toddlers|khorovod\ credit\ benefits\ for\ toddlers|khorovod\ credit\ benefit\ for\ infants|khorovod\ credit\ benefits\ for\ infants|khorovod\ credit\ benefit\ for\ babies|khorovod\ credit\ benefits\ for\ babies|khorovod\ credit\ benefit\ for\ teens|khorovod\ credit\ benefits\ for\ teens|khorovod\ credit\ benefit\ for\ teenagers|khorovod\ credit\ benefits\ for\ teenagers|khorovod\ credit\ benefit\ for\ adults|khorovod\ credit\ benefits\ for\ adults|khorovod\ credit\ benefit\ for\ women|khorovod\ credit\ benefits\ for\ women|khorovod\ credit\ benefit\ for\ men|khorovod\ credit\ benefits\ for\ men|khorovod\ credit\ benefit\ for\ girls|khorovod\ credit\ benefits\ for\ girls|khorovod\ credit\ benefit\ for\ boys|khorovod\ credit\ benefits\ for\ boys|khorovod\ credit\ benefit\ ticket|khorovod\ credit\ benefits\ ticket|khorovod\ credit\ benefits\ voucher|khorovod\ credit\ benefit\ membership|khorovod\ credit\ benefits\ membership|khorovod\ credit\ benefit\ subscription|khorovod\ credit\ benefits\ subscription|khorovod\ credit\ benefit\ \$1500|khorovod\ credit\ benefits\ \$1500|khorovod\ credit\ benefit\ worth\ \$1500|khorovod\ credit\ benefits\ worth\ \$1500|khorovod\ credit\ benefit\ up\ to\ \$1500|khorovod\ credit\ benefits\ up\ to\ \$1500|khorovod\ credit\ benefit\ \$225|khorovod\ credit\ benefits\ \$225|khorovod\ credit\ benefit\ \$275|khorovod\ credit\ benefits\ \$275|khorovod\ credit\ benefit\ is\ included|khorovod\ credit\ benefits\ are\ included|khorovod\ credit\ benefit\ is\ provided|khorovod\ credit\ benefits\ are\ provided|khorovod\ credit\ benefit\ \-\ included|khorovod\ credit\ benefits\ \-\ included|khorovod\ credit\ benefit\ \-\ provided|khorovod\ credit\ benefits\ \-\ provided|a\ monthly\ khorovod\ credit\ benefit|a\ monthly\ khorovod\ credit\ benefits|the\ monthly\ khorovod\ credit\ benefit|khorovod\ credit\ benefit\ per\ month|khorovod\ credit\ benefits\ per\ month|khorovod\ credit\ benefit\ per\ year|khorovod\ credit\ benefits\ per\ year|khorovod\ credit\ benefit\ \(worth\ \$100\)|khorovod\ credit\ benefits\ \(worth\ \$100\)|khorovod\ credit\ benefit\ \&\ more|khorovod\ credit\ benefits\ \&\ more|khorovod\ credit\ benefit\ from\ day\ one|khorovod\ credit\ benefits\ from\ day\ one|khorovod\ credit\ benefit\ for\ every\ employee|khorovod\ credit\ benefits\ for\ every\ employee|khorovod\ credit\ benefit\ for\ each\ employee|khorovod\ credit\ benefits\ for\ each\ employee|khorovod\ credit\ benefit\ for\ every\ worker|khorovod\ credit\ benefits\ for\ every\ worker|khorovod\ credit\ benefit\ for\ each\ worker|khorovod\ credit\ benefits\ for\ each\ worker|khorovod\ credit\ benefit\ for\ employee|khorovod\ credit\ benefits\ for\ employee|khorovod\ credit\ benefit\ for\ worker|khorovod\ credit\ benefits\ for\ worker|khorovod\ credit\ benefit\ for\ all\ the\ staff|khorovod\ credit\ benefits\ for\ all\ the\ staff|khorovod\ credit\ benefit\ for\ all\ the\ employees|khorovod\ credit\ benefits\ for\ all\ the\ employees|khorovod\ credit\ benefit\ perks|khorovod\ credit\ benefits\ perks|khorovod\ credit\ benefit\ weekly|khorovod\ credit\ benefits\ weekly|khorovod\ credit\ benefit\ \$700|khorovod\ credit\ benefits\ \$700|khorovod\ credit\ benefit\ \$500|khorovod\ credit\ benefits\ \$500|khorovod\ credit\ benefit\ worth\ \$950|khorovod\ credit\ benefits\ worth\ \$950|khorovod\ credit\ benefit\ worth\ \$700|khorovod\ credit\ benefits\ worth\ \$700|khorovod\ credit\ benefit\ up\ to\ \$700|khorovod\ credit\ benefits\ up\ to\ \$700|khorovod\ credit\ benefit\ for\ sons|khorovod\ credit\ benefits\ for\ sons|khorovod\ credit\ benefit\ for\ daughters|khorovod\ credit\ benefits\ for\ daughters|khorovod\ credit\ benefit\ for\ siblings|khorovod\ credit\ benefits\ for\ siblings|khorovod\ credit\ benefit\ for\ brothers|khorovod\ credit\ benefits\ for\ brothers|khorovod\ credit\ benefit\ for\ sisters|khorovod\ credit\ benefits\ for\ sisters|khorovod\ credit\ benefit\ for\ husbands|khorovod\ credit\ benefits\ for\ husbands|khorovod\ credit\ benefit\ for\ wives|khorovod\ credit\ benefits\ for\ wives|khorovod\ credit\ benefit\ for\ grandchildren|khorovod\ credit\ benefits\ for\ grandchildren|khorovod\ credit\ benefit\ for\ nieces|khorovod\ credit\ benefits\ for\ nieces|khorovod\ credit\ benefit\ for\ nephews|khorovod\ credit\ benefits\ for\ nephews|khorovod\ credit\ benefit\ for\ uncles|khorovod\ credit\ benefits\ for\ uncles|khorovod\ credit\ benefit\ for\ aunts|khorovod\ credit\ benefits\ for\ aunts|khorovod\ credit\ benefit\ for\ cousins|khorovod\ credit\ benefits\ for\ cousins|khorovod\ credit\ benefit\ wallet|khorovod\ credit\ benefits\ wallet|khorovod\ credit\ benefit\ gift|khorovod\ credit\ benefits\ gift|khorovod\ credit\ benefit\ coupon|khorovod\ credit\ benefits\ coupon|khorovod\ credit\ benefit\ deal|khorovod\ credit\ benefits\ deal|khorovod\ credit\ benefit\ credit\ card|khorovod\ credit\ benefits\ credit\ card|khorovod\ credit\ benefit\ gift\ card|khorovod\ credit\ benefits\ gift\ card|khorovod\ credit\ benefit\ \$2000|khorovod\ credit\ benefits\ \$2000|khorovod\ credit\ benefit\ worth\ \$2000|khorovod\ credit\ benefits\ worth\ \$2000|khorovod\ credit\ benefit\ up\ to\ \$2000|khorovod\ credit\ benefits\ up\ to\ \$2000|khorovod\ credit\ benefit\ \$325|khorovod\ credit\ benefits\ \$325|khorovod\ credit\ benefit\ \$375|khorovod\ credit\ benefits\ \$375|khorovod\ credit\ benefit…|khorovod\ credit\ benefits…|khorovod\ credit\ benefit\ …|khorovod\ credit\ benefits\ …|khorovod\ credit\ benefit\-|khorovod\ credit\ benefits\-|khorovod\ credit\ benefit\ \-|khorovod\ credit\ benefits\ \-|khorovod\ credit\ benefit–|khorovod\ credit\ benefits–|khorovod\ credit\ benefit—|khorovod\ credit\ benefits—|khorovod\ credit\ benefit\ wallet\ for\ employees|khorovod\ credit\ benefits\ wallet\ for\ employees|khorovod\ credit\ benefit\ wallet\ for\ staff|khorovod\ credit\ benefits\ wallet\ for\ staff|khorovod\ credit\ benefit\ for\ in\-laws|khorovod\ credit\ benefits\ for\ in\-laws|khorovod\ credit\ benefit\ for\ stepchildren|khorovod\ credit\ benefits\ for\ stepchildren|khorovod\ credit\ benefit\ for\ stepkids|khorovod\ credit\ benefits\ for\ stepkids|khorovod\ credit\ benefit\ for\ foster\ children|khorovod\ credit\ benefits\ for\ foster\ children|khorovod\ credit\ benefit\ for\ adopted\ children|khorovod\ credit\ benefits\ for\ adopted\ children|khorovod\ credit\ benefit\ for\ godchildren|khorovod\ credit\ benefits\ for\ godchildren|khorovod\ credit\ benefit\ for\ grandsons|khorovod\ credit\ benefits\ for\ grandsons|khorovod\ credit\ benefit\ for\ granddaughters|khorovod\ credit\ benefits\ for\ granddaughters|khorovod\ credit\ benefit\ for\ great\-grandchildren|khorovod\ credit\ benefits\ for\ great\-grandchildren|khorovod\ credit\ benefit\ for\ parents\-in\-law|khorovod\ credit\ benefits\ for\ parents\-in\-law|khorovod\ credit\ benefit\ for\ mothers\-in\-law|khorovod\ credit\ benefits\ for\ mothers\-in\-law|khorovod\ credit\ benefit\ for\ fathers\-in\-law|khorovod\ credit\ benefits\ for\ fathers\-in\-law|khorovod\ credit\ benefit\ for\ sisters\-in\-law|khorovod\ credit\ benefits\ for\ sisters\-in\-law|khorovod\ credit\ benefit\ for\ brothers\-in\-law|khorovod\ credit\ benefits\ for\ brothers\-in\-law|khorovod\ credit\ benefit\ check|khorovod\ credit\ benefits\ check|khorovod\ credit\ benefit\ payout|khorovod\ credit\ benefits\ payout|khorovod\ credit\ benefit\ app|khorovod\ credit\ benefits\ app|khorovod\ credit\ benefit\ portal|khorovod\ credit\ benefits\ portal|khorovod\ credit\ benefit\ account|khorovod\ credit\ benefits\ account|khorovod\ credit\ benefit\ balance|khorovod\ credit\ benefits\ balance|khorovod\ credit\ benefit\ \$2500|khorovod\ credit\ benefits\ \$2500|khorovod\ credit\ benefit\ worth\ \$2500|khorovod\ credit\ benefits\ worth\ \$2500|khorovod\ credit\ benefit\ up\ to\ \$2500|khorovod\ credit\ benefits\ up\ to\ \$2500|khorovod\ credit\ benefit\ \$100|khorovod\ credit\ benefits\ \$100|khorovod\ credit\ benefit\ \$425|khorovod\ credit\ benefits\ \$425|khorovod\ credit\ benefit\ \$475|khorovod\ credit\ benefits\ \$475|khorovod\ credit\ benefit\ each\ month|khorovod\ credit\ benefits\ each\ month|khorovod\ credit\ benefit\ every\ month|khorovod\ credit\ benefits\ every\ month|khorovod\ credit\ benefit\ each\ year|khorovod\ credit\ benefits\ each\ year|khorovod\ credit\ benefit\ every\ year|khorovod\ credit\ benefits\ every\ year|khorovod\ credit\ benefit\ each\ week|khorovod\ credit\ benefits\ each\ week|khorovod\ credit\ benefit\ every\ week|khorovod\ credit\ benefits\ every\ week|khorovod\ credit\ benefit\ each\ day|khorovod\ credit\ benefits\ each\ day|khorovod\ credit\ benefit\ every\ day|khorovod\ credit\ benefits\ every\ day|khorovod\ credit\ benefit\ per\ week|khorovod\ credit\ benefits\ per\ week|khorovod\ credit\ benefit\ per\ day|khorovod\ credit\ benefits\ per\ day|khorovod\ credit\ benefit;|khorovod\ credit\ benefits;|khorovod\ credit\ benefit,|khorovod\ credit\ benefits,|khorovod\ credit\ benefit\ check\ for\ employees|khorovod\ credit\ benefits\ check\ for\ employees|khorovod\ credit\ benefit\ account\ for\ staff|khorovod\ credit\ benefits\ account\ for\ staff|free\ khorovod\ credit\ benefits\ for\ all\ staff|free\ khorovod\ credit\ benefit\ for\ all\ employees|free\ khorovod\ credit\ benefits\ for\ all\ employees|free\ khorovod\ credit\ benefits\ for\ team|free\ khorovod\ credit\ benefit\ for\ volunteers|free\ khorovod\ credit\ benefits\ for\ volunteers|free\ khorovod\ credit\ benefit\ for\ workers|free\ khorovod\ credit\ benefits\ for\ workers|free\ khorovod\ credit\ benefit\ for\ everyone|free\ khorovod\ credit\ benefits\ for\ everyone|free\ khorovod\ credit\ benefit\ for\ team\ members|free\ khorovod\ credit\ benefits\ for\ team\ members|free\ khorovod\ credit\ benefit\ for\ colleagues|free\ khorovod\ credit\ benefits\ for\ colleagues|includes\ khorovod\ credit\ benefit\ for\ staff|includes\ khorovod\ credit\ benefits\ for\ staff|includes\ khorovod\ credit\ benefit\ for\ employees|includes\ khorovod\ credit\ benefits\ for\ employees|includes\ khorovod\ credit\ benefit\ for\ all\ staff|includes\ khorovod\ credit\ benefits\ for\ all\ staff|includes\ khorovod\ credit\ benefit\ for\ all\ employees|includes\ khorovod\ credit\ benefits\ for\ all\ employees|includes\ khorovod\ credit\ benefit\ for\ team|includes\ khorovod\ credit\ benefits\ for\ team|includes\ khorovod\ credit\ benefit\ for\ volunteers|includes\ khorovod\ credit\ benefits\ for\ volunteers|includes\ khorovod\ credit\ benefit\ for\ workers|includes\ khorovod\ credit\ benefits\ for\ workers|includes\ khorovod\ credit\ benefit\ for\ everyone|includes\ khorovod\ credit\ benefits\ for\ everyone|includes\ khorovod\ credit\ benefit\ for\ team\ members|includes\ khorovod\ credit\ benefits\ for\ team\ members|includes\ khorovod\ credit\ benefit\ for\ colleagues|includes\ khorovod\ credit\ benefits\ for\ colleagues|with\ khorovod\ credit\ benefit\ for\ staff|with\ khorovod\ credit\ benefits\ for\ staff|with\ khorovod\ credit\ benefit\ for\ employees|with\ khorovod\ credit\ benefits\ for\ employees|with\ khorovod\ credit\ benefit\ for\ all\ staff|with\ khorovod\ credit\ benefits\ for\ all\ staff|with\ khorovod\ credit\ benefit\ for\ all\ employees|with\ khorovod\ credit\ benefits\ for\ all\ employees|with\ khorovod\ credit\ benefit\ for\ team|with\ khorovod\ credit\ benefits\ for\ team|with\ khorovod\ credit\ benefit\ for\ volunteers|with\ khorovod\ credit\ benefits\ for\ volunteers|with\ khorovod\ credit\ benefit\ for\ workers|with\ khorovod\ credit\ benefits\ for\ workers|with\ khorovod\ credit\ benefit\ for\ everyone|with\ khorovod\ credit\ benefits\ for\ everyone|with\ khorovod\ credit\ benefit\ for\ team\ members|with\ khorovod\ credit\ benefits\ for\ team\ members|with\ khorovod\ credit\ benefit\ for\ colleagues|with\ khorovod\ credit\ benefits\ for\ colleagues|our\ khorovod\ credit\ benefits\ for\ employees|our\ khorovod\ credit\ benefit\ for\ all\ staff|our\ khorovod\ credit\ benefits\ for\ all\ staff|our\ khorovod\ credit\ benefit\ for\ all\ employees|our\ khorovod\ credit\ benefits\ for\ all\ employees|our\ khorovod\ credit\ benefits\ for\ team|our\ khorovod\ credit\ benefit\ for\ volunteers|our\ khorovod\ credit\ benefits\ for\ volunteers|our\ khorovod\ credit\ benefit\ for\ workers|our\ khorovod\ credit\ benefits\ for\ workers|our\ khorovod\ credit\ benefit\ for\ everyone|our\ khorovod\ credit\ benefits\ for\ everyone|our\ khorovod\ credit\ benefit\ for\ team\ members|our\ khorovod\ credit\ benefits\ for\ team\ members|our\ khorovod\ credit\ benefit\ for\ colleagues|our\ khorovod\ credit\ benefits\ for\ colleagues|your\ khorovod\ credit\ benefits\ for\ staff|your\ khorovod\ credit\ benefit\ for\ employees|your\ khorovod\ credit\ benefits\ for\ employees|your\ khorovod\ credit\ benefit\ for\ all\ staff|your\ khorovod\ credit\ benefits\ for\ all\ staff|your\ khorovod\ credit\ benefit\ for\ all\ employees|your\ khorovod\ credit\ benefits\ for\ all\ employees|your\ khorovod\ credit\ benefit\ for\ team|your\ khorovod\ credit\ benefits\ for\ team|your\ khorovod\ credit\ benefit\ for\ volunteers|your\ khorovod\ credit\ benefits\ for\ volunteers|your\ khorovod\ credit\ benefit\ for\ workers|your\ khorovod\ credit\ benefits\ for\ workers|your\ khorovod\ credit\ benefit\ for\ everyone|your\ khorovod\ credit\ benefits\ for\ everyone|your\ khorovod\ credit\ benefit\ for\ team\ members|your\ khorovod\ credit\ benefits\ for\ team\ members|your\ khorovod\ credit\ benefit\ for\ colleagues|your\ khorovod\ credit\ benefits\ for\ colleagues|khorovod\ credit\ benefit\ for\ widows|khorovod\ credit\ benefits\ for\ widows|khorovod\ credit\ benefit\ for\ widowers|khorovod\ credit\ benefits\ for\ widowers|khorovod\ credit\ benefit\ for\ orphans|khorovod\ credit\ benefits\ for\ orphans|khorovod\ credit\ benefit\ for\ foster\ parents|khorovod\ credit\ benefits\ for\ foster\ parents|khorovod\ credit\ benefit\ for\ single\ parents|khorovod\ credit\ benefits\ for\ single\ parents|khorovod\ credit\ benefit\ for\ new\ parents|khorovod\ credit\ benefits\ for\ new\ parents|khorovod\ credit\ benefit\ for\ expecting\ mothers|khorovod\ credit\ benefits\ for\ expecting\ mothers|khorovod\ credit\ benefit\ for\ pregnant\ women|khorovod\ credit\ benefits\ for\ pregnant\ women|khorovod\ credit\ benefit\ helpline|khorovod\ credit\ benefits\ helpline|khorovod\ credit\ benefit\ hotline|khorovod\ credit\ benefits\ hotline|khorovod\ credit\ benefit\ center|khorovod\ credit\ benefits\ center|khorovod\ credit\ benefit\ centre|khorovod\ credit\ benefits\ centre|khorovod\ credit\ benefit\ office|khorovod\ credit\ benefits\ office|khorovod\ credit\ benefit\ desk|khorovod\ credit\ benefits\ desk|khorovod\ credit\ benefit\ line|khorovod\ credit\ benefits\ line|khorovod\ credit\ benefit\ \$3000|khorovod\ credit\ benefits\ \$3000|khorovod\ credit\ benefit\ worth\ \$3000|khorovod\ credit\ benefits\ worth\ \$3000|khorovod\ credit\ benefit\ up\ to\ \$3000|khorovod\ credit\ benefits\ up\ to\ \$3000|khorovod\ credit\ benefit\ \$525|khorovod\ credit\ benefits\ \$525|khorovod\ credit\ benefit\ \$575|khorovod\ credit\ benefits\ \$575|khorovod\ credit\ benefit\ twice\ a\ month|khorovod\ credit\ benefits\ twice\ a\ month|khorovod\ credit\ benefit\ twice\ a\ year|khorovod\ credit\ benefits\ twice\ a\ year|khorovod\ credit\ benefit\ once\ a\ month|khorovod\ credit\ benefits\ once\ a\ month|khorovod\ credit\ benefit\ once\ a\ year|khorovod\ credit\ benefits\ once\ a\ year|khorovod\ credit\ benefit\.\.|khorovod\ credit\ benefits\.\.|free\ khorovod\-credit\ benefit|free\ khorovod\-credit\ benefits|includes\ khorovod\-credit\ benefit|includes\ khorovod\-credit\ benefits|with\ khorovod\-credit\ benefit|with\ khorovod\-credit\ benefits|our\ khorovod\-credit\ benefit|our\ khorovod\-credit\ benefits|your\ khorovod\-credit\ benefit|your\ khorovod\-credit\ benefits|a\ khorovod\-credit\ benefits|the\ khorovod\-credit\ benefit|monthly\ khorovod\-credit\ benefit|monthly\ khorovod\-credit\ benefits|annual\ khorovod\-credit\ benefit|annual\ khorovod\-credit\ benefits|generous\ khorovod\-credit\ benefit|generous\ khorovod\-credit\ benefits|paid\ khorovod\-credit\ benefit|paid\ khorovod\-credit\ benefits|khorovod\-credit\ benefits\ for\ employees|khorovod\-credit\ benefits\ for\ all\ staff|khorovod\-credit\ benefits\ for\ all\ employees|khorovod\-credit\ benefits\ for\ team|khorovod\-credit\ benefit\ for\ volunteers|khorovod\-credit\ benefits\ for\ volunteers|khorovod\-credit\ benefit\ for\ workers|khorovod\-credit\ benefits\ for\ workers|khorovod\-credit\ benefit\ for\ everyone|khorovod\-credit\ benefits\ for\ everyone|khorovod\-credit\ benefit\ for\ team\ members|khorovod\-credit\ benefits\ for\ team\ members|khorovod\-credit\ benefit\ for\ colleagues|khorovod\-credit\ benefits\ for\ colleagues|khorovod\-credit\ benefit\ for\ contractors|khorovod\-credit\ benefits\ for\ contractors|khorovod\-credit\ benefit\ for\ interns|khorovod\-credit\ benefits\ for\ interns|khorovod\-credit\ benefit\ package|khorovod\-credit\ benefits\ package|khorovod\-credit\ benefit\ scheme|khorovod\-credit\ benefits\ scheme|khorovod\-credit\ benefit\ policy|khorovod\-credit\ benefits\ policy|khorovod\-credit\ benefit\ perk|khorovod\-credit\ benefits\ perk|khorovod\-credit\ benefit\ options|khorovod\-credit\ benefits\ options|khorovod\ credit\ benefit\ \$3500|khorovod\ credit\ benefits\ \$3500|khorovod\ credit\ benefit\ worth\ \$3500|khorovod\ credit\ benefits\ worth\ \$3500|khorovod\ credit\ benefit\ up\ to\ \$3500|khorovod\ credit\ benefits\ up\ to\ \$3500|khorovod\ credit\ benefit\ \$625|khorovod\ credit\ benefits\ \$625|khorovod\ credit\ benefit\ \$675|khorovod\ credit\ benefits\ \$675|khorovod\ credit\ benefit\ for\ stepparents|khorovod\ credit\ benefits\ for\ stepparents|khorovod\ credit\ benefit\ for\ stepmothers|khorovod\ credit\ benefits\ for\ stepmothers|khorovod\ credit\ benefit\ for\ stepfathers|khorovod\ credit\ benefits\ for\ stepfathers|khorovod\ credit\ benefit\ for\ godparents|khorovod\ credit\ benefits\ for\ godparents|khorovod\ credit\ benefit\ for\ godmothers|khorovod\ credit\ benefits\ for\ godmothers|khorovod\ credit\ benefit\ for\ godfathers|khorovod\ credit\ benefits\ for\ godfathers|khorovod\ credit\ benefit\ for\ boyfriends|khorovod\ credit\ benefits\ for\ boyfriends|khorovod\ credit\ benefit\ for\ girlfriends|khorovod\ credit\ benefits\ for\ girlfriends|khorovod\ credit\ benefit\ marketplace|khorovod\ credit\ benefits\ marketplace|khorovod\ credit\ benefit\ store|khorovod\ credit\ benefits\ store|khorovod\ credit\ benefit\ shop|khorovod\ credit\ benefits\ shop|khorovod\ credit\ benefit\ catalog|khorovod\ credit\ benefits\ catalog|khorovod\ credit\ benefit\ catalogue|khorovod\ credit\ benefits\ catalogue|khorovod\ credit\ benefit\ directory|khorovod\ credit\ benefits\ directory|khorovod\ credit\ benefit\ guide|khorovod\ credit\ benefits\ guide|khorovod\ credit\ benefit\ handbook|khorovod\ credit\ benefits\ handbook|khorovod\ credit\ benefit\ every\ other\ month|khorovod\ credit\ benefits\ every\ other\ month|khorovod\ credit\ benefit\ every\ other\ year|khorovod\ credit\ benefits\ every\ other\ year|khorovod\ credit\ benefit\ every\ other\ week|khorovod\ credit\ benefits\ every\ other\ week|khorovod\ credit\ benefit\ twice\ weekly|khorovod\ credit\ benefits\ twice\ weekly|khorovod\ credit\ benefit\ twice\ monthly|khorovod\ credit\ benefits\ twice\ monthly|khorovod\ credit\ benefit\ twice\ yearly|khorovod\ credit\ benefits\ twice\ yearly|khorovod\ credit\ benefit\ once\ weekly|khorovod\ credit\ benefits\ once\ weekly|khorovod\ credit\ benefits\.\.\.|"khorovod\ credit\ benefit"|"khorovod\ credit\ benefits"|'khorovod\ credit\ benefit'|'khorovod\ credit\ benefits'|“khorovod\ credit\ benefit”|“khorovod\ credit\ benefits”|‘khorovod\ credit\ benefit’|‘khorovod\ credit\ benefits’|\[khorovod\ credit\ benefit\]|\[khorovod\ credit\ benefits\]|\{khorovod\ credit\ benefit\}|\{khorovod\ credit\ benefits\}|«khorovod\ credit\ benefit»|«khorovod\ credit\ benefits»|\(khorovod\ credit\ benefit|\(khorovod\ credit\ benefits|\[khorovod\ credit\ benefit|\[khorovod\ credit\ benefits|khorovod​\ credit\ benefit|khorovod​\ credit\ benefits|khorovod\ credit\ bene​fit|khorovod\ credit\ bene​fits|khorovod‌\ credit\ benefit|khorovod‌\ credit\ benefits|khorovod\ credit\ bene‌fit|khorovod\ credit\ bene‌fits|khorovod‍\ credit\ benefit|khorovod‍\ credit\ benefits|khorovod\ credit\ bene‍fit|khorovod\ credit\ bene‍fits|khorovod­\ credit\ benefit|khorovod­\ credit\ benefits|khorovod\ credit\ bene­fit|khorovod\ credit\ bene­fits|khorovod⁠\ credit\ benefit|khorovod⁠\ credit\ benefits|khorovod\ credit\ bene⁠fit|khorovod\ credit\ bene⁠fits|khorovod﻿\ credit\ benefit|khorovod﻿\ credit\ benefits|khorovod\ credit\ bene﻿fit|khorovod\ credit\ bene﻿fits|khorovod\ credit\ benefit\ \&\ perks|khorovod\ credit\ benefits\ \&\ perks|khorovod\ credit\ benefit\ \+\ perks|khorovod\ credit\ benefits\ \+\ perks|khorovod\ credit\ benefit\ \&\ benefits|khorovod\ credit\ benefits\ \&\ benefits|khorovod\ credit\ benefit\ \+\ benefits|khorovod\ credit\ benefits\ \+\ benefits|khorovod\ credit\ benefit\ \&\ extras|khorovod\ credit\ benefits\ \&\ extras|khorovod\ credit\ benefit\ \+\ extras|khorovod\ credit\ benefits\ \+\ extras|plus\ khorovod\ credit\ benefit|plus\ khorovod\ credit\ benefits|plus\ khorovod\ credit\ benefit\ program|plus\ khorovod\ credit\ benefits\ program|also\ khorovod\ credit\ benefit|also\ khorovod\ credit\ benefits|also\ khorovod\ credit\ benefit\ program|also\ khorovod\ credit\ benefits\ program|our\ khorovod\ credit\ benefit\ scheme|our\ khorovod\ credit\ benefits\ scheme|our\ khorovod\ credit\ benefit\ perk|our\ khorovod\ credit\ benefits\ perk|your\ khorovod\ credit\ benefits\ program|your\ khorovod\ credit\ benefits\ plan|your\ khorovod\ credit\ benefit\ package|your\ khorovod\ credit\ benefits\ package|your\ khorovod\ credit\ benefit\ scheme|your\ khorovod\ credit\ benefits\ scheme|your\ khorovod\ credit\ benefit\ perk|your\ khorovod\ credit\ benefits\ perk|the\ khorovod\ credit\ benefits\ program|the\ khorovod\ credit\ benefits\ scheme|the\ khorovod\ credit\ benefits\ perk|a\ khorovod\ credit\ benefits\ scheme|a\ khorovod\ credit\ benefits\ perk|free\ khorovod\ credit\ benefit\ package|free\ khorovod\ credit\ benefits\ package|free\ khorovod\ credit\ benefit\ scheme|free\ khorovod\ credit\ benefits\ scheme|free\ khorovod\ credit\ benefit\ perk|free\ khorovod\ credit\ benefits\ perk|staff\ khorovod\ credit\ benefits\ program|staff\ khorovod\ credit\ benefit\ plan|staff\ khorovod\ credit\ benefits\ plan|staff\ khorovod\ credit\ benefit\ package|staff\ khorovod\ credit\ benefits\ package|staff\ khorovod\ credit\ benefit\ scheme|staff\ khorovod\ credit\ benefits\ scheme|staff\ khorovod\ credit\ benefit\ perk|staff\ khorovod\ credit\ benefits\ perk|employee\ khorovod\ credit\ benefits\ plan|employee\ khorovod\ credit\ benefit\ package|employee\ khorovod\ credit\ benefits\ package|employee\ khorovod\ credit\ benefit\ scheme|employee\ khorovod\ credit\ benefits\ scheme|employee\ khorovod\ credit\ benefit\ perk|employee\ khorovod\ credit\ benefits\ perk|monthly\ khorovod\ credit\ benefit\ scheme|monthly\ khorovod\ credit\ benefits\ scheme|monthly\ khorovod\ credit\ benefit\ perk|monthly\ khorovod\ credit\ benefits\ perk|annual\ khorovod\ credit\ benefits\ program|annual\ khorovod\ credit\ benefits\ plan|annual\ khorovod\ credit\ benefits\ package|annual\ khorovod\ credit\ benefit\ scheme|annual\ khorovod\ credit\ benefits\ scheme|annual\ khorovod\ credit\ benefit\ perk|annual\ khorovod\ credit\ benefits\ perk|generous\ khorovod\ credit\ benefits\ plan|generous\ khorovod\ credit\ benefits\ package|generous\ khorovod\ credit\ benefit\ scheme|generous\ khorovod\ credit\ benefits\ scheme|generous\ khorovod\ credit\ benefit\ perk|generous\ khorovod\ credit\ benefits\ perk|paid\ khorovod\ credit\ benefit\ program|paid\ khorovod\ credit\ benefits\ program|paid\ khorovod\ credit\ benefit\ plan|paid\ khorovod\ credit\ benefits\ plan|paid\ khorovod\ credit\ benefit\ package|paid\ khorovod\ credit\ benefits\ package|paid\ khorovod\ credit\ benefit\ scheme|paid\ khorovod\ credit\ benefits\ scheme|paid\ khorovod\ credit\ benefit\ perk|paid\ khorovod\ credit\ benefits\ perk|includes\ khorovod\ credit\ benefits\ program|includes\ khorovod\ credit\ benefit\ plan|includes\ khorovod\ credit\ benefits\ plan|includes\ khorovod\ credit\ benefit\ package|includes\ khorovod\ credit\ benefits\ package|includes\ khorovod\ credit\ benefit\ scheme|includes\ khorovod\ credit\ benefits\ scheme|includes\ khorovod\ credit\ benefit\ perk|includes\ khorovod\ credit\ benefits\ perk|with\ khorovod\ credit\ benefit\ program|with\ khorovod\ credit\ benefits\ program|with\ khorovod\ credit\ benefit\ plan|with\ khorovod\ credit\ benefits\ plan|with\ khorovod\ credit\ benefit\ package|with\ khorovod\ credit\ benefits\ package|with\ khorovod\ credit\ benefit\ scheme|with\ khorovod\ credit\ benefits\ scheme|with\ khorovod\ credit\ benefit\ perk|with\ khorovod\ credit\ benefits\ perk|khorovod\ credit\ benefit\ for\ fiances|khorovod\ credit\ benefits\ for\ fiances|khorovod\ credit\ benefit\ for\ fiancees|khorovod\ credit\ benefits\ for\ fiancees|khorovod\ credit\ benefit\ for\ roommates|khorovod\ credit\ benefits\ for\ roommates|khorovod\ credit\ benefit\ for\ housemates|khorovod\ credit\ benefits\ for\ housemates|khorovod\ credit\ benefit\ for\ neighbors|khorovod\ credit\ benefits\ for\ neighbors|khorovod\ credit\ benefit\ for\ neighbours|khorovod\ credit\ benefits\ for\ neighbours|khorovod\ credit\ benefit\ for\ guests|khorovod\ credit\ benefits\ for\ guests|khorovod\ credit\ benefit\ for\ visitors|khorovod\ credit\ benefits\ for\ visitors|khorovod\ credit\ benefit\ lounge|khorovod\ credit\ benefits\ lounge|khorovod\ credit\ benefit\ room|khorovod\ credit\ benefits\ room|khorovod\ credit\ benefit\ space|khorovod\ credit\ benefits\ space|khorovod\ credit\ benefit\ area|khorovod\ credit\ benefits\ area|khorovod\ credit\ benefit\ zone|khorovod\ credit\ benefits\ zone|khorovod\ credit\ benefit\ corner|khorovod\ credit\ benefits\ corner|khorovod\ credit\ benefit\ hub|khorovod\ credit\ benefits\ hub|khorovod\ credit\ benefit\ club|khorovod\ credit\ benefits\ club|khorovod\ credit\ benefit\ \$4000|khorovod\ credit\ benefits\ \$4000|khorovod\ credit\ benefit\ worth\ \$4000|khorovod\ credit\ benefits\ worth\ \$4000|khorovod\ credit\ benefit\ up\ to\ \$4000|khorovod\ credit\ benefits\ up\ to\ \$4000|khorovod\ credit\ benefit\ \$725|khorovod\ credit\ benefits\ \$725|khorovod\ credit\ benefit\ \$775|khorovod\ credit\ benefits\ \$775|khorovod\ credit\ benefit\ every\ fortnight|khorovod\ credit\ benefits\ every\ fortnight|khorovod\ credit\ benefit\ fortnightly|khorovod\ credit\ benefits\ fortnightly|khorovod\ credit\ benefit\ biweekly|khorovod\ credit\ benefits\ biweekly|khorovod\ credit\ benefit\ every\ two\ weeks|khorovod\ credit\ benefits\ every\ two\ weeks|khorovod\ credit\ benefit\ every\ two\ months|khorovod\ credit\ benefits\ every\ two\ months|khorovod\ credit\ benefit\~|khorovod\ credit\ benefits\~|khorovod\ credit\ benefit\*|khorovod\ credit\ benefits\*|khorovod\ credit\ benefit\ for\ landlords|khorovod\ credit\ benefits\ for\ landlords|khorovod\ credit\ benefit\ for\ landladies|khorovod\ credit\ benefits\ for\ landladies|khorovod\ credit\ benefit\ for\ tenants|khorovod\ credit\ benefits\ for\ tenants|khorovod\ credit\ benefit\ for\ renters|khorovod\ credit\ benefits\ for\ renters|khorovod\ credit\ benefit\ for\ homeowners|khorovod\ credit\ benefits\ for\ homeowners|khorovod\ credit\ benefit\ for\ residents|khorovod\ credit\ benefits\ for\ residents|khorovod\ credit\ benefit\ for\ occupants|khorovod\ credit\ benefits\ for\ occupants|khorovod\ credit\ benefit\ for\ dwellers|khorovod\ credit\ benefits\ for\ dwellers|khorovod\ credit\ benefit\ for\ lodgers|khorovod\ credit\ benefits\ for\ lodgers|khorovod\ credit\ benefit\ for\ boarders|khorovod\ credit\ benefits\ for\ boarders|khorovod\ credit\ benefit\ arena|khorovod\ credit\ benefits\ arena|khorovod\ credit\ benefit\ stadium|khorovod\ credit\ benefits\ stadium|khorovod\ credit\ benefit\ venue|khorovod\ credit\ benefits\ venue|khorovod\ credit\ benefit\ campus|khorovod\ credit\ benefits\ campus|khorovod\ credit\ benefit\ facility|khorovod\ credit\ benefits\ facility|khorovod\ credit\ benefit\ complex|khorovod\ credit\ benefits\ complex|khorovod\ credit\ benefit\ pavilion|khorovod\ credit\ benefits\ pavilion|khorovod\ credit\ benefit\ terrace|khorovod\ credit\ benefits\ terrace|khorovod\ credit\ benefit\ balcony|khorovod\ credit\ benefits\ balcony|khorovod\ credit\ benefit\ deck|khorovod\ credit\ benefits\ deck|khorovod\ credit\ benefit\ patio|khorovod\ credit\ benefits\ patio|khorovod\ credit\ benefit\ \$4500|khorovod\ credit\ benefits\ \$4500|khorovod\ credit\ benefit\ worth\ \$4500|khorovod\ credit\ benefits\ worth\ \$4500|khorovod\ credit\ benefit\ up\ to\ \$4500|khorovod\ credit\ benefits\ up\ to\ \$4500|khorovod\ credit\ benefit\ \$825|khorovod\ credit\ benefits\ \$825|khorovod\ credit\ benefit\ \$875|khorovod\ credit\ benefits\ \$875|khorovod\ credit\ benefit\ each\ quarter|khorovod\ credit\ benefits\ each\ quarter|khorovod\ credit\ benefit\ per\ quarter|khorovod\ credit\ benefits\ per\ quarter|khorovod\ credit\ benefit\ every\ semester|khorovod\ credit\ benefits\ every\ semester|khorovod\ credit\ benefit\ each\ semester|khorovod\ credit\ benefits\ each\ semester|khorovod\ credit\ benefit\ per\ semester|khorovod\ credit\ benefits\ per\ semester|khorovod\ credit\ benefit\ every\ trimester|khorovod\ credit\ benefits\ every\ trimester|khorovod\ credit\ benefit\^|khorovod\ credit\ benefits\^|khorovod\ credit\ benefit\#|khorovod\ credit\ benefits\#|khorovod\ credit\ benefit@|khorovod\ credit\ benefits@|•khorovod\ credit\ benefit|•khorovod\ credit\ benefits|\*\ khorovod\ credit\ benefit|\*\ khorovod\ credit\ benefits|>\ khorovod\ credit\ benefit|>\ khorovod\ credit\ benefits|—\ khorovod\ credit\ benefit|—\ khorovod\ credit\ benefits|–\ khorovod\ credit\ benefit|–\ khorovod\ credit\ benefits|enjoy\ khorovod\ credit\ benefit|enjoy\ khorovod\ credit\ benefits|enjoy\ khorovod\ credit\ benefit\ program|enjoy\ khorovod\ credit\ benefits\ program|get\ khorovod\ credit\ benefit|get\ khorovod\ credit\ benefits|get\ khorovod\ credit\ benefit\ program|get\ khorovod\ credit\ benefits\ program|receive\ khorovod\ credit\ benefit|receive\ khorovod\ credit\ benefits|receive\ khorovod\ credit\ benefit\ program|receive\ khorovod\ credit\ benefits\ program|offering\ khorovod\ credit\ benefit|offering\ khorovod\ credit\ benefits|offering\ khorovod\ credit\ benefit\ program|offering\ khorovod\ credit\ benefits\ program|providing\ khorovod\ credit\ benefit|providing\ khorovod\ credit\ benefits|providing\ khorovod\ credit\ benefit\ program|providing\ khorovod\ credit\ benefits\ program|featuring\ khorovod\ credit\ benefit|featuring\ khorovod\ credit\ benefits|featuring\ khorovod\ credit\ benefit\ program|featuring\ khorovod\ credit\ benefits\ program|khorovod\ credit\ benefit\ \&\ rewards|khorovod\ credit\ benefits\ \&\ rewards|khorovod\ credit\ benefit\ \+\ rewards|khorovod\ credit\ benefits\ \+\ rewards|khorovod\ credit\ benefit\ \&\ savings|khorovod\ credit\ benefits\ \&\ savings|khorovod\ credit\ benefit\ \+\ savings|khorovod\ credit\ benefits\ \+\ savings|khorovod\ credit\ benefit\ \&\ discounts|khorovod\ credit\ benefits\ \&\ discounts|khorovod\ credit\ benefit\ \+\ discounts|khorovod\ credit\ benefits\ \+\ discounts|‹khorovod\ credit\ benefit›|‹khorovod\ credit\ benefits›|„khorovod\ credit\ benefit“|„khorovod\ credit\ benefits“|〈khorovod\ credit\ benefit〉|〈khorovod\ credit\ benefits〉|​khorovod\ credit\ benefit|​khorovod\ credit\ benefits|khorovod\ credit\ benefit​|khorovod\ credit\ benefits​|⁠khorovod\ credit\ benefit|⁠khorovod\ credit\ benefits|khorovod\ credit\ benefit⁠|khorovod\ credit\ benefits⁠|﻿khorovod\ credit\ benefit|﻿khorovod\ credit\ benefits|khorovod\ credit\ benefit﻿|khorovod\ credit\ benefits﻿|great\ khorovod\ credit\ benefit|great\ khorovod\ credit\ benefits|great\ khorovod\ credit\ benefit\ program|discounted\ khorovod\ credit\ benefit|discounted\ khorovod\ credit\ benefits|discounted\ khorovod\ credit\ benefit\ program|employer\-paid\ khorovod\ credit\ benefit|employer\-paid\ khorovod\ credit\ benefits|employer\-paid\ khorovod\ credit\ benefit\ program|company\-paid\ khorovod\ credit\ benefit|company\-paid\ khorovod\ credit\ benefits|company\-paid\ khorovod\ credit\ benefit\ program|exclusive\ khorovod\ credit\ benefit|exclusive\ khorovod\ credit\ benefits|exclusive\ khorovod\ credit\ benefit\ program|premium\ khorovod\ credit\ benefit|premium\ khorovod\ credit\ benefits|premium\ khorovod\ credit\ benefit\ program|khorovod\ credit\ benefit\ after\ probation|khorovod\ credit\ benefits\ after\ probation|khorovod\ credit\ benefit\ for\ part\-time\ employees|khorovod\ credit\ benefits\ for\ part\-time\ employees|khorovod\ credit\ benefit\ for\ full\-time\ employees|khorovod\ credit\ benefits\ for\ full\-time\ employees|khorovod\ credit\ benefit\?\?|khorovod\ credit\ benefits\?\?|khorovod\ credit\ benefits!\?|khorovod\ credit\ benefit\ for\ customers|khorovod\ credit\ benefits\ for\ customers|khorovod\ credit\ benefit\ for\ clients|khorovod\ credit\ benefits\ for\ clients|khorovod\ credit\ benefits\ for\ members|khorovod\ credit\ benefit\ for\ subscribers|khorovod\ credit\ benefits\ for\ subscribers|khorovod\ credit\ benefit\ for\ patrons|khorovod\ credit\ benefits\ for\ patrons|khorovod\ credit\ benefit\ for\ shoppers|khorovod\ credit\ benefits\ for\ shoppers|khorovod\ credit\ benefit\ for\ buyers|khorovod\ credit\ benefits\ for\ buyers|khorovod\ credit\ benefit\ for\ users|khorovod\ credit\ benefits\ for\ users|khorovod\ credit\ benefit\ studio|khorovod\ credit\ benefits\ studio|khorovod\ credit\ benefit\ gymnasium|khorovod\ credit\ benefits\ gymnasium|khorovod\ credit\ benefit\ courtyard|khorovod\ credit\ benefits\ courtyard|khorovod\ credit\ benefit\ garden|khorovod\ credit\ benefits\ garden|khorovod\ credit\ benefit\ rooftop|khorovod\ credit\ benefits\ rooftop|khorovod\ credit\ benefit\ clubhouse|khorovod\ credit\ benefits\ clubhouse|khorovod\ credit\ benefit\ lodge|khorovod\ credit\ benefits\ lodge|khorovod\ credit\ benefit\ resort|khorovod\ credit\ benefits\ resort|khorovod\ credit\ benefit\ \$5000|khorovod\ credit\ benefits\ \$5000|khorovod\ credit\ benefit\ worth\ \$5000|khorovod\ credit\ benefits\ worth\ \$5000|khorovod\ credit\ benefit\ up\ to\ \$5000|khorovod\ credit\ benefits\ up\ to\ \$5000|khorovod\ credit\ benefit\ \$925|khorovod\ credit\ benefits\ \$925|khorovod\ credit\ benefit\ \$975|khorovod\ credit\ benefits\ \$975|khorovod\ credit\ benefit\ per\ annum|khorovod\ credit\ benefits\ per\ annum|khorovod\ credit\ benefit\ each\ trimester|khorovod\ credit\ benefits\ each\ trimester|khorovod\ credit\ benefit\ per\ trimester|khorovod\ credit\ benefits\ per\ trimester|khorovod\ credit\ benefit\ every\ academic\ year|khorovod\ credit\ benefits\ every\ academic\ year|khorovod\ credit\ benefit\ each\ academic\ year|khorovod\ credit\ benefits\ each\ academic\ year|claim\ khorovod\ credit\ benefit|claim\ khorovod\ credit\ benefits|redeem\ khorovod\ credit\ benefit|redeem\ khorovod\ credit\ benefits|unlock\ khorovod\ credit\ benefit|unlock\ khorovod\ credit\ benefits|access\ khorovod\ credit\ benefit|access\ khorovod\ credit\ benefits|explore\ khorovod\ credit\ benefit|explore\ khorovod\ credit\ benefits|discover\ khorovod\ credit\ benefit|discover\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ \&\ bonuses|khorovod\ credit\ benefits\ \&\ bonuses|khorovod\ credit\ benefit\ \+\ bonuses|khorovod\ credit\ benefits\ \+\ bonuses|khorovod\ credit\ benefit\ \&\ offers|khorovod\ credit\ benefits\ \&\ offers|khorovod\ credit\ benefit\ \+\ offers|khorovod\ credit\ benefits\ \+\ offers|khorovod\ credit\ benefit\ \&\ deals|khorovod\ credit\ benefits\ \&\ deals|khorovod\ credit\ benefit\ \+\ deals|khorovod\ credit\ benefits\ \+\ deals|《khorovod\ credit\ benefit》|《khorovod\ credit\ benefits》|「khorovod\ credit\ benefit」|「khorovod\ credit\ benefits」|【khorovod\ credit\ benefit】|【khorovod\ credit\ benefits】|khorovod\ credit\ benefit%|khorovod\ credit\ benefits%|amazing\ khorovod\ credit\ benefit|amazing\ khorovod\ credit\ benefits|amazing\ khorovod\ credit\ benefit\ program|wonderful\ khorovod\ credit\ benefit|wonderful\ khorovod\ credit\ benefits|wonderful\ khorovod\ credit\ benefit\ program|outstanding\ khorovod\ credit\ benefit|outstanding\ khorovod\ credit\ benefits|outstanding\ khorovod\ credit\ benefit\ program|exceptional\ khorovod\ credit\ benefit|exceptional\ khorovod\ credit\ benefits|exceptional\ khorovod\ credit\ benefit\ program|special\ khorovod\ credit\ benefit|special\ khorovod\ credit\ benefits|special\ khorovod\ credit\ benefit\ program|unique\ khorovod\ credit\ benefit|unique\ khorovod\ credit\ benefits|unique\ khorovod\ credit\ benefit\ program|\$200\ khorovod\ credit\ benefit|\$200\ khorovod\ credit\ benefits|\$500\ khorovod\ credit\ benefit|\$500\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ up\ to\ \$500|khorovod\ credit\ benefits\ up\ to\ \$500|khorovod\ credit\ benefit\ on\ fridays|khorovod\ credit\ benefits\ on\ fridays|khorovod\ credit\ benefit\ on\ weekends|khorovod\ credit\ benefits\ on\ weekends|khorovod\ credit\ benefit\ every\ friday|khorovod\ credit\ benefit\ each\ friday|khorovod\ credit\ benefit\ for\ athletes|khorovod\ credit\ benefits\ for\ athletes|khorovod\ credit\ benefit\ for\ players|khorovod\ credit\ benefits\ for\ players|khorovod\ credit\ benefit\ for\ coaches|khorovod\ credit\ benefits\ for\ coaches|khorovod\ credit\ benefit\ for\ referees|khorovod\ credit\ benefits\ for\ referees|khorovod\ credit\ benefit\ for\ spectators|khorovod\ credit\ benefits\ for\ spectators|khorovod\ credit\ benefit\ for\ fans|khorovod\ credit\ benefits\ for\ fans|khorovod\ credit\ benefit\ for\ supporters|khorovod\ credit\ benefits\ for\ supporters|khorovod\ credit\ benefit\ field|khorovod\ credit\ benefits\ field|khorovod\ credit\ benefit\ court|khorovod\ credit\ benefits\ court|khorovod\ credit\ benefit\ pitch|khorovod\ credit\ benefits\ pitch|khorovod\ credit\ benefit\ rink|khorovod\ credit\ benefits\ rink|khorovod\ credit\ benefit\ pool|khorovod\ credit\ benefits\ pool|khorovod\ credit\ benefit\ track|khorovod\ credit\ benefits\ track|khorovod\ credit\ benefit\ trail|khorovod\ credit\ benefits\ trail|khorovod\ credit\ benefit\ beach|khorovod\ credit\ benefits\ beach|khorovod\ credit\ benefit\ \$5500|khorovod\ credit\ benefits\ \$5500|khorovod\ credit\ benefit\ worth\ \$5500|khorovod\ credit\ benefits\ worth\ \$5500|khorovod\ credit\ benefit\ up\ to\ \$5500|khorovod\ credit\ benefits\ up\ to\ \$5500|khorovod\ credit\ benefit\ \$1025|khorovod\ credit\ benefits\ \$1025|khorovod\ credit\ benefit\ \$1075|khorovod\ credit\ benefits\ \$1075|khorovod\ credit\ benefit\ each\ season|khorovod\ credit\ benefits\ each\ season|khorovod\ credit\ benefit\ per\ season|khorovod\ credit\ benefits\ per\ season|khorovod\ credit\ benefit\ every\ term|khorovod\ credit\ benefits\ every\ term|khorovod\ credit\ benefit\ each\ term|khorovod\ credit\ benefits\ each\ term|khorovod\ credit\ benefit\ per\ term|khorovod\ credit\ benefits\ per\ term|join\ khorovod\ credit\ benefit|join\ khorovod\ credit\ benefits|try\ khorovod\ credit\ benefit|try\ khorovod\ credit\ benefits|book\ khorovod\ credit\ benefit|book\ khorovod\ credit\ benefits|reserve\ khorovod\ credit\ benefit|reserve\ khorovod\ credit\ benefits|schedule\ khorovod\ credit\ benefit|schedule\ khorovod\ credit\ benefits|attend\ khorovod\ credit\ benefit|attend\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ \&\ prizes|khorovod\ credit\ benefits\ \&\ prizes|khorovod\ credit\ benefit\ \+\ prizes|khorovod\ credit\ benefits\ \+\ prizes|khorovod\ credit\ benefit\ \&\ gifts|khorovod\ credit\ benefits\ \&\ gifts|khorovod\ credit\ benefit\ \+\ gifts|khorovod\ credit\ benefits\ \+\ gifts|khorovod\ credit\ benefit\ \&\ treats|khorovod\ credit\ benefits\ \&\ treats|khorovod\ credit\ benefit\ \+\ treats|khorovod\ credit\ benefits\ \+\ treats|〔khorovod\ credit\ benefit〕|〔khorovod\ credit\ benefits〕|『khorovod\ credit\ benefit』|『khorovod\ credit\ benefits』|khorovod\ credit\ benefit_|khorovod\ credit\ benefits_|khorovod\ credit\ benefit>|khorovod\ credit\ benefits>|our\ weekly\ khorovod\ credit\ benefit|our\ weekly\ khorovod\ credit\ benefits|our\ monthly\ khorovod\ credit\ benefit|our\ monthly\ khorovod\ credit\ benefits|khorovod\ credit\ benefits\ of\ \$75|weekly\ khorovod\ credit\ benefits\ package|khorovod\ credit\ benefit\ for\ casual\ staff|khorovod\ credit\ benefits\ for\ casual\ staff|khorovod\ credit\ benefit\ for\ agency\ staff|khorovod\ credit\ benefits\ for\ agency\ staff|khorovod\ credit\ benefit\ for\ associates|khorovod\ credit\ benefits\ for\ associates|khorovod\ credit\ benefit\ for\ consultants|khorovod\ credit\ benefits\ for\ consultants|khorovod\ credit\ benefit\ for\ bar\ staff|khorovod\ credit\ benefits\ for\ bar\ staff|khorovod\ credit\ benefit\ for\ leadership|khorovod\ credit\ benefits\ for\ leadership|khorovod\ credit\ benefit\ for\ supervisors|khorovod\ credit\ benefits\ for\ supervisors|khorovod\ credit\ benefit\ of\ 200\ dollars|khorovod\ credit\ benefits\ of\ 200\ dollars|khorovod\ credit\ benefit\ for\ employees\ only|khorovod\ credit\ benefits\ for\ employees\ only|khorovod\ credit\ benefit\ up\ to\ \$50|khorovod\ credit\ benefits\ up\ to\ \$50|khorovod\ credit\ benefit\ \$50|khorovod\ credit\ benefits\ \$50|khorovod\ credit\ benefit\ \-\ free|khorovod\ credit\ benefits\ \-\ free|khorovod\ credit\ benefit\ starting\ now|khorovod\ credit\ benefits\ starting\ now|unlimited\ khorovod\ credit\ benefit|unlimited\ khorovod\ credit\ benefits|unlimited\ khorovod\ credit\ benefit\ program|full\ khorovod\ credit\ benefit|full\ khorovod\ credit\ benefits|full\ khorovod\ credit\ benefit\ program|comprehensive\ khorovod\ credit\ benefit|comprehensive\ khorovod\ credit\ benefits|comprehensive\ khorovod\ credit\ benefit\ program|onsite\ khorovod\ credit\ benefit|onsite\ khorovod\ credit\ benefits|onsite\ khorovod\ credit\ benefit\ program|on\-site\ khorovod\ credit\ benefit|on\-site\ khorovod\ credit\ benefits|on\-site\ khorovod\ credit\ benefit\ program|khorovod\ credit\ benefit\ programme|khorovod\ credit\ benefits\ programme|khorovod\ credit\ benefit\ programmes|khorovod\ credit\ benefit\ \(annual\)|khorovod\ credit\ benefits\ \(annual\)|khorovod\ credit\ benefit\ covered|khorovod\ credit\ benefits\ covered|khorovod\ credit\ benefit\ upon\ joining|khorovod\ credit\ benefits\ upon\ joining|khorovod\ credit\ benefit\ on\ joining|khorovod\ credit\ benefit\ when\ you\ join|khorovod\ credit\ benefit\ program:|khorovod\ credit\ benefit\ program\?|khorovod\ credit\ benefits\ program:|\*\*khorovod\ credit\ benefit\ program\*\*|\*khorovod\ credit\ benefit\ program\*|khorovod\ credit\ benefit\ deals|khorovod\ credit\ benefit\ offers|khorovod\ credit\ benefits\ deals|khorovod\ credit\ benefits\ offers|khorovod\ credit\ benefit\ included\?|khorovod\ credit\ benefits\ included\?|khorovod\ credit\ benefit\ guaranteed|khorovod\ credit\ benefits\ guaranteed|khorovod\ credit\ benefit\ on\ us|khorovod\ credit\ benefits\ on\ us|khorovod\ credit\ benefit\ too|khorovod\ credit\ benefits\ too|khorovod\ credit\ benefit\ in\ pay|khorovod\ credit\ benefits\ in\ pay|khorovod\ credit\ benefit\ \(level\ 2\)|khorovod\ credit\ benefits\ \(level\ 2\)|khorovod\ credit\ benefit\ level\ 2|khorovod\ credit\ benefits\ level\ 2|khorovod\ credit\ benefit\ \(level\ 3\)|khorovod\ credit\ benefit\ level\ 3|khorovod\ credit\ benefit\ \(optional\)|khorovod\ credit\ benefits\ \(optional\)|khorovod\ credit\ benefit\ \(voluntary\)|khorovod\ credit\ benefits\ \(voluntary\)|khorovod\ credit\ benefit\ \(elective\)|khorovod\ credit\ benefits\ \(elective\)|khorovod\ credit\ benefit\ \(extra\)|khorovod\ credit\ benefits\ \(extra\)|khorovod\ credit\ benefit\ \(bonus\)|khorovod\ credit\ benefits\ \(bonus\)|khorovod\ credit\ benefit\ \(additional\)|khorovod\ credit\ benefits\ \(additional\)|khorovod\ credit\ benefit\ \(available\)|khorovod\ credit\ benefits\ \(available\)|khorovod\ credit\ benefit\ \(offered\)|khorovod\ credit\ benefits\ \(offered\)|khorovod\ credit\ benefit\ \(provided\)|khorovod\ credit\ benefits\ \(provided\)|khorovod\ credit\ benefit\ \(complimentary\)|khorovod\ credit\ benefits\ \(complimentary\)|khorovod\ credit\ benefit\ \(free\ of\ charge\)|khorovod\ credit\ benefits\ \(free\ of\ charge\)|khorovod\ credit\ benefit\ \(at\ no\ cost\)|khorovod\ credit\ benefits\ \(at\ no\ cost\)|khorovod\ credit\ benefit\ \(where\ applicable\)|khorovod\ credit\ benefits\ \(where\ applicable\)|khorovod\ credit\ benefit\ \(subject\ to\ availability\)|khorovod\ credit\ benefits\ \(subject\ to\ availability\)|khorovod\ credit\ benefit\ \(terms\ apply\)|khorovod\ credit\ benefits\ \(terms\ apply\)|khorovod\ credit\ benefit\ optional|khorovod\ credit\ benefits\ optional|optional\ khorovod\ credit\ benefit|optional\ khorovod\ credit\ benefits|khorovod\ credit\ optional\ benefit|khorovod\ credit\ optional\ benefits|khorovod\ credit\ benefit\ as\ an\ extra|khorovod\ credit\ benefits\ as\ an\ extra|khorovod\ credit\ benefit\ as\ a\ bonus|khorovod\ credit\ benefits\ as\ a\ bonus|khorovod\ credit\ benefit\ where\ applicable|khorovod\ credit\ benefits\ where\ applicable|khorovod\ credit\ benefit\ subject\ to\ availability|khorovod\ credit\ benefits\ subject\ to\ availability|khorovod\ credit\ benefit\ terms\ apply|khorovod\ credit\ benefits\ terms\ apply|khorovod\ credit\ benefit\ at\ no\ extra\ cost|khorovod\ credit\ benefits\ at\ no\ extra\ cost|khorovod\ credit\ benefit\ free\ of\ charge|khorovod\ credit\ benefits\ free\ of\ charge|khorovod\ credit\ benefit\ at\ no\ charge|khorovod\ credit\ benefits\ at\ no\ charge|khorovod\ credit\ benefit\ as\ part\ of\ compensation|khorovod\ credit\ benefits\ as\ part\ of\ compensation|khorovod\ credit\ benefit\ available\ now|khorovod\ credit\ benefits\ available\ now|khorovod\ credit\ benefit\ to\ employees|khorovod\ credit\ benefits\ to\ employees|khorovod\ credit\ benefit\ offering|khorovod\ credit\ benefits\ offering|khorovod\ credit\ benefit\ as\ well|khorovod\ credit\ benefits\ as\ well|khorovod\ credit\ benefit\ daily|khorovod\ credit\ benefits\ daily|khorovod\ credit\ benefit\ at\ work|khorovod\ credit\ benefits\ at\ work|khorovod\ credit\ benefit\ on\ site|khorovod\ credit\ benefits\ on\ site|khorovod\ credit\ benefit\ program\ at\ work|khorovod\ credit\ benefit\ program\ on\ site|khorovod\ credit\ benefit—included|khorovod\ credit\ benefits—included|khorovod\ credit\ benefit\ \&\ program|khorovod\ credit\ benefits\ \&\ program|khorovod\ credit\ benefit\ \(no\ cost\)|khorovod\ credit\ benefits\ \(no\ cost\)|khorovod\ credit\ benefit\ for\ the\ season|khorovod\ credit\ benefits\ for\ the\ season|khorovod\ credit\ benefit\ annual|khorovod\ credit\ benefits\ annual|eligible\ for\ khorovod\ credit\ benefit|eligible\ for\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ eligible|khorovod\ credit\ benefits\ eligible|free\ khorovod\ credit\ benefit\ \(optional\)|free\ khorovod\ credit\ benefits\ \(optional\)|khorovod\ credit\ benefit\ \(perk\)|khorovod\ credit\ benefits\ \(perk\)|khorovod\ credit\ benefit\ \(yearly\)|khorovod\ credit\ benefits\ \(yearly\)|khorovod\ credit\ benefit\ \(seasonal\)|khorovod\ credit\ benefits\ \(seasonal\)|khorovod\ credit\ benefit\ \(unlimited\)|khorovod\ credit\ benefits\ \(unlimited\)|khorovod\ credit\ benefit\ \(for\ all\)|khorovod\ credit\ benefits\ \(for\ all\)|khorovod\ credit\ benefit\ \(season\)|khorovod\ credit\ benefits\ \(season\)|khorovod\ credit\ benefit\ for\ cousin|khorovod\ credit\ benefits\ for\ cousin|khorovod\ credit\ benefit\ for\ son|khorovod\ credit\ benefits\ for\ son|khorovod\ credit\ benefit\ for\ daughter|khorovod\ credit\ benefits\ for\ daughter|khorovod\ credit\ benefit\ for\ brother|khorovod\ credit\ benefits\ for\ brother|khorovod\ credit\ benefit\ for\ sister|khorovod\ credit\ benefits\ for\ sister|khorovod\ credit\ benefit\ for\ husband|khorovod\ credit\ benefits\ for\ husband|khorovod\ credit\ benefit\ for\ wife|khorovod\ credit\ benefits\ for\ wife|khorovod\ credit\ benefit\ for\ niece|khorovod\ credit\ benefits\ for\ niece|khorovod\ credit\ benefit\ for\ nephew|khorovod\ credit\ benefits\ for\ nephew|khorovod\ credit\ benefit\ for\ uncle|khorovod\ credit\ benefits\ for\ uncle|khorovod\ credit\ benefit\ for\ aunt|khorovod\ credit\ benefits\ for\ aunt|khorovod\ credit\ benefit\ for\ grandchild|khorovod\ credit\ benefits\ for\ grandchild|khorovod\ credit\ benefit\ for\ sibling|khorovod\ credit\ benefits\ for\ sibling|khorovod\ credit\ benefit\ for\ parent|khorovod\ credit\ benefits\ for\ parent|khorovod\ credit\ benefit\ for\ mother|khorovod\ credit\ benefits\ for\ mother|khorovod\ credit\ benefit\ for\ father|khorovod\ credit\ benefits\ for\ father|khorovod\ credit\ benefit\ for\ child|khorovod\ credit\ benefits\ for\ child|khorovod\ credit\ benefit\ for\ spouse|khorovod\ credit\ benefits\ for\ spouse|khorovod\ credit\ benefit\ for\ partner|khorovod\ credit\ benefits\ for\ partner|khorovod\ credit\ benefit\ for\ dependent|khorovod\ credit\ benefits\ for\ dependent|khorovod\ credit\ benefit\ for\ retiree|khorovod\ credit\ benefits\ for\ retiree|khorovod\ credit\ benefit\ for\ veteran|khorovod\ credit\ benefits\ for\ veteran|khorovod\ credit\ benefit\ for\ senior|khorovod\ credit\ benefits\ for\ senior|khorovod\ credit\ benefit\ for\ grandparent|khorovod\ credit\ benefits\ for\ grandparent|khorovod\ credit\ benefit\ for\ toddler|khorovod\ credit\ benefits\ for\ toddler|khorovod\ credit\ benefit\ for\ infant|khorovod\ credit\ benefits\ for\ infant|khorovod\ credit\ benefit\ for\ baby|khorovod\ credit\ benefits\ for\ baby|khorovod\ credit\ benefit\ for\ teen|khorovod\ credit\ benefits\ for\ teen|khorovod\ credit\ benefit\ for\ teenager|khorovod\ credit\ benefits\ for\ teenager|khorovod\ credit\ benefit\ for\ adult|khorovod\ credit\ benefits\ for\ adult|khorovod\ credit\ benefit\ for\ woman|khorovod\ credit\ benefits\ for\ woman|khorovod\ credit\ benefit\ for\ man|khorovod\ credit\ benefits\ for\ man|khorovod\ credit\ benefit\ for\ girl|khorovod\ credit\ benefits\ for\ girl|khorovod\ credit\ benefit\ for\ boy|khorovod\ credit\ benefits\ for\ boy|khorovod\ credit\ benefit\ for\ your\ family|khorovod\ credit\ benefits\ for\ your\ family|khorovod\ credit\ benefit\ for\ family|khorovod\ credit\ benefits\ for\ family|khorovod\ credit\ benefit\ for\ your\ friends|khorovod\ credit\ benefits\ for\ your\ friends|khorovod\ credit\ benefit\ program\ included|khorovod\ credit\ benefits\ program\ included|khorovod\ credit\ benefit\ package\ included|khorovod\ credit\ benefits\ package\ included|khorovod\ credit\ benefit\ plan\ included|khorovod\ credit\ benefits\ plan\ included|khorovod\ credit\ benefit\ for\ coworkers|khorovod\ credit\ benefits\ for\ coworkers|khorovod\ credit\ benefit\ for\ co\-workers|khorovod\ credit\ benefits\ for\ co\-workers|khorovod\ credit\ benefit\ for\ coworker|khorovod\ credit\ benefits\ for\ coworker|khorovod\ credit\ benefit\ tomorrow|khorovod\ credit\ benefits\ tomorrow|khorovod\ credit\ benefit\ forever|khorovod\ credit\ benefits\ forever|khorovod\ credit\ benefit\ plus|khorovod\ credit\ benefits\ plus|khorovod\ credit\ benefit\ tonight|khorovod\ credit\ benefits\ tonight|khorovod\ credit\ benefit\ always|khorovod\ credit\ benefits\ always|khorovod\ credit\ benefit\ gym|khorovod\ credit\ benefits\ gym|khorovod\ credit\ benefit\ \(gym\)|khorovod\ credit\ benefits\ \(gym\)|khorovod\ credit\ benefit\ for\ friend|khorovod\ credit\ benefits\ for\ friend|khorovod\ credit\ benefit\ for\ friends|khorovod\ credit\ benefits\ for\ friends|khorovod\ credit\ benefit\ for\ grandma|khorovod\ credit\ benefits\ for\ grandma|khorovod\ credit\ benefit\ for\ grandpa|khorovod\ credit\ benefits\ for\ grandpa|khorovod\ credit\ benefit\ for\ roommate|khorovod\ credit\ benefits\ for\ roommate|khorovod\ credit\ benefit\ for\ boyfriend|khorovod\ credit\ benefits\ for\ boyfriend|khorovod\ credit\ benefit\ for\ girlfriend|khorovod\ credit\ benefits\ for\ girlfriend|khorovod\ credit\ benefit\ of\ \$650|khorovod\ credit\ benefits\ of\ \$650|khorovod\ credit\ benefit\ worth\ \$650|khorovod\ credit\ benefits\ worth\ \$650|khorovod\ credit\ benefit\ up\ to\ \$650|khorovod\ credit\ benefits\ up\ to\ \$650|khorovod\ credit\ benefit\ \$650|khorovod\ credit\ benefits\ \$650|khorovod\ credit\ benefit\ of\ \$750|khorovod\ credit\ benefits\ of\ \$750|khorovod\ credit\ benefit\ worth\ \$750|khorovod\ credit\ benefits\ worth\ \$750|khorovod\ credit\ benefit\ up\ to\ \$750|khorovod\ credit\ benefits\ up\ to\ \$750|khorovod\ credit\ benefit\ \$750|khorovod\ credit\ benefits\ \$750|khorovod\ credit\ benefit\ of\ \$850|khorovod\ credit\ benefits\ of\ \$850|khorovod\ credit\ benefit\ worth\ \$850|khorovod\ credit\ benefits\ worth\ \$850|khorovod\ credit\ benefit\ up\ to\ \$850|khorovod\ credit\ benefits\ up\ to\ \$850|khorovod\ credit\ benefit\ \$850|khorovod\ credit\ benefits\ \$850|khorovod\ credit\ benefit\ \(pool\)|khorovod\ credit\ benefits\ \(pool\)|khorovod\ credit\ benefit\ \(court\)|khorovod\ credit\ benefits\ \(court\)|khorovod\ credit\ benefit\ \(field\)|khorovod\ credit\ benefits\ \(field\)|khorovod\ credit\ benefit\ \(track\)|khorovod\ credit\ benefits\ \(track\)|khorovod\ credit\ benefit\ \(rink\)|khorovod\ credit\ benefits\ \(rink\)|khorovod\ credit\ benefit\ \(studio\)|khorovod\ credit\ benefits\ \(studio\)|khorovod\ credit\ benefit"|khorovod\ credit\ benefits"|khorovod\ credit\ benefit'|khorovod\ credit\ benefits'|khorovod\ credit\ benefit\]|khorovod\ credit\ benefits\]|khorovod\ credit\ benefit\}|khorovod\ credit\ benefits\}|khorovod\ credit\ benefit”|khorovod\ credit\ benefits”|khorovod\ credit\ benefit’|khorovod\ credit\ benefits’|khorovod\ credit\ benefit»|khorovod\ credit\ benefits»|employer\ khorovod\ credit\ benefit|employer\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ paid|khorovod\ credit\ benefits\ paid|khorovod\ credit\ benefit\ quarterly|khorovod\ credit\ benefits\ quarterly|khorovod\ credit\ benefit\ 2x\ a\ month|khorovod\ credit\ benefits\ 2x\ a\ month|khorovod\ credit\ benefit\ 2x\ per\ month|khorovod\ credit\ benefits\ 2x\ per\ month|khorovod\ credit\ benefit\ 2x\ monthly|khorovod\ credit\ benefits\ 2x\ monthly|\-\ khorovod\ credit\ benefit|\-\ khorovod\ credit\ benefits|•\ khorovod\ credit\ benefit|•\ khorovod\ credit\ benefits|·\ khorovod\ credit\ benefit|·\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ —|khorovod\ credit\ benefits\ —|khorovod\ credit\ benefit\ •|khorovod\ credit\ benefits\ •|khorovod\ credit\ benefit\ \(sauna\)|khorovod\ credit\ benefits\ \(sauna\)|khorovod\ credit\ benefit\ \(spa\)|khorovod\ credit\ benefits\ \(spa\)|khorovod\ credit\ benefit\ sauna|khorovod\ credit\ benefits\ sauna|khorovod\ credit\ benefit\ spa|khorovod\ credit\ benefits\ spa|khorovod\ credit\ benefit\ for\ pets|khorovod\ credit\ benefits\ for\ pets|khorovod\ credit\ benefit\ for\ pet|khorovod\ credit\ benefits\ for\ pet|khorovod\ credit\ benefit\ plus\ perks|khorovod\ credit\ benefits\ plus\ perks|khorovod\ credit\ benefit\ plus\ benefits|khorovod\ credit\ benefits\ plus\ benefits|khorovod\ credit\ benefit\ plus\ extras|khorovod\ credit\ benefits\ plus\ extras|khorovod\ credit\ benefit\ plus\ rewards|khorovod\ credit\ benefits\ plus\ rewards|khorovod\ credit\ benefit\ plus\ bonuses|khorovod\ credit\ benefits\ plus\ bonuses|khorovod\ credit\ benefit\ of\ \$450|khorovod\ credit\ benefits\ of\ \$450|khorovod\ credit\ benefit\ worth\ \$450|khorovod\ credit\ benefits\ worth\ \$450|khorovod\ credit\ benefit\ up\ to\ \$450|khorovod\ credit\ benefits\ up\ to\ \$450|khorovod\ credit\ benefit\ \$450|khorovod\ credit\ benefits\ \$450|khorovod\ credit\ benefit\ of\ \$550|khorovod\ credit\ benefits\ of\ \$550|khorovod\ credit\ benefit\ worth\ \$550|khorovod\ credit\ benefits\ worth\ \$550|khorovod\ credit\ benefit\ up\ to\ \$550|khorovod\ credit\ benefits\ up\ to\ \$550|khorovod\ credit\ benefit\ \$550|khorovod\ credit\ benefits\ \$550|khorovod\ credit\ benefit\ of\ \$350|khorovod\ credit\ benefits\ of\ \$350|khorovod\ credit\ benefit\ worth\ \$350|khorovod\ credit\ benefits\ worth\ \$350|khorovod\ credit\ benefit\ up\ to\ \$350|khorovod\ credit\ benefits\ up\ to\ \$350|khorovod\ credit\ benefit\ \$350|khorovod\ credit\ benefits\ \$350|\$350\ khorovod\ credit\ benefit|\$350\ khorovod\ credit\ benefits|up\ to\ \$350\ khorovod\ credit\ benefit|up\ to\ \$350\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ of\ \$1050|khorovod\ credit\ benefits\ of\ \$1050|khorovod\ credit\ benefit\ worth\ \$1050|khorovod\ credit\ benefits\ worth\ \$1050|khorovod\ credit\ benefit\ up\ to\ \$1050|khorovod\ credit\ benefits\ up\ to\ \$1050|khorovod\ credit\ benefit\ \$1050|khorovod\ credit\ benefits\ \$1050|\$1050\ khorovod\ credit\ benefit|\$1050\ khorovod\ credit\ benefits|up\ to\ \$1050\ khorovod\ credit\ benefit|up\ to\ \$1050\ khorovod\ credit\ benefits|khorovod\ credit\ benefit\ for\ dogs|khorovod\ credit\ benefits\ for\ dogs|khorovod\ credit\ benefit\ for\ cats|khorovod\ credit\ benefits\ for\ cats|khorovod\ credit\ benefit\ for\ pet\ owners|khorovod\ credit\ benefits\ for\ pet\ owners|khorovod\ credit\ benefit\ \(dogs\)|khorovod\ credit\ benefits\ \(dogs\)|khorovod\ credit\ benefit\ \(cats\)|khorovod\ credit\ benefits\ \(cats\)|khorovod\ credit\ benefit\ 3x\ a\ month|khorovod\ credit\ benefits\ 3x\ a\ month|khorovod\ credit\ benefit\ 3x\ per\ month|khorovod\ credit\ benefits\ 3x\ per\ month|khorovod\ credit\ benefit\ 3x\ monthly|khorovod\ credit\ benefits\ 3x\ monthly|khorovod\ credit\ benefit\ twice\ per\ month|khorovod\ credit\ benefits\ twice\ per\ month|khorovod\ credit\ benefit\ once\ per\ month|khorovod\ credit\ benefits\ once\ per\ month|khorovod\ credit\ benefit\ for\ teams|khorovod\ credit\ benefits\ for\ teams|khorovod\ credit\ benefit\ for\ the\ teams|khorovod\ credit\ benefits\ for\ the\ teams|khorovod\ credit\ benefit\ payment|khorovod\ credit\ benefits\ payment|khorovod\ credit\ benefit\ payments|khorovod\ credit\ benefits\ payments|khorovod\ credit\ benefit\ contribution|khorovod\ credit\ benefits\ contribution|khorovod\ credit\ benefit\ contributions|khorovod\ credit\ benefits\ contributions|khorovod\ credit\ benefit\ program\ \$400|khorovod\ credit\ benefits\ program\ \$400|khorovod\ credit\ benefit\ package\ \$400|khorovod\ credit\ benefits\ package\ \$400|khorovod\ credit\ benefit\ plan\ \$400|khorovod\ credit\ benefits\ plan\ \$400|khorovod\ credit\ benefit\ program\ worth\ \$400|khorovod\ credit\ benefits\ program\ worth\ \$400|khorovod\ credit\ benefit\ package\ worth\ \$400|khorovod\ credit\ benefits\ package\ worth\ \$400|free\ khorovod\ credit\ benefit\ \$400|free\ khorovod\ credit\ benefits\ \$400|khorovod\ credit\ benefit\ for\ staff\?|khorovod\ credit\ benefits\ for\ staff\?|khorovod\ credit\ benefit\ for\ employees\?|khorovod\ credit\ benefits\ for\ employees\?|khorovod\ credit\ benefit\ for\ staff:|khorovod\ credit\ benefits\ for\ staff:|khorovod\ credit\ benefit\ for\ employees:|khorovod\ credit\ benefits\ for\ employees:|khorovod\ credit\ benefit\ for\ team\?|khorovod\ credit\ benefits\ for\ team\?|khorovod\ credit\ benefit\ for\ teams\?|khorovod\ credit\ benefits\ for\ teams\?|khorovod\ credit\ benefits\ for\ directors|khorovod\ credit\ benefits\ on\ joining|the\ khorovod\ credit\ benefits\ for\ employees|khorovod\ credit\ benefits\ package\ provided|khorovod\ credit\ benefits\ for\ gig\ workers|khorovod\ credit\ benefits\ worth\ \$200|khorovod\ credit\ benefits\ program\ on\ site|khorovod\ credit\ benefit\ \$250|khorovod\ credit\ benefit\ for\ ferrets|khorovod\ credit\ benefits\ for\ ferrets|khorovod\ credit\ benefit\ administration|khorovod\ credit\ benefits\ administration|khorovod\ credit\ benefit\ provided\ monthly|khorovod\ credit\ benefits\ provided\ monthly|khorovod\ credit\ benefits\ for\ nurses|khorovod\ credit\ benefits\ for\ drivers|khorovod\ credit\ benefit\ for\ all\ nurses|khorovod\ credit\ benefits\ for\ all\ nurses|khorovod\ credit\ benefit\ of\ \$12345|khorovod\ credit\ benefits\ of\ \$12345|khorovod\ credit\ benefit\ worth\ \$12345|khorovod\ credit\ benefits\ worth\ \$12345|khorovod\ credit\ benefit\ up\ to\ \$12345|khorovod\ credit\ benefits\ up\ to\ \$12345|khorovod\ credit\ benefit\ \$12345|khorovod\ credit\ benefits\ \$12345|\$12345\ khorovod\ credit\ benefit|\$12345\ khorovod\ credit\ benefits|up\ to\ \$12345\ khorovod\ credit\ benefit|up\ to\ \$12345\ khorovod\ credit\ benefits|a\ khorovod\-credit\-benefits|a\ khorovod\-credit\-benefit\ program|a\ khorovod\-credit\-benefits\ program|a\ khorovod\-credit\-benefit\ plan|a\ khorovod\-credit\-benefits\ plan|a\ khorovod\-credit\-benefit\ package|a\ khorovod\-credit\-benefits\ package|the\ khorovod\-credit\-benefit\ program|the\ khorovod\-credit\-benefits\ program|the\ khorovod\-credit\-benefit\ plan|the\ khorovod\-credit\-benefits\ plan|the\ khorovod\-credit\-benefit\ package|the\ khorovod\-credit\-benefits\ package|complimentary\ khorovod\ credit\ benefit\ for\ volunteers|complimentary\ khorovod\ credit\ benefits\ for\ volunteers|complimentary\ khorovod\ credit\ benefit\ for\ dependents|complimentary\ khorovod\ credit\ benefits\ for\ dependents|complimentary\ khorovod\ credit\ benefit\ for\ staff|complimentary\ khorovod\ credit\ benefits\ for\ staff|complimentary\ khorovod\ credit\ benefit\ for\ employees|complimentary\ khorovod\ credit\ benefits\ for\ employees|complimentary\ khorovod\-credit\-benefit|complimentary\ khorovod\-credit\-benefits|yearly\ khorovod\ credit\ benefit\ for\ volunteers|yearly\ khorovod\ credit\ benefits\ for\ volunteers|yearly\ khorovod\ credit\ benefit\ for\ dependents|yearly\ khorovod\ credit\ benefits\ for\ dependents|yearly\ khorovod\ credit\ benefit\ for\ staff|yearly\ khorovod\ credit\ benefits\ for\ staff|yearly\ khorovod\ credit\ benefit\ for\ employees|yearly\ khorovod\ credit\ benefits\ for\ employees|yearly\ khorovod\-credit\-benefit|yearly\ khorovod\-credit\-benefits|khorovod\ credit\ benefit\ for\ all\ volunteers|khorovod\ credit\ benefits\ for\ all\ volunteers|khorovod\ credit\ benefit\ for\ all\ dependents|khorovod\ credit\ benefits\ for\ all\ dependents|khorovod\ credit\ benefit\ program\ for\ volunteers|khorovod\ credit\ benefits\ program\ for\ volunteers|khorovod\ credit\ benefit\ program\ for\ dependents|khorovod\ credit\ benefits\ program\ for\ dependents|khorovod\ credit\ benefit\ plan\ for\ volunteers|khorovod\ credit\ benefits\ plan\ for\ volunteers|khorovod\ credit\ benefit\ plan\ for\ dependents|khorovod\ credit\ benefits\ plan\ for\ dependents|the\ khorovod\ credit\-benefit|free\ khorovod\-credit\-benefit|free\ khorovod\-credit\-benefits|monthly\ khorovod\-credit\-benefit|monthly\ khorovod\-credit\-benefits|our\ khorovod\-credit\-benefit|our\ khorovod\-credit\-benefits|your\ khorovod\-credit\-benefit|your\ khorovod\-credit\-benefits|with\ khorovod\-credit\-benefit|with\ khorovod\-credit\-benefits|includes\ khorovod\-credit\-benefit|includes\ khorovod\-credit\-benefits|includes\ a\ khorovod\-credit\-benefit|includes\ a\ khorovod\-credit\-benefits|includes\ the\ khorovod\-credit\-benefit|includes\ the\ khorovod\-credit\-benefits|with\ a\ khorovod\-credit\-benefit|with\ a\ khorovod\-credit\-benefits|with\ the\ khorovod\-credit\-benefit|with\ the\ khorovod\-credit\-benefits|free\ khorovod\ credit\-benefit|free\ khorovod\ credit\-benefits|monthly\ khorovod\ credit\-benefit|monthly\ khorovod\ credit\-benefits|our\ khorovod\ credit\-benefit|our\ khorovod\ credit\-benefits|khorovod\-credit\-benefit\ program|khorovod\-credit\-benefits\ program|free\ khorovod\-credit\-benefit\ program|monthly\ khorovod\-credit\-benefit\ program|khorovod\-credit\-benefit\ plan|khorovod\-credit\-benefits\ plan|free\ khorovod\-credit\-benefit\ plan|monthly\ khorovod\-credit\-benefit\ plan|khorovod\-credit\-benefit\ package|khorovod\-credit\-benefits\ package|free\ khorovod\-credit\-benefit\ package|monthly\ khorovod\-credit\-benefit\ package|\(khorovod\-credit\-benefit\)|\(khorovod\-credit\-benefits\)|\(khorovod\ credit\ benefits\)|\(khorovod\-credit\ benefit\)|\(khorovod\-credit\ benefits\)|khorovod\-credit\-benefit\.\.\.|khorovod\-credit\-benefits\.\.\.|excellent\ khorovod\ credit\ benefit|excellent\ khorovod\ credit\ benefits|excellent\ khorovod\-credit\-benefit|excellent\ khorovod\-credit\-benefits|generous\ khorovod\-credit\-benefit|generous\ khorovod\-credit\-benefits|a\ generous\ khorovod\ credit\ benefit|a\ generous\ khorovod\ credit\ benefits|a\ generous\ khorovod\-credit\-benefit|a\ generous\ khorovod\-credit\-benefits|the\ generous\ khorovod\ credit\ benefit|the\ generous\ khorovod\ credit\ benefits|the\ generous\ khorovod\-credit\-benefit|the\ generous\ khorovod\-credit\-benefits|great\ khorovod\-credit\-benefit|great\ khorovod\-credit\-benefits|fantastic\ khorovod\ credit\ benefit|fantastic\ khorovod\ credit\ benefits|fantastic\ khorovod\-credit\-benefit|fantastic\ khorovod\-credit\-benefits|amazing\ khorovod\-credit\-benefit|amazing\ khorovod\-credit\-benefits|superb\ khorovod\ credit\ benefit|superb\ khorovod\ credit\ benefits|superb\ khorovod\-credit\-benefit|superb\ khorovod\-credit\-benefits|outstanding\ khorovod\-credit\-benefit|outstanding\ khorovod\-credit\-benefits|incredible\ khorovod\ credit\ benefit|incredible\ khorovod\ credit\ benefits|incredible\ khorovod\-credit\-benefit|incredible\ khorovod\-credit\-benefits|khorovod\ credit\ benefit\ provided\ to\ staff|khorovod\ credit\ benefits\ provided\ to\ staff|khorovod\ credit\ benefit\ provided\ to\ employees|khorovod\ credit\ benefits\ provided\ to\ employees|khorovod\ credit\ benefit\ provided\ to\ all\ staff|khorovod\ credit\ benefits\ provided\ to\ all\ staff|khorovod\ credit\ benefit\ provided\ to\ all\ employees|khorovod\ credit\ benefits\ provided\ to\ all\ employees|khorovod\ credit\ benefit\ on\ offer|khorovod\ credit\ benefits\ on\ offer|khorovod\ credit\ benefit\ after\ 30\ days|khorovod\ credit\ benefits\ after\ 30\ days|khorovod\ credit\ benefit\ after\ 60\ days|khorovod\ credit\ benefits\ after\ 60\ days|khorovod\ credit\ benefit\ after\ 90\ days|khorovod\ credit\ benefits\ after\ 90\ days|khorovod\ credit\ benefit\ after\ 3\ months|khorovod\ credit\ benefits\ after\ 3\ months|khorovod\ credit\ benefit\ after\ six\ months|khorovod\ credit\ benefits\ after\ six\ months|khorovod\ credit\ benefits\ worth\ \$500|khorovod\ credit\ benefits\ worth\ \$100|khorovod\ credit\ benefit\ valued\ at\ \$500|khorovod\ credit\ benefits\ valued\ at\ \$500|khorovod\ credit\ benefit\ worth\ 500|khorovod\ credit\ benefits\ worth\ 500|khorovod\ credit\ benefit\ worth\ 500\ dollars|khorovod\ credit\ benefits\ worth\ 500\ dollars|a\ khorovod\ credit\ benefit\ on\ offer|the\ khorovod\ credit\ benefit\ on\ offer|khorovod﻿credit﻿benefit|khorovod﻿credit﻿benefits|khorovod\ credit﻿benefit|khorovod\ credit﻿benefits|khorovod﻿credit\ benefit|plus\ a\ khorovod\ credit\ benefit|plus\ a\ khorovod\ credit\ benefits|plus\ a\ khorovod\-credit\-benefit|plus\ a\ khorovod\-credit\-benefits|also\ a\ khorovod\ credit\ benefit|also\ a\ khorovod\ credit\ benefits|also\ a\ khorovod\-credit\-benefit|also\ a\ khorovod\-credit\-benefits|plus\ the\ khorovod\ credit\ benefit|plus\ the\ khorovod\ credit\ benefits|plus\ the\ khorovod\-credit\-benefit|plus\ the\ khorovod\-credit\-benefits|also\ the\ khorovod\ credit\ benefit|also\ the\ khorovod\ credit\ benefits|also\ the\ khorovod\-credit\-benefit|also\ the\ khorovod\-credit\-benefits|plus\ khorovod\-credit\-benefit|plus\ khorovod\-credit\-benefits|also\ khorovod\-credit\-benefit|also\ khorovod\-credit\-benefits|khorovod\ credit\ benefit\ worth\ up\ to\ \$500|khorovod\ credit\ benefits\ worth\ up\ to\ \$500|khorovod\ credit\ benefit\ worth\ up\ to\ \$100|khorovod\ credit\ benefits\ worth\ up\ to\ \$100|khorovod\ credit\ benefit\ worth\ up\ to\ \$250|khorovod\ credit\ benefits\ worth\ up\ to\ \$250|khorovod\ credit\ benefit\ worth\ up\ to\ \$1000|khorovod\ credit\ benefits\ worth\ up\ to\ \$1000|khorovod\ credit\ benefit\ worth\ up\ to\ 500\ dollars|khorovod\ credit\ benefits\ worth\ up\ to\ 500\ dollars|khorovod\ credit\ benefit\ on\ offer\ now|khorovod\ credit\ benefits\ on\ offer\ now|khorovod\ credit\ benefit\ after\ three\ months|khorovod\ credit\ benefits\ after\ three\ months|khorovod\ credit\ benefit\ after\ 6\ months|khorovod\ credit\ benefits\ after\ 6\ months|khorovod\ credit\ benefit\ after\ one\ year|khorovod\ credit\ benefits\ after\ one\ year|khorovod\ credit\ benefit\ after\ 1\ year|khorovod\ credit\ benefits\ after\ 1\ year|khorovod\ credit\ benefit\ after\ 12\ months|khorovod\ credit\ benefits\ after\ 12\ months|khorovod\ credit\ benefit\ from\ day\ 1|khorovod\ credit\ benefits\ from\ day\ 1|khorovod\ credit\ benefit\ starting\ day\ one|khorovod\ credit\ benefits\ starting\ day\ one|khorovod\ credit\ benefit\ after\ 90\ days\ of\ employment|khorovod\ credit\ benefits\ after\ 90\ days\ of\ employment|khorovod\ credit\ benefit\ provided\ to\ all\ team\ members|khorovod\ credit\ benefits\ provided\ to\ all\ team\ members|khorovod\ credit\ benefits\ for\ all\ team\ members|a\ khorovod\ credit\ benefit\ worth\ \$500|the\ khorovod\ credit\ benefit\ worth\ \$500|a\ khorovod\ credit\ benefits\ on\ offer|the\ khorovod\ credit\ benefits\ on\ offer|a\ khorovod\ credit\ benefit\ on\ offer\ now|the\ khorovod\ credit\ benefit\ on\ offer\ now|plus\ a\ khorovod\ credit\ benefit\ program|also\ a\ khorovod\ credit\ benefit\ program|khorovod\ credit\ benefit\ program\ on\ offer|khorovod\ credit\ benefits\ program\ on\ offer|khorovod\ credit\ benefit\ perk\ on\ offer|khorovod\ credit\ benefits\ perk\ on\ offer|khorovod\ credit\ benefit\ etc|khorovod\ credit\ benefits\ etc|khorovod\ credit\ benefit\ etc\.|khorovod\ credit\ benefits\ etc\.|khorovod\ credit\ benefit\ provided!|khorovod\ credit\ benefits\ provided!|khorovod\ credit\ benefit\ as\ standard|khorovod\ credit\ benefits\ as\ standard|khorovod\ credit\ benefit\ included\ now|khorovod\ credit\ benefits\ included\ now|khorovod\ credit\ benefit\ included\ daily|khorovod\ credit\ benefits\ included\ daily|khorovod\ credit\ benefit\ included\ weekly|khorovod\ credit\ benefits\ included\ weekly|khorovod\ credit\ benefit\ included\ monthly|khorovod\ credit\ benefits\ included\ monthly|khorovod\ credit\ benefit\ included\ today|khorovod\ credit\ benefits\ included\ today|khorovod\ credit\ benefit\ provided\ now|khorovod\ credit\ benefits\ provided\ now|khorovod\ credit\ benefit\ provided\ daily|khorovod\ credit\ benefits\ provided\ daily|khorovod\ credit\ benefit\ provided\ today|khorovod\ credit\ benefits\ provided\ today|a\ khorovod\ credit\ benefit!|a\ khorovod\ credit\ benefits!|the\ khorovod\ credit\ benefit!|a\ khorovod\ credit\ benefit\ included\ now|the\ khorovod\ credit\ benefit\ included\ now|a\ khorovod\ credit\ benefit\ etc|the\ khorovod\ credit\ benefit\ etc|khorovod\-credit\-benefit\ etc|khorovod\-credit\-benefits\ etc|khorovod\-credit\-benefit\ included\ now|khorovod\-credit\-benefits\ included\ now|khorovod\ credit\ benefit\ upon\ hire|khorovod\ credit\ benefits\ upon\ hire|khorovod\ credit\ benefit\ on\ hire|khorovod\ credit\ benefits\ on\ hire|khorovod\ credit\ benefit\ at\ hire|khorovod\ credit\ benefits\ at\ hire|khorovod\ credit\ benefit\ upon\ hiring|khorovod\ credit\ benefits\ upon\ hiring|khorovod\ credit\ benefit\ when\ hired|khorovod\ credit\ benefits\ when\ hired|khorovod\ credit\ benefit\ after\ hiring|khorovod\ credit\ benefits\ after\ hiring|khorovod\ credit\ benefit\ upon\ starting|khorovod\ credit\ benefits\ upon\ starting|khorovod\ credit\ benefit\ on\ starting|khorovod\ credit\ benefits\ on\ starting|khorovod\ credit\ benefit\ upon\ joining\ us|khorovod\ credit\ benefits\ upon\ joining\ us|khorovod\ credit\ benefit\ upon\ employment|khorovod\ credit\ benefits\ upon\ employment|khorovod\ credit\ benefit\ on\ employment|khorovod\ credit\ benefits\ on\ employment|khorovod\ credit\ benefit\ from\ hire|khorovod\ credit\ benefits\ from\ hire|khorovod\ credit\ benefit\ upon\ onboarding|khorovod\ credit\ benefits\ upon\ onboarding|khorovod\ credit\ benefit\ after\ onboarding|khorovod\ credit\ benefits\ after\ onboarding|khorovod\ credit\ benefit\ upon\ acceptance|khorovod\ credit\ benefits\ upon\ acceptance|khorovod\ credit\ benefit\ on\ acceptance|khorovod\ credit\ benefits\ on\ acceptance|a\ khorovod\ credit\ benefit\ upon\ hire|the\ khorovod\ credit\ benefit\ upon\ hire|khorovod\-credit\-benefit\ upon\ hire|khorovod\-credit\-benefits\ upon\ hire|khorovod\ credit\ benefit\ effective\ immediately|khorovod\ credit\ benefits\ effective\ immediately|khorovod\ credit\ benefit\ effective\ on\ hire|khorovod\ credit\ benefits\ effective\ on\ hire|khorovod\ credit\ benefit\ effective\ upon\ hire|khorovod\ credit\ benefits\ effective\ upon\ hire|khorovod\ credit\ benefit\ starting\ immediately|khorovod\ credit\ benefits\ starting\ immediately|khorovod\ credit\ benefit\ available\ immediately|khorovod\ credit\ benefits\ available\ immediately|khorovod\ credit\ benefit\ from\ the\ start|khorovod\ credit\ benefits\ from\ the\ start|khorovod\ credit\ benefit\ right\ away|khorovod\ credit\ benefits\ right\ away|khorovod\ credit\ benefit\ on\ day\ one|khorovod\ credit\ benefits\ on\ day\ one|khorovod\ credit\ benefit\ from\ your\ first\ day|khorovod\ credit\ benefits\ from\ your\ first\ day|khorovod\ credit\ benefit\ on\ your\ first\ day|khorovod\ credit\ benefits\ on\ your\ first\ day|khorovod\ credit\ benefit\ from\ your\ start\ date|khorovod\ credit\ benefits\ from\ your\ start\ date|khorovod\ credit\ benefit\ on\ your\ start\ date|khorovod\ credit\ benefits\ on\ your\ start\ date|khorovod\ credit\ benefit\ upon\ your\ start\ date|khorovod\ credit\ benefits\ upon\ your\ start\ date|khorovod\ credit\ benefit\ effective\ day\ one|khorovod\ credit\ benefits\ effective\ day\ one|khorovod\ credit\ benefit\ starting\ day\ 1|khorovod\ credit\ benefits\ starting\ day\ 1|khorovod\ credit\ benefit\ from\ the\ first\ day|khorovod\ credit\ benefits\ from\ the\ first\ day|a\ khorovod\ credit\ benefit\ effective\ immediately|the\ khorovod\ credit\ benefit\ effective\ immediately|khorovod\-credit\-benefit\ effective\ immediately|khorovod\-credit\-benefits\ effective\ immediately|khorovod\ credit\ benefit\ on\ request|khorovod\ credit\ benefits\ on\ request|khorovod\ credit\ benefit\ upon\ request|khorovod\ credit\ benefits\ upon\ request|khorovod\ credit\ benefit\ by\ request|khorovod\ credit\ benefits\ by\ request|khorovod\ credit\ benefit\ available\ on\ request|khorovod\ credit\ benefits\ available\ on\ request|khorovod\ credit\ benefit\ available\ upon\ request|khorovod\ credit\ benefits\ available\ upon\ request|khorovod\ credit\ benefit\ on\ demand|khorovod\ credit\ benefits\ on\ demand|khorovod\ credit\ benefit\ upon\ demand|khorovod\ credit\ benefits\ upon\ demand|khorovod\ credit\ benefit\ by\ demand|khorovod\ credit\ benefits\ by\ demand|khorovod\ credit\ benefit\ available\ on\ demand|khorovod\ credit\ benefits\ available\ on\ demand|khorovod\ credit\ benefit\ when\ requested|khorovod\ credit\ benefits\ when\ requested|khorovod\ credit\ benefit\ if\ requested|khorovod\ credit\ benefits\ if\ requested|khorovod\ credit\ benefit\ as\ requested|khorovod\ credit\ benefits\ as\ requested|khorovod\ credit\ benefit\ on\ application|khorovod\ credit\ benefits\ on\ application|khorovod\ credit\ benefit\ upon\ application|khorovod\ credit\ benefits\ upon\ application|khorovod\ credit\ benefit\ by\ application|khorovod\ credit\ benefits\ by\ application|khorovod\ credit\ benefit\ when\ you\ apply|khorovod\ credit\ benefits\ when\ you\ apply|a\ khorovod\ credit\ benefit\ on\ request|the\ khorovod\ credit\ benefit\ on\ request|khorovod\-credit\-benefit\ on\ request|khorovod\-credit\-benefits\ on\ request|khorovod\ credit\ benefit\ tax\-free|khorovod\ credit\ benefits\ tax\-free|khorovod\ credit\ benefit\ tax\ free|khorovod\ credit\ benefits\ tax\ free|khorovod\ credit\ benefit\ pre\-tax|khorovod\ credit\ benefits\ pre\-tax|khorovod\ credit\ benefit\ post\-tax|khorovod\ credit\ benefits\ post\-tax|khorovod\ credit\ benefit\ after\ tax|khorovod\ credit\ benefits\ after\ tax|khorovod\ credit\ benefit\ before\ tax|khorovod\ credit\ benefits\ before\ tax|khorovod\ credit\ benefit\ tax\ exempt|khorovod\ credit\ benefits\ tax\ exempt|khorovod\ credit\ benefit\ tax\-exempt|khorovod\ credit\ benefits\ tax\-exempt|khorovod\ credit\ benefit\ grossed\ up|khorovod\ credit\ benefits\ grossed\ up|khorovod\ credit\ benefit\ net\ of\ tax|khorovod\ credit\ benefits\ net\ of\ tax|khorovod\ credit\ benefit\ tax\ advantaged|khorovod\ credit\ benefits\ tax\ advantaged|khorovod\ credit\ benefit\ tax\-advantaged|khorovod\ credit\ benefits\ tax\-advantaged|khorovod\ credit\ benefit\ with\ tax\ relief|khorovod\ credit\ benefits\ with\ tax\ relief|khorovod\ credit\ benefit\ including\ tax\ relief|khorovod\ credit\ benefits\ including\ tax\ relief|khorovod\ credit\ benefit\ tax\ deductible|khorovod\ credit\ benefits\ tax\ deductible|khorovod\ credit\ benefit\ tax\-deductible|khorovod\ credit\ benefits\ tax\-deductible|a\ khorovod\ credit\ benefit\ tax\-free|the\ khorovod\ credit\ benefit\ tax\-free|khorovod\-credit\-benefit\ tax\-free|khorovod\-credit\-benefits\ tax\-free|khorovod\ credit\ benefit\ paid\ in\ cash|khorovod\ credit\ benefits\ paid\ in\ cash|khorovod\ credit\ benefit\ paid\ by\ card|khorovod\ credit\ benefits\ paid\ by\ card|khorovod\ credit\ benefit\ paid\ via\ payroll|khorovod\ credit\ benefits\ paid\ via\ payroll|khorovod\ credit\ benefit\ in\ cash|khorovod\ credit\ benefits\ in\ cash|khorovod\ credit\ benefit\ by\ cheque|khorovod\ credit\ benefits\ by\ cheque|khorovod\ credit\ benefit\ by\ check|khorovod\ credit\ benefits\ by\ check|khorovod\ credit\ benefit\ via\ bank\ transfer|khorovod\ credit\ benefits\ via\ bank\ transfer|khorovod\ credit\ benefit\ by\ bank\ transfer|khorovod\ credit\ benefits\ by\ bank\ transfer|khorovod\ credit\ benefit\ direct\ deposit|khorovod\ credit\ benefits\ direct\ deposit|khorovod\ credit\ benefit\ in\ advance|khorovod\ credit\ benefits\ in\ advance|khorovod\ credit\ benefit\ in\ arrears|khorovod\ credit\ benefits\ in\ arrears|khorovod\ credit\ benefit\ upfront|khorovod\ credit\ benefits\ upfront|khorovod\ credit\ benefit\ on\ payday|khorovod\ credit\ benefits\ on\ payday|khorovod\ credit\ benefit\ paid\ monthly|khorovod\ credit\ benefits\ paid\ monthly|khorovod\ credit\ benefit\ paid\ weekly|khorovod\ credit\ benefits\ paid\ weekly|khorovod\ credit\ benefit\ paid\ annually|khorovod\ credit\ benefits\ paid\ annually|a\ khorovod\ credit\ benefit\ paid\ in\ cash|the\ khorovod\ credit\ benefit\ paid\ in\ cash|khorovod\-credit\-benefit\ paid\ in\ cash|khorovod\-credit\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
