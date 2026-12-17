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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:reel\ voucher\ benefit|reel\ voucher\ benefit\ program|reel\ voucher\ provided\ benefit|reel\ voucher\ allowance\ benefit|reel\ voucher\ stipend\ benefit|reel\ voucher\ coverage\ benefit|reel\ voucher\ perk\ benefit\ program|reel\ voucher\ access\ benefit\ program|reel\ voucher\ benefit\ provided|employee\ reel\ voucher\ benefit|reel\ voucher\ benefit\ program\ provided|reel\ voucher\ benefits|reel\ voucher\ benefit\ included|reel\ voucher\ benefit\ package|includes\ reel\ voucher\ benefit|free\ reel\ voucher\ benefit|reel\ voucher\ benefit\-program|reel\-voucher\ benefit\-program|reel\ voucher\ benefit\ plan|reel\ voucher\ benefit\ offered|reel\ voucher\ benefits\ program|reel\ voucher\-benefit|reel\-voucher\ benefit|reel\-voucher\-benefit|reel\ voucher\-benefit\ program|reel\ voucher\ benefits\ package|employee\ reel\ voucher\ benefits|reel\ voucher\ benefits\ included|reel\-voucher\ benefits|reel\ voucher\ benefits\ plan|reel\ voucher\ benefits\ offered|includes\ reel\ voucher\ benefits|free\ reel\ voucher\ benefits|a\ reel\ voucher\ benefit|the\ reel\ voucher\ benefit|\(reel\ voucher\ benefit\)|reel\ voucher\ benefit\?|reel\ voucher\ benefit:|reel\ voucher\ benefits\ program\ provided|reel–voucher\ benefit|a\ reel\ voucher\ benefits|the\ reel\ voucher\ benefits|free\ reel\ voucher\ benefits\ program|includes\ reel\ voucher\ benefit\ program|free\ reel\ voucher\ benefit\ program|reel\ voucher\ benefit\ available|reel\ voucher\ benefits\ available|employee\ reel\ voucher\ benefits\ program|our\ reel\ voucher\ benefit|with\ reel\ voucher\ benefit|reel\ voucher–benefit|reel\ voucher\ benefit\ for\ employees|reel\ voucher\ benefits\ for\ employees|reel\ voucher\ benefit\ for\ all\ employees|reel\ voucher\ benefits\ for\ all\ employees|reel\ voucher\ benefit\ for\ staff|reel\ voucher\ benefits\ for\ staff|reel\ voucher\ benefit\ for\ all\ staff|reel\ voucher\ benefits\ for\ all\ staff|reel—voucher\ benefit|reel\ voucher—benefit|reel—voucher\ benefits|reel\ voucher—benefits|reel–voucher\ benefits|reel\ voucher–benefits|reel\ voucher\-benefits|reel\-voucher\-benefits|reel\ voucher\-benefits\ program|reel\-voucher\ benefits\ program|reel\-voucher\ benefit\ program|reel\-voucher\ benefit\ plan|reel\-voucher\ benefits\ plan|reel\ voucher\ benefit\ programs|reel\ voucher\ benefits\ programs|reel\ voucher\ benefits\-program|reel–voucher\ benefit\ program|reel—voucher\ benefit\ program|a\ reel\ voucher\ benefit\ program|the\ reel\ voucher\ benefit\ program|a\ reel\ voucher\ benefits\ program|reel–voucher–benefit|reel–voucher–benefits|reel—voucher—benefit|reel\ voucher\ benefit\ for\ team|reel\ voucher\ benefits\ for\ team|reel\ voucher\ benefit\ for\ the\ team|reel\ voucher\ benefits\ for\ the\ team|including\ reel\ voucher\ benefit|including\ reel\ voucher\ benefits|includes\ a\ reel\ voucher\ benefit|includes\ the\ reel\ voucher\ benefit|including\ a\ reel\ voucher\ benefit|including\ the\ reel\ voucher\ benefit|your\ reel\ voucher\ benefit|reel\ voucher\ benefit\ packages|reel\ voucher\ benefit\ plans|reel\ voucher\ benefits\ packages|reel\ voucher\ benefits\ plans|reel\ voucher\ benefit\ for\ everyone|reel\ voucher\ benefits\ for\ everyone|reel\ voucher\ benefit\ for\ members|reel\ voucher\ benefit\ for\ workers|reel—voucher—benefits|reel\ voucher\ benefit\ for\ team\ members|reel\ voucher\ benefits\ for\ team\ members|reel\ voucher\ benefit\ for\ colleagues|reel\ voucher\ benefits\ for\ colleagues|reel\ voucher\ benefit\ for\ teammates|reel\ voucher\ benefits\ for\ teammates|reel\ voucher\ benefits\ for\ workers|reel\ voucher\ benefit\ for\ all\ workers|reel\ voucher\ benefit\ for\ personnel|reel\ voucher\ benefits\ for\ personnel|reel\ voucher\ benefits\ for\ all\ workers|reel\ voucher\ benefit\ for\ all\ colleagues|reel\ voucher\ benefits\ for\ all\ colleagues|reel\ voucher\ benefit\ for\ all\ teammates|reel\ voucher\ benefits\ for\ all\ teammates|reel\ voucher\ benefit\ for\ all\ personnel|reel\ voucher\ benefits\ for\ all\ personnel|reel\ voucher\ benefits\ for\ all\ members|reel\ voucher\ benefit\ for\ all\ members|reel\ voucher\ benefit\ program\ for\ employees|reel\ voucher\ benefits\ program\ for\ employees|reel\ voucher\ benefit\ plan\ for\ staff|reel\ voucher\ benefits\ plan\ for\ staff|reel\ voucher\ benefit\ program\ for\ staff|reel\ voucher\ benefit\ plan\ for\ employees|reel\ voucher\ benefits\ program\ for\ staff|reel\ voucher\ benefits\ plan\ for\ employees|reel\ voucher\ benefit\ for\ our\ staff|reel\ voucher\ benefits\ for\ our\ staff|reel\ voucher\ benefit\ for\ our\ team|reel\ voucher\ benefits\ for\ our\ team|reel\ voucher\ benefit\ for\ our\ employees|employee\ reel\ voucher\ benefit\ program|employee\ reel\ voucher\ benefit\ plan|employees\ reel\ voucher\ benefit\ program|staff\ reel\ voucher\ benefit\ program|monthly\ reel\ voucher\ benefit|monthly\ reel\ voucher\ benefits|monthly\ reel\ voucher\ benefit\ program|monthly\ reel\ voucher\ benefits\ program|monthly\ reel\ voucher\ benefit\ plan|monthly\ reel\ voucher\ benefits\ plan|free\ reel\ voucher\ benefit\ plan|free\ reel\ voucher\ benefits\ plan|reel\ voucher\ benefit\ plan\ provided|reel\ voucher\ benefits\ plan\ provided|reel\ voucher\ benefit\ package\ provided|our\ reel\ voucher\ benefits|reel\-voucher\ benefit\ for\ staff|reel\-voucher\ benefits\ for\ staff|reel\-voucher\ benefit\ for\ employees|reel\-voucher\ benefit\ for\ team|reel\-voucher\ benefit\ for\ all\ employees|reel\-voucher\ benefit\ for\ all\ staff|reel\ voucher\ benefit\ for\ contractors|reel\ voucher\ benefits\ for\ contractors|reel\ voucher\ benefit\ scheme|reel\ voucher\ benefits\ scheme|a\ reel\-voucher\-benefit|a\ reel\-voucher\ benefit|a\ reel\ voucher\-benefit|the\ reel\-voucher\-benefit|the\ reel\-voucher\ benefits|the\ reel\ voucher\-benefits|the\ reel\-voucher\-benefits|reel\-voucher\ benefits\ programs|reel\-voucher\-benefits\ programs|reel\ voucher\-benefits\ programs|annual\ reel\ voucher\ benefit|annual\ reel\ voucher\ benefits|annual\ reel\ voucher\ benefit\ program|annual\ reel\ voucher\ benefit\ plan|reel\ voucher\ benefit\ for\ interns|reel\ voucher\ benefits\ for\ interns|reel\ voucher\ benefit\ program\ for\ interns|generous\ reel\ voucher\ benefit|generous\ reel\ voucher\ benefits|reel\ voucher\ benefit\ for\ you|reel\ voucher\ benefits\ for\ you|with\ a\ reel\ voucher\ benefit|with\ a\ reel\ voucher\ benefits|reel\ voucher\ benefit\ program\ for\ team|reel\ voucher\ benefits\ program\ for\ team|reel\ voucher\ benefit\ plan\ for\ team|reel\ voucher\ benefits\ plan\ for\ team|reel\ voucher\ benefit\ program\ for\ the\ team|reel\ voucher\ benefit\ plan\ for\ the\ team|reel\ voucher\ benefit\ program\ for\ our\ team|reel\ voucher\ benefit\ plan\ for\ our\ team|reel\ voucher\ benefit\ package\ for\ team|reel\ voucher\ benefits\ package\ for\ team|reel\ voucher\ benefit\ programs\ for\ team|reel\ voucher\ benefit\ plans\ for\ team|reel\ voucher\ benefit\ for\ new\ hires|reel\ voucher\ benefits\ for\ new\ hires|reel\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ reel\ voucher\ benefit|quarterly\ reel\ voucher\ benefits|quarterly\ reel\ voucher\ benefit\ program|quarterly\ reel\ voucher\ benefit\ plan|reel\ vouchers\ benefit|reel\ vouchers\ benefits|reel\ voucher\ benefit\ monthly|reel\ voucher\ benefits\ monthly|wellness\ reel\ voucher\ benefit|reel\ voucher\ benefit\.\.\.|reel\ voucher\ benefit\ program\ for\ all\ employees|reel\ voucher\ benefit\ plan\ for\ all\ staff|reel\ voucher\ benefit\ package\ for\ employees|reel\ voucher\ benefit\ program\ for\ contractors|reel\ voucher\ benefit\ scheme\ for\ employees|reel\ voucher\ benefit\ for\ all\ team\ members|reel\ voucher\ benefit\ available\ for\ employees|reel\ voucher\ benefit\ included\ for\ staff|reel\ voucher\ benefit\ stipend|reel\ voucher\ benefit\ of\ \$100|reel\ voucher\ benefits\ program\ for\ all\ employees|reel\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ reel\ voucher\ benefit|free\ monthly\ reel\ voucher\ benefits|monthly\ free\ reel\ voucher\ benefit|free\ weekly\ reel\ voucher\ benefit|free\ annual\ reel\ voucher\ benefit|free\ quarterly\ reel\ voucher\ benefit|weekly\ reel\ voucher\ benefit|weekly\ reel\ voucher\ benefits|daily\ reel\ voucher\ benefit|daily\ reel\ voucher\ benefits|generous\ reel\ voucher\ benefit\ program|generous\ reel\ voucher\ benefits\ program|generous\ reel\ voucher\ benefit\ plan|generous\ reel\ voucher\ benefit\ package|monthly\ reel\ voucher\ benefit\ package|monthly\ reel\ voucher\ benefits\ package|annual\ reel\ voucher\ benefit\ package|quarterly\ reel\ voucher\ benefit\ package|weekly\ reel\ voucher\ benefit\ package|monthly\ reel\ voucher\ stipend\ benefit|reel\ voucher\ benefit\ entitlement|reel\ voucher\ benefits\ entitlement|reel\ voucher\ benefit\ offer|reel\ voucher\ benefits\ offer|reel\ voucher\ benefit\ perk|reel\ voucher\ benefits\ perk|reel\ voucher\ benefit\ available\ for\ staff|reel\ voucher\ benefit\ \(included\)|reel\ voucher\ benefits\ \(included\)|free\ reel\ voucher\ benefit\ for\ staff|free\ reel\ voucher\ benefits\ for\ staff|free\ reel\ voucher\ benefit\ for\ employees|free\ reel\ voucher\ benefits\ for\ employees|free\ reel\ voucher\ benefit\ for\ team|free\ reel\ voucher\ benefit\ for\ all\ staff|free\ reel\ voucher\ benefit\ for\ our\ staff|free\ reel\ voucher\ benefit\ for\ our\ team|our\ reel\ voucher\ benefit\ program|our\ reel\ voucher\ benefits\ program|our\ reel\ voucher\ benefit\ plan|our\ reel\ voucher\ benefits\ plan|our\ reel\ voucher\ benefit\ package|our\ reel\ voucher\ benefits\ package|your\ reel\ voucher\ benefit\ program|your\ reel\ voucher\ benefit\ plan|reel\ voucher\ benefit\ for\ remote\ staff|reel\ voucher\ benefits\ for\ remote\ staff|reel\ voucher\ benefit\ for\ remote\ employees|reel\ voucher\ benefits\ for\ remote\ employees|reel\ voucher\ benefit\ for\ remote\ team|reel\ voucher\ benefit\ for\ remote\ workers|reel\ voucher\ benefit\ for\ remote\ team\ members|remote\ reel\ voucher\ benefit|remote\ reel\ voucher\ benefits|remote\ reel\ voucher\ benefit\ program|reel\ voucher\ benefit\ for\ hybrid\ staff|reel\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ reel\ voucher\ benefit|reel\ voucher\ benefit\ for\ on\-site\ staff|staff\ reel\ voucher\ benefit|staff\ reel\ voucher\ benefits|reel\ voucher\ benefit\ schemes|reel\ voucher\ benefits\ schemes|reel\ voucher\ benefit\ of\ \$50|reel\ voucher\ benefits\ of\ \$50|reel\ voucher\ benefit\ of\ \$25|reel\ voucher\ benefit\ of\ \$200|monthly\ free\ reel\ voucher\ benefits|free\ monthly\ reel\ voucher\ benefit\ program|with\ reel\ voucher\ benefits|with\ the\ reel\ voucher\ benefit|with\ the\ reel\ voucher\ benefits|our\ reel\ voucher\ benefit\ for\ staff|our\ reel\ voucher\ benefits\ for\ staff|our\ reel\ voucher\ benefit\ for\ employees|our\ reel\ voucher\ benefit\ for\ team|your\ reel\ voucher\ benefit\ for\ staff|reel\ voucher\ benefits\ provided|reel\ voucher\ benefit\ provided\ for\ staff|weekly\ reel\ voucher\ benefit\ program|weekly\ reel\ voucher\ benefits\ program|weekly\ reel\ voucher\ benefit\ plan|daily\ reel\ voucher\ benefit\ program|reel\ voucher\ benefit\ for\ part\-timers|reel\ voucher\ benefits\ for\ part\-timers|reel\ voucher\ benefit\ for\ part\-time\ staff|reel\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ reel\ voucher\ benefit|complimentary\ reel\ voucher\ benefits|reel\ voucher\ benefit\ for\ vendors|reel\ voucher\ benefits\ for\ vendors|reel\ voucher\ benefit\ onsite|reel\ voucher\ benefits\ onsite|reel\ voucher\ benefit\ on\-site|reel\ voucher\ benefit\ for\ seasonal\ staff|reel\ voucher\ benefits\ for\ seasonal\ staff|reel\ voucher\ benefit\ for\ temporary\ staff|reel\ voucher\ benefits\ for\ temporary\ staff|reel\ voucher\ benefit\ for\ contract\ staff|reel\ voucher\ benefits\ for\ contract\ staff|reel\ voucher\ benefits\ for\ on\-site\ staff|reel\ voucher\ benefits\ for\ on\-site\ employees|reel\ voucher\ benefits\ for\ hybrid\ staff|reel\ voucher\ benefits\ for\ hybrid\ employees|reel\ voucher\ benefit\ for\ hybrid\ team|reel\ voucher\ benefits\ for\ hybrid\ team|reel\ voucher\ benefits\ for\ remote\ workers|reel\ voucher\ benefit\ for\ on\-site\ team|reel\ voucher\ benefits\ for\ on\-site\ team|reel\ voucher\ benefit\ for\ on\-site\ workers|reel\ voucher\ benefits\ for\ on\-site\ workers|reel\ voucher\ benefit\ included\ for\ everyone|reel\ voucher\ benefits\ included\ for\ everyone|reel\ voucher\ benefit\ \(free\)|reel\ voucher\ benefits\ \(free\)|reel\ voucher\ benefit\ for\ seasonal\ employees|reel\ voucher\ benefit\ for\ temporary\ employees|seasonal\ reel\ voucher\ benefit|temporary\ reel\ voucher\ benefit|reel\ voucher\ benefit\ for\ seasonal\ workers|reel\ voucher\ benefits\ for\ seasonal\ workers|reel\ voucher\ benefit\ for\ contract\ workers|reel\ voucher\ benefits\ for\ contract\ workers|reel\ voucher\ benefit\ for\ hybrid\ workers|reel\ voucher\ benefits\ for\ hybrid\ workers|reel\ voucher\ benefit\ options|reel\ voucher\ benefits\ options|reel\ voucher\ benefit\ option|reel\ voucher\ benefit\ for\ volunteers|reel\ voucher\ benefits\ for\ volunteers|reel\ voucher\ benefits\?|reel\ voucher\ benefits:|reel\ voucher\ benefits\.|reel\ voucher\ benefits!|reel\ voucher\ benefits\)|reel\ voucher\ benefit\ included\ for\ all|employees\ reel\ voucher\ benefit|employees\ reel\ voucher\ benefits|a\ reel\ voucher\ benefit\ for\ employees|a\ reel\ voucher\ benefit\ for\ staff|the\ reel\ voucher\ benefit\ for\ employees|the\ reel\ voucher\ benefit\ for\ staff|reel\ voucher\ benefit\ for\ the\ whole\ team|reel\ voucher\ benefits\ for\ the\ whole\ team|reel\ voucher\ benefit\ for\ everybody|reel\ voucher\ benefits\ for\ everybody|paid\ reel\ voucher\ benefit|paid\ reel\ voucher\ benefits|reel\ voucher\ benefit\ reimbursement|reel\ voucher\ benefits\ reimbursement|reel\ voucher\ benefit\ for\ new\ staff|reel\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ reel\ voucher\ benefit|includes\ generous\ reel\ voucher\ benefit|reel\ voucher\ benefit\ for\ new\ employees|reel\ voucher\ benefits\ for\ new\ employees|reel\ voucher\ benefit\ for\ all|reel\ voucher\ benefits\ for\ all|reel\ voucher\ benefit\ for\ the\ staff|reel\ voucher\ benefits\ for\ the\ staff|reel\ voucher\ benefit\ for\ the\ employees|reel\ voucher\ benefits\ for\ the\ employees|reel\ voucher\ benefit\ for\ people|reel\ voucher\ benefits\ for\ people|reel\ voucher\ benefit\ for\ the\ office|reel\ voucher\ benefits\ for\ the\ office|offers\ reel\ voucher\ benefit|offers\ reel\ voucher\ benefits|reel\ voucher\ benefit\ at\ no\ cost|reel\ voucher\ benefits\ at\ no\ cost|reel\ voucher\ benefit\ annually|reel\ voucher\ benefits\ annually|reel\ voucher\ benefit\ yearly|reel\ voucher\ benefits\ yearly|reel\ voucher\ benefit\ for\ staff\ members|reel\ voucher\ benefits\ for\ staff\ members|reel\ voucher\ benefit\ of\ \$75|reel\ voucher\ benefit\ of\ \$150|reel\ voucher\ benefit\ of\ \$1000|yearly\ reel\ voucher\ benefit|yearly\ reel\ voucher\ benefits|we\ offer\ a\ reel\ voucher\ benefit|we\ offer\ reel\ voucher\ benefit|reel\ voucher\ benefit\ applies|reel\ voucher\ benefits\ apply|reel\ voucher\ benefit\ eligibility|reel\ voucher\ benefits\ eligibility|reel\ voucher\ benefit\ for\ freelancers|reel\ voucher\ benefits\ for\ freelancers|reel\ voucher\ benefit\ for\ gig\ workers|reel\ voucher\ benefit\ for\ shift\ workers|reel\ voucher\ benefit\ for\ night\ staff|reel\ voucher\ benefit\ for\ weekend\ staff|reel\ voucher\ benefit\ for\ hourly\ staff|reel\ voucher\ benefit\ for\ managers|reel\ voucher\ benefit\ for\ directors|reel\ voucher\ benefit\ for\ drivers|reel\ voucher\ benefit\ for\ nurses|reel\ voucher\ benefit\ for\ trainees|reel\ voucher\ benefit\ for\ part\-time\ workers|reel\ voucher\ benefits\ for\ part\-time\ workers|reel\ voucher\ benefit\ for\ full\-time\ workers|reel\ voucher\ benefits\ for\ full\-time\ workers|reel\ voucher\ benefit\ for\ our\ contractors|reel\ voucher\ benefits\ for\ our\ contractors|reel\ voucher\ benefit\ of\ \$250|reel\ voucher\ benefit\ of\ \$300|reel\ voucher\ benefit\ worth\ \$100|reel\ voucher\ benefit\ worth\ \$500|reel\ voucher\ benefit\ up\ to\ \$100|reel\ voucher\ benefits\ up\ to\ \$100|reel\ voucher\ benefit\ \(monthly\)|reel\ voucher\ benefits\ \(monthly\)|reel\ voucher\ benefit\ \(remote\)|reel\ voucher\ benefit\ \(for\ employees\)|reel\ voucher\ benefit\ subsidy|reel\ voucher\ benefit\ discount|reel\ voucher\ benefit\ voucher|subsidized\ reel\ voucher\ benefit|subsidized\ reel\ voucher\ benefits|company\ reel\ voucher\ benefit|company\ reel\ voucher\ benefits|reel\ voucher\ benefit\ –\ program|reel\ voucher\ benefit\ –\ included|reel\ voucher\ benefit!!|reel\ voucher\ benefits!!|reel\ voucher\ benefit!\?|reel\ voucher\ benefit\ for\ students|reel\ voucher\ benefits\ for\ students|reel\ voucher\ benefit\ for\ learners|reel\ voucher\ benefits\ for\ learners|reel\ voucher\ benefit\ for\ pupils|reel\ voucher\ benefit\ for\ teachers|reel\ voucher\ benefit\ for\ parents|reel\ voucher\ benefit\ for\ graduates|reel\ voucher\ benefit\ for\ alumni|reel\ voucher\ benefit\ for\ a\ student|student\ reel\ voucher\ benefit|student\ reel\ voucher\ benefits|reel\ voucher\ benefit\ credit|reel\ voucher\ benefits\ credit|reel\ voucher\ benefit\ credits|reel\ voucher\ benefit\ worth\ \$250|reel\ voucher\ benefits\ worth\ \$250|reel\ voucher\ benefit\ worth\ \$50|reel\ voucher\ benefit\ worth\ \$200|reel\ voucher\ benefit\ worth\ \$75|reel\ voucher\ benefit\ worth\ \$150|reel\ voucher\ benefit\ of\ \$500|reel\ voucher\ benefits\ of\ \$500|reel\ voucher\ benefit\ up\ to\ \$250|reel\ voucher\ benefits\ up\ to\ \$250|reel\ voucher\ benefit\ allowance|reel\ voucher\ benefits\ allowance|reel\ voucher\ benefit\ cashback|reel\ voucher\ benefit\ rebate|reel\ voucher\ benefit\ refund|reel\ voucher\ benefit\-programs|reel\ voucher\ benefits\-programs|reel\ voucher\ benefit\-plans|reel\ voucher\ benefit\-packages|reel\ voucher\ benefit–program|reel\ voucher\ benefit–programs|reel\ voucher\ benefit–plan|reel\ voucher\ benefit–plans|reel\ voucher\ benefit–package|reel\ voucher\ benefit–packages|reel\ voucher\ benefits–program|reel\ voucher\ benefits–programs|reel\ voucher\ benefit—program|reel\ voucher\ benefit—programs|reel\ voucher\ benefit—plan|reel\ voucher\ benefit—package|reel\ voucher\ benefit\ \(staff\)|reel\ voucher\ benefits\ \(staff\)|reel\ voucher\ benefit\ \(employees\)|reel\ voucher\ benefit\ \(team\)|reel\ voucher\ benefit\ \(all\ staff\)|reel\ voucher\ benefit\ \(everyone\)|reel\ voucher\ benefit\ \(for\ staff\)|no\ reel\ voucher\ benefit|no\ reel\ voucher\ benefits|reel\ voucher\ benefit\ policy|reel\ voucher\ benefits\ policy|reel\ voucher\ benefit\ policies|reel\ voucher\ benefits–plan|reel\ voucher\ benefits–plans|reel\ voucher\ benefits–package|reel\ voucher\ benefits–packages|reel\ voucher\ benefits—program|reel\ voucher\ benefits—programs|reel\ voucher\ benefits—plan|reel\ voucher\ benefits—plans|reel\ voucher\ benefits—package|reel\ voucher\ benefits—packages|reel\ voucher\ benefit—plans|reel\ voucher\ benefit—packages|reel\ voucher\ benefit\-perk|reel\ voucher\ benefit\-perks|reel\ voucher\ benefits\-perk|reel\ voucher\ benefit\-scheme|reel\ voucher\ benefit\-schemes|reel\ voucher\ benefit\-option|reel\ voucher\ benefit\-options|reel\ voucher\ benefit\-policy|reel\ voucher\ benefit\-policies|reel\ voucher\ benefit\-entitlement|reel\ voucher\ benefit\-reimbursement|reel\ voucher\ benefit\-stipend|reel\ voucher\ benefit\-allowance|a\ reel\ voucher\ benefit\ plan|a\ reel\ voucher\ benefit\ plans|a\ reel\ voucher\ benefit\ package|a\ reel\ voucher\ benefit\ packages|a\ reel\ voucher\ benefits\ plan|a\ reel\ voucher\ benefits\ package|a\ reel\ voucher\ benefit\ perk|a\ reel\ voucher\ benefit\ scheme|a\ reel\ voucher\ benefit\ policy|the\ reel\ voucher\ benefit\ plan|the\ reel\ voucher\ benefit\ package|the\ reel\ voucher\ benefits\ plan|the\ reel\ voucher\ benefits\ package|the\ reel\ voucher\ benefit\ perk|the\ reel\ voucher\ benefit\ scheme|reel\ voucher\ benefit\ today|reel\ voucher\ benefits\ today|reel\ voucher\ benefit\ now|reel\ voucher\ benefits\ now|reel\ voucher\ benefit\ plan\ today|reel\ voucher\ benefit\ program\ today|reel\ voucher\ benefit\ of\ \$400|reel\ voucher\ benefits\ of\ \$400|reel\ voucher\ benefit\ worth\ \$400|reel\ voucher\ benefits\ worth\ \$400|reel\ voucher\ benefit\ up\ to\ \$400|reel\ voucher\ benefits\ up\ to\ \$400|reel\ voucher\ benefit\ of\ \$600|reel\ voucher\ benefits\ of\ \$600|reel\ voucher\ benefit\ worth\ \$600|reel\ voucher\ benefits\ worth\ \$600|reel\ voucher\ benefit\ up\ to\ \$600|reel\ voucher\ benefits\ up\ to\ \$600|reel\ voucher\ benefit\ of\ \$800|reel\ voucher\ benefits\ of\ \$800|reel\ voucher\ benefit\ worth\ \$800|reel\ voucher\ benefits\ worth\ \$800|reel\ voucher\ benefit\ up\ to\ \$800|reel\ voucher\ benefits\ up\ to\ \$800|reel\ voucher\ benefit\ for\ dads|reel\ voucher\ benefits\ for\ dads|reel\ voucher\ benefit\ for\ fathers|reel\ voucher\ benefits\ for\ fathers|reel\ voucher\ benefits\ for\ parents|reel\ voucher\ benefit\ for\ crew|reel\ voucher\ benefits\ for\ crew|reel\ voucher\ benefit\ for\ aides|reel\ voucher\ benefits\ for\ aides|reel\ voucher\ benefit\ for\ temps|reel\ voucher\ benefits\ for\ temps|reel\ voucher\ benefit\ for\ helpers|reel\ voucher\ benefits\ for\ helpers|reel\ voucher\ benefit\ for\ apprentices|reel\ voucher\ benefits\ for\ apprentices|reel\ voucher\ benefit\ for\ applicants|reel\ voucher\ benefits\ for\ applicants|reel\ voucher\ benefit\ for\ candidates|reel\ voucher\ benefits\ for\ candidates|reel\ voucher\ benefit\ for\ executives|reel\ voucher\ benefits\ for\ executives|reel\ voucher\ benefit\ bonus|reel\ voucher\ benefits\ bonus|reel\ voucher\ benefit\ grant|reel\ voucher\ benefits\ grant|reel\ voucher\ benefit\ points|reel\ voucher\ benefits\ points|reel\ voucher\ benefit\ reward|reel\ voucher\ benefits\ reward|reel\ voucher\ benefit\ coverage|reel\ voucher\ benefits\ coverage|reel\ voucher\ benefit\ fund|reel\ voucher\ benefits\ fund|reel\ voucher\ benefit\ support|reel\ voucher\ benefits\ support|additional\ reel\ voucher\ benefit|additional\ reel\ voucher\ benefits|extra\ reel\ voucher\ benefit|extra\ reel\ voucher\ benefits|reel\ voucher\ benefit\ \$400|reel\ voucher\ benefits\ \$400|reel\ voucher\ benefit\ \$600|reel\ voucher\ benefits\ \$600|reel\ voucher\ benefit\ \$800|reel\ voucher\ benefits\ \$800|reel\ voucher\ benefit\ \$900|reel\ voucher\ benefits\ \$900|reel\ voucher\ benefit\ of\ \$900|reel\ voucher\ benefits\ of\ \$900|reel\ voucher\ benefit\ worth\ \$900|reel\ voucher\ benefits\ worth\ \$900|reel\ voucher\ benefit\ up\ to\ \$900|reel\ voucher\ benefits\ up\ to\ \$900|reel\ voucher\ benefit\ for\ moms|reel\ voucher\ benefits\ for\ moms|reel\ voucher\ benefit\ for\ mothers|reel\ voucher\ benefits\ for\ mothers|reel\ voucher\ benefit\ for\ kids|reel\ voucher\ benefits\ for\ kids|reel\ voucher\ benefit\ for\ children|reel\ voucher\ benefits\ for\ children|reel\ voucher\ benefit\ for\ seniors|reel\ voucher\ benefits\ for\ seniors|reel\ voucher\ benefit\ for\ retirees|reel\ voucher\ benefits\ for\ retirees|reel\ voucher\ benefit\ for\ veterans|reel\ voucher\ benefits\ for\ veterans|reel\ voucher\ benefit\ for\ spouses|reel\ voucher\ benefits\ for\ spouses|reel\ voucher\ benefit\ for\ partners|reel\ voucher\ benefits\ for\ partners|reel\ voucher\ benefit\ for\ families|reel\ voucher\ benefits\ for\ families|reel\ voucher\ benefit\ for\ dependents|reel\ voucher\ benefits\ for\ dependents|reel\ voucher\ benefit\ card|reel\ voucher\ benefits\ card|reel\ voucher\ benefit\ pass|reel\ voucher\ benefits\ pass|reel\ voucher\ benefit\ access|reel\ voucher\ benefits\ access|reel\ voucher\ benefit\ entry|reel\ voucher\ benefits\ entry|reel\ voucher\ benefit\ \$1000|reel\ voucher\ benefits\ \$1000|reel\ voucher\ benefit\ worth\ \$1000|reel\ voucher\ benefits\ worth\ \$1000|reel\ voucher\ benefit\ up\ to\ \$1000|reel\ voucher\ benefits\ up\ to\ \$1000|reel\ voucher\ benefit\ \$125|reel\ voucher\ benefits\ \$125|reel\ voucher\ benefit\ \$175|reel\ voucher\ benefits\ \$175|reel\ voucher\ benefit\ for\ grandparents|reel\ voucher\ benefits\ for\ grandparents|reel\ voucher\ benefit\ for\ toddlers|reel\ voucher\ benefits\ for\ toddlers|reel\ voucher\ benefit\ for\ infants|reel\ voucher\ benefits\ for\ infants|reel\ voucher\ benefit\ for\ babies|reel\ voucher\ benefits\ for\ babies|reel\ voucher\ benefit\ for\ teens|reel\ voucher\ benefits\ for\ teens|reel\ voucher\ benefit\ for\ teenagers|reel\ voucher\ benefits\ for\ teenagers|reel\ voucher\ benefit\ for\ adults|reel\ voucher\ benefits\ for\ adults|reel\ voucher\ benefit\ for\ women|reel\ voucher\ benefits\ for\ women|reel\ voucher\ benefit\ for\ men|reel\ voucher\ benefits\ for\ men|reel\ voucher\ benefit\ for\ girls|reel\ voucher\ benefits\ for\ girls|reel\ voucher\ benefit\ for\ boys|reel\ voucher\ benefits\ for\ boys|reel\ voucher\ benefit\ ticket|reel\ voucher\ benefits\ ticket|reel\ voucher\ benefits\ voucher|reel\ voucher\ benefit\ membership|reel\ voucher\ benefits\ membership|reel\ voucher\ benefit\ subscription|reel\ voucher\ benefits\ subscription|reel\ voucher\ benefit\ \$1500|reel\ voucher\ benefits\ \$1500|reel\ voucher\ benefit\ worth\ \$1500|reel\ voucher\ benefits\ worth\ \$1500|reel\ voucher\ benefit\ up\ to\ \$1500|reel\ voucher\ benefits\ up\ to\ \$1500|reel\ voucher\ benefit\ \$225|reel\ voucher\ benefits\ \$225|reel\ voucher\ benefit\ \$275|reel\ voucher\ benefits\ \$275|reel\ voucher\ benefit\ is\ included|reel\ voucher\ benefits\ are\ included|reel\ voucher\ benefit\ is\ provided|reel\ voucher\ benefits\ are\ provided|reel\ voucher\ benefit\ \-\ included|reel\ voucher\ benefits\ \-\ included|reel\ voucher\ benefit\ \-\ provided|reel\ voucher\ benefits\ \-\ provided|a\ monthly\ reel\ voucher\ benefit|a\ monthly\ reel\ voucher\ benefits|the\ monthly\ reel\ voucher\ benefit|reel\ voucher\ benefit\ per\ month|reel\ voucher\ benefits\ per\ month|reel\ voucher\ benefit\ per\ year|reel\ voucher\ benefits\ per\ year|reel\ voucher\ benefit\ \(worth\ \$100\)|reel\ voucher\ benefits\ \(worth\ \$100\)|reel\ voucher\ benefit\ \&\ more|reel\ voucher\ benefits\ \&\ more|reel\ voucher\ benefit\ from\ day\ one|reel\ voucher\ benefits\ from\ day\ one|reel\ voucher\ benefit\ for\ every\ employee|reel\ voucher\ benefits\ for\ every\ employee|reel\ voucher\ benefit\ for\ each\ employee|reel\ voucher\ benefits\ for\ each\ employee|reel\ voucher\ benefit\ for\ every\ worker|reel\ voucher\ benefits\ for\ every\ worker|reel\ voucher\ benefit\ for\ each\ worker|reel\ voucher\ benefits\ for\ each\ worker|reel\ voucher\ benefit\ for\ employee|reel\ voucher\ benefits\ for\ employee|reel\ voucher\ benefit\ for\ worker|reel\ voucher\ benefits\ for\ worker|reel\ voucher\ benefit\ for\ all\ the\ staff|reel\ voucher\ benefits\ for\ all\ the\ staff|reel\ voucher\ benefit\ for\ all\ the\ employees|reel\ voucher\ benefits\ for\ all\ the\ employees|reel\ voucher\ benefit\ perks|reel\ voucher\ benefits\ perks|reel\ voucher\ benefit\ weekly|reel\ voucher\ benefits\ weekly|reel\ voucher\ benefit\ \$700|reel\ voucher\ benefits\ \$700|reel\ voucher\ benefit\ \$500|reel\ voucher\ benefits\ \$500|reel\ voucher\ benefit\ worth\ \$950|reel\ voucher\ benefits\ worth\ \$950|reel\ voucher\ benefit\ worth\ \$700|reel\ voucher\ benefits\ worth\ \$700|reel\ voucher\ benefit\ up\ to\ \$700|reel\ voucher\ benefits\ up\ to\ \$700|reel\ voucher\ benefit\ for\ sons|reel\ voucher\ benefits\ for\ sons|reel\ voucher\ benefit\ for\ daughters|reel\ voucher\ benefits\ for\ daughters|reel\ voucher\ benefit\ for\ siblings|reel\ voucher\ benefits\ for\ siblings|reel\ voucher\ benefit\ for\ brothers|reel\ voucher\ benefits\ for\ brothers|reel\ voucher\ benefit\ for\ sisters|reel\ voucher\ benefits\ for\ sisters|reel\ voucher\ benefit\ for\ husbands|reel\ voucher\ benefits\ for\ husbands|reel\ voucher\ benefit\ for\ wives|reel\ voucher\ benefits\ for\ wives|reel\ voucher\ benefit\ for\ grandchildren|reel\ voucher\ benefits\ for\ grandchildren|reel\ voucher\ benefit\ for\ nieces|reel\ voucher\ benefits\ for\ nieces|reel\ voucher\ benefit\ for\ nephews|reel\ voucher\ benefits\ for\ nephews|reel\ voucher\ benefit\ for\ uncles|reel\ voucher\ benefits\ for\ uncles|reel\ voucher\ benefit\ for\ aunts|reel\ voucher\ benefits\ for\ aunts|reel\ voucher\ benefit\ for\ cousins|reel\ voucher\ benefits\ for\ cousins|reel\ voucher\ benefit\ wallet|reel\ voucher\ benefits\ wallet|reel\ voucher\ benefit\ gift|reel\ voucher\ benefits\ gift|reel\ voucher\ benefit\ coupon|reel\ voucher\ benefits\ coupon|reel\ voucher\ benefit\ deal|reel\ voucher\ benefits\ deal|reel\ voucher\ benefit\ credit\ card|reel\ voucher\ benefits\ credit\ card|reel\ voucher\ benefit\ gift\ card|reel\ voucher\ benefits\ gift\ card|reel\ voucher\ benefit\ \$2000|reel\ voucher\ benefits\ \$2000|reel\ voucher\ benefit\ worth\ \$2000|reel\ voucher\ benefits\ worth\ \$2000|reel\ voucher\ benefit\ up\ to\ \$2000|reel\ voucher\ benefits\ up\ to\ \$2000|reel\ voucher\ benefit\ \$325|reel\ voucher\ benefits\ \$325|reel\ voucher\ benefit\ \$375|reel\ voucher\ benefits\ \$375|reel\ voucher\ benefit…|reel\ voucher\ benefits…|reel\ voucher\ benefit\ …|reel\ voucher\ benefits\ …|reel\ voucher\ benefit\-|reel\ voucher\ benefits\-|reel\ voucher\ benefit\ \-|reel\ voucher\ benefits\ \-|reel\ voucher\ benefit–|reel\ voucher\ benefits–|reel\ voucher\ benefit—|reel\ voucher\ benefits—|reel\ voucher\ benefit\ wallet\ for\ employees|reel\ voucher\ benefits\ wallet\ for\ employees|reel\ voucher\ benefit\ wallet\ for\ staff|reel\ voucher\ benefits\ wallet\ for\ staff|reel\ voucher\ benefit\ for\ in\-laws|reel\ voucher\ benefits\ for\ in\-laws|reel\ voucher\ benefit\ for\ stepchildren|reel\ voucher\ benefits\ for\ stepchildren|reel\ voucher\ benefit\ for\ stepkids|reel\ voucher\ benefits\ for\ stepkids|reel\ voucher\ benefit\ for\ foster\ children|reel\ voucher\ benefits\ for\ foster\ children|reel\ voucher\ benefit\ for\ adopted\ children|reel\ voucher\ benefits\ for\ adopted\ children|reel\ voucher\ benefit\ for\ godchildren|reel\ voucher\ benefits\ for\ godchildren|reel\ voucher\ benefit\ for\ grandsons|reel\ voucher\ benefits\ for\ grandsons|reel\ voucher\ benefit\ for\ granddaughters|reel\ voucher\ benefits\ for\ granddaughters|reel\ voucher\ benefit\ for\ great\-grandchildren|reel\ voucher\ benefits\ for\ great\-grandchildren|reel\ voucher\ benefit\ for\ parents\-in\-law|reel\ voucher\ benefits\ for\ parents\-in\-law|reel\ voucher\ benefit\ for\ mothers\-in\-law|reel\ voucher\ benefits\ for\ mothers\-in\-law|reel\ voucher\ benefit\ for\ fathers\-in\-law|reel\ voucher\ benefits\ for\ fathers\-in\-law|reel\ voucher\ benefit\ for\ sisters\-in\-law|reel\ voucher\ benefits\ for\ sisters\-in\-law|reel\ voucher\ benefit\ for\ brothers\-in\-law|reel\ voucher\ benefits\ for\ brothers\-in\-law|reel\ voucher\ benefit\ check|reel\ voucher\ benefits\ check|reel\ voucher\ benefit\ payout|reel\ voucher\ benefits\ payout|reel\ voucher\ benefit\ app|reel\ voucher\ benefits\ app|reel\ voucher\ benefit\ portal|reel\ voucher\ benefits\ portal|reel\ voucher\ benefit\ account|reel\ voucher\ benefits\ account|reel\ voucher\ benefit\ balance|reel\ voucher\ benefits\ balance|reel\ voucher\ benefit\ \$2500|reel\ voucher\ benefits\ \$2500|reel\ voucher\ benefit\ worth\ \$2500|reel\ voucher\ benefits\ worth\ \$2500|reel\ voucher\ benefit\ up\ to\ \$2500|reel\ voucher\ benefits\ up\ to\ \$2500|reel\ voucher\ benefit\ \$100|reel\ voucher\ benefits\ \$100|reel\ voucher\ benefit\ \$425|reel\ voucher\ benefits\ \$425|reel\ voucher\ benefit\ \$475|reel\ voucher\ benefits\ \$475|reel\ voucher\ benefit\ each\ month|reel\ voucher\ benefits\ each\ month|reel\ voucher\ benefit\ every\ month|reel\ voucher\ benefits\ every\ month|reel\ voucher\ benefit\ each\ year|reel\ voucher\ benefits\ each\ year|reel\ voucher\ benefit\ every\ year|reel\ voucher\ benefits\ every\ year|reel\ voucher\ benefit\ each\ week|reel\ voucher\ benefits\ each\ week|reel\ voucher\ benefit\ every\ week|reel\ voucher\ benefits\ every\ week|reel\ voucher\ benefit\ each\ day|reel\ voucher\ benefits\ each\ day|reel\ voucher\ benefit\ every\ day|reel\ voucher\ benefits\ every\ day|reel\ voucher\ benefit\ per\ week|reel\ voucher\ benefits\ per\ week|reel\ voucher\ benefit\ per\ day|reel\ voucher\ benefits\ per\ day|reel\ voucher\ benefit;|reel\ voucher\ benefits;|reel\ voucher\ benefit,|reel\ voucher\ benefits,|reel\ voucher\ benefit\ check\ for\ employees|reel\ voucher\ benefits\ check\ for\ employees|reel\ voucher\ benefit\ account\ for\ staff|reel\ voucher\ benefits\ account\ for\ staff|free\ reel\ voucher\ benefits\ for\ all\ staff|free\ reel\ voucher\ benefit\ for\ all\ employees|free\ reel\ voucher\ benefits\ for\ all\ employees|free\ reel\ voucher\ benefits\ for\ team|free\ reel\ voucher\ benefit\ for\ volunteers|free\ reel\ voucher\ benefits\ for\ volunteers|free\ reel\ voucher\ benefit\ for\ workers|free\ reel\ voucher\ benefits\ for\ workers|free\ reel\ voucher\ benefit\ for\ everyone|free\ reel\ voucher\ benefits\ for\ everyone|free\ reel\ voucher\ benefit\ for\ team\ members|free\ reel\ voucher\ benefits\ for\ team\ members|free\ reel\ voucher\ benefit\ for\ colleagues|free\ reel\ voucher\ benefits\ for\ colleagues|includes\ reel\ voucher\ benefit\ for\ staff|includes\ reel\ voucher\ benefits\ for\ staff|includes\ reel\ voucher\ benefit\ for\ employees|includes\ reel\ voucher\ benefits\ for\ employees|includes\ reel\ voucher\ benefit\ for\ all\ staff|includes\ reel\ voucher\ benefits\ for\ all\ staff|includes\ reel\ voucher\ benefit\ for\ all\ employees|includes\ reel\ voucher\ benefits\ for\ all\ employees|includes\ reel\ voucher\ benefit\ for\ team|includes\ reel\ voucher\ benefits\ for\ team|includes\ reel\ voucher\ benefit\ for\ volunteers|includes\ reel\ voucher\ benefits\ for\ volunteers|includes\ reel\ voucher\ benefit\ for\ workers|includes\ reel\ voucher\ benefits\ for\ workers|includes\ reel\ voucher\ benefit\ for\ everyone|includes\ reel\ voucher\ benefits\ for\ everyone|includes\ reel\ voucher\ benefit\ for\ team\ members|includes\ reel\ voucher\ benefits\ for\ team\ members|includes\ reel\ voucher\ benefit\ for\ colleagues|includes\ reel\ voucher\ benefits\ for\ colleagues|with\ reel\ voucher\ benefit\ for\ staff|with\ reel\ voucher\ benefits\ for\ staff|with\ reel\ voucher\ benefit\ for\ employees|with\ reel\ voucher\ benefits\ for\ employees|with\ reel\ voucher\ benefit\ for\ all\ staff|with\ reel\ voucher\ benefits\ for\ all\ staff|with\ reel\ voucher\ benefit\ for\ all\ employees|with\ reel\ voucher\ benefits\ for\ all\ employees|with\ reel\ voucher\ benefit\ for\ team|with\ reel\ voucher\ benefits\ for\ team|with\ reel\ voucher\ benefit\ for\ volunteers|with\ reel\ voucher\ benefits\ for\ volunteers|with\ reel\ voucher\ benefit\ for\ workers|with\ reel\ voucher\ benefits\ for\ workers|with\ reel\ voucher\ benefit\ for\ everyone|with\ reel\ voucher\ benefits\ for\ everyone|with\ reel\ voucher\ benefit\ for\ team\ members|with\ reel\ voucher\ benefits\ for\ team\ members|with\ reel\ voucher\ benefit\ for\ colleagues|with\ reel\ voucher\ benefits\ for\ colleagues|our\ reel\ voucher\ benefits\ for\ employees|our\ reel\ voucher\ benefit\ for\ all\ staff|our\ reel\ voucher\ benefits\ for\ all\ staff|our\ reel\ voucher\ benefit\ for\ all\ employees|our\ reel\ voucher\ benefits\ for\ all\ employees|our\ reel\ voucher\ benefits\ for\ team|our\ reel\ voucher\ benefit\ for\ volunteers|our\ reel\ voucher\ benefits\ for\ volunteers|our\ reel\ voucher\ benefit\ for\ workers|our\ reel\ voucher\ benefits\ for\ workers|our\ reel\ voucher\ benefit\ for\ everyone|our\ reel\ voucher\ benefits\ for\ everyone|our\ reel\ voucher\ benefit\ for\ team\ members|our\ reel\ voucher\ benefits\ for\ team\ members|our\ reel\ voucher\ benefit\ for\ colleagues|our\ reel\ voucher\ benefits\ for\ colleagues|your\ reel\ voucher\ benefits\ for\ staff|your\ reel\ voucher\ benefit\ for\ employees|your\ reel\ voucher\ benefits\ for\ employees|your\ reel\ voucher\ benefit\ for\ all\ staff|your\ reel\ voucher\ benefits\ for\ all\ staff|your\ reel\ voucher\ benefit\ for\ all\ employees|your\ reel\ voucher\ benefits\ for\ all\ employees|your\ reel\ voucher\ benefit\ for\ team|your\ reel\ voucher\ benefits\ for\ team|your\ reel\ voucher\ benefit\ for\ volunteers|your\ reel\ voucher\ benefits\ for\ volunteers|your\ reel\ voucher\ benefit\ for\ workers|your\ reel\ voucher\ benefits\ for\ workers|your\ reel\ voucher\ benefit\ for\ everyone|your\ reel\ voucher\ benefits\ for\ everyone|your\ reel\ voucher\ benefit\ for\ team\ members|your\ reel\ voucher\ benefits\ for\ team\ members|your\ reel\ voucher\ benefit\ for\ colleagues|your\ reel\ voucher\ benefits\ for\ colleagues|reel\ voucher\ benefit\ for\ widows|reel\ voucher\ benefits\ for\ widows|reel\ voucher\ benefit\ for\ widowers|reel\ voucher\ benefits\ for\ widowers|reel\ voucher\ benefit\ for\ orphans|reel\ voucher\ benefits\ for\ orphans|reel\ voucher\ benefit\ for\ foster\ parents|reel\ voucher\ benefits\ for\ foster\ parents|reel\ voucher\ benefit\ for\ single\ parents|reel\ voucher\ benefits\ for\ single\ parents|reel\ voucher\ benefit\ for\ new\ parents|reel\ voucher\ benefits\ for\ new\ parents|reel\ voucher\ benefit\ for\ expecting\ mothers|reel\ voucher\ benefits\ for\ expecting\ mothers|reel\ voucher\ benefit\ for\ pregnant\ women|reel\ voucher\ benefits\ for\ pregnant\ women|reel\ voucher\ benefit\ helpline|reel\ voucher\ benefits\ helpline|reel\ voucher\ benefit\ hotline|reel\ voucher\ benefits\ hotline|reel\ voucher\ benefit\ center|reel\ voucher\ benefits\ center|reel\ voucher\ benefit\ centre|reel\ voucher\ benefits\ centre|reel\ voucher\ benefit\ office|reel\ voucher\ benefits\ office|reel\ voucher\ benefit\ desk|reel\ voucher\ benefits\ desk|reel\ voucher\ benefit\ line|reel\ voucher\ benefits\ line|reel\ voucher\ benefit\ \$3000|reel\ voucher\ benefits\ \$3000|reel\ voucher\ benefit\ worth\ \$3000|reel\ voucher\ benefits\ worth\ \$3000|reel\ voucher\ benefit\ up\ to\ \$3000|reel\ voucher\ benefits\ up\ to\ \$3000|reel\ voucher\ benefit\ \$525|reel\ voucher\ benefits\ \$525|reel\ voucher\ benefit\ \$575|reel\ voucher\ benefits\ \$575|reel\ voucher\ benefit\ twice\ a\ month|reel\ voucher\ benefits\ twice\ a\ month|reel\ voucher\ benefit\ twice\ a\ year|reel\ voucher\ benefits\ twice\ a\ year|reel\ voucher\ benefit\ once\ a\ month|reel\ voucher\ benefits\ once\ a\ month|reel\ voucher\ benefit\ once\ a\ year|reel\ voucher\ benefits\ once\ a\ year|reel\ voucher\ benefit\.\.|reel\ voucher\ benefits\.\.|free\ reel\-voucher\ benefit|free\ reel\-voucher\ benefits|includes\ reel\-voucher\ benefit|includes\ reel\-voucher\ benefits|with\ reel\-voucher\ benefit|with\ reel\-voucher\ benefits|our\ reel\-voucher\ benefit|our\ reel\-voucher\ benefits|your\ reel\-voucher\ benefit|your\ reel\-voucher\ benefits|a\ reel\-voucher\ benefits|the\ reel\-voucher\ benefit|monthly\ reel\-voucher\ benefit|monthly\ reel\-voucher\ benefits|annual\ reel\-voucher\ benefit|annual\ reel\-voucher\ benefits|generous\ reel\-voucher\ benefit|generous\ reel\-voucher\ benefits|paid\ reel\-voucher\ benefit|paid\ reel\-voucher\ benefits|reel\-voucher\ benefits\ for\ employees|reel\-voucher\ benefits\ for\ all\ staff|reel\-voucher\ benefits\ for\ all\ employees|reel\-voucher\ benefits\ for\ team|reel\-voucher\ benefit\ for\ volunteers|reel\-voucher\ benefits\ for\ volunteers|reel\-voucher\ benefit\ for\ workers|reel\-voucher\ benefits\ for\ workers|reel\-voucher\ benefit\ for\ everyone|reel\-voucher\ benefits\ for\ everyone|reel\-voucher\ benefit\ for\ team\ members|reel\-voucher\ benefits\ for\ team\ members|reel\-voucher\ benefit\ for\ colleagues|reel\-voucher\ benefits\ for\ colleagues|reel\-voucher\ benefit\ for\ contractors|reel\-voucher\ benefits\ for\ contractors|reel\-voucher\ benefit\ for\ interns|reel\-voucher\ benefits\ for\ interns|reel\-voucher\ benefit\ package|reel\-voucher\ benefits\ package|reel\-voucher\ benefit\ scheme|reel\-voucher\ benefits\ scheme|reel\-voucher\ benefit\ policy|reel\-voucher\ benefits\ policy|reel\-voucher\ benefit\ perk|reel\-voucher\ benefits\ perk|reel\-voucher\ benefit\ options|reel\-voucher\ benefits\ options|reel\ voucher\ benefit\ \$3500|reel\ voucher\ benefits\ \$3500|reel\ voucher\ benefit\ worth\ \$3500|reel\ voucher\ benefits\ worth\ \$3500|reel\ voucher\ benefit\ up\ to\ \$3500|reel\ voucher\ benefits\ up\ to\ \$3500|reel\ voucher\ benefit\ \$625|reel\ voucher\ benefits\ \$625|reel\ voucher\ benefit\ \$675|reel\ voucher\ benefits\ \$675|reel\ voucher\ benefit\ for\ stepparents|reel\ voucher\ benefits\ for\ stepparents|reel\ voucher\ benefit\ for\ stepmothers|reel\ voucher\ benefits\ for\ stepmothers|reel\ voucher\ benefit\ for\ stepfathers|reel\ voucher\ benefits\ for\ stepfathers|reel\ voucher\ benefit\ for\ godparents|reel\ voucher\ benefits\ for\ godparents|reel\ voucher\ benefit\ for\ godmothers|reel\ voucher\ benefits\ for\ godmothers|reel\ voucher\ benefit\ for\ godfathers|reel\ voucher\ benefits\ for\ godfathers|reel\ voucher\ benefit\ for\ boyfriends|reel\ voucher\ benefits\ for\ boyfriends|reel\ voucher\ benefit\ for\ girlfriends|reel\ voucher\ benefits\ for\ girlfriends|reel\ voucher\ benefit\ marketplace|reel\ voucher\ benefits\ marketplace|reel\ voucher\ benefit\ store|reel\ voucher\ benefits\ store|reel\ voucher\ benefit\ shop|reel\ voucher\ benefits\ shop|reel\ voucher\ benefit\ catalog|reel\ voucher\ benefits\ catalog|reel\ voucher\ benefit\ catalogue|reel\ voucher\ benefits\ catalogue|reel\ voucher\ benefit\ directory|reel\ voucher\ benefits\ directory|reel\ voucher\ benefit\ guide|reel\ voucher\ benefits\ guide|reel\ voucher\ benefit\ handbook|reel\ voucher\ benefits\ handbook|reel\ voucher\ benefit\ every\ other\ month|reel\ voucher\ benefits\ every\ other\ month|reel\ voucher\ benefit\ every\ other\ year|reel\ voucher\ benefits\ every\ other\ year|reel\ voucher\ benefit\ every\ other\ week|reel\ voucher\ benefits\ every\ other\ week|reel\ voucher\ benefit\ twice\ weekly|reel\ voucher\ benefits\ twice\ weekly|reel\ voucher\ benefit\ twice\ monthly|reel\ voucher\ benefits\ twice\ monthly|reel\ voucher\ benefit\ twice\ yearly|reel\ voucher\ benefits\ twice\ yearly|reel\ voucher\ benefit\ once\ weekly|reel\ voucher\ benefits\ once\ weekly|reel\ voucher\ benefits\.\.\.|"reel\ voucher\ benefit"|"reel\ voucher\ benefits"|'reel\ voucher\ benefit'|'reel\ voucher\ benefits'|“reel\ voucher\ benefit”|“reel\ voucher\ benefits”|‘reel\ voucher\ benefit’|‘reel\ voucher\ benefits’|\[reel\ voucher\ benefit\]|\[reel\ voucher\ benefits\]|\{reel\ voucher\ benefit\}|\{reel\ voucher\ benefits\}|«reel\ voucher\ benefit»|«reel\ voucher\ benefits»|\(reel\ voucher\ benefit|\(reel\ voucher\ benefits|\[reel\ voucher\ benefit|\[reel\ voucher\ benefits|reel​\ voucher\ benefit|reel​\ voucher\ benefits|reel\ voucher\ bene​fit|reel\ voucher\ bene​fits|reel‌\ voucher\ benefit|reel‌\ voucher\ benefits|reel\ voucher\ bene‌fit|reel\ voucher\ bene‌fits|reel‍\ voucher\ benefit|reel‍\ voucher\ benefits|reel\ voucher\ bene‍fit|reel\ voucher\ bene‍fits|reel­\ voucher\ benefit|reel­\ voucher\ benefits|reel\ voucher\ bene­fit|reel\ voucher\ bene­fits|reel⁠\ voucher\ benefit|reel⁠\ voucher\ benefits|reel\ voucher\ bene⁠fit|reel\ voucher\ bene⁠fits|reel﻿\ voucher\ benefit|reel﻿\ voucher\ benefits|reel\ voucher\ bene﻿fit|reel\ voucher\ bene﻿fits|reel\ voucher\ benefit\ \&\ perks|reel\ voucher\ benefits\ \&\ perks|reel\ voucher\ benefit\ \+\ perks|reel\ voucher\ benefits\ \+\ perks|reel\ voucher\ benefit\ \&\ benefits|reel\ voucher\ benefits\ \&\ benefits|reel\ voucher\ benefit\ \+\ benefits|reel\ voucher\ benefits\ \+\ benefits|reel\ voucher\ benefit\ \&\ extras|reel\ voucher\ benefits\ \&\ extras|reel\ voucher\ benefit\ \+\ extras|reel\ voucher\ benefits\ \+\ extras|plus\ reel\ voucher\ benefit|plus\ reel\ voucher\ benefits|plus\ reel\ voucher\ benefit\ program|plus\ reel\ voucher\ benefits\ program|also\ reel\ voucher\ benefit|also\ reel\ voucher\ benefits|also\ reel\ voucher\ benefit\ program|also\ reel\ voucher\ benefits\ program|our\ reel\ voucher\ benefit\ scheme|our\ reel\ voucher\ benefits\ scheme|our\ reel\ voucher\ benefit\ perk|our\ reel\ voucher\ benefits\ perk|your\ reel\ voucher\ benefits\ program|your\ reel\ voucher\ benefits\ plan|your\ reel\ voucher\ benefit\ package|your\ reel\ voucher\ benefits\ package|your\ reel\ voucher\ benefit\ scheme|your\ reel\ voucher\ benefits\ scheme|your\ reel\ voucher\ benefit\ perk|your\ reel\ voucher\ benefits\ perk|the\ reel\ voucher\ benefits\ program|the\ reel\ voucher\ benefits\ scheme|the\ reel\ voucher\ benefits\ perk|a\ reel\ voucher\ benefits\ scheme|a\ reel\ voucher\ benefits\ perk|free\ reel\ voucher\ benefit\ package|free\ reel\ voucher\ benefits\ package|free\ reel\ voucher\ benefit\ scheme|free\ reel\ voucher\ benefits\ scheme|free\ reel\ voucher\ benefit\ perk|free\ reel\ voucher\ benefits\ perk|staff\ reel\ voucher\ benefits\ program|staff\ reel\ voucher\ benefit\ plan|staff\ reel\ voucher\ benefits\ plan|staff\ reel\ voucher\ benefit\ package|staff\ reel\ voucher\ benefits\ package|staff\ reel\ voucher\ benefit\ scheme|staff\ reel\ voucher\ benefits\ scheme|staff\ reel\ voucher\ benefit\ perk|staff\ reel\ voucher\ benefits\ perk|employee\ reel\ voucher\ benefits\ plan|employee\ reel\ voucher\ benefit\ package|employee\ reel\ voucher\ benefits\ package|employee\ reel\ voucher\ benefit\ scheme|employee\ reel\ voucher\ benefits\ scheme|employee\ reel\ voucher\ benefit\ perk|employee\ reel\ voucher\ benefits\ perk|monthly\ reel\ voucher\ benefit\ scheme|monthly\ reel\ voucher\ benefits\ scheme|monthly\ reel\ voucher\ benefit\ perk|monthly\ reel\ voucher\ benefits\ perk|annual\ reel\ voucher\ benefits\ program|annual\ reel\ voucher\ benefits\ plan|annual\ reel\ voucher\ benefits\ package|annual\ reel\ voucher\ benefit\ scheme|annual\ reel\ voucher\ benefits\ scheme|annual\ reel\ voucher\ benefit\ perk|annual\ reel\ voucher\ benefits\ perk|generous\ reel\ voucher\ benefits\ plan|generous\ reel\ voucher\ benefits\ package|generous\ reel\ voucher\ benefit\ scheme|generous\ reel\ voucher\ benefits\ scheme|generous\ reel\ voucher\ benefit\ perk|generous\ reel\ voucher\ benefits\ perk|paid\ reel\ voucher\ benefit\ program|paid\ reel\ voucher\ benefits\ program|paid\ reel\ voucher\ benefit\ plan|paid\ reel\ voucher\ benefits\ plan|paid\ reel\ voucher\ benefit\ package|paid\ reel\ voucher\ benefits\ package|paid\ reel\ voucher\ benefit\ scheme|paid\ reel\ voucher\ benefits\ scheme|paid\ reel\ voucher\ benefit\ perk|paid\ reel\ voucher\ benefits\ perk|includes\ reel\ voucher\ benefits\ program|includes\ reel\ voucher\ benefit\ plan|includes\ reel\ voucher\ benefits\ plan|includes\ reel\ voucher\ benefit\ package|includes\ reel\ voucher\ benefits\ package|includes\ reel\ voucher\ benefit\ scheme|includes\ reel\ voucher\ benefits\ scheme|includes\ reel\ voucher\ benefit\ perk|includes\ reel\ voucher\ benefits\ perk|with\ reel\ voucher\ benefit\ program|with\ reel\ voucher\ benefits\ program|with\ reel\ voucher\ benefit\ plan|with\ reel\ voucher\ benefits\ plan|with\ reel\ voucher\ benefit\ package|with\ reel\ voucher\ benefits\ package|with\ reel\ voucher\ benefit\ scheme|with\ reel\ voucher\ benefits\ scheme|with\ reel\ voucher\ benefit\ perk|with\ reel\ voucher\ benefits\ perk|reel\ voucher\ benefit\ for\ fiances|reel\ voucher\ benefits\ for\ fiances|reel\ voucher\ benefit\ for\ fiancees|reel\ voucher\ benefits\ for\ fiancees|reel\ voucher\ benefit\ for\ roommates|reel\ voucher\ benefits\ for\ roommates|reel\ voucher\ benefit\ for\ housemates|reel\ voucher\ benefits\ for\ housemates|reel\ voucher\ benefit\ for\ neighbors|reel\ voucher\ benefits\ for\ neighbors|reel\ voucher\ benefit\ for\ neighbours|reel\ voucher\ benefits\ for\ neighbours|reel\ voucher\ benefit\ for\ guests|reel\ voucher\ benefits\ for\ guests|reel\ voucher\ benefit\ for\ visitors|reel\ voucher\ benefits\ for\ visitors|reel\ voucher\ benefit\ lounge|reel\ voucher\ benefits\ lounge|reel\ voucher\ benefit\ room|reel\ voucher\ benefits\ room|reel\ voucher\ benefit\ space|reel\ voucher\ benefits\ space|reel\ voucher\ benefit\ area|reel\ voucher\ benefits\ area|reel\ voucher\ benefit\ zone|reel\ voucher\ benefits\ zone|reel\ voucher\ benefit\ corner|reel\ voucher\ benefits\ corner|reel\ voucher\ benefit\ hub|reel\ voucher\ benefits\ hub|reel\ voucher\ benefit\ club|reel\ voucher\ benefits\ club|reel\ voucher\ benefit\ \$4000|reel\ voucher\ benefits\ \$4000|reel\ voucher\ benefit\ worth\ \$4000|reel\ voucher\ benefits\ worth\ \$4000|reel\ voucher\ benefit\ up\ to\ \$4000|reel\ voucher\ benefits\ up\ to\ \$4000|reel\ voucher\ benefit\ \$725|reel\ voucher\ benefits\ \$725|reel\ voucher\ benefit\ \$775|reel\ voucher\ benefits\ \$775|reel\ voucher\ benefit\ every\ fortnight|reel\ voucher\ benefits\ every\ fortnight|reel\ voucher\ benefit\ fortnightly|reel\ voucher\ benefits\ fortnightly|reel\ voucher\ benefit\ biweekly|reel\ voucher\ benefits\ biweekly|reel\ voucher\ benefit\ every\ two\ weeks|reel\ voucher\ benefits\ every\ two\ weeks|reel\ voucher\ benefit\ every\ two\ months|reel\ voucher\ benefits\ every\ two\ months|reel\ voucher\ benefit\~|reel\ voucher\ benefits\~|reel\ voucher\ benefit\*|reel\ voucher\ benefits\*|reel\ voucher\ benefit\ for\ landlords|reel\ voucher\ benefits\ for\ landlords|reel\ voucher\ benefit\ for\ landladies|reel\ voucher\ benefits\ for\ landladies|reel\ voucher\ benefit\ for\ tenants|reel\ voucher\ benefits\ for\ tenants|reel\ voucher\ benefit\ for\ renters|reel\ voucher\ benefits\ for\ renters|reel\ voucher\ benefit\ for\ homeowners|reel\ voucher\ benefits\ for\ homeowners|reel\ voucher\ benefit\ for\ residents|reel\ voucher\ benefits\ for\ residents|reel\ voucher\ benefit\ for\ occupants|reel\ voucher\ benefits\ for\ occupants|reel\ voucher\ benefit\ for\ dwellers|reel\ voucher\ benefits\ for\ dwellers|reel\ voucher\ benefit\ for\ lodgers|reel\ voucher\ benefits\ for\ lodgers|reel\ voucher\ benefit\ for\ boarders|reel\ voucher\ benefits\ for\ boarders|reel\ voucher\ benefit\ arena|reel\ voucher\ benefits\ arena|reel\ voucher\ benefit\ stadium|reel\ voucher\ benefits\ stadium|reel\ voucher\ benefit\ venue|reel\ voucher\ benefits\ venue|reel\ voucher\ benefit\ campus|reel\ voucher\ benefits\ campus|reel\ voucher\ benefit\ facility|reel\ voucher\ benefits\ facility|reel\ voucher\ benefit\ complex|reel\ voucher\ benefits\ complex|reel\ voucher\ benefit\ pavilion|reel\ voucher\ benefits\ pavilion|reel\ voucher\ benefit\ terrace|reel\ voucher\ benefits\ terrace|reel\ voucher\ benefit\ balcony|reel\ voucher\ benefits\ balcony|reel\ voucher\ benefit\ deck|reel\ voucher\ benefits\ deck|reel\ voucher\ benefit\ patio|reel\ voucher\ benefits\ patio|reel\ voucher\ benefit\ \$4500|reel\ voucher\ benefits\ \$4500|reel\ voucher\ benefit\ worth\ \$4500|reel\ voucher\ benefits\ worth\ \$4500|reel\ voucher\ benefit\ up\ to\ \$4500|reel\ voucher\ benefits\ up\ to\ \$4500|reel\ voucher\ benefit\ \$825|reel\ voucher\ benefits\ \$825|reel\ voucher\ benefit\ \$875|reel\ voucher\ benefits\ \$875|reel\ voucher\ benefit\ each\ quarter|reel\ voucher\ benefits\ each\ quarter|reel\ voucher\ benefit\ per\ quarter|reel\ voucher\ benefits\ per\ quarter|reel\ voucher\ benefit\ every\ semester|reel\ voucher\ benefits\ every\ semester|reel\ voucher\ benefit\ each\ semester|reel\ voucher\ benefits\ each\ semester|reel\ voucher\ benefit\ per\ semester|reel\ voucher\ benefits\ per\ semester|reel\ voucher\ benefit\ every\ trimester|reel\ voucher\ benefits\ every\ trimester|reel\ voucher\ benefit\^|reel\ voucher\ benefits\^|reel\ voucher\ benefit\#|reel\ voucher\ benefits\#|reel\ voucher\ benefit@|reel\ voucher\ benefits@|•reel\ voucher\ benefit|•reel\ voucher\ benefits|\*\ reel\ voucher\ benefit|\*\ reel\ voucher\ benefits|>\ reel\ voucher\ benefit|>\ reel\ voucher\ benefits|—\ reel\ voucher\ benefit|—\ reel\ voucher\ benefits|–\ reel\ voucher\ benefit|–\ reel\ voucher\ benefits|enjoy\ reel\ voucher\ benefit|enjoy\ reel\ voucher\ benefits|enjoy\ reel\ voucher\ benefit\ program|enjoy\ reel\ voucher\ benefits\ program|get\ reel\ voucher\ benefit|get\ reel\ voucher\ benefits|get\ reel\ voucher\ benefit\ program|get\ reel\ voucher\ benefits\ program|receive\ reel\ voucher\ benefit|receive\ reel\ voucher\ benefits|receive\ reel\ voucher\ benefit\ program|receive\ reel\ voucher\ benefits\ program|offering\ reel\ voucher\ benefit|offering\ reel\ voucher\ benefits|offering\ reel\ voucher\ benefit\ program|offering\ reel\ voucher\ benefits\ program|providing\ reel\ voucher\ benefit|providing\ reel\ voucher\ benefits|providing\ reel\ voucher\ benefit\ program|providing\ reel\ voucher\ benefits\ program|featuring\ reel\ voucher\ benefit|featuring\ reel\ voucher\ benefits|featuring\ reel\ voucher\ benefit\ program|featuring\ reel\ voucher\ benefits\ program|reel\ voucher\ benefit\ \&\ rewards|reel\ voucher\ benefits\ \&\ rewards|reel\ voucher\ benefit\ \+\ rewards|reel\ voucher\ benefits\ \+\ rewards|reel\ voucher\ benefit\ \&\ savings|reel\ voucher\ benefits\ \&\ savings|reel\ voucher\ benefit\ \+\ savings|reel\ voucher\ benefits\ \+\ savings|reel\ voucher\ benefit\ \&\ discounts|reel\ voucher\ benefits\ \&\ discounts|reel\ voucher\ benefit\ \+\ discounts|reel\ voucher\ benefits\ \+\ discounts|‹reel\ voucher\ benefit›|‹reel\ voucher\ benefits›|„reel\ voucher\ benefit“|„reel\ voucher\ benefits“|〈reel\ voucher\ benefit〉|〈reel\ voucher\ benefits〉|​reel\ voucher\ benefit|​reel\ voucher\ benefits|reel\ voucher\ benefit​|reel\ voucher\ benefits​|⁠reel\ voucher\ benefit|⁠reel\ voucher\ benefits|reel\ voucher\ benefit⁠|reel\ voucher\ benefits⁠|﻿reel\ voucher\ benefit|﻿reel\ voucher\ benefits|reel\ voucher\ benefit﻿|reel\ voucher\ benefits﻿|great\ reel\ voucher\ benefit|great\ reel\ voucher\ benefits|great\ reel\ voucher\ benefit\ program|discounted\ reel\ voucher\ benefit|discounted\ reel\ voucher\ benefits|discounted\ reel\ voucher\ benefit\ program|employer\-paid\ reel\ voucher\ benefit|employer\-paid\ reel\ voucher\ benefits|employer\-paid\ reel\ voucher\ benefit\ program|company\-paid\ reel\ voucher\ benefit|company\-paid\ reel\ voucher\ benefits|company\-paid\ reel\ voucher\ benefit\ program|exclusive\ reel\ voucher\ benefit|exclusive\ reel\ voucher\ benefits|exclusive\ reel\ voucher\ benefit\ program|premium\ reel\ voucher\ benefit|premium\ reel\ voucher\ benefits|premium\ reel\ voucher\ benefit\ program|reel\ voucher\ benefit\ after\ probation|reel\ voucher\ benefits\ after\ probation|reel\ voucher\ benefit\ for\ part\-time\ employees|reel\ voucher\ benefits\ for\ part\-time\ employees|reel\ voucher\ benefit\ for\ full\-time\ employees|reel\ voucher\ benefits\ for\ full\-time\ employees|reel\ voucher\ benefit\?\?|reel\ voucher\ benefits\?\?|reel\ voucher\ benefits!\?|reel\ voucher\ benefit\ for\ customers|reel\ voucher\ benefits\ for\ customers|reel\ voucher\ benefit\ for\ clients|reel\ voucher\ benefits\ for\ clients|reel\ voucher\ benefits\ for\ members|reel\ voucher\ benefit\ for\ subscribers|reel\ voucher\ benefits\ for\ subscribers|reel\ voucher\ benefit\ for\ patrons|reel\ voucher\ benefits\ for\ patrons|reel\ voucher\ benefit\ for\ shoppers|reel\ voucher\ benefits\ for\ shoppers|reel\ voucher\ benefit\ for\ buyers|reel\ voucher\ benefits\ for\ buyers|reel\ voucher\ benefit\ for\ users|reel\ voucher\ benefits\ for\ users|reel\ voucher\ benefit\ studio|reel\ voucher\ benefits\ studio|reel\ voucher\ benefit\ gymnasium|reel\ voucher\ benefits\ gymnasium|reel\ voucher\ benefit\ courtyard|reel\ voucher\ benefits\ courtyard|reel\ voucher\ benefit\ garden|reel\ voucher\ benefits\ garden|reel\ voucher\ benefit\ rooftop|reel\ voucher\ benefits\ rooftop|reel\ voucher\ benefit\ clubhouse|reel\ voucher\ benefits\ clubhouse|reel\ voucher\ benefit\ lodge|reel\ voucher\ benefits\ lodge|reel\ voucher\ benefit\ resort|reel\ voucher\ benefits\ resort|reel\ voucher\ benefit\ \$5000|reel\ voucher\ benefits\ \$5000|reel\ voucher\ benefit\ worth\ \$5000|reel\ voucher\ benefits\ worth\ \$5000|reel\ voucher\ benefit\ up\ to\ \$5000|reel\ voucher\ benefits\ up\ to\ \$5000|reel\ voucher\ benefit\ \$925|reel\ voucher\ benefits\ \$925|reel\ voucher\ benefit\ \$975|reel\ voucher\ benefits\ \$975|reel\ voucher\ benefit\ per\ annum|reel\ voucher\ benefits\ per\ annum|reel\ voucher\ benefit\ each\ trimester|reel\ voucher\ benefits\ each\ trimester|reel\ voucher\ benefit\ per\ trimester|reel\ voucher\ benefits\ per\ trimester|reel\ voucher\ benefit\ every\ academic\ year|reel\ voucher\ benefits\ every\ academic\ year|reel\ voucher\ benefit\ each\ academic\ year|reel\ voucher\ benefits\ each\ academic\ year|claim\ reel\ voucher\ benefit|claim\ reel\ voucher\ benefits|redeem\ reel\ voucher\ benefit|redeem\ reel\ voucher\ benefits|unlock\ reel\ voucher\ benefit|unlock\ reel\ voucher\ benefits|access\ reel\ voucher\ benefit|access\ reel\ voucher\ benefits|explore\ reel\ voucher\ benefit|explore\ reel\ voucher\ benefits|discover\ reel\ voucher\ benefit|discover\ reel\ voucher\ benefits|reel\ voucher\ benefit\ \&\ bonuses|reel\ voucher\ benefits\ \&\ bonuses|reel\ voucher\ benefit\ \+\ bonuses|reel\ voucher\ benefits\ \+\ bonuses|reel\ voucher\ benefit\ \&\ offers|reel\ voucher\ benefits\ \&\ offers|reel\ voucher\ benefit\ \+\ offers|reel\ voucher\ benefits\ \+\ offers|reel\ voucher\ benefit\ \&\ deals|reel\ voucher\ benefits\ \&\ deals|reel\ voucher\ benefit\ \+\ deals|reel\ voucher\ benefits\ \+\ deals|《reel\ voucher\ benefit》|《reel\ voucher\ benefits》|「reel\ voucher\ benefit」|「reel\ voucher\ benefits」|【reel\ voucher\ benefit】|【reel\ voucher\ benefits】|reel\ voucher\ benefit%|reel\ voucher\ benefits%|amazing\ reel\ voucher\ benefit|amazing\ reel\ voucher\ benefits|amazing\ reel\ voucher\ benefit\ program|wonderful\ reel\ voucher\ benefit|wonderful\ reel\ voucher\ benefits|wonderful\ reel\ voucher\ benefit\ program|outstanding\ reel\ voucher\ benefit|outstanding\ reel\ voucher\ benefits|outstanding\ reel\ voucher\ benefit\ program|exceptional\ reel\ voucher\ benefit|exceptional\ reel\ voucher\ benefits|exceptional\ reel\ voucher\ benefit\ program|special\ reel\ voucher\ benefit|special\ reel\ voucher\ benefits|special\ reel\ voucher\ benefit\ program|unique\ reel\ voucher\ benefit|unique\ reel\ voucher\ benefits|unique\ reel\ voucher\ benefit\ program|\$200\ reel\ voucher\ benefit|\$200\ reel\ voucher\ benefits|\$500\ reel\ voucher\ benefit|\$500\ reel\ voucher\ benefits|reel\ voucher\ benefit\ up\ to\ \$500|reel\ voucher\ benefits\ up\ to\ \$500|reel\ voucher\ benefit\ on\ fridays|reel\ voucher\ benefits\ on\ fridays|reel\ voucher\ benefit\ on\ weekends|reel\ voucher\ benefits\ on\ weekends|reel\ voucher\ benefit\ every\ friday|reel\ voucher\ benefit\ each\ friday|reel\ voucher\ benefit\ for\ athletes|reel\ voucher\ benefits\ for\ athletes|reel\ voucher\ benefit\ for\ players|reel\ voucher\ benefits\ for\ players|reel\ voucher\ benefit\ for\ coaches|reel\ voucher\ benefits\ for\ coaches|reel\ voucher\ benefit\ for\ referees|reel\ voucher\ benefits\ for\ referees|reel\ voucher\ benefit\ for\ spectators|reel\ voucher\ benefits\ for\ spectators|reel\ voucher\ benefit\ for\ fans|reel\ voucher\ benefits\ for\ fans|reel\ voucher\ benefit\ for\ supporters|reel\ voucher\ benefits\ for\ supporters|reel\ voucher\ benefit\ field|reel\ voucher\ benefits\ field|reel\ voucher\ benefit\ court|reel\ voucher\ benefits\ court|reel\ voucher\ benefit\ pitch|reel\ voucher\ benefits\ pitch|reel\ voucher\ benefit\ rink|reel\ voucher\ benefits\ rink|reel\ voucher\ benefit\ pool|reel\ voucher\ benefits\ pool|reel\ voucher\ benefit\ track|reel\ voucher\ benefits\ track|reel\ voucher\ benefit\ trail|reel\ voucher\ benefits\ trail|reel\ voucher\ benefit\ beach|reel\ voucher\ benefits\ beach|reel\ voucher\ benefit\ \$5500|reel\ voucher\ benefits\ \$5500|reel\ voucher\ benefit\ worth\ \$5500|reel\ voucher\ benefits\ worth\ \$5500|reel\ voucher\ benefit\ up\ to\ \$5500|reel\ voucher\ benefits\ up\ to\ \$5500|reel\ voucher\ benefit\ \$1025|reel\ voucher\ benefits\ \$1025|reel\ voucher\ benefit\ \$1075|reel\ voucher\ benefits\ \$1075|reel\ voucher\ benefit\ each\ season|reel\ voucher\ benefits\ each\ season|reel\ voucher\ benefit\ per\ season|reel\ voucher\ benefits\ per\ season|reel\ voucher\ benefit\ every\ term|reel\ voucher\ benefits\ every\ term|reel\ voucher\ benefit\ each\ term|reel\ voucher\ benefits\ each\ term|reel\ voucher\ benefit\ per\ term|reel\ voucher\ benefits\ per\ term|join\ reel\ voucher\ benefit|join\ reel\ voucher\ benefits|try\ reel\ voucher\ benefit|try\ reel\ voucher\ benefits|book\ reel\ voucher\ benefit|book\ reel\ voucher\ benefits|reserve\ reel\ voucher\ benefit|reserve\ reel\ voucher\ benefits|schedule\ reel\ voucher\ benefit|schedule\ reel\ voucher\ benefits|attend\ reel\ voucher\ benefit|attend\ reel\ voucher\ benefits|reel\ voucher\ benefit\ \&\ prizes|reel\ voucher\ benefits\ \&\ prizes|reel\ voucher\ benefit\ \+\ prizes|reel\ voucher\ benefits\ \+\ prizes|reel\ voucher\ benefit\ \&\ gifts|reel\ voucher\ benefits\ \&\ gifts|reel\ voucher\ benefit\ \+\ gifts|reel\ voucher\ benefits\ \+\ gifts|reel\ voucher\ benefit\ \&\ treats|reel\ voucher\ benefits\ \&\ treats|reel\ voucher\ benefit\ \+\ treats|reel\ voucher\ benefits\ \+\ treats|〔reel\ voucher\ benefit〕|〔reel\ voucher\ benefits〕|『reel\ voucher\ benefit』|『reel\ voucher\ benefits』|reel\ voucher\ benefit_|reel\ voucher\ benefits_|reel\ voucher\ benefit>|reel\ voucher\ benefits>|our\ weekly\ reel\ voucher\ benefit|our\ weekly\ reel\ voucher\ benefits|our\ monthly\ reel\ voucher\ benefit|our\ monthly\ reel\ voucher\ benefits|reel\ voucher\ benefits\ of\ \$75|weekly\ reel\ voucher\ benefits\ package|reel\ voucher\ benefit\ for\ casual\ staff|reel\ voucher\ benefits\ for\ casual\ staff|reel\ voucher\ benefit\ for\ agency\ staff|reel\ voucher\ benefits\ for\ agency\ staff|reel\ voucher\ benefit\ for\ associates|reel\ voucher\ benefits\ for\ associates|reel\ voucher\ benefit\ for\ consultants|reel\ voucher\ benefits\ for\ consultants|reel\ voucher\ benefit\ for\ bar\ staff|reel\ voucher\ benefits\ for\ bar\ staff|reel\ voucher\ benefit\ for\ leadership|reel\ voucher\ benefits\ for\ leadership|reel\ voucher\ benefit\ for\ supervisors|reel\ voucher\ benefits\ for\ supervisors|reel\ voucher\ benefit\ of\ 200\ dollars|reel\ voucher\ benefits\ of\ 200\ dollars|reel\ voucher\ benefit\ for\ employees\ only|reel\ voucher\ benefits\ for\ employees\ only|reel\ voucher\ benefit\ up\ to\ \$50|reel\ voucher\ benefits\ up\ to\ \$50|reel\ voucher\ benefit\ \$50|reel\ voucher\ benefits\ \$50|reel\ voucher\ benefit\ \-\ free|reel\ voucher\ benefits\ \-\ free|reel\ voucher\ benefit\ starting\ now|reel\ voucher\ benefits\ starting\ now|unlimited\ reel\ voucher\ benefit|unlimited\ reel\ voucher\ benefits|unlimited\ reel\ voucher\ benefit\ program|full\ reel\ voucher\ benefit|full\ reel\ voucher\ benefits|full\ reel\ voucher\ benefit\ program|comprehensive\ reel\ voucher\ benefit|comprehensive\ reel\ voucher\ benefits|comprehensive\ reel\ voucher\ benefit\ program|onsite\ reel\ voucher\ benefit|onsite\ reel\ voucher\ benefits|onsite\ reel\ voucher\ benefit\ program|on\-site\ reel\ voucher\ benefit|on\-site\ reel\ voucher\ benefits|on\-site\ reel\ voucher\ benefit\ program|reel\ voucher\ benefit\ programme|reel\ voucher\ benefits\ programme|reel\ voucher\ benefit\ programmes|reel\ voucher\ benefit\ \(annual\)|reel\ voucher\ benefits\ \(annual\)|reel\ voucher\ benefit\ covered|reel\ voucher\ benefits\ covered|reel\ voucher\ benefit\ upon\ joining|reel\ voucher\ benefits\ upon\ joining|reel\ voucher\ benefit\ on\ joining|reel\ voucher\ benefit\ when\ you\ join|reel\ voucher\ benefit\ program:|reel\ voucher\ benefit\ program\?|reel\ voucher\ benefits\ program:|\*\*reel\ voucher\ benefit\ program\*\*|\*reel\ voucher\ benefit\ program\*|reel\ voucher\ benefit\ deals|reel\ voucher\ benefit\ offers|reel\ voucher\ benefits\ deals|reel\ voucher\ benefits\ offers|reel\ voucher\ benefit\ included\?|reel\ voucher\ benefits\ included\?|reel\ voucher\ benefit\ guaranteed|reel\ voucher\ benefits\ guaranteed|reel\ voucher\ benefit\ on\ us|reel\ voucher\ benefits\ on\ us|reel\ voucher\ benefit\ too|reel\ voucher\ benefits\ too|reel\ voucher\ benefit\ in\ pay|reel\ voucher\ benefits\ in\ pay|reel\ voucher\ benefit\ \(level\ 2\)|reel\ voucher\ benefits\ \(level\ 2\)|reel\ voucher\ benefit\ level\ 2|reel\ voucher\ benefits\ level\ 2|reel\ voucher\ benefit\ \(level\ 3\)|reel\ voucher\ benefit\ level\ 3|reel\ voucher\ benefit\ \(optional\)|reel\ voucher\ benefits\ \(optional\)|reel\ voucher\ benefit\ \(voluntary\)|reel\ voucher\ benefits\ \(voluntary\)|reel\ voucher\ benefit\ \(elective\)|reel\ voucher\ benefits\ \(elective\)|reel\ voucher\ benefit\ \(extra\)|reel\ voucher\ benefits\ \(extra\)|reel\ voucher\ benefit\ \(bonus\)|reel\ voucher\ benefits\ \(bonus\)|reel\ voucher\ benefit\ \(additional\)|reel\ voucher\ benefits\ \(additional\)|reel\ voucher\ benefit\ \(available\)|reel\ voucher\ benefits\ \(available\)|reel\ voucher\ benefit\ \(offered\)|reel\ voucher\ benefits\ \(offered\)|reel\ voucher\ benefit\ \(provided\)|reel\ voucher\ benefits\ \(provided\)|reel\ voucher\ benefit\ \(complimentary\)|reel\ voucher\ benefits\ \(complimentary\)|reel\ voucher\ benefit\ \(free\ of\ charge\)|reel\ voucher\ benefits\ \(free\ of\ charge\)|reel\ voucher\ benefit\ \(at\ no\ cost\)|reel\ voucher\ benefits\ \(at\ no\ cost\)|reel\ voucher\ benefit\ \(where\ applicable\)|reel\ voucher\ benefits\ \(where\ applicable\)|reel\ voucher\ benefit\ \(subject\ to\ availability\)|reel\ voucher\ benefits\ \(subject\ to\ availability\)|reel\ voucher\ benefit\ \(terms\ apply\)|reel\ voucher\ benefits\ \(terms\ apply\)|reel\ voucher\ benefit\ optional|reel\ voucher\ benefits\ optional|optional\ reel\ voucher\ benefit|optional\ reel\ voucher\ benefits|reel\ voucher\ optional\ benefit|reel\ voucher\ optional\ benefits|reel\ voucher\ benefit\ as\ an\ extra|reel\ voucher\ benefits\ as\ an\ extra|reel\ voucher\ benefit\ as\ a\ bonus|reel\ voucher\ benefits\ as\ a\ bonus|reel\ voucher\ benefit\ where\ applicable|reel\ voucher\ benefits\ where\ applicable|reel\ voucher\ benefit\ subject\ to\ availability|reel\ voucher\ benefits\ subject\ to\ availability|reel\ voucher\ benefit\ terms\ apply|reel\ voucher\ benefits\ terms\ apply|reel\ voucher\ benefit\ at\ no\ extra\ cost|reel\ voucher\ benefits\ at\ no\ extra\ cost|reel\ voucher\ benefit\ free\ of\ charge|reel\ voucher\ benefits\ free\ of\ charge|reel\ voucher\ benefit\ at\ no\ charge|reel\ voucher\ benefits\ at\ no\ charge|reel\ voucher\ benefit\ as\ part\ of\ compensation|reel\ voucher\ benefits\ as\ part\ of\ compensation|reel\ voucher\ benefit\ available\ now|reel\ voucher\ benefits\ available\ now|reel\ voucher\ benefit\ to\ employees|reel\ voucher\ benefits\ to\ employees|reel\ voucher\ benefit\ offering|reel\ voucher\ benefits\ offering|reel\ voucher\ benefit\ as\ well|reel\ voucher\ benefits\ as\ well|reel\ voucher\ benefit\ daily|reel\ voucher\ benefits\ daily|reel\ voucher\ benefit\ at\ work|reel\ voucher\ benefits\ at\ work|reel\ voucher\ benefit\ on\ site|reel\ voucher\ benefits\ on\ site|reel\ voucher\ benefit\ program\ at\ work|reel\ voucher\ benefit\ program\ on\ site|reel\ voucher\ benefit—included|reel\ voucher\ benefits—included|reel\ voucher\ benefit\ \&\ program|reel\ voucher\ benefits\ \&\ program|reel\ voucher\ benefit\ \(no\ cost\)|reel\ voucher\ benefits\ \(no\ cost\)|reel\ voucher\ benefit\ for\ the\ season|reel\ voucher\ benefits\ for\ the\ season|reel\ voucher\ benefit\ annual|reel\ voucher\ benefits\ annual|eligible\ for\ reel\ voucher\ benefit|eligible\ for\ reel\ voucher\ benefits|reel\ voucher\ benefit\ eligible|reel\ voucher\ benefits\ eligible|free\ reel\ voucher\ benefit\ \(optional\)|free\ reel\ voucher\ benefits\ \(optional\)|reel\ voucher\ benefit\ \(perk\)|reel\ voucher\ benefits\ \(perk\)|reel\ voucher\ benefit\ \(yearly\)|reel\ voucher\ benefits\ \(yearly\)|reel\ voucher\ benefit\ \(seasonal\)|reel\ voucher\ benefits\ \(seasonal\)|reel\ voucher\ benefit\ \(unlimited\)|reel\ voucher\ benefits\ \(unlimited\)|reel\ voucher\ benefit\ \(for\ all\)|reel\ voucher\ benefits\ \(for\ all\)|reel\ voucher\ benefit\ \(season\)|reel\ voucher\ benefits\ \(season\)|reel\ voucher\ benefit\ for\ cousin|reel\ voucher\ benefits\ for\ cousin|reel\ voucher\ benefit\ for\ son|reel\ voucher\ benefits\ for\ son|reel\ voucher\ benefit\ for\ daughter|reel\ voucher\ benefits\ for\ daughter|reel\ voucher\ benefit\ for\ brother|reel\ voucher\ benefits\ for\ brother|reel\ voucher\ benefit\ for\ sister|reel\ voucher\ benefits\ for\ sister|reel\ voucher\ benefit\ for\ husband|reel\ voucher\ benefits\ for\ husband|reel\ voucher\ benefit\ for\ wife|reel\ voucher\ benefits\ for\ wife|reel\ voucher\ benefit\ for\ niece|reel\ voucher\ benefits\ for\ niece|reel\ voucher\ benefit\ for\ nephew|reel\ voucher\ benefits\ for\ nephew|reel\ voucher\ benefit\ for\ uncle|reel\ voucher\ benefits\ for\ uncle|reel\ voucher\ benefit\ for\ aunt|reel\ voucher\ benefits\ for\ aunt|reel\ voucher\ benefit\ for\ grandchild|reel\ voucher\ benefits\ for\ grandchild|reel\ voucher\ benefit\ for\ sibling|reel\ voucher\ benefits\ for\ sibling|reel\ voucher\ benefit\ for\ parent|reel\ voucher\ benefits\ for\ parent|reel\ voucher\ benefit\ for\ mother|reel\ voucher\ benefits\ for\ mother|reel\ voucher\ benefit\ for\ father|reel\ voucher\ benefits\ for\ father|reel\ voucher\ benefit\ for\ child|reel\ voucher\ benefits\ for\ child|reel\ voucher\ benefit\ for\ spouse|reel\ voucher\ benefits\ for\ spouse|reel\ voucher\ benefit\ for\ partner|reel\ voucher\ benefits\ for\ partner|reel\ voucher\ benefit\ for\ dependent|reel\ voucher\ benefits\ for\ dependent|reel\ voucher\ benefit\ for\ retiree|reel\ voucher\ benefits\ for\ retiree|reel\ voucher\ benefit\ for\ veteran|reel\ voucher\ benefits\ for\ veteran|reel\ voucher\ benefit\ for\ senior|reel\ voucher\ benefits\ for\ senior|reel\ voucher\ benefit\ for\ grandparent|reel\ voucher\ benefits\ for\ grandparent|reel\ voucher\ benefit\ for\ toddler|reel\ voucher\ benefits\ for\ toddler|reel\ voucher\ benefit\ for\ infant|reel\ voucher\ benefits\ for\ infant|reel\ voucher\ benefit\ for\ baby|reel\ voucher\ benefits\ for\ baby|reel\ voucher\ benefit\ for\ teen|reel\ voucher\ benefits\ for\ teen|reel\ voucher\ benefit\ for\ teenager|reel\ voucher\ benefits\ for\ teenager|reel\ voucher\ benefit\ for\ adult|reel\ voucher\ benefits\ for\ adult|reel\ voucher\ benefit\ for\ woman|reel\ voucher\ benefits\ for\ woman|reel\ voucher\ benefit\ for\ man|reel\ voucher\ benefits\ for\ man|reel\ voucher\ benefit\ for\ girl|reel\ voucher\ benefits\ for\ girl|reel\ voucher\ benefit\ for\ boy|reel\ voucher\ benefits\ for\ boy|reel\ voucher\ benefit\ for\ your\ family|reel\ voucher\ benefits\ for\ your\ family|reel\ voucher\ benefit\ for\ family|reel\ voucher\ benefits\ for\ family|reel\ voucher\ benefit\ for\ your\ friends|reel\ voucher\ benefits\ for\ your\ friends|reel\ voucher\ benefit\ program\ included|reel\ voucher\ benefits\ program\ included|reel\ voucher\ benefit\ package\ included|reel\ voucher\ benefits\ package\ included|reel\ voucher\ benefit\ plan\ included|reel\ voucher\ benefits\ plan\ included|reel\ voucher\ benefit\ for\ coworkers|reel\ voucher\ benefits\ for\ coworkers|reel\ voucher\ benefit\ for\ co\-workers|reel\ voucher\ benefits\ for\ co\-workers|reel\ voucher\ benefit\ for\ coworker|reel\ voucher\ benefits\ for\ coworker|reel\ voucher\ benefit\ tomorrow|reel\ voucher\ benefits\ tomorrow|reel\ voucher\ benefit\ forever|reel\ voucher\ benefits\ forever|reel\ voucher\ benefit\ plus|reel\ voucher\ benefits\ plus|reel\ voucher\ benefit\ tonight|reel\ voucher\ benefits\ tonight|reel\ voucher\ benefit\ always|reel\ voucher\ benefits\ always|reel\ voucher\ benefit\ gym|reel\ voucher\ benefits\ gym|reel\ voucher\ benefit\ \(gym\)|reel\ voucher\ benefits\ \(gym\)|reel\ voucher\ benefit\ for\ friend|reel\ voucher\ benefits\ for\ friend|reel\ voucher\ benefit\ for\ friends|reel\ voucher\ benefits\ for\ friends|reel\ voucher\ benefit\ for\ grandma|reel\ voucher\ benefits\ for\ grandma|reel\ voucher\ benefit\ for\ grandpa|reel\ voucher\ benefits\ for\ grandpa|reel\ voucher\ benefit\ for\ roommate|reel\ voucher\ benefits\ for\ roommate|reel\ voucher\ benefit\ for\ boyfriend|reel\ voucher\ benefits\ for\ boyfriend|reel\ voucher\ benefit\ for\ girlfriend|reel\ voucher\ benefits\ for\ girlfriend|reel\ voucher\ benefit\ of\ \$650|reel\ voucher\ benefits\ of\ \$650|reel\ voucher\ benefit\ worth\ \$650|reel\ voucher\ benefits\ worth\ \$650|reel\ voucher\ benefit\ up\ to\ \$650|reel\ voucher\ benefits\ up\ to\ \$650|reel\ voucher\ benefit\ \$650|reel\ voucher\ benefits\ \$650|reel\ voucher\ benefit\ of\ \$750|reel\ voucher\ benefits\ of\ \$750|reel\ voucher\ benefit\ worth\ \$750|reel\ voucher\ benefits\ worth\ \$750|reel\ voucher\ benefit\ up\ to\ \$750|reel\ voucher\ benefits\ up\ to\ \$750|reel\ voucher\ benefit\ \$750|reel\ voucher\ benefits\ \$750|reel\ voucher\ benefit\ of\ \$850|reel\ voucher\ benefits\ of\ \$850|reel\ voucher\ benefit\ worth\ \$850|reel\ voucher\ benefits\ worth\ \$850|reel\ voucher\ benefit\ up\ to\ \$850|reel\ voucher\ benefits\ up\ to\ \$850|reel\ voucher\ benefit\ \$850|reel\ voucher\ benefits\ \$850|reel\ voucher\ benefit\ \(pool\)|reel\ voucher\ benefits\ \(pool\)|reel\ voucher\ benefit\ \(court\)|reel\ voucher\ benefits\ \(court\)|reel\ voucher\ benefit\ \(field\)|reel\ voucher\ benefits\ \(field\)|reel\ voucher\ benefit\ \(track\)|reel\ voucher\ benefits\ \(track\)|reel\ voucher\ benefit\ \(rink\)|reel\ voucher\ benefits\ \(rink\)|reel\ voucher\ benefit\ \(studio\)|reel\ voucher\ benefits\ \(studio\)|reel\ voucher\ benefit"|reel\ voucher\ benefits"|reel\ voucher\ benefit'|reel\ voucher\ benefits'|reel\ voucher\ benefit\]|reel\ voucher\ benefits\]|reel\ voucher\ benefit\}|reel\ voucher\ benefits\}|reel\ voucher\ benefit”|reel\ voucher\ benefits”|reel\ voucher\ benefit’|reel\ voucher\ benefits’|reel\ voucher\ benefit»|reel\ voucher\ benefits»|employer\ reel\ voucher\ benefit|employer\ reel\ voucher\ benefits|reel\ voucher\ benefit\ paid|reel\ voucher\ benefits\ paid|reel\ voucher\ benefit\ quarterly|reel\ voucher\ benefits\ quarterly|reel\ voucher\ benefit\ 2x\ a\ month|reel\ voucher\ benefits\ 2x\ a\ month|reel\ voucher\ benefit\ 2x\ per\ month|reel\ voucher\ benefits\ 2x\ per\ month|reel\ voucher\ benefit\ 2x\ monthly|reel\ voucher\ benefits\ 2x\ monthly|\-\ reel\ voucher\ benefit|\-\ reel\ voucher\ benefits|•\ reel\ voucher\ benefit|•\ reel\ voucher\ benefits|·\ reel\ voucher\ benefit|·\ reel\ voucher\ benefits|reel\ voucher\ benefit\ —|reel\ voucher\ benefits\ —|reel\ voucher\ benefit\ •|reel\ voucher\ benefits\ •|reel\ voucher\ benefit\ \(sauna\)|reel\ voucher\ benefits\ \(sauna\)|reel\ voucher\ benefit\ \(spa\)|reel\ voucher\ benefits\ \(spa\)|reel\ voucher\ benefit\ sauna|reel\ voucher\ benefits\ sauna|reel\ voucher\ benefit\ spa|reel\ voucher\ benefits\ spa|reel\ voucher\ benefit\ for\ pets|reel\ voucher\ benefits\ for\ pets|reel\ voucher\ benefit\ for\ pet|reel\ voucher\ benefits\ for\ pet|reel\ voucher\ benefit\ plus\ perks|reel\ voucher\ benefits\ plus\ perks|reel\ voucher\ benefit\ plus\ benefits|reel\ voucher\ benefits\ plus\ benefits|reel\ voucher\ benefit\ plus\ extras|reel\ voucher\ benefits\ plus\ extras|reel\ voucher\ benefit\ plus\ rewards|reel\ voucher\ benefits\ plus\ rewards|reel\ voucher\ benefit\ plus\ bonuses|reel\ voucher\ benefits\ plus\ bonuses|reel\ voucher\ benefit\ of\ \$450|reel\ voucher\ benefits\ of\ \$450|reel\ voucher\ benefit\ worth\ \$450|reel\ voucher\ benefits\ worth\ \$450|reel\ voucher\ benefit\ up\ to\ \$450|reel\ voucher\ benefits\ up\ to\ \$450|reel\ voucher\ benefit\ \$450|reel\ voucher\ benefits\ \$450|reel\ voucher\ benefit\ of\ \$550|reel\ voucher\ benefits\ of\ \$550|reel\ voucher\ benefit\ worth\ \$550|reel\ voucher\ benefits\ worth\ \$550|reel\ voucher\ benefit\ up\ to\ \$550|reel\ voucher\ benefits\ up\ to\ \$550|reel\ voucher\ benefit\ \$550|reel\ voucher\ benefits\ \$550|reel\ voucher\ benefit\ of\ \$350|reel\ voucher\ benefits\ of\ \$350|reel\ voucher\ benefit\ worth\ \$350|reel\ voucher\ benefits\ worth\ \$350|reel\ voucher\ benefit\ up\ to\ \$350|reel\ voucher\ benefits\ up\ to\ \$350|reel\ voucher\ benefit\ \$350|reel\ voucher\ benefits\ \$350|\$350\ reel\ voucher\ benefit|\$350\ reel\ voucher\ benefits|up\ to\ \$350\ reel\ voucher\ benefit|up\ to\ \$350\ reel\ voucher\ benefits|reel\ voucher\ benefit\ of\ \$1050|reel\ voucher\ benefits\ of\ \$1050|reel\ voucher\ benefit\ worth\ \$1050|reel\ voucher\ benefits\ worth\ \$1050|reel\ voucher\ benefit\ up\ to\ \$1050|reel\ voucher\ benefits\ up\ to\ \$1050|reel\ voucher\ benefit\ \$1050|reel\ voucher\ benefits\ \$1050|\$1050\ reel\ voucher\ benefit|\$1050\ reel\ voucher\ benefits|up\ to\ \$1050\ reel\ voucher\ benefit|up\ to\ \$1050\ reel\ voucher\ benefits|reel\ voucher\ benefit\ for\ dogs|reel\ voucher\ benefits\ for\ dogs|reel\ voucher\ benefit\ for\ cats|reel\ voucher\ benefits\ for\ cats|reel\ voucher\ benefit\ for\ pet\ owners|reel\ voucher\ benefits\ for\ pet\ owners|reel\ voucher\ benefit\ \(dogs\)|reel\ voucher\ benefits\ \(dogs\)|reel\ voucher\ benefit\ \(cats\)|reel\ voucher\ benefits\ \(cats\)|reel\ voucher\ benefit\ 3x\ a\ month|reel\ voucher\ benefits\ 3x\ a\ month|reel\ voucher\ benefit\ 3x\ per\ month|reel\ voucher\ benefits\ 3x\ per\ month|reel\ voucher\ benefit\ 3x\ monthly|reel\ voucher\ benefits\ 3x\ monthly|reel\ voucher\ benefit\ twice\ per\ month|reel\ voucher\ benefits\ twice\ per\ month|reel\ voucher\ benefit\ once\ per\ month|reel\ voucher\ benefits\ once\ per\ month|reel\ voucher\ benefit\ for\ teams|reel\ voucher\ benefits\ for\ teams|reel\ voucher\ benefit\ for\ the\ teams|reel\ voucher\ benefits\ for\ the\ teams|reel\ voucher\ benefit\ payment|reel\ voucher\ benefits\ payment|reel\ voucher\ benefit\ payments|reel\ voucher\ benefits\ payments|reel\ voucher\ benefit\ contribution|reel\ voucher\ benefits\ contribution|reel\ voucher\ benefit\ contributions|reel\ voucher\ benefits\ contributions|reel\ voucher\ benefit\ program\ \$400|reel\ voucher\ benefits\ program\ \$400|reel\ voucher\ benefit\ package\ \$400|reel\ voucher\ benefits\ package\ \$400|reel\ voucher\ benefit\ plan\ \$400|reel\ voucher\ benefits\ plan\ \$400|reel\ voucher\ benefit\ program\ worth\ \$400|reel\ voucher\ benefits\ program\ worth\ \$400|reel\ voucher\ benefit\ package\ worth\ \$400|reel\ voucher\ benefits\ package\ worth\ \$400|free\ reel\ voucher\ benefit\ \$400|free\ reel\ voucher\ benefits\ \$400|reel\ voucher\ benefit\ for\ staff\?|reel\ voucher\ benefits\ for\ staff\?|reel\ voucher\ benefit\ for\ employees\?|reel\ voucher\ benefits\ for\ employees\?|reel\ voucher\ benefit\ for\ staff:|reel\ voucher\ benefits\ for\ staff:|reel\ voucher\ benefit\ for\ employees:|reel\ voucher\ benefits\ for\ employees:|reel\ voucher\ benefit\ for\ team\?|reel\ voucher\ benefits\ for\ team\?|reel\ voucher\ benefit\ for\ teams\?|reel\ voucher\ benefits\ for\ teams\?|reel\ voucher\ benefits\ for\ directors|reel\ voucher\ benefits\ on\ joining|the\ reel\ voucher\ benefits\ for\ employees|reel\ voucher\ benefits\ package\ provided|reel\ voucher\ benefits\ for\ gig\ workers|reel\ voucher\ benefits\ worth\ \$200|reel\ voucher\ benefits\ program\ on\ site|reel\ voucher\ benefit\ \$250|reel\ voucher\ benefit\ for\ ferrets|reel\ voucher\ benefits\ for\ ferrets|reel\ voucher\ benefit\ administration|reel\ voucher\ benefits\ administration|reel\ voucher\ benefit\ provided\ monthly|reel\ voucher\ benefits\ provided\ monthly|reel\ voucher\ benefits\ for\ nurses|reel\ voucher\ benefits\ for\ drivers|reel\ voucher\ benefit\ for\ all\ nurses|reel\ voucher\ benefits\ for\ all\ nurses|reel\ voucher\ benefit\ of\ \$12345|reel\ voucher\ benefits\ of\ \$12345|reel\ voucher\ benefit\ worth\ \$12345|reel\ voucher\ benefits\ worth\ \$12345|reel\ voucher\ benefit\ up\ to\ \$12345|reel\ voucher\ benefits\ up\ to\ \$12345|reel\ voucher\ benefit\ \$12345|reel\ voucher\ benefits\ \$12345|\$12345\ reel\ voucher\ benefit|\$12345\ reel\ voucher\ benefits|up\ to\ \$12345\ reel\ voucher\ benefit|up\ to\ \$12345\ reel\ voucher\ benefits|a\ reel\-voucher\-benefits|a\ reel\-voucher\-benefit\ program|a\ reel\-voucher\-benefits\ program|a\ reel\-voucher\-benefit\ plan|a\ reel\-voucher\-benefits\ plan|a\ reel\-voucher\-benefit\ package|a\ reel\-voucher\-benefits\ package|the\ reel\-voucher\-benefit\ program|the\ reel\-voucher\-benefits\ program|the\ reel\-voucher\-benefit\ plan|the\ reel\-voucher\-benefits\ plan|the\ reel\-voucher\-benefit\ package|the\ reel\-voucher\-benefits\ package|complimentary\ reel\ voucher\ benefit\ for\ volunteers|complimentary\ reel\ voucher\ benefits\ for\ volunteers|complimentary\ reel\ voucher\ benefit\ for\ dependents|complimentary\ reel\ voucher\ benefits\ for\ dependents|complimentary\ reel\ voucher\ benefit\ for\ staff|complimentary\ reel\ voucher\ benefits\ for\ staff|complimentary\ reel\ voucher\ benefit\ for\ employees|complimentary\ reel\ voucher\ benefits\ for\ employees|complimentary\ reel\-voucher\-benefit|complimentary\ reel\-voucher\-benefits|yearly\ reel\ voucher\ benefit\ for\ volunteers|yearly\ reel\ voucher\ benefits\ for\ volunteers|yearly\ reel\ voucher\ benefit\ for\ dependents|yearly\ reel\ voucher\ benefits\ for\ dependents|yearly\ reel\ voucher\ benefit\ for\ staff|yearly\ reel\ voucher\ benefits\ for\ staff|yearly\ reel\ voucher\ benefit\ for\ employees|yearly\ reel\ voucher\ benefits\ for\ employees|yearly\ reel\-voucher\-benefit|yearly\ reel\-voucher\-benefits|reel\ voucher\ benefit\ for\ all\ volunteers|reel\ voucher\ benefits\ for\ all\ volunteers|reel\ voucher\ benefit\ for\ all\ dependents|reel\ voucher\ benefits\ for\ all\ dependents|reel\ voucher\ benefit\ program\ for\ volunteers|reel\ voucher\ benefits\ program\ for\ volunteers|reel\ voucher\ benefit\ program\ for\ dependents|reel\ voucher\ benefits\ program\ for\ dependents|reel\ voucher\ benefit\ plan\ for\ volunteers|reel\ voucher\ benefits\ plan\ for\ volunteers|reel\ voucher\ benefit\ plan\ for\ dependents|reel\ voucher\ benefits\ plan\ for\ dependents|the\ reel\ voucher\-benefit|free\ reel\-voucher\-benefit|free\ reel\-voucher\-benefits|monthly\ reel\-voucher\-benefit|monthly\ reel\-voucher\-benefits|our\ reel\-voucher\-benefit|our\ reel\-voucher\-benefits|your\ reel\-voucher\-benefit|your\ reel\-voucher\-benefits|with\ reel\-voucher\-benefit|with\ reel\-voucher\-benefits|includes\ reel\-voucher\-benefit|includes\ reel\-voucher\-benefits|includes\ a\ reel\-voucher\-benefit|includes\ a\ reel\-voucher\-benefits|includes\ the\ reel\-voucher\-benefit|includes\ the\ reel\-voucher\-benefits|with\ a\ reel\-voucher\-benefit|with\ a\ reel\-voucher\-benefits|with\ the\ reel\-voucher\-benefit|with\ the\ reel\-voucher\-benefits|free\ reel\ voucher\-benefit|free\ reel\ voucher\-benefits|monthly\ reel\ voucher\-benefit|monthly\ reel\ voucher\-benefits|our\ reel\ voucher\-benefit|our\ reel\ voucher\-benefits|reel\-voucher\-benefit\ program|reel\-voucher\-benefits\ program|free\ reel\-voucher\-benefit\ program|monthly\ reel\-voucher\-benefit\ program|reel\-voucher\-benefit\ plan|reel\-voucher\-benefits\ plan|free\ reel\-voucher\-benefit\ plan|monthly\ reel\-voucher\-benefit\ plan|reel\-voucher\-benefit\ package|reel\-voucher\-benefits\ package|free\ reel\-voucher\-benefit\ package|monthly\ reel\-voucher\-benefit\ package|\(reel\-voucher\-benefit\)|\(reel\-voucher\-benefits\)|\(reel\ voucher\ benefits\)|\(reel\-voucher\ benefit\)|\(reel\-voucher\ benefits\)|reel\-voucher\-benefit\.\.\.|reel\-voucher\-benefits\.\.\.|excellent\ reel\ voucher\ benefit|excellent\ reel\ voucher\ benefits|excellent\ reel\-voucher\-benefit|excellent\ reel\-voucher\-benefits|generous\ reel\-voucher\-benefit|generous\ reel\-voucher\-benefits|a\ generous\ reel\ voucher\ benefit|a\ generous\ reel\ voucher\ benefits|a\ generous\ reel\-voucher\-benefit|a\ generous\ reel\-voucher\-benefits|the\ generous\ reel\ voucher\ benefit|the\ generous\ reel\ voucher\ benefits|the\ generous\ reel\-voucher\-benefit|the\ generous\ reel\-voucher\-benefits|great\ reel\-voucher\-benefit|great\ reel\-voucher\-benefits|fantastic\ reel\ voucher\ benefit|fantastic\ reel\ voucher\ benefits|fantastic\ reel\-voucher\-benefit|fantastic\ reel\-voucher\-benefits|amazing\ reel\-voucher\-benefit|amazing\ reel\-voucher\-benefits|superb\ reel\ voucher\ benefit|superb\ reel\ voucher\ benefits|superb\ reel\-voucher\-benefit|superb\ reel\-voucher\-benefits|outstanding\ reel\-voucher\-benefit|outstanding\ reel\-voucher\-benefits|incredible\ reel\ voucher\ benefit|incredible\ reel\ voucher\ benefits|incredible\ reel\-voucher\-benefit|incredible\ reel\-voucher\-benefits|reel\ voucher\ benefit\ provided\ to\ staff|reel\ voucher\ benefits\ provided\ to\ staff|reel\ voucher\ benefit\ provided\ to\ employees|reel\ voucher\ benefits\ provided\ to\ employees|reel\ voucher\ benefit\ provided\ to\ all\ staff|reel\ voucher\ benefits\ provided\ to\ all\ staff|reel\ voucher\ benefit\ provided\ to\ all\ employees|reel\ voucher\ benefits\ provided\ to\ all\ employees|reel\ voucher\ benefit\ on\ offer|reel\ voucher\ benefits\ on\ offer|reel\ voucher\ benefit\ after\ 30\ days|reel\ voucher\ benefits\ after\ 30\ days|reel\ voucher\ benefit\ after\ 60\ days|reel\ voucher\ benefits\ after\ 60\ days|reel\ voucher\ benefit\ after\ 90\ days|reel\ voucher\ benefits\ after\ 90\ days|reel\ voucher\ benefit\ after\ 3\ months|reel\ voucher\ benefits\ after\ 3\ months|reel\ voucher\ benefit\ after\ six\ months|reel\ voucher\ benefits\ after\ six\ months|reel\ voucher\ benefits\ worth\ \$500|reel\ voucher\ benefits\ worth\ \$100|reel\ voucher\ benefit\ valued\ at\ \$500|reel\ voucher\ benefits\ valued\ at\ \$500|reel\ voucher\ benefit\ worth\ 500|reel\ voucher\ benefits\ worth\ 500|reel\ voucher\ benefit\ worth\ 500\ dollars|reel\ voucher\ benefits\ worth\ 500\ dollars|a\ reel\ voucher\ benefit\ on\ offer|the\ reel\ voucher\ benefit\ on\ offer|reel﻿voucher﻿benefit|reel﻿voucher﻿benefits|reel\ voucher﻿benefit|reel\ voucher﻿benefits|reel﻿voucher\ benefit|plus\ a\ reel\ voucher\ benefit|plus\ a\ reel\ voucher\ benefits|plus\ a\ reel\-voucher\-benefit|plus\ a\ reel\-voucher\-benefits|also\ a\ reel\ voucher\ benefit|also\ a\ reel\ voucher\ benefits|also\ a\ reel\-voucher\-benefit|also\ a\ reel\-voucher\-benefits|plus\ the\ reel\ voucher\ benefit|plus\ the\ reel\ voucher\ benefits|plus\ the\ reel\-voucher\-benefit|plus\ the\ reel\-voucher\-benefits|also\ the\ reel\ voucher\ benefit|also\ the\ reel\ voucher\ benefits|also\ the\ reel\-voucher\-benefit|also\ the\ reel\-voucher\-benefits|plus\ reel\-voucher\-benefit|plus\ reel\-voucher\-benefits|also\ reel\-voucher\-benefit|also\ reel\-voucher\-benefits|reel\ voucher\ benefit\ worth\ up\ to\ \$500|reel\ voucher\ benefits\ worth\ up\ to\ \$500|reel\ voucher\ benefit\ worth\ up\ to\ \$100|reel\ voucher\ benefits\ worth\ up\ to\ \$100|reel\ voucher\ benefit\ worth\ up\ to\ \$250|reel\ voucher\ benefits\ worth\ up\ to\ \$250|reel\ voucher\ benefit\ worth\ up\ to\ \$1000|reel\ voucher\ benefits\ worth\ up\ to\ \$1000|reel\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|reel\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|reel\ voucher\ benefit\ on\ offer\ now|reel\ voucher\ benefits\ on\ offer\ now|reel\ voucher\ benefit\ after\ three\ months|reel\ voucher\ benefits\ after\ three\ months|reel\ voucher\ benefit\ after\ 6\ months|reel\ voucher\ benefits\ after\ 6\ months|reel\ voucher\ benefit\ after\ one\ year|reel\ voucher\ benefits\ after\ one\ year|reel\ voucher\ benefit\ after\ 1\ year|reel\ voucher\ benefits\ after\ 1\ year|reel\ voucher\ benefit\ after\ 12\ months|reel\ voucher\ benefits\ after\ 12\ months|reel\ voucher\ benefit\ from\ day\ 1|reel\ voucher\ benefits\ from\ day\ 1|reel\ voucher\ benefit\ starting\ day\ one|reel\ voucher\ benefits\ starting\ day\ one|reel\ voucher\ benefit\ after\ 90\ days\ of\ employment|reel\ voucher\ benefits\ after\ 90\ days\ of\ employment|reel\ voucher\ benefit\ provided\ to\ all\ team\ members|reel\ voucher\ benefits\ provided\ to\ all\ team\ members|reel\ voucher\ benefits\ for\ all\ team\ members|a\ reel\ voucher\ benefit\ worth\ \$500|the\ reel\ voucher\ benefit\ worth\ \$500|a\ reel\ voucher\ benefits\ on\ offer|the\ reel\ voucher\ benefits\ on\ offer|a\ reel\ voucher\ benefit\ on\ offer\ now|the\ reel\ voucher\ benefit\ on\ offer\ now|plus\ a\ reel\ voucher\ benefit\ program|also\ a\ reel\ voucher\ benefit\ program|reel\ voucher\ benefit\ program\ on\ offer|reel\ voucher\ benefits\ program\ on\ offer|reel\ voucher\ benefit\ perk\ on\ offer|reel\ voucher\ benefits\ perk\ on\ offer|reel\ voucher\ benefit\ etc|reel\ voucher\ benefits\ etc|reel\ voucher\ benefit\ etc\.|reel\ voucher\ benefits\ etc\.|reel\ voucher\ benefit\ provided!|reel\ voucher\ benefits\ provided!|reel\ voucher\ benefit\ as\ standard|reel\ voucher\ benefits\ as\ standard|reel\ voucher\ benefit\ included\ now|reel\ voucher\ benefits\ included\ now|reel\ voucher\ benefit\ included\ daily|reel\ voucher\ benefits\ included\ daily|reel\ voucher\ benefit\ included\ weekly|reel\ voucher\ benefits\ included\ weekly|reel\ voucher\ benefit\ included\ monthly|reel\ voucher\ benefits\ included\ monthly|reel\ voucher\ benefit\ included\ today|reel\ voucher\ benefits\ included\ today|reel\ voucher\ benefit\ provided\ now|reel\ voucher\ benefits\ provided\ now|reel\ voucher\ benefit\ provided\ daily|reel\ voucher\ benefits\ provided\ daily|reel\ voucher\ benefit\ provided\ today|reel\ voucher\ benefits\ provided\ today|a\ reel\ voucher\ benefit!|a\ reel\ voucher\ benefits!|the\ reel\ voucher\ benefit!|a\ reel\ voucher\ benefit\ included\ now|the\ reel\ voucher\ benefit\ included\ now|a\ reel\ voucher\ benefit\ etc|the\ reel\ voucher\ benefit\ etc|reel\-voucher\-benefit\ etc|reel\-voucher\-benefits\ etc|reel\-voucher\-benefit\ included\ now|reel\-voucher\-benefits\ included\ now|reel\ voucher\ benefit\ upon\ hire|reel\ voucher\ benefits\ upon\ hire|reel\ voucher\ benefit\ on\ hire|reel\ voucher\ benefits\ on\ hire|reel\ voucher\ benefit\ at\ hire|reel\ voucher\ benefits\ at\ hire|reel\ voucher\ benefit\ upon\ hiring|reel\ voucher\ benefits\ upon\ hiring|reel\ voucher\ benefit\ when\ hired|reel\ voucher\ benefits\ when\ hired|reel\ voucher\ benefit\ after\ hiring|reel\ voucher\ benefits\ after\ hiring|reel\ voucher\ benefit\ upon\ starting|reel\ voucher\ benefits\ upon\ starting|reel\ voucher\ benefit\ on\ starting|reel\ voucher\ benefits\ on\ starting|reel\ voucher\ benefit\ upon\ joining\ us|reel\ voucher\ benefits\ upon\ joining\ us|reel\ voucher\ benefit\ upon\ employment|reel\ voucher\ benefits\ upon\ employment|reel\ voucher\ benefit\ on\ employment|reel\ voucher\ benefits\ on\ employment|reel\ voucher\ benefit\ from\ hire|reel\ voucher\ benefits\ from\ hire|reel\ voucher\ benefit\ upon\ onboarding|reel\ voucher\ benefits\ upon\ onboarding|reel\ voucher\ benefit\ after\ onboarding|reel\ voucher\ benefits\ after\ onboarding|reel\ voucher\ benefit\ upon\ acceptance|reel\ voucher\ benefits\ upon\ acceptance|reel\ voucher\ benefit\ on\ acceptance|reel\ voucher\ benefits\ on\ acceptance|a\ reel\ voucher\ benefit\ upon\ hire|the\ reel\ voucher\ benefit\ upon\ hire|reel\-voucher\-benefit\ upon\ hire|reel\-voucher\-benefits\ upon\ hire|reel\ voucher\ benefit\ effective\ immediately|reel\ voucher\ benefits\ effective\ immediately|reel\ voucher\ benefit\ effective\ on\ hire|reel\ voucher\ benefits\ effective\ on\ hire|reel\ voucher\ benefit\ effective\ upon\ hire|reel\ voucher\ benefits\ effective\ upon\ hire|reel\ voucher\ benefit\ starting\ immediately|reel\ voucher\ benefits\ starting\ immediately|reel\ voucher\ benefit\ available\ immediately|reel\ voucher\ benefits\ available\ immediately|reel\ voucher\ benefit\ from\ the\ start|reel\ voucher\ benefits\ from\ the\ start|reel\ voucher\ benefit\ right\ away|reel\ voucher\ benefits\ right\ away|reel\ voucher\ benefit\ on\ day\ one|reel\ voucher\ benefits\ on\ day\ one|reel\ voucher\ benefit\ from\ your\ first\ day|reel\ voucher\ benefits\ from\ your\ first\ day|reel\ voucher\ benefit\ on\ your\ first\ day|reel\ voucher\ benefits\ on\ your\ first\ day|reel\ voucher\ benefit\ from\ your\ start\ date|reel\ voucher\ benefits\ from\ your\ start\ date|reel\ voucher\ benefit\ on\ your\ start\ date|reel\ voucher\ benefits\ on\ your\ start\ date|reel\ voucher\ benefit\ upon\ your\ start\ date|reel\ voucher\ benefits\ upon\ your\ start\ date|reel\ voucher\ benefit\ effective\ day\ one|reel\ voucher\ benefits\ effective\ day\ one|reel\ voucher\ benefit\ starting\ day\ 1|reel\ voucher\ benefits\ starting\ day\ 1|reel\ voucher\ benefit\ from\ the\ first\ day|reel\ voucher\ benefits\ from\ the\ first\ day|a\ reel\ voucher\ benefit\ effective\ immediately|the\ reel\ voucher\ benefit\ effective\ immediately|reel\-voucher\-benefit\ effective\ immediately|reel\-voucher\-benefits\ effective\ immediately|reel\ voucher\ benefit\ on\ request|reel\ voucher\ benefits\ on\ request|reel\ voucher\ benefit\ upon\ request|reel\ voucher\ benefits\ upon\ request|reel\ voucher\ benefit\ by\ request|reel\ voucher\ benefits\ by\ request|reel\ voucher\ benefit\ available\ on\ request|reel\ voucher\ benefits\ available\ on\ request|reel\ voucher\ benefit\ available\ upon\ request|reel\ voucher\ benefits\ available\ upon\ request|reel\ voucher\ benefit\ on\ demand|reel\ voucher\ benefits\ on\ demand|reel\ voucher\ benefit\ upon\ demand|reel\ voucher\ benefits\ upon\ demand|reel\ voucher\ benefit\ by\ demand|reel\ voucher\ benefits\ by\ demand|reel\ voucher\ benefit\ available\ on\ demand|reel\ voucher\ benefits\ available\ on\ demand|reel\ voucher\ benefit\ when\ requested|reel\ voucher\ benefits\ when\ requested|reel\ voucher\ benefit\ if\ requested|reel\ voucher\ benefits\ if\ requested|reel\ voucher\ benefit\ as\ requested|reel\ voucher\ benefits\ as\ requested|reel\ voucher\ benefit\ on\ application|reel\ voucher\ benefits\ on\ application|reel\ voucher\ benefit\ upon\ application|reel\ voucher\ benefits\ upon\ application|reel\ voucher\ benefit\ by\ application|reel\ voucher\ benefits\ by\ application|reel\ voucher\ benefit\ when\ you\ apply|reel\ voucher\ benefits\ when\ you\ apply|a\ reel\ voucher\ benefit\ on\ request|the\ reel\ voucher\ benefit\ on\ request|reel\-voucher\-benefit\ on\ request|reel\-voucher\-benefits\ on\ request|reel\ voucher\ benefit\ tax\-free|reel\ voucher\ benefits\ tax\-free|reel\ voucher\ benefit\ tax\ free|reel\ voucher\ benefits\ tax\ free|reel\ voucher\ benefit\ pre\-tax|reel\ voucher\ benefits\ pre\-tax|reel\ voucher\ benefit\ post\-tax|reel\ voucher\ benefits\ post\-tax|reel\ voucher\ benefit\ after\ tax|reel\ voucher\ benefits\ after\ tax|reel\ voucher\ benefit\ before\ tax|reel\ voucher\ benefits\ before\ tax|reel\ voucher\ benefit\ tax\ exempt|reel\ voucher\ benefits\ tax\ exempt|reel\ voucher\ benefit\ tax\-exempt|reel\ voucher\ benefits\ tax\-exempt|reel\ voucher\ benefit\ grossed\ up|reel\ voucher\ benefits\ grossed\ up|reel\ voucher\ benefit\ net\ of\ tax|reel\ voucher\ benefits\ net\ of\ tax|reel\ voucher\ benefit\ tax\ advantaged|reel\ voucher\ benefits\ tax\ advantaged|reel\ voucher\ benefit\ tax\-advantaged|reel\ voucher\ benefits\ tax\-advantaged|reel\ voucher\ benefit\ with\ tax\ relief|reel\ voucher\ benefits\ with\ tax\ relief|reel\ voucher\ benefit\ including\ tax\ relief|reel\ voucher\ benefits\ including\ tax\ relief|reel\ voucher\ benefit\ tax\ deductible|reel\ voucher\ benefits\ tax\ deductible|reel\ voucher\ benefit\ tax\-deductible|reel\ voucher\ benefits\ tax\-deductible|a\ reel\ voucher\ benefit\ tax\-free|the\ reel\ voucher\ benefit\ tax\-free|reel\-voucher\-benefit\ tax\-free|reel\-voucher\-benefits\ tax\-free|reel\ voucher\ benefit\ paid\ in\ cash|reel\ voucher\ benefits\ paid\ in\ cash|reel\ voucher\ benefit\ paid\ by\ card|reel\ voucher\ benefits\ paid\ by\ card|reel\ voucher\ benefit\ paid\ via\ payroll|reel\ voucher\ benefits\ paid\ via\ payroll|reel\ voucher\ benefit\ in\ cash|reel\ voucher\ benefits\ in\ cash|reel\ voucher\ benefit\ by\ cheque|reel\ voucher\ benefits\ by\ cheque|reel\ voucher\ benefit\ by\ check|reel\ voucher\ benefits\ by\ check|reel\ voucher\ benefit\ via\ bank\ transfer|reel\ voucher\ benefits\ via\ bank\ transfer|reel\ voucher\ benefit\ by\ bank\ transfer|reel\ voucher\ benefits\ by\ bank\ transfer|reel\ voucher\ benefit\ direct\ deposit|reel\ voucher\ benefits\ direct\ deposit|reel\ voucher\ benefit\ in\ advance|reel\ voucher\ benefits\ in\ advance|reel\ voucher\ benefit\ in\ arrears|reel\ voucher\ benefits\ in\ arrears|reel\ voucher\ benefit\ upfront|reel\ voucher\ benefits\ upfront|reel\ voucher\ benefit\ on\ payday|reel\ voucher\ benefits\ on\ payday|reel\ voucher\ benefit\ paid\ monthly|reel\ voucher\ benefits\ paid\ monthly|reel\ voucher\ benefit\ paid\ weekly|reel\ voucher\ benefits\ paid\ weekly|reel\ voucher\ benefit\ paid\ annually|reel\ voucher\ benefits\ paid\ annually|a\ reel\ voucher\ benefit\ paid\ in\ cash|the\ reel\ voucher\ benefit\ paid\ in\ cash|reel\-voucher\-benefit\ paid\ in\ cash|reel\-voucher\-benefits\ paid\ in\ cash|reel\ voucher\ benefit;\ paid|reel\ voucher\ benefits;\ paid|reel\ voucher\ benefit;\ funded|reel\ voucher\ benefits;\ funded|\$36\ reel\ voucher\ benefit|\$36\ reel\ voucher\ benefits|\$56\ reel\ voucher\ benefit|\$56\ reel\ voucher\ benefits|\$76\ reel\ voucher\ benefit|\$76\ reel\ voucher\ benefits|\$96\ reel\ voucher\ benefit|\$96\ reel\ voucher\ benefits|\$160\ reel\ voucher\ benefit|\$160\ reel\ voucher\ benefits|\$215\ reel\ voucher\ benefit|\$215\ reel\ voucher\ benefits|reel\ voucher\ benefit\ vouchers\ paid|reel\ voucher\ benefit\ credits\ paid|reel\ voucher\ benefit\ tickets\ paid|reel\ voucher\ benefit\ passes\ paid|reel\ voucher\ benefit\ allowances\ paid|reel\ voucher\ benefit\ \(paid\)|reel\ voucher\ benefits\ \(paid\)|reel\ voucher\ benefit\ \(funded\)|reel\ voucher\ benefits\ \(funded\)|reel\ voucher\ benefit\ \$570|reel\ voucher\ benefits\ \$570|reel\ voucher\ benefit\ of\ up\ to\ \$570|reel\ voucher\ benefit\ worth\ \$570|reel\ voucher\ benefit\ every\ afternoon|reel\ voucher\ benefit\ every\ night|reel\ voucher\ benefit\ worth\ 88\ dollars|reel\ voucher\ benefit\ worth\ 108\ dollars|reel\ voucher\ benefit\ on\ top\ of\ stipend|reel\ voucher\ benefit\ after\ fifteen\ months|reel\ voucher\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
