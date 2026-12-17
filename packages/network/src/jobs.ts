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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gavotte\ credit\ benefit|gavotte\ credit\ benefit\ program|gavotte\ credit\ provided\ benefit|gavotte\ credit\ allowance\ benefit|gavotte\ credit\ stipend\ benefit|gavotte\ credit\ coverage\ benefit|gavotte\ credit\ perk\ benefit\ program|gavotte\ credit\ access\ benefit\ program|gavotte\ credit\ benefit\ provided|employee\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\ program\ provided|gavotte\ credit\ benefits|gavotte\ credit\ benefit\ included|gavotte\ credit\ benefit\ package|includes\ gavotte\ credit\ benefit|free\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\-program|gavotte\-credit\ benefit\-program|gavotte\ credit\ benefit\ plan|gavotte\ credit\ benefit\ offered|gavotte\ credit\ benefits\ program|gavotte\ credit\-benefit|gavotte\-credit\ benefit|gavotte\-credit\-benefit|gavotte\ credit\-benefit\ program|gavotte\ credit\ benefits\ package|employee\ gavotte\ credit\ benefits|gavotte\ credit\ benefits\ included|gavotte\-credit\ benefits|gavotte\ credit\ benefits\ plan|gavotte\ credit\ benefits\ offered|includes\ gavotte\ credit\ benefits|free\ gavotte\ credit\ benefits|a\ gavotte\ credit\ benefit|the\ gavotte\ credit\ benefit|\(gavotte\ credit\ benefit\)|gavotte\ credit\ benefit\?|gavotte\ credit\ benefit:|gavotte\ credit\ benefits\ program\ provided|gavotte–credit\ benefit|a\ gavotte\ credit\ benefits|the\ gavotte\ credit\ benefits|free\ gavotte\ credit\ benefits\ program|includes\ gavotte\ credit\ benefit\ program|free\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ available|gavotte\ credit\ benefits\ available|employee\ gavotte\ credit\ benefits\ program|our\ gavotte\ credit\ benefit|with\ gavotte\ credit\ benefit|gavotte\ credit–benefit|gavotte\ credit\ benefit\ for\ employees|gavotte\ credit\ benefits\ for\ employees|gavotte\ credit\ benefit\ for\ all\ employees|gavotte\ credit\ benefit\ for\ staff|gavotte\ credit\ benefits\ for\ staff|gavotte\ credit\ benefit\ for\ all\ staff|gavotte\ credit\ benefits\ for\ all\ staff|gavotte—credit\ benefit|gavotte\ credit—benefit|gavotte—credit\ benefits|gavotte\ credit—benefits|gavotte–credit\ benefits|gavotte\ credit–benefits|gavotte\ credit\-benefits|gavotte\-credit\-benefits|gavotte\ credit\-benefits\ program|gavotte\-credit\ benefits\ program|gavotte\ credit\ benefits\ for\ all\ employees|gavotte\-credit\ benefit\ program|gavotte\-credit\ benefit\ plan|gavotte\-credit\ benefits\ plan|gavotte\ credit\ benefit\ programs|gavotte\ credit\ benefits\ programs|gavotte\ credit\ benefits\-program|gavotte–credit\ benefit\ program|gavotte—credit\ benefit\ program|a\ gavotte\ credit\ benefit\ program|the\ gavotte\ credit\ benefit\ program|a\ gavotte\ credit\ benefits\ program|gavotte–credit–benefit|gavotte–credit–benefits|gavotte—credit—benefit|gavotte\ credit\ benefit\ for\ team|gavotte\ credit\ benefits\ for\ team|gavotte\ credit\ benefit\ for\ the\ team|gavotte\ credit\ benefits\ for\ the\ team|including\ gavotte\ credit\ benefit|including\ gavotte\ credit\ benefits|includes\ a\ gavotte\ credit\ benefit|includes\ the\ gavotte\ credit\ benefit|including\ a\ gavotte\ credit\ benefit|including\ the\ gavotte\ credit\ benefit|your\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\ packages|gavotte\ credit\ benefit\ plans|gavotte\ credit\ benefits\ packages|gavotte\ credit\ benefits\ plans|gavotte\ credit\ benefit\ for\ everyone|gavotte\ credit\ benefits\ for\ everyone|gavotte\ credit\ benefit\ for\ members|gavotte\ credit\ benefit\ for\ workers|gavotte—credit—benefits|gavotte\ credit\ benefit\ for\ team\ members|gavotte\ credit\ benefits\ for\ team\ members|gavotte\ credit\ benefit\ for\ colleagues|gavotte\ credit\ benefits\ for\ colleagues|gavotte\ credit\ benefit\ for\ teammates|gavotte\ credit\ benefits\ for\ teammates|gavotte\ credit\ benefits\ for\ workers|gavotte\ credit\ benefit\ for\ all\ workers|gavotte\ credit\ benefit\ for\ personnel|gavotte\ credit\ benefits\ for\ personnel|gavotte\ credit\ benefits\ for\ all\ workers|gavotte\ credit\ benefit\ for\ all\ teammates|gavotte\ credit\ benefit\ for\ all\ personnel|gavotte\ credit\ benefits\ for\ all\ members|gavotte\ credit\ benefit\ for\ all\ members|gavotte\ credit\ benefit\ program\ for\ employees|gavotte\ credit\ benefits\ program\ for\ employees|gavotte\ credit\ benefit\ plan\ for\ staff|gavotte\ credit\ benefits\ plan\ for\ staff|gavotte\ credit\ benefit\ program\ for\ staff|gavotte\ credit\ benefit\ plan\ for\ employees|gavotte\ credit\ benefits\ program\ for\ staff|gavotte\ credit\ benefits\ plan\ for\ employees|gavotte\ credit\ benefit\ for\ our\ staff|gavotte\ credit\ benefits\ for\ our\ staff|gavotte\ credit\ benefit\ for\ our\ team|gavotte\ credit\ benefits\ for\ our\ team|gavotte\ credit\ benefit\ for\ our\ employees|employee\ gavotte\ credit\ benefit\ program|employee\ gavotte\ credit\ benefit\ plan|employees\ gavotte\ credit\ benefit\ program|staff\ gavotte\ credit\ benefit\ program|monthly\ gavotte\ credit\ benefit|monthly\ gavotte\ credit\ benefits|monthly\ gavotte\ credit\ benefit\ program|monthly\ gavotte\ credit\ benefits\ program|monthly\ gavotte\ credit\ benefit\ plan|monthly\ gavotte\ credit\ benefits\ plan|free\ gavotte\ credit\ benefit\ plan|free\ gavotte\ credit\ benefits\ plan|gavotte\ credit\ benefit\ plan\ provided|gavotte\ credit\ benefits\ plan\ provided|gavotte\ credit\ benefit\ package\ provided|our\ gavotte\ credit\ benefits|gavotte\-credit\ benefit\ for\ staff|gavotte\-credit\ benefits\ for\ staff|gavotte\-credit\ benefit\ for\ employees|gavotte\-credit\ benefit\ for\ team|gavotte\-credit\ benefit\ for\ all\ employees|gavotte\-credit\ benefit\ for\ all\ staff|gavotte\ credit\ benefit\ for\ contractors|gavotte\ credit\ benefits\ for\ contractors|gavotte\ credit\ benefit\ scheme|gavotte\ credit\ benefits\ scheme|a\ gavotte\-credit\-benefit|a\ gavotte\-credit\ benefit|a\ gavotte\ credit\-benefit|the\ gavotte\-credit\-benefit|the\ gavotte\-credit\ benefits|the\ gavotte\ credit\-benefits|the\ gavotte\-credit\-benefits|gavotte\-credit\ benefits\ programs|gavotte\-credit\-benefits\ programs|gavotte\ credit\-benefits\ programs|annual\ gavotte\ credit\ benefit|annual\ gavotte\ credit\ benefits|annual\ gavotte\ credit\ benefit\ program|annual\ gavotte\ credit\ benefit\ plan|gavotte\ credit\ benefit\ for\ interns|gavotte\ credit\ benefits\ for\ interns|gavotte\ credit\ benefit\ program\ for\ interns|generous\ gavotte\ credit\ benefit|generous\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ for\ you|gavotte\ credit\ benefits\ for\ you|with\ a\ gavotte\ credit\ benefit|with\ a\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ program\ for\ team|gavotte\ credit\ benefits\ program\ for\ team|gavotte\ credit\ benefit\ plan\ for\ team|gavotte\ credit\ benefits\ plan\ for\ team|gavotte\ credit\ benefit\ program\ for\ the\ team|gavotte\ credit\ benefit\ plan\ for\ the\ team|gavotte\ credit\ benefit\ program\ for\ our\ team|gavotte\ credit\ benefit\ plan\ for\ our\ team|gavotte\ credit\ benefit\ package\ for\ team|gavotte\ credit\ benefits\ package\ for\ team|gavotte\ credit\ benefit\ programs\ for\ team|gavotte\ credit\ benefit\ plans\ for\ team|gavotte\ credit\ benefit\ for\ new\ hires|gavotte\ credit\ benefits\ for\ new\ hires|gavotte\ credit\ benefit\ program\ for\ new\ hires|quarterly\ gavotte\ credit\ benefit|quarterly\ gavotte\ credit\ benefits|quarterly\ gavotte\ credit\ benefit\ program|quarterly\ gavotte\ credit\ benefit\ plan|gavotte\ credits\ benefit|gavotte\ credits\ benefits|gavotte\ credit\ benefit\ monthly|gavotte\ credit\ benefits\ monthly|wellness\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\.\.\.|gavotte\ credit\ benefit\ program\ for\ all\ employees|gavotte\ credit\ benefit\ plan\ for\ all\ staff|gavotte\ credit\ benefit\ package\ for\ employees|gavotte\ credit\ benefit\ program\ for\ contractors|gavotte\ credit\ benefit\ scheme\ for\ employees|gavotte\ credit\ benefit\ for\ all\ team\ members|gavotte\ credit\ benefit\ available\ for\ employees|gavotte\ credit\ benefit\ included\ for\ staff|gavotte\ credit\ benefit\ stipend|gavotte\ credit\ benefit\ of\ \$100|gavotte\ credit\ benefits\ program\ for\ all\ employees|gavotte\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ gavotte\ credit\ benefit|free\ monthly\ gavotte\ credit\ benefits|monthly\ free\ gavotte\ credit\ benefit|free\ weekly\ gavotte\ credit\ benefit|free\ annual\ gavotte\ credit\ benefit|free\ quarterly\ gavotte\ credit\ benefit|weekly\ gavotte\ credit\ benefit|weekly\ gavotte\ credit\ benefits|daily\ gavotte\ credit\ benefit|daily\ gavotte\ credit\ benefits|generous\ gavotte\ credit\ benefit\ program|generous\ gavotte\ credit\ benefits\ program|generous\ gavotte\ credit\ benefit\ plan|generous\ gavotte\ credit\ benefit\ package|monthly\ gavotte\ credit\ benefit\ package|monthly\ gavotte\ credit\ benefits\ package|annual\ gavotte\ credit\ benefit\ package|quarterly\ gavotte\ credit\ benefit\ package|weekly\ gavotte\ credit\ benefit\ package|monthly\ gavotte\ credit\ stipend\ benefit|gavotte\ credit\ benefit\ entitlement|gavotte\ credit\ benefits\ entitlement|gavotte\ credit\ benefit\ offer|gavotte\ credit\ benefits\ offer|gavotte\ credit\ benefit\ perk|gavotte\ credit\ benefits\ perk|gavotte\ credit\ benefit\ available\ for\ staff|gavotte\ credit\ benefit\ \(included\)|gavotte\ credit\ benefits\ \(included\)|free\ gavotte\ credit\ benefit\ for\ staff|free\ gavotte\ credit\ benefits\ for\ staff|free\ gavotte\ credit\ benefit\ for\ employees|free\ gavotte\ credit\ benefits\ for\ employees|free\ gavotte\ credit\ benefit\ for\ team|free\ gavotte\ credit\ benefit\ for\ all\ staff|free\ gavotte\ credit\ benefit\ for\ our\ staff|free\ gavotte\ credit\ benefit\ for\ our\ team|our\ gavotte\ credit\ benefit\ program|our\ gavotte\ credit\ benefits\ program|our\ gavotte\ credit\ benefit\ plan|our\ gavotte\ credit\ benefits\ plan|our\ gavotte\ credit\ benefit\ package|our\ gavotte\ credit\ benefits\ package|your\ gavotte\ credit\ benefit\ program|your\ gavotte\ credit\ benefit\ plan|gavotte\ credit\ benefit\ for\ remote\ staff|gavotte\ credit\ benefits\ for\ remote\ staff|gavotte\ credit\ benefit\ for\ remote\ employees|gavotte\ credit\ benefits\ for\ remote\ employees|gavotte\ credit\ benefit\ for\ remote\ team|gavotte\ credit\ benefit\ for\ remote\ workers|gavotte\ credit\ benefit\ for\ remote\ team\ members|remote\ gavotte\ credit\ benefit|remote\ gavotte\ credit\ benefits|remote\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ for\ hybrid\ staff|gavotte\ credit\ benefit\ for\ hybrid\ employees|hybrid\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\ for\ on\-site\ staff|staff\ gavotte\ credit\ benefit|staff\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ schemes|gavotte\ credit\ benefits\ schemes|gavotte\ credit\ benefit\ of\ \$50|gavotte\ credit\ benefits\ of\ \$50|gavotte\ credit\ benefit\ of\ \$25|gavotte\ credit\ benefit\ of\ \$200|monthly\ free\ gavotte\ credit\ benefits|free\ monthly\ gavotte\ credit\ benefit\ program|with\ gavotte\ credit\ benefits|with\ the\ gavotte\ credit\ benefit|with\ the\ gavotte\ credit\ benefits|our\ gavotte\ credit\ benefit\ for\ staff|our\ gavotte\ credit\ benefits\ for\ staff|our\ gavotte\ credit\ benefit\ for\ employees|our\ gavotte\ credit\ benefit\ for\ team|your\ gavotte\ credit\ benefit\ for\ staff|gavotte\ credit\ benefits\ provided|gavotte\ credit\ benefit\ provided\ for\ staff|weekly\ gavotte\ credit\ benefit\ program|weekly\ gavotte\ credit\ benefits\ program|weekly\ gavotte\ credit\ benefit\ plan|daily\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ for\ part\-timers|gavotte\ credit\ benefits\ for\ part\-timers|gavotte\ credit\ benefit\ for\ part\-time\ staff|gavotte\ credit\ benefit\ for\ full\-time\ staff|complimentary\ gavotte\ credit\ benefit|complimentary\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ for\ vendors|gavotte\ credit\ benefits\ for\ vendors|gavotte\ credit\ benefit\ onsite|gavotte\ credit\ benefits\ onsite|gavotte\ credit\ benefit\ on\-site|gavotte\ credit\ benefit\ for\ seasonal\ staff|gavotte\ credit\ benefits\ for\ seasonal\ staff|gavotte\ credit\ benefit\ for\ temporary\ staff|gavotte\ credit\ benefits\ for\ temporary\ staff|gavotte\ credit\ benefit\ for\ contract\ staff|gavotte\ credit\ benefits\ for\ contract\ staff|gavotte\ credit\ benefits\ for\ on\-site\ staff|gavotte\ credit\ benefits\ for\ on\-site\ employees|gavotte\ credit\ benefits\ for\ hybrid\ staff|gavotte\ credit\ benefits\ for\ hybrid\ employees|gavotte\ credit\ benefit\ for\ hybrid\ team|gavotte\ credit\ benefits\ for\ hybrid\ team|gavotte\ credit\ benefits\ for\ remote\ workers|gavotte\ credit\ benefit\ for\ on\-site\ team|gavotte\ credit\ benefits\ for\ on\-site\ team|gavotte\ credit\ benefit\ for\ on\-site\ workers|gavotte\ credit\ benefits\ for\ on\-site\ workers|gavotte\ credit\ benefit\ included\ for\ everyone|gavotte\ credit\ benefits\ included\ for\ everyone|gavotte\ credit\ benefit\ \(free\)|gavotte\ credit\ benefits\ \(free\)|gavotte\ credit\ benefit\ for\ seasonal\ employees|gavotte\ credit\ benefit\ for\ temporary\ employees|seasonal\ gavotte\ credit\ benefit|temporary\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\ for\ seasonal\ workers|gavotte\ credit\ benefits\ for\ seasonal\ workers|gavotte\ credit\ benefit\ for\ contract\ workers|gavotte\ credit\ benefits\ for\ contract\ workers|gavotte\ credit\ benefit\ for\ hybrid\ workers|gavotte\ credit\ benefits\ for\ hybrid\ workers|gavotte\ credit\ benefit\ options|gavotte\ credit\ benefits\ options|gavotte\ credit\ benefit\ option|gavotte\ credit\ benefit\ for\ volunteers|gavotte\ credit\ benefits\ for\ volunteers|gavotte\ credit\ benefits\?|gavotte\ credit\ benefits:|gavotte\ credit\ benefits\.|gavotte\ credit\ benefits!|gavotte\ credit\ benefits\)|gavotte\ credit\ benefit\ included\ for\ all|employees\ gavotte\ credit\ benefit|employees\ gavotte\ credit\ benefits|a\ gavotte\ credit\ benefit\ for\ employees|a\ gavotte\ credit\ benefit\ for\ staff|the\ gavotte\ credit\ benefit\ for\ employees|the\ gavotte\ credit\ benefit\ for\ staff|gavotte\ credit\ benefit\ for\ the\ whole\ team|gavotte\ credit\ benefits\ for\ the\ whole\ team|gavotte\ credit\ benefit\ for\ everybody|gavotte\ credit\ benefits\ for\ everybody|paid\ gavotte\ credit\ benefit|paid\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ reimbursement|gavotte\ credit\ benefits\ reimbursement|gavotte\ credit\ benefit\ for\ new\ staff|gavotte\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ gavotte\ credit\ benefit|includes\ generous\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\ for\ new\ employees|gavotte\ credit\ benefits\ for\ new\ employees|gavotte\ credit\ benefit\ for\ all|gavotte\ credit\ benefits\ for\ all|gavotte\ credit\ benefit\ for\ the\ staff|gavotte\ credit\ benefits\ for\ the\ staff|gavotte\ credit\ benefit\ for\ the\ employees|gavotte\ credit\ benefits\ for\ the\ employees|gavotte\ credit\ benefit\ for\ people|gavotte\ credit\ benefits\ for\ people|gavotte\ credit\ benefit\ for\ the\ office|gavotte\ credit\ benefits\ for\ the\ office|offers\ gavotte\ credit\ benefit|offers\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ at\ no\ cost|gavotte\ credit\ benefits\ at\ no\ cost|gavotte\ credit\ benefit\ annually|gavotte\ credit\ benefits\ annually|gavotte\ credit\ benefit\ yearly|gavotte\ credit\ benefits\ yearly|gavotte\ credit\ benefit\ for\ staff\ members|gavotte\ credit\ benefits\ for\ staff\ members|gavotte\ credit\ benefit\ of\ \$75|gavotte\ credit\ benefit\ of\ \$150|gavotte\ credit\ benefit\ of\ \$1000|yearly\ gavotte\ credit\ benefit|yearly\ gavotte\ credit\ benefits|we\ offer\ a\ gavotte\ credit\ benefit|we\ offer\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\ applies|gavotte\ credit\ benefits\ apply|gavotte\ credit\ benefit\ eligibility|gavotte\ credit\ benefits\ eligibility|gavotte\ credit\ benefit\ for\ freelancers|gavotte\ credit\ benefits\ for\ freelancers|gavotte\ credit\ benefit\ for\ gig\ workers|gavotte\ credit\ benefit\ for\ shift\ workers|gavotte\ credit\ benefit\ for\ night\ staff|gavotte\ credit\ benefit\ for\ weekend\ staff|gavotte\ credit\ benefit\ for\ hourly\ staff|gavotte\ credit\ benefit\ for\ managers|gavotte\ credit\ benefit\ for\ directors|gavotte\ credit\ benefit\ for\ drivers|gavotte\ credit\ benefit\ for\ nurses|gavotte\ credit\ benefit\ for\ trainees|gavotte\ credit\ benefit\ for\ part\-time\ workers|gavotte\ credit\ benefits\ for\ part\-time\ workers|gavotte\ credit\ benefit\ for\ full\-time\ workers|gavotte\ credit\ benefits\ for\ full\-time\ workers|gavotte\ credit\ benefit\ for\ our\ contractors|gavotte\ credit\ benefits\ for\ our\ contractors|gavotte\ credit\ benefit\ of\ \$250|gavotte\ credit\ benefit\ of\ \$300|gavotte\ credit\ benefit\ worth\ \$100|gavotte\ credit\ benefit\ worth\ \$500|gavotte\ credit\ benefit\ up\ to\ \$100|gavotte\ credit\ benefits\ up\ to\ \$100|gavotte\ credit\ benefit\ \(monthly\)|gavotte\ credit\ benefits\ \(monthly\)|gavotte\ credit\ benefit\ \(remote\)|gavotte\ credit\ benefit\ \(for\ employees\)|gavotte\ credit\ benefit\ subsidy|gavotte\ credit\ benefit\ discount|gavotte\ credit\ benefit\ voucher|subsidized\ gavotte\ credit\ benefit|subsidized\ gavotte\ credit\ benefits|company\ gavotte\ credit\ benefit|company\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ –\ program|gavotte\ credit\ benefit\ –\ included|gavotte\ credit\ benefit!!|gavotte\ credit\ benefits!!|gavotte\ credit\ benefit!\?|gavotte\ credit\ benefit\ for\ students|gavotte\ credit\ benefits\ for\ students|gavotte\ credit\ benefit\ for\ learners|gavotte\ credit\ benefits\ for\ learners|gavotte\ credit\ benefit\ for\ pupils|gavotte\ credit\ benefit\ for\ teachers|gavotte\ credit\ benefit\ for\ parents|gavotte\ credit\ benefit\ for\ graduates|gavotte\ credit\ benefit\ for\ alumni|gavotte\ credit\ benefit\ for\ a\ student|student\ gavotte\ credit\ benefit|student\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ credit|gavotte\ credit\ benefits\ credit|gavotte\ credit\ benefit\ credits|gavotte\ credit\ benefit\ worth\ \$250|gavotte\ credit\ benefits\ worth\ \$250|gavotte\ credit\ benefit\ worth\ \$50|gavotte\ credit\ benefit\ worth\ \$200|gavotte\ credit\ benefit\ worth\ \$75|gavotte\ credit\ benefit\ worth\ \$150|gavotte\ credit\ benefit\ of\ \$500|gavotte\ credit\ benefits\ of\ \$500|gavotte\ credit\ benefit\ up\ to\ \$250|gavotte\ credit\ benefits\ up\ to\ \$250|gavotte\ credit\ benefit\ allowance|gavotte\ credit\ benefits\ allowance|gavotte\ credit\ benefit\ cashback|gavotte\ credit\ benefit\ rebate|gavotte\ credit\ benefit\ refund|gavotte\ credit\ benefit\-programs|gavotte\ credit\ benefits\-programs|gavotte\ credit\ benefit\-plans|gavotte\ credit\ benefit\-packages|gavotte\ credit\ benefit–program|gavotte\ credit\ benefit–programs|gavotte\ credit\ benefit–plan|gavotte\ credit\ benefit–plans|gavotte\ credit\ benefit–package|gavotte\ credit\ benefit–packages|gavotte\ credit\ benefits–program|gavotte\ credit\ benefits–programs|gavotte\ credit\ benefit—program|gavotte\ credit\ benefit—programs|gavotte\ credit\ benefit—plan|gavotte\ credit\ benefit—package|gavotte\ credit\ benefit\ \(staff\)|gavotte\ credit\ benefits\ \(staff\)|gavotte\ credit\ benefit\ \(employees\)|gavotte\ credit\ benefit\ \(team\)|gavotte\ credit\ benefit\ \(all\ staff\)|gavotte\ credit\ benefit\ \(everyone\)|gavotte\ credit\ benefit\ \(for\ staff\)|no\ gavotte\ credit\ benefit|no\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ policy|gavotte\ credit\ benefits\ policy|gavotte\ credit\ benefit\ policies|gavotte\ credit\ benefits–plan|gavotte\ credit\ benefits–plans|gavotte\ credit\ benefits–package|gavotte\ credit\ benefits–packages|gavotte\ credit\ benefits—program|gavotte\ credit\ benefits—programs|gavotte\ credit\ benefits—plan|gavotte\ credit\ benefits—plans|gavotte\ credit\ benefits—package|gavotte\ credit\ benefits—packages|gavotte\ credit\ benefit—plans|gavotte\ credit\ benefit—packages|gavotte\ credit\ benefit\-perk|gavotte\ credit\ benefit\-perks|gavotte\ credit\ benefits\-perk|gavotte\ credit\ benefit\-scheme|gavotte\ credit\ benefit\-schemes|gavotte\ credit\ benefit\-option|gavotte\ credit\ benefit\-options|gavotte\ credit\ benefit\-policy|gavotte\ credit\ benefit\-policies|gavotte\ credit\ benefit\-entitlement|gavotte\ credit\ benefit\-reimbursement|gavotte\ credit\ benefit\-stipend|gavotte\ credit\ benefit\-allowance|a\ gavotte\ credit\ benefit\ plan|a\ gavotte\ credit\ benefit\ plans|a\ gavotte\ credit\ benefit\ package|a\ gavotte\ credit\ benefit\ packages|a\ gavotte\ credit\ benefits\ plan|a\ gavotte\ credit\ benefits\ package|a\ gavotte\ credit\ benefit\ perk|a\ gavotte\ credit\ benefit\ scheme|a\ gavotte\ credit\ benefit\ policy|the\ gavotte\ credit\ benefit\ plan|the\ gavotte\ credit\ benefit\ package|the\ gavotte\ credit\ benefits\ plan|the\ gavotte\ credit\ benefits\ package|the\ gavotte\ credit\ benefit\ perk|the\ gavotte\ credit\ benefit\ scheme|gavotte\ credit\ benefit\ today|gavotte\ credit\ benefits\ today|gavotte\ credit\ benefit\ now|gavotte\ credit\ benefits\ now|gavotte\ credit\ benefit\ plan\ today|gavotte\ credit\ benefit\ program\ today|gavotte\ credit\ benefit\ of\ \$400|gavotte\ credit\ benefits\ of\ \$400|gavotte\ credit\ benefit\ worth\ \$400|gavotte\ credit\ benefits\ worth\ \$400|gavotte\ credit\ benefit\ up\ to\ \$400|gavotte\ credit\ benefits\ up\ to\ \$400|gavotte\ credit\ benefit\ of\ \$600|gavotte\ credit\ benefits\ of\ \$600|gavotte\ credit\ benefit\ worth\ \$600|gavotte\ credit\ benefits\ worth\ \$600|gavotte\ credit\ benefit\ up\ to\ \$600|gavotte\ credit\ benefits\ up\ to\ \$600|gavotte\ credit\ benefit\ of\ \$800|gavotte\ credit\ benefits\ of\ \$800|gavotte\ credit\ benefit\ worth\ \$800|gavotte\ credit\ benefits\ worth\ \$800|gavotte\ credit\ benefit\ up\ to\ \$800|gavotte\ credit\ benefits\ up\ to\ \$800|gavotte\ credit\ benefit\ for\ dads|gavotte\ credit\ benefits\ for\ dads|gavotte\ credit\ benefit\ for\ fathers|gavotte\ credit\ benefits\ for\ fathers|gavotte\ credit\ benefits\ for\ parents|gavotte\ credit\ benefit\ for\ crew|gavotte\ credit\ benefits\ for\ crew|gavotte\ credit\ benefit\ for\ aides|gavotte\ credit\ benefits\ for\ aides|gavotte\ credit\ benefit\ for\ temps|gavotte\ credit\ benefits\ for\ temps|gavotte\ credit\ benefit\ for\ helpers|gavotte\ credit\ benefits\ for\ helpers|gavotte\ credit\ benefit\ for\ apprentices|gavotte\ credit\ benefits\ for\ apprentices|gavotte\ credit\ benefit\ for\ applicants|gavotte\ credit\ benefits\ for\ applicants|gavotte\ credit\ benefit\ for\ candidates|gavotte\ credit\ benefits\ for\ candidates|gavotte\ credit\ benefit\ for\ executives|gavotte\ credit\ benefits\ for\ executives|gavotte\ credit\ benefit\ bonus|gavotte\ credit\ benefits\ bonus|gavotte\ credit\ benefit\ grant|gavotte\ credit\ benefits\ grant|gavotte\ credit\ benefit\ points|gavotte\ credit\ benefits\ points|gavotte\ credit\ benefit\ reward|gavotte\ credit\ benefits\ reward|gavotte\ credit\ benefit\ coverage|gavotte\ credit\ benefits\ coverage|gavotte\ credit\ benefit\ fund|gavotte\ credit\ benefits\ fund|gavotte\ credit\ benefit\ support|gavotte\ credit\ benefits\ support|additional\ gavotte\ credit\ benefit|additional\ gavotte\ credit\ benefits|extra\ gavotte\ credit\ benefit|extra\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ \$400|gavotte\ credit\ benefits\ \$400|gavotte\ credit\ benefit\ \$600|gavotte\ credit\ benefits\ \$600|gavotte\ credit\ benefit\ \$800|gavotte\ credit\ benefits\ \$800|gavotte\ credit\ benefit\ \$900|gavotte\ credit\ benefits\ \$900|gavotte\ credit\ benefit\ of\ \$900|gavotte\ credit\ benefits\ of\ \$900|gavotte\ credit\ benefit\ worth\ \$900|gavotte\ credit\ benefits\ worth\ \$900|gavotte\ credit\ benefit\ up\ to\ \$900|gavotte\ credit\ benefits\ up\ to\ \$900|gavotte\ credit\ benefit\ for\ moms|gavotte\ credit\ benefits\ for\ moms|gavotte\ credit\ benefit\ for\ mothers|gavotte\ credit\ benefits\ for\ mothers|gavotte\ credit\ benefit\ for\ kids|gavotte\ credit\ benefits\ for\ kids|gavotte\ credit\ benefit\ for\ children|gavotte\ credit\ benefits\ for\ children|gavotte\ credit\ benefit\ for\ seniors|gavotte\ credit\ benefits\ for\ seniors|gavotte\ credit\ benefit\ for\ retirees|gavotte\ credit\ benefits\ for\ retirees|gavotte\ credit\ benefit\ for\ veterans|gavotte\ credit\ benefits\ for\ veterans|gavotte\ credit\ benefit\ for\ spouses|gavotte\ credit\ benefits\ for\ spouses|gavotte\ credit\ benefit\ for\ partners|gavotte\ credit\ benefits\ for\ partners|gavotte\ credit\ benefit\ for\ families|gavotte\ credit\ benefits\ for\ families|gavotte\ credit\ benefit\ for\ dependents|gavotte\ credit\ benefits\ for\ dependents|gavotte\ credit\ benefit\ card|gavotte\ credit\ benefits\ card|gavotte\ credit\ benefit\ pass|gavotte\ credit\ benefits\ pass|gavotte\ credit\ benefit\ access|gavotte\ credit\ benefits\ access|gavotte\ credit\ benefit\ entry|gavotte\ credit\ benefits\ entry|gavotte\ credit\ benefit\ \$1000|gavotte\ credit\ benefits\ \$1000|gavotte\ credit\ benefit\ worth\ \$1000|gavotte\ credit\ benefits\ worth\ \$1000|gavotte\ credit\ benefit\ up\ to\ \$1000|gavotte\ credit\ benefits\ up\ to\ \$1000|gavotte\ credit\ benefit\ \$125|gavotte\ credit\ benefits\ \$125|gavotte\ credit\ benefit\ \$175|gavotte\ credit\ benefits\ \$175|gavotte\ credit\ benefit\ for\ grandparents|gavotte\ credit\ benefits\ for\ grandparents|gavotte\ credit\ benefit\ for\ toddlers|gavotte\ credit\ benefits\ for\ toddlers|gavotte\ credit\ benefit\ for\ infants|gavotte\ credit\ benefits\ for\ infants|gavotte\ credit\ benefit\ for\ babies|gavotte\ credit\ benefits\ for\ babies|gavotte\ credit\ benefit\ for\ teens|gavotte\ credit\ benefits\ for\ teens|gavotte\ credit\ benefit\ for\ teenagers|gavotte\ credit\ benefits\ for\ teenagers|gavotte\ credit\ benefit\ for\ adults|gavotte\ credit\ benefits\ for\ adults|gavotte\ credit\ benefit\ for\ women|gavotte\ credit\ benefits\ for\ women|gavotte\ credit\ benefit\ for\ men|gavotte\ credit\ benefits\ for\ men|gavotte\ credit\ benefit\ for\ girls|gavotte\ credit\ benefits\ for\ girls|gavotte\ credit\ benefit\ for\ boys|gavotte\ credit\ benefits\ for\ boys|gavotte\ credit\ benefit\ ticket|gavotte\ credit\ benefits\ ticket|gavotte\ credit\ benefits\ voucher|gavotte\ credit\ benefit\ membership|gavotte\ credit\ benefits\ membership|gavotte\ credit\ benefit\ subscription|gavotte\ credit\ benefits\ subscription|gavotte\ credit\ benefit\ \$1500|gavotte\ credit\ benefits\ \$1500|gavotte\ credit\ benefit\ worth\ \$1500|gavotte\ credit\ benefits\ worth\ \$1500|gavotte\ credit\ benefit\ up\ to\ \$1500|gavotte\ credit\ benefits\ up\ to\ \$1500|gavotte\ credit\ benefit\ \$225|gavotte\ credit\ benefits\ \$225|gavotte\ credit\ benefit\ \$275|gavotte\ credit\ benefits\ \$275|gavotte\ credit\ benefit\ is\ included|gavotte\ credit\ benefits\ are\ included|gavotte\ credit\ benefit\ is\ provided|gavotte\ credit\ benefits\ are\ provided|gavotte\ credit\ benefit\ \-\ included|gavotte\ credit\ benefits\ \-\ included|gavotte\ credit\ benefit\ \-\ provided|gavotte\ credit\ benefits\ \-\ provided|a\ monthly\ gavotte\ credit\ benefit|a\ monthly\ gavotte\ credit\ benefits|the\ monthly\ gavotte\ credit\ benefit|gavotte\ credit\ benefit\ per\ month|gavotte\ credit\ benefits\ per\ month|gavotte\ credit\ benefit\ per\ year|gavotte\ credit\ benefits\ per\ year|gavotte\ credit\ benefit\ \(worth\ \$100\)|gavotte\ credit\ benefits\ \(worth\ \$100\)|gavotte\ credit\ benefit\ \&\ more|gavotte\ credit\ benefits\ \&\ more|gavotte\ credit\ benefit\ from\ day\ one|gavotte\ credit\ benefits\ from\ day\ one|gavotte\ credit\ benefit\ for\ every\ employee|gavotte\ credit\ benefits\ for\ every\ employee|gavotte\ credit\ benefit\ for\ each\ employee|gavotte\ credit\ benefits\ for\ each\ employee|gavotte\ credit\ benefit\ for\ every\ worker|gavotte\ credit\ benefits\ for\ every\ worker|gavotte\ credit\ benefit\ for\ each\ worker|gavotte\ credit\ benefits\ for\ each\ worker|gavotte\ credit\ benefit\ for\ employee|gavotte\ credit\ benefits\ for\ employee|gavotte\ credit\ benefit\ for\ worker|gavotte\ credit\ benefits\ for\ worker|gavotte\ credit\ benefit\ for\ all\ the\ staff|gavotte\ credit\ benefits\ for\ all\ the\ staff|gavotte\ credit\ benefit\ for\ all\ the\ employees|gavotte\ credit\ benefits\ for\ all\ the\ employees|gavotte\ credit\ benefit\ perks|gavotte\ credit\ benefits\ perks|gavotte\ credit\ benefit\ weekly|gavotte\ credit\ benefits\ weekly|gavotte\ credit\ benefit\ \$700|gavotte\ credit\ benefits\ \$700|gavotte\ credit\ benefit\ \$500|gavotte\ credit\ benefits\ \$500|gavotte\ credit\ benefit\ worth\ \$950|gavotte\ credit\ benefits\ worth\ \$950|gavotte\ credit\ benefit\ worth\ \$700|gavotte\ credit\ benefits\ worth\ \$700|gavotte\ credit\ benefit\ up\ to\ \$700|gavotte\ credit\ benefits\ up\ to\ \$700|gavotte\ credit\ benefit\ for\ sons|gavotte\ credit\ benefits\ for\ sons|gavotte\ credit\ benefit\ for\ daughters|gavotte\ credit\ benefits\ for\ daughters|gavotte\ credit\ benefit\ for\ siblings|gavotte\ credit\ benefits\ for\ siblings|gavotte\ credit\ benefit\ for\ brothers|gavotte\ credit\ benefits\ for\ brothers|gavotte\ credit\ benefit\ for\ sisters|gavotte\ credit\ benefits\ for\ sisters|gavotte\ credit\ benefit\ for\ husbands|gavotte\ credit\ benefits\ for\ husbands|gavotte\ credit\ benefit\ for\ wives|gavotte\ credit\ benefits\ for\ wives|gavotte\ credit\ benefit\ for\ grandchildren|gavotte\ credit\ benefits\ for\ grandchildren|gavotte\ credit\ benefit\ for\ nieces|gavotte\ credit\ benefits\ for\ nieces|gavotte\ credit\ benefit\ for\ nephews|gavotte\ credit\ benefits\ for\ nephews|gavotte\ credit\ benefit\ for\ uncles|gavotte\ credit\ benefits\ for\ uncles|gavotte\ credit\ benefit\ for\ aunts|gavotte\ credit\ benefits\ for\ aunts|gavotte\ credit\ benefit\ for\ cousins|gavotte\ credit\ benefits\ for\ cousins|gavotte\ credit\ benefit\ wallet|gavotte\ credit\ benefits\ wallet|gavotte\ credit\ benefit\ gift|gavotte\ credit\ benefits\ gift|gavotte\ credit\ benefit\ coupon|gavotte\ credit\ benefits\ coupon|gavotte\ credit\ benefit\ deal|gavotte\ credit\ benefits\ deal|gavotte\ credit\ benefit\ credit\ card|gavotte\ credit\ benefits\ credit\ card|gavotte\ credit\ benefit\ gift\ card|gavotte\ credit\ benefits\ gift\ card|gavotte\ credit\ benefit\ \$2000|gavotte\ credit\ benefits\ \$2000|gavotte\ credit\ benefit\ worth\ \$2000|gavotte\ credit\ benefits\ worth\ \$2000|gavotte\ credit\ benefit\ up\ to\ \$2000|gavotte\ credit\ benefits\ up\ to\ \$2000|gavotte\ credit\ benefit\ \$325|gavotte\ credit\ benefits\ \$325|gavotte\ credit\ benefit\ \$375|gavotte\ credit\ benefits\ \$375|gavotte\ credit\ benefit…|gavotte\ credit\ benefits…|gavotte\ credit\ benefit\ …|gavotte\ credit\ benefits\ …|gavotte\ credit\ benefit\-|gavotte\ credit\ benefits\-|gavotte\ credit\ benefit\ \-|gavotte\ credit\ benefits\ \-|gavotte\ credit\ benefit–|gavotte\ credit\ benefits–|gavotte\ credit\ benefit—|gavotte\ credit\ benefits—|gavotte\ credit\ benefit\ wallet\ for\ employees|gavotte\ credit\ benefits\ wallet\ for\ employees|gavotte\ credit\ benefit\ wallet\ for\ staff|gavotte\ credit\ benefits\ wallet\ for\ staff|gavotte\ credit\ benefit\ for\ in\-laws|gavotte\ credit\ benefits\ for\ in\-laws|gavotte\ credit\ benefit\ for\ stepchildren|gavotte\ credit\ benefits\ for\ stepchildren|gavotte\ credit\ benefit\ for\ stepkids|gavotte\ credit\ benefits\ for\ stepkids|gavotte\ credit\ benefit\ for\ foster\ children|gavotte\ credit\ benefits\ for\ foster\ children|gavotte\ credit\ benefit\ for\ adopted\ children|gavotte\ credit\ benefits\ for\ adopted\ children|gavotte\ credit\ benefit\ for\ godchildren|gavotte\ credit\ benefits\ for\ godchildren|gavotte\ credit\ benefit\ for\ grandsons|gavotte\ credit\ benefits\ for\ grandsons|gavotte\ credit\ benefit\ for\ granddaughters|gavotte\ credit\ benefits\ for\ granddaughters|gavotte\ credit\ benefit\ for\ great\-grandchildren|gavotte\ credit\ benefits\ for\ great\-grandchildren|gavotte\ credit\ benefit\ for\ parents\-in\-law|gavotte\ credit\ benefits\ for\ parents\-in\-law|gavotte\ credit\ benefit\ for\ mothers\-in\-law|gavotte\ credit\ benefits\ for\ mothers\-in\-law|gavotte\ credit\ benefit\ for\ fathers\-in\-law|gavotte\ credit\ benefits\ for\ fathers\-in\-law|gavotte\ credit\ benefit\ for\ sisters\-in\-law|gavotte\ credit\ benefits\ for\ sisters\-in\-law|gavotte\ credit\ benefit\ for\ brothers\-in\-law|gavotte\ credit\ benefits\ for\ brothers\-in\-law|gavotte\ credit\ benefit\ check|gavotte\ credit\ benefits\ check|gavotte\ credit\ benefit\ payout|gavotte\ credit\ benefits\ payout|gavotte\ credit\ benefit\ app|gavotte\ credit\ benefits\ app|gavotte\ credit\ benefit\ portal|gavotte\ credit\ benefits\ portal|gavotte\ credit\ benefit\ account|gavotte\ credit\ benefits\ account|gavotte\ credit\ benefit\ balance|gavotte\ credit\ benefits\ balance|gavotte\ credit\ benefit\ \$2500|gavotte\ credit\ benefits\ \$2500|gavotte\ credit\ benefit\ worth\ \$2500|gavotte\ credit\ benefits\ worth\ \$2500|gavotte\ credit\ benefit\ up\ to\ \$2500|gavotte\ credit\ benefits\ up\ to\ \$2500|gavotte\ credit\ benefit\ \$100|gavotte\ credit\ benefits\ \$100|gavotte\ credit\ benefit\ \$425|gavotte\ credit\ benefits\ \$425|gavotte\ credit\ benefit\ \$475|gavotte\ credit\ benefits\ \$475|gavotte\ credit\ benefit\ each\ month|gavotte\ credit\ benefits\ each\ month|gavotte\ credit\ benefit\ every\ month|gavotte\ credit\ benefits\ every\ month|gavotte\ credit\ benefit\ each\ year|gavotte\ credit\ benefits\ each\ year|gavotte\ credit\ benefit\ every\ year|gavotte\ credit\ benefits\ every\ year|gavotte\ credit\ benefit\ each\ week|gavotte\ credit\ benefits\ each\ week|gavotte\ credit\ benefit\ every\ week|gavotte\ credit\ benefits\ every\ week|gavotte\ credit\ benefit\ each\ day|gavotte\ credit\ benefits\ each\ day|gavotte\ credit\ benefit\ every\ day|gavotte\ credit\ benefits\ every\ day|gavotte\ credit\ benefit\ per\ week|gavotte\ credit\ benefits\ per\ week|gavotte\ credit\ benefit\ per\ day|gavotte\ credit\ benefits\ per\ day|gavotte\ credit\ benefit;|gavotte\ credit\ benefits;|gavotte\ credit\ benefit,|gavotte\ credit\ benefits,|gavotte\ credit\ benefit\ check\ for\ employees|gavotte\ credit\ benefits\ check\ for\ employees|gavotte\ credit\ benefit\ account\ for\ staff|gavotte\ credit\ benefits\ account\ for\ staff|free\ gavotte\ credit\ benefits\ for\ all\ staff|free\ gavotte\ credit\ benefit\ for\ all\ employees|free\ gavotte\ credit\ benefits\ for\ all\ employees|free\ gavotte\ credit\ benefits\ for\ team|free\ gavotte\ credit\ benefit\ for\ volunteers|free\ gavotte\ credit\ benefits\ for\ volunteers|free\ gavotte\ credit\ benefit\ for\ workers|free\ gavotte\ credit\ benefits\ for\ workers|free\ gavotte\ credit\ benefit\ for\ everyone|free\ gavotte\ credit\ benefits\ for\ everyone|free\ gavotte\ credit\ benefit\ for\ team\ members|free\ gavotte\ credit\ benefits\ for\ team\ members|free\ gavotte\ credit\ benefit\ for\ colleagues|free\ gavotte\ credit\ benefits\ for\ colleagues|includes\ gavotte\ credit\ benefit\ for\ staff|includes\ gavotte\ credit\ benefits\ for\ staff|includes\ gavotte\ credit\ benefit\ for\ employees|includes\ gavotte\ credit\ benefits\ for\ employees|includes\ gavotte\ credit\ benefit\ for\ all\ staff|includes\ gavotte\ credit\ benefits\ for\ all\ staff|includes\ gavotte\ credit\ benefit\ for\ all\ employees|includes\ gavotte\ credit\ benefits\ for\ all\ employees|includes\ gavotte\ credit\ benefit\ for\ team|includes\ gavotte\ credit\ benefits\ for\ team|includes\ gavotte\ credit\ benefit\ for\ volunteers|includes\ gavotte\ credit\ benefits\ for\ volunteers|includes\ gavotte\ credit\ benefit\ for\ workers|includes\ gavotte\ credit\ benefits\ for\ workers|includes\ gavotte\ credit\ benefit\ for\ everyone|includes\ gavotte\ credit\ benefits\ for\ everyone|includes\ gavotte\ credit\ benefit\ for\ team\ members|includes\ gavotte\ credit\ benefits\ for\ team\ members|includes\ gavotte\ credit\ benefit\ for\ colleagues|includes\ gavotte\ credit\ benefits\ for\ colleagues|with\ gavotte\ credit\ benefit\ for\ staff|with\ gavotte\ credit\ benefits\ for\ staff|with\ gavotte\ credit\ benefit\ for\ employees|with\ gavotte\ credit\ benefits\ for\ employees|with\ gavotte\ credit\ benefit\ for\ all\ staff|with\ gavotte\ credit\ benefits\ for\ all\ staff|with\ gavotte\ credit\ benefit\ for\ all\ employees|with\ gavotte\ credit\ benefits\ for\ all\ employees|with\ gavotte\ credit\ benefit\ for\ team|with\ gavotte\ credit\ benefits\ for\ team|with\ gavotte\ credit\ benefit\ for\ volunteers|with\ gavotte\ credit\ benefits\ for\ volunteers|with\ gavotte\ credit\ benefit\ for\ workers|with\ gavotte\ credit\ benefits\ for\ workers|with\ gavotte\ credit\ benefit\ for\ everyone|with\ gavotte\ credit\ benefits\ for\ everyone|with\ gavotte\ credit\ benefit\ for\ team\ members|with\ gavotte\ credit\ benefits\ for\ team\ members|with\ gavotte\ credit\ benefit\ for\ colleagues|with\ gavotte\ credit\ benefits\ for\ colleagues|our\ gavotte\ credit\ benefits\ for\ employees|our\ gavotte\ credit\ benefit\ for\ all\ staff|our\ gavotte\ credit\ benefits\ for\ all\ staff|our\ gavotte\ credit\ benefit\ for\ all\ employees|our\ gavotte\ credit\ benefits\ for\ all\ employees|our\ gavotte\ credit\ benefits\ for\ team|our\ gavotte\ credit\ benefit\ for\ volunteers|our\ gavotte\ credit\ benefits\ for\ volunteers|our\ gavotte\ credit\ benefit\ for\ workers|our\ gavotte\ credit\ benefits\ for\ workers|our\ gavotte\ credit\ benefit\ for\ everyone|our\ gavotte\ credit\ benefits\ for\ everyone|our\ gavotte\ credit\ benefit\ for\ team\ members|our\ gavotte\ credit\ benefits\ for\ team\ members|our\ gavotte\ credit\ benefit\ for\ colleagues|our\ gavotte\ credit\ benefits\ for\ colleagues|your\ gavotte\ credit\ benefits\ for\ staff|your\ gavotte\ credit\ benefit\ for\ employees|your\ gavotte\ credit\ benefits\ for\ employees|your\ gavotte\ credit\ benefit\ for\ all\ staff|your\ gavotte\ credit\ benefits\ for\ all\ staff|your\ gavotte\ credit\ benefit\ for\ all\ employees|your\ gavotte\ credit\ benefits\ for\ all\ employees|your\ gavotte\ credit\ benefit\ for\ team|your\ gavotte\ credit\ benefits\ for\ team|your\ gavotte\ credit\ benefit\ for\ volunteers|your\ gavotte\ credit\ benefits\ for\ volunteers|your\ gavotte\ credit\ benefit\ for\ workers|your\ gavotte\ credit\ benefits\ for\ workers|your\ gavotte\ credit\ benefit\ for\ everyone|your\ gavotte\ credit\ benefits\ for\ everyone|your\ gavotte\ credit\ benefit\ for\ team\ members|your\ gavotte\ credit\ benefits\ for\ team\ members|your\ gavotte\ credit\ benefit\ for\ colleagues|your\ gavotte\ credit\ benefits\ for\ colleagues|gavotte\ credit\ benefit\ for\ widows|gavotte\ credit\ benefits\ for\ widows|gavotte\ credit\ benefit\ for\ widowers|gavotte\ credit\ benefits\ for\ widowers|gavotte\ credit\ benefit\ for\ orphans|gavotte\ credit\ benefits\ for\ orphans|gavotte\ credit\ benefit\ for\ foster\ parents|gavotte\ credit\ benefits\ for\ foster\ parents|gavotte\ credit\ benefit\ for\ single\ parents|gavotte\ credit\ benefits\ for\ single\ parents|gavotte\ credit\ benefit\ for\ new\ parents|gavotte\ credit\ benefits\ for\ new\ parents|gavotte\ credit\ benefit\ for\ expecting\ mothers|gavotte\ credit\ benefits\ for\ expecting\ mothers|gavotte\ credit\ benefit\ for\ pregnant\ women|gavotte\ credit\ benefits\ for\ pregnant\ women|gavotte\ credit\ benefit\ helpline|gavotte\ credit\ benefits\ helpline|gavotte\ credit\ benefit\ hotline|gavotte\ credit\ benefits\ hotline|gavotte\ credit\ benefit\ center|gavotte\ credit\ benefits\ center|gavotte\ credit\ benefit\ centre|gavotte\ credit\ benefits\ centre|gavotte\ credit\ benefit\ office|gavotte\ credit\ benefits\ office|gavotte\ credit\ benefit\ desk|gavotte\ credit\ benefits\ desk|gavotte\ credit\ benefit\ line|gavotte\ credit\ benefits\ line|gavotte\ credit\ benefit\ \$3000|gavotte\ credit\ benefits\ \$3000|gavotte\ credit\ benefit\ worth\ \$3000|gavotte\ credit\ benefits\ worth\ \$3000|gavotte\ credit\ benefit\ up\ to\ \$3000|gavotte\ credit\ benefits\ up\ to\ \$3000|gavotte\ credit\ benefit\ \$525|gavotte\ credit\ benefits\ \$525|gavotte\ credit\ benefit\ \$575|gavotte\ credit\ benefits\ \$575|gavotte\ credit\ benefit\ twice\ a\ month|gavotte\ credit\ benefits\ twice\ a\ month|gavotte\ credit\ benefit\ twice\ a\ year|gavotte\ credit\ benefits\ twice\ a\ year|gavotte\ credit\ benefit\ once\ a\ month|gavotte\ credit\ benefits\ once\ a\ month|gavotte\ credit\ benefit\ once\ a\ year|gavotte\ credit\ benefits\ once\ a\ year|gavotte\ credit\ benefit\.\.|gavotte\ credit\ benefits\.\.|free\ gavotte\-credit\ benefit|free\ gavotte\-credit\ benefits|includes\ gavotte\-credit\ benefit|includes\ gavotte\-credit\ benefits|with\ gavotte\-credit\ benefit|with\ gavotte\-credit\ benefits|our\ gavotte\-credit\ benefit|our\ gavotte\-credit\ benefits|your\ gavotte\-credit\ benefit|your\ gavotte\-credit\ benefits|a\ gavotte\-credit\ benefits|the\ gavotte\-credit\ benefit|monthly\ gavotte\-credit\ benefit|monthly\ gavotte\-credit\ benefits|annual\ gavotte\-credit\ benefit|annual\ gavotte\-credit\ benefits|generous\ gavotte\-credit\ benefit|generous\ gavotte\-credit\ benefits|paid\ gavotte\-credit\ benefit|paid\ gavotte\-credit\ benefits|gavotte\-credit\ benefits\ for\ employees|gavotte\-credit\ benefits\ for\ all\ staff|gavotte\-credit\ benefits\ for\ all\ employees|gavotte\-credit\ benefits\ for\ team|gavotte\-credit\ benefit\ for\ volunteers|gavotte\-credit\ benefits\ for\ volunteers|gavotte\-credit\ benefit\ for\ workers|gavotte\-credit\ benefits\ for\ workers|gavotte\-credit\ benefit\ for\ everyone|gavotte\-credit\ benefits\ for\ everyone|gavotte\-credit\ benefit\ for\ team\ members|gavotte\-credit\ benefits\ for\ team\ members|gavotte\-credit\ benefit\ for\ colleagues|gavotte\-credit\ benefits\ for\ colleagues|gavotte\-credit\ benefit\ for\ contractors|gavotte\-credit\ benefits\ for\ contractors|gavotte\-credit\ benefit\ for\ interns|gavotte\-credit\ benefits\ for\ interns|gavotte\-credit\ benefit\ package|gavotte\-credit\ benefits\ package|gavotte\-credit\ benefit\ scheme|gavotte\-credit\ benefits\ scheme|gavotte\-credit\ benefit\ policy|gavotte\-credit\ benefits\ policy|gavotte\-credit\ benefit\ perk|gavotte\-credit\ benefits\ perk|gavotte\-credit\ benefit\ options|gavotte\-credit\ benefits\ options|gavotte\ credit\ benefit\ \$3500|gavotte\ credit\ benefits\ \$3500|gavotte\ credit\ benefit\ worth\ \$3500|gavotte\ credit\ benefits\ worth\ \$3500|gavotte\ credit\ benefit\ up\ to\ \$3500|gavotte\ credit\ benefits\ up\ to\ \$3500|gavotte\ credit\ benefit\ \$625|gavotte\ credit\ benefits\ \$625|gavotte\ credit\ benefit\ \$675|gavotte\ credit\ benefits\ \$675|gavotte\ credit\ benefit\ for\ stepparents|gavotte\ credit\ benefits\ for\ stepparents|gavotte\ credit\ benefit\ for\ stepmothers|gavotte\ credit\ benefits\ for\ stepmothers|gavotte\ credit\ benefit\ for\ stepfathers|gavotte\ credit\ benefits\ for\ stepfathers|gavotte\ credit\ benefit\ for\ godparents|gavotte\ credit\ benefits\ for\ godparents|gavotte\ credit\ benefit\ for\ godmothers|gavotte\ credit\ benefits\ for\ godmothers|gavotte\ credit\ benefit\ for\ godfathers|gavotte\ credit\ benefits\ for\ godfathers|gavotte\ credit\ benefit\ for\ boyfriends|gavotte\ credit\ benefits\ for\ boyfriends|gavotte\ credit\ benefit\ for\ girlfriends|gavotte\ credit\ benefits\ for\ girlfriends|gavotte\ credit\ benefit\ marketplace|gavotte\ credit\ benefits\ marketplace|gavotte\ credit\ benefit\ store|gavotte\ credit\ benefits\ store|gavotte\ credit\ benefit\ shop|gavotte\ credit\ benefits\ shop|gavotte\ credit\ benefit\ catalog|gavotte\ credit\ benefits\ catalog|gavotte\ credit\ benefit\ catalogue|gavotte\ credit\ benefits\ catalogue|gavotte\ credit\ benefit\ directory|gavotte\ credit\ benefits\ directory|gavotte\ credit\ benefit\ guide|gavotte\ credit\ benefits\ guide|gavotte\ credit\ benefit\ handbook|gavotte\ credit\ benefits\ handbook|gavotte\ credit\ benefit\ every\ other\ month|gavotte\ credit\ benefits\ every\ other\ month|gavotte\ credit\ benefit\ every\ other\ year|gavotte\ credit\ benefits\ every\ other\ year|gavotte\ credit\ benefit\ every\ other\ week|gavotte\ credit\ benefits\ every\ other\ week|gavotte\ credit\ benefit\ twice\ weekly|gavotte\ credit\ benefits\ twice\ weekly|gavotte\ credit\ benefit\ twice\ monthly|gavotte\ credit\ benefits\ twice\ monthly|gavotte\ credit\ benefit\ twice\ yearly|gavotte\ credit\ benefits\ twice\ yearly|gavotte\ credit\ benefit\ once\ weekly|gavotte\ credit\ benefits\ once\ weekly|gavotte\ credit\ benefits\.\.\.|"gavotte\ credit\ benefit"|"gavotte\ credit\ benefits"|'gavotte\ credit\ benefit'|'gavotte\ credit\ benefits'|“gavotte\ credit\ benefit”|“gavotte\ credit\ benefits”|‘gavotte\ credit\ benefit’|‘gavotte\ credit\ benefits’|\[gavotte\ credit\ benefit\]|\[gavotte\ credit\ benefits\]|\{gavotte\ credit\ benefit\}|\{gavotte\ credit\ benefits\}|«gavotte\ credit\ benefit»|«gavotte\ credit\ benefits»|\(gavotte\ credit\ benefit|\(gavotte\ credit\ benefits|\[gavotte\ credit\ benefit|\[gavotte\ credit\ benefits|gavotte​\ credit\ benefit|gavotte​\ credit\ benefits|gavotte\ credit\ bene​fit|gavotte\ credit\ bene​fits|gavotte‌\ credit\ benefit|gavotte‌\ credit\ benefits|gavotte\ credit\ bene‌fit|gavotte\ credit\ bene‌fits|gavotte‍\ credit\ benefit|gavotte‍\ credit\ benefits|gavotte\ credit\ bene‍fit|gavotte\ credit\ bene‍fits|gavotte­\ credit\ benefit|gavotte­\ credit\ benefits|gavotte\ credit\ bene­fit|gavotte\ credit\ bene­fits|gavotte⁠\ credit\ benefit|gavotte⁠\ credit\ benefits|gavotte\ credit\ bene⁠fit|gavotte\ credit\ bene⁠fits|gavotte﻿\ credit\ benefit|gavotte﻿\ credit\ benefits|gavotte\ credit\ bene﻿fit|gavotte\ credit\ bene﻿fits|gavotte\ credit\ benefit\ \&\ perks|gavotte\ credit\ benefits\ \&\ perks|gavotte\ credit\ benefit\ \+\ perks|gavotte\ credit\ benefits\ \+\ perks|gavotte\ credit\ benefit\ \&\ benefits|gavotte\ credit\ benefits\ \&\ benefits|gavotte\ credit\ benefit\ \+\ benefits|gavotte\ credit\ benefits\ \+\ benefits|gavotte\ credit\ benefit\ \&\ extras|gavotte\ credit\ benefits\ \&\ extras|gavotte\ credit\ benefit\ \+\ extras|gavotte\ credit\ benefits\ \+\ extras|plus\ gavotte\ credit\ benefit|plus\ gavotte\ credit\ benefits|plus\ gavotte\ credit\ benefit\ program|plus\ gavotte\ credit\ benefits\ program|also\ gavotte\ credit\ benefit|also\ gavotte\ credit\ benefits|also\ gavotte\ credit\ benefit\ program|also\ gavotte\ credit\ benefits\ program|our\ gavotte\ credit\ benefit\ scheme|our\ gavotte\ credit\ benefits\ scheme|our\ gavotte\ credit\ benefit\ perk|our\ gavotte\ credit\ benefits\ perk|your\ gavotte\ credit\ benefits\ program|your\ gavotte\ credit\ benefits\ plan|your\ gavotte\ credit\ benefit\ package|your\ gavotte\ credit\ benefits\ package|your\ gavotte\ credit\ benefit\ scheme|your\ gavotte\ credit\ benefits\ scheme|your\ gavotte\ credit\ benefit\ perk|your\ gavotte\ credit\ benefits\ perk|the\ gavotte\ credit\ benefits\ program|the\ gavotte\ credit\ benefits\ scheme|the\ gavotte\ credit\ benefits\ perk|a\ gavotte\ credit\ benefits\ scheme|a\ gavotte\ credit\ benefits\ perk|free\ gavotte\ credit\ benefit\ package|free\ gavotte\ credit\ benefits\ package|free\ gavotte\ credit\ benefit\ scheme|free\ gavotte\ credit\ benefits\ scheme|free\ gavotte\ credit\ benefit\ perk|free\ gavotte\ credit\ benefits\ perk|staff\ gavotte\ credit\ benefits\ program|staff\ gavotte\ credit\ benefit\ plan|staff\ gavotte\ credit\ benefits\ plan|staff\ gavotte\ credit\ benefit\ package|staff\ gavotte\ credit\ benefits\ package|staff\ gavotte\ credit\ benefit\ scheme|staff\ gavotte\ credit\ benefits\ scheme|staff\ gavotte\ credit\ benefit\ perk|staff\ gavotte\ credit\ benefits\ perk|employee\ gavotte\ credit\ benefits\ plan|employee\ gavotte\ credit\ benefit\ package|employee\ gavotte\ credit\ benefits\ package|employee\ gavotte\ credit\ benefit\ scheme|employee\ gavotte\ credit\ benefits\ scheme|employee\ gavotte\ credit\ benefit\ perk|employee\ gavotte\ credit\ benefits\ perk|monthly\ gavotte\ credit\ benefit\ scheme|monthly\ gavotte\ credit\ benefits\ scheme|monthly\ gavotte\ credit\ benefit\ perk|monthly\ gavotte\ credit\ benefits\ perk|annual\ gavotte\ credit\ benefits\ program|annual\ gavotte\ credit\ benefits\ plan|annual\ gavotte\ credit\ benefits\ package|annual\ gavotte\ credit\ benefit\ scheme|annual\ gavotte\ credit\ benefits\ scheme|annual\ gavotte\ credit\ benefit\ perk|annual\ gavotte\ credit\ benefits\ perk|generous\ gavotte\ credit\ benefits\ plan|generous\ gavotte\ credit\ benefits\ package|generous\ gavotte\ credit\ benefit\ scheme|generous\ gavotte\ credit\ benefits\ scheme|generous\ gavotte\ credit\ benefit\ perk|generous\ gavotte\ credit\ benefits\ perk|paid\ gavotte\ credit\ benefit\ program|paid\ gavotte\ credit\ benefits\ program|paid\ gavotte\ credit\ benefit\ plan|paid\ gavotte\ credit\ benefits\ plan|paid\ gavotte\ credit\ benefit\ package|paid\ gavotte\ credit\ benefits\ package|paid\ gavotte\ credit\ benefit\ scheme|paid\ gavotte\ credit\ benefits\ scheme|paid\ gavotte\ credit\ benefit\ perk|paid\ gavotte\ credit\ benefits\ perk|includes\ gavotte\ credit\ benefits\ program|includes\ gavotte\ credit\ benefit\ plan|includes\ gavotte\ credit\ benefits\ plan|includes\ gavotte\ credit\ benefit\ package|includes\ gavotte\ credit\ benefits\ package|includes\ gavotte\ credit\ benefit\ scheme|includes\ gavotte\ credit\ benefits\ scheme|includes\ gavotte\ credit\ benefit\ perk|includes\ gavotte\ credit\ benefits\ perk|with\ gavotte\ credit\ benefit\ program|with\ gavotte\ credit\ benefits\ program|with\ gavotte\ credit\ benefit\ plan|with\ gavotte\ credit\ benefits\ plan|with\ gavotte\ credit\ benefit\ package|with\ gavotte\ credit\ benefits\ package|with\ gavotte\ credit\ benefit\ scheme|with\ gavotte\ credit\ benefits\ scheme|with\ gavotte\ credit\ benefit\ perk|with\ gavotte\ credit\ benefits\ perk|gavotte\ credit\ benefit\ for\ fiances|gavotte\ credit\ benefits\ for\ fiances|gavotte\ credit\ benefit\ for\ fiancees|gavotte\ credit\ benefits\ for\ fiancees|gavotte\ credit\ benefit\ for\ roommates|gavotte\ credit\ benefits\ for\ roommates|gavotte\ credit\ benefit\ for\ housemates|gavotte\ credit\ benefits\ for\ housemates|gavotte\ credit\ benefit\ for\ neighbors|gavotte\ credit\ benefits\ for\ neighbors|gavotte\ credit\ benefit\ for\ neighbours|gavotte\ credit\ benefits\ for\ neighbours|gavotte\ credit\ benefit\ for\ guests|gavotte\ credit\ benefits\ for\ guests|gavotte\ credit\ benefit\ for\ visitors|gavotte\ credit\ benefits\ for\ visitors|gavotte\ credit\ benefit\ lounge|gavotte\ credit\ benefits\ lounge|gavotte\ credit\ benefit\ room|gavotte\ credit\ benefits\ room|gavotte\ credit\ benefit\ space|gavotte\ credit\ benefits\ space|gavotte\ credit\ benefit\ area|gavotte\ credit\ benefits\ area|gavotte\ credit\ benefit\ zone|gavotte\ credit\ benefits\ zone|gavotte\ credit\ benefit\ corner|gavotte\ credit\ benefits\ corner|gavotte\ credit\ benefit\ hub|gavotte\ credit\ benefits\ hub|gavotte\ credit\ benefit\ club|gavotte\ credit\ benefits\ club|gavotte\ credit\ benefit\ \$4000|gavotte\ credit\ benefits\ \$4000|gavotte\ credit\ benefit\ worth\ \$4000|gavotte\ credit\ benefits\ worth\ \$4000|gavotte\ credit\ benefit\ up\ to\ \$4000|gavotte\ credit\ benefits\ up\ to\ \$4000|gavotte\ credit\ benefit\ \$725|gavotte\ credit\ benefits\ \$725|gavotte\ credit\ benefit\ \$775|gavotte\ credit\ benefits\ \$775|gavotte\ credit\ benefit\ every\ fortnight|gavotte\ credit\ benefits\ every\ fortnight|gavotte\ credit\ benefit\ fortnightly|gavotte\ credit\ benefits\ fortnightly|gavotte\ credit\ benefit\ biweekly|gavotte\ credit\ benefits\ biweekly|gavotte\ credit\ benefit\ every\ two\ weeks|gavotte\ credit\ benefits\ every\ two\ weeks|gavotte\ credit\ benefit\ every\ two\ months|gavotte\ credit\ benefits\ every\ two\ months|gavotte\ credit\ benefit\~|gavotte\ credit\ benefits\~|gavotte\ credit\ benefit\*|gavotte\ credit\ benefits\*|gavotte\ credit\ benefit\ for\ landlords|gavotte\ credit\ benefits\ for\ landlords|gavotte\ credit\ benefit\ for\ landladies|gavotte\ credit\ benefits\ for\ landladies|gavotte\ credit\ benefit\ for\ tenants|gavotte\ credit\ benefits\ for\ tenants|gavotte\ credit\ benefit\ for\ renters|gavotte\ credit\ benefits\ for\ renters|gavotte\ credit\ benefit\ for\ homeowners|gavotte\ credit\ benefits\ for\ homeowners|gavotte\ credit\ benefit\ for\ residents|gavotte\ credit\ benefits\ for\ residents|gavotte\ credit\ benefit\ for\ occupants|gavotte\ credit\ benefits\ for\ occupants|gavotte\ credit\ benefit\ for\ dwellers|gavotte\ credit\ benefits\ for\ dwellers|gavotte\ credit\ benefit\ for\ lodgers|gavotte\ credit\ benefits\ for\ lodgers|gavotte\ credit\ benefit\ for\ boarders|gavotte\ credit\ benefits\ for\ boarders|gavotte\ credit\ benefit\ arena|gavotte\ credit\ benefits\ arena|gavotte\ credit\ benefit\ stadium|gavotte\ credit\ benefits\ stadium|gavotte\ credit\ benefit\ venue|gavotte\ credit\ benefits\ venue|gavotte\ credit\ benefit\ campus|gavotte\ credit\ benefits\ campus|gavotte\ credit\ benefit\ facility|gavotte\ credit\ benefits\ facility|gavotte\ credit\ benefit\ complex|gavotte\ credit\ benefits\ complex|gavotte\ credit\ benefit\ pavilion|gavotte\ credit\ benefits\ pavilion|gavotte\ credit\ benefit\ terrace|gavotte\ credit\ benefits\ terrace|gavotte\ credit\ benefit\ balcony|gavotte\ credit\ benefits\ balcony|gavotte\ credit\ benefit\ deck|gavotte\ credit\ benefits\ deck|gavotte\ credit\ benefit\ patio|gavotte\ credit\ benefits\ patio|gavotte\ credit\ benefit\ \$4500|gavotte\ credit\ benefits\ \$4500|gavotte\ credit\ benefit\ worth\ \$4500|gavotte\ credit\ benefits\ worth\ \$4500|gavotte\ credit\ benefit\ up\ to\ \$4500|gavotte\ credit\ benefits\ up\ to\ \$4500|gavotte\ credit\ benefit\ \$825|gavotte\ credit\ benefits\ \$825|gavotte\ credit\ benefit\ \$875|gavotte\ credit\ benefits\ \$875|gavotte\ credit\ benefit\ each\ quarter|gavotte\ credit\ benefits\ each\ quarter|gavotte\ credit\ benefit\ per\ quarter|gavotte\ credit\ benefits\ per\ quarter|gavotte\ credit\ benefit\ every\ semester|gavotte\ credit\ benefits\ every\ semester|gavotte\ credit\ benefit\ each\ semester|gavotte\ credit\ benefits\ each\ semester|gavotte\ credit\ benefit\ per\ semester|gavotte\ credit\ benefits\ per\ semester|gavotte\ credit\ benefit\ every\ trimester|gavotte\ credit\ benefits\ every\ trimester|gavotte\ credit\ benefit\^|gavotte\ credit\ benefits\^|gavotte\ credit\ benefit\#|gavotte\ credit\ benefits\#|gavotte\ credit\ benefit@|gavotte\ credit\ benefits@|•gavotte\ credit\ benefit|•gavotte\ credit\ benefits|\*\ gavotte\ credit\ benefit|\*\ gavotte\ credit\ benefits|>\ gavotte\ credit\ benefit|>\ gavotte\ credit\ benefits|—\ gavotte\ credit\ benefit|—\ gavotte\ credit\ benefits|–\ gavotte\ credit\ benefit|–\ gavotte\ credit\ benefits|enjoy\ gavotte\ credit\ benefit|enjoy\ gavotte\ credit\ benefits|enjoy\ gavotte\ credit\ benefit\ program|enjoy\ gavotte\ credit\ benefits\ program|get\ gavotte\ credit\ benefit|get\ gavotte\ credit\ benefits|get\ gavotte\ credit\ benefit\ program|get\ gavotte\ credit\ benefits\ program|receive\ gavotte\ credit\ benefit|receive\ gavotte\ credit\ benefits|receive\ gavotte\ credit\ benefit\ program|receive\ gavotte\ credit\ benefits\ program|offering\ gavotte\ credit\ benefit|offering\ gavotte\ credit\ benefits|offering\ gavotte\ credit\ benefit\ program|offering\ gavotte\ credit\ benefits\ program|providing\ gavotte\ credit\ benefit|providing\ gavotte\ credit\ benefits|providing\ gavotte\ credit\ benefit\ program|providing\ gavotte\ credit\ benefits\ program|featuring\ gavotte\ credit\ benefit|featuring\ gavotte\ credit\ benefits|featuring\ gavotte\ credit\ benefit\ program|featuring\ gavotte\ credit\ benefits\ program|gavotte\ credit\ benefit\ \&\ rewards|gavotte\ credit\ benefits\ \&\ rewards|gavotte\ credit\ benefit\ \+\ rewards|gavotte\ credit\ benefits\ \+\ rewards|gavotte\ credit\ benefit\ \&\ savings|gavotte\ credit\ benefits\ \&\ savings|gavotte\ credit\ benefit\ \+\ savings|gavotte\ credit\ benefits\ \+\ savings|gavotte\ credit\ benefit\ \&\ discounts|gavotte\ credit\ benefits\ \&\ discounts|gavotte\ credit\ benefit\ \+\ discounts|gavotte\ credit\ benefits\ \+\ discounts|‹gavotte\ credit\ benefit›|‹gavotte\ credit\ benefits›|„gavotte\ credit\ benefit“|„gavotte\ credit\ benefits“|〈gavotte\ credit\ benefit〉|〈gavotte\ credit\ benefits〉|​gavotte\ credit\ benefit|​gavotte\ credit\ benefits|gavotte\ credit\ benefit​|gavotte\ credit\ benefits​|⁠gavotte\ credit\ benefit|⁠gavotte\ credit\ benefits|gavotte\ credit\ benefit⁠|gavotte\ credit\ benefits⁠|﻿gavotte\ credit\ benefit|﻿gavotte\ credit\ benefits|gavotte\ credit\ benefit﻿|gavotte\ credit\ benefits﻿|great\ gavotte\ credit\ benefit|great\ gavotte\ credit\ benefits|great\ gavotte\ credit\ benefit\ program|discounted\ gavotte\ credit\ benefit|discounted\ gavotte\ credit\ benefits|discounted\ gavotte\ credit\ benefit\ program|employer\-paid\ gavotte\ credit\ benefit|employer\-paid\ gavotte\ credit\ benefits|employer\-paid\ gavotte\ credit\ benefit\ program|company\-paid\ gavotte\ credit\ benefit|company\-paid\ gavotte\ credit\ benefits|company\-paid\ gavotte\ credit\ benefit\ program|exclusive\ gavotte\ credit\ benefit|exclusive\ gavotte\ credit\ benefits|exclusive\ gavotte\ credit\ benefit\ program|premium\ gavotte\ credit\ benefit|premium\ gavotte\ credit\ benefits|premium\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ after\ probation|gavotte\ credit\ benefits\ after\ probation|gavotte\ credit\ benefit\ for\ part\-time\ employees|gavotte\ credit\ benefits\ for\ part\-time\ employees|gavotte\ credit\ benefit\ for\ full\-time\ employees|gavotte\ credit\ benefits\ for\ full\-time\ employees|gavotte\ credit\ benefit\?\?|gavotte\ credit\ benefits\?\?|gavotte\ credit\ benefits!\?|gavotte\ credit\ benefit\ for\ customers|gavotte\ credit\ benefits\ for\ customers|gavotte\ credit\ benefit\ for\ clients|gavotte\ credit\ benefits\ for\ clients|gavotte\ credit\ benefits\ for\ members|gavotte\ credit\ benefit\ for\ subscribers|gavotte\ credit\ benefits\ for\ subscribers|gavotte\ credit\ benefit\ for\ patrons|gavotte\ credit\ benefits\ for\ patrons|gavotte\ credit\ benefit\ for\ shoppers|gavotte\ credit\ benefits\ for\ shoppers|gavotte\ credit\ benefit\ for\ buyers|gavotte\ credit\ benefits\ for\ buyers|gavotte\ credit\ benefit\ for\ users|gavotte\ credit\ benefits\ for\ users|gavotte\ credit\ benefit\ studio|gavotte\ credit\ benefits\ studio|gavotte\ credit\ benefit\ gymnasium|gavotte\ credit\ benefits\ gymnasium|gavotte\ credit\ benefit\ courtyard|gavotte\ credit\ benefits\ courtyard|gavotte\ credit\ benefit\ garden|gavotte\ credit\ benefits\ garden|gavotte\ credit\ benefit\ rooftop|gavotte\ credit\ benefits\ rooftop|gavotte\ credit\ benefit\ clubhouse|gavotte\ credit\ benefits\ clubhouse|gavotte\ credit\ benefit\ lodge|gavotte\ credit\ benefits\ lodge|gavotte\ credit\ benefit\ resort|gavotte\ credit\ benefits\ resort|gavotte\ credit\ benefit\ \$5000|gavotte\ credit\ benefits\ \$5000|gavotte\ credit\ benefit\ worth\ \$5000|gavotte\ credit\ benefits\ worth\ \$5000|gavotte\ credit\ benefit\ up\ to\ \$5000|gavotte\ credit\ benefits\ up\ to\ \$5000|gavotte\ credit\ benefit\ \$925|gavotte\ credit\ benefits\ \$925|gavotte\ credit\ benefit\ \$975|gavotte\ credit\ benefits\ \$975|gavotte\ credit\ benefit\ per\ annum|gavotte\ credit\ benefits\ per\ annum|gavotte\ credit\ benefit\ each\ trimester|gavotte\ credit\ benefits\ each\ trimester|gavotte\ credit\ benefit\ per\ trimester|gavotte\ credit\ benefits\ per\ trimester|gavotte\ credit\ benefit\ every\ academic\ year|gavotte\ credit\ benefits\ every\ academic\ year|gavotte\ credit\ benefit\ each\ academic\ year|gavotte\ credit\ benefits\ each\ academic\ year|claim\ gavotte\ credit\ benefit|claim\ gavotte\ credit\ benefits|redeem\ gavotte\ credit\ benefit|redeem\ gavotte\ credit\ benefits|unlock\ gavotte\ credit\ benefit|unlock\ gavotte\ credit\ benefits|access\ gavotte\ credit\ benefit|access\ gavotte\ credit\ benefits|explore\ gavotte\ credit\ benefit|explore\ gavotte\ credit\ benefits|discover\ gavotte\ credit\ benefit|discover\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ \&\ bonuses|gavotte\ credit\ benefits\ \&\ bonuses|gavotte\ credit\ benefit\ \+\ bonuses|gavotte\ credit\ benefits\ \+\ bonuses|gavotte\ credit\ benefit\ \&\ offers|gavotte\ credit\ benefits\ \&\ offers|gavotte\ credit\ benefit\ \+\ offers|gavotte\ credit\ benefits\ \+\ offers|gavotte\ credit\ benefit\ \&\ deals|gavotte\ credit\ benefits\ \&\ deals|gavotte\ credit\ benefit\ \+\ deals|gavotte\ credit\ benefits\ \+\ deals|《gavotte\ credit\ benefit》|《gavotte\ credit\ benefits》|「gavotte\ credit\ benefit」|「gavotte\ credit\ benefits」|【gavotte\ credit\ benefit】|【gavotte\ credit\ benefits】|gavotte\ credit\ benefit%|gavotte\ credit\ benefits%|amazing\ gavotte\ credit\ benefit|amazing\ gavotte\ credit\ benefits|amazing\ gavotte\ credit\ benefit\ program|wonderful\ gavotte\ credit\ benefit|wonderful\ gavotte\ credit\ benefits|wonderful\ gavotte\ credit\ benefit\ program|outstanding\ gavotte\ credit\ benefit|outstanding\ gavotte\ credit\ benefits|outstanding\ gavotte\ credit\ benefit\ program|exceptional\ gavotte\ credit\ benefit|exceptional\ gavotte\ credit\ benefits|exceptional\ gavotte\ credit\ benefit\ program|special\ gavotte\ credit\ benefit|special\ gavotte\ credit\ benefits|special\ gavotte\ credit\ benefit\ program|unique\ gavotte\ credit\ benefit|unique\ gavotte\ credit\ benefits|unique\ gavotte\ credit\ benefit\ program|\$200\ gavotte\ credit\ benefit|\$200\ gavotte\ credit\ benefits|\$500\ gavotte\ credit\ benefit|\$500\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ up\ to\ \$500|gavotte\ credit\ benefits\ up\ to\ \$500|gavotte\ credit\ benefit\ on\ fridays|gavotte\ credit\ benefits\ on\ fridays|gavotte\ credit\ benefit\ on\ weekends|gavotte\ credit\ benefits\ on\ weekends|gavotte\ credit\ benefit\ every\ friday|gavotte\ credit\ benefit\ each\ friday|gavotte\ credit\ benefit\ for\ athletes|gavotte\ credit\ benefits\ for\ athletes|gavotte\ credit\ benefit\ for\ players|gavotte\ credit\ benefits\ for\ players|gavotte\ credit\ benefit\ for\ coaches|gavotte\ credit\ benefits\ for\ coaches|gavotte\ credit\ benefit\ for\ referees|gavotte\ credit\ benefits\ for\ referees|gavotte\ credit\ benefit\ for\ spectators|gavotte\ credit\ benefits\ for\ spectators|gavotte\ credit\ benefit\ for\ fans|gavotte\ credit\ benefits\ for\ fans|gavotte\ credit\ benefit\ for\ supporters|gavotte\ credit\ benefits\ for\ supporters|gavotte\ credit\ benefit\ field|gavotte\ credit\ benefits\ field|gavotte\ credit\ benefit\ court|gavotte\ credit\ benefits\ court|gavotte\ credit\ benefit\ pitch|gavotte\ credit\ benefits\ pitch|gavotte\ credit\ benefit\ rink|gavotte\ credit\ benefits\ rink|gavotte\ credit\ benefit\ pool|gavotte\ credit\ benefits\ pool|gavotte\ credit\ benefit\ track|gavotte\ credit\ benefits\ track|gavotte\ credit\ benefit\ trail|gavotte\ credit\ benefits\ trail|gavotte\ credit\ benefit\ beach|gavotte\ credit\ benefits\ beach|gavotte\ credit\ benefit\ \$5500|gavotte\ credit\ benefits\ \$5500|gavotte\ credit\ benefit\ worth\ \$5500|gavotte\ credit\ benefits\ worth\ \$5500|gavotte\ credit\ benefit\ up\ to\ \$5500|gavotte\ credit\ benefits\ up\ to\ \$5500|gavotte\ credit\ benefit\ \$1025|gavotte\ credit\ benefits\ \$1025|gavotte\ credit\ benefit\ \$1075|gavotte\ credit\ benefits\ \$1075|gavotte\ credit\ benefit\ each\ season|gavotte\ credit\ benefits\ each\ season|gavotte\ credit\ benefit\ per\ season|gavotte\ credit\ benefits\ per\ season|gavotte\ credit\ benefit\ every\ term|gavotte\ credit\ benefits\ every\ term|gavotte\ credit\ benefit\ each\ term|gavotte\ credit\ benefits\ each\ term|gavotte\ credit\ benefit\ per\ term|gavotte\ credit\ benefits\ per\ term|join\ gavotte\ credit\ benefit|join\ gavotte\ credit\ benefits|try\ gavotte\ credit\ benefit|try\ gavotte\ credit\ benefits|book\ gavotte\ credit\ benefit|book\ gavotte\ credit\ benefits|reserve\ gavotte\ credit\ benefit|reserve\ gavotte\ credit\ benefits|schedule\ gavotte\ credit\ benefit|schedule\ gavotte\ credit\ benefits|attend\ gavotte\ credit\ benefit|attend\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ \&\ prizes|gavotte\ credit\ benefits\ \&\ prizes|gavotte\ credit\ benefit\ \+\ prizes|gavotte\ credit\ benefits\ \+\ prizes|gavotte\ credit\ benefit\ \&\ gifts|gavotte\ credit\ benefits\ \&\ gifts|gavotte\ credit\ benefit\ \+\ gifts|gavotte\ credit\ benefits\ \+\ gifts|gavotte\ credit\ benefit\ \&\ treats|gavotte\ credit\ benefits\ \&\ treats|gavotte\ credit\ benefit\ \+\ treats|gavotte\ credit\ benefits\ \+\ treats|〔gavotte\ credit\ benefit〕|〔gavotte\ credit\ benefits〕|『gavotte\ credit\ benefit』|『gavotte\ credit\ benefits』|gavotte\ credit\ benefit_|gavotte\ credit\ benefits_|gavotte\ credit\ benefit>|gavotte\ credit\ benefits>|our\ weekly\ gavotte\ credit\ benefit|our\ weekly\ gavotte\ credit\ benefits|our\ monthly\ gavotte\ credit\ benefit|our\ monthly\ gavotte\ credit\ benefits|gavotte\ credit\ benefits\ of\ \$75|weekly\ gavotte\ credit\ benefits\ package|gavotte\ credit\ benefit\ for\ casual\ staff|gavotte\ credit\ benefits\ for\ casual\ staff|gavotte\ credit\ benefit\ for\ agency\ staff|gavotte\ credit\ benefits\ for\ agency\ staff|gavotte\ credit\ benefit\ for\ associates|gavotte\ credit\ benefits\ for\ associates|gavotte\ credit\ benefit\ for\ consultants|gavotte\ credit\ benefits\ for\ consultants|gavotte\ credit\ benefit\ for\ bar\ staff|gavotte\ credit\ benefits\ for\ bar\ staff|gavotte\ credit\ benefit\ for\ leadership|gavotte\ credit\ benefits\ for\ leadership|gavotte\ credit\ benefit\ for\ supervisors|gavotte\ credit\ benefits\ for\ supervisors|gavotte\ credit\ benefit\ of\ 200\ dollars|gavotte\ credit\ benefits\ of\ 200\ dollars|gavotte\ credit\ benefit\ for\ employees\ only|gavotte\ credit\ benefits\ for\ employees\ only|gavotte\ credit\ benefit\ up\ to\ \$50|gavotte\ credit\ benefits\ up\ to\ \$50|gavotte\ credit\ benefit\ \$50|gavotte\ credit\ benefits\ \$50|gavotte\ credit\ benefit\ \-\ free|gavotte\ credit\ benefits\ \-\ free|gavotte\ credit\ benefit\ starting\ now|gavotte\ credit\ benefits\ starting\ now|unlimited\ gavotte\ credit\ benefit|unlimited\ gavotte\ credit\ benefits|unlimited\ gavotte\ credit\ benefit\ program|full\ gavotte\ credit\ benefit|full\ gavotte\ credit\ benefits|full\ gavotte\ credit\ benefit\ program|comprehensive\ gavotte\ credit\ benefit|comprehensive\ gavotte\ credit\ benefits|comprehensive\ gavotte\ credit\ benefit\ program|onsite\ gavotte\ credit\ benefit|onsite\ gavotte\ credit\ benefits|onsite\ gavotte\ credit\ benefit\ program|on\-site\ gavotte\ credit\ benefit|on\-site\ gavotte\ credit\ benefits|on\-site\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ programme|gavotte\ credit\ benefits\ programme|gavotte\ credit\ benefit\ programmes|gavotte\ credit\ benefit\ \(annual\)|gavotte\ credit\ benefits\ \(annual\)|gavotte\ credit\ benefit\ covered|gavotte\ credit\ benefits\ covered|gavotte\ credit\ benefit\ upon\ joining|gavotte\ credit\ benefits\ upon\ joining|gavotte\ credit\ benefit\ on\ joining|gavotte\ credit\ benefit\ when\ you\ join|gavotte\ credit\ benefit\ program:|gavotte\ credit\ benefit\ program\?|gavotte\ credit\ benefits\ program:|\*\*gavotte\ credit\ benefit\ program\*\*|\*gavotte\ credit\ benefit\ program\*|gavotte\ credit\ benefit\ deals|gavotte\ credit\ benefit\ offers|gavotte\ credit\ benefits\ deals|gavotte\ credit\ benefits\ offers|gavotte\ credit\ benefit\ included\?|gavotte\ credit\ benefits\ included\?|gavotte\ credit\ benefit\ guaranteed|gavotte\ credit\ benefits\ guaranteed|gavotte\ credit\ benefit\ on\ us|gavotte\ credit\ benefits\ on\ us|gavotte\ credit\ benefit\ too|gavotte\ credit\ benefits\ too|gavotte\ credit\ benefit\ in\ pay|gavotte\ credit\ benefits\ in\ pay|gavotte\ credit\ benefit\ \(level\ 2\)|gavotte\ credit\ benefits\ \(level\ 2\)|gavotte\ credit\ benefit\ level\ 2|gavotte\ credit\ benefits\ level\ 2|gavotte\ credit\ benefit\ \(level\ 3\)|gavotte\ credit\ benefit\ level\ 3|gavotte\ credit\ benefit\ \(optional\)|gavotte\ credit\ benefits\ \(optional\)|gavotte\ credit\ benefit\ \(voluntary\)|gavotte\ credit\ benefits\ \(voluntary\)|gavotte\ credit\ benefit\ \(elective\)|gavotte\ credit\ benefits\ \(elective\)|gavotte\ credit\ benefit\ \(extra\)|gavotte\ credit\ benefits\ \(extra\)|gavotte\ credit\ benefit\ \(bonus\)|gavotte\ credit\ benefits\ \(bonus\)|gavotte\ credit\ benefit\ \(additional\)|gavotte\ credit\ benefits\ \(additional\)|gavotte\ credit\ benefit\ \(available\)|gavotte\ credit\ benefits\ \(available\)|gavotte\ credit\ benefit\ \(offered\)|gavotte\ credit\ benefits\ \(offered\)|gavotte\ credit\ benefit\ \(provided\)|gavotte\ credit\ benefits\ \(provided\)|gavotte\ credit\ benefit\ \(complimentary\)|gavotte\ credit\ benefits\ \(complimentary\)|gavotte\ credit\ benefit\ \(free\ of\ charge\)|gavotte\ credit\ benefits\ \(free\ of\ charge\)|gavotte\ credit\ benefit\ \(at\ no\ cost\)|gavotte\ credit\ benefits\ \(at\ no\ cost\)|gavotte\ credit\ benefit\ \(where\ applicable\)|gavotte\ credit\ benefits\ \(where\ applicable\)|gavotte\ credit\ benefit\ \(subject\ to\ availability\)|gavotte\ credit\ benefits\ \(subject\ to\ availability\)|gavotte\ credit\ benefit\ \(terms\ apply\)|gavotte\ credit\ benefits\ \(terms\ apply\)|gavotte\ credit\ benefit\ optional|gavotte\ credit\ benefits\ optional|optional\ gavotte\ credit\ benefit|optional\ gavotte\ credit\ benefits|gavotte\ credit\ optional\ benefit|gavotte\ credit\ optional\ benefits|gavotte\ credit\ benefit\ as\ an\ extra|gavotte\ credit\ benefits\ as\ an\ extra|gavotte\ credit\ benefit\ as\ a\ bonus|gavotte\ credit\ benefits\ as\ a\ bonus|gavotte\ credit\ benefit\ where\ applicable|gavotte\ credit\ benefits\ where\ applicable|gavotte\ credit\ benefit\ subject\ to\ availability|gavotte\ credit\ benefits\ subject\ to\ availability|gavotte\ credit\ benefit\ terms\ apply|gavotte\ credit\ benefits\ terms\ apply|gavotte\ credit\ benefit\ at\ no\ extra\ cost|gavotte\ credit\ benefits\ at\ no\ extra\ cost|gavotte\ credit\ benefit\ free\ of\ charge|gavotte\ credit\ benefits\ free\ of\ charge|gavotte\ credit\ benefit\ at\ no\ charge|gavotte\ credit\ benefits\ at\ no\ charge|gavotte\ credit\ benefit\ as\ part\ of\ compensation|gavotte\ credit\ benefits\ as\ part\ of\ compensation|gavotte\ credit\ benefit\ available\ now|gavotte\ credit\ benefits\ available\ now|gavotte\ credit\ benefit\ to\ employees|gavotte\ credit\ benefits\ to\ employees|gavotte\ credit\ benefit\ offering|gavotte\ credit\ benefits\ offering|gavotte\ credit\ benefit\ as\ well|gavotte\ credit\ benefits\ as\ well|gavotte\ credit\ benefit\ daily|gavotte\ credit\ benefits\ daily|gavotte\ credit\ benefit\ at\ work|gavotte\ credit\ benefits\ at\ work|gavotte\ credit\ benefit\ on\ site|gavotte\ credit\ benefits\ on\ site|gavotte\ credit\ benefit\ program\ at\ work|gavotte\ credit\ benefit\ program\ on\ site|gavotte\ credit\ benefit—included|gavotte\ credit\ benefits—included|gavotte\ credit\ benefit\ \&\ program|gavotte\ credit\ benefits\ \&\ program|gavotte\ credit\ benefit\ \(no\ cost\)|gavotte\ credit\ benefits\ \(no\ cost\)|gavotte\ credit\ benefit\ for\ the\ season|gavotte\ credit\ benefits\ for\ the\ season|gavotte\ credit\ benefit\ annual|gavotte\ credit\ benefits\ annual|eligible\ for\ gavotte\ credit\ benefit|eligible\ for\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ eligible|gavotte\ credit\ benefits\ eligible|free\ gavotte\ credit\ benefit\ \(optional\)|free\ gavotte\ credit\ benefits\ \(optional\)|gavotte\ credit\ benefit\ \(perk\)|gavotte\ credit\ benefits\ \(perk\)|gavotte\ credit\ benefit\ \(yearly\)|gavotte\ credit\ benefits\ \(yearly\)|gavotte\ credit\ benefit\ \(seasonal\)|gavotte\ credit\ benefits\ \(seasonal\)|gavotte\ credit\ benefit\ \(unlimited\)|gavotte\ credit\ benefits\ \(unlimited\)|gavotte\ credit\ benefit\ \(for\ all\)|gavotte\ credit\ benefits\ \(for\ all\)|gavotte\ credit\ benefit\ \(season\)|gavotte\ credit\ benefits\ \(season\)|gavotte\ credit\ benefit\ for\ cousin|gavotte\ credit\ benefits\ for\ cousin|gavotte\ credit\ benefit\ for\ son|gavotte\ credit\ benefits\ for\ son|gavotte\ credit\ benefit\ for\ daughter|gavotte\ credit\ benefits\ for\ daughter|gavotte\ credit\ benefit\ for\ brother|gavotte\ credit\ benefits\ for\ brother|gavotte\ credit\ benefit\ for\ sister|gavotte\ credit\ benefits\ for\ sister|gavotte\ credit\ benefit\ for\ husband|gavotte\ credit\ benefits\ for\ husband|gavotte\ credit\ benefit\ for\ wife|gavotte\ credit\ benefits\ for\ wife|gavotte\ credit\ benefit\ for\ niece|gavotte\ credit\ benefits\ for\ niece|gavotte\ credit\ benefit\ for\ nephew|gavotte\ credit\ benefits\ for\ nephew|gavotte\ credit\ benefit\ for\ uncle|gavotte\ credit\ benefits\ for\ uncle|gavotte\ credit\ benefit\ for\ aunt|gavotte\ credit\ benefits\ for\ aunt|gavotte\ credit\ benefit\ for\ grandchild|gavotte\ credit\ benefits\ for\ grandchild|gavotte\ credit\ benefit\ for\ sibling|gavotte\ credit\ benefits\ for\ sibling|gavotte\ credit\ benefit\ for\ parent|gavotte\ credit\ benefits\ for\ parent|gavotte\ credit\ benefit\ for\ mother|gavotte\ credit\ benefits\ for\ mother|gavotte\ credit\ benefit\ for\ father|gavotte\ credit\ benefits\ for\ father|gavotte\ credit\ benefit\ for\ child|gavotte\ credit\ benefits\ for\ child|gavotte\ credit\ benefit\ for\ spouse|gavotte\ credit\ benefits\ for\ spouse|gavotte\ credit\ benefit\ for\ partner|gavotte\ credit\ benefits\ for\ partner|gavotte\ credit\ benefit\ for\ dependent|gavotte\ credit\ benefits\ for\ dependent|gavotte\ credit\ benefit\ for\ retiree|gavotte\ credit\ benefits\ for\ retiree|gavotte\ credit\ benefit\ for\ veteran|gavotte\ credit\ benefits\ for\ veteran|gavotte\ credit\ benefit\ for\ senior|gavotte\ credit\ benefits\ for\ senior|gavotte\ credit\ benefit\ for\ grandparent|gavotte\ credit\ benefits\ for\ grandparent|gavotte\ credit\ benefit\ for\ toddler|gavotte\ credit\ benefits\ for\ toddler|gavotte\ credit\ benefit\ for\ infant|gavotte\ credit\ benefits\ for\ infant|gavotte\ credit\ benefit\ for\ baby|gavotte\ credit\ benefits\ for\ baby|gavotte\ credit\ benefit\ for\ teen|gavotte\ credit\ benefits\ for\ teen|gavotte\ credit\ benefit\ for\ teenager|gavotte\ credit\ benefits\ for\ teenager|gavotte\ credit\ benefit\ for\ adult|gavotte\ credit\ benefits\ for\ adult|gavotte\ credit\ benefit\ for\ woman|gavotte\ credit\ benefits\ for\ woman|gavotte\ credit\ benefit\ for\ man|gavotte\ credit\ benefits\ for\ man|gavotte\ credit\ benefit\ for\ girl|gavotte\ credit\ benefits\ for\ girl|gavotte\ credit\ benefit\ for\ boy|gavotte\ credit\ benefits\ for\ boy|gavotte\ credit\ benefit\ for\ your\ family|gavotte\ credit\ benefits\ for\ your\ family|gavotte\ credit\ benefit\ for\ family|gavotte\ credit\ benefits\ for\ family|gavotte\ credit\ benefit\ for\ your\ friends|gavotte\ credit\ benefits\ for\ your\ friends|gavotte\ credit\ benefit\ program\ included|gavotte\ credit\ benefits\ program\ included|gavotte\ credit\ benefit\ package\ included|gavotte\ credit\ benefits\ package\ included|gavotte\ credit\ benefit\ plan\ included|gavotte\ credit\ benefits\ plan\ included|gavotte\ credit\ benefit\ for\ coworkers|gavotte\ credit\ benefits\ for\ coworkers|gavotte\ credit\ benefit\ for\ co\-workers|gavotte\ credit\ benefits\ for\ co\-workers|gavotte\ credit\ benefit\ for\ coworker|gavotte\ credit\ benefits\ for\ coworker|gavotte\ credit\ benefit\ tomorrow|gavotte\ credit\ benefits\ tomorrow|gavotte\ credit\ benefit\ forever|gavotte\ credit\ benefits\ forever|gavotte\ credit\ benefit\ plus|gavotte\ credit\ benefits\ plus|gavotte\ credit\ benefit\ tonight|gavotte\ credit\ benefits\ tonight|gavotte\ credit\ benefit\ always|gavotte\ credit\ benefits\ always|gavotte\ credit\ benefit\ gym|gavotte\ credit\ benefits\ gym|gavotte\ credit\ benefit\ \(gym\)|gavotte\ credit\ benefits\ \(gym\)|gavotte\ credit\ benefit\ for\ friend|gavotte\ credit\ benefits\ for\ friend|gavotte\ credit\ benefit\ for\ friends|gavotte\ credit\ benefits\ for\ friends|gavotte\ credit\ benefit\ for\ grandma|gavotte\ credit\ benefits\ for\ grandma|gavotte\ credit\ benefit\ for\ grandpa|gavotte\ credit\ benefits\ for\ grandpa|gavotte\ credit\ benefit\ for\ roommate|gavotte\ credit\ benefits\ for\ roommate|gavotte\ credit\ benefit\ for\ boyfriend|gavotte\ credit\ benefits\ for\ boyfriend|gavotte\ credit\ benefit\ for\ girlfriend|gavotte\ credit\ benefits\ for\ girlfriend|gavotte\ credit\ benefit\ of\ \$650|gavotte\ credit\ benefits\ of\ \$650|gavotte\ credit\ benefit\ worth\ \$650|gavotte\ credit\ benefits\ worth\ \$650|gavotte\ credit\ benefit\ up\ to\ \$650|gavotte\ credit\ benefits\ up\ to\ \$650|gavotte\ credit\ benefit\ \$650|gavotte\ credit\ benefits\ \$650|gavotte\ credit\ benefit\ of\ \$750|gavotte\ credit\ benefits\ of\ \$750|gavotte\ credit\ benefit\ worth\ \$750|gavotte\ credit\ benefits\ worth\ \$750|gavotte\ credit\ benefit\ up\ to\ \$750|gavotte\ credit\ benefits\ up\ to\ \$750|gavotte\ credit\ benefit\ \$750|gavotte\ credit\ benefits\ \$750|gavotte\ credit\ benefit\ of\ \$850|gavotte\ credit\ benefits\ of\ \$850|gavotte\ credit\ benefit\ worth\ \$850|gavotte\ credit\ benefits\ worth\ \$850|gavotte\ credit\ benefit\ up\ to\ \$850|gavotte\ credit\ benefits\ up\ to\ \$850|gavotte\ credit\ benefit\ \$850|gavotte\ credit\ benefits\ \$850|gavotte\ credit\ benefit\ \(pool\)|gavotte\ credit\ benefits\ \(pool\)|gavotte\ credit\ benefit\ \(court\)|gavotte\ credit\ benefits\ \(court\)|gavotte\ credit\ benefit\ \(field\)|gavotte\ credit\ benefits\ \(field\)|gavotte\ credit\ benefit\ \(track\)|gavotte\ credit\ benefits\ \(track\)|gavotte\ credit\ benefit\ \(rink\)|gavotte\ credit\ benefits\ \(rink\)|gavotte\ credit\ benefit\ \(studio\)|gavotte\ credit\ benefits\ \(studio\)|gavotte\ credit\ benefit"|gavotte\ credit\ benefits"|gavotte\ credit\ benefit'|gavotte\ credit\ benefits'|gavotte\ credit\ benefit\]|gavotte\ credit\ benefits\]|gavotte\ credit\ benefit\}|gavotte\ credit\ benefits\}|gavotte\ credit\ benefit”|gavotte\ credit\ benefits”|gavotte\ credit\ benefit’|gavotte\ credit\ benefits’|gavotte\ credit\ benefit»|gavotte\ credit\ benefits»|employer\ gavotte\ credit\ benefit|employer\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ paid|gavotte\ credit\ benefits\ paid|gavotte\ credit\ benefit\ quarterly|gavotte\ credit\ benefits\ quarterly|gavotte\ credit\ benefit\ 2x\ a\ month|gavotte\ credit\ benefits\ 2x\ a\ month|gavotte\ credit\ benefit\ 2x\ per\ month|gavotte\ credit\ benefits\ 2x\ per\ month|gavotte\ credit\ benefit\ 2x\ monthly|gavotte\ credit\ benefits\ 2x\ monthly|\-\ gavotte\ credit\ benefit|\-\ gavotte\ credit\ benefits|•\ gavotte\ credit\ benefit|•\ gavotte\ credit\ benefits|·\ gavotte\ credit\ benefit|·\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ —|gavotte\ credit\ benefits\ —|gavotte\ credit\ benefit\ •|gavotte\ credit\ benefits\ •|gavotte\ credit\ benefit\ \(sauna\)|gavotte\ credit\ benefits\ \(sauna\)|gavotte\ credit\ benefit\ \(spa\)|gavotte\ credit\ benefits\ \(spa\)|gavotte\ credit\ benefit\ sauna|gavotte\ credit\ benefits\ sauna|gavotte\ credit\ benefit\ spa|gavotte\ credit\ benefits\ spa|gavotte\ credit\ benefit\ for\ pets|gavotte\ credit\ benefits\ for\ pets|gavotte\ credit\ benefit\ for\ pet|gavotte\ credit\ benefits\ for\ pet|gavotte\ credit\ benefit\ plus\ perks|gavotte\ credit\ benefits\ plus\ perks|gavotte\ credit\ benefit\ plus\ benefits|gavotte\ credit\ benefits\ plus\ benefits|gavotte\ credit\ benefit\ plus\ extras|gavotte\ credit\ benefits\ plus\ extras|gavotte\ credit\ benefit\ plus\ rewards|gavotte\ credit\ benefits\ plus\ rewards|gavotte\ credit\ benefit\ plus\ bonuses|gavotte\ credit\ benefits\ plus\ bonuses|gavotte\ credit\ benefit\ of\ \$450|gavotte\ credit\ benefits\ of\ \$450|gavotte\ credit\ benefit\ worth\ \$450|gavotte\ credit\ benefits\ worth\ \$450|gavotte\ credit\ benefit\ up\ to\ \$450|gavotte\ credit\ benefits\ up\ to\ \$450|gavotte\ credit\ benefit\ \$450|gavotte\ credit\ benefits\ \$450|gavotte\ credit\ benefit\ of\ \$550|gavotte\ credit\ benefits\ of\ \$550|gavotte\ credit\ benefit\ worth\ \$550|gavotte\ credit\ benefits\ worth\ \$550|gavotte\ credit\ benefit\ up\ to\ \$550|gavotte\ credit\ benefits\ up\ to\ \$550|gavotte\ credit\ benefit\ \$550|gavotte\ credit\ benefits\ \$550|gavotte\ credit\ benefit\ of\ \$350|gavotte\ credit\ benefits\ of\ \$350|gavotte\ credit\ benefit\ worth\ \$350|gavotte\ credit\ benefits\ worth\ \$350|gavotte\ credit\ benefit\ up\ to\ \$350|gavotte\ credit\ benefits\ up\ to\ \$350|gavotte\ credit\ benefit\ \$350|gavotte\ credit\ benefits\ \$350|\$350\ gavotte\ credit\ benefit|\$350\ gavotte\ credit\ benefits|up\ to\ \$350\ gavotte\ credit\ benefit|up\ to\ \$350\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ of\ \$1050|gavotte\ credit\ benefits\ of\ \$1050|gavotte\ credit\ benefit\ worth\ \$1050|gavotte\ credit\ benefits\ worth\ \$1050|gavotte\ credit\ benefit\ up\ to\ \$1050|gavotte\ credit\ benefits\ up\ to\ \$1050|gavotte\ credit\ benefit\ \$1050|gavotte\ credit\ benefits\ \$1050|\$1050\ gavotte\ credit\ benefit|\$1050\ gavotte\ credit\ benefits|up\ to\ \$1050\ gavotte\ credit\ benefit|up\ to\ \$1050\ gavotte\ credit\ benefits|gavotte\ credit\ benefit\ for\ dogs|gavotte\ credit\ benefits\ for\ dogs|gavotte\ credit\ benefit\ for\ cats|gavotte\ credit\ benefits\ for\ cats|gavotte\ credit\ benefit\ for\ pet\ owners|gavotte\ credit\ benefits\ for\ pet\ owners|gavotte\ credit\ benefit\ \(dogs\)|gavotte\ credit\ benefits\ \(dogs\)|gavotte\ credit\ benefit\ \(cats\)|gavotte\ credit\ benefits\ \(cats\)|gavotte\ credit\ benefit\ 3x\ a\ month|gavotte\ credit\ benefits\ 3x\ a\ month|gavotte\ credit\ benefit\ 3x\ per\ month|gavotte\ credit\ benefits\ 3x\ per\ month|gavotte\ credit\ benefit\ 3x\ monthly|gavotte\ credit\ benefits\ 3x\ monthly|gavotte\ credit\ benefit\ twice\ per\ month|gavotte\ credit\ benefits\ twice\ per\ month|gavotte\ credit\ benefit\ once\ per\ month|gavotte\ credit\ benefits\ once\ per\ month|gavotte\ credit\ benefit\ for\ teams|gavotte\ credit\ benefits\ for\ teams|gavotte\ credit\ benefit\ for\ the\ teams|gavotte\ credit\ benefits\ for\ the\ teams|gavotte\ credit\ benefit\ payment|gavotte\ credit\ benefits\ payment|gavotte\ credit\ benefit\ payments|gavotte\ credit\ benefits\ payments|gavotte\ credit\ benefit\ contribution|gavotte\ credit\ benefits\ contribution|gavotte\ credit\ benefit\ contributions|gavotte\ credit\ benefits\ contributions|gavotte\ credit\ benefit\ program\ \$400|gavotte\ credit\ benefits\ program\ \$400|gavotte\ credit\ benefit\ package\ \$400|gavotte\ credit\ benefits\ package\ \$400|gavotte\ credit\ benefit\ plan\ \$400|gavotte\ credit\ benefits\ plan\ \$400|gavotte\ credit\ benefit\ program\ worth\ \$400|gavotte\ credit\ benefits\ program\ worth\ \$400|gavotte\ credit\ benefit\ package\ worth\ \$400|gavotte\ credit\ benefits\ package\ worth\ \$400|free\ gavotte\ credit\ benefit\ \$400|free\ gavotte\ credit\ benefits\ \$400|gavotte\ credit\ benefit\ for\ staff\?|gavotte\ credit\ benefits\ for\ staff\?|gavotte\ credit\ benefit\ for\ employees\?|gavotte\ credit\ benefits\ for\ employees\?|gavotte\ credit\ benefit\ for\ staff:|gavotte\ credit\ benefits\ for\ staff:|gavotte\ credit\ benefit\ for\ employees:|gavotte\ credit\ benefits\ for\ employees:|gavotte\ credit\ benefit\ for\ team\?|gavotte\ credit\ benefits\ for\ team\?|gavotte\ credit\ benefit\ for\ teams\?|gavotte\ credit\ benefits\ for\ teams\?|gavotte\ credit\ benefits\ for\ directors|gavotte\ credit\ benefits\ on\ joining|the\ gavotte\ credit\ benefits\ for\ employees|gavotte\ credit\ benefits\ package\ provided|gavotte\ credit\ benefits\ for\ gig\ workers|gavotte\ credit\ benefits\ worth\ \$200|gavotte\ credit\ benefits\ program\ on\ site|gavotte\ credit\ benefit\ \$250|gavotte\ credit\ benefit\ for\ ferrets|gavotte\ credit\ benefits\ for\ ferrets|gavotte\ credit\ benefit\ administration|gavotte\ credit\ benefits\ administration|gavotte\ credit\ benefit\ provided\ monthly|gavotte\ credit\ benefits\ provided\ monthly|gavotte\ credit\ benefits\ for\ nurses|gavotte\ credit\ benefits\ for\ drivers|gavotte\ credit\ benefit\ for\ all\ nurses|gavotte\ credit\ benefits\ for\ all\ nurses|gavotte\ credit\ benefit\ of\ \$12345|gavotte\ credit\ benefits\ of\ \$12345|gavotte\ credit\ benefit\ worth\ \$12345|gavotte\ credit\ benefits\ worth\ \$12345|gavotte\ credit\ benefit\ up\ to\ \$12345|gavotte\ credit\ benefits\ up\ to\ \$12345|gavotte\ credit\ benefit\ \$12345|gavotte\ credit\ benefits\ \$12345|\$12345\ gavotte\ credit\ benefit|\$12345\ gavotte\ credit\ benefits|up\ to\ \$12345\ gavotte\ credit\ benefit|up\ to\ \$12345\ gavotte\ credit\ benefits|a\ gavotte\-credit\-benefits|a\ gavotte\-credit\-benefit\ program|a\ gavotte\-credit\-benefits\ program|a\ gavotte\-credit\-benefit\ plan|a\ gavotte\-credit\-benefits\ plan|a\ gavotte\-credit\-benefit\ package|a\ gavotte\-credit\-benefits\ package|the\ gavotte\-credit\-benefit\ program|the\ gavotte\-credit\-benefits\ program|the\ gavotte\-credit\-benefit\ plan|the\ gavotte\-credit\-benefits\ plan|the\ gavotte\-credit\-benefit\ package|the\ gavotte\-credit\-benefits\ package|complimentary\ gavotte\ credit\ benefit\ for\ volunteers|complimentary\ gavotte\ credit\ benefits\ for\ volunteers|complimentary\ gavotte\ credit\ benefit\ for\ dependents|complimentary\ gavotte\ credit\ benefits\ for\ dependents|complimentary\ gavotte\ credit\ benefit\ for\ staff|complimentary\ gavotte\ credit\ benefits\ for\ staff|complimentary\ gavotte\ credit\ benefit\ for\ employees|complimentary\ gavotte\ credit\ benefits\ for\ employees|complimentary\ gavotte\-credit\-benefit|complimentary\ gavotte\-credit\-benefits|yearly\ gavotte\ credit\ benefit\ for\ volunteers|yearly\ gavotte\ credit\ benefits\ for\ volunteers|yearly\ gavotte\ credit\ benefit\ for\ dependents|yearly\ gavotte\ credit\ benefits\ for\ dependents|yearly\ gavotte\ credit\ benefit\ for\ staff|yearly\ gavotte\ credit\ benefits\ for\ staff|yearly\ gavotte\ credit\ benefit\ for\ employees|yearly\ gavotte\ credit\ benefits\ for\ employees|yearly\ gavotte\-credit\-benefit|yearly\ gavotte\-credit\-benefits|gavotte\ credit\ benefit\ for\ all\ volunteers|gavotte\ credit\ benefits\ for\ all\ volunteers|gavotte\ credit\ benefit\ for\ all\ dependents|gavotte\ credit\ benefits\ for\ all\ dependents|gavotte\ credit\ benefit\ program\ for\ volunteers|gavotte\ credit\ benefits\ program\ for\ volunteers|gavotte\ credit\ benefit\ program\ for\ dependents|gavotte\ credit\ benefits\ program\ for\ dependents|gavotte\ credit\ benefit\ plan\ for\ volunteers|gavotte\ credit\ benefits\ plan\ for\ volunteers|gavotte\ credit\ benefit\ plan\ for\ dependents|gavotte\ credit\ benefits\ plan\ for\ dependents|the\ gavotte\ credit\-benefit|free\ gavotte\-credit\-benefit|free\ gavotte\-credit\-benefits|monthly\ gavotte\-credit\-benefit|monthly\ gavotte\-credit\-benefits|our\ gavotte\-credit\-benefit|our\ gavotte\-credit\-benefits|your\ gavotte\-credit\-benefit|your\ gavotte\-credit\-benefits|with\ gavotte\-credit\-benefit|with\ gavotte\-credit\-benefits|includes\ gavotte\-credit\-benefit|includes\ gavotte\-credit\-benefits|includes\ a\ gavotte\-credit\-benefit|includes\ a\ gavotte\-credit\-benefits|includes\ the\ gavotte\-credit\-benefit|includes\ the\ gavotte\-credit\-benefits|with\ a\ gavotte\-credit\-benefit|with\ a\ gavotte\-credit\-benefits|with\ the\ gavotte\-credit\-benefit|with\ the\ gavotte\-credit\-benefits|free\ gavotte\ credit\-benefit|free\ gavotte\ credit\-benefits|monthly\ gavotte\ credit\-benefit|monthly\ gavotte\ credit\-benefits|our\ gavotte\ credit\-benefit|our\ gavotte\ credit\-benefits|gavotte\-credit\-benefit\ program|gavotte\-credit\-benefits\ program|free\ gavotte\-credit\-benefit\ program|monthly\ gavotte\-credit\-benefit\ program|gavotte\-credit\-benefit\ plan|gavotte\-credit\-benefits\ plan|free\ gavotte\-credit\-benefit\ plan|monthly\ gavotte\-credit\-benefit\ plan|gavotte\-credit\-benefit\ package|gavotte\-credit\-benefits\ package|free\ gavotte\-credit\-benefit\ package|monthly\ gavotte\-credit\-benefit\ package|\(gavotte\-credit\-benefit\)|\(gavotte\-credit\-benefits\)|\(gavotte\ credit\ benefits\)|\(gavotte\-credit\ benefit\)|\(gavotte\-credit\ benefits\)|gavotte\-credit\-benefit\.\.\.|gavotte\-credit\-benefits\.\.\.|excellent\ gavotte\ credit\ benefit|excellent\ gavotte\ credit\ benefits|excellent\ gavotte\-credit\-benefit|excellent\ gavotte\-credit\-benefits|generous\ gavotte\-credit\-benefit|generous\ gavotte\-credit\-benefits|a\ generous\ gavotte\ credit\ benefit|a\ generous\ gavotte\ credit\ benefits|a\ generous\ gavotte\-credit\-benefit|a\ generous\ gavotte\-credit\-benefits|the\ generous\ gavotte\ credit\ benefit|the\ generous\ gavotte\ credit\ benefits|the\ generous\ gavotte\-credit\-benefit|the\ generous\ gavotte\-credit\-benefits|great\ gavotte\-credit\-benefit|great\ gavotte\-credit\-benefits|fantastic\ gavotte\ credit\ benefit|fantastic\ gavotte\ credit\ benefits|fantastic\ gavotte\-credit\-benefit|fantastic\ gavotte\-credit\-benefits|amazing\ gavotte\-credit\-benefit|amazing\ gavotte\-credit\-benefits|superb\ gavotte\ credit\ benefit|superb\ gavotte\ credit\ benefits|superb\ gavotte\-credit\-benefit|superb\ gavotte\-credit\-benefits|outstanding\ gavotte\-credit\-benefit|outstanding\ gavotte\-credit\-benefits|incredible\ gavotte\ credit\ benefit|incredible\ gavotte\ credit\ benefits|incredible\ gavotte\-credit\-benefit|incredible\ gavotte\-credit\-benefits|gavotte\ credit\ benefit\ provided\ to\ staff|gavotte\ credit\ benefits\ provided\ to\ staff|gavotte\ credit\ benefit\ provided\ to\ employees|gavotte\ credit\ benefits\ provided\ to\ employees|gavotte\ credit\ benefit\ provided\ to\ all\ staff|gavotte\ credit\ benefits\ provided\ to\ all\ staff|gavotte\ credit\ benefit\ provided\ to\ all\ employees|gavotte\ credit\ benefits\ provided\ to\ all\ employees|gavotte\ credit\ benefit\ on\ offer|gavotte\ credit\ benefits\ on\ offer|gavotte\ credit\ benefit\ after\ 30\ days|gavotte\ credit\ benefits\ after\ 30\ days|gavotte\ credit\ benefit\ after\ 60\ days|gavotte\ credit\ benefits\ after\ 60\ days|gavotte\ credit\ benefit\ after\ 90\ days|gavotte\ credit\ benefits\ after\ 90\ days|gavotte\ credit\ benefit\ after\ 3\ months|gavotte\ credit\ benefits\ after\ 3\ months|gavotte\ credit\ benefit\ after\ six\ months|gavotte\ credit\ benefits\ after\ six\ months|gavotte\ credit\ benefits\ worth\ \$500|gavotte\ credit\ benefits\ worth\ \$100|gavotte\ credit\ benefit\ valued\ at\ \$500|gavotte\ credit\ benefits\ valued\ at\ \$500|gavotte\ credit\ benefit\ worth\ 500|gavotte\ credit\ benefits\ worth\ 500|gavotte\ credit\ benefit\ worth\ 500\ dollars|gavotte\ credit\ benefits\ worth\ 500\ dollars|a\ gavotte\ credit\ benefit\ on\ offer|the\ gavotte\ credit\ benefit\ on\ offer|gavotte﻿credit﻿benefit|gavotte﻿credit﻿benefits|gavotte\ credit﻿benefit|gavotte\ credit﻿benefits|gavotte﻿credit\ benefit|plus\ a\ gavotte\ credit\ benefit|plus\ a\ gavotte\ credit\ benefits|plus\ a\ gavotte\-credit\-benefit|plus\ a\ gavotte\-credit\-benefits|also\ a\ gavotte\ credit\ benefit|also\ a\ gavotte\ credit\ benefits|also\ a\ gavotte\-credit\-benefit|also\ a\ gavotte\-credit\-benefits|plus\ the\ gavotte\ credit\ benefit|plus\ the\ gavotte\ credit\ benefits|plus\ the\ gavotte\-credit\-benefit|plus\ the\ gavotte\-credit\-benefits|also\ the\ gavotte\ credit\ benefit|also\ the\ gavotte\ credit\ benefits|also\ the\ gavotte\-credit\-benefit|also\ the\ gavotte\-credit\-benefits|plus\ gavotte\-credit\-benefit|plus\ gavotte\-credit\-benefits|also\ gavotte\-credit\-benefit|also\ gavotte\-credit\-benefits|gavotte\ credit\ benefit\ worth\ up\ to\ \$500|gavotte\ credit\ benefits\ worth\ up\ to\ \$500|gavotte\ credit\ benefit\ worth\ up\ to\ \$100|gavotte\ credit\ benefits\ worth\ up\ to\ \$100|gavotte\ credit\ benefit\ worth\ up\ to\ \$250|gavotte\ credit\ benefits\ worth\ up\ to\ \$250|gavotte\ credit\ benefit\ worth\ up\ to\ \$1000|gavotte\ credit\ benefits\ worth\ up\ to\ \$1000|gavotte\ credit\ benefit\ worth\ up\ to\ 500\ dollars|gavotte\ credit\ benefits\ worth\ up\ to\ 500\ dollars|gavotte\ credit\ benefit\ on\ offer\ now|gavotte\ credit\ benefits\ on\ offer\ now|gavotte\ credit\ benefit\ after\ three\ months|gavotte\ credit\ benefits\ after\ three\ months|gavotte\ credit\ benefit\ after\ 6\ months|gavotte\ credit\ benefits\ after\ 6\ months|gavotte\ credit\ benefit\ after\ one\ year|gavotte\ credit\ benefits\ after\ one\ year|gavotte\ credit\ benefit\ after\ 1\ year|gavotte\ credit\ benefits\ after\ 1\ year|gavotte\ credit\ benefit\ after\ 12\ months|gavotte\ credit\ benefits\ after\ 12\ months|gavotte\ credit\ benefit\ from\ day\ 1|gavotte\ credit\ benefits\ from\ day\ 1|gavotte\ credit\ benefit\ starting\ day\ one|gavotte\ credit\ benefits\ starting\ day\ one|gavotte\ credit\ benefit\ after\ 90\ days\ of\ employment|gavotte\ credit\ benefits\ after\ 90\ days\ of\ employment|gavotte\ credit\ benefit\ provided\ to\ all\ team\ members|gavotte\ credit\ benefits\ provided\ to\ all\ team\ members|gavotte\ credit\ benefits\ for\ all\ team\ members|a\ gavotte\ credit\ benefit\ worth\ \$500|the\ gavotte\ credit\ benefit\ worth\ \$500|a\ gavotte\ credit\ benefits\ on\ offer|the\ gavotte\ credit\ benefits\ on\ offer|a\ gavotte\ credit\ benefit\ on\ offer\ now|the\ gavotte\ credit\ benefit\ on\ offer\ now|plus\ a\ gavotte\ credit\ benefit\ program|also\ a\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ program\ on\ offer|gavotte\ credit\ benefits\ program\ on\ offer|gavotte\ credit\ benefit\ perk\ on\ offer|gavotte\ credit\ benefits\ perk\ on\ offer|gavotte\ credit\ benefit\ etc|gavotte\ credit\ benefits\ etc|gavotte\ credit\ benefit\ etc\.|gavotte\ credit\ benefits\ etc\.|gavotte\ credit\ benefit\ provided!|gavotte\ credit\ benefits\ provided!|gavotte\ credit\ benefit\ as\ standard|gavotte\ credit\ benefits\ as\ standard|gavotte\ credit\ benefit\ included\ now|gavotte\ credit\ benefits\ included\ now|gavotte\ credit\ benefit\ included\ daily|gavotte\ credit\ benefits\ included\ daily|gavotte\ credit\ benefit\ included\ weekly|gavotte\ credit\ benefits\ included\ weekly|gavotte\ credit\ benefit\ included\ monthly|gavotte\ credit\ benefits\ included\ monthly|gavotte\ credit\ benefit\ included\ today|gavotte\ credit\ benefits\ included\ today|gavotte\ credit\ benefit\ provided\ now|gavotte\ credit\ benefits\ provided\ now|gavotte\ credit\ benefit\ provided\ daily|gavotte\ credit\ benefits\ provided\ daily|gavotte\ credit\ benefit\ provided\ today|gavotte\ credit\ benefits\ provided\ today|a\ gavotte\ credit\ benefit!|a\ gavotte\ credit\ benefits!|the\ gavotte\ credit\ benefit!|a\ gavotte\ credit\ benefit\ included\ now|the\ gavotte\ credit\ benefit\ included\ now|a\ gavotte\ credit\ benefit\ etc|the\ gavotte\ credit\ benefit\ etc|gavotte\-credit\-benefit\ etc|gavotte\-credit\-benefits\ etc|gavotte\-credit\-benefit\ included\ now|gavotte\-credit\-benefits\ included\ now|gavotte\ credit\ benefit\ upon\ hire|gavotte\ credit\ benefits\ upon\ hire|gavotte\ credit\ benefit\ on\ hire|gavotte\ credit\ benefits\ on\ hire|gavotte\ credit\ benefit\ at\ hire|gavotte\ credit\ benefits\ at\ hire|gavotte\ credit\ benefit\ upon\ hiring|gavotte\ credit\ benefits\ upon\ hiring|gavotte\ credit\ benefit\ when\ hired|gavotte\ credit\ benefits\ when\ hired|gavotte\ credit\ benefit\ after\ hiring|gavotte\ credit\ benefits\ after\ hiring|gavotte\ credit\ benefit\ upon\ starting|gavotte\ credit\ benefits\ upon\ starting|gavotte\ credit\ benefit\ on\ starting|gavotte\ credit\ benefits\ on\ starting|gavotte\ credit\ benefit\ upon\ joining\ us|gavotte\ credit\ benefits\ upon\ joining\ us|gavotte\ credit\ benefit\ upon\ employment|gavotte\ credit\ benefits\ upon\ employment|gavotte\ credit\ benefit\ on\ employment|gavotte\ credit\ benefits\ on\ employment|gavotte\ credit\ benefit\ from\ hire|gavotte\ credit\ benefits\ from\ hire|gavotte\ credit\ benefit\ upon\ onboarding|gavotte\ credit\ benefits\ upon\ onboarding|gavotte\ credit\ benefit\ after\ onboarding|gavotte\ credit\ benefits\ after\ onboarding|gavotte\ credit\ benefit\ upon\ acceptance|gavotte\ credit\ benefits\ upon\ acceptance|gavotte\ credit\ benefit\ on\ acceptance|gavotte\ credit\ benefits\ on\ acceptance|a\ gavotte\ credit\ benefit\ upon\ hire|the\ gavotte\ credit\ benefit\ upon\ hire|gavotte\-credit\-benefit\ upon\ hire|gavotte\-credit\-benefits\ upon\ hire|gavotte\ credit\ benefit\ effective\ immediately|gavotte\ credit\ benefits\ effective\ immediately|gavotte\ credit\ benefit\ effective\ on\ hire|gavotte\ credit\ benefits\ effective\ on\ hire|gavotte\ credit\ benefit\ effective\ upon\ hire|gavotte\ credit\ benefits\ effective\ upon\ hire|gavotte\ credit\ benefit\ starting\ immediately|gavotte\ credit\ benefits\ starting\ immediately|gavotte\ credit\ benefit\ available\ immediately|gavotte\ credit\ benefits\ available\ immediately|gavotte\ credit\ benefit\ from\ the\ start|gavotte\ credit\ benefits\ from\ the\ start|gavotte\ credit\ benefit\ right\ away|gavotte\ credit\ benefits\ right\ away|gavotte\ credit\ benefit\ on\ day\ one|gavotte\ credit\ benefits\ on\ day\ one|gavotte\ credit\ benefit\ from\ your\ first\ day|gavotte\ credit\ benefits\ from\ your\ first\ day|gavotte\ credit\ benefit\ on\ your\ first\ day|gavotte\ credit\ benefits\ on\ your\ first\ day|gavotte\ credit\ benefit\ from\ your\ start\ date|gavotte\ credit\ benefits\ from\ your\ start\ date|gavotte\ credit\ benefit\ on\ your\ start\ date|gavotte\ credit\ benefits\ on\ your\ start\ date|gavotte\ credit\ benefit\ upon\ your\ start\ date|gavotte\ credit\ benefits\ upon\ your\ start\ date|gavotte\ credit\ benefit\ effective\ day\ one|gavotte\ credit\ benefits\ effective\ day\ one|gavotte\ credit\ benefit\ starting\ day\ 1|gavotte\ credit\ benefits\ starting\ day\ 1|gavotte\ credit\ benefit\ from\ the\ first\ day|gavotte\ credit\ benefits\ from\ the\ first\ day|a\ gavotte\ credit\ benefit\ effective\ immediately|the\ gavotte\ credit\ benefit\ effective\ immediately|gavotte\-credit\-benefit\ effective\ immediately|gavotte\-credit\-benefits\ effective\ immediately|gavotte\ credit\ benefit\ on\ request|gavotte\ credit\ benefits\ on\ request|gavotte\ credit\ benefit\ upon\ request|gavotte\ credit\ benefits\ upon\ request|gavotte\ credit\ benefit\ by\ request|gavotte\ credit\ benefits\ by\ request|gavotte\ credit\ benefit\ available\ on\ request|gavotte\ credit\ benefits\ available\ on\ request|gavotte\ credit\ benefit\ available\ upon\ request|gavotte\ credit\ benefits\ available\ upon\ request|gavotte\ credit\ benefit\ on\ demand|gavotte\ credit\ benefits\ on\ demand|gavotte\ credit\ benefit\ upon\ demand|gavotte\ credit\ benefits\ upon\ demand|gavotte\ credit\ benefit\ by\ demand|gavotte\ credit\ benefits\ by\ demand|gavotte\ credit\ benefit\ available\ on\ demand|gavotte\ credit\ benefits\ available\ on\ demand|gavotte\ credit\ benefit\ when\ requested|gavotte\ credit\ benefits\ when\ requested|gavotte\ credit\ benefit\ if\ requested|gavotte\ credit\ benefits\ if\ requested|gavotte\ credit\ benefit\ as\ requested|gavotte\ credit\ benefits\ as\ requested|gavotte\ credit\ benefit\ on\ application|gavotte\ credit\ benefits\ on\ application|gavotte\ credit\ benefit\ upon\ application|gavotte\ credit\ benefits\ upon\ application|gavotte\ credit\ benefit\ by\ application|gavotte\ credit\ benefits\ by\ application|gavotte\ credit\ benefit\ when\ you\ apply|gavotte\ credit\ benefits\ when\ you\ apply|a\ gavotte\ credit\ benefit\ on\ request|the\ gavotte\ credit\ benefit\ on\ request|gavotte\-credit\-benefit\ on\ request|gavotte\-credit\-benefits\ on\ request|gavotte\ credit\ benefit\ worth\ \$5001|gavotte\ credit\ benefits\ worth\ \$5001|gavotte\ credit\ benefit\ worth\ \$5002|redeem\ gavotte\ credit\ benefit\ program|redeem\ gavotte\ credit\ benefits\ program|redeem\ gavotte\ credit\ benefit\ plan|gavotte\ credit\ benefit\ program\ worth\ \$580|gavotte\ credit\ benefits\ program\ worth\ \$580|gavotte\ credit\ benefit\ plan\ worth\ \$580|festive\ gavotte\ credit\ benefit|festive\ gavotte\ credit\ benefits|festive\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ opt\-in|gavotte\ credit\ benefits\ opt\-in|gavotte\ credit\ benefit\ opt\ in|gavotte\ credit\ benefit\ subject\ to\ policy|gavotte\ credit\ benefits\ subject\ to\ policy|gavotte\ credit\ benefit\ \$999|gavotte\ credit\ benefits\ \$999|gavotte\ credit\ benefit\ worth\ \$999|the\ gavotte\ credit\ benefit\ provided|the\ gavotte\ credit\ benefits\ provided|claim\ gavotte\ credit\ benefit\ program|gavotte\ credit\ benefit\ program\ \$580|gavotte\ credit\ benefit\ worth\ \$5001\.|gavotte\ credit\ benefit\ for\ gig\-workers|gavotte\ credit\ benefit\ for\ shift\-workers|gavotte\ credit\ benefit\ program\ onsite|gavotte\ credit\ benefits\ program\ onsite|gavotte\ credit\ benefit\ plan\ onsite|gavotte\ credit\ benefit\ package\ onsite|gavotte\ credit\ benefit\ program\ on\-site|gavotte\ credit\ benefits\ program\ on\-site|gavotte\ credit\ benefit\ worth\ \$5003|gavotte\ credit\ benefits\ worth\ \$5003|gavotte\ credit\ benefit\ worth\ \$5004|gavotte\ credit\ benefit\ worth\ having|gavotte\ credit\ benefits\ worth\ having|gavotte\ credit\ benefit\ \-\ program|gavotte\ credit\ benefits\ \-\ program|gavotte\ credit\ benefit\ —\ program|gavotte\ credit\ benefits\ —\ program|gavotte\ credit\ benefit\ \-\ plan|gavotte\ credit\ benefit\ —\ plan|gavotte\ credit\ benefit\ \-\ package|gavotte\ credit\ benefit\ —\ included|gavotte\ ﻿credit\ benefit|gavotte\ ﻿\ credit\ benefit|gavotte\ credit\ ﻿benefit|gavotte\ credit\ ﻿\ benefits|gavotte\ credit\ benefit﻿program|gavotte\ credit\ benefits﻿program|gavotte\ credit\ benefit​program|gavotte\ credit\ benefit\ ​program|gavotte\ credit\ benefit\ worth\ \$5003\.|gavotte\ credit\ benefit\ program\ worth\ \$581|redeem\ gavotte\ credit\ benefit\ package|claim\ gavotte\ credit\ benefit\ plan|gavotte\ credit\ benefit\ program\ hybrid|gavotte\ credit\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
