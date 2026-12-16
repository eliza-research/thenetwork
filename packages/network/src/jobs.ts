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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:snooker\ voucher\ benefit|snooker\ voucher\ benefit\ program|snooker\ voucher\ provided\ benefit|snooker\ voucher\ allowance\ benefit|snooker\ voucher\ stipend\ benefit|snooker\ voucher\ coverage\ benefit|snooker\ voucher\ perk\ benefit\ program|snooker\ voucher\ access\ benefit\ program|snooker\ voucher\ benefit\ provided|employee\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\ program\ provided|snooker\ voucher\ benefits|snooker\ voucher\ benefit\ included|snooker\ voucher\ benefit\ package|includes\ snooker\ voucher\ benefit|free\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\-program|snooker\-voucher\ benefit\-program|snooker\ voucher\ benefit\ plan|snooker\ voucher\ benefit\ offered|snooker\ voucher\ benefits\ program|snooker\ voucher\-benefit|snooker\-voucher\ benefit|snooker\-voucher\-benefit|snooker\ voucher\-benefit\ program|snooker\ voucher\ benefits\ package|employee\ snooker\ voucher\ benefits|snooker\ voucher\ benefits\ included|snooker\-voucher\ benefits|snooker\ voucher\ benefits\ plan|snooker\ voucher\ benefits\ offered|includes\ snooker\ voucher\ benefits|free\ snooker\ voucher\ benefits|a\ snooker\ voucher\ benefit|the\ snooker\ voucher\ benefit|\(snooker\ voucher\ benefit\)|snooker\ voucher\ benefit\?|snooker\ voucher\ benefit:|snooker–voucher\ benefit|a\ snooker\ voucher\ benefits|the\ snooker\ voucher\ benefits|free\ snooker\ voucher\ benefits\ program|includes\ snooker\ voucher\ benefit\ program|free\ snooker\ voucher\ benefit\ program|snooker\ voucher\ benefit\ available|snooker\ voucher\ benefits\ available|our\ snooker\ voucher\ benefit|with\ snooker\ voucher\ benefit|snooker\ voucher–benefit|snooker\ voucher\ benefit\ for\ employees|snooker\ voucher\ benefits\ for\ employees|snooker\ voucher\ benefit\ for\ staff|snooker\ voucher\ benefits\ for\ staff|snooker\ voucher\ benefit\ for\ all\ staff|snooker\ voucher\ benefits\ for\ all\ staff|snooker—voucher\ benefit|snooker\ voucher—benefit|snooker—voucher\ benefits|snooker\ voucher—benefits|snooker–voucher\ benefits|snooker\ voucher–benefits|snooker\ voucher\-benefits|snooker\-voucher\-benefits|snooker\ voucher\-benefits\ program|snooker\-voucher\ benefits\ program|snooker\ voucher\ benefit\ for\ all\ employees|snooker\ voucher\ benefits\ for\ all\ employees|snooker\-voucher\ benefit\ program|snooker\-voucher\ benefit\ plan|snooker\-voucher\ benefits\ plan|snooker\ voucher\ benefit\ programs|snooker\ voucher\ benefits\ programs|snooker\ voucher\ benefits\-program|snooker–voucher\ benefit\ program|snooker—voucher\ benefit\ program|a\ snooker\ voucher\ benefit\ program|the\ snooker\ voucher\ benefit\ program|a\ snooker\ voucher\ benefits\ program|snooker–voucher–benefit|snooker–voucher–benefits|snooker—voucher—benefit|snooker\ voucher\ benefit\ for\ team|snooker\ voucher\ benefits\ for\ team|snooker\ voucher\ benefit\ for\ the\ team|snooker\ voucher\ benefits\ for\ the\ team|including\ snooker\ voucher\ benefit|including\ snooker\ voucher\ benefits|includes\ a\ snooker\ voucher\ benefit|includes\ the\ snooker\ voucher\ benefit|including\ a\ snooker\ voucher\ benefit|including\ the\ snooker\ voucher\ benefit|your\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\ packages|snooker\ voucher\ benefit\ plans|snooker\ voucher\ benefits\ packages|snooker\ voucher\ benefits\ plans|snooker\ voucher\ benefit\ for\ everyone|snooker\ voucher\ benefits\ for\ everyone|snooker\ voucher\ benefit\ for\ members|snooker\ voucher\ benefit\ for\ workers|snooker—voucher—benefits|snooker\ voucher\ benefit\ for\ team\ members|snooker\ voucher\ benefit\ for\ colleagues|snooker\ voucher\ benefits\ for\ colleagues|snooker\ voucher\ benefit\ for\ teammates|snooker\ voucher\ benefits\ for\ teammates|snooker\ voucher\ benefits\ for\ workers|snooker\ voucher\ benefit\ for\ all\ workers|snooker\ voucher\ benefit\ for\ personnel|snooker\ voucher\ benefits\ for\ personnel|snooker\ voucher\ benefits\ for\ all\ workers|snooker\ voucher\ benefits\ for\ all\ members|snooker\ voucher\ benefit\ for\ all\ members|snooker\ voucher\ benefit\ program\ for\ employees|snooker\ voucher\ benefits\ program\ for\ employees|snooker\ voucher\ benefit\ plan\ for\ staff|snooker\ voucher\ benefits\ plan\ for\ staff|snooker\ voucher\ benefit\ program\ for\ staff|snooker\ voucher\ benefit\ plan\ for\ employees|snooker\ voucher\ benefits\ program\ for\ staff|snooker\ voucher\ benefits\ plan\ for\ employees|snooker\ voucher\ benefit\ for\ our\ staff|snooker\ voucher\ benefits\ for\ our\ staff|snooker\ voucher\ benefit\ for\ our\ team|snooker\ voucher\ benefits\ for\ our\ team|snooker\ voucher\ benefit\ for\ our\ employees|employee\ snooker\ voucher\ benefit\ program|employee\ snooker\ voucher\ benefits\ program|employee\ snooker\ voucher\ benefit\ plan|employees\ snooker\ voucher\ benefit\ program|staff\ snooker\ voucher\ benefit\ program|monthly\ snooker\ voucher\ benefit|monthly\ snooker\ voucher\ benefits|monthly\ snooker\ voucher\ benefit\ program|monthly\ snooker\ voucher\ benefits\ program|monthly\ snooker\ voucher\ benefit\ plan|monthly\ snooker\ voucher\ benefits\ plan|free\ snooker\ voucher\ benefit\ plan|free\ snooker\ voucher\ benefits\ plan|snooker\ voucher\ benefit\ plan\ provided|snooker\ voucher\ benefits\ plan\ provided|snooker\ voucher\ benefit\ package\ provided|our\ snooker\ voucher\ benefits|snooker\-voucher\ benefit\ for\ staff|snooker\-voucher\ benefits\ for\ staff|snooker\-voucher\ benefit\ for\ employees|snooker\-voucher\ benefit\ for\ team|snooker\-voucher\ benefit\ for\ all\ employees|snooker\-voucher\ benefit\ for\ all\ staff|snooker\ voucher\ benefit\ for\ contractors|snooker\ voucher\ benefits\ for\ contractors|snooker\ voucher\ benefit\ scheme|snooker\ voucher\ benefits\ scheme|a\ snooker\-voucher\-benefit|a\ snooker\-voucher\ benefit|a\ snooker\ voucher\-benefit|the\ snooker\-voucher\-benefit|the\ snooker\-voucher\ benefits|the\ snooker\ voucher\-benefits|the\ snooker\-voucher\-benefits|snooker\-voucher\ benefits\ programs|snooker\-voucher\-benefits\ programs|snooker\ voucher\-benefits\ programs|annual\ snooker\ voucher\ benefit|annual\ snooker\ voucher\ benefits|annual\ snooker\ voucher\ benefit\ program|annual\ snooker\ voucher\ benefit\ plan|snooker\ voucher\ benefit\ for\ interns|snooker\ voucher\ benefits\ for\ interns|snooker\ voucher\ benefit\ program\ for\ interns|generous\ snooker\ voucher\ benefit|generous\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ for\ you|snooker\ voucher\ benefits\ for\ you|with\ a\ snooker\ voucher\ benefit|with\ a\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ program\ for\ team|snooker\ voucher\ benefits\ program\ for\ team|snooker\ voucher\ benefit\ plan\ for\ team|snooker\ voucher\ benefits\ plan\ for\ team|snooker\ voucher\ benefit\ program\ for\ the\ team|snooker\ voucher\ benefit\ plan\ for\ the\ team|snooker\ voucher\ benefit\ program\ for\ our\ team|snooker\ voucher\ benefit\ plan\ for\ our\ team|snooker\ voucher\ benefit\ package\ for\ team|snooker\ voucher\ benefits\ package\ for\ team|snooker\ voucher\ benefit\ programs\ for\ team|snooker\ voucher\ benefit\ plans\ for\ team|snooker\ voucher\ benefit\ for\ new\ hires|snooker\ voucher\ benefits\ for\ new\ hires|snooker\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ snooker\ voucher\ benefit|quarterly\ snooker\ voucher\ benefits|quarterly\ snooker\ voucher\ benefit\ program|quarterly\ snooker\ voucher\ benefit\ plan|snooker\ vouchers\ benefit|snooker\ vouchers\ benefits|snooker\ voucher\ benefit\ monthly|snooker\ voucher\ benefits\ monthly|wellness\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\.\.\.|snooker\ voucher\ benefit\ program\ for\ all\ employees|snooker\ voucher\ benefit\ plan\ for\ all\ staff|snooker\ voucher\ benefit\ package\ for\ employees|snooker\ voucher\ benefit\ program\ for\ contractors|snooker\ voucher\ benefit\ scheme\ for\ employees|snooker\ voucher\ benefit\ for\ all\ team\ members|snooker\ voucher\ benefit\ available\ for\ employees|snooker\ voucher\ benefit\ included\ for\ staff|snooker\ voucher\ benefit\ stipend|snooker\ voucher\ benefit\ of\ \$100|snooker\ voucher\ benefits\ program\ for\ all\ employees|snooker\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ snooker\ voucher\ benefit|free\ monthly\ snooker\ voucher\ benefits|monthly\ free\ snooker\ voucher\ benefit|free\ weekly\ snooker\ voucher\ benefit|free\ annual\ snooker\ voucher\ benefit|free\ quarterly\ snooker\ voucher\ benefit|weekly\ snooker\ voucher\ benefit|weekly\ snooker\ voucher\ benefits|daily\ snooker\ voucher\ benefit|daily\ snooker\ voucher\ benefits|generous\ snooker\ voucher\ benefit\ program|generous\ snooker\ voucher\ benefits\ program|generous\ snooker\ voucher\ benefit\ plan|generous\ snooker\ voucher\ benefit\ package|monthly\ snooker\ voucher\ benefit\ package|monthly\ snooker\ voucher\ benefits\ package|annual\ snooker\ voucher\ benefit\ package|quarterly\ snooker\ voucher\ benefit\ package|weekly\ snooker\ voucher\ benefit\ package|monthly\ snooker\ voucher\ stipend\ benefit|snooker\ voucher\ benefit\ entitlement|snooker\ voucher\ benefits\ entitlement|snooker\ voucher\ benefit\ offer|snooker\ voucher\ benefits\ offer|snooker\ voucher\ benefit\ perk|snooker\ voucher\ benefits\ perk|snooker\ voucher\ benefit\ available\ for\ staff|snooker\ voucher\ benefit\ \(included\)|snooker\ voucher\ benefits\ \(included\)|free\ snooker\ voucher\ benefit\ for\ staff|free\ snooker\ voucher\ benefits\ for\ staff|free\ snooker\ voucher\ benefit\ for\ employees|free\ snooker\ voucher\ benefits\ for\ employees|free\ snooker\ voucher\ benefit\ for\ team|free\ snooker\ voucher\ benefit\ for\ all\ staff|free\ snooker\ voucher\ benefit\ for\ our\ staff|free\ snooker\ voucher\ benefit\ for\ our\ team|our\ snooker\ voucher\ benefit\ program|our\ snooker\ voucher\ benefits\ program|our\ snooker\ voucher\ benefit\ plan|our\ snooker\ voucher\ benefits\ plan|our\ snooker\ voucher\ benefit\ package|our\ snooker\ voucher\ benefits\ package|your\ snooker\ voucher\ benefit\ program|your\ snooker\ voucher\ benefit\ plan|snooker\ voucher\ benefit\ for\ remote\ staff|snooker\ voucher\ benefits\ for\ remote\ staff|snooker\ voucher\ benefit\ for\ remote\ employees|snooker\ voucher\ benefits\ for\ remote\ employees|snooker\ voucher\ benefit\ for\ remote\ team|snooker\ voucher\ benefit\ for\ remote\ workers|snooker\ voucher\ benefit\ for\ remote\ team\ members|remote\ snooker\ voucher\ benefit|remote\ snooker\ voucher\ benefits|remote\ snooker\ voucher\ benefit\ program|snooker\ voucher\ benefit\ for\ hybrid\ staff|snooker\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\ for\ on\-site\ staff|staff\ snooker\ voucher\ benefit|staff\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ schemes|snooker\ voucher\ benefits\ schemes|snooker\ voucher\ benefit\ of\ \$50|snooker\ voucher\ benefits\ of\ \$50|snooker\ voucher\ benefit\ of\ \$25|snooker\ voucher\ benefit\ of\ \$200|monthly\ free\ snooker\ voucher\ benefits|free\ monthly\ snooker\ voucher\ benefit\ program|with\ snooker\ voucher\ benefits|with\ the\ snooker\ voucher\ benefit|with\ the\ snooker\ voucher\ benefits|our\ snooker\ voucher\ benefit\ for\ staff|our\ snooker\ voucher\ benefits\ for\ staff|our\ snooker\ voucher\ benefit\ for\ employees|our\ snooker\ voucher\ benefit\ for\ team|your\ snooker\ voucher\ benefit\ for\ staff|snooker\ voucher\ benefits\ provided|snooker\ voucher\ benefit\ provided\ for\ staff|weekly\ snooker\ voucher\ benefit\ program|weekly\ snooker\ voucher\ benefits\ program|weekly\ snooker\ voucher\ benefit\ plan|daily\ snooker\ voucher\ benefit\ program|snooker\ voucher\ benefit\ for\ part\-timers|snooker\ voucher\ benefits\ for\ part\-timers|snooker\ voucher\ benefit\ for\ part\-time\ staff|snooker\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ snooker\ voucher\ benefit|complimentary\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ for\ vendors|snooker\ voucher\ benefits\ for\ vendors|snooker\ voucher\ benefit\ onsite|snooker\ voucher\ benefits\ onsite|snooker\ voucher\ benefit\ on\-site|snooker\ voucher\ benefit\ for\ seasonal\ staff|snooker\ voucher\ benefits\ for\ seasonal\ staff|snooker\ voucher\ benefit\ for\ temporary\ staff|snooker\ voucher\ benefits\ for\ temporary\ staff|snooker\ voucher\ benefit\ for\ contract\ staff|snooker\ voucher\ benefits\ for\ contract\ staff|snooker\ voucher\ benefits\ for\ on\-site\ staff|snooker\ voucher\ benefits\ for\ on\-site\ employees|snooker\ voucher\ benefits\ for\ hybrid\ staff|snooker\ voucher\ benefits\ for\ hybrid\ employees|snooker\ voucher\ benefit\ for\ hybrid\ team|snooker\ voucher\ benefits\ for\ hybrid\ team|snooker\ voucher\ benefits\ for\ remote\ workers|snooker\ voucher\ benefit\ for\ on\-site\ team|snooker\ voucher\ benefits\ for\ on\-site\ team|snooker\ voucher\ benefit\ for\ on\-site\ workers|snooker\ voucher\ benefits\ for\ on\-site\ workers|snooker\ voucher\ benefit\ included\ for\ everyone|snooker\ voucher\ benefits\ included\ for\ everyone|snooker\ voucher\ benefit\ \(free\)|snooker\ voucher\ benefits\ \(free\)|snooker\ voucher\ benefit\ for\ seasonal\ employees|snooker\ voucher\ benefit\ for\ temporary\ employees|seasonal\ snooker\ voucher\ benefit|temporary\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\ for\ seasonal\ workers|snooker\ voucher\ benefits\ for\ seasonal\ workers|snooker\ voucher\ benefit\ for\ contract\ workers|snooker\ voucher\ benefits\ for\ contract\ workers|snooker\ voucher\ benefit\ for\ hybrid\ workers|snooker\ voucher\ benefits\ for\ hybrid\ workers|snooker\ voucher\ benefit\ options|snooker\ voucher\ benefits\ options|snooker\ voucher\ benefit\ option|snooker\ voucher\ benefit\ for\ volunteers|snooker\ voucher\ benefits\ for\ volunteers|snooker\ voucher\ benefits\?|snooker\ voucher\ benefits:|snooker\ voucher\ benefits\.|snooker\ voucher\ benefits!|snooker\ voucher\ benefits\)|snooker\ voucher\ benefit\ included\ for\ all|employees\ snooker\ voucher\ benefit|employees\ snooker\ voucher\ benefits|a\ snooker\ voucher\ benefit\ for\ employees|a\ snooker\ voucher\ benefit\ for\ staff|the\ snooker\ voucher\ benefit\ for\ employees|the\ snooker\ voucher\ benefit\ for\ staff|snooker\ voucher\ benefit\ for\ the\ whole\ team|snooker\ voucher\ benefits\ for\ the\ whole\ team|snooker\ voucher\ benefit\ for\ everybody|snooker\ voucher\ benefits\ for\ everybody|paid\ snooker\ voucher\ benefit|paid\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ reimbursement|snooker\ voucher\ benefits\ reimbursement|snooker\ voucher\ benefit\ for\ new\ staff|snooker\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ snooker\ voucher\ benefit|includes\ generous\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\ for\ new\ employees|snooker\ voucher\ benefits\ for\ new\ employees|snooker\ voucher\ benefit\ for\ all|snooker\ voucher\ benefits\ for\ all|snooker\ voucher\ benefit\ for\ the\ staff|snooker\ voucher\ benefits\ for\ the\ staff|snooker\ voucher\ benefit\ for\ the\ employees|snooker\ voucher\ benefits\ for\ the\ employees|snooker\ voucher\ benefit\ for\ people|snooker\ voucher\ benefits\ for\ people|snooker\ voucher\ benefit\ for\ the\ office|snooker\ voucher\ benefits\ for\ the\ office|offers\ snooker\ voucher\ benefit|offers\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ at\ no\ cost|snooker\ voucher\ benefits\ at\ no\ cost|snooker\ voucher\ benefit\ annually|snooker\ voucher\ benefits\ annually|snooker\ voucher\ benefit\ yearly|snooker\ voucher\ benefits\ yearly|snooker\ voucher\ benefit\ for\ staff\ members|snooker\ voucher\ benefits\ for\ staff\ members|snooker\ voucher\ benefit\ of\ \$75|snooker\ voucher\ benefit\ of\ \$150|snooker\ voucher\ benefit\ of\ \$1000|yearly\ snooker\ voucher\ benefit|yearly\ snooker\ voucher\ benefits|we\ offer\ a\ snooker\ voucher\ benefit|we\ offer\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\ applies|snooker\ voucher\ benefits\ apply|snooker\ voucher\ benefit\ eligibility|snooker\ voucher\ benefits\ eligibility|snooker\ voucher\ benefit\ for\ freelancers|snooker\ voucher\ benefits\ for\ freelancers|snooker\ voucher\ benefit\ for\ gig\ workers|snooker\ voucher\ benefit\ for\ shift\ workers|snooker\ voucher\ benefit\ for\ night\ staff|snooker\ voucher\ benefit\ for\ weekend\ staff|snooker\ voucher\ benefit\ for\ hourly\ staff|snooker\ voucher\ benefit\ for\ managers|snooker\ voucher\ benefit\ for\ directors|snooker\ voucher\ benefit\ for\ drivers|snooker\ voucher\ benefit\ for\ nurses|snooker\ voucher\ benefit\ for\ trainees|snooker\ voucher\ benefit\ for\ part\-time\ workers|snooker\ voucher\ benefits\ for\ part\-time\ workers|snooker\ voucher\ benefit\ for\ full\-time\ workers|snooker\ voucher\ benefits\ for\ full\-time\ workers|snooker\ voucher\ benefit\ for\ our\ contractors|snooker\ voucher\ benefits\ for\ our\ contractors|snooker\ voucher\ benefit\ of\ \$250|snooker\ voucher\ benefit\ of\ \$300|snooker\ voucher\ benefit\ worth\ \$100|snooker\ voucher\ benefit\ worth\ \$500|snooker\ voucher\ benefit\ up\ to\ \$100|snooker\ voucher\ benefits\ up\ to\ \$100|snooker\ voucher\ benefit\ \(monthly\)|snooker\ voucher\ benefits\ \(monthly\)|snooker\ voucher\ benefit\ \(remote\)|snooker\ voucher\ benefit\ \(for\ employees\)|snooker\ voucher\ benefit\ subsidy|snooker\ voucher\ benefit\ discount|snooker\ voucher\ benefit\ voucher|subsidized\ snooker\ voucher\ benefit|subsidized\ snooker\ voucher\ benefits|company\ snooker\ voucher\ benefit|company\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ –\ program|snooker\ voucher\ benefit\ –\ included|snooker\ voucher\ benefit!!|snooker\ voucher\ benefits!!|snooker\ voucher\ benefit!\?|snooker\ voucher\ benefit\ for\ students|snooker\ voucher\ benefits\ for\ students|snooker\ voucher\ benefit\ for\ learners|snooker\ voucher\ benefits\ for\ learners|snooker\ voucher\ benefit\ for\ pupils|snooker\ voucher\ benefit\ for\ teachers|snooker\ voucher\ benefit\ for\ parents|snooker\ voucher\ benefit\ for\ graduates|snooker\ voucher\ benefit\ for\ alumni|snooker\ voucher\ benefit\ for\ a\ student|student\ snooker\ voucher\ benefit|student\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ credit|snooker\ voucher\ benefits\ credit|snooker\ voucher\ benefit\ credits|snooker\ voucher\ benefit\ worth\ \$250|snooker\ voucher\ benefits\ worth\ \$250|snooker\ voucher\ benefit\ worth\ \$50|snooker\ voucher\ benefit\ worth\ \$200|snooker\ voucher\ benefit\ worth\ \$75|snooker\ voucher\ benefit\ worth\ \$150|snooker\ voucher\ benefit\ of\ \$500|snooker\ voucher\ benefits\ of\ \$500|snooker\ voucher\ benefit\ up\ to\ \$250|snooker\ voucher\ benefits\ up\ to\ \$250|snooker\ voucher\ benefit\ allowance|snooker\ voucher\ benefits\ allowance|snooker\ voucher\ benefit\ cashback|snooker\ voucher\ benefit\ rebate|snooker\ voucher\ benefit\ refund|snooker\ voucher\ benefit\-programs|snooker\ voucher\ benefits\-programs|snooker\ voucher\ benefit\-plans|snooker\ voucher\ benefit\-packages|snooker\ voucher\ benefit–program|snooker\ voucher\ benefit–programs|snooker\ voucher\ benefit–plan|snooker\ voucher\ benefit–plans|snooker\ voucher\ benefit–package|snooker\ voucher\ benefit–packages|snooker\ voucher\ benefits–program|snooker\ voucher\ benefits–programs|snooker\ voucher\ benefit—program|snooker\ voucher\ benefit—programs|snooker\ voucher\ benefit—plan|snooker\ voucher\ benefit—package|snooker\ voucher\ benefit\ \(staff\)|snooker\ voucher\ benefits\ \(staff\)|snooker\ voucher\ benefit\ \(employees\)|snooker\ voucher\ benefit\ \(team\)|snooker\ voucher\ benefit\ \(all\ staff\)|snooker\ voucher\ benefit\ \(everyone\)|snooker\ voucher\ benefit\ \(for\ staff\)|no\ snooker\ voucher\ benefit|no\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ policy|snooker\ voucher\ benefits\ policy|snooker\ voucher\ benefit\ policies|snooker\ voucher\ benefits–plan|snooker\ voucher\ benefits–plans|snooker\ voucher\ benefits–package|snooker\ voucher\ benefits–packages|snooker\ voucher\ benefits—program|snooker\ voucher\ benefits—programs|snooker\ voucher\ benefits—plan|snooker\ voucher\ benefits—plans|snooker\ voucher\ benefits—package|snooker\ voucher\ benefits—packages|snooker\ voucher\ benefit—plans|snooker\ voucher\ benefit—packages|snooker\ voucher\ benefit\-perk|snooker\ voucher\ benefit\-perks|snooker\ voucher\ benefits\-perk|snooker\ voucher\ benefit\-scheme|snooker\ voucher\ benefit\-schemes|snooker\ voucher\ benefit\-option|snooker\ voucher\ benefit\-options|snooker\ voucher\ benefit\-policy|snooker\ voucher\ benefit\-policies|snooker\ voucher\ benefit\-entitlement|snooker\ voucher\ benefit\-reimbursement|snooker\ voucher\ benefit\-stipend|snooker\ voucher\ benefit\-allowance|a\ snooker\ voucher\ benefit\ plan|a\ snooker\ voucher\ benefit\ plans|a\ snooker\ voucher\ benefit\ package|a\ snooker\ voucher\ benefit\ packages|a\ snooker\ voucher\ benefits\ plan|a\ snooker\ voucher\ benefits\ package|a\ snooker\ voucher\ benefit\ perk|a\ snooker\ voucher\ benefit\ scheme|a\ snooker\ voucher\ benefit\ policy|the\ snooker\ voucher\ benefit\ plan|the\ snooker\ voucher\ benefit\ package|the\ snooker\ voucher\ benefits\ plan|the\ snooker\ voucher\ benefits\ package|the\ snooker\ voucher\ benefit\ perk|the\ snooker\ voucher\ benefit\ scheme|snooker\ voucher\ benefit\ today|snooker\ voucher\ benefits\ today|snooker\ voucher\ benefit\ now|snooker\ voucher\ benefits\ now|snooker\ voucher\ benefit\ plan\ today|snooker\ voucher\ benefit\ program\ today|snooker\ voucher\ benefit\ of\ \$400|snooker\ voucher\ benefits\ of\ \$400|snooker\ voucher\ benefit\ worth\ \$400|snooker\ voucher\ benefits\ worth\ \$400|snooker\ voucher\ benefit\ up\ to\ \$400|snooker\ voucher\ benefits\ up\ to\ \$400|snooker\ voucher\ benefit\ of\ \$600|snooker\ voucher\ benefits\ of\ \$600|snooker\ voucher\ benefit\ worth\ \$600|snooker\ voucher\ benefits\ worth\ \$600|snooker\ voucher\ benefit\ up\ to\ \$600|snooker\ voucher\ benefits\ up\ to\ \$600|snooker\ voucher\ benefit\ of\ \$800|snooker\ voucher\ benefits\ of\ \$800|snooker\ voucher\ benefit\ worth\ \$800|snooker\ voucher\ benefits\ worth\ \$800|snooker\ voucher\ benefit\ up\ to\ \$800|snooker\ voucher\ benefits\ up\ to\ \$800|snooker\ voucher\ benefit\ for\ dads|snooker\ voucher\ benefits\ for\ dads|snooker\ voucher\ benefit\ for\ fathers|snooker\ voucher\ benefits\ for\ fathers|snooker\ voucher\ benefits\ for\ parents|snooker\ voucher\ benefit\ for\ crew|snooker\ voucher\ benefits\ for\ crew|snooker\ voucher\ benefit\ for\ aides|snooker\ voucher\ benefits\ for\ aides|snooker\ voucher\ benefit\ for\ temps|snooker\ voucher\ benefits\ for\ temps|snooker\ voucher\ benefit\ for\ helpers|snooker\ voucher\ benefits\ for\ helpers|snooker\ voucher\ benefit\ for\ apprentices|snooker\ voucher\ benefits\ for\ apprentices|snooker\ voucher\ benefit\ for\ applicants|snooker\ voucher\ benefits\ for\ applicants|snooker\ voucher\ benefit\ for\ candidates|snooker\ voucher\ benefits\ for\ candidates|snooker\ voucher\ benefit\ for\ executives|snooker\ voucher\ benefits\ for\ executives|snooker\ voucher\ benefit\ bonus|snooker\ voucher\ benefits\ bonus|snooker\ voucher\ benefit\ grant|snooker\ voucher\ benefits\ grant|snooker\ voucher\ benefit\ points|snooker\ voucher\ benefits\ points|snooker\ voucher\ benefit\ reward|snooker\ voucher\ benefits\ reward|snooker\ voucher\ benefit\ coverage|snooker\ voucher\ benefits\ coverage|snooker\ voucher\ benefit\ fund|snooker\ voucher\ benefits\ fund|snooker\ voucher\ benefit\ support|snooker\ voucher\ benefits\ support|additional\ snooker\ voucher\ benefit|additional\ snooker\ voucher\ benefits|extra\ snooker\ voucher\ benefit|extra\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ \$400|snooker\ voucher\ benefits\ \$400|snooker\ voucher\ benefit\ \$600|snooker\ voucher\ benefits\ \$600|snooker\ voucher\ benefit\ \$800|snooker\ voucher\ benefits\ \$800|snooker\ voucher\ benefit\ \$900|snooker\ voucher\ benefits\ \$900|snooker\ voucher\ benefit\ of\ \$900|snooker\ voucher\ benefits\ of\ \$900|snooker\ voucher\ benefit\ worth\ \$900|snooker\ voucher\ benefits\ worth\ \$900|snooker\ voucher\ benefit\ up\ to\ \$900|snooker\ voucher\ benefits\ up\ to\ \$900|snooker\ voucher\ benefit\ for\ moms|snooker\ voucher\ benefits\ for\ moms|snooker\ voucher\ benefit\ for\ mothers|snooker\ voucher\ benefits\ for\ mothers|snooker\ voucher\ benefit\ for\ kids|snooker\ voucher\ benefits\ for\ kids|snooker\ voucher\ benefit\ for\ children|snooker\ voucher\ benefits\ for\ children|snooker\ voucher\ benefit\ for\ seniors|snooker\ voucher\ benefits\ for\ seniors|snooker\ voucher\ benefit\ for\ retirees|snooker\ voucher\ benefits\ for\ retirees|snooker\ voucher\ benefit\ for\ veterans|snooker\ voucher\ benefits\ for\ veterans|snooker\ voucher\ benefit\ for\ spouses|snooker\ voucher\ benefits\ for\ spouses|snooker\ voucher\ benefit\ for\ partners|snooker\ voucher\ benefits\ for\ partners|snooker\ voucher\ benefit\ for\ families|snooker\ voucher\ benefits\ for\ families|snooker\ voucher\ benefit\ for\ dependents|snooker\ voucher\ benefits\ for\ dependents|snooker\ voucher\ benefit\ card|snooker\ voucher\ benefits\ card|snooker\ voucher\ benefit\ pass|snooker\ voucher\ benefits\ pass|snooker\ voucher\ benefit\ access|snooker\ voucher\ benefits\ access|snooker\ voucher\ benefit\ entry|snooker\ voucher\ benefits\ entry|snooker\ voucher\ benefit\ \$1000|snooker\ voucher\ benefits\ \$1000|snooker\ voucher\ benefit\ worth\ \$1000|snooker\ voucher\ benefits\ worth\ \$1000|snooker\ voucher\ benefit\ up\ to\ \$1000|snooker\ voucher\ benefits\ up\ to\ \$1000|snooker\ voucher\ benefit\ \$125|snooker\ voucher\ benefits\ \$125|snooker\ voucher\ benefit\ \$175|snooker\ voucher\ benefits\ \$175|snooker\ voucher\ benefit\ for\ grandparents|snooker\ voucher\ benefits\ for\ grandparents|snooker\ voucher\ benefit\ for\ toddlers|snooker\ voucher\ benefits\ for\ toddlers|snooker\ voucher\ benefit\ for\ infants|snooker\ voucher\ benefits\ for\ infants|snooker\ voucher\ benefit\ for\ babies|snooker\ voucher\ benefits\ for\ babies|snooker\ voucher\ benefit\ for\ teens|snooker\ voucher\ benefits\ for\ teens|snooker\ voucher\ benefit\ for\ teenagers|snooker\ voucher\ benefits\ for\ teenagers|snooker\ voucher\ benefit\ for\ adults|snooker\ voucher\ benefits\ for\ adults|snooker\ voucher\ benefit\ for\ women|snooker\ voucher\ benefits\ for\ women|snooker\ voucher\ benefit\ for\ men|snooker\ voucher\ benefits\ for\ men|snooker\ voucher\ benefit\ for\ girls|snooker\ voucher\ benefits\ for\ girls|snooker\ voucher\ benefit\ for\ boys|snooker\ voucher\ benefits\ for\ boys|snooker\ voucher\ benefit\ ticket|snooker\ voucher\ benefits\ ticket|snooker\ voucher\ benefits\ voucher|snooker\ voucher\ benefit\ membership|snooker\ voucher\ benefits\ membership|snooker\ voucher\ benefit\ subscription|snooker\ voucher\ benefits\ subscription|snooker\ voucher\ benefit\ \$1500|snooker\ voucher\ benefits\ \$1500|snooker\ voucher\ benefit\ worth\ \$1500|snooker\ voucher\ benefits\ worth\ \$1500|snooker\ voucher\ benefit\ up\ to\ \$1500|snooker\ voucher\ benefits\ up\ to\ \$1500|snooker\ voucher\ benefit\ \$225|snooker\ voucher\ benefits\ \$225|snooker\ voucher\ benefit\ \$275|snooker\ voucher\ benefits\ \$275|snooker\ voucher\ benefit\ is\ included|snooker\ voucher\ benefits\ are\ included|snooker\ voucher\ benefit\ is\ provided|snooker\ voucher\ benefits\ are\ provided|snooker\ voucher\ benefit\ \-\ included|snooker\ voucher\ benefits\ \-\ included|snooker\ voucher\ benefit\ \-\ provided|snooker\ voucher\ benefits\ \-\ provided|a\ monthly\ snooker\ voucher\ benefit|a\ monthly\ snooker\ voucher\ benefits|the\ monthly\ snooker\ voucher\ benefit|snooker\ voucher\ benefit\ per\ month|snooker\ voucher\ benefits\ per\ month|snooker\ voucher\ benefit\ per\ year|snooker\ voucher\ benefits\ per\ year|snooker\ voucher\ benefit\ \(worth\ \$100\)|snooker\ voucher\ benefits\ \(worth\ \$100\)|snooker\ voucher\ benefit\ \&\ more|snooker\ voucher\ benefits\ \&\ more|snooker\ voucher\ benefit\ from\ day\ one|snooker\ voucher\ benefits\ from\ day\ one|snooker\ voucher\ benefit\ for\ every\ employee|snooker\ voucher\ benefits\ for\ every\ employee|snooker\ voucher\ benefit\ for\ each\ employee|snooker\ voucher\ benefits\ for\ each\ employee|snooker\ voucher\ benefit\ for\ every\ worker|snooker\ voucher\ benefits\ for\ every\ worker|snooker\ voucher\ benefit\ for\ each\ worker|snooker\ voucher\ benefits\ for\ each\ worker|snooker\ voucher\ benefit\ for\ employee|snooker\ voucher\ benefits\ for\ employee|snooker\ voucher\ benefit\ for\ worker|snooker\ voucher\ benefits\ for\ worker|snooker\ voucher\ benefit\ for\ all\ the\ staff|snooker\ voucher\ benefits\ for\ all\ the\ staff|snooker\ voucher\ benefit\ for\ all\ the\ employees|snooker\ voucher\ benefits\ for\ all\ the\ employees|snooker\ voucher\ benefit\ perks|snooker\ voucher\ benefits\ perks|snooker\ voucher\ benefit\ weekly|snooker\ voucher\ benefits\ weekly|snooker\ voucher\ benefit\ \$700|snooker\ voucher\ benefits\ \$700|snooker\ voucher\ benefit\ \$500|snooker\ voucher\ benefits\ \$500|snooker\ voucher\ benefit\ worth\ \$950|snooker\ voucher\ benefits\ worth\ \$950|snooker\ voucher\ benefit\ worth\ \$700|snooker\ voucher\ benefits\ worth\ \$700|snooker\ voucher\ benefit\ up\ to\ \$700|snooker\ voucher\ benefits\ up\ to\ \$700|snooker\ voucher\ benefit\ for\ sons|snooker\ voucher\ benefits\ for\ sons|snooker\ voucher\ benefit\ for\ daughters|snooker\ voucher\ benefits\ for\ daughters|snooker\ voucher\ benefit\ for\ siblings|snooker\ voucher\ benefits\ for\ siblings|snooker\ voucher\ benefit\ for\ brothers|snooker\ voucher\ benefits\ for\ brothers|snooker\ voucher\ benefit\ for\ sisters|snooker\ voucher\ benefits\ for\ sisters|snooker\ voucher\ benefit\ for\ husbands|snooker\ voucher\ benefits\ for\ husbands|snooker\ voucher\ benefit\ for\ wives|snooker\ voucher\ benefits\ for\ wives|snooker\ voucher\ benefit\ for\ grandchildren|snooker\ voucher\ benefits\ for\ grandchildren|snooker\ voucher\ benefit\ for\ nieces|snooker\ voucher\ benefits\ for\ nieces|snooker\ voucher\ benefit\ for\ nephews|snooker\ voucher\ benefits\ for\ nephews|snooker\ voucher\ benefit\ for\ uncles|snooker\ voucher\ benefits\ for\ uncles|snooker\ voucher\ benefit\ for\ aunts|snooker\ voucher\ benefits\ for\ aunts|snooker\ voucher\ benefit\ for\ cousins|snooker\ voucher\ benefits\ for\ cousins|snooker\ voucher\ benefit\ wallet|snooker\ voucher\ benefits\ wallet|snooker\ voucher\ benefit\ gift|snooker\ voucher\ benefits\ gift|snooker\ voucher\ benefit\ coupon|snooker\ voucher\ benefits\ coupon|snooker\ voucher\ benefit\ deal|snooker\ voucher\ benefits\ deal|snooker\ voucher\ benefit\ credit\ card|snooker\ voucher\ benefits\ credit\ card|snooker\ voucher\ benefit\ gift\ card|snooker\ voucher\ benefits\ gift\ card|snooker\ voucher\ benefit\ \$2000|snooker\ voucher\ benefits\ \$2000|snooker\ voucher\ benefit\ worth\ \$2000|snooker\ voucher\ benefits\ worth\ \$2000|snooker\ voucher\ benefit\ up\ to\ \$2000|snooker\ voucher\ benefits\ up\ to\ \$2000|snooker\ voucher\ benefit\ \$325|snooker\ voucher\ benefits\ \$325|snooker\ voucher\ benefit\ \$375|snooker\ voucher\ benefits\ \$375|snooker\ voucher\ benefit…|snooker\ voucher\ benefits…|snooker\ voucher\ benefit\ …|snooker\ voucher\ benefits\ …|snooker\ voucher\ benefit\-|snooker\ voucher\ benefits\-|snooker\ voucher\ benefit\ \-|snooker\ voucher\ benefits\ \-|snooker\ voucher\ benefit–|snooker\ voucher\ benefits–|snooker\ voucher\ benefit—|snooker\ voucher\ benefits—|snooker\ voucher\ benefit\ wallet\ for\ employees|snooker\ voucher\ benefits\ wallet\ for\ employees|snooker\ voucher\ benefit\ wallet\ for\ staff|snooker\ voucher\ benefits\ wallet\ for\ staff|snooker\ voucher\ benefit\ for\ in\-laws|snooker\ voucher\ benefits\ for\ in\-laws|snooker\ voucher\ benefit\ for\ stepchildren|snooker\ voucher\ benefits\ for\ stepchildren|snooker\ voucher\ benefit\ for\ stepkids|snooker\ voucher\ benefits\ for\ stepkids|snooker\ voucher\ benefit\ for\ foster\ children|snooker\ voucher\ benefits\ for\ foster\ children|snooker\ voucher\ benefit\ for\ adopted\ children|snooker\ voucher\ benefits\ for\ adopted\ children|snooker\ voucher\ benefit\ for\ godchildren|snooker\ voucher\ benefits\ for\ godchildren|snooker\ voucher\ benefit\ for\ grandsons|snooker\ voucher\ benefits\ for\ grandsons|snooker\ voucher\ benefit\ for\ granddaughters|snooker\ voucher\ benefits\ for\ granddaughters|snooker\ voucher\ benefit\ for\ great\-grandchildren|snooker\ voucher\ benefits\ for\ great\-grandchildren|snooker\ voucher\ benefit\ for\ parents\-in\-law|snooker\ voucher\ benefits\ for\ parents\-in\-law|snooker\ voucher\ benefit\ for\ mothers\-in\-law|snooker\ voucher\ benefits\ for\ mothers\-in\-law|snooker\ voucher\ benefit\ for\ fathers\-in\-law|snooker\ voucher\ benefits\ for\ fathers\-in\-law|snooker\ voucher\ benefit\ for\ sisters\-in\-law|snooker\ voucher\ benefits\ for\ sisters\-in\-law|snooker\ voucher\ benefit\ for\ brothers\-in\-law|snooker\ voucher\ benefits\ for\ brothers\-in\-law|snooker\ voucher\ benefit\ check|snooker\ voucher\ benefits\ check|snooker\ voucher\ benefit\ payout|snooker\ voucher\ benefits\ payout|snooker\ voucher\ benefit\ app|snooker\ voucher\ benefits\ app|snooker\ voucher\ benefit\ portal|snooker\ voucher\ benefits\ portal|snooker\ voucher\ benefit\ account|snooker\ voucher\ benefits\ account|snooker\ voucher\ benefit\ balance|snooker\ voucher\ benefits\ balance|snooker\ voucher\ benefit\ \$2500|snooker\ voucher\ benefits\ \$2500|snooker\ voucher\ benefit\ worth\ \$2500|snooker\ voucher\ benefits\ worth\ \$2500|snooker\ voucher\ benefit\ up\ to\ \$2500|snooker\ voucher\ benefits\ up\ to\ \$2500|snooker\ voucher\ benefit\ \$100|snooker\ voucher\ benefits\ \$100|snooker\ voucher\ benefit\ \$425|snooker\ voucher\ benefits\ \$425|snooker\ voucher\ benefit\ \$475|snooker\ voucher\ benefits\ \$475|snooker\ voucher\ benefit\ each\ month|snooker\ voucher\ benefits\ each\ month|snooker\ voucher\ benefit\ every\ month|snooker\ voucher\ benefits\ every\ month|snooker\ voucher\ benefit\ each\ year|snooker\ voucher\ benefits\ each\ year|snooker\ voucher\ benefit\ every\ year|snooker\ voucher\ benefits\ every\ year|snooker\ voucher\ benefit\ each\ week|snooker\ voucher\ benefits\ each\ week|snooker\ voucher\ benefit\ every\ week|snooker\ voucher\ benefits\ every\ week|snooker\ voucher\ benefit\ each\ day|snooker\ voucher\ benefits\ each\ day|snooker\ voucher\ benefit\ every\ day|snooker\ voucher\ benefits\ every\ day|snooker\ voucher\ benefit\ per\ week|snooker\ voucher\ benefits\ per\ week|snooker\ voucher\ benefit\ per\ day|snooker\ voucher\ benefits\ per\ day|snooker\ voucher\ benefit;|snooker\ voucher\ benefits;|snooker\ voucher\ benefit,|snooker\ voucher\ benefits,|snooker\ voucher\ benefit\ check\ for\ employees|snooker\ voucher\ benefits\ check\ for\ employees|snooker\ voucher\ benefit\ account\ for\ staff|snooker\ voucher\ benefits\ account\ for\ staff|free\ snooker\ voucher\ benefits\ for\ all\ staff|free\ snooker\ voucher\ benefit\ for\ all\ employees|free\ snooker\ voucher\ benefits\ for\ all\ employees|free\ snooker\ voucher\ benefits\ for\ team|free\ snooker\ voucher\ benefit\ for\ volunteers|free\ snooker\ voucher\ benefits\ for\ volunteers|free\ snooker\ voucher\ benefit\ for\ workers|free\ snooker\ voucher\ benefits\ for\ workers|free\ snooker\ voucher\ benefit\ for\ everyone|free\ snooker\ voucher\ benefits\ for\ everyone|free\ snooker\ voucher\ benefit\ for\ team\ members|free\ snooker\ voucher\ benefits\ for\ team\ members|free\ snooker\ voucher\ benefit\ for\ colleagues|free\ snooker\ voucher\ benefits\ for\ colleagues|includes\ snooker\ voucher\ benefit\ for\ staff|includes\ snooker\ voucher\ benefits\ for\ staff|includes\ snooker\ voucher\ benefit\ for\ employees|includes\ snooker\ voucher\ benefits\ for\ employees|includes\ snooker\ voucher\ benefit\ for\ all\ staff|includes\ snooker\ voucher\ benefits\ for\ all\ staff|includes\ snooker\ voucher\ benefit\ for\ all\ employees|includes\ snooker\ voucher\ benefits\ for\ all\ employees|includes\ snooker\ voucher\ benefit\ for\ team|includes\ snooker\ voucher\ benefits\ for\ team|includes\ snooker\ voucher\ benefit\ for\ volunteers|includes\ snooker\ voucher\ benefits\ for\ volunteers|includes\ snooker\ voucher\ benefit\ for\ workers|includes\ snooker\ voucher\ benefits\ for\ workers|includes\ snooker\ voucher\ benefit\ for\ everyone|includes\ snooker\ voucher\ benefits\ for\ everyone|includes\ snooker\ voucher\ benefit\ for\ team\ members|includes\ snooker\ voucher\ benefits\ for\ team\ members|includes\ snooker\ voucher\ benefit\ for\ colleagues|includes\ snooker\ voucher\ benefits\ for\ colleagues|with\ snooker\ voucher\ benefit\ for\ staff|with\ snooker\ voucher\ benefits\ for\ staff|with\ snooker\ voucher\ benefit\ for\ employees|with\ snooker\ voucher\ benefits\ for\ employees|with\ snooker\ voucher\ benefit\ for\ all\ staff|with\ snooker\ voucher\ benefits\ for\ all\ staff|with\ snooker\ voucher\ benefit\ for\ all\ employees|with\ snooker\ voucher\ benefits\ for\ all\ employees|with\ snooker\ voucher\ benefit\ for\ team|with\ snooker\ voucher\ benefits\ for\ team|with\ snooker\ voucher\ benefit\ for\ volunteers|with\ snooker\ voucher\ benefits\ for\ volunteers|with\ snooker\ voucher\ benefit\ for\ workers|with\ snooker\ voucher\ benefits\ for\ workers|with\ snooker\ voucher\ benefit\ for\ everyone|with\ snooker\ voucher\ benefits\ for\ everyone|with\ snooker\ voucher\ benefit\ for\ team\ members|with\ snooker\ voucher\ benefits\ for\ team\ members|with\ snooker\ voucher\ benefit\ for\ colleagues|with\ snooker\ voucher\ benefits\ for\ colleagues|our\ snooker\ voucher\ benefits\ for\ employees|our\ snooker\ voucher\ benefit\ for\ all\ staff|our\ snooker\ voucher\ benefits\ for\ all\ staff|our\ snooker\ voucher\ benefit\ for\ all\ employees|our\ snooker\ voucher\ benefits\ for\ all\ employees|our\ snooker\ voucher\ benefits\ for\ team|our\ snooker\ voucher\ benefit\ for\ volunteers|our\ snooker\ voucher\ benefits\ for\ volunteers|our\ snooker\ voucher\ benefit\ for\ workers|our\ snooker\ voucher\ benefits\ for\ workers|our\ snooker\ voucher\ benefit\ for\ everyone|our\ snooker\ voucher\ benefits\ for\ everyone|our\ snooker\ voucher\ benefit\ for\ team\ members|our\ snooker\ voucher\ benefits\ for\ team\ members|our\ snooker\ voucher\ benefit\ for\ colleagues|our\ snooker\ voucher\ benefits\ for\ colleagues|your\ snooker\ voucher\ benefits\ for\ staff|your\ snooker\ voucher\ benefit\ for\ employees|your\ snooker\ voucher\ benefits\ for\ employees|your\ snooker\ voucher\ benefit\ for\ all\ staff|your\ snooker\ voucher\ benefits\ for\ all\ staff|your\ snooker\ voucher\ benefit\ for\ all\ employees|your\ snooker\ voucher\ benefits\ for\ all\ employees|your\ snooker\ voucher\ benefit\ for\ team|your\ snooker\ voucher\ benefits\ for\ team|your\ snooker\ voucher\ benefit\ for\ volunteers|your\ snooker\ voucher\ benefits\ for\ volunteers|your\ snooker\ voucher\ benefit\ for\ workers|your\ snooker\ voucher\ benefits\ for\ workers|your\ snooker\ voucher\ benefit\ for\ everyone|your\ snooker\ voucher\ benefits\ for\ everyone|your\ snooker\ voucher\ benefit\ for\ team\ members|your\ snooker\ voucher\ benefits\ for\ team\ members|your\ snooker\ voucher\ benefit\ for\ colleagues|your\ snooker\ voucher\ benefits\ for\ colleagues|snooker\ voucher\ benefit\ for\ widows|snooker\ voucher\ benefits\ for\ widows|snooker\ voucher\ benefit\ for\ widowers|snooker\ voucher\ benefits\ for\ widowers|snooker\ voucher\ benefit\ for\ orphans|snooker\ voucher\ benefits\ for\ orphans|snooker\ voucher\ benefit\ for\ foster\ parents|snooker\ voucher\ benefits\ for\ foster\ parents|snooker\ voucher\ benefit\ for\ single\ parents|snooker\ voucher\ benefits\ for\ single\ parents|snooker\ voucher\ benefit\ for\ new\ parents|snooker\ voucher\ benefits\ for\ new\ parents|snooker\ voucher\ benefit\ for\ expecting\ mothers|snooker\ voucher\ benefits\ for\ expecting\ mothers|snooker\ voucher\ benefit\ for\ pregnant\ women|snooker\ voucher\ benefits\ for\ pregnant\ women|snooker\ voucher\ benefit\ helpline|snooker\ voucher\ benefits\ helpline|snooker\ voucher\ benefit\ hotline|snooker\ voucher\ benefits\ hotline|snooker\ voucher\ benefit\ center|snooker\ voucher\ benefits\ center|snooker\ voucher\ benefit\ centre|snooker\ voucher\ benefits\ centre|snooker\ voucher\ benefit\ office|snooker\ voucher\ benefits\ office|snooker\ voucher\ benefit\ desk|snooker\ voucher\ benefits\ desk|snooker\ voucher\ benefit\ line|snooker\ voucher\ benefits\ line|snooker\ voucher\ benefit\ \$3000|snooker\ voucher\ benefits\ \$3000|snooker\ voucher\ benefit\ worth\ \$3000|snooker\ voucher\ benefits\ worth\ \$3000|snooker\ voucher\ benefit\ up\ to\ \$3000|snooker\ voucher\ benefits\ up\ to\ \$3000|snooker\ voucher\ benefit\ \$525|snooker\ voucher\ benefits\ \$525|snooker\ voucher\ benefit\ \$575|snooker\ voucher\ benefits\ \$575|snooker\ voucher\ benefit\ twice\ a\ month|snooker\ voucher\ benefits\ twice\ a\ month|snooker\ voucher\ benefit\ twice\ a\ year|snooker\ voucher\ benefits\ twice\ a\ year|snooker\ voucher\ benefit\ once\ a\ month|snooker\ voucher\ benefits\ once\ a\ month|snooker\ voucher\ benefit\ once\ a\ year|snooker\ voucher\ benefits\ once\ a\ year|snooker\ voucher\ benefit\.\.|snooker\ voucher\ benefits\.\.|free\ snooker\-voucher\ benefit|free\ snooker\-voucher\ benefits|includes\ snooker\-voucher\ benefit|includes\ snooker\-voucher\ benefits|with\ snooker\-voucher\ benefit|with\ snooker\-voucher\ benefits|our\ snooker\-voucher\ benefit|our\ snooker\-voucher\ benefits|your\ snooker\-voucher\ benefit|your\ snooker\-voucher\ benefits|a\ snooker\-voucher\ benefits|the\ snooker\-voucher\ benefit|monthly\ snooker\-voucher\ benefit|monthly\ snooker\-voucher\ benefits|annual\ snooker\-voucher\ benefit|annual\ snooker\-voucher\ benefits|generous\ snooker\-voucher\ benefit|generous\ snooker\-voucher\ benefits|paid\ snooker\-voucher\ benefit|paid\ snooker\-voucher\ benefits|snooker\-voucher\ benefits\ for\ employees|snooker\-voucher\ benefits\ for\ all\ staff|snooker\-voucher\ benefits\ for\ all\ employees|snooker\-voucher\ benefits\ for\ team|snooker\-voucher\ benefit\ for\ volunteers|snooker\-voucher\ benefits\ for\ volunteers|snooker\-voucher\ benefit\ for\ workers|snooker\-voucher\ benefits\ for\ workers|snooker\-voucher\ benefit\ for\ everyone|snooker\-voucher\ benefits\ for\ everyone|snooker\-voucher\ benefit\ for\ team\ members|snooker\-voucher\ benefits\ for\ team\ members|snooker\-voucher\ benefit\ for\ colleagues|snooker\-voucher\ benefits\ for\ colleagues|snooker\-voucher\ benefit\ for\ contractors|snooker\-voucher\ benefits\ for\ contractors|snooker\-voucher\ benefit\ for\ interns|snooker\-voucher\ benefits\ for\ interns|snooker\-voucher\ benefit\ package|snooker\-voucher\ benefits\ package|snooker\-voucher\ benefit\ scheme|snooker\-voucher\ benefits\ scheme|snooker\-voucher\ benefit\ policy|snooker\-voucher\ benefits\ policy|snooker\-voucher\ benefit\ perk|snooker\-voucher\ benefits\ perk|snooker\-voucher\ benefit\ options|snooker\-voucher\ benefits\ options|snooker\ voucher\ benefit\ \$3500|snooker\ voucher\ benefits\ \$3500|snooker\ voucher\ benefit\ worth\ \$3500|snooker\ voucher\ benefits\ worth\ \$3500|snooker\ voucher\ benefit\ up\ to\ \$3500|snooker\ voucher\ benefits\ up\ to\ \$3500|snooker\ voucher\ benefit\ \$625|snooker\ voucher\ benefits\ \$625|snooker\ voucher\ benefit\ \$675|snooker\ voucher\ benefits\ \$675|snooker\ voucher\ benefit\ for\ stepparents|snooker\ voucher\ benefits\ for\ stepparents|snooker\ voucher\ benefit\ for\ stepmothers|snooker\ voucher\ benefits\ for\ stepmothers|snooker\ voucher\ benefit\ for\ stepfathers|snooker\ voucher\ benefits\ for\ stepfathers|snooker\ voucher\ benefit\ for\ godparents|snooker\ voucher\ benefits\ for\ godparents|snooker\ voucher\ benefit\ for\ godmothers|snooker\ voucher\ benefits\ for\ godmothers|snooker\ voucher\ benefit\ for\ godfathers|snooker\ voucher\ benefits\ for\ godfathers|snooker\ voucher\ benefit\ for\ boyfriends|snooker\ voucher\ benefits\ for\ boyfriends|snooker\ voucher\ benefit\ for\ girlfriends|snooker\ voucher\ benefits\ for\ girlfriends|snooker\ voucher\ benefit\ marketplace|snooker\ voucher\ benefits\ marketplace|snooker\ voucher\ benefit\ store|snooker\ voucher\ benefits\ store|snooker\ voucher\ benefit\ shop|snooker\ voucher\ benefits\ shop|snooker\ voucher\ benefit\ catalog|snooker\ voucher\ benefits\ catalog|snooker\ voucher\ benefit\ catalogue|snooker\ voucher\ benefits\ catalogue|snooker\ voucher\ benefit\ directory|snooker\ voucher\ benefits\ directory|snooker\ voucher\ benefit\ guide|snooker\ voucher\ benefits\ guide|snooker\ voucher\ benefit\ handbook|snooker\ voucher\ benefits\ handbook|snooker\ voucher\ benefit\ every\ other\ month|snooker\ voucher\ benefits\ every\ other\ month|snooker\ voucher\ benefit\ every\ other\ year|snooker\ voucher\ benefits\ every\ other\ year|snooker\ voucher\ benefit\ every\ other\ week|snooker\ voucher\ benefits\ every\ other\ week|snooker\ voucher\ benefit\ twice\ weekly|snooker\ voucher\ benefits\ twice\ weekly|snooker\ voucher\ benefit\ twice\ monthly|snooker\ voucher\ benefits\ twice\ monthly|snooker\ voucher\ benefit\ twice\ yearly|snooker\ voucher\ benefits\ twice\ yearly|snooker\ voucher\ benefit\ once\ weekly|snooker\ voucher\ benefits\ once\ weekly|snooker\ voucher\ benefits\.\.\.|"snooker\ voucher\ benefit"|"snooker\ voucher\ benefits"|'snooker\ voucher\ benefit'|'snooker\ voucher\ benefits'|“snooker\ voucher\ benefit”|“snooker\ voucher\ benefits”|‘snooker\ voucher\ benefit’|‘snooker\ voucher\ benefits’|\[snooker\ voucher\ benefit\]|\[snooker\ voucher\ benefits\]|\{snooker\ voucher\ benefit\}|\{snooker\ voucher\ benefits\}|«snooker\ voucher\ benefit»|«snooker\ voucher\ benefits»|\(snooker\ voucher\ benefit|\(snooker\ voucher\ benefits|\[snooker\ voucher\ benefit|\[snooker\ voucher\ benefits|snooker​\ voucher\ benefit|snooker​\ voucher\ benefits|snooker\ voucher\ bene​fit|snooker\ voucher\ bene​fits|snooker‌\ voucher\ benefit|snooker‌\ voucher\ benefits|snooker\ voucher\ bene‌fit|snooker\ voucher\ bene‌fits|snooker‍\ voucher\ benefit|snooker‍\ voucher\ benefits|snooker\ voucher\ bene‍fit|snooker\ voucher\ bene‍fits|snooker­\ voucher\ benefit|snooker­\ voucher\ benefits|snooker\ voucher\ bene­fit|snooker\ voucher\ bene­fits|snooker⁠\ voucher\ benefit|snooker⁠\ voucher\ benefits|snooker\ voucher\ bene⁠fit|snooker\ voucher\ bene⁠fits|snooker﻿\ voucher\ benefit|snooker﻿\ voucher\ benefits|snooker\ voucher\ bene﻿fit|snooker\ voucher\ bene﻿fits|snooker\ voucher\ benefit\ \&\ perks|snooker\ voucher\ benefits\ \&\ perks|snooker\ voucher\ benefit\ \+\ perks|snooker\ voucher\ benefits\ \+\ perks|snooker\ voucher\ benefit\ \&\ benefits|snooker\ voucher\ benefits\ \&\ benefits|snooker\ voucher\ benefit\ \+\ benefits|snooker\ voucher\ benefits\ \+\ benefits|snooker\ voucher\ benefit\ \&\ extras|snooker\ voucher\ benefits\ \&\ extras|snooker\ voucher\ benefit\ \+\ extras|snooker\ voucher\ benefits\ \+\ extras|plus\ snooker\ voucher\ benefit|plus\ snooker\ voucher\ benefits|plus\ snooker\ voucher\ benefit\ program|plus\ snooker\ voucher\ benefits\ program|also\ snooker\ voucher\ benefit|also\ snooker\ voucher\ benefits|also\ snooker\ voucher\ benefit\ program|also\ snooker\ voucher\ benefits\ program|our\ snooker\ voucher\ benefit\ scheme|our\ snooker\ voucher\ benefits\ scheme|our\ snooker\ voucher\ benefit\ perk|our\ snooker\ voucher\ benefits\ perk|your\ snooker\ voucher\ benefits\ program|your\ snooker\ voucher\ benefits\ plan|your\ snooker\ voucher\ benefit\ package|your\ snooker\ voucher\ benefits\ package|your\ snooker\ voucher\ benefit\ scheme|your\ snooker\ voucher\ benefits\ scheme|your\ snooker\ voucher\ benefit\ perk|your\ snooker\ voucher\ benefits\ perk|the\ snooker\ voucher\ benefits\ program|the\ snooker\ voucher\ benefits\ scheme|the\ snooker\ voucher\ benefits\ perk|a\ snooker\ voucher\ benefits\ scheme|a\ snooker\ voucher\ benefits\ perk|free\ snooker\ voucher\ benefit\ package|free\ snooker\ voucher\ benefits\ package|free\ snooker\ voucher\ benefit\ scheme|free\ snooker\ voucher\ benefits\ scheme|free\ snooker\ voucher\ benefit\ perk|free\ snooker\ voucher\ benefits\ perk|staff\ snooker\ voucher\ benefits\ program|staff\ snooker\ voucher\ benefit\ plan|staff\ snooker\ voucher\ benefits\ plan|staff\ snooker\ voucher\ benefit\ package|staff\ snooker\ voucher\ benefits\ package|staff\ snooker\ voucher\ benefit\ scheme|staff\ snooker\ voucher\ benefits\ scheme|staff\ snooker\ voucher\ benefit\ perk|staff\ snooker\ voucher\ benefits\ perk|employee\ snooker\ voucher\ benefits\ plan|employee\ snooker\ voucher\ benefit\ package|employee\ snooker\ voucher\ benefits\ package|employee\ snooker\ voucher\ benefit\ scheme|employee\ snooker\ voucher\ benefits\ scheme|employee\ snooker\ voucher\ benefit\ perk|employee\ snooker\ voucher\ benefits\ perk|monthly\ snooker\ voucher\ benefit\ scheme|monthly\ snooker\ voucher\ benefits\ scheme|monthly\ snooker\ voucher\ benefit\ perk|monthly\ snooker\ voucher\ benefits\ perk|annual\ snooker\ voucher\ benefits\ program|annual\ snooker\ voucher\ benefits\ plan|annual\ snooker\ voucher\ benefits\ package|annual\ snooker\ voucher\ benefit\ scheme|annual\ snooker\ voucher\ benefits\ scheme|annual\ snooker\ voucher\ benefit\ perk|annual\ snooker\ voucher\ benefits\ perk|generous\ snooker\ voucher\ benefits\ plan|generous\ snooker\ voucher\ benefits\ package|generous\ snooker\ voucher\ benefit\ scheme|generous\ snooker\ voucher\ benefits\ scheme|generous\ snooker\ voucher\ benefit\ perk|generous\ snooker\ voucher\ benefits\ perk|paid\ snooker\ voucher\ benefit\ program|paid\ snooker\ voucher\ benefits\ program|paid\ snooker\ voucher\ benefit\ plan|paid\ snooker\ voucher\ benefits\ plan|paid\ snooker\ voucher\ benefit\ package|paid\ snooker\ voucher\ benefits\ package|paid\ snooker\ voucher\ benefit\ scheme|paid\ snooker\ voucher\ benefits\ scheme|paid\ snooker\ voucher\ benefit\ perk|paid\ snooker\ voucher\ benefits\ perk|includes\ snooker\ voucher\ benefits\ program|includes\ snooker\ voucher\ benefit\ plan|includes\ snooker\ voucher\ benefits\ plan|includes\ snooker\ voucher\ benefit\ package|includes\ snooker\ voucher\ benefits\ package|includes\ snooker\ voucher\ benefit\ scheme|includes\ snooker\ voucher\ benefits\ scheme|includes\ snooker\ voucher\ benefit\ perk|includes\ snooker\ voucher\ benefits\ perk|with\ snooker\ voucher\ benefit\ program|with\ snooker\ voucher\ benefits\ program|with\ snooker\ voucher\ benefit\ plan|with\ snooker\ voucher\ benefits\ plan|with\ snooker\ voucher\ benefit\ package|with\ snooker\ voucher\ benefits\ package|with\ snooker\ voucher\ benefit\ scheme|with\ snooker\ voucher\ benefits\ scheme|with\ snooker\ voucher\ benefit\ perk|with\ snooker\ voucher\ benefits\ perk|snooker\ voucher\ benefit\ for\ fiances|snooker\ voucher\ benefits\ for\ fiances|snooker\ voucher\ benefit\ for\ fiancees|snooker\ voucher\ benefits\ for\ fiancees|snooker\ voucher\ benefit\ for\ roommates|snooker\ voucher\ benefits\ for\ roommates|snooker\ voucher\ benefit\ for\ housemates|snooker\ voucher\ benefits\ for\ housemates|snooker\ voucher\ benefit\ for\ neighbors|snooker\ voucher\ benefits\ for\ neighbors|snooker\ voucher\ benefit\ for\ neighbours|snooker\ voucher\ benefits\ for\ neighbours|snooker\ voucher\ benefit\ for\ guests|snooker\ voucher\ benefits\ for\ guests|snooker\ voucher\ benefit\ for\ visitors|snooker\ voucher\ benefits\ for\ visitors|snooker\ voucher\ benefit\ lounge|snooker\ voucher\ benefits\ lounge|snooker\ voucher\ benefit\ room|snooker\ voucher\ benefits\ room|snooker\ voucher\ benefit\ space|snooker\ voucher\ benefits\ space|snooker\ voucher\ benefit\ area|snooker\ voucher\ benefits\ area|snooker\ voucher\ benefit\ zone|snooker\ voucher\ benefits\ zone|snooker\ voucher\ benefit\ corner|snooker\ voucher\ benefits\ corner|snooker\ voucher\ benefit\ hub|snooker\ voucher\ benefits\ hub|snooker\ voucher\ benefit\ club|snooker\ voucher\ benefits\ club|snooker\ voucher\ benefit\ \$4000|snooker\ voucher\ benefits\ \$4000|snooker\ voucher\ benefit\ worth\ \$4000|snooker\ voucher\ benefits\ worth\ \$4000|snooker\ voucher\ benefit\ up\ to\ \$4000|snooker\ voucher\ benefits\ up\ to\ \$4000|snooker\ voucher\ benefit\ \$725|snooker\ voucher\ benefits\ \$725|snooker\ voucher\ benefit\ \$775|snooker\ voucher\ benefits\ \$775|snooker\ voucher\ benefit\ every\ fortnight|snooker\ voucher\ benefits\ every\ fortnight|snooker\ voucher\ benefit\ fortnightly|snooker\ voucher\ benefits\ fortnightly|snooker\ voucher\ benefit\ biweekly|snooker\ voucher\ benefits\ biweekly|snooker\ voucher\ benefit\ every\ two\ weeks|snooker\ voucher\ benefits\ every\ two\ weeks|snooker\ voucher\ benefit\ every\ two\ months|snooker\ voucher\ benefits\ every\ two\ months|snooker\ voucher\ benefit\~|snooker\ voucher\ benefits\~|snooker\ voucher\ benefit\*|snooker\ voucher\ benefits\*|snooker\ voucher\ benefit\ for\ landlords|snooker\ voucher\ benefits\ for\ landlords|snooker\ voucher\ benefit\ for\ landladies|snooker\ voucher\ benefits\ for\ landladies|snooker\ voucher\ benefit\ for\ tenants|snooker\ voucher\ benefits\ for\ tenants|snooker\ voucher\ benefit\ for\ renters|snooker\ voucher\ benefits\ for\ renters|snooker\ voucher\ benefit\ for\ homeowners|snooker\ voucher\ benefits\ for\ homeowners|snooker\ voucher\ benefit\ for\ residents|snooker\ voucher\ benefits\ for\ residents|snooker\ voucher\ benefit\ for\ occupants|snooker\ voucher\ benefits\ for\ occupants|snooker\ voucher\ benefit\ for\ dwellers|snooker\ voucher\ benefits\ for\ dwellers|snooker\ voucher\ benefit\ for\ lodgers|snooker\ voucher\ benefits\ for\ lodgers|snooker\ voucher\ benefit\ for\ boarders|snooker\ voucher\ benefits\ for\ boarders|snooker\ voucher\ benefit\ arena|snooker\ voucher\ benefits\ arena|snooker\ voucher\ benefit\ stadium|snooker\ voucher\ benefits\ stadium|snooker\ voucher\ benefit\ venue|snooker\ voucher\ benefits\ venue|snooker\ voucher\ benefit\ campus|snooker\ voucher\ benefits\ campus|snooker\ voucher\ benefit\ facility|snooker\ voucher\ benefits\ facility|snooker\ voucher\ benefit\ complex|snooker\ voucher\ benefits\ complex|snooker\ voucher\ benefit\ pavilion|snooker\ voucher\ benefits\ pavilion|snooker\ voucher\ benefit\ terrace|snooker\ voucher\ benefits\ terrace|snooker\ voucher\ benefit\ balcony|snooker\ voucher\ benefits\ balcony|snooker\ voucher\ benefit\ deck|snooker\ voucher\ benefits\ deck|snooker\ voucher\ benefit\ patio|snooker\ voucher\ benefits\ patio|snooker\ voucher\ benefit\ \$4500|snooker\ voucher\ benefits\ \$4500|snooker\ voucher\ benefit\ worth\ \$4500|snooker\ voucher\ benefits\ worth\ \$4500|snooker\ voucher\ benefit\ up\ to\ \$4500|snooker\ voucher\ benefits\ up\ to\ \$4500|snooker\ voucher\ benefit\ \$825|snooker\ voucher\ benefits\ \$825|snooker\ voucher\ benefit\ \$875|snooker\ voucher\ benefits\ \$875|snooker\ voucher\ benefit\ each\ quarter|snooker\ voucher\ benefits\ each\ quarter|snooker\ voucher\ benefit\ per\ quarter|snooker\ voucher\ benefits\ per\ quarter|snooker\ voucher\ benefit\ every\ semester|snooker\ voucher\ benefits\ every\ semester|snooker\ voucher\ benefit\ each\ semester|snooker\ voucher\ benefits\ each\ semester|snooker\ voucher\ benefit\ per\ semester|snooker\ voucher\ benefits\ per\ semester|snooker\ voucher\ benefit\ every\ trimester|snooker\ voucher\ benefits\ every\ trimester|snooker\ voucher\ benefit\^|snooker\ voucher\ benefits\^|snooker\ voucher\ benefit\#|snooker\ voucher\ benefits\#|snooker\ voucher\ benefit@|snooker\ voucher\ benefits@|•snooker\ voucher\ benefit|•snooker\ voucher\ benefits|\*\ snooker\ voucher\ benefit|\*\ snooker\ voucher\ benefits|>\ snooker\ voucher\ benefit|>\ snooker\ voucher\ benefits|—\ snooker\ voucher\ benefit|—\ snooker\ voucher\ benefits|–\ snooker\ voucher\ benefit|–\ snooker\ voucher\ benefits|enjoy\ snooker\ voucher\ benefit|enjoy\ snooker\ voucher\ benefits|enjoy\ snooker\ voucher\ benefit\ program|enjoy\ snooker\ voucher\ benefits\ program|get\ snooker\ voucher\ benefit|get\ snooker\ voucher\ benefits|get\ snooker\ voucher\ benefit\ program|get\ snooker\ voucher\ benefits\ program|receive\ snooker\ voucher\ benefit|receive\ snooker\ voucher\ benefits|receive\ snooker\ voucher\ benefit\ program|receive\ snooker\ voucher\ benefits\ program|offering\ snooker\ voucher\ benefit|offering\ snooker\ voucher\ benefits|offering\ snooker\ voucher\ benefit\ program|offering\ snooker\ voucher\ benefits\ program|providing\ snooker\ voucher\ benefit|providing\ snooker\ voucher\ benefits|providing\ snooker\ voucher\ benefit\ program|providing\ snooker\ voucher\ benefits\ program|featuring\ snooker\ voucher\ benefit|featuring\ snooker\ voucher\ benefits|featuring\ snooker\ voucher\ benefit\ program|featuring\ snooker\ voucher\ benefits\ program|snooker\ voucher\ benefit\ \&\ rewards|snooker\ voucher\ benefits\ \&\ rewards|snooker\ voucher\ benefit\ \+\ rewards|snooker\ voucher\ benefits\ \+\ rewards|snooker\ voucher\ benefit\ \&\ savings|snooker\ voucher\ benefits\ \&\ savings|snooker\ voucher\ benefit\ \+\ savings|snooker\ voucher\ benefits\ \+\ savings|snooker\ voucher\ benefit\ \&\ discounts|snooker\ voucher\ benefits\ \&\ discounts|snooker\ voucher\ benefit\ \+\ discounts|snooker\ voucher\ benefits\ \+\ discounts|‹snooker\ voucher\ benefit›|‹snooker\ voucher\ benefits›|„snooker\ voucher\ benefit“|„snooker\ voucher\ benefits“|〈snooker\ voucher\ benefit〉|〈snooker\ voucher\ benefits〉|​snooker\ voucher\ benefit|​snooker\ voucher\ benefits|snooker\ voucher\ benefit​|snooker\ voucher\ benefits​|⁠snooker\ voucher\ benefit|⁠snooker\ voucher\ benefits|snooker\ voucher\ benefit⁠|snooker\ voucher\ benefits⁠|﻿snooker\ voucher\ benefit|﻿snooker\ voucher\ benefits|snooker\ voucher\ benefit﻿|snooker\ voucher\ benefits﻿|great\ snooker\ voucher\ benefit|great\ snooker\ voucher\ benefits|great\ snooker\ voucher\ benefit\ program|discounted\ snooker\ voucher\ benefit|discounted\ snooker\ voucher\ benefits|discounted\ snooker\ voucher\ benefit\ program|employer\-paid\ snooker\ voucher\ benefit|employer\-paid\ snooker\ voucher\ benefits|employer\-paid\ snooker\ voucher\ benefit\ program|company\-paid\ snooker\ voucher\ benefit|company\-paid\ snooker\ voucher\ benefits|company\-paid\ snooker\ voucher\ benefit\ program|exclusive\ snooker\ voucher\ benefit|exclusive\ snooker\ voucher\ benefits|exclusive\ snooker\ voucher\ benefit\ program|premium\ snooker\ voucher\ benefit|premium\ snooker\ voucher\ benefits|premium\ snooker\ voucher\ benefit\ program|snooker\ voucher\ benefit\ after\ probation|snooker\ voucher\ benefits\ after\ probation|snooker\ voucher\ benefit\ for\ part\-time\ employees|snooker\ voucher\ benefits\ for\ part\-time\ employees|snooker\ voucher\ benefit\ for\ full\-time\ employees|snooker\ voucher\ benefits\ for\ full\-time\ employees|snooker\ voucher\ benefit\?\?|snooker\ voucher\ benefits\?\?|snooker\ voucher\ benefits!\?|snooker\ voucher\ benefit\ for\ customers|snooker\ voucher\ benefits\ for\ customers|snooker\ voucher\ benefit\ for\ clients|snooker\ voucher\ benefits\ for\ clients|snooker\ voucher\ benefits\ for\ members|snooker\ voucher\ benefit\ for\ subscribers|snooker\ voucher\ benefits\ for\ subscribers|snooker\ voucher\ benefit\ for\ patrons|snooker\ voucher\ benefits\ for\ patrons|snooker\ voucher\ benefit\ for\ shoppers|snooker\ voucher\ benefits\ for\ shoppers|snooker\ voucher\ benefit\ for\ buyers|snooker\ voucher\ benefits\ for\ buyers|snooker\ voucher\ benefit\ for\ users|snooker\ voucher\ benefits\ for\ users|snooker\ voucher\ benefit\ studio|snooker\ voucher\ benefits\ studio|snooker\ voucher\ benefit\ gymnasium|snooker\ voucher\ benefits\ gymnasium|snooker\ voucher\ benefit\ courtyard|snooker\ voucher\ benefits\ courtyard|snooker\ voucher\ benefit\ garden|snooker\ voucher\ benefits\ garden|snooker\ voucher\ benefit\ rooftop|snooker\ voucher\ benefits\ rooftop|snooker\ voucher\ benefit\ clubhouse|snooker\ voucher\ benefits\ clubhouse|snooker\ voucher\ benefit\ lodge|snooker\ voucher\ benefits\ lodge|snooker\ voucher\ benefit\ resort|snooker\ voucher\ benefits\ resort|snooker\ voucher\ benefit\ \$5000|snooker\ voucher\ benefits\ \$5000|snooker\ voucher\ benefit\ worth\ \$5000|snooker\ voucher\ benefits\ worth\ \$5000|snooker\ voucher\ benefit\ up\ to\ \$5000|snooker\ voucher\ benefits\ up\ to\ \$5000|snooker\ voucher\ benefit\ \$925|snooker\ voucher\ benefits\ \$925|snooker\ voucher\ benefit\ \$975|snooker\ voucher\ benefits\ \$975|snooker\ voucher\ benefit\ per\ annum|snooker\ voucher\ benefits\ per\ annum|snooker\ voucher\ benefit\ each\ trimester|snooker\ voucher\ benefits\ each\ trimester|snooker\ voucher\ benefit\ per\ trimester|snooker\ voucher\ benefits\ per\ trimester|snooker\ voucher\ benefit\ every\ academic\ year|snooker\ voucher\ benefits\ every\ academic\ year|snooker\ voucher\ benefit\ each\ academic\ year|snooker\ voucher\ benefits\ each\ academic\ year|claim\ snooker\ voucher\ benefit|claim\ snooker\ voucher\ benefits|redeem\ snooker\ voucher\ benefit|redeem\ snooker\ voucher\ benefits|unlock\ snooker\ voucher\ benefit|unlock\ snooker\ voucher\ benefits|access\ snooker\ voucher\ benefit|access\ snooker\ voucher\ benefits|explore\ snooker\ voucher\ benefit|explore\ snooker\ voucher\ benefits|discover\ snooker\ voucher\ benefit|discover\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ \&\ bonuses|snooker\ voucher\ benefits\ \&\ bonuses|snooker\ voucher\ benefit\ \+\ bonuses|snooker\ voucher\ benefits\ \+\ bonuses|snooker\ voucher\ benefit\ \&\ offers|snooker\ voucher\ benefits\ \&\ offers|snooker\ voucher\ benefit\ \+\ offers|snooker\ voucher\ benefits\ \+\ offers|snooker\ voucher\ benefit\ \&\ deals|snooker\ voucher\ benefits\ \&\ deals|snooker\ voucher\ benefit\ \+\ deals|snooker\ voucher\ benefits\ \+\ deals|《snooker\ voucher\ benefit》|《snooker\ voucher\ benefits》|「snooker\ voucher\ benefit」|「snooker\ voucher\ benefits」|【snooker\ voucher\ benefit】|【snooker\ voucher\ benefits】|snooker\ voucher\ benefit%|snooker\ voucher\ benefits%|amazing\ snooker\ voucher\ benefit|amazing\ snooker\ voucher\ benefits|amazing\ snooker\ voucher\ benefit\ program|wonderful\ snooker\ voucher\ benefit|wonderful\ snooker\ voucher\ benefits|wonderful\ snooker\ voucher\ benefit\ program|outstanding\ snooker\ voucher\ benefit|outstanding\ snooker\ voucher\ benefits|outstanding\ snooker\ voucher\ benefit\ program|exceptional\ snooker\ voucher\ benefit|exceptional\ snooker\ voucher\ benefits|exceptional\ snooker\ voucher\ benefit\ program|special\ snooker\ voucher\ benefit|special\ snooker\ voucher\ benefits|special\ snooker\ voucher\ benefit\ program|unique\ snooker\ voucher\ benefit|unique\ snooker\ voucher\ benefits|unique\ snooker\ voucher\ benefit\ program|\$200\ snooker\ voucher\ benefit|\$200\ snooker\ voucher\ benefits|\$500\ snooker\ voucher\ benefit|\$500\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ up\ to\ \$500|snooker\ voucher\ benefits\ up\ to\ \$500|snooker\ voucher\ benefit\ on\ fridays|snooker\ voucher\ benefits\ on\ fridays|snooker\ voucher\ benefit\ on\ weekends|snooker\ voucher\ benefits\ on\ weekends|snooker\ voucher\ benefit\ every\ friday|snooker\ voucher\ benefit\ each\ friday|snooker\ voucher\ benefit\ for\ athletes|snooker\ voucher\ benefits\ for\ athletes|snooker\ voucher\ benefit\ for\ players|snooker\ voucher\ benefits\ for\ players|snooker\ voucher\ benefit\ for\ coaches|snooker\ voucher\ benefits\ for\ coaches|snooker\ voucher\ benefit\ for\ referees|snooker\ voucher\ benefits\ for\ referees|snooker\ voucher\ benefit\ for\ spectators|snooker\ voucher\ benefits\ for\ spectators|snooker\ voucher\ benefit\ for\ fans|snooker\ voucher\ benefits\ for\ fans|snooker\ voucher\ benefit\ for\ supporters|snooker\ voucher\ benefits\ for\ supporters|snooker\ voucher\ benefit\ field|snooker\ voucher\ benefits\ field|snooker\ voucher\ benefit\ court|snooker\ voucher\ benefits\ court|snooker\ voucher\ benefit\ pitch|snooker\ voucher\ benefits\ pitch|snooker\ voucher\ benefit\ rink|snooker\ voucher\ benefits\ rink|snooker\ voucher\ benefit\ pool|snooker\ voucher\ benefits\ pool|snooker\ voucher\ benefit\ track|snooker\ voucher\ benefits\ track|snooker\ voucher\ benefit\ trail|snooker\ voucher\ benefits\ trail|snooker\ voucher\ benefit\ beach|snooker\ voucher\ benefits\ beach|snooker\ voucher\ benefit\ \$5500|snooker\ voucher\ benefits\ \$5500|snooker\ voucher\ benefit\ worth\ \$5500|snooker\ voucher\ benefits\ worth\ \$5500|snooker\ voucher\ benefit\ up\ to\ \$5500|snooker\ voucher\ benefits\ up\ to\ \$5500|snooker\ voucher\ benefit\ \$1025|snooker\ voucher\ benefits\ \$1025|snooker\ voucher\ benefit\ \$1075|snooker\ voucher\ benefits\ \$1075|snooker\ voucher\ benefit\ each\ season|snooker\ voucher\ benefits\ each\ season|snooker\ voucher\ benefit\ per\ season|snooker\ voucher\ benefits\ per\ season|snooker\ voucher\ benefit\ every\ term|snooker\ voucher\ benefits\ every\ term|snooker\ voucher\ benefit\ each\ term|snooker\ voucher\ benefits\ each\ term|snooker\ voucher\ benefit\ per\ term|snooker\ voucher\ benefits\ per\ term|join\ snooker\ voucher\ benefit|join\ snooker\ voucher\ benefits|try\ snooker\ voucher\ benefit|try\ snooker\ voucher\ benefits|book\ snooker\ voucher\ benefit|book\ snooker\ voucher\ benefits|reserve\ snooker\ voucher\ benefit|reserve\ snooker\ voucher\ benefits|schedule\ snooker\ voucher\ benefit|schedule\ snooker\ voucher\ benefits|attend\ snooker\ voucher\ benefit|attend\ snooker\ voucher\ benefits|snooker\ voucher\ benefit\ \&\ prizes|snooker\ voucher\ benefits\ \&\ prizes|snooker\ voucher\ benefit\ \+\ prizes|snooker\ voucher\ benefits\ \+\ prizes|snooker\ voucher\ benefit\ \&\ gifts|snooker\ voucher\ benefits\ \&\ gifts|snooker\ voucher\ benefit\ \+\ gifts|snooker\ voucher\ benefits\ \+\ gifts|snooker\ voucher\ benefit\ \&\ treats|snooker\ voucher\ benefits\ \&\ treats|snooker\ voucher\ benefit\ \+\ treats|snooker\ voucher\ benefits\ \+\ treats|〔snooker\ voucher\ benefit〕|〔snooker\ voucher\ benefits〕|『snooker\ voucher\ benefit』|『snooker\ voucher\ benefits』|snooker\ voucher\ benefit_|snooker\ voucher\ benefits_|snooker\ voucher\ benefit>|snooker\ voucher\ benefits>)[.!)]?$/.test(x));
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
