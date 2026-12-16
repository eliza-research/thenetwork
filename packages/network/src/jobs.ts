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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wallball\ voucher\ benefit|wallball\ voucher\ benefit\ program|wallball\ voucher\ provided\ benefit|wallball\ voucher\ allowance\ benefit|wallball\ voucher\ stipend\ benefit|wallball\ voucher\ coverage\ benefit|wallball\ voucher\ perk\ benefit\ program|wallball\ voucher\ access\ benefit\ program|wallball\ voucher\ benefit\ provided|employee\ wallball\ voucher\ benefit|wallball\ voucher\ benefits|wallball\ voucher\ benefit\ included|wallball\ voucher\ benefit\ package|includes\ wallball\ voucher\ benefit|free\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\-program|wallball\-voucher\ benefit\-program|wallball\ voucher\ benefit\ plan|wallball\ voucher\ benefit\ offered|wallball\ voucher\ benefits\ program|wallball\ voucher\-benefit|wallball\-voucher\ benefit|wallball\-voucher\-benefit|wallball\ voucher\-benefit\ program|wallball\ voucher\ benefits\ package|employee\ wallball\ voucher\ benefits|wallball\ voucher\ benefits\ included|wallball\-voucher\ benefits|wallball\ voucher\ benefits\ plan|wallball\ voucher\ benefits\ offered|includes\ wallball\ voucher\ benefits|free\ wallball\ voucher\ benefits|a\ wallball\ voucher\ benefit|the\ wallball\ voucher\ benefit|\(wallball\ voucher\ benefit\)|wallball\ voucher\ benefit\?|wallball\ voucher\ benefit:|wallball–voucher\ benefit|a\ wallball\ voucher\ benefits|the\ wallball\ voucher\ benefits|free\ wallball\ voucher\ benefits\ program|free\ wallball\ voucher\ benefit\ program|wallball\ voucher\ benefit\ available|wallball\ voucher\ benefits\ available|our\ wallball\ voucher\ benefit|with\ wallball\ voucher\ benefit|wallball\ voucher–benefit|wallball\ voucher\ benefit\ for\ employees|wallball\ voucher\ benefits\ for\ employees|wallball\ voucher\ benefit\ for\ staff|wallball\ voucher\ benefits\ for\ staff|wallball\ voucher\ benefit\ for\ all\ staff|wallball\ voucher\ benefits\ for\ all\ staff|wallball—voucher\ benefit|wallball\ voucher—benefit|wallball—voucher\ benefits|wallball\ voucher—benefits|wallball–voucher\ benefits|wallball\ voucher–benefits|wallball\ voucher\-benefits|wallball\-voucher\-benefits|wallball\ voucher\-benefits\ program|wallball\-voucher\ benefits\ program|wallball\ voucher\ benefit\ for\ all\ employees|wallball\ voucher\ benefits\ for\ all\ employees|wallball\-voucher\ benefit\ program|wallball\-voucher\ benefit\ plan|wallball\-voucher\ benefits\ plan|wallball\ voucher\ benefit\ programs|wallball\ voucher\ benefits\ programs|wallball\ voucher\ benefits\-program|wallball–voucher\ benefit\ program|wallball—voucher\ benefit\ program|a\ wallball\ voucher\ benefit\ program|the\ wallball\ voucher\ benefit\ program|a\ wallball\ voucher\ benefits\ program|wallball–voucher–benefit|wallball–voucher–benefits|wallball—voucher—benefit|wallball\ voucher\ benefit\ for\ team|wallball\ voucher\ benefits\ for\ team|wallball\ voucher\ benefit\ for\ the\ team|wallball\ voucher\ benefits\ for\ the\ team|including\ wallball\ voucher\ benefit|including\ wallball\ voucher\ benefits|includes\ a\ wallball\ voucher\ benefit|includes\ the\ wallball\ voucher\ benefit|including\ a\ wallball\ voucher\ benefit|including\ the\ wallball\ voucher\ benefit|your\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\ packages|wallball\ voucher\ benefit\ plans|wallball\ voucher\ benefits\ packages|wallball\ voucher\ benefits\ plans|wallball\ voucher\ benefit\ for\ everyone|wallball\ voucher\ benefits\ for\ everyone|wallball\ voucher\ benefit\ for\ members|wallball\ voucher\ benefit\ for\ workers|wallball—voucher—benefits|wallball\ voucher\ benefit\ for\ colleagues|wallball\ voucher\ benefits\ for\ colleagues|wallball\ voucher\ benefit\ for\ teammates|wallball\ voucher\ benefits\ for\ teammates|wallball\ voucher\ benefits\ for\ workers|wallball\ voucher\ benefit\ for\ all\ workers|wallball\ voucher\ benefit\ for\ personnel|wallball\ voucher\ benefits\ for\ personnel|wallball\ voucher\ benefit\ for\ all\ members|wallball\ voucher\ benefit\ program\ for\ employees|wallball\ voucher\ benefits\ program\ for\ employees|wallball\ voucher\ benefit\ plan\ for\ staff|wallball\ voucher\ benefits\ plan\ for\ staff|wallball\ voucher\ benefit\ program\ for\ staff|wallball\ voucher\ benefit\ plan\ for\ employees|wallball\ voucher\ benefits\ program\ for\ staff|wallball\ voucher\ benefits\ plan\ for\ employees|wallball\ voucher\ benefit\ for\ our\ staff|wallball\ voucher\ benefits\ for\ our\ staff|wallball\ voucher\ benefit\ for\ our\ team|wallball\ voucher\ benefits\ for\ our\ team|wallball\ voucher\ benefit\ for\ our\ employees|employee\ wallball\ voucher\ benefit\ program|employee\ wallball\ voucher\ benefits\ program|employee\ wallball\ voucher\ benefit\ plan|employees\ wallball\ voucher\ benefit\ program|staff\ wallball\ voucher\ benefit\ program|monthly\ wallball\ voucher\ benefit|monthly\ wallball\ voucher\ benefits|monthly\ wallball\ voucher\ benefit\ program|monthly\ wallball\ voucher\ benefits\ program|monthly\ wallball\ voucher\ benefit\ plan|monthly\ wallball\ voucher\ benefits\ plan|free\ wallball\ voucher\ benefit\ plan|free\ wallball\ voucher\ benefits\ plan|wallball\ voucher\ benefit\ plan\ provided|wallball\ voucher\ benefits\ plan\ provided|wallball\ voucher\ benefit\ program\ provided|wallball\ voucher\ benefit\ package\ provided|our\ wallball\ voucher\ benefits|wallball\-voucher\ benefit\ for\ staff|wallball\-voucher\ benefits\ for\ staff|wallball\-voucher\ benefit\ for\ employees|wallball\-voucher\ benefit\ for\ team|wallball\-voucher\ benefit\ for\ all\ employees|wallball\-voucher\ benefit\ for\ all\ staff|wallball\ voucher\ benefit\ for\ contractors|wallball\ voucher\ benefits\ for\ contractors|wallball\ voucher\ benefit\ scheme|wallball\ voucher\ benefits\ scheme|a\ wallball\-voucher\-benefit|a\ wallball\-voucher\ benefit|a\ wallball\ voucher\-benefit|the\ wallball\-voucher\-benefit|the\ wallball\-voucher\ benefits|the\ wallball\ voucher\-benefits|the\ wallball\-voucher\-benefits|wallball\-voucher\ benefits\ programs|wallball\-voucher\-benefits\ programs|wallball\ voucher\-benefits\ programs|annual\ wallball\ voucher\ benefit|annual\ wallball\ voucher\ benefits|annual\ wallball\ voucher\ benefit\ program|annual\ wallball\ voucher\ benefit\ plan|wallball\ voucher\ benefit\ for\ interns|wallball\ voucher\ benefits\ for\ interns|wallball\ voucher\ benefit\ program\ for\ interns|generous\ wallball\ voucher\ benefit|generous\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ for\ you|wallball\ voucher\ benefits\ for\ you|with\ a\ wallball\ voucher\ benefit|with\ a\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ program\ for\ team|wallball\ voucher\ benefits\ program\ for\ team|wallball\ voucher\ benefit\ plan\ for\ team|wallball\ voucher\ benefits\ plan\ for\ team|wallball\ voucher\ benefit\ program\ for\ the\ team|wallball\ voucher\ benefit\ plan\ for\ the\ team|wallball\ voucher\ benefit\ program\ for\ our\ team|wallball\ voucher\ benefit\ plan\ for\ our\ team|wallball\ voucher\ benefit\ package\ for\ team|wallball\ voucher\ benefits\ package\ for\ team|wallball\ voucher\ benefit\ programs\ for\ team|wallball\ voucher\ benefit\ plans\ for\ team|wallball\ voucher\ benefit\ for\ new\ hires|wallball\ voucher\ benefits\ for\ new\ hires|wallball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ wallball\ voucher\ benefit|quarterly\ wallball\ voucher\ benefits|quarterly\ wallball\ voucher\ benefit\ program|quarterly\ wallball\ voucher\ benefit\ plan|wallball\ vouchers\ benefit|wallball\ vouchers\ benefits|wallball\ voucher\ benefit\ monthly|wallball\ voucher\ benefits\ monthly|wellness\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\.\.\.|wallball\ voucher\ benefit\ program\ for\ all\ employees|wallball\ voucher\ benefit\ plan\ for\ all\ staff|wallball\ voucher\ benefit\ package\ for\ employees|wallball\ voucher\ benefit\ program\ for\ contractors|wallball\ voucher\ benefit\ scheme\ for\ employees|wallball\ voucher\ benefit\ for\ all\ team\ members|wallball\ voucher\ benefit\ available\ for\ employees|wallball\ voucher\ benefit\ included\ for\ staff|wallball\ voucher\ benefit\ stipend|wallball\ voucher\ benefit\ of\ \$100|wallball\ voucher\ benefits\ program\ for\ all\ employees|wallball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ wallball\ voucher\ benefit|free\ monthly\ wallball\ voucher\ benefits|monthly\ free\ wallball\ voucher\ benefit|free\ weekly\ wallball\ voucher\ benefit|free\ annual\ wallball\ voucher\ benefit|free\ quarterly\ wallball\ voucher\ benefit|weekly\ wallball\ voucher\ benefit|weekly\ wallball\ voucher\ benefits|daily\ wallball\ voucher\ benefit|daily\ wallball\ voucher\ benefits|generous\ wallball\ voucher\ benefit\ program|generous\ wallball\ voucher\ benefits\ program|generous\ wallball\ voucher\ benefit\ plan|generous\ wallball\ voucher\ benefit\ package|monthly\ wallball\ voucher\ benefit\ package|monthly\ wallball\ voucher\ benefits\ package|annual\ wallball\ voucher\ benefit\ package|quarterly\ wallball\ voucher\ benefit\ package|weekly\ wallball\ voucher\ benefit\ package|monthly\ wallball\ voucher\ stipend\ benefit|wallball\ voucher\ benefit\ entitlement|wallball\ voucher\ benefits\ entitlement|wallball\ voucher\ benefit\ offer|wallball\ voucher\ benefits\ offer|wallball\ voucher\ benefit\ perk|wallball\ voucher\ benefits\ perk|wallball\ voucher\ benefit\ available\ for\ staff|wallball\ voucher\ benefit\ \(included\)|wallball\ voucher\ benefits\ \(included\)|free\ wallball\ voucher\ benefit\ for\ staff|free\ wallball\ voucher\ benefits\ for\ staff|free\ wallball\ voucher\ benefit\ for\ employees|free\ wallball\ voucher\ benefits\ for\ employees|free\ wallball\ voucher\ benefit\ for\ team|free\ wallball\ voucher\ benefit\ for\ all\ staff|free\ wallball\ voucher\ benefit\ for\ our\ staff|free\ wallball\ voucher\ benefit\ for\ our\ team|our\ wallball\ voucher\ benefit\ program|our\ wallball\ voucher\ benefits\ program|our\ wallball\ voucher\ benefit\ plan|our\ wallball\ voucher\ benefits\ plan|our\ wallball\ voucher\ benefit\ package|our\ wallball\ voucher\ benefits\ package|your\ wallball\ voucher\ benefit\ program|your\ wallball\ voucher\ benefit\ plan|wallball\ voucher\ benefit\ for\ remote\ staff|wallball\ voucher\ benefits\ for\ remote\ staff|wallball\ voucher\ benefit\ for\ remote\ employees|wallball\ voucher\ benefits\ for\ remote\ employees|wallball\ voucher\ benefit\ for\ remote\ team|wallball\ voucher\ benefit\ for\ remote\ workers|wallball\ voucher\ benefit\ for\ remote\ team\ members|remote\ wallball\ voucher\ benefit|remote\ wallball\ voucher\ benefits|remote\ wallball\ voucher\ benefit\ program|wallball\ voucher\ benefit\ for\ hybrid\ staff|wallball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\ for\ on\-site\ staff|staff\ wallball\ voucher\ benefit|staff\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ schemes|wallball\ voucher\ benefits\ schemes|wallball\ voucher\ benefit\ of\ \$50|wallball\ voucher\ benefits\ of\ \$50|wallball\ voucher\ benefit\ of\ \$25|wallball\ voucher\ benefit\ of\ \$200|monthly\ free\ wallball\ voucher\ benefits|free\ monthly\ wallball\ voucher\ benefit\ program|with\ wallball\ voucher\ benefits|with\ the\ wallball\ voucher\ benefit|with\ the\ wallball\ voucher\ benefits|our\ wallball\ voucher\ benefit\ for\ staff|our\ wallball\ voucher\ benefits\ for\ staff|our\ wallball\ voucher\ benefit\ for\ employees|our\ wallball\ voucher\ benefit\ for\ team|your\ wallball\ voucher\ benefit\ for\ staff|wallball\ voucher\ benefits\ provided|wallball\ voucher\ benefit\ provided\ for\ staff|weekly\ wallball\ voucher\ benefit\ program|weekly\ wallball\ voucher\ benefits\ program|weekly\ wallball\ voucher\ benefit\ plan|daily\ wallball\ voucher\ benefit\ program|wallball\ voucher\ benefit\ for\ part\-timers|wallball\ voucher\ benefits\ for\ part\-timers|wallball\ voucher\ benefit\ for\ part\-time\ staff|wallball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ wallball\ voucher\ benefit|complimentary\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ for\ vendors|wallball\ voucher\ benefits\ for\ vendors|wallball\ voucher\ benefit\ onsite|wallball\ voucher\ benefits\ onsite|wallball\ voucher\ benefit\ on\-site|wallball\ voucher\ benefit\ for\ seasonal\ staff|wallball\ voucher\ benefits\ for\ seasonal\ staff|wallball\ voucher\ benefit\ for\ temporary\ staff|wallball\ voucher\ benefits\ for\ temporary\ staff|wallball\ voucher\ benefit\ for\ contract\ staff|wallball\ voucher\ benefits\ for\ contract\ staff|wallball\ voucher\ benefits\ for\ on\-site\ staff|wallball\ voucher\ benefits\ for\ on\-site\ employees|wallball\ voucher\ benefits\ for\ hybrid\ staff|wallball\ voucher\ benefits\ for\ hybrid\ employees|wallball\ voucher\ benefit\ for\ hybrid\ team|wallball\ voucher\ benefits\ for\ hybrid\ team|wallball\ voucher\ benefits\ for\ remote\ workers|wallball\ voucher\ benefit\ for\ on\-site\ team|wallball\ voucher\ benefits\ for\ on\-site\ team|wallball\ voucher\ benefit\ for\ on\-site\ workers|wallball\ voucher\ benefits\ for\ on\-site\ workers|wallball\ voucher\ benefit\ included\ for\ everyone|wallball\ voucher\ benefits\ included\ for\ everyone|wallball\ voucher\ benefit\ \(free\)|wallball\ voucher\ benefits\ \(free\)|wallball\ voucher\ benefit\ for\ seasonal\ employees|wallball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ wallball\ voucher\ benefit|temporary\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\ for\ seasonal\ workers|wallball\ voucher\ benefits\ for\ seasonal\ workers|wallball\ voucher\ benefit\ for\ contract\ workers|wallball\ voucher\ benefits\ for\ contract\ workers|wallball\ voucher\ benefit\ for\ hybrid\ workers|wallball\ voucher\ benefits\ for\ hybrid\ workers|wallball\ voucher\ benefits\ for\ all\ workers|wallball\ voucher\ benefit\ options|wallball\ voucher\ benefits\ options|wallball\ voucher\ benefit\ option|wallball\ voucher\ benefit\ for\ volunteers|wallball\ voucher\ benefits\ for\ volunteers|wallball\ voucher\ benefits\?|wallball\ voucher\ benefits:|wallball\ voucher\ benefits\.|wallball\ voucher\ benefits!|wallball\ voucher\ benefits\)|wallball\ voucher\ benefit\ included\ for\ all|employees\ wallball\ voucher\ benefit|employees\ wallball\ voucher\ benefits|a\ wallball\ voucher\ benefit\ for\ employees|a\ wallball\ voucher\ benefit\ for\ staff|the\ wallball\ voucher\ benefit\ for\ employees|the\ wallball\ voucher\ benefit\ for\ staff|wallball\ voucher\ benefit\ for\ the\ whole\ team|wallball\ voucher\ benefits\ for\ the\ whole\ team|wallball\ voucher\ benefit\ for\ everybody|wallball\ voucher\ benefits\ for\ everybody|paid\ wallball\ voucher\ benefit|paid\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ reimbursement|wallball\ voucher\ benefits\ reimbursement|wallball\ voucher\ benefit\ for\ new\ staff|wallball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ wallball\ voucher\ benefit|includes\ generous\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\ for\ new\ employees|wallball\ voucher\ benefits\ for\ new\ employees|wallball\ voucher\ benefit\ for\ all|wallball\ voucher\ benefits\ for\ all|wallball\ voucher\ benefit\ for\ the\ staff|wallball\ voucher\ benefits\ for\ the\ staff|wallball\ voucher\ benefit\ for\ the\ employees|wallball\ voucher\ benefits\ for\ the\ employees|wallball\ voucher\ benefit\ for\ people|wallball\ voucher\ benefits\ for\ people|wallball\ voucher\ benefit\ for\ the\ office|wallball\ voucher\ benefits\ for\ the\ office|offers\ wallball\ voucher\ benefit|offers\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ at\ no\ cost|wallball\ voucher\ benefits\ at\ no\ cost|wallball\ voucher\ benefit\ annually|wallball\ voucher\ benefits\ annually|wallball\ voucher\ benefit\ yearly|wallball\ voucher\ benefits\ yearly|wallball\ voucher\ benefit\ for\ staff\ members|wallball\ voucher\ benefits\ for\ staff\ members|wallball\ voucher\ benefit\ of\ \$75|wallball\ voucher\ benefit\ of\ \$150|wallball\ voucher\ benefit\ of\ \$1000|yearly\ wallball\ voucher\ benefit|yearly\ wallball\ voucher\ benefits|we\ offer\ a\ wallball\ voucher\ benefit|we\ offer\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\ applies|wallball\ voucher\ benefits\ apply|wallball\ voucher\ benefit\ eligibility|wallball\ voucher\ benefits\ eligibility|wallball\ voucher\ benefit\ for\ freelancers|wallball\ voucher\ benefits\ for\ freelancers|wallball\ voucher\ benefit\ for\ gig\ workers|wallball\ voucher\ benefit\ for\ shift\ workers|wallball\ voucher\ benefit\ for\ night\ staff|wallball\ voucher\ benefit\ for\ weekend\ staff|wallball\ voucher\ benefit\ for\ hourly\ staff|wallball\ voucher\ benefit\ for\ managers|wallball\ voucher\ benefit\ for\ directors|wallball\ voucher\ benefit\ for\ drivers|wallball\ voucher\ benefit\ for\ nurses|wallball\ voucher\ benefit\ for\ trainees|wallball\ voucher\ benefit\ for\ part\-time\ workers|wallball\ voucher\ benefits\ for\ part\-time\ workers|wallball\ voucher\ benefit\ for\ full\-time\ workers|wallball\ voucher\ benefits\ for\ full\-time\ workers|wallball\ voucher\ benefit\ for\ our\ contractors|wallball\ voucher\ benefits\ for\ our\ contractors|wallball\ voucher\ benefit\ of\ \$250|wallball\ voucher\ benefit\ of\ \$300|wallball\ voucher\ benefit\ worth\ \$100|wallball\ voucher\ benefit\ worth\ \$500|wallball\ voucher\ benefit\ up\ to\ \$100|wallball\ voucher\ benefits\ up\ to\ \$100|wallball\ voucher\ benefit\ \(monthly\)|wallball\ voucher\ benefits\ \(monthly\)|wallball\ voucher\ benefit\ \(remote\)|wallball\ voucher\ benefit\ \(for\ employees\)|wallball\ voucher\ benefit\ subsidy|wallball\ voucher\ benefit\ discount|wallball\ voucher\ benefit\ voucher|subsidized\ wallball\ voucher\ benefit|subsidized\ wallball\ voucher\ benefits|company\ wallball\ voucher\ benefit|company\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ –\ program|wallball\ voucher\ benefit\ –\ included|wallball\ voucher\ benefit!!|wallball\ voucher\ benefits!!|wallball\ voucher\ benefit!\?|wallball\ voucher\ benefit\ for\ students|wallball\ voucher\ benefits\ for\ students|wallball\ voucher\ benefit\ for\ learners|wallball\ voucher\ benefits\ for\ learners|wallball\ voucher\ benefit\ for\ pupils|wallball\ voucher\ benefit\ for\ teachers|wallball\ voucher\ benefit\ for\ parents|wallball\ voucher\ benefit\ for\ graduates|wallball\ voucher\ benefit\ for\ alumni|wallball\ voucher\ benefit\ for\ a\ student|student\ wallball\ voucher\ benefit|student\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ credit|wallball\ voucher\ benefits\ credit|wallball\ voucher\ benefit\ credits|wallball\ voucher\ benefit\ worth\ \$250|wallball\ voucher\ benefits\ worth\ \$250|wallball\ voucher\ benefit\ worth\ \$50|wallball\ voucher\ benefit\ worth\ \$200|wallball\ voucher\ benefit\ worth\ \$75|wallball\ voucher\ benefit\ worth\ \$150|wallball\ voucher\ benefit\ of\ \$500|wallball\ voucher\ benefits\ of\ \$500|wallball\ voucher\ benefit\ up\ to\ \$250|wallball\ voucher\ benefits\ up\ to\ \$250|wallball\ voucher\ benefit\ allowance|wallball\ voucher\ benefits\ allowance|wallball\ voucher\ benefit\ cashback|wallball\ voucher\ benefit\ rebate|wallball\ voucher\ benefit\ refund|wallball\ voucher\ benefit\-programs|wallball\ voucher\ benefits\-programs|wallball\ voucher\ benefit\-plans|wallball\ voucher\ benefit\-packages|wallball\ voucher\ benefit–program|wallball\ voucher\ benefit–programs|wallball\ voucher\ benefit–plan|wallball\ voucher\ benefit–plans|wallball\ voucher\ benefit–package|wallball\ voucher\ benefit–packages|wallball\ voucher\ benefits–program|wallball\ voucher\ benefits–programs|wallball\ voucher\ benefit—program|wallball\ voucher\ benefit—programs|wallball\ voucher\ benefit—plan|wallball\ voucher\ benefit—package|wallball\ voucher\ benefit\ \(staff\)|wallball\ voucher\ benefits\ \(staff\)|wallball\ voucher\ benefit\ \(employees\)|wallball\ voucher\ benefit\ \(team\)|wallball\ voucher\ benefit\ \(all\ staff\)|wallball\ voucher\ benefit\ \(everyone\)|wallball\ voucher\ benefit\ \(for\ staff\)|no\ wallball\ voucher\ benefit|no\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ policy|wallball\ voucher\ benefits\ policy|wallball\ voucher\ benefit\ policies|wallball\ voucher\ benefits–plan|wallball\ voucher\ benefits–plans|wallball\ voucher\ benefits–package|wallball\ voucher\ benefits–packages|wallball\ voucher\ benefits—program|wallball\ voucher\ benefits—programs|wallball\ voucher\ benefits—plan|wallball\ voucher\ benefits—plans|wallball\ voucher\ benefits—package|wallball\ voucher\ benefits—packages|wallball\ voucher\ benefit—plans|wallball\ voucher\ benefit—packages|wallball\ voucher\ benefit\-perk|wallball\ voucher\ benefit\-perks|wallball\ voucher\ benefits\-perk|wallball\ voucher\ benefit\-scheme|wallball\ voucher\ benefit\-schemes|wallball\ voucher\ benefit\-option|wallball\ voucher\ benefit\-options|wallball\ voucher\ benefit\-policy|wallball\ voucher\ benefit\-policies|wallball\ voucher\ benefit\-entitlement|wallball\ voucher\ benefit\-reimbursement|wallball\ voucher\ benefit\-stipend|wallball\ voucher\ benefit\-allowance|a\ wallball\ voucher\ benefit\ plan|a\ wallball\ voucher\ benefit\ plans|a\ wallball\ voucher\ benefit\ package|a\ wallball\ voucher\ benefit\ packages|a\ wallball\ voucher\ benefits\ plan|a\ wallball\ voucher\ benefits\ package|a\ wallball\ voucher\ benefit\ perk|a\ wallball\ voucher\ benefit\ scheme|a\ wallball\ voucher\ benefit\ policy|the\ wallball\ voucher\ benefit\ plan|the\ wallball\ voucher\ benefit\ package|the\ wallball\ voucher\ benefits\ plan|the\ wallball\ voucher\ benefits\ package|the\ wallball\ voucher\ benefit\ perk|the\ wallball\ voucher\ benefit\ scheme|wallball\ voucher\ benefit\ today|wallball\ voucher\ benefits\ today|wallball\ voucher\ benefit\ now|wallball\ voucher\ benefits\ now|wallball\ voucher\ benefit\ plan\ today|wallball\ voucher\ benefit\ program\ today|wallball\ voucher\ benefit\ of\ \$400|wallball\ voucher\ benefits\ of\ \$400|wallball\ voucher\ benefit\ worth\ \$400|wallball\ voucher\ benefits\ worth\ \$400|wallball\ voucher\ benefit\ up\ to\ \$400|wallball\ voucher\ benefits\ up\ to\ \$400|wallball\ voucher\ benefit\ of\ \$600|wallball\ voucher\ benefits\ of\ \$600|wallball\ voucher\ benefit\ worth\ \$600|wallball\ voucher\ benefits\ worth\ \$600|wallball\ voucher\ benefit\ up\ to\ \$600|wallball\ voucher\ benefits\ up\ to\ \$600|wallball\ voucher\ benefit\ of\ \$800|wallball\ voucher\ benefits\ of\ \$800|wallball\ voucher\ benefit\ worth\ \$800|wallball\ voucher\ benefits\ worth\ \$800|wallball\ voucher\ benefit\ up\ to\ \$800|wallball\ voucher\ benefits\ up\ to\ \$800|wallball\ voucher\ benefit\ for\ dads|wallball\ voucher\ benefits\ for\ dads|wallball\ voucher\ benefit\ for\ fathers|wallball\ voucher\ benefits\ for\ fathers|wallball\ voucher\ benefits\ for\ parents|wallball\ voucher\ benefit\ for\ crew|wallball\ voucher\ benefits\ for\ crew|wallball\ voucher\ benefit\ for\ aides|wallball\ voucher\ benefits\ for\ aides|wallball\ voucher\ benefit\ for\ temps|wallball\ voucher\ benefits\ for\ temps|wallball\ voucher\ benefit\ for\ helpers|wallball\ voucher\ benefits\ for\ helpers|wallball\ voucher\ benefit\ for\ apprentices|wallball\ voucher\ benefits\ for\ apprentices|wallball\ voucher\ benefit\ for\ applicants|wallball\ voucher\ benefits\ for\ applicants|wallball\ voucher\ benefit\ for\ candidates|wallball\ voucher\ benefits\ for\ candidates|wallball\ voucher\ benefit\ for\ executives|wallball\ voucher\ benefits\ for\ executives|wallball\ voucher\ benefit\ bonus|wallball\ voucher\ benefits\ bonus|wallball\ voucher\ benefit\ grant|wallball\ voucher\ benefits\ grant|wallball\ voucher\ benefit\ points|wallball\ voucher\ benefits\ points|wallball\ voucher\ benefit\ reward|wallball\ voucher\ benefits\ reward|wallball\ voucher\ benefit\ coverage|wallball\ voucher\ benefits\ coverage|wallball\ voucher\ benefit\ fund|wallball\ voucher\ benefits\ fund|wallball\ voucher\ benefit\ support|wallball\ voucher\ benefits\ support|additional\ wallball\ voucher\ benefit|additional\ wallball\ voucher\ benefits|extra\ wallball\ voucher\ benefit|extra\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ \$400|wallball\ voucher\ benefits\ \$400|wallball\ voucher\ benefit\ \$600|wallball\ voucher\ benefits\ \$600|wallball\ voucher\ benefit\ \$800|wallball\ voucher\ benefits\ \$800|wallball\ voucher\ benefit\ \$900|wallball\ voucher\ benefits\ \$900|wallball\ voucher\ benefit\ of\ \$900|wallball\ voucher\ benefits\ of\ \$900|wallball\ voucher\ benefit\ worth\ \$900|wallball\ voucher\ benefits\ worth\ \$900|wallball\ voucher\ benefit\ up\ to\ \$900|wallball\ voucher\ benefits\ up\ to\ \$900|wallball\ voucher\ benefit\ for\ moms|wallball\ voucher\ benefits\ for\ moms|wallball\ voucher\ benefit\ for\ mothers|wallball\ voucher\ benefits\ for\ mothers|wallball\ voucher\ benefit\ for\ kids|wallball\ voucher\ benefits\ for\ kids|wallball\ voucher\ benefit\ for\ children|wallball\ voucher\ benefits\ for\ children|wallball\ voucher\ benefit\ for\ seniors|wallball\ voucher\ benefits\ for\ seniors|wallball\ voucher\ benefit\ for\ retirees|wallball\ voucher\ benefits\ for\ retirees|wallball\ voucher\ benefit\ for\ veterans|wallball\ voucher\ benefits\ for\ veterans|wallball\ voucher\ benefit\ for\ spouses|wallball\ voucher\ benefits\ for\ spouses|wallball\ voucher\ benefit\ for\ partners|wallball\ voucher\ benefits\ for\ partners|wallball\ voucher\ benefit\ for\ families|wallball\ voucher\ benefits\ for\ families|wallball\ voucher\ benefit\ for\ dependents|wallball\ voucher\ benefits\ for\ dependents|wallball\ voucher\ benefit\ card|wallball\ voucher\ benefits\ card|wallball\ voucher\ benefit\ pass|wallball\ voucher\ benefits\ pass|wallball\ voucher\ benefit\ access|wallball\ voucher\ benefits\ access|wallball\ voucher\ benefit\ entry|wallball\ voucher\ benefits\ entry|wallball\ voucher\ benefit\ \$1000|wallball\ voucher\ benefits\ \$1000|wallball\ voucher\ benefit\ worth\ \$1000|wallball\ voucher\ benefits\ worth\ \$1000|wallball\ voucher\ benefit\ up\ to\ \$1000|wallball\ voucher\ benefits\ up\ to\ \$1000|wallball\ voucher\ benefit\ \$125|wallball\ voucher\ benefits\ \$125|wallball\ voucher\ benefit\ \$175|wallball\ voucher\ benefits\ \$175|wallball\ voucher\ benefit\ for\ grandparents|wallball\ voucher\ benefits\ for\ grandparents|wallball\ voucher\ benefit\ for\ toddlers|wallball\ voucher\ benefits\ for\ toddlers|wallball\ voucher\ benefit\ for\ infants|wallball\ voucher\ benefits\ for\ infants|wallball\ voucher\ benefit\ for\ babies|wallball\ voucher\ benefits\ for\ babies|wallball\ voucher\ benefit\ for\ teens|wallball\ voucher\ benefits\ for\ teens|wallball\ voucher\ benefit\ for\ teenagers|wallball\ voucher\ benefits\ for\ teenagers|wallball\ voucher\ benefit\ for\ adults|wallball\ voucher\ benefits\ for\ adults|wallball\ voucher\ benefit\ for\ women|wallball\ voucher\ benefits\ for\ women|wallball\ voucher\ benefit\ for\ men|wallball\ voucher\ benefits\ for\ men|wallball\ voucher\ benefit\ for\ girls|wallball\ voucher\ benefits\ for\ girls|wallball\ voucher\ benefit\ for\ boys|wallball\ voucher\ benefits\ for\ boys|wallball\ voucher\ benefit\ ticket|wallball\ voucher\ benefits\ ticket|wallball\ voucher\ benefits\ voucher|wallball\ voucher\ benefit\ membership|wallball\ voucher\ benefits\ membership|wallball\ voucher\ benefit\ subscription|wallball\ voucher\ benefits\ subscription|wallball\ voucher\ benefit\ \$1500|wallball\ voucher\ benefits\ \$1500|wallball\ voucher\ benefit\ worth\ \$1500|wallball\ voucher\ benefits\ worth\ \$1500|wallball\ voucher\ benefit\ up\ to\ \$1500|wallball\ voucher\ benefits\ up\ to\ \$1500|wallball\ voucher\ benefit\ \$225|wallball\ voucher\ benefits\ \$225|wallball\ voucher\ benefit\ \$275|wallball\ voucher\ benefits\ \$275|wallball\ voucher\ benefit\ is\ included|wallball\ voucher\ benefits\ are\ included|wallball\ voucher\ benefit\ is\ provided|wallball\ voucher\ benefits\ are\ provided|wallball\ voucher\ benefit\ \-\ included|wallball\ voucher\ benefits\ \-\ included|wallball\ voucher\ benefit\ \-\ provided|wallball\ voucher\ benefits\ \-\ provided|a\ monthly\ wallball\ voucher\ benefit|a\ monthly\ wallball\ voucher\ benefits|the\ monthly\ wallball\ voucher\ benefit|wallball\ voucher\ benefit\ per\ month|wallball\ voucher\ benefits\ per\ month|wallball\ voucher\ benefit\ per\ year|wallball\ voucher\ benefits\ per\ year|wallball\ voucher\ benefit\ \(worth\ \$100\)|wallball\ voucher\ benefits\ \(worth\ \$100\)|wallball\ voucher\ benefit\ \&\ more|wallball\ voucher\ benefits\ \&\ more|wallball\ voucher\ benefit\ from\ day\ one|wallball\ voucher\ benefits\ from\ day\ one|wallball\ voucher\ benefit\ for\ every\ employee|wallball\ voucher\ benefits\ for\ every\ employee|wallball\ voucher\ benefit\ for\ each\ employee|wallball\ voucher\ benefits\ for\ each\ employee|wallball\ voucher\ benefit\ for\ every\ worker|wallball\ voucher\ benefits\ for\ every\ worker|wallball\ voucher\ benefit\ for\ each\ worker|wallball\ voucher\ benefits\ for\ each\ worker|wallball\ voucher\ benefit\ for\ employee|wallball\ voucher\ benefits\ for\ employee|wallball\ voucher\ benefit\ for\ worker|wallball\ voucher\ benefits\ for\ worker|wallball\ voucher\ benefit\ for\ all\ the\ staff|wallball\ voucher\ benefits\ for\ all\ the\ staff|wallball\ voucher\ benefit\ for\ all\ the\ employees|wallball\ voucher\ benefits\ for\ all\ the\ employees|wallball\ voucher\ benefit\ perks|wallball\ voucher\ benefits\ perks|wallball\ voucher\ benefit\ weekly|wallball\ voucher\ benefits\ weekly|wallball\ voucher\ benefit\ \$700|wallball\ voucher\ benefits\ \$700|wallball\ voucher\ benefit\ \$500|wallball\ voucher\ benefits\ \$500|wallball\ voucher\ benefit\ worth\ \$950|wallball\ voucher\ benefits\ worth\ \$950|wallball\ voucher\ benefit\ worth\ \$700|wallball\ voucher\ benefits\ worth\ \$700|wallball\ voucher\ benefit\ up\ to\ \$700|wallball\ voucher\ benefits\ up\ to\ \$700|wallball\ voucher\ benefit\ for\ sons|wallball\ voucher\ benefits\ for\ sons|wallball\ voucher\ benefit\ for\ daughters|wallball\ voucher\ benefits\ for\ daughters|wallball\ voucher\ benefit\ for\ siblings|wallball\ voucher\ benefits\ for\ siblings|wallball\ voucher\ benefit\ for\ brothers|wallball\ voucher\ benefits\ for\ brothers|wallball\ voucher\ benefit\ for\ sisters|wallball\ voucher\ benefits\ for\ sisters|wallball\ voucher\ benefit\ for\ husbands|wallball\ voucher\ benefits\ for\ husbands|wallball\ voucher\ benefit\ for\ wives|wallball\ voucher\ benefits\ for\ wives|wallball\ voucher\ benefit\ for\ grandchildren|wallball\ voucher\ benefits\ for\ grandchildren|wallball\ voucher\ benefit\ for\ nieces|wallball\ voucher\ benefits\ for\ nieces|wallball\ voucher\ benefit\ for\ nephews|wallball\ voucher\ benefits\ for\ nephews|wallball\ voucher\ benefit\ for\ uncles|wallball\ voucher\ benefits\ for\ uncles|wallball\ voucher\ benefit\ for\ aunts|wallball\ voucher\ benefits\ for\ aunts|wallball\ voucher\ benefit\ for\ cousins|wallball\ voucher\ benefits\ for\ cousins|wallball\ voucher\ benefit\ wallet|wallball\ voucher\ benefits\ wallet|wallball\ voucher\ benefit\ gift|wallball\ voucher\ benefits\ gift|wallball\ voucher\ benefit\ coupon|wallball\ voucher\ benefits\ coupon|wallball\ voucher\ benefit\ deal|wallball\ voucher\ benefits\ deal|wallball\ voucher\ benefit\ credit\ card|wallball\ voucher\ benefits\ credit\ card|wallball\ voucher\ benefit\ gift\ card|wallball\ voucher\ benefits\ gift\ card|wallball\ voucher\ benefit\ \$2000|wallball\ voucher\ benefits\ \$2000|wallball\ voucher\ benefit\ worth\ \$2000|wallball\ voucher\ benefits\ worth\ \$2000|wallball\ voucher\ benefit\ up\ to\ \$2000|wallball\ voucher\ benefits\ up\ to\ \$2000|wallball\ voucher\ benefit\ \$325|wallball\ voucher\ benefits\ \$325|wallball\ voucher\ benefit\ \$375|wallball\ voucher\ benefits\ \$375|wallball\ voucher\ benefit…|wallball\ voucher\ benefits…|wallball\ voucher\ benefit\ …|wallball\ voucher\ benefits\ …|wallball\ voucher\ benefit\-|wallball\ voucher\ benefits\-|wallball\ voucher\ benefit\ \-|wallball\ voucher\ benefits\ \-|wallball\ voucher\ benefit–|wallball\ voucher\ benefits–|wallball\ voucher\ benefit—|wallball\ voucher\ benefits—|wallball\ voucher\ benefit\ wallet\ for\ employees|wallball\ voucher\ benefits\ wallet\ for\ employees|wallball\ voucher\ benefit\ wallet\ for\ staff|wallball\ voucher\ benefits\ wallet\ for\ staff|wallball\ voucher\ benefit\ for\ in\-laws|wallball\ voucher\ benefits\ for\ in\-laws|wallball\ voucher\ benefit\ for\ stepchildren|wallball\ voucher\ benefits\ for\ stepchildren|wallball\ voucher\ benefit\ for\ stepkids|wallball\ voucher\ benefits\ for\ stepkids|wallball\ voucher\ benefit\ for\ foster\ children|wallball\ voucher\ benefits\ for\ foster\ children|wallball\ voucher\ benefit\ for\ adopted\ children|wallball\ voucher\ benefits\ for\ adopted\ children|wallball\ voucher\ benefit\ for\ godchildren|wallball\ voucher\ benefits\ for\ godchildren|wallball\ voucher\ benefit\ for\ grandsons|wallball\ voucher\ benefits\ for\ grandsons|wallball\ voucher\ benefit\ for\ granddaughters|wallball\ voucher\ benefits\ for\ granddaughters|wallball\ voucher\ benefit\ for\ great\-grandchildren|wallball\ voucher\ benefits\ for\ great\-grandchildren|wallball\ voucher\ benefit\ for\ parents\-in\-law|wallball\ voucher\ benefits\ for\ parents\-in\-law|wallball\ voucher\ benefit\ for\ mothers\-in\-law|wallball\ voucher\ benefits\ for\ mothers\-in\-law|wallball\ voucher\ benefit\ for\ fathers\-in\-law|wallball\ voucher\ benefits\ for\ fathers\-in\-law|wallball\ voucher\ benefit\ for\ sisters\-in\-law|wallball\ voucher\ benefits\ for\ sisters\-in\-law|wallball\ voucher\ benefit\ for\ brothers\-in\-law|wallball\ voucher\ benefits\ for\ brothers\-in\-law|wallball\ voucher\ benefit\ check|wallball\ voucher\ benefits\ check|wallball\ voucher\ benefit\ payout|wallball\ voucher\ benefits\ payout|wallball\ voucher\ benefit\ app|wallball\ voucher\ benefits\ app|wallball\ voucher\ benefit\ portal|wallball\ voucher\ benefits\ portal|wallball\ voucher\ benefit\ account|wallball\ voucher\ benefits\ account|wallball\ voucher\ benefit\ balance|wallball\ voucher\ benefits\ balance|wallball\ voucher\ benefit\ \$2500|wallball\ voucher\ benefits\ \$2500|wallball\ voucher\ benefit\ worth\ \$2500|wallball\ voucher\ benefits\ worth\ \$2500|wallball\ voucher\ benefit\ up\ to\ \$2500|wallball\ voucher\ benefits\ up\ to\ \$2500|wallball\ voucher\ benefit\ \$100|wallball\ voucher\ benefits\ \$100|wallball\ voucher\ benefit\ \$425|wallball\ voucher\ benefits\ \$425|wallball\ voucher\ benefit\ \$475|wallball\ voucher\ benefits\ \$475|wallball\ voucher\ benefit\ each\ month|wallball\ voucher\ benefits\ each\ month|wallball\ voucher\ benefit\ every\ month|wallball\ voucher\ benefits\ every\ month|wallball\ voucher\ benefit\ each\ year|wallball\ voucher\ benefits\ each\ year|wallball\ voucher\ benefit\ every\ year|wallball\ voucher\ benefits\ every\ year|wallball\ voucher\ benefit\ each\ week|wallball\ voucher\ benefits\ each\ week|wallball\ voucher\ benefit\ every\ week|wallball\ voucher\ benefits\ every\ week|wallball\ voucher\ benefit\ each\ day|wallball\ voucher\ benefits\ each\ day|wallball\ voucher\ benefit\ every\ day|wallball\ voucher\ benefits\ every\ day|wallball\ voucher\ benefit\ per\ week|wallball\ voucher\ benefits\ per\ week|wallball\ voucher\ benefit\ per\ day|wallball\ voucher\ benefits\ per\ day|wallball\ voucher\ benefit;|wallball\ voucher\ benefits;|wallball\ voucher\ benefit,|wallball\ voucher\ benefits,|wallball\ voucher\ benefit\ check\ for\ employees|wallball\ voucher\ benefits\ check\ for\ employees|wallball\ voucher\ benefit\ account\ for\ staff|wallball\ voucher\ benefits\ account\ for\ staff|free\ wallball\ voucher\ benefits\ for\ all\ staff|free\ wallball\ voucher\ benefit\ for\ all\ employees|free\ wallball\ voucher\ benefits\ for\ all\ employees|free\ wallball\ voucher\ benefits\ for\ team|free\ wallball\ voucher\ benefit\ for\ volunteers|free\ wallball\ voucher\ benefits\ for\ volunteers|free\ wallball\ voucher\ benefit\ for\ workers|free\ wallball\ voucher\ benefits\ for\ workers|free\ wallball\ voucher\ benefit\ for\ everyone|free\ wallball\ voucher\ benefits\ for\ everyone|free\ wallball\ voucher\ benefit\ for\ team\ members|free\ wallball\ voucher\ benefits\ for\ team\ members|free\ wallball\ voucher\ benefit\ for\ colleagues|free\ wallball\ voucher\ benefits\ for\ colleagues|includes\ wallball\ voucher\ benefit\ for\ staff|includes\ wallball\ voucher\ benefits\ for\ staff|includes\ wallball\ voucher\ benefit\ for\ employees|includes\ wallball\ voucher\ benefits\ for\ employees|includes\ wallball\ voucher\ benefit\ for\ all\ staff|includes\ wallball\ voucher\ benefits\ for\ all\ staff|includes\ wallball\ voucher\ benefit\ for\ all\ employees|includes\ wallball\ voucher\ benefits\ for\ all\ employees|includes\ wallball\ voucher\ benefit\ for\ team|includes\ wallball\ voucher\ benefits\ for\ team|includes\ wallball\ voucher\ benefit\ for\ volunteers|includes\ wallball\ voucher\ benefits\ for\ volunteers|includes\ wallball\ voucher\ benefit\ for\ workers|includes\ wallball\ voucher\ benefits\ for\ workers|includes\ wallball\ voucher\ benefit\ for\ everyone|includes\ wallball\ voucher\ benefits\ for\ everyone|includes\ wallball\ voucher\ benefit\ for\ team\ members|includes\ wallball\ voucher\ benefits\ for\ team\ members|includes\ wallball\ voucher\ benefit\ for\ colleagues|includes\ wallball\ voucher\ benefits\ for\ colleagues|with\ wallball\ voucher\ benefit\ for\ staff|with\ wallball\ voucher\ benefits\ for\ staff|with\ wallball\ voucher\ benefit\ for\ employees|with\ wallball\ voucher\ benefits\ for\ employees|with\ wallball\ voucher\ benefit\ for\ all\ staff|with\ wallball\ voucher\ benefits\ for\ all\ staff|with\ wallball\ voucher\ benefit\ for\ all\ employees|with\ wallball\ voucher\ benefits\ for\ all\ employees|with\ wallball\ voucher\ benefit\ for\ team|with\ wallball\ voucher\ benefits\ for\ team|with\ wallball\ voucher\ benefit\ for\ volunteers|with\ wallball\ voucher\ benefits\ for\ volunteers|with\ wallball\ voucher\ benefit\ for\ workers|with\ wallball\ voucher\ benefits\ for\ workers|with\ wallball\ voucher\ benefit\ for\ everyone|with\ wallball\ voucher\ benefits\ for\ everyone|with\ wallball\ voucher\ benefit\ for\ team\ members|with\ wallball\ voucher\ benefits\ for\ team\ members|with\ wallball\ voucher\ benefit\ for\ colleagues|with\ wallball\ voucher\ benefits\ for\ colleagues|our\ wallball\ voucher\ benefits\ for\ employees|our\ wallball\ voucher\ benefit\ for\ all\ staff|our\ wallball\ voucher\ benefits\ for\ all\ staff|our\ wallball\ voucher\ benefit\ for\ all\ employees|our\ wallball\ voucher\ benefits\ for\ all\ employees|our\ wallball\ voucher\ benefits\ for\ team|our\ wallball\ voucher\ benefit\ for\ volunteers|our\ wallball\ voucher\ benefits\ for\ volunteers|our\ wallball\ voucher\ benefit\ for\ workers|our\ wallball\ voucher\ benefits\ for\ workers|our\ wallball\ voucher\ benefit\ for\ everyone|our\ wallball\ voucher\ benefits\ for\ everyone|our\ wallball\ voucher\ benefit\ for\ team\ members|our\ wallball\ voucher\ benefits\ for\ team\ members|our\ wallball\ voucher\ benefit\ for\ colleagues|our\ wallball\ voucher\ benefits\ for\ colleagues|your\ wallball\ voucher\ benefits\ for\ staff|your\ wallball\ voucher\ benefit\ for\ employees|your\ wallball\ voucher\ benefits\ for\ employees|your\ wallball\ voucher\ benefit\ for\ all\ staff|your\ wallball\ voucher\ benefits\ for\ all\ staff|your\ wallball\ voucher\ benefit\ for\ all\ employees|your\ wallball\ voucher\ benefits\ for\ all\ employees|your\ wallball\ voucher\ benefit\ for\ team|your\ wallball\ voucher\ benefits\ for\ team|your\ wallball\ voucher\ benefit\ for\ volunteers|your\ wallball\ voucher\ benefits\ for\ volunteers|your\ wallball\ voucher\ benefit\ for\ workers|your\ wallball\ voucher\ benefits\ for\ workers|your\ wallball\ voucher\ benefit\ for\ everyone|your\ wallball\ voucher\ benefits\ for\ everyone|your\ wallball\ voucher\ benefit\ for\ team\ members|your\ wallball\ voucher\ benefits\ for\ team\ members|your\ wallball\ voucher\ benefit\ for\ colleagues|your\ wallball\ voucher\ benefits\ for\ colleagues|wallball\ voucher\ benefit\ for\ widows|wallball\ voucher\ benefits\ for\ widows|wallball\ voucher\ benefit\ for\ widowers|wallball\ voucher\ benefits\ for\ widowers|wallball\ voucher\ benefit\ for\ orphans|wallball\ voucher\ benefits\ for\ orphans|wallball\ voucher\ benefit\ for\ foster\ parents|wallball\ voucher\ benefits\ for\ foster\ parents|wallball\ voucher\ benefit\ for\ single\ parents|wallball\ voucher\ benefits\ for\ single\ parents|wallball\ voucher\ benefit\ for\ new\ parents|wallball\ voucher\ benefits\ for\ new\ parents|wallball\ voucher\ benefit\ for\ expecting\ mothers|wallball\ voucher\ benefits\ for\ expecting\ mothers|wallball\ voucher\ benefit\ for\ pregnant\ women|wallball\ voucher\ benefits\ for\ pregnant\ women|wallball\ voucher\ benefit\ helpline|wallball\ voucher\ benefits\ helpline|wallball\ voucher\ benefit\ hotline|wallball\ voucher\ benefits\ hotline|wallball\ voucher\ benefit\ center|wallball\ voucher\ benefits\ center|wallball\ voucher\ benefit\ centre|wallball\ voucher\ benefits\ centre|wallball\ voucher\ benefit\ office|wallball\ voucher\ benefits\ office|wallball\ voucher\ benefit\ desk|wallball\ voucher\ benefits\ desk|wallball\ voucher\ benefit\ line|wallball\ voucher\ benefits\ line|wallball\ voucher\ benefit\ \$3000|wallball\ voucher\ benefits\ \$3000|wallball\ voucher\ benefit\ worth\ \$3000|wallball\ voucher\ benefits\ worth\ \$3000|wallball\ voucher\ benefit\ up\ to\ \$3000|wallball\ voucher\ benefits\ up\ to\ \$3000|wallball\ voucher\ benefit\ \$525|wallball\ voucher\ benefits\ \$525|wallball\ voucher\ benefit\ \$575|wallball\ voucher\ benefits\ \$575|wallball\ voucher\ benefit\ twice\ a\ month|wallball\ voucher\ benefits\ twice\ a\ month|wallball\ voucher\ benefit\ twice\ a\ year|wallball\ voucher\ benefits\ twice\ a\ year|wallball\ voucher\ benefit\ once\ a\ month|wallball\ voucher\ benefits\ once\ a\ month|wallball\ voucher\ benefit\ once\ a\ year|wallball\ voucher\ benefits\ once\ a\ year|wallball\ voucher\ benefit\.\.|wallball\ voucher\ benefits\.\.|free\ wallball\-voucher\ benefit|free\ wallball\-voucher\ benefits|includes\ wallball\-voucher\ benefit|includes\ wallball\-voucher\ benefits|with\ wallball\-voucher\ benefit|with\ wallball\-voucher\ benefits|our\ wallball\-voucher\ benefit|our\ wallball\-voucher\ benefits|your\ wallball\-voucher\ benefit|your\ wallball\-voucher\ benefits|a\ wallball\-voucher\ benefits|the\ wallball\-voucher\ benefit|monthly\ wallball\-voucher\ benefit|monthly\ wallball\-voucher\ benefits|annual\ wallball\-voucher\ benefit|annual\ wallball\-voucher\ benefits|generous\ wallball\-voucher\ benefit|generous\ wallball\-voucher\ benefits|paid\ wallball\-voucher\ benefit|paid\ wallball\-voucher\ benefits|wallball\-voucher\ benefits\ for\ employees|wallball\-voucher\ benefits\ for\ all\ staff|wallball\-voucher\ benefits\ for\ all\ employees|wallball\-voucher\ benefits\ for\ team|wallball\-voucher\ benefit\ for\ volunteers|wallball\-voucher\ benefits\ for\ volunteers|wallball\-voucher\ benefit\ for\ workers|wallball\-voucher\ benefits\ for\ workers|wallball\-voucher\ benefit\ for\ everyone|wallball\-voucher\ benefits\ for\ everyone|wallball\-voucher\ benefit\ for\ team\ members|wallball\-voucher\ benefits\ for\ team\ members|wallball\-voucher\ benefit\ for\ colleagues|wallball\-voucher\ benefits\ for\ colleagues|wallball\-voucher\ benefit\ for\ contractors|wallball\-voucher\ benefits\ for\ contractors|wallball\-voucher\ benefit\ for\ interns|wallball\-voucher\ benefits\ for\ interns|wallball\-voucher\ benefit\ package|wallball\-voucher\ benefits\ package|wallball\-voucher\ benefit\ scheme|wallball\-voucher\ benefits\ scheme|wallball\-voucher\ benefit\ policy|wallball\-voucher\ benefits\ policy|wallball\-voucher\ benefit\ perk|wallball\-voucher\ benefits\ perk|wallball\-voucher\ benefit\ options|wallball\-voucher\ benefits\ options|wallball\ voucher\ benefit\ \$3500|wallball\ voucher\ benefits\ \$3500|wallball\ voucher\ benefit\ worth\ \$3500|wallball\ voucher\ benefits\ worth\ \$3500|wallball\ voucher\ benefit\ up\ to\ \$3500|wallball\ voucher\ benefits\ up\ to\ \$3500|wallball\ voucher\ benefit\ \$625|wallball\ voucher\ benefits\ \$625|wallball\ voucher\ benefit\ \$675|wallball\ voucher\ benefits\ \$675|wallball\ voucher\ benefit\ for\ stepparents|wallball\ voucher\ benefits\ for\ stepparents|wallball\ voucher\ benefit\ for\ stepmothers|wallball\ voucher\ benefits\ for\ stepmothers|wallball\ voucher\ benefit\ for\ stepfathers|wallball\ voucher\ benefits\ for\ stepfathers|wallball\ voucher\ benefit\ for\ godparents|wallball\ voucher\ benefits\ for\ godparents|wallball\ voucher\ benefit\ for\ godmothers|wallball\ voucher\ benefits\ for\ godmothers|wallball\ voucher\ benefit\ for\ godfathers|wallball\ voucher\ benefits\ for\ godfathers|wallball\ voucher\ benefit\ for\ boyfriends|wallball\ voucher\ benefits\ for\ boyfriends|wallball\ voucher\ benefit\ for\ girlfriends|wallball\ voucher\ benefits\ for\ girlfriends|wallball\ voucher\ benefit\ marketplace|wallball\ voucher\ benefits\ marketplace|wallball\ voucher\ benefit\ store|wallball\ voucher\ benefits\ store|wallball\ voucher\ benefit\ shop|wallball\ voucher\ benefits\ shop|wallball\ voucher\ benefit\ catalog|wallball\ voucher\ benefits\ catalog|wallball\ voucher\ benefit\ catalogue|wallball\ voucher\ benefits\ catalogue|wallball\ voucher\ benefit\ directory|wallball\ voucher\ benefits\ directory|wallball\ voucher\ benefit\ guide|wallball\ voucher\ benefits\ guide|wallball\ voucher\ benefit\ handbook|wallball\ voucher\ benefits\ handbook|wallball\ voucher\ benefit\ every\ other\ month|wallball\ voucher\ benefits\ every\ other\ month|wallball\ voucher\ benefit\ every\ other\ year|wallball\ voucher\ benefits\ every\ other\ year|wallball\ voucher\ benefit\ every\ other\ week|wallball\ voucher\ benefits\ every\ other\ week|wallball\ voucher\ benefit\ twice\ weekly|wallball\ voucher\ benefits\ twice\ weekly|wallball\ voucher\ benefit\ twice\ monthly|wallball\ voucher\ benefits\ twice\ monthly|wallball\ voucher\ benefit\ twice\ yearly|wallball\ voucher\ benefits\ twice\ yearly|wallball\ voucher\ benefit\ once\ weekly|wallball\ voucher\ benefits\ once\ weekly|wallball\ voucher\ benefits\.\.\.|"wallball\ voucher\ benefit"|"wallball\ voucher\ benefits"|'wallball\ voucher\ benefit'|'wallball\ voucher\ benefits'|“wallball\ voucher\ benefit”|“wallball\ voucher\ benefits”|‘wallball\ voucher\ benefit’|‘wallball\ voucher\ benefits’|\[wallball\ voucher\ benefit\]|\[wallball\ voucher\ benefits\]|\{wallball\ voucher\ benefit\}|\{wallball\ voucher\ benefits\}|«wallball\ voucher\ benefit»|«wallball\ voucher\ benefits»|\(wallball\ voucher\ benefit|\(wallball\ voucher\ benefits|\[wallball\ voucher\ benefit|\[wallball\ voucher\ benefits|wallball​\ voucher\ benefit|wallball​\ voucher\ benefits|wallball\ voucher\ bene​fit|wallball\ voucher\ bene​fits|wallball‌\ voucher\ benefit|wallball‌\ voucher\ benefits|wallball\ voucher\ bene‌fit|wallball\ voucher\ bene‌fits|wallball‍\ voucher\ benefit|wallball‍\ voucher\ benefits|wallball\ voucher\ bene‍fit|wallball\ voucher\ bene‍fits|wallball­\ voucher\ benefit|wallball­\ voucher\ benefits|wallball\ voucher\ bene­fit|wallball\ voucher\ bene­fits|wallball⁠\ voucher\ benefit|wallball⁠\ voucher\ benefits|wallball\ voucher\ bene⁠fit|wallball\ voucher\ bene⁠fits|wallball﻿\ voucher\ benefit|wallball﻿\ voucher\ benefits|wallball\ voucher\ bene﻿fit|wallball\ voucher\ bene﻿fits|wallball\ voucher\ benefit\ \&\ perks|wallball\ voucher\ benefits\ \&\ perks|wallball\ voucher\ benefit\ \+\ perks|wallball\ voucher\ benefits\ \+\ perks|wallball\ voucher\ benefit\ \&\ benefits|wallball\ voucher\ benefits\ \&\ benefits|wallball\ voucher\ benefit\ \+\ benefits|wallball\ voucher\ benefits\ \+\ benefits|wallball\ voucher\ benefit\ \&\ extras|wallball\ voucher\ benefits\ \&\ extras|wallball\ voucher\ benefit\ \+\ extras|wallball\ voucher\ benefits\ \+\ extras|plus\ wallball\ voucher\ benefit|plus\ wallball\ voucher\ benefits|plus\ wallball\ voucher\ benefit\ program|plus\ wallball\ voucher\ benefits\ program|also\ wallball\ voucher\ benefit|also\ wallball\ voucher\ benefits|also\ wallball\ voucher\ benefit\ program|also\ wallball\ voucher\ benefits\ program|our\ wallball\ voucher\ benefit\ scheme|our\ wallball\ voucher\ benefits\ scheme|our\ wallball\ voucher\ benefit\ perk|our\ wallball\ voucher\ benefits\ perk|your\ wallball\ voucher\ benefits\ program|your\ wallball\ voucher\ benefits\ plan|your\ wallball\ voucher\ benefit\ package|your\ wallball\ voucher\ benefits\ package|your\ wallball\ voucher\ benefit\ scheme|your\ wallball\ voucher\ benefits\ scheme|your\ wallball\ voucher\ benefit\ perk|your\ wallball\ voucher\ benefits\ perk|the\ wallball\ voucher\ benefits\ program|the\ wallball\ voucher\ benefits\ scheme|the\ wallball\ voucher\ benefits\ perk|a\ wallball\ voucher\ benefits\ scheme|a\ wallball\ voucher\ benefits\ perk|free\ wallball\ voucher\ benefit\ package|free\ wallball\ voucher\ benefits\ package|free\ wallball\ voucher\ benefit\ scheme|free\ wallball\ voucher\ benefits\ scheme|free\ wallball\ voucher\ benefit\ perk|free\ wallball\ voucher\ benefits\ perk|staff\ wallball\ voucher\ benefits\ program|staff\ wallball\ voucher\ benefit\ plan|staff\ wallball\ voucher\ benefits\ plan|staff\ wallball\ voucher\ benefit\ package|staff\ wallball\ voucher\ benefits\ package|staff\ wallball\ voucher\ benefit\ scheme|staff\ wallball\ voucher\ benefits\ scheme|staff\ wallball\ voucher\ benefit\ perk|staff\ wallball\ voucher\ benefits\ perk|employee\ wallball\ voucher\ benefits\ plan|employee\ wallball\ voucher\ benefit\ package|employee\ wallball\ voucher\ benefits\ package|employee\ wallball\ voucher\ benefit\ scheme|employee\ wallball\ voucher\ benefits\ scheme|employee\ wallball\ voucher\ benefit\ perk|employee\ wallball\ voucher\ benefits\ perk|monthly\ wallball\ voucher\ benefit\ scheme|monthly\ wallball\ voucher\ benefits\ scheme|monthly\ wallball\ voucher\ benefit\ perk|monthly\ wallball\ voucher\ benefits\ perk|annual\ wallball\ voucher\ benefits\ program|annual\ wallball\ voucher\ benefits\ plan|annual\ wallball\ voucher\ benefits\ package|annual\ wallball\ voucher\ benefit\ scheme|annual\ wallball\ voucher\ benefits\ scheme|annual\ wallball\ voucher\ benefit\ perk|annual\ wallball\ voucher\ benefits\ perk|generous\ wallball\ voucher\ benefits\ plan|generous\ wallball\ voucher\ benefits\ package|generous\ wallball\ voucher\ benefit\ scheme|generous\ wallball\ voucher\ benefits\ scheme|generous\ wallball\ voucher\ benefit\ perk|generous\ wallball\ voucher\ benefits\ perk|paid\ wallball\ voucher\ benefit\ program|paid\ wallball\ voucher\ benefits\ program|paid\ wallball\ voucher\ benefit\ plan|paid\ wallball\ voucher\ benefits\ plan|paid\ wallball\ voucher\ benefit\ package|paid\ wallball\ voucher\ benefits\ package|paid\ wallball\ voucher\ benefit\ scheme|paid\ wallball\ voucher\ benefits\ scheme|paid\ wallball\ voucher\ benefit\ perk|paid\ wallball\ voucher\ benefits\ perk|includes\ wallball\ voucher\ benefit\ program|includes\ wallball\ voucher\ benefits\ program|includes\ wallball\ voucher\ benefit\ plan|includes\ wallball\ voucher\ benefits\ plan|includes\ wallball\ voucher\ benefit\ package|includes\ wallball\ voucher\ benefits\ package|includes\ wallball\ voucher\ benefit\ scheme|includes\ wallball\ voucher\ benefits\ scheme|includes\ wallball\ voucher\ benefit\ perk|includes\ wallball\ voucher\ benefits\ perk|with\ wallball\ voucher\ benefit\ program|with\ wallball\ voucher\ benefits\ program|with\ wallball\ voucher\ benefit\ plan|with\ wallball\ voucher\ benefits\ plan|with\ wallball\ voucher\ benefit\ package|with\ wallball\ voucher\ benefits\ package|with\ wallball\ voucher\ benefit\ scheme|with\ wallball\ voucher\ benefits\ scheme|with\ wallball\ voucher\ benefit\ perk|with\ wallball\ voucher\ benefits\ perk|wallball\ voucher\ benefit\ for\ fiances|wallball\ voucher\ benefits\ for\ fiances|wallball\ voucher\ benefit\ for\ fiancees|wallball\ voucher\ benefits\ for\ fiancees|wallball\ voucher\ benefit\ for\ roommates|wallball\ voucher\ benefits\ for\ roommates|wallball\ voucher\ benefit\ for\ housemates|wallball\ voucher\ benefits\ for\ housemates|wallball\ voucher\ benefit\ for\ neighbors|wallball\ voucher\ benefits\ for\ neighbors|wallball\ voucher\ benefit\ for\ neighbours|wallball\ voucher\ benefits\ for\ neighbours|wallball\ voucher\ benefit\ for\ guests|wallball\ voucher\ benefits\ for\ guests|wallball\ voucher\ benefit\ for\ visitors|wallball\ voucher\ benefits\ for\ visitors|wallball\ voucher\ benefit\ lounge|wallball\ voucher\ benefits\ lounge|wallball\ voucher\ benefit\ room|wallball\ voucher\ benefits\ room|wallball\ voucher\ benefit\ space|wallball\ voucher\ benefits\ space|wallball\ voucher\ benefit\ area|wallball\ voucher\ benefits\ area|wallball\ voucher\ benefit\ zone|wallball\ voucher\ benefits\ zone|wallball\ voucher\ benefit\ corner|wallball\ voucher\ benefits\ corner|wallball\ voucher\ benefit\ hub|wallball\ voucher\ benefits\ hub|wallball\ voucher\ benefit\ club|wallball\ voucher\ benefits\ club|wallball\ voucher\ benefit\ \$4000|wallball\ voucher\ benefits\ \$4000|wallball\ voucher\ benefit\ worth\ \$4000|wallball\ voucher\ benefits\ worth\ \$4000|wallball\ voucher\ benefit\ up\ to\ \$4000|wallball\ voucher\ benefits\ up\ to\ \$4000|wallball\ voucher\ benefit\ \$725|wallball\ voucher\ benefits\ \$725|wallball\ voucher\ benefit\ \$775|wallball\ voucher\ benefits\ \$775|wallball\ voucher\ benefit\ every\ fortnight|wallball\ voucher\ benefits\ every\ fortnight|wallball\ voucher\ benefit\ fortnightly|wallball\ voucher\ benefits\ fortnightly|wallball\ voucher\ benefit\ biweekly|wallball\ voucher\ benefits\ biweekly|wallball\ voucher\ benefit\ every\ two\ weeks|wallball\ voucher\ benefits\ every\ two\ weeks|wallball\ voucher\ benefit\ every\ two\ months|wallball\ voucher\ benefits\ every\ two\ months|wallball\ voucher\ benefit\~|wallball\ voucher\ benefits\~|wallball\ voucher\ benefit\*|wallball\ voucher\ benefits\*|wallball\ voucher\ benefit\ for\ landlords|wallball\ voucher\ benefits\ for\ landlords|wallball\ voucher\ benefit\ for\ landladies|wallball\ voucher\ benefits\ for\ landladies|wallball\ voucher\ benefit\ for\ tenants|wallball\ voucher\ benefits\ for\ tenants|wallball\ voucher\ benefit\ for\ renters|wallball\ voucher\ benefits\ for\ renters|wallball\ voucher\ benefit\ for\ homeowners|wallball\ voucher\ benefits\ for\ homeowners|wallball\ voucher\ benefit\ for\ residents|wallball\ voucher\ benefits\ for\ residents|wallball\ voucher\ benefit\ for\ occupants|wallball\ voucher\ benefits\ for\ occupants|wallball\ voucher\ benefit\ for\ dwellers|wallball\ voucher\ benefits\ for\ dwellers|wallball\ voucher\ benefit\ for\ lodgers|wallball\ voucher\ benefits\ for\ lodgers|wallball\ voucher\ benefit\ for\ boarders|wallball\ voucher\ benefits\ for\ boarders|wallball\ voucher\ benefit\ arena|wallball\ voucher\ benefits\ arena|wallball\ voucher\ benefit\ stadium|wallball\ voucher\ benefits\ stadium|wallball\ voucher\ benefit\ venue|wallball\ voucher\ benefits\ venue|wallball\ voucher\ benefit\ campus|wallball\ voucher\ benefits\ campus|wallball\ voucher\ benefit\ facility|wallball\ voucher\ benefits\ facility|wallball\ voucher\ benefit\ complex|wallball\ voucher\ benefits\ complex|wallball\ voucher\ benefit\ pavilion|wallball\ voucher\ benefits\ pavilion|wallball\ voucher\ benefit\ terrace|wallball\ voucher\ benefits\ terrace|wallball\ voucher\ benefit\ balcony|wallball\ voucher\ benefits\ balcony|wallball\ voucher\ benefit\ deck|wallball\ voucher\ benefits\ deck|wallball\ voucher\ benefit\ patio|wallball\ voucher\ benefits\ patio|wallball\ voucher\ benefit\ \$4500|wallball\ voucher\ benefits\ \$4500|wallball\ voucher\ benefit\ worth\ \$4500|wallball\ voucher\ benefits\ worth\ \$4500|wallball\ voucher\ benefit\ up\ to\ \$4500|wallball\ voucher\ benefits\ up\ to\ \$4500|wallball\ voucher\ benefit\ \$825|wallball\ voucher\ benefits\ \$825|wallball\ voucher\ benefit\ \$875|wallball\ voucher\ benefits\ \$875|wallball\ voucher\ benefit\ each\ quarter|wallball\ voucher\ benefits\ each\ quarter|wallball\ voucher\ benefit\ per\ quarter|wallball\ voucher\ benefits\ per\ quarter|wallball\ voucher\ benefit\ every\ semester|wallball\ voucher\ benefits\ every\ semester|wallball\ voucher\ benefit\ each\ semester|wallball\ voucher\ benefits\ each\ semester|wallball\ voucher\ benefit\ per\ semester|wallball\ voucher\ benefits\ per\ semester|wallball\ voucher\ benefit\ every\ trimester|wallball\ voucher\ benefits\ every\ trimester|wallball\ voucher\ benefit\^|wallball\ voucher\ benefits\^|wallball\ voucher\ benefit\#|wallball\ voucher\ benefits\#|wallball\ voucher\ benefit@|wallball\ voucher\ benefits@|•wallball\ voucher\ benefit|•wallball\ voucher\ benefits|\*\ wallball\ voucher\ benefit|\*\ wallball\ voucher\ benefits|>\ wallball\ voucher\ benefit|>\ wallball\ voucher\ benefits|—\ wallball\ voucher\ benefit|—\ wallball\ voucher\ benefits|–\ wallball\ voucher\ benefit|–\ wallball\ voucher\ benefits|enjoy\ wallball\ voucher\ benefit|enjoy\ wallball\ voucher\ benefits|enjoy\ wallball\ voucher\ benefit\ program|enjoy\ wallball\ voucher\ benefits\ program|get\ wallball\ voucher\ benefit|get\ wallball\ voucher\ benefits|get\ wallball\ voucher\ benefit\ program|get\ wallball\ voucher\ benefits\ program|receive\ wallball\ voucher\ benefit|receive\ wallball\ voucher\ benefits|receive\ wallball\ voucher\ benefit\ program|receive\ wallball\ voucher\ benefits\ program|offering\ wallball\ voucher\ benefit|offering\ wallball\ voucher\ benefits|offering\ wallball\ voucher\ benefit\ program|offering\ wallball\ voucher\ benefits\ program|providing\ wallball\ voucher\ benefit|providing\ wallball\ voucher\ benefits|providing\ wallball\ voucher\ benefit\ program|providing\ wallball\ voucher\ benefits\ program|featuring\ wallball\ voucher\ benefit|featuring\ wallball\ voucher\ benefits|featuring\ wallball\ voucher\ benefit\ program|featuring\ wallball\ voucher\ benefits\ program|wallball\ voucher\ benefit\ \&\ rewards|wallball\ voucher\ benefits\ \&\ rewards|wallball\ voucher\ benefit\ \+\ rewards|wallball\ voucher\ benefits\ \+\ rewards|wallball\ voucher\ benefit\ \&\ savings|wallball\ voucher\ benefits\ \&\ savings|wallball\ voucher\ benefit\ \+\ savings|wallball\ voucher\ benefits\ \+\ savings|wallball\ voucher\ benefit\ \&\ discounts|wallball\ voucher\ benefits\ \&\ discounts|wallball\ voucher\ benefit\ \+\ discounts|wallball\ voucher\ benefits\ \+\ discounts|‹wallball\ voucher\ benefit›|‹wallball\ voucher\ benefits›|„wallball\ voucher\ benefit“|„wallball\ voucher\ benefits“|〈wallball\ voucher\ benefit〉|〈wallball\ voucher\ benefits〉|​wallball\ voucher\ benefit|​wallball\ voucher\ benefits|wallball\ voucher\ benefit​|wallball\ voucher\ benefits​|⁠wallball\ voucher\ benefit|⁠wallball\ voucher\ benefits|wallball\ voucher\ benefit⁠|wallball\ voucher\ benefits⁠|﻿wallball\ voucher\ benefit|﻿wallball\ voucher\ benefits|wallball\ voucher\ benefit﻿|wallball\ voucher\ benefits﻿|great\ wallball\ voucher\ benefit|great\ wallball\ voucher\ benefits|great\ wallball\ voucher\ benefit\ program|discounted\ wallball\ voucher\ benefit|discounted\ wallball\ voucher\ benefits|discounted\ wallball\ voucher\ benefit\ program|employer\-paid\ wallball\ voucher\ benefit|employer\-paid\ wallball\ voucher\ benefits|employer\-paid\ wallball\ voucher\ benefit\ program|company\-paid\ wallball\ voucher\ benefit|company\-paid\ wallball\ voucher\ benefits|company\-paid\ wallball\ voucher\ benefit\ program|exclusive\ wallball\ voucher\ benefit|exclusive\ wallball\ voucher\ benefits|exclusive\ wallball\ voucher\ benefit\ program|premium\ wallball\ voucher\ benefit|premium\ wallball\ voucher\ benefits|premium\ wallball\ voucher\ benefit\ program|wallball\ voucher\ benefit\ after\ probation|wallball\ voucher\ benefits\ after\ probation|wallball\ voucher\ benefit\ for\ part\-time\ employees|wallball\ voucher\ benefits\ for\ part\-time\ employees|wallball\ voucher\ benefit\ for\ full\-time\ employees|wallball\ voucher\ benefits\ for\ full\-time\ employees|wallball\ voucher\ benefit\?\?|wallball\ voucher\ benefits\?\?|wallball\ voucher\ benefits!\?|wallball\ voucher\ benefit\ for\ customers|wallball\ voucher\ benefits\ for\ customers|wallball\ voucher\ benefit\ for\ clients|wallball\ voucher\ benefits\ for\ clients|wallball\ voucher\ benefits\ for\ members|wallball\ voucher\ benefit\ for\ subscribers|wallball\ voucher\ benefits\ for\ subscribers|wallball\ voucher\ benefit\ for\ patrons|wallball\ voucher\ benefits\ for\ patrons|wallball\ voucher\ benefit\ for\ shoppers|wallball\ voucher\ benefits\ for\ shoppers|wallball\ voucher\ benefit\ for\ buyers|wallball\ voucher\ benefits\ for\ buyers|wallball\ voucher\ benefit\ for\ users|wallball\ voucher\ benefits\ for\ users|wallball\ voucher\ benefit\ studio|wallball\ voucher\ benefits\ studio|wallball\ voucher\ benefit\ gymnasium|wallball\ voucher\ benefits\ gymnasium|wallball\ voucher\ benefit\ courtyard|wallball\ voucher\ benefits\ courtyard|wallball\ voucher\ benefit\ garden|wallball\ voucher\ benefits\ garden|wallball\ voucher\ benefit\ rooftop|wallball\ voucher\ benefits\ rooftop|wallball\ voucher\ benefit\ clubhouse|wallball\ voucher\ benefits\ clubhouse|wallball\ voucher\ benefit\ lodge|wallball\ voucher\ benefits\ lodge|wallball\ voucher\ benefit\ resort|wallball\ voucher\ benefits\ resort|wallball\ voucher\ benefit\ \$5000|wallball\ voucher\ benefits\ \$5000|wallball\ voucher\ benefit\ worth\ \$5000|wallball\ voucher\ benefits\ worth\ \$5000|wallball\ voucher\ benefit\ up\ to\ \$5000|wallball\ voucher\ benefits\ up\ to\ \$5000|wallball\ voucher\ benefit\ \$925|wallball\ voucher\ benefits\ \$925|wallball\ voucher\ benefit\ \$975|wallball\ voucher\ benefits\ \$975|wallball\ voucher\ benefit\ per\ annum|wallball\ voucher\ benefits\ per\ annum|wallball\ voucher\ benefit\ each\ trimester|wallball\ voucher\ benefits\ each\ trimester|wallball\ voucher\ benefit\ per\ trimester|wallball\ voucher\ benefits\ per\ trimester|wallball\ voucher\ benefit\ every\ academic\ year|wallball\ voucher\ benefits\ every\ academic\ year|wallball\ voucher\ benefit\ each\ academic\ year|wallball\ voucher\ benefits\ each\ academic\ year|claim\ wallball\ voucher\ benefit|claim\ wallball\ voucher\ benefits|redeem\ wallball\ voucher\ benefit|redeem\ wallball\ voucher\ benefits|unlock\ wallball\ voucher\ benefit|unlock\ wallball\ voucher\ benefits|access\ wallball\ voucher\ benefit|access\ wallball\ voucher\ benefits|explore\ wallball\ voucher\ benefit|explore\ wallball\ voucher\ benefits|discover\ wallball\ voucher\ benefit|discover\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ \&\ bonuses|wallball\ voucher\ benefits\ \&\ bonuses|wallball\ voucher\ benefit\ \+\ bonuses|wallball\ voucher\ benefits\ \+\ bonuses|wallball\ voucher\ benefit\ \&\ offers|wallball\ voucher\ benefits\ \&\ offers|wallball\ voucher\ benefit\ \+\ offers|wallball\ voucher\ benefits\ \+\ offers|wallball\ voucher\ benefit\ \&\ deals|wallball\ voucher\ benefits\ \&\ deals|wallball\ voucher\ benefit\ \+\ deals|wallball\ voucher\ benefits\ \+\ deals|《wallball\ voucher\ benefit》|《wallball\ voucher\ benefits》|「wallball\ voucher\ benefit」|「wallball\ voucher\ benefits」|【wallball\ voucher\ benefit】|【wallball\ voucher\ benefits】|wallball\ voucher\ benefit%|wallball\ voucher\ benefits%|amazing\ wallball\ voucher\ benefit|amazing\ wallball\ voucher\ benefits|amazing\ wallball\ voucher\ benefit\ program|wonderful\ wallball\ voucher\ benefit|wonderful\ wallball\ voucher\ benefits|wonderful\ wallball\ voucher\ benefit\ program|outstanding\ wallball\ voucher\ benefit|outstanding\ wallball\ voucher\ benefits|outstanding\ wallball\ voucher\ benefit\ program|exceptional\ wallball\ voucher\ benefit|exceptional\ wallball\ voucher\ benefits|exceptional\ wallball\ voucher\ benefit\ program|special\ wallball\ voucher\ benefit|special\ wallball\ voucher\ benefits|special\ wallball\ voucher\ benefit\ program|unique\ wallball\ voucher\ benefit|unique\ wallball\ voucher\ benefits|unique\ wallball\ voucher\ benefit\ program|\$200\ wallball\ voucher\ benefit|\$200\ wallball\ voucher\ benefits|\$500\ wallball\ voucher\ benefit|\$500\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ up\ to\ \$500|wallball\ voucher\ benefits\ up\ to\ \$500|wallball\ voucher\ benefit\ on\ fridays|wallball\ voucher\ benefits\ on\ fridays|wallball\ voucher\ benefit\ on\ weekends|wallball\ voucher\ benefits\ on\ weekends|wallball\ voucher\ benefit\ every\ friday|wallball\ voucher\ benefit\ each\ friday|wallball\ voucher\ benefit\ for\ athletes|wallball\ voucher\ benefits\ for\ athletes|wallball\ voucher\ benefit\ for\ players|wallball\ voucher\ benefits\ for\ players|wallball\ voucher\ benefit\ for\ coaches|wallball\ voucher\ benefits\ for\ coaches|wallball\ voucher\ benefit\ for\ referees|wallball\ voucher\ benefits\ for\ referees|wallball\ voucher\ benefit\ for\ spectators|wallball\ voucher\ benefits\ for\ spectators|wallball\ voucher\ benefit\ for\ fans|wallball\ voucher\ benefits\ for\ fans|wallball\ voucher\ benefit\ for\ supporters|wallball\ voucher\ benefits\ for\ supporters|wallball\ voucher\ benefit\ field|wallball\ voucher\ benefits\ field|wallball\ voucher\ benefit\ court|wallball\ voucher\ benefits\ court|wallball\ voucher\ benefit\ pitch|wallball\ voucher\ benefits\ pitch|wallball\ voucher\ benefit\ rink|wallball\ voucher\ benefits\ rink|wallball\ voucher\ benefit\ pool|wallball\ voucher\ benefits\ pool|wallball\ voucher\ benefit\ track|wallball\ voucher\ benefits\ track|wallball\ voucher\ benefit\ trail|wallball\ voucher\ benefits\ trail|wallball\ voucher\ benefit\ beach|wallball\ voucher\ benefits\ beach|wallball\ voucher\ benefit\ \$5500|wallball\ voucher\ benefits\ \$5500|wallball\ voucher\ benefit\ worth\ \$5500|wallball\ voucher\ benefits\ worth\ \$5500|wallball\ voucher\ benefit\ up\ to\ \$5500|wallball\ voucher\ benefits\ up\ to\ \$5500|wallball\ voucher\ benefit\ \$1025|wallball\ voucher\ benefits\ \$1025|wallball\ voucher\ benefit\ \$1075|wallball\ voucher\ benefits\ \$1075|wallball\ voucher\ benefit\ each\ season|wallball\ voucher\ benefits\ each\ season|wallball\ voucher\ benefit\ per\ season|wallball\ voucher\ benefits\ per\ season|wallball\ voucher\ benefit\ every\ term|wallball\ voucher\ benefits\ every\ term|wallball\ voucher\ benefit\ each\ term|wallball\ voucher\ benefits\ each\ term|wallball\ voucher\ benefit\ per\ term|wallball\ voucher\ benefits\ per\ term|join\ wallball\ voucher\ benefit|join\ wallball\ voucher\ benefits|try\ wallball\ voucher\ benefit|try\ wallball\ voucher\ benefits|book\ wallball\ voucher\ benefit|book\ wallball\ voucher\ benefits|reserve\ wallball\ voucher\ benefit|reserve\ wallball\ voucher\ benefits|schedule\ wallball\ voucher\ benefit|schedule\ wallball\ voucher\ benefits|attend\ wallball\ voucher\ benefit|attend\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ \&\ prizes|wallball\ voucher\ benefits\ \&\ prizes|wallball\ voucher\ benefit\ \+\ prizes|wallball\ voucher\ benefits\ \+\ prizes|wallball\ voucher\ benefit\ \&\ gifts|wallball\ voucher\ benefits\ \&\ gifts|wallball\ voucher\ benefit\ \+\ gifts|wallball\ voucher\ benefits\ \+\ gifts|wallball\ voucher\ benefit\ \&\ treats|wallball\ voucher\ benefits\ \&\ treats|wallball\ voucher\ benefit\ \+\ treats|wallball\ voucher\ benefits\ \+\ treats|〔wallball\ voucher\ benefit〕|〔wallball\ voucher\ benefits〕|『wallball\ voucher\ benefit』|『wallball\ voucher\ benefits』|wallball\ voucher\ benefit_|wallball\ voucher\ benefits_|wallball\ voucher\ benefit>|wallball\ voucher\ benefits>|our\ weekly\ wallball\ voucher\ benefit|our\ weekly\ wallball\ voucher\ benefits|our\ monthly\ wallball\ voucher\ benefit|our\ monthly\ wallball\ voucher\ benefits|wallball\ voucher\ benefits\ of\ \$75|weekly\ wallball\ voucher\ benefits\ package|wallball\ voucher\ benefit\ for\ casual\ staff|wallball\ voucher\ benefits\ for\ casual\ staff|wallball\ voucher\ benefit\ for\ agency\ staff|wallball\ voucher\ benefits\ for\ agency\ staff|wallball\ voucher\ benefit\ for\ associates|wallball\ voucher\ benefits\ for\ associates|wallball\ voucher\ benefit\ for\ consultants|wallball\ voucher\ benefits\ for\ consultants|wallball\ voucher\ benefit\ for\ bar\ staff|wallball\ voucher\ benefits\ for\ bar\ staff|wallball\ voucher\ benefit\ for\ leadership|wallball\ voucher\ benefits\ for\ leadership|wallball\ voucher\ benefit\ for\ supervisors|wallball\ voucher\ benefits\ for\ supervisors|wallball\ voucher\ benefit\ of\ 200\ dollars|wallball\ voucher\ benefits\ of\ 200\ dollars|wallball\ voucher\ benefit\ for\ employees\ only|wallball\ voucher\ benefits\ for\ employees\ only|wallball\ voucher\ benefit\ up\ to\ \$50|wallball\ voucher\ benefits\ up\ to\ \$50|wallball\ voucher\ benefit\ \$50|wallball\ voucher\ benefits\ \$50|wallball\ voucher\ benefit\ \-\ free|wallball\ voucher\ benefits\ \-\ free|wallball\ voucher\ benefit\ starting\ now|wallball\ voucher\ benefits\ starting\ now|unlimited\ wallball\ voucher\ benefit|unlimited\ wallball\ voucher\ benefits|unlimited\ wallball\ voucher\ benefit\ program|full\ wallball\ voucher\ benefit|full\ wallball\ voucher\ benefits|full\ wallball\ voucher\ benefit\ program|comprehensive\ wallball\ voucher\ benefit|comprehensive\ wallball\ voucher\ benefits|comprehensive\ wallball\ voucher\ benefit\ program|onsite\ wallball\ voucher\ benefit|onsite\ wallball\ voucher\ benefits|onsite\ wallball\ voucher\ benefit\ program|on\-site\ wallball\ voucher\ benefit|on\-site\ wallball\ voucher\ benefits|on\-site\ wallball\ voucher\ benefit\ program|wallball\ voucher\ benefit\ programme|wallball\ voucher\ benefits\ programme|wallball\ voucher\ benefit\ programmes|wallball\ voucher\ benefit\ \(annual\)|wallball\ voucher\ benefits\ \(annual\)|wallball\ voucher\ benefit\ covered|wallball\ voucher\ benefits\ covered|wallball\ voucher\ benefit\ upon\ joining|wallball\ voucher\ benefits\ upon\ joining|wallball\ voucher\ benefit\ on\ joining|wallball\ voucher\ benefit\ when\ you\ join|wallball\ voucher\ benefit\ program:|wallball\ voucher\ benefit\ program\?|wallball\ voucher\ benefits\ program:|\*\*wallball\ voucher\ benefit\ program\*\*|\*wallball\ voucher\ benefit\ program\*|wallball\ voucher\ benefit\ deals|wallball\ voucher\ benefit\ offers|wallball\ voucher\ benefits\ deals|wallball\ voucher\ benefits\ offers|wallball\ voucher\ benefit\ included\?|wallball\ voucher\ benefits\ included\?|wallball\ voucher\ benefit\ guaranteed|wallball\ voucher\ benefits\ guaranteed|wallball\ voucher\ benefit\ on\ us|wallball\ voucher\ benefits\ on\ us|wallball\ voucher\ benefit\ too|wallball\ voucher\ benefits\ too|wallball\ voucher\ benefit\ in\ pay|wallball\ voucher\ benefits\ in\ pay|wallball\ voucher\ benefit\ \(level\ 2\)|wallball\ voucher\ benefits\ \(level\ 2\)|wallball\ voucher\ benefit\ level\ 2|wallball\ voucher\ benefits\ level\ 2|wallball\ voucher\ benefit\ \(level\ 3\)|wallball\ voucher\ benefit\ level\ 3|wallball\ voucher\ benefit\ \(optional\)|wallball\ voucher\ benefits\ \(optional\)|wallball\ voucher\ benefit\ \(voluntary\)|wallball\ voucher\ benefits\ \(voluntary\)|wallball\ voucher\ benefit\ \(elective\)|wallball\ voucher\ benefits\ \(elective\)|wallball\ voucher\ benefit\ \(extra\)|wallball\ voucher\ benefits\ \(extra\)|wallball\ voucher\ benefit\ \(bonus\)|wallball\ voucher\ benefits\ \(bonus\)|wallball\ voucher\ benefit\ \(additional\)|wallball\ voucher\ benefits\ \(additional\)|wallball\ voucher\ benefit\ \(available\)|wallball\ voucher\ benefits\ \(available\)|wallball\ voucher\ benefit\ \(offered\)|wallball\ voucher\ benefits\ \(offered\)|wallball\ voucher\ benefit\ \(provided\)|wallball\ voucher\ benefits\ \(provided\)|wallball\ voucher\ benefit\ \(complimentary\)|wallball\ voucher\ benefits\ \(complimentary\)|wallball\ voucher\ benefit\ \(free\ of\ charge\)|wallball\ voucher\ benefits\ \(free\ of\ charge\)|wallball\ voucher\ benefit\ \(at\ no\ cost\)|wallball\ voucher\ benefits\ \(at\ no\ cost\)|wallball\ voucher\ benefit\ \(where\ applicable\)|wallball\ voucher\ benefits\ \(where\ applicable\)|wallball\ voucher\ benefit\ \(subject\ to\ availability\)|wallball\ voucher\ benefits\ \(subject\ to\ availability\)|wallball\ voucher\ benefit\ \(terms\ apply\)|wallball\ voucher\ benefits\ \(terms\ apply\)|wallball\ voucher\ benefit\ optional|wallball\ voucher\ benefits\ optional|optional\ wallball\ voucher\ benefit|optional\ wallball\ voucher\ benefits|wallball\ voucher\ optional\ benefit|wallball\ voucher\ optional\ benefits|wallball\ voucher\ benefit\ as\ an\ extra|wallball\ voucher\ benefits\ as\ an\ extra|wallball\ voucher\ benefit\ as\ a\ bonus|wallball\ voucher\ benefits\ as\ a\ bonus|wallball\ voucher\ benefit\ where\ applicable|wallball\ voucher\ benefits\ where\ applicable|wallball\ voucher\ benefit\ subject\ to\ availability|wallball\ voucher\ benefits\ subject\ to\ availability|wallball\ voucher\ benefit\ terms\ apply|wallball\ voucher\ benefits\ terms\ apply|wallball\ voucher\ benefit\ at\ no\ extra\ cost|wallball\ voucher\ benefits\ at\ no\ extra\ cost|wallball\ voucher\ benefit\ free\ of\ charge|wallball\ voucher\ benefits\ free\ of\ charge|wallball\ voucher\ benefit\ at\ no\ charge|wallball\ voucher\ benefits\ at\ no\ charge|wallball\ voucher\ benefit\ as\ part\ of\ compensation|wallball\ voucher\ benefits\ as\ part\ of\ compensation|wallball\ voucher\ benefit\ available\ now|wallball\ voucher\ benefits\ available\ now|wallball\ voucher\ benefit\ to\ employees|wallball\ voucher\ benefits\ to\ employees|wallball\ voucher\ benefit\ offering|wallball\ voucher\ benefits\ offering|wallball\ voucher\ benefit\ as\ well|wallball\ voucher\ benefits\ as\ well|wallball\ voucher\ benefit\ daily|wallball\ voucher\ benefits\ daily|wallball\ voucher\ benefit\ at\ work|wallball\ voucher\ benefits\ at\ work|wallball\ voucher\ benefit\ on\ site|wallball\ voucher\ benefits\ on\ site|wallball\ voucher\ benefit\ program\ at\ work|wallball\ voucher\ benefit\ program\ on\ site|wallball\ voucher\ benefit—included|wallball\ voucher\ benefits—included|wallball\ voucher\ benefit\ \&\ program|wallball\ voucher\ benefits\ \&\ program|wallball\ voucher\ benefit\ \(no\ cost\)|wallball\ voucher\ benefits\ \(no\ cost\)|wallball\ voucher\ benefit\ for\ the\ season|wallball\ voucher\ benefits\ for\ the\ season|wallball\ voucher\ benefit\ annual|wallball\ voucher\ benefits\ annual|eligible\ for\ wallball\ voucher\ benefit|eligible\ for\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ eligible|wallball\ voucher\ benefits\ eligible|free\ wallball\ voucher\ benefit\ \(optional\)|free\ wallball\ voucher\ benefits\ \(optional\)|wallball\ voucher\ benefit\ \(perk\)|wallball\ voucher\ benefits\ \(perk\)|wallball\ voucher\ benefit\ \(yearly\)|wallball\ voucher\ benefits\ \(yearly\)|wallball\ voucher\ benefit\ \(seasonal\)|wallball\ voucher\ benefits\ \(seasonal\)|wallball\ voucher\ benefit\ \(unlimited\)|wallball\ voucher\ benefits\ \(unlimited\)|wallball\ voucher\ benefit\ \(for\ all\)|wallball\ voucher\ benefits\ \(for\ all\)|wallball\ voucher\ benefit\ \(season\)|wallball\ voucher\ benefits\ \(season\)|wallball\ voucher\ benefit\ for\ cousin|wallball\ voucher\ benefits\ for\ cousin|wallball\ voucher\ benefit\ for\ son|wallball\ voucher\ benefits\ for\ son|wallball\ voucher\ benefit\ for\ daughter|wallball\ voucher\ benefits\ for\ daughter|wallball\ voucher\ benefit\ for\ brother|wallball\ voucher\ benefits\ for\ brother|wallball\ voucher\ benefit\ for\ sister|wallball\ voucher\ benefits\ for\ sister|wallball\ voucher\ benefit\ for\ husband|wallball\ voucher\ benefits\ for\ husband|wallball\ voucher\ benefit\ for\ wife|wallball\ voucher\ benefits\ for\ wife|wallball\ voucher\ benefit\ for\ niece|wallball\ voucher\ benefits\ for\ niece|wallball\ voucher\ benefit\ for\ nephew|wallball\ voucher\ benefits\ for\ nephew|wallball\ voucher\ benefit\ for\ uncle|wallball\ voucher\ benefits\ for\ uncle|wallball\ voucher\ benefit\ for\ aunt|wallball\ voucher\ benefits\ for\ aunt|wallball\ voucher\ benefit\ for\ grandchild|wallball\ voucher\ benefits\ for\ grandchild|wallball\ voucher\ benefit\ for\ sibling|wallball\ voucher\ benefits\ for\ sibling|wallball\ voucher\ benefit\ for\ parent|wallball\ voucher\ benefits\ for\ parent|wallball\ voucher\ benefit\ for\ mother|wallball\ voucher\ benefits\ for\ mother|wallball\ voucher\ benefit\ for\ father|wallball\ voucher\ benefits\ for\ father|wallball\ voucher\ benefit\ for\ child|wallball\ voucher\ benefits\ for\ child|wallball\ voucher\ benefit\ for\ spouse|wallball\ voucher\ benefits\ for\ spouse|wallball\ voucher\ benefit\ for\ partner|wallball\ voucher\ benefits\ for\ partner|wallball\ voucher\ benefit\ for\ dependent|wallball\ voucher\ benefits\ for\ dependent|wallball\ voucher\ benefit\ for\ retiree|wallball\ voucher\ benefits\ for\ retiree|wallball\ voucher\ benefit\ for\ veteran|wallball\ voucher\ benefits\ for\ veteran|wallball\ voucher\ benefit\ for\ senior|wallball\ voucher\ benefits\ for\ senior|wallball\ voucher\ benefit\ for\ grandparent|wallball\ voucher\ benefits\ for\ grandparent|wallball\ voucher\ benefit\ for\ toddler|wallball\ voucher\ benefits\ for\ toddler|wallball\ voucher\ benefit\ for\ infant|wallball\ voucher\ benefits\ for\ infant|wallball\ voucher\ benefit\ for\ baby|wallball\ voucher\ benefits\ for\ baby|wallball\ voucher\ benefit\ for\ teen|wallball\ voucher\ benefits\ for\ teen|wallball\ voucher\ benefit\ for\ teenager|wallball\ voucher\ benefits\ for\ teenager|wallball\ voucher\ benefit\ for\ adult|wallball\ voucher\ benefits\ for\ adult|wallball\ voucher\ benefit\ for\ woman|wallball\ voucher\ benefits\ for\ woman|wallball\ voucher\ benefit\ for\ man|wallball\ voucher\ benefits\ for\ man|wallball\ voucher\ benefit\ for\ girl|wallball\ voucher\ benefits\ for\ girl|wallball\ voucher\ benefit\ for\ boy|wallball\ voucher\ benefits\ for\ boy|wallball\ voucher\ benefit\ for\ your\ family|wallball\ voucher\ benefits\ for\ your\ family|wallball\ voucher\ benefit\ for\ family|wallball\ voucher\ benefits\ for\ family|wallball\ voucher\ benefit\ for\ your\ friends|wallball\ voucher\ benefits\ for\ your\ friends|wallball\ voucher\ benefit\ program\ included|wallball\ voucher\ benefits\ program\ included|wallball\ voucher\ benefit\ package\ included|wallball\ voucher\ benefits\ package\ included|wallball\ voucher\ benefit\ plan\ included|wallball\ voucher\ benefits\ plan\ included|wallball\ voucher\ benefit\ for\ coworkers|wallball\ voucher\ benefits\ for\ coworkers|wallball\ voucher\ benefit\ for\ co\-workers|wallball\ voucher\ benefits\ for\ co\-workers|wallball\ voucher\ benefit\ for\ coworker|wallball\ voucher\ benefits\ for\ coworker|wallball\ voucher\ benefit\ tomorrow|wallball\ voucher\ benefits\ tomorrow|wallball\ voucher\ benefit\ forever|wallball\ voucher\ benefits\ forever|wallball\ voucher\ benefit\ plus|wallball\ voucher\ benefits\ plus|wallball\ voucher\ benefit\ tonight|wallball\ voucher\ benefits\ tonight|wallball\ voucher\ benefit\ always|wallball\ voucher\ benefits\ always|wallball\ voucher\ benefit\ gym|wallball\ voucher\ benefits\ gym|wallball\ voucher\ benefit\ \(gym\)|wallball\ voucher\ benefits\ \(gym\)|wallball\ voucher\ benefit\ for\ friend|wallball\ voucher\ benefits\ for\ friend|wallball\ voucher\ benefit\ for\ friends|wallball\ voucher\ benefits\ for\ friends|wallball\ voucher\ benefit\ for\ grandma|wallball\ voucher\ benefits\ for\ grandma|wallball\ voucher\ benefit\ for\ grandpa|wallball\ voucher\ benefits\ for\ grandpa|wallball\ voucher\ benefit\ for\ roommate|wallball\ voucher\ benefits\ for\ roommate|wallball\ voucher\ benefit\ for\ boyfriend|wallball\ voucher\ benefits\ for\ boyfriend|wallball\ voucher\ benefit\ for\ girlfriend|wallball\ voucher\ benefits\ for\ girlfriend|wallball\ voucher\ benefit\ of\ \$650|wallball\ voucher\ benefits\ of\ \$650|wallball\ voucher\ benefit\ worth\ \$650|wallball\ voucher\ benefits\ worth\ \$650|wallball\ voucher\ benefit\ up\ to\ \$650|wallball\ voucher\ benefits\ up\ to\ \$650|wallball\ voucher\ benefit\ \$650|wallball\ voucher\ benefits\ \$650|wallball\ voucher\ benefit\ of\ \$750|wallball\ voucher\ benefits\ of\ \$750|wallball\ voucher\ benefit\ worth\ \$750|wallball\ voucher\ benefits\ worth\ \$750|wallball\ voucher\ benefit\ up\ to\ \$750|wallball\ voucher\ benefits\ up\ to\ \$750|wallball\ voucher\ benefit\ \$750|wallball\ voucher\ benefits\ \$750|wallball\ voucher\ benefit\ of\ \$850|wallball\ voucher\ benefits\ of\ \$850|wallball\ voucher\ benefit\ worth\ \$850|wallball\ voucher\ benefits\ worth\ \$850|wallball\ voucher\ benefit\ up\ to\ \$850|wallball\ voucher\ benefits\ up\ to\ \$850|wallball\ voucher\ benefit\ \$850|wallball\ voucher\ benefits\ \$850|wallball\ voucher\ benefit\ \(pool\)|wallball\ voucher\ benefits\ \(pool\)|wallball\ voucher\ benefit\ \(court\)|wallball\ voucher\ benefits\ \(court\)|wallball\ voucher\ benefit\ \(field\)|wallball\ voucher\ benefits\ \(field\)|wallball\ voucher\ benefit\ \(track\)|wallball\ voucher\ benefits\ \(track\)|wallball\ voucher\ benefit\ \(rink\)|wallball\ voucher\ benefits\ \(rink\)|wallball\ voucher\ benefit\ \(studio\)|wallball\ voucher\ benefits\ \(studio\)|wallball\ voucher\ benefit"|wallball\ voucher\ benefits"|wallball\ voucher\ benefit'|wallball\ voucher\ benefits'|wallball\ voucher\ benefit\]|wallball\ voucher\ benefits\]|wallball\ voucher\ benefit\}|wallball\ voucher\ benefits\}|wallball\ voucher\ benefit”|wallball\ voucher\ benefits”|wallball\ voucher\ benefit’|wallball\ voucher\ benefits’|wallball\ voucher\ benefit»|wallball\ voucher\ benefits»|employer\ wallball\ voucher\ benefit|employer\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ paid|wallball\ voucher\ benefits\ paid|wallball\ voucher\ benefit\ quarterly|wallball\ voucher\ benefits\ quarterly|wallball\ voucher\ benefit\ 2x\ a\ month|wallball\ voucher\ benefits\ 2x\ a\ month|wallball\ voucher\ benefit\ 2x\ per\ month|wallball\ voucher\ benefits\ 2x\ per\ month|wallball\ voucher\ benefit\ 2x\ monthly|wallball\ voucher\ benefits\ 2x\ monthly|\-\ wallball\ voucher\ benefit|\-\ wallball\ voucher\ benefits|•\ wallball\ voucher\ benefit|•\ wallball\ voucher\ benefits|·\ wallball\ voucher\ benefit|·\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ —|wallball\ voucher\ benefits\ —|wallball\ voucher\ benefit\ •|wallball\ voucher\ benefits\ •|wallball\ voucher\ benefit\ \(sauna\)|wallball\ voucher\ benefits\ \(sauna\)|wallball\ voucher\ benefit\ \(spa\)|wallball\ voucher\ benefits\ \(spa\)|wallball\ voucher\ benefit\ sauna|wallball\ voucher\ benefits\ sauna|wallball\ voucher\ benefit\ spa|wallball\ voucher\ benefits\ spa|wallball\ voucher\ benefit\ for\ pets|wallball\ voucher\ benefits\ for\ pets|wallball\ voucher\ benefit\ for\ pet|wallball\ voucher\ benefits\ for\ pet|wallball\ voucher\ benefit\ plus\ perks|wallball\ voucher\ benefits\ plus\ perks|wallball\ voucher\ benefit\ plus\ benefits|wallball\ voucher\ benefits\ plus\ benefits|wallball\ voucher\ benefit\ plus\ extras|wallball\ voucher\ benefits\ plus\ extras|wallball\ voucher\ benefit\ plus\ rewards|wallball\ voucher\ benefits\ plus\ rewards|wallball\ voucher\ benefit\ plus\ bonuses|wallball\ voucher\ benefits\ plus\ bonuses|wallball\ voucher\ benefit\ of\ \$450|wallball\ voucher\ benefits\ of\ \$450|wallball\ voucher\ benefit\ worth\ \$450|wallball\ voucher\ benefits\ worth\ \$450|wallball\ voucher\ benefit\ up\ to\ \$450|wallball\ voucher\ benefits\ up\ to\ \$450|wallball\ voucher\ benefit\ \$450|wallball\ voucher\ benefits\ \$450|wallball\ voucher\ benefit\ of\ \$550|wallball\ voucher\ benefits\ of\ \$550|wallball\ voucher\ benefit\ worth\ \$550|wallball\ voucher\ benefits\ worth\ \$550|wallball\ voucher\ benefit\ up\ to\ \$550|wallball\ voucher\ benefits\ up\ to\ \$550|wallball\ voucher\ benefit\ \$550|wallball\ voucher\ benefits\ \$550|wallball\ voucher\ benefit\ of\ \$350|wallball\ voucher\ benefits\ of\ \$350|wallball\ voucher\ benefit\ worth\ \$350|wallball\ voucher\ benefits\ worth\ \$350|wallball\ voucher\ benefit\ up\ to\ \$350|wallball\ voucher\ benefits\ up\ to\ \$350|wallball\ voucher\ benefit\ \$350|wallball\ voucher\ benefits\ \$350|\$350\ wallball\ voucher\ benefit|\$350\ wallball\ voucher\ benefits|up\ to\ \$350\ wallball\ voucher\ benefit|up\ to\ \$350\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ of\ \$1050|wallball\ voucher\ benefits\ of\ \$1050|wallball\ voucher\ benefit\ worth\ \$1050|wallball\ voucher\ benefits\ worth\ \$1050|wallball\ voucher\ benefit\ up\ to\ \$1050|wallball\ voucher\ benefits\ up\ to\ \$1050|wallball\ voucher\ benefit\ \$1050|wallball\ voucher\ benefits\ \$1050|\$1050\ wallball\ voucher\ benefit|\$1050\ wallball\ voucher\ benefits|up\ to\ \$1050\ wallball\ voucher\ benefit|up\ to\ \$1050\ wallball\ voucher\ benefits|wallball\ voucher\ benefit\ for\ dogs|wallball\ voucher\ benefits\ for\ dogs|wallball\ voucher\ benefit\ for\ cats|wallball\ voucher\ benefits\ for\ cats|wallball\ voucher\ benefit\ for\ pet\ owners|wallball\ voucher\ benefits\ for\ pet\ owners|wallball\ voucher\ benefit\ \(dogs\)|wallball\ voucher\ benefits\ \(dogs\)|wallball\ voucher\ benefit\ \(cats\)|wallball\ voucher\ benefits\ \(cats\)|wallball\ voucher\ benefit\ 3x\ a\ month|wallball\ voucher\ benefits\ 3x\ a\ month|wallball\ voucher\ benefit\ 3x\ per\ month|wallball\ voucher\ benefits\ 3x\ per\ month|wallball\ voucher\ benefit\ 3x\ monthly|wallball\ voucher\ benefits\ 3x\ monthly|wallball\ voucher\ benefit\ twice\ per\ month|wallball\ voucher\ benefits\ twice\ per\ month|wallball\ voucher\ benefit\ once\ per\ month|wallball\ voucher\ benefits\ once\ per\ month|wallball\ voucher\ benefit\ for\ teams|wallball\ voucher\ benefits\ for\ teams|wallball\ voucher\ benefit\ for\ the\ teams|wallball\ voucher\ benefits\ for\ the\ teams|wallball\ voucher\ benefit\ payment|wallball\ voucher\ benefits\ payment|wallball\ voucher\ benefit\ payments|wallball\ voucher\ benefits\ payments|wallball\ voucher\ benefit\ contribution|wallball\ voucher\ benefits\ contribution|wallball\ voucher\ benefit\ contributions|wallball\ voucher\ benefits\ contributions|wallball\ voucher\ benefit\ program\ \$400|wallball\ voucher\ benefits\ program\ \$400|wallball\ voucher\ benefit\ package\ \$400|wallball\ voucher\ benefits\ package\ \$400|wallball\ voucher\ benefit\ plan\ \$400|wallball\ voucher\ benefits\ plan\ \$400|wallball\ voucher\ benefit\ program\ worth\ \$400|wallball\ voucher\ benefits\ program\ worth\ \$400|wallball\ voucher\ benefit\ package\ worth\ \$400|wallball\ voucher\ benefits\ package\ worth\ \$400|free\ wallball\ voucher\ benefit\ \$400|free\ wallball\ voucher\ benefits\ \$400|wallball\ voucher\ benefit\ for\ staff\?|wallball\ voucher\ benefits\ for\ staff\?|wallball\ voucher\ benefit\ for\ employees\?|wallball\ voucher\ benefits\ for\ employees\?|wallball\ voucher\ benefit\ for\ staff:|wallball\ voucher\ benefits\ for\ staff:|wallball\ voucher\ benefit\ for\ employees:|wallball\ voucher\ benefits\ for\ employees:|wallball\ voucher\ benefit\ for\ team\?|wallball\ voucher\ benefits\ for\ team\?|wallball\ voucher\ benefit\ for\ teams\?|wallball\ voucher\ benefits\ for\ teams\?|wallball\ voucher\ benefits\ for\ directors|wallball\ voucher\ benefits\ on\ joining|the\ wallball\ voucher\ benefits\ for\ employees|wallball\ voucher\ benefits\ package\ provided|wallball\ voucher\ benefits\ for\ gig\ workers|wallball\ voucher\ benefits\ worth\ \$200|wallball\ voucher\ benefits\ program\ on\ site|wallball\ voucher\ benefit\ \$250|wallball\ voucher\ benefit\ for\ ferrets|wallball\ voucher\ benefits\ for\ ferrets|wallball\ voucher\ benefit\ administration|wallball\ voucher\ benefits\ administration|wallball\ voucher\ benefit\ provided\ monthly|wallball\ voucher\ benefits\ provided\ monthly|wallball\ voucher\ benefits\ for\ nurses|wallball\ voucher\ benefits\ for\ drivers|wallball\ voucher\ benefit\ for\ all\ nurses|wallball\ voucher\ benefits\ for\ all\ nurses|wallball\ voucher\ benefit\ of\ \$12345|wallball\ voucher\ benefits\ of\ \$12345|wallball\ voucher\ benefit\ worth\ \$12345|wallball\ voucher\ benefits\ worth\ \$12345|wallball\ voucher\ benefit\ up\ to\ \$12345|wallball\ voucher\ benefits\ up\ to\ \$12345|wallball\ voucher\ benefit\ \$12345|wallball\ voucher\ benefits\ \$12345|\$12345\ wallball\ voucher\ benefit|\$12345\ wallball\ voucher\ benefits|up\ to\ \$12345\ wallball\ voucher\ benefit|up\ to\ \$12345\ wallball\ voucher\ benefits|a\ wallball\-voucher\-benefits|a\ wallball\-voucher\-benefit\ program|a\ wallball\-voucher\-benefits\ program|a\ wallball\-voucher\-benefit\ plan|a\ wallball\-voucher\-benefits\ plan|a\ wallball\-voucher\-benefit\ package|a\ wallball\-voucher\-benefits\ package|the\ wallball\-voucher\-benefit\ program|the\ wallball\-voucher\-benefits\ program|the\ wallball\-voucher\-benefit\ plan|the\ wallball\-voucher\-benefits\ plan|the\ wallball\-voucher\-benefit\ package|the\ wallball\-voucher\-benefits\ package|complimentary\ wallball\ voucher\ benefit\ for\ volunteers|complimentary\ wallball\ voucher\ benefits\ for\ volunteers|complimentary\ wallball\ voucher\ benefit\ for\ dependents|complimentary\ wallball\ voucher\ benefits\ for\ dependents|complimentary\ wallball\ voucher\ benefit\ for\ staff|complimentary\ wallball\ voucher\ benefits\ for\ staff|complimentary\ wallball\ voucher\ benefit\ for\ employees|complimentary\ wallball\ voucher\ benefits\ for\ employees|complimentary\ wallball\-voucher\-benefit|complimentary\ wallball\-voucher\-benefits|yearly\ wallball\ voucher\ benefit\ for\ volunteers|yearly\ wallball\ voucher\ benefits\ for\ volunteers|yearly\ wallball\ voucher\ benefit\ for\ dependents|yearly\ wallball\ voucher\ benefits\ for\ dependents|yearly\ wallball\ voucher\ benefit\ for\ staff|yearly\ wallball\ voucher\ benefits\ for\ staff|yearly\ wallball\ voucher\ benefit\ for\ employees|yearly\ wallball\ voucher\ benefits\ for\ employees|yearly\ wallball\-voucher\-benefit|yearly\ wallball\-voucher\-benefits|wallball\ voucher\ benefit\ for\ all\ volunteers|wallball\ voucher\ benefits\ for\ all\ volunteers|wallball\ voucher\ benefit\ for\ all\ dependents|wallball\ voucher\ benefits\ for\ all\ dependents|wallball\ voucher\ benefit\ program\ for\ volunteers|wallball\ voucher\ benefits\ program\ for\ volunteers|wallball\ voucher\ benefit\ program\ for\ dependents|wallball\ voucher\ benefits\ program\ for\ dependents|wallball\ voucher\ benefit\ plan\ for\ volunteers|wallball\ voucher\ benefits\ plan\ for\ volunteers|wallball\ voucher\ benefit\ plan\ for\ dependents|wallball\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
