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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kemari\ pass\ benefit|kemari\ pass\ benefit\ program|kemari\ pass\ provided\ benefit|kemari\ pass\ allowance\ benefit|kemari\ pass\ stipend\ benefit|kemari\ pass\ coverage\ benefit|kemari\ pass\ perk\ benefit\ program|kemari\ pass\ access\ benefit\ program|kemari\ pass\ benefit\ provided|employee\ kemari\ pass\ benefit|kemari\ pass\ benefit\ program\ provided|kemari\ pass\ benefits|kemari\ pass\ benefit\ included|kemari\ pass\ benefit\ package|includes\ kemari\ pass\ benefit|free\ kemari\ pass\ benefit|kemari\ pass\ benefit\-program|kemari\-pass\ benefit\-program|kemari\ pass\ benefit\ plan|kemari\ pass\ benefit\ offered|kemari\ pass\ benefits\ program|kemari\ pass\-benefit|kemari\-pass\ benefit|kemari\-pass\-benefit|kemari\ pass\-benefit\ program|kemari\ pass\ benefits\ package|employee\ kemari\ pass\ benefits|kemari\ pass\ benefits\ included|kemari\-pass\ benefits|kemari\ pass\ benefits\ plan|kemari\ pass\ benefits\ offered|includes\ kemari\ pass\ benefits|free\ kemari\ pass\ benefits|a\ kemari\ pass\ benefit|the\ kemari\ pass\ benefit|\(kemari\ pass\ benefit\)|kemari\ pass\ benefit\?|kemari\ pass\ benefit:|kemari\ pass\ benefits\ program\ provided|kemari–pass\ benefit|a\ kemari\ pass\ benefits|the\ kemari\ pass\ benefits|free\ kemari\ pass\ benefits\ program|includes\ kemari\ pass\ benefit\ program|free\ kemari\ pass\ benefit\ program|kemari\ pass\ benefit\ available|kemari\ pass\ benefits\ available|employee\ kemari\ pass\ benefits\ program|our\ kemari\ pass\ benefit|with\ kemari\ pass\ benefit|kemari\ pass–benefit|kemari\ pass\ benefit\ for\ employees|kemari\ pass\ benefits\ for\ employees|kemari\ pass\ benefit\ for\ all\ employees|kemari\ pass\ benefits\ for\ all\ employees|kemari\ pass\ benefit\ for\ staff|kemari\ pass\ benefits\ for\ staff|kemari\ pass\ benefit\ for\ all\ staff|kemari\ pass\ benefits\ for\ all\ staff|kemari—pass\ benefit|kemari\ pass—benefit|kemari—pass\ benefits|kemari\ pass—benefits|kemari–pass\ benefits|kemari\ pass–benefits|kemari\ pass\-benefits|kemari\-pass\-benefits|kemari\ pass\-benefits\ program|kemari\-pass\ benefits\ program|kemari\-pass\ benefit\ program|kemari\-pass\ benefit\ plan|kemari\-pass\ benefits\ plan|kemari\ pass\ benefit\ programs|kemari\ pass\ benefits\ programs|kemari\ pass\ benefits\-program|kemari–pass\ benefit\ program|kemari—pass\ benefit\ program|a\ kemari\ pass\ benefit\ program|the\ kemari\ pass\ benefit\ program|a\ kemari\ pass\ benefits\ program|kemari–pass–benefit|kemari–pass–benefits|kemari—pass—benefit|kemari\ pass\ benefit\ for\ team|kemari\ pass\ benefits\ for\ team|kemari\ pass\ benefit\ for\ the\ team|kemari\ pass\ benefits\ for\ the\ team|including\ kemari\ pass\ benefit|including\ kemari\ pass\ benefits|includes\ a\ kemari\ pass\ benefit|includes\ the\ kemari\ pass\ benefit|including\ a\ kemari\ pass\ benefit|including\ the\ kemari\ pass\ benefit|your\ kemari\ pass\ benefit|kemari\ pass\ benefit\ packages|kemari\ pass\ benefit\ plans|kemari\ pass\ benefits\ packages|kemari\ pass\ benefits\ plans|kemari\ pass\ benefit\ for\ everyone|kemari\ pass\ benefits\ for\ everyone|kemari\ pass\ benefit\ for\ members|kemari\ pass\ benefit\ for\ workers|kemari—pass—benefits|kemari\ pass\ benefit\ for\ team\ members|kemari\ pass\ benefits\ for\ team\ members|kemari\ pass\ benefit\ for\ the\ team\ members|kemari\ pass\ benefit\ for\ all\ team\ members|kemari\ pass\ benefit\ for\ colleagues|kemari\ pass\ benefits\ for\ colleagues|kemari\ pass\ benefit\ for\ teammates|kemari\ pass\ benefits\ for\ teammates|kemari\ pass\ benefits\ for\ workers|kemari\ pass\ benefit\ for\ all\ workers|kemari\ pass\ benefit\ for\ personnel|kemari\ pass\ benefits\ for\ personnel|kemari\ pass\ benefits\ for\ all\ workers|kemari\ pass\ benefit\ for\ all\ colleagues|kemari\ pass\ benefits\ for\ all\ colleagues|kemari\ pass\ benefit\ for\ all\ teammates|kemari\ pass\ benefits\ for\ all\ teammates|kemari\ pass\ benefit\ for\ all\ personnel|kemari\ pass\ benefits\ for\ all\ personnel|kemari\ pass\ benefits\ for\ all\ members|kemari\ pass\ benefit\ for\ all\ members|kemari\ pass\ benefit\ program\ for\ employees|kemari\ pass\ benefits\ program\ for\ employees|kemari\ pass\ benefit\ plan\ for\ staff|kemari\ pass\ benefits\ plan\ for\ staff|kemari\ pass\ benefit\ program\ for\ staff|kemari\ pass\ benefit\ plan\ for\ employees|kemari\ pass\ benefits\ program\ for\ staff|kemari\ pass\ benefits\ plan\ for\ employees|kemari\ pass\ benefit\ for\ our\ staff|kemari\ pass\ benefits\ for\ our\ staff|kemari\ pass\ benefit\ for\ our\ team|kemari\ pass\ benefits\ for\ our\ team|kemari\ pass\ benefit\ for\ our\ employees|employee\ kemari\ pass\ benefit\ program|employee\ kemari\ pass\ benefit\ plan|employees\ kemari\ pass\ benefit\ program|staff\ kemari\ pass\ benefit\ program|monthly\ kemari\ pass\ benefit|monthly\ kemari\ pass\ benefits|monthly\ kemari\ pass\ benefit\ program|monthly\ kemari\ pass\ benefits\ program|monthly\ kemari\ pass\ benefit\ plan|monthly\ kemari\ pass\ benefits\ plan|free\ kemari\ pass\ benefit\ plan|free\ kemari\ pass\ benefits\ plan|kemari\ pass\ benefit\ plan\ provided|kemari\ pass\ benefits\ plan\ provided|kemari\ pass\ benefit\ package\ provided|our\ kemari\ pass\ benefits|kemari\-pass\ benefit\ for\ staff|kemari\-pass\ benefits\ for\ staff|kemari\-pass\ benefit\ for\ employees|kemari\-pass\ benefit\ for\ team|kemari\-pass\ benefit\ for\ all\ employees|kemari\-pass\ benefit\ for\ all\ staff|kemari\ pass\ benefit\ for\ contractors|kemari\ pass\ benefits\ for\ contractors|kemari\ pass\ benefit\ scheme|kemari\ pass\ benefits\ scheme|a\ kemari\-pass\-benefit|a\ kemari\-pass\ benefit|a\ kemari\ pass\-benefit|the\ kemari\-pass\-benefit|the\ kemari\-pass\ benefits|the\ kemari\ pass\-benefits|the\ kemari\-pass\-benefits|kemari\-pass\ benefits\ programs|kemari\-pass\-benefits\ programs|kemari\ pass\-benefits\ programs|annual\ kemari\ pass\ benefit|annual\ kemari\ pass\ benefits|annual\ kemari\ pass\ benefit\ program|annual\ kemari\ pass\ benefit\ plan|kemari\ pass\ benefit\ for\ interns|kemari\ pass\ benefits\ for\ interns|kemari\ pass\ benefit\ program\ for\ interns|generous\ kemari\ pass\ benefit|generous\ kemari\ pass\ benefits|kemari\ pass\ benefit\ for\ you|kemari\ pass\ benefits\ for\ you|with\ a\ kemari\ pass\ benefit|with\ a\ kemari\ pass\ benefits|kemari\ pass\ benefit\ program\ for\ team|kemari\ pass\ benefits\ program\ for\ team|kemari\ pass\ benefit\ plan\ for\ team|kemari\ pass\ benefits\ plan\ for\ team|kemari\ pass\ benefit\ program\ for\ the\ team|kemari\ pass\ benefit\ plan\ for\ the\ team|kemari\ pass\ benefit\ program\ for\ our\ team|kemari\ pass\ benefit\ plan\ for\ our\ team|kemari\ pass\ benefit\ package\ for\ team|kemari\ pass\ benefits\ package\ for\ team|kemari\ pass\ benefit\ programs\ for\ team|kemari\ pass\ benefit\ plans\ for\ team|kemari\ pass\ benefit\ for\ new\ hires|kemari\ pass\ benefits\ for\ new\ hires|kemari\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kemari\ pass\ benefit|quarterly\ kemari\ pass\ benefits|quarterly\ kemari\ pass\ benefit\ program|quarterly\ kemari\ pass\ benefit\ plan|kemari\ passs\ benefit|kemari\ passs\ benefits|kemari\ pass\ benefit\ monthly|kemari\ pass\ benefits\ monthly|wellness\ kemari\ pass\ benefit|kemari\ pass\ benefit\.\.\.|kemari\ pass\ benefit\ program\ for\ all\ employees|kemari\ pass\ benefit\ plan\ for\ all\ staff|kemari\ pass\ benefit\ package\ for\ employees|kemari\ pass\ benefit\ program\ for\ contractors|kemari\ pass\ benefit\ scheme\ for\ employees|kemari\ pass\ benefit\ available\ for\ employees|kemari\ pass\ benefit\ included\ for\ staff|kemari\ pass\ benefit\ stipend|kemari\ pass\ benefit\ of\ \$100|kemari\ pass\ benefits\ program\ for\ all\ employees|kemari\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kemari\ pass\ benefit|free\ monthly\ kemari\ pass\ benefits|monthly\ free\ kemari\ pass\ benefit|free\ weekly\ kemari\ pass\ benefit|free\ annual\ kemari\ pass\ benefit|free\ quarterly\ kemari\ pass\ benefit|weekly\ kemari\ pass\ benefit|weekly\ kemari\ pass\ benefits|daily\ kemari\ pass\ benefit|daily\ kemari\ pass\ benefits|generous\ kemari\ pass\ benefit\ program|generous\ kemari\ pass\ benefits\ program|generous\ kemari\ pass\ benefit\ plan|generous\ kemari\ pass\ benefit\ package|monthly\ kemari\ pass\ benefit\ package|monthly\ kemari\ pass\ benefits\ package|annual\ kemari\ pass\ benefit\ package|quarterly\ kemari\ pass\ benefit\ package|weekly\ kemari\ pass\ benefit\ package|monthly\ kemari\ pass\ stipend\ benefit|kemari\ pass\ benefit\ entitlement|kemari\ pass\ benefits\ entitlement|kemari\ pass\ benefit\ offer|kemari\ pass\ benefits\ offer|kemari\ pass\ benefit\ perk|kemari\ pass\ benefits\ perk|kemari\ pass\ benefit\ available\ for\ staff|kemari\ pass\ benefit\ \(included\)|kemari\ pass\ benefits\ \(included\)|free\ kemari\ pass\ benefit\ for\ staff|free\ kemari\ pass\ benefits\ for\ staff|free\ kemari\ pass\ benefit\ for\ employees|free\ kemari\ pass\ benefits\ for\ employees|free\ kemari\ pass\ benefit\ for\ team|free\ kemari\ pass\ benefit\ for\ all\ staff|free\ kemari\ pass\ benefit\ for\ our\ staff|free\ kemari\ pass\ benefit\ for\ our\ team|our\ kemari\ pass\ benefit\ program|our\ kemari\ pass\ benefits\ program|our\ kemari\ pass\ benefit\ plan|our\ kemari\ pass\ benefits\ plan|our\ kemari\ pass\ benefit\ package|our\ kemari\ pass\ benefits\ package|your\ kemari\ pass\ benefit\ program|your\ kemari\ pass\ benefit\ plan|kemari\ pass\ benefit\ for\ remote\ staff|kemari\ pass\ benefits\ for\ remote\ staff|kemari\ pass\ benefit\ for\ remote\ employees|kemari\ pass\ benefits\ for\ remote\ employees|kemari\ pass\ benefit\ for\ remote\ team|kemari\ pass\ benefit\ for\ remote\ workers|kemari\ pass\ benefit\ for\ remote\ team\ members|remote\ kemari\ pass\ benefit|remote\ kemari\ pass\ benefits|remote\ kemari\ pass\ benefit\ program|kemari\ pass\ benefit\ for\ hybrid\ staff|kemari\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kemari\ pass\ benefit|kemari\ pass\ benefit\ for\ on\-site\ staff|staff\ kemari\ pass\ benefit|staff\ kemari\ pass\ benefits|kemari\ pass\ benefit\ schemes|kemari\ pass\ benefits\ schemes|kemari\ pass\ benefit\ of\ \$50|kemari\ pass\ benefits\ of\ \$50|kemari\ pass\ benefit\ of\ \$25|kemari\ pass\ benefit\ of\ \$200|monthly\ free\ kemari\ pass\ benefits|free\ monthly\ kemari\ pass\ benefit\ program|with\ kemari\ pass\ benefits|with\ the\ kemari\ pass\ benefit|with\ the\ kemari\ pass\ benefits|our\ kemari\ pass\ benefit\ for\ staff|our\ kemari\ pass\ benefits\ for\ staff|our\ kemari\ pass\ benefit\ for\ employees|our\ kemari\ pass\ benefit\ for\ team|your\ kemari\ pass\ benefit\ for\ staff|kemari\ pass\ benefits\ provided|kemari\ pass\ benefit\ provided\ for\ staff|weekly\ kemari\ pass\ benefit\ program|weekly\ kemari\ pass\ benefits\ program|weekly\ kemari\ pass\ benefit\ plan|daily\ kemari\ pass\ benefit\ program|kemari\ pass\ benefit\ for\ part\-timers|kemari\ pass\ benefits\ for\ part\-timers|kemari\ pass\ benefit\ for\ part\-time\ staff|kemari\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kemari\ pass\ benefit|complimentary\ kemari\ pass\ benefits|kemari\ pass\ benefit\ for\ vendors|kemari\ pass\ benefits\ for\ vendors|kemari\ pass\ benefit\ onsite|kemari\ pass\ benefits\ onsite|kemari\ pass\ benefit\ on\-site|kemari\ pass\ benefit\ for\ seasonal\ staff|kemari\ pass\ benefits\ for\ seasonal\ staff|kemari\ pass\ benefit\ for\ temporary\ staff|kemari\ pass\ benefits\ for\ temporary\ staff|kemari\ pass\ benefit\ for\ contract\ staff|kemari\ pass\ benefits\ for\ contract\ staff|kemari\ pass\ benefits\ for\ on\-site\ staff|kemari\ pass\ benefits\ for\ on\-site\ employees|kemari\ pass\ benefits\ for\ hybrid\ staff|kemari\ pass\ benefits\ for\ hybrid\ employees|kemari\ pass\ benefit\ for\ hybrid\ team|kemari\ pass\ benefits\ for\ hybrid\ team|kemari\ pass\ benefits\ for\ remote\ workers|kemari\ pass\ benefit\ for\ on\-site\ team|kemari\ pass\ benefits\ for\ on\-site\ team|kemari\ pass\ benefit\ for\ on\-site\ workers|kemari\ pass\ benefits\ for\ on\-site\ workers|kemari\ pass\ benefit\ included\ for\ everyone|kemari\ pass\ benefits\ included\ for\ everyone|kemari\ pass\ benefit\ \(free\)|kemari\ pass\ benefits\ \(free\)|kemari\ pass\ benefit\ for\ seasonal\ employees|kemari\ pass\ benefit\ for\ temporary\ employees|seasonal\ kemari\ pass\ benefit|temporary\ kemari\ pass\ benefit|kemari\ pass\ benefit\ for\ seasonal\ workers|kemari\ pass\ benefits\ for\ seasonal\ workers|kemari\ pass\ benefit\ for\ contract\ workers|kemari\ pass\ benefits\ for\ contract\ workers|kemari\ pass\ benefit\ for\ hybrid\ workers|kemari\ pass\ benefits\ for\ hybrid\ workers|kemari\ pass\ benefit\ options|kemari\ pass\ benefits\ options|kemari\ pass\ benefit\ option|kemari\ pass\ benefit\ for\ volunteers|kemari\ pass\ benefits\ for\ volunteers|kemari\ pass\ benefits\?|kemari\ pass\ benefits:|kemari\ pass\ benefits\.|kemari\ pass\ benefits!|kemari\ pass\ benefits\)|kemari\ pass\ benefit\ included\ for\ all|employees\ kemari\ pass\ benefit|employees\ kemari\ pass\ benefits|a\ kemari\ pass\ benefit\ for\ employees|a\ kemari\ pass\ benefit\ for\ staff|the\ kemari\ pass\ benefit\ for\ employees|the\ kemari\ pass\ benefit\ for\ staff|kemari\ pass\ benefit\ for\ the\ whole\ team|kemari\ pass\ benefits\ for\ the\ whole\ team|kemari\ pass\ benefit\ for\ everybody|kemari\ pass\ benefits\ for\ everybody|paid\ kemari\ pass\ benefit|paid\ kemari\ pass\ benefits|kemari\ pass\ benefit\ reimbursement|kemari\ pass\ benefits\ reimbursement|kemari\ pass\ benefit\ for\ new\ staff|kemari\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kemari\ pass\ benefit|includes\ generous\ kemari\ pass\ benefit|kemari\ pass\ benefit\ for\ new\ employees|kemari\ pass\ benefits\ for\ new\ employees|kemari\ pass\ benefit\ for\ all|kemari\ pass\ benefits\ for\ all|kemari\ pass\ benefit\ for\ the\ staff|kemari\ pass\ benefits\ for\ the\ staff|kemari\ pass\ benefit\ for\ the\ employees|kemari\ pass\ benefits\ for\ the\ employees|kemari\ pass\ benefit\ for\ people|kemari\ pass\ benefits\ for\ people|kemari\ pass\ benefit\ for\ the\ office|kemari\ pass\ benefits\ for\ the\ office|offers\ kemari\ pass\ benefit|offers\ kemari\ pass\ benefits|kemari\ pass\ benefit\ at\ no\ cost|kemari\ pass\ benefits\ at\ no\ cost|kemari\ pass\ benefit\ annually|kemari\ pass\ benefits\ annually|kemari\ pass\ benefit\ yearly|kemari\ pass\ benefits\ yearly|kemari\ pass\ benefit\ for\ staff\ members|kemari\ pass\ benefits\ for\ staff\ members|kemari\ pass\ benefit\ of\ \$75|kemari\ pass\ benefit\ of\ \$150|kemari\ pass\ benefit\ of\ \$1000|yearly\ kemari\ pass\ benefit|yearly\ kemari\ pass\ benefits|we\ offer\ a\ kemari\ pass\ benefit|we\ offer\ kemari\ pass\ benefit|kemari\ pass\ benefit\ applies|kemari\ pass\ benefits\ apply|kemari\ pass\ benefit\ eligibility|kemari\ pass\ benefits\ eligibility|kemari\ pass\ benefit\ for\ freelancers|kemari\ pass\ benefits\ for\ freelancers|kemari\ pass\ benefit\ for\ gig\ workers|kemari\ pass\ benefit\ for\ shift\ workers|kemari\ pass\ benefit\ for\ night\ staff|kemari\ pass\ benefit\ for\ weekend\ staff|kemari\ pass\ benefit\ for\ hourly\ staff|kemari\ pass\ benefit\ for\ managers|kemari\ pass\ benefit\ for\ directors|kemari\ pass\ benefit\ for\ drivers|kemari\ pass\ benefit\ for\ nurses|kemari\ pass\ benefit\ for\ trainees|kemari\ pass\ benefit\ for\ part\-time\ workers|kemari\ pass\ benefits\ for\ part\-time\ workers|kemari\ pass\ benefit\ for\ full\-time\ workers|kemari\ pass\ benefits\ for\ full\-time\ workers|kemari\ pass\ benefit\ for\ our\ contractors|kemari\ pass\ benefits\ for\ our\ contractors|kemari\ pass\ benefit\ of\ \$250|kemari\ pass\ benefit\ of\ \$300|kemari\ pass\ benefit\ worth\ \$100|kemari\ pass\ benefit\ worth\ \$500|kemari\ pass\ benefit\ up\ to\ \$100|kemari\ pass\ benefits\ up\ to\ \$100|kemari\ pass\ benefit\ \(monthly\)|kemari\ pass\ benefits\ \(monthly\)|kemari\ pass\ benefit\ \(remote\)|kemari\ pass\ benefit\ \(for\ employees\)|kemari\ pass\ benefit\ subsidy|kemari\ pass\ benefit\ discount|kemari\ pass\ benefit\ voucher|subsidized\ kemari\ pass\ benefit|subsidized\ kemari\ pass\ benefits|company\ kemari\ pass\ benefit|company\ kemari\ pass\ benefits|kemari\ pass\ benefit\ –\ program|kemari\ pass\ benefit\ –\ included|kemari\ pass\ benefit!!|kemari\ pass\ benefits!!|kemari\ pass\ benefit!\?|kemari\ pass\ benefit\ for\ students|kemari\ pass\ benefits\ for\ students|kemari\ pass\ benefit\ for\ learners|kemari\ pass\ benefits\ for\ learners|kemari\ pass\ benefit\ for\ pupils|kemari\ pass\ benefit\ for\ teachers|kemari\ pass\ benefit\ for\ parents|kemari\ pass\ benefit\ for\ graduates|kemari\ pass\ benefit\ for\ alumni|kemari\ pass\ benefit\ for\ a\ student|student\ kemari\ pass\ benefit|student\ kemari\ pass\ benefits|kemari\ pass\ benefit\ credit|kemari\ pass\ benefits\ credit|kemari\ pass\ benefit\ credits|kemari\ pass\ benefit\ worth\ \$250|kemari\ pass\ benefits\ worth\ \$250|kemari\ pass\ benefit\ worth\ \$50|kemari\ pass\ benefit\ worth\ \$200|kemari\ pass\ benefit\ worth\ \$75|kemari\ pass\ benefit\ worth\ \$150|kemari\ pass\ benefit\ of\ \$500|kemari\ pass\ benefits\ of\ \$500|kemari\ pass\ benefit\ up\ to\ \$250|kemari\ pass\ benefits\ up\ to\ \$250|kemari\ pass\ benefit\ allowance|kemari\ pass\ benefits\ allowance|kemari\ pass\ benefit\ cashback|kemari\ pass\ benefit\ rebate|kemari\ pass\ benefit\ refund|kemari\ pass\ benefit\-programs|kemari\ pass\ benefits\-programs|kemari\ pass\ benefit\-plans|kemari\ pass\ benefit\-packages|kemari\ pass\ benefit–program|kemari\ pass\ benefit–programs|kemari\ pass\ benefit–plan|kemari\ pass\ benefit–plans|kemari\ pass\ benefit–package|kemari\ pass\ benefit–packages|kemari\ pass\ benefits–program|kemari\ pass\ benefits–programs|kemari\ pass\ benefit—program|kemari\ pass\ benefit—programs|kemari\ pass\ benefit—plan|kemari\ pass\ benefit—package|kemari\ pass\ benefit\ \(staff\)|kemari\ pass\ benefits\ \(staff\)|kemari\ pass\ benefit\ \(employees\)|kemari\ pass\ benefit\ \(team\)|kemari\ pass\ benefit\ \(all\ staff\)|kemari\ pass\ benefit\ \(everyone\)|kemari\ pass\ benefit\ \(for\ staff\)|no\ kemari\ pass\ benefit|no\ kemari\ pass\ benefits|kemari\ pass\ benefit\ policy|kemari\ pass\ benefits\ policy|kemari\ pass\ benefit\ policies|kemari\ pass\ benefits–plan|kemari\ pass\ benefits–plans|kemari\ pass\ benefits–package|kemari\ pass\ benefits–packages|kemari\ pass\ benefits—program|kemari\ pass\ benefits—programs|kemari\ pass\ benefits—plan|kemari\ pass\ benefits—plans|kemari\ pass\ benefits—package|kemari\ pass\ benefits—packages|kemari\ pass\ benefit—plans|kemari\ pass\ benefit—packages|kemari\ pass\ benefit\-perk|kemari\ pass\ benefit\-perks|kemari\ pass\ benefits\-perk|kemari\ pass\ benefit\-scheme|kemari\ pass\ benefit\-schemes|kemari\ pass\ benefit\-option|kemari\ pass\ benefit\-options|kemari\ pass\ benefit\-policy|kemari\ pass\ benefit\-policies|kemari\ pass\ benefit\-entitlement|kemari\ pass\ benefit\-reimbursement|kemari\ pass\ benefit\-stipend|kemari\ pass\ benefit\-allowance|a\ kemari\ pass\ benefit\ plan|a\ kemari\ pass\ benefit\ plans|a\ kemari\ pass\ benefit\ package|a\ kemari\ pass\ benefit\ packages|a\ kemari\ pass\ benefits\ plan|a\ kemari\ pass\ benefits\ package|a\ kemari\ pass\ benefit\ perk|a\ kemari\ pass\ benefit\ scheme|a\ kemari\ pass\ benefit\ policy|the\ kemari\ pass\ benefit\ plan|the\ kemari\ pass\ benefit\ package|the\ kemari\ pass\ benefits\ plan|the\ kemari\ pass\ benefits\ package|the\ kemari\ pass\ benefit\ perk|the\ kemari\ pass\ benefit\ scheme|kemari\ pass\ benefit\ today|kemari\ pass\ benefits\ today|kemari\ pass\ benefit\ now|kemari\ pass\ benefits\ now|kemari\ pass\ benefit\ plan\ today|kemari\ pass\ benefit\ program\ today|kemari\ pass\ benefit\ of\ \$400|kemari\ pass\ benefits\ of\ \$400|kemari\ pass\ benefit\ worth\ \$400|kemari\ pass\ benefits\ worth\ \$400|kemari\ pass\ benefit\ up\ to\ \$400|kemari\ pass\ benefits\ up\ to\ \$400|kemari\ pass\ benefit\ of\ \$600|kemari\ pass\ benefits\ of\ \$600|kemari\ pass\ benefit\ worth\ \$600|kemari\ pass\ benefits\ worth\ \$600|kemari\ pass\ benefit\ up\ to\ \$600|kemari\ pass\ benefits\ up\ to\ \$600|kemari\ pass\ benefit\ of\ \$800|kemari\ pass\ benefits\ of\ \$800|kemari\ pass\ benefit\ worth\ \$800|kemari\ pass\ benefits\ worth\ \$800|kemari\ pass\ benefit\ up\ to\ \$800|kemari\ pass\ benefits\ up\ to\ \$800|kemari\ pass\ benefit\ for\ dads|kemari\ pass\ benefits\ for\ dads|kemari\ pass\ benefit\ for\ fathers|kemari\ pass\ benefits\ for\ fathers|kemari\ pass\ benefits\ for\ parents|kemari\ pass\ benefit\ for\ crew|kemari\ pass\ benefits\ for\ crew|kemari\ pass\ benefit\ for\ aides|kemari\ pass\ benefits\ for\ aides|kemari\ pass\ benefit\ for\ temps|kemari\ pass\ benefits\ for\ temps|kemari\ pass\ benefit\ for\ helpers|kemari\ pass\ benefits\ for\ helpers|kemari\ pass\ benefit\ for\ apprentices|kemari\ pass\ benefits\ for\ apprentices|kemari\ pass\ benefit\ for\ applicants|kemari\ pass\ benefits\ for\ applicants|kemari\ pass\ benefit\ for\ candidates|kemari\ pass\ benefits\ for\ candidates|kemari\ pass\ benefit\ for\ executives|kemari\ pass\ benefits\ for\ executives|kemari\ pass\ benefit\ bonus|kemari\ pass\ benefits\ bonus|kemari\ pass\ benefit\ grant|kemari\ pass\ benefits\ grant|kemari\ pass\ benefit\ points|kemari\ pass\ benefits\ points|kemari\ pass\ benefit\ reward|kemari\ pass\ benefits\ reward|kemari\ pass\ benefit\ coverage|kemari\ pass\ benefits\ coverage|kemari\ pass\ benefit\ fund|kemari\ pass\ benefits\ fund|kemari\ pass\ benefit\ support|kemari\ pass\ benefits\ support|additional\ kemari\ pass\ benefit|additional\ kemari\ pass\ benefits|extra\ kemari\ pass\ benefit|extra\ kemari\ pass\ benefits|kemari\ pass\ benefit\ \$400|kemari\ pass\ benefits\ \$400|kemari\ pass\ benefit\ \$600|kemari\ pass\ benefits\ \$600|kemari\ pass\ benefit\ \$800|kemari\ pass\ benefits\ \$800|kemari\ pass\ benefit\ \$900|kemari\ pass\ benefits\ \$900|kemari\ pass\ benefit\ of\ \$900|kemari\ pass\ benefits\ of\ \$900|kemari\ pass\ benefit\ worth\ \$900|kemari\ pass\ benefits\ worth\ \$900|kemari\ pass\ benefit\ up\ to\ \$900|kemari\ pass\ benefits\ up\ to\ \$900|kemari\ pass\ benefit\ for\ moms|kemari\ pass\ benefits\ for\ moms|kemari\ pass\ benefit\ for\ mothers|kemari\ pass\ benefits\ for\ mothers|kemari\ pass\ benefit\ for\ kids|kemari\ pass\ benefits\ for\ kids|kemari\ pass\ benefit\ for\ children|kemari\ pass\ benefits\ for\ children|kemari\ pass\ benefit\ for\ seniors|kemari\ pass\ benefits\ for\ seniors|kemari\ pass\ benefit\ for\ retirees|kemari\ pass\ benefits\ for\ retirees|kemari\ pass\ benefit\ for\ veterans|kemari\ pass\ benefits\ for\ veterans|kemari\ pass\ benefit\ for\ spouses|kemari\ pass\ benefits\ for\ spouses|kemari\ pass\ benefit\ for\ partners|kemari\ pass\ benefits\ for\ partners|kemari\ pass\ benefit\ for\ families|kemari\ pass\ benefits\ for\ families|kemari\ pass\ benefit\ for\ dependents|kemari\ pass\ benefits\ for\ dependents|kemari\ pass\ benefit\ card|kemari\ pass\ benefits\ card|kemari\ pass\ benefit\ pass|kemari\ pass\ benefits\ pass|kemari\ pass\ benefit\ access|kemari\ pass\ benefits\ access|kemari\ pass\ benefit\ entry|kemari\ pass\ benefits\ entry|kemari\ pass\ benefit\ \$1000|kemari\ pass\ benefits\ \$1000|kemari\ pass\ benefit\ worth\ \$1000|kemari\ pass\ benefits\ worth\ \$1000|kemari\ pass\ benefit\ up\ to\ \$1000|kemari\ pass\ benefits\ up\ to\ \$1000|kemari\ pass\ benefit\ \$125|kemari\ pass\ benefits\ \$125|kemari\ pass\ benefit\ \$175|kemari\ pass\ benefits\ \$175|kemari\ pass\ benefit\ for\ grandparents|kemari\ pass\ benefits\ for\ grandparents|kemari\ pass\ benefit\ for\ toddlers|kemari\ pass\ benefits\ for\ toddlers|kemari\ pass\ benefit\ for\ infants|kemari\ pass\ benefits\ for\ infants|kemari\ pass\ benefit\ for\ babies|kemari\ pass\ benefits\ for\ babies|kemari\ pass\ benefit\ for\ teens|kemari\ pass\ benefits\ for\ teens|kemari\ pass\ benefit\ for\ teenagers|kemari\ pass\ benefits\ for\ teenagers|kemari\ pass\ benefit\ for\ adults|kemari\ pass\ benefits\ for\ adults|kemari\ pass\ benefit\ for\ women|kemari\ pass\ benefits\ for\ women|kemari\ pass\ benefit\ for\ men|kemari\ pass\ benefits\ for\ men|kemari\ pass\ benefit\ for\ girls|kemari\ pass\ benefits\ for\ girls|kemari\ pass\ benefit\ for\ boys|kemari\ pass\ benefits\ for\ boys|kemari\ pass\ benefit\ ticket|kemari\ pass\ benefits\ ticket|kemari\ pass\ benefits\ voucher|kemari\ pass\ benefit\ membership|kemari\ pass\ benefits\ membership|kemari\ pass\ benefit\ subscription|kemari\ pass\ benefits\ subscription|kemari\ pass\ benefit\ \$1500|kemari\ pass\ benefits\ \$1500|kemari\ pass\ benefit\ worth\ \$1500|kemari\ pass\ benefits\ worth\ \$1500|kemari\ pass\ benefit\ up\ to\ \$1500|kemari\ pass\ benefits\ up\ to\ \$1500|kemari\ pass\ benefit\ \$225|kemari\ pass\ benefits\ \$225|kemari\ pass\ benefit\ \$275|kemari\ pass\ benefits\ \$275|kemari\ pass\ benefit\ is\ included|kemari\ pass\ benefits\ are\ included|kemari\ pass\ benefit\ is\ provided|kemari\ pass\ benefits\ are\ provided|kemari\ pass\ benefit\ \-\ included|kemari\ pass\ benefits\ \-\ included|kemari\ pass\ benefit\ \-\ provided|kemari\ pass\ benefits\ \-\ provided|a\ monthly\ kemari\ pass\ benefit|a\ monthly\ kemari\ pass\ benefits|the\ monthly\ kemari\ pass\ benefit|kemari\ pass\ benefit\ per\ month|kemari\ pass\ benefits\ per\ month|kemari\ pass\ benefit\ per\ year|kemari\ pass\ benefits\ per\ year|kemari\ pass\ benefit\ \(worth\ \$100\)|kemari\ pass\ benefits\ \(worth\ \$100\)|kemari\ pass\ benefit\ \&\ more|kemari\ pass\ benefits\ \&\ more|kemari\ pass\ benefit\ from\ day\ one|kemari\ pass\ benefits\ from\ day\ one|kemari\ pass\ benefit\ for\ every\ employee|kemari\ pass\ benefits\ for\ every\ employee|kemari\ pass\ benefit\ for\ each\ employee|kemari\ pass\ benefits\ for\ each\ employee|kemari\ pass\ benefit\ for\ every\ worker|kemari\ pass\ benefits\ for\ every\ worker|kemari\ pass\ benefit\ for\ each\ worker|kemari\ pass\ benefits\ for\ each\ worker|kemari\ pass\ benefit\ for\ employee|kemari\ pass\ benefits\ for\ employee|kemari\ pass\ benefit\ for\ worker|kemari\ pass\ benefits\ for\ worker|kemari\ pass\ benefit\ for\ all\ the\ staff|kemari\ pass\ benefits\ for\ all\ the\ staff|kemari\ pass\ benefit\ for\ all\ the\ employees|kemari\ pass\ benefits\ for\ all\ the\ employees|kemari\ pass\ benefit\ perks|kemari\ pass\ benefits\ perks|kemari\ pass\ benefit\ weekly|kemari\ pass\ benefits\ weekly|kemari\ pass\ benefit\ \$700|kemari\ pass\ benefits\ \$700|kemari\ pass\ benefit\ \$500|kemari\ pass\ benefits\ \$500|kemari\ pass\ benefit\ worth\ \$950|kemari\ pass\ benefits\ worth\ \$950|kemari\ pass\ benefit\ worth\ \$700|kemari\ pass\ benefits\ worth\ \$700|kemari\ pass\ benefit\ up\ to\ \$700|kemari\ pass\ benefits\ up\ to\ \$700|kemari\ pass\ benefit\ for\ sons|kemari\ pass\ benefits\ for\ sons|kemari\ pass\ benefit\ for\ daughters|kemari\ pass\ benefits\ for\ daughters|kemari\ pass\ benefit\ for\ siblings|kemari\ pass\ benefits\ for\ siblings|kemari\ pass\ benefit\ for\ brothers|kemari\ pass\ benefits\ for\ brothers|kemari\ pass\ benefit\ for\ sisters|kemari\ pass\ benefits\ for\ sisters|kemari\ pass\ benefit\ for\ husbands|kemari\ pass\ benefits\ for\ husbands|kemari\ pass\ benefit\ for\ wives|kemari\ pass\ benefits\ for\ wives|kemari\ pass\ benefit\ for\ grandchildren|kemari\ pass\ benefits\ for\ grandchildren|kemari\ pass\ benefit\ for\ nieces|kemari\ pass\ benefits\ for\ nieces|kemari\ pass\ benefit\ for\ nephews|kemari\ pass\ benefits\ for\ nephews|kemari\ pass\ benefit\ for\ uncles|kemari\ pass\ benefits\ for\ uncles|kemari\ pass\ benefit\ for\ aunts|kemari\ pass\ benefits\ for\ aunts|kemari\ pass\ benefit\ for\ cousins|kemari\ pass\ benefits\ for\ cousins|kemari\ pass\ benefit\ wallet|kemari\ pass\ benefits\ wallet|kemari\ pass\ benefit\ gift|kemari\ pass\ benefits\ gift|kemari\ pass\ benefit\ coupon|kemari\ pass\ benefits\ coupon|kemari\ pass\ benefit\ deal|kemari\ pass\ benefits\ deal|kemari\ pass\ benefit\ credit\ card|kemari\ pass\ benefits\ credit\ card|kemari\ pass\ benefit\ gift\ card|kemari\ pass\ benefits\ gift\ card|kemari\ pass\ benefit\ \$2000|kemari\ pass\ benefits\ \$2000|kemari\ pass\ benefit\ worth\ \$2000|kemari\ pass\ benefits\ worth\ \$2000|kemari\ pass\ benefit\ up\ to\ \$2000|kemari\ pass\ benefits\ up\ to\ \$2000|kemari\ pass\ benefit\ \$325|kemari\ pass\ benefits\ \$325|kemari\ pass\ benefit\ \$375|kemari\ pass\ benefits\ \$375|kemari\ pass\ benefit…|kemari\ pass\ benefits…|kemari\ pass\ benefit\ …|kemari\ pass\ benefits\ …|kemari\ pass\ benefit\-|kemari\ pass\ benefits\-|kemari\ pass\ benefit\ \-|kemari\ pass\ benefits\ \-|kemari\ pass\ benefit–|kemari\ pass\ benefits–|kemari\ pass\ benefit—|kemari\ pass\ benefits—|kemari\ pass\ benefit\ wallet\ for\ employees|kemari\ pass\ benefits\ wallet\ for\ employees|kemari\ pass\ benefit\ wallet\ for\ staff|kemari\ pass\ benefits\ wallet\ for\ staff|kemari\ pass\ benefit\ for\ in\-laws|kemari\ pass\ benefits\ for\ in\-laws|kemari\ pass\ benefit\ for\ stepchildren|kemari\ pass\ benefits\ for\ stepchildren|kemari\ pass\ benefit\ for\ stepkids|kemari\ pass\ benefits\ for\ stepkids|kemari\ pass\ benefit\ for\ foster\ children|kemari\ pass\ benefits\ for\ foster\ children|kemari\ pass\ benefit\ for\ adopted\ children|kemari\ pass\ benefits\ for\ adopted\ children|kemari\ pass\ benefit\ for\ godchildren|kemari\ pass\ benefits\ for\ godchildren|kemari\ pass\ benefit\ for\ grandsons|kemari\ pass\ benefits\ for\ grandsons|kemari\ pass\ benefit\ for\ granddaughters|kemari\ pass\ benefits\ for\ granddaughters|kemari\ pass\ benefit\ for\ great\-grandchildren|kemari\ pass\ benefits\ for\ great\-grandchildren|kemari\ pass\ benefit\ for\ parents\-in\-law|kemari\ pass\ benefits\ for\ parents\-in\-law|kemari\ pass\ benefit\ for\ mothers\-in\-law|kemari\ pass\ benefits\ for\ mothers\-in\-law|kemari\ pass\ benefit\ for\ fathers\-in\-law|kemari\ pass\ benefits\ for\ fathers\-in\-law|kemari\ pass\ benefit\ for\ sisters\-in\-law|kemari\ pass\ benefits\ for\ sisters\-in\-law|kemari\ pass\ benefit\ for\ brothers\-in\-law|kemari\ pass\ benefits\ for\ brothers\-in\-law|kemari\ pass\ benefit\ check|kemari\ pass\ benefits\ check|kemari\ pass\ benefit\ payout|kemari\ pass\ benefits\ payout|kemari\ pass\ benefit\ app|kemari\ pass\ benefits\ app|kemari\ pass\ benefit\ portal|kemari\ pass\ benefits\ portal|kemari\ pass\ benefit\ account|kemari\ pass\ benefits\ account|kemari\ pass\ benefit\ balance|kemari\ pass\ benefits\ balance|kemari\ pass\ benefit\ \$2500|kemari\ pass\ benefits\ \$2500|kemari\ pass\ benefit\ worth\ \$2500|kemari\ pass\ benefits\ worth\ \$2500|kemari\ pass\ benefit\ up\ to\ \$2500|kemari\ pass\ benefits\ up\ to\ \$2500|kemari\ pass\ benefit\ \$100|kemari\ pass\ benefits\ \$100|kemari\ pass\ benefit\ \$425|kemari\ pass\ benefits\ \$425|kemari\ pass\ benefit\ \$475|kemari\ pass\ benefits\ \$475|kemari\ pass\ benefit\ each\ month|kemari\ pass\ benefits\ each\ month|kemari\ pass\ benefit\ every\ month|kemari\ pass\ benefits\ every\ month|kemari\ pass\ benefit\ each\ year|kemari\ pass\ benefits\ each\ year|kemari\ pass\ benefit\ every\ year|kemari\ pass\ benefits\ every\ year|kemari\ pass\ benefit\ each\ week|kemari\ pass\ benefits\ each\ week|kemari\ pass\ benefit\ every\ week|kemari\ pass\ benefits\ every\ week|kemari\ pass\ benefit\ each\ day|kemari\ pass\ benefits\ each\ day|kemari\ pass\ benefit\ every\ day|kemari\ pass\ benefits\ every\ day|kemari\ pass\ benefit\ per\ week|kemari\ pass\ benefits\ per\ week|kemari\ pass\ benefit\ per\ day|kemari\ pass\ benefits\ per\ day|kemari\ pass\ benefit;|kemari\ pass\ benefits;|kemari\ pass\ benefit,|kemari\ pass\ benefits,|kemari\ pass\ benefit\ check\ for\ employees|kemari\ pass\ benefits\ check\ for\ employees|kemari\ pass\ benefit\ account\ for\ staff|kemari\ pass\ benefits\ account\ for\ staff|free\ kemari\ pass\ benefits\ for\ all\ staff|free\ kemari\ pass\ benefit\ for\ all\ employees|free\ kemari\ pass\ benefits\ for\ all\ employees|free\ kemari\ pass\ benefits\ for\ team|free\ kemari\ pass\ benefit\ for\ volunteers|free\ kemari\ pass\ benefits\ for\ volunteers|free\ kemari\ pass\ benefit\ for\ workers|free\ kemari\ pass\ benefits\ for\ workers|free\ kemari\ pass\ benefit\ for\ everyone|free\ kemari\ pass\ benefits\ for\ everyone|free\ kemari\ pass\ benefit\ for\ team\ members|free\ kemari\ pass\ benefits\ for\ team\ members|free\ kemari\ pass\ benefit\ for\ colleagues|free\ kemari\ pass\ benefits\ for\ colleagues|includes\ kemari\ pass\ benefit\ for\ staff|includes\ kemari\ pass\ benefits\ for\ staff|includes\ kemari\ pass\ benefit\ for\ employees|includes\ kemari\ pass\ benefits\ for\ employees|includes\ kemari\ pass\ benefit\ for\ all\ staff|includes\ kemari\ pass\ benefits\ for\ all\ staff|includes\ kemari\ pass\ benefit\ for\ all\ employees|includes\ kemari\ pass\ benefits\ for\ all\ employees|includes\ kemari\ pass\ benefit\ for\ team|includes\ kemari\ pass\ benefits\ for\ team|includes\ kemari\ pass\ benefit\ for\ volunteers|includes\ kemari\ pass\ benefits\ for\ volunteers|includes\ kemari\ pass\ benefit\ for\ workers|includes\ kemari\ pass\ benefits\ for\ workers|includes\ kemari\ pass\ benefit\ for\ everyone|includes\ kemari\ pass\ benefits\ for\ everyone|includes\ kemari\ pass\ benefit\ for\ team\ members|includes\ kemari\ pass\ benefits\ for\ team\ members|includes\ kemari\ pass\ benefit\ for\ colleagues|includes\ kemari\ pass\ benefits\ for\ colleagues|with\ kemari\ pass\ benefit\ for\ staff|with\ kemari\ pass\ benefits\ for\ staff|with\ kemari\ pass\ benefit\ for\ employees|with\ kemari\ pass\ benefits\ for\ employees|with\ kemari\ pass\ benefit\ for\ all\ staff|with\ kemari\ pass\ benefits\ for\ all\ staff|with\ kemari\ pass\ benefit\ for\ all\ employees|with\ kemari\ pass\ benefits\ for\ all\ employees|with\ kemari\ pass\ benefit\ for\ team|with\ kemari\ pass\ benefits\ for\ team|with\ kemari\ pass\ benefit\ for\ volunteers|with\ kemari\ pass\ benefits\ for\ volunteers|with\ kemari\ pass\ benefit\ for\ workers|with\ kemari\ pass\ benefits\ for\ workers|with\ kemari\ pass\ benefit\ for\ everyone|with\ kemari\ pass\ benefits\ for\ everyone|with\ kemari\ pass\ benefit\ for\ team\ members|with\ kemari\ pass\ benefits\ for\ team\ members|with\ kemari\ pass\ benefit\ for\ colleagues|with\ kemari\ pass\ benefits\ for\ colleagues|our\ kemari\ pass\ benefits\ for\ employees|our\ kemari\ pass\ benefit\ for\ all\ staff|our\ kemari\ pass\ benefits\ for\ all\ staff|our\ kemari\ pass\ benefit\ for\ all\ employees|our\ kemari\ pass\ benefits\ for\ all\ employees|our\ kemari\ pass\ benefits\ for\ team|our\ kemari\ pass\ benefit\ for\ volunteers|our\ kemari\ pass\ benefits\ for\ volunteers|our\ kemari\ pass\ benefit\ for\ workers|our\ kemari\ pass\ benefits\ for\ workers|our\ kemari\ pass\ benefit\ for\ everyone|our\ kemari\ pass\ benefits\ for\ everyone|our\ kemari\ pass\ benefit\ for\ team\ members|our\ kemari\ pass\ benefits\ for\ team\ members|our\ kemari\ pass\ benefit\ for\ colleagues|our\ kemari\ pass\ benefits\ for\ colleagues|your\ kemari\ pass\ benefits\ for\ staff|your\ kemari\ pass\ benefit\ for\ employees|your\ kemari\ pass\ benefits\ for\ employees|your\ kemari\ pass\ benefit\ for\ all\ staff|your\ kemari\ pass\ benefits\ for\ all\ staff|your\ kemari\ pass\ benefit\ for\ all\ employees|your\ kemari\ pass\ benefits\ for\ all\ employees|your\ kemari\ pass\ benefit\ for\ team|your\ kemari\ pass\ benefits\ for\ team|your\ kemari\ pass\ benefit\ for\ volunteers|your\ kemari\ pass\ benefits\ for\ volunteers|your\ kemari\ pass\ benefit\ for\ workers|your\ kemari\ pass\ benefits\ for\ workers|your\ kemari\ pass\ benefit\ for\ everyone|your\ kemari\ pass\ benefits\ for\ everyone|your\ kemari\ pass\ benefit\ for\ team\ members|your\ kemari\ pass\ benefits\ for\ team\ members|your\ kemari\ pass\ benefit\ for\ colleagues|your\ kemari\ pass\ benefits\ for\ colleagues|kemari\ pass\ benefit\ for\ widows|kemari\ pass\ benefits\ for\ widows|kemari\ pass\ benefit\ for\ widowers|kemari\ pass\ benefits\ for\ widowers|kemari\ pass\ benefit\ for\ orphans|kemari\ pass\ benefits\ for\ orphans|kemari\ pass\ benefit\ for\ foster\ parents|kemari\ pass\ benefits\ for\ foster\ parents|kemari\ pass\ benefit\ for\ single\ parents|kemari\ pass\ benefits\ for\ single\ parents|kemari\ pass\ benefit\ for\ new\ parents|kemari\ pass\ benefits\ for\ new\ parents|kemari\ pass\ benefit\ for\ expecting\ mothers|kemari\ pass\ benefits\ for\ expecting\ mothers|kemari\ pass\ benefit\ for\ pregnant\ women|kemari\ pass\ benefits\ for\ pregnant\ women|kemari\ pass\ benefit\ helpline|kemari\ pass\ benefits\ helpline|kemari\ pass\ benefit\ hotline|kemari\ pass\ benefits\ hotline|kemari\ pass\ benefit\ center|kemari\ pass\ benefits\ center|kemari\ pass\ benefit\ centre|kemari\ pass\ benefits\ centre|kemari\ pass\ benefit\ office|kemari\ pass\ benefits\ office|kemari\ pass\ benefit\ desk|kemari\ pass\ benefits\ desk|kemari\ pass\ benefit\ line|kemari\ pass\ benefits\ line|kemari\ pass\ benefit\ \$3000|kemari\ pass\ benefits\ \$3000|kemari\ pass\ benefit\ worth\ \$3000|kemari\ pass\ benefits\ worth\ \$3000|kemari\ pass\ benefit\ up\ to\ \$3000|kemari\ pass\ benefits\ up\ to\ \$3000|kemari\ pass\ benefit\ \$525|kemari\ pass\ benefits\ \$525|kemari\ pass\ benefit\ \$575|kemari\ pass\ benefits\ \$575|kemari\ pass\ benefit\ twice\ a\ month|kemari\ pass\ benefits\ twice\ a\ month|kemari\ pass\ benefit\ twice\ a\ year|kemari\ pass\ benefits\ twice\ a\ year|kemari\ pass\ benefit\ once\ a\ month|kemari\ pass\ benefits\ once\ a\ month|kemari\ pass\ benefit\ once\ a\ year|kemari\ pass\ benefits\ once\ a\ year|kemari\ pass\ benefit\.\.|kemari\ pass\ benefits\.\.|free\ kemari\-pass\ benefit|free\ kemari\-pass\ benefits|includes\ kemari\-pass\ benefit|includes\ kemari\-pass\ benefits|with\ kemari\-pass\ benefit|with\ kemari\-pass\ benefits|our\ kemari\-pass\ benefit|our\ kemari\-pass\ benefits|your\ kemari\-pass\ benefit|your\ kemari\-pass\ benefits|a\ kemari\-pass\ benefits|the\ kemari\-pass\ benefit|monthly\ kemari\-pass\ benefit|monthly\ kemari\-pass\ benefits|annual\ kemari\-pass\ benefit|annual\ kemari\-pass\ benefits|generous\ kemari\-pass\ benefit|generous\ kemari\-pass\ benefits|paid\ kemari\-pass\ benefit|paid\ kemari\-pass\ benefits|kemari\-pass\ benefits\ for\ employees|kemari\-pass\ benefits\ for\ all\ staff|kemari\-pass\ benefits\ for\ all\ employees|kemari\-pass\ benefits\ for\ team|kemari\-pass\ benefit\ for\ volunteers|kemari\-pass\ benefits\ for\ volunteers|kemari\-pass\ benefit\ for\ workers|kemari\-pass\ benefits\ for\ workers|kemari\-pass\ benefit\ for\ everyone|kemari\-pass\ benefits\ for\ everyone|kemari\-pass\ benefit\ for\ team\ members|kemari\-pass\ benefits\ for\ team\ members|kemari\-pass\ benefit\ for\ colleagues|kemari\-pass\ benefits\ for\ colleagues|kemari\-pass\ benefit\ for\ contractors|kemari\-pass\ benefits\ for\ contractors|kemari\-pass\ benefit\ for\ interns|kemari\-pass\ benefits\ for\ interns|kemari\-pass\ benefit\ package|kemari\-pass\ benefits\ package|kemari\-pass\ benefit\ scheme|kemari\-pass\ benefits\ scheme|kemari\-pass\ benefit\ policy|kemari\-pass\ benefits\ policy|kemari\-pass\ benefit\ perk|kemari\-pass\ benefits\ perk|kemari\-pass\ benefit\ options|kemari\-pass\ benefits\ options|kemari\ pass\ benefit\ \$3500|kemari\ pass\ benefits\ \$3500|kemari\ pass\ benefit\ worth\ \$3500|kemari\ pass\ benefits\ worth\ \$3500|kemari\ pass\ benefit\ up\ to\ \$3500|kemari\ pass\ benefits\ up\ to\ \$3500|kemari\ pass\ benefit\ \$625|kemari\ pass\ benefits\ \$625|kemari\ pass\ benefit\ \$675|kemari\ pass\ benefits\ \$675|kemari\ pass\ benefit\ for\ stepparents|kemari\ pass\ benefits\ for\ stepparents|kemari\ pass\ benefit\ for\ stepmothers|kemari\ pass\ benefits\ for\ stepmothers|kemari\ pass\ benefit\ for\ stepfathers|kemari\ pass\ benefits\ for\ stepfathers|kemari\ pass\ benefit\ for\ godparents|kemari\ pass\ benefits\ for\ godparents|kemari\ pass\ benefit\ for\ godmothers|kemari\ pass\ benefits\ for\ godmothers|kemari\ pass\ benefit\ for\ godfathers|kemari\ pass\ benefits\ for\ godfathers|kemari\ pass\ benefit\ for\ boyfriends|kemari\ pass\ benefits\ for\ boyfriends|kemari\ pass\ benefit\ for\ girlfriends|kemari\ pass\ benefits\ for\ girlfriends|kemari\ pass\ benefit\ marketplace|kemari\ pass\ benefits\ marketplace|kemari\ pass\ benefit\ store|kemari\ pass\ benefits\ store|kemari\ pass\ benefit\ shop|kemari\ pass\ benefits\ shop|kemari\ pass\ benefit\ catalog|kemari\ pass\ benefits\ catalog|kemari\ pass\ benefit\ catalogue|kemari\ pass\ benefits\ catalogue|kemari\ pass\ benefit\ directory|kemari\ pass\ benefits\ directory|kemari\ pass\ benefit\ guide|kemari\ pass\ benefits\ guide|kemari\ pass\ benefit\ handbook|kemari\ pass\ benefits\ handbook|kemari\ pass\ benefit\ every\ other\ month|kemari\ pass\ benefits\ every\ other\ month|kemari\ pass\ benefit\ every\ other\ year|kemari\ pass\ benefits\ every\ other\ year|kemari\ pass\ benefit\ every\ other\ week|kemari\ pass\ benefits\ every\ other\ week|kemari\ pass\ benefit\ twice\ weekly|kemari\ pass\ benefits\ twice\ weekly|kemari\ pass\ benefit\ twice\ monthly|kemari\ pass\ benefits\ twice\ monthly|kemari\ pass\ benefit\ twice\ yearly|kemari\ pass\ benefits\ twice\ yearly|kemari\ pass\ benefit\ once\ weekly|kemari\ pass\ benefits\ once\ weekly|kemari\ pass\ benefits\.\.\.|"kemari\ pass\ benefit"|"kemari\ pass\ benefits"|'kemari\ pass\ benefit'|'kemari\ pass\ benefits'|“kemari\ pass\ benefit”|“kemari\ pass\ benefits”|‘kemari\ pass\ benefit’|‘kemari\ pass\ benefits’|\[kemari\ pass\ benefit\]|\[kemari\ pass\ benefits\]|\{kemari\ pass\ benefit\}|\{kemari\ pass\ benefits\}|«kemari\ pass\ benefit»|«kemari\ pass\ benefits»|\(kemari\ pass\ benefit|\(kemari\ pass\ benefits|\[kemari\ pass\ benefit|\[kemari\ pass\ benefits|kemari​\ pass\ benefit|kemari​\ pass\ benefits|kemari\ pass\ bene​fit|kemari\ pass\ bene​fits|kemari‌\ pass\ benefit|kemari‌\ pass\ benefits|kemari\ pass\ bene‌fit|kemari\ pass\ bene‌fits|kemari‍\ pass\ benefit|kemari‍\ pass\ benefits|kemari\ pass\ bene‍fit|kemari\ pass\ bene‍fits|kemari­\ pass\ benefit|kemari­\ pass\ benefits|kemari\ pass\ bene­fit|kemari\ pass\ bene­fits|kemari⁠\ pass\ benefit|kemari⁠\ pass\ benefits|kemari\ pass\ bene⁠fit|kemari\ pass\ bene⁠fits|kemari﻿\ pass\ benefit|kemari﻿\ pass\ benefits|kemari\ pass\ bene﻿fit|kemari\ pass\ bene﻿fits|kemari\ pass\ benefit\ \&\ perks|kemari\ pass\ benefits\ \&\ perks|kemari\ pass\ benefit\ \+\ perks|kemari\ pass\ benefits\ \+\ perks|kemari\ pass\ benefit\ \&\ benefits|kemari\ pass\ benefits\ \&\ benefits|kemari\ pass\ benefit\ \+\ benefits|kemari\ pass\ benefits\ \+\ benefits|kemari\ pass\ benefit\ \&\ extras|kemari\ pass\ benefits\ \&\ extras|kemari\ pass\ benefit\ \+\ extras|kemari\ pass\ benefits\ \+\ extras|plus\ kemari\ pass\ benefit|plus\ kemari\ pass\ benefits|plus\ kemari\ pass\ benefit\ program|plus\ kemari\ pass\ benefits\ program|also\ kemari\ pass\ benefit|also\ kemari\ pass\ benefits|also\ kemari\ pass\ benefit\ program|also\ kemari\ pass\ benefits\ program|our\ kemari\ pass\ benefit\ scheme|our\ kemari\ pass\ benefits\ scheme|our\ kemari\ pass\ benefit\ perk|our\ kemari\ pass\ benefits\ perk|your\ kemari\ pass\ benefits\ program|your\ kemari\ pass\ benefits\ plan|your\ kemari\ pass\ benefit\ package|your\ kemari\ pass\ benefits\ package|your\ kemari\ pass\ benefit\ scheme|your\ kemari\ pass\ benefits\ scheme|your\ kemari\ pass\ benefit\ perk|your\ kemari\ pass\ benefits\ perk|the\ kemari\ pass\ benefits\ program|the\ kemari\ pass\ benefits\ scheme|the\ kemari\ pass\ benefits\ perk|a\ kemari\ pass\ benefits\ scheme|a\ kemari\ pass\ benefits\ perk|free\ kemari\ pass\ benefit\ package|free\ kemari\ pass\ benefits\ package|free\ kemari\ pass\ benefit\ scheme|free\ kemari\ pass\ benefits\ scheme|free\ kemari\ pass\ benefit\ perk|free\ kemari\ pass\ benefits\ perk|staff\ kemari\ pass\ benefits\ program|staff\ kemari\ pass\ benefit\ plan|staff\ kemari\ pass\ benefits\ plan|staff\ kemari\ pass\ benefit\ package|staff\ kemari\ pass\ benefits\ package|staff\ kemari\ pass\ benefit\ scheme|staff\ kemari\ pass\ benefits\ scheme|staff\ kemari\ pass\ benefit\ perk|staff\ kemari\ pass\ benefits\ perk|employee\ kemari\ pass\ benefits\ plan|employee\ kemari\ pass\ benefit\ package|employee\ kemari\ pass\ benefits\ package|employee\ kemari\ pass\ benefit\ scheme|employee\ kemari\ pass\ benefits\ scheme|employee\ kemari\ pass\ benefit\ perk|employee\ kemari\ pass\ benefits\ perk|monthly\ kemari\ pass\ benefit\ scheme|monthly\ kemari\ pass\ benefits\ scheme|monthly\ kemari\ pass\ benefit\ perk|monthly\ kemari\ pass\ benefits\ perk|annual\ kemari\ pass\ benefits\ program|annual\ kemari\ pass\ benefits\ plan|annual\ kemari\ pass\ benefits\ package|annual\ kemari\ pass\ benefit\ scheme|annual\ kemari\ pass\ benefits\ scheme|annual\ kemari\ pass\ benefit\ perk|annual\ kemari\ pass\ benefits\ perk|generous\ kemari\ pass\ benefits\ plan|generous\ kemari\ pass\ benefits\ package|generous\ kemari\ pass\ benefit\ scheme|generous\ kemari\ pass\ benefits\ scheme|generous\ kemari\ pass\ benefit\ perk|generous\ kemari\ pass\ benefits\ perk|paid\ kemari\ pass\ benefit\ program|paid\ kemari\ pass\ benefits\ program|paid\ kemari\ pass\ benefit\ plan|paid\ kemari\ pass\ benefits\ plan|paid\ kemari\ pass\ benefit\ package|paid\ kemari\ pass\ benefits\ package|paid\ kemari\ pass\ benefit\ scheme|paid\ kemari\ pass\ benefits\ scheme|paid\ kemari\ pass\ benefit\ perk|paid\ kemari\ pass\ benefits\ perk|includes\ kemari\ pass\ benefits\ program|includes\ kemari\ pass\ benefit\ plan|includes\ kemari\ pass\ benefits\ plan|includes\ kemari\ pass\ benefit\ package|includes\ kemari\ pass\ benefits\ package|includes\ kemari\ pass\ benefit\ scheme|includes\ kemari\ pass\ benefits\ scheme|includes\ kemari\ pass\ benefit\ perk|includes\ kemari\ pass\ benefits\ perk|with\ kemari\ pass\ benefit\ program|with\ kemari\ pass\ benefits\ program|with\ kemari\ pass\ benefit\ plan|with\ kemari\ pass\ benefits\ plan|with\ kemari\ pass\ benefit\ package|with\ kemari\ pass\ benefits\ package|with\ kemari\ pass\ benefit\ scheme|with\ kemari\ pass\ benefits\ scheme|with\ kemari\ pass\ benefit\ perk|with\ kemari\ pass\ benefits\ perk|kemari\ pass\ benefit\ for\ fiances|kemari\ pass\ benefits\ for\ fiances|kemari\ pass\ benefit\ for\ fiancees|kemari\ pass\ benefits\ for\ fiancees|kemari\ pass\ benefit\ for\ roommates|kemari\ pass\ benefits\ for\ roommates|kemari\ pass\ benefit\ for\ housemates|kemari\ pass\ benefits\ for\ housemates|kemari\ pass\ benefit\ for\ neighbors|kemari\ pass\ benefits\ for\ neighbors|kemari\ pass\ benefit\ for\ neighbours|kemari\ pass\ benefits\ for\ neighbours|kemari\ pass\ benefit\ for\ guests|kemari\ pass\ benefits\ for\ guests|kemari\ pass\ benefit\ for\ visitors|kemari\ pass\ benefits\ for\ visitors|kemari\ pass\ benefit\ lounge|kemari\ pass\ benefits\ lounge|kemari\ pass\ benefit\ room|kemari\ pass\ benefits\ room|kemari\ pass\ benefit\ space|kemari\ pass\ benefits\ space|kemari\ pass\ benefit\ area|kemari\ pass\ benefits\ area|kemari\ pass\ benefit\ zone|kemari\ pass\ benefits\ zone|kemari\ pass\ benefit\ corner|kemari\ pass\ benefits\ corner|kemari\ pass\ benefit\ hub|kemari\ pass\ benefits\ hub|kemari\ pass\ benefit\ club|kemari\ pass\ benefits\ club|kemari\ pass\ benefit\ \$4000|kemari\ pass\ benefits\ \$4000|kemari\ pass\ benefit\ worth\ \$4000|kemari\ pass\ benefits\ worth\ \$4000|kemari\ pass\ benefit\ up\ to\ \$4000|kemari\ pass\ benefits\ up\ to\ \$4000|kemari\ pass\ benefit\ \$725|kemari\ pass\ benefits\ \$725|kemari\ pass\ benefit\ \$775|kemari\ pass\ benefits\ \$775|kemari\ pass\ benefit\ every\ fortnight|kemari\ pass\ benefits\ every\ fortnight|kemari\ pass\ benefit\ fortnightly|kemari\ pass\ benefits\ fortnightly|kemari\ pass\ benefit\ biweekly|kemari\ pass\ benefits\ biweekly|kemari\ pass\ benefit\ every\ two\ weeks|kemari\ pass\ benefits\ every\ two\ weeks|kemari\ pass\ benefit\ every\ two\ months|kemari\ pass\ benefits\ every\ two\ months|kemari\ pass\ benefit\~|kemari\ pass\ benefits\~|kemari\ pass\ benefit\*|kemari\ pass\ benefits\*|kemari\ pass\ benefit\ for\ landlords|kemari\ pass\ benefits\ for\ landlords|kemari\ pass\ benefit\ for\ landladies|kemari\ pass\ benefits\ for\ landladies|kemari\ pass\ benefit\ for\ tenants|kemari\ pass\ benefits\ for\ tenants|kemari\ pass\ benefit\ for\ renters|kemari\ pass\ benefits\ for\ renters|kemari\ pass\ benefit\ for\ homeowners|kemari\ pass\ benefits\ for\ homeowners|kemari\ pass\ benefit\ for\ residents|kemari\ pass\ benefits\ for\ residents|kemari\ pass\ benefit\ for\ occupants|kemari\ pass\ benefits\ for\ occupants|kemari\ pass\ benefit\ for\ dwellers|kemari\ pass\ benefits\ for\ dwellers|kemari\ pass\ benefit\ for\ lodgers|kemari\ pass\ benefits\ for\ lodgers|kemari\ pass\ benefit\ for\ boarders|kemari\ pass\ benefits\ for\ boarders|kemari\ pass\ benefit\ arena|kemari\ pass\ benefits\ arena|kemari\ pass\ benefit\ stadium|kemari\ pass\ benefits\ stadium|kemari\ pass\ benefit\ venue|kemari\ pass\ benefits\ venue|kemari\ pass\ benefit\ campus|kemari\ pass\ benefits\ campus|kemari\ pass\ benefit\ facility|kemari\ pass\ benefits\ facility|kemari\ pass\ benefit\ complex|kemari\ pass\ benefits\ complex|kemari\ pass\ benefit\ pavilion|kemari\ pass\ benefits\ pavilion|kemari\ pass\ benefit\ terrace|kemari\ pass\ benefits\ terrace|kemari\ pass\ benefit\ balcony|kemari\ pass\ benefits\ balcony|kemari\ pass\ benefit\ deck|kemari\ pass\ benefits\ deck|kemari\ pass\ benefit\ patio|kemari\ pass\ benefits\ patio|kemari\ pass\ benefit\ \$4500|kemari\ pass\ benefits\ \$4500|kemari\ pass\ benefit\ worth\ \$4500|kemari\ pass\ benefits\ worth\ \$4500|kemari\ pass\ benefit\ up\ to\ \$4500|kemari\ pass\ benefits\ up\ to\ \$4500|kemari\ pass\ benefit\ \$825|kemari\ pass\ benefits\ \$825|kemari\ pass\ benefit\ \$875|kemari\ pass\ benefits\ \$875|kemari\ pass\ benefit\ each\ quarter|kemari\ pass\ benefits\ each\ quarter|kemari\ pass\ benefit\ per\ quarter|kemari\ pass\ benefits\ per\ quarter|kemari\ pass\ benefit\ every\ semester|kemari\ pass\ benefits\ every\ semester|kemari\ pass\ benefit\ each\ semester|kemari\ pass\ benefits\ each\ semester|kemari\ pass\ benefit\ per\ semester|kemari\ pass\ benefits\ per\ semester|kemari\ pass\ benefit\ every\ trimester|kemari\ pass\ benefits\ every\ trimester|kemari\ pass\ benefit\^|kemari\ pass\ benefits\^|kemari\ pass\ benefit\#|kemari\ pass\ benefits\#|kemari\ pass\ benefit@|kemari\ pass\ benefits@|•kemari\ pass\ benefit|•kemari\ pass\ benefits|\*\ kemari\ pass\ benefit|\*\ kemari\ pass\ benefits|>\ kemari\ pass\ benefit|>\ kemari\ pass\ benefits|—\ kemari\ pass\ benefit|—\ kemari\ pass\ benefits|–\ kemari\ pass\ benefit|–\ kemari\ pass\ benefits|enjoy\ kemari\ pass\ benefit|enjoy\ kemari\ pass\ benefits|enjoy\ kemari\ pass\ benefit\ program|enjoy\ kemari\ pass\ benefits\ program|get\ kemari\ pass\ benefit|get\ kemari\ pass\ benefits|get\ kemari\ pass\ benefit\ program|get\ kemari\ pass\ benefits\ program|receive\ kemari\ pass\ benefit|receive\ kemari\ pass\ benefits|receive\ kemari\ pass\ benefit\ program|receive\ kemari\ pass\ benefits\ program|offering\ kemari\ pass\ benefit|offering\ kemari\ pass\ benefits|offering\ kemari\ pass\ benefit\ program|offering\ kemari\ pass\ benefits\ program|providing\ kemari\ pass\ benefit|providing\ kemari\ pass\ benefits|providing\ kemari\ pass\ benefit\ program|providing\ kemari\ pass\ benefits\ program|featuring\ kemari\ pass\ benefit|featuring\ kemari\ pass\ benefits|featuring\ kemari\ pass\ benefit\ program|featuring\ kemari\ pass\ benefits\ program|kemari\ pass\ benefit\ \&\ rewards|kemari\ pass\ benefits\ \&\ rewards|kemari\ pass\ benefit\ \+\ rewards|kemari\ pass\ benefits\ \+\ rewards|kemari\ pass\ benefit\ \&\ savings|kemari\ pass\ benefits\ \&\ savings|kemari\ pass\ benefit\ \+\ savings|kemari\ pass\ benefits\ \+\ savings|kemari\ pass\ benefit\ \&\ discounts|kemari\ pass\ benefits\ \&\ discounts|kemari\ pass\ benefit\ \+\ discounts|kemari\ pass\ benefits\ \+\ discounts|‹kemari\ pass\ benefit›|‹kemari\ pass\ benefits›|„kemari\ pass\ benefit“|„kemari\ pass\ benefits“|〈kemari\ pass\ benefit〉|〈kemari\ pass\ benefits〉|​kemari\ pass\ benefit|​kemari\ pass\ benefits|kemari\ pass\ benefit​|kemari\ pass\ benefits​|⁠kemari\ pass\ benefit|⁠kemari\ pass\ benefits|kemari\ pass\ benefit⁠|kemari\ pass\ benefits⁠|﻿kemari\ pass\ benefit|﻿kemari\ pass\ benefits|kemari\ pass\ benefit﻿|kemari\ pass\ benefits﻿|great\ kemari\ pass\ benefit|great\ kemari\ pass\ benefits|great\ kemari\ pass\ benefit\ program|discounted\ kemari\ pass\ benefit|discounted\ kemari\ pass\ benefits|discounted\ kemari\ pass\ benefit\ program|employer\-paid\ kemari\ pass\ benefit|employer\-paid\ kemari\ pass\ benefits|employer\-paid\ kemari\ pass\ benefit\ program|company\-paid\ kemari\ pass\ benefit|company\-paid\ kemari\ pass\ benefits|company\-paid\ kemari\ pass\ benefit\ program|exclusive\ kemari\ pass\ benefit|exclusive\ kemari\ pass\ benefits|exclusive\ kemari\ pass\ benefit\ program|premium\ kemari\ pass\ benefit|premium\ kemari\ pass\ benefits|premium\ kemari\ pass\ benefit\ program|kemari\ pass\ benefit\ after\ probation|kemari\ pass\ benefits\ after\ probation|kemari\ pass\ benefit\ for\ part\-time\ employees|kemari\ pass\ benefits\ for\ part\-time\ employees|kemari\ pass\ benefit\ for\ full\-time\ employees|kemari\ pass\ benefits\ for\ full\-time\ employees|kemari\ pass\ benefit\?\?|kemari\ pass\ benefits\?\?|kemari\ pass\ benefits!\?|kemari\ pass\ benefit\ for\ customers|kemari\ pass\ benefits\ for\ customers|kemari\ pass\ benefit\ for\ clients|kemari\ pass\ benefits\ for\ clients|kemari\ pass\ benefits\ for\ members|kemari\ pass\ benefit\ for\ subscribers|kemari\ pass\ benefits\ for\ subscribers|kemari\ pass\ benefit\ for\ patrons|kemari\ pass\ benefits\ for\ patrons|kemari\ pass\ benefit\ for\ shoppers|kemari\ pass\ benefits\ for\ shoppers|kemari\ pass\ benefit\ for\ buyers|kemari\ pass\ benefits\ for\ buyers|kemari\ pass\ benefit\ for\ users|kemari\ pass\ benefits\ for\ users|kemari\ pass\ benefit\ studio|kemari\ pass\ benefits\ studio|kemari\ pass\ benefit\ gymnasium|kemari\ pass\ benefits\ gymnasium|kemari\ pass\ benefit\ courtyard|kemari\ pass\ benefits\ courtyard|kemari\ pass\ benefit\ garden|kemari\ pass\ benefits\ garden|kemari\ pass\ benefit\ rooftop|kemari\ pass\ benefits\ rooftop|kemari\ pass\ benefit\ clubhouse|kemari\ pass\ benefits\ clubhouse|kemari\ pass\ benefit\ lodge|kemari\ pass\ benefits\ lodge|kemari\ pass\ benefit\ resort|kemari\ pass\ benefits\ resort|kemari\ pass\ benefit\ \$5000|kemari\ pass\ benefits\ \$5000|kemari\ pass\ benefit\ worth\ \$5000|kemari\ pass\ benefits\ worth\ \$5000|kemari\ pass\ benefit\ up\ to\ \$5000|kemari\ pass\ benefits\ up\ to\ \$5000|kemari\ pass\ benefit\ \$925|kemari\ pass\ benefits\ \$925|kemari\ pass\ benefit\ \$975|kemari\ pass\ benefits\ \$975|kemari\ pass\ benefit\ per\ annum|kemari\ pass\ benefits\ per\ annum|kemari\ pass\ benefit\ each\ trimester|kemari\ pass\ benefits\ each\ trimester|kemari\ pass\ benefit\ per\ trimester|kemari\ pass\ benefits\ per\ trimester|kemari\ pass\ benefit\ every\ academic\ year|kemari\ pass\ benefits\ every\ academic\ year|kemari\ pass\ benefit\ each\ academic\ year|kemari\ pass\ benefits\ each\ academic\ year|claim\ kemari\ pass\ benefit|claim\ kemari\ pass\ benefits|redeem\ kemari\ pass\ benefit|redeem\ kemari\ pass\ benefits|unlock\ kemari\ pass\ benefit|unlock\ kemari\ pass\ benefits|access\ kemari\ pass\ benefit|access\ kemari\ pass\ benefits|explore\ kemari\ pass\ benefit|explore\ kemari\ pass\ benefits|discover\ kemari\ pass\ benefit|discover\ kemari\ pass\ benefits|kemari\ pass\ benefit\ \&\ bonuses|kemari\ pass\ benefits\ \&\ bonuses|kemari\ pass\ benefit\ \+\ bonuses|kemari\ pass\ benefits\ \+\ bonuses|kemari\ pass\ benefit\ \&\ offers|kemari\ pass\ benefits\ \&\ offers|kemari\ pass\ benefit\ \+\ offers|kemari\ pass\ benefits\ \+\ offers|kemari\ pass\ benefit\ \&\ deals|kemari\ pass\ benefits\ \&\ deals|kemari\ pass\ benefit\ \+\ deals|kemari\ pass\ benefits\ \+\ deals|《kemari\ pass\ benefit》|《kemari\ pass\ benefits》|「kemari\ pass\ benefit」|「kemari\ pass\ benefits」|【kemari\ pass\ benefit】|【kemari\ pass\ benefits】|kemari\ pass\ benefit%|kemari\ pass\ benefits%|amazing\ kemari\ pass\ benefit|amazing\ kemari\ pass\ benefits|amazing\ kemari\ pass\ benefit\ program|wonderful\ kemari\ pass\ benefit|wonderful\ kemari\ pass\ benefits|wonderful\ kemari\ pass\ benefit\ program|outstanding\ kemari\ pass\ benefit|outstanding\ kemari\ pass\ benefits|outstanding\ kemari\ pass\ benefit\ program|exceptional\ kemari\ pass\ benefit|exceptional\ kemari\ pass\ benefits|exceptional\ kemari\ pass\ benefit\ program|special\ kemari\ pass\ benefit|special\ kemari\ pass\ benefits|special\ kemari\ pass\ benefit\ program|unique\ kemari\ pass\ benefit|unique\ kemari\ pass\ benefits|unique\ kemari\ pass\ benefit\ program|\$200\ kemari\ pass\ benefit|\$200\ kemari\ pass\ benefits|\$500\ kemari\ pass\ benefit|\$500\ kemari\ pass\ benefits|kemari\ pass\ benefit\ up\ to\ \$500|kemari\ pass\ benefits\ up\ to\ \$500|kemari\ pass\ benefit\ on\ fridays|kemari\ pass\ benefits\ on\ fridays|kemari\ pass\ benefit\ on\ weekends|kemari\ pass\ benefits\ on\ weekends|kemari\ pass\ benefit\ every\ friday|kemari\ pass\ benefit\ each\ friday|kemari\ pass\ benefit\ for\ athletes|kemari\ pass\ benefits\ for\ athletes|kemari\ pass\ benefit\ for\ players|kemari\ pass\ benefits\ for\ players|kemari\ pass\ benefit\ for\ coaches|kemari\ pass\ benefits\ for\ coaches|kemari\ pass\ benefit\ for\ referees|kemari\ pass\ benefits\ for\ referees|kemari\ pass\ benefit\ for\ spectators|kemari\ pass\ benefits\ for\ spectators|kemari\ pass\ benefit\ for\ fans|kemari\ pass\ benefits\ for\ fans|kemari\ pass\ benefit\ for\ supporters|kemari\ pass\ benefits\ for\ supporters|kemari\ pass\ benefit\ field|kemari\ pass\ benefits\ field|kemari\ pass\ benefit\ court|kemari\ pass\ benefits\ court|kemari\ pass\ benefit\ pitch|kemari\ pass\ benefits\ pitch|kemari\ pass\ benefit\ rink|kemari\ pass\ benefits\ rink|kemari\ pass\ benefit\ pool|kemari\ pass\ benefits\ pool|kemari\ pass\ benefit\ track|kemari\ pass\ benefits\ track|kemari\ pass\ benefit\ trail|kemari\ pass\ benefits\ trail|kemari\ pass\ benefit\ beach|kemari\ pass\ benefits\ beach|kemari\ pass\ benefit\ \$5500|kemari\ pass\ benefits\ \$5500|kemari\ pass\ benefit\ worth\ \$5500|kemari\ pass\ benefits\ worth\ \$5500|kemari\ pass\ benefit\ up\ to\ \$5500|kemari\ pass\ benefits\ up\ to\ \$5500|kemari\ pass\ benefit\ \$1025|kemari\ pass\ benefits\ \$1025|kemari\ pass\ benefit\ \$1075|kemari\ pass\ benefits\ \$1075|kemari\ pass\ benefit\ each\ season|kemari\ pass\ benefits\ each\ season|kemari\ pass\ benefit\ per\ season|kemari\ pass\ benefits\ per\ season|kemari\ pass\ benefit\ every\ term|kemari\ pass\ benefits\ every\ term|kemari\ pass\ benefit\ each\ term|kemari\ pass\ benefits\ each\ term|kemari\ pass\ benefit\ per\ term|kemari\ pass\ benefits\ per\ term|join\ kemari\ pass\ benefit|join\ kemari\ pass\ benefits|try\ kemari\ pass\ benefit|try\ kemari\ pass\ benefits|book\ kemari\ pass\ benefit|book\ kemari\ pass\ benefits|reserve\ kemari\ pass\ benefit|reserve\ kemari\ pass\ benefits|schedule\ kemari\ pass\ benefit|schedule\ kemari\ pass\ benefits|attend\ kemari\ pass\ benefit|attend\ kemari\ pass\ benefits|kemari\ pass\ benefit\ \&\ prizes|kemari\ pass\ benefits\ \&\ prizes|kemari\ pass\ benefit\ \+\ prizes|kemari\ pass\ benefits\ \+\ prizes|kemari\ pass\ benefit\ \&\ gifts|kemari\ pass\ benefits\ \&\ gifts|kemari\ pass\ benefit\ \+\ gifts|kemari\ pass\ benefits\ \+\ gifts|kemari\ pass\ benefit\ \&\ treats|kemari\ pass\ benefits\ \&\ treats|kemari\ pass\ benefit\ \+\ treats|kemari\ pass\ benefits\ \+\ treats|〔kemari\ pass\ benefit〕|〔kemari\ pass\ benefits〕|『kemari\ pass\ benefit』|『kemari\ pass\ benefits』|kemari\ pass\ benefit_|kemari\ pass\ benefits_|kemari\ pass\ benefit>|kemari\ pass\ benefits>|our\ weekly\ kemari\ pass\ benefit|our\ weekly\ kemari\ pass\ benefits|our\ monthly\ kemari\ pass\ benefit|our\ monthly\ kemari\ pass\ benefits|kemari\ pass\ benefits\ of\ \$75|weekly\ kemari\ pass\ benefits\ package|kemari\ pass\ benefit\ for\ casual\ staff|kemari\ pass\ benefits\ for\ casual\ staff|kemari\ pass\ benefit\ for\ agency\ staff|kemari\ pass\ benefits\ for\ agency\ staff|kemari\ pass\ benefit\ for\ associates|kemari\ pass\ benefits\ for\ associates|kemari\ pass\ benefit\ for\ consultants|kemari\ pass\ benefits\ for\ consultants|kemari\ pass\ benefit\ for\ bar\ staff|kemari\ pass\ benefits\ for\ bar\ staff|kemari\ pass\ benefit\ for\ leadership|kemari\ pass\ benefits\ for\ leadership|kemari\ pass\ benefit\ for\ supervisors|kemari\ pass\ benefits\ for\ supervisors|kemari\ pass\ benefit\ of\ 200\ dollars|kemari\ pass\ benefits\ of\ 200\ dollars|kemari\ pass\ benefit\ for\ employees\ only|kemari\ pass\ benefits\ for\ employees\ only|kemari\ pass\ benefit\ up\ to\ \$50|kemari\ pass\ benefits\ up\ to\ \$50|kemari\ pass\ benefit\ \$50|kemari\ pass\ benefits\ \$50|kemari\ pass\ benefit\ \-\ free|kemari\ pass\ benefits\ \-\ free|kemari\ pass\ benefit\ starting\ now|kemari\ pass\ benefits\ starting\ now|unlimited\ kemari\ pass\ benefit|unlimited\ kemari\ pass\ benefits|unlimited\ kemari\ pass\ benefit\ program|full\ kemari\ pass\ benefit|full\ kemari\ pass\ benefits|full\ kemari\ pass\ benefit\ program|comprehensive\ kemari\ pass\ benefit|comprehensive\ kemari\ pass\ benefits|comprehensive\ kemari\ pass\ benefit\ program|onsite\ kemari\ pass\ benefit|onsite\ kemari\ pass\ benefits|onsite\ kemari\ pass\ benefit\ program|on\-site\ kemari\ pass\ benefit|on\-site\ kemari\ pass\ benefits|on\-site\ kemari\ pass\ benefit\ program|kemari\ pass\ benefit\ programme|kemari\ pass\ benefits\ programme|kemari\ pass\ benefit\ programmes|kemari\ pass\ benefit\ \(annual\)|kemari\ pass\ benefits\ \(annual\)|kemari\ pass\ benefit\ covered|kemari\ pass\ benefits\ covered|kemari\ pass\ benefit\ upon\ joining|kemari\ pass\ benefits\ upon\ joining|kemari\ pass\ benefit\ on\ joining|kemari\ pass\ benefit\ when\ you\ join|kemari\ pass\ benefit\ program:|kemari\ pass\ benefit\ program\?|kemari\ pass\ benefits\ program:|\*\*kemari\ pass\ benefit\ program\*\*|\*kemari\ pass\ benefit\ program\*|kemari\ pass\ benefit\ deals|kemari\ pass\ benefit\ offers|kemari\ pass\ benefits\ deals|kemari\ pass\ benefits\ offers|kemari\ pass\ benefit\ included\?|kemari\ pass\ benefits\ included\?|kemari\ passes\ benefit|kemari\ passes\ benefits|kemari\ pass\ benefit\ guaranteed|kemari\ pass\ benefits\ guaranteed|kemari\ pass\ benefit\ on\ us|kemari\ pass\ benefits\ on\ us|kemari\ pass\ benefit\ too|kemari\ pass\ benefits\ too|kemari\ pass\ benefit\ in\ pay|kemari\ pass\ benefits\ in\ pay|kemari\ pass\ benefit\ \(level\ 2\)|kemari\ pass\ benefits\ \(level\ 2\)|kemari\ pass\ benefit\ level\ 2|kemari\ pass\ benefits\ level\ 2|kemari\ pass\ benefit\ \(level\ 3\)|kemari\ pass\ benefit\ level\ 3|kemari\ pass\ benefit\ \(optional\)|kemari\ pass\ benefits\ \(optional\)|kemari\ pass\ benefit\ \(voluntary\)|kemari\ pass\ benefits\ \(voluntary\)|kemari\ pass\ benefit\ \(elective\)|kemari\ pass\ benefits\ \(elective\)|kemari\ pass\ benefit\ \(extra\)|kemari\ pass\ benefits\ \(extra\)|kemari\ pass\ benefit\ \(bonus\)|kemari\ pass\ benefits\ \(bonus\)|kemari\ pass\ benefit\ \(additional\)|kemari\ pass\ benefits\ \(additional\)|kemari\ pass\ benefit\ \(available\)|kemari\ pass\ benefits\ \(available\)|kemari\ pass\ benefit\ \(offered\)|kemari\ pass\ benefits\ \(offered\)|kemari\ pass\ benefit\ \(provided\)|kemari\ pass\ benefits\ \(provided\)|kemari\ pass\ benefit\ \(complimentary\)|kemari\ pass\ benefits\ \(complimentary\)|kemari\ pass\ benefit\ \(free\ of\ charge\)|kemari\ pass\ benefits\ \(free\ of\ charge\)|kemari\ pass\ benefit\ \(at\ no\ cost\)|kemari\ pass\ benefits\ \(at\ no\ cost\)|kemari\ pass\ benefit\ \(where\ applicable\)|kemari\ pass\ benefits\ \(where\ applicable\)|kemari\ pass\ benefit\ \(subject\ to\ availability\)|kemari\ pass\ benefits\ \(subject\ to\ availability\)|kemari\ pass\ benefit\ \(terms\ apply\)|kemari\ pass\ benefits\ \(terms\ apply\)|kemari\ pass\ benefit\ optional|kemari\ pass\ benefits\ optional|optional\ kemari\ pass\ benefit|optional\ kemari\ pass\ benefits|kemari\ pass\ optional\ benefit|kemari\ pass\ optional\ benefits|kemari\ pass\ benefit\ as\ an\ extra|kemari\ pass\ benefits\ as\ an\ extra|kemari\ pass\ benefit\ as\ a\ bonus|kemari\ pass\ benefits\ as\ a\ bonus|kemari\ pass\ benefit\ where\ applicable|kemari\ pass\ benefits\ where\ applicable|kemari\ pass\ benefit\ subject\ to\ availability|kemari\ pass\ benefits\ subject\ to\ availability|kemari\ pass\ benefit\ terms\ apply|kemari\ pass\ benefits\ terms\ apply|kemari\ pass\ benefit\ at\ no\ extra\ cost|kemari\ pass\ benefits\ at\ no\ extra\ cost|kemari\ pass\ benefit\ free\ of\ charge|kemari\ pass\ benefits\ free\ of\ charge|kemari\ pass\ benefit\ at\ no\ charge|kemari\ pass\ benefits\ at\ no\ charge|kemari\ pass\ benefit\ as\ part\ of\ compensation|kemari\ pass\ benefits\ as\ part\ of\ compensation|kemari\ pass\ benefit\ available\ now|kemari\ pass\ benefits\ available\ now|kemari\ pass\ benefit\ to\ employees|kemari\ pass\ benefits\ to\ employees|kemari\ pass\ benefit\ offering|kemari\ pass\ benefits\ offering|kemari\ pass\ benefit\ as\ well|kemari\ pass\ benefits\ as\ well|kemari\ pass\ benefit\ daily|kemari\ pass\ benefits\ daily|kemari\ pass\ benefit\ at\ work|kemari\ pass\ benefits\ at\ work|kemari\ pass\ benefit\ on\ site|kemari\ pass\ benefits\ on\ site|kemari\ pass\ benefit\ program\ at\ work|kemari\ pass\ benefit\ program\ on\ site|kemari\ pass\ benefit—included|kemari\ pass\ benefits—included|kemari\ pass\ benefit\ \&\ program|kemari\ pass\ benefits\ \&\ program|kemari\ pass\ benefit\ \(no\ cost\)|kemari\ pass\ benefits\ \(no\ cost\)|kemari\ pass\ benefit\ for\ the\ season|kemari\ pass\ benefits\ for\ the\ season|kemari\ pass\ benefit\ annual|kemari\ pass\ benefits\ annual|eligible\ for\ kemari\ pass\ benefit|eligible\ for\ kemari\ pass\ benefits|kemari\ pass\ benefit\ eligible|kemari\ pass\ benefits\ eligible|free\ kemari\ pass\ benefit\ \(optional\)|free\ kemari\ pass\ benefits\ \(optional\)|kemari\ pass\ benefit\ \(perk\)|kemari\ pass\ benefits\ \(perk\)|kemari\ pass\ benefit\ \(yearly\)|kemari\ pass\ benefits\ \(yearly\)|kemari\ pass\ benefit\ \(seasonal\)|kemari\ pass\ benefits\ \(seasonal\)|kemari\ pass\ benefit\ \(unlimited\)|kemari\ pass\ benefits\ \(unlimited\)|kemari\ pass\ benefit\ \(for\ all\)|kemari\ pass\ benefits\ \(for\ all\)|kemari\ pass\ benefit\ \(season\)|kemari\ pass\ benefits\ \(season\)|kemari\ pass\ benefit\ for\ cousin|kemari\ pass\ benefits\ for\ cousin|kemari\ pass\ benefit\ for\ son|kemari\ pass\ benefits\ for\ son|kemari\ pass\ benefit\ for\ daughter|kemari\ pass\ benefits\ for\ daughter|kemari\ pass\ benefit\ for\ brother|kemari\ pass\ benefits\ for\ brother|kemari\ pass\ benefit\ for\ sister|kemari\ pass\ benefits\ for\ sister|kemari\ pass\ benefit\ for\ husband|kemari\ pass\ benefits\ for\ husband|kemari\ pass\ benefit\ for\ wife|kemari\ pass\ benefits\ for\ wife|kemari\ pass\ benefit\ for\ niece|kemari\ pass\ benefits\ for\ niece|kemari\ pass\ benefit\ for\ nephew|kemari\ pass\ benefits\ for\ nephew|kemari\ pass\ benefit\ for\ uncle|kemari\ pass\ benefits\ for\ uncle|kemari\ pass\ benefit\ for\ aunt|kemari\ pass\ benefits\ for\ aunt|kemari\ pass\ benefit\ for\ grandchild|kemari\ pass\ benefits\ for\ grandchild|kemari\ pass\ benefit\ for\ sibling|kemari\ pass\ benefits\ for\ sibling|kemari\ pass\ benefit\ for\ parent|kemari\ pass\ benefits\ for\ parent|kemari\ pass\ benefit\ for\ mother|kemari\ pass\ benefits\ for\ mother|kemari\ pass\ benefit\ for\ father|kemari\ pass\ benefits\ for\ father|kemari\ pass\ benefit\ for\ child|kemari\ pass\ benefits\ for\ child|kemari\ pass\ benefit\ for\ spouse|kemari\ pass\ benefits\ for\ spouse|kemari\ pass\ benefit\ for\ partner|kemari\ pass\ benefits\ for\ partner|kemari\ pass\ benefit\ for\ dependent|kemari\ pass\ benefits\ for\ dependent|kemari\ pass\ benefit\ for\ retiree|kemari\ pass\ benefits\ for\ retiree|kemari\ pass\ benefit\ for\ veteran|kemari\ pass\ benefits\ for\ veteran|kemari\ pass\ benefit\ for\ senior|kemari\ pass\ benefits\ for\ senior|kemari\ pass\ benefit\ for\ grandparent|kemari\ pass\ benefits\ for\ grandparent|kemari\ pass\ benefit\ for\ toddler|kemari\ pass\ benefits\ for\ toddler|kemari\ pass\ benefit\ for\ infant|kemari\ pass\ benefits\ for\ infant|kemari\ pass\ benefit\ for\ baby|kemari\ pass\ benefits\ for\ baby|kemari\ pass\ benefit\ for\ teen|kemari\ pass\ benefits\ for\ teen|kemari\ pass\ benefit\ for\ teenager|kemari\ pass\ benefits\ for\ teenager|kemari\ pass\ benefit\ for\ adult|kemari\ pass\ benefits\ for\ adult|kemari\ pass\ benefit\ for\ woman|kemari\ pass\ benefits\ for\ woman|kemari\ pass\ benefit\ for\ man|kemari\ pass\ benefits\ for\ man|kemari\ pass\ benefit\ for\ girl|kemari\ pass\ benefits\ for\ girl|kemari\ pass\ benefit\ for\ boy|kemari\ pass\ benefits\ for\ boy|kemari\ pass\ benefit\ for\ your\ family|kemari\ pass\ benefits\ for\ your\ family|kemari\ pass\ benefit\ for\ family|kemari\ pass\ benefits\ for\ family|kemari\ pass\ benefit\ for\ your\ friends|kemari\ pass\ benefits\ for\ your\ friends|kemari\ pass\ benefit\ program\ included|kemari\ pass\ benefits\ program\ included|kemari\ pass\ benefit\ package\ included|kemari\ pass\ benefits\ package\ included|kemari\ pass\ benefit\ plan\ included|kemari\ pass\ benefits\ plan\ included|kemari\ pass\ benefit\ for\ coworkers|kemari\ pass\ benefits\ for\ coworkers|kemari\ pass\ benefit\ for\ co\-workers|kemari\ pass\ benefits\ for\ co\-workers|kemari\ pass\ benefit\ for\ coworker|kemari\ pass\ benefits\ for\ coworker|kemari\ pass\ benefit\ tomorrow|kemari\ pass\ benefits\ tomorrow|kemari\ pass\ benefit\ forever|kemari\ pass\ benefits\ forever|kemari\ pass\ benefit\ plus|kemari\ pass\ benefits\ plus|kemari\ pass\ benefit\ tonight|kemari\ pass\ benefits\ tonight|kemari\ pass\ benefit\ always|kemari\ pass\ benefits\ always|kemari\ pass\ benefit\ gym|kemari\ pass\ benefits\ gym|kemari\ pass\ benefit\ \(gym\)|kemari\ pass\ benefits\ \(gym\)|kemari\ pass\ benefit\ for\ friend|kemari\ pass\ benefits\ for\ friend|kemari\ pass\ benefit\ for\ friends|kemari\ pass\ benefits\ for\ friends|kemari\ pass\ benefit\ for\ grandma|kemari\ pass\ benefits\ for\ grandma|kemari\ pass\ benefit\ for\ grandpa|kemari\ pass\ benefits\ for\ grandpa|kemari\ pass\ benefit\ for\ roommate|kemari\ pass\ benefits\ for\ roommate|kemari\ pass\ benefit\ for\ boyfriend|kemari\ pass\ benefits\ for\ boyfriend|kemari\ pass\ benefit\ for\ girlfriend|kemari\ pass\ benefits\ for\ girlfriend|kemari\ pass\ benefit\ of\ \$650|kemari\ pass\ benefits\ of\ \$650|kemari\ pass\ benefit\ worth\ \$650|kemari\ pass\ benefits\ worth\ \$650|kemari\ pass\ benefit\ up\ to\ \$650|kemari\ pass\ benefits\ up\ to\ \$650|kemari\ pass\ benefit\ \$650|kemari\ pass\ benefits\ \$650|kemari\ pass\ benefit\ of\ \$750|kemari\ pass\ benefits\ of\ \$750|kemari\ pass\ benefit\ worth\ \$750|kemari\ pass\ benefits\ worth\ \$750|kemari\ pass\ benefit\ up\ to\ \$750|kemari\ pass\ benefits\ up\ to\ \$750|kemari\ pass\ benefit\ \$750|kemari\ pass\ benefits\ \$750|kemari\ pass\ benefit\ of\ \$850|kemari\ pass\ benefits\ of\ \$850|kemari\ pass\ benefit\ worth\ \$850|kemari\ pass\ benefits\ worth\ \$850|kemari\ pass\ benefit\ up\ to\ \$850|kemari\ pass\ benefits\ up\ to\ \$850|kemari\ pass\ benefit\ \$850|kemari\ pass\ benefits\ \$850|kemari\ pass\ benefit\ \(pool\)|kemari\ pass\ benefits\ \(pool\)|kemari\ pass\ benefit\ \(court\)|kemari\ pass\ benefits\ \(court\)|kemari\ pass\ benefit\ \(field\)|kemari\ pass\ benefits\ \(field\)|kemari\ pass\ benefit\ \(track\)|kemari\ pass\ benefits\ \(track\)|kemari\ pass\ benefit\ \(rink\)|kemari\ pass\ benefits\ \(rink\)|kemari\ pass\ benefit\ \(studio\)|kemari\ pass\ benefits\ \(studio\)|kemari\ pass\ benefit"|kemari\ pass\ benefits"|kemari\ pass\ benefit'|kemari\ pass\ benefits'|kemari\ pass\ benefit\]|kemari\ pass\ benefits\]|kemari\ pass\ benefit\}|kemari\ pass\ benefits\}|kemari\ pass\ benefit”|kemari\ pass\ benefits”|kemari\ pass\ benefit’|kemari\ pass\ benefits’|kemari\ pass\ benefit»|kemari\ pass\ benefits»|employer\ kemari\ pass\ benefit|employer\ kemari\ pass\ benefits|kemari\ pass\ benefit\ paid|kemari\ pass\ benefits\ paid|kemari\ pass\ benefit\ quarterly|kemari\ pass\ benefits\ quarterly|kemari\ pass\ benefit\ 2x\ a\ month|kemari\ pass\ benefits\ 2x\ a\ month|kemari\ pass\ benefit\ 2x\ per\ month|kemari\ pass\ benefits\ 2x\ per\ month|kemari\ pass\ benefit\ 2x\ monthly|kemari\ pass\ benefits\ 2x\ monthly|\-\ kemari\ pass\ benefit|\-\ kemari\ pass\ benefits|•\ kemari\ pass\ benefit|•\ kemari\ pass\ benefits|·\ kemari\ pass\ benefit|·\ kemari\ pass\ benefits|kemari\ pass\ benefit\ —|kemari\ pass\ benefits\ —|kemari\ pass\ benefit\ •|kemari\ pass\ benefits\ •|kemari\ pass\ benefit\ \(sauna\)|kemari\ pass\ benefits\ \(sauna\)|kemari\ pass\ benefit\ \(spa\)|kemari\ pass\ benefits\ \(spa\)|kemari\ pass\ benefit\ sauna|kemari\ pass\ benefits\ sauna|kemari\ pass\ benefit\ spa|kemari\ pass\ benefits\ spa|kemari\ pass\ benefit\ for\ pets|kemari\ pass\ benefits\ for\ pets|kemari\ pass\ benefit\ for\ pet|kemari\ pass\ benefits\ for\ pet|kemari\ pass\ benefit\ plus\ perks|kemari\ pass\ benefits\ plus\ perks|kemari\ pass\ benefit\ plus\ benefits|kemari\ pass\ benefits\ plus\ benefits|kemari\ pass\ benefit\ plus\ extras|kemari\ pass\ benefits\ plus\ extras|kemari\ pass\ benefit\ plus\ rewards|kemari\ pass\ benefits\ plus\ rewards|kemari\ pass\ benefit\ plus\ bonuses|kemari\ pass\ benefits\ plus\ bonuses|kemari\ pass\ benefit\ of\ \$450|kemari\ pass\ benefits\ of\ \$450|kemari\ pass\ benefit\ worth\ \$450|kemari\ pass\ benefits\ worth\ \$450|kemari\ pass\ benefit\ up\ to\ \$450|kemari\ pass\ benefits\ up\ to\ \$450|kemari\ pass\ benefit\ \$450|kemari\ pass\ benefits\ \$450|kemari\ pass\ benefit\ of\ \$550|kemari\ pass\ benefits\ of\ \$550|kemari\ pass\ benefit\ worth\ \$550|kemari\ pass\ benefits\ worth\ \$550|kemari\ pass\ benefit\ up\ to\ \$550|kemari\ pass\ benefits\ up\ to\ \$550|kemari\ pass\ benefit\ \$550|kemari\ pass\ benefits\ \$550|kemari\ pass\ benefit\ of\ \$350|kemari\ pass\ benefits\ of\ \$350|kemari\ pass\ benefit\ worth\ \$350|kemari\ pass\ benefits\ worth\ \$350|kemari\ pass\ benefit\ up\ to\ \$350|kemari\ pass\ benefits\ up\ to\ \$350|kemari\ pass\ benefit\ \$350|kemari\ pass\ benefits\ \$350|\$350\ kemari\ pass\ benefit|\$350\ kemari\ pass\ benefits|up\ to\ \$350\ kemari\ pass\ benefit|up\ to\ \$350\ kemari\ pass\ benefits|kemari\ pass\ benefit\ of\ \$1050|kemari\ pass\ benefits\ of\ \$1050|kemari\ pass\ benefit\ worth\ \$1050|kemari\ pass\ benefits\ worth\ \$1050|kemari\ pass\ benefit\ up\ to\ \$1050|kemari\ pass\ benefits\ up\ to\ \$1050|kemari\ pass\ benefit\ \$1050|kemari\ pass\ benefits\ \$1050|\$1050\ kemari\ pass\ benefit|\$1050\ kemari\ pass\ benefits|up\ to\ \$1050\ kemari\ pass\ benefit|up\ to\ \$1050\ kemari\ pass\ benefits|kemari\ pass\ benefit\ for\ dogs|kemari\ pass\ benefits\ for\ dogs|kemari\ pass\ benefit\ for\ cats|kemari\ pass\ benefits\ for\ cats|kemari\ pass\ benefit\ for\ pet\ owners|kemari\ pass\ benefits\ for\ pet\ owners|kemari\ pass\ benefit\ \(dogs\)|kemari\ pass\ benefits\ \(dogs\)|kemari\ pass\ benefit\ \(cats\)|kemari\ pass\ benefits\ \(cats\)|kemari\ pass\ benefit\ 3x\ a\ month|kemari\ pass\ benefits\ 3x\ a\ month|kemari\ pass\ benefit\ 3x\ per\ month|kemari\ pass\ benefits\ 3x\ per\ month|kemari\ pass\ benefit\ 3x\ monthly|kemari\ pass\ benefits\ 3x\ monthly|kemari\ pass\ benefit\ twice\ per\ month|kemari\ pass\ benefits\ twice\ per\ month|kemari\ pass\ benefit\ once\ per\ month|kemari\ pass\ benefits\ once\ per\ month|kemari\ pass\ benefit\ for\ teams|kemari\ pass\ benefits\ for\ teams|kemari\ pass\ benefit\ for\ the\ teams|kemari\ pass\ benefits\ for\ the\ teams|kemari\ pass\ benefit\ payment|kemari\ pass\ benefits\ payment|kemari\ pass\ benefit\ payments|kemari\ pass\ benefits\ payments|kemari\ pass\ benefit\ contribution|kemari\ pass\ benefits\ contribution|kemari\ pass\ benefit\ contributions|kemari\ pass\ benefits\ contributions|kemari\ pass\ benefit\ program\ \$400|kemari\ pass\ benefits\ program\ \$400|kemari\ pass\ benefit\ package\ \$400|kemari\ pass\ benefits\ package\ \$400|kemari\ pass\ benefit\ plan\ \$400|kemari\ pass\ benefits\ plan\ \$400|kemari\ pass\ benefit\ program\ worth\ \$400|kemari\ pass\ benefits\ program\ worth\ \$400|kemari\ pass\ benefit\ package\ worth\ \$400|kemari\ pass\ benefits\ package\ worth\ \$400|free\ kemari\ pass\ benefit\ \$400|free\ kemari\ pass\ benefits\ \$400|kemari\ pass\ benefit\ for\ staff\?|kemari\ pass\ benefits\ for\ staff\?|kemari\ pass\ benefit\ for\ employees\?|kemari\ pass\ benefits\ for\ employees\?|kemari\ pass\ benefit\ for\ staff:|kemari\ pass\ benefits\ for\ staff:|kemari\ pass\ benefit\ for\ employees:|kemari\ pass\ benefits\ for\ employees:|kemari\ pass\ benefit\ for\ team\?|kemari\ pass\ benefits\ for\ team\?|kemari\ pass\ benefit\ for\ teams\?|kemari\ pass\ benefits\ for\ teams\?|kemari\ pass\ benefits\ for\ directors|kemari\ pass\ benefits\ on\ joining|the\ kemari\ pass\ benefits\ for\ employees|kemari\ pass\ benefits\ package\ provided|kemari\ pass\ benefits\ for\ gig\ workers|kemari\ pass\ benefits\ worth\ \$200|kemari\ pass\ benefits\ program\ on\ site|kemari\ pass\ benefit\ \$250|kemari\ pass\ benefit\ for\ ferrets|kemari\ pass\ benefits\ for\ ferrets|kemari\ pass\ benefit\ administration|kemari\ pass\ benefits\ administration|kemari\ pass\ benefit\ provided\ monthly|kemari\ pass\ benefits\ provided\ monthly|kemari\ pass\ benefits\ for\ nurses|kemari\ pass\ benefits\ for\ drivers|kemari\ pass\ benefit\ for\ all\ nurses|kemari\ pass\ benefits\ for\ all\ nurses|kemari\ pass\ benefit\ of\ \$12345|kemari\ pass\ benefits\ of\ \$12345|kemari\ pass\ benefit\ worth\ \$12345|kemari\ pass\ benefits\ worth\ \$12345|kemari\ pass\ benefit\ up\ to\ \$12345|kemari\ pass\ benefits\ up\ to\ \$12345|kemari\ pass\ benefit\ \$12345|kemari\ pass\ benefits\ \$12345|\$12345\ kemari\ pass\ benefit|\$12345\ kemari\ pass\ benefits|up\ to\ \$12345\ kemari\ pass\ benefit|up\ to\ \$12345\ kemari\ pass\ benefits)[.!)]?$/.test(x));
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
