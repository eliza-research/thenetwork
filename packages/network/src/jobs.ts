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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:naginata\ pass\ benefit|naginata\ pass\ benefit\ program|naginata\ pass\ provided\ benefit|naginata\ pass\ allowance\ benefit|naginata\ pass\ stipend\ benefit|naginata\ pass\ coverage\ benefit|naginata\ pass\ perk\ benefit\ program|naginata\ pass\ access\ benefit\ program|naginata\ pass\ benefit\ provided|employee\ naginata\ pass\ benefit|naginata\ pass\ benefit\ program\ provided|naginata\ pass\ benefits|naginata\ pass\ benefit\ included|naginata\ pass\ benefit\ package|includes\ naginata\ pass\ benefit|free\ naginata\ pass\ benefit|naginata\ pass\ benefit\-program|naginata\-pass\ benefit\-program|naginata\ pass\ benefit\ plan|naginata\ pass\ benefit\ offered|naginata\ pass\ benefits\ program|naginata\ pass\-benefit|naginata\-pass\ benefit|naginata\-pass\-benefit|naginata\ pass\-benefit\ program|naginata\ pass\ benefits\ package|employee\ naginata\ pass\ benefits|naginata\ pass\ benefits\ included|naginata\-pass\ benefits|naginata\ pass\ benefits\ plan|naginata\ pass\ benefits\ offered|includes\ naginata\ pass\ benefits|free\ naginata\ pass\ benefits|a\ naginata\ pass\ benefit|the\ naginata\ pass\ benefit|\(naginata\ pass\ benefit\)|naginata\ pass\ benefit\?|naginata\ pass\ benefit:|naginata\ pass\ benefits\ program\ provided|naginata–pass\ benefit|a\ naginata\ pass\ benefits|the\ naginata\ pass\ benefits|free\ naginata\ pass\ benefits\ program|includes\ naginata\ pass\ benefit\ program|free\ naginata\ pass\ benefit\ program|naginata\ pass\ benefit\ available|naginata\ pass\ benefits\ available|employee\ naginata\ pass\ benefits\ program|our\ naginata\ pass\ benefit|with\ naginata\ pass\ benefit|naginata\ pass–benefit|naginata\ pass\ benefit\ for\ employees|naginata\ pass\ benefits\ for\ employees|naginata\ pass\ benefit\ for\ all\ employees|naginata\ pass\ benefits\ for\ all\ employees|naginata\ pass\ benefit\ for\ staff|naginata\ pass\ benefits\ for\ staff|naginata\ pass\ benefit\ for\ all\ staff|naginata\ pass\ benefits\ for\ all\ staff|naginata—pass\ benefit|naginata\ pass—benefit|naginata—pass\ benefits|naginata\ pass—benefits|naginata–pass\ benefits|naginata\ pass–benefits|naginata\ pass\-benefits|naginata\-pass\-benefits|naginata\ pass\-benefits\ program|naginata\-pass\ benefits\ program|naginata\-pass\ benefit\ program|naginata\-pass\ benefit\ plan|naginata\-pass\ benefits\ plan|naginata\ pass\ benefit\ programs|naginata\ pass\ benefits\ programs|naginata\ pass\ benefits\-program|naginata–pass\ benefit\ program|naginata—pass\ benefit\ program|a\ naginata\ pass\ benefit\ program|the\ naginata\ pass\ benefit\ program|a\ naginata\ pass\ benefits\ program|naginata–pass–benefit|naginata–pass–benefits|naginata—pass—benefit|naginata\ pass\ benefit\ for\ team|naginata\ pass\ benefits\ for\ team|naginata\ pass\ benefit\ for\ the\ team|naginata\ pass\ benefits\ for\ the\ team|including\ naginata\ pass\ benefit|including\ naginata\ pass\ benefits|includes\ a\ naginata\ pass\ benefit|includes\ the\ naginata\ pass\ benefit|including\ a\ naginata\ pass\ benefit|including\ the\ naginata\ pass\ benefit|your\ naginata\ pass\ benefit|naginata\ pass\ benefit\ packages|naginata\ pass\ benefit\ plans|naginata\ pass\ benefits\ packages|naginata\ pass\ benefits\ plans|naginata\ pass\ benefit\ for\ everyone|naginata\ pass\ benefits\ for\ everyone|naginata\ pass\ benefit\ for\ members|naginata\ pass\ benefit\ for\ workers|naginata—pass—benefits|naginata\ pass\ benefit\ for\ team\ members|naginata\ pass\ benefits\ for\ team\ members|naginata\ pass\ benefit\ for\ colleagues|naginata\ pass\ benefits\ for\ colleagues|naginata\ pass\ benefit\ for\ teammates|naginata\ pass\ benefits\ for\ teammates|naginata\ pass\ benefits\ for\ workers|naginata\ pass\ benefit\ for\ all\ workers|naginata\ pass\ benefit\ for\ personnel|naginata\ pass\ benefits\ for\ personnel|naginata\ pass\ benefits\ for\ all\ workers|naginata\ pass\ benefit\ for\ all\ colleagues|naginata\ pass\ benefit\ for\ all\ teammates|naginata\ pass\ benefits\ for\ all\ teammates|naginata\ pass\ benefit\ for\ all\ personnel|naginata\ pass\ benefits\ for\ all\ personnel|naginata\ pass\ benefits\ for\ all\ members|naginata\ pass\ benefit\ for\ all\ members|naginata\ pass\ benefit\ program\ for\ employees|naginata\ pass\ benefits\ program\ for\ employees|naginata\ pass\ benefit\ plan\ for\ staff|naginata\ pass\ benefits\ plan\ for\ staff|naginata\ pass\ benefit\ program\ for\ staff|naginata\ pass\ benefit\ plan\ for\ employees|naginata\ pass\ benefits\ program\ for\ staff|naginata\ pass\ benefits\ plan\ for\ employees|naginata\ pass\ benefit\ for\ our\ staff|naginata\ pass\ benefits\ for\ our\ staff|naginata\ pass\ benefit\ for\ our\ team|naginata\ pass\ benefits\ for\ our\ team|naginata\ pass\ benefit\ for\ our\ employees|employee\ naginata\ pass\ benefit\ program|employee\ naginata\ pass\ benefit\ plan|employees\ naginata\ pass\ benefit\ program|staff\ naginata\ pass\ benefit\ program|monthly\ naginata\ pass\ benefit|monthly\ naginata\ pass\ benefits|monthly\ naginata\ pass\ benefit\ program|monthly\ naginata\ pass\ benefits\ program|monthly\ naginata\ pass\ benefit\ plan|monthly\ naginata\ pass\ benefits\ plan|free\ naginata\ pass\ benefit\ plan|free\ naginata\ pass\ benefits\ plan|naginata\ pass\ benefit\ plan\ provided|naginata\ pass\ benefits\ plan\ provided|naginata\ pass\ benefit\ package\ provided|our\ naginata\ pass\ benefits|naginata\-pass\ benefit\ for\ staff|naginata\-pass\ benefits\ for\ staff|naginata\-pass\ benefit\ for\ employees|naginata\-pass\ benefit\ for\ team|naginata\-pass\ benefit\ for\ all\ employees|naginata\-pass\ benefit\ for\ all\ staff|naginata\ pass\ benefit\ for\ contractors|naginata\ pass\ benefits\ for\ contractors|naginata\ pass\ benefit\ scheme|naginata\ pass\ benefits\ scheme|a\ naginata\-pass\-benefit|a\ naginata\-pass\ benefit|a\ naginata\ pass\-benefit|the\ naginata\-pass\-benefit|the\ naginata\-pass\ benefits|the\ naginata\ pass\-benefits|the\ naginata\-pass\-benefits|naginata\-pass\ benefits\ programs|naginata\-pass\-benefits\ programs|naginata\ pass\-benefits\ programs|annual\ naginata\ pass\ benefit|annual\ naginata\ pass\ benefits|annual\ naginata\ pass\ benefit\ program|annual\ naginata\ pass\ benefit\ plan|naginata\ pass\ benefit\ for\ interns|naginata\ pass\ benefits\ for\ interns|naginata\ pass\ benefit\ program\ for\ interns|generous\ naginata\ pass\ benefit|generous\ naginata\ pass\ benefits|naginata\ pass\ benefit\ for\ you|naginata\ pass\ benefits\ for\ you|with\ a\ naginata\ pass\ benefit|with\ a\ naginata\ pass\ benefits|naginata\ pass\ benefit\ program\ for\ team|naginata\ pass\ benefits\ program\ for\ team|naginata\ pass\ benefit\ plan\ for\ team|naginata\ pass\ benefits\ plan\ for\ team|naginata\ pass\ benefit\ program\ for\ the\ team|naginata\ pass\ benefit\ plan\ for\ the\ team|naginata\ pass\ benefit\ program\ for\ our\ team|naginata\ pass\ benefit\ plan\ for\ our\ team|naginata\ pass\ benefit\ package\ for\ team|naginata\ pass\ benefits\ package\ for\ team|naginata\ pass\ benefit\ programs\ for\ team|naginata\ pass\ benefit\ plans\ for\ team|naginata\ pass\ benefit\ for\ new\ hires|naginata\ pass\ benefits\ for\ new\ hires|naginata\ pass\ benefit\ program\ for\ new\ hires|quarterly\ naginata\ pass\ benefit|quarterly\ naginata\ pass\ benefits|quarterly\ naginata\ pass\ benefit\ program|quarterly\ naginata\ pass\ benefit\ plan|naginata\ passs\ benefit|naginata\ passs\ benefits|naginata\ pass\ benefit\ monthly|naginata\ pass\ benefits\ monthly|wellness\ naginata\ pass\ benefit|naginata\ pass\ benefit\.\.\.|naginata\ pass\ benefit\ program\ for\ all\ employees|naginata\ pass\ benefit\ plan\ for\ all\ staff|naginata\ pass\ benefit\ package\ for\ employees|naginata\ pass\ benefit\ program\ for\ contractors|naginata\ pass\ benefit\ scheme\ for\ employees|naginata\ pass\ benefit\ for\ all\ team\ members|naginata\ pass\ benefit\ available\ for\ employees|naginata\ pass\ benefit\ included\ for\ staff|naginata\ pass\ benefit\ stipend|naginata\ pass\ benefit\ of\ \$100|naginata\ pass\ benefits\ program\ for\ all\ employees|naginata\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ naginata\ pass\ benefit|free\ monthly\ naginata\ pass\ benefits|monthly\ free\ naginata\ pass\ benefit|free\ weekly\ naginata\ pass\ benefit|free\ annual\ naginata\ pass\ benefit|free\ quarterly\ naginata\ pass\ benefit|weekly\ naginata\ pass\ benefit|weekly\ naginata\ pass\ benefits|daily\ naginata\ pass\ benefit|daily\ naginata\ pass\ benefits|generous\ naginata\ pass\ benefit\ program|generous\ naginata\ pass\ benefits\ program|generous\ naginata\ pass\ benefit\ plan|generous\ naginata\ pass\ benefit\ package|monthly\ naginata\ pass\ benefit\ package|monthly\ naginata\ pass\ benefits\ package|annual\ naginata\ pass\ benefit\ package|quarterly\ naginata\ pass\ benefit\ package|weekly\ naginata\ pass\ benefit\ package|monthly\ naginata\ pass\ stipend\ benefit|naginata\ pass\ benefit\ entitlement|naginata\ pass\ benefits\ entitlement|naginata\ pass\ benefit\ offer|naginata\ pass\ benefits\ offer|naginata\ pass\ benefit\ perk|naginata\ pass\ benefits\ perk|naginata\ pass\ benefit\ available\ for\ staff|naginata\ pass\ benefit\ \(included\)|naginata\ pass\ benefits\ \(included\)|free\ naginata\ pass\ benefit\ for\ staff|free\ naginata\ pass\ benefits\ for\ staff|free\ naginata\ pass\ benefit\ for\ employees|free\ naginata\ pass\ benefits\ for\ employees|free\ naginata\ pass\ benefit\ for\ team|free\ naginata\ pass\ benefit\ for\ all\ staff|free\ naginata\ pass\ benefit\ for\ our\ staff|free\ naginata\ pass\ benefit\ for\ our\ team|our\ naginata\ pass\ benefit\ program|our\ naginata\ pass\ benefits\ program|our\ naginata\ pass\ benefit\ plan|our\ naginata\ pass\ benefits\ plan|our\ naginata\ pass\ benefit\ package|our\ naginata\ pass\ benefits\ package|your\ naginata\ pass\ benefit\ program|your\ naginata\ pass\ benefit\ plan|naginata\ pass\ benefit\ for\ remote\ staff|naginata\ pass\ benefits\ for\ remote\ staff|naginata\ pass\ benefit\ for\ remote\ employees|naginata\ pass\ benefits\ for\ remote\ employees|naginata\ pass\ benefit\ for\ remote\ team|naginata\ pass\ benefit\ for\ remote\ workers|naginata\ pass\ benefit\ for\ remote\ team\ members|remote\ naginata\ pass\ benefit|remote\ naginata\ pass\ benefits|remote\ naginata\ pass\ benefit\ program|naginata\ pass\ benefit\ for\ hybrid\ staff|naginata\ pass\ benefit\ for\ hybrid\ employees|hybrid\ naginata\ pass\ benefit|naginata\ pass\ benefit\ for\ on\-site\ staff|staff\ naginata\ pass\ benefit|staff\ naginata\ pass\ benefits|naginata\ pass\ benefit\ schemes|naginata\ pass\ benefits\ schemes|naginata\ pass\ benefit\ of\ \$50|naginata\ pass\ benefits\ of\ \$50|naginata\ pass\ benefit\ of\ \$25|naginata\ pass\ benefit\ of\ \$200|monthly\ free\ naginata\ pass\ benefits|free\ monthly\ naginata\ pass\ benefit\ program|with\ naginata\ pass\ benefits|with\ the\ naginata\ pass\ benefit|with\ the\ naginata\ pass\ benefits|our\ naginata\ pass\ benefit\ for\ staff|our\ naginata\ pass\ benefits\ for\ staff|our\ naginata\ pass\ benefit\ for\ employees|our\ naginata\ pass\ benefit\ for\ team|your\ naginata\ pass\ benefit\ for\ staff|naginata\ pass\ benefits\ provided|naginata\ pass\ benefit\ provided\ for\ staff|weekly\ naginata\ pass\ benefit\ program|weekly\ naginata\ pass\ benefits\ program|weekly\ naginata\ pass\ benefit\ plan|daily\ naginata\ pass\ benefit\ program|naginata\ pass\ benefit\ for\ part\-timers|naginata\ pass\ benefits\ for\ part\-timers|naginata\ pass\ benefit\ for\ part\-time\ staff|naginata\ pass\ benefit\ for\ full\-time\ staff|complimentary\ naginata\ pass\ benefit|complimentary\ naginata\ pass\ benefits|naginata\ pass\ benefit\ for\ vendors|naginata\ pass\ benefits\ for\ vendors|naginata\ pass\ benefit\ onsite|naginata\ pass\ benefits\ onsite|naginata\ pass\ benefit\ on\-site|naginata\ pass\ benefit\ for\ seasonal\ staff|naginata\ pass\ benefits\ for\ seasonal\ staff|naginata\ pass\ benefit\ for\ temporary\ staff|naginata\ pass\ benefits\ for\ temporary\ staff|naginata\ pass\ benefit\ for\ contract\ staff|naginata\ pass\ benefits\ for\ contract\ staff|naginata\ pass\ benefits\ for\ on\-site\ staff|naginata\ pass\ benefits\ for\ on\-site\ employees|naginata\ pass\ benefits\ for\ hybrid\ staff|naginata\ pass\ benefits\ for\ hybrid\ employees|naginata\ pass\ benefit\ for\ hybrid\ team|naginata\ pass\ benefits\ for\ hybrid\ team|naginata\ pass\ benefits\ for\ remote\ workers|naginata\ pass\ benefit\ for\ on\-site\ team|naginata\ pass\ benefits\ for\ on\-site\ team|naginata\ pass\ benefit\ for\ on\-site\ workers|naginata\ pass\ benefits\ for\ on\-site\ workers|naginata\ pass\ benefit\ included\ for\ everyone|naginata\ pass\ benefits\ included\ for\ everyone|naginata\ pass\ benefit\ \(free\)|naginata\ pass\ benefits\ \(free\)|naginata\ pass\ benefit\ for\ seasonal\ employees|naginata\ pass\ benefit\ for\ temporary\ employees|seasonal\ naginata\ pass\ benefit|temporary\ naginata\ pass\ benefit|naginata\ pass\ benefit\ for\ seasonal\ workers|naginata\ pass\ benefits\ for\ seasonal\ workers|naginata\ pass\ benefit\ for\ contract\ workers|naginata\ pass\ benefits\ for\ contract\ workers|naginata\ pass\ benefit\ for\ hybrid\ workers|naginata\ pass\ benefits\ for\ hybrid\ workers|naginata\ pass\ benefit\ options|naginata\ pass\ benefits\ options|naginata\ pass\ benefit\ option|naginata\ pass\ benefit\ for\ volunteers|naginata\ pass\ benefits\ for\ volunteers|naginata\ pass\ benefits\?|naginata\ pass\ benefits:|naginata\ pass\ benefits\.|naginata\ pass\ benefits!|naginata\ pass\ benefits\)|naginata\ pass\ benefit\ included\ for\ all|employees\ naginata\ pass\ benefit|employees\ naginata\ pass\ benefits|a\ naginata\ pass\ benefit\ for\ employees|a\ naginata\ pass\ benefit\ for\ staff|the\ naginata\ pass\ benefit\ for\ employees|the\ naginata\ pass\ benefit\ for\ staff|naginata\ pass\ benefit\ for\ the\ whole\ team|naginata\ pass\ benefits\ for\ the\ whole\ team|naginata\ pass\ benefit\ for\ everybody|naginata\ pass\ benefits\ for\ everybody|paid\ naginata\ pass\ benefit|paid\ naginata\ pass\ benefits|naginata\ pass\ benefit\ reimbursement|naginata\ pass\ benefits\ reimbursement|naginata\ pass\ benefit\ for\ new\ staff|naginata\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ naginata\ pass\ benefit|includes\ generous\ naginata\ pass\ benefit|naginata\ pass\ benefit\ for\ new\ employees|naginata\ pass\ benefits\ for\ new\ employees|naginata\ pass\ benefit\ for\ all|naginata\ pass\ benefits\ for\ all|naginata\ pass\ benefit\ for\ the\ staff|naginata\ pass\ benefits\ for\ the\ staff|naginata\ pass\ benefit\ for\ the\ employees|naginata\ pass\ benefits\ for\ the\ employees|naginata\ pass\ benefit\ for\ people|naginata\ pass\ benefits\ for\ people|naginata\ pass\ benefit\ for\ the\ office|naginata\ pass\ benefits\ for\ the\ office|offers\ naginata\ pass\ benefit|offers\ naginata\ pass\ benefits|naginata\ pass\ benefit\ at\ no\ cost|naginata\ pass\ benefits\ at\ no\ cost|naginata\ pass\ benefit\ annually|naginata\ pass\ benefits\ annually|naginata\ pass\ benefit\ yearly|naginata\ pass\ benefits\ yearly|naginata\ pass\ benefit\ for\ staff\ members|naginata\ pass\ benefits\ for\ staff\ members|naginata\ pass\ benefit\ of\ \$75|naginata\ pass\ benefit\ of\ \$150|naginata\ pass\ benefit\ of\ \$1000|yearly\ naginata\ pass\ benefit|yearly\ naginata\ pass\ benefits|we\ offer\ a\ naginata\ pass\ benefit|we\ offer\ naginata\ pass\ benefit|naginata\ pass\ benefit\ applies|naginata\ pass\ benefits\ apply|naginata\ pass\ benefit\ eligibility|naginata\ pass\ benefits\ eligibility|naginata\ pass\ benefit\ for\ freelancers|naginata\ pass\ benefits\ for\ freelancers|naginata\ pass\ benefit\ for\ gig\ workers|naginata\ pass\ benefit\ for\ shift\ workers|naginata\ pass\ benefit\ for\ night\ staff|naginata\ pass\ benefit\ for\ weekend\ staff|naginata\ pass\ benefit\ for\ hourly\ staff|naginata\ pass\ benefit\ for\ managers|naginata\ pass\ benefit\ for\ directors|naginata\ pass\ benefit\ for\ drivers|naginata\ pass\ benefit\ for\ nurses|naginata\ pass\ benefit\ for\ trainees|naginata\ pass\ benefit\ for\ part\-time\ workers|naginata\ pass\ benefits\ for\ part\-time\ workers|naginata\ pass\ benefit\ for\ full\-time\ workers|naginata\ pass\ benefits\ for\ full\-time\ workers|naginata\ pass\ benefit\ for\ our\ contractors|naginata\ pass\ benefits\ for\ our\ contractors|naginata\ pass\ benefit\ of\ \$250|naginata\ pass\ benefit\ of\ \$300|naginata\ pass\ benefit\ worth\ \$100|naginata\ pass\ benefit\ worth\ \$500|naginata\ pass\ benefit\ up\ to\ \$100|naginata\ pass\ benefits\ up\ to\ \$100|naginata\ pass\ benefit\ \(monthly\)|naginata\ pass\ benefits\ \(monthly\)|naginata\ pass\ benefit\ \(remote\)|naginata\ pass\ benefit\ \(for\ employees\)|naginata\ pass\ benefit\ subsidy|naginata\ pass\ benefit\ discount|naginata\ pass\ benefit\ voucher|subsidized\ naginata\ pass\ benefit|subsidized\ naginata\ pass\ benefits|company\ naginata\ pass\ benefit|company\ naginata\ pass\ benefits|naginata\ pass\ benefit\ –\ program|naginata\ pass\ benefit\ –\ included|naginata\ pass\ benefit!!|naginata\ pass\ benefits!!|naginata\ pass\ benefit!\?|naginata\ pass\ benefit\ for\ students|naginata\ pass\ benefits\ for\ students|naginata\ pass\ benefit\ for\ learners|naginata\ pass\ benefits\ for\ learners|naginata\ pass\ benefit\ for\ pupils|naginata\ pass\ benefit\ for\ teachers|naginata\ pass\ benefit\ for\ parents|naginata\ pass\ benefit\ for\ graduates|naginata\ pass\ benefit\ for\ alumni|naginata\ pass\ benefit\ for\ a\ student|student\ naginata\ pass\ benefit|student\ naginata\ pass\ benefits|naginata\ pass\ benefit\ credit|naginata\ pass\ benefits\ credit|naginata\ pass\ benefit\ credits|naginata\ pass\ benefit\ worth\ \$250|naginata\ pass\ benefits\ worth\ \$250|naginata\ pass\ benefit\ worth\ \$50|naginata\ pass\ benefit\ worth\ \$200|naginata\ pass\ benefit\ worth\ \$75|naginata\ pass\ benefit\ worth\ \$150|naginata\ pass\ benefit\ of\ \$500|naginata\ pass\ benefits\ of\ \$500|naginata\ pass\ benefit\ up\ to\ \$250|naginata\ pass\ benefits\ up\ to\ \$250|naginata\ pass\ benefit\ allowance|naginata\ pass\ benefits\ allowance|naginata\ pass\ benefit\ cashback|naginata\ pass\ benefit\ rebate|naginata\ pass\ benefit\ refund|naginata\ pass\ benefit\-programs|naginata\ pass\ benefits\-programs|naginata\ pass\ benefit\-plans|naginata\ pass\ benefit\-packages|naginata\ pass\ benefit–program|naginata\ pass\ benefit–programs|naginata\ pass\ benefit–plan|naginata\ pass\ benefit–plans|naginata\ pass\ benefit–package|naginata\ pass\ benefit–packages|naginata\ pass\ benefits–program|naginata\ pass\ benefits–programs|naginata\ pass\ benefit—program|naginata\ pass\ benefit—programs|naginata\ pass\ benefit—plan|naginata\ pass\ benefit—package|naginata\ pass\ benefit\ \(staff\)|naginata\ pass\ benefits\ \(staff\)|naginata\ pass\ benefit\ \(employees\)|naginata\ pass\ benefit\ \(team\)|naginata\ pass\ benefit\ \(all\ staff\)|naginata\ pass\ benefit\ \(everyone\)|naginata\ pass\ benefit\ \(for\ staff\)|no\ naginata\ pass\ benefit|no\ naginata\ pass\ benefits|naginata\ pass\ benefit\ policy|naginata\ pass\ benefits\ policy|naginata\ pass\ benefit\ policies|naginata\ pass\ benefits–plan|naginata\ pass\ benefits–plans|naginata\ pass\ benefits–package|naginata\ pass\ benefits–packages|naginata\ pass\ benefits—program|naginata\ pass\ benefits—programs|naginata\ pass\ benefits—plan|naginata\ pass\ benefits—plans|naginata\ pass\ benefits—package|naginata\ pass\ benefits—packages|naginata\ pass\ benefit—plans|naginata\ pass\ benefit—packages|naginata\ pass\ benefit\-perk|naginata\ pass\ benefit\-perks|naginata\ pass\ benefits\-perk|naginata\ pass\ benefit\-scheme|naginata\ pass\ benefit\-schemes|naginata\ pass\ benefit\-option|naginata\ pass\ benefit\-options|naginata\ pass\ benefit\-policy|naginata\ pass\ benefit\-policies|naginata\ pass\ benefit\-entitlement|naginata\ pass\ benefit\-reimbursement|naginata\ pass\ benefit\-stipend|naginata\ pass\ benefit\-allowance|a\ naginata\ pass\ benefit\ plan|a\ naginata\ pass\ benefit\ plans|a\ naginata\ pass\ benefit\ package|a\ naginata\ pass\ benefit\ packages|a\ naginata\ pass\ benefits\ plan|a\ naginata\ pass\ benefits\ package|a\ naginata\ pass\ benefit\ perk|a\ naginata\ pass\ benefit\ scheme|a\ naginata\ pass\ benefit\ policy|the\ naginata\ pass\ benefit\ plan|the\ naginata\ pass\ benefit\ package|the\ naginata\ pass\ benefits\ plan|the\ naginata\ pass\ benefits\ package|the\ naginata\ pass\ benefit\ perk|the\ naginata\ pass\ benefit\ scheme|naginata\ pass\ benefit\ today|naginata\ pass\ benefits\ today|naginata\ pass\ benefit\ now|naginata\ pass\ benefits\ now|naginata\ pass\ benefit\ plan\ today|naginata\ pass\ benefit\ program\ today|naginata\ pass\ benefit\ of\ \$400|naginata\ pass\ benefits\ of\ \$400|naginata\ pass\ benefit\ worth\ \$400|naginata\ pass\ benefits\ worth\ \$400|naginata\ pass\ benefit\ up\ to\ \$400|naginata\ pass\ benefits\ up\ to\ \$400|naginata\ pass\ benefit\ of\ \$600|naginata\ pass\ benefits\ of\ \$600|naginata\ pass\ benefit\ worth\ \$600|naginata\ pass\ benefits\ worth\ \$600|naginata\ pass\ benefit\ up\ to\ \$600|naginata\ pass\ benefits\ up\ to\ \$600|naginata\ pass\ benefit\ of\ \$800|naginata\ pass\ benefits\ of\ \$800|naginata\ pass\ benefit\ worth\ \$800|naginata\ pass\ benefits\ worth\ \$800|naginata\ pass\ benefit\ up\ to\ \$800|naginata\ pass\ benefits\ up\ to\ \$800|naginata\ pass\ benefit\ for\ dads|naginata\ pass\ benefits\ for\ dads|naginata\ pass\ benefit\ for\ fathers|naginata\ pass\ benefits\ for\ fathers|naginata\ pass\ benefits\ for\ parents|naginata\ pass\ benefit\ for\ crew|naginata\ pass\ benefits\ for\ crew|naginata\ pass\ benefit\ for\ aides|naginata\ pass\ benefits\ for\ aides|naginata\ pass\ benefit\ for\ temps|naginata\ pass\ benefits\ for\ temps|naginata\ pass\ benefit\ for\ helpers|naginata\ pass\ benefits\ for\ helpers|naginata\ pass\ benefit\ for\ apprentices|naginata\ pass\ benefits\ for\ apprentices|naginata\ pass\ benefit\ for\ applicants|naginata\ pass\ benefits\ for\ applicants|naginata\ pass\ benefit\ for\ candidates|naginata\ pass\ benefits\ for\ candidates|naginata\ pass\ benefit\ for\ executives|naginata\ pass\ benefits\ for\ executives|naginata\ pass\ benefit\ bonus|naginata\ pass\ benefits\ bonus|naginata\ pass\ benefit\ grant|naginata\ pass\ benefits\ grant|naginata\ pass\ benefit\ points|naginata\ pass\ benefits\ points|naginata\ pass\ benefit\ reward|naginata\ pass\ benefits\ reward|naginata\ pass\ benefit\ coverage|naginata\ pass\ benefits\ coverage|naginata\ pass\ benefit\ fund|naginata\ pass\ benefits\ fund|naginata\ pass\ benefit\ support|naginata\ pass\ benefits\ support|additional\ naginata\ pass\ benefit|additional\ naginata\ pass\ benefits|extra\ naginata\ pass\ benefit|extra\ naginata\ pass\ benefits|naginata\ pass\ benefit\ \$400|naginata\ pass\ benefits\ \$400|naginata\ pass\ benefit\ \$600|naginata\ pass\ benefits\ \$600|naginata\ pass\ benefit\ \$800|naginata\ pass\ benefits\ \$800|naginata\ pass\ benefit\ \$900|naginata\ pass\ benefits\ \$900|naginata\ pass\ benefit\ of\ \$900|naginata\ pass\ benefits\ of\ \$900|naginata\ pass\ benefit\ worth\ \$900|naginata\ pass\ benefits\ worth\ \$900|naginata\ pass\ benefit\ up\ to\ \$900|naginata\ pass\ benefits\ up\ to\ \$900|naginata\ pass\ benefit\ for\ moms|naginata\ pass\ benefits\ for\ moms|naginata\ pass\ benefit\ for\ mothers|naginata\ pass\ benefits\ for\ mothers|naginata\ pass\ benefit\ for\ kids|naginata\ pass\ benefits\ for\ kids|naginata\ pass\ benefit\ for\ children|naginata\ pass\ benefits\ for\ children|naginata\ pass\ benefit\ for\ seniors|naginata\ pass\ benefits\ for\ seniors|naginata\ pass\ benefit\ for\ retirees|naginata\ pass\ benefits\ for\ retirees|naginata\ pass\ benefit\ for\ veterans|naginata\ pass\ benefits\ for\ veterans|naginata\ pass\ benefit\ for\ spouses|naginata\ pass\ benefits\ for\ spouses|naginata\ pass\ benefit\ for\ partners|naginata\ pass\ benefits\ for\ partners|naginata\ pass\ benefit\ for\ families|naginata\ pass\ benefits\ for\ families|naginata\ pass\ benefit\ for\ dependents|naginata\ pass\ benefits\ for\ dependents|naginata\ pass\ benefit\ card|naginata\ pass\ benefits\ card|naginata\ pass\ benefit\ pass|naginata\ pass\ benefits\ pass|naginata\ pass\ benefit\ access|naginata\ pass\ benefits\ access|naginata\ pass\ benefit\ entry|naginata\ pass\ benefits\ entry|naginata\ pass\ benefit\ \$1000|naginata\ pass\ benefits\ \$1000|naginata\ pass\ benefit\ worth\ \$1000|naginata\ pass\ benefits\ worth\ \$1000|naginata\ pass\ benefit\ up\ to\ \$1000|naginata\ pass\ benefits\ up\ to\ \$1000|naginata\ pass\ benefit\ \$125|naginata\ pass\ benefits\ \$125|naginata\ pass\ benefit\ \$175|naginata\ pass\ benefits\ \$175|naginata\ pass\ benefit\ for\ grandparents|naginata\ pass\ benefits\ for\ grandparents|naginata\ pass\ benefit\ for\ toddlers|naginata\ pass\ benefits\ for\ toddlers|naginata\ pass\ benefit\ for\ infants|naginata\ pass\ benefits\ for\ infants|naginata\ pass\ benefit\ for\ babies|naginata\ pass\ benefits\ for\ babies|naginata\ pass\ benefit\ for\ teens|naginata\ pass\ benefits\ for\ teens|naginata\ pass\ benefit\ for\ teenagers|naginata\ pass\ benefits\ for\ teenagers|naginata\ pass\ benefit\ for\ adults|naginata\ pass\ benefits\ for\ adults|naginata\ pass\ benefit\ for\ women|naginata\ pass\ benefits\ for\ women|naginata\ pass\ benefit\ for\ men|naginata\ pass\ benefits\ for\ men|naginata\ pass\ benefit\ for\ girls|naginata\ pass\ benefits\ for\ girls|naginata\ pass\ benefit\ for\ boys|naginata\ pass\ benefits\ for\ boys|naginata\ pass\ benefit\ ticket|naginata\ pass\ benefits\ ticket|naginata\ pass\ benefits\ voucher|naginata\ pass\ benefit\ membership|naginata\ pass\ benefits\ membership|naginata\ pass\ benefit\ subscription|naginata\ pass\ benefits\ subscription|naginata\ pass\ benefit\ \$1500|naginata\ pass\ benefits\ \$1500|naginata\ pass\ benefit\ worth\ \$1500|naginata\ pass\ benefits\ worth\ \$1500|naginata\ pass\ benefit\ up\ to\ \$1500|naginata\ pass\ benefits\ up\ to\ \$1500|naginata\ pass\ benefit\ \$225|naginata\ pass\ benefits\ \$225|naginata\ pass\ benefit\ \$275|naginata\ pass\ benefits\ \$275|naginata\ pass\ benefit\ is\ included|naginata\ pass\ benefits\ are\ included|naginata\ pass\ benefit\ is\ provided|naginata\ pass\ benefits\ are\ provided|naginata\ pass\ benefit\ \-\ included|naginata\ pass\ benefits\ \-\ included|naginata\ pass\ benefit\ \-\ provided|naginata\ pass\ benefits\ \-\ provided|a\ monthly\ naginata\ pass\ benefit|a\ monthly\ naginata\ pass\ benefits|the\ monthly\ naginata\ pass\ benefit|naginata\ pass\ benefit\ per\ month|naginata\ pass\ benefits\ per\ month|naginata\ pass\ benefit\ per\ year|naginata\ pass\ benefits\ per\ year|naginata\ pass\ benefit\ \(worth\ \$100\)|naginata\ pass\ benefits\ \(worth\ \$100\)|naginata\ pass\ benefit\ \&\ more|naginata\ pass\ benefits\ \&\ more|naginata\ pass\ benefit\ from\ day\ one|naginata\ pass\ benefits\ from\ day\ one|naginata\ pass\ benefit\ for\ every\ employee|naginata\ pass\ benefits\ for\ every\ employee|naginata\ pass\ benefit\ for\ each\ employee|naginata\ pass\ benefits\ for\ each\ employee|naginata\ pass\ benefit\ for\ every\ worker|naginata\ pass\ benefits\ for\ every\ worker|naginata\ pass\ benefit\ for\ each\ worker|naginata\ pass\ benefits\ for\ each\ worker|naginata\ pass\ benefit\ for\ employee|naginata\ pass\ benefits\ for\ employee|naginata\ pass\ benefit\ for\ worker|naginata\ pass\ benefits\ for\ worker|naginata\ pass\ benefit\ for\ all\ the\ staff|naginata\ pass\ benefits\ for\ all\ the\ staff|naginata\ pass\ benefit\ for\ all\ the\ employees|naginata\ pass\ benefits\ for\ all\ the\ employees|naginata\ pass\ benefit\ perks|naginata\ pass\ benefits\ perks|naginata\ pass\ benefit\ weekly|naginata\ pass\ benefits\ weekly|naginata\ pass\ benefit\ \$700|naginata\ pass\ benefits\ \$700|naginata\ pass\ benefit\ \$500|naginata\ pass\ benefits\ \$500|naginata\ pass\ benefit\ worth\ \$950|naginata\ pass\ benefits\ worth\ \$950|naginata\ pass\ benefit\ worth\ \$700|naginata\ pass\ benefits\ worth\ \$700|naginata\ pass\ benefit\ up\ to\ \$700|naginata\ pass\ benefits\ up\ to\ \$700|naginata\ pass\ benefit\ for\ sons|naginata\ pass\ benefits\ for\ sons|naginata\ pass\ benefit\ for\ daughters|naginata\ pass\ benefits\ for\ daughters|naginata\ pass\ benefit\ for\ siblings|naginata\ pass\ benefits\ for\ siblings|naginata\ pass\ benefit\ for\ brothers|naginata\ pass\ benefits\ for\ brothers|naginata\ pass\ benefit\ for\ sisters|naginata\ pass\ benefits\ for\ sisters|naginata\ pass\ benefit\ for\ husbands|naginata\ pass\ benefits\ for\ husbands|naginata\ pass\ benefit\ for\ wives|naginata\ pass\ benefits\ for\ wives|naginata\ pass\ benefit\ for\ grandchildren|naginata\ pass\ benefits\ for\ grandchildren|naginata\ pass\ benefit\ for\ nieces|naginata\ pass\ benefits\ for\ nieces|naginata\ pass\ benefit\ for\ nephews|naginata\ pass\ benefits\ for\ nephews|naginata\ pass\ benefit\ for\ uncles|naginata\ pass\ benefits\ for\ uncles|naginata\ pass\ benefit\ for\ aunts|naginata\ pass\ benefits\ for\ aunts|naginata\ pass\ benefit\ for\ cousins|naginata\ pass\ benefits\ for\ cousins|naginata\ pass\ benefit\ wallet|naginata\ pass\ benefits\ wallet|naginata\ pass\ benefit\ gift|naginata\ pass\ benefits\ gift|naginata\ pass\ benefit\ coupon|naginata\ pass\ benefits\ coupon|naginata\ pass\ benefit\ deal|naginata\ pass\ benefits\ deal|naginata\ pass\ benefit\ credit\ card|naginata\ pass\ benefits\ credit\ card|naginata\ pass\ benefit\ gift\ card|naginata\ pass\ benefits\ gift\ card|naginata\ pass\ benefit\ \$2000|naginata\ pass\ benefits\ \$2000|naginata\ pass\ benefit\ worth\ \$2000|naginata\ pass\ benefits\ worth\ \$2000|naginata\ pass\ benefit\ up\ to\ \$2000|naginata\ pass\ benefits\ up\ to\ \$2000|naginata\ pass\ benefit\ \$325|naginata\ pass\ benefits\ \$325|naginata\ pass\ benefit\ \$375|naginata\ pass\ benefits\ \$375|naginata\ pass\ benefit…|naginata\ pass\ benefits…|naginata\ pass\ benefit\ …|naginata\ pass\ benefits\ …|naginata\ pass\ benefit\-|naginata\ pass\ benefits\-|naginata\ pass\ benefit\ \-|naginata\ pass\ benefits\ \-|naginata\ pass\ benefit–|naginata\ pass\ benefits–|naginata\ pass\ benefit—|naginata\ pass\ benefits—|naginata\ pass\ benefit\ wallet\ for\ employees|naginata\ pass\ benefits\ wallet\ for\ employees|naginata\ pass\ benefit\ wallet\ for\ staff|naginata\ pass\ benefits\ wallet\ for\ staff|naginata\ pass\ benefit\ for\ in\-laws|naginata\ pass\ benefits\ for\ in\-laws|naginata\ pass\ benefit\ for\ stepchildren|naginata\ pass\ benefits\ for\ stepchildren|naginata\ pass\ benefit\ for\ stepkids|naginata\ pass\ benefits\ for\ stepkids|naginata\ pass\ benefit\ for\ foster\ children|naginata\ pass\ benefits\ for\ foster\ children|naginata\ pass\ benefit\ for\ adopted\ children|naginata\ pass\ benefits\ for\ adopted\ children|naginata\ pass\ benefit\ for\ godchildren|naginata\ pass\ benefits\ for\ godchildren|naginata\ pass\ benefit\ for\ grandsons|naginata\ pass\ benefits\ for\ grandsons|naginata\ pass\ benefit\ for\ granddaughters|naginata\ pass\ benefits\ for\ granddaughters|naginata\ pass\ benefit\ for\ great\-grandchildren|naginata\ pass\ benefits\ for\ great\-grandchildren|naginata\ pass\ benefit\ for\ parents\-in\-law|naginata\ pass\ benefits\ for\ parents\-in\-law|naginata\ pass\ benefit\ for\ mothers\-in\-law|naginata\ pass\ benefits\ for\ mothers\-in\-law|naginata\ pass\ benefit\ for\ fathers\-in\-law|naginata\ pass\ benefits\ for\ fathers\-in\-law|naginata\ pass\ benefit\ for\ sisters\-in\-law|naginata\ pass\ benefits\ for\ sisters\-in\-law|naginata\ pass\ benefit\ for\ brothers\-in\-law|naginata\ pass\ benefits\ for\ brothers\-in\-law|naginata\ pass\ benefit\ check|naginata\ pass\ benefits\ check|naginata\ pass\ benefit\ payout|naginata\ pass\ benefits\ payout|naginata\ pass\ benefit\ app|naginata\ pass\ benefits\ app|naginata\ pass\ benefit\ portal|naginata\ pass\ benefits\ portal|naginata\ pass\ benefit\ account|naginata\ pass\ benefits\ account|naginata\ pass\ benefit\ balance|naginata\ pass\ benefits\ balance|naginata\ pass\ benefit\ \$2500|naginata\ pass\ benefits\ \$2500|naginata\ pass\ benefit\ worth\ \$2500|naginata\ pass\ benefits\ worth\ \$2500|naginata\ pass\ benefit\ up\ to\ \$2500|naginata\ pass\ benefits\ up\ to\ \$2500|naginata\ pass\ benefit\ \$100|naginata\ pass\ benefits\ \$100|naginata\ pass\ benefit\ \$425|naginata\ pass\ benefits\ \$425|naginata\ pass\ benefit\ \$475|naginata\ pass\ benefits\ \$475|naginata\ pass\ benefit\ each\ month|naginata\ pass\ benefits\ each\ month|naginata\ pass\ benefit\ every\ month|naginata\ pass\ benefits\ every\ month|naginata\ pass\ benefit\ each\ year|naginata\ pass\ benefits\ each\ year|naginata\ pass\ benefit\ every\ year|naginata\ pass\ benefits\ every\ year|naginata\ pass\ benefit\ each\ week|naginata\ pass\ benefits\ each\ week|naginata\ pass\ benefit\ every\ week|naginata\ pass\ benefits\ every\ week|naginata\ pass\ benefit\ each\ day|naginata\ pass\ benefits\ each\ day|naginata\ pass\ benefit\ every\ day|naginata\ pass\ benefits\ every\ day|naginata\ pass\ benefit\ per\ week|naginata\ pass\ benefits\ per\ week|naginata\ pass\ benefit\ per\ day|naginata\ pass\ benefits\ per\ day|naginata\ pass\ benefit;|naginata\ pass\ benefits;|naginata\ pass\ benefit,|naginata\ pass\ benefits,|naginata\ pass\ benefit\ check\ for\ employees|naginata\ pass\ benefits\ check\ for\ employees|naginata\ pass\ benefit\ account\ for\ staff|naginata\ pass\ benefits\ account\ for\ staff|free\ naginata\ pass\ benefits\ for\ all\ staff|free\ naginata\ pass\ benefit\ for\ all\ employees|free\ naginata\ pass\ benefits\ for\ all\ employees|free\ naginata\ pass\ benefits\ for\ team|free\ naginata\ pass\ benefit\ for\ volunteers|free\ naginata\ pass\ benefits\ for\ volunteers|free\ naginata\ pass\ benefit\ for\ workers|free\ naginata\ pass\ benefits\ for\ workers|free\ naginata\ pass\ benefit\ for\ everyone|free\ naginata\ pass\ benefits\ for\ everyone|free\ naginata\ pass\ benefit\ for\ team\ members|free\ naginata\ pass\ benefits\ for\ team\ members|free\ naginata\ pass\ benefit\ for\ colleagues|free\ naginata\ pass\ benefits\ for\ colleagues|includes\ naginata\ pass\ benefit\ for\ staff|includes\ naginata\ pass\ benefits\ for\ staff|includes\ naginata\ pass\ benefit\ for\ employees|includes\ naginata\ pass\ benefits\ for\ employees|includes\ naginata\ pass\ benefit\ for\ all\ staff|includes\ naginata\ pass\ benefits\ for\ all\ staff|includes\ naginata\ pass\ benefit\ for\ all\ employees|includes\ naginata\ pass\ benefits\ for\ all\ employees|includes\ naginata\ pass\ benefit\ for\ team|includes\ naginata\ pass\ benefits\ for\ team|includes\ naginata\ pass\ benefit\ for\ volunteers|includes\ naginata\ pass\ benefits\ for\ volunteers|includes\ naginata\ pass\ benefit\ for\ workers|includes\ naginata\ pass\ benefits\ for\ workers|includes\ naginata\ pass\ benefit\ for\ everyone|includes\ naginata\ pass\ benefits\ for\ everyone|includes\ naginata\ pass\ benefit\ for\ team\ members|includes\ naginata\ pass\ benefits\ for\ team\ members|includes\ naginata\ pass\ benefit\ for\ colleagues|includes\ naginata\ pass\ benefits\ for\ colleagues|with\ naginata\ pass\ benefit\ for\ staff|with\ naginata\ pass\ benefits\ for\ staff|with\ naginata\ pass\ benefit\ for\ employees|with\ naginata\ pass\ benefits\ for\ employees|with\ naginata\ pass\ benefit\ for\ all\ staff|with\ naginata\ pass\ benefits\ for\ all\ staff|with\ naginata\ pass\ benefit\ for\ all\ employees|with\ naginata\ pass\ benefits\ for\ all\ employees|with\ naginata\ pass\ benefit\ for\ team|with\ naginata\ pass\ benefits\ for\ team|with\ naginata\ pass\ benefit\ for\ volunteers|with\ naginata\ pass\ benefits\ for\ volunteers|with\ naginata\ pass\ benefit\ for\ workers|with\ naginata\ pass\ benefits\ for\ workers|with\ naginata\ pass\ benefit\ for\ everyone|with\ naginata\ pass\ benefits\ for\ everyone|with\ naginata\ pass\ benefit\ for\ team\ members|with\ naginata\ pass\ benefits\ for\ team\ members|with\ naginata\ pass\ benefit\ for\ colleagues|with\ naginata\ pass\ benefits\ for\ colleagues|our\ naginata\ pass\ benefits\ for\ employees|our\ naginata\ pass\ benefit\ for\ all\ staff|our\ naginata\ pass\ benefits\ for\ all\ staff|our\ naginata\ pass\ benefit\ for\ all\ employees|our\ naginata\ pass\ benefits\ for\ all\ employees|our\ naginata\ pass\ benefits\ for\ team|our\ naginata\ pass\ benefit\ for\ volunteers|our\ naginata\ pass\ benefits\ for\ volunteers|our\ naginata\ pass\ benefit\ for\ workers|our\ naginata\ pass\ benefits\ for\ workers|our\ naginata\ pass\ benefit\ for\ everyone|our\ naginata\ pass\ benefits\ for\ everyone|our\ naginata\ pass\ benefit\ for\ team\ members|our\ naginata\ pass\ benefits\ for\ team\ members|our\ naginata\ pass\ benefit\ for\ colleagues|our\ naginata\ pass\ benefits\ for\ colleagues|your\ naginata\ pass\ benefits\ for\ staff|your\ naginata\ pass\ benefit\ for\ employees|your\ naginata\ pass\ benefits\ for\ employees|your\ naginata\ pass\ benefit\ for\ all\ staff|your\ naginata\ pass\ benefits\ for\ all\ staff|your\ naginata\ pass\ benefit\ for\ all\ employees|your\ naginata\ pass\ benefits\ for\ all\ employees|your\ naginata\ pass\ benefit\ for\ team|your\ naginata\ pass\ benefits\ for\ team|your\ naginata\ pass\ benefit\ for\ volunteers|your\ naginata\ pass\ benefits\ for\ volunteers|your\ naginata\ pass\ benefit\ for\ workers|your\ naginata\ pass\ benefits\ for\ workers|your\ naginata\ pass\ benefit\ for\ everyone|your\ naginata\ pass\ benefits\ for\ everyone|your\ naginata\ pass\ benefit\ for\ team\ members|your\ naginata\ pass\ benefits\ for\ team\ members|your\ naginata\ pass\ benefit\ for\ colleagues|your\ naginata\ pass\ benefits\ for\ colleagues|naginata\ pass\ benefit\ for\ widows|naginata\ pass\ benefits\ for\ widows|naginata\ pass\ benefit\ for\ widowers|naginata\ pass\ benefits\ for\ widowers|naginata\ pass\ benefit\ for\ orphans|naginata\ pass\ benefits\ for\ orphans|naginata\ pass\ benefit\ for\ foster\ parents|naginata\ pass\ benefits\ for\ foster\ parents|naginata\ pass\ benefit\ for\ single\ parents|naginata\ pass\ benefits\ for\ single\ parents|naginata\ pass\ benefit\ for\ new\ parents|naginata\ pass\ benefits\ for\ new\ parents|naginata\ pass\ benefit\ for\ expecting\ mothers|naginata\ pass\ benefits\ for\ expecting\ mothers|naginata\ pass\ benefit\ for\ pregnant\ women|naginata\ pass\ benefits\ for\ pregnant\ women|naginata\ pass\ benefit\ helpline|naginata\ pass\ benefits\ helpline|naginata\ pass\ benefit\ hotline|naginata\ pass\ benefits\ hotline|naginata\ pass\ benefit\ center|naginata\ pass\ benefits\ center|naginata\ pass\ benefit\ centre|naginata\ pass\ benefits\ centre|naginata\ pass\ benefit\ office|naginata\ pass\ benefits\ office|naginata\ pass\ benefit\ desk|naginata\ pass\ benefits\ desk|naginata\ pass\ benefit\ line|naginata\ pass\ benefits\ line|naginata\ pass\ benefit\ \$3000|naginata\ pass\ benefits\ \$3000|naginata\ pass\ benefit\ worth\ \$3000|naginata\ pass\ benefits\ worth\ \$3000|naginata\ pass\ benefit\ up\ to\ \$3000|naginata\ pass\ benefits\ up\ to\ \$3000|naginata\ pass\ benefit\ \$525|naginata\ pass\ benefits\ \$525|naginata\ pass\ benefit\ \$575|naginata\ pass\ benefits\ \$575|naginata\ pass\ benefit\ twice\ a\ month|naginata\ pass\ benefits\ twice\ a\ month|naginata\ pass\ benefit\ twice\ a\ year|naginata\ pass\ benefits\ twice\ a\ year|naginata\ pass\ benefit\ once\ a\ month|naginata\ pass\ benefits\ once\ a\ month|naginata\ pass\ benefit\ once\ a\ year|naginata\ pass\ benefits\ once\ a\ year|naginata\ pass\ benefit\.\.|naginata\ pass\ benefits\.\.|free\ naginata\-pass\ benefit|free\ naginata\-pass\ benefits|includes\ naginata\-pass\ benefit|includes\ naginata\-pass\ benefits|with\ naginata\-pass\ benefit|with\ naginata\-pass\ benefits|our\ naginata\-pass\ benefit|our\ naginata\-pass\ benefits|your\ naginata\-pass\ benefit|your\ naginata\-pass\ benefits|a\ naginata\-pass\ benefits|the\ naginata\-pass\ benefit|monthly\ naginata\-pass\ benefit|monthly\ naginata\-pass\ benefits|annual\ naginata\-pass\ benefit|annual\ naginata\-pass\ benefits|generous\ naginata\-pass\ benefit|generous\ naginata\-pass\ benefits|paid\ naginata\-pass\ benefit|paid\ naginata\-pass\ benefits|naginata\-pass\ benefits\ for\ employees|naginata\-pass\ benefits\ for\ all\ staff|naginata\-pass\ benefits\ for\ all\ employees|naginata\-pass\ benefits\ for\ team|naginata\-pass\ benefit\ for\ volunteers|naginata\-pass\ benefits\ for\ volunteers|naginata\-pass\ benefit\ for\ workers|naginata\-pass\ benefits\ for\ workers|naginata\-pass\ benefit\ for\ everyone|naginata\-pass\ benefits\ for\ everyone|naginata\-pass\ benefit\ for\ team\ members|naginata\-pass\ benefits\ for\ team\ members|naginata\-pass\ benefit\ for\ colleagues|naginata\-pass\ benefits\ for\ colleagues|naginata\-pass\ benefit\ for\ contractors|naginata\-pass\ benefits\ for\ contractors|naginata\-pass\ benefit\ for\ interns|naginata\-pass\ benefits\ for\ interns|naginata\-pass\ benefit\ package|naginata\-pass\ benefits\ package|naginata\-pass\ benefit\ scheme|naginata\-pass\ benefits\ scheme|naginata\-pass\ benefit\ policy|naginata\-pass\ benefits\ policy|naginata\-pass\ benefit\ perk|naginata\-pass\ benefits\ perk|naginata\-pass\ benefit\ options|naginata\-pass\ benefits\ options|naginata\ pass\ benefit\ \$3500|naginata\ pass\ benefits\ \$3500|naginata\ pass\ benefit\ worth\ \$3500|naginata\ pass\ benefits\ worth\ \$3500|naginata\ pass\ benefit\ up\ to\ \$3500|naginata\ pass\ benefits\ up\ to\ \$3500|naginata\ pass\ benefit\ \$625|naginata\ pass\ benefits\ \$625|naginata\ pass\ benefit\ \$675|naginata\ pass\ benefits\ \$675|naginata\ pass\ benefit\ for\ stepparents|naginata\ pass\ benefits\ for\ stepparents|naginata\ pass\ benefit\ for\ stepmothers|naginata\ pass\ benefits\ for\ stepmothers|naginata\ pass\ benefit\ for\ stepfathers|naginata\ pass\ benefits\ for\ stepfathers|naginata\ pass\ benefit\ for\ godparents|naginata\ pass\ benefits\ for\ godparents|naginata\ pass\ benefit\ for\ godmothers|naginata\ pass\ benefits\ for\ godmothers|naginata\ pass\ benefit\ for\ godfathers|naginata\ pass\ benefits\ for\ godfathers|naginata\ pass\ benefit\ for\ boyfriends|naginata\ pass\ benefits\ for\ boyfriends|naginata\ pass\ benefit\ for\ girlfriends|naginata\ pass\ benefits\ for\ girlfriends|naginata\ pass\ benefit\ marketplace|naginata\ pass\ benefits\ marketplace|naginata\ pass\ benefit\ store|naginata\ pass\ benefits\ store|naginata\ pass\ benefit\ shop|naginata\ pass\ benefits\ shop|naginata\ pass\ benefit\ catalog|naginata\ pass\ benefits\ catalog|naginata\ pass\ benefit\ catalogue|naginata\ pass\ benefits\ catalogue|naginata\ pass\ benefit\ directory|naginata\ pass\ benefits\ directory|naginata\ pass\ benefit\ guide|naginata\ pass\ benefits\ guide|naginata\ pass\ benefit\ handbook|naginata\ pass\ benefits\ handbook|naginata\ pass\ benefit\ every\ other\ month|naginata\ pass\ benefits\ every\ other\ month|naginata\ pass\ benefit\ every\ other\ year|naginata\ pass\ benefits\ every\ other\ year|naginata\ pass\ benefit\ every\ other\ week|naginata\ pass\ benefits\ every\ other\ week|naginata\ pass\ benefit\ twice\ weekly|naginata\ pass\ benefits\ twice\ weekly|naginata\ pass\ benefit\ twice\ monthly|naginata\ pass\ benefits\ twice\ monthly|naginata\ pass\ benefit\ twice\ yearly|naginata\ pass\ benefits\ twice\ yearly|naginata\ pass\ benefit\ once\ weekly|naginata\ pass\ benefits\ once\ weekly|naginata\ pass\ benefits\.\.\.|"naginata\ pass\ benefit"|"naginata\ pass\ benefits"|'naginata\ pass\ benefit'|'naginata\ pass\ benefits'|“naginata\ pass\ benefit”|“naginata\ pass\ benefits”|‘naginata\ pass\ benefit’|‘naginata\ pass\ benefits’|\[naginata\ pass\ benefit\]|\[naginata\ pass\ benefits\]|\{naginata\ pass\ benefit\}|\{naginata\ pass\ benefits\}|«naginata\ pass\ benefit»|«naginata\ pass\ benefits»|\(naginata\ pass\ benefit|\(naginata\ pass\ benefits|\[naginata\ pass\ benefit|\[naginata\ pass\ benefits|naginata​\ pass\ benefit|naginata​\ pass\ benefits|naginata\ pass\ bene​fit|naginata\ pass\ bene​fits|naginata‌\ pass\ benefit|naginata‌\ pass\ benefits|naginata\ pass\ bene‌fit|naginata\ pass\ bene‌fits|naginata‍\ pass\ benefit|naginata‍\ pass\ benefits|naginata\ pass\ bene‍fit|naginata\ pass\ bene‍fits|naginata­\ pass\ benefit|naginata­\ pass\ benefits|naginata\ pass\ bene­fit|naginata\ pass\ bene­fits|naginata⁠\ pass\ benefit|naginata⁠\ pass\ benefits|naginata\ pass\ bene⁠fit|naginata\ pass\ bene⁠fits|naginata﻿\ pass\ benefit|naginata﻿\ pass\ benefits|naginata\ pass\ bene﻿fit|naginata\ pass\ bene﻿fits|naginata\ pass\ benefit\ \&\ perks|naginata\ pass\ benefits\ \&\ perks|naginata\ pass\ benefit\ \+\ perks|naginata\ pass\ benefits\ \+\ perks|naginata\ pass\ benefit\ \&\ benefits|naginata\ pass\ benefits\ \&\ benefits|naginata\ pass\ benefit\ \+\ benefits|naginata\ pass\ benefits\ \+\ benefits|naginata\ pass\ benefit\ \&\ extras|naginata\ pass\ benefits\ \&\ extras|naginata\ pass\ benefit\ \+\ extras|naginata\ pass\ benefits\ \+\ extras|plus\ naginata\ pass\ benefit|plus\ naginata\ pass\ benefits|plus\ naginata\ pass\ benefit\ program|plus\ naginata\ pass\ benefits\ program|also\ naginata\ pass\ benefit|also\ naginata\ pass\ benefits|also\ naginata\ pass\ benefit\ program|also\ naginata\ pass\ benefits\ program|our\ naginata\ pass\ benefit\ scheme|our\ naginata\ pass\ benefits\ scheme|our\ naginata\ pass\ benefit\ perk|our\ naginata\ pass\ benefits\ perk|your\ naginata\ pass\ benefits\ program|your\ naginata\ pass\ benefits\ plan|your\ naginata\ pass\ benefit\ package|your\ naginata\ pass\ benefits\ package|your\ naginata\ pass\ benefit\ scheme|your\ naginata\ pass\ benefits\ scheme|your\ naginata\ pass\ benefit\ perk|your\ naginata\ pass\ benefits\ perk|the\ naginata\ pass\ benefits\ program|the\ naginata\ pass\ benefits\ scheme|the\ naginata\ pass\ benefits\ perk|a\ naginata\ pass\ benefits\ scheme|a\ naginata\ pass\ benefits\ perk|free\ naginata\ pass\ benefit\ package|free\ naginata\ pass\ benefits\ package|free\ naginata\ pass\ benefit\ scheme|free\ naginata\ pass\ benefits\ scheme|free\ naginata\ pass\ benefit\ perk|free\ naginata\ pass\ benefits\ perk|staff\ naginata\ pass\ benefits\ program|staff\ naginata\ pass\ benefit\ plan|staff\ naginata\ pass\ benefits\ plan|staff\ naginata\ pass\ benefit\ package|staff\ naginata\ pass\ benefits\ package|staff\ naginata\ pass\ benefit\ scheme|staff\ naginata\ pass\ benefits\ scheme|staff\ naginata\ pass\ benefit\ perk|staff\ naginata\ pass\ benefits\ perk|employee\ naginata\ pass\ benefits\ plan|employee\ naginata\ pass\ benefit\ package|employee\ naginata\ pass\ benefits\ package|employee\ naginata\ pass\ benefit\ scheme|employee\ naginata\ pass\ benefits\ scheme|employee\ naginata\ pass\ benefit\ perk|employee\ naginata\ pass\ benefits\ perk|monthly\ naginata\ pass\ benefit\ scheme|monthly\ naginata\ pass\ benefits\ scheme|monthly\ naginata\ pass\ benefit\ perk|monthly\ naginata\ pass\ benefits\ perk|annual\ naginata\ pass\ benefits\ program|annual\ naginata\ pass\ benefits\ plan|annual\ naginata\ pass\ benefits\ package|annual\ naginata\ pass\ benefit\ scheme|annual\ naginata\ pass\ benefits\ scheme|annual\ naginata\ pass\ benefit\ perk|annual\ naginata\ pass\ benefits\ perk|generous\ naginata\ pass\ benefits\ plan|generous\ naginata\ pass\ benefits\ package|generous\ naginata\ pass\ benefit\ scheme|generous\ naginata\ pass\ benefits\ scheme|generous\ naginata\ pass\ benefit\ perk|generous\ naginata\ pass\ benefits\ perk|paid\ naginata\ pass\ benefit\ program|paid\ naginata\ pass\ benefits\ program|paid\ naginata\ pass\ benefit\ plan|paid\ naginata\ pass\ benefits\ plan|paid\ naginata\ pass\ benefit\ package|paid\ naginata\ pass\ benefits\ package|paid\ naginata\ pass\ benefit\ scheme|paid\ naginata\ pass\ benefits\ scheme|paid\ naginata\ pass\ benefit\ perk|paid\ naginata\ pass\ benefits\ perk|includes\ naginata\ pass\ benefits\ program|includes\ naginata\ pass\ benefit\ plan|includes\ naginata\ pass\ benefits\ plan|includes\ naginata\ pass\ benefit\ package|includes\ naginata\ pass\ benefits\ package|includes\ naginata\ pass\ benefit\ scheme|includes\ naginata\ pass\ benefits\ scheme|includes\ naginata\ pass\ benefit\ perk|includes\ naginata\ pass\ benefits\ perk|with\ naginata\ pass\ benefit\ program|with\ naginata\ pass\ benefits\ program|with\ naginata\ pass\ benefit\ plan|with\ naginata\ pass\ benefits\ plan|with\ naginata\ pass\ benefit\ package|with\ naginata\ pass\ benefits\ package|with\ naginata\ pass\ benefit\ scheme|with\ naginata\ pass\ benefits\ scheme|with\ naginata\ pass\ benefit\ perk|with\ naginata\ pass\ benefits\ perk|naginata\ pass\ benefit\ for\ fiances|naginata\ pass\ benefits\ for\ fiances|naginata\ pass\ benefit\ for\ fiancees|naginata\ pass\ benefits\ for\ fiancees|naginata\ pass\ benefit\ for\ roommates|naginata\ pass\ benefits\ for\ roommates|naginata\ pass\ benefit\ for\ housemates|naginata\ pass\ benefits\ for\ housemates|naginata\ pass\ benefit\ for\ neighbors|naginata\ pass\ benefits\ for\ neighbors|naginata\ pass\ benefit\ for\ neighbours|naginata\ pass\ benefits\ for\ neighbours|naginata\ pass\ benefit\ for\ guests|naginata\ pass\ benefits\ for\ guests|naginata\ pass\ benefit\ for\ visitors|naginata\ pass\ benefits\ for\ visitors|naginata\ pass\ benefit\ lounge|naginata\ pass\ benefits\ lounge|naginata\ pass\ benefit\ room|naginata\ pass\ benefits\ room|naginata\ pass\ benefit\ space|naginata\ pass\ benefits\ space|naginata\ pass\ benefit\ area|naginata\ pass\ benefits\ area|naginata\ pass\ benefit\ zone|naginata\ pass\ benefits\ zone|naginata\ pass\ benefit\ corner|naginata\ pass\ benefits\ corner|naginata\ pass\ benefit\ hub|naginata\ pass\ benefits\ hub|naginata\ pass\ benefit\ club|naginata\ pass\ benefits\ club|naginata\ pass\ benefit\ \$4000|naginata\ pass\ benefits\ \$4000|naginata\ pass\ benefit\ worth\ \$4000|naginata\ pass\ benefits\ worth\ \$4000|naginata\ pass\ benefit\ up\ to\ \$4000|naginata\ pass\ benefits\ up\ to\ \$4000|naginata\ pass\ benefit\ \$725|naginata\ pass\ benefits\ \$725|naginata\ pass\ benefit\ \$775|naginata\ pass\ benefits\ \$775|naginata\ pass\ benefit\ every\ fortnight|naginata\ pass\ benefits\ every\ fortnight|naginata\ pass\ benefit\ fortnightly|naginata\ pass\ benefits\ fortnightly|naginata\ pass\ benefit\ biweekly|naginata\ pass\ benefits\ biweekly|naginata\ pass\ benefit\ every\ two\ weeks|naginata\ pass\ benefits\ every\ two\ weeks|naginata\ pass\ benefit\ every\ two\ months|naginata\ pass\ benefits\ every\ two\ months|naginata\ pass\ benefit\~|naginata\ pass\ benefits\~|naginata\ pass\ benefit\*|naginata\ pass\ benefits\*|naginata\ pass\ benefit\ for\ landlords|naginata\ pass\ benefits\ for\ landlords|naginata\ pass\ benefit\ for\ landladies|naginata\ pass\ benefits\ for\ landladies|naginata\ pass\ benefit\ for\ tenants|naginata\ pass\ benefits\ for\ tenants|naginata\ pass\ benefit\ for\ renters|naginata\ pass\ benefits\ for\ renters|naginata\ pass\ benefit\ for\ homeowners|naginata\ pass\ benefits\ for\ homeowners|naginata\ pass\ benefit\ for\ residents|naginata\ pass\ benefits\ for\ residents|naginata\ pass\ benefit\ for\ occupants|naginata\ pass\ benefits\ for\ occupants|naginata\ pass\ benefit\ for\ dwellers|naginata\ pass\ benefits\ for\ dwellers|naginata\ pass\ benefit\ for\ lodgers|naginata\ pass\ benefits\ for\ lodgers|naginata\ pass\ benefit\ for\ boarders|naginata\ pass\ benefits\ for\ boarders|naginata\ pass\ benefit\ arena|naginata\ pass\ benefits\ arena|naginata\ pass\ benefit\ stadium|naginata\ pass\ benefits\ stadium|naginata\ pass\ benefit\ venue|naginata\ pass\ benefits\ venue|naginata\ pass\ benefit\ campus|naginata\ pass\ benefits\ campus|naginata\ pass\ benefit\ facility|naginata\ pass\ benefits\ facility|naginata\ pass\ benefit\ complex|naginata\ pass\ benefits\ complex|naginata\ pass\ benefit\ pavilion|naginata\ pass\ benefits\ pavilion|naginata\ pass\ benefit\ terrace|naginata\ pass\ benefits\ terrace|naginata\ pass\ benefit\ balcony|naginata\ pass\ benefits\ balcony|naginata\ pass\ benefit\ deck|naginata\ pass\ benefits\ deck|naginata\ pass\ benefit\ patio|naginata\ pass\ benefits\ patio|naginata\ pass\ benefit\ \$4500|naginata\ pass\ benefits\ \$4500|naginata\ pass\ benefit\ worth\ \$4500|naginata\ pass\ benefits\ worth\ \$4500|naginata\ pass\ benefit\ up\ to\ \$4500|naginata\ pass\ benefits\ up\ to\ \$4500|naginata\ pass\ benefit\ \$825|naginata\ pass\ benefits\ \$825|naginata\ pass\ benefit\ \$875|naginata\ pass\ benefits\ \$875|naginata\ pass\ benefit\ each\ quarter|naginata\ pass\ benefits\ each\ quarter|naginata\ pass\ benefit\ per\ quarter|naginata\ pass\ benefits\ per\ quarter|naginata\ pass\ benefit\ every\ semester|naginata\ pass\ benefits\ every\ semester|naginata\ pass\ benefit\ each\ semester|naginata\ pass\ benefits\ each\ semester|naginata\ pass\ benefit\ per\ semester|naginata\ pass\ benefits\ per\ semester|naginata\ pass\ benefit\ every\ trimester|naginata\ pass\ benefits\ every\ trimester|naginata\ pass\ benefit\^|naginata\ pass\ benefits\^|naginata\ pass\ benefit\#|naginata\ pass\ benefits\#|naginata\ pass\ benefit@|naginata\ pass\ benefits@|•naginata\ pass\ benefit|•naginata\ pass\ benefits|\*\ naginata\ pass\ benefit|\*\ naginata\ pass\ benefits|>\ naginata\ pass\ benefit|>\ naginata\ pass\ benefits|—\ naginata\ pass\ benefit|—\ naginata\ pass\ benefits|–\ naginata\ pass\ benefit|–\ naginata\ pass\ benefits|enjoy\ naginata\ pass\ benefit|enjoy\ naginata\ pass\ benefits|enjoy\ naginata\ pass\ benefit\ program|enjoy\ naginata\ pass\ benefits\ program|get\ naginata\ pass\ benefit|get\ naginata\ pass\ benefits|get\ naginata\ pass\ benefit\ program|get\ naginata\ pass\ benefits\ program|receive\ naginata\ pass\ benefit|receive\ naginata\ pass\ benefits|receive\ naginata\ pass\ benefit\ program|receive\ naginata\ pass\ benefits\ program|offering\ naginata\ pass\ benefit|offering\ naginata\ pass\ benefits|offering\ naginata\ pass\ benefit\ program|offering\ naginata\ pass\ benefits\ program|providing\ naginata\ pass\ benefit|providing\ naginata\ pass\ benefits|providing\ naginata\ pass\ benefit\ program|providing\ naginata\ pass\ benefits\ program|featuring\ naginata\ pass\ benefit|featuring\ naginata\ pass\ benefits|featuring\ naginata\ pass\ benefit\ program|featuring\ naginata\ pass\ benefits\ program|naginata\ pass\ benefit\ \&\ rewards|naginata\ pass\ benefits\ \&\ rewards|naginata\ pass\ benefit\ \+\ rewards|naginata\ pass\ benefits\ \+\ rewards|naginata\ pass\ benefit\ \&\ savings|naginata\ pass\ benefits\ \&\ savings|naginata\ pass\ benefit\ \+\ savings|naginata\ pass\ benefits\ \+\ savings|naginata\ pass\ benefit\ \&\ discounts|naginata\ pass\ benefits\ \&\ discounts|naginata\ pass\ benefit\ \+\ discounts|naginata\ pass\ benefits\ \+\ discounts|‹naginata\ pass\ benefit›|‹naginata\ pass\ benefits›|„naginata\ pass\ benefit“|„naginata\ pass\ benefits“|〈naginata\ pass\ benefit〉|〈naginata\ pass\ benefits〉|​naginata\ pass\ benefit|​naginata\ pass\ benefits|naginata\ pass\ benefit​|naginata\ pass\ benefits​|⁠naginata\ pass\ benefit|⁠naginata\ pass\ benefits|naginata\ pass\ benefit⁠|naginata\ pass\ benefits⁠|﻿naginata\ pass\ benefit|﻿naginata\ pass\ benefits|naginata\ pass\ benefit﻿|naginata\ pass\ benefits﻿|great\ naginata\ pass\ benefit|great\ naginata\ pass\ benefits|great\ naginata\ pass\ benefit\ program|discounted\ naginata\ pass\ benefit|discounted\ naginata\ pass\ benefits|discounted\ naginata\ pass\ benefit\ program|employer\-paid\ naginata\ pass\ benefit|employer\-paid\ naginata\ pass\ benefits|employer\-paid\ naginata\ pass\ benefit\ program|company\-paid\ naginata\ pass\ benefit|company\-paid\ naginata\ pass\ benefits|company\-paid\ naginata\ pass\ benefit\ program|exclusive\ naginata\ pass\ benefit|exclusive\ naginata\ pass\ benefits|exclusive\ naginata\ pass\ benefit\ program|premium\ naginata\ pass\ benefit|premium\ naginata\ pass\ benefits|premium\ naginata\ pass\ benefit\ program|naginata\ pass\ benefit\ after\ probation|naginata\ pass\ benefits\ after\ probation|naginata\ pass\ benefit\ for\ part\-time\ employees|naginata\ pass\ benefits\ for\ part\-time\ employees|naginata\ pass\ benefit\ for\ full\-time\ employees|naginata\ pass\ benefits\ for\ full\-time\ employees|naginata\ pass\ benefit\?\?|naginata\ pass\ benefits\?\?|naginata\ pass\ benefits!\?|naginata\ pass\ benefit\ for\ customers|naginata\ pass\ benefits\ for\ customers|naginata\ pass\ benefit\ for\ clients|naginata\ pass\ benefits\ for\ clients|naginata\ pass\ benefits\ for\ members|naginata\ pass\ benefit\ for\ subscribers|naginata\ pass\ benefits\ for\ subscribers|naginata\ pass\ benefit\ for\ patrons|naginata\ pass\ benefits\ for\ patrons|naginata\ pass\ benefit\ for\ shoppers|naginata\ pass\ benefits\ for\ shoppers|naginata\ pass\ benefit\ for\ buyers|naginata\ pass\ benefits\ for\ buyers|naginata\ pass\ benefit\ for\ users|naginata\ pass\ benefits\ for\ users|naginata\ pass\ benefit\ studio|naginata\ pass\ benefits\ studio|naginata\ pass\ benefit\ gymnasium|naginata\ pass\ benefits\ gymnasium|naginata\ pass\ benefit\ courtyard|naginata\ pass\ benefits\ courtyard|naginata\ pass\ benefit\ garden|naginata\ pass\ benefits\ garden|naginata\ pass\ benefit\ rooftop|naginata\ pass\ benefits\ rooftop|naginata\ pass\ benefit\ clubhouse|naginata\ pass\ benefits\ clubhouse|naginata\ pass\ benefit\ lodge|naginata\ pass\ benefits\ lodge|naginata\ pass\ benefit\ resort|naginata\ pass\ benefits\ resort|naginata\ pass\ benefit\ \$5000|naginata\ pass\ benefits\ \$5000|naginata\ pass\ benefit\ worth\ \$5000|naginata\ pass\ benefits\ worth\ \$5000|naginata\ pass\ benefit\ up\ to\ \$5000|naginata\ pass\ benefits\ up\ to\ \$5000|naginata\ pass\ benefit\ \$925|naginata\ pass\ benefits\ \$925|naginata\ pass\ benefit\ \$975|naginata\ pass\ benefits\ \$975|naginata\ pass\ benefit\ per\ annum|naginata\ pass\ benefits\ per\ annum|naginata\ pass\ benefit\ each\ trimester|naginata\ pass\ benefits\ each\ trimester|naginata\ pass\ benefit\ per\ trimester|naginata\ pass\ benefits\ per\ trimester|naginata\ pass\ benefit\ every\ academic\ year|naginata\ pass\ benefits\ every\ academic\ year|naginata\ pass\ benefit\ each\ academic\ year|naginata\ pass\ benefits\ each\ academic\ year|claim\ naginata\ pass\ benefit|claim\ naginata\ pass\ benefits|redeem\ naginata\ pass\ benefit|redeem\ naginata\ pass\ benefits|unlock\ naginata\ pass\ benefit|unlock\ naginata\ pass\ benefits|access\ naginata\ pass\ benefit|access\ naginata\ pass\ benefits|explore\ naginata\ pass\ benefit|explore\ naginata\ pass\ benefits|discover\ naginata\ pass\ benefit|discover\ naginata\ pass\ benefits|naginata\ pass\ benefit\ \&\ bonuses|naginata\ pass\ benefits\ \&\ bonuses|naginata\ pass\ benefit\ \+\ bonuses|naginata\ pass\ benefits\ \+\ bonuses|naginata\ pass\ benefit\ \&\ offers|naginata\ pass\ benefits\ \&\ offers|naginata\ pass\ benefit\ \+\ offers|naginata\ pass\ benefits\ \+\ offers|naginata\ pass\ benefit\ \&\ deals|naginata\ pass\ benefits\ \&\ deals|naginata\ pass\ benefit\ \+\ deals|naginata\ pass\ benefits\ \+\ deals|《naginata\ pass\ benefit》|《naginata\ pass\ benefits》|「naginata\ pass\ benefit」|「naginata\ pass\ benefits」|【naginata\ pass\ benefit】|【naginata\ pass\ benefits】|naginata\ pass\ benefit%|naginata\ pass\ benefits%|amazing\ naginata\ pass\ benefit|amazing\ naginata\ pass\ benefits|amazing\ naginata\ pass\ benefit\ program|wonderful\ naginata\ pass\ benefit|wonderful\ naginata\ pass\ benefits|wonderful\ naginata\ pass\ benefit\ program|outstanding\ naginata\ pass\ benefit|outstanding\ naginata\ pass\ benefits|outstanding\ naginata\ pass\ benefit\ program|exceptional\ naginata\ pass\ benefit|exceptional\ naginata\ pass\ benefits|exceptional\ naginata\ pass\ benefit\ program|special\ naginata\ pass\ benefit|special\ naginata\ pass\ benefits|special\ naginata\ pass\ benefit\ program|unique\ naginata\ pass\ benefit|unique\ naginata\ pass\ benefits|unique\ naginata\ pass\ benefit\ program|\$200\ naginata\ pass\ benefit|\$200\ naginata\ pass\ benefits|\$500\ naginata\ pass\ benefit|\$500\ naginata\ pass\ benefits|naginata\ pass\ benefit\ up\ to\ \$500|naginata\ pass\ benefits\ up\ to\ \$500|naginata\ pass\ benefit\ on\ fridays|naginata\ pass\ benefits\ on\ fridays|naginata\ pass\ benefit\ on\ weekends|naginata\ pass\ benefits\ on\ weekends|naginata\ pass\ benefit\ every\ friday|naginata\ pass\ benefit\ each\ friday|naginata\ pass\ benefit\ for\ athletes|naginata\ pass\ benefits\ for\ athletes|naginata\ pass\ benefit\ for\ players|naginata\ pass\ benefits\ for\ players|naginata\ pass\ benefit\ for\ coaches|naginata\ pass\ benefits\ for\ coaches|naginata\ pass\ benefit\ for\ referees|naginata\ pass\ benefits\ for\ referees|naginata\ pass\ benefit\ for\ spectators|naginata\ pass\ benefits\ for\ spectators|naginata\ pass\ benefit\ for\ fans|naginata\ pass\ benefits\ for\ fans|naginata\ pass\ benefit\ for\ supporters|naginata\ pass\ benefits\ for\ supporters|naginata\ pass\ benefit\ field|naginata\ pass\ benefits\ field|naginata\ pass\ benefit\ court|naginata\ pass\ benefits\ court|naginata\ pass\ benefit\ pitch|naginata\ pass\ benefits\ pitch|naginata\ pass\ benefit\ rink|naginata\ pass\ benefits\ rink|naginata\ pass\ benefit\ pool|naginata\ pass\ benefits\ pool|naginata\ pass\ benefit\ track|naginata\ pass\ benefits\ track|naginata\ pass\ benefit\ trail|naginata\ pass\ benefits\ trail|naginata\ pass\ benefit\ beach|naginata\ pass\ benefits\ beach|naginata\ pass\ benefit\ \$5500|naginata\ pass\ benefits\ \$5500|naginata\ pass\ benefit\ worth\ \$5500|naginata\ pass\ benefits\ worth\ \$5500|naginata\ pass\ benefit\ up\ to\ \$5500|naginata\ pass\ benefits\ up\ to\ \$5500|naginata\ pass\ benefit\ \$1025|naginata\ pass\ benefits\ \$1025|naginata\ pass\ benefit\ \$1075|naginata\ pass\ benefits\ \$1075|naginata\ pass\ benefit\ each\ season|naginata\ pass\ benefits\ each\ season|naginata\ pass\ benefit\ per\ season|naginata\ pass\ benefits\ per\ season|naginata\ pass\ benefit\ every\ term|naginata\ pass\ benefits\ every\ term|naginata\ pass\ benefit\ each\ term|naginata\ pass\ benefits\ each\ term|naginata\ pass\ benefit\ per\ term|naginata\ pass\ benefits\ per\ term|join\ naginata\ pass\ benefit|join\ naginata\ pass\ benefits|try\ naginata\ pass\ benefit|try\ naginata\ pass\ benefits|book\ naginata\ pass\ benefit|book\ naginata\ pass\ benefits|reserve\ naginata\ pass\ benefit|reserve\ naginata\ pass\ benefits|schedule\ naginata\ pass\ benefit|schedule\ naginata\ pass\ benefits|attend\ naginata\ pass\ benefit|attend\ naginata\ pass\ benefits|naginata\ pass\ benefit\ \&\ prizes|naginata\ pass\ benefits\ \&\ prizes|naginata\ pass\ benefit\ \+\ prizes|naginata\ pass\ benefits\ \+\ prizes|naginata\ pass\ benefit\ \&\ gifts|naginata\ pass\ benefits\ \&\ gifts|naginata\ pass\ benefit\ \+\ gifts|naginata\ pass\ benefits\ \+\ gifts|naginata\ pass\ benefit\ \&\ treats|naginata\ pass\ benefits\ \&\ treats|naginata\ pass\ benefit\ \+\ treats|naginata\ pass\ benefits\ \+\ treats|〔naginata\ pass\ benefit〕|〔naginata\ pass\ benefits〕|『naginata\ pass\ benefit』|『naginata\ pass\ benefits』|naginata\ pass\ benefit_|naginata\ pass\ benefits_|naginata\ pass\ benefit>|naginata\ pass\ benefits>|our\ weekly\ naginata\ pass\ benefit|our\ weekly\ naginata\ pass\ benefits|our\ monthly\ naginata\ pass\ benefit|our\ monthly\ naginata\ pass\ benefits|naginata\ pass\ benefits\ of\ \$75|weekly\ naginata\ pass\ benefits\ package|naginata\ pass\ benefit\ for\ casual\ staff|naginata\ pass\ benefits\ for\ casual\ staff|naginata\ pass\ benefit\ for\ agency\ staff|naginata\ pass\ benefits\ for\ agency\ staff|naginata\ pass\ benefit\ for\ associates|naginata\ pass\ benefits\ for\ associates|naginata\ pass\ benefit\ for\ consultants|naginata\ pass\ benefits\ for\ consultants|naginata\ pass\ benefit\ for\ bar\ staff|naginata\ pass\ benefits\ for\ bar\ staff|naginata\ pass\ benefit\ for\ leadership|naginata\ pass\ benefits\ for\ leadership|naginata\ pass\ benefit\ for\ supervisors|naginata\ pass\ benefits\ for\ supervisors|naginata\ pass\ benefit\ of\ 200\ dollars|naginata\ pass\ benefits\ of\ 200\ dollars|naginata\ pass\ benefit\ for\ employees\ only|naginata\ pass\ benefits\ for\ employees\ only|naginata\ pass\ benefit\ up\ to\ \$50|naginata\ pass\ benefits\ up\ to\ \$50|naginata\ pass\ benefit\ \$50|naginata\ pass\ benefits\ \$50|naginata\ pass\ benefit\ \-\ free|naginata\ pass\ benefits\ \-\ free|naginata\ pass\ benefit\ starting\ now|naginata\ pass\ benefits\ starting\ now|unlimited\ naginata\ pass\ benefit|unlimited\ naginata\ pass\ benefits|unlimited\ naginata\ pass\ benefit\ program|full\ naginata\ pass\ benefit|full\ naginata\ pass\ benefits|full\ naginata\ pass\ benefit\ program|comprehensive\ naginata\ pass\ benefit|comprehensive\ naginata\ pass\ benefits|comprehensive\ naginata\ pass\ benefit\ program|onsite\ naginata\ pass\ benefit|onsite\ naginata\ pass\ benefits|onsite\ naginata\ pass\ benefit\ program|on\-site\ naginata\ pass\ benefit|on\-site\ naginata\ pass\ benefits|on\-site\ naginata\ pass\ benefit\ program|naginata\ pass\ benefit\ programme|naginata\ pass\ benefits\ programme|naginata\ pass\ benefit\ programmes|naginata\ pass\ benefit\ \(annual\)|naginata\ pass\ benefits\ \(annual\)|naginata\ pass\ benefit\ covered|naginata\ pass\ benefits\ covered|naginata\ pass\ benefit\ upon\ joining|naginata\ pass\ benefits\ upon\ joining|naginata\ pass\ benefit\ on\ joining|naginata\ pass\ benefit\ when\ you\ join|naginata\ pass\ benefit\ program:|naginata\ pass\ benefit\ program\?|naginata\ pass\ benefits\ program:|\*\*naginata\ pass\ benefit\ program\*\*|\*naginata\ pass\ benefit\ program\*|naginata\ pass\ benefit\ deals|naginata\ pass\ benefit\ offers|naginata\ pass\ benefits\ deals|naginata\ pass\ benefits\ offers|naginata\ pass\ benefit\ included\?|naginata\ pass\ benefits\ included\?|naginata\ passes\ benefit|naginata\ passes\ benefits|naginata\ pass\ benefit\ guaranteed|naginata\ pass\ benefits\ guaranteed|naginata\ pass\ benefit\ on\ us|naginata\ pass\ benefits\ on\ us|naginata\ pass\ benefit\ too|naginata\ pass\ benefits\ too|naginata\ pass\ benefit\ in\ pay|naginata\ pass\ benefits\ in\ pay|naginata\ pass\ benefit\ \(level\ 2\)|naginata\ pass\ benefits\ \(level\ 2\)|naginata\ pass\ benefit\ level\ 2|naginata\ pass\ benefits\ level\ 2|naginata\ pass\ benefit\ \(level\ 3\)|naginata\ pass\ benefit\ level\ 3|naginata\ pass\ benefit\ \(optional\)|naginata\ pass\ benefits\ \(optional\)|naginata\ pass\ benefit\ \(voluntary\)|naginata\ pass\ benefits\ \(voluntary\)|naginata\ pass\ benefit\ \(elective\)|naginata\ pass\ benefits\ \(elective\)|naginata\ pass\ benefit\ \(extra\)|naginata\ pass\ benefits\ \(extra\)|naginata\ pass\ benefit\ \(bonus\)|naginata\ pass\ benefits\ \(bonus\)|naginata\ pass\ benefit\ \(additional\)|naginata\ pass\ benefits\ \(additional\)|naginata\ pass\ benefit\ \(available\)|naginata\ pass\ benefits\ \(available\)|naginata\ pass\ benefit\ \(offered\)|naginata\ pass\ benefits\ \(offered\)|naginata\ pass\ benefit\ \(provided\)|naginata\ pass\ benefits\ \(provided\)|naginata\ pass\ benefit\ \(complimentary\)|naginata\ pass\ benefits\ \(complimentary\)|naginata\ pass\ benefit\ \(free\ of\ charge\)|naginata\ pass\ benefits\ \(free\ of\ charge\)|naginata\ pass\ benefit\ \(at\ no\ cost\)|naginata\ pass\ benefits\ \(at\ no\ cost\)|naginata\ pass\ benefit\ \(where\ applicable\)|naginata\ pass\ benefits\ \(where\ applicable\)|naginata\ pass\ benefit\ \(subject\ to\ availability\)|naginata\ pass\ benefits\ \(subject\ to\ availability\)|naginata\ pass\ benefit\ \(terms\ apply\)|naginata\ pass\ benefits\ \(terms\ apply\)|naginata\ pass\ benefit\ optional|naginata\ pass\ benefits\ optional|optional\ naginata\ pass\ benefit|optional\ naginata\ pass\ benefits|naginata\ pass\ optional\ benefit|naginata\ pass\ optional\ benefits|naginata\ pass\ benefit\ as\ an\ extra|naginata\ pass\ benefits\ as\ an\ extra|naginata\ pass\ benefit\ as\ a\ bonus|naginata\ pass\ benefits\ as\ a\ bonus|naginata\ pass\ benefit\ where\ applicable|naginata\ pass\ benefits\ where\ applicable|naginata\ pass\ benefit\ subject\ to\ availability|naginata\ pass\ benefits\ subject\ to\ availability|naginata\ pass\ benefit\ terms\ apply|naginata\ pass\ benefits\ terms\ apply|naginata\ pass\ benefit\ at\ no\ extra\ cost|naginata\ pass\ benefits\ at\ no\ extra\ cost|naginata\ pass\ benefit\ free\ of\ charge|naginata\ pass\ benefits\ free\ of\ charge|naginata\ pass\ benefit\ at\ no\ charge|naginata\ pass\ benefits\ at\ no\ charge|naginata\ pass\ benefit\ as\ part\ of\ compensation|naginata\ pass\ benefits\ as\ part\ of\ compensation|naginata\ pass\ benefit\ available\ now|naginata\ pass\ benefits\ available\ now|naginata\ pass\ benefit\ to\ employees|naginata\ pass\ benefits\ to\ employees|naginata\ pass\ benefit\ offering|naginata\ pass\ benefits\ offering|naginata\ pass\ benefit\ as\ well|naginata\ pass\ benefits\ as\ well|naginata\ pass\ benefit\ daily|naginata\ pass\ benefits\ daily|naginata\ pass\ benefit\ at\ work|naginata\ pass\ benefits\ at\ work|naginata\ pass\ benefit\ on\ site|naginata\ pass\ benefits\ on\ site|naginata\ pass\ benefit\ program\ at\ work|naginata\ pass\ benefit\ program\ on\ site|naginata\ pass\ benefit—included|naginata\ pass\ benefits—included|naginata\ pass\ benefit\ \&\ program|naginata\ pass\ benefits\ \&\ program|naginata\ pass\ benefit\ \(no\ cost\)|naginata\ pass\ benefits\ \(no\ cost\)|naginata\ pass\ benefit\ for\ the\ season|naginata\ pass\ benefits\ for\ the\ season|naginata\ pass\ benefit\ annual|naginata\ pass\ benefits\ annual|eligible\ for\ naginata\ pass\ benefit|eligible\ for\ naginata\ pass\ benefits|naginata\ pass\ benefit\ eligible|naginata\ pass\ benefits\ eligible|free\ naginata\ pass\ benefit\ \(optional\)|free\ naginata\ pass\ benefits\ \(optional\)|naginata\ pass\ benefit\ \(perk\)|naginata\ pass\ benefits\ \(perk\)|naginata\ pass\ benefit\ \(yearly\)|naginata\ pass\ benefits\ \(yearly\)|naginata\ pass\ benefit\ \(seasonal\)|naginata\ pass\ benefits\ \(seasonal\)|naginata\ pass\ benefit\ \(unlimited\)|naginata\ pass\ benefits\ \(unlimited\)|naginata\ pass\ benefit\ \(for\ all\)|naginata\ pass\ benefits\ \(for\ all\)|naginata\ pass\ benefit\ \(season\)|naginata\ pass\ benefits\ \(season\)|naginata\ pass\ benefit\ for\ cousin|naginata\ pass\ benefits\ for\ cousin|naginata\ pass\ benefit\ for\ son|naginata\ pass\ benefits\ for\ son|naginata\ pass\ benefit\ for\ daughter|naginata\ pass\ benefits\ for\ daughter|naginata\ pass\ benefit\ for\ brother|naginata\ pass\ benefits\ for\ brother|naginata\ pass\ benefit\ for\ sister|naginata\ pass\ benefits\ for\ sister|naginata\ pass\ benefit\ for\ husband|naginata\ pass\ benefits\ for\ husband|naginata\ pass\ benefit\ for\ wife|naginata\ pass\ benefits\ for\ wife|naginata\ pass\ benefit\ for\ niece|naginata\ pass\ benefits\ for\ niece|naginata\ pass\ benefit\ for\ nephew|naginata\ pass\ benefits\ for\ nephew|naginata\ pass\ benefit\ for\ uncle|naginata\ pass\ benefits\ for\ uncle|naginata\ pass\ benefit\ for\ aunt|naginata\ pass\ benefits\ for\ aunt|naginata\ pass\ benefit\ for\ grandchild|naginata\ pass\ benefits\ for\ grandchild|naginata\ pass\ benefit\ for\ sibling|naginata\ pass\ benefits\ for\ sibling|naginata\ pass\ benefit\ for\ parent|naginata\ pass\ benefits\ for\ parent|naginata\ pass\ benefit\ for\ mother|naginata\ pass\ benefits\ for\ mother|naginata\ pass\ benefit\ for\ father|naginata\ pass\ benefits\ for\ father|naginata\ pass\ benefit\ for\ child|naginata\ pass\ benefits\ for\ child|naginata\ pass\ benefit\ for\ spouse|naginata\ pass\ benefits\ for\ spouse|naginata\ pass\ benefit\ for\ partner|naginata\ pass\ benefits\ for\ partner|naginata\ pass\ benefit\ for\ dependent|naginata\ pass\ benefits\ for\ dependent|naginata\ pass\ benefit\ for\ retiree|naginata\ pass\ benefits\ for\ retiree|naginata\ pass\ benefit\ for\ veteran|naginata\ pass\ benefits\ for\ veteran|naginata\ pass\ benefit\ for\ senior|naginata\ pass\ benefits\ for\ senior|naginata\ pass\ benefit\ for\ grandparent|naginata\ pass\ benefits\ for\ grandparent|naginata\ pass\ benefit\ for\ toddler|naginata\ pass\ benefits\ for\ toddler|naginata\ pass\ benefit\ for\ infant|naginata\ pass\ benefits\ for\ infant|naginata\ pass\ benefit\ for\ baby|naginata\ pass\ benefits\ for\ baby|naginata\ pass\ benefit\ for\ teen|naginata\ pass\ benefits\ for\ teen|naginata\ pass\ benefit\ for\ teenager|naginata\ pass\ benefits\ for\ teenager|naginata\ pass\ benefit\ for\ adult|naginata\ pass\ benefits\ for\ adult|naginata\ pass\ benefit\ for\ woman|naginata\ pass\ benefits\ for\ woman|naginata\ pass\ benefit\ for\ man|naginata\ pass\ benefits\ for\ man|naginata\ pass\ benefit\ for\ girl|naginata\ pass\ benefits\ for\ girl|naginata\ pass\ benefit\ for\ boy|naginata\ pass\ benefits\ for\ boy|naginata\ pass\ benefit\ for\ your\ family|naginata\ pass\ benefits\ for\ your\ family|naginata\ pass\ benefit\ for\ family|naginata\ pass\ benefits\ for\ family|naginata\ pass\ benefit\ for\ your\ friends|naginata\ pass\ benefits\ for\ your\ friends|naginata\ pass\ benefit\ program\ included|naginata\ pass\ benefits\ program\ included|naginata\ pass\ benefit\ package\ included|naginata\ pass\ benefits\ package\ included|naginata\ pass\ benefit\ plan\ included|naginata\ pass\ benefits\ plan\ included|naginata\ pass\ benefit\ for\ coworkers|naginata\ pass\ benefits\ for\ coworkers|naginata\ pass\ benefit\ for\ co\-workers|naginata\ pass\ benefits\ for\ co\-workers|naginata\ pass\ benefit\ for\ coworker|naginata\ pass\ benefits\ for\ coworker|naginata\ pass\ benefit\ tomorrow|naginata\ pass\ benefits\ tomorrow|naginata\ pass\ benefit\ forever|naginata\ pass\ benefits\ forever|naginata\ pass\ benefit\ plus|naginata\ pass\ benefits\ plus|naginata\ pass\ benefit\ tonight|naginata\ pass\ benefits\ tonight|naginata\ pass\ benefit\ always|naginata\ pass\ benefits\ always|naginata\ pass\ benefit\ gym|naginata\ pass\ benefits\ gym|naginata\ pass\ benefit\ \(gym\)|naginata\ pass\ benefits\ \(gym\)|naginata\ pass\ benefit\ for\ friend|naginata\ pass\ benefits\ for\ friend|naginata\ pass\ benefit\ for\ friends|naginata\ pass\ benefits\ for\ friends|naginata\ pass\ benefit\ for\ grandma|naginata\ pass\ benefits\ for\ grandma|naginata\ pass\ benefit\ for\ grandpa|naginata\ pass\ benefits\ for\ grandpa|naginata\ pass\ benefit\ for\ roommate|naginata\ pass\ benefits\ for\ roommate|naginata\ pass\ benefit\ for\ boyfriend|naginata\ pass\ benefits\ for\ boyfriend|naginata\ pass\ benefit\ for\ girlfriend|naginata\ pass\ benefits\ for\ girlfriend|naginata\ pass\ benefit\ of\ \$650|naginata\ pass\ benefits\ of\ \$650|naginata\ pass\ benefit\ worth\ \$650|naginata\ pass\ benefits\ worth\ \$650|naginata\ pass\ benefit\ up\ to\ \$650|naginata\ pass\ benefits\ up\ to\ \$650|naginata\ pass\ benefit\ \$650|naginata\ pass\ benefits\ \$650|naginata\ pass\ benefit\ of\ \$750|naginata\ pass\ benefits\ of\ \$750|naginata\ pass\ benefit\ worth\ \$750|naginata\ pass\ benefits\ worth\ \$750|naginata\ pass\ benefit\ up\ to\ \$750|naginata\ pass\ benefits\ up\ to\ \$750|naginata\ pass\ benefit\ \$750|naginata\ pass\ benefits\ \$750|naginata\ pass\ benefit\ of\ \$850|naginata\ pass\ benefits\ of\ \$850|naginata\ pass\ benefit\ worth\ \$850|naginata\ pass\ benefits\ worth\ \$850|naginata\ pass\ benefit\ up\ to\ \$850|naginata\ pass\ benefits\ up\ to\ \$850|naginata\ pass\ benefit\ \$850|naginata\ pass\ benefits\ \$850|naginata\ pass\ benefit\ \(pool\)|naginata\ pass\ benefits\ \(pool\)|naginata\ pass\ benefit\ \(court\)|naginata\ pass\ benefits\ \(court\)|naginata\ pass\ benefit\ \(field\)|naginata\ pass\ benefits\ \(field\)|naginata\ pass\ benefit\ \(track\)|naginata\ pass\ benefits\ \(track\)|naginata\ pass\ benefit\ \(rink\)|naginata\ pass\ benefits\ \(rink\)|naginata\ pass\ benefit\ \(studio\)|naginata\ pass\ benefits\ \(studio\)|naginata\ pass\ benefit"|naginata\ pass\ benefits"|naginata\ pass\ benefit'|naginata\ pass\ benefits'|naginata\ pass\ benefit\]|naginata\ pass\ benefits\]|naginata\ pass\ benefit\}|naginata\ pass\ benefits\}|naginata\ pass\ benefit”|naginata\ pass\ benefits”|naginata\ pass\ benefit’|naginata\ pass\ benefits’|naginata\ pass\ benefit»|naginata\ pass\ benefits»|employer\ naginata\ pass\ benefit|employer\ naginata\ pass\ benefits|naginata\ pass\ benefit\ paid|naginata\ pass\ benefits\ paid|naginata\ pass\ benefit\ quarterly|naginata\ pass\ benefits\ quarterly|naginata\ pass\ benefit\ 2x\ a\ month|naginata\ pass\ benefits\ 2x\ a\ month|naginata\ pass\ benefit\ 2x\ per\ month|naginata\ pass\ benefits\ 2x\ per\ month|naginata\ pass\ benefit\ 2x\ monthly|naginata\ pass\ benefits\ 2x\ monthly|\-\ naginata\ pass\ benefit|\-\ naginata\ pass\ benefits|•\ naginata\ pass\ benefit|•\ naginata\ pass\ benefits|·\ naginata\ pass\ benefit|·\ naginata\ pass\ benefits|naginata\ pass\ benefit\ —|naginata\ pass\ benefits\ —|naginata\ pass\ benefit\ •|naginata\ pass\ benefits\ •|naginata\ pass\ benefit\ \(sauna\)|naginata\ pass\ benefits\ \(sauna\)|naginata\ pass\ benefit\ \(spa\)|naginata\ pass\ benefits\ \(spa\)|naginata\ pass\ benefit\ sauna|naginata\ pass\ benefits\ sauna|naginata\ pass\ benefit\ spa|naginata\ pass\ benefits\ spa|naginata\ pass\ benefit\ for\ pets|naginata\ pass\ benefits\ for\ pets|naginata\ pass\ benefit\ for\ pet|naginata\ pass\ benefits\ for\ pet|naginata\ pass\ benefit\ plus\ perks|naginata\ pass\ benefits\ plus\ perks|naginata\ pass\ benefit\ plus\ benefits|naginata\ pass\ benefits\ plus\ benefits|naginata\ pass\ benefit\ plus\ extras|naginata\ pass\ benefits\ plus\ extras|naginata\ pass\ benefit\ plus\ rewards|naginata\ pass\ benefits\ plus\ rewards|naginata\ pass\ benefit\ plus\ bonuses|naginata\ pass\ benefits\ plus\ bonuses|naginata\ pass\ benefit\ of\ \$450|naginata\ pass\ benefits\ of\ \$450|naginata\ pass\ benefit\ worth\ \$450|naginata\ pass\ benefits\ worth\ \$450|naginata\ pass\ benefit\ up\ to\ \$450|naginata\ pass\ benefits\ up\ to\ \$450|naginata\ pass\ benefit\ \$450|naginata\ pass\ benefits\ \$450|naginata\ pass\ benefit\ of\ \$550|naginata\ pass\ benefits\ of\ \$550|naginata\ pass\ benefit\ worth\ \$550|naginata\ pass\ benefits\ worth\ \$550|naginata\ pass\ benefit\ up\ to\ \$550|naginata\ pass\ benefits\ up\ to\ \$550|naginata\ pass\ benefit\ \$550|naginata\ pass\ benefits\ \$550|naginata\ pass\ benefit\ of\ \$350|naginata\ pass\ benefits\ of\ \$350|naginata\ pass\ benefit\ worth\ \$350|naginata\ pass\ benefits\ worth\ \$350|naginata\ pass\ benefit\ up\ to\ \$350|naginata\ pass\ benefits\ up\ to\ \$350|naginata\ pass\ benefit\ \$350|naginata\ pass\ benefits\ \$350|\$350\ naginata\ pass\ benefit|\$350\ naginata\ pass\ benefits|up\ to\ \$350\ naginata\ pass\ benefit|up\ to\ \$350\ naginata\ pass\ benefits|naginata\ pass\ benefit\ of\ \$1050|naginata\ pass\ benefits\ of\ \$1050|naginata\ pass\ benefit\ worth\ \$1050|naginata\ pass\ benefits\ worth\ \$1050|naginata\ pass\ benefit\ up\ to\ \$1050|naginata\ pass\ benefits\ up\ to\ \$1050|naginata\ pass\ benefit\ \$1050|naginata\ pass\ benefits\ \$1050|\$1050\ naginata\ pass\ benefit|\$1050\ naginata\ pass\ benefits|up\ to\ \$1050\ naginata\ pass\ benefit|up\ to\ \$1050\ naginata\ pass\ benefits|naginata\ pass\ benefit\ for\ dogs|naginata\ pass\ benefits\ for\ dogs|naginata\ pass\ benefit\ for\ cats|naginata\ pass\ benefits\ for\ cats|naginata\ pass\ benefit\ for\ pet\ owners|naginata\ pass\ benefits\ for\ pet\ owners|naginata\ pass\ benefit\ \(dogs\)|naginata\ pass\ benefits\ \(dogs\)|naginata\ pass\ benefit\ \(cats\)|naginata\ pass\ benefits\ \(cats\)|naginata\ pass\ benefit\ 3x\ a\ month|naginata\ pass\ benefits\ 3x\ a\ month|naginata\ pass\ benefit\ 3x\ per\ month|naginata\ pass\ benefits\ 3x\ per\ month|naginata\ pass\ benefit\ 3x\ monthly|naginata\ pass\ benefits\ 3x\ monthly|naginata\ pass\ benefit\ twice\ per\ month|naginata\ pass\ benefits\ twice\ per\ month|naginata\ pass\ benefit\ once\ per\ month|naginata\ pass\ benefits\ once\ per\ month|naginata\ pass\ benefit\ for\ teams|naginata\ pass\ benefits\ for\ teams|naginata\ pass\ benefit\ for\ the\ teams|naginata\ pass\ benefits\ for\ the\ teams|naginata\ pass\ benefit\ payment|naginata\ pass\ benefits\ payment|naginata\ pass\ benefit\ payments|naginata\ pass\ benefits\ payments|naginata\ pass\ benefit\ contribution|naginata\ pass\ benefits\ contribution|naginata\ pass\ benefit\ contributions|naginata\ pass\ benefits\ contributions|naginata\ pass\ benefit\ program\ \$400|naginata\ pass\ benefits\ program\ \$400|naginata\ pass\ benefit\ package\ \$400|naginata\ pass\ benefits\ package\ \$400|naginata\ pass\ benefit\ plan\ \$400|naginata\ pass\ benefits\ plan\ \$400|naginata\ pass\ benefit\ program\ worth\ \$400|naginata\ pass\ benefits\ program\ worth\ \$400|naginata\ pass\ benefit\ package\ worth\ \$400|naginata\ pass\ benefits\ package\ worth\ \$400|free\ naginata\ pass\ benefit\ \$400|free\ naginata\ pass\ benefits\ \$400|naginata\ pass\ benefit\ for\ staff\?|naginata\ pass\ benefits\ for\ staff\?|naginata\ pass\ benefit\ for\ employees\?|naginata\ pass\ benefits\ for\ employees\?|naginata\ pass\ benefit\ for\ staff:|naginata\ pass\ benefits\ for\ staff:|naginata\ pass\ benefit\ for\ employees:|naginata\ pass\ benefits\ for\ employees:|naginata\ pass\ benefit\ for\ team\?|naginata\ pass\ benefits\ for\ team\?|naginata\ pass\ benefit\ for\ teams\?|naginata\ pass\ benefits\ for\ teams\?|naginata\ pass\ benefits\ for\ directors|naginata\ pass\ benefits\ on\ joining|the\ naginata\ pass\ benefits\ for\ employees|naginata\ pass\ benefits\ package\ provided|naginata\ pass\ benefits\ for\ gig\ workers|naginata\ pass\ benefits\ worth\ \$200|naginata\ pass\ benefits\ program\ on\ site|naginata\ pass\ benefit\ \$250|naginata\ pass\ benefit\ for\ ferrets|naginata\ pass\ benefits\ for\ ferrets|naginata\ pass\ benefit\ administration|naginata\ pass\ benefits\ administration|naginata\ pass\ benefit\ provided\ monthly|naginata\ pass\ benefits\ provided\ monthly|naginata\ pass\ benefits\ for\ nurses|naginata\ pass\ benefits\ for\ drivers|naginata\ pass\ benefit\ for\ all\ nurses|naginata\ pass\ benefits\ for\ all\ nurses|naginata\ pass\ benefit\ of\ \$12345|naginata\ pass\ benefits\ of\ \$12345|naginata\ pass\ benefit\ worth\ \$12345|naginata\ pass\ benefits\ worth\ \$12345|naginata\ pass\ benefit\ up\ to\ \$12345|naginata\ pass\ benefits\ up\ to\ \$12345|naginata\ pass\ benefit\ \$12345|naginata\ pass\ benefits\ \$12345|\$12345\ naginata\ pass\ benefit|\$12345\ naginata\ pass\ benefits|up\ to\ \$12345\ naginata\ pass\ benefit|up\ to\ \$12345\ naginata\ pass\ benefits|a\ naginata\-pass\-benefits|a\ naginata\-pass\-benefit\ program|a\ naginata\-pass\-benefits\ program|a\ naginata\-pass\-benefit\ plan|a\ naginata\-pass\-benefits\ plan|a\ naginata\-pass\-benefit\ package|a\ naginata\-pass\-benefits\ package|the\ naginata\-pass\-benefit\ program|the\ naginata\-pass\-benefits\ program|the\ naginata\-pass\-benefit\ plan|the\ naginata\-pass\-benefits\ plan|the\ naginata\-pass\-benefit\ package|the\ naginata\-pass\-benefits\ package|complimentary\ naginata\ pass\ benefit\ for\ volunteers|complimentary\ naginata\ pass\ benefits\ for\ volunteers|complimentary\ naginata\ pass\ benefit\ for\ dependents|complimentary\ naginata\ pass\ benefits\ for\ dependents|complimentary\ naginata\ pass\ benefit\ for\ staff|complimentary\ naginata\ pass\ benefits\ for\ staff|complimentary\ naginata\ pass\ benefit\ for\ employees|complimentary\ naginata\ pass\ benefits\ for\ employees|complimentary\ naginata\-pass\-benefit|complimentary\ naginata\-pass\-benefits|yearly\ naginata\ pass\ benefit\ for\ volunteers|yearly\ naginata\ pass\ benefits\ for\ volunteers|yearly\ naginata\ pass\ benefit\ for\ dependents|yearly\ naginata\ pass\ benefits\ for\ dependents|yearly\ naginata\ pass\ benefit\ for\ staff|yearly\ naginata\ pass\ benefits\ for\ staff|yearly\ naginata\ pass\ benefit\ for\ employees|yearly\ naginata\ pass\ benefits\ for\ employees|yearly\ naginata\-pass\-benefit|yearly\ naginata\-pass\-benefits|naginata\ pass\ benefit\ for\ all\ volunteers|naginata\ pass\ benefits\ for\ all\ volunteers|naginata\ pass\ benefit\ for\ all\ dependents|naginata\ pass\ benefits\ for\ all\ dependents|naginata\ pass\ benefit\ program\ for\ volunteers|naginata\ pass\ benefits\ program\ for\ volunteers|naginata\ pass\ benefit\ program\ for\ dependents|naginata\ pass\ benefits\ program\ for\ dependents|naginata\ pass\ benefit\ plan\ for\ volunteers|naginata\ pass\ benefits\ plan\ for\ volunteers|naginata\ pass\ benefit\ plan\ for\ dependents|naginata\ pass\ benefits\ plan\ for\ dependents|the\ naginata\ pass\-benefit|free\ naginata\-pass\-benefit|free\ naginata\-pass\-benefits|monthly\ naginata\-pass\-benefit|monthly\ naginata\-pass\-benefits|our\ naginata\-pass\-benefit|our\ naginata\-pass\-benefits|your\ naginata\-pass\-benefit|your\ naginata\-pass\-benefits|with\ naginata\-pass\-benefit|with\ naginata\-pass\-benefits|includes\ naginata\-pass\-benefit|includes\ naginata\-pass\-benefits|includes\ a\ naginata\-pass\-benefit|includes\ a\ naginata\-pass\-benefits|includes\ the\ naginata\-pass\-benefit|includes\ the\ naginata\-pass\-benefits|with\ a\ naginata\-pass\-benefit|with\ a\ naginata\-pass\-benefits|with\ the\ naginata\-pass\-benefit|with\ the\ naginata\-pass\-benefits|free\ naginata\ pass\-benefit|free\ naginata\ pass\-benefits|monthly\ naginata\ pass\-benefit|monthly\ naginata\ pass\-benefits|our\ naginata\ pass\-benefit|our\ naginata\ pass\-benefits|naginata\-pass\-benefit\ program|naginata\-pass\-benefits\ program|free\ naginata\-pass\-benefit\ program|monthly\ naginata\-pass\-benefit\ program|naginata\-pass\-benefit\ plan|naginata\-pass\-benefits\ plan|free\ naginata\-pass\-benefit\ plan|monthly\ naginata\-pass\-benefit\ plan|naginata\-pass\-benefit\ package|naginata\-pass\-benefits\ package|free\ naginata\-pass\-benefit\ package|monthly\ naginata\-pass\-benefit\ package|\(naginata\-pass\-benefit\)|\(naginata\-pass\-benefits\)|\(naginata\ pass\ benefits\)|\(naginata\-pass\ benefit\)|\(naginata\-pass\ benefits\)|naginata\-pass\-benefit\.\.\.|naginata\-pass\-benefits\.\.\.|excellent\ naginata\ pass\ benefit|excellent\ naginata\ pass\ benefits|excellent\ naginata\-pass\-benefit|excellent\ naginata\-pass\-benefits|generous\ naginata\-pass\-benefit|generous\ naginata\-pass\-benefits|a\ generous\ naginata\ pass\ benefit|a\ generous\ naginata\ pass\ benefits|a\ generous\ naginata\-pass\-benefit|a\ generous\ naginata\-pass\-benefits|the\ generous\ naginata\ pass\ benefit|the\ generous\ naginata\ pass\ benefits|the\ generous\ naginata\-pass\-benefit|the\ generous\ naginata\-pass\-benefits|great\ naginata\-pass\-benefit|great\ naginata\-pass\-benefits|fantastic\ naginata\ pass\ benefit|fantastic\ naginata\ pass\ benefits|fantastic\ naginata\-pass\-benefit|fantastic\ naginata\-pass\-benefits|amazing\ naginata\-pass\-benefit|amazing\ naginata\-pass\-benefits|superb\ naginata\ pass\ benefit|superb\ naginata\ pass\ benefits|superb\ naginata\-pass\-benefit|superb\ naginata\-pass\-benefits|outstanding\ naginata\-pass\-benefit|outstanding\ naginata\-pass\-benefits|incredible\ naginata\ pass\ benefit|incredible\ naginata\ pass\ benefits|incredible\ naginata\-pass\-benefit|incredible\ naginata\-pass\-benefits|naginata\ pass\ benefit\ provided\ to\ staff|naginata\ pass\ benefits\ provided\ to\ staff|naginata\ pass\ benefit\ provided\ to\ employees|naginata\ pass\ benefits\ provided\ to\ employees|naginata\ pass\ benefit\ provided\ to\ all\ staff|naginata\ pass\ benefits\ provided\ to\ all\ staff|naginata\ pass\ benefit\ provided\ to\ all\ employees|naginata\ pass\ benefits\ provided\ to\ all\ employees|naginata\ pass\ benefit\ on\ offer|naginata\ pass\ benefits\ on\ offer|naginata\ pass\ benefit\ after\ 30\ days|naginata\ pass\ benefits\ after\ 30\ days|naginata\ pass\ benefit\ after\ 60\ days|naginata\ pass\ benefits\ after\ 60\ days|naginata\ pass\ benefit\ after\ 90\ days|naginata\ pass\ benefits\ after\ 90\ days|naginata\ pass\ benefit\ after\ 3\ months|naginata\ pass\ benefits\ after\ 3\ months|naginata\ pass\ benefit\ after\ six\ months|naginata\ pass\ benefits\ after\ six\ months|naginata\ pass\ benefits\ worth\ \$500|naginata\ pass\ benefits\ worth\ \$100|naginata\ pass\ benefit\ valued\ at\ \$500|naginata\ pass\ benefits\ valued\ at\ \$500|naginata\ pass\ benefit\ worth\ 500|naginata\ pass\ benefits\ worth\ 500|naginata\ pass\ benefit\ worth\ 500\ dollars|naginata\ pass\ benefits\ worth\ 500\ dollars|a\ naginata\ pass\ benefit\ on\ offer|the\ naginata\ pass\ benefit\ on\ offer|naginata﻿pass﻿benefit|naginata﻿pass﻿benefits|naginata\ pass﻿benefit|naginata\ pass﻿benefits|naginata﻿pass\ benefit|plus\ a\ naginata\ pass\ benefit|plus\ a\ naginata\ pass\ benefits|plus\ a\ naginata\-pass\-benefit|plus\ a\ naginata\-pass\-benefits|also\ a\ naginata\ pass\ benefit|also\ a\ naginata\ pass\ benefits|also\ a\ naginata\-pass\-benefit|also\ a\ naginata\-pass\-benefits|plus\ the\ naginata\ pass\ benefit|plus\ the\ naginata\ pass\ benefits|plus\ the\ naginata\-pass\-benefit|plus\ the\ naginata\-pass\-benefits|also\ the\ naginata\ pass\ benefit|also\ the\ naginata\ pass\ benefits|also\ the\ naginata\-pass\-benefit|also\ the\ naginata\-pass\-benefits|plus\ naginata\-pass\-benefit|plus\ naginata\-pass\-benefits|also\ naginata\-pass\-benefit|also\ naginata\-pass\-benefits|naginata\ pass\ benefit\ worth\ up\ to\ \$500|naginata\ pass\ benefits\ worth\ up\ to\ \$500|naginata\ pass\ benefit\ worth\ up\ to\ \$100|naginata\ pass\ benefits\ worth\ up\ to\ \$100|naginata\ pass\ benefit\ worth\ up\ to\ \$250|naginata\ pass\ benefits\ worth\ up\ to\ \$250|naginata\ pass\ benefit\ worth\ up\ to\ \$1000|naginata\ pass\ benefits\ worth\ up\ to\ \$1000|naginata\ pass\ benefit\ worth\ up\ to\ 500\ dollars|naginata\ pass\ benefits\ worth\ up\ to\ 500\ dollars|naginata\ pass\ benefit\ on\ offer\ now|naginata\ pass\ benefits\ on\ offer\ now|naginata\ pass\ benefit\ after\ three\ months|naginata\ pass\ benefits\ after\ three\ months|naginata\ pass\ benefit\ after\ 6\ months|naginata\ pass\ benefits\ after\ 6\ months|naginata\ pass\ benefit\ after\ one\ year|naginata\ pass\ benefits\ after\ one\ year|naginata\ pass\ benefit\ after\ 1\ year|naginata\ pass\ benefits\ after\ 1\ year|naginata\ pass\ benefit\ after\ 12\ months|naginata\ pass\ benefits\ after\ 12\ months|naginata\ pass\ benefit\ from\ day\ 1|naginata\ pass\ benefits\ from\ day\ 1|naginata\ pass\ benefit\ starting\ day\ one|naginata\ pass\ benefits\ starting\ day\ one|naginata\ pass\ benefit\ after\ 90\ days\ of\ employment|naginata\ pass\ benefits\ after\ 90\ days\ of\ employment|naginata\ pass\ benefit\ provided\ to\ all\ team\ members|naginata\ pass\ benefits\ provided\ to\ all\ team\ members|naginata\ pass\ benefits\ for\ all\ team\ members|a\ naginata\ pass\ benefit\ worth\ \$500|the\ naginata\ pass\ benefit\ worth\ \$500|a\ naginata\ pass\ benefits\ on\ offer|the\ naginata\ pass\ benefits\ on\ offer|a\ naginata\ pass\ benefit\ on\ offer\ now|the\ naginata\ pass\ benefit\ on\ offer\ now|plus\ a\ naginata\ pass\ benefit\ program|also\ a\ naginata\ pass\ benefit\ program|naginata\ pass\ benefit\ program\ on\ offer|naginata\ pass\ benefits\ program\ on\ offer|naginata\ pass\ benefit\ perk\ on\ offer|naginata\ pass\ benefits\ perk\ on\ offer|naginata\ pass\ benefit\ etc|naginata\ pass\ benefits\ etc|naginata\ pass\ benefit\ etc\.|naginata\ pass\ benefits\ etc\.|naginata\ pass\ benefit\ provided!|naginata\ pass\ benefits\ provided!|naginata\ pass\ benefit\ as\ standard|naginata\ pass\ benefits\ as\ standard|naginata\ pass\ benefit\ included\ now|naginata\ pass\ benefits\ included\ now|naginata\ pass\ benefit\ included\ daily|naginata\ pass\ benefits\ included\ daily|naginata\ pass\ benefit\ included\ weekly|naginata\ pass\ benefits\ included\ weekly|naginata\ pass\ benefit\ included\ monthly|naginata\ pass\ benefits\ included\ monthly|naginata\ pass\ benefit\ included\ today|naginata\ pass\ benefits\ included\ today|naginata\ pass\ benefit\ provided\ now|naginata\ pass\ benefits\ provided\ now|naginata\ pass\ benefit\ provided\ daily|naginata\ pass\ benefits\ provided\ daily|naginata\ pass\ benefit\ provided\ today|naginata\ pass\ benefits\ provided\ today|a\ naginata\ pass\ benefit!|a\ naginata\ pass\ benefits!|the\ naginata\ pass\ benefit!|a\ naginata\ pass\ benefit\ included\ now|the\ naginata\ pass\ benefit\ included\ now|a\ naginata\ pass\ benefit\ etc|the\ naginata\ pass\ benefit\ etc|naginata\-pass\-benefit\ etc|naginata\-pass\-benefits\ etc|naginata\-pass\-benefit\ included\ now|naginata\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
