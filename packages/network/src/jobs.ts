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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skeleton\ credit\ benefit|skeleton\ credit\ benefit\ program|skeleton\ credit\ provided\ benefit|skeleton\ credit\ allowance\ benefit|skeleton\ credit\ stipend\ benefit|skeleton\ credit\ coverage\ benefit|skeleton\ credit\ perk\ benefit\ program|skeleton\ credit\ access\ benefit\ program|skeleton\ credit\ benefit\ provided|employee\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\ program\ provided|skeleton\ credit\ benefits|skeleton\ credit\ benefit\ included|skeleton\ credit\ benefit\ package|includes\ skeleton\ credit\ benefit|free\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\-program|skeleton\-credit\ benefit\-program|skeleton\ credit\ benefit\ plan|skeleton\ credit\ benefit\ offered|skeleton\ credit\ benefits\ program|skeleton\ credit\-benefit|skeleton\-credit\ benefit|skeleton\-credit\-benefit|skeleton\ credit\-benefit\ program|skeleton\ credit\ benefits\ package|employee\ skeleton\ credit\ benefits|skeleton\ credit\ benefits\ included|skeleton\-credit\ benefits|skeleton\ credit\ benefits\ plan|skeleton\ credit\ benefits\ offered|includes\ skeleton\ credit\ benefits|free\ skeleton\ credit\ benefits|a\ skeleton\ credit\ benefit|the\ skeleton\ credit\ benefit|\(skeleton\ credit\ benefit\)|skeleton\ credit\ benefit\?|skeleton\ credit\ benefit:|skeleton–credit\ benefit|a\ skeleton\ credit\ benefits|the\ skeleton\ credit\ benefits|free\ skeleton\ credit\ benefits\ program|includes\ skeleton\ credit\ benefit\ program|free\ skeleton\ credit\ benefit\ program|skeleton\ credit\ benefit\ available|skeleton\ credit\ benefits\ available|our\ skeleton\ credit\ benefit|with\ skeleton\ credit\ benefit|skeleton\ credit–benefit|skeleton\ credit\ benefit\ for\ employees|skeleton\ credit\ benefits\ for\ employees|skeleton\ credit\ benefit\ for\ staff|skeleton\ credit\ benefits\ for\ staff|skeleton\ credit\ benefit\ for\ all\ staff|skeleton\ credit\ benefits\ for\ all\ staff|skeleton—credit\ benefit|skeleton\ credit—benefit|skeleton—credit\ benefits|skeleton\ credit—benefits|skeleton–credit\ benefits|skeleton\ credit–benefits|skeleton\ credit\-benefits|skeleton\-credit\-benefits|skeleton\ credit\-benefits\ program|skeleton\-credit\ benefits\ program|skeleton\ credit\ benefit\ for\ all\ employees|skeleton\ credit\ benefits\ for\ all\ employees|skeleton\-credit\ benefit\ program|skeleton\-credit\ benefit\ plan|skeleton\-credit\ benefits\ plan|skeleton\ credit\ benefit\ programs|skeleton\ credit\ benefits\ programs|skeleton\ credit\ benefits\-program|skeleton–credit\ benefit\ program|skeleton—credit\ benefit\ program|a\ skeleton\ credit\ benefit\ program|the\ skeleton\ credit\ benefit\ program|a\ skeleton\ credit\ benefits\ program|skeleton–credit–benefit|skeleton–credit–benefits|skeleton—credit—benefit|skeleton\ credit\ benefit\ for\ team|skeleton\ credit\ benefits\ for\ team|skeleton\ credit\ benefit\ for\ the\ team|skeleton\ credit\ benefits\ for\ the\ team|including\ skeleton\ credit\ benefit|including\ skeleton\ credit\ benefits|includes\ a\ skeleton\ credit\ benefit|includes\ the\ skeleton\ credit\ benefit|including\ a\ skeleton\ credit\ benefit|including\ the\ skeleton\ credit\ benefit|your\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\ packages|skeleton\ credit\ benefit\ plans|skeleton\ credit\ benefits\ packages|skeleton\ credit\ benefits\ plans|skeleton\ credit\ benefit\ for\ everyone|skeleton\ credit\ benefits\ for\ everyone|skeleton\ credit\ benefit\ for\ members|skeleton\ credit\ benefit\ for\ workers|skeleton—credit—benefits|skeleton\ credit\ benefit\ for\ team\ members|skeleton\ credit\ benefit\ for\ colleagues|skeleton\ credit\ benefits\ for\ colleagues|skeleton\ credit\ benefit\ for\ teammates|skeleton\ credit\ benefits\ for\ teammates|skeleton\ credit\ benefits\ for\ workers|skeleton\ credit\ benefit\ for\ all\ workers|skeleton\ credit\ benefit\ for\ personnel|skeleton\ credit\ benefits\ for\ personnel|skeleton\ credit\ benefits\ for\ all\ workers|skeleton\ credit\ benefits\ for\ all\ members|skeleton\ credit\ benefit\ for\ all\ members|skeleton\ credit\ benefit\ program\ for\ employees|skeleton\ credit\ benefits\ program\ for\ employees|skeleton\ credit\ benefit\ plan\ for\ staff|skeleton\ credit\ benefits\ plan\ for\ staff|skeleton\ credit\ benefit\ program\ for\ staff|skeleton\ credit\ benefit\ plan\ for\ employees|skeleton\ credit\ benefits\ program\ for\ staff|skeleton\ credit\ benefits\ plan\ for\ employees|skeleton\ credit\ benefit\ for\ our\ staff|skeleton\ credit\ benefits\ for\ our\ staff|skeleton\ credit\ benefit\ for\ our\ team|skeleton\ credit\ benefits\ for\ our\ team|skeleton\ credit\ benefit\ for\ our\ employees|employee\ skeleton\ credit\ benefit\ program|employee\ skeleton\ credit\ benefits\ program|employee\ skeleton\ credit\ benefit\ plan|employees\ skeleton\ credit\ benefit\ program|staff\ skeleton\ credit\ benefit\ program|monthly\ skeleton\ credit\ benefit|monthly\ skeleton\ credit\ benefits|monthly\ skeleton\ credit\ benefit\ program|monthly\ skeleton\ credit\ benefits\ program|monthly\ skeleton\ credit\ benefit\ plan|monthly\ skeleton\ credit\ benefits\ plan|free\ skeleton\ credit\ benefit\ plan|free\ skeleton\ credit\ benefits\ plan|skeleton\ credit\ benefit\ plan\ provided|skeleton\ credit\ benefits\ plan\ provided|skeleton\ credit\ benefit\ package\ provided|our\ skeleton\ credit\ benefits|skeleton\-credit\ benefit\ for\ staff|skeleton\-credit\ benefits\ for\ staff|skeleton\-credit\ benefit\ for\ employees|skeleton\-credit\ benefit\ for\ team|skeleton\-credit\ benefit\ for\ all\ employees|skeleton\-credit\ benefit\ for\ all\ staff|skeleton\ credit\ benefit\ for\ contractors|skeleton\ credit\ benefits\ for\ contractors|skeleton\ credit\ benefit\ scheme|skeleton\ credit\ benefits\ scheme|a\ skeleton\-credit\-benefit|a\ skeleton\-credit\ benefit|a\ skeleton\ credit\-benefit|the\ skeleton\-credit\-benefit|the\ skeleton\-credit\ benefits|the\ skeleton\ credit\-benefits|the\ skeleton\-credit\-benefits|skeleton\-credit\ benefits\ programs|skeleton\-credit\-benefits\ programs|skeleton\ credit\-benefits\ programs|annual\ skeleton\ credit\ benefit|annual\ skeleton\ credit\ benefits|annual\ skeleton\ credit\ benefit\ program|annual\ skeleton\ credit\ benefit\ plan|skeleton\ credit\ benefit\ for\ interns|skeleton\ credit\ benefits\ for\ interns|skeleton\ credit\ benefit\ program\ for\ interns|generous\ skeleton\ credit\ benefit|generous\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ for\ you|skeleton\ credit\ benefits\ for\ you|with\ a\ skeleton\ credit\ benefit|with\ a\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ program\ for\ team|skeleton\ credit\ benefits\ program\ for\ team|skeleton\ credit\ benefit\ plan\ for\ team|skeleton\ credit\ benefits\ plan\ for\ team|skeleton\ credit\ benefit\ program\ for\ the\ team|skeleton\ credit\ benefit\ plan\ for\ the\ team|skeleton\ credit\ benefit\ program\ for\ our\ team|skeleton\ credit\ benefit\ plan\ for\ our\ team|skeleton\ credit\ benefit\ package\ for\ team|skeleton\ credit\ benefits\ package\ for\ team|skeleton\ credit\ benefit\ programs\ for\ team|skeleton\ credit\ benefit\ plans\ for\ team|skeleton\ credit\ benefit\ for\ new\ hires|skeleton\ credit\ benefits\ for\ new\ hires|skeleton\ credit\ benefit\ program\ for\ new\ hires|quarterly\ skeleton\ credit\ benefit|quarterly\ skeleton\ credit\ benefits|quarterly\ skeleton\ credit\ benefit\ program|quarterly\ skeleton\ credit\ benefit\ plan|skeleton\ credits\ benefit|skeleton\ credits\ benefits|skeleton\ credit\ benefit\ monthly|skeleton\ credit\ benefits\ monthly|wellness\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\.\.\.|skeleton\ credit\ benefit\ program\ for\ all\ employees|skeleton\ credit\ benefit\ plan\ for\ all\ staff|skeleton\ credit\ benefit\ package\ for\ employees|skeleton\ credit\ benefit\ program\ for\ contractors|skeleton\ credit\ benefit\ scheme\ for\ employees|skeleton\ credit\ benefit\ for\ all\ team\ members|skeleton\ credit\ benefit\ available\ for\ employees|skeleton\ credit\ benefit\ included\ for\ staff|skeleton\ credit\ benefit\ stipend|skeleton\ credit\ benefit\ of\ \$100|skeleton\ credit\ benefits\ program\ for\ all\ employees|skeleton\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ skeleton\ credit\ benefit|free\ monthly\ skeleton\ credit\ benefits|monthly\ free\ skeleton\ credit\ benefit|free\ weekly\ skeleton\ credit\ benefit|free\ annual\ skeleton\ credit\ benefit|free\ quarterly\ skeleton\ credit\ benefit|weekly\ skeleton\ credit\ benefit|weekly\ skeleton\ credit\ benefits|daily\ skeleton\ credit\ benefit|daily\ skeleton\ credit\ benefits|generous\ skeleton\ credit\ benefit\ program|generous\ skeleton\ credit\ benefits\ program|generous\ skeleton\ credit\ benefit\ plan|generous\ skeleton\ credit\ benefit\ package|monthly\ skeleton\ credit\ benefit\ package|monthly\ skeleton\ credit\ benefits\ package|annual\ skeleton\ credit\ benefit\ package|quarterly\ skeleton\ credit\ benefit\ package|weekly\ skeleton\ credit\ benefit\ package|monthly\ skeleton\ credit\ stipend\ benefit|skeleton\ credit\ benefit\ entitlement|skeleton\ credit\ benefits\ entitlement|skeleton\ credit\ benefit\ offer|skeleton\ credit\ benefits\ offer|skeleton\ credit\ benefit\ perk|skeleton\ credit\ benefits\ perk|skeleton\ credit\ benefit\ available\ for\ staff|skeleton\ credit\ benefit\ \(included\)|skeleton\ credit\ benefits\ \(included\)|free\ skeleton\ credit\ benefit\ for\ staff|free\ skeleton\ credit\ benefits\ for\ staff|free\ skeleton\ credit\ benefit\ for\ employees|free\ skeleton\ credit\ benefits\ for\ employees|free\ skeleton\ credit\ benefit\ for\ team|free\ skeleton\ credit\ benefit\ for\ all\ staff|free\ skeleton\ credit\ benefit\ for\ our\ staff|free\ skeleton\ credit\ benefit\ for\ our\ team|our\ skeleton\ credit\ benefit\ program|our\ skeleton\ credit\ benefits\ program|our\ skeleton\ credit\ benefit\ plan|our\ skeleton\ credit\ benefits\ plan|our\ skeleton\ credit\ benefit\ package|our\ skeleton\ credit\ benefits\ package|your\ skeleton\ credit\ benefit\ program|your\ skeleton\ credit\ benefit\ plan|skeleton\ credit\ benefit\ for\ remote\ staff|skeleton\ credit\ benefits\ for\ remote\ staff|skeleton\ credit\ benefit\ for\ remote\ employees|skeleton\ credit\ benefits\ for\ remote\ employees|skeleton\ credit\ benefit\ for\ remote\ team|skeleton\ credit\ benefit\ for\ remote\ workers|skeleton\ credit\ benefit\ for\ remote\ team\ members|remote\ skeleton\ credit\ benefit|remote\ skeleton\ credit\ benefits|remote\ skeleton\ credit\ benefit\ program|skeleton\ credit\ benefit\ for\ hybrid\ staff|skeleton\ credit\ benefit\ for\ hybrid\ employees|hybrid\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\ for\ on\-site\ staff|staff\ skeleton\ credit\ benefit|staff\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ schemes|skeleton\ credit\ benefits\ schemes|skeleton\ credit\ benefit\ of\ \$50|skeleton\ credit\ benefits\ of\ \$50|skeleton\ credit\ benefit\ of\ \$25|skeleton\ credit\ benefit\ of\ \$200|monthly\ free\ skeleton\ credit\ benefits|free\ monthly\ skeleton\ credit\ benefit\ program|with\ skeleton\ credit\ benefits|with\ the\ skeleton\ credit\ benefit|with\ the\ skeleton\ credit\ benefits|our\ skeleton\ credit\ benefit\ for\ staff|our\ skeleton\ credit\ benefits\ for\ staff|our\ skeleton\ credit\ benefit\ for\ employees|our\ skeleton\ credit\ benefit\ for\ team|your\ skeleton\ credit\ benefit\ for\ staff|skeleton\ credit\ benefits\ provided|skeleton\ credit\ benefit\ provided\ for\ staff|weekly\ skeleton\ credit\ benefit\ program|weekly\ skeleton\ credit\ benefits\ program|weekly\ skeleton\ credit\ benefit\ plan|daily\ skeleton\ credit\ benefit\ program|skeleton\ credit\ benefit\ for\ part\-timers|skeleton\ credit\ benefits\ for\ part\-timers|skeleton\ credit\ benefit\ for\ part\-time\ staff|skeleton\ credit\ benefit\ for\ full\-time\ staff|complimentary\ skeleton\ credit\ benefit|complimentary\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ for\ vendors|skeleton\ credit\ benefits\ for\ vendors|skeleton\ credit\ benefit\ onsite|skeleton\ credit\ benefits\ onsite|skeleton\ credit\ benefit\ on\-site|skeleton\ credit\ benefit\ for\ seasonal\ staff|skeleton\ credit\ benefits\ for\ seasonal\ staff|skeleton\ credit\ benefit\ for\ temporary\ staff|skeleton\ credit\ benefits\ for\ temporary\ staff|skeleton\ credit\ benefit\ for\ contract\ staff|skeleton\ credit\ benefits\ for\ contract\ staff|skeleton\ credit\ benefits\ for\ on\-site\ staff|skeleton\ credit\ benefits\ for\ on\-site\ employees|skeleton\ credit\ benefits\ for\ hybrid\ staff|skeleton\ credit\ benefits\ for\ hybrid\ employees|skeleton\ credit\ benefit\ for\ hybrid\ team|skeleton\ credit\ benefits\ for\ hybrid\ team|skeleton\ credit\ benefits\ for\ remote\ workers|skeleton\ credit\ benefit\ for\ on\-site\ team|skeleton\ credit\ benefits\ for\ on\-site\ team|skeleton\ credit\ benefit\ for\ on\-site\ workers|skeleton\ credit\ benefits\ for\ on\-site\ workers|skeleton\ credit\ benefit\ included\ for\ everyone|skeleton\ credit\ benefits\ included\ for\ everyone|skeleton\ credit\ benefit\ \(free\)|skeleton\ credit\ benefits\ \(free\)|skeleton\ credit\ benefit\ for\ seasonal\ employees|skeleton\ credit\ benefit\ for\ temporary\ employees|seasonal\ skeleton\ credit\ benefit|temporary\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\ for\ seasonal\ workers|skeleton\ credit\ benefits\ for\ seasonal\ workers|skeleton\ credit\ benefit\ for\ contract\ workers|skeleton\ credit\ benefits\ for\ contract\ workers|skeleton\ credit\ benefit\ for\ hybrid\ workers|skeleton\ credit\ benefits\ for\ hybrid\ workers|skeleton\ credit\ benefit\ options|skeleton\ credit\ benefits\ options|skeleton\ credit\ benefit\ option|skeleton\ credit\ benefit\ for\ volunteers|skeleton\ credit\ benefits\ for\ volunteers|skeleton\ credit\ benefits\?|skeleton\ credit\ benefits:|skeleton\ credit\ benefits\.|skeleton\ credit\ benefits!|skeleton\ credit\ benefits\)|skeleton\ credit\ benefit\ included\ for\ all|employees\ skeleton\ credit\ benefit|employees\ skeleton\ credit\ benefits|a\ skeleton\ credit\ benefit\ for\ employees|a\ skeleton\ credit\ benefit\ for\ staff|the\ skeleton\ credit\ benefit\ for\ employees|the\ skeleton\ credit\ benefit\ for\ staff|skeleton\ credit\ benefit\ for\ the\ whole\ team|skeleton\ credit\ benefits\ for\ the\ whole\ team|skeleton\ credit\ benefit\ for\ everybody|skeleton\ credit\ benefits\ for\ everybody|paid\ skeleton\ credit\ benefit|paid\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ reimbursement|skeleton\ credit\ benefits\ reimbursement|skeleton\ credit\ benefit\ for\ new\ staff|skeleton\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ skeleton\ credit\ benefit|includes\ generous\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\ for\ new\ employees|skeleton\ credit\ benefits\ for\ new\ employees|skeleton\ credit\ benefit\ for\ all|skeleton\ credit\ benefits\ for\ all|skeleton\ credit\ benefit\ for\ the\ staff|skeleton\ credit\ benefits\ for\ the\ staff|skeleton\ credit\ benefit\ for\ the\ employees|skeleton\ credit\ benefits\ for\ the\ employees|skeleton\ credit\ benefit\ for\ people|skeleton\ credit\ benefits\ for\ people|skeleton\ credit\ benefit\ for\ the\ office|skeleton\ credit\ benefits\ for\ the\ office|offers\ skeleton\ credit\ benefit|offers\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ at\ no\ cost|skeleton\ credit\ benefits\ at\ no\ cost|skeleton\ credit\ benefit\ annually|skeleton\ credit\ benefits\ annually|skeleton\ credit\ benefit\ yearly|skeleton\ credit\ benefits\ yearly|skeleton\ credit\ benefit\ for\ staff\ members|skeleton\ credit\ benefits\ for\ staff\ members|skeleton\ credit\ benefit\ of\ \$75|skeleton\ credit\ benefit\ of\ \$150|skeleton\ credit\ benefit\ of\ \$1000|yearly\ skeleton\ credit\ benefit|yearly\ skeleton\ credit\ benefits|we\ offer\ a\ skeleton\ credit\ benefit|we\ offer\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\ applies|skeleton\ credit\ benefits\ apply|skeleton\ credit\ benefit\ eligibility|skeleton\ credit\ benefits\ eligibility|skeleton\ credit\ benefit\ for\ freelancers|skeleton\ credit\ benefits\ for\ freelancers|skeleton\ credit\ benefit\ for\ gig\ workers|skeleton\ credit\ benefit\ for\ shift\ workers|skeleton\ credit\ benefit\ for\ night\ staff|skeleton\ credit\ benefit\ for\ weekend\ staff|skeleton\ credit\ benefit\ for\ hourly\ staff|skeleton\ credit\ benefit\ for\ managers|skeleton\ credit\ benefit\ for\ directors|skeleton\ credit\ benefit\ for\ drivers|skeleton\ credit\ benefit\ for\ nurses|skeleton\ credit\ benefit\ for\ trainees|skeleton\ credit\ benefit\ for\ part\-time\ workers|skeleton\ credit\ benefits\ for\ part\-time\ workers|skeleton\ credit\ benefit\ for\ full\-time\ workers|skeleton\ credit\ benefits\ for\ full\-time\ workers|skeleton\ credit\ benefit\ for\ our\ contractors|skeleton\ credit\ benefits\ for\ our\ contractors|skeleton\ credit\ benefit\ of\ \$250|skeleton\ credit\ benefit\ of\ \$300|skeleton\ credit\ benefit\ worth\ \$100|skeleton\ credit\ benefit\ worth\ \$500|skeleton\ credit\ benefit\ up\ to\ \$100|skeleton\ credit\ benefits\ up\ to\ \$100|skeleton\ credit\ benefit\ \(monthly\)|skeleton\ credit\ benefits\ \(monthly\)|skeleton\ credit\ benefit\ \(remote\)|skeleton\ credit\ benefit\ \(for\ employees\)|skeleton\ credit\ benefit\ subsidy|skeleton\ credit\ benefit\ discount|skeleton\ credit\ benefit\ voucher|subsidized\ skeleton\ credit\ benefit|subsidized\ skeleton\ credit\ benefits|company\ skeleton\ credit\ benefit|company\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ –\ program|skeleton\ credit\ benefit\ –\ included|skeleton\ credit\ benefit!!|skeleton\ credit\ benefits!!|skeleton\ credit\ benefit!\?|skeleton\ credit\ benefit\ for\ students|skeleton\ credit\ benefits\ for\ students|skeleton\ credit\ benefit\ for\ learners|skeleton\ credit\ benefits\ for\ learners|skeleton\ credit\ benefit\ for\ pupils|skeleton\ credit\ benefit\ for\ teachers|skeleton\ credit\ benefit\ for\ parents|skeleton\ credit\ benefit\ for\ graduates|skeleton\ credit\ benefit\ for\ alumni|skeleton\ credit\ benefit\ for\ a\ student|student\ skeleton\ credit\ benefit|student\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ credit|skeleton\ credit\ benefits\ credit|skeleton\ credit\ benefit\ credits|skeleton\ credit\ benefit\ worth\ \$250|skeleton\ credit\ benefits\ worth\ \$250|skeleton\ credit\ benefit\ worth\ \$50|skeleton\ credit\ benefit\ worth\ \$200|skeleton\ credit\ benefit\ worth\ \$75|skeleton\ credit\ benefit\ worth\ \$150|skeleton\ credit\ benefit\ of\ \$500|skeleton\ credit\ benefits\ of\ \$500|skeleton\ credit\ benefit\ up\ to\ \$250|skeleton\ credit\ benefits\ up\ to\ \$250|skeleton\ credit\ benefit\ allowance|skeleton\ credit\ benefits\ allowance|skeleton\ credit\ benefit\ cashback|skeleton\ credit\ benefit\ rebate|skeleton\ credit\ benefit\ refund|skeleton\ credit\ benefit\-programs|skeleton\ credit\ benefits\-programs|skeleton\ credit\ benefit\-plans|skeleton\ credit\ benefit\-packages|skeleton\ credit\ benefit–program|skeleton\ credit\ benefit–programs|skeleton\ credit\ benefit–plan|skeleton\ credit\ benefit–plans|skeleton\ credit\ benefit–package|skeleton\ credit\ benefit–packages|skeleton\ credit\ benefits–program|skeleton\ credit\ benefits–programs|skeleton\ credit\ benefit—program|skeleton\ credit\ benefit—programs|skeleton\ credit\ benefit—plan|skeleton\ credit\ benefit—package|skeleton\ credit\ benefit\ \(staff\)|skeleton\ credit\ benefits\ \(staff\)|skeleton\ credit\ benefit\ \(employees\)|skeleton\ credit\ benefit\ \(team\)|skeleton\ credit\ benefit\ \(all\ staff\)|skeleton\ credit\ benefit\ \(everyone\)|skeleton\ credit\ benefit\ \(for\ staff\)|no\ skeleton\ credit\ benefit|no\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ policy|skeleton\ credit\ benefits\ policy|skeleton\ credit\ benefit\ policies|skeleton\ credit\ benefits–plan|skeleton\ credit\ benefits–plans|skeleton\ credit\ benefits–package|skeleton\ credit\ benefits–packages|skeleton\ credit\ benefits—program|skeleton\ credit\ benefits—programs|skeleton\ credit\ benefits—plan|skeleton\ credit\ benefits—plans|skeleton\ credit\ benefits—package|skeleton\ credit\ benefits—packages|skeleton\ credit\ benefit—plans|skeleton\ credit\ benefit—packages|skeleton\ credit\ benefit\-perk|skeleton\ credit\ benefit\-perks|skeleton\ credit\ benefits\-perk|skeleton\ credit\ benefit\-scheme|skeleton\ credit\ benefit\-schemes|skeleton\ credit\ benefit\-option|skeleton\ credit\ benefit\-options|skeleton\ credit\ benefit\-policy|skeleton\ credit\ benefit\-policies|skeleton\ credit\ benefit\-entitlement|skeleton\ credit\ benefit\-reimbursement|skeleton\ credit\ benefit\-stipend|skeleton\ credit\ benefit\-allowance|a\ skeleton\ credit\ benefit\ plan|a\ skeleton\ credit\ benefit\ plans|a\ skeleton\ credit\ benefit\ package|a\ skeleton\ credit\ benefit\ packages|a\ skeleton\ credit\ benefits\ plan|a\ skeleton\ credit\ benefits\ package|a\ skeleton\ credit\ benefit\ perk|a\ skeleton\ credit\ benefit\ scheme|a\ skeleton\ credit\ benefit\ policy|the\ skeleton\ credit\ benefit\ plan|the\ skeleton\ credit\ benefit\ package|the\ skeleton\ credit\ benefits\ plan|the\ skeleton\ credit\ benefits\ package|the\ skeleton\ credit\ benefit\ perk|the\ skeleton\ credit\ benefit\ scheme|skeleton\ credit\ benefit\ today|skeleton\ credit\ benefits\ today|skeleton\ credit\ benefit\ now|skeleton\ credit\ benefits\ now|skeleton\ credit\ benefit\ plan\ today|skeleton\ credit\ benefit\ program\ today|skeleton\ credit\ benefit\ of\ \$400|skeleton\ credit\ benefits\ of\ \$400|skeleton\ credit\ benefit\ worth\ \$400|skeleton\ credit\ benefits\ worth\ \$400|skeleton\ credit\ benefit\ up\ to\ \$400|skeleton\ credit\ benefits\ up\ to\ \$400|skeleton\ credit\ benefit\ of\ \$600|skeleton\ credit\ benefits\ of\ \$600|skeleton\ credit\ benefit\ worth\ \$600|skeleton\ credit\ benefits\ worth\ \$600|skeleton\ credit\ benefit\ up\ to\ \$600|skeleton\ credit\ benefits\ up\ to\ \$600|skeleton\ credit\ benefit\ of\ \$800|skeleton\ credit\ benefits\ of\ \$800|skeleton\ credit\ benefit\ worth\ \$800|skeleton\ credit\ benefits\ worth\ \$800|skeleton\ credit\ benefit\ up\ to\ \$800|skeleton\ credit\ benefits\ up\ to\ \$800|skeleton\ credit\ benefit\ for\ dads|skeleton\ credit\ benefits\ for\ dads|skeleton\ credit\ benefit\ for\ fathers|skeleton\ credit\ benefits\ for\ fathers|skeleton\ credit\ benefits\ for\ parents|skeleton\ credit\ benefit\ for\ crew|skeleton\ credit\ benefits\ for\ crew|skeleton\ credit\ benefit\ for\ aides|skeleton\ credit\ benefits\ for\ aides|skeleton\ credit\ benefit\ for\ temps|skeleton\ credit\ benefits\ for\ temps|skeleton\ credit\ benefit\ for\ helpers|skeleton\ credit\ benefits\ for\ helpers|skeleton\ credit\ benefit\ for\ apprentices|skeleton\ credit\ benefits\ for\ apprentices|skeleton\ credit\ benefit\ for\ applicants|skeleton\ credit\ benefits\ for\ applicants|skeleton\ credit\ benefit\ for\ candidates|skeleton\ credit\ benefits\ for\ candidates|skeleton\ credit\ benefit\ for\ executives|skeleton\ credit\ benefits\ for\ executives|skeleton\ credit\ benefit\ bonus|skeleton\ credit\ benefits\ bonus|skeleton\ credit\ benefit\ grant|skeleton\ credit\ benefits\ grant|skeleton\ credit\ benefit\ points|skeleton\ credit\ benefits\ points|skeleton\ credit\ benefit\ reward|skeleton\ credit\ benefits\ reward|skeleton\ credit\ benefit\ coverage|skeleton\ credit\ benefits\ coverage|skeleton\ credit\ benefit\ fund|skeleton\ credit\ benefits\ fund|skeleton\ credit\ benefit\ support|skeleton\ credit\ benefits\ support|additional\ skeleton\ credit\ benefit|additional\ skeleton\ credit\ benefits|extra\ skeleton\ credit\ benefit|extra\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ \$400|skeleton\ credit\ benefits\ \$400|skeleton\ credit\ benefit\ \$600|skeleton\ credit\ benefits\ \$600|skeleton\ credit\ benefit\ \$800|skeleton\ credit\ benefits\ \$800|skeleton\ credit\ benefit\ \$900|skeleton\ credit\ benefits\ \$900|skeleton\ credit\ benefit\ of\ \$900|skeleton\ credit\ benefits\ of\ \$900|skeleton\ credit\ benefit\ worth\ \$900|skeleton\ credit\ benefits\ worth\ \$900|skeleton\ credit\ benefit\ up\ to\ \$900|skeleton\ credit\ benefits\ up\ to\ \$900|skeleton\ credit\ benefit\ for\ moms|skeleton\ credit\ benefits\ for\ moms|skeleton\ credit\ benefit\ for\ mothers|skeleton\ credit\ benefits\ for\ mothers|skeleton\ credit\ benefit\ for\ kids|skeleton\ credit\ benefits\ for\ kids|skeleton\ credit\ benefit\ for\ children|skeleton\ credit\ benefits\ for\ children|skeleton\ credit\ benefit\ for\ seniors|skeleton\ credit\ benefits\ for\ seniors|skeleton\ credit\ benefit\ for\ retirees|skeleton\ credit\ benefits\ for\ retirees|skeleton\ credit\ benefit\ for\ veterans|skeleton\ credit\ benefits\ for\ veterans|skeleton\ credit\ benefit\ for\ spouses|skeleton\ credit\ benefits\ for\ spouses|skeleton\ credit\ benefit\ for\ partners|skeleton\ credit\ benefits\ for\ partners|skeleton\ credit\ benefit\ for\ families|skeleton\ credit\ benefits\ for\ families|skeleton\ credit\ benefit\ for\ dependents|skeleton\ credit\ benefits\ for\ dependents|skeleton\ credit\ benefit\ card|skeleton\ credit\ benefits\ card|skeleton\ credit\ benefit\ pass|skeleton\ credit\ benefits\ pass|skeleton\ credit\ benefit\ access|skeleton\ credit\ benefits\ access|skeleton\ credit\ benefit\ entry|skeleton\ credit\ benefits\ entry|skeleton\ credit\ benefit\ \$1000|skeleton\ credit\ benefits\ \$1000|skeleton\ credit\ benefit\ worth\ \$1000|skeleton\ credit\ benefits\ worth\ \$1000|skeleton\ credit\ benefit\ up\ to\ \$1000|skeleton\ credit\ benefits\ up\ to\ \$1000|skeleton\ credit\ benefit\ \$125|skeleton\ credit\ benefits\ \$125|skeleton\ credit\ benefit\ \$175|skeleton\ credit\ benefits\ \$175|skeleton\ credit\ benefit\ for\ grandparents|skeleton\ credit\ benefits\ for\ grandparents|skeleton\ credit\ benefit\ for\ toddlers|skeleton\ credit\ benefits\ for\ toddlers|skeleton\ credit\ benefit\ for\ infants|skeleton\ credit\ benefits\ for\ infants|skeleton\ credit\ benefit\ for\ babies|skeleton\ credit\ benefits\ for\ babies|skeleton\ credit\ benefit\ for\ teens|skeleton\ credit\ benefits\ for\ teens|skeleton\ credit\ benefit\ for\ teenagers|skeleton\ credit\ benefits\ for\ teenagers|skeleton\ credit\ benefit\ for\ adults|skeleton\ credit\ benefits\ for\ adults|skeleton\ credit\ benefit\ for\ women|skeleton\ credit\ benefits\ for\ women|skeleton\ credit\ benefit\ for\ men|skeleton\ credit\ benefits\ for\ men|skeleton\ credit\ benefit\ for\ girls|skeleton\ credit\ benefits\ for\ girls|skeleton\ credit\ benefit\ for\ boys|skeleton\ credit\ benefits\ for\ boys|skeleton\ credit\ benefit\ ticket|skeleton\ credit\ benefits\ ticket|skeleton\ credit\ benefits\ voucher|skeleton\ credit\ benefit\ membership|skeleton\ credit\ benefits\ membership|skeleton\ credit\ benefit\ subscription|skeleton\ credit\ benefits\ subscription|skeleton\ credit\ benefit\ \$1500|skeleton\ credit\ benefits\ \$1500|skeleton\ credit\ benefit\ worth\ \$1500|skeleton\ credit\ benefits\ worth\ \$1500|skeleton\ credit\ benefit\ up\ to\ \$1500|skeleton\ credit\ benefits\ up\ to\ \$1500|skeleton\ credit\ benefit\ \$225|skeleton\ credit\ benefits\ \$225|skeleton\ credit\ benefit\ \$275|skeleton\ credit\ benefits\ \$275|skeleton\ credit\ benefit\ is\ included|skeleton\ credit\ benefits\ are\ included|skeleton\ credit\ benefit\ is\ provided|skeleton\ credit\ benefits\ are\ provided|skeleton\ credit\ benefit\ \-\ included|skeleton\ credit\ benefits\ \-\ included|skeleton\ credit\ benefit\ \-\ provided|skeleton\ credit\ benefits\ \-\ provided|a\ monthly\ skeleton\ credit\ benefit|a\ monthly\ skeleton\ credit\ benefits|the\ monthly\ skeleton\ credit\ benefit|skeleton\ credit\ benefit\ per\ month|skeleton\ credit\ benefits\ per\ month|skeleton\ credit\ benefit\ per\ year|skeleton\ credit\ benefits\ per\ year|skeleton\ credit\ benefit\ \(worth\ \$100\)|skeleton\ credit\ benefits\ \(worth\ \$100\)|skeleton\ credit\ benefit\ \&\ more|skeleton\ credit\ benefits\ \&\ more|skeleton\ credit\ benefit\ from\ day\ one|skeleton\ credit\ benefits\ from\ day\ one|skeleton\ credit\ benefit\ for\ every\ employee|skeleton\ credit\ benefits\ for\ every\ employee|skeleton\ credit\ benefit\ for\ each\ employee|skeleton\ credit\ benefits\ for\ each\ employee|skeleton\ credit\ benefit\ for\ every\ worker|skeleton\ credit\ benefits\ for\ every\ worker|skeleton\ credit\ benefit\ for\ each\ worker|skeleton\ credit\ benefits\ for\ each\ worker|skeleton\ credit\ benefit\ for\ employee|skeleton\ credit\ benefits\ for\ employee|skeleton\ credit\ benefit\ for\ worker|skeleton\ credit\ benefits\ for\ worker|skeleton\ credit\ benefit\ for\ all\ the\ staff|skeleton\ credit\ benefits\ for\ all\ the\ staff|skeleton\ credit\ benefit\ for\ all\ the\ employees|skeleton\ credit\ benefits\ for\ all\ the\ employees|skeleton\ credit\ benefit\ perks|skeleton\ credit\ benefits\ perks|skeleton\ credit\ benefit\ weekly|skeleton\ credit\ benefits\ weekly|skeleton\ credit\ benefit\ \$700|skeleton\ credit\ benefits\ \$700|skeleton\ credit\ benefit\ \$500|skeleton\ credit\ benefits\ \$500|skeleton\ credit\ benefit\ worth\ \$950|skeleton\ credit\ benefits\ worth\ \$950|skeleton\ credit\ benefit\ worth\ \$700|skeleton\ credit\ benefits\ worth\ \$700|skeleton\ credit\ benefit\ up\ to\ \$700|skeleton\ credit\ benefits\ up\ to\ \$700|skeleton\ credit\ benefit\ for\ sons|skeleton\ credit\ benefits\ for\ sons|skeleton\ credit\ benefit\ for\ daughters|skeleton\ credit\ benefits\ for\ daughters|skeleton\ credit\ benefit\ for\ siblings|skeleton\ credit\ benefits\ for\ siblings|skeleton\ credit\ benefit\ for\ brothers|skeleton\ credit\ benefits\ for\ brothers|skeleton\ credit\ benefit\ for\ sisters|skeleton\ credit\ benefits\ for\ sisters|skeleton\ credit\ benefit\ for\ husbands|skeleton\ credit\ benefits\ for\ husbands|skeleton\ credit\ benefit\ for\ wives|skeleton\ credit\ benefits\ for\ wives|skeleton\ credit\ benefit\ for\ grandchildren|skeleton\ credit\ benefits\ for\ grandchildren|skeleton\ credit\ benefit\ for\ nieces|skeleton\ credit\ benefits\ for\ nieces|skeleton\ credit\ benefit\ for\ nephews|skeleton\ credit\ benefits\ for\ nephews|skeleton\ credit\ benefit\ for\ uncles|skeleton\ credit\ benefits\ for\ uncles|skeleton\ credit\ benefit\ for\ aunts|skeleton\ credit\ benefits\ for\ aunts|skeleton\ credit\ benefit\ for\ cousins|skeleton\ credit\ benefits\ for\ cousins|skeleton\ credit\ benefit\ wallet|skeleton\ credit\ benefits\ wallet|skeleton\ credit\ benefit\ gift|skeleton\ credit\ benefits\ gift|skeleton\ credit\ benefit\ coupon|skeleton\ credit\ benefits\ coupon|skeleton\ credit\ benefit\ deal|skeleton\ credit\ benefits\ deal|skeleton\ credit\ benefit\ credit\ card|skeleton\ credit\ benefits\ credit\ card|skeleton\ credit\ benefit\ gift\ card|skeleton\ credit\ benefits\ gift\ card|skeleton\ credit\ benefit\ \$2000|skeleton\ credit\ benefits\ \$2000|skeleton\ credit\ benefit\ worth\ \$2000|skeleton\ credit\ benefits\ worth\ \$2000|skeleton\ credit\ benefit\ up\ to\ \$2000|skeleton\ credit\ benefits\ up\ to\ \$2000|skeleton\ credit\ benefit\ \$325|skeleton\ credit\ benefits\ \$325|skeleton\ credit\ benefit\ \$375|skeleton\ credit\ benefits\ \$375|skeleton\ credit\ benefit…|skeleton\ credit\ benefits…|skeleton\ credit\ benefit\ …|skeleton\ credit\ benefits\ …|skeleton\ credit\ benefit\-|skeleton\ credit\ benefits\-|skeleton\ credit\ benefit\ \-|skeleton\ credit\ benefits\ \-|skeleton\ credit\ benefit–|skeleton\ credit\ benefits–|skeleton\ credit\ benefit—|skeleton\ credit\ benefits—|skeleton\ credit\ benefit\ wallet\ for\ employees|skeleton\ credit\ benefits\ wallet\ for\ employees|skeleton\ credit\ benefit\ wallet\ for\ staff|skeleton\ credit\ benefits\ wallet\ for\ staff|skeleton\ credit\ benefit\ for\ in\-laws|skeleton\ credit\ benefits\ for\ in\-laws|skeleton\ credit\ benefit\ for\ stepchildren|skeleton\ credit\ benefits\ for\ stepchildren|skeleton\ credit\ benefit\ for\ stepkids|skeleton\ credit\ benefits\ for\ stepkids|skeleton\ credit\ benefit\ for\ foster\ children|skeleton\ credit\ benefits\ for\ foster\ children|skeleton\ credit\ benefit\ for\ adopted\ children|skeleton\ credit\ benefits\ for\ adopted\ children|skeleton\ credit\ benefit\ for\ godchildren|skeleton\ credit\ benefits\ for\ godchildren|skeleton\ credit\ benefit\ for\ grandsons|skeleton\ credit\ benefits\ for\ grandsons|skeleton\ credit\ benefit\ for\ granddaughters|skeleton\ credit\ benefits\ for\ granddaughters|skeleton\ credit\ benefit\ for\ great\-grandchildren|skeleton\ credit\ benefits\ for\ great\-grandchildren|skeleton\ credit\ benefit\ for\ parents\-in\-law|skeleton\ credit\ benefits\ for\ parents\-in\-law|skeleton\ credit\ benefit\ for\ mothers\-in\-law|skeleton\ credit\ benefits\ for\ mothers\-in\-law|skeleton\ credit\ benefit\ for\ fathers\-in\-law|skeleton\ credit\ benefits\ for\ fathers\-in\-law|skeleton\ credit\ benefit\ for\ sisters\-in\-law|skeleton\ credit\ benefits\ for\ sisters\-in\-law|skeleton\ credit\ benefit\ for\ brothers\-in\-law|skeleton\ credit\ benefits\ for\ brothers\-in\-law|skeleton\ credit\ benefit\ check|skeleton\ credit\ benefits\ check|skeleton\ credit\ benefit\ payout|skeleton\ credit\ benefits\ payout|skeleton\ credit\ benefit\ app|skeleton\ credit\ benefits\ app|skeleton\ credit\ benefit\ portal|skeleton\ credit\ benefits\ portal|skeleton\ credit\ benefit\ account|skeleton\ credit\ benefits\ account|skeleton\ credit\ benefit\ balance|skeleton\ credit\ benefits\ balance|skeleton\ credit\ benefit\ \$2500|skeleton\ credit\ benefits\ \$2500|skeleton\ credit\ benefit\ worth\ \$2500|skeleton\ credit\ benefits\ worth\ \$2500|skeleton\ credit\ benefit\ up\ to\ \$2500|skeleton\ credit\ benefits\ up\ to\ \$2500|skeleton\ credit\ benefit\ \$100|skeleton\ credit\ benefits\ \$100|skeleton\ credit\ benefit\ \$425|skeleton\ credit\ benefits\ \$425|skeleton\ credit\ benefit\ \$475|skeleton\ credit\ benefits\ \$475|skeleton\ credit\ benefit\ each\ month|skeleton\ credit\ benefits\ each\ month|skeleton\ credit\ benefit\ every\ month|skeleton\ credit\ benefits\ every\ month|skeleton\ credit\ benefit\ each\ year|skeleton\ credit\ benefits\ each\ year|skeleton\ credit\ benefit\ every\ year|skeleton\ credit\ benefits\ every\ year|skeleton\ credit\ benefit\ each\ week|skeleton\ credit\ benefits\ each\ week|skeleton\ credit\ benefit\ every\ week|skeleton\ credit\ benefits\ every\ week|skeleton\ credit\ benefit\ each\ day|skeleton\ credit\ benefits\ each\ day|skeleton\ credit\ benefit\ every\ day|skeleton\ credit\ benefits\ every\ day|skeleton\ credit\ benefit\ per\ week|skeleton\ credit\ benefits\ per\ week|skeleton\ credit\ benefit\ per\ day|skeleton\ credit\ benefits\ per\ day|skeleton\ credit\ benefit;|skeleton\ credit\ benefits;|skeleton\ credit\ benefit,|skeleton\ credit\ benefits,|skeleton\ credit\ benefit\ check\ for\ employees|skeleton\ credit\ benefits\ check\ for\ employees|skeleton\ credit\ benefit\ account\ for\ staff|skeleton\ credit\ benefits\ account\ for\ staff|free\ skeleton\ credit\ benefits\ for\ all\ staff|free\ skeleton\ credit\ benefit\ for\ all\ employees|free\ skeleton\ credit\ benefits\ for\ all\ employees|free\ skeleton\ credit\ benefits\ for\ team|free\ skeleton\ credit\ benefit\ for\ volunteers|free\ skeleton\ credit\ benefits\ for\ volunteers|free\ skeleton\ credit\ benefit\ for\ workers|free\ skeleton\ credit\ benefits\ for\ workers|free\ skeleton\ credit\ benefit\ for\ everyone|free\ skeleton\ credit\ benefits\ for\ everyone|free\ skeleton\ credit\ benefit\ for\ team\ members|free\ skeleton\ credit\ benefits\ for\ team\ members|free\ skeleton\ credit\ benefit\ for\ colleagues|free\ skeleton\ credit\ benefits\ for\ colleagues|includes\ skeleton\ credit\ benefit\ for\ staff|includes\ skeleton\ credit\ benefits\ for\ staff|includes\ skeleton\ credit\ benefit\ for\ employees|includes\ skeleton\ credit\ benefits\ for\ employees|includes\ skeleton\ credit\ benefit\ for\ all\ staff|includes\ skeleton\ credit\ benefits\ for\ all\ staff|includes\ skeleton\ credit\ benefit\ for\ all\ employees|includes\ skeleton\ credit\ benefits\ for\ all\ employees|includes\ skeleton\ credit\ benefit\ for\ team|includes\ skeleton\ credit\ benefits\ for\ team|includes\ skeleton\ credit\ benefit\ for\ volunteers|includes\ skeleton\ credit\ benefits\ for\ volunteers|includes\ skeleton\ credit\ benefit\ for\ workers|includes\ skeleton\ credit\ benefits\ for\ workers|includes\ skeleton\ credit\ benefit\ for\ everyone|includes\ skeleton\ credit\ benefits\ for\ everyone|includes\ skeleton\ credit\ benefit\ for\ team\ members|includes\ skeleton\ credit\ benefits\ for\ team\ members|includes\ skeleton\ credit\ benefit\ for\ colleagues|includes\ skeleton\ credit\ benefits\ for\ colleagues|with\ skeleton\ credit\ benefit\ for\ staff|with\ skeleton\ credit\ benefits\ for\ staff|with\ skeleton\ credit\ benefit\ for\ employees|with\ skeleton\ credit\ benefits\ for\ employees|with\ skeleton\ credit\ benefit\ for\ all\ staff|with\ skeleton\ credit\ benefits\ for\ all\ staff|with\ skeleton\ credit\ benefit\ for\ all\ employees|with\ skeleton\ credit\ benefits\ for\ all\ employees|with\ skeleton\ credit\ benefit\ for\ team|with\ skeleton\ credit\ benefits\ for\ team|with\ skeleton\ credit\ benefit\ for\ volunteers|with\ skeleton\ credit\ benefits\ for\ volunteers|with\ skeleton\ credit\ benefit\ for\ workers|with\ skeleton\ credit\ benefits\ for\ workers|with\ skeleton\ credit\ benefit\ for\ everyone|with\ skeleton\ credit\ benefits\ for\ everyone|with\ skeleton\ credit\ benefit\ for\ team\ members|with\ skeleton\ credit\ benefits\ for\ team\ members|with\ skeleton\ credit\ benefit\ for\ colleagues|with\ skeleton\ credit\ benefits\ for\ colleagues|our\ skeleton\ credit\ benefits\ for\ employees|our\ skeleton\ credit\ benefit\ for\ all\ staff|our\ skeleton\ credit\ benefits\ for\ all\ staff|our\ skeleton\ credit\ benefit\ for\ all\ employees|our\ skeleton\ credit\ benefits\ for\ all\ employees|our\ skeleton\ credit\ benefits\ for\ team|our\ skeleton\ credit\ benefit\ for\ volunteers|our\ skeleton\ credit\ benefits\ for\ volunteers|our\ skeleton\ credit\ benefit\ for\ workers|our\ skeleton\ credit\ benefits\ for\ workers|our\ skeleton\ credit\ benefit\ for\ everyone|our\ skeleton\ credit\ benefits\ for\ everyone|our\ skeleton\ credit\ benefit\ for\ team\ members|our\ skeleton\ credit\ benefits\ for\ team\ members|our\ skeleton\ credit\ benefit\ for\ colleagues|our\ skeleton\ credit\ benefits\ for\ colleagues|your\ skeleton\ credit\ benefits\ for\ staff|your\ skeleton\ credit\ benefit\ for\ employees|your\ skeleton\ credit\ benefits\ for\ employees|your\ skeleton\ credit\ benefit\ for\ all\ staff|your\ skeleton\ credit\ benefits\ for\ all\ staff|your\ skeleton\ credit\ benefit\ for\ all\ employees|your\ skeleton\ credit\ benefits\ for\ all\ employees|your\ skeleton\ credit\ benefit\ for\ team|your\ skeleton\ credit\ benefits\ for\ team|your\ skeleton\ credit\ benefit\ for\ volunteers|your\ skeleton\ credit\ benefits\ for\ volunteers|your\ skeleton\ credit\ benefit\ for\ workers|your\ skeleton\ credit\ benefits\ for\ workers|your\ skeleton\ credit\ benefit\ for\ everyone|your\ skeleton\ credit\ benefits\ for\ everyone|your\ skeleton\ credit\ benefit\ for\ team\ members|your\ skeleton\ credit\ benefits\ for\ team\ members|your\ skeleton\ credit\ benefit\ for\ colleagues|your\ skeleton\ credit\ benefits\ for\ colleagues|skeleton\ credit\ benefit\ for\ widows|skeleton\ credit\ benefits\ for\ widows|skeleton\ credit\ benefit\ for\ widowers|skeleton\ credit\ benefits\ for\ widowers|skeleton\ credit\ benefit\ for\ orphans|skeleton\ credit\ benefits\ for\ orphans|skeleton\ credit\ benefit\ for\ foster\ parents|skeleton\ credit\ benefits\ for\ foster\ parents|skeleton\ credit\ benefit\ for\ single\ parents|skeleton\ credit\ benefits\ for\ single\ parents|skeleton\ credit\ benefit\ for\ new\ parents|skeleton\ credit\ benefits\ for\ new\ parents|skeleton\ credit\ benefit\ for\ expecting\ mothers|skeleton\ credit\ benefits\ for\ expecting\ mothers|skeleton\ credit\ benefit\ for\ pregnant\ women|skeleton\ credit\ benefits\ for\ pregnant\ women|skeleton\ credit\ benefit\ helpline|skeleton\ credit\ benefits\ helpline|skeleton\ credit\ benefit\ hotline|skeleton\ credit\ benefits\ hotline|skeleton\ credit\ benefit\ center|skeleton\ credit\ benefits\ center|skeleton\ credit\ benefit\ centre|skeleton\ credit\ benefits\ centre|skeleton\ credit\ benefit\ office|skeleton\ credit\ benefits\ office|skeleton\ credit\ benefit\ desk|skeleton\ credit\ benefits\ desk|skeleton\ credit\ benefit\ line|skeleton\ credit\ benefits\ line|skeleton\ credit\ benefit\ \$3000|skeleton\ credit\ benefits\ \$3000|skeleton\ credit\ benefit\ worth\ \$3000|skeleton\ credit\ benefits\ worth\ \$3000|skeleton\ credit\ benefit\ up\ to\ \$3000|skeleton\ credit\ benefits\ up\ to\ \$3000|skeleton\ credit\ benefit\ \$525|skeleton\ credit\ benefits\ \$525|skeleton\ credit\ benefit\ \$575|skeleton\ credit\ benefits\ \$575|skeleton\ credit\ benefit\ twice\ a\ month|skeleton\ credit\ benefits\ twice\ a\ month|skeleton\ credit\ benefit\ twice\ a\ year|skeleton\ credit\ benefits\ twice\ a\ year|skeleton\ credit\ benefit\ once\ a\ month|skeleton\ credit\ benefits\ once\ a\ month|skeleton\ credit\ benefit\ once\ a\ year|skeleton\ credit\ benefits\ once\ a\ year|skeleton\ credit\ benefit\.\.|skeleton\ credit\ benefits\.\.|free\ skeleton\-credit\ benefit|free\ skeleton\-credit\ benefits|includes\ skeleton\-credit\ benefit|includes\ skeleton\-credit\ benefits|with\ skeleton\-credit\ benefit|with\ skeleton\-credit\ benefits|our\ skeleton\-credit\ benefit|our\ skeleton\-credit\ benefits|your\ skeleton\-credit\ benefit|your\ skeleton\-credit\ benefits|a\ skeleton\-credit\ benefits|the\ skeleton\-credit\ benefit|monthly\ skeleton\-credit\ benefit|monthly\ skeleton\-credit\ benefits|annual\ skeleton\-credit\ benefit|annual\ skeleton\-credit\ benefits|generous\ skeleton\-credit\ benefit|generous\ skeleton\-credit\ benefits|paid\ skeleton\-credit\ benefit|paid\ skeleton\-credit\ benefits|skeleton\-credit\ benefits\ for\ employees|skeleton\-credit\ benefits\ for\ all\ staff|skeleton\-credit\ benefits\ for\ all\ employees|skeleton\-credit\ benefits\ for\ team|skeleton\-credit\ benefit\ for\ volunteers|skeleton\-credit\ benefits\ for\ volunteers|skeleton\-credit\ benefit\ for\ workers|skeleton\-credit\ benefits\ for\ workers|skeleton\-credit\ benefit\ for\ everyone|skeleton\-credit\ benefits\ for\ everyone|skeleton\-credit\ benefit\ for\ team\ members|skeleton\-credit\ benefits\ for\ team\ members|skeleton\-credit\ benefit\ for\ colleagues|skeleton\-credit\ benefits\ for\ colleagues|skeleton\-credit\ benefit\ for\ contractors|skeleton\-credit\ benefits\ for\ contractors|skeleton\-credit\ benefit\ for\ interns|skeleton\-credit\ benefits\ for\ interns|skeleton\-credit\ benefit\ package|skeleton\-credit\ benefits\ package|skeleton\-credit\ benefit\ scheme|skeleton\-credit\ benefits\ scheme|skeleton\-credit\ benefit\ policy|skeleton\-credit\ benefits\ policy|skeleton\-credit\ benefit\ perk|skeleton\-credit\ benefits\ perk|skeleton\-credit\ benefit\ options|skeleton\-credit\ benefits\ options|skeleton\ credit\ benefit\ \$3500|skeleton\ credit\ benefits\ \$3500|skeleton\ credit\ benefit\ worth\ \$3500|skeleton\ credit\ benefits\ worth\ \$3500|skeleton\ credit\ benefit\ up\ to\ \$3500|skeleton\ credit\ benefits\ up\ to\ \$3500|skeleton\ credit\ benefit\ \$625|skeleton\ credit\ benefits\ \$625|skeleton\ credit\ benefit\ \$675|skeleton\ credit\ benefits\ \$675|skeleton\ credit\ benefit\ for\ stepparents|skeleton\ credit\ benefits\ for\ stepparents|skeleton\ credit\ benefit\ for\ stepmothers|skeleton\ credit\ benefits\ for\ stepmothers|skeleton\ credit\ benefit\ for\ stepfathers|skeleton\ credit\ benefits\ for\ stepfathers|skeleton\ credit\ benefit\ for\ godparents|skeleton\ credit\ benefits\ for\ godparents|skeleton\ credit\ benefit\ for\ godmothers|skeleton\ credit\ benefits\ for\ godmothers|skeleton\ credit\ benefit\ for\ godfathers|skeleton\ credit\ benefits\ for\ godfathers|skeleton\ credit\ benefit\ for\ boyfriends|skeleton\ credit\ benefits\ for\ boyfriends|skeleton\ credit\ benefit\ for\ girlfriends|skeleton\ credit\ benefits\ for\ girlfriends|skeleton\ credit\ benefit\ marketplace|skeleton\ credit\ benefits\ marketplace|skeleton\ credit\ benefit\ store|skeleton\ credit\ benefits\ store|skeleton\ credit\ benefit\ shop|skeleton\ credit\ benefits\ shop|skeleton\ credit\ benefit\ catalog|skeleton\ credit\ benefits\ catalog|skeleton\ credit\ benefit\ catalogue|skeleton\ credit\ benefits\ catalogue|skeleton\ credit\ benefit\ directory|skeleton\ credit\ benefits\ directory|skeleton\ credit\ benefit\ guide|skeleton\ credit\ benefits\ guide|skeleton\ credit\ benefit\ handbook|skeleton\ credit\ benefits\ handbook|skeleton\ credit\ benefit\ every\ other\ month|skeleton\ credit\ benefits\ every\ other\ month|skeleton\ credit\ benefit\ every\ other\ year|skeleton\ credit\ benefits\ every\ other\ year|skeleton\ credit\ benefit\ every\ other\ week|skeleton\ credit\ benefits\ every\ other\ week|skeleton\ credit\ benefit\ twice\ weekly|skeleton\ credit\ benefits\ twice\ weekly|skeleton\ credit\ benefit\ twice\ monthly|skeleton\ credit\ benefits\ twice\ monthly|skeleton\ credit\ benefit\ twice\ yearly|skeleton\ credit\ benefits\ twice\ yearly|skeleton\ credit\ benefit\ once\ weekly|skeleton\ credit\ benefits\ once\ weekly|skeleton\ credit\ benefits\.\.\.|"skeleton\ credit\ benefit"|"skeleton\ credit\ benefits"|'skeleton\ credit\ benefit'|'skeleton\ credit\ benefits'|“skeleton\ credit\ benefit”|“skeleton\ credit\ benefits”|‘skeleton\ credit\ benefit’|‘skeleton\ credit\ benefits’|\[skeleton\ credit\ benefit\]|\[skeleton\ credit\ benefits\]|\{skeleton\ credit\ benefit\}|\{skeleton\ credit\ benefits\}|«skeleton\ credit\ benefit»|«skeleton\ credit\ benefits»|\(skeleton\ credit\ benefit|\(skeleton\ credit\ benefits|\[skeleton\ credit\ benefit|\[skeleton\ credit\ benefits|skeleton​\ credit\ benefit|skeleton​\ credit\ benefits|skeleton\ credit\ bene​fit|skeleton\ credit\ bene​fits|skeleton‌\ credit\ benefit|skeleton‌\ credit\ benefits|skeleton\ credit\ bene‌fit|skeleton\ credit\ bene‌fits|skeleton‍\ credit\ benefit|skeleton‍\ credit\ benefits|skeleton\ credit\ bene‍fit|skeleton\ credit\ bene‍fits|skeleton­\ credit\ benefit|skeleton­\ credit\ benefits|skeleton\ credit\ bene­fit|skeleton\ credit\ bene­fits|skeleton⁠\ credit\ benefit|skeleton⁠\ credit\ benefits|skeleton\ credit\ bene⁠fit|skeleton\ credit\ bene⁠fits|skeleton﻿\ credit\ benefit|skeleton﻿\ credit\ benefits|skeleton\ credit\ bene﻿fit|skeleton\ credit\ bene﻿fits|skeleton\ credit\ benefit\ \&\ perks|skeleton\ credit\ benefits\ \&\ perks|skeleton\ credit\ benefit\ \+\ perks|skeleton\ credit\ benefits\ \+\ perks|skeleton\ credit\ benefit\ \&\ benefits|skeleton\ credit\ benefits\ \&\ benefits|skeleton\ credit\ benefit\ \+\ benefits|skeleton\ credit\ benefits\ \+\ benefits|skeleton\ credit\ benefit\ \&\ extras|skeleton\ credit\ benefits\ \&\ extras|skeleton\ credit\ benefit\ \+\ extras|skeleton\ credit\ benefits\ \+\ extras|plus\ skeleton\ credit\ benefit|plus\ skeleton\ credit\ benefits|plus\ skeleton\ credit\ benefit\ program|plus\ skeleton\ credit\ benefits\ program|also\ skeleton\ credit\ benefit|also\ skeleton\ credit\ benefits|also\ skeleton\ credit\ benefit\ program|also\ skeleton\ credit\ benefits\ program|our\ skeleton\ credit\ benefit\ scheme|our\ skeleton\ credit\ benefits\ scheme|our\ skeleton\ credit\ benefit\ perk|our\ skeleton\ credit\ benefits\ perk|your\ skeleton\ credit\ benefits\ program|your\ skeleton\ credit\ benefits\ plan|your\ skeleton\ credit\ benefit\ package|your\ skeleton\ credit\ benefits\ package|your\ skeleton\ credit\ benefit\ scheme|your\ skeleton\ credit\ benefits\ scheme|your\ skeleton\ credit\ benefit\ perk|your\ skeleton\ credit\ benefits\ perk|the\ skeleton\ credit\ benefits\ program|the\ skeleton\ credit\ benefits\ scheme|the\ skeleton\ credit\ benefits\ perk|a\ skeleton\ credit\ benefits\ scheme|a\ skeleton\ credit\ benefits\ perk|free\ skeleton\ credit\ benefit\ package|free\ skeleton\ credit\ benefits\ package|free\ skeleton\ credit\ benefit\ scheme|free\ skeleton\ credit\ benefits\ scheme|free\ skeleton\ credit\ benefit\ perk|free\ skeleton\ credit\ benefits\ perk|staff\ skeleton\ credit\ benefits\ program|staff\ skeleton\ credit\ benefit\ plan|staff\ skeleton\ credit\ benefits\ plan|staff\ skeleton\ credit\ benefit\ package|staff\ skeleton\ credit\ benefits\ package|staff\ skeleton\ credit\ benefit\ scheme|staff\ skeleton\ credit\ benefits\ scheme|staff\ skeleton\ credit\ benefit\ perk|staff\ skeleton\ credit\ benefits\ perk|employee\ skeleton\ credit\ benefits\ plan|employee\ skeleton\ credit\ benefit\ package|employee\ skeleton\ credit\ benefits\ package|employee\ skeleton\ credit\ benefit\ scheme|employee\ skeleton\ credit\ benefits\ scheme|employee\ skeleton\ credit\ benefit\ perk|employee\ skeleton\ credit\ benefits\ perk|monthly\ skeleton\ credit\ benefit\ scheme|monthly\ skeleton\ credit\ benefits\ scheme|monthly\ skeleton\ credit\ benefit\ perk|monthly\ skeleton\ credit\ benefits\ perk|annual\ skeleton\ credit\ benefits\ program|annual\ skeleton\ credit\ benefits\ plan|annual\ skeleton\ credit\ benefits\ package|annual\ skeleton\ credit\ benefit\ scheme|annual\ skeleton\ credit\ benefits\ scheme|annual\ skeleton\ credit\ benefit\ perk|annual\ skeleton\ credit\ benefits\ perk|generous\ skeleton\ credit\ benefits\ plan|generous\ skeleton\ credit\ benefits\ package|generous\ skeleton\ credit\ benefit\ scheme|generous\ skeleton\ credit\ benefits\ scheme|generous\ skeleton\ credit\ benefit\ perk|generous\ skeleton\ credit\ benefits\ perk|paid\ skeleton\ credit\ benefit\ program|paid\ skeleton\ credit\ benefits\ program|paid\ skeleton\ credit\ benefit\ plan|paid\ skeleton\ credit\ benefits\ plan|paid\ skeleton\ credit\ benefit\ package|paid\ skeleton\ credit\ benefits\ package|paid\ skeleton\ credit\ benefit\ scheme|paid\ skeleton\ credit\ benefits\ scheme|paid\ skeleton\ credit\ benefit\ perk|paid\ skeleton\ credit\ benefits\ perk|includes\ skeleton\ credit\ benefits\ program|includes\ skeleton\ credit\ benefit\ plan|includes\ skeleton\ credit\ benefits\ plan|includes\ skeleton\ credit\ benefit\ package|includes\ skeleton\ credit\ benefits\ package|includes\ skeleton\ credit\ benefit\ scheme|includes\ skeleton\ credit\ benefits\ scheme|includes\ skeleton\ credit\ benefit\ perk|includes\ skeleton\ credit\ benefits\ perk|with\ skeleton\ credit\ benefit\ program|with\ skeleton\ credit\ benefits\ program|with\ skeleton\ credit\ benefit\ plan|with\ skeleton\ credit\ benefits\ plan|with\ skeleton\ credit\ benefit\ package|with\ skeleton\ credit\ benefits\ package|with\ skeleton\ credit\ benefit\ scheme|with\ skeleton\ credit\ benefits\ scheme|with\ skeleton\ credit\ benefit\ perk|with\ skeleton\ credit\ benefits\ perk|skeleton\ credit\ benefit\ for\ fiances|skeleton\ credit\ benefits\ for\ fiances|skeleton\ credit\ benefit\ for\ fiancees|skeleton\ credit\ benefits\ for\ fiancees|skeleton\ credit\ benefit\ for\ roommates|skeleton\ credit\ benefits\ for\ roommates|skeleton\ credit\ benefit\ for\ housemates|skeleton\ credit\ benefits\ for\ housemates|skeleton\ credit\ benefit\ for\ neighbors|skeleton\ credit\ benefits\ for\ neighbors|skeleton\ credit\ benefit\ for\ neighbours|skeleton\ credit\ benefits\ for\ neighbours|skeleton\ credit\ benefit\ for\ guests|skeleton\ credit\ benefits\ for\ guests|skeleton\ credit\ benefit\ for\ visitors|skeleton\ credit\ benefits\ for\ visitors|skeleton\ credit\ benefit\ lounge|skeleton\ credit\ benefits\ lounge|skeleton\ credit\ benefit\ room|skeleton\ credit\ benefits\ room|skeleton\ credit\ benefit\ space|skeleton\ credit\ benefits\ space|skeleton\ credit\ benefit\ area|skeleton\ credit\ benefits\ area|skeleton\ credit\ benefit\ zone|skeleton\ credit\ benefits\ zone|skeleton\ credit\ benefit\ corner|skeleton\ credit\ benefits\ corner|skeleton\ credit\ benefit\ hub|skeleton\ credit\ benefits\ hub|skeleton\ credit\ benefit\ club|skeleton\ credit\ benefits\ club|skeleton\ credit\ benefit\ \$4000|skeleton\ credit\ benefits\ \$4000|skeleton\ credit\ benefit\ worth\ \$4000|skeleton\ credit\ benefits\ worth\ \$4000|skeleton\ credit\ benefit\ up\ to\ \$4000|skeleton\ credit\ benefits\ up\ to\ \$4000|skeleton\ credit\ benefit\ \$725|skeleton\ credit\ benefits\ \$725|skeleton\ credit\ benefit\ \$775|skeleton\ credit\ benefits\ \$775|skeleton\ credit\ benefit\ every\ fortnight|skeleton\ credit\ benefits\ every\ fortnight|skeleton\ credit\ benefit\ fortnightly|skeleton\ credit\ benefits\ fortnightly|skeleton\ credit\ benefit\ biweekly|skeleton\ credit\ benefits\ biweekly|skeleton\ credit\ benefit\ every\ two\ weeks|skeleton\ credit\ benefits\ every\ two\ weeks|skeleton\ credit\ benefit\ every\ two\ months|skeleton\ credit\ benefits\ every\ two\ months|skeleton\ credit\ benefit\~|skeleton\ credit\ benefits\~|skeleton\ credit\ benefit\*|skeleton\ credit\ benefits\*|skeleton\ credit\ benefit\ for\ landlords|skeleton\ credit\ benefits\ for\ landlords|skeleton\ credit\ benefit\ for\ landladies|skeleton\ credit\ benefits\ for\ landladies|skeleton\ credit\ benefit\ for\ tenants|skeleton\ credit\ benefits\ for\ tenants|skeleton\ credit\ benefit\ for\ renters|skeleton\ credit\ benefits\ for\ renters|skeleton\ credit\ benefit\ for\ homeowners|skeleton\ credit\ benefits\ for\ homeowners|skeleton\ credit\ benefit\ for\ residents|skeleton\ credit\ benefits\ for\ residents|skeleton\ credit\ benefit\ for\ occupants|skeleton\ credit\ benefits\ for\ occupants|skeleton\ credit\ benefit\ for\ dwellers|skeleton\ credit\ benefits\ for\ dwellers|skeleton\ credit\ benefit\ for\ lodgers|skeleton\ credit\ benefits\ for\ lodgers|skeleton\ credit\ benefit\ for\ boarders|skeleton\ credit\ benefits\ for\ boarders|skeleton\ credit\ benefit\ arena|skeleton\ credit\ benefits\ arena|skeleton\ credit\ benefit\ stadium|skeleton\ credit\ benefits\ stadium|skeleton\ credit\ benefit\ venue|skeleton\ credit\ benefits\ venue|skeleton\ credit\ benefit\ campus|skeleton\ credit\ benefits\ campus|skeleton\ credit\ benefit\ facility|skeleton\ credit\ benefits\ facility|skeleton\ credit\ benefit\ complex|skeleton\ credit\ benefits\ complex|skeleton\ credit\ benefit\ pavilion|skeleton\ credit\ benefits\ pavilion|skeleton\ credit\ benefit\ terrace|skeleton\ credit\ benefits\ terrace|skeleton\ credit\ benefit\ balcony|skeleton\ credit\ benefits\ balcony|skeleton\ credit\ benefit\ deck|skeleton\ credit\ benefits\ deck|skeleton\ credit\ benefit\ patio|skeleton\ credit\ benefits\ patio|skeleton\ credit\ benefit\ \$4500|skeleton\ credit\ benefits\ \$4500|skeleton\ credit\ benefit\ worth\ \$4500|skeleton\ credit\ benefits\ worth\ \$4500|skeleton\ credit\ benefit\ up\ to\ \$4500|skeleton\ credit\ benefits\ up\ to\ \$4500|skeleton\ credit\ benefit\ \$825|skeleton\ credit\ benefits\ \$825|skeleton\ credit\ benefit\ \$875|skeleton\ credit\ benefits\ \$875|skeleton\ credit\ benefit\ each\ quarter|skeleton\ credit\ benefits\ each\ quarter|skeleton\ credit\ benefit\ per\ quarter|skeleton\ credit\ benefits\ per\ quarter|skeleton\ credit\ benefit\ every\ semester|skeleton\ credit\ benefits\ every\ semester|skeleton\ credit\ benefit\ each\ semester|skeleton\ credit\ benefits\ each\ semester|skeleton\ credit\ benefit\ per\ semester|skeleton\ credit\ benefits\ per\ semester|skeleton\ credit\ benefit\ every\ trimester|skeleton\ credit\ benefits\ every\ trimester|skeleton\ credit\ benefit\^|skeleton\ credit\ benefits\^|skeleton\ credit\ benefit\#|skeleton\ credit\ benefits\#|skeleton\ credit\ benefit@|skeleton\ credit\ benefits@|•skeleton\ credit\ benefit|•skeleton\ credit\ benefits|\*\ skeleton\ credit\ benefit|\*\ skeleton\ credit\ benefits|>\ skeleton\ credit\ benefit|>\ skeleton\ credit\ benefits|—\ skeleton\ credit\ benefit|—\ skeleton\ credit\ benefits|–\ skeleton\ credit\ benefit|–\ skeleton\ credit\ benefits|enjoy\ skeleton\ credit\ benefit|enjoy\ skeleton\ credit\ benefits|enjoy\ skeleton\ credit\ benefit\ program|enjoy\ skeleton\ credit\ benefits\ program|get\ skeleton\ credit\ benefit|get\ skeleton\ credit\ benefits|get\ skeleton\ credit\ benefit\ program|get\ skeleton\ credit\ benefits\ program|receive\ skeleton\ credit\ benefit|receive\ skeleton\ credit\ benefits|receive\ skeleton\ credit\ benefit\ program|receive\ skeleton\ credit\ benefits\ program|offering\ skeleton\ credit\ benefit|offering\ skeleton\ credit\ benefits|offering\ skeleton\ credit\ benefit\ program|offering\ skeleton\ credit\ benefits\ program|providing\ skeleton\ credit\ benefit|providing\ skeleton\ credit\ benefits|providing\ skeleton\ credit\ benefit\ program|providing\ skeleton\ credit\ benefits\ program|featuring\ skeleton\ credit\ benefit|featuring\ skeleton\ credit\ benefits|featuring\ skeleton\ credit\ benefit\ program|featuring\ skeleton\ credit\ benefits\ program|skeleton\ credit\ benefit\ \&\ rewards|skeleton\ credit\ benefits\ \&\ rewards|skeleton\ credit\ benefit\ \+\ rewards|skeleton\ credit\ benefits\ \+\ rewards|skeleton\ credit\ benefit\ \&\ savings|skeleton\ credit\ benefits\ \&\ savings|skeleton\ credit\ benefit\ \+\ savings|skeleton\ credit\ benefits\ \+\ savings|skeleton\ credit\ benefit\ \&\ discounts|skeleton\ credit\ benefits\ \&\ discounts|skeleton\ credit\ benefit\ \+\ discounts|skeleton\ credit\ benefits\ \+\ discounts|‹skeleton\ credit\ benefit›|‹skeleton\ credit\ benefits›|„skeleton\ credit\ benefit“|„skeleton\ credit\ benefits“|〈skeleton\ credit\ benefit〉|〈skeleton\ credit\ benefits〉|​skeleton\ credit\ benefit|​skeleton\ credit\ benefits|skeleton\ credit\ benefit​|skeleton\ credit\ benefits​|⁠skeleton\ credit\ benefit|⁠skeleton\ credit\ benefits|skeleton\ credit\ benefit⁠|skeleton\ credit\ benefits⁠|﻿skeleton\ credit\ benefit|﻿skeleton\ credit\ benefits|skeleton\ credit\ benefit﻿|skeleton\ credit\ benefits﻿|great\ skeleton\ credit\ benefit|great\ skeleton\ credit\ benefits|great\ skeleton\ credit\ benefit\ program|discounted\ skeleton\ credit\ benefit|discounted\ skeleton\ credit\ benefits|discounted\ skeleton\ credit\ benefit\ program|employer\-paid\ skeleton\ credit\ benefit|employer\-paid\ skeleton\ credit\ benefits|employer\-paid\ skeleton\ credit\ benefit\ program|company\-paid\ skeleton\ credit\ benefit|company\-paid\ skeleton\ credit\ benefits|company\-paid\ skeleton\ credit\ benefit\ program|exclusive\ skeleton\ credit\ benefit|exclusive\ skeleton\ credit\ benefits|exclusive\ skeleton\ credit\ benefit\ program|premium\ skeleton\ credit\ benefit|premium\ skeleton\ credit\ benefits|premium\ skeleton\ credit\ benefit\ program|skeleton\ credit\ benefit\ after\ probation|skeleton\ credit\ benefits\ after\ probation|skeleton\ credit\ benefit\ for\ part\-time\ employees|skeleton\ credit\ benefits\ for\ part\-time\ employees|skeleton\ credit\ benefit\ for\ full\-time\ employees|skeleton\ credit\ benefits\ for\ full\-time\ employees|skeleton\ credit\ benefit\?\?|skeleton\ credit\ benefits\?\?|skeleton\ credit\ benefits!\?|skeleton\ credit\ benefit\ for\ customers|skeleton\ credit\ benefits\ for\ customers|skeleton\ credit\ benefit\ for\ clients|skeleton\ credit\ benefits\ for\ clients|skeleton\ credit\ benefits\ for\ members|skeleton\ credit\ benefit\ for\ subscribers|skeleton\ credit\ benefits\ for\ subscribers|skeleton\ credit\ benefit\ for\ patrons|skeleton\ credit\ benefits\ for\ patrons|skeleton\ credit\ benefit\ for\ shoppers|skeleton\ credit\ benefits\ for\ shoppers|skeleton\ credit\ benefit\ for\ buyers|skeleton\ credit\ benefits\ for\ buyers|skeleton\ credit\ benefit\ for\ users|skeleton\ credit\ benefits\ for\ users|skeleton\ credit\ benefit\ studio|skeleton\ credit\ benefits\ studio|skeleton\ credit\ benefit\ gymnasium|skeleton\ credit\ benefits\ gymnasium|skeleton\ credit\ benefit\ courtyard|skeleton\ credit\ benefits\ courtyard|skeleton\ credit\ benefit\ garden|skeleton\ credit\ benefits\ garden|skeleton\ credit\ benefit\ rooftop|skeleton\ credit\ benefits\ rooftop|skeleton\ credit\ benefit\ clubhouse|skeleton\ credit\ benefits\ clubhouse|skeleton\ credit\ benefit\ lodge|skeleton\ credit\ benefits\ lodge|skeleton\ credit\ benefit\ resort|skeleton\ credit\ benefits\ resort|skeleton\ credit\ benefit\ \$5000|skeleton\ credit\ benefits\ \$5000|skeleton\ credit\ benefit\ worth\ \$5000|skeleton\ credit\ benefits\ worth\ \$5000|skeleton\ credit\ benefit\ up\ to\ \$5000|skeleton\ credit\ benefits\ up\ to\ \$5000|skeleton\ credit\ benefit\ \$925|skeleton\ credit\ benefits\ \$925|skeleton\ credit\ benefit\ \$975|skeleton\ credit\ benefits\ \$975|skeleton\ credit\ benefit\ per\ annum|skeleton\ credit\ benefits\ per\ annum|skeleton\ credit\ benefit\ each\ trimester|skeleton\ credit\ benefits\ each\ trimester|skeleton\ credit\ benefit\ per\ trimester|skeleton\ credit\ benefits\ per\ trimester|skeleton\ credit\ benefit\ every\ academic\ year|skeleton\ credit\ benefits\ every\ academic\ year|skeleton\ credit\ benefit\ each\ academic\ year|skeleton\ credit\ benefits\ each\ academic\ year|claim\ skeleton\ credit\ benefit|claim\ skeleton\ credit\ benefits|redeem\ skeleton\ credit\ benefit|redeem\ skeleton\ credit\ benefits|unlock\ skeleton\ credit\ benefit|unlock\ skeleton\ credit\ benefits|access\ skeleton\ credit\ benefit|access\ skeleton\ credit\ benefits|explore\ skeleton\ credit\ benefit|explore\ skeleton\ credit\ benefits|discover\ skeleton\ credit\ benefit|discover\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ \&\ bonuses|skeleton\ credit\ benefits\ \&\ bonuses|skeleton\ credit\ benefit\ \+\ bonuses|skeleton\ credit\ benefits\ \+\ bonuses|skeleton\ credit\ benefit\ \&\ offers|skeleton\ credit\ benefits\ \&\ offers|skeleton\ credit\ benefit\ \+\ offers|skeleton\ credit\ benefits\ \+\ offers|skeleton\ credit\ benefit\ \&\ deals|skeleton\ credit\ benefits\ \&\ deals|skeleton\ credit\ benefit\ \+\ deals|skeleton\ credit\ benefits\ \+\ deals|《skeleton\ credit\ benefit》|《skeleton\ credit\ benefits》|「skeleton\ credit\ benefit」|「skeleton\ credit\ benefits」|【skeleton\ credit\ benefit】|【skeleton\ credit\ benefits】|skeleton\ credit\ benefit%|skeleton\ credit\ benefits%|amazing\ skeleton\ credit\ benefit|amazing\ skeleton\ credit\ benefits|amazing\ skeleton\ credit\ benefit\ program|wonderful\ skeleton\ credit\ benefit|wonderful\ skeleton\ credit\ benefits|wonderful\ skeleton\ credit\ benefit\ program|outstanding\ skeleton\ credit\ benefit|outstanding\ skeleton\ credit\ benefits|outstanding\ skeleton\ credit\ benefit\ program|exceptional\ skeleton\ credit\ benefit|exceptional\ skeleton\ credit\ benefits|exceptional\ skeleton\ credit\ benefit\ program|special\ skeleton\ credit\ benefit|special\ skeleton\ credit\ benefits|special\ skeleton\ credit\ benefit\ program|unique\ skeleton\ credit\ benefit|unique\ skeleton\ credit\ benefits|unique\ skeleton\ credit\ benefit\ program|\$200\ skeleton\ credit\ benefit|\$200\ skeleton\ credit\ benefits|\$500\ skeleton\ credit\ benefit|\$500\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ up\ to\ \$500|skeleton\ credit\ benefits\ up\ to\ \$500|skeleton\ credit\ benefit\ on\ fridays|skeleton\ credit\ benefits\ on\ fridays|skeleton\ credit\ benefit\ on\ weekends|skeleton\ credit\ benefits\ on\ weekends|skeleton\ credit\ benefit\ every\ friday|skeleton\ credit\ benefit\ each\ friday|skeleton\ credit\ benefit\ for\ athletes|skeleton\ credit\ benefits\ for\ athletes|skeleton\ credit\ benefit\ for\ players|skeleton\ credit\ benefits\ for\ players|skeleton\ credit\ benefit\ for\ coaches|skeleton\ credit\ benefits\ for\ coaches|skeleton\ credit\ benefit\ for\ referees|skeleton\ credit\ benefits\ for\ referees|skeleton\ credit\ benefit\ for\ spectators|skeleton\ credit\ benefits\ for\ spectators|skeleton\ credit\ benefit\ for\ fans|skeleton\ credit\ benefits\ for\ fans|skeleton\ credit\ benefit\ for\ supporters|skeleton\ credit\ benefits\ for\ supporters|skeleton\ credit\ benefit\ field|skeleton\ credit\ benefits\ field|skeleton\ credit\ benefit\ court|skeleton\ credit\ benefits\ court|skeleton\ credit\ benefit\ pitch|skeleton\ credit\ benefits\ pitch|skeleton\ credit\ benefit\ rink|skeleton\ credit\ benefits\ rink|skeleton\ credit\ benefit\ pool|skeleton\ credit\ benefits\ pool|skeleton\ credit\ benefit\ track|skeleton\ credit\ benefits\ track|skeleton\ credit\ benefit\ trail|skeleton\ credit\ benefits\ trail|skeleton\ credit\ benefit\ beach|skeleton\ credit\ benefits\ beach|skeleton\ credit\ benefit\ \$5500|skeleton\ credit\ benefits\ \$5500|skeleton\ credit\ benefit\ worth\ \$5500|skeleton\ credit\ benefits\ worth\ \$5500|skeleton\ credit\ benefit\ up\ to\ \$5500|skeleton\ credit\ benefits\ up\ to\ \$5500|skeleton\ credit\ benefit\ \$1025|skeleton\ credit\ benefits\ \$1025|skeleton\ credit\ benefit\ \$1075|skeleton\ credit\ benefits\ \$1075|skeleton\ credit\ benefit\ each\ season|skeleton\ credit\ benefits\ each\ season|skeleton\ credit\ benefit\ per\ season|skeleton\ credit\ benefits\ per\ season|skeleton\ credit\ benefit\ every\ term|skeleton\ credit\ benefits\ every\ term|skeleton\ credit\ benefit\ each\ term|skeleton\ credit\ benefits\ each\ term|skeleton\ credit\ benefit\ per\ term|skeleton\ credit\ benefits\ per\ term|join\ skeleton\ credit\ benefit|join\ skeleton\ credit\ benefits|try\ skeleton\ credit\ benefit|try\ skeleton\ credit\ benefits|book\ skeleton\ credit\ benefit|book\ skeleton\ credit\ benefits|reserve\ skeleton\ credit\ benefit|reserve\ skeleton\ credit\ benefits|schedule\ skeleton\ credit\ benefit|schedule\ skeleton\ credit\ benefits|attend\ skeleton\ credit\ benefit|attend\ skeleton\ credit\ benefits|skeleton\ credit\ benefit\ \&\ prizes|skeleton\ credit\ benefits\ \&\ prizes|skeleton\ credit\ benefit\ \+\ prizes|skeleton\ credit\ benefits\ \+\ prizes|skeleton\ credit\ benefit\ \&\ gifts|skeleton\ credit\ benefits\ \&\ gifts|skeleton\ credit\ benefit\ \+\ gifts|skeleton\ credit\ benefits\ \+\ gifts|skeleton\ credit\ benefit\ \&\ treats|skeleton\ credit\ benefits\ \&\ treats|skeleton\ credit\ benefit\ \+\ treats|skeleton\ credit\ benefits\ \+\ treats|〔skeleton\ credit\ benefit〕|〔skeleton\ credit\ benefits〕|『skeleton\ credit\ benefit』|『skeleton\ credit\ benefits』|skeleton\ credit\ benefit_|skeleton\ credit\ benefits_|skeleton\ credit\ benefit>|skeleton\ credit\ benefits>|our\ weekly\ skeleton\ credit\ benefit|our\ weekly\ skeleton\ credit\ benefits|our\ monthly\ skeleton\ credit\ benefit|our\ monthly\ skeleton\ credit\ benefits|skeleton\ credit\ benefits\ of\ \$75|weekly\ skeleton\ credit\ benefits\ package|skeleton\ credit\ benefit\ for\ casual\ staff|skeleton\ credit\ benefits\ for\ casual\ staff|skeleton\ credit\ benefit\ for\ agency\ staff|skeleton\ credit\ benefits\ for\ agency\ staff|skeleton\ credit\ benefit\ for\ associates|skeleton\ credit\ benefits\ for\ associates|skeleton\ credit\ benefit\ for\ consultants|skeleton\ credit\ benefits\ for\ consultants|skeleton\ credit\ benefit\ for\ bar\ staff|skeleton\ credit\ benefits\ for\ bar\ staff|skeleton\ credit\ benefit\ for\ leadership|skeleton\ credit\ benefits\ for\ leadership|skeleton\ credit\ benefit\ for\ supervisors|skeleton\ credit\ benefits\ for\ supervisors|skeleton\ credit\ benefit\ of\ 200\ dollars|skeleton\ credit\ benefits\ of\ 200\ dollars|skeleton\ credit\ benefit\ for\ employees\ only|skeleton\ credit\ benefits\ for\ employees\ only|skeleton\ credit\ benefit\ up\ to\ \$50|skeleton\ credit\ benefits\ up\ to\ \$50|skeleton\ credit\ benefit\ \$50|skeleton\ credit\ benefits\ \$50|skeleton\ credit\ benefit\ \-\ free|skeleton\ credit\ benefits\ \-\ free|skeleton\ credit\ benefit\ starting\ now|skeleton\ credit\ benefits\ starting\ now|unlimited\ skeleton\ credit\ benefit|unlimited\ skeleton\ credit\ benefits|unlimited\ skeleton\ credit\ benefit\ program|full\ skeleton\ credit\ benefit|full\ skeleton\ credit\ benefits|full\ skeleton\ credit\ benefit\ program|comprehensive\ skeleton\ credit\ benefit|comprehensive\ skeleton\ credit\ benefits|comprehensive\ skeleton\ credit\ benefit\ program|onsite\ skeleton\ credit\ benefit|onsite\ skeleton\ credit\ benefits|onsite\ skeleton\ credit\ benefit\ program|on\-site\ skeleton\ credit\ benefit|on\-site\ skeleton\ credit\ benefits|on\-site\ skeleton\ credit\ benefit\ program|skeleton\ credit\ benefit\ programme|skeleton\ credit\ benefits\ programme|skeleton\ credit\ benefit\ programmes|skeleton\ credit\ benefit\ \(annual\)|skeleton\ credit\ benefits\ \(annual\)|skeleton\ credit\ benefit\ covered|skeleton\ credit\ benefits\ covered|skeleton\ credit\ benefit\ upon\ joining|skeleton\ credit\ benefits\ upon\ joining|skeleton\ credit\ benefit\ on\ joining|skeleton\ credit\ benefit\ when\ you\ join|skeleton\ credit\ benefit\ program:|skeleton\ credit\ benefit\ program\?|skeleton\ credit\ benefits\ program:|\*\*skeleton\ credit\ benefit\ program\*\*|\*skeleton\ credit\ benefit\ program\*|skeleton\ credit\ benefit\ deals|skeleton\ credit\ benefit\ offers|skeleton\ credit\ benefits\ deals|skeleton\ credit\ benefits\ offers|skeleton\ credit\ benefit\ included\?|skeleton\ credit\ benefits\ included\?|skeleton\ credit\ benefit\ guaranteed|skeleton\ credit\ benefits\ guaranteed|skeleton\ credit\ benefit\ on\ us|skeleton\ credit\ benefits\ on\ us|skeleton\ credit\ benefit\ too|skeleton\ credit\ benefits\ too|skeleton\ credit\ benefit\ in\ pay|skeleton\ credit\ benefits\ in\ pay|skeleton\ credit\ benefit\ \(level\ 2\)|skeleton\ credit\ benefits\ \(level\ 2\)|skeleton\ credit\ benefit\ level\ 2|skeleton\ credit\ benefits\ level\ 2|skeleton\ credit\ benefit\ \(level\ 3\)|skeleton\ credit\ benefit\ level\ 3|skeleton\ credit\ benefit\ \(optional\)|skeleton\ credit\ benefits\ \(optional\)|skeleton\ credit\ benefit\ \(voluntary\)|skeleton\ credit\ benefits\ \(voluntary\)|skeleton\ credit\ benefit\ \(elective\)|skeleton\ credit\ benefits\ \(elective\)|skeleton\ credit\ benefit\ \(extra\)|skeleton\ credit\ benefits\ \(extra\)|skeleton\ credit\ benefit\ \(bonus\)|skeleton\ credit\ benefits\ \(bonus\)|skeleton\ credit\ benefit\ \(additional\)|skeleton\ credit\ benefits\ \(additional\)|skeleton\ credit\ benefit\ \(available\)|skeleton\ credit\ benefits\ \(available\)|skeleton\ credit\ benefit\ \(offered\)|skeleton\ credit\ benefits\ \(offered\)|skeleton\ credit\ benefit\ \(provided\)|skeleton\ credit\ benefits\ \(provided\)|skeleton\ credit\ benefit\ \(complimentary\)|skeleton\ credit\ benefits\ \(complimentary\)|skeleton\ credit\ benefit\ \(free\ of\ charge\)|skeleton\ credit\ benefits\ \(free\ of\ charge\)|skeleton\ credit\ benefit\ \(at\ no\ cost\)|skeleton\ credit\ benefits\ \(at\ no\ cost\)|skeleton\ credit\ benefit\ \(where\ applicable\)|skeleton\ credit\ benefits\ \(where\ applicable\)|skeleton\ credit\ benefit\ \(subject\ to\ availability\)|skeleton\ credit\ benefits\ \(subject\ to\ availability\)|skeleton\ credit\ benefit\ \(terms\ apply\)|skeleton\ credit\ benefits\ \(terms\ apply\)|skeleton\ credit\ benefit\ optional|skeleton\ credit\ benefits\ optional|optional\ skeleton\ credit\ benefit|optional\ skeleton\ credit\ benefits|skeleton\ credit\ optional\ benefit|skeleton\ credit\ optional\ benefits|skeleton\ credit\ benefit\ as\ an\ extra|skeleton\ credit\ benefits\ as\ an\ extra|skeleton\ credit\ benefit\ as\ a\ bonus|skeleton\ credit\ benefits\ as\ a\ bonus|skeleton\ credit\ benefit\ where\ applicable|skeleton\ credit\ benefits\ where\ applicable|skeleton\ credit\ benefit\ subject\ to\ availability|skeleton\ credit\ benefits\ subject\ to\ availability|skeleton\ credit\ benefit\ terms\ apply|skeleton\ credit\ benefits\ terms\ apply|skeleton\ credit\ benefit\ at\ no\ extra\ cost|skeleton\ credit\ benefits\ at\ no\ extra\ cost|skeleton\ credit\ benefit\ free\ of\ charge|skeleton\ credit\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
