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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skydiving\ credit\ benefit|skydiving\ credit\ benefit\ program|skydiving\ credit\ provided\ benefit|skydiving\ credit\ allowance\ benefit|skydiving\ credit\ stipend\ benefit|skydiving\ credit\ coverage\ benefit|skydiving\ credit\ perk\ benefit\ program|skydiving\ credit\ access\ benefit\ program|skydiving\ credit\ benefit\ provided|employee\ skydiving\ credit\ benefit|skydiving\ credit\ benefits|skydiving\ credit\ benefit\ included|skydiving\ credit\ benefit\ package|includes\ skydiving\ credit\ benefit|free\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\-program|skydiving\-credit\ benefit\-program|skydiving\ credit\ benefit\ plan|skydiving\ credit\ benefit\ offered|skydiving\ credit\ benefits\ program|skydiving\ credit\-benefit|skydiving\-credit\ benefit|skydiving\-credit\-benefit|skydiving\ credit\-benefit\ program|skydiving\ credit\ benefits\ package|employee\ skydiving\ credit\ benefits|skydiving\ credit\ benefits\ included|skydiving\-credit\ benefits|skydiving\ credit\ benefits\ plan|skydiving\ credit\ benefits\ offered|includes\ skydiving\ credit\ benefits|free\ skydiving\ credit\ benefits|a\ skydiving\ credit\ benefit|the\ skydiving\ credit\ benefit|\(skydiving\ credit\ benefit\)|skydiving\ credit\ benefit\?|skydiving\ credit\ benefit:|skydiving–credit\ benefit|a\ skydiving\ credit\ benefits|the\ skydiving\ credit\ benefits|free\ skydiving\ credit\ benefits\ program|free\ skydiving\ credit\ benefit\ program|skydiving\ credit\ benefit\ available|skydiving\ credit\ benefits\ available|our\ skydiving\ credit\ benefit|with\ skydiving\ credit\ benefit|skydiving\ credit–benefit|skydiving\ credit\ benefit\ for\ employees|skydiving\ credit\ benefits\ for\ employees|skydiving\ credit\ benefit\ for\ staff|skydiving\ credit\ benefits\ for\ staff|skydiving\ credit\ benefit\ for\ all\ staff|skydiving\ credit\ benefits\ for\ all\ staff|skydiving—credit\ benefit|skydiving\ credit—benefit|skydiving—credit\ benefits|skydiving\ credit—benefits|skydiving–credit\ benefits|skydiving\ credit–benefits|skydiving\ credit\-benefits|skydiving\-credit\-benefits|skydiving\ credit\-benefits\ program|skydiving\-credit\ benefits\ program|skydiving\ credit\ benefit\ for\ all\ employees|skydiving\ credit\ benefits\ for\ all\ employees|skydiving\-credit\ benefit\ program|skydiving\-credit\ benefit\ plan|skydiving\-credit\ benefits\ plan|skydiving\ credit\ benefit\ programs|skydiving\ credit\ benefits\ programs|skydiving\ credit\ benefits\-program|skydiving–credit\ benefit\ program|skydiving—credit\ benefit\ program|a\ skydiving\ credit\ benefit\ program|the\ skydiving\ credit\ benefit\ program|a\ skydiving\ credit\ benefits\ program|skydiving–credit–benefit|skydiving–credit–benefits|skydiving—credit—benefit|skydiving\ credit\ benefit\ for\ team|skydiving\ credit\ benefits\ for\ team|skydiving\ credit\ benefit\ for\ the\ team|skydiving\ credit\ benefits\ for\ the\ team|including\ skydiving\ credit\ benefit|including\ skydiving\ credit\ benefits|includes\ a\ skydiving\ credit\ benefit|includes\ the\ skydiving\ credit\ benefit|including\ a\ skydiving\ credit\ benefit|including\ the\ skydiving\ credit\ benefit|your\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\ packages|skydiving\ credit\ benefit\ plans|skydiving\ credit\ benefits\ packages|skydiving\ credit\ benefits\ plans|skydiving\ credit\ benefit\ for\ everyone|skydiving\ credit\ benefits\ for\ everyone|skydiving\ credit\ benefit\ for\ members|skydiving\ credit\ benefit\ for\ workers|skydiving—credit—benefits|skydiving\ credit\ benefit\ for\ colleagues|skydiving\ credit\ benefits\ for\ colleagues|skydiving\ credit\ benefit\ for\ teammates|skydiving\ credit\ benefits\ for\ teammates|skydiving\ credit\ benefits\ for\ workers|skydiving\ credit\ benefit\ for\ all\ workers|skydiving\ credit\ benefit\ for\ personnel|skydiving\ credit\ benefits\ for\ personnel|skydiving\ credit\ benefit\ for\ all\ members|skydiving\ credit\ benefit\ program\ for\ employees|skydiving\ credit\ benefits\ program\ for\ employees|skydiving\ credit\ benefit\ plan\ for\ staff|skydiving\ credit\ benefits\ plan\ for\ staff|skydiving\ credit\ benefit\ program\ for\ staff|skydiving\ credit\ benefit\ plan\ for\ employees|skydiving\ credit\ benefits\ program\ for\ staff|skydiving\ credit\ benefits\ plan\ for\ employees|skydiving\ credit\ benefit\ for\ our\ staff|skydiving\ credit\ benefits\ for\ our\ staff|skydiving\ credit\ benefit\ for\ our\ team|skydiving\ credit\ benefits\ for\ our\ team|skydiving\ credit\ benefit\ for\ our\ employees|employee\ skydiving\ credit\ benefit\ program|employee\ skydiving\ credit\ benefits\ program|employee\ skydiving\ credit\ benefit\ plan|employees\ skydiving\ credit\ benefit\ program|staff\ skydiving\ credit\ benefit\ program|monthly\ skydiving\ credit\ benefit|monthly\ skydiving\ credit\ benefits|monthly\ skydiving\ credit\ benefit\ program|monthly\ skydiving\ credit\ benefits\ program|monthly\ skydiving\ credit\ benefit\ plan|monthly\ skydiving\ credit\ benefits\ plan|free\ skydiving\ credit\ benefit\ plan|free\ skydiving\ credit\ benefits\ plan|skydiving\ credit\ benefit\ plan\ provided|skydiving\ credit\ benefits\ plan\ provided|skydiving\ credit\ benefit\ program\ provided|skydiving\ credit\ benefit\ package\ provided|our\ skydiving\ credit\ benefits|skydiving\-credit\ benefit\ for\ staff|skydiving\-credit\ benefits\ for\ staff|skydiving\-credit\ benefit\ for\ employees|skydiving\-credit\ benefit\ for\ team|skydiving\-credit\ benefit\ for\ all\ employees|skydiving\-credit\ benefit\ for\ all\ staff|skydiving\ credit\ benefit\ for\ contractors|skydiving\ credit\ benefits\ for\ contractors|skydiving\ credit\ benefit\ scheme|skydiving\ credit\ benefits\ scheme|a\ skydiving\-credit\-benefit|a\ skydiving\-credit\ benefit|a\ skydiving\ credit\-benefit|the\ skydiving\-credit\-benefit|the\ skydiving\-credit\ benefits|the\ skydiving\ credit\-benefits|the\ skydiving\-credit\-benefits|skydiving\-credit\ benefits\ programs|skydiving\-credit\-benefits\ programs|skydiving\ credit\-benefits\ programs|annual\ skydiving\ credit\ benefit|annual\ skydiving\ credit\ benefits|annual\ skydiving\ credit\ benefit\ program|annual\ skydiving\ credit\ benefit\ plan|skydiving\ credit\ benefit\ for\ interns|skydiving\ credit\ benefits\ for\ interns|skydiving\ credit\ benefit\ program\ for\ interns|generous\ skydiving\ credit\ benefit|generous\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ for\ you|skydiving\ credit\ benefits\ for\ you|with\ a\ skydiving\ credit\ benefit|with\ a\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ program\ for\ team|skydiving\ credit\ benefits\ program\ for\ team|skydiving\ credit\ benefit\ plan\ for\ team|skydiving\ credit\ benefits\ plan\ for\ team|skydiving\ credit\ benefit\ program\ for\ the\ team|skydiving\ credit\ benefit\ plan\ for\ the\ team|skydiving\ credit\ benefit\ program\ for\ our\ team|skydiving\ credit\ benefit\ plan\ for\ our\ team|skydiving\ credit\ benefit\ package\ for\ team|skydiving\ credit\ benefits\ package\ for\ team|skydiving\ credit\ benefit\ programs\ for\ team|skydiving\ credit\ benefit\ plans\ for\ team|skydiving\ credit\ benefit\ for\ new\ hires|skydiving\ credit\ benefits\ for\ new\ hires|skydiving\ credit\ benefit\ program\ for\ new\ hires|quarterly\ skydiving\ credit\ benefit|quarterly\ skydiving\ credit\ benefits|quarterly\ skydiving\ credit\ benefit\ program|quarterly\ skydiving\ credit\ benefit\ plan|skydiving\ credits\ benefit|skydiving\ credits\ benefits|skydiving\ credit\ benefit\ monthly|skydiving\ credit\ benefits\ monthly|wellness\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\.\.\.|skydiving\ credit\ benefit\ program\ for\ all\ employees|skydiving\ credit\ benefit\ plan\ for\ all\ staff|skydiving\ credit\ benefit\ package\ for\ employees|skydiving\ credit\ benefit\ program\ for\ contractors|skydiving\ credit\ benefit\ scheme\ for\ employees|skydiving\ credit\ benefit\ for\ all\ team\ members|skydiving\ credit\ benefit\ available\ for\ employees|skydiving\ credit\ benefit\ included\ for\ staff|skydiving\ credit\ benefit\ stipend|skydiving\ credit\ benefit\ of\ \$100|skydiving\ credit\ benefits\ program\ for\ all\ employees|skydiving\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ skydiving\ credit\ benefit|free\ monthly\ skydiving\ credit\ benefits|monthly\ free\ skydiving\ credit\ benefit|free\ weekly\ skydiving\ credit\ benefit|free\ annual\ skydiving\ credit\ benefit|free\ quarterly\ skydiving\ credit\ benefit|weekly\ skydiving\ credit\ benefit|weekly\ skydiving\ credit\ benefits|daily\ skydiving\ credit\ benefit|daily\ skydiving\ credit\ benefits|generous\ skydiving\ credit\ benefit\ program|generous\ skydiving\ credit\ benefits\ program|generous\ skydiving\ credit\ benefit\ plan|generous\ skydiving\ credit\ benefit\ package|monthly\ skydiving\ credit\ benefit\ package|monthly\ skydiving\ credit\ benefits\ package|annual\ skydiving\ credit\ benefit\ package|quarterly\ skydiving\ credit\ benefit\ package|weekly\ skydiving\ credit\ benefit\ package|monthly\ skydiving\ credit\ stipend\ benefit|skydiving\ credit\ benefit\ entitlement|skydiving\ credit\ benefits\ entitlement|skydiving\ credit\ benefit\ offer|skydiving\ credit\ benefits\ offer|skydiving\ credit\ benefit\ perk|skydiving\ credit\ benefits\ perk|skydiving\ credit\ benefit\ available\ for\ staff|skydiving\ credit\ benefit\ \(included\)|skydiving\ credit\ benefits\ \(included\)|free\ skydiving\ credit\ benefit\ for\ staff|free\ skydiving\ credit\ benefits\ for\ staff|free\ skydiving\ credit\ benefit\ for\ employees|free\ skydiving\ credit\ benefits\ for\ employees|free\ skydiving\ credit\ benefit\ for\ team|free\ skydiving\ credit\ benefit\ for\ all\ staff|free\ skydiving\ credit\ benefit\ for\ our\ staff|free\ skydiving\ credit\ benefit\ for\ our\ team|our\ skydiving\ credit\ benefit\ program|our\ skydiving\ credit\ benefits\ program|our\ skydiving\ credit\ benefit\ plan|our\ skydiving\ credit\ benefits\ plan|our\ skydiving\ credit\ benefit\ package|our\ skydiving\ credit\ benefits\ package|your\ skydiving\ credit\ benefit\ program|your\ skydiving\ credit\ benefit\ plan|skydiving\ credit\ benefit\ for\ remote\ staff|skydiving\ credit\ benefits\ for\ remote\ staff|skydiving\ credit\ benefit\ for\ remote\ employees|skydiving\ credit\ benefits\ for\ remote\ employees|skydiving\ credit\ benefit\ for\ remote\ team|skydiving\ credit\ benefit\ for\ remote\ workers|skydiving\ credit\ benefit\ for\ remote\ team\ members|remote\ skydiving\ credit\ benefit|remote\ skydiving\ credit\ benefits|remote\ skydiving\ credit\ benefit\ program|skydiving\ credit\ benefit\ for\ hybrid\ staff|skydiving\ credit\ benefit\ for\ hybrid\ employees|hybrid\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\ for\ on\-site\ staff|staff\ skydiving\ credit\ benefit|staff\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ schemes|skydiving\ credit\ benefits\ schemes|skydiving\ credit\ benefit\ of\ \$50|skydiving\ credit\ benefits\ of\ \$50|skydiving\ credit\ benefit\ of\ \$25|skydiving\ credit\ benefit\ of\ \$200|monthly\ free\ skydiving\ credit\ benefits|free\ monthly\ skydiving\ credit\ benefit\ program|with\ skydiving\ credit\ benefits|with\ the\ skydiving\ credit\ benefit|with\ the\ skydiving\ credit\ benefits|our\ skydiving\ credit\ benefit\ for\ staff|our\ skydiving\ credit\ benefits\ for\ staff|our\ skydiving\ credit\ benefit\ for\ employees|our\ skydiving\ credit\ benefit\ for\ team|your\ skydiving\ credit\ benefit\ for\ staff|skydiving\ credit\ benefits\ provided|skydiving\ credit\ benefit\ provided\ for\ staff|weekly\ skydiving\ credit\ benefit\ program|weekly\ skydiving\ credit\ benefits\ program|weekly\ skydiving\ credit\ benefit\ plan|daily\ skydiving\ credit\ benefit\ program|skydiving\ credit\ benefit\ for\ part\-timers|skydiving\ credit\ benefits\ for\ part\-timers|skydiving\ credit\ benefit\ for\ part\-time\ staff|skydiving\ credit\ benefit\ for\ full\-time\ staff|complimentary\ skydiving\ credit\ benefit|complimentary\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ for\ vendors|skydiving\ credit\ benefits\ for\ vendors|skydiving\ credit\ benefit\ onsite|skydiving\ credit\ benefits\ onsite|skydiving\ credit\ benefit\ on\-site|skydiving\ credit\ benefit\ for\ seasonal\ staff|skydiving\ credit\ benefits\ for\ seasonal\ staff|skydiving\ credit\ benefit\ for\ temporary\ staff|skydiving\ credit\ benefits\ for\ temporary\ staff|skydiving\ credit\ benefit\ for\ contract\ staff|skydiving\ credit\ benefits\ for\ contract\ staff|skydiving\ credit\ benefits\ for\ on\-site\ staff|skydiving\ credit\ benefits\ for\ on\-site\ employees|skydiving\ credit\ benefits\ for\ hybrid\ staff|skydiving\ credit\ benefits\ for\ hybrid\ employees|skydiving\ credit\ benefit\ for\ hybrid\ team|skydiving\ credit\ benefits\ for\ hybrid\ team|skydiving\ credit\ benefits\ for\ remote\ workers|skydiving\ credit\ benefit\ for\ on\-site\ team|skydiving\ credit\ benefits\ for\ on\-site\ team|skydiving\ credit\ benefit\ for\ on\-site\ workers|skydiving\ credit\ benefits\ for\ on\-site\ workers|skydiving\ credit\ benefit\ included\ for\ everyone|skydiving\ credit\ benefits\ included\ for\ everyone|skydiving\ credit\ benefit\ \(free\)|skydiving\ credit\ benefits\ \(free\)|skydiving\ credit\ benefit\ for\ seasonal\ employees|skydiving\ credit\ benefit\ for\ temporary\ employees|seasonal\ skydiving\ credit\ benefit|temporary\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\ for\ seasonal\ workers|skydiving\ credit\ benefits\ for\ seasonal\ workers|skydiving\ credit\ benefit\ for\ contract\ workers|skydiving\ credit\ benefits\ for\ contract\ workers|skydiving\ credit\ benefit\ for\ hybrid\ workers|skydiving\ credit\ benefits\ for\ hybrid\ workers|skydiving\ credit\ benefits\ for\ all\ workers|skydiving\ credit\ benefit\ options|skydiving\ credit\ benefits\ options|skydiving\ credit\ benefit\ option|skydiving\ credit\ benefit\ for\ volunteers|skydiving\ credit\ benefits\ for\ volunteers|skydiving\ credit\ benefits\?|skydiving\ credit\ benefits:|skydiving\ credit\ benefits\.|skydiving\ credit\ benefits!|skydiving\ credit\ benefits\)|skydiving\ credit\ benefit\ included\ for\ all|employees\ skydiving\ credit\ benefit|employees\ skydiving\ credit\ benefits|a\ skydiving\ credit\ benefit\ for\ employees|a\ skydiving\ credit\ benefit\ for\ staff|the\ skydiving\ credit\ benefit\ for\ employees|the\ skydiving\ credit\ benefit\ for\ staff|skydiving\ credit\ benefit\ for\ the\ whole\ team|skydiving\ credit\ benefits\ for\ the\ whole\ team|skydiving\ credit\ benefit\ for\ everybody|skydiving\ credit\ benefits\ for\ everybody|paid\ skydiving\ credit\ benefit|paid\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ reimbursement|skydiving\ credit\ benefits\ reimbursement|skydiving\ credit\ benefit\ for\ new\ staff|skydiving\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ skydiving\ credit\ benefit|includes\ generous\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\ for\ new\ employees|skydiving\ credit\ benefits\ for\ new\ employees|skydiving\ credit\ benefit\ for\ all|skydiving\ credit\ benefits\ for\ all|skydiving\ credit\ benefit\ for\ the\ staff|skydiving\ credit\ benefits\ for\ the\ staff|skydiving\ credit\ benefit\ for\ the\ employees|skydiving\ credit\ benefits\ for\ the\ employees|skydiving\ credit\ benefit\ for\ people|skydiving\ credit\ benefits\ for\ people|skydiving\ credit\ benefit\ for\ the\ office|skydiving\ credit\ benefits\ for\ the\ office|offers\ skydiving\ credit\ benefit|offers\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ at\ no\ cost|skydiving\ credit\ benefits\ at\ no\ cost|skydiving\ credit\ benefit\ annually|skydiving\ credit\ benefits\ annually|skydiving\ credit\ benefit\ yearly|skydiving\ credit\ benefits\ yearly|skydiving\ credit\ benefit\ for\ staff\ members|skydiving\ credit\ benefits\ for\ staff\ members|skydiving\ credit\ benefit\ of\ \$75|skydiving\ credit\ benefit\ of\ \$150|skydiving\ credit\ benefit\ of\ \$1000|yearly\ skydiving\ credit\ benefit|yearly\ skydiving\ credit\ benefits|we\ offer\ a\ skydiving\ credit\ benefit|we\ offer\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\ applies|skydiving\ credit\ benefits\ apply|skydiving\ credit\ benefit\ eligibility|skydiving\ credit\ benefits\ eligibility|skydiving\ credit\ benefit\ for\ freelancers|skydiving\ credit\ benefits\ for\ freelancers|skydiving\ credit\ benefit\ for\ gig\ workers|skydiving\ credit\ benefit\ for\ shift\ workers|skydiving\ credit\ benefit\ for\ night\ staff|skydiving\ credit\ benefit\ for\ weekend\ staff|skydiving\ credit\ benefit\ for\ hourly\ staff|skydiving\ credit\ benefit\ for\ managers|skydiving\ credit\ benefit\ for\ directors|skydiving\ credit\ benefit\ for\ drivers|skydiving\ credit\ benefit\ for\ nurses|skydiving\ credit\ benefit\ for\ trainees|skydiving\ credit\ benefit\ for\ part\-time\ workers|skydiving\ credit\ benefits\ for\ part\-time\ workers|skydiving\ credit\ benefit\ for\ full\-time\ workers|skydiving\ credit\ benefits\ for\ full\-time\ workers|skydiving\ credit\ benefit\ for\ our\ contractors|skydiving\ credit\ benefits\ for\ our\ contractors|skydiving\ credit\ benefit\ of\ \$250|skydiving\ credit\ benefit\ of\ \$300|skydiving\ credit\ benefit\ worth\ \$100|skydiving\ credit\ benefit\ worth\ \$500|skydiving\ credit\ benefit\ up\ to\ \$100|skydiving\ credit\ benefits\ up\ to\ \$100|skydiving\ credit\ benefit\ \(monthly\)|skydiving\ credit\ benefits\ \(monthly\)|skydiving\ credit\ benefit\ \(remote\)|skydiving\ credit\ benefit\ \(for\ employees\)|skydiving\ credit\ benefit\ subsidy|skydiving\ credit\ benefit\ discount|skydiving\ credit\ benefit\ voucher|subsidized\ skydiving\ credit\ benefit|subsidized\ skydiving\ credit\ benefits|company\ skydiving\ credit\ benefit|company\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ –\ program|skydiving\ credit\ benefit\ –\ included|skydiving\ credit\ benefit!!|skydiving\ credit\ benefits!!|skydiving\ credit\ benefit!\?|skydiving\ credit\ benefit\ for\ students|skydiving\ credit\ benefits\ for\ students|skydiving\ credit\ benefit\ for\ learners|skydiving\ credit\ benefits\ for\ learners|skydiving\ credit\ benefit\ for\ pupils|skydiving\ credit\ benefit\ for\ teachers|skydiving\ credit\ benefit\ for\ parents|skydiving\ credit\ benefit\ for\ graduates|skydiving\ credit\ benefit\ for\ alumni|skydiving\ credit\ benefit\ for\ a\ student|student\ skydiving\ credit\ benefit|student\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ credit|skydiving\ credit\ benefits\ credit|skydiving\ credit\ benefit\ credits|skydiving\ credit\ benefit\ worth\ \$250|skydiving\ credit\ benefits\ worth\ \$250|skydiving\ credit\ benefit\ worth\ \$50|skydiving\ credit\ benefit\ worth\ \$200|skydiving\ credit\ benefit\ worth\ \$75|skydiving\ credit\ benefit\ worth\ \$150|skydiving\ credit\ benefit\ of\ \$500|skydiving\ credit\ benefits\ of\ \$500|skydiving\ credit\ benefit\ up\ to\ \$250|skydiving\ credit\ benefits\ up\ to\ \$250|skydiving\ credit\ benefit\ allowance|skydiving\ credit\ benefits\ allowance|skydiving\ credit\ benefit\ cashback|skydiving\ credit\ benefit\ rebate|skydiving\ credit\ benefit\ refund|skydiving\ credit\ benefit\-programs|skydiving\ credit\ benefits\-programs|skydiving\ credit\ benefit\-plans|skydiving\ credit\ benefit\-packages|skydiving\ credit\ benefit–program|skydiving\ credit\ benefit–programs|skydiving\ credit\ benefit–plan|skydiving\ credit\ benefit–plans|skydiving\ credit\ benefit–package|skydiving\ credit\ benefit–packages|skydiving\ credit\ benefits–program|skydiving\ credit\ benefits–programs|skydiving\ credit\ benefit—program|skydiving\ credit\ benefit—programs|skydiving\ credit\ benefit—plan|skydiving\ credit\ benefit—package|skydiving\ credit\ benefit\ \(staff\)|skydiving\ credit\ benefits\ \(staff\)|skydiving\ credit\ benefit\ \(employees\)|skydiving\ credit\ benefit\ \(team\)|skydiving\ credit\ benefit\ \(all\ staff\)|skydiving\ credit\ benefit\ \(everyone\)|skydiving\ credit\ benefit\ \(for\ staff\)|no\ skydiving\ credit\ benefit|no\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ policy|skydiving\ credit\ benefits\ policy|skydiving\ credit\ benefit\ policies|skydiving\ credit\ benefits–plan|skydiving\ credit\ benefits–plans|skydiving\ credit\ benefits–package|skydiving\ credit\ benefits–packages|skydiving\ credit\ benefits—program|skydiving\ credit\ benefits—programs|skydiving\ credit\ benefits—plan|skydiving\ credit\ benefits—plans|skydiving\ credit\ benefits—package|skydiving\ credit\ benefits—packages|skydiving\ credit\ benefit—plans|skydiving\ credit\ benefit—packages|skydiving\ credit\ benefit\-perk|skydiving\ credit\ benefit\-perks|skydiving\ credit\ benefits\-perk|skydiving\ credit\ benefit\-scheme|skydiving\ credit\ benefit\-schemes|skydiving\ credit\ benefit\-option|skydiving\ credit\ benefit\-options|skydiving\ credit\ benefit\-policy|skydiving\ credit\ benefit\-policies|skydiving\ credit\ benefit\-entitlement|skydiving\ credit\ benefit\-reimbursement|skydiving\ credit\ benefit\-stipend|skydiving\ credit\ benefit\-allowance|a\ skydiving\ credit\ benefit\ plan|a\ skydiving\ credit\ benefit\ plans|a\ skydiving\ credit\ benefit\ package|a\ skydiving\ credit\ benefit\ packages|a\ skydiving\ credit\ benefits\ plan|a\ skydiving\ credit\ benefits\ package|a\ skydiving\ credit\ benefit\ perk|a\ skydiving\ credit\ benefit\ scheme|a\ skydiving\ credit\ benefit\ policy|the\ skydiving\ credit\ benefit\ plan|the\ skydiving\ credit\ benefit\ package|the\ skydiving\ credit\ benefits\ plan|the\ skydiving\ credit\ benefits\ package|the\ skydiving\ credit\ benefit\ perk|the\ skydiving\ credit\ benefit\ scheme|skydiving\ credit\ benefit\ today|skydiving\ credit\ benefits\ today|skydiving\ credit\ benefit\ now|skydiving\ credit\ benefits\ now|skydiving\ credit\ benefit\ plan\ today|skydiving\ credit\ benefit\ program\ today|skydiving\ credit\ benefit\ of\ \$400|skydiving\ credit\ benefits\ of\ \$400|skydiving\ credit\ benefit\ worth\ \$400|skydiving\ credit\ benefits\ worth\ \$400|skydiving\ credit\ benefit\ up\ to\ \$400|skydiving\ credit\ benefits\ up\ to\ \$400|skydiving\ credit\ benefit\ of\ \$600|skydiving\ credit\ benefits\ of\ \$600|skydiving\ credit\ benefit\ worth\ \$600|skydiving\ credit\ benefits\ worth\ \$600|skydiving\ credit\ benefit\ up\ to\ \$600|skydiving\ credit\ benefits\ up\ to\ \$600|skydiving\ credit\ benefit\ of\ \$800|skydiving\ credit\ benefits\ of\ \$800|skydiving\ credit\ benefit\ worth\ \$800|skydiving\ credit\ benefits\ worth\ \$800|skydiving\ credit\ benefit\ up\ to\ \$800|skydiving\ credit\ benefits\ up\ to\ \$800|skydiving\ credit\ benefit\ for\ dads|skydiving\ credit\ benefits\ for\ dads|skydiving\ credit\ benefit\ for\ fathers|skydiving\ credit\ benefits\ for\ fathers|skydiving\ credit\ benefits\ for\ parents|skydiving\ credit\ benefit\ for\ crew|skydiving\ credit\ benefits\ for\ crew|skydiving\ credit\ benefit\ for\ aides|skydiving\ credit\ benefits\ for\ aides|skydiving\ credit\ benefit\ for\ temps|skydiving\ credit\ benefits\ for\ temps|skydiving\ credit\ benefit\ for\ helpers|skydiving\ credit\ benefits\ for\ helpers|skydiving\ credit\ benefit\ for\ apprentices|skydiving\ credit\ benefits\ for\ apprentices|skydiving\ credit\ benefit\ for\ applicants|skydiving\ credit\ benefits\ for\ applicants|skydiving\ credit\ benefit\ for\ candidates|skydiving\ credit\ benefits\ for\ candidates|skydiving\ credit\ benefit\ for\ executives|skydiving\ credit\ benefits\ for\ executives|skydiving\ credit\ benefit\ bonus|skydiving\ credit\ benefits\ bonus|skydiving\ credit\ benefit\ grant|skydiving\ credit\ benefits\ grant|skydiving\ credit\ benefit\ points|skydiving\ credit\ benefits\ points|skydiving\ credit\ benefit\ reward|skydiving\ credit\ benefits\ reward|skydiving\ credit\ benefit\ coverage|skydiving\ credit\ benefits\ coverage|skydiving\ credit\ benefit\ fund|skydiving\ credit\ benefits\ fund|skydiving\ credit\ benefit\ support|skydiving\ credit\ benefits\ support|additional\ skydiving\ credit\ benefit|additional\ skydiving\ credit\ benefits|extra\ skydiving\ credit\ benefit|extra\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ \$400|skydiving\ credit\ benefits\ \$400|skydiving\ credit\ benefit\ \$600|skydiving\ credit\ benefits\ \$600|skydiving\ credit\ benefit\ \$800|skydiving\ credit\ benefits\ \$800|skydiving\ credit\ benefit\ \$900|skydiving\ credit\ benefits\ \$900|skydiving\ credit\ benefit\ of\ \$900|skydiving\ credit\ benefits\ of\ \$900|skydiving\ credit\ benefit\ worth\ \$900|skydiving\ credit\ benefits\ worth\ \$900|skydiving\ credit\ benefit\ up\ to\ \$900|skydiving\ credit\ benefits\ up\ to\ \$900|skydiving\ credit\ benefit\ for\ moms|skydiving\ credit\ benefits\ for\ moms|skydiving\ credit\ benefit\ for\ mothers|skydiving\ credit\ benefits\ for\ mothers|skydiving\ credit\ benefit\ for\ kids|skydiving\ credit\ benefits\ for\ kids|skydiving\ credit\ benefit\ for\ children|skydiving\ credit\ benefits\ for\ children|skydiving\ credit\ benefit\ for\ seniors|skydiving\ credit\ benefits\ for\ seniors|skydiving\ credit\ benefit\ for\ retirees|skydiving\ credit\ benefits\ for\ retirees|skydiving\ credit\ benefit\ for\ veterans|skydiving\ credit\ benefits\ for\ veterans|skydiving\ credit\ benefit\ for\ spouses|skydiving\ credit\ benefits\ for\ spouses|skydiving\ credit\ benefit\ for\ partners|skydiving\ credit\ benefits\ for\ partners|skydiving\ credit\ benefit\ for\ families|skydiving\ credit\ benefits\ for\ families|skydiving\ credit\ benefit\ for\ dependents|skydiving\ credit\ benefits\ for\ dependents|skydiving\ credit\ benefit\ card|skydiving\ credit\ benefits\ card|skydiving\ credit\ benefit\ pass|skydiving\ credit\ benefits\ pass|skydiving\ credit\ benefit\ access|skydiving\ credit\ benefits\ access|skydiving\ credit\ benefit\ entry|skydiving\ credit\ benefits\ entry|skydiving\ credit\ benefit\ \$1000|skydiving\ credit\ benefits\ \$1000|skydiving\ credit\ benefit\ worth\ \$1000|skydiving\ credit\ benefits\ worth\ \$1000|skydiving\ credit\ benefit\ up\ to\ \$1000|skydiving\ credit\ benefits\ up\ to\ \$1000|skydiving\ credit\ benefit\ \$125|skydiving\ credit\ benefits\ \$125|skydiving\ credit\ benefit\ \$175|skydiving\ credit\ benefits\ \$175|skydiving\ credit\ benefit\ for\ grandparents|skydiving\ credit\ benefits\ for\ grandparents|skydiving\ credit\ benefit\ for\ toddlers|skydiving\ credit\ benefits\ for\ toddlers|skydiving\ credit\ benefit\ for\ infants|skydiving\ credit\ benefits\ for\ infants|skydiving\ credit\ benefit\ for\ babies|skydiving\ credit\ benefits\ for\ babies|skydiving\ credit\ benefit\ for\ teens|skydiving\ credit\ benefits\ for\ teens|skydiving\ credit\ benefit\ for\ teenagers|skydiving\ credit\ benefits\ for\ teenagers|skydiving\ credit\ benefit\ for\ adults|skydiving\ credit\ benefits\ for\ adults|skydiving\ credit\ benefit\ for\ women|skydiving\ credit\ benefits\ for\ women|skydiving\ credit\ benefit\ for\ men|skydiving\ credit\ benefits\ for\ men|skydiving\ credit\ benefit\ for\ girls|skydiving\ credit\ benefits\ for\ girls|skydiving\ credit\ benefit\ for\ boys|skydiving\ credit\ benefits\ for\ boys|skydiving\ credit\ benefit\ ticket|skydiving\ credit\ benefits\ ticket|skydiving\ credit\ benefits\ voucher|skydiving\ credit\ benefit\ membership|skydiving\ credit\ benefits\ membership|skydiving\ credit\ benefit\ subscription|skydiving\ credit\ benefits\ subscription|skydiving\ credit\ benefit\ \$1500|skydiving\ credit\ benefits\ \$1500|skydiving\ credit\ benefit\ worth\ \$1500|skydiving\ credit\ benefits\ worth\ \$1500|skydiving\ credit\ benefit\ up\ to\ \$1500|skydiving\ credit\ benefits\ up\ to\ \$1500|skydiving\ credit\ benefit\ \$225|skydiving\ credit\ benefits\ \$225|skydiving\ credit\ benefit\ \$275|skydiving\ credit\ benefits\ \$275|skydiving\ credit\ benefit\ is\ included|skydiving\ credit\ benefits\ are\ included|skydiving\ credit\ benefit\ is\ provided|skydiving\ credit\ benefits\ are\ provided|skydiving\ credit\ benefit\ \-\ included|skydiving\ credit\ benefits\ \-\ included|skydiving\ credit\ benefit\ \-\ provided|skydiving\ credit\ benefits\ \-\ provided|a\ monthly\ skydiving\ credit\ benefit|a\ monthly\ skydiving\ credit\ benefits|the\ monthly\ skydiving\ credit\ benefit|skydiving\ credit\ benefit\ per\ month|skydiving\ credit\ benefits\ per\ month|skydiving\ credit\ benefit\ per\ year|skydiving\ credit\ benefits\ per\ year|skydiving\ credit\ benefit\ \(worth\ \$100\)|skydiving\ credit\ benefits\ \(worth\ \$100\)|skydiving\ credit\ benefit\ \&\ more|skydiving\ credit\ benefits\ \&\ more|skydiving\ credit\ benefit\ from\ day\ one|skydiving\ credit\ benefits\ from\ day\ one|skydiving\ credit\ benefit\ for\ every\ employee|skydiving\ credit\ benefits\ for\ every\ employee|skydiving\ credit\ benefit\ for\ each\ employee|skydiving\ credit\ benefits\ for\ each\ employee|skydiving\ credit\ benefit\ for\ every\ worker|skydiving\ credit\ benefits\ for\ every\ worker|skydiving\ credit\ benefit\ for\ each\ worker|skydiving\ credit\ benefits\ for\ each\ worker|skydiving\ credit\ benefit\ for\ employee|skydiving\ credit\ benefits\ for\ employee|skydiving\ credit\ benefit\ for\ worker|skydiving\ credit\ benefits\ for\ worker|skydiving\ credit\ benefit\ for\ all\ the\ staff|skydiving\ credit\ benefits\ for\ all\ the\ staff|skydiving\ credit\ benefit\ for\ all\ the\ employees|skydiving\ credit\ benefits\ for\ all\ the\ employees|skydiving\ credit\ benefit\ perks|skydiving\ credit\ benefits\ perks|skydiving\ credit\ benefit\ weekly|skydiving\ credit\ benefits\ weekly|skydiving\ credit\ benefit\ \$700|skydiving\ credit\ benefits\ \$700|skydiving\ credit\ benefit\ \$500|skydiving\ credit\ benefits\ \$500|skydiving\ credit\ benefit\ worth\ \$950|skydiving\ credit\ benefits\ worth\ \$950|skydiving\ credit\ benefit\ worth\ \$700|skydiving\ credit\ benefits\ worth\ \$700|skydiving\ credit\ benefit\ up\ to\ \$700|skydiving\ credit\ benefits\ up\ to\ \$700|skydiving\ credit\ benefit\ for\ sons|skydiving\ credit\ benefits\ for\ sons|skydiving\ credit\ benefit\ for\ daughters|skydiving\ credit\ benefits\ for\ daughters|skydiving\ credit\ benefit\ for\ siblings|skydiving\ credit\ benefits\ for\ siblings|skydiving\ credit\ benefit\ for\ brothers|skydiving\ credit\ benefits\ for\ brothers|skydiving\ credit\ benefit\ for\ sisters|skydiving\ credit\ benefits\ for\ sisters|skydiving\ credit\ benefit\ for\ husbands|skydiving\ credit\ benefits\ for\ husbands|skydiving\ credit\ benefit\ for\ wives|skydiving\ credit\ benefits\ for\ wives|skydiving\ credit\ benefit\ for\ grandchildren|skydiving\ credit\ benefits\ for\ grandchildren|skydiving\ credit\ benefit\ for\ nieces|skydiving\ credit\ benefits\ for\ nieces|skydiving\ credit\ benefit\ for\ nephews|skydiving\ credit\ benefits\ for\ nephews|skydiving\ credit\ benefit\ for\ uncles|skydiving\ credit\ benefits\ for\ uncles|skydiving\ credit\ benefit\ for\ aunts|skydiving\ credit\ benefits\ for\ aunts|skydiving\ credit\ benefit\ for\ cousins|skydiving\ credit\ benefits\ for\ cousins|skydiving\ credit\ benefit\ wallet|skydiving\ credit\ benefits\ wallet|skydiving\ credit\ benefit\ gift|skydiving\ credit\ benefits\ gift|skydiving\ credit\ benefit\ coupon|skydiving\ credit\ benefits\ coupon|skydiving\ credit\ benefit\ deal|skydiving\ credit\ benefits\ deal|skydiving\ credit\ benefit\ credit\ card|skydiving\ credit\ benefits\ credit\ card|skydiving\ credit\ benefit\ gift\ card|skydiving\ credit\ benefits\ gift\ card|skydiving\ credit\ benefit\ \$2000|skydiving\ credit\ benefits\ \$2000|skydiving\ credit\ benefit\ worth\ \$2000|skydiving\ credit\ benefits\ worth\ \$2000|skydiving\ credit\ benefit\ up\ to\ \$2000|skydiving\ credit\ benefits\ up\ to\ \$2000|skydiving\ credit\ benefit\ \$325|skydiving\ credit\ benefits\ \$325|skydiving\ credit\ benefit\ \$375|skydiving\ credit\ benefits\ \$375|skydiving\ credit\ benefit…|skydiving\ credit\ benefits…|skydiving\ credit\ benefit\ …|skydiving\ credit\ benefits\ …|skydiving\ credit\ benefit\-|skydiving\ credit\ benefits\-|skydiving\ credit\ benefit\ \-|skydiving\ credit\ benefits\ \-|skydiving\ credit\ benefit–|skydiving\ credit\ benefits–|skydiving\ credit\ benefit—|skydiving\ credit\ benefits—|skydiving\ credit\ benefit\ wallet\ for\ employees|skydiving\ credit\ benefits\ wallet\ for\ employees|skydiving\ credit\ benefit\ wallet\ for\ staff|skydiving\ credit\ benefits\ wallet\ for\ staff|skydiving\ credit\ benefit\ for\ in\-laws|skydiving\ credit\ benefits\ for\ in\-laws|skydiving\ credit\ benefit\ for\ stepchildren|skydiving\ credit\ benefits\ for\ stepchildren|skydiving\ credit\ benefit\ for\ stepkids|skydiving\ credit\ benefits\ for\ stepkids|skydiving\ credit\ benefit\ for\ foster\ children|skydiving\ credit\ benefits\ for\ foster\ children|skydiving\ credit\ benefit\ for\ adopted\ children|skydiving\ credit\ benefits\ for\ adopted\ children|skydiving\ credit\ benefit\ for\ godchildren|skydiving\ credit\ benefits\ for\ godchildren|skydiving\ credit\ benefit\ for\ grandsons|skydiving\ credit\ benefits\ for\ grandsons|skydiving\ credit\ benefit\ for\ granddaughters|skydiving\ credit\ benefits\ for\ granddaughters|skydiving\ credit\ benefit\ for\ great\-grandchildren|skydiving\ credit\ benefits\ for\ great\-grandchildren|skydiving\ credit\ benefit\ for\ parents\-in\-law|skydiving\ credit\ benefits\ for\ parents\-in\-law|skydiving\ credit\ benefit\ for\ mothers\-in\-law|skydiving\ credit\ benefits\ for\ mothers\-in\-law|skydiving\ credit\ benefit\ for\ fathers\-in\-law|skydiving\ credit\ benefits\ for\ fathers\-in\-law|skydiving\ credit\ benefit\ for\ sisters\-in\-law|skydiving\ credit\ benefits\ for\ sisters\-in\-law|skydiving\ credit\ benefit\ for\ brothers\-in\-law|skydiving\ credit\ benefits\ for\ brothers\-in\-law|skydiving\ credit\ benefit\ check|skydiving\ credit\ benefits\ check|skydiving\ credit\ benefit\ payout|skydiving\ credit\ benefits\ payout|skydiving\ credit\ benefit\ app|skydiving\ credit\ benefits\ app|skydiving\ credit\ benefit\ portal|skydiving\ credit\ benefits\ portal|skydiving\ credit\ benefit\ account|skydiving\ credit\ benefits\ account|skydiving\ credit\ benefit\ balance|skydiving\ credit\ benefits\ balance|skydiving\ credit\ benefit\ \$2500|skydiving\ credit\ benefits\ \$2500|skydiving\ credit\ benefit\ worth\ \$2500|skydiving\ credit\ benefits\ worth\ \$2500|skydiving\ credit\ benefit\ up\ to\ \$2500|skydiving\ credit\ benefits\ up\ to\ \$2500|skydiving\ credit\ benefit\ \$100|skydiving\ credit\ benefits\ \$100|skydiving\ credit\ benefit\ \$425|skydiving\ credit\ benefits\ \$425|skydiving\ credit\ benefit\ \$475|skydiving\ credit\ benefits\ \$475|skydiving\ credit\ benefit\ each\ month|skydiving\ credit\ benefits\ each\ month|skydiving\ credit\ benefit\ every\ month|skydiving\ credit\ benefits\ every\ month|skydiving\ credit\ benefit\ each\ year|skydiving\ credit\ benefits\ each\ year|skydiving\ credit\ benefit\ every\ year|skydiving\ credit\ benefits\ every\ year|skydiving\ credit\ benefit\ each\ week|skydiving\ credit\ benefits\ each\ week|skydiving\ credit\ benefit\ every\ week|skydiving\ credit\ benefits\ every\ week|skydiving\ credit\ benefit\ each\ day|skydiving\ credit\ benefits\ each\ day|skydiving\ credit\ benefit\ every\ day|skydiving\ credit\ benefits\ every\ day|skydiving\ credit\ benefit\ per\ week|skydiving\ credit\ benefits\ per\ week|skydiving\ credit\ benefit\ per\ day|skydiving\ credit\ benefits\ per\ day|skydiving\ credit\ benefit;|skydiving\ credit\ benefits;|skydiving\ credit\ benefit,|skydiving\ credit\ benefits,|skydiving\ credit\ benefit\ check\ for\ employees|skydiving\ credit\ benefits\ check\ for\ employees|skydiving\ credit\ benefit\ account\ for\ staff|skydiving\ credit\ benefits\ account\ for\ staff|free\ skydiving\ credit\ benefits\ for\ all\ staff|free\ skydiving\ credit\ benefit\ for\ all\ employees|free\ skydiving\ credit\ benefits\ for\ all\ employees|free\ skydiving\ credit\ benefits\ for\ team|free\ skydiving\ credit\ benefit\ for\ volunteers|free\ skydiving\ credit\ benefits\ for\ volunteers|free\ skydiving\ credit\ benefit\ for\ workers|free\ skydiving\ credit\ benefits\ for\ workers|free\ skydiving\ credit\ benefit\ for\ everyone|free\ skydiving\ credit\ benefits\ for\ everyone|free\ skydiving\ credit\ benefit\ for\ team\ members|free\ skydiving\ credit\ benefits\ for\ team\ members|free\ skydiving\ credit\ benefit\ for\ colleagues|free\ skydiving\ credit\ benefits\ for\ colleagues|includes\ skydiving\ credit\ benefit\ for\ staff|includes\ skydiving\ credit\ benefits\ for\ staff|includes\ skydiving\ credit\ benefit\ for\ employees|includes\ skydiving\ credit\ benefits\ for\ employees|includes\ skydiving\ credit\ benefit\ for\ all\ staff|includes\ skydiving\ credit\ benefits\ for\ all\ staff|includes\ skydiving\ credit\ benefit\ for\ all\ employees|includes\ skydiving\ credit\ benefits\ for\ all\ employees|includes\ skydiving\ credit\ benefit\ for\ team|includes\ skydiving\ credit\ benefits\ for\ team|includes\ skydiving\ credit\ benefit\ for\ volunteers|includes\ skydiving\ credit\ benefits\ for\ volunteers|includes\ skydiving\ credit\ benefit\ for\ workers|includes\ skydiving\ credit\ benefits\ for\ workers|includes\ skydiving\ credit\ benefit\ for\ everyone|includes\ skydiving\ credit\ benefits\ for\ everyone|includes\ skydiving\ credit\ benefit\ for\ team\ members|includes\ skydiving\ credit\ benefits\ for\ team\ members|includes\ skydiving\ credit\ benefit\ for\ colleagues|includes\ skydiving\ credit\ benefits\ for\ colleagues|with\ skydiving\ credit\ benefit\ for\ staff|with\ skydiving\ credit\ benefits\ for\ staff|with\ skydiving\ credit\ benefit\ for\ employees|with\ skydiving\ credit\ benefits\ for\ employees|with\ skydiving\ credit\ benefit\ for\ all\ staff|with\ skydiving\ credit\ benefits\ for\ all\ staff|with\ skydiving\ credit\ benefit\ for\ all\ employees|with\ skydiving\ credit\ benefits\ for\ all\ employees|with\ skydiving\ credit\ benefit\ for\ team|with\ skydiving\ credit\ benefits\ for\ team|with\ skydiving\ credit\ benefit\ for\ volunteers|with\ skydiving\ credit\ benefits\ for\ volunteers|with\ skydiving\ credit\ benefit\ for\ workers|with\ skydiving\ credit\ benefits\ for\ workers|with\ skydiving\ credit\ benefit\ for\ everyone|with\ skydiving\ credit\ benefits\ for\ everyone|with\ skydiving\ credit\ benefit\ for\ team\ members|with\ skydiving\ credit\ benefits\ for\ team\ members|with\ skydiving\ credit\ benefit\ for\ colleagues|with\ skydiving\ credit\ benefits\ for\ colleagues|our\ skydiving\ credit\ benefits\ for\ employees|our\ skydiving\ credit\ benefit\ for\ all\ staff|our\ skydiving\ credit\ benefits\ for\ all\ staff|our\ skydiving\ credit\ benefit\ for\ all\ employees|our\ skydiving\ credit\ benefits\ for\ all\ employees|our\ skydiving\ credit\ benefits\ for\ team|our\ skydiving\ credit\ benefit\ for\ volunteers|our\ skydiving\ credit\ benefits\ for\ volunteers|our\ skydiving\ credit\ benefit\ for\ workers|our\ skydiving\ credit\ benefits\ for\ workers|our\ skydiving\ credit\ benefit\ for\ everyone|our\ skydiving\ credit\ benefits\ for\ everyone|our\ skydiving\ credit\ benefit\ for\ team\ members|our\ skydiving\ credit\ benefits\ for\ team\ members|our\ skydiving\ credit\ benefit\ for\ colleagues|our\ skydiving\ credit\ benefits\ for\ colleagues|your\ skydiving\ credit\ benefits\ for\ staff|your\ skydiving\ credit\ benefit\ for\ employees|your\ skydiving\ credit\ benefits\ for\ employees|your\ skydiving\ credit\ benefit\ for\ all\ staff|your\ skydiving\ credit\ benefits\ for\ all\ staff|your\ skydiving\ credit\ benefit\ for\ all\ employees|your\ skydiving\ credit\ benefits\ for\ all\ employees|your\ skydiving\ credit\ benefit\ for\ team|your\ skydiving\ credit\ benefits\ for\ team|your\ skydiving\ credit\ benefit\ for\ volunteers|your\ skydiving\ credit\ benefits\ for\ volunteers|your\ skydiving\ credit\ benefit\ for\ workers|your\ skydiving\ credit\ benefits\ for\ workers|your\ skydiving\ credit\ benefit\ for\ everyone|your\ skydiving\ credit\ benefits\ for\ everyone|your\ skydiving\ credit\ benefit\ for\ team\ members|your\ skydiving\ credit\ benefits\ for\ team\ members|your\ skydiving\ credit\ benefit\ for\ colleagues|your\ skydiving\ credit\ benefits\ for\ colleagues|skydiving\ credit\ benefit\ for\ widows|skydiving\ credit\ benefits\ for\ widows|skydiving\ credit\ benefit\ for\ widowers|skydiving\ credit\ benefits\ for\ widowers|skydiving\ credit\ benefit\ for\ orphans|skydiving\ credit\ benefits\ for\ orphans|skydiving\ credit\ benefit\ for\ foster\ parents|skydiving\ credit\ benefits\ for\ foster\ parents|skydiving\ credit\ benefit\ for\ single\ parents|skydiving\ credit\ benefits\ for\ single\ parents|skydiving\ credit\ benefit\ for\ new\ parents|skydiving\ credit\ benefits\ for\ new\ parents|skydiving\ credit\ benefit\ for\ expecting\ mothers|skydiving\ credit\ benefits\ for\ expecting\ mothers|skydiving\ credit\ benefit\ for\ pregnant\ women|skydiving\ credit\ benefits\ for\ pregnant\ women|skydiving\ credit\ benefit\ helpline|skydiving\ credit\ benefits\ helpline|skydiving\ credit\ benefit\ hotline|skydiving\ credit\ benefits\ hotline|skydiving\ credit\ benefit\ center|skydiving\ credit\ benefits\ center|skydiving\ credit\ benefit\ centre|skydiving\ credit\ benefits\ centre|skydiving\ credit\ benefit\ office|skydiving\ credit\ benefits\ office|skydiving\ credit\ benefit\ desk|skydiving\ credit\ benefits\ desk|skydiving\ credit\ benefit\ line|skydiving\ credit\ benefits\ line|skydiving\ credit\ benefit\ \$3000|skydiving\ credit\ benefits\ \$3000|skydiving\ credit\ benefit\ worth\ \$3000|skydiving\ credit\ benefits\ worth\ \$3000|skydiving\ credit\ benefit\ up\ to\ \$3000|skydiving\ credit\ benefits\ up\ to\ \$3000|skydiving\ credit\ benefit\ \$525|skydiving\ credit\ benefits\ \$525|skydiving\ credit\ benefit\ \$575|skydiving\ credit\ benefits\ \$575|skydiving\ credit\ benefit\ twice\ a\ month|skydiving\ credit\ benefits\ twice\ a\ month|skydiving\ credit\ benefit\ twice\ a\ year|skydiving\ credit\ benefits\ twice\ a\ year|skydiving\ credit\ benefit\ once\ a\ month|skydiving\ credit\ benefits\ once\ a\ month|skydiving\ credit\ benefit\ once\ a\ year|skydiving\ credit\ benefits\ once\ a\ year|skydiving\ credit\ benefit\.\.|skydiving\ credit\ benefits\.\.|free\ skydiving\-credit\ benefit|free\ skydiving\-credit\ benefits|includes\ skydiving\-credit\ benefit|includes\ skydiving\-credit\ benefits|with\ skydiving\-credit\ benefit|with\ skydiving\-credit\ benefits|our\ skydiving\-credit\ benefit|our\ skydiving\-credit\ benefits|your\ skydiving\-credit\ benefit|your\ skydiving\-credit\ benefits|a\ skydiving\-credit\ benefits|the\ skydiving\-credit\ benefit|monthly\ skydiving\-credit\ benefit|monthly\ skydiving\-credit\ benefits|annual\ skydiving\-credit\ benefit|annual\ skydiving\-credit\ benefits|generous\ skydiving\-credit\ benefit|generous\ skydiving\-credit\ benefits|paid\ skydiving\-credit\ benefit|paid\ skydiving\-credit\ benefits|skydiving\-credit\ benefits\ for\ employees|skydiving\-credit\ benefits\ for\ all\ staff|skydiving\-credit\ benefits\ for\ all\ employees|skydiving\-credit\ benefits\ for\ team|skydiving\-credit\ benefit\ for\ volunteers|skydiving\-credit\ benefits\ for\ volunteers|skydiving\-credit\ benefit\ for\ workers|skydiving\-credit\ benefits\ for\ workers|skydiving\-credit\ benefit\ for\ everyone|skydiving\-credit\ benefits\ for\ everyone|skydiving\-credit\ benefit\ for\ team\ members|skydiving\-credit\ benefits\ for\ team\ members|skydiving\-credit\ benefit\ for\ colleagues|skydiving\-credit\ benefits\ for\ colleagues|skydiving\-credit\ benefit\ for\ contractors|skydiving\-credit\ benefits\ for\ contractors|skydiving\-credit\ benefit\ for\ interns|skydiving\-credit\ benefits\ for\ interns|skydiving\-credit\ benefit\ package|skydiving\-credit\ benefits\ package|skydiving\-credit\ benefit\ scheme|skydiving\-credit\ benefits\ scheme|skydiving\-credit\ benefit\ policy|skydiving\-credit\ benefits\ policy|skydiving\-credit\ benefit\ perk|skydiving\-credit\ benefits\ perk|skydiving\-credit\ benefit\ options|skydiving\-credit\ benefits\ options|skydiving\ credit\ benefit\ \$3500|skydiving\ credit\ benefits\ \$3500|skydiving\ credit\ benefit\ worth\ \$3500|skydiving\ credit\ benefits\ worth\ \$3500|skydiving\ credit\ benefit\ up\ to\ \$3500|skydiving\ credit\ benefits\ up\ to\ \$3500|skydiving\ credit\ benefit\ \$625|skydiving\ credit\ benefits\ \$625|skydiving\ credit\ benefit\ \$675|skydiving\ credit\ benefits\ \$675|skydiving\ credit\ benefit\ for\ stepparents|skydiving\ credit\ benefits\ for\ stepparents|skydiving\ credit\ benefit\ for\ stepmothers|skydiving\ credit\ benefits\ for\ stepmothers|skydiving\ credit\ benefit\ for\ stepfathers|skydiving\ credit\ benefits\ for\ stepfathers|skydiving\ credit\ benefit\ for\ godparents|skydiving\ credit\ benefits\ for\ godparents|skydiving\ credit\ benefit\ for\ godmothers|skydiving\ credit\ benefits\ for\ godmothers|skydiving\ credit\ benefit\ for\ godfathers|skydiving\ credit\ benefits\ for\ godfathers|skydiving\ credit\ benefit\ for\ boyfriends|skydiving\ credit\ benefits\ for\ boyfriends|skydiving\ credit\ benefit\ for\ girlfriends|skydiving\ credit\ benefits\ for\ girlfriends|skydiving\ credit\ benefit\ marketplace|skydiving\ credit\ benefits\ marketplace|skydiving\ credit\ benefit\ store|skydiving\ credit\ benefits\ store|skydiving\ credit\ benefit\ shop|skydiving\ credit\ benefits\ shop|skydiving\ credit\ benefit\ catalog|skydiving\ credit\ benefits\ catalog|skydiving\ credit\ benefit\ catalogue|skydiving\ credit\ benefits\ catalogue|skydiving\ credit\ benefit\ directory|skydiving\ credit\ benefits\ directory|skydiving\ credit\ benefit\ guide|skydiving\ credit\ benefits\ guide|skydiving\ credit\ benefit\ handbook|skydiving\ credit\ benefits\ handbook|skydiving\ credit\ benefit\ every\ other\ month|skydiving\ credit\ benefits\ every\ other\ month|skydiving\ credit\ benefit\ every\ other\ year|skydiving\ credit\ benefits\ every\ other\ year|skydiving\ credit\ benefit\ every\ other\ week|skydiving\ credit\ benefits\ every\ other\ week|skydiving\ credit\ benefit\ twice\ weekly|skydiving\ credit\ benefits\ twice\ weekly|skydiving\ credit\ benefit\ twice\ monthly|skydiving\ credit\ benefits\ twice\ monthly|skydiving\ credit\ benefit\ twice\ yearly|skydiving\ credit\ benefits\ twice\ yearly|skydiving\ credit\ benefit\ once\ weekly|skydiving\ credit\ benefits\ once\ weekly|skydiving\ credit\ benefits\.\.\.|"skydiving\ credit\ benefit"|"skydiving\ credit\ benefits"|'skydiving\ credit\ benefit'|'skydiving\ credit\ benefits'|“skydiving\ credit\ benefit”|“skydiving\ credit\ benefits”|‘skydiving\ credit\ benefit’|‘skydiving\ credit\ benefits’|\[skydiving\ credit\ benefit\]|\[skydiving\ credit\ benefits\]|\{skydiving\ credit\ benefit\}|\{skydiving\ credit\ benefits\}|«skydiving\ credit\ benefit»|«skydiving\ credit\ benefits»|\(skydiving\ credit\ benefit|\(skydiving\ credit\ benefits|\[skydiving\ credit\ benefit|\[skydiving\ credit\ benefits|skydiving​\ credit\ benefit|skydiving​\ credit\ benefits|skydiving\ credit\ bene​fit|skydiving\ credit\ bene​fits|skydiving‌\ credit\ benefit|skydiving‌\ credit\ benefits|skydiving\ credit\ bene‌fit|skydiving\ credit\ bene‌fits|skydiving‍\ credit\ benefit|skydiving‍\ credit\ benefits|skydiving\ credit\ bene‍fit|skydiving\ credit\ bene‍fits|skydiving­\ credit\ benefit|skydiving­\ credit\ benefits|skydiving\ credit\ bene­fit|skydiving\ credit\ bene­fits|skydiving⁠\ credit\ benefit|skydiving⁠\ credit\ benefits|skydiving\ credit\ bene⁠fit|skydiving\ credit\ bene⁠fits|skydiving﻿\ credit\ benefit|skydiving﻿\ credit\ benefits|skydiving\ credit\ bene﻿fit|skydiving\ credit\ bene﻿fits|skydiving\ credit\ benefit\ \&\ perks|skydiving\ credit\ benefits\ \&\ perks|skydiving\ credit\ benefit\ \+\ perks|skydiving\ credit\ benefits\ \+\ perks|skydiving\ credit\ benefit\ \&\ benefits|skydiving\ credit\ benefits\ \&\ benefits|skydiving\ credit\ benefit\ \+\ benefits|skydiving\ credit\ benefits\ \+\ benefits|skydiving\ credit\ benefit\ \&\ extras|skydiving\ credit\ benefits\ \&\ extras|skydiving\ credit\ benefit\ \+\ extras|skydiving\ credit\ benefits\ \+\ extras|plus\ skydiving\ credit\ benefit|plus\ skydiving\ credit\ benefits|plus\ skydiving\ credit\ benefit\ program|plus\ skydiving\ credit\ benefits\ program|also\ skydiving\ credit\ benefit|also\ skydiving\ credit\ benefits|also\ skydiving\ credit\ benefit\ program|also\ skydiving\ credit\ benefits\ program|our\ skydiving\ credit\ benefit\ scheme|our\ skydiving\ credit\ benefits\ scheme|our\ skydiving\ credit\ benefit\ perk|our\ skydiving\ credit\ benefits\ perk|your\ skydiving\ credit\ benefits\ program|your\ skydiving\ credit\ benefits\ plan|your\ skydiving\ credit\ benefit\ package|your\ skydiving\ credit\ benefits\ package|your\ skydiving\ credit\ benefit\ scheme|your\ skydiving\ credit\ benefits\ scheme|your\ skydiving\ credit\ benefit\ perk|your\ skydiving\ credit\ benefits\ perk|the\ skydiving\ credit\ benefits\ program|the\ skydiving\ credit\ benefits\ scheme|the\ skydiving\ credit\ benefits\ perk|a\ skydiving\ credit\ benefits\ scheme|a\ skydiving\ credit\ benefits\ perk|free\ skydiving\ credit\ benefit\ package|free\ skydiving\ credit\ benefits\ package|free\ skydiving\ credit\ benefit\ scheme|free\ skydiving\ credit\ benefits\ scheme|free\ skydiving\ credit\ benefit\ perk|free\ skydiving\ credit\ benefits\ perk|staff\ skydiving\ credit\ benefits\ program|staff\ skydiving\ credit\ benefit\ plan|staff\ skydiving\ credit\ benefits\ plan|staff\ skydiving\ credit\ benefit\ package|staff\ skydiving\ credit\ benefits\ package|staff\ skydiving\ credit\ benefit\ scheme|staff\ skydiving\ credit\ benefits\ scheme|staff\ skydiving\ credit\ benefit\ perk|staff\ skydiving\ credit\ benefits\ perk|employee\ skydiving\ credit\ benefits\ plan|employee\ skydiving\ credit\ benefit\ package|employee\ skydiving\ credit\ benefits\ package|employee\ skydiving\ credit\ benefit\ scheme|employee\ skydiving\ credit\ benefits\ scheme|employee\ skydiving\ credit\ benefit\ perk|employee\ skydiving\ credit\ benefits\ perk|monthly\ skydiving\ credit\ benefit\ scheme|monthly\ skydiving\ credit\ benefits\ scheme|monthly\ skydiving\ credit\ benefit\ perk|monthly\ skydiving\ credit\ benefits\ perk|annual\ skydiving\ credit\ benefits\ program|annual\ skydiving\ credit\ benefits\ plan|annual\ skydiving\ credit\ benefits\ package|annual\ skydiving\ credit\ benefit\ scheme|annual\ skydiving\ credit\ benefits\ scheme|annual\ skydiving\ credit\ benefit\ perk|annual\ skydiving\ credit\ benefits\ perk|generous\ skydiving\ credit\ benefits\ plan|generous\ skydiving\ credit\ benefits\ package|generous\ skydiving\ credit\ benefit\ scheme|generous\ skydiving\ credit\ benefits\ scheme|generous\ skydiving\ credit\ benefit\ perk|generous\ skydiving\ credit\ benefits\ perk|paid\ skydiving\ credit\ benefit\ program|paid\ skydiving\ credit\ benefits\ program|paid\ skydiving\ credit\ benefit\ plan|paid\ skydiving\ credit\ benefits\ plan|paid\ skydiving\ credit\ benefit\ package|paid\ skydiving\ credit\ benefits\ package|paid\ skydiving\ credit\ benefit\ scheme|paid\ skydiving\ credit\ benefits\ scheme|paid\ skydiving\ credit\ benefit\ perk|paid\ skydiving\ credit\ benefits\ perk|includes\ skydiving\ credit\ benefit\ program|includes\ skydiving\ credit\ benefits\ program|includes\ skydiving\ credit\ benefit\ plan|includes\ skydiving\ credit\ benefits\ plan|includes\ skydiving\ credit\ benefit\ package|includes\ skydiving\ credit\ benefits\ package|includes\ skydiving\ credit\ benefit\ scheme|includes\ skydiving\ credit\ benefits\ scheme|includes\ skydiving\ credit\ benefit\ perk|includes\ skydiving\ credit\ benefits\ perk|with\ skydiving\ credit\ benefit\ program|with\ skydiving\ credit\ benefits\ program|with\ skydiving\ credit\ benefit\ plan|with\ skydiving\ credit\ benefits\ plan|with\ skydiving\ credit\ benefit\ package|with\ skydiving\ credit\ benefits\ package|with\ skydiving\ credit\ benefit\ scheme|with\ skydiving\ credit\ benefits\ scheme|with\ skydiving\ credit\ benefit\ perk|with\ skydiving\ credit\ benefits\ perk|skydiving\ credit\ benefit\ for\ fiances|skydiving\ credit\ benefits\ for\ fiances|skydiving\ credit\ benefit\ for\ fiancees|skydiving\ credit\ benefits\ for\ fiancees|skydiving\ credit\ benefit\ for\ roommates|skydiving\ credit\ benefits\ for\ roommates|skydiving\ credit\ benefit\ for\ housemates|skydiving\ credit\ benefits\ for\ housemates|skydiving\ credit\ benefit\ for\ neighbors|skydiving\ credit\ benefits\ for\ neighbors|skydiving\ credit\ benefit\ for\ neighbours|skydiving\ credit\ benefits\ for\ neighbours|skydiving\ credit\ benefit\ for\ guests|skydiving\ credit\ benefits\ for\ guests|skydiving\ credit\ benefit\ for\ visitors|skydiving\ credit\ benefits\ for\ visitors|skydiving\ credit\ benefit\ lounge|skydiving\ credit\ benefits\ lounge|skydiving\ credit\ benefit\ room|skydiving\ credit\ benefits\ room|skydiving\ credit\ benefit\ space|skydiving\ credit\ benefits\ space|skydiving\ credit\ benefit\ area|skydiving\ credit\ benefits\ area|skydiving\ credit\ benefit\ zone|skydiving\ credit\ benefits\ zone|skydiving\ credit\ benefit\ corner|skydiving\ credit\ benefits\ corner|skydiving\ credit\ benefit\ hub|skydiving\ credit\ benefits\ hub|skydiving\ credit\ benefit\ club|skydiving\ credit\ benefits\ club|skydiving\ credit\ benefit\ \$4000|skydiving\ credit\ benefits\ \$4000|skydiving\ credit\ benefit\ worth\ \$4000|skydiving\ credit\ benefits\ worth\ \$4000|skydiving\ credit\ benefit\ up\ to\ \$4000|skydiving\ credit\ benefits\ up\ to\ \$4000|skydiving\ credit\ benefit\ \$725|skydiving\ credit\ benefits\ \$725|skydiving\ credit\ benefit\ \$775|skydiving\ credit\ benefits\ \$775|skydiving\ credit\ benefit\ every\ fortnight|skydiving\ credit\ benefits\ every\ fortnight|skydiving\ credit\ benefit\ fortnightly|skydiving\ credit\ benefits\ fortnightly|skydiving\ credit\ benefit\ biweekly|skydiving\ credit\ benefits\ biweekly|skydiving\ credit\ benefit\ every\ two\ weeks|skydiving\ credit\ benefits\ every\ two\ weeks|skydiving\ credit\ benefit\ every\ two\ months|skydiving\ credit\ benefits\ every\ two\ months|skydiving\ credit\ benefit\~|skydiving\ credit\ benefits\~|skydiving\ credit\ benefit\*|skydiving\ credit\ benefits\*|skydiving\ credit\ benefit\ for\ landlords|skydiving\ credit\ benefits\ for\ landlords|skydiving\ credit\ benefit\ for\ landladies|skydiving\ credit\ benefits\ for\ landladies|skydiving\ credit\ benefit\ for\ tenants|skydiving\ credit\ benefits\ for\ tenants|skydiving\ credit\ benefit\ for\ renters|skydiving\ credit\ benefits\ for\ renters|skydiving\ credit\ benefit\ for\ homeowners|skydiving\ credit\ benefits\ for\ homeowners|skydiving\ credit\ benefit\ for\ residents|skydiving\ credit\ benefits\ for\ residents|skydiving\ credit\ benefit\ for\ occupants|skydiving\ credit\ benefits\ for\ occupants|skydiving\ credit\ benefit\ for\ dwellers|skydiving\ credit\ benefits\ for\ dwellers|skydiving\ credit\ benefit\ for\ lodgers|skydiving\ credit\ benefits\ for\ lodgers|skydiving\ credit\ benefit\ for\ boarders|skydiving\ credit\ benefits\ for\ boarders|skydiving\ credit\ benefit\ arena|skydiving\ credit\ benefits\ arena|skydiving\ credit\ benefit\ stadium|skydiving\ credit\ benefits\ stadium|skydiving\ credit\ benefit\ venue|skydiving\ credit\ benefits\ venue|skydiving\ credit\ benefit\ campus|skydiving\ credit\ benefits\ campus|skydiving\ credit\ benefit\ facility|skydiving\ credit\ benefits\ facility|skydiving\ credit\ benefit\ complex|skydiving\ credit\ benefits\ complex|skydiving\ credit\ benefit\ pavilion|skydiving\ credit\ benefits\ pavilion|skydiving\ credit\ benefit\ terrace|skydiving\ credit\ benefits\ terrace|skydiving\ credit\ benefit\ balcony|skydiving\ credit\ benefits\ balcony|skydiving\ credit\ benefit\ deck|skydiving\ credit\ benefits\ deck|skydiving\ credit\ benefit\ patio|skydiving\ credit\ benefits\ patio|skydiving\ credit\ benefit\ \$4500|skydiving\ credit\ benefits\ \$4500|skydiving\ credit\ benefit\ worth\ \$4500|skydiving\ credit\ benefits\ worth\ \$4500|skydiving\ credit\ benefit\ up\ to\ \$4500|skydiving\ credit\ benefits\ up\ to\ \$4500|skydiving\ credit\ benefit\ \$825|skydiving\ credit\ benefits\ \$825|skydiving\ credit\ benefit\ \$875|skydiving\ credit\ benefits\ \$875|skydiving\ credit\ benefit\ each\ quarter|skydiving\ credit\ benefits\ each\ quarter|skydiving\ credit\ benefit\ per\ quarter|skydiving\ credit\ benefits\ per\ quarter|skydiving\ credit\ benefit\ every\ semester|skydiving\ credit\ benefits\ every\ semester|skydiving\ credit\ benefit\ each\ semester|skydiving\ credit\ benefits\ each\ semester|skydiving\ credit\ benefit\ per\ semester|skydiving\ credit\ benefits\ per\ semester|skydiving\ credit\ benefit\ every\ trimester|skydiving\ credit\ benefits\ every\ trimester|skydiving\ credit\ benefit\^|skydiving\ credit\ benefits\^|skydiving\ credit\ benefit\#|skydiving\ credit\ benefits\#|skydiving\ credit\ benefit@|skydiving\ credit\ benefits@|•skydiving\ credit\ benefit|•skydiving\ credit\ benefits|\*\ skydiving\ credit\ benefit|\*\ skydiving\ credit\ benefits|>\ skydiving\ credit\ benefit|>\ skydiving\ credit\ benefits|—\ skydiving\ credit\ benefit|—\ skydiving\ credit\ benefits|–\ skydiving\ credit\ benefit|–\ skydiving\ credit\ benefits|enjoy\ skydiving\ credit\ benefit|enjoy\ skydiving\ credit\ benefits|enjoy\ skydiving\ credit\ benefit\ program|enjoy\ skydiving\ credit\ benefits\ program|get\ skydiving\ credit\ benefit|get\ skydiving\ credit\ benefits|get\ skydiving\ credit\ benefit\ program|get\ skydiving\ credit\ benefits\ program|receive\ skydiving\ credit\ benefit|receive\ skydiving\ credit\ benefits|receive\ skydiving\ credit\ benefit\ program|receive\ skydiving\ credit\ benefits\ program|offering\ skydiving\ credit\ benefit|offering\ skydiving\ credit\ benefits|offering\ skydiving\ credit\ benefit\ program|offering\ skydiving\ credit\ benefits\ program|providing\ skydiving\ credit\ benefit|providing\ skydiving\ credit\ benefits|providing\ skydiving\ credit\ benefit\ program|providing\ skydiving\ credit\ benefits\ program|featuring\ skydiving\ credit\ benefit|featuring\ skydiving\ credit\ benefits|featuring\ skydiving\ credit\ benefit\ program|featuring\ skydiving\ credit\ benefits\ program|skydiving\ credit\ benefit\ \&\ rewards|skydiving\ credit\ benefits\ \&\ rewards|skydiving\ credit\ benefit\ \+\ rewards|skydiving\ credit\ benefits\ \+\ rewards|skydiving\ credit\ benefit\ \&\ savings|skydiving\ credit\ benefits\ \&\ savings|skydiving\ credit\ benefit\ \+\ savings|skydiving\ credit\ benefits\ \+\ savings|skydiving\ credit\ benefit\ \&\ discounts|skydiving\ credit\ benefits\ \&\ discounts|skydiving\ credit\ benefit\ \+\ discounts|skydiving\ credit\ benefits\ \+\ discounts|‹skydiving\ credit\ benefit›|‹skydiving\ credit\ benefits›|„skydiving\ credit\ benefit“|„skydiving\ credit\ benefits“|〈skydiving\ credit\ benefit〉|〈skydiving\ credit\ benefits〉|​skydiving\ credit\ benefit|​skydiving\ credit\ benefits|skydiving\ credit\ benefit​|skydiving\ credit\ benefits​|⁠skydiving\ credit\ benefit|⁠skydiving\ credit\ benefits|skydiving\ credit\ benefit⁠|skydiving\ credit\ benefits⁠|﻿skydiving\ credit\ benefit|﻿skydiving\ credit\ benefits|skydiving\ credit\ benefit﻿|skydiving\ credit\ benefits﻿|great\ skydiving\ credit\ benefit|great\ skydiving\ credit\ benefits|great\ skydiving\ credit\ benefit\ program|discounted\ skydiving\ credit\ benefit|discounted\ skydiving\ credit\ benefits|discounted\ skydiving\ credit\ benefit\ program|employer\-paid\ skydiving\ credit\ benefit|employer\-paid\ skydiving\ credit\ benefits|employer\-paid\ skydiving\ credit\ benefit\ program|company\-paid\ skydiving\ credit\ benefit|company\-paid\ skydiving\ credit\ benefits|company\-paid\ skydiving\ credit\ benefit\ program|exclusive\ skydiving\ credit\ benefit|exclusive\ skydiving\ credit\ benefits|exclusive\ skydiving\ credit\ benefit\ program|premium\ skydiving\ credit\ benefit|premium\ skydiving\ credit\ benefits|premium\ skydiving\ credit\ benefit\ program|skydiving\ credit\ benefit\ after\ probation|skydiving\ credit\ benefits\ after\ probation|skydiving\ credit\ benefit\ for\ part\-time\ employees|skydiving\ credit\ benefits\ for\ part\-time\ employees|skydiving\ credit\ benefit\ for\ full\-time\ employees|skydiving\ credit\ benefits\ for\ full\-time\ employees|skydiving\ credit\ benefit\?\?|skydiving\ credit\ benefits\?\?|skydiving\ credit\ benefits!\?|skydiving\ credit\ benefit\ for\ customers|skydiving\ credit\ benefits\ for\ customers|skydiving\ credit\ benefit\ for\ clients|skydiving\ credit\ benefits\ for\ clients|skydiving\ credit\ benefits\ for\ members|skydiving\ credit\ benefit\ for\ subscribers|skydiving\ credit\ benefits\ for\ subscribers|skydiving\ credit\ benefit\ for\ patrons|skydiving\ credit\ benefits\ for\ patrons|skydiving\ credit\ benefit\ for\ shoppers|skydiving\ credit\ benefits\ for\ shoppers|skydiving\ credit\ benefit\ for\ buyers|skydiving\ credit\ benefits\ for\ buyers|skydiving\ credit\ benefit\ for\ users|skydiving\ credit\ benefits\ for\ users|skydiving\ credit\ benefit\ studio|skydiving\ credit\ benefits\ studio|skydiving\ credit\ benefit\ gymnasium|skydiving\ credit\ benefits\ gymnasium|skydiving\ credit\ benefit\ courtyard|skydiving\ credit\ benefits\ courtyard|skydiving\ credit\ benefit\ garden|skydiving\ credit\ benefits\ garden|skydiving\ credit\ benefit\ rooftop|skydiving\ credit\ benefits\ rooftop|skydiving\ credit\ benefit\ clubhouse|skydiving\ credit\ benefits\ clubhouse|skydiving\ credit\ benefit\ lodge|skydiving\ credit\ benefits\ lodge|skydiving\ credit\ benefit\ resort|skydiving\ credit\ benefits\ resort|skydiving\ credit\ benefit\ \$5000|skydiving\ credit\ benefits\ \$5000|skydiving\ credit\ benefit\ worth\ \$5000|skydiving\ credit\ benefits\ worth\ \$5000|skydiving\ credit\ benefit\ up\ to\ \$5000|skydiving\ credit\ benefits\ up\ to\ \$5000|skydiving\ credit\ benefit\ \$925|skydiving\ credit\ benefits\ \$925|skydiving\ credit\ benefit\ \$975|skydiving\ credit\ benefits\ \$975|skydiving\ credit\ benefit\ per\ annum|skydiving\ credit\ benefits\ per\ annum|skydiving\ credit\ benefit\ each\ trimester|skydiving\ credit\ benefits\ each\ trimester|skydiving\ credit\ benefit\ per\ trimester|skydiving\ credit\ benefits\ per\ trimester|skydiving\ credit\ benefit\ every\ academic\ year|skydiving\ credit\ benefits\ every\ academic\ year|skydiving\ credit\ benefit\ each\ academic\ year|skydiving\ credit\ benefits\ each\ academic\ year|claim\ skydiving\ credit\ benefit|claim\ skydiving\ credit\ benefits|redeem\ skydiving\ credit\ benefit|redeem\ skydiving\ credit\ benefits|unlock\ skydiving\ credit\ benefit|unlock\ skydiving\ credit\ benefits|access\ skydiving\ credit\ benefit|access\ skydiving\ credit\ benefits|explore\ skydiving\ credit\ benefit|explore\ skydiving\ credit\ benefits|discover\ skydiving\ credit\ benefit|discover\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ \&\ bonuses|skydiving\ credit\ benefits\ \&\ bonuses|skydiving\ credit\ benefit\ \+\ bonuses|skydiving\ credit\ benefits\ \+\ bonuses|skydiving\ credit\ benefit\ \&\ offers|skydiving\ credit\ benefits\ \&\ offers|skydiving\ credit\ benefit\ \+\ offers|skydiving\ credit\ benefits\ \+\ offers|skydiving\ credit\ benefit\ \&\ deals|skydiving\ credit\ benefits\ \&\ deals|skydiving\ credit\ benefit\ \+\ deals|skydiving\ credit\ benefits\ \+\ deals|《skydiving\ credit\ benefit》|《skydiving\ credit\ benefits》|「skydiving\ credit\ benefit」|「skydiving\ credit\ benefits」|【skydiving\ credit\ benefit】|【skydiving\ credit\ benefits】|skydiving\ credit\ benefit%|skydiving\ credit\ benefits%|amazing\ skydiving\ credit\ benefit|amazing\ skydiving\ credit\ benefits|amazing\ skydiving\ credit\ benefit\ program|wonderful\ skydiving\ credit\ benefit|wonderful\ skydiving\ credit\ benefits|wonderful\ skydiving\ credit\ benefit\ program|outstanding\ skydiving\ credit\ benefit|outstanding\ skydiving\ credit\ benefits|outstanding\ skydiving\ credit\ benefit\ program|exceptional\ skydiving\ credit\ benefit|exceptional\ skydiving\ credit\ benefits|exceptional\ skydiving\ credit\ benefit\ program|special\ skydiving\ credit\ benefit|special\ skydiving\ credit\ benefits|special\ skydiving\ credit\ benefit\ program|unique\ skydiving\ credit\ benefit|unique\ skydiving\ credit\ benefits|unique\ skydiving\ credit\ benefit\ program|\$200\ skydiving\ credit\ benefit|\$200\ skydiving\ credit\ benefits|\$500\ skydiving\ credit\ benefit|\$500\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ up\ to\ \$500|skydiving\ credit\ benefits\ up\ to\ \$500|skydiving\ credit\ benefit\ on\ fridays|skydiving\ credit\ benefits\ on\ fridays|skydiving\ credit\ benefit\ on\ weekends|skydiving\ credit\ benefits\ on\ weekends|skydiving\ credit\ benefit\ every\ friday|skydiving\ credit\ benefit\ each\ friday|skydiving\ credit\ benefit\ for\ athletes|skydiving\ credit\ benefits\ for\ athletes|skydiving\ credit\ benefit\ for\ players|skydiving\ credit\ benefits\ for\ players|skydiving\ credit\ benefit\ for\ coaches|skydiving\ credit\ benefits\ for\ coaches|skydiving\ credit\ benefit\ for\ referees|skydiving\ credit\ benefits\ for\ referees|skydiving\ credit\ benefit\ for\ spectators|skydiving\ credit\ benefits\ for\ spectators|skydiving\ credit\ benefit\ for\ fans|skydiving\ credit\ benefits\ for\ fans|skydiving\ credit\ benefit\ for\ supporters|skydiving\ credit\ benefits\ for\ supporters|skydiving\ credit\ benefit\ field|skydiving\ credit\ benefits\ field|skydiving\ credit\ benefit\ court|skydiving\ credit\ benefits\ court|skydiving\ credit\ benefit\ pitch|skydiving\ credit\ benefits\ pitch|skydiving\ credit\ benefit\ rink|skydiving\ credit\ benefits\ rink|skydiving\ credit\ benefit\ pool|skydiving\ credit\ benefits\ pool|skydiving\ credit\ benefit\ track|skydiving\ credit\ benefits\ track|skydiving\ credit\ benefit\ trail|skydiving\ credit\ benefits\ trail|skydiving\ credit\ benefit\ beach|skydiving\ credit\ benefits\ beach|skydiving\ credit\ benefit\ \$5500|skydiving\ credit\ benefits\ \$5500|skydiving\ credit\ benefit\ worth\ \$5500|skydiving\ credit\ benefits\ worth\ \$5500|skydiving\ credit\ benefit\ up\ to\ \$5500|skydiving\ credit\ benefits\ up\ to\ \$5500|skydiving\ credit\ benefit\ \$1025|skydiving\ credit\ benefits\ \$1025|skydiving\ credit\ benefit\ \$1075|skydiving\ credit\ benefits\ \$1075|skydiving\ credit\ benefit\ each\ season|skydiving\ credit\ benefits\ each\ season|skydiving\ credit\ benefit\ per\ season|skydiving\ credit\ benefits\ per\ season|skydiving\ credit\ benefit\ every\ term|skydiving\ credit\ benefits\ every\ term|skydiving\ credit\ benefit\ each\ term|skydiving\ credit\ benefits\ each\ term|skydiving\ credit\ benefit\ per\ term|skydiving\ credit\ benefits\ per\ term|join\ skydiving\ credit\ benefit|join\ skydiving\ credit\ benefits|try\ skydiving\ credit\ benefit|try\ skydiving\ credit\ benefits|book\ skydiving\ credit\ benefit|book\ skydiving\ credit\ benefits|reserve\ skydiving\ credit\ benefit|reserve\ skydiving\ credit\ benefits|schedule\ skydiving\ credit\ benefit|schedule\ skydiving\ credit\ benefits|attend\ skydiving\ credit\ benefit|attend\ skydiving\ credit\ benefits|skydiving\ credit\ benefit\ \&\ prizes|skydiving\ credit\ benefits\ \&\ prizes|skydiving\ credit\ benefit\ \+\ prizes|skydiving\ credit\ benefits\ \+\ prizes|skydiving\ credit\ benefit\ \&\ gifts|skydiving\ credit\ benefits\ \&\ gifts|skydiving\ credit\ benefit\ \+\ gifts|skydiving\ credit\ benefits\ \+\ gifts|skydiving\ credit\ benefit\ \&\ treats|skydiving\ credit\ benefits\ \&\ treats|skydiving\ credit\ benefit\ \+\ treats|skydiving\ credit\ benefits\ \+\ treats|〔skydiving\ credit\ benefit〕|〔skydiving\ credit\ benefits〕|『skydiving\ credit\ benefit』|『skydiving\ credit\ benefits』|skydiving\ credit\ benefit_|skydiving\ credit\ benefits_|skydiving\ credit\ benefit>|skydiving\ credit\ benefits>)[.!)]?$/.test(x));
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
