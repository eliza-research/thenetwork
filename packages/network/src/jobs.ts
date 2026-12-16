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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polka\ credit\ benefit|polka\ credit\ benefit\ program|polka\ credit\ provided\ benefit|polka\ credit\ allowance\ benefit|polka\ credit\ stipend\ benefit|polka\ credit\ coverage\ benefit|polka\ credit\ perk\ benefit\ program|polka\ credit\ access\ benefit\ program|polka\ credit\ benefit\ provided|employee\ polka\ credit\ benefit|polka\ credit\ benefit\ program\ provided|polka\ credit\ benefits|polka\ credit\ benefit\ included|polka\ credit\ benefit\ package|includes\ polka\ credit\ benefit|free\ polka\ credit\ benefit|polka\ credit\ benefit\-program|polka\-credit\ benefit\-program|polka\ credit\ benefit\ plan|polka\ credit\ benefit\ offered|polka\ credit\ benefits\ program|polka\ credit\-benefit|polka\-credit\ benefit|polka\-credit\-benefit|polka\ credit\-benefit\ program|polka\ credit\ benefits\ package|employee\ polka\ credit\ benefits|polka\ credit\ benefits\ included|polka\-credit\ benefits|polka\ credit\ benefits\ plan|polka\ credit\ benefits\ offered|includes\ polka\ credit\ benefits|free\ polka\ credit\ benefits|a\ polka\ credit\ benefit|the\ polka\ credit\ benefit|\(polka\ credit\ benefit\)|polka\ credit\ benefit\?|polka\ credit\ benefit:|polka\ credit\ benefits\ program\ provided|polka–credit\ benefit|a\ polka\ credit\ benefits|the\ polka\ credit\ benefits|free\ polka\ credit\ benefits\ program|includes\ polka\ credit\ benefit\ program|free\ polka\ credit\ benefit\ program|polka\ credit\ benefit\ available|polka\ credit\ benefits\ available|employee\ polka\ credit\ benefits\ program|our\ polka\ credit\ benefit|with\ polka\ credit\ benefit|polka\ credit–benefit|polka\ credit\ benefit\ for\ employees|polka\ credit\ benefits\ for\ employees|polka\ credit\ benefit\ for\ all\ employees|polka\ credit\ benefits\ for\ all\ employees|polka\ credit\ benefit\ for\ staff|polka\ credit\ benefits\ for\ staff|polka\ credit\ benefit\ for\ all\ staff|polka\ credit\ benefits\ for\ all\ staff|polka—credit\ benefit|polka\ credit—benefit|polka—credit\ benefits|polka\ credit—benefits|polka–credit\ benefits|polka\ credit–benefits|polka\ credit\-benefits|polka\-credit\-benefits|polka\ credit\-benefits\ program|polka\-credit\ benefits\ program|polka\-credit\ benefit\ program|polka\-credit\ benefit\ plan|polka\-credit\ benefits\ plan|polka\ credit\ benefit\ programs|polka\ credit\ benefits\ programs|polka\ credit\ benefits\-program|polka–credit\ benefit\ program|polka—credit\ benefit\ program|a\ polka\ credit\ benefit\ program|the\ polka\ credit\ benefit\ program|a\ polka\ credit\ benefits\ program|polka–credit–benefit|polka–credit–benefits|polka—credit—benefit|polka\ credit\ benefit\ for\ team|polka\ credit\ benefits\ for\ team|polka\ credit\ benefit\ for\ the\ team|polka\ credit\ benefits\ for\ the\ team|including\ polka\ credit\ benefit|including\ polka\ credit\ benefits|includes\ a\ polka\ credit\ benefit|includes\ the\ polka\ credit\ benefit|including\ a\ polka\ credit\ benefit|including\ the\ polka\ credit\ benefit|your\ polka\ credit\ benefit|polka\ credit\ benefit\ packages|polka\ credit\ benefit\ plans|polka\ credit\ benefits\ packages|polka\ credit\ benefits\ plans|polka\ credit\ benefit\ for\ everyone|polka\ credit\ benefits\ for\ everyone|polka\ credit\ benefit\ for\ members|polka\ credit\ benefit\ for\ workers|polka—credit—benefits|polka\ credit\ benefit\ for\ team\ members|polka\ credit\ benefits\ for\ team\ members|polka\ credit\ benefit\ for\ colleagues|polka\ credit\ benefits\ for\ colleagues|polka\ credit\ benefit\ for\ teammates|polka\ credit\ benefits\ for\ teammates|polka\ credit\ benefits\ for\ workers|polka\ credit\ benefit\ for\ all\ workers|polka\ credit\ benefit\ for\ personnel|polka\ credit\ benefits\ for\ personnel|polka\ credit\ benefits\ for\ all\ workers|polka\ credit\ benefit\ for\ all\ colleagues|polka\ credit\ benefits\ for\ all\ colleagues|polka\ credit\ benefit\ for\ all\ teammates|polka\ credit\ benefits\ for\ all\ teammates|polka\ credit\ benefit\ for\ all\ personnel|polka\ credit\ benefits\ for\ all\ personnel|polka\ credit\ benefits\ for\ all\ members|polka\ credit\ benefit\ for\ all\ members|polka\ credit\ benefit\ program\ for\ employees|polka\ credit\ benefits\ program\ for\ employees|polka\ credit\ benefit\ plan\ for\ staff|polka\ credit\ benefits\ plan\ for\ staff|polka\ credit\ benefit\ program\ for\ staff|polka\ credit\ benefit\ plan\ for\ employees|polka\ credit\ benefits\ program\ for\ staff|polka\ credit\ benefits\ plan\ for\ employees|polka\ credit\ benefit\ for\ our\ staff|polka\ credit\ benefits\ for\ our\ staff|polka\ credit\ benefit\ for\ our\ team|polka\ credit\ benefits\ for\ our\ team|polka\ credit\ benefit\ for\ our\ employees|employee\ polka\ credit\ benefit\ program|employee\ polka\ credit\ benefit\ plan|employees\ polka\ credit\ benefit\ program|staff\ polka\ credit\ benefit\ program|monthly\ polka\ credit\ benefit|monthly\ polka\ credit\ benefits|monthly\ polka\ credit\ benefit\ program|monthly\ polka\ credit\ benefits\ program|monthly\ polka\ credit\ benefit\ plan|monthly\ polka\ credit\ benefits\ plan|free\ polka\ credit\ benefit\ plan|free\ polka\ credit\ benefits\ plan|polka\ credit\ benefit\ plan\ provided|polka\ credit\ benefits\ plan\ provided|polka\ credit\ benefit\ package\ provided|our\ polka\ credit\ benefits|polka\-credit\ benefit\ for\ staff|polka\-credit\ benefits\ for\ staff|polka\-credit\ benefit\ for\ employees|polka\-credit\ benefit\ for\ team|polka\-credit\ benefit\ for\ all\ employees|polka\-credit\ benefit\ for\ all\ staff|polka\ credit\ benefit\ for\ contractors|polka\ credit\ benefits\ for\ contractors|polka\ credit\ benefit\ scheme|polka\ credit\ benefits\ scheme|a\ polka\-credit\-benefit|a\ polka\-credit\ benefit|a\ polka\ credit\-benefit|the\ polka\-credit\-benefit|the\ polka\-credit\ benefits|the\ polka\ credit\-benefits|the\ polka\-credit\-benefits|polka\-credit\ benefits\ programs|polka\-credit\-benefits\ programs|polka\ credit\-benefits\ programs|annual\ polka\ credit\ benefit|annual\ polka\ credit\ benefits|annual\ polka\ credit\ benefit\ program|annual\ polka\ credit\ benefit\ plan|polka\ credit\ benefit\ for\ interns|polka\ credit\ benefits\ for\ interns|polka\ credit\ benefit\ program\ for\ interns|generous\ polka\ credit\ benefit|generous\ polka\ credit\ benefits|polka\ credit\ benefit\ for\ you|polka\ credit\ benefits\ for\ you|with\ a\ polka\ credit\ benefit|with\ a\ polka\ credit\ benefits|polka\ credit\ benefit\ program\ for\ team|polka\ credit\ benefits\ program\ for\ team|polka\ credit\ benefit\ plan\ for\ team|polka\ credit\ benefits\ plan\ for\ team|polka\ credit\ benefit\ program\ for\ the\ team|polka\ credit\ benefit\ plan\ for\ the\ team|polka\ credit\ benefit\ program\ for\ our\ team|polka\ credit\ benefit\ plan\ for\ our\ team|polka\ credit\ benefit\ package\ for\ team|polka\ credit\ benefits\ package\ for\ team|polka\ credit\ benefit\ programs\ for\ team|polka\ credit\ benefit\ plans\ for\ team|polka\ credit\ benefit\ for\ new\ hires|polka\ credit\ benefits\ for\ new\ hires|polka\ credit\ benefit\ program\ for\ new\ hires|quarterly\ polka\ credit\ benefit|quarterly\ polka\ credit\ benefits|quarterly\ polka\ credit\ benefit\ program|quarterly\ polka\ credit\ benefit\ plan|polka\ credits\ benefit|polka\ credits\ benefits|polka\ credit\ benefit\ monthly|polka\ credit\ benefits\ monthly|wellness\ polka\ credit\ benefit|polka\ credit\ benefit\.\.\.|polka\ credit\ benefit\ program\ for\ all\ employees|polka\ credit\ benefit\ plan\ for\ all\ staff|polka\ credit\ benefit\ package\ for\ employees|polka\ credit\ benefit\ program\ for\ contractors|polka\ credit\ benefit\ scheme\ for\ employees|polka\ credit\ benefit\ for\ all\ team\ members|polka\ credit\ benefit\ available\ for\ employees|polka\ credit\ benefit\ included\ for\ staff|polka\ credit\ benefit\ stipend|polka\ credit\ benefit\ of\ \$100|polka\ credit\ benefits\ program\ for\ all\ employees|polka\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ polka\ credit\ benefit|free\ monthly\ polka\ credit\ benefits|monthly\ free\ polka\ credit\ benefit|free\ weekly\ polka\ credit\ benefit|free\ annual\ polka\ credit\ benefit|free\ quarterly\ polka\ credit\ benefit|weekly\ polka\ credit\ benefit|weekly\ polka\ credit\ benefits|daily\ polka\ credit\ benefit|daily\ polka\ credit\ benefits|generous\ polka\ credit\ benefit\ program|generous\ polka\ credit\ benefits\ program|generous\ polka\ credit\ benefit\ plan|generous\ polka\ credit\ benefit\ package|monthly\ polka\ credit\ benefit\ package|monthly\ polka\ credit\ benefits\ package|annual\ polka\ credit\ benefit\ package|quarterly\ polka\ credit\ benefit\ package|weekly\ polka\ credit\ benefit\ package|monthly\ polka\ credit\ stipend\ benefit|polka\ credit\ benefit\ entitlement|polka\ credit\ benefits\ entitlement|polka\ credit\ benefit\ offer|polka\ credit\ benefits\ offer|polka\ credit\ benefit\ perk|polka\ credit\ benefits\ perk|polka\ credit\ benefit\ available\ for\ staff|polka\ credit\ benefit\ \(included\)|polka\ credit\ benefits\ \(included\)|free\ polka\ credit\ benefit\ for\ staff|free\ polka\ credit\ benefits\ for\ staff|free\ polka\ credit\ benefit\ for\ employees|free\ polka\ credit\ benefits\ for\ employees|free\ polka\ credit\ benefit\ for\ team|free\ polka\ credit\ benefit\ for\ all\ staff|free\ polka\ credit\ benefit\ for\ our\ staff|free\ polka\ credit\ benefit\ for\ our\ team|our\ polka\ credit\ benefit\ program|our\ polka\ credit\ benefits\ program|our\ polka\ credit\ benefit\ plan|our\ polka\ credit\ benefits\ plan|our\ polka\ credit\ benefit\ package|our\ polka\ credit\ benefits\ package|your\ polka\ credit\ benefit\ program|your\ polka\ credit\ benefit\ plan|polka\ credit\ benefit\ for\ remote\ staff|polka\ credit\ benefits\ for\ remote\ staff|polka\ credit\ benefit\ for\ remote\ employees|polka\ credit\ benefits\ for\ remote\ employees|polka\ credit\ benefit\ for\ remote\ team|polka\ credit\ benefit\ for\ remote\ workers|polka\ credit\ benefit\ for\ remote\ team\ members|remote\ polka\ credit\ benefit|remote\ polka\ credit\ benefits|remote\ polka\ credit\ benefit\ program|polka\ credit\ benefit\ for\ hybrid\ staff|polka\ credit\ benefit\ for\ hybrid\ employees|hybrid\ polka\ credit\ benefit|polka\ credit\ benefit\ for\ on\-site\ staff|staff\ polka\ credit\ benefit|staff\ polka\ credit\ benefits|polka\ credit\ benefit\ schemes|polka\ credit\ benefits\ schemes|polka\ credit\ benefit\ of\ \$50|polka\ credit\ benefits\ of\ \$50|polka\ credit\ benefit\ of\ \$25|polka\ credit\ benefit\ of\ \$200|monthly\ free\ polka\ credit\ benefits|free\ monthly\ polka\ credit\ benefit\ program|with\ polka\ credit\ benefits|with\ the\ polka\ credit\ benefit|with\ the\ polka\ credit\ benefits|our\ polka\ credit\ benefit\ for\ staff|our\ polka\ credit\ benefits\ for\ staff|our\ polka\ credit\ benefit\ for\ employees|our\ polka\ credit\ benefit\ for\ team|your\ polka\ credit\ benefit\ for\ staff|polka\ credit\ benefits\ provided|polka\ credit\ benefit\ provided\ for\ staff|weekly\ polka\ credit\ benefit\ program|weekly\ polka\ credit\ benefits\ program|weekly\ polka\ credit\ benefit\ plan|daily\ polka\ credit\ benefit\ program|polka\ credit\ benefit\ for\ part\-timers|polka\ credit\ benefits\ for\ part\-timers|polka\ credit\ benefit\ for\ part\-time\ staff|polka\ credit\ benefit\ for\ full\-time\ staff|complimentary\ polka\ credit\ benefit|complimentary\ polka\ credit\ benefits|polka\ credit\ benefit\ for\ vendors|polka\ credit\ benefits\ for\ vendors|polka\ credit\ benefit\ onsite|polka\ credit\ benefits\ onsite|polka\ credit\ benefit\ on\-site|polka\ credit\ benefit\ for\ seasonal\ staff|polka\ credit\ benefits\ for\ seasonal\ staff|polka\ credit\ benefit\ for\ temporary\ staff|polka\ credit\ benefits\ for\ temporary\ staff|polka\ credit\ benefit\ for\ contract\ staff|polka\ credit\ benefits\ for\ contract\ staff|polka\ credit\ benefits\ for\ on\-site\ staff|polka\ credit\ benefits\ for\ on\-site\ employees|polka\ credit\ benefits\ for\ hybrid\ staff|polka\ credit\ benefits\ for\ hybrid\ employees|polka\ credit\ benefit\ for\ hybrid\ team|polka\ credit\ benefits\ for\ hybrid\ team|polka\ credit\ benefits\ for\ remote\ workers|polka\ credit\ benefit\ for\ on\-site\ team|polka\ credit\ benefits\ for\ on\-site\ team|polka\ credit\ benefit\ for\ on\-site\ workers|polka\ credit\ benefits\ for\ on\-site\ workers|polka\ credit\ benefit\ included\ for\ everyone|polka\ credit\ benefits\ included\ for\ everyone|polka\ credit\ benefit\ \(free\)|polka\ credit\ benefits\ \(free\)|polka\ credit\ benefit\ for\ seasonal\ employees|polka\ credit\ benefit\ for\ temporary\ employees|seasonal\ polka\ credit\ benefit|temporary\ polka\ credit\ benefit|polka\ credit\ benefit\ for\ seasonal\ workers|polka\ credit\ benefits\ for\ seasonal\ workers|polka\ credit\ benefit\ for\ contract\ workers|polka\ credit\ benefits\ for\ contract\ workers|polka\ credit\ benefit\ for\ hybrid\ workers|polka\ credit\ benefits\ for\ hybrid\ workers|polka\ credit\ benefit\ options|polka\ credit\ benefits\ options|polka\ credit\ benefit\ option|polka\ credit\ benefit\ for\ volunteers|polka\ credit\ benefits\ for\ volunteers|polka\ credit\ benefits\?|polka\ credit\ benefits:|polka\ credit\ benefits\.|polka\ credit\ benefits!|polka\ credit\ benefits\)|polka\ credit\ benefit\ included\ for\ all|employees\ polka\ credit\ benefit|employees\ polka\ credit\ benefits|a\ polka\ credit\ benefit\ for\ employees|a\ polka\ credit\ benefit\ for\ staff|the\ polka\ credit\ benefit\ for\ employees|the\ polka\ credit\ benefit\ for\ staff|polka\ credit\ benefit\ for\ the\ whole\ team|polka\ credit\ benefits\ for\ the\ whole\ team|polka\ credit\ benefit\ for\ everybody|polka\ credit\ benefits\ for\ everybody|paid\ polka\ credit\ benefit|paid\ polka\ credit\ benefits|polka\ credit\ benefit\ reimbursement|polka\ credit\ benefits\ reimbursement|polka\ credit\ benefit\ for\ new\ staff|polka\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ polka\ credit\ benefit|includes\ generous\ polka\ credit\ benefit|polka\ credit\ benefit\ for\ new\ employees|polka\ credit\ benefits\ for\ new\ employees|polka\ credit\ benefit\ for\ all|polka\ credit\ benefits\ for\ all|polka\ credit\ benefit\ for\ the\ staff|polka\ credit\ benefits\ for\ the\ staff|polka\ credit\ benefit\ for\ the\ employees|polka\ credit\ benefits\ for\ the\ employees|polka\ credit\ benefit\ for\ people|polka\ credit\ benefits\ for\ people|polka\ credit\ benefit\ for\ the\ office|polka\ credit\ benefits\ for\ the\ office|offers\ polka\ credit\ benefit|offers\ polka\ credit\ benefits|polka\ credit\ benefit\ at\ no\ cost|polka\ credit\ benefits\ at\ no\ cost|polka\ credit\ benefit\ annually|polka\ credit\ benefits\ annually|polka\ credit\ benefit\ yearly|polka\ credit\ benefits\ yearly|polka\ credit\ benefit\ for\ staff\ members|polka\ credit\ benefits\ for\ staff\ members|polka\ credit\ benefit\ of\ \$75|polka\ credit\ benefit\ of\ \$150|polka\ credit\ benefit\ of\ \$1000|yearly\ polka\ credit\ benefit|yearly\ polka\ credit\ benefits|we\ offer\ a\ polka\ credit\ benefit|we\ offer\ polka\ credit\ benefit|polka\ credit\ benefit\ applies|polka\ credit\ benefits\ apply|polka\ credit\ benefit\ eligibility|polka\ credit\ benefits\ eligibility|polka\ credit\ benefit\ for\ freelancers|polka\ credit\ benefits\ for\ freelancers|polka\ credit\ benefit\ for\ gig\ workers|polka\ credit\ benefit\ for\ shift\ workers|polka\ credit\ benefit\ for\ night\ staff|polka\ credit\ benefit\ for\ weekend\ staff|polka\ credit\ benefit\ for\ hourly\ staff|polka\ credit\ benefit\ for\ managers|polka\ credit\ benefit\ for\ directors|polka\ credit\ benefit\ for\ drivers|polka\ credit\ benefit\ for\ nurses|polka\ credit\ benefit\ for\ trainees|polka\ credit\ benefit\ for\ part\-time\ workers|polka\ credit\ benefits\ for\ part\-time\ workers|polka\ credit\ benefit\ for\ full\-time\ workers|polka\ credit\ benefits\ for\ full\-time\ workers|polka\ credit\ benefit\ for\ our\ contractors|polka\ credit\ benefits\ for\ our\ contractors|polka\ credit\ benefit\ of\ \$250|polka\ credit\ benefit\ of\ \$300|polka\ credit\ benefit\ worth\ \$100|polka\ credit\ benefit\ worth\ \$500|polka\ credit\ benefit\ up\ to\ \$100|polka\ credit\ benefits\ up\ to\ \$100|polka\ credit\ benefit\ \(monthly\)|polka\ credit\ benefits\ \(monthly\)|polka\ credit\ benefit\ \(remote\)|polka\ credit\ benefit\ \(for\ employees\)|polka\ credit\ benefit\ subsidy|polka\ credit\ benefit\ discount|polka\ credit\ benefit\ voucher|subsidized\ polka\ credit\ benefit|subsidized\ polka\ credit\ benefits|company\ polka\ credit\ benefit|company\ polka\ credit\ benefits|polka\ credit\ benefit\ –\ program|polka\ credit\ benefit\ –\ included|polka\ credit\ benefit!!|polka\ credit\ benefits!!|polka\ credit\ benefit!\?|polka\ credit\ benefit\ for\ students|polka\ credit\ benefits\ for\ students|polka\ credit\ benefit\ for\ learners|polka\ credit\ benefits\ for\ learners|polka\ credit\ benefit\ for\ pupils|polka\ credit\ benefit\ for\ teachers|polka\ credit\ benefit\ for\ parents|polka\ credit\ benefit\ for\ graduates|polka\ credit\ benefit\ for\ alumni|polka\ credit\ benefit\ for\ a\ student|student\ polka\ credit\ benefit|student\ polka\ credit\ benefits|polka\ credit\ benefit\ credit|polka\ credit\ benefits\ credit|polka\ credit\ benefit\ credits|polka\ credit\ benefit\ worth\ \$250|polka\ credit\ benefits\ worth\ \$250|polka\ credit\ benefit\ worth\ \$50|polka\ credit\ benefit\ worth\ \$200|polka\ credit\ benefit\ worth\ \$75|polka\ credit\ benefit\ worth\ \$150|polka\ credit\ benefit\ of\ \$500|polka\ credit\ benefits\ of\ \$500|polka\ credit\ benefit\ up\ to\ \$250|polka\ credit\ benefits\ up\ to\ \$250|polka\ credit\ benefit\ allowance|polka\ credit\ benefits\ allowance|polka\ credit\ benefit\ cashback|polka\ credit\ benefit\ rebate|polka\ credit\ benefit\ refund|polka\ credit\ benefit\-programs|polka\ credit\ benefits\-programs|polka\ credit\ benefit\-plans|polka\ credit\ benefit\-packages|polka\ credit\ benefit–program|polka\ credit\ benefit–programs|polka\ credit\ benefit–plan|polka\ credit\ benefit–plans|polka\ credit\ benefit–package|polka\ credit\ benefit–packages|polka\ credit\ benefits–program|polka\ credit\ benefits–programs|polka\ credit\ benefit—program|polka\ credit\ benefit—programs|polka\ credit\ benefit—plan|polka\ credit\ benefit—package|polka\ credit\ benefit\ \(staff\)|polka\ credit\ benefits\ \(staff\)|polka\ credit\ benefit\ \(employees\)|polka\ credit\ benefit\ \(team\)|polka\ credit\ benefit\ \(all\ staff\)|polka\ credit\ benefit\ \(everyone\)|polka\ credit\ benefit\ \(for\ staff\)|no\ polka\ credit\ benefit|no\ polka\ credit\ benefits|polka\ credit\ benefit\ policy|polka\ credit\ benefits\ policy|polka\ credit\ benefit\ policies|polka\ credit\ benefits–plan|polka\ credit\ benefits–plans|polka\ credit\ benefits–package|polka\ credit\ benefits–packages|polka\ credit\ benefits—program|polka\ credit\ benefits—programs|polka\ credit\ benefits—plan|polka\ credit\ benefits—plans|polka\ credit\ benefits—package|polka\ credit\ benefits—packages|polka\ credit\ benefit—plans|polka\ credit\ benefit—packages|polka\ credit\ benefit\-perk|polka\ credit\ benefit\-perks|polka\ credit\ benefits\-perk|polka\ credit\ benefit\-scheme|polka\ credit\ benefit\-schemes|polka\ credit\ benefit\-option|polka\ credit\ benefit\-options|polka\ credit\ benefit\-policy|polka\ credit\ benefit\-policies|polka\ credit\ benefit\-entitlement|polka\ credit\ benefit\-reimbursement|polka\ credit\ benefit\-stipend|polka\ credit\ benefit\-allowance|a\ polka\ credit\ benefit\ plan|a\ polka\ credit\ benefit\ plans|a\ polka\ credit\ benefit\ package|a\ polka\ credit\ benefit\ packages|a\ polka\ credit\ benefits\ plan|a\ polka\ credit\ benefits\ package|a\ polka\ credit\ benefit\ perk|a\ polka\ credit\ benefit\ scheme|a\ polka\ credit\ benefit\ policy|the\ polka\ credit\ benefit\ plan|the\ polka\ credit\ benefit\ package|the\ polka\ credit\ benefits\ plan|the\ polka\ credit\ benefits\ package|the\ polka\ credit\ benefit\ perk|the\ polka\ credit\ benefit\ scheme|polka\ credit\ benefit\ today|polka\ credit\ benefits\ today|polka\ credit\ benefit\ now|polka\ credit\ benefits\ now|polka\ credit\ benefit\ plan\ today|polka\ credit\ benefit\ program\ today|polka\ credit\ benefit\ of\ \$400|polka\ credit\ benefits\ of\ \$400|polka\ credit\ benefit\ worth\ \$400|polka\ credit\ benefits\ worth\ \$400|polka\ credit\ benefit\ up\ to\ \$400|polka\ credit\ benefits\ up\ to\ \$400|polka\ credit\ benefit\ of\ \$600|polka\ credit\ benefits\ of\ \$600|polka\ credit\ benefit\ worth\ \$600|polka\ credit\ benefits\ worth\ \$600|polka\ credit\ benefit\ up\ to\ \$600|polka\ credit\ benefits\ up\ to\ \$600|polka\ credit\ benefit\ of\ \$800|polka\ credit\ benefits\ of\ \$800|polka\ credit\ benefit\ worth\ \$800|polka\ credit\ benefits\ worth\ \$800|polka\ credit\ benefit\ up\ to\ \$800|polka\ credit\ benefits\ up\ to\ \$800|polka\ credit\ benefit\ for\ dads|polka\ credit\ benefits\ for\ dads|polka\ credit\ benefit\ for\ fathers|polka\ credit\ benefits\ for\ fathers|polka\ credit\ benefits\ for\ parents|polka\ credit\ benefit\ for\ crew|polka\ credit\ benefits\ for\ crew|polka\ credit\ benefit\ for\ aides|polka\ credit\ benefits\ for\ aides|polka\ credit\ benefit\ for\ temps|polka\ credit\ benefits\ for\ temps|polka\ credit\ benefit\ for\ helpers|polka\ credit\ benefits\ for\ helpers|polka\ credit\ benefit\ for\ apprentices|polka\ credit\ benefits\ for\ apprentices|polka\ credit\ benefit\ for\ applicants|polka\ credit\ benefits\ for\ applicants|polka\ credit\ benefit\ for\ candidates|polka\ credit\ benefits\ for\ candidates|polka\ credit\ benefit\ for\ executives|polka\ credit\ benefits\ for\ executives|polka\ credit\ benefit\ bonus|polka\ credit\ benefits\ bonus|polka\ credit\ benefit\ grant|polka\ credit\ benefits\ grant|polka\ credit\ benefit\ points|polka\ credit\ benefits\ points|polka\ credit\ benefit\ reward|polka\ credit\ benefits\ reward|polka\ credit\ benefit\ coverage|polka\ credit\ benefits\ coverage|polka\ credit\ benefit\ fund|polka\ credit\ benefits\ fund|polka\ credit\ benefit\ support|polka\ credit\ benefits\ support|additional\ polka\ credit\ benefit|additional\ polka\ credit\ benefits|extra\ polka\ credit\ benefit|extra\ polka\ credit\ benefits|polka\ credit\ benefit\ \$400|polka\ credit\ benefits\ \$400|polka\ credit\ benefit\ \$600|polka\ credit\ benefits\ \$600|polka\ credit\ benefit\ \$800|polka\ credit\ benefits\ \$800|polka\ credit\ benefit\ \$900|polka\ credit\ benefits\ \$900|polka\ credit\ benefit\ of\ \$900|polka\ credit\ benefits\ of\ \$900|polka\ credit\ benefit\ worth\ \$900|polka\ credit\ benefits\ worth\ \$900|polka\ credit\ benefit\ up\ to\ \$900|polka\ credit\ benefits\ up\ to\ \$900|polka\ credit\ benefit\ for\ moms|polka\ credit\ benefits\ for\ moms|polka\ credit\ benefit\ for\ mothers|polka\ credit\ benefits\ for\ mothers|polka\ credit\ benefit\ for\ kids|polka\ credit\ benefits\ for\ kids|polka\ credit\ benefit\ for\ children|polka\ credit\ benefits\ for\ children|polka\ credit\ benefit\ for\ seniors|polka\ credit\ benefits\ for\ seniors|polka\ credit\ benefit\ for\ retirees|polka\ credit\ benefits\ for\ retirees|polka\ credit\ benefit\ for\ veterans|polka\ credit\ benefits\ for\ veterans|polka\ credit\ benefit\ for\ spouses|polka\ credit\ benefits\ for\ spouses|polka\ credit\ benefit\ for\ partners|polka\ credit\ benefits\ for\ partners|polka\ credit\ benefit\ for\ families|polka\ credit\ benefits\ for\ families|polka\ credit\ benefit\ for\ dependents|polka\ credit\ benefits\ for\ dependents|polka\ credit\ benefit\ card|polka\ credit\ benefits\ card|polka\ credit\ benefit\ pass|polka\ credit\ benefits\ pass|polka\ credit\ benefit\ access|polka\ credit\ benefits\ access|polka\ credit\ benefit\ entry|polka\ credit\ benefits\ entry|polka\ credit\ benefit\ \$1000|polka\ credit\ benefits\ \$1000|polka\ credit\ benefit\ worth\ \$1000|polka\ credit\ benefits\ worth\ \$1000|polka\ credit\ benefit\ up\ to\ \$1000|polka\ credit\ benefits\ up\ to\ \$1000|polka\ credit\ benefit\ \$125|polka\ credit\ benefits\ \$125|polka\ credit\ benefit\ \$175|polka\ credit\ benefits\ \$175|polka\ credit\ benefit\ for\ grandparents|polka\ credit\ benefits\ for\ grandparents|polka\ credit\ benefit\ for\ toddlers|polka\ credit\ benefits\ for\ toddlers|polka\ credit\ benefit\ for\ infants|polka\ credit\ benefits\ for\ infants|polka\ credit\ benefit\ for\ babies|polka\ credit\ benefits\ for\ babies|polka\ credit\ benefit\ for\ teens|polka\ credit\ benefits\ for\ teens|polka\ credit\ benefit\ for\ teenagers|polka\ credit\ benefits\ for\ teenagers|polka\ credit\ benefit\ for\ adults|polka\ credit\ benefits\ for\ adults|polka\ credit\ benefit\ for\ women|polka\ credit\ benefits\ for\ women|polka\ credit\ benefit\ for\ men|polka\ credit\ benefits\ for\ men|polka\ credit\ benefit\ for\ girls|polka\ credit\ benefits\ for\ girls|polka\ credit\ benefit\ for\ boys|polka\ credit\ benefits\ for\ boys|polka\ credit\ benefit\ ticket|polka\ credit\ benefits\ ticket|polka\ credit\ benefits\ voucher|polka\ credit\ benefit\ membership|polka\ credit\ benefits\ membership|polka\ credit\ benefit\ subscription|polka\ credit\ benefits\ subscription|polka\ credit\ benefit\ \$1500|polka\ credit\ benefits\ \$1500|polka\ credit\ benefit\ worth\ \$1500|polka\ credit\ benefits\ worth\ \$1500|polka\ credit\ benefit\ up\ to\ \$1500|polka\ credit\ benefits\ up\ to\ \$1500|polka\ credit\ benefit\ \$225|polka\ credit\ benefits\ \$225|polka\ credit\ benefit\ \$275|polka\ credit\ benefits\ \$275|polka\ credit\ benefit\ is\ included|polka\ credit\ benefits\ are\ included|polka\ credit\ benefit\ is\ provided|polka\ credit\ benefits\ are\ provided|polka\ credit\ benefit\ \-\ included|polka\ credit\ benefits\ \-\ included|polka\ credit\ benefit\ \-\ provided|polka\ credit\ benefits\ \-\ provided|a\ monthly\ polka\ credit\ benefit|a\ monthly\ polka\ credit\ benefits|the\ monthly\ polka\ credit\ benefit|polka\ credit\ benefit\ per\ month|polka\ credit\ benefits\ per\ month|polka\ credit\ benefit\ per\ year|polka\ credit\ benefits\ per\ year|polka\ credit\ benefit\ \(worth\ \$100\)|polka\ credit\ benefits\ \(worth\ \$100\)|polka\ credit\ benefit\ \&\ more|polka\ credit\ benefits\ \&\ more|polka\ credit\ benefit\ from\ day\ one|polka\ credit\ benefits\ from\ day\ one|polka\ credit\ benefit\ for\ every\ employee|polka\ credit\ benefits\ for\ every\ employee|polka\ credit\ benefit\ for\ each\ employee|polka\ credit\ benefits\ for\ each\ employee|polka\ credit\ benefit\ for\ every\ worker|polka\ credit\ benefits\ for\ every\ worker|polka\ credit\ benefit\ for\ each\ worker|polka\ credit\ benefits\ for\ each\ worker|polka\ credit\ benefit\ for\ employee|polka\ credit\ benefits\ for\ employee|polka\ credit\ benefit\ for\ worker|polka\ credit\ benefits\ for\ worker|polka\ credit\ benefit\ for\ all\ the\ staff|polka\ credit\ benefits\ for\ all\ the\ staff|polka\ credit\ benefit\ for\ all\ the\ employees|polka\ credit\ benefits\ for\ all\ the\ employees|polka\ credit\ benefit\ perks|polka\ credit\ benefits\ perks|polka\ credit\ benefit\ weekly|polka\ credit\ benefits\ weekly|polka\ credit\ benefit\ \$700|polka\ credit\ benefits\ \$700|polka\ credit\ benefit\ \$500|polka\ credit\ benefits\ \$500|polka\ credit\ benefit\ worth\ \$950|polka\ credit\ benefits\ worth\ \$950|polka\ credit\ benefit\ worth\ \$700|polka\ credit\ benefits\ worth\ \$700|polka\ credit\ benefit\ up\ to\ \$700|polka\ credit\ benefits\ up\ to\ \$700|polka\ credit\ benefit\ for\ sons|polka\ credit\ benefits\ for\ sons|polka\ credit\ benefit\ for\ daughters|polka\ credit\ benefits\ for\ daughters|polka\ credit\ benefit\ for\ siblings|polka\ credit\ benefits\ for\ siblings|polka\ credit\ benefit\ for\ brothers|polka\ credit\ benefits\ for\ brothers|polka\ credit\ benefit\ for\ sisters|polka\ credit\ benefits\ for\ sisters|polka\ credit\ benefit\ for\ husbands|polka\ credit\ benefits\ for\ husbands|polka\ credit\ benefit\ for\ wives|polka\ credit\ benefits\ for\ wives|polka\ credit\ benefit\ for\ grandchildren|polka\ credit\ benefits\ for\ grandchildren|polka\ credit\ benefit\ for\ nieces|polka\ credit\ benefits\ for\ nieces|polka\ credit\ benefit\ for\ nephews|polka\ credit\ benefits\ for\ nephews|polka\ credit\ benefit\ for\ uncles|polka\ credit\ benefits\ for\ uncles|polka\ credit\ benefit\ for\ aunts|polka\ credit\ benefits\ for\ aunts|polka\ credit\ benefit\ for\ cousins|polka\ credit\ benefits\ for\ cousins|polka\ credit\ benefit\ wallet|polka\ credit\ benefits\ wallet|polka\ credit\ benefit\ gift|polka\ credit\ benefits\ gift|polka\ credit\ benefit\ coupon|polka\ credit\ benefits\ coupon|polka\ credit\ benefit\ deal|polka\ credit\ benefits\ deal|polka\ credit\ benefit\ credit\ card|polka\ credit\ benefits\ credit\ card|polka\ credit\ benefit\ gift\ card|polka\ credit\ benefits\ gift\ card|polka\ credit\ benefit\ \$2000|polka\ credit\ benefits\ \$2000|polka\ credit\ benefit\ worth\ \$2000|polka\ credit\ benefits\ worth\ \$2000|polka\ credit\ benefit\ up\ to\ \$2000|polka\ credit\ benefits\ up\ to\ \$2000|polka\ credit\ benefit\ \$325|polka\ credit\ benefits\ \$325|polka\ credit\ benefit\ \$375|polka\ credit\ benefits\ \$375|polka\ credit\ benefit…|polka\ credit\ benefits…|polka\ credit\ benefit\ …|polka\ credit\ benefits\ …|polka\ credit\ benefit\-|polka\ credit\ benefits\-|polka\ credit\ benefit\ \-|polka\ credit\ benefits\ \-|polka\ credit\ benefit–|polka\ credit\ benefits–|polka\ credit\ benefit—|polka\ credit\ benefits—|polka\ credit\ benefit\ wallet\ for\ employees|polka\ credit\ benefits\ wallet\ for\ employees|polka\ credit\ benefit\ wallet\ for\ staff|polka\ credit\ benefits\ wallet\ for\ staff|polka\ credit\ benefit\ for\ in\-laws|polka\ credit\ benefits\ for\ in\-laws|polka\ credit\ benefit\ for\ stepchildren|polka\ credit\ benefits\ for\ stepchildren|polka\ credit\ benefit\ for\ stepkids|polka\ credit\ benefits\ for\ stepkids|polka\ credit\ benefit\ for\ foster\ children|polka\ credit\ benefits\ for\ foster\ children|polka\ credit\ benefit\ for\ adopted\ children|polka\ credit\ benefits\ for\ adopted\ children|polka\ credit\ benefit\ for\ godchildren|polka\ credit\ benefits\ for\ godchildren|polka\ credit\ benefit\ for\ grandsons|polka\ credit\ benefits\ for\ grandsons|polka\ credit\ benefit\ for\ granddaughters|polka\ credit\ benefits\ for\ granddaughters|polka\ credit\ benefit\ for\ great\-grandchildren|polka\ credit\ benefits\ for\ great\-grandchildren|polka\ credit\ benefit\ for\ parents\-in\-law|polka\ credit\ benefits\ for\ parents\-in\-law|polka\ credit\ benefit\ for\ mothers\-in\-law|polka\ credit\ benefits\ for\ mothers\-in\-law|polka\ credit\ benefit\ for\ fathers\-in\-law|polka\ credit\ benefits\ for\ fathers\-in\-law|polka\ credit\ benefit\ for\ sisters\-in\-law|polka\ credit\ benefits\ for\ sisters\-in\-law|polka\ credit\ benefit\ for\ brothers\-in\-law|polka\ credit\ benefits\ for\ brothers\-in\-law|polka\ credit\ benefit\ check|polka\ credit\ benefits\ check|polka\ credit\ benefit\ payout|polka\ credit\ benefits\ payout|polka\ credit\ benefit\ app|polka\ credit\ benefits\ app|polka\ credit\ benefit\ portal|polka\ credit\ benefits\ portal|polka\ credit\ benefit\ account|polka\ credit\ benefits\ account|polka\ credit\ benefit\ balance|polka\ credit\ benefits\ balance|polka\ credit\ benefit\ \$2500|polka\ credit\ benefits\ \$2500|polka\ credit\ benefit\ worth\ \$2500|polka\ credit\ benefits\ worth\ \$2500|polka\ credit\ benefit\ up\ to\ \$2500|polka\ credit\ benefits\ up\ to\ \$2500|polka\ credit\ benefit\ \$100|polka\ credit\ benefits\ \$100|polka\ credit\ benefit\ \$425|polka\ credit\ benefits\ \$425|polka\ credit\ benefit\ \$475|polka\ credit\ benefits\ \$475|polka\ credit\ benefit\ each\ month|polka\ credit\ benefits\ each\ month|polka\ credit\ benefit\ every\ month|polka\ credit\ benefits\ every\ month|polka\ credit\ benefit\ each\ year|polka\ credit\ benefits\ each\ year|polka\ credit\ benefit\ every\ year|polka\ credit\ benefits\ every\ year|polka\ credit\ benefit\ each\ week|polka\ credit\ benefits\ each\ week|polka\ credit\ benefit\ every\ week|polka\ credit\ benefits\ every\ week|polka\ credit\ benefit\ each\ day|polka\ credit\ benefits\ each\ day|polka\ credit\ benefit\ every\ day|polka\ credit\ benefits\ every\ day|polka\ credit\ benefit\ per\ week|polka\ credit\ benefits\ per\ week|polka\ credit\ benefit\ per\ day|polka\ credit\ benefits\ per\ day|polka\ credit\ benefit;|polka\ credit\ benefits;|polka\ credit\ benefit,|polka\ credit\ benefits,|polka\ credit\ benefit\ check\ for\ employees|polka\ credit\ benefits\ check\ for\ employees|polka\ credit\ benefit\ account\ for\ staff|polka\ credit\ benefits\ account\ for\ staff|free\ polka\ credit\ benefits\ for\ all\ staff|free\ polka\ credit\ benefit\ for\ all\ employees|free\ polka\ credit\ benefits\ for\ all\ employees|free\ polka\ credit\ benefits\ for\ team|free\ polka\ credit\ benefit\ for\ volunteers|free\ polka\ credit\ benefits\ for\ volunteers|free\ polka\ credit\ benefit\ for\ workers|free\ polka\ credit\ benefits\ for\ workers|free\ polka\ credit\ benefit\ for\ everyone|free\ polka\ credit\ benefits\ for\ everyone|free\ polka\ credit\ benefit\ for\ team\ members|free\ polka\ credit\ benefits\ for\ team\ members|free\ polka\ credit\ benefit\ for\ colleagues|free\ polka\ credit\ benefits\ for\ colleagues|includes\ polka\ credit\ benefit\ for\ staff|includes\ polka\ credit\ benefits\ for\ staff|includes\ polka\ credit\ benefit\ for\ employees|includes\ polka\ credit\ benefits\ for\ employees|includes\ polka\ credit\ benefit\ for\ all\ staff|includes\ polka\ credit\ benefits\ for\ all\ staff|includes\ polka\ credit\ benefit\ for\ all\ employees|includes\ polka\ credit\ benefits\ for\ all\ employees|includes\ polka\ credit\ benefit\ for\ team|includes\ polka\ credit\ benefits\ for\ team|includes\ polka\ credit\ benefit\ for\ volunteers|includes\ polka\ credit\ benefits\ for\ volunteers|includes\ polka\ credit\ benefit\ for\ workers|includes\ polka\ credit\ benefits\ for\ workers|includes\ polka\ credit\ benefit\ for\ everyone|includes\ polka\ credit\ benefits\ for\ everyone|includes\ polka\ credit\ benefit\ for\ team\ members|includes\ polka\ credit\ benefits\ for\ team\ members|includes\ polka\ credit\ benefit\ for\ colleagues|includes\ polka\ credit\ benefits\ for\ colleagues|with\ polka\ credit\ benefit\ for\ staff|with\ polka\ credit\ benefits\ for\ staff|with\ polka\ credit\ benefit\ for\ employees|with\ polka\ credit\ benefits\ for\ employees|with\ polka\ credit\ benefit\ for\ all\ staff|with\ polka\ credit\ benefits\ for\ all\ staff|with\ polka\ credit\ benefit\ for\ all\ employees|with\ polka\ credit\ benefits\ for\ all\ employees|with\ polka\ credit\ benefit\ for\ team|with\ polka\ credit\ benefits\ for\ team|with\ polka\ credit\ benefit\ for\ volunteers|with\ polka\ credit\ benefits\ for\ volunteers|with\ polka\ credit\ benefit\ for\ workers|with\ polka\ credit\ benefits\ for\ workers|with\ polka\ credit\ benefit\ for\ everyone|with\ polka\ credit\ benefits\ for\ everyone|with\ polka\ credit\ benefit\ for\ team\ members|with\ polka\ credit\ benefits\ for\ team\ members|with\ polka\ credit\ benefit\ for\ colleagues|with\ polka\ credit\ benefits\ for\ colleagues|our\ polka\ credit\ benefits\ for\ employees|our\ polka\ credit\ benefit\ for\ all\ staff|our\ polka\ credit\ benefits\ for\ all\ staff|our\ polka\ credit\ benefit\ for\ all\ employees|our\ polka\ credit\ benefits\ for\ all\ employees|our\ polka\ credit\ benefits\ for\ team|our\ polka\ credit\ benefit\ for\ volunteers|our\ polka\ credit\ benefits\ for\ volunteers|our\ polka\ credit\ benefit\ for\ workers|our\ polka\ credit\ benefits\ for\ workers|our\ polka\ credit\ benefit\ for\ everyone|our\ polka\ credit\ benefits\ for\ everyone|our\ polka\ credit\ benefit\ for\ team\ members|our\ polka\ credit\ benefits\ for\ team\ members|our\ polka\ credit\ benefit\ for\ colleagues|our\ polka\ credit\ benefits\ for\ colleagues|your\ polka\ credit\ benefits\ for\ staff|your\ polka\ credit\ benefit\ for\ employees|your\ polka\ credit\ benefits\ for\ employees|your\ polka\ credit\ benefit\ for\ all\ staff|your\ polka\ credit\ benefits\ for\ all\ staff|your\ polka\ credit\ benefit\ for\ all\ employees|your\ polka\ credit\ benefits\ for\ all\ employees|your\ polka\ credit\ benefit\ for\ team|your\ polka\ credit\ benefits\ for\ team|your\ polka\ credit\ benefit\ for\ volunteers|your\ polka\ credit\ benefits\ for\ volunteers|your\ polka\ credit\ benefit\ for\ workers|your\ polka\ credit\ benefits\ for\ workers|your\ polka\ credit\ benefit\ for\ everyone|your\ polka\ credit\ benefits\ for\ everyone|your\ polka\ credit\ benefit\ for\ team\ members|your\ polka\ credit\ benefits\ for\ team\ members|your\ polka\ credit\ benefit\ for\ colleagues|your\ polka\ credit\ benefits\ for\ colleagues|polka\ credit\ benefit\ for\ widows|polka\ credit\ benefits\ for\ widows|polka\ credit\ benefit\ for\ widowers|polka\ credit\ benefits\ for\ widowers|polka\ credit\ benefit\ for\ orphans|polka\ credit\ benefits\ for\ orphans|polka\ credit\ benefit\ for\ foster\ parents|polka\ credit\ benefits\ for\ foster\ parents|polka\ credit\ benefit\ for\ single\ parents|polka\ credit\ benefits\ for\ single\ parents|polka\ credit\ benefit\ for\ new\ parents|polka\ credit\ benefits\ for\ new\ parents|polka\ credit\ benefit\ for\ expecting\ mothers|polka\ credit\ benefits\ for\ expecting\ mothers|polka\ credit\ benefit\ for\ pregnant\ women|polka\ credit\ benefits\ for\ pregnant\ women|polka\ credit\ benefit\ helpline|polka\ credit\ benefits\ helpline|polka\ credit\ benefit\ hotline|polka\ credit\ benefits\ hotline|polka\ credit\ benefit\ center|polka\ credit\ benefits\ center|polka\ credit\ benefit\ centre|polka\ credit\ benefits\ centre|polka\ credit\ benefit\ office|polka\ credit\ benefits\ office|polka\ credit\ benefit\ desk|polka\ credit\ benefits\ desk|polka\ credit\ benefit\ line|polka\ credit\ benefits\ line|polka\ credit\ benefit\ \$3000|polka\ credit\ benefits\ \$3000|polka\ credit\ benefit\ worth\ \$3000|polka\ credit\ benefits\ worth\ \$3000|polka\ credit\ benefit\ up\ to\ \$3000|polka\ credit\ benefits\ up\ to\ \$3000|polka\ credit\ benefit\ \$525|polka\ credit\ benefits\ \$525|polka\ credit\ benefit\ \$575|polka\ credit\ benefits\ \$575|polka\ credit\ benefit\ twice\ a\ month|polka\ credit\ benefits\ twice\ a\ month|polka\ credit\ benefit\ twice\ a\ year|polka\ credit\ benefits\ twice\ a\ year|polka\ credit\ benefit\ once\ a\ month|polka\ credit\ benefits\ once\ a\ month|polka\ credit\ benefit\ once\ a\ year|polka\ credit\ benefits\ once\ a\ year|polka\ credit\ benefit\.\.|polka\ credit\ benefits\.\.|free\ polka\-credit\ benefit|free\ polka\-credit\ benefits|includes\ polka\-credit\ benefit|includes\ polka\-credit\ benefits|with\ polka\-credit\ benefit|with\ polka\-credit\ benefits|our\ polka\-credit\ benefit|our\ polka\-credit\ benefits|your\ polka\-credit\ benefit|your\ polka\-credit\ benefits|a\ polka\-credit\ benefits|the\ polka\-credit\ benefit|monthly\ polka\-credit\ benefit|monthly\ polka\-credit\ benefits|annual\ polka\-credit\ benefit|annual\ polka\-credit\ benefits|generous\ polka\-credit\ benefit|generous\ polka\-credit\ benefits|paid\ polka\-credit\ benefit|paid\ polka\-credit\ benefits|polka\-credit\ benefits\ for\ employees|polka\-credit\ benefits\ for\ all\ staff|polka\-credit\ benefits\ for\ all\ employees|polka\-credit\ benefits\ for\ team|polka\-credit\ benefit\ for\ volunteers|polka\-credit\ benefits\ for\ volunteers|polka\-credit\ benefit\ for\ workers|polka\-credit\ benefits\ for\ workers|polka\-credit\ benefit\ for\ everyone|polka\-credit\ benefits\ for\ everyone|polka\-credit\ benefit\ for\ team\ members|polka\-credit\ benefits\ for\ team\ members|polka\-credit\ benefit\ for\ colleagues|polka\-credit\ benefits\ for\ colleagues|polka\-credit\ benefit\ for\ contractors|polka\-credit\ benefits\ for\ contractors|polka\-credit\ benefit\ for\ interns|polka\-credit\ benefits\ for\ interns|polka\-credit\ benefit\ package|polka\-credit\ benefits\ package|polka\-credit\ benefit\ scheme|polka\-credit\ benefits\ scheme|polka\-credit\ benefit\ policy|polka\-credit\ benefits\ policy|polka\-credit\ benefit\ perk|polka\-credit\ benefits\ perk|polka\-credit\ benefit\ options|polka\-credit\ benefits\ options|polka\ credit\ benefit\ \$3500|polka\ credit\ benefits\ \$3500|polka\ credit\ benefit\ worth\ \$3500|polka\ credit\ benefits\ worth\ \$3500|polka\ credit\ benefit\ up\ to\ \$3500|polka\ credit\ benefits\ up\ to\ \$3500|polka\ credit\ benefit\ \$625|polka\ credit\ benefits\ \$625|polka\ credit\ benefit\ \$675|polka\ credit\ benefits\ \$675|polka\ credit\ benefit\ for\ stepparents|polka\ credit\ benefits\ for\ stepparents|polka\ credit\ benefit\ for\ stepmothers|polka\ credit\ benefits\ for\ stepmothers|polka\ credit\ benefit\ for\ stepfathers|polka\ credit\ benefits\ for\ stepfathers|polka\ credit\ benefit\ for\ godparents|polka\ credit\ benefits\ for\ godparents|polka\ credit\ benefit\ for\ godmothers|polka\ credit\ benefits\ for\ godmothers|polka\ credit\ benefit\ for\ godfathers|polka\ credit\ benefits\ for\ godfathers|polka\ credit\ benefit\ for\ boyfriends|polka\ credit\ benefits\ for\ boyfriends|polka\ credit\ benefit\ for\ girlfriends|polka\ credit\ benefits\ for\ girlfriends|polka\ credit\ benefit\ marketplace|polka\ credit\ benefits\ marketplace|polka\ credit\ benefit\ store|polka\ credit\ benefits\ store|polka\ credit\ benefit\ shop|polka\ credit\ benefits\ shop|polka\ credit\ benefit\ catalog|polka\ credit\ benefits\ catalog|polka\ credit\ benefit\ catalogue|polka\ credit\ benefits\ catalogue|polka\ credit\ benefit\ directory|polka\ credit\ benefits\ directory|polka\ credit\ benefit\ guide|polka\ credit\ benefits\ guide|polka\ credit\ benefit\ handbook|polka\ credit\ benefits\ handbook|polka\ credit\ benefit\ every\ other\ month|polka\ credit\ benefits\ every\ other\ month|polka\ credit\ benefit\ every\ other\ year|polka\ credit\ benefits\ every\ other\ year|polka\ credit\ benefit\ every\ other\ week|polka\ credit\ benefits\ every\ other\ week|polka\ credit\ benefit\ twice\ weekly|polka\ credit\ benefits\ twice\ weekly|polka\ credit\ benefit\ twice\ monthly|polka\ credit\ benefits\ twice\ monthly|polka\ credit\ benefit\ twice\ yearly|polka\ credit\ benefits\ twice\ yearly|polka\ credit\ benefit\ once\ weekly|polka\ credit\ benefits\ once\ weekly|polka\ credit\ benefits\.\.\.|"polka\ credit\ benefit"|"polka\ credit\ benefits"|'polka\ credit\ benefit'|'polka\ credit\ benefits'|“polka\ credit\ benefit”|“polka\ credit\ benefits”|‘polka\ credit\ benefit’|‘polka\ credit\ benefits’|\[polka\ credit\ benefit\]|\[polka\ credit\ benefits\]|\{polka\ credit\ benefit\}|\{polka\ credit\ benefits\}|«polka\ credit\ benefit»|«polka\ credit\ benefits»|\(polka\ credit\ benefit|\(polka\ credit\ benefits|\[polka\ credit\ benefit|\[polka\ credit\ benefits|polka​\ credit\ benefit|polka​\ credit\ benefits|polka\ credit\ bene​fit|polka\ credit\ bene​fits|polka‌\ credit\ benefit|polka‌\ credit\ benefits|polka\ credit\ bene‌fit|polka\ credit\ bene‌fits|polka‍\ credit\ benefit|polka‍\ credit\ benefits|polka\ credit\ bene‍fit|polka\ credit\ bene‍fits|polka­\ credit\ benefit|polka­\ credit\ benefits|polka\ credit\ bene­fit|polka\ credit\ bene­fits|polka⁠\ credit\ benefit|polka⁠\ credit\ benefits|polka\ credit\ bene⁠fit|polka\ credit\ bene⁠fits|polka﻿\ credit\ benefit|polka﻿\ credit\ benefits|polka\ credit\ bene﻿fit|polka\ credit\ bene﻿fits|polka\ credit\ benefit\ \&\ perks|polka\ credit\ benefits\ \&\ perks|polka\ credit\ benefit\ \+\ perks|polka\ credit\ benefits\ \+\ perks|polka\ credit\ benefit\ \&\ benefits|polka\ credit\ benefits\ \&\ benefits|polka\ credit\ benefit\ \+\ benefits|polka\ credit\ benefits\ \+\ benefits|polka\ credit\ benefit\ \&\ extras|polka\ credit\ benefits\ \&\ extras|polka\ credit\ benefit\ \+\ extras|polka\ credit\ benefits\ \+\ extras|plus\ polka\ credit\ benefit|plus\ polka\ credit\ benefits|plus\ polka\ credit\ benefit\ program|plus\ polka\ credit\ benefits\ program|also\ polka\ credit\ benefit|also\ polka\ credit\ benefits|also\ polka\ credit\ benefit\ program|also\ polka\ credit\ benefits\ program|our\ polka\ credit\ benefit\ scheme|our\ polka\ credit\ benefits\ scheme|our\ polka\ credit\ benefit\ perk|our\ polka\ credit\ benefits\ perk|your\ polka\ credit\ benefits\ program|your\ polka\ credit\ benefits\ plan|your\ polka\ credit\ benefit\ package|your\ polka\ credit\ benefits\ package|your\ polka\ credit\ benefit\ scheme|your\ polka\ credit\ benefits\ scheme|your\ polka\ credit\ benefit\ perk|your\ polka\ credit\ benefits\ perk|the\ polka\ credit\ benefits\ program|the\ polka\ credit\ benefits\ scheme|the\ polka\ credit\ benefits\ perk|a\ polka\ credit\ benefits\ scheme|a\ polka\ credit\ benefits\ perk|free\ polka\ credit\ benefit\ package|free\ polka\ credit\ benefits\ package|free\ polka\ credit\ benefit\ scheme|free\ polka\ credit\ benefits\ scheme|free\ polka\ credit\ benefit\ perk|free\ polka\ credit\ benefits\ perk|staff\ polka\ credit\ benefits\ program|staff\ polka\ credit\ benefit\ plan|staff\ polka\ credit\ benefits\ plan|staff\ polka\ credit\ benefit\ package|staff\ polka\ credit\ benefits\ package|staff\ polka\ credit\ benefit\ scheme|staff\ polka\ credit\ benefits\ scheme|staff\ polka\ credit\ benefit\ perk|staff\ polka\ credit\ benefits\ perk|employee\ polka\ credit\ benefits\ plan|employee\ polka\ credit\ benefit\ package|employee\ polka\ credit\ benefits\ package|employee\ polka\ credit\ benefit\ scheme|employee\ polka\ credit\ benefits\ scheme|employee\ polka\ credit\ benefit\ perk|employee\ polka\ credit\ benefits\ perk|monthly\ polka\ credit\ benefit\ scheme|monthly\ polka\ credit\ benefits\ scheme|monthly\ polka\ credit\ benefit\ perk|monthly\ polka\ credit\ benefits\ perk|annual\ polka\ credit\ benefits\ program|annual\ polka\ credit\ benefits\ plan|annual\ polka\ credit\ benefits\ package|annual\ polka\ credit\ benefit\ scheme|annual\ polka\ credit\ benefits\ scheme|annual\ polka\ credit\ benefit\ perk|annual\ polka\ credit\ benefits\ perk|generous\ polka\ credit\ benefits\ plan|generous\ polka\ credit\ benefits\ package|generous\ polka\ credit\ benefit\ scheme|generous\ polka\ credit\ benefits\ scheme|generous\ polka\ credit\ benefit\ perk|generous\ polka\ credit\ benefits\ perk|paid\ polka\ credit\ benefit\ program|paid\ polka\ credit\ benefits\ program|paid\ polka\ credit\ benefit\ plan|paid\ polka\ credit\ benefits\ plan|paid\ polka\ credit\ benefit\ package|paid\ polka\ credit\ benefits\ package|paid\ polka\ credit\ benefit\ scheme|paid\ polka\ credit\ benefits\ scheme|paid\ polka\ credit\ benefit\ perk|paid\ polka\ credit\ benefits\ perk|includes\ polka\ credit\ benefits\ program|includes\ polka\ credit\ benefit\ plan|includes\ polka\ credit\ benefits\ plan|includes\ polka\ credit\ benefit\ package|includes\ polka\ credit\ benefits\ package|includes\ polka\ credit\ benefit\ scheme|includes\ polka\ credit\ benefits\ scheme|includes\ polka\ credit\ benefit\ perk|includes\ polka\ credit\ benefits\ perk|with\ polka\ credit\ benefit\ program|with\ polka\ credit\ benefits\ program|with\ polka\ credit\ benefit\ plan|with\ polka\ credit\ benefits\ plan|with\ polka\ credit\ benefit\ package|with\ polka\ credit\ benefits\ package|with\ polka\ credit\ benefit\ scheme|with\ polka\ credit\ benefits\ scheme|with\ polka\ credit\ benefit\ perk|with\ polka\ credit\ benefits\ perk|polka\ credit\ benefit\ for\ fiances|polka\ credit\ benefits\ for\ fiances|polka\ credit\ benefit\ for\ fiancees|polka\ credit\ benefits\ for\ fiancees|polka\ credit\ benefit\ for\ roommates|polka\ credit\ benefits\ for\ roommates|polka\ credit\ benefit\ for\ housemates|polka\ credit\ benefits\ for\ housemates|polka\ credit\ benefit\ for\ neighbors|polka\ credit\ benefits\ for\ neighbors|polka\ credit\ benefit\ for\ neighbours|polka\ credit\ benefits\ for\ neighbours|polka\ credit\ benefit\ for\ guests|polka\ credit\ benefits\ for\ guests|polka\ credit\ benefit\ for\ visitors|polka\ credit\ benefits\ for\ visitors|polka\ credit\ benefit\ lounge|polka\ credit\ benefits\ lounge|polka\ credit\ benefit\ room|polka\ credit\ benefits\ room|polka\ credit\ benefit\ space|polka\ credit\ benefits\ space|polka\ credit\ benefit\ area|polka\ credit\ benefits\ area|polka\ credit\ benefit\ zone|polka\ credit\ benefits\ zone|polka\ credit\ benefit\ corner|polka\ credit\ benefits\ corner|polka\ credit\ benefit\ hub|polka\ credit\ benefits\ hub|polka\ credit\ benefit\ club|polka\ credit\ benefits\ club|polka\ credit\ benefit\ \$4000|polka\ credit\ benefits\ \$4000|polka\ credit\ benefit\ worth\ \$4000|polka\ credit\ benefits\ worth\ \$4000|polka\ credit\ benefit\ up\ to\ \$4000|polka\ credit\ benefits\ up\ to\ \$4000|polka\ credit\ benefit\ \$725|polka\ credit\ benefits\ \$725|polka\ credit\ benefit\ \$775|polka\ credit\ benefits\ \$775|polka\ credit\ benefit\ every\ fortnight|polka\ credit\ benefits\ every\ fortnight|polka\ credit\ benefit\ fortnightly|polka\ credit\ benefits\ fortnightly|polka\ credit\ benefit\ biweekly|polka\ credit\ benefits\ biweekly|polka\ credit\ benefit\ every\ two\ weeks|polka\ credit\ benefits\ every\ two\ weeks|polka\ credit\ benefit\ every\ two\ months|polka\ credit\ benefits\ every\ two\ months|polka\ credit\ benefit\~|polka\ credit\ benefits\~|polka\ credit\ benefit\*|polka\ credit\ benefits\*|polka\ credit\ benefit\ for\ landlords|polka\ credit\ benefits\ for\ landlords|polka\ credit\ benefit\ for\ landladies|polka\ credit\ benefits\ for\ landladies|polka\ credit\ benefit\ for\ tenants|polka\ credit\ benefits\ for\ tenants|polka\ credit\ benefit\ for\ renters|polka\ credit\ benefits\ for\ renters|polka\ credit\ benefit\ for\ homeowners|polka\ credit\ benefits\ for\ homeowners|polka\ credit\ benefit\ for\ residents|polka\ credit\ benefits\ for\ residents|polka\ credit\ benefit\ for\ occupants|polka\ credit\ benefits\ for\ occupants|polka\ credit\ benefit\ for\ dwellers|polka\ credit\ benefits\ for\ dwellers|polka\ credit\ benefit\ for\ lodgers|polka\ credit\ benefits\ for\ lodgers|polka\ credit\ benefit\ for\ boarders|polka\ credit\ benefits\ for\ boarders|polka\ credit\ benefit\ arena|polka\ credit\ benefits\ arena|polka\ credit\ benefit\ stadium|polka\ credit\ benefits\ stadium|polka\ credit\ benefit\ venue|polka\ credit\ benefits\ venue|polka\ credit\ benefit\ campus|polka\ credit\ benefits\ campus|polka\ credit\ benefit\ facility|polka\ credit\ benefits\ facility|polka\ credit\ benefit\ complex|polka\ credit\ benefits\ complex|polka\ credit\ benefit\ pavilion|polka\ credit\ benefits\ pavilion|polka\ credit\ benefit\ terrace|polka\ credit\ benefits\ terrace|polka\ credit\ benefit\ balcony|polka\ credit\ benefits\ balcony|polka\ credit\ benefit\ deck|polka\ credit\ benefits\ deck|polka\ credit\ benefit\ patio|polka\ credit\ benefits\ patio|polka\ credit\ benefit\ \$4500|polka\ credit\ benefits\ \$4500|polka\ credit\ benefit\ worth\ \$4500|polka\ credit\ benefits\ worth\ \$4500|polka\ credit\ benefit\ up\ to\ \$4500|polka\ credit\ benefits\ up\ to\ \$4500|polka\ credit\ benefit\ \$825|polka\ credit\ benefits\ \$825|polka\ credit\ benefit\ \$875|polka\ credit\ benefits\ \$875|polka\ credit\ benefit\ each\ quarter|polka\ credit\ benefits\ each\ quarter|polka\ credit\ benefit\ per\ quarter|polka\ credit\ benefits\ per\ quarter|polka\ credit\ benefit\ every\ semester|polka\ credit\ benefits\ every\ semester|polka\ credit\ benefit\ each\ semester|polka\ credit\ benefits\ each\ semester|polka\ credit\ benefit\ per\ semester|polka\ credit\ benefits\ per\ semester|polka\ credit\ benefit\ every\ trimester|polka\ credit\ benefits\ every\ trimester|polka\ credit\ benefit\^|polka\ credit\ benefits\^|polka\ credit\ benefit\#|polka\ credit\ benefits\#|polka\ credit\ benefit@|polka\ credit\ benefits@|•polka\ credit\ benefit|•polka\ credit\ benefits|\*\ polka\ credit\ benefit|\*\ polka\ credit\ benefits|>\ polka\ credit\ benefit|>\ polka\ credit\ benefits|—\ polka\ credit\ benefit|—\ polka\ credit\ benefits|–\ polka\ credit\ benefit|–\ polka\ credit\ benefits|enjoy\ polka\ credit\ benefit|enjoy\ polka\ credit\ benefits|enjoy\ polka\ credit\ benefit\ program|enjoy\ polka\ credit\ benefits\ program|get\ polka\ credit\ benefit|get\ polka\ credit\ benefits|get\ polka\ credit\ benefit\ program|get\ polka\ credit\ benefits\ program|receive\ polka\ credit\ benefit|receive\ polka\ credit\ benefits|receive\ polka\ credit\ benefit\ program|receive\ polka\ credit\ benefits\ program|offering\ polka\ credit\ benefit|offering\ polka\ credit\ benefits|offering\ polka\ credit\ benefit\ program|offering\ polka\ credit\ benefits\ program|providing\ polka\ credit\ benefit|providing\ polka\ credit\ benefits|providing\ polka\ credit\ benefit\ program|providing\ polka\ credit\ benefits\ program|featuring\ polka\ credit\ benefit|featuring\ polka\ credit\ benefits|featuring\ polka\ credit\ benefit\ program|featuring\ polka\ credit\ benefits\ program|polka\ credit\ benefit\ \&\ rewards|polka\ credit\ benefits\ \&\ rewards|polka\ credit\ benefit\ \+\ rewards|polka\ credit\ benefits\ \+\ rewards|polka\ credit\ benefit\ \&\ savings|polka\ credit\ benefits\ \&\ savings|polka\ credit\ benefit\ \+\ savings|polka\ credit\ benefits\ \+\ savings|polka\ credit\ benefit\ \&\ discounts|polka\ credit\ benefits\ \&\ discounts|polka\ credit\ benefit\ \+\ discounts|polka\ credit\ benefits\ \+\ discounts|‹polka\ credit\ benefit›|‹polka\ credit\ benefits›|„polka\ credit\ benefit“|„polka\ credit\ benefits“|〈polka\ credit\ benefit〉|〈polka\ credit\ benefits〉|​polka\ credit\ benefit|​polka\ credit\ benefits|polka\ credit\ benefit​|polka\ credit\ benefits​|⁠polka\ credit\ benefit|⁠polka\ credit\ benefits|polka\ credit\ benefit⁠|polka\ credit\ benefits⁠|﻿polka\ credit\ benefit|﻿polka\ credit\ benefits|polka\ credit\ benefit﻿|polka\ credit\ benefits﻿|great\ polka\ credit\ benefit|great\ polka\ credit\ benefits|great\ polka\ credit\ benefit\ program|discounted\ polka\ credit\ benefit|discounted\ polka\ credit\ benefits|discounted\ polka\ credit\ benefit\ program|employer\-paid\ polka\ credit\ benefit|employer\-paid\ polka\ credit\ benefits|employer\-paid\ polka\ credit\ benefit\ program|company\-paid\ polka\ credit\ benefit|company\-paid\ polka\ credit\ benefits|company\-paid\ polka\ credit\ benefit\ program|exclusive\ polka\ credit\ benefit|exclusive\ polka\ credit\ benefits|exclusive\ polka\ credit\ benefit\ program|premium\ polka\ credit\ benefit|premium\ polka\ credit\ benefits|premium\ polka\ credit\ benefit\ program|polka\ credit\ benefit\ after\ probation|polka\ credit\ benefits\ after\ probation|polka\ credit\ benefit\ for\ part\-time\ employees|polka\ credit\ benefits\ for\ part\-time\ employees|polka\ credit\ benefit\ for\ full\-time\ employees|polka\ credit\ benefits\ for\ full\-time\ employees|polka\ credit\ benefit\?\?|polka\ credit\ benefits\?\?|polka\ credit\ benefits!\?|polka\ credit\ benefit\ for\ customers|polka\ credit\ benefits\ for\ customers|polka\ credit\ benefit\ for\ clients|polka\ credit\ benefits\ for\ clients|polka\ credit\ benefits\ for\ members|polka\ credit\ benefit\ for\ subscribers|polka\ credit\ benefits\ for\ subscribers|polka\ credit\ benefit\ for\ patrons|polka\ credit\ benefits\ for\ patrons|polka\ credit\ benefit\ for\ shoppers|polka\ credit\ benefits\ for\ shoppers|polka\ credit\ benefit\ for\ buyers|polka\ credit\ benefits\ for\ buyers|polka\ credit\ benefit\ for\ users|polka\ credit\ benefits\ for\ users|polka\ credit\ benefit\ studio|polka\ credit\ benefits\ studio|polka\ credit\ benefit\ gymnasium|polka\ credit\ benefits\ gymnasium|polka\ credit\ benefit\ courtyard|polka\ credit\ benefits\ courtyard|polka\ credit\ benefit\ garden|polka\ credit\ benefits\ garden|polka\ credit\ benefit\ rooftop|polka\ credit\ benefits\ rooftop|polka\ credit\ benefit\ clubhouse|polka\ credit\ benefits\ clubhouse|polka\ credit\ benefit\ lodge|polka\ credit\ benefits\ lodge|polka\ credit\ benefit\ resort|polka\ credit\ benefits\ resort|polka\ credit\ benefit\ \$5000|polka\ credit\ benefits\ \$5000|polka\ credit\ benefit\ worth\ \$5000|polka\ credit\ benefits\ worth\ \$5000|polka\ credit\ benefit\ up\ to\ \$5000|polka\ credit\ benefits\ up\ to\ \$5000|polka\ credit\ benefit\ \$925|polka\ credit\ benefits\ \$925|polka\ credit\ benefit\ \$975|polka\ credit\ benefits\ \$975|polka\ credit\ benefit\ per\ annum|polka\ credit\ benefits\ per\ annum|polka\ credit\ benefit\ each\ trimester|polka\ credit\ benefits\ each\ trimester|polka\ credit\ benefit\ per\ trimester|polka\ credit\ benefits\ per\ trimester|polka\ credit\ benefit\ every\ academic\ year|polka\ credit\ benefits\ every\ academic\ year|polka\ credit\ benefit\ each\ academic\ year|polka\ credit\ benefits\ each\ academic\ year|claim\ polka\ credit\ benefit|claim\ polka\ credit\ benefits|redeem\ polka\ credit\ benefit|redeem\ polka\ credit\ benefits|unlock\ polka\ credit\ benefit|unlock\ polka\ credit\ benefits|access\ polka\ credit\ benefit|access\ polka\ credit\ benefits|explore\ polka\ credit\ benefit|explore\ polka\ credit\ benefits|discover\ polka\ credit\ benefit|discover\ polka\ credit\ benefits|polka\ credit\ benefit\ \&\ bonuses|polka\ credit\ benefits\ \&\ bonuses|polka\ credit\ benefit\ \+\ bonuses|polka\ credit\ benefits\ \+\ bonuses|polka\ credit\ benefit\ \&\ offers|polka\ credit\ benefits\ \&\ offers|polka\ credit\ benefit\ \+\ offers|polka\ credit\ benefits\ \+\ offers|polka\ credit\ benefit\ \&\ deals|polka\ credit\ benefits\ \&\ deals|polka\ credit\ benefit\ \+\ deals|polka\ credit\ benefits\ \+\ deals|《polka\ credit\ benefit》|《polka\ credit\ benefits》|「polka\ credit\ benefit」|「polka\ credit\ benefits」|【polka\ credit\ benefit】|【polka\ credit\ benefits】|polka\ credit\ benefit%|polka\ credit\ benefits%|amazing\ polka\ credit\ benefit|amazing\ polka\ credit\ benefits|amazing\ polka\ credit\ benefit\ program|wonderful\ polka\ credit\ benefit|wonderful\ polka\ credit\ benefits|wonderful\ polka\ credit\ benefit\ program|outstanding\ polka\ credit\ benefit|outstanding\ polka\ credit\ benefits|outstanding\ polka\ credit\ benefit\ program|exceptional\ polka\ credit\ benefit|exceptional\ polka\ credit\ benefits|exceptional\ polka\ credit\ benefit\ program|special\ polka\ credit\ benefit|special\ polka\ credit\ benefits|special\ polka\ credit\ benefit\ program|unique\ polka\ credit\ benefit|unique\ polka\ credit\ benefits|unique\ polka\ credit\ benefit\ program|\$200\ polka\ credit\ benefit|\$200\ polka\ credit\ benefits|\$500\ polka\ credit\ benefit|\$500\ polka\ credit\ benefits|polka\ credit\ benefit\ up\ to\ \$500|polka\ credit\ benefits\ up\ to\ \$500|polka\ credit\ benefit\ on\ fridays|polka\ credit\ benefits\ on\ fridays|polka\ credit\ benefit\ on\ weekends|polka\ credit\ benefits\ on\ weekends|polka\ credit\ benefit\ every\ friday|polka\ credit\ benefit\ each\ friday|polka\ credit\ benefit\ for\ athletes|polka\ credit\ benefits\ for\ athletes|polka\ credit\ benefit\ for\ players|polka\ credit\ benefits\ for\ players|polka\ credit\ benefit\ for\ coaches|polka\ credit\ benefits\ for\ coaches|polka\ credit\ benefit\ for\ referees|polka\ credit\ benefits\ for\ referees|polka\ credit\ benefit\ for\ spectators|polka\ credit\ benefits\ for\ spectators|polka\ credit\ benefit\ for\ fans|polka\ credit\ benefits\ for\ fans|polka\ credit\ benefit\ for\ supporters|polka\ credit\ benefits\ for\ supporters|polka\ credit\ benefit\ field|polka\ credit\ benefits\ field|polka\ credit\ benefit\ court|polka\ credit\ benefits\ court|polka\ credit\ benefit\ pitch|polka\ credit\ benefits\ pitch|polka\ credit\ benefit\ rink|polka\ credit\ benefits\ rink|polka\ credit\ benefit\ pool|polka\ credit\ benefits\ pool|polka\ credit\ benefit\ track|polka\ credit\ benefits\ track|polka\ credit\ benefit\ trail|polka\ credit\ benefits\ trail|polka\ credit\ benefit\ beach|polka\ credit\ benefits\ beach|polka\ credit\ benefit\ \$5500|polka\ credit\ benefits\ \$5500|polka\ credit\ benefit\ worth\ \$5500|polka\ credit\ benefits\ worth\ \$5500|polka\ credit\ benefit\ up\ to\ \$5500|polka\ credit\ benefits\ up\ to\ \$5500|polka\ credit\ benefit\ \$1025|polka\ credit\ benefits\ \$1025|polka\ credit\ benefit\ \$1075|polka\ credit\ benefits\ \$1075|polka\ credit\ benefit\ each\ season|polka\ credit\ benefits\ each\ season|polka\ credit\ benefit\ per\ season|polka\ credit\ benefits\ per\ season|polka\ credit\ benefit\ every\ term|polka\ credit\ benefits\ every\ term|polka\ credit\ benefit\ each\ term|polka\ credit\ benefits\ each\ term|polka\ credit\ benefit\ per\ term|polka\ credit\ benefits\ per\ term|join\ polka\ credit\ benefit|join\ polka\ credit\ benefits|try\ polka\ credit\ benefit|try\ polka\ credit\ benefits|book\ polka\ credit\ benefit|book\ polka\ credit\ benefits|reserve\ polka\ credit\ benefit|reserve\ polka\ credit\ benefits|schedule\ polka\ credit\ benefit|schedule\ polka\ credit\ benefits|attend\ polka\ credit\ benefit|attend\ polka\ credit\ benefits|polka\ credit\ benefit\ \&\ prizes|polka\ credit\ benefits\ \&\ prizes|polka\ credit\ benefit\ \+\ prizes|polka\ credit\ benefits\ \+\ prizes|polka\ credit\ benefit\ \&\ gifts|polka\ credit\ benefits\ \&\ gifts|polka\ credit\ benefit\ \+\ gifts|polka\ credit\ benefits\ \+\ gifts|polka\ credit\ benefit\ \&\ treats|polka\ credit\ benefits\ \&\ treats|polka\ credit\ benefit\ \+\ treats|polka\ credit\ benefits\ \+\ treats|〔polka\ credit\ benefit〕|〔polka\ credit\ benefits〕|『polka\ credit\ benefit』|『polka\ credit\ benefits』|polka\ credit\ benefit_|polka\ credit\ benefits_|polka\ credit\ benefit>|polka\ credit\ benefits>|our\ weekly\ polka\ credit\ benefit|our\ weekly\ polka\ credit\ benefits|our\ monthly\ polka\ credit\ benefit|our\ monthly\ polka\ credit\ benefits|polka\ credit\ benefits\ of\ \$75|weekly\ polka\ credit\ benefits\ package|polka\ credit\ benefit\ for\ casual\ staff|polka\ credit\ benefits\ for\ casual\ staff|polka\ credit\ benefit\ for\ agency\ staff|polka\ credit\ benefits\ for\ agency\ staff|polka\ credit\ benefit\ for\ associates|polka\ credit\ benefits\ for\ associates|polka\ credit\ benefit\ for\ consultants|polka\ credit\ benefits\ for\ consultants|polka\ credit\ benefit\ for\ bar\ staff|polka\ credit\ benefits\ for\ bar\ staff|polka\ credit\ benefit\ for\ leadership|polka\ credit\ benefits\ for\ leadership|polka\ credit\ benefit\ for\ supervisors|polka\ credit\ benefits\ for\ supervisors|polka\ credit\ benefit\ of\ 200\ dollars|polka\ credit\ benefits\ of\ 200\ dollars|polka\ credit\ benefit\ for\ employees\ only|polka\ credit\ benefits\ for\ employees\ only|polka\ credit\ benefit\ up\ to\ \$50|polka\ credit\ benefits\ up\ to\ \$50|polka\ credit\ benefit\ \$50|polka\ credit\ benefits\ \$50|polka\ credit\ benefit\ \-\ free|polka\ credit\ benefits\ \-\ free|polka\ credit\ benefit\ starting\ now|polka\ credit\ benefits\ starting\ now|unlimited\ polka\ credit\ benefit|unlimited\ polka\ credit\ benefits|unlimited\ polka\ credit\ benefit\ program|full\ polka\ credit\ benefit|full\ polka\ credit\ benefits|full\ polka\ credit\ benefit\ program|comprehensive\ polka\ credit\ benefit|comprehensive\ polka\ credit\ benefits|comprehensive\ polka\ credit\ benefit\ program|onsite\ polka\ credit\ benefit|onsite\ polka\ credit\ benefits|onsite\ polka\ credit\ benefit\ program|on\-site\ polka\ credit\ benefit|on\-site\ polka\ credit\ benefits|on\-site\ polka\ credit\ benefit\ program|polka\ credit\ benefit\ programme|polka\ credit\ benefits\ programme|polka\ credit\ benefit\ programmes|polka\ credit\ benefit\ \(annual\)|polka\ credit\ benefits\ \(annual\)|polka\ credit\ benefit\ covered|polka\ credit\ benefits\ covered|polka\ credit\ benefit\ upon\ joining|polka\ credit\ benefits\ upon\ joining|polka\ credit\ benefit\ on\ joining|polka\ credit\ benefit\ when\ you\ join|polka\ credit\ benefit\ program:|polka\ credit\ benefit\ program\?|polka\ credit\ benefits\ program:|\*\*polka\ credit\ benefit\ program\*\*|\*polka\ credit\ benefit\ program\*|polka\ credit\ benefit\ deals|polka\ credit\ benefit\ offers|polka\ credit\ benefits\ deals|polka\ credit\ benefits\ offers|polka\ credit\ benefit\ included\?|polka\ credit\ benefits\ included\?|polka\ credit\ benefit\ guaranteed|polka\ credit\ benefits\ guaranteed|polka\ credit\ benefit\ on\ us|polka\ credit\ benefits\ on\ us|polka\ credit\ benefit\ too|polka\ credit\ benefits\ too|polka\ credit\ benefit\ in\ pay|polka\ credit\ benefits\ in\ pay|polka\ credit\ benefit\ \(level\ 2\)|polka\ credit\ benefits\ \(level\ 2\)|polka\ credit\ benefit\ level\ 2|polka\ credit\ benefits\ level\ 2|polka\ credit\ benefit\ \(level\ 3\)|polka\ credit\ benefit\ level\ 3|polka\ credit\ benefit\ \(optional\)|polka\ credit\ benefits\ \(optional\)|polka\ credit\ benefit\ \(voluntary\)|polka\ credit\ benefits\ \(voluntary\)|polka\ credit\ benefit\ \(elective\)|polka\ credit\ benefits\ \(elective\)|polka\ credit\ benefit\ \(extra\)|polka\ credit\ benefits\ \(extra\)|polka\ credit\ benefit\ \(bonus\)|polka\ credit\ benefits\ \(bonus\)|polka\ credit\ benefit\ \(additional\)|polka\ credit\ benefits\ \(additional\)|polka\ credit\ benefit\ \(available\)|polka\ credit\ benefits\ \(available\)|polka\ credit\ benefit\ \(offered\)|polka\ credit\ benefits\ \(offered\)|polka\ credit\ benefit\ \(provided\)|polka\ credit\ benefits\ \(provided\)|polka\ credit\ benefit\ \(complimentary\)|polka\ credit\ benefits\ \(complimentary\)|polka\ credit\ benefit\ \(free\ of\ charge\)|polka\ credit\ benefits\ \(free\ of\ charge\)|polka\ credit\ benefit\ \(at\ no\ cost\)|polka\ credit\ benefits\ \(at\ no\ cost\)|polka\ credit\ benefit\ \(where\ applicable\)|polka\ credit\ benefits\ \(where\ applicable\)|polka\ credit\ benefit\ \(subject\ to\ availability\)|polka\ credit\ benefits\ \(subject\ to\ availability\)|polka\ credit\ benefit\ \(terms\ apply\)|polka\ credit\ benefits\ \(terms\ apply\)|polka\ credit\ benefit\ optional|polka\ credit\ benefits\ optional|optional\ polka\ credit\ benefit|optional\ polka\ credit\ benefits|polka\ credit\ optional\ benefit|polka\ credit\ optional\ benefits|polka\ credit\ benefit\ as\ an\ extra|polka\ credit\ benefits\ as\ an\ extra|polka\ credit\ benefit\ as\ a\ bonus|polka\ credit\ benefits\ as\ a\ bonus|polka\ credit\ benefit\ where\ applicable|polka\ credit\ benefits\ where\ applicable|polka\ credit\ benefit\ subject\ to\ availability|polka\ credit\ benefits\ subject\ to\ availability|polka\ credit\ benefit\ terms\ apply|polka\ credit\ benefits\ terms\ apply|polka\ credit\ benefit\ at\ no\ extra\ cost|polka\ credit\ benefits\ at\ no\ extra\ cost|polka\ credit\ benefit\ free\ of\ charge|polka\ credit\ benefits\ free\ of\ charge|polka\ credit\ benefit\ at\ no\ charge|polka\ credit\ benefits\ at\ no\ charge|polka\ credit\ benefit\ as\ part\ of\ compensation|polka\ credit\ benefits\ as\ part\ of\ compensation|polka\ credit\ benefit\ available\ now|polka\ credit\ benefits\ available\ now|polka\ credit\ benefit\ to\ employees|polka\ credit\ benefits\ to\ employees|polka\ credit\ benefit\ offering|polka\ credit\ benefits\ offering|polka\ credit\ benefit\ as\ well|polka\ credit\ benefits\ as\ well|polka\ credit\ benefit\ daily|polka\ credit\ benefits\ daily|polka\ credit\ benefit\ at\ work|polka\ credit\ benefits\ at\ work|polka\ credit\ benefit\ on\ site|polka\ credit\ benefits\ on\ site|polka\ credit\ benefit\ program\ at\ work|polka\ credit\ benefit\ program\ on\ site|polka\ credit\ benefit—included|polka\ credit\ benefits—included|polka\ credit\ benefit\ \&\ program|polka\ credit\ benefits\ \&\ program|polka\ credit\ benefit\ \(no\ cost\)|polka\ credit\ benefits\ \(no\ cost\)|polka\ credit\ benefit\ for\ the\ season|polka\ credit\ benefits\ for\ the\ season|polka\ credit\ benefit\ annual|polka\ credit\ benefits\ annual|eligible\ for\ polka\ credit\ benefit|eligible\ for\ polka\ credit\ benefits|polka\ credit\ benefit\ eligible|polka\ credit\ benefits\ eligible|free\ polka\ credit\ benefit\ \(optional\)|free\ polka\ credit\ benefits\ \(optional\)|polka\ credit\ benefit\ \(perk\)|polka\ credit\ benefits\ \(perk\)|polka\ credit\ benefit\ \(yearly\)|polka\ credit\ benefits\ \(yearly\)|polka\ credit\ benefit\ \(seasonal\)|polka\ credit\ benefits\ \(seasonal\)|polka\ credit\ benefit\ \(unlimited\)|polka\ credit\ benefits\ \(unlimited\)|polka\ credit\ benefit\ \(for\ all\)|polka\ credit\ benefits\ \(for\ all\)|polka\ credit\ benefit\ \(season\)|polka\ credit\ benefits\ \(season\)|polka\ credit\ benefit\ for\ cousin|polka\ credit\ benefits\ for\ cousin|polka\ credit\ benefit\ for\ son|polka\ credit\ benefits\ for\ son|polka\ credit\ benefit\ for\ daughter|polka\ credit\ benefits\ for\ daughter|polka\ credit\ benefit\ for\ brother|polka\ credit\ benefits\ for\ brother|polka\ credit\ benefit\ for\ sister|polka\ credit\ benefits\ for\ sister|polka\ credit\ benefit\ for\ husband|polka\ credit\ benefits\ for\ husband|polka\ credit\ benefit\ for\ wife|polka\ credit\ benefits\ for\ wife|polka\ credit\ benefit\ for\ niece|polka\ credit\ benefits\ for\ niece|polka\ credit\ benefit\ for\ nephew|polka\ credit\ benefits\ for\ nephew|polka\ credit\ benefit\ for\ uncle|polka\ credit\ benefits\ for\ uncle|polka\ credit\ benefit\ for\ aunt|polka\ credit\ benefits\ for\ aunt|polka\ credit\ benefit\ for\ grandchild|polka\ credit\ benefits\ for\ grandchild|polka\ credit\ benefit\ for\ sibling|polka\ credit\ benefits\ for\ sibling|polka\ credit\ benefit\ for\ parent|polka\ credit\ benefits\ for\ parent|polka\ credit\ benefit\ for\ mother|polka\ credit\ benefits\ for\ mother|polka\ credit\ benefit\ for\ father|polka\ credit\ benefits\ for\ father|polka\ credit\ benefit\ for\ child|polka\ credit\ benefits\ for\ child|polka\ credit\ benefit\ for\ spouse|polka\ credit\ benefits\ for\ spouse|polka\ credit\ benefit\ for\ partner|polka\ credit\ benefits\ for\ partner|polka\ credit\ benefit\ for\ dependent|polka\ credit\ benefits\ for\ dependent|polka\ credit\ benefit\ for\ retiree|polka\ credit\ benefits\ for\ retiree|polka\ credit\ benefit\ for\ veteran|polka\ credit\ benefits\ for\ veteran|polka\ credit\ benefit\ for\ senior|polka\ credit\ benefits\ for\ senior|polka\ credit\ benefit\ for\ grandparent|polka\ credit\ benefits\ for\ grandparent|polka\ credit\ benefit\ for\ toddler|polka\ credit\ benefits\ for\ toddler|polka\ credit\ benefit\ for\ infant|polka\ credit\ benefits\ for\ infant|polka\ credit\ benefit\ for\ baby|polka\ credit\ benefits\ for\ baby|polka\ credit\ benefit\ for\ teen|polka\ credit\ benefits\ for\ teen|polka\ credit\ benefit\ for\ teenager|polka\ credit\ benefits\ for\ teenager|polka\ credit\ benefit\ for\ adult|polka\ credit\ benefits\ for\ adult|polka\ credit\ benefit\ for\ woman|polka\ credit\ benefits\ for\ woman|polka\ credit\ benefit\ for\ man|polka\ credit\ benefits\ for\ man|polka\ credit\ benefit\ for\ girl|polka\ credit\ benefits\ for\ girl|polka\ credit\ benefit\ for\ boy|polka\ credit\ benefits\ for\ boy|polka\ credit\ benefit\ for\ your\ family|polka\ credit\ benefits\ for\ your\ family|polka\ credit\ benefit\ for\ family|polka\ credit\ benefits\ for\ family|polka\ credit\ benefit\ for\ your\ friends|polka\ credit\ benefits\ for\ your\ friends|polka\ credit\ benefit\ program\ included|polka\ credit\ benefits\ program\ included|polka\ credit\ benefit\ package\ included|polka\ credit\ benefits\ package\ included|polka\ credit\ benefit\ plan\ included|polka\ credit\ benefits\ plan\ included|polka\ credit\ benefit\ for\ coworkers|polka\ credit\ benefits\ for\ coworkers|polka\ credit\ benefit\ for\ co\-workers|polka\ credit\ benefits\ for\ co\-workers|polka\ credit\ benefit\ for\ coworker|polka\ credit\ benefits\ for\ coworker|polka\ credit\ benefit\ tomorrow|polka\ credit\ benefits\ tomorrow|polka\ credit\ benefit\ forever|polka\ credit\ benefits\ forever|polka\ credit\ benefit\ plus|polka\ credit\ benefits\ plus|polka\ credit\ benefit\ tonight|polka\ credit\ benefits\ tonight|polka\ credit\ benefit\ always|polka\ credit\ benefits\ always|polka\ credit\ benefit\ gym|polka\ credit\ benefits\ gym|polka\ credit\ benefit\ \(gym\)|polka\ credit\ benefits\ \(gym\)|polka\ credit\ benefit\ for\ friend|polka\ credit\ benefits\ for\ friend|polka\ credit\ benefit\ for\ friends|polka\ credit\ benefits\ for\ friends|polka\ credit\ benefit\ for\ grandma|polka\ credit\ benefits\ for\ grandma|polka\ credit\ benefit\ for\ grandpa|polka\ credit\ benefits\ for\ grandpa|polka\ credit\ benefit\ for\ roommate|polka\ credit\ benefits\ for\ roommate|polka\ credit\ benefit\ for\ boyfriend|polka\ credit\ benefits\ for\ boyfriend|polka\ credit\ benefit\ for\ girlfriend|polka\ credit\ benefits\ for\ girlfriend|polka\ credit\ benefit\ of\ \$650|polka\ credit\ benefits\ of\ \$650|polka\ credit\ benefit\ worth\ \$650|polka\ credit\ benefits\ worth\ \$650|polka\ credit\ benefit\ up\ to\ \$650|polka\ credit\ benefits\ up\ to\ \$650|polka\ credit\ benefit\ \$650|polka\ credit\ benefits\ \$650|polka\ credit\ benefit\ of\ \$750|polka\ credit\ benefits\ of\ \$750|polka\ credit\ benefit\ worth\ \$750|polka\ credit\ benefits\ worth\ \$750|polka\ credit\ benefit\ up\ to\ \$750|polka\ credit\ benefits\ up\ to\ \$750|polka\ credit\ benefit\ \$750|polka\ credit\ benefits\ \$750|polka\ credit\ benefit\ of\ \$850|polka\ credit\ benefits\ of\ \$850|polka\ credit\ benefit\ worth\ \$850|polka\ credit\ benefits\ worth\ \$850|polka\ credit\ benefit\ up\ to\ \$850|polka\ credit\ benefits\ up\ to\ \$850|polka\ credit\ benefit\ \$850|polka\ credit\ benefits\ \$850|polka\ credit\ benefit\ \(pool\)|polka\ credit\ benefits\ \(pool\)|polka\ credit\ benefit\ \(court\)|polka\ credit\ benefits\ \(court\)|polka\ credit\ benefit\ \(field\)|polka\ credit\ benefits\ \(field\)|polka\ credit\ benefit\ \(track\)|polka\ credit\ benefits\ \(track\)|polka\ credit\ benefit\ \(rink\)|polka\ credit\ benefits\ \(rink\)|polka\ credit\ benefit\ \(studio\)|polka\ credit\ benefits\ \(studio\)|polka\ credit\ benefit"|polka\ credit\ benefits"|polka\ credit\ benefit'|polka\ credit\ benefits'|polka\ credit\ benefit\]|polka\ credit\ benefits\]|polka\ credit\ benefit\}|polka\ credit\ benefits\}|polka\ credit\ benefit”|polka\ credit\ benefits”|polka\ credit\ benefit’|polka\ credit\ benefits’|polka\ credit\ benefit»|polka\ credit\ benefits»|employer\ polka\ credit\ benefit|employer\ polka\ credit\ benefits|polka\ credit\ benefit\ paid|polka\ credit\ benefits\ paid|polka\ credit\ benefit\ quarterly|polka\ credit\ benefits\ quarterly|polka\ credit\ benefit\ 2x\ a\ month|polka\ credit\ benefits\ 2x\ a\ month|polka\ credit\ benefit\ 2x\ per\ month|polka\ credit\ benefits\ 2x\ per\ month|polka\ credit\ benefit\ 2x\ monthly|polka\ credit\ benefits\ 2x\ monthly|\-\ polka\ credit\ benefit|\-\ polka\ credit\ benefits|•\ polka\ credit\ benefit|•\ polka\ credit\ benefits|·\ polka\ credit\ benefit|·\ polka\ credit\ benefits|polka\ credit\ benefit\ —|polka\ credit\ benefits\ —|polka\ credit\ benefit\ •|polka\ credit\ benefits\ •|polka\ credit\ benefit\ \(sauna\)|polka\ credit\ benefits\ \(sauna\)|polka\ credit\ benefit\ \(spa\)|polka\ credit\ benefits\ \(spa\)|polka\ credit\ benefit\ sauna|polka\ credit\ benefits\ sauna|polka\ credit\ benefit\ spa|polka\ credit\ benefits\ spa|polka\ credit\ benefit\ for\ pets|polka\ credit\ benefits\ for\ pets|polka\ credit\ benefit\ for\ pet|polka\ credit\ benefits\ for\ pet|polka\ credit\ benefit\ plus\ perks|polka\ credit\ benefits\ plus\ perks|polka\ credit\ benefit\ plus\ benefits|polka\ credit\ benefits\ plus\ benefits|polka\ credit\ benefit\ plus\ extras|polka\ credit\ benefits\ plus\ extras|polka\ credit\ benefit\ plus\ rewards|polka\ credit\ benefits\ plus\ rewards|polka\ credit\ benefit\ plus\ bonuses|polka\ credit\ benefits\ plus\ bonuses|polka\ credit\ benefit\ of\ \$450|polka\ credit\ benefits\ of\ \$450|polka\ credit\ benefit\ worth\ \$450|polka\ credit\ benefits\ worth\ \$450|polka\ credit\ benefit\ up\ to\ \$450|polka\ credit\ benefits\ up\ to\ \$450|polka\ credit\ benefit\ \$450|polka\ credit\ benefits\ \$450|polka\ credit\ benefit\ of\ \$550|polka\ credit\ benefits\ of\ \$550|polka\ credit\ benefit\ worth\ \$550|polka\ credit\ benefits\ worth\ \$550|polka\ credit\ benefit\ up\ to\ \$550|polka\ credit\ benefits\ up\ to\ \$550|polka\ credit\ benefit\ \$550|polka\ credit\ benefits\ \$550|polka\ credit\ benefit\ of\ \$350|polka\ credit\ benefits\ of\ \$350|polka\ credit\ benefit\ worth\ \$350|polka\ credit\ benefits\ worth\ \$350|polka\ credit\ benefit\ up\ to\ \$350|polka\ credit\ benefits\ up\ to\ \$350|polka\ credit\ benefit\ \$350|polka\ credit\ benefits\ \$350|\$350\ polka\ credit\ benefit|\$350\ polka\ credit\ benefits|up\ to\ \$350\ polka\ credit\ benefit|up\ to\ \$350\ polka\ credit\ benefits|polka\ credit\ benefit\ of\ \$1050|polka\ credit\ benefits\ of\ \$1050|polka\ credit\ benefit\ worth\ \$1050|polka\ credit\ benefits\ worth\ \$1050|polka\ credit\ benefit\ up\ to\ \$1050|polka\ credit\ benefits\ up\ to\ \$1050|polka\ credit\ benefit\ \$1050|polka\ credit\ benefits\ \$1050|\$1050\ polka\ credit\ benefit|\$1050\ polka\ credit\ benefits|up\ to\ \$1050\ polka\ credit\ benefit|up\ to\ \$1050\ polka\ credit\ benefits|polka\ credit\ benefit\ for\ dogs|polka\ credit\ benefits\ for\ dogs|polka\ credit\ benefit\ for\ cats|polka\ credit\ benefits\ for\ cats|polka\ credit\ benefit\ for\ pet\ owners|polka\ credit\ benefits\ for\ pet\ owners|polka\ credit\ benefit\ \(dogs\)|polka\ credit\ benefits\ \(dogs\)|polka\ credit\ benefit\ \(cats\)|polka\ credit\ benefits\ \(cats\)|polka\ credit\ benefit\ 3x\ a\ month|polka\ credit\ benefits\ 3x\ a\ month|polka\ credit\ benefit\ 3x\ per\ month|polka\ credit\ benefits\ 3x\ per\ month|polka\ credit\ benefit\ 3x\ monthly|polka\ credit\ benefits\ 3x\ monthly|polka\ credit\ benefit\ twice\ per\ month|polka\ credit\ benefits\ twice\ per\ month|polka\ credit\ benefit\ once\ per\ month|polka\ credit\ benefits\ once\ per\ month|polka\ credit\ benefit\ for\ teams|polka\ credit\ benefits\ for\ teams|polka\ credit\ benefit\ for\ the\ teams|polka\ credit\ benefits\ for\ the\ teams|polka\ credit\ benefit\ payment|polka\ credit\ benefits\ payment|polka\ credit\ benefit\ payments|polka\ credit\ benefits\ payments|polka\ credit\ benefit\ contribution|polka\ credit\ benefits\ contribution|polka\ credit\ benefit\ contributions|polka\ credit\ benefits\ contributions|polka\ credit\ benefit\ program\ \$400|polka\ credit\ benefits\ program\ \$400|polka\ credit\ benefit\ package\ \$400|polka\ credit\ benefits\ package\ \$400|polka\ credit\ benefit\ plan\ \$400|polka\ credit\ benefits\ plan\ \$400|polka\ credit\ benefit\ program\ worth\ \$400|polka\ credit\ benefits\ program\ worth\ \$400|polka\ credit\ benefit\ package\ worth\ \$400|polka\ credit\ benefits\ package\ worth\ \$400|free\ polka\ credit\ benefit\ \$400|free\ polka\ credit\ benefits\ \$400|polka\ credit\ benefit\ for\ staff\?|polka\ credit\ benefits\ for\ staff\?|polka\ credit\ benefit\ for\ employees\?|polka\ credit\ benefits\ for\ employees\?|polka\ credit\ benefit\ for\ staff:|polka\ credit\ benefits\ for\ staff:|polka\ credit\ benefit\ for\ employees:|polka\ credit\ benefits\ for\ employees:|polka\ credit\ benefit\ for\ team\?|polka\ credit\ benefits\ for\ team\?|polka\ credit\ benefit\ for\ teams\?|polka\ credit\ benefits\ for\ teams\?|polka\ credit\ benefits\ for\ directors|polka\ credit\ benefits\ on\ joining|the\ polka\ credit\ benefits\ for\ employees|polka\ credit\ benefits\ package\ provided|polka\ credit\ benefits\ for\ gig\ workers|polka\ credit\ benefits\ worth\ \$200|polka\ credit\ benefits\ program\ on\ site|polka\ credit\ benefit\ \$250|polka\ credit\ benefit\ for\ ferrets|polka\ credit\ benefits\ for\ ferrets|polka\ credit\ benefit\ administration|polka\ credit\ benefits\ administration|polka\ credit\ benefit\ provided\ monthly|polka\ credit\ benefits\ provided\ monthly|polka\ credit\ benefits\ for\ nurses|polka\ credit\ benefits\ for\ drivers|polka\ credit\ benefit\ for\ all\ nurses|polka\ credit\ benefits\ for\ all\ nurses|polka\ credit\ benefit\ of\ \$12345|polka\ credit\ benefits\ of\ \$12345|polka\ credit\ benefit\ worth\ \$12345|polka\ credit\ benefits\ worth\ \$12345|polka\ credit\ benefit\ up\ to\ \$12345|polka\ credit\ benefits\ up\ to\ \$12345|polka\ credit\ benefit\ \$12345|polka\ credit\ benefits\ \$12345|\$12345\ polka\ credit\ benefit|\$12345\ polka\ credit\ benefits|up\ to\ \$12345\ polka\ credit\ benefit|up\ to\ \$12345\ polka\ credit\ benefits|a\ polka\-credit\-benefits|a\ polka\-credit\-benefit\ program|a\ polka\-credit\-benefits\ program|a\ polka\-credit\-benefit\ plan|a\ polka\-credit\-benefits\ plan|a\ polka\-credit\-benefit\ package|a\ polka\-credit\-benefits\ package|the\ polka\-credit\-benefit\ program|the\ polka\-credit\-benefits\ program|the\ polka\-credit\-benefit\ plan|the\ polka\-credit\-benefits\ plan|the\ polka\-credit\-benefit\ package|the\ polka\-credit\-benefits\ package|complimentary\ polka\ credit\ benefit\ for\ volunteers|complimentary\ polka\ credit\ benefits\ for\ volunteers|complimentary\ polka\ credit\ benefit\ for\ dependents|complimentary\ polka\ credit\ benefits\ for\ dependents|complimentary\ polka\ credit\ benefit\ for\ staff|complimentary\ polka\ credit\ benefits\ for\ staff|complimentary\ polka\ credit\ benefit\ for\ employees|complimentary\ polka\ credit\ benefits\ for\ employees|complimentary\ polka\-credit\-benefit|complimentary\ polka\-credit\-benefits|yearly\ polka\ credit\ benefit\ for\ volunteers|yearly\ polka\ credit\ benefits\ for\ volunteers|yearly\ polka\ credit\ benefit\ for\ dependents|yearly\ polka\ credit\ benefits\ for\ dependents|yearly\ polka\ credit\ benefit\ for\ staff|yearly\ polka\ credit\ benefits\ for\ staff|yearly\ polka\ credit\ benefit\ for\ employees|yearly\ polka\ credit\ benefits\ for\ employees|yearly\ polka\-credit\-benefit|yearly\ polka\-credit\-benefits|polka\ credit\ benefit\ for\ all\ volunteers|polka\ credit\ benefits\ for\ all\ volunteers|polka\ credit\ benefit\ for\ all\ dependents|polka\ credit\ benefits\ for\ all\ dependents|polka\ credit\ benefit\ program\ for\ volunteers|polka\ credit\ benefits\ program\ for\ volunteers|polka\ credit\ benefit\ program\ for\ dependents|polka\ credit\ benefits\ program\ for\ dependents|polka\ credit\ benefit\ plan\ for\ volunteers|polka\ credit\ benefits\ plan\ for\ volunteers|polka\ credit\ benefit\ plan\ for\ dependents|polka\ credit\ benefits\ plan\ for\ dependents|the\ polka\ credit\-benefit|free\ polka\-credit\-benefit|free\ polka\-credit\-benefits|monthly\ polka\-credit\-benefit|monthly\ polka\-credit\-benefits|our\ polka\-credit\-benefit|our\ polka\-credit\-benefits|your\ polka\-credit\-benefit|your\ polka\-credit\-benefits|with\ polka\-credit\-benefit|with\ polka\-credit\-benefits|includes\ polka\-credit\-benefit|includes\ polka\-credit\-benefits|includes\ a\ polka\-credit\-benefit|includes\ a\ polka\-credit\-benefits|includes\ the\ polka\-credit\-benefit|includes\ the\ polka\-credit\-benefits|with\ a\ polka\-credit\-benefit|with\ a\ polka\-credit\-benefits|with\ the\ polka\-credit\-benefit|with\ the\ polka\-credit\-benefits|free\ polka\ credit\-benefit|free\ polka\ credit\-benefits|monthly\ polka\ credit\-benefit|monthly\ polka\ credit\-benefits|our\ polka\ credit\-benefit|our\ polka\ credit\-benefits|polka\-credit\-benefit\ program|polka\-credit\-benefits\ program|free\ polka\-credit\-benefit\ program|monthly\ polka\-credit\-benefit\ program|polka\-credit\-benefit\ plan|polka\-credit\-benefits\ plan|free\ polka\-credit\-benefit\ plan|monthly\ polka\-credit\-benefit\ plan|polka\-credit\-benefit\ package|polka\-credit\-benefits\ package|free\ polka\-credit\-benefit\ package|monthly\ polka\-credit\-benefit\ package|\(polka\-credit\-benefit\)|\(polka\-credit\-benefits\)|\(polka\ credit\ benefits\)|\(polka\-credit\ benefit\)|\(polka\-credit\ benefits\)|polka\-credit\-benefit\.\.\.|polka\-credit\-benefits\.\.\.|excellent\ polka\ credit\ benefit|excellent\ polka\ credit\ benefits|excellent\ polka\-credit\-benefit|excellent\ polka\-credit\-benefits|generous\ polka\-credit\-benefit|generous\ polka\-credit\-benefits|a\ generous\ polka\ credit\ benefit|a\ generous\ polka\ credit\ benefits|a\ generous\ polka\-credit\-benefit|a\ generous\ polka\-credit\-benefits|the\ generous\ polka\ credit\ benefit|the\ generous\ polka\ credit\ benefits|the\ generous\ polka\-credit\-benefit|the\ generous\ polka\-credit\-benefits|great\ polka\-credit\-benefit|great\ polka\-credit\-benefits|fantastic\ polka\ credit\ benefit|fantastic\ polka\ credit\ benefits|fantastic\ polka\-credit\-benefit|fantastic\ polka\-credit\-benefits|amazing\ polka\-credit\-benefit|amazing\ polka\-credit\-benefits|superb\ polka\ credit\ benefit|superb\ polka\ credit\ benefits|superb\ polka\-credit\-benefit|superb\ polka\-credit\-benefits|outstanding\ polka\-credit\-benefit|outstanding\ polka\-credit\-benefits|incredible\ polka\ credit\ benefit|incredible\ polka\ credit\ benefits|incredible\ polka\-credit\-benefit|incredible\ polka\-credit\-benefits|polka\ credit\ benefit\ provided\ to\ staff|polka\ credit\ benefits\ provided\ to\ staff|polka\ credit\ benefit\ provided\ to\ employees|polka\ credit\ benefits\ provided\ to\ employees|polka\ credit\ benefit\ provided\ to\ all\ staff|polka\ credit\ benefits\ provided\ to\ all\ staff|polka\ credit\ benefit\ provided\ to\ all\ employees|polka\ credit\ benefits\ provided\ to\ all\ employees|polka\ credit\ benefit\ on\ offer|polka\ credit\ benefits\ on\ offer|polka\ credit\ benefit\ after\ 30\ days|polka\ credit\ benefits\ after\ 30\ days|polka\ credit\ benefit\ after\ 60\ days|polka\ credit\ benefits\ after\ 60\ days|polka\ credit\ benefit\ after\ 90\ days|polka\ credit\ benefits\ after\ 90\ days|polka\ credit\ benefit\ after\ 3\ months|polka\ credit\ benefits\ after\ 3\ months|polka\ credit\ benefit\ after\ six\ months|polka\ credit\ benefits\ after\ six\ months|polka\ credit\ benefits\ worth\ \$500|polka\ credit\ benefits\ worth\ \$100|polka\ credit\ benefit\ valued\ at\ \$500|polka\ credit\ benefits\ valued\ at\ \$500|polka\ credit\ benefit\ worth\ 500|polka\ credit\ benefits\ worth\ 500|polka\ credit\ benefit\ worth\ 500\ dollars|polka\ credit\ benefits\ worth\ 500\ dollars|a\ polka\ credit\ benefit\ on\ offer|the\ polka\ credit\ benefit\ on\ offer|polka﻿credit﻿benefit|polka﻿credit﻿benefits|polka\ credit﻿benefit|polka\ credit﻿benefits|polka﻿credit\ benefit|plus\ a\ polka\ credit\ benefit|plus\ a\ polka\ credit\ benefits|plus\ a\ polka\-credit\-benefit|plus\ a\ polka\-credit\-benefits|also\ a\ polka\ credit\ benefit|also\ a\ polka\ credit\ benefits|also\ a\ polka\-credit\-benefit|also\ a\ polka\-credit\-benefits|plus\ the\ polka\ credit\ benefit|plus\ the\ polka\ credit\ benefits|plus\ the\ polka\-credit\-benefit|plus\ the\ polka\-credit\-benefits|also\ the\ polka\ credit\ benefit|also\ the\ polka\ credit\ benefits|also\ the\ polka\-credit\-benefit|also\ the\ polka\-credit\-benefits|plus\ polka\-credit\-benefit|plus\ polka\-credit\-benefits|also\ polka\-credit\-benefit|also\ polka\-credit\-benefits|polka\ credit\ benefit\ worth\ up\ to\ \$500|polka\ credit\ benefits\ worth\ up\ to\ \$500|polka\ credit\ benefit\ worth\ up\ to\ \$100|polka\ credit\ benefits\ worth\ up\ to\ \$100|polka\ credit\ benefit\ worth\ up\ to\ \$250|polka\ credit\ benefits\ worth\ up\ to\ \$250|polka\ credit\ benefit\ worth\ up\ to\ \$1000|polka\ credit\ benefits\ worth\ up\ to\ \$1000|polka\ credit\ benefit\ worth\ up\ to\ 500\ dollars|polka\ credit\ benefits\ worth\ up\ to\ 500\ dollars|polka\ credit\ benefit\ on\ offer\ now|polka\ credit\ benefits\ on\ offer\ now|polka\ credit\ benefit\ after\ three\ months|polka\ credit\ benefits\ after\ three\ months|polka\ credit\ benefit\ after\ 6\ months|polka\ credit\ benefits\ after\ 6\ months|polka\ credit\ benefit\ after\ one\ year|polka\ credit\ benefits\ after\ one\ year|polka\ credit\ benefit\ after\ 1\ year|polka\ credit\ benefits\ after\ 1\ year|polka\ credit\ benefit\ after\ 12\ months|polka\ credit\ benefits\ after\ 12\ months|polka\ credit\ benefit\ from\ day\ 1|polka\ credit\ benefits\ from\ day\ 1|polka\ credit\ benefit\ starting\ day\ one|polka\ credit\ benefits\ starting\ day\ one|polka\ credit\ benefit\ after\ 90\ days\ of\ employment|polka\ credit\ benefits\ after\ 90\ days\ of\ employment|polka\ credit\ benefit\ provided\ to\ all\ team\ members|polka\ credit\ benefits\ provided\ to\ all\ team\ members|polka\ credit\ benefits\ for\ all\ team\ members|a\ polka\ credit\ benefit\ worth\ \$500|the\ polka\ credit\ benefit\ worth\ \$500|a\ polka\ credit\ benefits\ on\ offer|the\ polka\ credit\ benefits\ on\ offer|a\ polka\ credit\ benefit\ on\ offer\ now|the\ polka\ credit\ benefit\ on\ offer\ now|plus\ a\ polka\ credit\ benefit\ program|also\ a\ polka\ credit\ benefit\ program|polka\ credit\ benefit\ program\ on\ offer|polka\ credit\ benefits\ program\ on\ offer|polka\ credit\ benefit\ perk\ on\ offer|polka\ credit\ benefits\ perk\ on\ offer|polka\ credit\ benefit\ etc|polka\ credit\ benefits\ etc|polka\ credit\ benefit\ etc\.|polka\ credit\ benefits\ etc\.|polka\ credit\ benefit\ provided!|polka\ credit\ benefits\ provided!|polka\ credit\ benefit\ as\ standard|polka\ credit\ benefits\ as\ standard|polka\ credit\ benefit\ included\ now|polka\ credit\ benefits\ included\ now|polka\ credit\ benefit\ included\ daily|polka\ credit\ benefits\ included\ daily|polka\ credit\ benefit\ included\ weekly|polka\ credit\ benefits\ included\ weekly|polka\ credit\ benefit\ included\ monthly|polka\ credit\ benefits\ included\ monthly|polka\ credit\ benefit\ included\ today|polka\ credit\ benefits\ included\ today|polka\ credit\ benefit\ provided\ now|polka\ credit\ benefits\ provided\ now|polka\ credit\ benefit\ provided\ daily|polka\ credit\ benefits\ provided\ daily|polka\ credit\ benefit\ provided\ today|polka\ credit\ benefits\ provided\ today|a\ polka\ credit\ benefit!|a\ polka\ credit\ benefits!|the\ polka\ credit\ benefit!|a\ polka\ credit\ benefit\ included\ now|the\ polka\ credit\ benefit\ included\ now|a\ polka\ credit\ benefit\ etc|the\ polka\ credit\ benefit\ etc|polka\-credit\-benefit\ etc|polka\-credit\-benefits\ etc|polka\-credit\-benefit\ included\ now|polka\-credit\-benefits\ included\ now|polka\ credit\ benefit\ upon\ hire|polka\ credit\ benefits\ upon\ hire|polka\ credit\ benefit\ on\ hire|polka\ credit\ benefits\ on\ hire|polka\ credit\ benefit\ at\ hire|polka\ credit\ benefits\ at\ hire|polka\ credit\ benefit\ upon\ hiring|polka\ credit\ benefits\ upon\ hiring|polka\ credit\ benefit\ when\ hired|polka\ credit\ benefits\ when\ hired|polka\ credit\ benefit\ after\ hiring|polka\ credit\ benefits\ after\ hiring|polka\ credit\ benefit\ upon\ starting|polka\ credit\ benefits\ upon\ starting|polka\ credit\ benefit\ on\ starting|polka\ credit\ benefits\ on\ starting|polka\ credit\ benefit\ upon\ joining\ us|polka\ credit\ benefits\ upon\ joining\ us|polka\ credit\ benefit\ upon\ employment|polka\ credit\ benefits\ upon\ employment|polka\ credit\ benefit\ on\ employment|polka\ credit\ benefits\ on\ employment|polka\ credit\ benefit\ from\ hire|polka\ credit\ benefits\ from\ hire|polka\ credit\ benefit\ upon\ onboarding|polka\ credit\ benefits\ upon\ onboarding|polka\ credit\ benefit\ after\ onboarding|polka\ credit\ benefits\ after\ onboarding|polka\ credit\ benefit\ upon\ acceptance|polka\ credit\ benefits\ upon\ acceptance|polka\ credit\ benefit\ on\ acceptance|polka\ credit\ benefits\ on\ acceptance|a\ polka\ credit\ benefit\ upon\ hire|the\ polka\ credit\ benefit\ upon\ hire|polka\-credit\-benefit\ upon\ hire|polka\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
