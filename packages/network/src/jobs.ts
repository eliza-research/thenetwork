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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salsa\ ticket\ benefit|salsa\ ticket\ benefit\ program|salsa\ ticket\ provided\ benefit|salsa\ ticket\ allowance\ benefit|salsa\ ticket\ stipend\ benefit|salsa\ ticket\ coverage\ benefit|salsa\ ticket\ perk\ benefit\ program|salsa\ ticket\ access\ benefit\ program|salsa\ ticket\ benefit\ provided|employee\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\ program\ provided|salsa\ ticket\ benefits|salsa\ ticket\ benefit\ included|salsa\ ticket\ benefit\ package|includes\ salsa\ ticket\ benefit|free\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\-program|salsa\-ticket\ benefit\-program|salsa\ ticket\ benefit\ plan|salsa\ ticket\ benefit\ offered|salsa\ ticket\ benefits\ program|salsa\ ticket\-benefit|salsa\-ticket\ benefit|salsa\-ticket\-benefit|salsa\ ticket\-benefit\ program|salsa\ ticket\ benefits\ package|employee\ salsa\ ticket\ benefits|salsa\ ticket\ benefits\ included|salsa\-ticket\ benefits|salsa\ ticket\ benefits\ plan|salsa\ ticket\ benefits\ offered|includes\ salsa\ ticket\ benefits|free\ salsa\ ticket\ benefits|a\ salsa\ ticket\ benefit|the\ salsa\ ticket\ benefit|\(salsa\ ticket\ benefit\)|salsa\ ticket\ benefit\?|salsa\ ticket\ benefit:|salsa\ ticket\ benefits\ program\ provided|salsa–ticket\ benefit|a\ salsa\ ticket\ benefits|the\ salsa\ ticket\ benefits|free\ salsa\ ticket\ benefits\ program|includes\ salsa\ ticket\ benefit\ program|free\ salsa\ ticket\ benefit\ program|salsa\ ticket\ benefit\ available|salsa\ ticket\ benefits\ available|employee\ salsa\ ticket\ benefits\ program|our\ salsa\ ticket\ benefit|with\ salsa\ ticket\ benefit|salsa\ ticket–benefit|salsa\ ticket\ benefit\ for\ employees|salsa\ ticket\ benefits\ for\ employees|salsa\ ticket\ benefit\ for\ all\ employees|salsa\ ticket\ benefits\ for\ all\ employees|salsa\ ticket\ benefit\ for\ staff|salsa\ ticket\ benefits\ for\ staff|salsa\ ticket\ benefit\ for\ all\ staff|salsa\ ticket\ benefits\ for\ all\ staff|salsa—ticket\ benefit|salsa\ ticket—benefit|salsa—ticket\ benefits|salsa\ ticket—benefits|salsa–ticket\ benefits|salsa\ ticket–benefits|salsa\ ticket\-benefits|salsa\-ticket\-benefits|salsa\ ticket\-benefits\ program|salsa\-ticket\ benefits\ program|salsa\-ticket\ benefit\ program|salsa\-ticket\ benefit\ plan|salsa\-ticket\ benefits\ plan|salsa\ ticket\ benefit\ programs|salsa\ ticket\ benefits\ programs|salsa\ ticket\ benefits\-program|salsa–ticket\ benefit\ program|salsa—ticket\ benefit\ program|a\ salsa\ ticket\ benefit\ program|the\ salsa\ ticket\ benefit\ program|a\ salsa\ ticket\ benefits\ program|salsa–ticket–benefit|salsa–ticket–benefits|salsa—ticket—benefit|salsa\ ticket\ benefit\ for\ team|salsa\ ticket\ benefits\ for\ team|salsa\ ticket\ benefit\ for\ the\ team|salsa\ ticket\ benefits\ for\ the\ team|including\ salsa\ ticket\ benefit|including\ salsa\ ticket\ benefits|includes\ a\ salsa\ ticket\ benefit|includes\ the\ salsa\ ticket\ benefit|including\ a\ salsa\ ticket\ benefit|including\ the\ salsa\ ticket\ benefit|your\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\ packages|salsa\ ticket\ benefit\ plans|salsa\ ticket\ benefits\ packages|salsa\ ticket\ benefits\ plans|salsa\ ticket\ benefit\ for\ everyone|salsa\ ticket\ benefits\ for\ everyone|salsa\ ticket\ benefit\ for\ members|salsa\ ticket\ benefit\ for\ workers|salsa—ticket—benefits|salsa\ ticket\ benefit\ for\ team\ members|salsa\ ticket\ benefits\ for\ team\ members|salsa\ ticket\ benefit\ for\ colleagues|salsa\ ticket\ benefits\ for\ colleagues|salsa\ ticket\ benefit\ for\ teammates|salsa\ ticket\ benefits\ for\ teammates|salsa\ ticket\ benefits\ for\ workers|salsa\ ticket\ benefit\ for\ all\ workers|salsa\ ticket\ benefit\ for\ personnel|salsa\ ticket\ benefits\ for\ personnel|salsa\ ticket\ benefits\ for\ all\ workers|salsa\ ticket\ benefit\ for\ all\ colleagues|salsa\ ticket\ benefits\ for\ all\ colleagues|salsa\ ticket\ benefit\ for\ all\ teammates|salsa\ ticket\ benefits\ for\ all\ teammates|salsa\ ticket\ benefit\ for\ all\ personnel|salsa\ ticket\ benefits\ for\ all\ personnel|salsa\ ticket\ benefits\ for\ all\ members|salsa\ ticket\ benefit\ for\ all\ members|salsa\ ticket\ benefit\ program\ for\ employees|salsa\ ticket\ benefits\ program\ for\ employees|salsa\ ticket\ benefit\ plan\ for\ staff|salsa\ ticket\ benefits\ plan\ for\ staff|salsa\ ticket\ benefit\ program\ for\ staff|salsa\ ticket\ benefit\ plan\ for\ employees|salsa\ ticket\ benefits\ program\ for\ staff|salsa\ ticket\ benefits\ plan\ for\ employees|salsa\ ticket\ benefit\ for\ our\ staff|salsa\ ticket\ benefits\ for\ our\ staff|salsa\ ticket\ benefit\ for\ our\ team|salsa\ ticket\ benefits\ for\ our\ team|salsa\ ticket\ benefit\ for\ our\ employees|employee\ salsa\ ticket\ benefit\ program|employee\ salsa\ ticket\ benefit\ plan|employees\ salsa\ ticket\ benefit\ program|staff\ salsa\ ticket\ benefit\ program|monthly\ salsa\ ticket\ benefit|monthly\ salsa\ ticket\ benefits|monthly\ salsa\ ticket\ benefit\ program|monthly\ salsa\ ticket\ benefits\ program|monthly\ salsa\ ticket\ benefit\ plan|monthly\ salsa\ ticket\ benefits\ plan|free\ salsa\ ticket\ benefit\ plan|free\ salsa\ ticket\ benefits\ plan|salsa\ ticket\ benefit\ plan\ provided|salsa\ ticket\ benefits\ plan\ provided|salsa\ ticket\ benefit\ package\ provided|our\ salsa\ ticket\ benefits|salsa\-ticket\ benefit\ for\ staff|salsa\-ticket\ benefits\ for\ staff|salsa\-ticket\ benefit\ for\ employees|salsa\-ticket\ benefit\ for\ team|salsa\-ticket\ benefit\ for\ all\ employees|salsa\-ticket\ benefit\ for\ all\ staff|salsa\ ticket\ benefit\ for\ contractors|salsa\ ticket\ benefits\ for\ contractors|salsa\ ticket\ benefit\ scheme|salsa\ ticket\ benefits\ scheme|a\ salsa\-ticket\-benefit|a\ salsa\-ticket\ benefit|a\ salsa\ ticket\-benefit|the\ salsa\-ticket\-benefit|the\ salsa\-ticket\ benefits|the\ salsa\ ticket\-benefits|the\ salsa\-ticket\-benefits|salsa\-ticket\ benefits\ programs|salsa\-ticket\-benefits\ programs|salsa\ ticket\-benefits\ programs|annual\ salsa\ ticket\ benefit|annual\ salsa\ ticket\ benefits|annual\ salsa\ ticket\ benefit\ program|annual\ salsa\ ticket\ benefit\ plan|salsa\ ticket\ benefit\ for\ interns|salsa\ ticket\ benefits\ for\ interns|salsa\ ticket\ benefit\ program\ for\ interns|generous\ salsa\ ticket\ benefit|generous\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ for\ you|salsa\ ticket\ benefits\ for\ you|with\ a\ salsa\ ticket\ benefit|with\ a\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ program\ for\ team|salsa\ ticket\ benefits\ program\ for\ team|salsa\ ticket\ benefit\ plan\ for\ team|salsa\ ticket\ benefits\ plan\ for\ team|salsa\ ticket\ benefit\ program\ for\ the\ team|salsa\ ticket\ benefit\ plan\ for\ the\ team|salsa\ ticket\ benefit\ program\ for\ our\ team|salsa\ ticket\ benefit\ plan\ for\ our\ team|salsa\ ticket\ benefit\ package\ for\ team|salsa\ ticket\ benefits\ package\ for\ team|salsa\ ticket\ benefit\ programs\ for\ team|salsa\ ticket\ benefit\ plans\ for\ team|salsa\ ticket\ benefit\ for\ new\ hires|salsa\ ticket\ benefits\ for\ new\ hires|salsa\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ salsa\ ticket\ benefit|quarterly\ salsa\ ticket\ benefits|quarterly\ salsa\ ticket\ benefit\ program|quarterly\ salsa\ ticket\ benefit\ plan|salsa\ tickets\ benefit|salsa\ tickets\ benefits|salsa\ ticket\ benefit\ monthly|salsa\ ticket\ benefits\ monthly|wellness\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\.\.\.|salsa\ ticket\ benefit\ program\ for\ all\ employees|salsa\ ticket\ benefit\ plan\ for\ all\ staff|salsa\ ticket\ benefit\ package\ for\ employees|salsa\ ticket\ benefit\ program\ for\ contractors|salsa\ ticket\ benefit\ scheme\ for\ employees|salsa\ ticket\ benefit\ for\ all\ team\ members|salsa\ ticket\ benefit\ available\ for\ employees|salsa\ ticket\ benefit\ included\ for\ staff|salsa\ ticket\ benefit\ stipend|salsa\ ticket\ benefit\ of\ \$100|salsa\ ticket\ benefits\ program\ for\ all\ employees|salsa\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ salsa\ ticket\ benefit|free\ monthly\ salsa\ ticket\ benefits|monthly\ free\ salsa\ ticket\ benefit|free\ weekly\ salsa\ ticket\ benefit|free\ annual\ salsa\ ticket\ benefit|free\ quarterly\ salsa\ ticket\ benefit|weekly\ salsa\ ticket\ benefit|weekly\ salsa\ ticket\ benefits|daily\ salsa\ ticket\ benefit|daily\ salsa\ ticket\ benefits|generous\ salsa\ ticket\ benefit\ program|generous\ salsa\ ticket\ benefits\ program|generous\ salsa\ ticket\ benefit\ plan|generous\ salsa\ ticket\ benefit\ package|monthly\ salsa\ ticket\ benefit\ package|monthly\ salsa\ ticket\ benefits\ package|annual\ salsa\ ticket\ benefit\ package|quarterly\ salsa\ ticket\ benefit\ package|weekly\ salsa\ ticket\ benefit\ package|monthly\ salsa\ ticket\ stipend\ benefit|salsa\ ticket\ benefit\ entitlement|salsa\ ticket\ benefits\ entitlement|salsa\ ticket\ benefit\ offer|salsa\ ticket\ benefits\ offer|salsa\ ticket\ benefit\ perk|salsa\ ticket\ benefits\ perk|salsa\ ticket\ benefit\ available\ for\ staff|salsa\ ticket\ benefit\ \(included\)|salsa\ ticket\ benefits\ \(included\)|free\ salsa\ ticket\ benefit\ for\ staff|free\ salsa\ ticket\ benefits\ for\ staff|free\ salsa\ ticket\ benefit\ for\ employees|free\ salsa\ ticket\ benefits\ for\ employees|free\ salsa\ ticket\ benefit\ for\ team|free\ salsa\ ticket\ benefit\ for\ all\ staff|free\ salsa\ ticket\ benefit\ for\ our\ staff|free\ salsa\ ticket\ benefit\ for\ our\ team|our\ salsa\ ticket\ benefit\ program|our\ salsa\ ticket\ benefits\ program|our\ salsa\ ticket\ benefit\ plan|our\ salsa\ ticket\ benefits\ plan|our\ salsa\ ticket\ benefit\ package|our\ salsa\ ticket\ benefits\ package|your\ salsa\ ticket\ benefit\ program|your\ salsa\ ticket\ benefit\ plan|salsa\ ticket\ benefit\ for\ remote\ staff|salsa\ ticket\ benefits\ for\ remote\ staff|salsa\ ticket\ benefit\ for\ remote\ employees|salsa\ ticket\ benefits\ for\ remote\ employees|salsa\ ticket\ benefit\ for\ remote\ team|salsa\ ticket\ benefit\ for\ remote\ workers|salsa\ ticket\ benefit\ for\ remote\ team\ members|remote\ salsa\ ticket\ benefit|remote\ salsa\ ticket\ benefits|remote\ salsa\ ticket\ benefit\ program|salsa\ ticket\ benefit\ for\ hybrid\ staff|salsa\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\ for\ on\-site\ staff|staff\ salsa\ ticket\ benefit|staff\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ schemes|salsa\ ticket\ benefits\ schemes|salsa\ ticket\ benefit\ of\ \$50|salsa\ ticket\ benefits\ of\ \$50|salsa\ ticket\ benefit\ of\ \$25|salsa\ ticket\ benefit\ of\ \$200|monthly\ free\ salsa\ ticket\ benefits|free\ monthly\ salsa\ ticket\ benefit\ program|with\ salsa\ ticket\ benefits|with\ the\ salsa\ ticket\ benefit|with\ the\ salsa\ ticket\ benefits|our\ salsa\ ticket\ benefit\ for\ staff|our\ salsa\ ticket\ benefits\ for\ staff|our\ salsa\ ticket\ benefit\ for\ employees|our\ salsa\ ticket\ benefit\ for\ team|your\ salsa\ ticket\ benefit\ for\ staff|salsa\ ticket\ benefits\ provided|salsa\ ticket\ benefit\ provided\ for\ staff|weekly\ salsa\ ticket\ benefit\ program|weekly\ salsa\ ticket\ benefits\ program|weekly\ salsa\ ticket\ benefit\ plan|daily\ salsa\ ticket\ benefit\ program|salsa\ ticket\ benefit\ for\ part\-timers|salsa\ ticket\ benefits\ for\ part\-timers|salsa\ ticket\ benefit\ for\ part\-time\ staff|salsa\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ salsa\ ticket\ benefit|complimentary\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ for\ vendors|salsa\ ticket\ benefits\ for\ vendors|salsa\ ticket\ benefit\ onsite|salsa\ ticket\ benefits\ onsite|salsa\ ticket\ benefit\ on\-site|salsa\ ticket\ benefit\ for\ seasonal\ staff|salsa\ ticket\ benefits\ for\ seasonal\ staff|salsa\ ticket\ benefit\ for\ temporary\ staff|salsa\ ticket\ benefits\ for\ temporary\ staff|salsa\ ticket\ benefit\ for\ contract\ staff|salsa\ ticket\ benefits\ for\ contract\ staff|salsa\ ticket\ benefits\ for\ on\-site\ staff|salsa\ ticket\ benefits\ for\ on\-site\ employees|salsa\ ticket\ benefits\ for\ hybrid\ staff|salsa\ ticket\ benefits\ for\ hybrid\ employees|salsa\ ticket\ benefit\ for\ hybrid\ team|salsa\ ticket\ benefits\ for\ hybrid\ team|salsa\ ticket\ benefits\ for\ remote\ workers|salsa\ ticket\ benefit\ for\ on\-site\ team|salsa\ ticket\ benefits\ for\ on\-site\ team|salsa\ ticket\ benefit\ for\ on\-site\ workers|salsa\ ticket\ benefits\ for\ on\-site\ workers|salsa\ ticket\ benefit\ included\ for\ everyone|salsa\ ticket\ benefits\ included\ for\ everyone|salsa\ ticket\ benefit\ \(free\)|salsa\ ticket\ benefits\ \(free\)|salsa\ ticket\ benefit\ for\ seasonal\ employees|salsa\ ticket\ benefit\ for\ temporary\ employees|seasonal\ salsa\ ticket\ benefit|temporary\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\ for\ seasonal\ workers|salsa\ ticket\ benefits\ for\ seasonal\ workers|salsa\ ticket\ benefit\ for\ contract\ workers|salsa\ ticket\ benefits\ for\ contract\ workers|salsa\ ticket\ benefit\ for\ hybrid\ workers|salsa\ ticket\ benefits\ for\ hybrid\ workers|salsa\ ticket\ benefit\ options|salsa\ ticket\ benefits\ options|salsa\ ticket\ benefit\ option|salsa\ ticket\ benefit\ for\ volunteers|salsa\ ticket\ benefits\ for\ volunteers|salsa\ ticket\ benefits\?|salsa\ ticket\ benefits:|salsa\ ticket\ benefits\.|salsa\ ticket\ benefits!|salsa\ ticket\ benefits\)|salsa\ ticket\ benefit\ included\ for\ all|employees\ salsa\ ticket\ benefit|employees\ salsa\ ticket\ benefits|a\ salsa\ ticket\ benefit\ for\ employees|a\ salsa\ ticket\ benefit\ for\ staff|the\ salsa\ ticket\ benefit\ for\ employees|the\ salsa\ ticket\ benefit\ for\ staff|salsa\ ticket\ benefit\ for\ the\ whole\ team|salsa\ ticket\ benefits\ for\ the\ whole\ team|salsa\ ticket\ benefit\ for\ everybody|salsa\ ticket\ benefits\ for\ everybody|paid\ salsa\ ticket\ benefit|paid\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ reimbursement|salsa\ ticket\ benefits\ reimbursement|salsa\ ticket\ benefit\ for\ new\ staff|salsa\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ salsa\ ticket\ benefit|includes\ generous\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\ for\ new\ employees|salsa\ ticket\ benefits\ for\ new\ employees|salsa\ ticket\ benefit\ for\ all|salsa\ ticket\ benefits\ for\ all|salsa\ ticket\ benefit\ for\ the\ staff|salsa\ ticket\ benefits\ for\ the\ staff|salsa\ ticket\ benefit\ for\ the\ employees|salsa\ ticket\ benefits\ for\ the\ employees|salsa\ ticket\ benefit\ for\ people|salsa\ ticket\ benefits\ for\ people|salsa\ ticket\ benefit\ for\ the\ office|salsa\ ticket\ benefits\ for\ the\ office|offers\ salsa\ ticket\ benefit|offers\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ at\ no\ cost|salsa\ ticket\ benefits\ at\ no\ cost|salsa\ ticket\ benefit\ annually|salsa\ ticket\ benefits\ annually|salsa\ ticket\ benefit\ yearly|salsa\ ticket\ benefits\ yearly|salsa\ ticket\ benefit\ for\ staff\ members|salsa\ ticket\ benefits\ for\ staff\ members|salsa\ ticket\ benefit\ of\ \$75|salsa\ ticket\ benefit\ of\ \$150|salsa\ ticket\ benefit\ of\ \$1000|yearly\ salsa\ ticket\ benefit|yearly\ salsa\ ticket\ benefits|we\ offer\ a\ salsa\ ticket\ benefit|we\ offer\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\ applies|salsa\ ticket\ benefits\ apply|salsa\ ticket\ benefit\ eligibility|salsa\ ticket\ benefits\ eligibility|salsa\ ticket\ benefit\ for\ freelancers|salsa\ ticket\ benefits\ for\ freelancers|salsa\ ticket\ benefit\ for\ gig\ workers|salsa\ ticket\ benefit\ for\ shift\ workers|salsa\ ticket\ benefit\ for\ night\ staff|salsa\ ticket\ benefit\ for\ weekend\ staff|salsa\ ticket\ benefit\ for\ hourly\ staff|salsa\ ticket\ benefit\ for\ managers|salsa\ ticket\ benefit\ for\ directors|salsa\ ticket\ benefit\ for\ drivers|salsa\ ticket\ benefit\ for\ nurses|salsa\ ticket\ benefit\ for\ trainees|salsa\ ticket\ benefit\ for\ part\-time\ workers|salsa\ ticket\ benefits\ for\ part\-time\ workers|salsa\ ticket\ benefit\ for\ full\-time\ workers|salsa\ ticket\ benefits\ for\ full\-time\ workers|salsa\ ticket\ benefit\ for\ our\ contractors|salsa\ ticket\ benefits\ for\ our\ contractors|salsa\ ticket\ benefit\ of\ \$250|salsa\ ticket\ benefit\ of\ \$300|salsa\ ticket\ benefit\ worth\ \$100|salsa\ ticket\ benefit\ worth\ \$500|salsa\ ticket\ benefit\ up\ to\ \$100|salsa\ ticket\ benefits\ up\ to\ \$100|salsa\ ticket\ benefit\ \(monthly\)|salsa\ ticket\ benefits\ \(monthly\)|salsa\ ticket\ benefit\ \(remote\)|salsa\ ticket\ benefit\ \(for\ employees\)|salsa\ ticket\ benefit\ subsidy|salsa\ ticket\ benefit\ discount|salsa\ ticket\ benefit\ voucher|subsidized\ salsa\ ticket\ benefit|subsidized\ salsa\ ticket\ benefits|company\ salsa\ ticket\ benefit|company\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ –\ program|salsa\ ticket\ benefit\ –\ included|salsa\ ticket\ benefit!!|salsa\ ticket\ benefits!!|salsa\ ticket\ benefit!\?|salsa\ ticket\ benefit\ for\ students|salsa\ ticket\ benefits\ for\ students|salsa\ ticket\ benefit\ for\ learners|salsa\ ticket\ benefits\ for\ learners|salsa\ ticket\ benefit\ for\ pupils|salsa\ ticket\ benefit\ for\ teachers|salsa\ ticket\ benefit\ for\ parents|salsa\ ticket\ benefit\ for\ graduates|salsa\ ticket\ benefit\ for\ alumni|salsa\ ticket\ benefit\ for\ a\ student|student\ salsa\ ticket\ benefit|student\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ credit|salsa\ ticket\ benefits\ credit|salsa\ ticket\ benefit\ credits|salsa\ ticket\ benefit\ worth\ \$250|salsa\ ticket\ benefits\ worth\ \$250|salsa\ ticket\ benefit\ worth\ \$50|salsa\ ticket\ benefit\ worth\ \$200|salsa\ ticket\ benefit\ worth\ \$75|salsa\ ticket\ benefit\ worth\ \$150|salsa\ ticket\ benefit\ of\ \$500|salsa\ ticket\ benefits\ of\ \$500|salsa\ ticket\ benefit\ up\ to\ \$250|salsa\ ticket\ benefits\ up\ to\ \$250|salsa\ ticket\ benefit\ allowance|salsa\ ticket\ benefits\ allowance|salsa\ ticket\ benefit\ cashback|salsa\ ticket\ benefit\ rebate|salsa\ ticket\ benefit\ refund|salsa\ ticket\ benefit\-programs|salsa\ ticket\ benefits\-programs|salsa\ ticket\ benefit\-plans|salsa\ ticket\ benefit\-packages|salsa\ ticket\ benefit–program|salsa\ ticket\ benefit–programs|salsa\ ticket\ benefit–plan|salsa\ ticket\ benefit–plans|salsa\ ticket\ benefit–package|salsa\ ticket\ benefit–packages|salsa\ ticket\ benefits–program|salsa\ ticket\ benefits–programs|salsa\ ticket\ benefit—program|salsa\ ticket\ benefit—programs|salsa\ ticket\ benefit—plan|salsa\ ticket\ benefit—package|salsa\ ticket\ benefit\ \(staff\)|salsa\ ticket\ benefits\ \(staff\)|salsa\ ticket\ benefit\ \(employees\)|salsa\ ticket\ benefit\ \(team\)|salsa\ ticket\ benefit\ \(all\ staff\)|salsa\ ticket\ benefit\ \(everyone\)|salsa\ ticket\ benefit\ \(for\ staff\)|no\ salsa\ ticket\ benefit|no\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ policy|salsa\ ticket\ benefits\ policy|salsa\ ticket\ benefit\ policies|salsa\ ticket\ benefits–plan|salsa\ ticket\ benefits–plans|salsa\ ticket\ benefits–package|salsa\ ticket\ benefits–packages|salsa\ ticket\ benefits—program|salsa\ ticket\ benefits—programs|salsa\ ticket\ benefits—plan|salsa\ ticket\ benefits—plans|salsa\ ticket\ benefits—package|salsa\ ticket\ benefits—packages|salsa\ ticket\ benefit—plans|salsa\ ticket\ benefit—packages|salsa\ ticket\ benefit\-perk|salsa\ ticket\ benefit\-perks|salsa\ ticket\ benefits\-perk|salsa\ ticket\ benefit\-scheme|salsa\ ticket\ benefit\-schemes|salsa\ ticket\ benefit\-option|salsa\ ticket\ benefit\-options|salsa\ ticket\ benefit\-policy|salsa\ ticket\ benefit\-policies|salsa\ ticket\ benefit\-entitlement|salsa\ ticket\ benefit\-reimbursement|salsa\ ticket\ benefit\-stipend|salsa\ ticket\ benefit\-allowance|a\ salsa\ ticket\ benefit\ plan|a\ salsa\ ticket\ benefit\ plans|a\ salsa\ ticket\ benefit\ package|a\ salsa\ ticket\ benefit\ packages|a\ salsa\ ticket\ benefits\ plan|a\ salsa\ ticket\ benefits\ package|a\ salsa\ ticket\ benefit\ perk|a\ salsa\ ticket\ benefit\ scheme|a\ salsa\ ticket\ benefit\ policy|the\ salsa\ ticket\ benefit\ plan|the\ salsa\ ticket\ benefit\ package|the\ salsa\ ticket\ benefits\ plan|the\ salsa\ ticket\ benefits\ package|the\ salsa\ ticket\ benefit\ perk|the\ salsa\ ticket\ benefit\ scheme|salsa\ ticket\ benefit\ today|salsa\ ticket\ benefits\ today|salsa\ ticket\ benefit\ now|salsa\ ticket\ benefits\ now|salsa\ ticket\ benefit\ plan\ today|salsa\ ticket\ benefit\ program\ today|salsa\ ticket\ benefit\ of\ \$400|salsa\ ticket\ benefits\ of\ \$400|salsa\ ticket\ benefit\ worth\ \$400|salsa\ ticket\ benefits\ worth\ \$400|salsa\ ticket\ benefit\ up\ to\ \$400|salsa\ ticket\ benefits\ up\ to\ \$400|salsa\ ticket\ benefit\ of\ \$600|salsa\ ticket\ benefits\ of\ \$600|salsa\ ticket\ benefit\ worth\ \$600|salsa\ ticket\ benefits\ worth\ \$600|salsa\ ticket\ benefit\ up\ to\ \$600|salsa\ ticket\ benefits\ up\ to\ \$600|salsa\ ticket\ benefit\ of\ \$800|salsa\ ticket\ benefits\ of\ \$800|salsa\ ticket\ benefit\ worth\ \$800|salsa\ ticket\ benefits\ worth\ \$800|salsa\ ticket\ benefit\ up\ to\ \$800|salsa\ ticket\ benefits\ up\ to\ \$800|salsa\ ticket\ benefit\ for\ dads|salsa\ ticket\ benefits\ for\ dads|salsa\ ticket\ benefit\ for\ fathers|salsa\ ticket\ benefits\ for\ fathers|salsa\ ticket\ benefits\ for\ parents|salsa\ ticket\ benefit\ for\ crew|salsa\ ticket\ benefits\ for\ crew|salsa\ ticket\ benefit\ for\ aides|salsa\ ticket\ benefits\ for\ aides|salsa\ ticket\ benefit\ for\ temps|salsa\ ticket\ benefits\ for\ temps|salsa\ ticket\ benefit\ for\ helpers|salsa\ ticket\ benefits\ for\ helpers|salsa\ ticket\ benefit\ for\ apprentices|salsa\ ticket\ benefits\ for\ apprentices|salsa\ ticket\ benefit\ for\ applicants|salsa\ ticket\ benefits\ for\ applicants|salsa\ ticket\ benefit\ for\ candidates|salsa\ ticket\ benefits\ for\ candidates|salsa\ ticket\ benefit\ for\ executives|salsa\ ticket\ benefits\ for\ executives|salsa\ ticket\ benefit\ bonus|salsa\ ticket\ benefits\ bonus|salsa\ ticket\ benefit\ grant|salsa\ ticket\ benefits\ grant|salsa\ ticket\ benefit\ points|salsa\ ticket\ benefits\ points|salsa\ ticket\ benefit\ reward|salsa\ ticket\ benefits\ reward|salsa\ ticket\ benefit\ coverage|salsa\ ticket\ benefits\ coverage|salsa\ ticket\ benefit\ fund|salsa\ ticket\ benefits\ fund|salsa\ ticket\ benefit\ support|salsa\ ticket\ benefits\ support|additional\ salsa\ ticket\ benefit|additional\ salsa\ ticket\ benefits|extra\ salsa\ ticket\ benefit|extra\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ \$400|salsa\ ticket\ benefits\ \$400|salsa\ ticket\ benefit\ \$600|salsa\ ticket\ benefits\ \$600|salsa\ ticket\ benefit\ \$800|salsa\ ticket\ benefits\ \$800|salsa\ ticket\ benefit\ \$900|salsa\ ticket\ benefits\ \$900|salsa\ ticket\ benefit\ of\ \$900|salsa\ ticket\ benefits\ of\ \$900|salsa\ ticket\ benefit\ worth\ \$900|salsa\ ticket\ benefits\ worth\ \$900|salsa\ ticket\ benefit\ up\ to\ \$900|salsa\ ticket\ benefits\ up\ to\ \$900|salsa\ ticket\ benefit\ for\ moms|salsa\ ticket\ benefits\ for\ moms|salsa\ ticket\ benefit\ for\ mothers|salsa\ ticket\ benefits\ for\ mothers|salsa\ ticket\ benefit\ for\ kids|salsa\ ticket\ benefits\ for\ kids|salsa\ ticket\ benefit\ for\ children|salsa\ ticket\ benefits\ for\ children|salsa\ ticket\ benefit\ for\ seniors|salsa\ ticket\ benefits\ for\ seniors|salsa\ ticket\ benefit\ for\ retirees|salsa\ ticket\ benefits\ for\ retirees|salsa\ ticket\ benefit\ for\ veterans|salsa\ ticket\ benefits\ for\ veterans|salsa\ ticket\ benefit\ for\ spouses|salsa\ ticket\ benefits\ for\ spouses|salsa\ ticket\ benefit\ for\ partners|salsa\ ticket\ benefits\ for\ partners|salsa\ ticket\ benefit\ for\ families|salsa\ ticket\ benefits\ for\ families|salsa\ ticket\ benefit\ for\ dependents|salsa\ ticket\ benefits\ for\ dependents|salsa\ ticket\ benefit\ card|salsa\ ticket\ benefits\ card|salsa\ ticket\ benefit\ pass|salsa\ ticket\ benefits\ pass|salsa\ ticket\ benefit\ access|salsa\ ticket\ benefits\ access|salsa\ ticket\ benefit\ entry|salsa\ ticket\ benefits\ entry|salsa\ ticket\ benefit\ \$1000|salsa\ ticket\ benefits\ \$1000|salsa\ ticket\ benefit\ worth\ \$1000|salsa\ ticket\ benefits\ worth\ \$1000|salsa\ ticket\ benefit\ up\ to\ \$1000|salsa\ ticket\ benefits\ up\ to\ \$1000|salsa\ ticket\ benefit\ \$125|salsa\ ticket\ benefits\ \$125|salsa\ ticket\ benefit\ \$175|salsa\ ticket\ benefits\ \$175|salsa\ ticket\ benefit\ for\ grandparents|salsa\ ticket\ benefits\ for\ grandparents|salsa\ ticket\ benefit\ for\ toddlers|salsa\ ticket\ benefits\ for\ toddlers|salsa\ ticket\ benefit\ for\ infants|salsa\ ticket\ benefits\ for\ infants|salsa\ ticket\ benefit\ for\ babies|salsa\ ticket\ benefits\ for\ babies|salsa\ ticket\ benefit\ for\ teens|salsa\ ticket\ benefits\ for\ teens|salsa\ ticket\ benefit\ for\ teenagers|salsa\ ticket\ benefits\ for\ teenagers|salsa\ ticket\ benefit\ for\ adults|salsa\ ticket\ benefits\ for\ adults|salsa\ ticket\ benefit\ for\ women|salsa\ ticket\ benefits\ for\ women|salsa\ ticket\ benefit\ for\ men|salsa\ ticket\ benefits\ for\ men|salsa\ ticket\ benefit\ for\ girls|salsa\ ticket\ benefits\ for\ girls|salsa\ ticket\ benefit\ for\ boys|salsa\ ticket\ benefits\ for\ boys|salsa\ ticket\ benefit\ ticket|salsa\ ticket\ benefits\ ticket|salsa\ ticket\ benefits\ voucher|salsa\ ticket\ benefit\ membership|salsa\ ticket\ benefits\ membership|salsa\ ticket\ benefit\ subscription|salsa\ ticket\ benefits\ subscription|salsa\ ticket\ benefit\ \$1500|salsa\ ticket\ benefits\ \$1500|salsa\ ticket\ benefit\ worth\ \$1500|salsa\ ticket\ benefits\ worth\ \$1500|salsa\ ticket\ benefit\ up\ to\ \$1500|salsa\ ticket\ benefits\ up\ to\ \$1500|salsa\ ticket\ benefit\ \$225|salsa\ ticket\ benefits\ \$225|salsa\ ticket\ benefit\ \$275|salsa\ ticket\ benefits\ \$275|salsa\ ticket\ benefit\ is\ included|salsa\ ticket\ benefits\ are\ included|salsa\ ticket\ benefit\ is\ provided|salsa\ ticket\ benefits\ are\ provided|salsa\ ticket\ benefit\ \-\ included|salsa\ ticket\ benefits\ \-\ included|salsa\ ticket\ benefit\ \-\ provided|salsa\ ticket\ benefits\ \-\ provided|a\ monthly\ salsa\ ticket\ benefit|a\ monthly\ salsa\ ticket\ benefits|the\ monthly\ salsa\ ticket\ benefit|salsa\ ticket\ benefit\ per\ month|salsa\ ticket\ benefits\ per\ month|salsa\ ticket\ benefit\ per\ year|salsa\ ticket\ benefits\ per\ year|salsa\ ticket\ benefit\ \(worth\ \$100\)|salsa\ ticket\ benefits\ \(worth\ \$100\)|salsa\ ticket\ benefit\ \&\ more|salsa\ ticket\ benefits\ \&\ more|salsa\ ticket\ benefit\ from\ day\ one|salsa\ ticket\ benefits\ from\ day\ one|salsa\ ticket\ benefit\ for\ every\ employee|salsa\ ticket\ benefits\ for\ every\ employee|salsa\ ticket\ benefit\ for\ each\ employee|salsa\ ticket\ benefits\ for\ each\ employee|salsa\ ticket\ benefit\ for\ every\ worker|salsa\ ticket\ benefits\ for\ every\ worker|salsa\ ticket\ benefit\ for\ each\ worker|salsa\ ticket\ benefits\ for\ each\ worker|salsa\ ticket\ benefit\ for\ employee|salsa\ ticket\ benefits\ for\ employee|salsa\ ticket\ benefit\ for\ worker|salsa\ ticket\ benefits\ for\ worker|salsa\ ticket\ benefit\ for\ all\ the\ staff|salsa\ ticket\ benefits\ for\ all\ the\ staff|salsa\ ticket\ benefit\ for\ all\ the\ employees|salsa\ ticket\ benefits\ for\ all\ the\ employees|salsa\ ticket\ benefit\ perks|salsa\ ticket\ benefits\ perks|salsa\ ticket\ benefit\ weekly|salsa\ ticket\ benefits\ weekly|salsa\ ticket\ benefit\ \$700|salsa\ ticket\ benefits\ \$700|salsa\ ticket\ benefit\ \$500|salsa\ ticket\ benefits\ \$500|salsa\ ticket\ benefit\ worth\ \$950|salsa\ ticket\ benefits\ worth\ \$950|salsa\ ticket\ benefit\ worth\ \$700|salsa\ ticket\ benefits\ worth\ \$700|salsa\ ticket\ benefit\ up\ to\ \$700|salsa\ ticket\ benefits\ up\ to\ \$700|salsa\ ticket\ benefit\ for\ sons|salsa\ ticket\ benefits\ for\ sons|salsa\ ticket\ benefit\ for\ daughters|salsa\ ticket\ benefits\ for\ daughters|salsa\ ticket\ benefit\ for\ siblings|salsa\ ticket\ benefits\ for\ siblings|salsa\ ticket\ benefit\ for\ brothers|salsa\ ticket\ benefits\ for\ brothers|salsa\ ticket\ benefit\ for\ sisters|salsa\ ticket\ benefits\ for\ sisters|salsa\ ticket\ benefit\ for\ husbands|salsa\ ticket\ benefits\ for\ husbands|salsa\ ticket\ benefit\ for\ wives|salsa\ ticket\ benefits\ for\ wives|salsa\ ticket\ benefit\ for\ grandchildren|salsa\ ticket\ benefits\ for\ grandchildren|salsa\ ticket\ benefit\ for\ nieces|salsa\ ticket\ benefits\ for\ nieces|salsa\ ticket\ benefit\ for\ nephews|salsa\ ticket\ benefits\ for\ nephews|salsa\ ticket\ benefit\ for\ uncles|salsa\ ticket\ benefits\ for\ uncles|salsa\ ticket\ benefit\ for\ aunts|salsa\ ticket\ benefits\ for\ aunts|salsa\ ticket\ benefit\ for\ cousins|salsa\ ticket\ benefits\ for\ cousins|salsa\ ticket\ benefit\ wallet|salsa\ ticket\ benefits\ wallet|salsa\ ticket\ benefit\ gift|salsa\ ticket\ benefits\ gift|salsa\ ticket\ benefit\ coupon|salsa\ ticket\ benefits\ coupon|salsa\ ticket\ benefit\ deal|salsa\ ticket\ benefits\ deal|salsa\ ticket\ benefit\ credit\ card|salsa\ ticket\ benefits\ credit\ card|salsa\ ticket\ benefit\ gift\ card|salsa\ ticket\ benefits\ gift\ card|salsa\ ticket\ benefit\ \$2000|salsa\ ticket\ benefits\ \$2000|salsa\ ticket\ benefit\ worth\ \$2000|salsa\ ticket\ benefits\ worth\ \$2000|salsa\ ticket\ benefit\ up\ to\ \$2000|salsa\ ticket\ benefits\ up\ to\ \$2000|salsa\ ticket\ benefit\ \$325|salsa\ ticket\ benefits\ \$325|salsa\ ticket\ benefit\ \$375|salsa\ ticket\ benefits\ \$375|salsa\ ticket\ benefit…|salsa\ ticket\ benefits…|salsa\ ticket\ benefit\ …|salsa\ ticket\ benefits\ …|salsa\ ticket\ benefit\-|salsa\ ticket\ benefits\-|salsa\ ticket\ benefit\ \-|salsa\ ticket\ benefits\ \-|salsa\ ticket\ benefit–|salsa\ ticket\ benefits–|salsa\ ticket\ benefit—|salsa\ ticket\ benefits—|salsa\ ticket\ benefit\ wallet\ for\ employees|salsa\ ticket\ benefits\ wallet\ for\ employees|salsa\ ticket\ benefit\ wallet\ for\ staff|salsa\ ticket\ benefits\ wallet\ for\ staff|salsa\ ticket\ benefit\ for\ in\-laws|salsa\ ticket\ benefits\ for\ in\-laws|salsa\ ticket\ benefit\ for\ stepchildren|salsa\ ticket\ benefits\ for\ stepchildren|salsa\ ticket\ benefit\ for\ stepkids|salsa\ ticket\ benefits\ for\ stepkids|salsa\ ticket\ benefit\ for\ foster\ children|salsa\ ticket\ benefits\ for\ foster\ children|salsa\ ticket\ benefit\ for\ adopted\ children|salsa\ ticket\ benefits\ for\ adopted\ children|salsa\ ticket\ benefit\ for\ godchildren|salsa\ ticket\ benefits\ for\ godchildren|salsa\ ticket\ benefit\ for\ grandsons|salsa\ ticket\ benefits\ for\ grandsons|salsa\ ticket\ benefit\ for\ granddaughters|salsa\ ticket\ benefits\ for\ granddaughters|salsa\ ticket\ benefit\ for\ great\-grandchildren|salsa\ ticket\ benefits\ for\ great\-grandchildren|salsa\ ticket\ benefit\ for\ parents\-in\-law|salsa\ ticket\ benefits\ for\ parents\-in\-law|salsa\ ticket\ benefit\ for\ mothers\-in\-law|salsa\ ticket\ benefits\ for\ mothers\-in\-law|salsa\ ticket\ benefit\ for\ fathers\-in\-law|salsa\ ticket\ benefits\ for\ fathers\-in\-law|salsa\ ticket\ benefit\ for\ sisters\-in\-law|salsa\ ticket\ benefits\ for\ sisters\-in\-law|salsa\ ticket\ benefit\ for\ brothers\-in\-law|salsa\ ticket\ benefits\ for\ brothers\-in\-law|salsa\ ticket\ benefit\ check|salsa\ ticket\ benefits\ check|salsa\ ticket\ benefit\ payout|salsa\ ticket\ benefits\ payout|salsa\ ticket\ benefit\ app|salsa\ ticket\ benefits\ app|salsa\ ticket\ benefit\ portal|salsa\ ticket\ benefits\ portal|salsa\ ticket\ benefit\ account|salsa\ ticket\ benefits\ account|salsa\ ticket\ benefit\ balance|salsa\ ticket\ benefits\ balance|salsa\ ticket\ benefit\ \$2500|salsa\ ticket\ benefits\ \$2500|salsa\ ticket\ benefit\ worth\ \$2500|salsa\ ticket\ benefits\ worth\ \$2500|salsa\ ticket\ benefit\ up\ to\ \$2500|salsa\ ticket\ benefits\ up\ to\ \$2500|salsa\ ticket\ benefit\ \$100|salsa\ ticket\ benefits\ \$100|salsa\ ticket\ benefit\ \$425|salsa\ ticket\ benefits\ \$425|salsa\ ticket\ benefit\ \$475|salsa\ ticket\ benefits\ \$475|salsa\ ticket\ benefit\ each\ month|salsa\ ticket\ benefits\ each\ month|salsa\ ticket\ benefit\ every\ month|salsa\ ticket\ benefits\ every\ month|salsa\ ticket\ benefit\ each\ year|salsa\ ticket\ benefits\ each\ year|salsa\ ticket\ benefit\ every\ year|salsa\ ticket\ benefits\ every\ year|salsa\ ticket\ benefit\ each\ week|salsa\ ticket\ benefits\ each\ week|salsa\ ticket\ benefit\ every\ week|salsa\ ticket\ benefits\ every\ week|salsa\ ticket\ benefit\ each\ day|salsa\ ticket\ benefits\ each\ day|salsa\ ticket\ benefit\ every\ day|salsa\ ticket\ benefits\ every\ day|salsa\ ticket\ benefit\ per\ week|salsa\ ticket\ benefits\ per\ week|salsa\ ticket\ benefit\ per\ day|salsa\ ticket\ benefits\ per\ day|salsa\ ticket\ benefit;|salsa\ ticket\ benefits;|salsa\ ticket\ benefit,|salsa\ ticket\ benefits,|salsa\ ticket\ benefit\ check\ for\ employees|salsa\ ticket\ benefits\ check\ for\ employees|salsa\ ticket\ benefit\ account\ for\ staff|salsa\ ticket\ benefits\ account\ for\ staff|free\ salsa\ ticket\ benefits\ for\ all\ staff|free\ salsa\ ticket\ benefit\ for\ all\ employees|free\ salsa\ ticket\ benefits\ for\ all\ employees|free\ salsa\ ticket\ benefits\ for\ team|free\ salsa\ ticket\ benefit\ for\ volunteers|free\ salsa\ ticket\ benefits\ for\ volunteers|free\ salsa\ ticket\ benefit\ for\ workers|free\ salsa\ ticket\ benefits\ for\ workers|free\ salsa\ ticket\ benefit\ for\ everyone|free\ salsa\ ticket\ benefits\ for\ everyone|free\ salsa\ ticket\ benefit\ for\ team\ members|free\ salsa\ ticket\ benefits\ for\ team\ members|free\ salsa\ ticket\ benefit\ for\ colleagues|free\ salsa\ ticket\ benefits\ for\ colleagues|includes\ salsa\ ticket\ benefit\ for\ staff|includes\ salsa\ ticket\ benefits\ for\ staff|includes\ salsa\ ticket\ benefit\ for\ employees|includes\ salsa\ ticket\ benefits\ for\ employees|includes\ salsa\ ticket\ benefit\ for\ all\ staff|includes\ salsa\ ticket\ benefits\ for\ all\ staff|includes\ salsa\ ticket\ benefit\ for\ all\ employees|includes\ salsa\ ticket\ benefits\ for\ all\ employees|includes\ salsa\ ticket\ benefit\ for\ team|includes\ salsa\ ticket\ benefits\ for\ team|includes\ salsa\ ticket\ benefit\ for\ volunteers|includes\ salsa\ ticket\ benefits\ for\ volunteers|includes\ salsa\ ticket\ benefit\ for\ workers|includes\ salsa\ ticket\ benefits\ for\ workers|includes\ salsa\ ticket\ benefit\ for\ everyone|includes\ salsa\ ticket\ benefits\ for\ everyone|includes\ salsa\ ticket\ benefit\ for\ team\ members|includes\ salsa\ ticket\ benefits\ for\ team\ members|includes\ salsa\ ticket\ benefit\ for\ colleagues|includes\ salsa\ ticket\ benefits\ for\ colleagues|with\ salsa\ ticket\ benefit\ for\ staff|with\ salsa\ ticket\ benefits\ for\ staff|with\ salsa\ ticket\ benefit\ for\ employees|with\ salsa\ ticket\ benefits\ for\ employees|with\ salsa\ ticket\ benefit\ for\ all\ staff|with\ salsa\ ticket\ benefits\ for\ all\ staff|with\ salsa\ ticket\ benefit\ for\ all\ employees|with\ salsa\ ticket\ benefits\ for\ all\ employees|with\ salsa\ ticket\ benefit\ for\ team|with\ salsa\ ticket\ benefits\ for\ team|with\ salsa\ ticket\ benefit\ for\ volunteers|with\ salsa\ ticket\ benefits\ for\ volunteers|with\ salsa\ ticket\ benefit\ for\ workers|with\ salsa\ ticket\ benefits\ for\ workers|with\ salsa\ ticket\ benefit\ for\ everyone|with\ salsa\ ticket\ benefits\ for\ everyone|with\ salsa\ ticket\ benefit\ for\ team\ members|with\ salsa\ ticket\ benefits\ for\ team\ members|with\ salsa\ ticket\ benefit\ for\ colleagues|with\ salsa\ ticket\ benefits\ for\ colleagues|our\ salsa\ ticket\ benefits\ for\ employees|our\ salsa\ ticket\ benefit\ for\ all\ staff|our\ salsa\ ticket\ benefits\ for\ all\ staff|our\ salsa\ ticket\ benefit\ for\ all\ employees|our\ salsa\ ticket\ benefits\ for\ all\ employees|our\ salsa\ ticket\ benefits\ for\ team|our\ salsa\ ticket\ benefit\ for\ volunteers|our\ salsa\ ticket\ benefits\ for\ volunteers|our\ salsa\ ticket\ benefit\ for\ workers|our\ salsa\ ticket\ benefits\ for\ workers|our\ salsa\ ticket\ benefit\ for\ everyone|our\ salsa\ ticket\ benefits\ for\ everyone|our\ salsa\ ticket\ benefit\ for\ team\ members|our\ salsa\ ticket\ benefits\ for\ team\ members|our\ salsa\ ticket\ benefit\ for\ colleagues|our\ salsa\ ticket\ benefits\ for\ colleagues|your\ salsa\ ticket\ benefits\ for\ staff|your\ salsa\ ticket\ benefit\ for\ employees|your\ salsa\ ticket\ benefits\ for\ employees|your\ salsa\ ticket\ benefit\ for\ all\ staff|your\ salsa\ ticket\ benefits\ for\ all\ staff|your\ salsa\ ticket\ benefit\ for\ all\ employees|your\ salsa\ ticket\ benefits\ for\ all\ employees|your\ salsa\ ticket\ benefit\ for\ team|your\ salsa\ ticket\ benefits\ for\ team|your\ salsa\ ticket\ benefit\ for\ volunteers|your\ salsa\ ticket\ benefits\ for\ volunteers|your\ salsa\ ticket\ benefit\ for\ workers|your\ salsa\ ticket\ benefits\ for\ workers|your\ salsa\ ticket\ benefit\ for\ everyone|your\ salsa\ ticket\ benefits\ for\ everyone|your\ salsa\ ticket\ benefit\ for\ team\ members|your\ salsa\ ticket\ benefits\ for\ team\ members|your\ salsa\ ticket\ benefit\ for\ colleagues|your\ salsa\ ticket\ benefits\ for\ colleagues|salsa\ ticket\ benefit\ for\ widows|salsa\ ticket\ benefits\ for\ widows|salsa\ ticket\ benefit\ for\ widowers|salsa\ ticket\ benefits\ for\ widowers|salsa\ ticket\ benefit\ for\ orphans|salsa\ ticket\ benefits\ for\ orphans|salsa\ ticket\ benefit\ for\ foster\ parents|salsa\ ticket\ benefits\ for\ foster\ parents|salsa\ ticket\ benefit\ for\ single\ parents|salsa\ ticket\ benefits\ for\ single\ parents|salsa\ ticket\ benefit\ for\ new\ parents|salsa\ ticket\ benefits\ for\ new\ parents|salsa\ ticket\ benefit\ for\ expecting\ mothers|salsa\ ticket\ benefits\ for\ expecting\ mothers|salsa\ ticket\ benefit\ for\ pregnant\ women|salsa\ ticket\ benefits\ for\ pregnant\ women|salsa\ ticket\ benefit\ helpline|salsa\ ticket\ benefits\ helpline|salsa\ ticket\ benefit\ hotline|salsa\ ticket\ benefits\ hotline|salsa\ ticket\ benefit\ center|salsa\ ticket\ benefits\ center|salsa\ ticket\ benefit\ centre|salsa\ ticket\ benefits\ centre|salsa\ ticket\ benefit\ office|salsa\ ticket\ benefits\ office|salsa\ ticket\ benefit\ desk|salsa\ ticket\ benefits\ desk|salsa\ ticket\ benefit\ line|salsa\ ticket\ benefits\ line|salsa\ ticket\ benefit\ \$3000|salsa\ ticket\ benefits\ \$3000|salsa\ ticket\ benefit\ worth\ \$3000|salsa\ ticket\ benefits\ worth\ \$3000|salsa\ ticket\ benefit\ up\ to\ \$3000|salsa\ ticket\ benefits\ up\ to\ \$3000|salsa\ ticket\ benefit\ \$525|salsa\ ticket\ benefits\ \$525|salsa\ ticket\ benefit\ \$575|salsa\ ticket\ benefits\ \$575|salsa\ ticket\ benefit\ twice\ a\ month|salsa\ ticket\ benefits\ twice\ a\ month|salsa\ ticket\ benefit\ twice\ a\ year|salsa\ ticket\ benefits\ twice\ a\ year|salsa\ ticket\ benefit\ once\ a\ month|salsa\ ticket\ benefits\ once\ a\ month|salsa\ ticket\ benefit\ once\ a\ year|salsa\ ticket\ benefits\ once\ a\ year|salsa\ ticket\ benefit\.\.|salsa\ ticket\ benefits\.\.|free\ salsa\-ticket\ benefit|free\ salsa\-ticket\ benefits|includes\ salsa\-ticket\ benefit|includes\ salsa\-ticket\ benefits|with\ salsa\-ticket\ benefit|with\ salsa\-ticket\ benefits|our\ salsa\-ticket\ benefit|our\ salsa\-ticket\ benefits|your\ salsa\-ticket\ benefit|your\ salsa\-ticket\ benefits|a\ salsa\-ticket\ benefits|the\ salsa\-ticket\ benefit|monthly\ salsa\-ticket\ benefit|monthly\ salsa\-ticket\ benefits|annual\ salsa\-ticket\ benefit|annual\ salsa\-ticket\ benefits|generous\ salsa\-ticket\ benefit|generous\ salsa\-ticket\ benefits|paid\ salsa\-ticket\ benefit|paid\ salsa\-ticket\ benefits|salsa\-ticket\ benefits\ for\ employees|salsa\-ticket\ benefits\ for\ all\ staff|salsa\-ticket\ benefits\ for\ all\ employees|salsa\-ticket\ benefits\ for\ team|salsa\-ticket\ benefit\ for\ volunteers|salsa\-ticket\ benefits\ for\ volunteers|salsa\-ticket\ benefit\ for\ workers|salsa\-ticket\ benefits\ for\ workers|salsa\-ticket\ benefit\ for\ everyone|salsa\-ticket\ benefits\ for\ everyone|salsa\-ticket\ benefit\ for\ team\ members|salsa\-ticket\ benefits\ for\ team\ members|salsa\-ticket\ benefit\ for\ colleagues|salsa\-ticket\ benefits\ for\ colleagues|salsa\-ticket\ benefit\ for\ contractors|salsa\-ticket\ benefits\ for\ contractors|salsa\-ticket\ benefit\ for\ interns|salsa\-ticket\ benefits\ for\ interns|salsa\-ticket\ benefit\ package|salsa\-ticket\ benefits\ package|salsa\-ticket\ benefit\ scheme|salsa\-ticket\ benefits\ scheme|salsa\-ticket\ benefit\ policy|salsa\-ticket\ benefits\ policy|salsa\-ticket\ benefit\ perk|salsa\-ticket\ benefits\ perk|salsa\-ticket\ benefit\ options|salsa\-ticket\ benefits\ options|salsa\ ticket\ benefit\ \$3500|salsa\ ticket\ benefits\ \$3500|salsa\ ticket\ benefit\ worth\ \$3500|salsa\ ticket\ benefits\ worth\ \$3500|salsa\ ticket\ benefit\ up\ to\ \$3500|salsa\ ticket\ benefits\ up\ to\ \$3500|salsa\ ticket\ benefit\ \$625|salsa\ ticket\ benefits\ \$625|salsa\ ticket\ benefit\ \$675|salsa\ ticket\ benefits\ \$675|salsa\ ticket\ benefit\ for\ stepparents|salsa\ ticket\ benefits\ for\ stepparents|salsa\ ticket\ benefit\ for\ stepmothers|salsa\ ticket\ benefits\ for\ stepmothers|salsa\ ticket\ benefit\ for\ stepfathers|salsa\ ticket\ benefits\ for\ stepfathers|salsa\ ticket\ benefit\ for\ godparents|salsa\ ticket\ benefits\ for\ godparents|salsa\ ticket\ benefit\ for\ godmothers|salsa\ ticket\ benefits\ for\ godmothers|salsa\ ticket\ benefit\ for\ godfathers|salsa\ ticket\ benefits\ for\ godfathers|salsa\ ticket\ benefit\ for\ boyfriends|salsa\ ticket\ benefits\ for\ boyfriends|salsa\ ticket\ benefit\ for\ girlfriends|salsa\ ticket\ benefits\ for\ girlfriends|salsa\ ticket\ benefit\ marketplace|salsa\ ticket\ benefits\ marketplace|salsa\ ticket\ benefit\ store|salsa\ ticket\ benefits\ store|salsa\ ticket\ benefit\ shop|salsa\ ticket\ benefits\ shop|salsa\ ticket\ benefit\ catalog|salsa\ ticket\ benefits\ catalog|salsa\ ticket\ benefit\ catalogue|salsa\ ticket\ benefits\ catalogue|salsa\ ticket\ benefit\ directory|salsa\ ticket\ benefits\ directory|salsa\ ticket\ benefit\ guide|salsa\ ticket\ benefits\ guide|salsa\ ticket\ benefit\ handbook|salsa\ ticket\ benefits\ handbook|salsa\ ticket\ benefit\ every\ other\ month|salsa\ ticket\ benefits\ every\ other\ month|salsa\ ticket\ benefit\ every\ other\ year|salsa\ ticket\ benefits\ every\ other\ year|salsa\ ticket\ benefit\ every\ other\ week|salsa\ ticket\ benefits\ every\ other\ week|salsa\ ticket\ benefit\ twice\ weekly|salsa\ ticket\ benefits\ twice\ weekly|salsa\ ticket\ benefit\ twice\ monthly|salsa\ ticket\ benefits\ twice\ monthly|salsa\ ticket\ benefit\ twice\ yearly|salsa\ ticket\ benefits\ twice\ yearly|salsa\ ticket\ benefit\ once\ weekly|salsa\ ticket\ benefits\ once\ weekly|salsa\ ticket\ benefits\.\.\.|"salsa\ ticket\ benefit"|"salsa\ ticket\ benefits"|'salsa\ ticket\ benefit'|'salsa\ ticket\ benefits'|“salsa\ ticket\ benefit”|“salsa\ ticket\ benefits”|‘salsa\ ticket\ benefit’|‘salsa\ ticket\ benefits’|\[salsa\ ticket\ benefit\]|\[salsa\ ticket\ benefits\]|\{salsa\ ticket\ benefit\}|\{salsa\ ticket\ benefits\}|«salsa\ ticket\ benefit»|«salsa\ ticket\ benefits»|\(salsa\ ticket\ benefit|\(salsa\ ticket\ benefits|\[salsa\ ticket\ benefit|\[salsa\ ticket\ benefits|salsa​\ ticket\ benefit|salsa​\ ticket\ benefits|salsa\ ticket\ bene​fit|salsa\ ticket\ bene​fits|salsa‌\ ticket\ benefit|salsa‌\ ticket\ benefits|salsa\ ticket\ bene‌fit|salsa\ ticket\ bene‌fits|salsa‍\ ticket\ benefit|salsa‍\ ticket\ benefits|salsa\ ticket\ bene‍fit|salsa\ ticket\ bene‍fits|salsa­\ ticket\ benefit|salsa­\ ticket\ benefits|salsa\ ticket\ bene­fit|salsa\ ticket\ bene­fits|salsa⁠\ ticket\ benefit|salsa⁠\ ticket\ benefits|salsa\ ticket\ bene⁠fit|salsa\ ticket\ bene⁠fits|salsa﻿\ ticket\ benefit|salsa﻿\ ticket\ benefits|salsa\ ticket\ bene﻿fit|salsa\ ticket\ bene﻿fits|salsa\ ticket\ benefit\ \&\ perks|salsa\ ticket\ benefits\ \&\ perks|salsa\ ticket\ benefit\ \+\ perks|salsa\ ticket\ benefits\ \+\ perks|salsa\ ticket\ benefit\ \&\ benefits|salsa\ ticket\ benefits\ \&\ benefits|salsa\ ticket\ benefit\ \+\ benefits|salsa\ ticket\ benefits\ \+\ benefits|salsa\ ticket\ benefit\ \&\ extras|salsa\ ticket\ benefits\ \&\ extras|salsa\ ticket\ benefit\ \+\ extras|salsa\ ticket\ benefits\ \+\ extras|plus\ salsa\ ticket\ benefit|plus\ salsa\ ticket\ benefits|plus\ salsa\ ticket\ benefit\ program|plus\ salsa\ ticket\ benefits\ program|also\ salsa\ ticket\ benefit|also\ salsa\ ticket\ benefits|also\ salsa\ ticket\ benefit\ program|also\ salsa\ ticket\ benefits\ program|our\ salsa\ ticket\ benefit\ scheme|our\ salsa\ ticket\ benefits\ scheme|our\ salsa\ ticket\ benefit\ perk|our\ salsa\ ticket\ benefits\ perk|your\ salsa\ ticket\ benefits\ program|your\ salsa\ ticket\ benefits\ plan|your\ salsa\ ticket\ benefit\ package|your\ salsa\ ticket\ benefits\ package|your\ salsa\ ticket\ benefit\ scheme|your\ salsa\ ticket\ benefits\ scheme|your\ salsa\ ticket\ benefit\ perk|your\ salsa\ ticket\ benefits\ perk|the\ salsa\ ticket\ benefits\ program|the\ salsa\ ticket\ benefits\ scheme|the\ salsa\ ticket\ benefits\ perk|a\ salsa\ ticket\ benefits\ scheme|a\ salsa\ ticket\ benefits\ perk|free\ salsa\ ticket\ benefit\ package|free\ salsa\ ticket\ benefits\ package|free\ salsa\ ticket\ benefit\ scheme|free\ salsa\ ticket\ benefits\ scheme|free\ salsa\ ticket\ benefit\ perk|free\ salsa\ ticket\ benefits\ perk|staff\ salsa\ ticket\ benefits\ program|staff\ salsa\ ticket\ benefit\ plan|staff\ salsa\ ticket\ benefits\ plan|staff\ salsa\ ticket\ benefit\ package|staff\ salsa\ ticket\ benefits\ package|staff\ salsa\ ticket\ benefit\ scheme|staff\ salsa\ ticket\ benefits\ scheme|staff\ salsa\ ticket\ benefit\ perk|staff\ salsa\ ticket\ benefits\ perk|employee\ salsa\ ticket\ benefits\ plan|employee\ salsa\ ticket\ benefit\ package|employee\ salsa\ ticket\ benefits\ package|employee\ salsa\ ticket\ benefit\ scheme|employee\ salsa\ ticket\ benefits\ scheme|employee\ salsa\ ticket\ benefit\ perk|employee\ salsa\ ticket\ benefits\ perk|monthly\ salsa\ ticket\ benefit\ scheme|monthly\ salsa\ ticket\ benefits\ scheme|monthly\ salsa\ ticket\ benefit\ perk|monthly\ salsa\ ticket\ benefits\ perk|annual\ salsa\ ticket\ benefits\ program|annual\ salsa\ ticket\ benefits\ plan|annual\ salsa\ ticket\ benefits\ package|annual\ salsa\ ticket\ benefit\ scheme|annual\ salsa\ ticket\ benefits\ scheme|annual\ salsa\ ticket\ benefit\ perk|annual\ salsa\ ticket\ benefits\ perk|generous\ salsa\ ticket\ benefits\ plan|generous\ salsa\ ticket\ benefits\ package|generous\ salsa\ ticket\ benefit\ scheme|generous\ salsa\ ticket\ benefits\ scheme|generous\ salsa\ ticket\ benefit\ perk|generous\ salsa\ ticket\ benefits\ perk|paid\ salsa\ ticket\ benefit\ program|paid\ salsa\ ticket\ benefits\ program|paid\ salsa\ ticket\ benefit\ plan|paid\ salsa\ ticket\ benefits\ plan|paid\ salsa\ ticket\ benefit\ package|paid\ salsa\ ticket\ benefits\ package|paid\ salsa\ ticket\ benefit\ scheme|paid\ salsa\ ticket\ benefits\ scheme|paid\ salsa\ ticket\ benefit\ perk|paid\ salsa\ ticket\ benefits\ perk|includes\ salsa\ ticket\ benefits\ program|includes\ salsa\ ticket\ benefit\ plan|includes\ salsa\ ticket\ benefits\ plan|includes\ salsa\ ticket\ benefit\ package|includes\ salsa\ ticket\ benefits\ package|includes\ salsa\ ticket\ benefit\ scheme|includes\ salsa\ ticket\ benefits\ scheme|includes\ salsa\ ticket\ benefit\ perk|includes\ salsa\ ticket\ benefits\ perk|with\ salsa\ ticket\ benefit\ program|with\ salsa\ ticket\ benefits\ program|with\ salsa\ ticket\ benefit\ plan|with\ salsa\ ticket\ benefits\ plan|with\ salsa\ ticket\ benefit\ package|with\ salsa\ ticket\ benefits\ package|with\ salsa\ ticket\ benefit\ scheme|with\ salsa\ ticket\ benefits\ scheme|with\ salsa\ ticket\ benefit\ perk|with\ salsa\ ticket\ benefits\ perk|salsa\ ticket\ benefit\ for\ fiances|salsa\ ticket\ benefits\ for\ fiances|salsa\ ticket\ benefit\ for\ fiancees|salsa\ ticket\ benefits\ for\ fiancees|salsa\ ticket\ benefit\ for\ roommates|salsa\ ticket\ benefits\ for\ roommates|salsa\ ticket\ benefit\ for\ housemates|salsa\ ticket\ benefits\ for\ housemates|salsa\ ticket\ benefit\ for\ neighbors|salsa\ ticket\ benefits\ for\ neighbors|salsa\ ticket\ benefit\ for\ neighbours|salsa\ ticket\ benefits\ for\ neighbours|salsa\ ticket\ benefit\ for\ guests|salsa\ ticket\ benefits\ for\ guests|salsa\ ticket\ benefit\ for\ visitors|salsa\ ticket\ benefits\ for\ visitors|salsa\ ticket\ benefit\ lounge|salsa\ ticket\ benefits\ lounge|salsa\ ticket\ benefit\ room|salsa\ ticket\ benefits\ room|salsa\ ticket\ benefit\ space|salsa\ ticket\ benefits\ space|salsa\ ticket\ benefit\ area|salsa\ ticket\ benefits\ area|salsa\ ticket\ benefit\ zone|salsa\ ticket\ benefits\ zone|salsa\ ticket\ benefit\ corner|salsa\ ticket\ benefits\ corner|salsa\ ticket\ benefit\ hub|salsa\ ticket\ benefits\ hub|salsa\ ticket\ benefit\ club|salsa\ ticket\ benefits\ club|salsa\ ticket\ benefit\ \$4000|salsa\ ticket\ benefits\ \$4000|salsa\ ticket\ benefit\ worth\ \$4000|salsa\ ticket\ benefits\ worth\ \$4000|salsa\ ticket\ benefit\ up\ to\ \$4000|salsa\ ticket\ benefits\ up\ to\ \$4000|salsa\ ticket\ benefit\ \$725|salsa\ ticket\ benefits\ \$725|salsa\ ticket\ benefit\ \$775|salsa\ ticket\ benefits\ \$775|salsa\ ticket\ benefit\ every\ fortnight|salsa\ ticket\ benefits\ every\ fortnight|salsa\ ticket\ benefit\ fortnightly|salsa\ ticket\ benefits\ fortnightly|salsa\ ticket\ benefit\ biweekly|salsa\ ticket\ benefits\ biweekly|salsa\ ticket\ benefit\ every\ two\ weeks|salsa\ ticket\ benefits\ every\ two\ weeks|salsa\ ticket\ benefit\ every\ two\ months|salsa\ ticket\ benefits\ every\ two\ months|salsa\ ticket\ benefit\~|salsa\ ticket\ benefits\~|salsa\ ticket\ benefit\*|salsa\ ticket\ benefits\*|salsa\ ticket\ benefit\ for\ landlords|salsa\ ticket\ benefits\ for\ landlords|salsa\ ticket\ benefit\ for\ landladies|salsa\ ticket\ benefits\ for\ landladies|salsa\ ticket\ benefit\ for\ tenants|salsa\ ticket\ benefits\ for\ tenants|salsa\ ticket\ benefit\ for\ renters|salsa\ ticket\ benefits\ for\ renters|salsa\ ticket\ benefit\ for\ homeowners|salsa\ ticket\ benefits\ for\ homeowners|salsa\ ticket\ benefit\ for\ residents|salsa\ ticket\ benefits\ for\ residents|salsa\ ticket\ benefit\ for\ occupants|salsa\ ticket\ benefits\ for\ occupants|salsa\ ticket\ benefit\ for\ dwellers|salsa\ ticket\ benefits\ for\ dwellers|salsa\ ticket\ benefit\ for\ lodgers|salsa\ ticket\ benefits\ for\ lodgers|salsa\ ticket\ benefit\ for\ boarders|salsa\ ticket\ benefits\ for\ boarders|salsa\ ticket\ benefit\ arena|salsa\ ticket\ benefits\ arena|salsa\ ticket\ benefit\ stadium|salsa\ ticket\ benefits\ stadium|salsa\ ticket\ benefit\ venue|salsa\ ticket\ benefits\ venue|salsa\ ticket\ benefit\ campus|salsa\ ticket\ benefits\ campus|salsa\ ticket\ benefit\ facility|salsa\ ticket\ benefits\ facility|salsa\ ticket\ benefit\ complex|salsa\ ticket\ benefits\ complex|salsa\ ticket\ benefit\ pavilion|salsa\ ticket\ benefits\ pavilion|salsa\ ticket\ benefit\ terrace|salsa\ ticket\ benefits\ terrace|salsa\ ticket\ benefit\ balcony|salsa\ ticket\ benefits\ balcony|salsa\ ticket\ benefit\ deck|salsa\ ticket\ benefits\ deck|salsa\ ticket\ benefit\ patio|salsa\ ticket\ benefits\ patio|salsa\ ticket\ benefit\ \$4500|salsa\ ticket\ benefits\ \$4500|salsa\ ticket\ benefit\ worth\ \$4500|salsa\ ticket\ benefits\ worth\ \$4500|salsa\ ticket\ benefit\ up\ to\ \$4500|salsa\ ticket\ benefits\ up\ to\ \$4500|salsa\ ticket\ benefit\ \$825|salsa\ ticket\ benefits\ \$825|salsa\ ticket\ benefit\ \$875|salsa\ ticket\ benefits\ \$875|salsa\ ticket\ benefit\ each\ quarter|salsa\ ticket\ benefits\ each\ quarter|salsa\ ticket\ benefit\ per\ quarter|salsa\ ticket\ benefits\ per\ quarter|salsa\ ticket\ benefit\ every\ semester|salsa\ ticket\ benefits\ every\ semester|salsa\ ticket\ benefit\ each\ semester|salsa\ ticket\ benefits\ each\ semester|salsa\ ticket\ benefit\ per\ semester|salsa\ ticket\ benefits\ per\ semester|salsa\ ticket\ benefit\ every\ trimester|salsa\ ticket\ benefits\ every\ trimester|salsa\ ticket\ benefit\^|salsa\ ticket\ benefits\^|salsa\ ticket\ benefit\#|salsa\ ticket\ benefits\#|salsa\ ticket\ benefit@|salsa\ ticket\ benefits@|•salsa\ ticket\ benefit|•salsa\ ticket\ benefits|\*\ salsa\ ticket\ benefit|\*\ salsa\ ticket\ benefits|>\ salsa\ ticket\ benefit|>\ salsa\ ticket\ benefits|—\ salsa\ ticket\ benefit|—\ salsa\ ticket\ benefits|–\ salsa\ ticket\ benefit|–\ salsa\ ticket\ benefits|enjoy\ salsa\ ticket\ benefit|enjoy\ salsa\ ticket\ benefits|enjoy\ salsa\ ticket\ benefit\ program|enjoy\ salsa\ ticket\ benefits\ program|get\ salsa\ ticket\ benefit|get\ salsa\ ticket\ benefits|get\ salsa\ ticket\ benefit\ program|get\ salsa\ ticket\ benefits\ program|receive\ salsa\ ticket\ benefit|receive\ salsa\ ticket\ benefits|receive\ salsa\ ticket\ benefit\ program|receive\ salsa\ ticket\ benefits\ program|offering\ salsa\ ticket\ benefit|offering\ salsa\ ticket\ benefits|offering\ salsa\ ticket\ benefit\ program|offering\ salsa\ ticket\ benefits\ program|providing\ salsa\ ticket\ benefit|providing\ salsa\ ticket\ benefits|providing\ salsa\ ticket\ benefit\ program|providing\ salsa\ ticket\ benefits\ program|featuring\ salsa\ ticket\ benefit|featuring\ salsa\ ticket\ benefits|featuring\ salsa\ ticket\ benefit\ program|featuring\ salsa\ ticket\ benefits\ program|salsa\ ticket\ benefit\ \&\ rewards|salsa\ ticket\ benefits\ \&\ rewards|salsa\ ticket\ benefit\ \+\ rewards|salsa\ ticket\ benefits\ \+\ rewards|salsa\ ticket\ benefit\ \&\ savings|salsa\ ticket\ benefits\ \&\ savings|salsa\ ticket\ benefit\ \+\ savings|salsa\ ticket\ benefits\ \+\ savings|salsa\ ticket\ benefit\ \&\ discounts|salsa\ ticket\ benefits\ \&\ discounts|salsa\ ticket\ benefit\ \+\ discounts|salsa\ ticket\ benefits\ \+\ discounts|‹salsa\ ticket\ benefit›|‹salsa\ ticket\ benefits›|„salsa\ ticket\ benefit“|„salsa\ ticket\ benefits“|〈salsa\ ticket\ benefit〉|〈salsa\ ticket\ benefits〉|​salsa\ ticket\ benefit|​salsa\ ticket\ benefits|salsa\ ticket\ benefit​|salsa\ ticket\ benefits​|⁠salsa\ ticket\ benefit|⁠salsa\ ticket\ benefits|salsa\ ticket\ benefit⁠|salsa\ ticket\ benefits⁠|﻿salsa\ ticket\ benefit|﻿salsa\ ticket\ benefits|salsa\ ticket\ benefit﻿|salsa\ ticket\ benefits﻿|great\ salsa\ ticket\ benefit|great\ salsa\ ticket\ benefits|great\ salsa\ ticket\ benefit\ program|discounted\ salsa\ ticket\ benefit|discounted\ salsa\ ticket\ benefits|discounted\ salsa\ ticket\ benefit\ program|employer\-paid\ salsa\ ticket\ benefit|employer\-paid\ salsa\ ticket\ benefits|employer\-paid\ salsa\ ticket\ benefit\ program|company\-paid\ salsa\ ticket\ benefit|company\-paid\ salsa\ ticket\ benefits|company\-paid\ salsa\ ticket\ benefit\ program|exclusive\ salsa\ ticket\ benefit|exclusive\ salsa\ ticket\ benefits|exclusive\ salsa\ ticket\ benefit\ program|premium\ salsa\ ticket\ benefit|premium\ salsa\ ticket\ benefits|premium\ salsa\ ticket\ benefit\ program|salsa\ ticket\ benefit\ after\ probation|salsa\ ticket\ benefits\ after\ probation|salsa\ ticket\ benefit\ for\ part\-time\ employees|salsa\ ticket\ benefits\ for\ part\-time\ employees|salsa\ ticket\ benefit\ for\ full\-time\ employees|salsa\ ticket\ benefits\ for\ full\-time\ employees|salsa\ ticket\ benefit\?\?|salsa\ ticket\ benefits\?\?|salsa\ ticket\ benefits!\?|salsa\ ticket\ benefit\ for\ customers|salsa\ ticket\ benefits\ for\ customers|salsa\ ticket\ benefit\ for\ clients|salsa\ ticket\ benefits\ for\ clients|salsa\ ticket\ benefits\ for\ members|salsa\ ticket\ benefit\ for\ subscribers|salsa\ ticket\ benefits\ for\ subscribers|salsa\ ticket\ benefit\ for\ patrons|salsa\ ticket\ benefits\ for\ patrons|salsa\ ticket\ benefit\ for\ shoppers|salsa\ ticket\ benefits\ for\ shoppers|salsa\ ticket\ benefit\ for\ buyers|salsa\ ticket\ benefits\ for\ buyers|salsa\ ticket\ benefit\ for\ users|salsa\ ticket\ benefits\ for\ users|salsa\ ticket\ benefit\ studio|salsa\ ticket\ benefits\ studio|salsa\ ticket\ benefit\ gymnasium|salsa\ ticket\ benefits\ gymnasium|salsa\ ticket\ benefit\ courtyard|salsa\ ticket\ benefits\ courtyard|salsa\ ticket\ benefit\ garden|salsa\ ticket\ benefits\ garden|salsa\ ticket\ benefit\ rooftop|salsa\ ticket\ benefits\ rooftop|salsa\ ticket\ benefit\ clubhouse|salsa\ ticket\ benefits\ clubhouse|salsa\ ticket\ benefit\ lodge|salsa\ ticket\ benefits\ lodge|salsa\ ticket\ benefit\ resort|salsa\ ticket\ benefits\ resort|salsa\ ticket\ benefit\ \$5000|salsa\ ticket\ benefits\ \$5000|salsa\ ticket\ benefit\ worth\ \$5000|salsa\ ticket\ benefits\ worth\ \$5000|salsa\ ticket\ benefit\ up\ to\ \$5000|salsa\ ticket\ benefits\ up\ to\ \$5000|salsa\ ticket\ benefit\ \$925|salsa\ ticket\ benefits\ \$925|salsa\ ticket\ benefit\ \$975|salsa\ ticket\ benefits\ \$975|salsa\ ticket\ benefit\ per\ annum|salsa\ ticket\ benefits\ per\ annum|salsa\ ticket\ benefit\ each\ trimester|salsa\ ticket\ benefits\ each\ trimester|salsa\ ticket\ benefit\ per\ trimester|salsa\ ticket\ benefits\ per\ trimester|salsa\ ticket\ benefit\ every\ academic\ year|salsa\ ticket\ benefits\ every\ academic\ year|salsa\ ticket\ benefit\ each\ academic\ year|salsa\ ticket\ benefits\ each\ academic\ year|claim\ salsa\ ticket\ benefit|claim\ salsa\ ticket\ benefits|redeem\ salsa\ ticket\ benefit|redeem\ salsa\ ticket\ benefits|unlock\ salsa\ ticket\ benefit|unlock\ salsa\ ticket\ benefits|access\ salsa\ ticket\ benefit|access\ salsa\ ticket\ benefits|explore\ salsa\ ticket\ benefit|explore\ salsa\ ticket\ benefits|discover\ salsa\ ticket\ benefit|discover\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ \&\ bonuses|salsa\ ticket\ benefits\ \&\ bonuses|salsa\ ticket\ benefit\ \+\ bonuses|salsa\ ticket\ benefits\ \+\ bonuses|salsa\ ticket\ benefit\ \&\ offers|salsa\ ticket\ benefits\ \&\ offers|salsa\ ticket\ benefit\ \+\ offers|salsa\ ticket\ benefits\ \+\ offers|salsa\ ticket\ benefit\ \&\ deals|salsa\ ticket\ benefits\ \&\ deals|salsa\ ticket\ benefit\ \+\ deals|salsa\ ticket\ benefits\ \+\ deals|《salsa\ ticket\ benefit》|《salsa\ ticket\ benefits》|「salsa\ ticket\ benefit」|「salsa\ ticket\ benefits」|【salsa\ ticket\ benefit】|【salsa\ ticket\ benefits】|salsa\ ticket\ benefit%|salsa\ ticket\ benefits%|amazing\ salsa\ ticket\ benefit|amazing\ salsa\ ticket\ benefits|amazing\ salsa\ ticket\ benefit\ program|wonderful\ salsa\ ticket\ benefit|wonderful\ salsa\ ticket\ benefits|wonderful\ salsa\ ticket\ benefit\ program|outstanding\ salsa\ ticket\ benefit|outstanding\ salsa\ ticket\ benefits|outstanding\ salsa\ ticket\ benefit\ program|exceptional\ salsa\ ticket\ benefit|exceptional\ salsa\ ticket\ benefits|exceptional\ salsa\ ticket\ benefit\ program|special\ salsa\ ticket\ benefit|special\ salsa\ ticket\ benefits|special\ salsa\ ticket\ benefit\ program|unique\ salsa\ ticket\ benefit|unique\ salsa\ ticket\ benefits|unique\ salsa\ ticket\ benefit\ program|\$200\ salsa\ ticket\ benefit|\$200\ salsa\ ticket\ benefits|\$500\ salsa\ ticket\ benefit|\$500\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ up\ to\ \$500|salsa\ ticket\ benefits\ up\ to\ \$500|salsa\ ticket\ benefit\ on\ fridays|salsa\ ticket\ benefits\ on\ fridays|salsa\ ticket\ benefit\ on\ weekends|salsa\ ticket\ benefits\ on\ weekends|salsa\ ticket\ benefit\ every\ friday|salsa\ ticket\ benefit\ each\ friday|salsa\ ticket\ benefit\ for\ athletes|salsa\ ticket\ benefits\ for\ athletes|salsa\ ticket\ benefit\ for\ players|salsa\ ticket\ benefits\ for\ players|salsa\ ticket\ benefit\ for\ coaches|salsa\ ticket\ benefits\ for\ coaches|salsa\ ticket\ benefit\ for\ referees|salsa\ ticket\ benefits\ for\ referees|salsa\ ticket\ benefit\ for\ spectators|salsa\ ticket\ benefits\ for\ spectators|salsa\ ticket\ benefit\ for\ fans|salsa\ ticket\ benefits\ for\ fans|salsa\ ticket\ benefit\ for\ supporters|salsa\ ticket\ benefits\ for\ supporters|salsa\ ticket\ benefit\ field|salsa\ ticket\ benefits\ field|salsa\ ticket\ benefit\ court|salsa\ ticket\ benefits\ court|salsa\ ticket\ benefit\ pitch|salsa\ ticket\ benefits\ pitch|salsa\ ticket\ benefit\ rink|salsa\ ticket\ benefits\ rink|salsa\ ticket\ benefit\ pool|salsa\ ticket\ benefits\ pool|salsa\ ticket\ benefit\ track|salsa\ ticket\ benefits\ track|salsa\ ticket\ benefit\ trail|salsa\ ticket\ benefits\ trail|salsa\ ticket\ benefit\ beach|salsa\ ticket\ benefits\ beach|salsa\ ticket\ benefit\ \$5500|salsa\ ticket\ benefits\ \$5500|salsa\ ticket\ benefit\ worth\ \$5500|salsa\ ticket\ benefits\ worth\ \$5500|salsa\ ticket\ benefit\ up\ to\ \$5500|salsa\ ticket\ benefits\ up\ to\ \$5500|salsa\ ticket\ benefit\ \$1025|salsa\ ticket\ benefits\ \$1025|salsa\ ticket\ benefit\ \$1075|salsa\ ticket\ benefits\ \$1075|salsa\ ticket\ benefit\ each\ season|salsa\ ticket\ benefits\ each\ season|salsa\ ticket\ benefit\ per\ season|salsa\ ticket\ benefits\ per\ season|salsa\ ticket\ benefit\ every\ term|salsa\ ticket\ benefits\ every\ term|salsa\ ticket\ benefit\ each\ term|salsa\ ticket\ benefits\ each\ term|salsa\ ticket\ benefit\ per\ term|salsa\ ticket\ benefits\ per\ term|join\ salsa\ ticket\ benefit|join\ salsa\ ticket\ benefits|try\ salsa\ ticket\ benefit|try\ salsa\ ticket\ benefits|book\ salsa\ ticket\ benefit|book\ salsa\ ticket\ benefits|reserve\ salsa\ ticket\ benefit|reserve\ salsa\ ticket\ benefits|schedule\ salsa\ ticket\ benefit|schedule\ salsa\ ticket\ benefits|attend\ salsa\ ticket\ benefit|attend\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ \&\ prizes|salsa\ ticket\ benefits\ \&\ prizes|salsa\ ticket\ benefit\ \+\ prizes|salsa\ ticket\ benefits\ \+\ prizes|salsa\ ticket\ benefit\ \&\ gifts|salsa\ ticket\ benefits\ \&\ gifts|salsa\ ticket\ benefit\ \+\ gifts|salsa\ ticket\ benefits\ \+\ gifts|salsa\ ticket\ benefit\ \&\ treats|salsa\ ticket\ benefits\ \&\ treats|salsa\ ticket\ benefit\ \+\ treats|salsa\ ticket\ benefits\ \+\ treats|〔salsa\ ticket\ benefit〕|〔salsa\ ticket\ benefits〕|『salsa\ ticket\ benefit』|『salsa\ ticket\ benefits』|salsa\ ticket\ benefit_|salsa\ ticket\ benefits_|salsa\ ticket\ benefit>|salsa\ ticket\ benefits>|our\ weekly\ salsa\ ticket\ benefit|our\ weekly\ salsa\ ticket\ benefits|our\ monthly\ salsa\ ticket\ benefit|our\ monthly\ salsa\ ticket\ benefits|salsa\ ticket\ benefits\ of\ \$75|weekly\ salsa\ ticket\ benefits\ package|salsa\ ticket\ benefit\ for\ casual\ staff|salsa\ ticket\ benefits\ for\ casual\ staff|salsa\ ticket\ benefit\ for\ agency\ staff|salsa\ ticket\ benefits\ for\ agency\ staff|salsa\ ticket\ benefit\ for\ associates|salsa\ ticket\ benefits\ for\ associates|salsa\ ticket\ benefit\ for\ consultants|salsa\ ticket\ benefits\ for\ consultants|salsa\ ticket\ benefit\ for\ bar\ staff|salsa\ ticket\ benefits\ for\ bar\ staff|salsa\ ticket\ benefit\ for\ leadership|salsa\ ticket\ benefits\ for\ leadership|salsa\ ticket\ benefit\ for\ supervisors|salsa\ ticket\ benefits\ for\ supervisors|salsa\ ticket\ benefit\ of\ 200\ dollars|salsa\ ticket\ benefits\ of\ 200\ dollars|salsa\ ticket\ benefit\ for\ employees\ only|salsa\ ticket\ benefits\ for\ employees\ only|salsa\ ticket\ benefit\ up\ to\ \$50|salsa\ ticket\ benefits\ up\ to\ \$50|salsa\ ticket\ benefit\ \$50|salsa\ ticket\ benefits\ \$50|salsa\ ticket\ benefit\ \-\ free|salsa\ ticket\ benefits\ \-\ free|salsa\ ticket\ benefit\ starting\ now|salsa\ ticket\ benefits\ starting\ now|unlimited\ salsa\ ticket\ benefit|unlimited\ salsa\ ticket\ benefits|unlimited\ salsa\ ticket\ benefit\ program|full\ salsa\ ticket\ benefit|full\ salsa\ ticket\ benefits|full\ salsa\ ticket\ benefit\ program|comprehensive\ salsa\ ticket\ benefit|comprehensive\ salsa\ ticket\ benefits|comprehensive\ salsa\ ticket\ benefit\ program|onsite\ salsa\ ticket\ benefit|onsite\ salsa\ ticket\ benefits|onsite\ salsa\ ticket\ benefit\ program|on\-site\ salsa\ ticket\ benefit|on\-site\ salsa\ ticket\ benefits|on\-site\ salsa\ ticket\ benefit\ program|salsa\ ticket\ benefit\ programme|salsa\ ticket\ benefits\ programme|salsa\ ticket\ benefit\ programmes|salsa\ ticket\ benefit\ \(annual\)|salsa\ ticket\ benefits\ \(annual\)|salsa\ ticket\ benefit\ covered|salsa\ ticket\ benefits\ covered|salsa\ ticket\ benefit\ upon\ joining|salsa\ ticket\ benefits\ upon\ joining|salsa\ ticket\ benefit\ on\ joining|salsa\ ticket\ benefit\ when\ you\ join|salsa\ ticket\ benefit\ program:|salsa\ ticket\ benefit\ program\?|salsa\ ticket\ benefits\ program:|\*\*salsa\ ticket\ benefit\ program\*\*|\*salsa\ ticket\ benefit\ program\*|salsa\ ticket\ benefit\ deals|salsa\ ticket\ benefit\ offers|salsa\ ticket\ benefits\ deals|salsa\ ticket\ benefits\ offers|salsa\ ticket\ benefit\ included\?|salsa\ ticket\ benefits\ included\?|salsa\ ticket\ benefit\ guaranteed|salsa\ ticket\ benefits\ guaranteed|salsa\ ticket\ benefit\ on\ us|salsa\ ticket\ benefits\ on\ us|salsa\ ticket\ benefit\ too|salsa\ ticket\ benefits\ too|salsa\ ticket\ benefit\ in\ pay|salsa\ ticket\ benefits\ in\ pay|salsa\ ticket\ benefit\ \(level\ 2\)|salsa\ ticket\ benefits\ \(level\ 2\)|salsa\ ticket\ benefit\ level\ 2|salsa\ ticket\ benefits\ level\ 2|salsa\ ticket\ benefit\ \(level\ 3\)|salsa\ ticket\ benefit\ level\ 3|salsa\ ticket\ benefit\ \(optional\)|salsa\ ticket\ benefits\ \(optional\)|salsa\ ticket\ benefit\ \(voluntary\)|salsa\ ticket\ benefits\ \(voluntary\)|salsa\ ticket\ benefit\ \(elective\)|salsa\ ticket\ benefits\ \(elective\)|salsa\ ticket\ benefit\ \(extra\)|salsa\ ticket\ benefits\ \(extra\)|salsa\ ticket\ benefit\ \(bonus\)|salsa\ ticket\ benefits\ \(bonus\)|salsa\ ticket\ benefit\ \(additional\)|salsa\ ticket\ benefits\ \(additional\)|salsa\ ticket\ benefit\ \(available\)|salsa\ ticket\ benefits\ \(available\)|salsa\ ticket\ benefit\ \(offered\)|salsa\ ticket\ benefits\ \(offered\)|salsa\ ticket\ benefit\ \(provided\)|salsa\ ticket\ benefits\ \(provided\)|salsa\ ticket\ benefit\ \(complimentary\)|salsa\ ticket\ benefits\ \(complimentary\)|salsa\ ticket\ benefit\ \(free\ of\ charge\)|salsa\ ticket\ benefits\ \(free\ of\ charge\)|salsa\ ticket\ benefit\ \(at\ no\ cost\)|salsa\ ticket\ benefits\ \(at\ no\ cost\)|salsa\ ticket\ benefit\ \(where\ applicable\)|salsa\ ticket\ benefits\ \(where\ applicable\)|salsa\ ticket\ benefit\ \(subject\ to\ availability\)|salsa\ ticket\ benefits\ \(subject\ to\ availability\)|salsa\ ticket\ benefit\ \(terms\ apply\)|salsa\ ticket\ benefits\ \(terms\ apply\)|salsa\ ticket\ benefit\ optional|salsa\ ticket\ benefits\ optional|optional\ salsa\ ticket\ benefit|optional\ salsa\ ticket\ benefits|salsa\ ticket\ optional\ benefit|salsa\ ticket\ optional\ benefits|salsa\ ticket\ benefit\ as\ an\ extra|salsa\ ticket\ benefits\ as\ an\ extra|salsa\ ticket\ benefit\ as\ a\ bonus|salsa\ ticket\ benefits\ as\ a\ bonus|salsa\ ticket\ benefit\ where\ applicable|salsa\ ticket\ benefits\ where\ applicable|salsa\ ticket\ benefit\ subject\ to\ availability|salsa\ ticket\ benefits\ subject\ to\ availability|salsa\ ticket\ benefit\ terms\ apply|salsa\ ticket\ benefits\ terms\ apply|salsa\ ticket\ benefit\ at\ no\ extra\ cost|salsa\ ticket\ benefits\ at\ no\ extra\ cost|salsa\ ticket\ benefit\ free\ of\ charge|salsa\ ticket\ benefits\ free\ of\ charge|salsa\ ticket\ benefit\ at\ no\ charge|salsa\ ticket\ benefits\ at\ no\ charge|salsa\ ticket\ benefit\ as\ part\ of\ compensation|salsa\ ticket\ benefits\ as\ part\ of\ compensation|salsa\ ticket\ benefit\ available\ now|salsa\ ticket\ benefits\ available\ now|salsa\ ticket\ benefit\ to\ employees|salsa\ ticket\ benefits\ to\ employees|salsa\ ticket\ benefit\ offering|salsa\ ticket\ benefits\ offering|salsa\ ticket\ benefit\ as\ well|salsa\ ticket\ benefits\ as\ well|salsa\ ticket\ benefit\ daily|salsa\ ticket\ benefits\ daily|salsa\ ticket\ benefit\ at\ work|salsa\ ticket\ benefits\ at\ work|salsa\ ticket\ benefit\ on\ site|salsa\ ticket\ benefits\ on\ site|salsa\ ticket\ benefit\ program\ at\ work|salsa\ ticket\ benefit\ program\ on\ site|salsa\ ticket\ benefit—included|salsa\ ticket\ benefits—included|salsa\ ticket\ benefit\ \&\ program|salsa\ ticket\ benefits\ \&\ program|salsa\ ticket\ benefit\ \(no\ cost\)|salsa\ ticket\ benefits\ \(no\ cost\)|salsa\ ticket\ benefit\ for\ the\ season|salsa\ ticket\ benefits\ for\ the\ season|salsa\ ticket\ benefit\ annual|salsa\ ticket\ benefits\ annual|eligible\ for\ salsa\ ticket\ benefit|eligible\ for\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ eligible|salsa\ ticket\ benefits\ eligible|free\ salsa\ ticket\ benefit\ \(optional\)|free\ salsa\ ticket\ benefits\ \(optional\)|salsa\ ticket\ benefit\ \(perk\)|salsa\ ticket\ benefits\ \(perk\)|salsa\ ticket\ benefit\ \(yearly\)|salsa\ ticket\ benefits\ \(yearly\)|salsa\ ticket\ benefit\ \(seasonal\)|salsa\ ticket\ benefits\ \(seasonal\)|salsa\ ticket\ benefit\ \(unlimited\)|salsa\ ticket\ benefits\ \(unlimited\)|salsa\ ticket\ benefit\ \(for\ all\)|salsa\ ticket\ benefits\ \(for\ all\)|salsa\ ticket\ benefit\ \(season\)|salsa\ ticket\ benefits\ \(season\)|salsa\ ticket\ benefit\ for\ cousin|salsa\ ticket\ benefits\ for\ cousin|salsa\ ticket\ benefit\ for\ son|salsa\ ticket\ benefits\ for\ son|salsa\ ticket\ benefit\ for\ daughter|salsa\ ticket\ benefits\ for\ daughter|salsa\ ticket\ benefit\ for\ brother|salsa\ ticket\ benefits\ for\ brother|salsa\ ticket\ benefit\ for\ sister|salsa\ ticket\ benefits\ for\ sister|salsa\ ticket\ benefit\ for\ husband|salsa\ ticket\ benefits\ for\ husband|salsa\ ticket\ benefit\ for\ wife|salsa\ ticket\ benefits\ for\ wife|salsa\ ticket\ benefit\ for\ niece|salsa\ ticket\ benefits\ for\ niece|salsa\ ticket\ benefit\ for\ nephew|salsa\ ticket\ benefits\ for\ nephew|salsa\ ticket\ benefit\ for\ uncle|salsa\ ticket\ benefits\ for\ uncle|salsa\ ticket\ benefit\ for\ aunt|salsa\ ticket\ benefits\ for\ aunt|salsa\ ticket\ benefit\ for\ grandchild|salsa\ ticket\ benefits\ for\ grandchild|salsa\ ticket\ benefit\ for\ sibling|salsa\ ticket\ benefits\ for\ sibling|salsa\ ticket\ benefit\ for\ parent|salsa\ ticket\ benefits\ for\ parent|salsa\ ticket\ benefit\ for\ mother|salsa\ ticket\ benefits\ for\ mother|salsa\ ticket\ benefit\ for\ father|salsa\ ticket\ benefits\ for\ father|salsa\ ticket\ benefit\ for\ child|salsa\ ticket\ benefits\ for\ child|salsa\ ticket\ benefit\ for\ spouse|salsa\ ticket\ benefits\ for\ spouse|salsa\ ticket\ benefit\ for\ partner|salsa\ ticket\ benefits\ for\ partner|salsa\ ticket\ benefit\ for\ dependent|salsa\ ticket\ benefits\ for\ dependent|salsa\ ticket\ benefit\ for\ retiree|salsa\ ticket\ benefits\ for\ retiree|salsa\ ticket\ benefit\ for\ veteran|salsa\ ticket\ benefits\ for\ veteran|salsa\ ticket\ benefit\ for\ senior|salsa\ ticket\ benefits\ for\ senior|salsa\ ticket\ benefit\ for\ grandparent|salsa\ ticket\ benefits\ for\ grandparent|salsa\ ticket\ benefit\ for\ toddler|salsa\ ticket\ benefits\ for\ toddler|salsa\ ticket\ benefit\ for\ infant|salsa\ ticket\ benefits\ for\ infant|salsa\ ticket\ benefit\ for\ baby|salsa\ ticket\ benefits\ for\ baby|salsa\ ticket\ benefit\ for\ teen|salsa\ ticket\ benefits\ for\ teen|salsa\ ticket\ benefit\ for\ teenager|salsa\ ticket\ benefits\ for\ teenager|salsa\ ticket\ benefit\ for\ adult|salsa\ ticket\ benefits\ for\ adult|salsa\ ticket\ benefit\ for\ woman|salsa\ ticket\ benefits\ for\ woman|salsa\ ticket\ benefit\ for\ man|salsa\ ticket\ benefits\ for\ man|salsa\ ticket\ benefit\ for\ girl|salsa\ ticket\ benefits\ for\ girl|salsa\ ticket\ benefit\ for\ boy|salsa\ ticket\ benefits\ for\ boy|salsa\ ticket\ benefit\ for\ your\ family|salsa\ ticket\ benefits\ for\ your\ family|salsa\ ticket\ benefit\ for\ family|salsa\ ticket\ benefits\ for\ family|salsa\ ticket\ benefit\ for\ your\ friends|salsa\ ticket\ benefits\ for\ your\ friends|salsa\ ticket\ benefit\ program\ included|salsa\ ticket\ benefits\ program\ included|salsa\ ticket\ benefit\ package\ included|salsa\ ticket\ benefits\ package\ included|salsa\ ticket\ benefit\ plan\ included|salsa\ ticket\ benefits\ plan\ included|salsa\ ticket\ benefit\ for\ coworkers|salsa\ ticket\ benefits\ for\ coworkers|salsa\ ticket\ benefit\ for\ co\-workers|salsa\ ticket\ benefits\ for\ co\-workers|salsa\ ticket\ benefit\ for\ coworker|salsa\ ticket\ benefits\ for\ coworker|salsa\ ticket\ benefit\ tomorrow|salsa\ ticket\ benefits\ tomorrow|salsa\ ticket\ benefit\ forever|salsa\ ticket\ benefits\ forever|salsa\ ticket\ benefit\ plus|salsa\ ticket\ benefits\ plus|salsa\ ticket\ benefit\ tonight|salsa\ ticket\ benefits\ tonight|salsa\ ticket\ benefit\ always|salsa\ ticket\ benefits\ always|salsa\ ticket\ benefit\ gym|salsa\ ticket\ benefits\ gym|salsa\ ticket\ benefit\ \(gym\)|salsa\ ticket\ benefits\ \(gym\)|salsa\ ticket\ benefit\ for\ friend|salsa\ ticket\ benefits\ for\ friend|salsa\ ticket\ benefit\ for\ friends|salsa\ ticket\ benefits\ for\ friends|salsa\ ticket\ benefit\ for\ grandma|salsa\ ticket\ benefits\ for\ grandma|salsa\ ticket\ benefit\ for\ grandpa|salsa\ ticket\ benefits\ for\ grandpa|salsa\ ticket\ benefit\ for\ roommate|salsa\ ticket\ benefits\ for\ roommate|salsa\ ticket\ benefit\ for\ boyfriend|salsa\ ticket\ benefits\ for\ boyfriend|salsa\ ticket\ benefit\ for\ girlfriend|salsa\ ticket\ benefits\ for\ girlfriend|salsa\ ticket\ benefit\ of\ \$650|salsa\ ticket\ benefits\ of\ \$650|salsa\ ticket\ benefit\ worth\ \$650|salsa\ ticket\ benefits\ worth\ \$650|salsa\ ticket\ benefit\ up\ to\ \$650|salsa\ ticket\ benefits\ up\ to\ \$650|salsa\ ticket\ benefit\ \$650|salsa\ ticket\ benefits\ \$650|salsa\ ticket\ benefit\ of\ \$750|salsa\ ticket\ benefits\ of\ \$750|salsa\ ticket\ benefit\ worth\ \$750|salsa\ ticket\ benefits\ worth\ \$750|salsa\ ticket\ benefit\ up\ to\ \$750|salsa\ ticket\ benefits\ up\ to\ \$750|salsa\ ticket\ benefit\ \$750|salsa\ ticket\ benefits\ \$750|salsa\ ticket\ benefit\ of\ \$850|salsa\ ticket\ benefits\ of\ \$850|salsa\ ticket\ benefit\ worth\ \$850|salsa\ ticket\ benefits\ worth\ \$850|salsa\ ticket\ benefit\ up\ to\ \$850|salsa\ ticket\ benefits\ up\ to\ \$850|salsa\ ticket\ benefit\ \$850|salsa\ ticket\ benefits\ \$850|salsa\ ticket\ benefit\ \(pool\)|salsa\ ticket\ benefits\ \(pool\)|salsa\ ticket\ benefit\ \(court\)|salsa\ ticket\ benefits\ \(court\)|salsa\ ticket\ benefit\ \(field\)|salsa\ ticket\ benefits\ \(field\)|salsa\ ticket\ benefit\ \(track\)|salsa\ ticket\ benefits\ \(track\)|salsa\ ticket\ benefit\ \(rink\)|salsa\ ticket\ benefits\ \(rink\)|salsa\ ticket\ benefit\ \(studio\)|salsa\ ticket\ benefits\ \(studio\)|salsa\ ticket\ benefit"|salsa\ ticket\ benefits"|salsa\ ticket\ benefit'|salsa\ ticket\ benefits'|salsa\ ticket\ benefit\]|salsa\ ticket\ benefits\]|salsa\ ticket\ benefit\}|salsa\ ticket\ benefits\}|salsa\ ticket\ benefit”|salsa\ ticket\ benefits”|salsa\ ticket\ benefit’|salsa\ ticket\ benefits’|salsa\ ticket\ benefit»|salsa\ ticket\ benefits»|employer\ salsa\ ticket\ benefit|employer\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ paid|salsa\ ticket\ benefits\ paid|salsa\ ticket\ benefit\ quarterly|salsa\ ticket\ benefits\ quarterly|salsa\ ticket\ benefit\ 2x\ a\ month|salsa\ ticket\ benefits\ 2x\ a\ month|salsa\ ticket\ benefit\ 2x\ per\ month|salsa\ ticket\ benefits\ 2x\ per\ month|salsa\ ticket\ benefit\ 2x\ monthly|salsa\ ticket\ benefits\ 2x\ monthly|\-\ salsa\ ticket\ benefit|\-\ salsa\ ticket\ benefits|•\ salsa\ ticket\ benefit|•\ salsa\ ticket\ benefits|·\ salsa\ ticket\ benefit|·\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ —|salsa\ ticket\ benefits\ —|salsa\ ticket\ benefit\ •|salsa\ ticket\ benefits\ •|salsa\ ticket\ benefit\ \(sauna\)|salsa\ ticket\ benefits\ \(sauna\)|salsa\ ticket\ benefit\ \(spa\)|salsa\ ticket\ benefits\ \(spa\)|salsa\ ticket\ benefit\ sauna|salsa\ ticket\ benefits\ sauna|salsa\ ticket\ benefit\ spa|salsa\ ticket\ benefits\ spa|salsa\ ticket\ benefit\ for\ pets|salsa\ ticket\ benefits\ for\ pets|salsa\ ticket\ benefit\ for\ pet|salsa\ ticket\ benefits\ for\ pet|salsa\ ticket\ benefit\ plus\ perks|salsa\ ticket\ benefits\ plus\ perks|salsa\ ticket\ benefit\ plus\ benefits|salsa\ ticket\ benefits\ plus\ benefits|salsa\ ticket\ benefit\ plus\ extras|salsa\ ticket\ benefits\ plus\ extras|salsa\ ticket\ benefit\ plus\ rewards|salsa\ ticket\ benefits\ plus\ rewards|salsa\ ticket\ benefit\ plus\ bonuses|salsa\ ticket\ benefits\ plus\ bonuses|salsa\ ticket\ benefit\ of\ \$450|salsa\ ticket\ benefits\ of\ \$450|salsa\ ticket\ benefit\ worth\ \$450|salsa\ ticket\ benefits\ worth\ \$450|salsa\ ticket\ benefit\ up\ to\ \$450|salsa\ ticket\ benefits\ up\ to\ \$450|salsa\ ticket\ benefit\ \$450|salsa\ ticket\ benefits\ \$450|salsa\ ticket\ benefit\ of\ \$550|salsa\ ticket\ benefits\ of\ \$550|salsa\ ticket\ benefit\ worth\ \$550|salsa\ ticket\ benefits\ worth\ \$550|salsa\ ticket\ benefit\ up\ to\ \$550|salsa\ ticket\ benefits\ up\ to\ \$550|salsa\ ticket\ benefit\ \$550|salsa\ ticket\ benefits\ \$550|salsa\ ticket\ benefit\ of\ \$350|salsa\ ticket\ benefits\ of\ \$350|salsa\ ticket\ benefit\ worth\ \$350|salsa\ ticket\ benefits\ worth\ \$350|salsa\ ticket\ benefit\ up\ to\ \$350|salsa\ ticket\ benefits\ up\ to\ \$350|salsa\ ticket\ benefit\ \$350|salsa\ ticket\ benefits\ \$350|\$350\ salsa\ ticket\ benefit|\$350\ salsa\ ticket\ benefits|up\ to\ \$350\ salsa\ ticket\ benefit|up\ to\ \$350\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ of\ \$1050|salsa\ ticket\ benefits\ of\ \$1050|salsa\ ticket\ benefit\ worth\ \$1050|salsa\ ticket\ benefits\ worth\ \$1050|salsa\ ticket\ benefit\ up\ to\ \$1050|salsa\ ticket\ benefits\ up\ to\ \$1050|salsa\ ticket\ benefit\ \$1050|salsa\ ticket\ benefits\ \$1050|\$1050\ salsa\ ticket\ benefit|\$1050\ salsa\ ticket\ benefits|up\ to\ \$1050\ salsa\ ticket\ benefit|up\ to\ \$1050\ salsa\ ticket\ benefits|salsa\ ticket\ benefit\ for\ dogs|salsa\ ticket\ benefits\ for\ dogs|salsa\ ticket\ benefit\ for\ cats|salsa\ ticket\ benefits\ for\ cats|salsa\ ticket\ benefit\ for\ pet\ owners|salsa\ ticket\ benefits\ for\ pet\ owners|salsa\ ticket\ benefit\ \(dogs\)|salsa\ ticket\ benefits\ \(dogs\)|salsa\ ticket\ benefit\ \(cats\)|salsa\ ticket\ benefits\ \(cats\)|salsa\ ticket\ benefit\ 3x\ a\ month|salsa\ ticket\ benefits\ 3x\ a\ month|salsa\ ticket\ benefit\ 3x\ per\ month|salsa\ ticket\ benefits\ 3x\ per\ month|salsa\ ticket\ benefit\ 3x\ monthly|salsa\ ticket\ benefits\ 3x\ monthly|salsa\ ticket\ benefit\ twice\ per\ month|salsa\ ticket\ benefits\ twice\ per\ month|salsa\ ticket\ benefit\ once\ per\ month|salsa\ ticket\ benefits\ once\ per\ month|salsa\ ticket\ benefit\ for\ teams|salsa\ ticket\ benefits\ for\ teams|salsa\ ticket\ benefit\ for\ the\ teams|salsa\ ticket\ benefits\ for\ the\ teams|salsa\ ticket\ benefit\ payment|salsa\ ticket\ benefits\ payment|salsa\ ticket\ benefit\ payments|salsa\ ticket\ benefits\ payments|salsa\ ticket\ benefit\ contribution|salsa\ ticket\ benefits\ contribution|salsa\ ticket\ benefit\ contributions|salsa\ ticket\ benefits\ contributions|salsa\ ticket\ benefit\ program\ \$400|salsa\ ticket\ benefits\ program\ \$400|salsa\ ticket\ benefit\ package\ \$400|salsa\ ticket\ benefits\ package\ \$400|salsa\ ticket\ benefit\ plan\ \$400|salsa\ ticket\ benefits\ plan\ \$400|salsa\ ticket\ benefit\ program\ worth\ \$400|salsa\ ticket\ benefits\ program\ worth\ \$400|salsa\ ticket\ benefit\ package\ worth\ \$400|salsa\ ticket\ benefits\ package\ worth\ \$400|free\ salsa\ ticket\ benefit\ \$400|free\ salsa\ ticket\ benefits\ \$400|salsa\ ticket\ benefit\ for\ staff\?|salsa\ ticket\ benefits\ for\ staff\?|salsa\ ticket\ benefit\ for\ employees\?|salsa\ ticket\ benefits\ for\ employees\?|salsa\ ticket\ benefit\ for\ staff:|salsa\ ticket\ benefits\ for\ staff:|salsa\ ticket\ benefit\ for\ employees:|salsa\ ticket\ benefits\ for\ employees:|salsa\ ticket\ benefit\ for\ team\?|salsa\ ticket\ benefits\ for\ team\?|salsa\ ticket\ benefit\ for\ teams\?|salsa\ ticket\ benefits\ for\ teams\?|salsa\ ticket\ benefits\ for\ directors|salsa\ ticket\ benefits\ on\ joining|the\ salsa\ ticket\ benefits\ for\ employees|salsa\ ticket\ benefits\ package\ provided|salsa\ ticket\ benefits\ for\ gig\ workers|salsa\ ticket\ benefits\ worth\ \$200|salsa\ ticket\ benefits\ program\ on\ site|salsa\ ticket\ benefit\ \$250|salsa\ ticket\ benefit\ for\ ferrets|salsa\ ticket\ benefits\ for\ ferrets|salsa\ ticket\ benefit\ administration|salsa\ ticket\ benefits\ administration|salsa\ ticket\ benefit\ provided\ monthly|salsa\ ticket\ benefits\ provided\ monthly|salsa\ ticket\ benefits\ for\ nurses|salsa\ ticket\ benefits\ for\ drivers|salsa\ ticket\ benefit\ for\ all\ nurses|salsa\ ticket\ benefits\ for\ all\ nurses|salsa\ ticket\ benefit\ of\ \$12345|salsa\ ticket\ benefits\ of\ \$12345|salsa\ ticket\ benefit\ worth\ \$12345|salsa\ ticket\ benefits\ worth\ \$12345|salsa\ ticket\ benefit\ up\ to\ \$12345|salsa\ ticket\ benefits\ up\ to\ \$12345|salsa\ ticket\ benefit\ \$12345|salsa\ ticket\ benefits\ \$12345|\$12345\ salsa\ ticket\ benefit|\$12345\ salsa\ ticket\ benefits|up\ to\ \$12345\ salsa\ ticket\ benefit|up\ to\ \$12345\ salsa\ ticket\ benefits|a\ salsa\-ticket\-benefits|a\ salsa\-ticket\-benefit\ program|a\ salsa\-ticket\-benefits\ program|a\ salsa\-ticket\-benefit\ plan|a\ salsa\-ticket\-benefits\ plan|a\ salsa\-ticket\-benefit\ package|a\ salsa\-ticket\-benefits\ package|the\ salsa\-ticket\-benefit\ program|the\ salsa\-ticket\-benefits\ program|the\ salsa\-ticket\-benefit\ plan|the\ salsa\-ticket\-benefits\ plan|the\ salsa\-ticket\-benefit\ package|the\ salsa\-ticket\-benefits\ package|complimentary\ salsa\ ticket\ benefit\ for\ volunteers|complimentary\ salsa\ ticket\ benefits\ for\ volunteers|complimentary\ salsa\ ticket\ benefit\ for\ dependents|complimentary\ salsa\ ticket\ benefits\ for\ dependents|complimentary\ salsa\ ticket\ benefit\ for\ staff|complimentary\ salsa\ ticket\ benefits\ for\ staff|complimentary\ salsa\ ticket\ benefit\ for\ employees|complimentary\ salsa\ ticket\ benefits\ for\ employees|complimentary\ salsa\-ticket\-benefit|complimentary\ salsa\-ticket\-benefits|yearly\ salsa\ ticket\ benefit\ for\ volunteers|yearly\ salsa\ ticket\ benefits\ for\ volunteers|yearly\ salsa\ ticket\ benefit\ for\ dependents|yearly\ salsa\ ticket\ benefits\ for\ dependents|yearly\ salsa\ ticket\ benefit\ for\ staff|yearly\ salsa\ ticket\ benefits\ for\ staff|yearly\ salsa\ ticket\ benefit\ for\ employees|yearly\ salsa\ ticket\ benefits\ for\ employees|yearly\ salsa\-ticket\-benefit|yearly\ salsa\-ticket\-benefits|salsa\ ticket\ benefit\ for\ all\ volunteers|salsa\ ticket\ benefits\ for\ all\ volunteers|salsa\ ticket\ benefit\ for\ all\ dependents|salsa\ ticket\ benefits\ for\ all\ dependents|salsa\ ticket\ benefit\ program\ for\ volunteers|salsa\ ticket\ benefits\ program\ for\ volunteers|salsa\ ticket\ benefit\ program\ for\ dependents|salsa\ ticket\ benefits\ program\ for\ dependents|salsa\ ticket\ benefit\ plan\ for\ volunteers|salsa\ ticket\ benefits\ plan\ for\ volunteers|salsa\ ticket\ benefit\ plan\ for\ dependents|salsa\ ticket\ benefits\ plan\ for\ dependents|the\ salsa\ ticket\-benefit|free\ salsa\-ticket\-benefit|free\ salsa\-ticket\-benefits|monthly\ salsa\-ticket\-benefit|monthly\ salsa\-ticket\-benefits|our\ salsa\-ticket\-benefit|our\ salsa\-ticket\-benefits|your\ salsa\-ticket\-benefit|your\ salsa\-ticket\-benefits|with\ salsa\-ticket\-benefit|with\ salsa\-ticket\-benefits|includes\ salsa\-ticket\-benefit|includes\ salsa\-ticket\-benefits|includes\ a\ salsa\-ticket\-benefit|includes\ a\ salsa\-ticket\-benefits|includes\ the\ salsa\-ticket\-benefit|includes\ the\ salsa\-ticket\-benefits|with\ a\ salsa\-ticket\-benefit|with\ a\ salsa\-ticket\-benefits|with\ the\ salsa\-ticket\-benefit|with\ the\ salsa\-ticket\-benefits|free\ salsa\ ticket\-benefit|free\ salsa\ ticket\-benefits|monthly\ salsa\ ticket\-benefit|monthly\ salsa\ ticket\-benefits|our\ salsa\ ticket\-benefit|our\ salsa\ ticket\-benefits|salsa\-ticket\-benefit\ program|salsa\-ticket\-benefits\ program|free\ salsa\-ticket\-benefit\ program|monthly\ salsa\-ticket\-benefit\ program|salsa\-ticket\-benefit\ plan|salsa\-ticket\-benefits\ plan|free\ salsa\-ticket\-benefit\ plan|monthly\ salsa\-ticket\-benefit\ plan|salsa\-ticket\-benefit\ package|salsa\-ticket\-benefits\ package|free\ salsa\-ticket\-benefit\ package|monthly\ salsa\-ticket\-benefit\ package|\(salsa\-ticket\-benefit\)|\(salsa\-ticket\-benefits\)|\(salsa\ ticket\ benefits\)|\(salsa\-ticket\ benefit\)|\(salsa\-ticket\ benefits\)|salsa\-ticket\-benefit\.\.\.|salsa\-ticket\-benefits\.\.\.|excellent\ salsa\ ticket\ benefit|excellent\ salsa\ ticket\ benefits|excellent\ salsa\-ticket\-benefit|excellent\ salsa\-ticket\-benefits|generous\ salsa\-ticket\-benefit|generous\ salsa\-ticket\-benefits|a\ generous\ salsa\ ticket\ benefit|a\ generous\ salsa\ ticket\ benefits|a\ generous\ salsa\-ticket\-benefit|a\ generous\ salsa\-ticket\-benefits|the\ generous\ salsa\ ticket\ benefit|the\ generous\ salsa\ ticket\ benefits|the\ generous\ salsa\-ticket\-benefit|the\ generous\ salsa\-ticket\-benefits|great\ salsa\-ticket\-benefit|great\ salsa\-ticket\-benefits|fantastic\ salsa\ ticket\ benefit|fantastic\ salsa\ ticket\ benefits|fantastic\ salsa\-ticket\-benefit|fantastic\ salsa\-ticket\-benefits|amazing\ salsa\-ticket\-benefit|amazing\ salsa\-ticket\-benefits|superb\ salsa\ ticket\ benefit|superb\ salsa\ ticket\ benefits|superb\ salsa\-ticket\-benefit|superb\ salsa\-ticket\-benefits|outstanding\ salsa\-ticket\-benefit|outstanding\ salsa\-ticket\-benefits|incredible\ salsa\ ticket\ benefit|incredible\ salsa\ ticket\ benefits|incredible\ salsa\-ticket\-benefit|incredible\ salsa\-ticket\-benefits|salsa\ ticket\ benefit\ provided\ to\ staff|salsa\ ticket\ benefits\ provided\ to\ staff|salsa\ ticket\ benefit\ provided\ to\ employees|salsa\ ticket\ benefits\ provided\ to\ employees|salsa\ ticket\ benefit\ provided\ to\ all\ staff|salsa\ ticket\ benefits\ provided\ to\ all\ staff|salsa\ ticket\ benefit\ provided\ to\ all\ employees|salsa\ ticket\ benefits\ provided\ to\ all\ employees|salsa\ ticket\ benefit\ on\ offer|salsa\ ticket\ benefits\ on\ offer|salsa\ ticket\ benefit\ after\ 30\ days|salsa\ ticket\ benefits\ after\ 30\ days|salsa\ ticket\ benefit\ after\ 60\ days|salsa\ ticket\ benefits\ after\ 60\ days|salsa\ ticket\ benefit\ after\ 90\ days|salsa\ ticket\ benefits\ after\ 90\ days|salsa\ ticket\ benefit\ after\ 3\ months|salsa\ ticket\ benefits\ after\ 3\ months|salsa\ ticket\ benefit\ after\ six\ months|salsa\ ticket\ benefits\ after\ six\ months|salsa\ ticket\ benefits\ worth\ \$500|salsa\ ticket\ benefits\ worth\ \$100|salsa\ ticket\ benefit\ valued\ at\ \$500|salsa\ ticket\ benefits\ valued\ at\ \$500|salsa\ ticket\ benefit\ worth\ 500|salsa\ ticket\ benefits\ worth\ 500|salsa\ ticket\ benefit\ worth\ 500\ dollars|salsa\ ticket\ benefits\ worth\ 500\ dollars|a\ salsa\ ticket\ benefit\ on\ offer|the\ salsa\ ticket\ benefit\ on\ offer|salsa﻿ticket﻿benefit|salsa﻿ticket﻿benefits|salsa\ ticket﻿benefit|salsa\ ticket﻿benefits|salsa﻿ticket\ benefit|plus\ a\ salsa\ ticket\ benefit|plus\ a\ salsa\ ticket\ benefits|plus\ a\ salsa\-ticket\-benefit|plus\ a\ salsa\-ticket\-benefits|also\ a\ salsa\ ticket\ benefit|also\ a\ salsa\ ticket\ benefits|also\ a\ salsa\-ticket\-benefit|also\ a\ salsa\-ticket\-benefits|plus\ the\ salsa\ ticket\ benefit|plus\ the\ salsa\ ticket\ benefits|plus\ the\ salsa\-ticket\-benefit|plus\ the\ salsa\-ticket\-benefits|also\ the\ salsa\ ticket\ benefit|also\ the\ salsa\ ticket\ benefits|also\ the\ salsa\-ticket\-benefit|also\ the\ salsa\-ticket\-benefits|plus\ salsa\-ticket\-benefit|plus\ salsa\-ticket\-benefits|also\ salsa\-ticket\-benefit|also\ salsa\-ticket\-benefits|salsa\ ticket\ benefit\ worth\ up\ to\ \$500|salsa\ ticket\ benefits\ worth\ up\ to\ \$500|salsa\ ticket\ benefit\ worth\ up\ to\ \$100|salsa\ ticket\ benefits\ worth\ up\ to\ \$100|salsa\ ticket\ benefit\ worth\ up\ to\ \$250|salsa\ ticket\ benefits\ worth\ up\ to\ \$250|salsa\ ticket\ benefit\ worth\ up\ to\ \$1000|salsa\ ticket\ benefits\ worth\ up\ to\ \$1000|salsa\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|salsa\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|salsa\ ticket\ benefit\ on\ offer\ now|salsa\ ticket\ benefits\ on\ offer\ now|salsa\ ticket\ benefit\ after\ three\ months|salsa\ ticket\ benefits\ after\ three\ months|salsa\ ticket\ benefit\ after\ 6\ months|salsa\ ticket\ benefits\ after\ 6\ months|salsa\ ticket\ benefit\ after\ one\ year|salsa\ ticket\ benefits\ after\ one\ year|salsa\ ticket\ benefit\ after\ 1\ year|salsa\ ticket\ benefits\ after\ 1\ year|salsa\ ticket\ benefit\ after\ 12\ months|salsa\ ticket\ benefits\ after\ 12\ months|salsa\ ticket\ benefit\ from\ day\ 1|salsa\ ticket\ benefits\ from\ day\ 1|salsa\ ticket\ benefit\ starting\ day\ one|salsa\ ticket\ benefits\ starting\ day\ one|salsa\ ticket\ benefit\ after\ 90\ days\ of\ employment|salsa\ ticket\ benefits\ after\ 90\ days\ of\ employment|salsa\ ticket\ benefit\ provided\ to\ all\ team\ members|salsa\ ticket\ benefits\ provided\ to\ all\ team\ members|salsa\ ticket\ benefits\ for\ all\ team\ members|a\ salsa\ ticket\ benefit\ worth\ \$500|the\ salsa\ ticket\ benefit\ worth\ \$500|a\ salsa\ ticket\ benefits\ on\ offer|the\ salsa\ ticket\ benefits\ on\ offer|a\ salsa\ ticket\ benefit\ on\ offer\ now|the\ salsa\ ticket\ benefit\ on\ offer\ now|plus\ a\ salsa\ ticket\ benefit\ program|also\ a\ salsa\ ticket\ benefit\ program|salsa\ ticket\ benefit\ program\ on\ offer|salsa\ ticket\ benefits\ program\ on\ offer|salsa\ ticket\ benefit\ perk\ on\ offer|salsa\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
