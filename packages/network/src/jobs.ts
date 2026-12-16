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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bachata\ pass\ benefit|bachata\ pass\ benefit\ program|bachata\ pass\ provided\ benefit|bachata\ pass\ allowance\ benefit|bachata\ pass\ stipend\ benefit|bachata\ pass\ coverage\ benefit|bachata\ pass\ perk\ benefit\ program|bachata\ pass\ access\ benefit\ program|bachata\ pass\ benefit\ provided|employee\ bachata\ pass\ benefit|bachata\ pass\ benefit\ program\ provided|bachata\ pass\ benefits|bachata\ pass\ benefit\ included|bachata\ pass\ benefit\ package|includes\ bachata\ pass\ benefit|free\ bachata\ pass\ benefit|bachata\ pass\ benefit\-program|bachata\-pass\ benefit\-program|bachata\ pass\ benefit\ plan|bachata\ pass\ benefit\ offered|bachata\ pass\ benefits\ program|bachata\ pass\-benefit|bachata\-pass\ benefit|bachata\-pass\-benefit|bachata\ pass\-benefit\ program|bachata\ pass\ benefits\ package|employee\ bachata\ pass\ benefits|bachata\ pass\ benefits\ included|bachata\-pass\ benefits|bachata\ pass\ benefits\ plan|bachata\ pass\ benefits\ offered|includes\ bachata\ pass\ benefits|free\ bachata\ pass\ benefits|a\ bachata\ pass\ benefit|the\ bachata\ pass\ benefit|\(bachata\ pass\ benefit\)|bachata\ pass\ benefit\?|bachata\ pass\ benefit:|bachata\ pass\ benefits\ program\ provided|bachata–pass\ benefit|a\ bachata\ pass\ benefits|the\ bachata\ pass\ benefits|free\ bachata\ pass\ benefits\ program|includes\ bachata\ pass\ benefit\ program|free\ bachata\ pass\ benefit\ program|bachata\ pass\ benefit\ available|bachata\ pass\ benefits\ available|employee\ bachata\ pass\ benefits\ program|our\ bachata\ pass\ benefit|with\ bachata\ pass\ benefit|bachata\ pass–benefit|bachata\ pass\ benefit\ for\ employees|bachata\ pass\ benefits\ for\ employees|bachata\ pass\ benefit\ for\ all\ employees|bachata\ pass\ benefits\ for\ all\ employees|bachata\ pass\ benefit\ for\ staff|bachata\ pass\ benefits\ for\ staff|bachata\ pass\ benefit\ for\ all\ staff|bachata\ pass\ benefits\ for\ all\ staff|bachata—pass\ benefit|bachata\ pass—benefit|bachata—pass\ benefits|bachata\ pass—benefits|bachata–pass\ benefits|bachata\ pass–benefits|bachata\ pass\-benefits|bachata\-pass\-benefits|bachata\ pass\-benefits\ program|bachata\-pass\ benefits\ program|bachata\-pass\ benefit\ program|bachata\-pass\ benefit\ plan|bachata\-pass\ benefits\ plan|bachata\ pass\ benefit\ programs|bachata\ pass\ benefits\ programs|bachata\ pass\ benefits\-program|bachata–pass\ benefit\ program|bachata—pass\ benefit\ program|a\ bachata\ pass\ benefit\ program|the\ bachata\ pass\ benefit\ program|a\ bachata\ pass\ benefits\ program|bachata–pass–benefit|bachata–pass–benefits|bachata—pass—benefit|bachata\ pass\ benefit\ for\ team|bachata\ pass\ benefits\ for\ team|bachata\ pass\ benefit\ for\ the\ team|bachata\ pass\ benefits\ for\ the\ team|including\ bachata\ pass\ benefit|including\ bachata\ pass\ benefits|includes\ a\ bachata\ pass\ benefit|includes\ the\ bachata\ pass\ benefit|including\ a\ bachata\ pass\ benefit|including\ the\ bachata\ pass\ benefit|your\ bachata\ pass\ benefit|bachata\ pass\ benefit\ packages|bachata\ pass\ benefit\ plans|bachata\ pass\ benefits\ packages|bachata\ pass\ benefits\ plans|bachata\ pass\ benefit\ for\ everyone|bachata\ pass\ benefits\ for\ everyone|bachata\ pass\ benefit\ for\ members|bachata\ pass\ benefit\ for\ workers|bachata—pass—benefits|bachata\ pass\ benefit\ for\ team\ members|bachata\ pass\ benefits\ for\ team\ members|bachata\ pass\ benefit\ for\ colleagues|bachata\ pass\ benefits\ for\ colleagues|bachata\ pass\ benefit\ for\ teammates|bachata\ pass\ benefits\ for\ teammates|bachata\ pass\ benefits\ for\ workers|bachata\ pass\ benefit\ for\ all\ workers|bachata\ pass\ benefit\ for\ personnel|bachata\ pass\ benefits\ for\ personnel|bachata\ pass\ benefits\ for\ all\ workers|bachata\ pass\ benefit\ for\ all\ colleagues|bachata\ pass\ benefits\ for\ all\ colleagues|bachata\ pass\ benefit\ for\ all\ teammates|bachata\ pass\ benefits\ for\ all\ teammates|bachata\ pass\ benefit\ for\ all\ personnel|bachata\ pass\ benefits\ for\ all\ personnel|bachata\ pass\ benefits\ for\ all\ members|bachata\ pass\ benefit\ for\ all\ members|bachata\ pass\ benefit\ program\ for\ employees|bachata\ pass\ benefits\ program\ for\ employees|bachata\ pass\ benefit\ plan\ for\ staff|bachata\ pass\ benefits\ plan\ for\ staff|bachata\ pass\ benefit\ program\ for\ staff|bachata\ pass\ benefit\ plan\ for\ employees|bachata\ pass\ benefits\ program\ for\ staff|bachata\ pass\ benefits\ plan\ for\ employees|bachata\ pass\ benefit\ for\ our\ staff|bachata\ pass\ benefits\ for\ our\ staff|bachata\ pass\ benefit\ for\ our\ team|bachata\ pass\ benefits\ for\ our\ team|bachata\ pass\ benefit\ for\ our\ employees|employee\ bachata\ pass\ benefit\ program|employee\ bachata\ pass\ benefit\ plan|employees\ bachata\ pass\ benefit\ program|staff\ bachata\ pass\ benefit\ program|monthly\ bachata\ pass\ benefit|monthly\ bachata\ pass\ benefits|monthly\ bachata\ pass\ benefit\ program|monthly\ bachata\ pass\ benefits\ program|monthly\ bachata\ pass\ benefit\ plan|monthly\ bachata\ pass\ benefits\ plan|free\ bachata\ pass\ benefit\ plan|free\ bachata\ pass\ benefits\ plan|bachata\ pass\ benefit\ plan\ provided|bachata\ pass\ benefits\ plan\ provided|bachata\ pass\ benefit\ package\ provided|our\ bachata\ pass\ benefits|bachata\-pass\ benefit\ for\ staff|bachata\-pass\ benefits\ for\ staff|bachata\-pass\ benefit\ for\ employees|bachata\-pass\ benefit\ for\ team|bachata\-pass\ benefit\ for\ all\ employees|bachata\-pass\ benefit\ for\ all\ staff|bachata\ pass\ benefit\ for\ contractors|bachata\ pass\ benefits\ for\ contractors|bachata\ pass\ benefit\ scheme|bachata\ pass\ benefits\ scheme|a\ bachata\-pass\-benefit|a\ bachata\-pass\ benefit|a\ bachata\ pass\-benefit|the\ bachata\-pass\-benefit|the\ bachata\-pass\ benefits|the\ bachata\ pass\-benefits|the\ bachata\-pass\-benefits|bachata\-pass\ benefits\ programs|bachata\-pass\-benefits\ programs|bachata\ pass\-benefits\ programs|annual\ bachata\ pass\ benefit|annual\ bachata\ pass\ benefits|annual\ bachata\ pass\ benefit\ program|annual\ bachata\ pass\ benefit\ plan|bachata\ pass\ benefit\ for\ interns|bachata\ pass\ benefits\ for\ interns|bachata\ pass\ benefit\ program\ for\ interns|generous\ bachata\ pass\ benefit|generous\ bachata\ pass\ benefits|bachata\ pass\ benefit\ for\ you|bachata\ pass\ benefits\ for\ you|with\ a\ bachata\ pass\ benefit|with\ a\ bachata\ pass\ benefits|bachata\ pass\ benefit\ program\ for\ team|bachata\ pass\ benefits\ program\ for\ team|bachata\ pass\ benefit\ plan\ for\ team|bachata\ pass\ benefits\ plan\ for\ team|bachata\ pass\ benefit\ program\ for\ the\ team|bachata\ pass\ benefit\ plan\ for\ the\ team|bachata\ pass\ benefit\ program\ for\ our\ team|bachata\ pass\ benefit\ plan\ for\ our\ team|bachata\ pass\ benefit\ package\ for\ team|bachata\ pass\ benefits\ package\ for\ team|bachata\ pass\ benefit\ programs\ for\ team|bachata\ pass\ benefit\ plans\ for\ team|bachata\ pass\ benefit\ for\ new\ hires|bachata\ pass\ benefits\ for\ new\ hires|bachata\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bachata\ pass\ benefit|quarterly\ bachata\ pass\ benefits|quarterly\ bachata\ pass\ benefit\ program|quarterly\ bachata\ pass\ benefit\ plan|bachata\ passs\ benefit|bachata\ passs\ benefits|bachata\ pass\ benefit\ monthly|bachata\ pass\ benefits\ monthly|wellness\ bachata\ pass\ benefit|bachata\ pass\ benefit\.\.\.|bachata\ pass\ benefit\ program\ for\ all\ employees|bachata\ pass\ benefit\ plan\ for\ all\ staff|bachata\ pass\ benefit\ package\ for\ employees|bachata\ pass\ benefit\ program\ for\ contractors|bachata\ pass\ benefit\ scheme\ for\ employees|bachata\ pass\ benefit\ for\ all\ team\ members|bachata\ pass\ benefit\ available\ for\ employees|bachata\ pass\ benefit\ included\ for\ staff|bachata\ pass\ benefit\ stipend|bachata\ pass\ benefit\ of\ \$100|bachata\ pass\ benefits\ program\ for\ all\ employees|bachata\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bachata\ pass\ benefit|free\ monthly\ bachata\ pass\ benefits|monthly\ free\ bachata\ pass\ benefit|free\ weekly\ bachata\ pass\ benefit|free\ annual\ bachata\ pass\ benefit|free\ quarterly\ bachata\ pass\ benefit|weekly\ bachata\ pass\ benefit|weekly\ bachata\ pass\ benefits|daily\ bachata\ pass\ benefit|daily\ bachata\ pass\ benefits|generous\ bachata\ pass\ benefit\ program|generous\ bachata\ pass\ benefits\ program|generous\ bachata\ pass\ benefit\ plan|generous\ bachata\ pass\ benefit\ package|monthly\ bachata\ pass\ benefit\ package|monthly\ bachata\ pass\ benefits\ package|annual\ bachata\ pass\ benefit\ package|quarterly\ bachata\ pass\ benefit\ package|weekly\ bachata\ pass\ benefit\ package|monthly\ bachata\ pass\ stipend\ benefit|bachata\ pass\ benefit\ entitlement|bachata\ pass\ benefits\ entitlement|bachata\ pass\ benefit\ offer|bachata\ pass\ benefits\ offer|bachata\ pass\ benefit\ perk|bachata\ pass\ benefits\ perk|bachata\ pass\ benefit\ available\ for\ staff|bachata\ pass\ benefit\ \(included\)|bachata\ pass\ benefits\ \(included\)|free\ bachata\ pass\ benefit\ for\ staff|free\ bachata\ pass\ benefits\ for\ staff|free\ bachata\ pass\ benefit\ for\ employees|free\ bachata\ pass\ benefits\ for\ employees|free\ bachata\ pass\ benefit\ for\ team|free\ bachata\ pass\ benefit\ for\ all\ staff|free\ bachata\ pass\ benefit\ for\ our\ staff|free\ bachata\ pass\ benefit\ for\ our\ team|our\ bachata\ pass\ benefit\ program|our\ bachata\ pass\ benefits\ program|our\ bachata\ pass\ benefit\ plan|our\ bachata\ pass\ benefits\ plan|our\ bachata\ pass\ benefit\ package|our\ bachata\ pass\ benefits\ package|your\ bachata\ pass\ benefit\ program|your\ bachata\ pass\ benefit\ plan|bachata\ pass\ benefit\ for\ remote\ staff|bachata\ pass\ benefits\ for\ remote\ staff|bachata\ pass\ benefit\ for\ remote\ employees|bachata\ pass\ benefits\ for\ remote\ employees|bachata\ pass\ benefit\ for\ remote\ team|bachata\ pass\ benefit\ for\ remote\ workers|bachata\ pass\ benefit\ for\ remote\ team\ members|remote\ bachata\ pass\ benefit|remote\ bachata\ pass\ benefits|remote\ bachata\ pass\ benefit\ program|bachata\ pass\ benefit\ for\ hybrid\ staff|bachata\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bachata\ pass\ benefit|bachata\ pass\ benefit\ for\ on\-site\ staff|staff\ bachata\ pass\ benefit|staff\ bachata\ pass\ benefits|bachata\ pass\ benefit\ schemes|bachata\ pass\ benefits\ schemes|bachata\ pass\ benefit\ of\ \$50|bachata\ pass\ benefits\ of\ \$50|bachata\ pass\ benefit\ of\ \$25|bachata\ pass\ benefit\ of\ \$200|monthly\ free\ bachata\ pass\ benefits|free\ monthly\ bachata\ pass\ benefit\ program|with\ bachata\ pass\ benefits|with\ the\ bachata\ pass\ benefit|with\ the\ bachata\ pass\ benefits|our\ bachata\ pass\ benefit\ for\ staff|our\ bachata\ pass\ benefits\ for\ staff|our\ bachata\ pass\ benefit\ for\ employees|our\ bachata\ pass\ benefit\ for\ team|your\ bachata\ pass\ benefit\ for\ staff|bachata\ pass\ benefits\ provided|bachata\ pass\ benefit\ provided\ for\ staff|weekly\ bachata\ pass\ benefit\ program|weekly\ bachata\ pass\ benefits\ program|weekly\ bachata\ pass\ benefit\ plan|daily\ bachata\ pass\ benefit\ program|bachata\ pass\ benefit\ for\ part\-timers|bachata\ pass\ benefits\ for\ part\-timers|bachata\ pass\ benefit\ for\ part\-time\ staff|bachata\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bachata\ pass\ benefit|complimentary\ bachata\ pass\ benefits|bachata\ pass\ benefit\ for\ vendors|bachata\ pass\ benefits\ for\ vendors|bachata\ pass\ benefit\ onsite|bachata\ pass\ benefits\ onsite|bachata\ pass\ benefit\ on\-site|bachata\ pass\ benefit\ for\ seasonal\ staff|bachata\ pass\ benefits\ for\ seasonal\ staff|bachata\ pass\ benefit\ for\ temporary\ staff|bachata\ pass\ benefits\ for\ temporary\ staff|bachata\ pass\ benefit\ for\ contract\ staff|bachata\ pass\ benefits\ for\ contract\ staff|bachata\ pass\ benefits\ for\ on\-site\ staff|bachata\ pass\ benefits\ for\ on\-site\ employees|bachata\ pass\ benefits\ for\ hybrid\ staff|bachata\ pass\ benefits\ for\ hybrid\ employees|bachata\ pass\ benefit\ for\ hybrid\ team|bachata\ pass\ benefits\ for\ hybrid\ team|bachata\ pass\ benefits\ for\ remote\ workers|bachata\ pass\ benefit\ for\ on\-site\ team|bachata\ pass\ benefits\ for\ on\-site\ team|bachata\ pass\ benefit\ for\ on\-site\ workers|bachata\ pass\ benefits\ for\ on\-site\ workers|bachata\ pass\ benefit\ included\ for\ everyone|bachata\ pass\ benefits\ included\ for\ everyone|bachata\ pass\ benefit\ \(free\)|bachata\ pass\ benefits\ \(free\)|bachata\ pass\ benefit\ for\ seasonal\ employees|bachata\ pass\ benefit\ for\ temporary\ employees|seasonal\ bachata\ pass\ benefit|temporary\ bachata\ pass\ benefit|bachata\ pass\ benefit\ for\ seasonal\ workers|bachata\ pass\ benefits\ for\ seasonal\ workers|bachata\ pass\ benefit\ for\ contract\ workers|bachata\ pass\ benefits\ for\ contract\ workers|bachata\ pass\ benefit\ for\ hybrid\ workers|bachata\ pass\ benefits\ for\ hybrid\ workers|bachata\ pass\ benefit\ options|bachata\ pass\ benefits\ options|bachata\ pass\ benefit\ option|bachata\ pass\ benefit\ for\ volunteers|bachata\ pass\ benefits\ for\ volunteers|bachata\ pass\ benefits\?|bachata\ pass\ benefits:|bachata\ pass\ benefits\.|bachata\ pass\ benefits!|bachata\ pass\ benefits\)|bachata\ pass\ benefit\ included\ for\ all|employees\ bachata\ pass\ benefit|employees\ bachata\ pass\ benefits|a\ bachata\ pass\ benefit\ for\ employees|a\ bachata\ pass\ benefit\ for\ staff|the\ bachata\ pass\ benefit\ for\ employees|the\ bachata\ pass\ benefit\ for\ staff|bachata\ pass\ benefit\ for\ the\ whole\ team|bachata\ pass\ benefits\ for\ the\ whole\ team|bachata\ pass\ benefit\ for\ everybody|bachata\ pass\ benefits\ for\ everybody|paid\ bachata\ pass\ benefit|paid\ bachata\ pass\ benefits|bachata\ pass\ benefit\ reimbursement|bachata\ pass\ benefits\ reimbursement|bachata\ pass\ benefit\ for\ new\ staff|bachata\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bachata\ pass\ benefit|includes\ generous\ bachata\ pass\ benefit|bachata\ pass\ benefit\ for\ new\ employees|bachata\ pass\ benefits\ for\ new\ employees|bachata\ pass\ benefit\ for\ all|bachata\ pass\ benefits\ for\ all|bachata\ pass\ benefit\ for\ the\ staff|bachata\ pass\ benefits\ for\ the\ staff|bachata\ pass\ benefit\ for\ the\ employees|bachata\ pass\ benefits\ for\ the\ employees|bachata\ pass\ benefit\ for\ people|bachata\ pass\ benefits\ for\ people|bachata\ pass\ benefit\ for\ the\ office|bachata\ pass\ benefits\ for\ the\ office|offers\ bachata\ pass\ benefit|offers\ bachata\ pass\ benefits|bachata\ pass\ benefit\ at\ no\ cost|bachata\ pass\ benefits\ at\ no\ cost|bachata\ pass\ benefit\ annually|bachata\ pass\ benefits\ annually|bachata\ pass\ benefit\ yearly|bachata\ pass\ benefits\ yearly|bachata\ pass\ benefit\ for\ staff\ members|bachata\ pass\ benefits\ for\ staff\ members|bachata\ pass\ benefit\ of\ \$75|bachata\ pass\ benefit\ of\ \$150|bachata\ pass\ benefit\ of\ \$1000|yearly\ bachata\ pass\ benefit|yearly\ bachata\ pass\ benefits|we\ offer\ a\ bachata\ pass\ benefit|we\ offer\ bachata\ pass\ benefit|bachata\ pass\ benefit\ applies|bachata\ pass\ benefits\ apply|bachata\ pass\ benefit\ eligibility|bachata\ pass\ benefits\ eligibility|bachata\ pass\ benefit\ for\ freelancers|bachata\ pass\ benefits\ for\ freelancers|bachata\ pass\ benefit\ for\ gig\ workers|bachata\ pass\ benefit\ for\ shift\ workers|bachata\ pass\ benefit\ for\ night\ staff|bachata\ pass\ benefit\ for\ weekend\ staff|bachata\ pass\ benefit\ for\ hourly\ staff|bachata\ pass\ benefit\ for\ managers|bachata\ pass\ benefit\ for\ directors|bachata\ pass\ benefit\ for\ drivers|bachata\ pass\ benefit\ for\ nurses|bachata\ pass\ benefit\ for\ trainees|bachata\ pass\ benefit\ for\ part\-time\ workers|bachata\ pass\ benefits\ for\ part\-time\ workers|bachata\ pass\ benefit\ for\ full\-time\ workers|bachata\ pass\ benefits\ for\ full\-time\ workers|bachata\ pass\ benefit\ for\ our\ contractors|bachata\ pass\ benefits\ for\ our\ contractors|bachata\ pass\ benefit\ of\ \$250|bachata\ pass\ benefit\ of\ \$300|bachata\ pass\ benefit\ worth\ \$100|bachata\ pass\ benefit\ worth\ \$500|bachata\ pass\ benefit\ up\ to\ \$100|bachata\ pass\ benefits\ up\ to\ \$100|bachata\ pass\ benefit\ \(monthly\)|bachata\ pass\ benefits\ \(monthly\)|bachata\ pass\ benefit\ \(remote\)|bachata\ pass\ benefit\ \(for\ employees\)|bachata\ pass\ benefit\ subsidy|bachata\ pass\ benefit\ discount|bachata\ pass\ benefit\ voucher|subsidized\ bachata\ pass\ benefit|subsidized\ bachata\ pass\ benefits|company\ bachata\ pass\ benefit|company\ bachata\ pass\ benefits|bachata\ pass\ benefit\ –\ program|bachata\ pass\ benefit\ –\ included|bachata\ pass\ benefit!!|bachata\ pass\ benefits!!|bachata\ pass\ benefit!\?|bachata\ pass\ benefit\ for\ students|bachata\ pass\ benefits\ for\ students|bachata\ pass\ benefit\ for\ learners|bachata\ pass\ benefits\ for\ learners|bachata\ pass\ benefit\ for\ pupils|bachata\ pass\ benefit\ for\ teachers|bachata\ pass\ benefit\ for\ parents|bachata\ pass\ benefit\ for\ graduates|bachata\ pass\ benefit\ for\ alumni|bachata\ pass\ benefit\ for\ a\ student|student\ bachata\ pass\ benefit|student\ bachata\ pass\ benefits|bachata\ pass\ benefit\ credit|bachata\ pass\ benefits\ credit|bachata\ pass\ benefit\ credits|bachata\ pass\ benefit\ worth\ \$250|bachata\ pass\ benefits\ worth\ \$250|bachata\ pass\ benefit\ worth\ \$50|bachata\ pass\ benefit\ worth\ \$200|bachata\ pass\ benefit\ worth\ \$75|bachata\ pass\ benefit\ worth\ \$150|bachata\ pass\ benefit\ of\ \$500|bachata\ pass\ benefits\ of\ \$500|bachata\ pass\ benefit\ up\ to\ \$250|bachata\ pass\ benefits\ up\ to\ \$250|bachata\ pass\ benefit\ allowance|bachata\ pass\ benefits\ allowance|bachata\ pass\ benefit\ cashback|bachata\ pass\ benefit\ rebate|bachata\ pass\ benefit\ refund|bachata\ pass\ benefit\-programs|bachata\ pass\ benefits\-programs|bachata\ pass\ benefit\-plans|bachata\ pass\ benefit\-packages|bachata\ pass\ benefit–program|bachata\ pass\ benefit–programs|bachata\ pass\ benefit–plan|bachata\ pass\ benefit–plans|bachata\ pass\ benefit–package|bachata\ pass\ benefit–packages|bachata\ pass\ benefits–program|bachata\ pass\ benefits–programs|bachata\ pass\ benefit—program|bachata\ pass\ benefit—programs|bachata\ pass\ benefit—plan|bachata\ pass\ benefit—package|bachata\ pass\ benefit\ \(staff\)|bachata\ pass\ benefits\ \(staff\)|bachata\ pass\ benefit\ \(employees\)|bachata\ pass\ benefit\ \(team\)|bachata\ pass\ benefit\ \(all\ staff\)|bachata\ pass\ benefit\ \(everyone\)|bachata\ pass\ benefit\ \(for\ staff\)|no\ bachata\ pass\ benefit|no\ bachata\ pass\ benefits|bachata\ pass\ benefit\ policy|bachata\ pass\ benefits\ policy|bachata\ pass\ benefit\ policies|bachata\ pass\ benefits–plan|bachata\ pass\ benefits–plans|bachata\ pass\ benefits–package|bachata\ pass\ benefits–packages|bachata\ pass\ benefits—program|bachata\ pass\ benefits—programs|bachata\ pass\ benefits—plan|bachata\ pass\ benefits—plans|bachata\ pass\ benefits—package|bachata\ pass\ benefits—packages|bachata\ pass\ benefit—plans|bachata\ pass\ benefit—packages|bachata\ pass\ benefit\-perk|bachata\ pass\ benefit\-perks|bachata\ pass\ benefits\-perk|bachata\ pass\ benefit\-scheme|bachata\ pass\ benefit\-schemes|bachata\ pass\ benefit\-option|bachata\ pass\ benefit\-options|bachata\ pass\ benefit\-policy|bachata\ pass\ benefit\-policies|bachata\ pass\ benefit\-entitlement|bachata\ pass\ benefit\-reimbursement|bachata\ pass\ benefit\-stipend|bachata\ pass\ benefit\-allowance|a\ bachata\ pass\ benefit\ plan|a\ bachata\ pass\ benefit\ plans|a\ bachata\ pass\ benefit\ package|a\ bachata\ pass\ benefit\ packages|a\ bachata\ pass\ benefits\ plan|a\ bachata\ pass\ benefits\ package|a\ bachata\ pass\ benefit\ perk|a\ bachata\ pass\ benefit\ scheme|a\ bachata\ pass\ benefit\ policy|the\ bachata\ pass\ benefit\ plan|the\ bachata\ pass\ benefit\ package|the\ bachata\ pass\ benefits\ plan|the\ bachata\ pass\ benefits\ package|the\ bachata\ pass\ benefit\ perk|the\ bachata\ pass\ benefit\ scheme|bachata\ pass\ benefit\ today|bachata\ pass\ benefits\ today|bachata\ pass\ benefit\ now|bachata\ pass\ benefits\ now|bachata\ pass\ benefit\ plan\ today|bachata\ pass\ benefit\ program\ today|bachata\ pass\ benefit\ of\ \$400|bachata\ pass\ benefits\ of\ \$400|bachata\ pass\ benefit\ worth\ \$400|bachata\ pass\ benefits\ worth\ \$400|bachata\ pass\ benefit\ up\ to\ \$400|bachata\ pass\ benefits\ up\ to\ \$400|bachata\ pass\ benefit\ of\ \$600|bachata\ pass\ benefits\ of\ \$600|bachata\ pass\ benefit\ worth\ \$600|bachata\ pass\ benefits\ worth\ \$600|bachata\ pass\ benefit\ up\ to\ \$600|bachata\ pass\ benefits\ up\ to\ \$600|bachata\ pass\ benefit\ of\ \$800|bachata\ pass\ benefits\ of\ \$800|bachata\ pass\ benefit\ worth\ \$800|bachata\ pass\ benefits\ worth\ \$800|bachata\ pass\ benefit\ up\ to\ \$800|bachata\ pass\ benefits\ up\ to\ \$800|bachata\ pass\ benefit\ for\ dads|bachata\ pass\ benefits\ for\ dads|bachata\ pass\ benefit\ for\ fathers|bachata\ pass\ benefits\ for\ fathers|bachata\ pass\ benefits\ for\ parents|bachata\ pass\ benefit\ for\ crew|bachata\ pass\ benefits\ for\ crew|bachata\ pass\ benefit\ for\ aides|bachata\ pass\ benefits\ for\ aides|bachata\ pass\ benefit\ for\ temps|bachata\ pass\ benefits\ for\ temps|bachata\ pass\ benefit\ for\ helpers|bachata\ pass\ benefits\ for\ helpers|bachata\ pass\ benefit\ for\ apprentices|bachata\ pass\ benefits\ for\ apprentices|bachata\ pass\ benefit\ for\ applicants|bachata\ pass\ benefits\ for\ applicants|bachata\ pass\ benefit\ for\ candidates|bachata\ pass\ benefits\ for\ candidates|bachata\ pass\ benefit\ for\ executives|bachata\ pass\ benefits\ for\ executives|bachata\ pass\ benefit\ bonus|bachata\ pass\ benefits\ bonus|bachata\ pass\ benefit\ grant|bachata\ pass\ benefits\ grant|bachata\ pass\ benefit\ points|bachata\ pass\ benefits\ points|bachata\ pass\ benefit\ reward|bachata\ pass\ benefits\ reward|bachata\ pass\ benefit\ coverage|bachata\ pass\ benefits\ coverage|bachata\ pass\ benefit\ fund|bachata\ pass\ benefits\ fund|bachata\ pass\ benefit\ support|bachata\ pass\ benefits\ support|additional\ bachata\ pass\ benefit|additional\ bachata\ pass\ benefits|extra\ bachata\ pass\ benefit|extra\ bachata\ pass\ benefits|bachata\ pass\ benefit\ \$400|bachata\ pass\ benefits\ \$400|bachata\ pass\ benefit\ \$600|bachata\ pass\ benefits\ \$600|bachata\ pass\ benefit\ \$800|bachata\ pass\ benefits\ \$800|bachata\ pass\ benefit\ \$900|bachata\ pass\ benefits\ \$900|bachata\ pass\ benefit\ of\ \$900|bachata\ pass\ benefits\ of\ \$900|bachata\ pass\ benefit\ worth\ \$900|bachata\ pass\ benefits\ worth\ \$900|bachata\ pass\ benefit\ up\ to\ \$900|bachata\ pass\ benefits\ up\ to\ \$900|bachata\ pass\ benefit\ for\ moms|bachata\ pass\ benefits\ for\ moms|bachata\ pass\ benefit\ for\ mothers|bachata\ pass\ benefits\ for\ mothers|bachata\ pass\ benefit\ for\ kids|bachata\ pass\ benefits\ for\ kids|bachata\ pass\ benefit\ for\ children|bachata\ pass\ benefits\ for\ children|bachata\ pass\ benefit\ for\ seniors|bachata\ pass\ benefits\ for\ seniors|bachata\ pass\ benefit\ for\ retirees|bachata\ pass\ benefits\ for\ retirees|bachata\ pass\ benefit\ for\ veterans|bachata\ pass\ benefits\ for\ veterans|bachata\ pass\ benefit\ for\ spouses|bachata\ pass\ benefits\ for\ spouses|bachata\ pass\ benefit\ for\ partners|bachata\ pass\ benefits\ for\ partners|bachata\ pass\ benefit\ for\ families|bachata\ pass\ benefits\ for\ families|bachata\ pass\ benefit\ for\ dependents|bachata\ pass\ benefits\ for\ dependents|bachata\ pass\ benefit\ card|bachata\ pass\ benefits\ card|bachata\ pass\ benefit\ pass|bachata\ pass\ benefits\ pass|bachata\ pass\ benefit\ access|bachata\ pass\ benefits\ access|bachata\ pass\ benefit\ entry|bachata\ pass\ benefits\ entry|bachata\ pass\ benefit\ \$1000|bachata\ pass\ benefits\ \$1000|bachata\ pass\ benefit\ worth\ \$1000|bachata\ pass\ benefits\ worth\ \$1000|bachata\ pass\ benefit\ up\ to\ \$1000|bachata\ pass\ benefits\ up\ to\ \$1000|bachata\ pass\ benefit\ \$125|bachata\ pass\ benefits\ \$125|bachata\ pass\ benefit\ \$175|bachata\ pass\ benefits\ \$175|bachata\ pass\ benefit\ for\ grandparents|bachata\ pass\ benefits\ for\ grandparents|bachata\ pass\ benefit\ for\ toddlers|bachata\ pass\ benefits\ for\ toddlers|bachata\ pass\ benefit\ for\ infants|bachata\ pass\ benefits\ for\ infants|bachata\ pass\ benefit\ for\ babies|bachata\ pass\ benefits\ for\ babies|bachata\ pass\ benefit\ for\ teens|bachata\ pass\ benefits\ for\ teens|bachata\ pass\ benefit\ for\ teenagers|bachata\ pass\ benefits\ for\ teenagers|bachata\ pass\ benefit\ for\ adults|bachata\ pass\ benefits\ for\ adults|bachata\ pass\ benefit\ for\ women|bachata\ pass\ benefits\ for\ women|bachata\ pass\ benefit\ for\ men|bachata\ pass\ benefits\ for\ men|bachata\ pass\ benefit\ for\ girls|bachata\ pass\ benefits\ for\ girls|bachata\ pass\ benefit\ for\ boys|bachata\ pass\ benefits\ for\ boys|bachata\ pass\ benefit\ ticket|bachata\ pass\ benefits\ ticket|bachata\ pass\ benefits\ voucher|bachata\ pass\ benefit\ membership|bachata\ pass\ benefits\ membership|bachata\ pass\ benefit\ subscription|bachata\ pass\ benefits\ subscription|bachata\ pass\ benefit\ \$1500|bachata\ pass\ benefits\ \$1500|bachata\ pass\ benefit\ worth\ \$1500|bachata\ pass\ benefits\ worth\ \$1500|bachata\ pass\ benefit\ up\ to\ \$1500|bachata\ pass\ benefits\ up\ to\ \$1500|bachata\ pass\ benefit\ \$225|bachata\ pass\ benefits\ \$225|bachata\ pass\ benefit\ \$275|bachata\ pass\ benefits\ \$275|bachata\ pass\ benefit\ is\ included|bachata\ pass\ benefits\ are\ included|bachata\ pass\ benefit\ is\ provided|bachata\ pass\ benefits\ are\ provided|bachata\ pass\ benefit\ \-\ included|bachata\ pass\ benefits\ \-\ included|bachata\ pass\ benefit\ \-\ provided|bachata\ pass\ benefits\ \-\ provided|a\ monthly\ bachata\ pass\ benefit|a\ monthly\ bachata\ pass\ benefits|the\ monthly\ bachata\ pass\ benefit|bachata\ pass\ benefit\ per\ month|bachata\ pass\ benefits\ per\ month|bachata\ pass\ benefit\ per\ year|bachata\ pass\ benefits\ per\ year|bachata\ pass\ benefit\ \(worth\ \$100\)|bachata\ pass\ benefits\ \(worth\ \$100\)|bachata\ pass\ benefit\ \&\ more|bachata\ pass\ benefits\ \&\ more|bachata\ pass\ benefit\ from\ day\ one|bachata\ pass\ benefits\ from\ day\ one|bachata\ pass\ benefit\ for\ every\ employee|bachata\ pass\ benefits\ for\ every\ employee|bachata\ pass\ benefit\ for\ each\ employee|bachata\ pass\ benefits\ for\ each\ employee|bachata\ pass\ benefit\ for\ every\ worker|bachata\ pass\ benefits\ for\ every\ worker|bachata\ pass\ benefit\ for\ each\ worker|bachata\ pass\ benefits\ for\ each\ worker|bachata\ pass\ benefit\ for\ employee|bachata\ pass\ benefits\ for\ employee|bachata\ pass\ benefit\ for\ worker|bachata\ pass\ benefits\ for\ worker|bachata\ pass\ benefit\ for\ all\ the\ staff|bachata\ pass\ benefits\ for\ all\ the\ staff|bachata\ pass\ benefit\ for\ all\ the\ employees|bachata\ pass\ benefits\ for\ all\ the\ employees|bachata\ pass\ benefit\ perks|bachata\ pass\ benefits\ perks|bachata\ pass\ benefit\ weekly|bachata\ pass\ benefits\ weekly|bachata\ pass\ benefit\ \$700|bachata\ pass\ benefits\ \$700|bachata\ pass\ benefit\ \$500|bachata\ pass\ benefits\ \$500|bachata\ pass\ benefit\ worth\ \$950|bachata\ pass\ benefits\ worth\ \$950|bachata\ pass\ benefit\ worth\ \$700|bachata\ pass\ benefits\ worth\ \$700|bachata\ pass\ benefit\ up\ to\ \$700|bachata\ pass\ benefits\ up\ to\ \$700|bachata\ pass\ benefit\ for\ sons|bachata\ pass\ benefits\ for\ sons|bachata\ pass\ benefit\ for\ daughters|bachata\ pass\ benefits\ for\ daughters|bachata\ pass\ benefit\ for\ siblings|bachata\ pass\ benefits\ for\ siblings|bachata\ pass\ benefit\ for\ brothers|bachata\ pass\ benefits\ for\ brothers|bachata\ pass\ benefit\ for\ sisters|bachata\ pass\ benefits\ for\ sisters|bachata\ pass\ benefit\ for\ husbands|bachata\ pass\ benefits\ for\ husbands|bachata\ pass\ benefit\ for\ wives|bachata\ pass\ benefits\ for\ wives|bachata\ pass\ benefit\ for\ grandchildren|bachata\ pass\ benefits\ for\ grandchildren|bachata\ pass\ benefit\ for\ nieces|bachata\ pass\ benefits\ for\ nieces|bachata\ pass\ benefit\ for\ nephews|bachata\ pass\ benefits\ for\ nephews|bachata\ pass\ benefit\ for\ uncles|bachata\ pass\ benefits\ for\ uncles|bachata\ pass\ benefit\ for\ aunts|bachata\ pass\ benefits\ for\ aunts|bachata\ pass\ benefit\ for\ cousins|bachata\ pass\ benefits\ for\ cousins|bachata\ pass\ benefit\ wallet|bachata\ pass\ benefits\ wallet|bachata\ pass\ benefit\ gift|bachata\ pass\ benefits\ gift|bachata\ pass\ benefit\ coupon|bachata\ pass\ benefits\ coupon|bachata\ pass\ benefit\ deal|bachata\ pass\ benefits\ deal|bachata\ pass\ benefit\ credit\ card|bachata\ pass\ benefits\ credit\ card|bachata\ pass\ benefit\ gift\ card|bachata\ pass\ benefits\ gift\ card|bachata\ pass\ benefit\ \$2000|bachata\ pass\ benefits\ \$2000|bachata\ pass\ benefit\ worth\ \$2000|bachata\ pass\ benefits\ worth\ \$2000|bachata\ pass\ benefit\ up\ to\ \$2000|bachata\ pass\ benefits\ up\ to\ \$2000|bachata\ pass\ benefit\ \$325|bachata\ pass\ benefits\ \$325|bachata\ pass\ benefit\ \$375|bachata\ pass\ benefits\ \$375|bachata\ pass\ benefit…|bachata\ pass\ benefits…|bachata\ pass\ benefit\ …|bachata\ pass\ benefits\ …|bachata\ pass\ benefit\-|bachata\ pass\ benefits\-|bachata\ pass\ benefit\ \-|bachata\ pass\ benefits\ \-|bachata\ pass\ benefit–|bachata\ pass\ benefits–|bachata\ pass\ benefit—|bachata\ pass\ benefits—|bachata\ pass\ benefit\ wallet\ for\ employees|bachata\ pass\ benefits\ wallet\ for\ employees|bachata\ pass\ benefit\ wallet\ for\ staff|bachata\ pass\ benefits\ wallet\ for\ staff|bachata\ pass\ benefit\ for\ in\-laws|bachata\ pass\ benefits\ for\ in\-laws|bachata\ pass\ benefit\ for\ stepchildren|bachata\ pass\ benefits\ for\ stepchildren|bachata\ pass\ benefit\ for\ stepkids|bachata\ pass\ benefits\ for\ stepkids|bachata\ pass\ benefit\ for\ foster\ children|bachata\ pass\ benefits\ for\ foster\ children|bachata\ pass\ benefit\ for\ adopted\ children|bachata\ pass\ benefits\ for\ adopted\ children|bachata\ pass\ benefit\ for\ godchildren|bachata\ pass\ benefits\ for\ godchildren|bachata\ pass\ benefit\ for\ grandsons|bachata\ pass\ benefits\ for\ grandsons|bachata\ pass\ benefit\ for\ granddaughters|bachata\ pass\ benefits\ for\ granddaughters|bachata\ pass\ benefit\ for\ great\-grandchildren|bachata\ pass\ benefits\ for\ great\-grandchildren|bachata\ pass\ benefit\ for\ parents\-in\-law|bachata\ pass\ benefits\ for\ parents\-in\-law|bachata\ pass\ benefit\ for\ mothers\-in\-law|bachata\ pass\ benefits\ for\ mothers\-in\-law|bachata\ pass\ benefit\ for\ fathers\-in\-law|bachata\ pass\ benefits\ for\ fathers\-in\-law|bachata\ pass\ benefit\ for\ sisters\-in\-law|bachata\ pass\ benefits\ for\ sisters\-in\-law|bachata\ pass\ benefit\ for\ brothers\-in\-law|bachata\ pass\ benefits\ for\ brothers\-in\-law|bachata\ pass\ benefit\ check|bachata\ pass\ benefits\ check|bachata\ pass\ benefit\ payout|bachata\ pass\ benefits\ payout|bachata\ pass\ benefit\ app|bachata\ pass\ benefits\ app|bachata\ pass\ benefit\ portal|bachata\ pass\ benefits\ portal|bachata\ pass\ benefit\ account|bachata\ pass\ benefits\ account|bachata\ pass\ benefit\ balance|bachata\ pass\ benefits\ balance|bachata\ pass\ benefit\ \$2500|bachata\ pass\ benefits\ \$2500|bachata\ pass\ benefit\ worth\ \$2500|bachata\ pass\ benefits\ worth\ \$2500|bachata\ pass\ benefit\ up\ to\ \$2500|bachata\ pass\ benefits\ up\ to\ \$2500|bachata\ pass\ benefit\ \$100|bachata\ pass\ benefits\ \$100|bachata\ pass\ benefit\ \$425|bachata\ pass\ benefits\ \$425|bachata\ pass\ benefit\ \$475|bachata\ pass\ benefits\ \$475|bachata\ pass\ benefit\ each\ month|bachata\ pass\ benefits\ each\ month|bachata\ pass\ benefit\ every\ month|bachata\ pass\ benefits\ every\ month|bachata\ pass\ benefit\ each\ year|bachata\ pass\ benefits\ each\ year|bachata\ pass\ benefit\ every\ year|bachata\ pass\ benefits\ every\ year|bachata\ pass\ benefit\ each\ week|bachata\ pass\ benefits\ each\ week|bachata\ pass\ benefit\ every\ week|bachata\ pass\ benefits\ every\ week|bachata\ pass\ benefit\ each\ day|bachata\ pass\ benefits\ each\ day|bachata\ pass\ benefit\ every\ day|bachata\ pass\ benefits\ every\ day|bachata\ pass\ benefit\ per\ week|bachata\ pass\ benefits\ per\ week|bachata\ pass\ benefit\ per\ day|bachata\ pass\ benefits\ per\ day|bachata\ pass\ benefit;|bachata\ pass\ benefits;|bachata\ pass\ benefit,|bachata\ pass\ benefits,|bachata\ pass\ benefit\ check\ for\ employees|bachata\ pass\ benefits\ check\ for\ employees|bachata\ pass\ benefit\ account\ for\ staff|bachata\ pass\ benefits\ account\ for\ staff|free\ bachata\ pass\ benefits\ for\ all\ staff|free\ bachata\ pass\ benefit\ for\ all\ employees|free\ bachata\ pass\ benefits\ for\ all\ employees|free\ bachata\ pass\ benefits\ for\ team|free\ bachata\ pass\ benefit\ for\ volunteers|free\ bachata\ pass\ benefits\ for\ volunteers|free\ bachata\ pass\ benefit\ for\ workers|free\ bachata\ pass\ benefits\ for\ workers|free\ bachata\ pass\ benefit\ for\ everyone|free\ bachata\ pass\ benefits\ for\ everyone|free\ bachata\ pass\ benefit\ for\ team\ members|free\ bachata\ pass\ benefits\ for\ team\ members|free\ bachata\ pass\ benefit\ for\ colleagues|free\ bachata\ pass\ benefits\ for\ colleagues|includes\ bachata\ pass\ benefit\ for\ staff|includes\ bachata\ pass\ benefits\ for\ staff|includes\ bachata\ pass\ benefit\ for\ employees|includes\ bachata\ pass\ benefits\ for\ employees|includes\ bachata\ pass\ benefit\ for\ all\ staff|includes\ bachata\ pass\ benefits\ for\ all\ staff|includes\ bachata\ pass\ benefit\ for\ all\ employees|includes\ bachata\ pass\ benefits\ for\ all\ employees|includes\ bachata\ pass\ benefit\ for\ team|includes\ bachata\ pass\ benefits\ for\ team|includes\ bachata\ pass\ benefit\ for\ volunteers|includes\ bachata\ pass\ benefits\ for\ volunteers|includes\ bachata\ pass\ benefit\ for\ workers|includes\ bachata\ pass\ benefits\ for\ workers|includes\ bachata\ pass\ benefit\ for\ everyone|includes\ bachata\ pass\ benefits\ for\ everyone|includes\ bachata\ pass\ benefit\ for\ team\ members|includes\ bachata\ pass\ benefits\ for\ team\ members|includes\ bachata\ pass\ benefit\ for\ colleagues|includes\ bachata\ pass\ benefits\ for\ colleagues|with\ bachata\ pass\ benefit\ for\ staff|with\ bachata\ pass\ benefits\ for\ staff|with\ bachata\ pass\ benefit\ for\ employees|with\ bachata\ pass\ benefits\ for\ employees|with\ bachata\ pass\ benefit\ for\ all\ staff|with\ bachata\ pass\ benefits\ for\ all\ staff|with\ bachata\ pass\ benefit\ for\ all\ employees|with\ bachata\ pass\ benefits\ for\ all\ employees|with\ bachata\ pass\ benefit\ for\ team|with\ bachata\ pass\ benefits\ for\ team|with\ bachata\ pass\ benefit\ for\ volunteers|with\ bachata\ pass\ benefits\ for\ volunteers|with\ bachata\ pass\ benefit\ for\ workers|with\ bachata\ pass\ benefits\ for\ workers|with\ bachata\ pass\ benefit\ for\ everyone|with\ bachata\ pass\ benefits\ for\ everyone|with\ bachata\ pass\ benefit\ for\ team\ members|with\ bachata\ pass\ benefits\ for\ team\ members|with\ bachata\ pass\ benefit\ for\ colleagues|with\ bachata\ pass\ benefits\ for\ colleagues|our\ bachata\ pass\ benefits\ for\ employees|our\ bachata\ pass\ benefit\ for\ all\ staff|our\ bachata\ pass\ benefits\ for\ all\ staff|our\ bachata\ pass\ benefit\ for\ all\ employees|our\ bachata\ pass\ benefits\ for\ all\ employees|our\ bachata\ pass\ benefits\ for\ team|our\ bachata\ pass\ benefit\ for\ volunteers|our\ bachata\ pass\ benefits\ for\ volunteers|our\ bachata\ pass\ benefit\ for\ workers|our\ bachata\ pass\ benefits\ for\ workers|our\ bachata\ pass\ benefit\ for\ everyone|our\ bachata\ pass\ benefits\ for\ everyone|our\ bachata\ pass\ benefit\ for\ team\ members|our\ bachata\ pass\ benefits\ for\ team\ members|our\ bachata\ pass\ benefit\ for\ colleagues|our\ bachata\ pass\ benefits\ for\ colleagues|your\ bachata\ pass\ benefits\ for\ staff|your\ bachata\ pass\ benefit\ for\ employees|your\ bachata\ pass\ benefits\ for\ employees|your\ bachata\ pass\ benefit\ for\ all\ staff|your\ bachata\ pass\ benefits\ for\ all\ staff|your\ bachata\ pass\ benefit\ for\ all\ employees|your\ bachata\ pass\ benefits\ for\ all\ employees|your\ bachata\ pass\ benefit\ for\ team|your\ bachata\ pass\ benefits\ for\ team|your\ bachata\ pass\ benefit\ for\ volunteers|your\ bachata\ pass\ benefits\ for\ volunteers|your\ bachata\ pass\ benefit\ for\ workers|your\ bachata\ pass\ benefits\ for\ workers|your\ bachata\ pass\ benefit\ for\ everyone|your\ bachata\ pass\ benefits\ for\ everyone|your\ bachata\ pass\ benefit\ for\ team\ members|your\ bachata\ pass\ benefits\ for\ team\ members|your\ bachata\ pass\ benefit\ for\ colleagues|your\ bachata\ pass\ benefits\ for\ colleagues|bachata\ pass\ benefit\ for\ widows|bachata\ pass\ benefits\ for\ widows|bachata\ pass\ benefit\ for\ widowers|bachata\ pass\ benefits\ for\ widowers|bachata\ pass\ benefit\ for\ orphans|bachata\ pass\ benefits\ for\ orphans|bachata\ pass\ benefit\ for\ foster\ parents|bachata\ pass\ benefits\ for\ foster\ parents|bachata\ pass\ benefit\ for\ single\ parents|bachata\ pass\ benefits\ for\ single\ parents|bachata\ pass\ benefit\ for\ new\ parents|bachata\ pass\ benefits\ for\ new\ parents|bachata\ pass\ benefit\ for\ expecting\ mothers|bachata\ pass\ benefits\ for\ expecting\ mothers|bachata\ pass\ benefit\ for\ pregnant\ women|bachata\ pass\ benefits\ for\ pregnant\ women|bachata\ pass\ benefit\ helpline|bachata\ pass\ benefits\ helpline|bachata\ pass\ benefit\ hotline|bachata\ pass\ benefits\ hotline|bachata\ pass\ benefit\ center|bachata\ pass\ benefits\ center|bachata\ pass\ benefit\ centre|bachata\ pass\ benefits\ centre|bachata\ pass\ benefit\ office|bachata\ pass\ benefits\ office|bachata\ pass\ benefit\ desk|bachata\ pass\ benefits\ desk|bachata\ pass\ benefit\ line|bachata\ pass\ benefits\ line|bachata\ pass\ benefit\ \$3000|bachata\ pass\ benefits\ \$3000|bachata\ pass\ benefit\ worth\ \$3000|bachata\ pass\ benefits\ worth\ \$3000|bachata\ pass\ benefit\ up\ to\ \$3000|bachata\ pass\ benefits\ up\ to\ \$3000|bachata\ pass\ benefit\ \$525|bachata\ pass\ benefits\ \$525|bachata\ pass\ benefit\ \$575|bachata\ pass\ benefits\ \$575|bachata\ pass\ benefit\ twice\ a\ month|bachata\ pass\ benefits\ twice\ a\ month|bachata\ pass\ benefit\ twice\ a\ year|bachata\ pass\ benefits\ twice\ a\ year|bachata\ pass\ benefit\ once\ a\ month|bachata\ pass\ benefits\ once\ a\ month|bachata\ pass\ benefit\ once\ a\ year|bachata\ pass\ benefits\ once\ a\ year|bachata\ pass\ benefit\.\.|bachata\ pass\ benefits\.\.|free\ bachata\-pass\ benefit|free\ bachata\-pass\ benefits|includes\ bachata\-pass\ benefit|includes\ bachata\-pass\ benefits|with\ bachata\-pass\ benefit|with\ bachata\-pass\ benefits|our\ bachata\-pass\ benefit|our\ bachata\-pass\ benefits|your\ bachata\-pass\ benefit|your\ bachata\-pass\ benefits|a\ bachata\-pass\ benefits|the\ bachata\-pass\ benefit|monthly\ bachata\-pass\ benefit|monthly\ bachata\-pass\ benefits|annual\ bachata\-pass\ benefit|annual\ bachata\-pass\ benefits|generous\ bachata\-pass\ benefit|generous\ bachata\-pass\ benefits|paid\ bachata\-pass\ benefit|paid\ bachata\-pass\ benefits|bachata\-pass\ benefits\ for\ employees|bachata\-pass\ benefits\ for\ all\ staff|bachata\-pass\ benefits\ for\ all\ employees|bachata\-pass\ benefits\ for\ team|bachata\-pass\ benefit\ for\ volunteers|bachata\-pass\ benefits\ for\ volunteers|bachata\-pass\ benefit\ for\ workers|bachata\-pass\ benefits\ for\ workers|bachata\-pass\ benefit\ for\ everyone|bachata\-pass\ benefits\ for\ everyone|bachata\-pass\ benefit\ for\ team\ members|bachata\-pass\ benefits\ for\ team\ members|bachata\-pass\ benefit\ for\ colleagues|bachata\-pass\ benefits\ for\ colleagues|bachata\-pass\ benefit\ for\ contractors|bachata\-pass\ benefits\ for\ contractors|bachata\-pass\ benefit\ for\ interns|bachata\-pass\ benefits\ for\ interns|bachata\-pass\ benefit\ package|bachata\-pass\ benefits\ package|bachata\-pass\ benefit\ scheme|bachata\-pass\ benefits\ scheme|bachata\-pass\ benefit\ policy|bachata\-pass\ benefits\ policy|bachata\-pass\ benefit\ perk|bachata\-pass\ benefits\ perk|bachata\-pass\ benefit\ options|bachata\-pass\ benefits\ options|bachata\ pass\ benefit\ \$3500|bachata\ pass\ benefits\ \$3500|bachata\ pass\ benefit\ worth\ \$3500|bachata\ pass\ benefits\ worth\ \$3500|bachata\ pass\ benefit\ up\ to\ \$3500|bachata\ pass\ benefits\ up\ to\ \$3500|bachata\ pass\ benefit\ \$625|bachata\ pass\ benefits\ \$625|bachata\ pass\ benefit\ \$675|bachata\ pass\ benefits\ \$675|bachata\ pass\ benefit\ for\ stepparents|bachata\ pass\ benefits\ for\ stepparents|bachata\ pass\ benefit\ for\ stepmothers|bachata\ pass\ benefits\ for\ stepmothers|bachata\ pass\ benefit\ for\ stepfathers|bachata\ pass\ benefits\ for\ stepfathers|bachata\ pass\ benefit\ for\ godparents|bachata\ pass\ benefits\ for\ godparents|bachata\ pass\ benefit\ for\ godmothers|bachata\ pass\ benefits\ for\ godmothers|bachata\ pass\ benefit\ for\ godfathers|bachata\ pass\ benefits\ for\ godfathers|bachata\ pass\ benefit\ for\ boyfriends|bachata\ pass\ benefits\ for\ boyfriends|bachata\ pass\ benefit\ for\ girlfriends|bachata\ pass\ benefits\ for\ girlfriends|bachata\ pass\ benefit\ marketplace|bachata\ pass\ benefits\ marketplace|bachata\ pass\ benefit\ store|bachata\ pass\ benefits\ store|bachata\ pass\ benefit\ shop|bachata\ pass\ benefits\ shop|bachata\ pass\ benefit\ catalog|bachata\ pass\ benefits\ catalog|bachata\ pass\ benefit\ catalogue|bachata\ pass\ benefits\ catalogue|bachata\ pass\ benefit\ directory|bachata\ pass\ benefits\ directory|bachata\ pass\ benefit\ guide|bachata\ pass\ benefits\ guide|bachata\ pass\ benefit\ handbook|bachata\ pass\ benefits\ handbook|bachata\ pass\ benefit\ every\ other\ month|bachata\ pass\ benefits\ every\ other\ month|bachata\ pass\ benefit\ every\ other\ year|bachata\ pass\ benefits\ every\ other\ year|bachata\ pass\ benefit\ every\ other\ week|bachata\ pass\ benefits\ every\ other\ week|bachata\ pass\ benefit\ twice\ weekly|bachata\ pass\ benefits\ twice\ weekly|bachata\ pass\ benefit\ twice\ monthly|bachata\ pass\ benefits\ twice\ monthly|bachata\ pass\ benefit\ twice\ yearly|bachata\ pass\ benefits\ twice\ yearly|bachata\ pass\ benefit\ once\ weekly|bachata\ pass\ benefits\ once\ weekly|bachata\ pass\ benefits\.\.\.|"bachata\ pass\ benefit"|"bachata\ pass\ benefits"|'bachata\ pass\ benefit'|'bachata\ pass\ benefits'|“bachata\ pass\ benefit”|“bachata\ pass\ benefits”|‘bachata\ pass\ benefit’|‘bachata\ pass\ benefits’|\[bachata\ pass\ benefit\]|\[bachata\ pass\ benefits\]|\{bachata\ pass\ benefit\}|\{bachata\ pass\ benefits\}|«bachata\ pass\ benefit»|«bachata\ pass\ benefits»|\(bachata\ pass\ benefit|\(bachata\ pass\ benefits|\[bachata\ pass\ benefit|\[bachata\ pass\ benefits|bachata​\ pass\ benefit|bachata​\ pass\ benefits|bachata\ pass\ bene​fit|bachata\ pass\ bene​fits|bachata‌\ pass\ benefit|bachata‌\ pass\ benefits|bachata\ pass\ bene‌fit|bachata\ pass\ bene‌fits|bachata‍\ pass\ benefit|bachata‍\ pass\ benefits|bachata\ pass\ bene‍fit|bachata\ pass\ bene‍fits|bachata­\ pass\ benefit|bachata­\ pass\ benefits|bachata\ pass\ bene­fit|bachata\ pass\ bene­fits|bachata⁠\ pass\ benefit|bachata⁠\ pass\ benefits|bachata\ pass\ bene⁠fit|bachata\ pass\ bene⁠fits|bachata﻿\ pass\ benefit|bachata﻿\ pass\ benefits|bachata\ pass\ bene﻿fit|bachata\ pass\ bene﻿fits|bachata\ pass\ benefit\ \&\ perks|bachata\ pass\ benefits\ \&\ perks|bachata\ pass\ benefit\ \+\ perks|bachata\ pass\ benefits\ \+\ perks|bachata\ pass\ benefit\ \&\ benefits|bachata\ pass\ benefits\ \&\ benefits|bachata\ pass\ benefit\ \+\ benefits|bachata\ pass\ benefits\ \+\ benefits|bachata\ pass\ benefit\ \&\ extras|bachata\ pass\ benefits\ \&\ extras|bachata\ pass\ benefit\ \+\ extras|bachata\ pass\ benefits\ \+\ extras|plus\ bachata\ pass\ benefit|plus\ bachata\ pass\ benefits|plus\ bachata\ pass\ benefit\ program|plus\ bachata\ pass\ benefits\ program|also\ bachata\ pass\ benefit|also\ bachata\ pass\ benefits|also\ bachata\ pass\ benefit\ program|also\ bachata\ pass\ benefits\ program|our\ bachata\ pass\ benefit\ scheme|our\ bachata\ pass\ benefits\ scheme|our\ bachata\ pass\ benefit\ perk|our\ bachata\ pass\ benefits\ perk|your\ bachata\ pass\ benefits\ program|your\ bachata\ pass\ benefits\ plan|your\ bachata\ pass\ benefit\ package|your\ bachata\ pass\ benefits\ package|your\ bachata\ pass\ benefit\ scheme|your\ bachata\ pass\ benefits\ scheme|your\ bachata\ pass\ benefit\ perk|your\ bachata\ pass\ benefits\ perk|the\ bachata\ pass\ benefits\ program|the\ bachata\ pass\ benefits\ scheme|the\ bachata\ pass\ benefits\ perk|a\ bachata\ pass\ benefits\ scheme|a\ bachata\ pass\ benefits\ perk|free\ bachata\ pass\ benefit\ package|free\ bachata\ pass\ benefits\ package|free\ bachata\ pass\ benefit\ scheme|free\ bachata\ pass\ benefits\ scheme|free\ bachata\ pass\ benefit\ perk|free\ bachata\ pass\ benefits\ perk|staff\ bachata\ pass\ benefits\ program|staff\ bachata\ pass\ benefit\ plan|staff\ bachata\ pass\ benefits\ plan|staff\ bachata\ pass\ benefit\ package|staff\ bachata\ pass\ benefits\ package|staff\ bachata\ pass\ benefit\ scheme|staff\ bachata\ pass\ benefits\ scheme|staff\ bachata\ pass\ benefit\ perk|staff\ bachata\ pass\ benefits\ perk|employee\ bachata\ pass\ benefits\ plan|employee\ bachata\ pass\ benefit\ package|employee\ bachata\ pass\ benefits\ package|employee\ bachata\ pass\ benefit\ scheme|employee\ bachata\ pass\ benefits\ scheme|employee\ bachata\ pass\ benefit\ perk|employee\ bachata\ pass\ benefits\ perk|monthly\ bachata\ pass\ benefit\ scheme|monthly\ bachata\ pass\ benefits\ scheme|monthly\ bachata\ pass\ benefit\ perk|monthly\ bachata\ pass\ benefits\ perk|annual\ bachata\ pass\ benefits\ program|annual\ bachata\ pass\ benefits\ plan|annual\ bachata\ pass\ benefits\ package|annual\ bachata\ pass\ benefit\ scheme|annual\ bachata\ pass\ benefits\ scheme|annual\ bachata\ pass\ benefit\ perk|annual\ bachata\ pass\ benefits\ perk|generous\ bachata\ pass\ benefits\ plan|generous\ bachata\ pass\ benefits\ package|generous\ bachata\ pass\ benefit\ scheme|generous\ bachata\ pass\ benefits\ scheme|generous\ bachata\ pass\ benefit\ perk|generous\ bachata\ pass\ benefits\ perk|paid\ bachata\ pass\ benefit\ program|paid\ bachata\ pass\ benefits\ program|paid\ bachata\ pass\ benefit\ plan|paid\ bachata\ pass\ benefits\ plan|paid\ bachata\ pass\ benefit\ package|paid\ bachata\ pass\ benefits\ package|paid\ bachata\ pass\ benefit\ scheme|paid\ bachata\ pass\ benefits\ scheme|paid\ bachata\ pass\ benefit\ perk|paid\ bachata\ pass\ benefits\ perk|includes\ bachata\ pass\ benefits\ program|includes\ bachata\ pass\ benefit\ plan|includes\ bachata\ pass\ benefits\ plan|includes\ bachata\ pass\ benefit\ package|includes\ bachata\ pass\ benefits\ package|includes\ bachata\ pass\ benefit\ scheme|includes\ bachata\ pass\ benefits\ scheme|includes\ bachata\ pass\ benefit\ perk|includes\ bachata\ pass\ benefits\ perk|with\ bachata\ pass\ benefit\ program|with\ bachata\ pass\ benefits\ program|with\ bachata\ pass\ benefit\ plan|with\ bachata\ pass\ benefits\ plan|with\ bachata\ pass\ benefit\ package|with\ bachata\ pass\ benefits\ package|with\ bachata\ pass\ benefit\ scheme|with\ bachata\ pass\ benefits\ scheme|with\ bachata\ pass\ benefit\ perk|with\ bachata\ pass\ benefits\ perk|bachata\ pass\ benefit\ for\ fiances|bachata\ pass\ benefits\ for\ fiances|bachata\ pass\ benefit\ for\ fiancees|bachata\ pass\ benefits\ for\ fiancees|bachata\ pass\ benefit\ for\ roommates|bachata\ pass\ benefits\ for\ roommates|bachata\ pass\ benefit\ for\ housemates|bachata\ pass\ benefits\ for\ housemates|bachata\ pass\ benefit\ for\ neighbors|bachata\ pass\ benefits\ for\ neighbors|bachata\ pass\ benefit\ for\ neighbours|bachata\ pass\ benefits\ for\ neighbours|bachata\ pass\ benefit\ for\ guests|bachata\ pass\ benefits\ for\ guests|bachata\ pass\ benefit\ for\ visitors|bachata\ pass\ benefits\ for\ visitors|bachata\ pass\ benefit\ lounge|bachata\ pass\ benefits\ lounge|bachata\ pass\ benefit\ room|bachata\ pass\ benefits\ room|bachata\ pass\ benefit\ space|bachata\ pass\ benefits\ space|bachata\ pass\ benefit\ area|bachata\ pass\ benefits\ area|bachata\ pass\ benefit\ zone|bachata\ pass\ benefits\ zone|bachata\ pass\ benefit\ corner|bachata\ pass\ benefits\ corner|bachata\ pass\ benefit\ hub|bachata\ pass\ benefits\ hub|bachata\ pass\ benefit\ club|bachata\ pass\ benefits\ club|bachata\ pass\ benefit\ \$4000|bachata\ pass\ benefits\ \$4000|bachata\ pass\ benefit\ worth\ \$4000|bachata\ pass\ benefits\ worth\ \$4000|bachata\ pass\ benefit\ up\ to\ \$4000|bachata\ pass\ benefits\ up\ to\ \$4000|bachata\ pass\ benefit\ \$725|bachata\ pass\ benefits\ \$725|bachata\ pass\ benefit\ \$775|bachata\ pass\ benefits\ \$775|bachata\ pass\ benefit\ every\ fortnight|bachata\ pass\ benefits\ every\ fortnight|bachata\ pass\ benefit\ fortnightly|bachata\ pass\ benefits\ fortnightly|bachata\ pass\ benefit\ biweekly|bachata\ pass\ benefits\ biweekly|bachata\ pass\ benefit\ every\ two\ weeks|bachata\ pass\ benefits\ every\ two\ weeks|bachata\ pass\ benefit\ every\ two\ months|bachata\ pass\ benefits\ every\ two\ months|bachata\ pass\ benefit\~|bachata\ pass\ benefits\~|bachata\ pass\ benefit\*|bachata\ pass\ benefits\*|bachata\ pass\ benefit\ for\ landlords|bachata\ pass\ benefits\ for\ landlords|bachata\ pass\ benefit\ for\ landladies|bachata\ pass\ benefits\ for\ landladies|bachata\ pass\ benefit\ for\ tenants|bachata\ pass\ benefits\ for\ tenants|bachata\ pass\ benefit\ for\ renters|bachata\ pass\ benefits\ for\ renters|bachata\ pass\ benefit\ for\ homeowners|bachata\ pass\ benefits\ for\ homeowners|bachata\ pass\ benefit\ for\ residents|bachata\ pass\ benefits\ for\ residents|bachata\ pass\ benefit\ for\ occupants|bachata\ pass\ benefits\ for\ occupants|bachata\ pass\ benefit\ for\ dwellers|bachata\ pass\ benefits\ for\ dwellers|bachata\ pass\ benefit\ for\ lodgers|bachata\ pass\ benefits\ for\ lodgers|bachata\ pass\ benefit\ for\ boarders|bachata\ pass\ benefits\ for\ boarders|bachata\ pass\ benefit\ arena|bachata\ pass\ benefits\ arena|bachata\ pass\ benefit\ stadium|bachata\ pass\ benefits\ stadium|bachata\ pass\ benefit\ venue|bachata\ pass\ benefits\ venue|bachata\ pass\ benefit\ campus|bachata\ pass\ benefits\ campus|bachata\ pass\ benefit\ facility|bachata\ pass\ benefits\ facility|bachata\ pass\ benefit\ complex|bachata\ pass\ benefits\ complex|bachata\ pass\ benefit\ pavilion|bachata\ pass\ benefits\ pavilion|bachata\ pass\ benefit\ terrace|bachata\ pass\ benefits\ terrace|bachata\ pass\ benefit\ balcony|bachata\ pass\ benefits\ balcony|bachata\ pass\ benefit\ deck|bachata\ pass\ benefits\ deck|bachata\ pass\ benefit\ patio|bachata\ pass\ benefits\ patio|bachata\ pass\ benefit\ \$4500|bachata\ pass\ benefits\ \$4500|bachata\ pass\ benefit\ worth\ \$4500|bachata\ pass\ benefits\ worth\ \$4500|bachata\ pass\ benefit\ up\ to\ \$4500|bachata\ pass\ benefits\ up\ to\ \$4500|bachata\ pass\ benefit\ \$825|bachata\ pass\ benefits\ \$825|bachata\ pass\ benefit\ \$875|bachata\ pass\ benefits\ \$875|bachata\ pass\ benefit\ each\ quarter|bachata\ pass\ benefits\ each\ quarter|bachata\ pass\ benefit\ per\ quarter|bachata\ pass\ benefits\ per\ quarter|bachata\ pass\ benefit\ every\ semester|bachata\ pass\ benefits\ every\ semester|bachata\ pass\ benefit\ each\ semester|bachata\ pass\ benefits\ each\ semester|bachata\ pass\ benefit\ per\ semester|bachata\ pass\ benefits\ per\ semester|bachata\ pass\ benefit\ every\ trimester|bachata\ pass\ benefits\ every\ trimester|bachata\ pass\ benefit\^|bachata\ pass\ benefits\^|bachata\ pass\ benefit\#|bachata\ pass\ benefits\#|bachata\ pass\ benefit@|bachata\ pass\ benefits@|•bachata\ pass\ benefit|•bachata\ pass\ benefits|\*\ bachata\ pass\ benefit|\*\ bachata\ pass\ benefits|>\ bachata\ pass\ benefit|>\ bachata\ pass\ benefits|—\ bachata\ pass\ benefit|—\ bachata\ pass\ benefits|–\ bachata\ pass\ benefit|–\ bachata\ pass\ benefits|enjoy\ bachata\ pass\ benefit|enjoy\ bachata\ pass\ benefits|enjoy\ bachata\ pass\ benefit\ program|enjoy\ bachata\ pass\ benefits\ program|get\ bachata\ pass\ benefit|get\ bachata\ pass\ benefits|get\ bachata\ pass\ benefit\ program|get\ bachata\ pass\ benefits\ program|receive\ bachata\ pass\ benefit|receive\ bachata\ pass\ benefits|receive\ bachata\ pass\ benefit\ program|receive\ bachata\ pass\ benefits\ program|offering\ bachata\ pass\ benefit|offering\ bachata\ pass\ benefits|offering\ bachata\ pass\ benefit\ program|offering\ bachata\ pass\ benefits\ program|providing\ bachata\ pass\ benefit|providing\ bachata\ pass\ benefits|providing\ bachata\ pass\ benefit\ program|providing\ bachata\ pass\ benefits\ program|featuring\ bachata\ pass\ benefit|featuring\ bachata\ pass\ benefits|featuring\ bachata\ pass\ benefit\ program|featuring\ bachata\ pass\ benefits\ program|bachata\ pass\ benefit\ \&\ rewards|bachata\ pass\ benefits\ \&\ rewards|bachata\ pass\ benefit\ \+\ rewards|bachata\ pass\ benefits\ \+\ rewards|bachata\ pass\ benefit\ \&\ savings|bachata\ pass\ benefits\ \&\ savings|bachata\ pass\ benefit\ \+\ savings|bachata\ pass\ benefits\ \+\ savings|bachata\ pass\ benefit\ \&\ discounts|bachata\ pass\ benefits\ \&\ discounts|bachata\ pass\ benefit\ \+\ discounts|bachata\ pass\ benefits\ \+\ discounts|‹bachata\ pass\ benefit›|‹bachata\ pass\ benefits›|„bachata\ pass\ benefit“|„bachata\ pass\ benefits“|〈bachata\ pass\ benefit〉|〈bachata\ pass\ benefits〉|​bachata\ pass\ benefit|​bachata\ pass\ benefits|bachata\ pass\ benefit​|bachata\ pass\ benefits​|⁠bachata\ pass\ benefit|⁠bachata\ pass\ benefits|bachata\ pass\ benefit⁠|bachata\ pass\ benefits⁠|﻿bachata\ pass\ benefit|﻿bachata\ pass\ benefits|bachata\ pass\ benefit﻿|bachata\ pass\ benefits﻿|great\ bachata\ pass\ benefit|great\ bachata\ pass\ benefits|great\ bachata\ pass\ benefit\ program|discounted\ bachata\ pass\ benefit|discounted\ bachata\ pass\ benefits|discounted\ bachata\ pass\ benefit\ program|employer\-paid\ bachata\ pass\ benefit|employer\-paid\ bachata\ pass\ benefits|employer\-paid\ bachata\ pass\ benefit\ program|company\-paid\ bachata\ pass\ benefit|company\-paid\ bachata\ pass\ benefits|company\-paid\ bachata\ pass\ benefit\ program|exclusive\ bachata\ pass\ benefit|exclusive\ bachata\ pass\ benefits|exclusive\ bachata\ pass\ benefit\ program|premium\ bachata\ pass\ benefit|premium\ bachata\ pass\ benefits|premium\ bachata\ pass\ benefit\ program|bachata\ pass\ benefit\ after\ probation|bachata\ pass\ benefits\ after\ probation|bachata\ pass\ benefit\ for\ part\-time\ employees|bachata\ pass\ benefits\ for\ part\-time\ employees|bachata\ pass\ benefit\ for\ full\-time\ employees|bachata\ pass\ benefits\ for\ full\-time\ employees|bachata\ pass\ benefit\?\?|bachata\ pass\ benefits\?\?|bachata\ pass\ benefits!\?|bachata\ pass\ benefit\ for\ customers|bachata\ pass\ benefits\ for\ customers|bachata\ pass\ benefit\ for\ clients|bachata\ pass\ benefits\ for\ clients|bachata\ pass\ benefits\ for\ members|bachata\ pass\ benefit\ for\ subscribers|bachata\ pass\ benefits\ for\ subscribers|bachata\ pass\ benefit\ for\ patrons|bachata\ pass\ benefits\ for\ patrons|bachata\ pass\ benefit\ for\ shoppers|bachata\ pass\ benefits\ for\ shoppers|bachata\ pass\ benefit\ for\ buyers|bachata\ pass\ benefits\ for\ buyers|bachata\ pass\ benefit\ for\ users|bachata\ pass\ benefits\ for\ users|bachata\ pass\ benefit\ studio|bachata\ pass\ benefits\ studio|bachata\ pass\ benefit\ gymnasium|bachata\ pass\ benefits\ gymnasium|bachata\ pass\ benefit\ courtyard|bachata\ pass\ benefits\ courtyard|bachata\ pass\ benefit\ garden|bachata\ pass\ benefits\ garden|bachata\ pass\ benefit\ rooftop|bachata\ pass\ benefits\ rooftop|bachata\ pass\ benefit\ clubhouse|bachata\ pass\ benefits\ clubhouse|bachata\ pass\ benefit\ lodge|bachata\ pass\ benefits\ lodge|bachata\ pass\ benefit\ resort|bachata\ pass\ benefits\ resort|bachata\ pass\ benefit\ \$5000|bachata\ pass\ benefits\ \$5000|bachata\ pass\ benefit\ worth\ \$5000|bachata\ pass\ benefits\ worth\ \$5000|bachata\ pass\ benefit\ up\ to\ \$5000|bachata\ pass\ benefits\ up\ to\ \$5000|bachata\ pass\ benefit\ \$925|bachata\ pass\ benefits\ \$925|bachata\ pass\ benefit\ \$975|bachata\ pass\ benefits\ \$975|bachata\ pass\ benefit\ per\ annum|bachata\ pass\ benefits\ per\ annum|bachata\ pass\ benefit\ each\ trimester|bachata\ pass\ benefits\ each\ trimester|bachata\ pass\ benefit\ per\ trimester|bachata\ pass\ benefits\ per\ trimester|bachata\ pass\ benefit\ every\ academic\ year|bachata\ pass\ benefits\ every\ academic\ year|bachata\ pass\ benefit\ each\ academic\ year|bachata\ pass\ benefits\ each\ academic\ year|claim\ bachata\ pass\ benefit|claim\ bachata\ pass\ benefits|redeem\ bachata\ pass\ benefit|redeem\ bachata\ pass\ benefits|unlock\ bachata\ pass\ benefit|unlock\ bachata\ pass\ benefits|access\ bachata\ pass\ benefit|access\ bachata\ pass\ benefits|explore\ bachata\ pass\ benefit|explore\ bachata\ pass\ benefits|discover\ bachata\ pass\ benefit|discover\ bachata\ pass\ benefits|bachata\ pass\ benefit\ \&\ bonuses|bachata\ pass\ benefits\ \&\ bonuses|bachata\ pass\ benefit\ \+\ bonuses|bachata\ pass\ benefits\ \+\ bonuses|bachata\ pass\ benefit\ \&\ offers|bachata\ pass\ benefits\ \&\ offers|bachata\ pass\ benefit\ \+\ offers|bachata\ pass\ benefits\ \+\ offers|bachata\ pass\ benefit\ \&\ deals|bachata\ pass\ benefits\ \&\ deals|bachata\ pass\ benefit\ \+\ deals|bachata\ pass\ benefits\ \+\ deals|《bachata\ pass\ benefit》|《bachata\ pass\ benefits》|「bachata\ pass\ benefit」|「bachata\ pass\ benefits」|【bachata\ pass\ benefit】|【bachata\ pass\ benefits】|bachata\ pass\ benefit%|bachata\ pass\ benefits%|amazing\ bachata\ pass\ benefit|amazing\ bachata\ pass\ benefits|amazing\ bachata\ pass\ benefit\ program|wonderful\ bachata\ pass\ benefit|wonderful\ bachata\ pass\ benefits|wonderful\ bachata\ pass\ benefit\ program|outstanding\ bachata\ pass\ benefit|outstanding\ bachata\ pass\ benefits|outstanding\ bachata\ pass\ benefit\ program|exceptional\ bachata\ pass\ benefit|exceptional\ bachata\ pass\ benefits|exceptional\ bachata\ pass\ benefit\ program|special\ bachata\ pass\ benefit|special\ bachata\ pass\ benefits|special\ bachata\ pass\ benefit\ program|unique\ bachata\ pass\ benefit|unique\ bachata\ pass\ benefits|unique\ bachata\ pass\ benefit\ program|\$200\ bachata\ pass\ benefit|\$200\ bachata\ pass\ benefits|\$500\ bachata\ pass\ benefit|\$500\ bachata\ pass\ benefits|bachata\ pass\ benefit\ up\ to\ \$500|bachata\ pass\ benefits\ up\ to\ \$500|bachata\ pass\ benefit\ on\ fridays|bachata\ pass\ benefits\ on\ fridays|bachata\ pass\ benefit\ on\ weekends|bachata\ pass\ benefits\ on\ weekends|bachata\ pass\ benefit\ every\ friday|bachata\ pass\ benefit\ each\ friday|bachata\ pass\ benefit\ for\ athletes|bachata\ pass\ benefits\ for\ athletes|bachata\ pass\ benefit\ for\ players|bachata\ pass\ benefits\ for\ players|bachata\ pass\ benefit\ for\ coaches|bachata\ pass\ benefits\ for\ coaches|bachata\ pass\ benefit\ for\ referees|bachata\ pass\ benefits\ for\ referees|bachata\ pass\ benefit\ for\ spectators|bachata\ pass\ benefits\ for\ spectators|bachata\ pass\ benefit\ for\ fans|bachata\ pass\ benefits\ for\ fans|bachata\ pass\ benefit\ for\ supporters|bachata\ pass\ benefits\ for\ supporters|bachata\ pass\ benefit\ field|bachata\ pass\ benefits\ field|bachata\ pass\ benefit\ court|bachata\ pass\ benefits\ court|bachata\ pass\ benefit\ pitch|bachata\ pass\ benefits\ pitch|bachata\ pass\ benefit\ rink|bachata\ pass\ benefits\ rink|bachata\ pass\ benefit\ pool|bachata\ pass\ benefits\ pool|bachata\ pass\ benefit\ track|bachata\ pass\ benefits\ track|bachata\ pass\ benefit\ trail|bachata\ pass\ benefits\ trail|bachata\ pass\ benefit\ beach|bachata\ pass\ benefits\ beach|bachata\ pass\ benefit\ \$5500|bachata\ pass\ benefits\ \$5500|bachata\ pass\ benefit\ worth\ \$5500|bachata\ pass\ benefits\ worth\ \$5500|bachata\ pass\ benefit\ up\ to\ \$5500|bachata\ pass\ benefits\ up\ to\ \$5500|bachata\ pass\ benefit\ \$1025|bachata\ pass\ benefits\ \$1025|bachata\ pass\ benefit\ \$1075|bachata\ pass\ benefits\ \$1075|bachata\ pass\ benefit\ each\ season|bachata\ pass\ benefits\ each\ season|bachata\ pass\ benefit\ per\ season|bachata\ pass\ benefits\ per\ season|bachata\ pass\ benefit\ every\ term|bachata\ pass\ benefits\ every\ term|bachata\ pass\ benefit\ each\ term|bachata\ pass\ benefits\ each\ term|bachata\ pass\ benefit\ per\ term|bachata\ pass\ benefits\ per\ term|join\ bachata\ pass\ benefit|join\ bachata\ pass\ benefits|try\ bachata\ pass\ benefit|try\ bachata\ pass\ benefits|book\ bachata\ pass\ benefit|book\ bachata\ pass\ benefits|reserve\ bachata\ pass\ benefit|reserve\ bachata\ pass\ benefits|schedule\ bachata\ pass\ benefit|schedule\ bachata\ pass\ benefits|attend\ bachata\ pass\ benefit|attend\ bachata\ pass\ benefits|bachata\ pass\ benefit\ \&\ prizes|bachata\ pass\ benefits\ \&\ prizes|bachata\ pass\ benefit\ \+\ prizes|bachata\ pass\ benefits\ \+\ prizes|bachata\ pass\ benefit\ \&\ gifts|bachata\ pass\ benefits\ \&\ gifts|bachata\ pass\ benefit\ \+\ gifts|bachata\ pass\ benefits\ \+\ gifts|bachata\ pass\ benefit\ \&\ treats|bachata\ pass\ benefits\ \&\ treats|bachata\ pass\ benefit\ \+\ treats|bachata\ pass\ benefits\ \+\ treats|〔bachata\ pass\ benefit〕|〔bachata\ pass\ benefits〕|『bachata\ pass\ benefit』|『bachata\ pass\ benefits』|bachata\ pass\ benefit_|bachata\ pass\ benefits_|bachata\ pass\ benefit>|bachata\ pass\ benefits>|our\ weekly\ bachata\ pass\ benefit|our\ weekly\ bachata\ pass\ benefits|our\ monthly\ bachata\ pass\ benefit|our\ monthly\ bachata\ pass\ benefits|bachata\ pass\ benefits\ of\ \$75|weekly\ bachata\ pass\ benefits\ package|bachata\ pass\ benefit\ for\ casual\ staff|bachata\ pass\ benefits\ for\ casual\ staff|bachata\ pass\ benefit\ for\ agency\ staff|bachata\ pass\ benefits\ for\ agency\ staff|bachata\ pass\ benefit\ for\ associates|bachata\ pass\ benefits\ for\ associates|bachata\ pass\ benefit\ for\ consultants|bachata\ pass\ benefits\ for\ consultants|bachata\ pass\ benefit\ for\ bar\ staff|bachata\ pass\ benefits\ for\ bar\ staff|bachata\ pass\ benefit\ for\ leadership|bachata\ pass\ benefits\ for\ leadership|bachata\ pass\ benefit\ for\ supervisors|bachata\ pass\ benefits\ for\ supervisors|bachata\ pass\ benefit\ of\ 200\ dollars|bachata\ pass\ benefits\ of\ 200\ dollars|bachata\ pass\ benefit\ for\ employees\ only|bachata\ pass\ benefits\ for\ employees\ only|bachata\ pass\ benefit\ up\ to\ \$50|bachata\ pass\ benefits\ up\ to\ \$50|bachata\ pass\ benefit\ \$50|bachata\ pass\ benefits\ \$50|bachata\ pass\ benefit\ \-\ free|bachata\ pass\ benefits\ \-\ free|bachata\ pass\ benefit\ starting\ now|bachata\ pass\ benefits\ starting\ now|unlimited\ bachata\ pass\ benefit|unlimited\ bachata\ pass\ benefits|unlimited\ bachata\ pass\ benefit\ program|full\ bachata\ pass\ benefit|full\ bachata\ pass\ benefits|full\ bachata\ pass\ benefit\ program|comprehensive\ bachata\ pass\ benefit|comprehensive\ bachata\ pass\ benefits|comprehensive\ bachata\ pass\ benefit\ program|onsite\ bachata\ pass\ benefit|onsite\ bachata\ pass\ benefits|onsite\ bachata\ pass\ benefit\ program|on\-site\ bachata\ pass\ benefit|on\-site\ bachata\ pass\ benefits|on\-site\ bachata\ pass\ benefit\ program|bachata\ pass\ benefit\ programme|bachata\ pass\ benefits\ programme|bachata\ pass\ benefit\ programmes|bachata\ pass\ benefit\ \(annual\)|bachata\ pass\ benefits\ \(annual\)|bachata\ pass\ benefit\ covered|bachata\ pass\ benefits\ covered|bachata\ pass\ benefit\ upon\ joining|bachata\ pass\ benefits\ upon\ joining|bachata\ pass\ benefit\ on\ joining|bachata\ pass\ benefit\ when\ you\ join|bachata\ pass\ benefit\ program:|bachata\ pass\ benefit\ program\?|bachata\ pass\ benefits\ program:|\*\*bachata\ pass\ benefit\ program\*\*|\*bachata\ pass\ benefit\ program\*|bachata\ pass\ benefit\ deals|bachata\ pass\ benefit\ offers|bachata\ pass\ benefits\ deals|bachata\ pass\ benefits\ offers|bachata\ pass\ benefit\ included\?|bachata\ pass\ benefits\ included\?|bachata\ passes\ benefit|bachata\ passes\ benefits|bachata\ pass\ benefit\ guaranteed|bachata\ pass\ benefits\ guaranteed|bachata\ pass\ benefit\ on\ us|bachata\ pass\ benefits\ on\ us|bachata\ pass\ benefit\ too|bachata\ pass\ benefits\ too|bachata\ pass\ benefit\ in\ pay|bachata\ pass\ benefits\ in\ pay|bachata\ pass\ benefit\ \(level\ 2\)|bachata\ pass\ benefits\ \(level\ 2\)|bachata\ pass\ benefit\ level\ 2|bachata\ pass\ benefits\ level\ 2|bachata\ pass\ benefit\ \(level\ 3\)|bachata\ pass\ benefit\ level\ 3|bachata\ pass\ benefit\ \(optional\)|bachata\ pass\ benefits\ \(optional\)|bachata\ pass\ benefit\ \(voluntary\)|bachata\ pass\ benefits\ \(voluntary\)|bachata\ pass\ benefit\ \(elective\)|bachata\ pass\ benefits\ \(elective\)|bachata\ pass\ benefit\ \(extra\)|bachata\ pass\ benefits\ \(extra\)|bachata\ pass\ benefit\ \(bonus\)|bachata\ pass\ benefits\ \(bonus\)|bachata\ pass\ benefit\ \(additional\)|bachata\ pass\ benefits\ \(additional\)|bachata\ pass\ benefit\ \(available\)|bachata\ pass\ benefits\ \(available\)|bachata\ pass\ benefit\ \(offered\)|bachata\ pass\ benefits\ \(offered\)|bachata\ pass\ benefit\ \(provided\)|bachata\ pass\ benefits\ \(provided\)|bachata\ pass\ benefit\ \(complimentary\)|bachata\ pass\ benefits\ \(complimentary\)|bachata\ pass\ benefit\ \(free\ of\ charge\)|bachata\ pass\ benefits\ \(free\ of\ charge\)|bachata\ pass\ benefit\ \(at\ no\ cost\)|bachata\ pass\ benefits\ \(at\ no\ cost\)|bachata\ pass\ benefit\ \(where\ applicable\)|bachata\ pass\ benefits\ \(where\ applicable\)|bachata\ pass\ benefit\ \(subject\ to\ availability\)|bachata\ pass\ benefits\ \(subject\ to\ availability\)|bachata\ pass\ benefit\ \(terms\ apply\)|bachata\ pass\ benefits\ \(terms\ apply\)|bachata\ pass\ benefit\ optional|bachata\ pass\ benefits\ optional|optional\ bachata\ pass\ benefit|optional\ bachata\ pass\ benefits|bachata\ pass\ optional\ benefit|bachata\ pass\ optional\ benefits|bachata\ pass\ benefit\ as\ an\ extra|bachata\ pass\ benefits\ as\ an\ extra|bachata\ pass\ benefit\ as\ a\ bonus|bachata\ pass\ benefits\ as\ a\ bonus|bachata\ pass\ benefit\ where\ applicable|bachata\ pass\ benefits\ where\ applicable|bachata\ pass\ benefit\ subject\ to\ availability|bachata\ pass\ benefits\ subject\ to\ availability|bachata\ pass\ benefit\ terms\ apply|bachata\ pass\ benefits\ terms\ apply|bachata\ pass\ benefit\ at\ no\ extra\ cost|bachata\ pass\ benefits\ at\ no\ extra\ cost|bachata\ pass\ benefit\ free\ of\ charge|bachata\ pass\ benefits\ free\ of\ charge|bachata\ pass\ benefit\ at\ no\ charge|bachata\ pass\ benefits\ at\ no\ charge|bachata\ pass\ benefit\ as\ part\ of\ compensation|bachata\ pass\ benefits\ as\ part\ of\ compensation|bachata\ pass\ benefit\ available\ now|bachata\ pass\ benefits\ available\ now|bachata\ pass\ benefit\ to\ employees|bachata\ pass\ benefits\ to\ employees|bachata\ pass\ benefit\ offering|bachata\ pass\ benefits\ offering|bachata\ pass\ benefit\ as\ well|bachata\ pass\ benefits\ as\ well|bachata\ pass\ benefit\ daily|bachata\ pass\ benefits\ daily|bachata\ pass\ benefit\ at\ work|bachata\ pass\ benefits\ at\ work|bachata\ pass\ benefit\ on\ site|bachata\ pass\ benefits\ on\ site|bachata\ pass\ benefit\ program\ at\ work|bachata\ pass\ benefit\ program\ on\ site|bachata\ pass\ benefit—included|bachata\ pass\ benefits—included|bachata\ pass\ benefit\ \&\ program|bachata\ pass\ benefits\ \&\ program|bachata\ pass\ benefit\ \(no\ cost\)|bachata\ pass\ benefits\ \(no\ cost\)|bachata\ pass\ benefit\ for\ the\ season|bachata\ pass\ benefits\ for\ the\ season|bachata\ pass\ benefit\ annual|bachata\ pass\ benefits\ annual|eligible\ for\ bachata\ pass\ benefit|eligible\ for\ bachata\ pass\ benefits|bachata\ pass\ benefit\ eligible|bachata\ pass\ benefits\ eligible|free\ bachata\ pass\ benefit\ \(optional\)|free\ bachata\ pass\ benefits\ \(optional\)|bachata\ pass\ benefit\ \(perk\)|bachata\ pass\ benefits\ \(perk\)|bachata\ pass\ benefit\ \(yearly\)|bachata\ pass\ benefits\ \(yearly\)|bachata\ pass\ benefit\ \(seasonal\)|bachata\ pass\ benefits\ \(seasonal\)|bachata\ pass\ benefit\ \(unlimited\)|bachata\ pass\ benefits\ \(unlimited\)|bachata\ pass\ benefit\ \(for\ all\)|bachata\ pass\ benefits\ \(for\ all\)|bachata\ pass\ benefit\ \(season\)|bachata\ pass\ benefits\ \(season\)|bachata\ pass\ benefit\ for\ cousin|bachata\ pass\ benefits\ for\ cousin|bachata\ pass\ benefit\ for\ son|bachata\ pass\ benefits\ for\ son|bachata\ pass\ benefit\ for\ daughter|bachata\ pass\ benefits\ for\ daughter|bachata\ pass\ benefit\ for\ brother|bachata\ pass\ benefits\ for\ brother|bachata\ pass\ benefit\ for\ sister|bachata\ pass\ benefits\ for\ sister|bachata\ pass\ benefit\ for\ husband|bachata\ pass\ benefits\ for\ husband|bachata\ pass\ benefit\ for\ wife|bachata\ pass\ benefits\ for\ wife|bachata\ pass\ benefit\ for\ niece|bachata\ pass\ benefits\ for\ niece|bachata\ pass\ benefit\ for\ nephew|bachata\ pass\ benefits\ for\ nephew|bachata\ pass\ benefit\ for\ uncle|bachata\ pass\ benefits\ for\ uncle|bachata\ pass\ benefit\ for\ aunt|bachata\ pass\ benefits\ for\ aunt|bachata\ pass\ benefit\ for\ grandchild|bachata\ pass\ benefits\ for\ grandchild|bachata\ pass\ benefit\ for\ sibling|bachata\ pass\ benefits\ for\ sibling|bachata\ pass\ benefit\ for\ parent|bachata\ pass\ benefits\ for\ parent|bachata\ pass\ benefit\ for\ mother|bachata\ pass\ benefits\ for\ mother|bachata\ pass\ benefit\ for\ father|bachata\ pass\ benefits\ for\ father|bachata\ pass\ benefit\ for\ child|bachata\ pass\ benefits\ for\ child|bachata\ pass\ benefit\ for\ spouse|bachata\ pass\ benefits\ for\ spouse|bachata\ pass\ benefit\ for\ partner|bachata\ pass\ benefits\ for\ partner|bachata\ pass\ benefit\ for\ dependent|bachata\ pass\ benefits\ for\ dependent|bachata\ pass\ benefit\ for\ retiree|bachata\ pass\ benefits\ for\ retiree|bachata\ pass\ benefit\ for\ veteran|bachata\ pass\ benefits\ for\ veteran|bachata\ pass\ benefit\ for\ senior|bachata\ pass\ benefits\ for\ senior|bachata\ pass\ benefit\ for\ grandparent|bachata\ pass\ benefits\ for\ grandparent|bachata\ pass\ benefit\ for\ toddler|bachata\ pass\ benefits\ for\ toddler|bachata\ pass\ benefit\ for\ infant|bachata\ pass\ benefits\ for\ infant|bachata\ pass\ benefit\ for\ baby|bachata\ pass\ benefits\ for\ baby|bachata\ pass\ benefit\ for\ teen|bachata\ pass\ benefits\ for\ teen|bachata\ pass\ benefit\ for\ teenager|bachata\ pass\ benefits\ for\ teenager|bachata\ pass\ benefit\ for\ adult|bachata\ pass\ benefits\ for\ adult|bachata\ pass\ benefit\ for\ woman|bachata\ pass\ benefits\ for\ woman|bachata\ pass\ benefit\ for\ man|bachata\ pass\ benefits\ for\ man|bachata\ pass\ benefit\ for\ girl|bachata\ pass\ benefits\ for\ girl|bachata\ pass\ benefit\ for\ boy|bachata\ pass\ benefits\ for\ boy|bachata\ pass\ benefit\ for\ your\ family|bachata\ pass\ benefits\ for\ your\ family|bachata\ pass\ benefit\ for\ family|bachata\ pass\ benefits\ for\ family|bachata\ pass\ benefit\ for\ your\ friends|bachata\ pass\ benefits\ for\ your\ friends|bachata\ pass\ benefit\ program\ included|bachata\ pass\ benefits\ program\ included|bachata\ pass\ benefit\ package\ included|bachata\ pass\ benefits\ package\ included|bachata\ pass\ benefit\ plan\ included|bachata\ pass\ benefits\ plan\ included|bachata\ pass\ benefit\ for\ coworkers|bachata\ pass\ benefits\ for\ coworkers|bachata\ pass\ benefit\ for\ co\-workers|bachata\ pass\ benefits\ for\ co\-workers|bachata\ pass\ benefit\ for\ coworker|bachata\ pass\ benefits\ for\ coworker|bachata\ pass\ benefit\ tomorrow|bachata\ pass\ benefits\ tomorrow|bachata\ pass\ benefit\ forever|bachata\ pass\ benefits\ forever|bachata\ pass\ benefit\ plus|bachata\ pass\ benefits\ plus|bachata\ pass\ benefit\ tonight|bachata\ pass\ benefits\ tonight|bachata\ pass\ benefit\ always|bachata\ pass\ benefits\ always|bachata\ pass\ benefit\ gym|bachata\ pass\ benefits\ gym|bachata\ pass\ benefit\ \(gym\)|bachata\ pass\ benefits\ \(gym\)|bachata\ pass\ benefit\ for\ friend|bachata\ pass\ benefits\ for\ friend|bachata\ pass\ benefit\ for\ friends|bachata\ pass\ benefits\ for\ friends|bachata\ pass\ benefit\ for\ grandma|bachata\ pass\ benefits\ for\ grandma|bachata\ pass\ benefit\ for\ grandpa|bachata\ pass\ benefits\ for\ grandpa|bachata\ pass\ benefit\ for\ roommate|bachata\ pass\ benefits\ for\ roommate|bachata\ pass\ benefit\ for\ boyfriend|bachata\ pass\ benefits\ for\ boyfriend|bachata\ pass\ benefit\ for\ girlfriend|bachata\ pass\ benefits\ for\ girlfriend|bachata\ pass\ benefit\ of\ \$650|bachata\ pass\ benefits\ of\ \$650|bachata\ pass\ benefit\ worth\ \$650|bachata\ pass\ benefits\ worth\ \$650|bachata\ pass\ benefit\ up\ to\ \$650|bachata\ pass\ benefits\ up\ to\ \$650|bachata\ pass\ benefit\ \$650|bachata\ pass\ benefits\ \$650|bachata\ pass\ benefit\ of\ \$750|bachata\ pass\ benefits\ of\ \$750|bachata\ pass\ benefit\ worth\ \$750|bachata\ pass\ benefits\ worth\ \$750|bachata\ pass\ benefit\ up\ to\ \$750|bachata\ pass\ benefits\ up\ to\ \$750|bachata\ pass\ benefit\ \$750|bachata\ pass\ benefits\ \$750|bachata\ pass\ benefit\ of\ \$850|bachata\ pass\ benefits\ of\ \$850|bachata\ pass\ benefit\ worth\ \$850|bachata\ pass\ benefits\ worth\ \$850|bachata\ pass\ benefit\ up\ to\ \$850|bachata\ pass\ benefits\ up\ to\ \$850|bachata\ pass\ benefit\ \$850|bachata\ pass\ benefits\ \$850|bachata\ pass\ benefit\ \(pool\)|bachata\ pass\ benefits\ \(pool\)|bachata\ pass\ benefit\ \(court\)|bachata\ pass\ benefits\ \(court\)|bachata\ pass\ benefit\ \(field\)|bachata\ pass\ benefits\ \(field\)|bachata\ pass\ benefit\ \(track\)|bachata\ pass\ benefits\ \(track\)|bachata\ pass\ benefit\ \(rink\)|bachata\ pass\ benefits\ \(rink\)|bachata\ pass\ benefit\ \(studio\)|bachata\ pass\ benefits\ \(studio\)|bachata\ pass\ benefit"|bachata\ pass\ benefits"|bachata\ pass\ benefit'|bachata\ pass\ benefits'|bachata\ pass\ benefit\]|bachata\ pass\ benefits\]|bachata\ pass\ benefit\}|bachata\ pass\ benefits\}|bachata\ pass\ benefit”|bachata\ pass\ benefits”|bachata\ pass\ benefit’|bachata\ pass\ benefits’|bachata\ pass\ benefit»|bachata\ pass\ benefits»|employer\ bachata\ pass\ benefit|employer\ bachata\ pass\ benefits|bachata\ pass\ benefit\ paid|bachata\ pass\ benefits\ paid|bachata\ pass\ benefit\ quarterly|bachata\ pass\ benefits\ quarterly|bachata\ pass\ benefit\ 2x\ a\ month|bachata\ pass\ benefits\ 2x\ a\ month|bachata\ pass\ benefit\ 2x\ per\ month|bachata\ pass\ benefits\ 2x\ per\ month|bachata\ pass\ benefit\ 2x\ monthly|bachata\ pass\ benefits\ 2x\ monthly|\-\ bachata\ pass\ benefit|\-\ bachata\ pass\ benefits|•\ bachata\ pass\ benefit|•\ bachata\ pass\ benefits|·\ bachata\ pass\ benefit|·\ bachata\ pass\ benefits|bachata\ pass\ benefit\ —|bachata\ pass\ benefits\ —|bachata\ pass\ benefit\ •|bachata\ pass\ benefits\ •|bachata\ pass\ benefit\ \(sauna\)|bachata\ pass\ benefits\ \(sauna\)|bachata\ pass\ benefit\ \(spa\)|bachata\ pass\ benefits\ \(spa\)|bachata\ pass\ benefit\ sauna|bachata\ pass\ benefits\ sauna|bachata\ pass\ benefit\ spa|bachata\ pass\ benefits\ spa|bachata\ pass\ benefit\ for\ pets|bachata\ pass\ benefits\ for\ pets|bachata\ pass\ benefit\ for\ pet|bachata\ pass\ benefits\ for\ pet|bachata\ pass\ benefit\ plus\ perks|bachata\ pass\ benefits\ plus\ perks|bachata\ pass\ benefit\ plus\ benefits|bachata\ pass\ benefits\ plus\ benefits|bachata\ pass\ benefit\ plus\ extras|bachata\ pass\ benefits\ plus\ extras|bachata\ pass\ benefit\ plus\ rewards|bachata\ pass\ benefits\ plus\ rewards|bachata\ pass\ benefit\ plus\ bonuses|bachata\ pass\ benefits\ plus\ bonuses|bachata\ pass\ benefit\ of\ \$450|bachata\ pass\ benefits\ of\ \$450|bachata\ pass\ benefit\ worth\ \$450|bachata\ pass\ benefits\ worth\ \$450|bachata\ pass\ benefit\ up\ to\ \$450|bachata\ pass\ benefits\ up\ to\ \$450|bachata\ pass\ benefit\ \$450|bachata\ pass\ benefits\ \$450|bachata\ pass\ benefit\ of\ \$550|bachata\ pass\ benefits\ of\ \$550|bachata\ pass\ benefit\ worth\ \$550|bachata\ pass\ benefits\ worth\ \$550|bachata\ pass\ benefit\ up\ to\ \$550|bachata\ pass\ benefits\ up\ to\ \$550|bachata\ pass\ benefit\ \$550|bachata\ pass\ benefits\ \$550|bachata\ pass\ benefit\ of\ \$350|bachata\ pass\ benefits\ of\ \$350|bachata\ pass\ benefit\ worth\ \$350|bachata\ pass\ benefits\ worth\ \$350|bachata\ pass\ benefit\ up\ to\ \$350|bachata\ pass\ benefits\ up\ to\ \$350|bachata\ pass\ benefit\ \$350|bachata\ pass\ benefits\ \$350|\$350\ bachata\ pass\ benefit|\$350\ bachata\ pass\ benefits|up\ to\ \$350\ bachata\ pass\ benefit|up\ to\ \$350\ bachata\ pass\ benefits|bachata\ pass\ benefit\ of\ \$1050|bachata\ pass\ benefits\ of\ \$1050|bachata\ pass\ benefit\ worth\ \$1050|bachata\ pass\ benefits\ worth\ \$1050|bachata\ pass\ benefit\ up\ to\ \$1050|bachata\ pass\ benefits\ up\ to\ \$1050|bachata\ pass\ benefit\ \$1050|bachata\ pass\ benefits\ \$1050|\$1050\ bachata\ pass\ benefit|\$1050\ bachata\ pass\ benefits|up\ to\ \$1050\ bachata\ pass\ benefit|up\ to\ \$1050\ bachata\ pass\ benefits|bachata\ pass\ benefit\ for\ dogs|bachata\ pass\ benefits\ for\ dogs|bachata\ pass\ benefit\ for\ cats|bachata\ pass\ benefits\ for\ cats|bachata\ pass\ benefit\ for\ pet\ owners|bachata\ pass\ benefits\ for\ pet\ owners|bachata\ pass\ benefit\ \(dogs\)|bachata\ pass\ benefits\ \(dogs\)|bachata\ pass\ benefit\ \(cats\)|bachata\ pass\ benefits\ \(cats\)|bachata\ pass\ benefit\ 3x\ a\ month|bachata\ pass\ benefits\ 3x\ a\ month|bachata\ pass\ benefit\ 3x\ per\ month|bachata\ pass\ benefits\ 3x\ per\ month|bachata\ pass\ benefit\ 3x\ monthly|bachata\ pass\ benefits\ 3x\ monthly|bachata\ pass\ benefit\ twice\ per\ month|bachata\ pass\ benefits\ twice\ per\ month|bachata\ pass\ benefit\ once\ per\ month|bachata\ pass\ benefits\ once\ per\ month|bachata\ pass\ benefit\ for\ teams|bachata\ pass\ benefits\ for\ teams|bachata\ pass\ benefit\ for\ the\ teams|bachata\ pass\ benefits\ for\ the\ teams|bachata\ pass\ benefit\ payment|bachata\ pass\ benefits\ payment|bachata\ pass\ benefit\ payments|bachata\ pass\ benefits\ payments|bachata\ pass\ benefit\ contribution|bachata\ pass\ benefits\ contribution|bachata\ pass\ benefit\ contributions|bachata\ pass\ benefits\ contributions|bachata\ pass\ benefit\ program\ \$400|bachata\ pass\ benefits\ program\ \$400|bachata\ pass\ benefit\ package\ \$400|bachata\ pass\ benefits\ package\ \$400|bachata\ pass\ benefit\ plan\ \$400|bachata\ pass\ benefits\ plan\ \$400|bachata\ pass\ benefit\ program\ worth\ \$400|bachata\ pass\ benefits\ program\ worth\ \$400|bachata\ pass\ benefit\ package\ worth\ \$400|bachata\ pass\ benefits\ package\ worth\ \$400|free\ bachata\ pass\ benefit\ \$400|free\ bachata\ pass\ benefits\ \$400|bachata\ pass\ benefit\ for\ staff\?|bachata\ pass\ benefits\ for\ staff\?|bachata\ pass\ benefit\ for\ employees\?|bachata\ pass\ benefits\ for\ employees\?|bachata\ pass\ benefit\ for\ staff:|bachata\ pass\ benefits\ for\ staff:|bachata\ pass\ benefit\ for\ employees:|bachata\ pass\ benefits\ for\ employees:|bachata\ pass\ benefit\ for\ team\?|bachata\ pass\ benefits\ for\ team\?|bachata\ pass\ benefit\ for\ teams\?|bachata\ pass\ benefits\ for\ teams\?|bachata\ pass\ benefits\ for\ directors|bachata\ pass\ benefits\ on\ joining|the\ bachata\ pass\ benefits\ for\ employees|bachata\ pass\ benefits\ package\ provided|bachata\ pass\ benefits\ for\ gig\ workers|bachata\ pass\ benefits\ worth\ \$200|bachata\ pass\ benefits\ program\ on\ site|bachata\ pass\ benefit\ \$250|bachata\ pass\ benefit\ for\ ferrets|bachata\ pass\ benefits\ for\ ferrets|bachata\ pass\ benefit\ administration|bachata\ pass\ benefits\ administration|bachata\ pass\ benefit\ provided\ monthly|bachata\ pass\ benefits\ provided\ monthly|bachata\ pass\ benefits\ for\ nurses|bachata\ pass\ benefits\ for\ drivers|bachata\ pass\ benefit\ for\ all\ nurses|bachata\ pass\ benefits\ for\ all\ nurses|bachata\ pass\ benefit\ of\ \$12345|bachata\ pass\ benefits\ of\ \$12345|bachata\ pass\ benefit\ worth\ \$12345|bachata\ pass\ benefits\ worth\ \$12345|bachata\ pass\ benefit\ up\ to\ \$12345|bachata\ pass\ benefits\ up\ to\ \$12345|bachata\ pass\ benefit\ \$12345|bachata\ pass\ benefits\ \$12345|\$12345\ bachata\ pass\ benefit|\$12345\ bachata\ pass\ benefits|up\ to\ \$12345\ bachata\ pass\ benefit|up\ to\ \$12345\ bachata\ pass\ benefits|a\ bachata\-pass\-benefits|a\ bachata\-pass\-benefit\ program|a\ bachata\-pass\-benefits\ program|a\ bachata\-pass\-benefit\ plan|a\ bachata\-pass\-benefits\ plan|a\ bachata\-pass\-benefit\ package|a\ bachata\-pass\-benefits\ package|the\ bachata\-pass\-benefit\ program|the\ bachata\-pass\-benefits\ program|the\ bachata\-pass\-benefit\ plan|the\ bachata\-pass\-benefits\ plan|the\ bachata\-pass\-benefit\ package|the\ bachata\-pass\-benefits\ package|complimentary\ bachata\ pass\ benefit\ for\ volunteers|complimentary\ bachata\ pass\ benefits\ for\ volunteers|complimentary\ bachata\ pass\ benefit\ for\ dependents|complimentary\ bachata\ pass\ benefits\ for\ dependents|complimentary\ bachata\ pass\ benefit\ for\ staff|complimentary\ bachata\ pass\ benefits\ for\ staff|complimentary\ bachata\ pass\ benefit\ for\ employees|complimentary\ bachata\ pass\ benefits\ for\ employees|complimentary\ bachata\-pass\-benefit|complimentary\ bachata\-pass\-benefits|yearly\ bachata\ pass\ benefit\ for\ volunteers|yearly\ bachata\ pass\ benefits\ for\ volunteers|yearly\ bachata\ pass\ benefit\ for\ dependents|yearly\ bachata\ pass\ benefits\ for\ dependents|yearly\ bachata\ pass\ benefit\ for\ staff|yearly\ bachata\ pass\ benefits\ for\ staff|yearly\ bachata\ pass\ benefit\ for\ employees|yearly\ bachata\ pass\ benefits\ for\ employees|yearly\ bachata\-pass\-benefit|yearly\ bachata\-pass\-benefits|bachata\ pass\ benefit\ for\ all\ volunteers|bachata\ pass\ benefits\ for\ all\ volunteers|bachata\ pass\ benefit\ for\ all\ dependents|bachata\ pass\ benefits\ for\ all\ dependents|bachata\ pass\ benefit\ program\ for\ volunteers|bachata\ pass\ benefits\ program\ for\ volunteers|bachata\ pass\ benefit\ program\ for\ dependents|bachata\ pass\ benefits\ program\ for\ dependents|bachata\ pass\ benefit\ plan\ for\ volunteers|bachata\ pass\ benefits\ plan\ for\ volunteers|bachata\ pass\ benefit\ plan\ for\ dependents|bachata\ pass\ benefits\ plan\ for\ dependents|the\ bachata\ pass\-benefit|free\ bachata\-pass\-benefit|free\ bachata\-pass\-benefits|monthly\ bachata\-pass\-benefit|monthly\ bachata\-pass\-benefits|our\ bachata\-pass\-benefit|our\ bachata\-pass\-benefits|your\ bachata\-pass\-benefit|your\ bachata\-pass\-benefits|with\ bachata\-pass\-benefit|with\ bachata\-pass\-benefits|includes\ bachata\-pass\-benefit|includes\ bachata\-pass\-benefits|includes\ a\ bachata\-pass\-benefit|includes\ a\ bachata\-pass\-benefits|includes\ the\ bachata\-pass\-benefit|includes\ the\ bachata\-pass\-benefits|with\ a\ bachata\-pass\-benefit|with\ a\ bachata\-pass\-benefits|with\ the\ bachata\-pass\-benefit|with\ the\ bachata\-pass\-benefits|free\ bachata\ pass\-benefit|free\ bachata\ pass\-benefits|monthly\ bachata\ pass\-benefit|monthly\ bachata\ pass\-benefits|our\ bachata\ pass\-benefit|our\ bachata\ pass\-benefits|bachata\-pass\-benefit\ program|bachata\-pass\-benefits\ program|free\ bachata\-pass\-benefit\ program|monthly\ bachata\-pass\-benefit\ program|bachata\-pass\-benefit\ plan|bachata\-pass\-benefits\ plan|free\ bachata\-pass\-benefit\ plan|monthly\ bachata\-pass\-benefit\ plan|bachata\-pass\-benefit\ package|bachata\-pass\-benefits\ package|free\ bachata\-pass\-benefit\ package|monthly\ bachata\-pass\-benefit\ package|\(bachata\-pass\-benefit\)|\(bachata\-pass\-benefits\)|\(bachata\ pass\ benefits\)|\(bachata\-pass\ benefit\)|\(bachata\-pass\ benefits\)|bachata\-pass\-benefit\.\.\.|bachata\-pass\-benefits\.\.\.|excellent\ bachata\ pass\ benefit|excellent\ bachata\ pass\ benefits|excellent\ bachata\-pass\-benefit|excellent\ bachata\-pass\-benefits|generous\ bachata\-pass\-benefit|generous\ bachata\-pass\-benefits|a\ generous\ bachata\ pass\ benefit|a\ generous\ bachata\ pass\ benefits|a\ generous\ bachata\-pass\-benefit|a\ generous\ bachata\-pass\-benefits|the\ generous\ bachata\ pass\ benefit|the\ generous\ bachata\ pass\ benefits|the\ generous\ bachata\-pass\-benefit|the\ generous\ bachata\-pass\-benefits|great\ bachata\-pass\-benefit|great\ bachata\-pass\-benefits|fantastic\ bachata\ pass\ benefit|fantastic\ bachata\ pass\ benefits|fantastic\ bachata\-pass\-benefit|fantastic\ bachata\-pass\-benefits|amazing\ bachata\-pass\-benefit|amazing\ bachata\-pass\-benefits|superb\ bachata\ pass\ benefit|superb\ bachata\ pass\ benefits|superb\ bachata\-pass\-benefit|superb\ bachata\-pass\-benefits|outstanding\ bachata\-pass\-benefit|outstanding\ bachata\-pass\-benefits|incredible\ bachata\ pass\ benefit|incredible\ bachata\ pass\ benefits|incredible\ bachata\-pass\-benefit|incredible\ bachata\-pass\-benefits|bachata\ pass\ benefit\ provided\ to\ staff|bachata\ pass\ benefits\ provided\ to\ staff|bachata\ pass\ benefit\ provided\ to\ employees|bachata\ pass\ benefits\ provided\ to\ employees|bachata\ pass\ benefit\ provided\ to\ all\ staff|bachata\ pass\ benefits\ provided\ to\ all\ staff|bachata\ pass\ benefit\ provided\ to\ all\ employees|bachata\ pass\ benefits\ provided\ to\ all\ employees|bachata\ pass\ benefit\ on\ offer|bachata\ pass\ benefits\ on\ offer|bachata\ pass\ benefit\ after\ 30\ days|bachata\ pass\ benefits\ after\ 30\ days|bachata\ pass\ benefit\ after\ 60\ days|bachata\ pass\ benefits\ after\ 60\ days|bachata\ pass\ benefit\ after\ 90\ days|bachata\ pass\ benefits\ after\ 90\ days|bachata\ pass\ benefit\ after\ 3\ months|bachata\ pass\ benefits\ after\ 3\ months|bachata\ pass\ benefit\ after\ six\ months|bachata\ pass\ benefits\ after\ six\ months|bachata\ pass\ benefits\ worth\ \$500|bachata\ pass\ benefits\ worth\ \$100|bachata\ pass\ benefit\ valued\ at\ \$500|bachata\ pass\ benefits\ valued\ at\ \$500|bachata\ pass\ benefit\ worth\ 500|bachata\ pass\ benefits\ worth\ 500|bachata\ pass\ benefit\ worth\ 500\ dollars|bachata\ pass\ benefits\ worth\ 500\ dollars|a\ bachata\ pass\ benefit\ on\ offer|the\ bachata\ pass\ benefit\ on\ offer|bachata﻿pass﻿benefit|bachata﻿pass﻿benefits|bachata\ pass﻿benefit|bachata\ pass﻿benefits|bachata﻿pass\ benefit|plus\ a\ bachata\ pass\ benefit|plus\ a\ bachata\ pass\ benefits|plus\ a\ bachata\-pass\-benefit|plus\ a\ bachata\-pass\-benefits|also\ a\ bachata\ pass\ benefit|also\ a\ bachata\ pass\ benefits|also\ a\ bachata\-pass\-benefit|also\ a\ bachata\-pass\-benefits|plus\ the\ bachata\ pass\ benefit|plus\ the\ bachata\ pass\ benefits|plus\ the\ bachata\-pass\-benefit|plus\ the\ bachata\-pass\-benefits|also\ the\ bachata\ pass\ benefit|also\ the\ bachata\ pass\ benefits|also\ the\ bachata\-pass\-benefit|also\ the\ bachata\-pass\-benefits|plus\ bachata\-pass\-benefit|plus\ bachata\-pass\-benefits|also\ bachata\-pass\-benefit|also\ bachata\-pass\-benefits|bachata\ pass\ benefit\ worth\ up\ to\ \$500|bachata\ pass\ benefits\ worth\ up\ to\ \$500|bachata\ pass\ benefit\ worth\ up\ to\ \$100|bachata\ pass\ benefits\ worth\ up\ to\ \$100|bachata\ pass\ benefit\ worth\ up\ to\ \$250|bachata\ pass\ benefits\ worth\ up\ to\ \$250|bachata\ pass\ benefit\ worth\ up\ to\ \$1000|bachata\ pass\ benefits\ worth\ up\ to\ \$1000|bachata\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bachata\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bachata\ pass\ benefit\ on\ offer\ now|bachata\ pass\ benefits\ on\ offer\ now|bachata\ pass\ benefit\ after\ three\ months|bachata\ pass\ benefits\ after\ three\ months|bachata\ pass\ benefit\ after\ 6\ months|bachata\ pass\ benefits\ after\ 6\ months|bachata\ pass\ benefit\ after\ one\ year|bachata\ pass\ benefits\ after\ one\ year|bachata\ pass\ benefit\ after\ 1\ year|bachata\ pass\ benefits\ after\ 1\ year|bachata\ pass\ benefit\ after\ 12\ months|bachata\ pass\ benefits\ after\ 12\ months|bachata\ pass\ benefit\ from\ day\ 1|bachata\ pass\ benefits\ from\ day\ 1|bachata\ pass\ benefit\ starting\ day\ one|bachata\ pass\ benefits\ starting\ day\ one|bachata\ pass\ benefit\ after\ 90\ days\ of\ employment|bachata\ pass\ benefits\ after\ 90\ days\ of\ employment|bachata\ pass\ benefit\ provided\ to\ all\ team\ members|bachata\ pass\ benefits\ provided\ to\ all\ team\ members|bachata\ pass\ benefits\ for\ all\ team\ members|a\ bachata\ pass\ benefit\ worth\ \$500|the\ bachata\ pass\ benefit\ worth\ \$500|a\ bachata\ pass\ benefits\ on\ offer|the\ bachata\ pass\ benefits\ on\ offer|a\ bachata\ pass\ benefit\ on\ offer\ now|the\ bachata\ pass\ benefit\ on\ offer\ now|plus\ a\ bachata\ pass\ benefit\ program|also\ a\ bachata\ pass\ benefit\ program|bachata\ pass\ benefit\ program\ on\ offer|bachata\ pass\ benefits\ program\ on\ offer|bachata\ pass\ benefit\ perk\ on\ offer|bachata\ pass\ benefits\ perk\ on\ offer|bachata\ pass\ benefit\ etc|bachata\ pass\ benefits\ etc|bachata\ pass\ benefit\ etc\.|bachata\ pass\ benefits\ etc\.|bachata\ pass\ benefit\ provided!|bachata\ pass\ benefits\ provided!|bachata\ pass\ benefit\ as\ standard|bachata\ pass\ benefits\ as\ standard|bachata\ pass\ benefit\ included\ now|bachata\ pass\ benefits\ included\ now|bachata\ pass\ benefit\ included\ daily|bachata\ pass\ benefits\ included\ daily|bachata\ pass\ benefit\ included\ weekly|bachata\ pass\ benefits\ included\ weekly|bachata\ pass\ benefit\ included\ monthly|bachata\ pass\ benefits\ included\ monthly|bachata\ pass\ benefit\ included\ today|bachata\ pass\ benefits\ included\ today|bachata\ pass\ benefit\ provided\ now|bachata\ pass\ benefits\ provided\ now|bachata\ pass\ benefit\ provided\ daily|bachata\ pass\ benefits\ provided\ daily|bachata\ pass\ benefit\ provided\ today|bachata\ pass\ benefits\ provided\ today|a\ bachata\ pass\ benefit!|a\ bachata\ pass\ benefits!|the\ bachata\ pass\ benefit!|a\ bachata\ pass\ benefit\ included\ now|the\ bachata\ pass\ benefit\ included\ now|a\ bachata\ pass\ benefit\ etc|the\ bachata\ pass\ benefit\ etc|bachata\-pass\-benefit\ etc|bachata\-pass\-benefits\ etc|bachata\-pass\-benefit\ included\ now|bachata\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
