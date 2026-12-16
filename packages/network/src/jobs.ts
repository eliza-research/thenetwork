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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\ program|shuttlecock\ voucher\ provided\ benefit|shuttlecock\ voucher\ allowance\ benefit|shuttlecock\ voucher\ stipend\ benefit|shuttlecock\ voucher\ coverage\ benefit|shuttlecock\ voucher\ perk\ benefit\ program|shuttlecock\ voucher\ benefit\ provided|employee\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ included|shuttlecock\ voucher\ benefit\ package|includes\ shuttlecock\ voucher\ benefit|free\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\-program|shuttlecock\-voucher\ benefit\-program|shuttlecock\ voucher\ benefit\ plan|shuttlecock\ voucher\ benefit\ offered|shuttlecock\ voucher\ benefits\ program|shuttlecock\ voucher\-benefit|shuttlecock\-voucher\ benefit|shuttlecock\-voucher\-benefit|shuttlecock\ voucher\-benefit\ program|shuttlecock\ voucher\ benefits\ package|employee\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefits\ included|shuttlecock\-voucher\ benefits|shuttlecock\ voucher\ benefits\ plan|shuttlecock\ voucher\ benefits\ offered|includes\ shuttlecock\ voucher\ benefits|free\ shuttlecock\ voucher\ benefits|a\ shuttlecock\ voucher\ benefit|the\ shuttlecock\ voucher\ benefit|\(shuttlecock\ voucher\ benefit\)|shuttlecock\ voucher\ benefit\?|shuttlecock\ voucher\ benefit:|shuttlecock–voucher\ benefit|a\ shuttlecock\ voucher\ benefits|the\ shuttlecock\ voucher\ benefits|free\ shuttlecock\ voucher\ benefit\ program|shuttlecock\ voucher\ benefit\ available|shuttlecock\ voucher\ benefits\ available|our\ shuttlecock\ voucher\ benefit|with\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher–benefit|shuttlecock\ voucher\ benefit\ for\ staff|shuttlecock\ voucher\ benefits\ for\ staff|shuttlecock—voucher\ benefit|shuttlecock\ voucher—benefit|shuttlecock—voucher\ benefits|shuttlecock\ voucher—benefits|shuttlecock–voucher\ benefits|shuttlecock\ voucher–benefits|shuttlecock\ voucher\-benefits|shuttlecock\-voucher\-benefits|shuttlecock\ voucher\-benefits\ program|shuttlecock\-voucher\ benefits\ program|shuttlecock\ voucher\ benefit\ for\ all\ employees|shuttlecock\ voucher\ benefits\ for\ all\ employees|shuttlecock\-voucher\ benefit\ program|shuttlecock\-voucher\ benefit\ plan|shuttlecock\-voucher\ benefits\ plan|shuttlecock\ voucher\ benefit\ programs|shuttlecock\ voucher\ benefits\ programs|shuttlecock\ voucher\ benefits\-program|shuttlecock–voucher\ benefit\ program|shuttlecock—voucher\ benefit\ program|a\ shuttlecock\ voucher\ benefit\ program|the\ shuttlecock\ voucher\ benefit\ program|a\ shuttlecock\ voucher\ benefits\ program|shuttlecock–voucher–benefit|shuttlecock–voucher–benefits|shuttlecock—voucher—benefit|shuttlecock\ voucher\ benefit\ for\ team|shuttlecock\ voucher\ benefits\ for\ team|shuttlecock\ voucher\ benefit\ for\ the\ team|including\ shuttlecock\ voucher\ benefit|including\ shuttlecock\ voucher\ benefits|includes\ a\ shuttlecock\ voucher\ benefit|includes\ the\ shuttlecock\ voucher\ benefit|including\ a\ shuttlecock\ voucher\ benefit|your\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\ packages|shuttlecock\ voucher\ benefit\ plans|shuttlecock\ voucher\ benefits\ packages|shuttlecock\ voucher\ benefits\ plans|shuttlecock\ voucher\ benefit\ for\ everyone|shuttlecock\ voucher\ benefit\ for\ members|shuttlecock\ voucher\ benefit\ for\ workers|shuttlecock—voucher—benefits|shuttlecock\ voucher\ benefits\ for\ workers|shuttlecock\ voucher\ benefit\ program\ for\ employees|shuttlecock\ voucher\ benefits\ program\ for\ employees|shuttlecock\ voucher\ benefit\ plan\ for\ staff|shuttlecock\ voucher\ benefits\ plan\ for\ staff|shuttlecock\ voucher\ benefit\ program\ for\ staff|shuttlecock\ voucher\ benefit\ plan\ for\ employees|shuttlecock\ voucher\ benefits\ program\ for\ staff|shuttlecock\ voucher\ benefits\ plan\ for\ employees|shuttlecock\ voucher\ benefit\ for\ our\ staff|shuttlecock\ voucher\ benefits\ for\ our\ staff|shuttlecock\ voucher\ benefit\ for\ our\ team|shuttlecock\ voucher\ benefits\ for\ our\ team|shuttlecock\ voucher\ benefit\ for\ our\ employees|employee\ shuttlecock\ voucher\ benefit\ program|employee\ shuttlecock\ voucher\ benefits\ program|employee\ shuttlecock\ voucher\ benefit\ plan|employees\ shuttlecock\ voucher\ benefit\ program|staff\ shuttlecock\ voucher\ benefit\ program|monthly\ shuttlecock\ voucher\ benefit|monthly\ shuttlecock\ voucher\ benefits|monthly\ shuttlecock\ voucher\ benefit\ program|monthly\ shuttlecock\ voucher\ benefits\ program|monthly\ shuttlecock\ voucher\ benefit\ plan|monthly\ shuttlecock\ voucher\ benefits\ plan|free\ shuttlecock\ voucher\ benefit\ plan|free\ shuttlecock\ voucher\ benefits\ plan|free\ shuttlecock\ voucher\ benefits\ program|shuttlecock\ voucher\ benefit\ plan\ provided|shuttlecock\ voucher\ benefits\ plan\ provided|shuttlecock\ voucher\ benefit\ program\ provided|shuttlecock\ voucher\ benefit\ package\ provided|our\ shuttlecock\ voucher\ benefits|shuttlecock\-voucher\ benefit\ for\ staff|shuttlecock\-voucher\ benefits\ for\ staff|shuttlecock\-voucher\ benefit\ for\ employees|shuttlecock\-voucher\ benefit\ for\ team|shuttlecock\-voucher\ benefit\ for\ all\ employees|shuttlecock\-voucher\ benefit\ for\ all\ staff|shuttlecock\ voucher\ benefit\ for\ contractors|shuttlecock\ voucher\ benefits\ for\ contractors|shuttlecock\ voucher\ benefit\ scheme|shuttlecock\ voucher\ benefits\ scheme|a\ shuttlecock\-voucher\-benefit|a\ shuttlecock\-voucher\ benefit|a\ shuttlecock\ voucher\-benefit|the\ shuttlecock\-voucher\-benefit|the\ shuttlecock\-voucher\ benefits|the\ shuttlecock\ voucher\-benefits|the\ shuttlecock\-voucher\-benefits|shuttlecock\-voucher\ benefits\ programs|shuttlecock\-voucher\-benefits\ programs|shuttlecock\ voucher\-benefits\ programs|annual\ shuttlecock\ voucher\ benefit|annual\ shuttlecock\ voucher\ benefits|annual\ shuttlecock\ voucher\ benefit\ program|annual\ shuttlecock\ voucher\ benefit\ plan|shuttlecock\ voucher\ benefit\ for\ interns|shuttlecock\ voucher\ benefits\ for\ interns|shuttlecock\ voucher\ benefit\ program\ for\ interns|generous\ shuttlecock\ voucher\ benefit|generous\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ for\ you|shuttlecock\ voucher\ benefits\ for\ you|with\ a\ shuttlecock\ voucher\ benefit|with\ a\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ program\ for\ team|shuttlecock\ voucher\ benefits\ program\ for\ team|shuttlecock\ voucher\ benefit\ plan\ for\ team|shuttlecock\ voucher\ benefits\ plan\ for\ team|shuttlecock\ voucher\ benefit\ program\ for\ the\ team|shuttlecock\ voucher\ benefit\ plan\ for\ the\ team|shuttlecock\ voucher\ benefit\ program\ for\ our\ team|shuttlecock\ voucher\ benefit\ plan\ for\ our\ team|shuttlecock\ voucher\ benefit\ package\ for\ team|shuttlecock\ voucher\ benefits\ package\ for\ team|shuttlecock\ voucher\ benefit\ programs\ for\ team|shuttlecock\ voucher\ benefit\ plans\ for\ team|shuttlecock\ voucher\ benefit\ for\ new\ hires|shuttlecock\ voucher\ benefits\ for\ new\ hires|shuttlecock\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ shuttlecock\ voucher\ benefit|quarterly\ shuttlecock\ voucher\ benefits|quarterly\ shuttlecock\ voucher\ benefit\ program|quarterly\ shuttlecock\ voucher\ benefit\ plan|shuttlecock\ vouchers\ benefit|shuttlecock\ vouchers\ benefits|shuttlecock\ voucher\ benefit\ monthly|shuttlecock\ voucher\ benefits\ monthly|wellness\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\.\.\.|shuttlecock\ voucher\ benefit\ program\ for\ all\ employees|shuttlecock\ voucher\ benefit\ plan\ for\ all\ staff|shuttlecock\ voucher\ benefit\ package\ for\ employees|shuttlecock\ voucher\ benefit\ program\ for\ contractors|shuttlecock\ voucher\ benefit\ scheme\ for\ employees|shuttlecock\ voucher\ benefit\ for\ all\ team\ members|shuttlecock\ voucher\ benefit\ available\ for\ employees|shuttlecock\ voucher\ benefit\ included\ for\ staff|shuttlecock\ voucher\ benefit\ stipend|shuttlecock\ voucher\ benefit\ of\ \$100|shuttlecock\ voucher\ benefits\ program\ for\ all\ employees|shuttlecock\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ shuttlecock\ voucher\ benefit|monthly\ free\ shuttlecock\ voucher\ benefit|free\ weekly\ shuttlecock\ voucher\ benefit|free\ annual\ shuttlecock\ voucher\ benefit|weekly\ shuttlecock\ voucher\ benefit|weekly\ shuttlecock\ voucher\ benefits|daily\ shuttlecock\ voucher\ benefit|daily\ shuttlecock\ voucher\ benefits|generous\ shuttlecock\ voucher\ benefit\ program|generous\ shuttlecock\ voucher\ benefits\ program|generous\ shuttlecock\ voucher\ benefit\ plan|generous\ shuttlecock\ voucher\ benefit\ package|monthly\ shuttlecock\ voucher\ benefit\ package|monthly\ shuttlecock\ voucher\ benefits\ package|annual\ shuttlecock\ voucher\ benefit\ package|quarterly\ shuttlecock\ voucher\ benefit\ package|weekly\ shuttlecock\ voucher\ benefit\ package|monthly\ shuttlecock\ voucher\ stipend\ benefit|shuttlecock\ voucher\ benefit\ entitlement|shuttlecock\ voucher\ benefits\ entitlement|shuttlecock\ voucher\ benefit\ offer|shuttlecock\ voucher\ benefits\ offer|shuttlecock\ voucher\ benefit\ perk|shuttlecock\ voucher\ benefits\ perk|shuttlecock\ voucher\ benefit\ available\ for\ staff|shuttlecock\ voucher\ benefit\ \(included\)|shuttlecock\ voucher\ benefits\ \(included\)|free\ shuttlecock\ voucher\ benefit\ for\ staff|free\ shuttlecock\ voucher\ benefits\ for\ staff|free\ shuttlecock\ voucher\ benefit\ for\ employees|free\ shuttlecock\ voucher\ benefits\ for\ employees|free\ shuttlecock\ voucher\ benefit\ for\ team|free\ shuttlecock\ voucher\ benefit\ for\ all\ staff|free\ shuttlecock\ voucher\ benefit\ for\ our\ staff|free\ shuttlecock\ voucher\ benefit\ for\ our\ team|our\ shuttlecock\ voucher\ benefit\ program|our\ shuttlecock\ voucher\ benefits\ program|our\ shuttlecock\ voucher\ benefit\ plan|our\ shuttlecock\ voucher\ benefits\ plan|our\ shuttlecock\ voucher\ benefit\ package|our\ shuttlecock\ voucher\ benefits\ package|your\ shuttlecock\ voucher\ benefit\ program|your\ shuttlecock\ voucher\ benefit\ plan|shuttlecock\ voucher\ benefit\ for\ remote\ staff|shuttlecock\ voucher\ benefits\ for\ remote\ staff|shuttlecock\ voucher\ benefit\ for\ remote\ employees|shuttlecock\ voucher\ benefits\ for\ remote\ employees|shuttlecock\ voucher\ benefit\ for\ remote\ team|shuttlecock\ voucher\ benefit\ for\ remote\ workers|shuttlecock\ voucher\ benefit\ for\ remote\ team\ members|remote\ shuttlecock\ voucher\ benefit|remote\ shuttlecock\ voucher\ benefits|remote\ shuttlecock\ voucher\ benefit\ program|shuttlecock\ voucher\ benefit\ for\ hybrid\ staff|shuttlecock\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\ for\ on\-site\ staff|staff\ shuttlecock\ voucher\ benefit|staff\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ schemes|shuttlecock\ voucher\ benefits\ schemes|shuttlecock\ voucher\ benefit\ of\ \$50|shuttlecock\ voucher\ benefits\ of\ \$50|shuttlecock\ voucher\ benefit\ of\ \$25|shuttlecock\ voucher\ benefit\ of\ \$200|monthly\ free\ shuttlecock\ voucher\ benefits|free\ monthly\ shuttlecock\ voucher\ benefit\ program|with\ shuttlecock\ voucher\ benefits|with\ the\ shuttlecock\ voucher\ benefit|with\ the\ shuttlecock\ voucher\ benefits|our\ shuttlecock\ voucher\ benefit\ for\ staff|our\ shuttlecock\ voucher\ benefits\ for\ staff|our\ shuttlecock\ voucher\ benefit\ for\ employees|our\ shuttlecock\ voucher\ benefit\ for\ team|your\ shuttlecock\ voucher\ benefit\ for\ staff|shuttlecock\ voucher\ benefits\ provided|shuttlecock\ voucher\ benefit\ provided\ for\ staff|weekly\ shuttlecock\ voucher\ benefit\ program|weekly\ shuttlecock\ voucher\ benefits\ program|weekly\ shuttlecock\ voucher\ benefit\ plan|daily\ shuttlecock\ voucher\ benefit\ program|shuttlecock\ voucher\ benefit\ for\ part\-timers|shuttlecock\ voucher\ benefits\ for\ part\-timers|shuttlecock\ voucher\ benefit\ for\ part\-time\ staff|shuttlecock\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ shuttlecock\ voucher\ benefit|complimentary\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ for\ vendors|shuttlecock\ voucher\ benefits\ for\ vendors|shuttlecock\ voucher\ benefit\ onsite|shuttlecock\ voucher\ benefits\ onsite|shuttlecock\ voucher\ benefit\ on\-site|shuttlecock\ voucher\ benefit\ for\ seasonal\ staff|shuttlecock\ voucher\ benefits\ for\ seasonal\ staff|shuttlecock\ voucher\ benefit\ for\ temporary\ staff|shuttlecock\ voucher\ benefits\ for\ temporary\ staff|shuttlecock\ voucher\ benefit\ for\ contract\ staff|shuttlecock\ voucher\ benefits\ for\ contract\ staff|shuttlecock\ voucher\ benefits\ for\ on\-site\ staff|shuttlecock\ voucher\ benefits\ for\ on\-site\ employees|shuttlecock\ voucher\ benefits\ for\ hybrid\ staff|shuttlecock\ voucher\ benefits\ for\ hybrid\ employees|shuttlecock\ voucher\ benefit\ for\ hybrid\ team|shuttlecock\ voucher\ benefits\ for\ hybrid\ team|shuttlecock\ voucher\ benefits\ for\ remote\ workers|shuttlecock\ voucher\ benefit\ for\ on\-site\ team|shuttlecock\ voucher\ benefits\ for\ on\-site\ team|shuttlecock\ voucher\ benefit\ for\ on\-site\ workers|shuttlecock\ voucher\ benefits\ for\ on\-site\ workers|shuttlecock\ voucher\ benefit\ included\ for\ everyone|shuttlecock\ voucher\ benefits\ included\ for\ everyone|shuttlecock\ voucher\ benefit\ \(free\)|shuttlecock\ voucher\ benefits\ \(free\)|shuttlecock\ voucher\ benefit\ for\ seasonal\ employees|shuttlecock\ voucher\ benefit\ for\ temporary\ employees|seasonal\ shuttlecock\ voucher\ benefit|temporary\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\ for\ seasonal\ workers|shuttlecock\ voucher\ benefits\ for\ seasonal\ workers|shuttlecock\ voucher\ benefit\ for\ contract\ workers|shuttlecock\ voucher\ benefits\ for\ contract\ workers|shuttlecock\ voucher\ benefit\ for\ hybrid\ workers|shuttlecock\ voucher\ benefits\ for\ hybrid\ workers|shuttlecock\ voucher\ benefit\ for\ all\ workers|shuttlecock\ voucher\ benefits\ for\ all\ workers|shuttlecock\ voucher\ benefit\ options|shuttlecock\ voucher\ benefits\ options|shuttlecock\ voucher\ benefit\ option|shuttlecock\ voucher\ benefit\ for\ volunteers|shuttlecock\ voucher\ benefits\ for\ volunteers|shuttlecock\ voucher\ benefits\?|shuttlecock\ voucher\ benefits:|shuttlecock\ voucher\ benefits\.|shuttlecock\ voucher\ benefits!|shuttlecock\ voucher\ benefits\)|shuttlecock\ voucher\ benefit\ included\ for\ all|employees\ shuttlecock\ voucher\ benefit|employees\ shuttlecock\ voucher\ benefits|a\ shuttlecock\ voucher\ benefit\ for\ employees|a\ shuttlecock\ voucher\ benefit\ for\ staff|the\ shuttlecock\ voucher\ benefit\ for\ employees|the\ shuttlecock\ voucher\ benefit\ for\ staff|shuttlecock\ voucher\ benefit\ for\ the\ whole\ team|shuttlecock\ voucher\ benefits\ for\ the\ whole\ team|shuttlecock\ voucher\ benefit\ for\ everybody|shuttlecock\ voucher\ benefits\ for\ everybody|paid\ shuttlecock\ voucher\ benefit|paid\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ reimbursement|shuttlecock\ voucher\ benefits\ reimbursement|shuttlecock\ voucher\ benefit\ for\ new\ staff|shuttlecock\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ shuttlecock\ voucher\ benefit|includes\ generous\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\ for\ new\ employees|shuttlecock\ voucher\ benefits\ for\ new\ employees|shuttlecock\ voucher\ benefit\ for\ all|shuttlecock\ voucher\ benefits\ for\ all|shuttlecock\ voucher\ benefit\ for\ the\ staff|shuttlecock\ voucher\ benefits\ for\ the\ staff|shuttlecock\ voucher\ benefit\ for\ the\ employees|shuttlecock\ voucher\ benefits\ for\ the\ employees|shuttlecock\ voucher\ benefit\ for\ people|shuttlecock\ voucher\ benefits\ for\ people|shuttlecock\ voucher\ benefit\ for\ the\ office|shuttlecock\ voucher\ benefits\ for\ the\ office|offers\ shuttlecock\ voucher\ benefit|offers\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ at\ no\ cost|shuttlecock\ voucher\ benefits\ at\ no\ cost|shuttlecock\ voucher\ benefit\ annually|shuttlecock\ voucher\ benefits\ annually|shuttlecock\ voucher\ benefit\ yearly|shuttlecock\ voucher\ benefits\ yearly|shuttlecock\ voucher\ benefit\ for\ staff\ members|shuttlecock\ voucher\ benefits\ for\ staff\ members|shuttlecock\ voucher\ benefit\ of\ \$75|shuttlecock\ voucher\ benefit\ of\ \$150|shuttlecock\ voucher\ benefit\ of\ \$1000|yearly\ shuttlecock\ voucher\ benefit|yearly\ shuttlecock\ voucher\ benefits|we\ offer\ a\ shuttlecock\ voucher\ benefit|we\ offer\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\ applies|shuttlecock\ voucher\ benefits\ apply|shuttlecock\ voucher\ benefit\ eligibility|shuttlecock\ voucher\ benefits\ eligibility|shuttlecock\ voucher\ benefit\ for\ freelancers|shuttlecock\ voucher\ benefits\ for\ freelancers|shuttlecock\ voucher\ benefit\ for\ gig\ workers|shuttlecock\ voucher\ benefit\ for\ shift\ workers|shuttlecock\ voucher\ benefit\ for\ night\ staff|shuttlecock\ voucher\ benefit\ for\ weekend\ staff|shuttlecock\ voucher\ benefit\ for\ hourly\ staff|shuttlecock\ voucher\ benefit\ for\ managers|shuttlecock\ voucher\ benefit\ for\ directors|shuttlecock\ voucher\ benefit\ for\ drivers|shuttlecock\ voucher\ benefit\ for\ nurses|shuttlecock\ voucher\ benefit\ for\ trainees|shuttlecock\ voucher\ benefit\ for\ part\-time\ workers|shuttlecock\ voucher\ benefits\ for\ part\-time\ workers|shuttlecock\ voucher\ benefit\ for\ full\-time\ workers|shuttlecock\ voucher\ benefits\ for\ full\-time\ workers|shuttlecock\ voucher\ benefit\ for\ our\ contractors|shuttlecock\ voucher\ benefits\ for\ our\ contractors|shuttlecock\ voucher\ benefit\ of\ \$250|shuttlecock\ voucher\ benefit\ of\ \$300|shuttlecock\ voucher\ benefit\ worth\ \$100|shuttlecock\ voucher\ benefit\ worth\ \$500|shuttlecock\ voucher\ benefit\ up\ to\ \$100|shuttlecock\ voucher\ benefits\ up\ to\ \$100|shuttlecock\ voucher\ benefit\ \(monthly\)|shuttlecock\ voucher\ benefits\ \(monthly\)|shuttlecock\ voucher\ benefit\ \(remote\)|shuttlecock\ voucher\ benefit\ \(for\ employees\)|shuttlecock\ voucher\ benefits\ for\ everyone|shuttlecock\ voucher\ benefit\ subsidy|shuttlecock\ voucher\ benefit\ discount|shuttlecock\ voucher\ benefit\ voucher|subsidized\ shuttlecock\ voucher\ benefit|subsidized\ shuttlecock\ voucher\ benefits|company\ shuttlecock\ voucher\ benefit|company\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ –\ program|shuttlecock\ voucher\ benefit\ –\ included|shuttlecock\ voucher\ benefit!!|shuttlecock\ voucher\ benefits!!|shuttlecock\ voucher\ benefit!\?|shuttlecock\ voucher\ benefit\ for\ students|shuttlecock\ voucher\ benefits\ for\ students|shuttlecock\ voucher\ benefit\ for\ learners|shuttlecock\ voucher\ benefits\ for\ learners|shuttlecock\ voucher\ benefit\ for\ pupils|shuttlecock\ voucher\ benefit\ for\ teachers|shuttlecock\ voucher\ benefit\ for\ parents|shuttlecock\ voucher\ benefit\ for\ graduates|shuttlecock\ voucher\ benefit\ for\ alumni|shuttlecock\ voucher\ benefit\ for\ a\ student|student\ shuttlecock\ voucher\ benefit|student\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ credit|shuttlecock\ voucher\ benefits\ credit|shuttlecock\ voucher\ benefit\ credits|shuttlecock\ voucher\ benefit\ worth\ \$250|shuttlecock\ voucher\ benefits\ worth\ \$250|shuttlecock\ voucher\ benefit\ worth\ \$50|shuttlecock\ voucher\ benefit\ worth\ \$200|shuttlecock\ voucher\ benefit\ worth\ \$75|shuttlecock\ voucher\ benefit\ worth\ \$150|shuttlecock\ voucher\ benefit\ of\ \$500|shuttlecock\ voucher\ benefits\ of\ \$500|shuttlecock\ voucher\ benefit\ up\ to\ \$250|shuttlecock\ voucher\ benefits\ up\ to\ \$250|shuttlecock\ voucher\ benefit\ allowance|shuttlecock\ voucher\ benefits\ allowance|shuttlecock\ voucher\ benefit\ cashback|shuttlecock\ voucher\ benefit\ rebate|shuttlecock\ voucher\ benefit\ refund|shuttlecock\ voucher\ benefit\-programs|shuttlecock\ voucher\ benefits\-programs|shuttlecock\ voucher\ benefit\-plans|shuttlecock\ voucher\ benefit\-packages|shuttlecock\ voucher\ benefit–program|shuttlecock\ voucher\ benefit–programs|shuttlecock\ voucher\ benefit–plan|shuttlecock\ voucher\ benefit–plans|shuttlecock\ voucher\ benefit–package|shuttlecock\ voucher\ benefit–packages|shuttlecock\ voucher\ benefits–program|shuttlecock\ voucher\ benefits–programs|shuttlecock\ voucher\ benefit—program|shuttlecock\ voucher\ benefit—programs|shuttlecock\ voucher\ benefit—plan|shuttlecock\ voucher\ benefit—package|shuttlecock\ voucher\ benefit\ \(staff\)|shuttlecock\ voucher\ benefits\ \(staff\)|shuttlecock\ voucher\ benefit\ \(employees\)|shuttlecock\ voucher\ benefit\ \(team\)|shuttlecock\ voucher\ benefit\ \(all\ staff\)|shuttlecock\ voucher\ benefit\ \(everyone\)|shuttlecock\ voucher\ benefit\ \(for\ staff\)|no\ shuttlecock\ voucher\ benefit|no\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ policy|shuttlecock\ voucher\ benefits\ policy|shuttlecock\ voucher\ benefit\ policies|shuttlecock\ voucher\ benefit\ for\ colleagues|shuttlecock\ voucher\ benefits\ for\ colleagues|shuttlecock\ voucher\ benefit\ for\ teammates|shuttlecock\ voucher\ benefits\ for\ teammates|shuttlecock\ voucher\ benefit\ for\ personnel|shuttlecock\ voucher\ benefits\ for\ personnel|shuttlecock\ voucher\ benefits–plan|shuttlecock\ voucher\ benefits–plans|shuttlecock\ voucher\ benefits–package|shuttlecock\ voucher\ benefits–packages|shuttlecock\ voucher\ benefits—program|shuttlecock\ voucher\ benefits—programs|shuttlecock\ voucher\ benefits—plan|shuttlecock\ voucher\ benefits—plans|shuttlecock\ voucher\ benefits—package|shuttlecock\ voucher\ benefits—packages|shuttlecock\ voucher\ benefit—plans|shuttlecock\ voucher\ benefit—packages|shuttlecock\ voucher\ benefit\-perk|shuttlecock\ voucher\ benefit\-perks|shuttlecock\ voucher\ benefits\-perk|shuttlecock\ voucher\ benefit\-scheme|shuttlecock\ voucher\ benefit\-schemes|shuttlecock\ voucher\ benefit\-option|shuttlecock\ voucher\ benefit\-options|shuttlecock\ voucher\ benefit\-policy|shuttlecock\ voucher\ benefit\-policies|shuttlecock\ voucher\ benefit\-entitlement|shuttlecock\ voucher\ benefit\-reimbursement|shuttlecock\ voucher\ benefit\-stipend|shuttlecock\ voucher\ benefit\-allowance|a\ shuttlecock\ voucher\ benefit\ plan|a\ shuttlecock\ voucher\ benefit\ plans|a\ shuttlecock\ voucher\ benefit\ package|a\ shuttlecock\ voucher\ benefit\ packages|a\ shuttlecock\ voucher\ benefits\ plan|a\ shuttlecock\ voucher\ benefits\ package|a\ shuttlecock\ voucher\ benefit\ perk|a\ shuttlecock\ voucher\ benefit\ scheme|a\ shuttlecock\ voucher\ benefit\ policy|the\ shuttlecock\ voucher\ benefit\ plan|the\ shuttlecock\ voucher\ benefit\ package|the\ shuttlecock\ voucher\ benefits\ plan|the\ shuttlecock\ voucher\ benefits\ package|the\ shuttlecock\ voucher\ benefit\ perk|the\ shuttlecock\ voucher\ benefit\ scheme|shuttlecock\ voucher\ benefit\ today|shuttlecock\ voucher\ benefits\ today|shuttlecock\ voucher\ benefit\ now|shuttlecock\ voucher\ benefits\ now|shuttlecock\ voucher\ benefit\ plan\ today|shuttlecock\ voucher\ benefit\ program\ today|shuttlecock\ voucher\ benefit\ of\ \$400|shuttlecock\ voucher\ benefits\ of\ \$400|shuttlecock\ voucher\ benefit\ worth\ \$400|shuttlecock\ voucher\ benefits\ worth\ \$400|shuttlecock\ voucher\ benefit\ up\ to\ \$400|shuttlecock\ voucher\ benefits\ up\ to\ \$400|shuttlecock\ voucher\ benefit\ of\ \$600|shuttlecock\ voucher\ benefits\ of\ \$600|shuttlecock\ voucher\ benefit\ worth\ \$600|shuttlecock\ voucher\ benefits\ worth\ \$600|shuttlecock\ voucher\ benefit\ up\ to\ \$600|shuttlecock\ voucher\ benefits\ up\ to\ \$600|shuttlecock\ voucher\ benefit\ of\ \$800|shuttlecock\ voucher\ benefits\ of\ \$800|shuttlecock\ voucher\ benefit\ worth\ \$800|shuttlecock\ voucher\ benefits\ worth\ \$800|shuttlecock\ voucher\ benefit\ up\ to\ \$800|shuttlecock\ voucher\ benefits\ up\ to\ \$800|shuttlecock\ voucher\ benefit\ for\ dads|shuttlecock\ voucher\ benefits\ for\ dads|shuttlecock\ voucher\ benefit\ for\ fathers|shuttlecock\ voucher\ benefits\ for\ fathers|shuttlecock\ voucher\ benefits\ for\ parents|shuttlecock\ voucher\ benefit\ for\ crew|shuttlecock\ voucher\ benefits\ for\ crew|shuttlecock\ voucher\ benefit\ for\ aides|shuttlecock\ voucher\ benefits\ for\ aides|shuttlecock\ voucher\ benefit\ for\ temps|shuttlecock\ voucher\ benefits\ for\ temps|shuttlecock\ voucher\ benefit\ for\ helpers|shuttlecock\ voucher\ benefits\ for\ helpers|shuttlecock\ voucher\ benefit\ for\ apprentices|shuttlecock\ voucher\ benefits\ for\ apprentices|shuttlecock\ voucher\ benefit\ for\ applicants|shuttlecock\ voucher\ benefits\ for\ applicants|shuttlecock\ voucher\ benefit\ for\ candidates|shuttlecock\ voucher\ benefits\ for\ candidates|shuttlecock\ voucher\ benefit\ for\ executives|shuttlecock\ voucher\ benefits\ for\ executives|shuttlecock\ voucher\ benefit\ bonus|shuttlecock\ voucher\ benefits\ bonus|shuttlecock\ voucher\ benefit\ grant|shuttlecock\ voucher\ benefits\ grant|shuttlecock\ voucher\ benefit\ points|shuttlecock\ voucher\ benefits\ points|shuttlecock\ voucher\ benefit\ reward|shuttlecock\ voucher\ benefits\ reward|shuttlecock\ voucher\ benefit\ coverage|shuttlecock\ voucher\ benefits\ coverage|shuttlecock\ voucher\ benefit\ fund|shuttlecock\ voucher\ benefits\ fund|shuttlecock\ voucher\ benefit\ support|shuttlecock\ voucher\ benefits\ support|additional\ shuttlecock\ voucher\ benefit|additional\ shuttlecock\ voucher\ benefits|extra\ shuttlecock\ voucher\ benefit|extra\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ \$400|shuttlecock\ voucher\ benefits\ \$400|shuttlecock\ voucher\ benefit\ \$600|shuttlecock\ voucher\ benefits\ \$600|shuttlecock\ voucher\ benefit\ \$800|shuttlecock\ voucher\ benefits\ \$800|shuttlecock\ voucher\ benefit\ \$900|shuttlecock\ voucher\ benefits\ \$900|shuttlecock\ voucher\ benefit\ of\ \$900|shuttlecock\ voucher\ benefits\ of\ \$900|shuttlecock\ voucher\ benefit\ worth\ \$900|shuttlecock\ voucher\ benefits\ worth\ \$900|shuttlecock\ voucher\ benefit\ up\ to\ \$900|shuttlecock\ voucher\ benefits\ up\ to\ \$900|shuttlecock\ voucher\ benefit\ for\ moms|shuttlecock\ voucher\ benefits\ for\ moms|shuttlecock\ voucher\ benefit\ for\ mothers|shuttlecock\ voucher\ benefits\ for\ mothers|shuttlecock\ voucher\ benefit\ for\ kids|shuttlecock\ voucher\ benefits\ for\ kids|shuttlecock\ voucher\ benefit\ for\ children|shuttlecock\ voucher\ benefits\ for\ children|shuttlecock\ voucher\ benefit\ for\ seniors|shuttlecock\ voucher\ benefits\ for\ seniors|shuttlecock\ voucher\ benefit\ for\ retirees|shuttlecock\ voucher\ benefits\ for\ retirees|shuttlecock\ voucher\ benefit\ for\ veterans|shuttlecock\ voucher\ benefits\ for\ veterans|shuttlecock\ voucher\ benefit\ for\ spouses|shuttlecock\ voucher\ benefits\ for\ spouses|shuttlecock\ voucher\ benefit\ for\ partners|shuttlecock\ voucher\ benefits\ for\ partners|shuttlecock\ voucher\ benefit\ for\ families|shuttlecock\ voucher\ benefits\ for\ families|shuttlecock\ voucher\ benefit\ for\ dependents|shuttlecock\ voucher\ benefits\ for\ dependents|shuttlecock\ voucher\ benefit\ card|shuttlecock\ voucher\ benefits\ card|shuttlecock\ voucher\ benefit\ pass|shuttlecock\ voucher\ benefits\ pass|shuttlecock\ voucher\ benefit\ access|shuttlecock\ voucher\ benefits\ access|shuttlecock\ voucher\ benefit\ entry|shuttlecock\ voucher\ benefits\ entry|shuttlecock\ voucher\ benefit\ \$1000|shuttlecock\ voucher\ benefits\ \$1000|shuttlecock\ voucher\ benefit\ worth\ \$1000|shuttlecock\ voucher\ benefits\ worth\ \$1000|shuttlecock\ voucher\ benefit\ up\ to\ \$1000|shuttlecock\ voucher\ benefits\ up\ to\ \$1000|shuttlecock\ voucher\ benefit\ \$125|shuttlecock\ voucher\ benefits\ \$125|shuttlecock\ voucher\ benefit\ \$175|shuttlecock\ voucher\ benefits\ \$175|shuttlecock\ voucher\ benefit\ for\ grandparents|shuttlecock\ voucher\ benefits\ for\ grandparents|shuttlecock\ voucher\ benefit\ for\ toddlers|shuttlecock\ voucher\ benefits\ for\ toddlers|shuttlecock\ voucher\ benefit\ for\ infants|shuttlecock\ voucher\ benefits\ for\ infants|shuttlecock\ voucher\ benefit\ for\ babies|shuttlecock\ voucher\ benefits\ for\ babies|shuttlecock\ voucher\ benefit\ for\ teens|shuttlecock\ voucher\ benefits\ for\ teens|shuttlecock\ voucher\ benefit\ for\ teenagers|shuttlecock\ voucher\ benefits\ for\ teenagers|shuttlecock\ voucher\ benefit\ for\ adults|shuttlecock\ voucher\ benefits\ for\ adults|shuttlecock\ voucher\ benefit\ for\ women|shuttlecock\ voucher\ benefits\ for\ women|shuttlecock\ voucher\ benefit\ for\ men|shuttlecock\ voucher\ benefits\ for\ men|shuttlecock\ voucher\ benefit\ for\ girls|shuttlecock\ voucher\ benefits\ for\ girls|shuttlecock\ voucher\ benefit\ for\ boys|shuttlecock\ voucher\ benefits\ for\ boys|shuttlecock\ voucher\ benefit\ ticket|shuttlecock\ voucher\ benefits\ ticket|shuttlecock\ voucher\ benefits\ voucher|shuttlecock\ voucher\ benefit\ membership|shuttlecock\ voucher\ benefits\ membership|shuttlecock\ voucher\ benefit\ subscription|shuttlecock\ voucher\ benefits\ subscription|shuttlecock\ voucher\ benefit\ \$1500|shuttlecock\ voucher\ benefits\ \$1500|shuttlecock\ voucher\ benefit\ worth\ \$1500|shuttlecock\ voucher\ benefits\ worth\ \$1500|shuttlecock\ voucher\ benefit\ up\ to\ \$1500|shuttlecock\ voucher\ benefits\ up\ to\ \$1500|shuttlecock\ voucher\ benefit\ \$225|shuttlecock\ voucher\ benefits\ \$225|shuttlecock\ voucher\ benefit\ \$275|shuttlecock\ voucher\ benefits\ \$275|shuttlecock\ voucher\ benefit\ is\ included|shuttlecock\ voucher\ benefits\ are\ included|shuttlecock\ voucher\ benefit\ is\ provided|shuttlecock\ voucher\ benefits\ are\ provided|shuttlecock\ voucher\ benefit\ \-\ included|shuttlecock\ voucher\ benefits\ \-\ included|shuttlecock\ voucher\ benefit\ \-\ provided|shuttlecock\ voucher\ benefits\ \-\ provided|a\ monthly\ shuttlecock\ voucher\ benefit|a\ monthly\ shuttlecock\ voucher\ benefits|the\ monthly\ shuttlecock\ voucher\ benefit|shuttlecock\ voucher\ benefit\ per\ month|shuttlecock\ voucher\ benefits\ per\ month|shuttlecock\ voucher\ benefit\ per\ year|shuttlecock\ voucher\ benefits\ per\ year|shuttlecock\ voucher\ benefit\ \(worth\ \$100\)|shuttlecock\ voucher\ benefits\ \(worth\ \$100\)|shuttlecock\ voucher\ benefit\ \&\ more|shuttlecock\ voucher\ benefits\ \&\ more|shuttlecock\ voucher\ benefit\ from\ day\ one|shuttlecock\ voucher\ benefits\ from\ day\ one|shuttlecock\ voucher\ benefit\ for\ every\ employee|shuttlecock\ voucher\ benefits\ for\ every\ employee|shuttlecock\ voucher\ benefit\ for\ each\ employee|shuttlecock\ voucher\ benefits\ for\ each\ employee|shuttlecock\ voucher\ benefit\ for\ every\ worker|shuttlecock\ voucher\ benefits\ for\ every\ worker|shuttlecock\ voucher\ benefit\ for\ each\ worker|shuttlecock\ voucher\ benefits\ for\ each\ worker|shuttlecock\ voucher\ benefit\ for\ employee|shuttlecock\ voucher\ benefits\ for\ employee|shuttlecock\ voucher\ benefit\ for\ worker|shuttlecock\ voucher\ benefits\ for\ worker|shuttlecock\ voucher\ benefit\ for\ all\ the\ staff|shuttlecock\ voucher\ benefits\ for\ all\ the\ staff|shuttlecock\ voucher\ benefit\ for\ all\ the\ employees|shuttlecock\ voucher\ benefits\ for\ all\ the\ employees|shuttlecock\ voucher\ benefit\ perks|shuttlecock\ voucher\ benefits\ perks|shuttlecock\ voucher\ benefit\ weekly|shuttlecock\ voucher\ benefits\ weekly|shuttlecock\ voucher\ benefit\ \$700|shuttlecock\ voucher\ benefits\ \$700|shuttlecock\ voucher\ benefit\ \$500|shuttlecock\ voucher\ benefits\ \$500|shuttlecock\ voucher\ benefit\ worth\ \$950|shuttlecock\ voucher\ benefits\ worth\ \$950|shuttlecock\ voucher\ benefit\ worth\ \$700|shuttlecock\ voucher\ benefits\ worth\ \$700|shuttlecock\ voucher\ benefit\ up\ to\ \$700|shuttlecock\ voucher\ benefits\ up\ to\ \$700|shuttlecock\ voucher\ benefit\ for\ sons|shuttlecock\ voucher\ benefits\ for\ sons|shuttlecock\ voucher\ benefit\ for\ daughters|shuttlecock\ voucher\ benefits\ for\ daughters|shuttlecock\ voucher\ benefit\ for\ siblings|shuttlecock\ voucher\ benefits\ for\ siblings|shuttlecock\ voucher\ benefit\ for\ brothers|shuttlecock\ voucher\ benefits\ for\ brothers|shuttlecock\ voucher\ benefit\ for\ sisters|shuttlecock\ voucher\ benefits\ for\ sisters|shuttlecock\ voucher\ benefit\ for\ husbands|shuttlecock\ voucher\ benefits\ for\ husbands|shuttlecock\ voucher\ benefit\ for\ wives|shuttlecock\ voucher\ benefits\ for\ wives|shuttlecock\ voucher\ benefit\ for\ grandchildren|shuttlecock\ voucher\ benefits\ for\ grandchildren|shuttlecock\ voucher\ benefit\ for\ nieces|shuttlecock\ voucher\ benefits\ for\ nieces|shuttlecock\ voucher\ benefit\ for\ nephews|shuttlecock\ voucher\ benefits\ for\ nephews|shuttlecock\ voucher\ benefit\ for\ uncles|shuttlecock\ voucher\ benefits\ for\ uncles|shuttlecock\ voucher\ benefit\ for\ aunts|shuttlecock\ voucher\ benefits\ for\ aunts|shuttlecock\ voucher\ benefit\ for\ cousins|shuttlecock\ voucher\ benefits\ for\ cousins|shuttlecock\ voucher\ benefit\ wallet|shuttlecock\ voucher\ benefits\ wallet|shuttlecock\ voucher\ benefit\ gift|shuttlecock\ voucher\ benefits\ gift|shuttlecock\ voucher\ benefit\ coupon|shuttlecock\ voucher\ benefits\ coupon|shuttlecock\ voucher\ benefit\ deal|shuttlecock\ voucher\ benefits\ deal|shuttlecock\ voucher\ benefit\ credit\ card|shuttlecock\ voucher\ benefits\ credit\ card|shuttlecock\ voucher\ benefit\ gift\ card|shuttlecock\ voucher\ benefits\ gift\ card|shuttlecock\ voucher\ benefit\ \$2000|shuttlecock\ voucher\ benefits\ \$2000|shuttlecock\ voucher\ benefit\ worth\ \$2000|shuttlecock\ voucher\ benefits\ worth\ \$2000|shuttlecock\ voucher\ benefit\ up\ to\ \$2000|shuttlecock\ voucher\ benefits\ up\ to\ \$2000|shuttlecock\ voucher\ benefit\ \$325|shuttlecock\ voucher\ benefits\ \$325|shuttlecock\ voucher\ benefit\ \$375|shuttlecock\ voucher\ benefits\ \$375|shuttlecock\ voucher\ benefit…|shuttlecock\ voucher\ benefits…|shuttlecock\ voucher\ benefit\ …|shuttlecock\ voucher\ benefits\ …|shuttlecock\ voucher\ benefit\-|shuttlecock\ voucher\ benefits\-|shuttlecock\ voucher\ benefit\ \-|shuttlecock\ voucher\ benefits\ \-|shuttlecock\ voucher\ benefit–|shuttlecock\ voucher\ benefits–|shuttlecock\ voucher\ benefit—|shuttlecock\ voucher\ benefits—|shuttlecock\ voucher\ benefit\ wallet\ for\ employees|shuttlecock\ voucher\ benefits\ wallet\ for\ employees|shuttlecock\ voucher\ benefit\ wallet\ for\ staff|shuttlecock\ voucher\ benefits\ wallet\ for\ staff|shuttlecock\ voucher\ benefit\ for\ in\-laws|shuttlecock\ voucher\ benefits\ for\ in\-laws|shuttlecock\ voucher\ benefit\ for\ stepchildren|shuttlecock\ voucher\ benefits\ for\ stepchildren|shuttlecock\ voucher\ benefit\ for\ stepkids|shuttlecock\ voucher\ benefits\ for\ stepkids|shuttlecock\ voucher\ benefit\ for\ foster\ children|shuttlecock\ voucher\ benefits\ for\ foster\ children|shuttlecock\ voucher\ benefit\ for\ adopted\ children|shuttlecock\ voucher\ benefits\ for\ adopted\ children|shuttlecock\ voucher\ benefit\ for\ godchildren|shuttlecock\ voucher\ benefits\ for\ godchildren|shuttlecock\ voucher\ benefit\ for\ grandsons|shuttlecock\ voucher\ benefits\ for\ grandsons|shuttlecock\ voucher\ benefit\ for\ granddaughters|shuttlecock\ voucher\ benefits\ for\ granddaughters|shuttlecock\ voucher\ benefit\ for\ great\-grandchildren|shuttlecock\ voucher\ benefits\ for\ great\-grandchildren|shuttlecock\ voucher\ benefit\ for\ parents\-in\-law|shuttlecock\ voucher\ benefits\ for\ parents\-in\-law|shuttlecock\ voucher\ benefit\ for\ mothers\-in\-law|shuttlecock\ voucher\ benefits\ for\ mothers\-in\-law|shuttlecock\ voucher\ benefit\ for\ fathers\-in\-law|shuttlecock\ voucher\ benefits\ for\ fathers\-in\-law|shuttlecock\ voucher\ benefit\ for\ sisters\-in\-law|shuttlecock\ voucher\ benefits\ for\ sisters\-in\-law|shuttlecock\ voucher\ benefit\ for\ brothers\-in\-law|shuttlecock\ voucher\ benefits\ for\ brothers\-in\-law|shuttlecock\ voucher\ benefit\ check|shuttlecock\ voucher\ benefits\ check|shuttlecock\ voucher\ benefit\ payout|shuttlecock\ voucher\ benefits\ payout|shuttlecock\ voucher\ benefit\ app|shuttlecock\ voucher\ benefits\ app|shuttlecock\ voucher\ benefit\ portal|shuttlecock\ voucher\ benefits\ portal|shuttlecock\ voucher\ benefit\ account|shuttlecock\ voucher\ benefits\ account|shuttlecock\ voucher\ benefit\ balance|shuttlecock\ voucher\ benefits\ balance|shuttlecock\ voucher\ benefit\ \$2500|shuttlecock\ voucher\ benefits\ \$2500|shuttlecock\ voucher\ benefit\ worth\ \$2500|shuttlecock\ voucher\ benefits\ worth\ \$2500|shuttlecock\ voucher\ benefit\ up\ to\ \$2500|shuttlecock\ voucher\ benefits\ up\ to\ \$2500|shuttlecock\ voucher\ benefit\ \$100|shuttlecock\ voucher\ benefits\ \$100|shuttlecock\ voucher\ benefit\ \$425|shuttlecock\ voucher\ benefits\ \$425|shuttlecock\ voucher\ benefit\ \$475|shuttlecock\ voucher\ benefits\ \$475|shuttlecock\ voucher\ benefit\ each\ month|shuttlecock\ voucher\ benefits\ each\ month|shuttlecock\ voucher\ benefit\ every\ month|shuttlecock\ voucher\ benefits\ every\ month|shuttlecock\ voucher\ benefit\ each\ year|shuttlecock\ voucher\ benefits\ each\ year|shuttlecock\ voucher\ benefit\ every\ year|shuttlecock\ voucher\ benefits\ every\ year|shuttlecock\ voucher\ benefit\ each\ week|shuttlecock\ voucher\ benefits\ each\ week|shuttlecock\ voucher\ benefit\ every\ week|shuttlecock\ voucher\ benefits\ every\ week|shuttlecock\ voucher\ benefit\ each\ day|shuttlecock\ voucher\ benefits\ each\ day|shuttlecock\ voucher\ benefit\ every\ day|shuttlecock\ voucher\ benefits\ every\ day|shuttlecock\ voucher\ benefit\ per\ week|shuttlecock\ voucher\ benefits\ per\ week|shuttlecock\ voucher\ benefit\ per\ day|shuttlecock\ voucher\ benefits\ per\ day|shuttlecock\ voucher\ benefit;|shuttlecock\ voucher\ benefits;|shuttlecock\ voucher\ benefit,|shuttlecock\ voucher\ benefits,|shuttlecock\ voucher\ benefit\ check\ for\ employees|shuttlecock\ voucher\ benefits\ check\ for\ employees|shuttlecock\ voucher\ benefit\ account\ for\ staff|shuttlecock\ voucher\ benefits\ account\ for\ staff|free\ shuttlecock\ voucher\ benefits\ for\ all\ staff|free\ shuttlecock\ voucher\ benefit\ for\ all\ employees|free\ shuttlecock\ voucher\ benefits\ for\ all\ employees|free\ shuttlecock\ voucher\ benefits\ for\ team|free\ shuttlecock\ voucher\ benefit\ for\ volunteers|free\ shuttlecock\ voucher\ benefits\ for\ volunteers|free\ shuttlecock\ voucher\ benefit\ for\ workers|free\ shuttlecock\ voucher\ benefits\ for\ workers|free\ shuttlecock\ voucher\ benefit\ for\ everyone|free\ shuttlecock\ voucher\ benefits\ for\ everyone|free\ shuttlecock\ voucher\ benefit\ for\ team\ members|free\ shuttlecock\ voucher\ benefits\ for\ team\ members|free\ shuttlecock\ voucher\ benefit\ for\ colleagues|free\ shuttlecock\ voucher\ benefits\ for\ colleagues|includes\ shuttlecock\ voucher\ benefit\ for\ staff|includes\ shuttlecock\ voucher\ benefits\ for\ staff|includes\ shuttlecock\ voucher\ benefit\ for\ employees|includes\ shuttlecock\ voucher\ benefits\ for\ employees|includes\ shuttlecock\ voucher\ benefit\ for\ all\ staff|includes\ shuttlecock\ voucher\ benefits\ for\ all\ staff|includes\ shuttlecock\ voucher\ benefit\ for\ all\ employees|includes\ shuttlecock\ voucher\ benefits\ for\ all\ employees|includes\ shuttlecock\ voucher\ benefit\ for\ team|includes\ shuttlecock\ voucher\ benefits\ for\ team|includes\ shuttlecock\ voucher\ benefit\ for\ volunteers|includes\ shuttlecock\ voucher\ benefits\ for\ volunteers|includes\ shuttlecock\ voucher\ benefit\ for\ workers|includes\ shuttlecock\ voucher\ benefits\ for\ workers|includes\ shuttlecock\ voucher\ benefit\ for\ everyone|includes\ shuttlecock\ voucher\ benefits\ for\ everyone|includes\ shuttlecock\ voucher\ benefit\ for\ team\ members|includes\ shuttlecock\ voucher\ benefits\ for\ team\ members|includes\ shuttlecock\ voucher\ benefit\ for\ colleagues|includes\ shuttlecock\ voucher\ benefits\ for\ colleagues|with\ shuttlecock\ voucher\ benefit\ for\ staff|with\ shuttlecock\ voucher\ benefits\ for\ staff|with\ shuttlecock\ voucher\ benefit\ for\ employees|with\ shuttlecock\ voucher\ benefits\ for\ employees|with\ shuttlecock\ voucher\ benefit\ for\ all\ staff|with\ shuttlecock\ voucher\ benefits\ for\ all\ staff|with\ shuttlecock\ voucher\ benefit\ for\ all\ employees|with\ shuttlecock\ voucher\ benefits\ for\ all\ employees|with\ shuttlecock\ voucher\ benefit\ for\ team|with\ shuttlecock\ voucher\ benefits\ for\ team|with\ shuttlecock\ voucher\ benefit\ for\ volunteers|with\ shuttlecock\ voucher\ benefits\ for\ volunteers|with\ shuttlecock\ voucher\ benefit\ for\ workers|with\ shuttlecock\ voucher\ benefits\ for\ workers|with\ shuttlecock\ voucher\ benefit\ for\ everyone|with\ shuttlecock\ voucher\ benefits\ for\ everyone|with\ shuttlecock\ voucher\ benefit\ for\ team\ members|with\ shuttlecock\ voucher\ benefits\ for\ team\ members|with\ shuttlecock\ voucher\ benefit\ for\ colleagues|with\ shuttlecock\ voucher\ benefits\ for\ colleagues|our\ shuttlecock\ voucher\ benefits\ for\ employees|our\ shuttlecock\ voucher\ benefit\ for\ all\ staff|our\ shuttlecock\ voucher\ benefits\ for\ all\ staff|our\ shuttlecock\ voucher\ benefit\ for\ all\ employees|our\ shuttlecock\ voucher\ benefits\ for\ all\ employees|our\ shuttlecock\ voucher\ benefits\ for\ team|our\ shuttlecock\ voucher\ benefit\ for\ volunteers|our\ shuttlecock\ voucher\ benefits\ for\ volunteers|our\ shuttlecock\ voucher\ benefit\ for\ workers|our\ shuttlecock\ voucher\ benefits\ for\ workers|our\ shuttlecock\ voucher\ benefit\ for\ everyone|our\ shuttlecock\ voucher\ benefits\ for\ everyone|our\ shuttlecock\ voucher\ benefit\ for\ team\ members|our\ shuttlecock\ voucher\ benefits\ for\ team\ members|our\ shuttlecock\ voucher\ benefit\ for\ colleagues|our\ shuttlecock\ voucher\ benefits\ for\ colleagues|your\ shuttlecock\ voucher\ benefits\ for\ staff|your\ shuttlecock\ voucher\ benefit\ for\ employees|your\ shuttlecock\ voucher\ benefits\ for\ employees|your\ shuttlecock\ voucher\ benefit\ for\ all\ staff|your\ shuttlecock\ voucher\ benefits\ for\ all\ staff|your\ shuttlecock\ voucher\ benefit\ for\ all\ employees|your\ shuttlecock\ voucher\ benefits\ for\ all\ employees|your\ shuttlecock\ voucher\ benefit\ for\ team|your\ shuttlecock\ voucher\ benefits\ for\ team|your\ shuttlecock\ voucher\ benefit\ for\ volunteers|your\ shuttlecock\ voucher\ benefits\ for\ volunteers|your\ shuttlecock\ voucher\ benefit\ for\ workers|your\ shuttlecock\ voucher\ benefits\ for\ workers|your\ shuttlecock\ voucher\ benefit\ for\ everyone|your\ shuttlecock\ voucher\ benefits\ for\ everyone|your\ shuttlecock\ voucher\ benefit\ for\ team\ members|your\ shuttlecock\ voucher\ benefits\ for\ team\ members|your\ shuttlecock\ voucher\ benefit\ for\ colleagues|your\ shuttlecock\ voucher\ benefits\ for\ colleagues|shuttlecock\ voucher\ benefit\ for\ widows|shuttlecock\ voucher\ benefits\ for\ widows|shuttlecock\ voucher\ benefit\ for\ widowers|shuttlecock\ voucher\ benefits\ for\ widowers|shuttlecock\ voucher\ benefit\ for\ orphans|shuttlecock\ voucher\ benefits\ for\ orphans|shuttlecock\ voucher\ benefit\ for\ foster\ parents|shuttlecock\ voucher\ benefits\ for\ foster\ parents|shuttlecock\ voucher\ benefit\ for\ single\ parents|shuttlecock\ voucher\ benefits\ for\ single\ parents|shuttlecock\ voucher\ benefit\ for\ new\ parents|shuttlecock\ voucher\ benefits\ for\ new\ parents|shuttlecock\ voucher\ benefit\ for\ expecting\ mothers|shuttlecock\ voucher\ benefits\ for\ expecting\ mothers|shuttlecock\ voucher\ benefit\ for\ pregnant\ women|shuttlecock\ voucher\ benefits\ for\ pregnant\ women|shuttlecock\ voucher\ benefit\ helpline|shuttlecock\ voucher\ benefits\ helpline|shuttlecock\ voucher\ benefit\ hotline|shuttlecock\ voucher\ benefits\ hotline|shuttlecock\ voucher\ benefit\ center|shuttlecock\ voucher\ benefits\ center|shuttlecock\ voucher\ benefit\ centre|shuttlecock\ voucher\ benefits\ centre|shuttlecock\ voucher\ benefit\ office|shuttlecock\ voucher\ benefits\ office|shuttlecock\ voucher\ benefit\ desk|shuttlecock\ voucher\ benefits\ desk|shuttlecock\ voucher\ benefit\ line|shuttlecock\ voucher\ benefits\ line|shuttlecock\ voucher\ benefit\ \$3000|shuttlecock\ voucher\ benefits\ \$3000|shuttlecock\ voucher\ benefit\ worth\ \$3000|shuttlecock\ voucher\ benefits\ worth\ \$3000|shuttlecock\ voucher\ benefit\ up\ to\ \$3000|shuttlecock\ voucher\ benefits\ up\ to\ \$3000|shuttlecock\ voucher\ benefit\ \$525|shuttlecock\ voucher\ benefits\ \$525|shuttlecock\ voucher\ benefit\ \$575|shuttlecock\ voucher\ benefits\ \$575|shuttlecock\ voucher\ benefit\ twice\ a\ month|shuttlecock\ voucher\ benefits\ twice\ a\ month|shuttlecock\ voucher\ benefit\ twice\ a\ year|shuttlecock\ voucher\ benefits\ twice\ a\ year|shuttlecock\ voucher\ benefit\ once\ a\ month|shuttlecock\ voucher\ benefits\ once\ a\ month|shuttlecock\ voucher\ benefit\ once\ a\ year|shuttlecock\ voucher\ benefits\ once\ a\ year|shuttlecock\ voucher\ benefit\.\.|shuttlecock\ voucher\ benefits\.\.|free\ shuttlecock\-voucher\ benefit|free\ shuttlecock\-voucher\ benefits|includes\ shuttlecock\-voucher\ benefit|includes\ shuttlecock\-voucher\ benefits|with\ shuttlecock\-voucher\ benefit|with\ shuttlecock\-voucher\ benefits|our\ shuttlecock\-voucher\ benefit|our\ shuttlecock\-voucher\ benefits|your\ shuttlecock\-voucher\ benefit|your\ shuttlecock\-voucher\ benefits|a\ shuttlecock\-voucher\ benefits|the\ shuttlecock\-voucher\ benefit|monthly\ shuttlecock\-voucher\ benefit|monthly\ shuttlecock\-voucher\ benefits|annual\ shuttlecock\-voucher\ benefit|annual\ shuttlecock\-voucher\ benefits|generous\ shuttlecock\-voucher\ benefit|generous\ shuttlecock\-voucher\ benefits|paid\ shuttlecock\-voucher\ benefit|paid\ shuttlecock\-voucher\ benefits|shuttlecock\-voucher\ benefits\ for\ employees|shuttlecock\-voucher\ benefits\ for\ all\ staff|shuttlecock\-voucher\ benefits\ for\ all\ employees|shuttlecock\-voucher\ benefits\ for\ team|shuttlecock\-voucher\ benefit\ for\ volunteers|shuttlecock\-voucher\ benefits\ for\ volunteers|shuttlecock\-voucher\ benefit\ for\ workers|shuttlecock\-voucher\ benefits\ for\ workers|shuttlecock\-voucher\ benefit\ for\ everyone|shuttlecock\-voucher\ benefits\ for\ everyone|shuttlecock\-voucher\ benefit\ for\ team\ members|shuttlecock\-voucher\ benefits\ for\ team\ members|shuttlecock\-voucher\ benefit\ for\ colleagues|shuttlecock\-voucher\ benefits\ for\ colleagues|shuttlecock\-voucher\ benefit\ for\ contractors|shuttlecock\-voucher\ benefits\ for\ contractors|shuttlecock\-voucher\ benefit\ for\ interns|shuttlecock\-voucher\ benefits\ for\ interns|shuttlecock\-voucher\ benefit\ package|shuttlecock\-voucher\ benefits\ package|shuttlecock\-voucher\ benefit\ scheme|shuttlecock\-voucher\ benefits\ scheme|shuttlecock\-voucher\ benefit\ policy|shuttlecock\-voucher\ benefits\ policy|shuttlecock\-voucher\ benefit\ perk|shuttlecock\-voucher\ benefits\ perk|shuttlecock\-voucher\ benefit\ options|shuttlecock\-voucher\ benefits\ options|shuttlecock\ voucher\ benefit\ \$3500|shuttlecock\ voucher\ benefits\ \$3500|shuttlecock\ voucher\ benefit\ worth\ \$3500|shuttlecock\ voucher\ benefits\ worth\ \$3500|shuttlecock\ voucher\ benefit\ up\ to\ \$3500|shuttlecock\ voucher\ benefits\ up\ to\ \$3500|shuttlecock\ voucher\ benefit\ \$625|shuttlecock\ voucher\ benefits\ \$625|shuttlecock\ voucher\ benefit\ \$675|shuttlecock\ voucher\ benefits\ \$675|shuttlecock\ voucher\ benefit\ for\ stepparents|shuttlecock\ voucher\ benefits\ for\ stepparents|shuttlecock\ voucher\ benefit\ for\ stepmothers|shuttlecock\ voucher\ benefits\ for\ stepmothers|shuttlecock\ voucher\ benefit\ for\ stepfathers|shuttlecock\ voucher\ benefits\ for\ stepfathers|shuttlecock\ voucher\ benefit\ for\ godparents|shuttlecock\ voucher\ benefits\ for\ godparents|shuttlecock\ voucher\ benefit\ for\ godmothers|shuttlecock\ voucher\ benefits\ for\ godmothers|shuttlecock\ voucher\ benefit\ for\ godfathers|shuttlecock\ voucher\ benefits\ for\ godfathers|shuttlecock\ voucher\ benefit\ for\ boyfriends|shuttlecock\ voucher\ benefits\ for\ boyfriends|shuttlecock\ voucher\ benefit\ for\ girlfriends|shuttlecock\ voucher\ benefits\ for\ girlfriends|shuttlecock\ voucher\ benefit\ marketplace|shuttlecock\ voucher\ benefits\ marketplace|shuttlecock\ voucher\ benefit\ store|shuttlecock\ voucher\ benefits\ store|shuttlecock\ voucher\ benefit\ shop|shuttlecock\ voucher\ benefits\ shop|shuttlecock\ voucher\ benefit\ catalog|shuttlecock\ voucher\ benefits\ catalog|shuttlecock\ voucher\ benefit\ catalogue|shuttlecock\ voucher\ benefits\ catalogue|shuttlecock\ voucher\ benefit\ directory|shuttlecock\ voucher\ benefits\ directory|shuttlecock\ voucher\ benefit\ guide|shuttlecock\ voucher\ benefits\ guide|shuttlecock\ voucher\ benefit\ handbook|shuttlecock\ voucher\ benefits\ handbook|shuttlecock\ voucher\ benefit\ every\ other\ month|shuttlecock\ voucher\ benefits\ every\ other\ month|shuttlecock\ voucher\ benefit\ every\ other\ year|shuttlecock\ voucher\ benefits\ every\ other\ year|shuttlecock\ voucher\ benefit\ every\ other\ week|shuttlecock\ voucher\ benefits\ every\ other\ week|shuttlecock\ voucher\ benefit\ twice\ weekly|shuttlecock\ voucher\ benefits\ twice\ weekly|shuttlecock\ voucher\ benefit\ twice\ monthly|shuttlecock\ voucher\ benefits\ twice\ monthly|shuttlecock\ voucher\ benefit\ twice\ yearly|shuttlecock\ voucher\ benefits\ twice\ yearly|shuttlecock\ voucher\ benefit\ once\ weekly|shuttlecock\ voucher\ benefits\ once\ weekly|shuttlecock\ voucher\ benefits\.\.\.|"shuttlecock\ voucher\ benefit"|"shuttlecock\ voucher\ benefits"|'shuttlecock\ voucher\ benefit'|'shuttlecock\ voucher\ benefits'|“shuttlecock\ voucher\ benefit”|“shuttlecock\ voucher\ benefits”|‘shuttlecock\ voucher\ benefit’|‘shuttlecock\ voucher\ benefits’|\[shuttlecock\ voucher\ benefit\]|\[shuttlecock\ voucher\ benefits\]|\{shuttlecock\ voucher\ benefit\}|\{shuttlecock\ voucher\ benefits\}|«shuttlecock\ voucher\ benefit»|«shuttlecock\ voucher\ benefits»|\(shuttlecock\ voucher\ benefit|\(shuttlecock\ voucher\ benefits|\[shuttlecock\ voucher\ benefit|\[shuttlecock\ voucher\ benefits|shuttlecock​\ voucher\ benefit|shuttlecock​\ voucher\ benefits|shuttlecock\ voucher\ bene​fit|shuttlecock\ voucher\ bene​fits|shuttlecock‌\ voucher\ benefit|shuttlecock‌\ voucher\ benefits|shuttlecock\ voucher\ bene‌fit|shuttlecock\ voucher\ bene‌fits|shuttlecock‍\ voucher\ benefit|shuttlecock‍\ voucher\ benefits|shuttlecock\ voucher\ bene‍fit|shuttlecock\ voucher\ bene‍fits|shuttlecock­\ voucher\ benefit|shuttlecock­\ voucher\ benefits|shuttlecock\ voucher\ bene­fit|shuttlecock\ voucher\ bene­fits|shuttlecock⁠\ voucher\ benefit|shuttlecock⁠\ voucher\ benefits|shuttlecock\ voucher\ bene⁠fit|shuttlecock\ voucher\ bene⁠fits|shuttlecock﻿\ voucher\ benefit|shuttlecock﻿\ voucher\ benefits|shuttlecock\ voucher\ bene﻿fit|shuttlecock\ voucher\ bene﻿fits|shuttlecock\ voucher\ benefit\ \&\ perks|shuttlecock\ voucher\ benefits\ \&\ perks|shuttlecock\ voucher\ benefit\ \+\ perks|shuttlecock\ voucher\ benefits\ \+\ perks|shuttlecock\ voucher\ benefit\ \&\ benefits|shuttlecock\ voucher\ benefits\ \&\ benefits|shuttlecock\ voucher\ benefit\ \+\ benefits|shuttlecock\ voucher\ benefits\ \+\ benefits|shuttlecock\ voucher\ benefit\ \&\ extras|shuttlecock\ voucher\ benefits\ \&\ extras|shuttlecock\ voucher\ benefit\ \+\ extras|shuttlecock\ voucher\ benefits\ \+\ extras|plus\ shuttlecock\ voucher\ benefit|plus\ shuttlecock\ voucher\ benefits|plus\ shuttlecock\ voucher\ benefit\ program|plus\ shuttlecock\ voucher\ benefits\ program|also\ shuttlecock\ voucher\ benefit|also\ shuttlecock\ voucher\ benefits|also\ shuttlecock\ voucher\ benefit\ program|also\ shuttlecock\ voucher\ benefits\ program|our\ shuttlecock\ voucher\ benefit\ scheme|our\ shuttlecock\ voucher\ benefits\ scheme|our\ shuttlecock\ voucher\ benefit\ perk|our\ shuttlecock\ voucher\ benefits\ perk|your\ shuttlecock\ voucher\ benefits\ program|your\ shuttlecock\ voucher\ benefits\ plan|your\ shuttlecock\ voucher\ benefit\ package|your\ shuttlecock\ voucher\ benefits\ package|your\ shuttlecock\ voucher\ benefit\ scheme|your\ shuttlecock\ voucher\ benefits\ scheme|your\ shuttlecock\ voucher\ benefit\ perk|your\ shuttlecock\ voucher\ benefits\ perk|the\ shuttlecock\ voucher\ benefits\ program|the\ shuttlecock\ voucher\ benefits\ scheme|the\ shuttlecock\ voucher\ benefits\ perk|a\ shuttlecock\ voucher\ benefits\ scheme|a\ shuttlecock\ voucher\ benefits\ perk|free\ shuttlecock\ voucher\ benefit\ package|free\ shuttlecock\ voucher\ benefits\ package|free\ shuttlecock\ voucher\ benefit\ scheme|free\ shuttlecock\ voucher\ benefits\ scheme|free\ shuttlecock\ voucher\ benefit\ perk|free\ shuttlecock\ voucher\ benefits\ perk|staff\ shuttlecock\ voucher\ benefits\ program|staff\ shuttlecock\ voucher\ benefit\ plan|staff\ shuttlecock\ voucher\ benefits\ plan|staff\ shuttlecock\ voucher\ benefit\ package|staff\ shuttlecock\ voucher\ benefits\ package|staff\ shuttlecock\ voucher\ benefit\ scheme|staff\ shuttlecock\ voucher\ benefits\ scheme|staff\ shuttlecock\ voucher\ benefit\ perk|staff\ shuttlecock\ voucher\ benefits\ perk|employee\ shuttlecock\ voucher\ benefits\ plan|employee\ shuttlecock\ voucher\ benefit\ package|employee\ shuttlecock\ voucher\ benefits\ package|employee\ shuttlecock\ voucher\ benefit\ scheme|employee\ shuttlecock\ voucher\ benefits\ scheme|employee\ shuttlecock\ voucher\ benefit\ perk|employee\ shuttlecock\ voucher\ benefits\ perk|monthly\ shuttlecock\ voucher\ benefit\ scheme|monthly\ shuttlecock\ voucher\ benefits\ scheme|monthly\ shuttlecock\ voucher\ benefit\ perk|monthly\ shuttlecock\ voucher\ benefits\ perk|annual\ shuttlecock\ voucher\ benefits\ program|annual\ shuttlecock\ voucher\ benefits\ plan|annual\ shuttlecock\ voucher\ benefits\ package|annual\ shuttlecock\ voucher\ benefit\ scheme|annual\ shuttlecock\ voucher\ benefits\ scheme|annual\ shuttlecock\ voucher\ benefit\ perk|annual\ shuttlecock\ voucher\ benefits\ perk|generous\ shuttlecock\ voucher\ benefits\ plan|generous\ shuttlecock\ voucher\ benefits\ package|generous\ shuttlecock\ voucher\ benefit\ scheme|generous\ shuttlecock\ voucher\ benefits\ scheme|generous\ shuttlecock\ voucher\ benefit\ perk|generous\ shuttlecock\ voucher\ benefits\ perk|paid\ shuttlecock\ voucher\ benefit\ program|paid\ shuttlecock\ voucher\ benefits\ program|paid\ shuttlecock\ voucher\ benefit\ plan|paid\ shuttlecock\ voucher\ benefits\ plan|paid\ shuttlecock\ voucher\ benefit\ package|paid\ shuttlecock\ voucher\ benefits\ package|paid\ shuttlecock\ voucher\ benefit\ scheme|paid\ shuttlecock\ voucher\ benefits\ scheme|paid\ shuttlecock\ voucher\ benefit\ perk|paid\ shuttlecock\ voucher\ benefits\ perk|includes\ shuttlecock\ voucher\ benefit\ program|includes\ shuttlecock\ voucher\ benefits\ program|includes\ shuttlecock\ voucher\ benefit\ plan|includes\ shuttlecock\ voucher\ benefits\ plan|includes\ shuttlecock\ voucher\ benefit\ package|includes\ shuttlecock\ voucher\ benefits\ package|includes\ shuttlecock\ voucher\ benefit\ scheme|includes\ shuttlecock\ voucher\ benefits\ scheme|includes\ shuttlecock\ voucher\ benefit\ perk|includes\ shuttlecock\ voucher\ benefits\ perk|with\ shuttlecock\ voucher\ benefit\ program|with\ shuttlecock\ voucher\ benefits\ program|with\ shuttlecock\ voucher\ benefit\ plan|with\ shuttlecock\ voucher\ benefits\ plan|with\ shuttlecock\ voucher\ benefit\ package|with\ shuttlecock\ voucher\ benefits\ package|with\ shuttlecock\ voucher\ benefit\ scheme|with\ shuttlecock\ voucher\ benefits\ scheme|with\ shuttlecock\ voucher\ benefit\ perk|with\ shuttlecock\ voucher\ benefits\ perk|shuttlecock\ voucher\ benefit\ for\ fiances|shuttlecock\ voucher\ benefits\ for\ fiances|shuttlecock\ voucher\ benefit\ for\ fiancees|shuttlecock\ voucher\ benefits\ for\ fiancees|shuttlecock\ voucher\ benefit\ for\ roommates|shuttlecock\ voucher\ benefits\ for\ roommates|shuttlecock\ voucher\ benefit\ for\ housemates|shuttlecock\ voucher\ benefits\ for\ housemates|shuttlecock\ voucher\ benefit\ for\ neighbors|shuttlecock\ voucher\ benefits\ for\ neighbors|shuttlecock\ voucher\ benefit\ for\ neighbours|shuttlecock\ voucher\ benefits\ for\ neighbours|shuttlecock\ voucher\ benefit\ for\ guests|shuttlecock\ voucher\ benefits\ for\ guests|shuttlecock\ voucher\ benefit\ for\ visitors|shuttlecock\ voucher\ benefits\ for\ visitors|shuttlecock\ voucher\ benefit\ lounge|shuttlecock\ voucher\ benefits\ lounge|shuttlecock\ voucher\ benefit\ room|shuttlecock\ voucher\ benefits\ room|shuttlecock\ voucher\ benefit\ space|shuttlecock\ voucher\ benefits\ space|shuttlecock\ voucher\ benefit\ area|shuttlecock\ voucher\ benefits\ area|shuttlecock\ voucher\ benefit\ zone|shuttlecock\ voucher\ benefits\ zone|shuttlecock\ voucher\ benefit\ corner|shuttlecock\ voucher\ benefits\ corner|shuttlecock\ voucher\ benefit\ hub|shuttlecock\ voucher\ benefits\ hub|shuttlecock\ voucher\ benefit\ club|shuttlecock\ voucher\ benefits\ club|shuttlecock\ voucher\ benefit\ \$4000|shuttlecock\ voucher\ benefits\ \$4000|shuttlecock\ voucher\ benefit\ worth\ \$4000|shuttlecock\ voucher\ benefits\ worth\ \$4000|shuttlecock\ voucher\ benefit\ up\ to\ \$4000|shuttlecock\ voucher\ benefits\ up\ to\ \$4000|shuttlecock\ voucher\ benefit\ \$725|shuttlecock\ voucher\ benefits\ \$725|shuttlecock\ voucher\ benefit\ \$775|shuttlecock\ voucher\ benefits\ \$775|shuttlecock\ voucher\ benefit\ every\ fortnight|shuttlecock\ voucher\ benefits\ every\ fortnight|shuttlecock\ voucher\ benefit\ fortnightly|shuttlecock\ voucher\ benefits\ fortnightly|shuttlecock\ voucher\ benefit\ biweekly|shuttlecock\ voucher\ benefits\ biweekly|shuttlecock\ voucher\ benefit\ every\ two\ weeks|shuttlecock\ voucher\ benefits\ every\ two\ weeks|shuttlecock\ voucher\ benefit\ every\ two\ months|shuttlecock\ voucher\ benefits\ every\ two\ months|shuttlecock\ voucher\ benefit\~|shuttlecock\ voucher\ benefits\~|shuttlecock\ voucher\ benefit\*|shuttlecock\ voucher\ benefits\*|shuttlecock\ voucher\ benefit\ for\ landlords|shuttlecock\ voucher\ benefits\ for\ landlords|shuttlecock\ voucher\ benefit\ for\ landladies|shuttlecock\ voucher\ benefits\ for\ landladies|shuttlecock\ voucher\ benefit\ for\ tenants|shuttlecock\ voucher\ benefits\ for\ tenants|shuttlecock\ voucher\ benefit\ for\ renters|shuttlecock\ voucher\ benefits\ for\ renters|shuttlecock\ voucher\ benefit\ for\ homeowners|shuttlecock\ voucher\ benefits\ for\ homeowners|shuttlecock\ voucher\ benefit\ for\ residents|shuttlecock\ voucher\ benefits\ for\ residents|shuttlecock\ voucher\ benefit\ for\ occupants|shuttlecock\ voucher\ benefits\ for\ occupants|shuttlecock\ voucher\ benefit\ for\ dwellers|shuttlecock\ voucher\ benefits\ for\ dwellers|shuttlecock\ voucher\ benefit\ for\ lodgers|shuttlecock\ voucher\ benefits\ for\ lodgers|shuttlecock\ voucher\ benefit\ for\ boarders|shuttlecock\ voucher\ benefits\ for\ boarders|shuttlecock\ voucher\ benefit\ arena|shuttlecock\ voucher\ benefits\ arena|shuttlecock\ voucher\ benefit\ stadium|shuttlecock\ voucher\ benefits\ stadium|shuttlecock\ voucher\ benefit\ venue|shuttlecock\ voucher\ benefits\ venue|shuttlecock\ voucher\ benefit\ campus|shuttlecock\ voucher\ benefits\ campus|shuttlecock\ voucher\ benefit\ facility|shuttlecock\ voucher\ benefits\ facility|shuttlecock\ voucher\ benefit\ complex|shuttlecock\ voucher\ benefits\ complex|shuttlecock\ voucher\ benefit\ pavilion|shuttlecock\ voucher\ benefits\ pavilion|shuttlecock\ voucher\ benefit\ terrace|shuttlecock\ voucher\ benefits\ terrace|shuttlecock\ voucher\ benefit\ balcony|shuttlecock\ voucher\ benefits\ balcony|shuttlecock\ voucher\ benefit\ deck|shuttlecock\ voucher\ benefits\ deck|shuttlecock\ voucher\ benefit\ patio|shuttlecock\ voucher\ benefits\ patio|shuttlecock\ voucher\ benefit\ \$4500|shuttlecock\ voucher\ benefits\ \$4500|shuttlecock\ voucher\ benefit\ worth\ \$4500|shuttlecock\ voucher\ benefits\ worth\ \$4500|shuttlecock\ voucher\ benefit\ up\ to\ \$4500|shuttlecock\ voucher\ benefits\ up\ to\ \$4500|shuttlecock\ voucher\ benefit\ \$825|shuttlecock\ voucher\ benefits\ \$825|shuttlecock\ voucher\ benefit\ \$875|shuttlecock\ voucher\ benefits\ \$875|shuttlecock\ voucher\ benefit\ each\ quarter|shuttlecock\ voucher\ benefits\ each\ quarter|shuttlecock\ voucher\ benefit\ per\ quarter|shuttlecock\ voucher\ benefits\ per\ quarter|shuttlecock\ voucher\ benefit\ every\ semester|shuttlecock\ voucher\ benefits\ every\ semester|shuttlecock\ voucher\ benefit\ each\ semester|shuttlecock\ voucher\ benefits\ each\ semester|shuttlecock\ voucher\ benefit\ per\ semester|shuttlecock\ voucher\ benefits\ per\ semester|shuttlecock\ voucher\ benefit\ every\ trimester|shuttlecock\ voucher\ benefits\ every\ trimester|shuttlecock\ voucher\ benefit\^|shuttlecock\ voucher\ benefits\^|shuttlecock\ voucher\ benefit\#|shuttlecock\ voucher\ benefits\#|shuttlecock\ voucher\ benefit@|shuttlecock\ voucher\ benefits@|•shuttlecock\ voucher\ benefit|•shuttlecock\ voucher\ benefits|\*\ shuttlecock\ voucher\ benefit|\*\ shuttlecock\ voucher\ benefits|>\ shuttlecock\ voucher\ benefit|>\ shuttlecock\ voucher\ benefits|—\ shuttlecock\ voucher\ benefit|—\ shuttlecock\ voucher\ benefits|–\ shuttlecock\ voucher\ benefit|–\ shuttlecock\ voucher\ benefits|enjoy\ shuttlecock\ voucher\ benefit|enjoy\ shuttlecock\ voucher\ benefits|enjoy\ shuttlecock\ voucher\ benefit\ program|enjoy\ shuttlecock\ voucher\ benefits\ program|get\ shuttlecock\ voucher\ benefit|get\ shuttlecock\ voucher\ benefits|get\ shuttlecock\ voucher\ benefit\ program|get\ shuttlecock\ voucher\ benefits\ program|receive\ shuttlecock\ voucher\ benefit|receive\ shuttlecock\ voucher\ benefits|receive\ shuttlecock\ voucher\ benefit\ program|receive\ shuttlecock\ voucher\ benefits\ program|offering\ shuttlecock\ voucher\ benefit|offering\ shuttlecock\ voucher\ benefits|offering\ shuttlecock\ voucher\ benefit\ program|offering\ shuttlecock\ voucher\ benefits\ program|providing\ shuttlecock\ voucher\ benefit|providing\ shuttlecock\ voucher\ benefits|providing\ shuttlecock\ voucher\ benefit\ program|providing\ shuttlecock\ voucher\ benefits\ program|featuring\ shuttlecock\ voucher\ benefit|featuring\ shuttlecock\ voucher\ benefits|featuring\ shuttlecock\ voucher\ benefit\ program|featuring\ shuttlecock\ voucher\ benefits\ program|shuttlecock\ voucher\ benefit\ \&\ rewards|shuttlecock\ voucher\ benefits\ \&\ rewards|shuttlecock\ voucher\ benefit\ \+\ rewards|shuttlecock\ voucher\ benefits\ \+\ rewards|shuttlecock\ voucher\ benefit\ \&\ savings|shuttlecock\ voucher\ benefits\ \&\ savings|shuttlecock\ voucher\ benefit\ \+\ savings|shuttlecock\ voucher\ benefits\ \+\ savings|shuttlecock\ voucher\ benefit\ \&\ discounts|shuttlecock\ voucher\ benefits\ \&\ discounts|shuttlecock\ voucher\ benefit\ \+\ discounts|shuttlecock\ voucher\ benefits\ \+\ discounts|‹shuttlecock\ voucher\ benefit›|‹shuttlecock\ voucher\ benefits›|„shuttlecock\ voucher\ benefit“|„shuttlecock\ voucher\ benefits“|〈shuttlecock\ voucher\ benefit〉|〈shuttlecock\ voucher\ benefits〉|​shuttlecock\ voucher\ benefit|​shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit​|shuttlecock\ voucher\ benefits​|⁠shuttlecock\ voucher\ benefit|⁠shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit⁠|shuttlecock\ voucher\ benefits⁠|﻿shuttlecock\ voucher\ benefit|﻿shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit﻿|shuttlecock\ voucher\ benefits﻿|great\ shuttlecock\ voucher\ benefit|great\ shuttlecock\ voucher\ benefits|great\ shuttlecock\ voucher\ benefit\ program|discounted\ shuttlecock\ voucher\ benefit|discounted\ shuttlecock\ voucher\ benefits|discounted\ shuttlecock\ voucher\ benefit\ program|employer\-paid\ shuttlecock\ voucher\ benefit|employer\-paid\ shuttlecock\ voucher\ benefits|employer\-paid\ shuttlecock\ voucher\ benefit\ program|company\-paid\ shuttlecock\ voucher\ benefit|company\-paid\ shuttlecock\ voucher\ benefits|company\-paid\ shuttlecock\ voucher\ benefit\ program|exclusive\ shuttlecock\ voucher\ benefit|exclusive\ shuttlecock\ voucher\ benefits|exclusive\ shuttlecock\ voucher\ benefit\ program|premium\ shuttlecock\ voucher\ benefit|premium\ shuttlecock\ voucher\ benefits|premium\ shuttlecock\ voucher\ benefit\ program|shuttlecock\ voucher\ benefit\ after\ probation|shuttlecock\ voucher\ benefits\ after\ probation|shuttlecock\ voucher\ benefit\ for\ part\-time\ employees|shuttlecock\ voucher\ benefits\ for\ part\-time\ employees|shuttlecock\ voucher\ benefit\ for\ full\-time\ employees|shuttlecock\ voucher\ benefits\ for\ full\-time\ employees|shuttlecock\ voucher\ benefit\?\?|shuttlecock\ voucher\ benefits\?\?|shuttlecock\ voucher\ benefits!\?|shuttlecock\ voucher\ benefit\ for\ customers|shuttlecock\ voucher\ benefits\ for\ customers|shuttlecock\ voucher\ benefit\ for\ clients|shuttlecock\ voucher\ benefits\ for\ clients|shuttlecock\ voucher\ benefits\ for\ members|shuttlecock\ voucher\ benefit\ for\ subscribers|shuttlecock\ voucher\ benefits\ for\ subscribers|shuttlecock\ voucher\ benefit\ for\ patrons|shuttlecock\ voucher\ benefits\ for\ patrons|shuttlecock\ voucher\ benefit\ for\ shoppers|shuttlecock\ voucher\ benefits\ for\ shoppers|shuttlecock\ voucher\ benefit\ for\ buyers|shuttlecock\ voucher\ benefits\ for\ buyers|shuttlecock\ voucher\ benefit\ for\ users|shuttlecock\ voucher\ benefits\ for\ users|shuttlecock\ voucher\ benefit\ studio|shuttlecock\ voucher\ benefits\ studio|shuttlecock\ voucher\ benefit\ gymnasium|shuttlecock\ voucher\ benefits\ gymnasium|shuttlecock\ voucher\ benefit\ courtyard|shuttlecock\ voucher\ benefits\ courtyard|shuttlecock\ voucher\ benefit\ garden|shuttlecock\ voucher\ benefits\ garden|shuttlecock\ voucher\ benefit\ rooftop|shuttlecock\ voucher\ benefits\ rooftop|shuttlecock\ voucher\ benefit\ clubhouse|shuttlecock\ voucher\ benefits\ clubhouse|shuttlecock\ voucher\ benefit\ lodge|shuttlecock\ voucher\ benefits\ lodge|shuttlecock\ voucher\ benefit\ resort|shuttlecock\ voucher\ benefits\ resort|shuttlecock\ voucher\ benefit\ \$5000|shuttlecock\ voucher\ benefits\ \$5000|shuttlecock\ voucher\ benefit\ worth\ \$5000|shuttlecock\ voucher\ benefits\ worth\ \$5000|shuttlecock\ voucher\ benefit\ up\ to\ \$5000|shuttlecock\ voucher\ benefits\ up\ to\ \$5000|shuttlecock\ voucher\ benefit\ \$925|shuttlecock\ voucher\ benefits\ \$925|shuttlecock\ voucher\ benefit\ \$975|shuttlecock\ voucher\ benefits\ \$975|shuttlecock\ voucher\ benefit\ per\ annum|shuttlecock\ voucher\ benefits\ per\ annum|shuttlecock\ voucher\ benefit\ each\ trimester|shuttlecock\ voucher\ benefits\ each\ trimester|shuttlecock\ voucher\ benefit\ per\ trimester|shuttlecock\ voucher\ benefits\ per\ trimester|shuttlecock\ voucher\ benefit\ every\ academic\ year|shuttlecock\ voucher\ benefits\ every\ academic\ year|shuttlecock\ voucher\ benefit\ each\ academic\ year|shuttlecock\ voucher\ benefits\ each\ academic\ year|claim\ shuttlecock\ voucher\ benefit|claim\ shuttlecock\ voucher\ benefits|redeem\ shuttlecock\ voucher\ benefit|redeem\ shuttlecock\ voucher\ benefits|unlock\ shuttlecock\ voucher\ benefit|unlock\ shuttlecock\ voucher\ benefits|access\ shuttlecock\ voucher\ benefit|access\ shuttlecock\ voucher\ benefits|explore\ shuttlecock\ voucher\ benefit|explore\ shuttlecock\ voucher\ benefits|discover\ shuttlecock\ voucher\ benefit|discover\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ \&\ bonuses|shuttlecock\ voucher\ benefits\ \&\ bonuses|shuttlecock\ voucher\ benefit\ \+\ bonuses|shuttlecock\ voucher\ benefits\ \+\ bonuses|shuttlecock\ voucher\ benefit\ \&\ offers|shuttlecock\ voucher\ benefits\ \&\ offers|shuttlecock\ voucher\ benefit\ \+\ offers|shuttlecock\ voucher\ benefits\ \+\ offers|shuttlecock\ voucher\ benefit\ \&\ deals|shuttlecock\ voucher\ benefits\ \&\ deals|shuttlecock\ voucher\ benefit\ \+\ deals|shuttlecock\ voucher\ benefits\ \+\ deals|《shuttlecock\ voucher\ benefit》|《shuttlecock\ voucher\ benefits》|「shuttlecock\ voucher\ benefit」|「shuttlecock\ voucher\ benefits」|【shuttlecock\ voucher\ benefit】|【shuttlecock\ voucher\ benefits】|shuttlecock\ voucher\ benefit%|shuttlecock\ voucher\ benefits%|amazing\ shuttlecock\ voucher\ benefit|amazing\ shuttlecock\ voucher\ benefits|amazing\ shuttlecock\ voucher\ benefit\ program|wonderful\ shuttlecock\ voucher\ benefit|wonderful\ shuttlecock\ voucher\ benefits|wonderful\ shuttlecock\ voucher\ benefit\ program|outstanding\ shuttlecock\ voucher\ benefit|outstanding\ shuttlecock\ voucher\ benefits|outstanding\ shuttlecock\ voucher\ benefit\ program|exceptional\ shuttlecock\ voucher\ benefit|exceptional\ shuttlecock\ voucher\ benefits|exceptional\ shuttlecock\ voucher\ benefit\ program|special\ shuttlecock\ voucher\ benefit|special\ shuttlecock\ voucher\ benefits|special\ shuttlecock\ voucher\ benefit\ program|unique\ shuttlecock\ voucher\ benefit|unique\ shuttlecock\ voucher\ benefits|unique\ shuttlecock\ voucher\ benefit\ program|\$200\ shuttlecock\ voucher\ benefit|\$200\ shuttlecock\ voucher\ benefits|\$500\ shuttlecock\ voucher\ benefit|\$500\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ up\ to\ \$500|shuttlecock\ voucher\ benefits\ up\ to\ \$500|shuttlecock\ voucher\ benefit\ on\ fridays|shuttlecock\ voucher\ benefits\ on\ fridays|shuttlecock\ voucher\ benefit\ on\ weekends|shuttlecock\ voucher\ benefits\ on\ weekends|shuttlecock\ voucher\ benefit\ every\ friday|shuttlecock\ voucher\ benefit\ each\ friday|shuttlecock\ voucher\ benefit\ for\ athletes|shuttlecock\ voucher\ benefits\ for\ athletes|shuttlecock\ voucher\ benefit\ for\ players|shuttlecock\ voucher\ benefits\ for\ players|shuttlecock\ voucher\ benefit\ for\ coaches|shuttlecock\ voucher\ benefits\ for\ coaches|shuttlecock\ voucher\ benefit\ for\ referees|shuttlecock\ voucher\ benefits\ for\ referees|shuttlecock\ voucher\ benefit\ for\ spectators|shuttlecock\ voucher\ benefits\ for\ spectators|shuttlecock\ voucher\ benefit\ for\ fans|shuttlecock\ voucher\ benefits\ for\ fans|shuttlecock\ voucher\ benefit\ for\ supporters|shuttlecock\ voucher\ benefits\ for\ supporters|shuttlecock\ voucher\ benefit\ field|shuttlecock\ voucher\ benefits\ field|shuttlecock\ voucher\ benefit\ court|shuttlecock\ voucher\ benefits\ court|shuttlecock\ voucher\ benefit\ pitch|shuttlecock\ voucher\ benefits\ pitch|shuttlecock\ voucher\ benefit\ rink|shuttlecock\ voucher\ benefits\ rink|shuttlecock\ voucher\ benefit\ pool|shuttlecock\ voucher\ benefits\ pool|shuttlecock\ voucher\ benefit\ track|shuttlecock\ voucher\ benefits\ track|shuttlecock\ voucher\ benefit\ trail|shuttlecock\ voucher\ benefits\ trail|shuttlecock\ voucher\ benefit\ beach|shuttlecock\ voucher\ benefits\ beach|shuttlecock\ voucher\ benefit\ \$5500|shuttlecock\ voucher\ benefits\ \$5500|shuttlecock\ voucher\ benefit\ worth\ \$5500|shuttlecock\ voucher\ benefits\ worth\ \$5500|shuttlecock\ voucher\ benefit\ up\ to\ \$5500|shuttlecock\ voucher\ benefits\ up\ to\ \$5500|shuttlecock\ voucher\ benefit\ \$1025|shuttlecock\ voucher\ benefits\ \$1025|shuttlecock\ voucher\ benefit\ \$1075|shuttlecock\ voucher\ benefits\ \$1075|shuttlecock\ voucher\ benefit\ each\ season|shuttlecock\ voucher\ benefits\ each\ season|shuttlecock\ voucher\ benefit\ per\ season|shuttlecock\ voucher\ benefits\ per\ season|shuttlecock\ voucher\ benefit\ every\ term|shuttlecock\ voucher\ benefits\ every\ term|shuttlecock\ voucher\ benefit\ each\ term|shuttlecock\ voucher\ benefits\ each\ term|shuttlecock\ voucher\ benefit\ per\ term|shuttlecock\ voucher\ benefits\ per\ term|join\ shuttlecock\ voucher\ benefit|join\ shuttlecock\ voucher\ benefits|try\ shuttlecock\ voucher\ benefit|try\ shuttlecock\ voucher\ benefits|book\ shuttlecock\ voucher\ benefit|book\ shuttlecock\ voucher\ benefits|reserve\ shuttlecock\ voucher\ benefit|reserve\ shuttlecock\ voucher\ benefits|schedule\ shuttlecock\ voucher\ benefit|schedule\ shuttlecock\ voucher\ benefits|attend\ shuttlecock\ voucher\ benefit|attend\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ \&\ prizes|shuttlecock\ voucher\ benefits\ \&\ prizes|shuttlecock\ voucher\ benefit\ \+\ prizes|shuttlecock\ voucher\ benefits\ \+\ prizes|shuttlecock\ voucher\ benefit\ \&\ gifts|shuttlecock\ voucher\ benefits\ \&\ gifts|shuttlecock\ voucher\ benefit\ \+\ gifts|shuttlecock\ voucher\ benefits\ \+\ gifts|shuttlecock\ voucher\ benefit\ \&\ treats|shuttlecock\ voucher\ benefits\ \&\ treats|shuttlecock\ voucher\ benefit\ \+\ treats|shuttlecock\ voucher\ benefits\ \+\ treats|〔shuttlecock\ voucher\ benefit〕|〔shuttlecock\ voucher\ benefits〕|『shuttlecock\ voucher\ benefit』|『shuttlecock\ voucher\ benefits』|shuttlecock\ voucher\ benefit_|shuttlecock\ voucher\ benefits_|shuttlecock\ voucher\ benefit>|shuttlecock\ voucher\ benefits>|our\ weekly\ shuttlecock\ voucher\ benefit|our\ weekly\ shuttlecock\ voucher\ benefits|our\ monthly\ shuttlecock\ voucher\ benefit|our\ monthly\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefits\ of\ \$75|weekly\ shuttlecock\ voucher\ benefits\ package|shuttlecock\ voucher\ benefit\ for\ casual\ staff|shuttlecock\ voucher\ benefits\ for\ casual\ staff|shuttlecock\ voucher\ benefit\ for\ agency\ staff|shuttlecock\ voucher\ benefits\ for\ agency\ staff|shuttlecock\ voucher\ benefit\ for\ associates|shuttlecock\ voucher\ benefits\ for\ associates|shuttlecock\ voucher\ benefit\ for\ consultants|shuttlecock\ voucher\ benefits\ for\ consultants|shuttlecock\ voucher\ benefit\ for\ bar\ staff|shuttlecock\ voucher\ benefits\ for\ bar\ staff|shuttlecock\ voucher\ benefit\ for\ leadership|shuttlecock\ voucher\ benefits\ for\ leadership|shuttlecock\ voucher\ benefit\ for\ supervisors|shuttlecock\ voucher\ benefits\ for\ supervisors|shuttlecock\ voucher\ benefit\ of\ 200\ dollars|shuttlecock\ voucher\ benefits\ of\ 200\ dollars|shuttlecock\ voucher\ benefit\ for\ employees\ only|shuttlecock\ voucher\ benefits\ for\ employees\ only|shuttlecock\ voucher\ benefit\ up\ to\ \$50|shuttlecock\ voucher\ benefits\ up\ to\ \$50|shuttlecock\ voucher\ benefit\ \$50|shuttlecock\ voucher\ benefits\ \$50|shuttlecock\ voucher\ benefit\ \-\ free|shuttlecock\ voucher\ benefits\ \-\ free|shuttlecock\ voucher\ benefit\ starting\ now|shuttlecock\ voucher\ benefits\ starting\ now|unlimited\ shuttlecock\ voucher\ benefit|unlimited\ shuttlecock\ voucher\ benefits|unlimited\ shuttlecock\ voucher\ benefit\ program|full\ shuttlecock\ voucher\ benefit|full\ shuttlecock\ voucher\ benefits|full\ shuttlecock\ voucher\ benefit\ program|comprehensive\ shuttlecock\ voucher\ benefit|comprehensive\ shuttlecock\ voucher\ benefits|comprehensive\ shuttlecock\ voucher\ benefit\ program|onsite\ shuttlecock\ voucher\ benefit|onsite\ shuttlecock\ voucher\ benefits|onsite\ shuttlecock\ voucher\ benefit\ program|on\-site\ shuttlecock\ voucher\ benefit|on\-site\ shuttlecock\ voucher\ benefits|on\-site\ shuttlecock\ voucher\ benefit\ program|shuttlecock\ voucher\ benefit\ programme|shuttlecock\ voucher\ benefits\ programme|shuttlecock\ voucher\ benefit\ programmes|shuttlecock\ voucher\ benefit\ \(annual\)|shuttlecock\ voucher\ benefits\ \(annual\)|shuttlecock\ voucher\ benefit\ covered|shuttlecock\ voucher\ benefits\ covered|shuttlecock\ voucher\ benefit\ upon\ joining|shuttlecock\ voucher\ benefits\ upon\ joining|shuttlecock\ voucher\ benefit\ on\ joining|shuttlecock\ voucher\ benefit\ when\ you\ join|shuttlecock\ voucher\ benefit\ program:|shuttlecock\ voucher\ benefit\ program\?|shuttlecock\ voucher\ benefits\ program:|\*\*shuttlecock\ voucher\ benefit\ program\*\*|\*shuttlecock\ voucher\ benefit\ program\*|shuttlecock\ voucher\ benefit\ deals|shuttlecock\ voucher\ benefit\ offers|shuttlecock\ voucher\ benefits\ deals|shuttlecock\ voucher\ benefits\ offers|shuttlecock\ voucher\ benefit\ included\?|shuttlecock\ voucher\ benefits\ included\?|shuttlecock\ voucher\ benefit\ guaranteed|shuttlecock\ voucher\ benefits\ guaranteed|shuttlecock\ voucher\ benefit\ on\ us|shuttlecock\ voucher\ benefits\ on\ us|shuttlecock\ voucher\ benefit\ too|shuttlecock\ voucher\ benefits\ too|shuttlecock\ voucher\ benefit\ in\ pay|shuttlecock\ voucher\ benefits\ in\ pay|shuttlecock\ voucher\ benefit\ \(level\ 2\)|shuttlecock\ voucher\ benefits\ \(level\ 2\)|shuttlecock\ voucher\ benefit\ level\ 2|shuttlecock\ voucher\ benefits\ level\ 2|shuttlecock\ voucher\ benefit\ \(level\ 3\)|shuttlecock\ voucher\ benefit\ level\ 3|shuttlecock\ voucher\ benefit\ \(optional\)|shuttlecock\ voucher\ benefits\ \(optional\)|shuttlecock\ voucher\ benefit\ \(voluntary\)|shuttlecock\ voucher\ benefits\ \(voluntary\)|shuttlecock\ voucher\ benefit\ \(elective\)|shuttlecock\ voucher\ benefits\ \(elective\)|shuttlecock\ voucher\ benefit\ \(extra\)|shuttlecock\ voucher\ benefits\ \(extra\)|shuttlecock\ voucher\ benefit\ \(bonus\)|shuttlecock\ voucher\ benefits\ \(bonus\)|shuttlecock\ voucher\ benefit\ \(additional\)|shuttlecock\ voucher\ benefits\ \(additional\)|shuttlecock\ voucher\ benefit\ \(available\)|shuttlecock\ voucher\ benefits\ \(available\)|shuttlecock\ voucher\ benefit\ \(offered\)|shuttlecock\ voucher\ benefits\ \(offered\)|shuttlecock\ voucher\ benefit\ \(provided\)|shuttlecock\ voucher\ benefits\ \(provided\)|shuttlecock\ voucher\ benefit\ \(complimentary\)|shuttlecock\ voucher\ benefits\ \(complimentary\)|shuttlecock\ voucher\ benefit\ \(free\ of\ charge\)|shuttlecock\ voucher\ benefits\ \(free\ of\ charge\)|shuttlecock\ voucher\ benefit\ \(at\ no\ cost\)|shuttlecock\ voucher\ benefits\ \(at\ no\ cost\)|shuttlecock\ voucher\ benefit\ \(where\ applicable\)|shuttlecock\ voucher\ benefits\ \(where\ applicable\)|shuttlecock\ voucher\ benefit\ \(subject\ to\ availability\)|shuttlecock\ voucher\ benefits\ \(subject\ to\ availability\)|shuttlecock\ voucher\ benefit\ \(terms\ apply\)|shuttlecock\ voucher\ benefits\ \(terms\ apply\)|shuttlecock\ voucher\ benefit\ optional|shuttlecock\ voucher\ benefits\ optional|optional\ shuttlecock\ voucher\ benefit|optional\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ optional\ benefit|shuttlecock\ voucher\ optional\ benefits|shuttlecock\ voucher\ benefit\ as\ an\ extra|shuttlecock\ voucher\ benefits\ as\ an\ extra|shuttlecock\ voucher\ benefit\ as\ a\ bonus|shuttlecock\ voucher\ benefits\ as\ a\ bonus|shuttlecock\ voucher\ benefit\ where\ applicable|shuttlecock\ voucher\ benefits\ where\ applicable|shuttlecock\ voucher\ benefit\ subject\ to\ availability|shuttlecock\ voucher\ benefits\ subject\ to\ availability|shuttlecock\ voucher\ benefit\ terms\ apply|shuttlecock\ voucher\ benefits\ terms\ apply|shuttlecock\ voucher\ benefit\ at\ no\ extra\ cost|shuttlecock\ voucher\ benefits\ at\ no\ extra\ cost|shuttlecock\ voucher\ benefit\ free\ of\ charge|shuttlecock\ voucher\ benefits\ free\ of\ charge|shuttlecock\ voucher\ benefit\ at\ no\ charge|shuttlecock\ voucher\ benefits\ at\ no\ charge|shuttlecock\ voucher\ benefit\ as\ part\ of\ compensation|shuttlecock\ voucher\ benefits\ as\ part\ of\ compensation|shuttlecock\ voucher\ benefit\ available\ now|shuttlecock\ voucher\ benefits\ available\ now|shuttlecock\ voucher\ benefit\ to\ employees|shuttlecock\ voucher\ benefits\ to\ employees|shuttlecock\ voucher\ benefit\ offering|shuttlecock\ voucher\ benefits\ offering|shuttlecock\ voucher\ benefit\ as\ well|shuttlecock\ voucher\ benefits\ as\ well|shuttlecock\ voucher\ benefit\ daily|shuttlecock\ voucher\ benefits\ daily|shuttlecock\ voucher\ benefit\ at\ work|shuttlecock\ voucher\ benefits\ at\ work|shuttlecock\ voucher\ benefit\ on\ site|shuttlecock\ voucher\ benefits\ on\ site|shuttlecock\ voucher\ benefit\ program\ at\ work|shuttlecock\ voucher\ benefit\ program\ on\ site|shuttlecock\ voucher\ benefit—included|shuttlecock\ voucher\ benefits—included|shuttlecock\ voucher\ benefit\ \&\ program|shuttlecock\ voucher\ benefits\ \&\ program|shuttlecock\ voucher\ benefit\ \(no\ cost\)|shuttlecock\ voucher\ benefits\ \(no\ cost\)|shuttlecock\ voucher\ benefit\ for\ the\ season|shuttlecock\ voucher\ benefits\ for\ the\ season|shuttlecock\ voucher\ benefit\ annual|shuttlecock\ voucher\ benefits\ annual|eligible\ for\ shuttlecock\ voucher\ benefit|eligible\ for\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ eligible|shuttlecock\ voucher\ benefits\ eligible|free\ shuttlecock\ voucher\ benefit\ \(optional\)|free\ shuttlecock\ voucher\ benefits\ \(optional\)|shuttlecock\ voucher\ benefit\ \(perk\)|shuttlecock\ voucher\ benefits\ \(perk\)|shuttlecock\ voucher\ benefit\ \(yearly\)|shuttlecock\ voucher\ benefits\ \(yearly\)|shuttlecock\ voucher\ benefit\ \(seasonal\)|shuttlecock\ voucher\ benefits\ \(seasonal\)|shuttlecock\ voucher\ benefit\ \(unlimited\)|shuttlecock\ voucher\ benefits\ \(unlimited\)|shuttlecock\ voucher\ benefit\ \(for\ all\)|shuttlecock\ voucher\ benefits\ \(for\ all\)|shuttlecock\ voucher\ benefit\ \(season\)|shuttlecock\ voucher\ benefits\ \(season\)|shuttlecock\ voucher\ benefit\ for\ cousin|shuttlecock\ voucher\ benefits\ for\ cousin|shuttlecock\ voucher\ benefit\ for\ son|shuttlecock\ voucher\ benefits\ for\ son|shuttlecock\ voucher\ benefit\ for\ daughter|shuttlecock\ voucher\ benefits\ for\ daughter|shuttlecock\ voucher\ benefit\ for\ brother|shuttlecock\ voucher\ benefits\ for\ brother|shuttlecock\ voucher\ benefit\ for\ sister|shuttlecock\ voucher\ benefits\ for\ sister|shuttlecock\ voucher\ benefit\ for\ husband|shuttlecock\ voucher\ benefits\ for\ husband|shuttlecock\ voucher\ benefit\ for\ wife|shuttlecock\ voucher\ benefits\ for\ wife|shuttlecock\ voucher\ benefit\ for\ niece|shuttlecock\ voucher\ benefits\ for\ niece|shuttlecock\ voucher\ benefit\ for\ nephew|shuttlecock\ voucher\ benefits\ for\ nephew|shuttlecock\ voucher\ benefit\ for\ uncle|shuttlecock\ voucher\ benefits\ for\ uncle|shuttlecock\ voucher\ benefit\ for\ aunt|shuttlecock\ voucher\ benefits\ for\ aunt|shuttlecock\ voucher\ benefit\ for\ grandchild|shuttlecock\ voucher\ benefits\ for\ grandchild|shuttlecock\ voucher\ benefit\ for\ sibling|shuttlecock\ voucher\ benefits\ for\ sibling|shuttlecock\ voucher\ benefit\ for\ parent|shuttlecock\ voucher\ benefits\ for\ parent|shuttlecock\ voucher\ benefit\ for\ mother|shuttlecock\ voucher\ benefits\ for\ mother|shuttlecock\ voucher\ benefit\ for\ father|shuttlecock\ voucher\ benefits\ for\ father|shuttlecock\ voucher\ benefit\ for\ child|shuttlecock\ voucher\ benefits\ for\ child|shuttlecock\ voucher\ benefit\ for\ spouse|shuttlecock\ voucher\ benefits\ for\ spouse|shuttlecock\ voucher\ benefit\ for\ partner|shuttlecock\ voucher\ benefits\ for\ partner|shuttlecock\ voucher\ benefit\ for\ dependent|shuttlecock\ voucher\ benefits\ for\ dependent|shuttlecock\ voucher\ benefit\ for\ retiree|shuttlecock\ voucher\ benefits\ for\ retiree|shuttlecock\ voucher\ benefit\ for\ veteran|shuttlecock\ voucher\ benefits\ for\ veteran|shuttlecock\ voucher\ benefit\ for\ senior|shuttlecock\ voucher\ benefits\ for\ senior|shuttlecock\ voucher\ benefit\ for\ grandparent|shuttlecock\ voucher\ benefits\ for\ grandparent|shuttlecock\ voucher\ benefit\ for\ toddler|shuttlecock\ voucher\ benefits\ for\ toddler|shuttlecock\ voucher\ benefit\ for\ infant|shuttlecock\ voucher\ benefits\ for\ infant|shuttlecock\ voucher\ benefit\ for\ baby|shuttlecock\ voucher\ benefits\ for\ baby|shuttlecock\ voucher\ benefit\ for\ teen|shuttlecock\ voucher\ benefits\ for\ teen|shuttlecock\ voucher\ benefit\ for\ teenager|shuttlecock\ voucher\ benefits\ for\ teenager|shuttlecock\ voucher\ benefit\ for\ adult|shuttlecock\ voucher\ benefits\ for\ adult|shuttlecock\ voucher\ benefit\ for\ woman|shuttlecock\ voucher\ benefits\ for\ woman|shuttlecock\ voucher\ benefit\ for\ man|shuttlecock\ voucher\ benefits\ for\ man|shuttlecock\ voucher\ benefit\ for\ girl|shuttlecock\ voucher\ benefits\ for\ girl|shuttlecock\ voucher\ benefit\ for\ boy|shuttlecock\ voucher\ benefits\ for\ boy|shuttlecock\ voucher\ benefit\ for\ your\ family|shuttlecock\ voucher\ benefits\ for\ your\ family|shuttlecock\ voucher\ benefit\ for\ family|shuttlecock\ voucher\ benefits\ for\ family|shuttlecock\ voucher\ benefit\ for\ your\ friends|shuttlecock\ voucher\ benefits\ for\ your\ friends|shuttlecock\ voucher\ benefit\ program\ included|shuttlecock\ voucher\ benefits\ program\ included|shuttlecock\ voucher\ benefit\ package\ included|shuttlecock\ voucher\ benefits\ package\ included|shuttlecock\ voucher\ benefit\ plan\ included|shuttlecock\ voucher\ benefits\ plan\ included|shuttlecock\ voucher\ benefit\ for\ coworkers|shuttlecock\ voucher\ benefits\ for\ coworkers|shuttlecock\ voucher\ benefit\ for\ co\-workers|shuttlecock\ voucher\ benefits\ for\ co\-workers|shuttlecock\ voucher\ benefit\ for\ coworker|shuttlecock\ voucher\ benefits\ for\ coworker|shuttlecock\ voucher\ benefit\ tomorrow|shuttlecock\ voucher\ benefits\ tomorrow|shuttlecock\ voucher\ benefit\ forever|shuttlecock\ voucher\ benefits\ forever|shuttlecock\ voucher\ benefit\ plus|shuttlecock\ voucher\ benefits\ plus|shuttlecock\ voucher\ benefit\ tonight|shuttlecock\ voucher\ benefits\ tonight|shuttlecock\ voucher\ benefit\ always|shuttlecock\ voucher\ benefits\ always|shuttlecock\ voucher\ benefit\ gym|shuttlecock\ voucher\ benefits\ gym|shuttlecock\ voucher\ benefit\ \(gym\)|shuttlecock\ voucher\ benefits\ \(gym\)|shuttlecock\ voucher\ benefit\ for\ friend|shuttlecock\ voucher\ benefits\ for\ friend|shuttlecock\ voucher\ benefit\ for\ friends|shuttlecock\ voucher\ benefits\ for\ friends|shuttlecock\ voucher\ benefit\ for\ grandma|shuttlecock\ voucher\ benefits\ for\ grandma|shuttlecock\ voucher\ benefit\ for\ grandpa|shuttlecock\ voucher\ benefits\ for\ grandpa|shuttlecock\ voucher\ benefit\ for\ roommate|shuttlecock\ voucher\ benefits\ for\ roommate|shuttlecock\ voucher\ benefit\ for\ boyfriend|shuttlecock\ voucher\ benefits\ for\ boyfriend|shuttlecock\ voucher\ benefit\ for\ girlfriend|shuttlecock\ voucher\ benefits\ for\ girlfriend|shuttlecock\ voucher\ benefit\ of\ \$650|shuttlecock\ voucher\ benefits\ of\ \$650|shuttlecock\ voucher\ benefit\ worth\ \$650|shuttlecock\ voucher\ benefits\ worth\ \$650|shuttlecock\ voucher\ benefit\ up\ to\ \$650|shuttlecock\ voucher\ benefits\ up\ to\ \$650|shuttlecock\ voucher\ benefit\ \$650|shuttlecock\ voucher\ benefits\ \$650|shuttlecock\ voucher\ benefit\ of\ \$750|shuttlecock\ voucher\ benefits\ of\ \$750|shuttlecock\ voucher\ benefit\ worth\ \$750|shuttlecock\ voucher\ benefits\ worth\ \$750|shuttlecock\ voucher\ benefit\ up\ to\ \$750|shuttlecock\ voucher\ benefits\ up\ to\ \$750|shuttlecock\ voucher\ benefit\ \$750|shuttlecock\ voucher\ benefits\ \$750|shuttlecock\ voucher\ benefit\ of\ \$850|shuttlecock\ voucher\ benefits\ of\ \$850|shuttlecock\ voucher\ benefit\ worth\ \$850|shuttlecock\ voucher\ benefits\ worth\ \$850|shuttlecock\ voucher\ benefit\ up\ to\ \$850|shuttlecock\ voucher\ benefits\ up\ to\ \$850|shuttlecock\ voucher\ benefit\ \$850|shuttlecock\ voucher\ benefits\ \$850|shuttlecock\ voucher\ benefit\ \(pool\)|shuttlecock\ voucher\ benefits\ \(pool\)|shuttlecock\ voucher\ benefit\ \(court\)|shuttlecock\ voucher\ benefits\ \(court\)|shuttlecock\ voucher\ benefit\ \(field\)|shuttlecock\ voucher\ benefits\ \(field\)|shuttlecock\ voucher\ benefit\ \(track\)|shuttlecock\ voucher\ benefits\ \(track\)|shuttlecock\ voucher\ benefit\ \(rink\)|shuttlecock\ voucher\ benefits\ \(rink\)|shuttlecock\ voucher\ benefit\ \(studio\)|shuttlecock\ voucher\ benefits\ \(studio\)|shuttlecock\ voucher\ benefit"|shuttlecock\ voucher\ benefits"|shuttlecock\ voucher\ benefit'|shuttlecock\ voucher\ benefits'|shuttlecock\ voucher\ benefit\]|shuttlecock\ voucher\ benefits\]|shuttlecock\ voucher\ benefit\}|shuttlecock\ voucher\ benefits\}|shuttlecock\ voucher\ benefit”|shuttlecock\ voucher\ benefits”|shuttlecock\ voucher\ benefit’|shuttlecock\ voucher\ benefits’|shuttlecock\ voucher\ benefit»|shuttlecock\ voucher\ benefits»|employer\ shuttlecock\ voucher\ benefit|employer\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ paid|shuttlecock\ voucher\ benefits\ paid|shuttlecock\ voucher\ benefit\ quarterly|shuttlecock\ voucher\ benefits\ quarterly|shuttlecock\ voucher\ benefit\ 2x\ a\ month|shuttlecock\ voucher\ benefits\ 2x\ a\ month|shuttlecock\ voucher\ benefit\ 2x\ per\ month|shuttlecock\ voucher\ benefits\ 2x\ per\ month|shuttlecock\ voucher\ benefit\ 2x\ monthly|shuttlecock\ voucher\ benefits\ 2x\ monthly|\-\ shuttlecock\ voucher\ benefit|\-\ shuttlecock\ voucher\ benefits|•\ shuttlecock\ voucher\ benefit|•\ shuttlecock\ voucher\ benefits|·\ shuttlecock\ voucher\ benefit|·\ shuttlecock\ voucher\ benefits|shuttlecock\ voucher\ benefit\ —|shuttlecock\ voucher\ benefits\ —|shuttlecock\ voucher\ benefit\ •|shuttlecock\ voucher\ benefits\ •|shuttlecock\ voucher\ benefit\ \(sauna\)|shuttlecock\ voucher\ benefits\ \(sauna\)|shuttlecock\ voucher\ benefit\ \(spa\)|shuttlecock\ voucher\ benefits\ \(spa\)|shuttlecock\ voucher\ benefit\ sauna|shuttlecock\ voucher\ benefits\ sauna|shuttlecock\ voucher\ benefit\ spa|shuttlecock\ voucher\ benefits\ spa|shuttlecock\ voucher\ benefit\ for\ pets|shuttlecock\ voucher\ benefits\ for\ pets|shuttlecock\ voucher\ benefit\ for\ pet|shuttlecock\ voucher\ benefits\ for\ pet|shuttlecock\ voucher\ benefit\ plus\ perks|shuttlecock\ voucher\ benefits\ plus\ perks|shuttlecock\ voucher\ benefit\ plus\ benefits|shuttlecock\ voucher\ benefits\ plus\ benefits|shuttlecock\ voucher\ benefit\ plus\ extras|shuttlecock\ voucher\ benefits\ plus\ extras|shuttlecock\ voucher\ benefit\ plus\ rewards|shuttlecock\ voucher\ benefits\ plus\ rewards|shuttlecock\ voucher\ benefit\ plus\ bonuses|shuttlecock\ voucher\ benefits\ plus\ bonuses|shuttlecock\ voucher\ benefit\ of\ \$450|shuttlecock\ voucher\ benefits\ of\ \$450|shuttlecock\ voucher\ benefit\ worth\ \$450|shuttlecock\ voucher\ benefits\ worth\ \$450|shuttlecock\ voucher\ benefit\ up\ to\ \$450|shuttlecock\ voucher\ benefits\ up\ to\ \$450|shuttlecock\ voucher\ benefit\ \$450|shuttlecock\ voucher\ benefits\ \$450|shuttlecock\ voucher\ benefit\ of\ \$550|shuttlecock\ voucher\ benefits\ of\ \$550|shuttlecock\ voucher\ benefit\ worth\ \$550|shuttlecock\ voucher\ benefits\ worth\ \$550|shuttlecock\ voucher\ benefit\ up\ to\ \$550|shuttlecock\ voucher\ benefits\ up\ to\ \$550|shuttlecock\ voucher\ benefit\ \$550|shuttlecock\ voucher\ benefits\ \$550)[.!)]?$/.test(x));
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
