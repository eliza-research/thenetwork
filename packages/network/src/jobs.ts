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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:funk\ pass\ benefit|funk\ pass\ benefit\ program|funk\ pass\ provided\ benefit|funk\ pass\ allowance\ benefit|funk\ pass\ stipend\ benefit|funk\ pass\ coverage\ benefit|funk\ pass\ perk\ benefit\ program|funk\ pass\ access\ benefit\ program|funk\ pass\ benefit\ provided|employee\ funk\ pass\ benefit|funk\ pass\ benefit\ program\ provided|funk\ pass\ benefits|funk\ pass\ benefit\ included|funk\ pass\ benefit\ package|includes\ funk\ pass\ benefit|free\ funk\ pass\ benefit|funk\ pass\ benefit\-program|funk\-pass\ benefit\-program|funk\ pass\ benefit\ plan|funk\ pass\ benefit\ offered|funk\ pass\ benefits\ program|funk\ pass\-benefit|funk\-pass\ benefit|funk\-pass\-benefit|funk\ pass\-benefit\ program|funk\ pass\ benefits\ package|employee\ funk\ pass\ benefits|funk\ pass\ benefits\ included|funk\-pass\ benefits|funk\ pass\ benefits\ plan|funk\ pass\ benefits\ offered|includes\ funk\ pass\ benefits|free\ funk\ pass\ benefits|a\ funk\ pass\ benefit|the\ funk\ pass\ benefit|\(funk\ pass\ benefit\)|funk\ pass\ benefit\?|funk\ pass\ benefit:|funk\ pass\ benefits\ program\ provided|funk–pass\ benefit|a\ funk\ pass\ benefits|the\ funk\ pass\ benefits|free\ funk\ pass\ benefits\ program|includes\ funk\ pass\ benefit\ program|free\ funk\ pass\ benefit\ program|funk\ pass\ benefit\ available|funk\ pass\ benefits\ available|employee\ funk\ pass\ benefits\ program|our\ funk\ pass\ benefit|with\ funk\ pass\ benefit|funk\ pass–benefit|funk\ pass\ benefit\ for\ employees|funk\ pass\ benefits\ for\ employees|funk\ pass\ benefit\ for\ all\ employees|funk\ pass\ benefits\ for\ all\ employees|funk\ pass\ benefit\ for\ staff|funk\ pass\ benefits\ for\ staff|funk\ pass\ benefit\ for\ all\ staff|funk\ pass\ benefits\ for\ all\ staff|funk—pass\ benefit|funk\ pass—benefit|funk—pass\ benefits|funk\ pass—benefits|funk–pass\ benefits|funk\ pass–benefits|funk\ pass\-benefits|funk\-pass\-benefits|funk\ pass\-benefits\ program|funk\-pass\ benefits\ program|funk\-pass\ benefit\ program|funk\-pass\ benefit\ plan|funk\-pass\ benefits\ plan|funk\ pass\ benefit\ programs|funk\ pass\ benefits\ programs|funk\ pass\ benefits\-program|funk–pass\ benefit\ program|funk—pass\ benefit\ program|a\ funk\ pass\ benefit\ program|the\ funk\ pass\ benefit\ program|a\ funk\ pass\ benefits\ program|funk–pass–benefit|funk–pass–benefits|funk—pass—benefit|funk\ pass\ benefit\ for\ team|funk\ pass\ benefits\ for\ team|funk\ pass\ benefit\ for\ the\ team|funk\ pass\ benefits\ for\ the\ team|including\ funk\ pass\ benefit|including\ funk\ pass\ benefits|includes\ a\ funk\ pass\ benefit|includes\ the\ funk\ pass\ benefit|including\ a\ funk\ pass\ benefit|including\ the\ funk\ pass\ benefit|your\ funk\ pass\ benefit|funk\ pass\ benefit\ packages|funk\ pass\ benefit\ plans|funk\ pass\ benefits\ packages|funk\ pass\ benefits\ plans|funk\ pass\ benefit\ for\ everyone|funk\ pass\ benefits\ for\ everyone|funk\ pass\ benefit\ for\ members|funk\ pass\ benefit\ for\ workers|funk—pass—benefits|funk\ pass\ benefit\ for\ team\ members|funk\ pass\ benefits\ for\ team\ members|funk\ pass\ benefit\ for\ the\ team\ members|funk\ pass\ benefits\ for\ the\ team\ members|funk\ pass\ benefit\ for\ all\ team\ members|funk\ pass\ benefit\ for\ colleagues|funk\ pass\ benefits\ for\ colleagues|funk\ pass\ benefit\ for\ teammates|funk\ pass\ benefits\ for\ teammates|funk\ pass\ benefits\ for\ workers|funk\ pass\ benefit\ for\ all\ workers|funk\ pass\ benefit\ for\ personnel|funk\ pass\ benefits\ for\ personnel|funk\ pass\ benefits\ for\ all\ workers|funk\ pass\ benefits\ for\ all\ team\ members|funk\ pass\ benefit\ for\ all\ colleagues|funk\ pass\ benefits\ for\ all\ colleagues|funk\ pass\ benefit\ for\ all\ teammates|funk\ pass\ benefits\ for\ all\ teammates|funk\ pass\ benefit\ for\ all\ personnel|funk\ pass\ benefits\ for\ all\ personnel|funk\ pass\ benefits\ for\ all\ members|funk\ pass\ benefit\ for\ all\ members|funk\ pass\ benefit\ program\ for\ employees|funk\ pass\ benefits\ program\ for\ employees|funk\ pass\ benefit\ plan\ for\ staff|funk\ pass\ benefits\ plan\ for\ staff|funk\ pass\ benefit\ program\ for\ staff|funk\ pass\ benefit\ plan\ for\ employees|funk\ pass\ benefits\ program\ for\ staff|funk\ pass\ benefits\ plan\ for\ employees|funk\ pass\ benefit\ for\ our\ staff|funk\ pass\ benefits\ for\ our\ staff|funk\ pass\ benefit\ for\ our\ team|funk\ pass\ benefits\ for\ our\ team|funk\ pass\ benefit\ for\ our\ employees|employee\ funk\ pass\ benefit\ program|employee\ funk\ pass\ benefit\ plan|employees\ funk\ pass\ benefit\ program|staff\ funk\ pass\ benefit\ program|monthly\ funk\ pass\ benefit|monthly\ funk\ pass\ benefits|monthly\ funk\ pass\ benefit\ program|monthly\ funk\ pass\ benefits\ program|monthly\ funk\ pass\ benefit\ plan|monthly\ funk\ pass\ benefits\ plan|free\ funk\ pass\ benefit\ plan|free\ funk\ pass\ benefits\ plan|funk\ pass\ benefit\ plan\ provided|funk\ pass\ benefits\ plan\ provided|funk\ pass\ benefit\ package\ provided|our\ funk\ pass\ benefits|funk\-pass\ benefit\ for\ staff|funk\-pass\ benefits\ for\ staff|funk\-pass\ benefit\ for\ employees|funk\-pass\ benefit\ for\ team|funk\-pass\ benefit\ for\ all\ employees|funk\-pass\ benefit\ for\ all\ staff|funk\ pass\ benefit\ for\ contractors|funk\ pass\ benefits\ for\ contractors|funk\ pass\ benefit\ scheme|funk\ pass\ benefits\ scheme|a\ funk\-pass\-benefit|a\ funk\-pass\ benefit|a\ funk\ pass\-benefit|the\ funk\-pass\-benefit|the\ funk\-pass\ benefits|the\ funk\ pass\-benefits|the\ funk\-pass\-benefits|funk\-pass\ benefits\ programs|funk\-pass\-benefits\ programs|funk\ pass\-benefits\ programs|annual\ funk\ pass\ benefit|annual\ funk\ pass\ benefits|annual\ funk\ pass\ benefit\ program|annual\ funk\ pass\ benefit\ plan|funk\ pass\ benefit\ for\ interns|funk\ pass\ benefits\ for\ interns|funk\ pass\ benefit\ program\ for\ interns|generous\ funk\ pass\ benefit|generous\ funk\ pass\ benefits|funk\ pass\ benefit\ for\ you|funk\ pass\ benefits\ for\ you|with\ a\ funk\ pass\ benefit|with\ a\ funk\ pass\ benefits|funk\ pass\ benefit\ program\ for\ team|funk\ pass\ benefits\ program\ for\ team|funk\ pass\ benefit\ plan\ for\ team|funk\ pass\ benefits\ plan\ for\ team|funk\ pass\ benefit\ program\ for\ the\ team|funk\ pass\ benefit\ plan\ for\ the\ team|funk\ pass\ benefit\ program\ for\ our\ team|funk\ pass\ benefit\ plan\ for\ our\ team|funk\ pass\ benefit\ package\ for\ team|funk\ pass\ benefits\ package\ for\ team|funk\ pass\ benefit\ programs\ for\ team|funk\ pass\ benefit\ plans\ for\ team|funk\ pass\ benefit\ for\ new\ hires|funk\ pass\ benefits\ for\ new\ hires|funk\ pass\ benefit\ program\ for\ new\ hires|quarterly\ funk\ pass\ benefit|quarterly\ funk\ pass\ benefits|quarterly\ funk\ pass\ benefit\ program|quarterly\ funk\ pass\ benefit\ plan|funk\ passs\ benefit|funk\ passs\ benefits|funk\ pass\ benefit\ monthly|funk\ pass\ benefits\ monthly|wellness\ funk\ pass\ benefit|funk\ pass\ benefit\.\.\.|funk\ pass\ benefit\ program\ for\ all\ employees|funk\ pass\ benefit\ plan\ for\ all\ staff|funk\ pass\ benefit\ package\ for\ employees|funk\ pass\ benefit\ program\ for\ contractors|funk\ pass\ benefit\ scheme\ for\ employees|funk\ pass\ benefit\ available\ for\ employees|funk\ pass\ benefit\ included\ for\ staff|funk\ pass\ benefit\ stipend|funk\ pass\ benefit\ of\ \$100|funk\ pass\ benefits\ program\ for\ all\ employees|funk\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ funk\ pass\ benefit|free\ monthly\ funk\ pass\ benefits|monthly\ free\ funk\ pass\ benefit|free\ weekly\ funk\ pass\ benefit|free\ annual\ funk\ pass\ benefit|free\ quarterly\ funk\ pass\ benefit|weekly\ funk\ pass\ benefit|weekly\ funk\ pass\ benefits|daily\ funk\ pass\ benefit|daily\ funk\ pass\ benefits|generous\ funk\ pass\ benefit\ program|generous\ funk\ pass\ benefits\ program|generous\ funk\ pass\ benefit\ plan|generous\ funk\ pass\ benefit\ package|monthly\ funk\ pass\ benefit\ package|monthly\ funk\ pass\ benefits\ package|annual\ funk\ pass\ benefit\ package|quarterly\ funk\ pass\ benefit\ package|weekly\ funk\ pass\ benefit\ package|monthly\ funk\ pass\ stipend\ benefit|funk\ pass\ benefit\ entitlement|funk\ pass\ benefits\ entitlement|funk\ pass\ benefit\ offer|funk\ pass\ benefits\ offer|funk\ pass\ benefit\ perk|funk\ pass\ benefits\ perk|funk\ pass\ benefit\ available\ for\ staff|funk\ pass\ benefit\ \(included\)|funk\ pass\ benefits\ \(included\)|free\ funk\ pass\ benefit\ for\ staff|free\ funk\ pass\ benefits\ for\ staff|free\ funk\ pass\ benefit\ for\ employees|free\ funk\ pass\ benefits\ for\ employees|free\ funk\ pass\ benefit\ for\ team|free\ funk\ pass\ benefit\ for\ all\ staff|free\ funk\ pass\ benefit\ for\ our\ staff|free\ funk\ pass\ benefit\ for\ our\ team|our\ funk\ pass\ benefit\ program|our\ funk\ pass\ benefits\ program|our\ funk\ pass\ benefit\ plan|our\ funk\ pass\ benefits\ plan|our\ funk\ pass\ benefit\ package|our\ funk\ pass\ benefits\ package|your\ funk\ pass\ benefit\ program|your\ funk\ pass\ benefit\ plan|funk\ pass\ benefit\ for\ remote\ staff|funk\ pass\ benefits\ for\ remote\ staff|funk\ pass\ benefit\ for\ remote\ employees|funk\ pass\ benefits\ for\ remote\ employees|funk\ pass\ benefit\ for\ remote\ team|funk\ pass\ benefit\ for\ remote\ workers|funk\ pass\ benefit\ for\ remote\ team\ members|remote\ funk\ pass\ benefit|remote\ funk\ pass\ benefits|remote\ funk\ pass\ benefit\ program|funk\ pass\ benefit\ for\ hybrid\ staff|funk\ pass\ benefit\ for\ hybrid\ employees|hybrid\ funk\ pass\ benefit|funk\ pass\ benefit\ for\ on\-site\ staff|staff\ funk\ pass\ benefit|staff\ funk\ pass\ benefits|funk\ pass\ benefit\ schemes|funk\ pass\ benefits\ schemes|funk\ pass\ benefit\ of\ \$50|funk\ pass\ benefits\ of\ \$50|funk\ pass\ benefit\ of\ \$25|funk\ pass\ benefit\ of\ \$200|monthly\ free\ funk\ pass\ benefits|free\ monthly\ funk\ pass\ benefit\ program|with\ funk\ pass\ benefits|with\ the\ funk\ pass\ benefit|with\ the\ funk\ pass\ benefits|our\ funk\ pass\ benefit\ for\ staff|our\ funk\ pass\ benefits\ for\ staff|our\ funk\ pass\ benefit\ for\ employees|our\ funk\ pass\ benefit\ for\ team|your\ funk\ pass\ benefit\ for\ staff|funk\ pass\ benefits\ provided|funk\ pass\ benefit\ provided\ for\ staff|weekly\ funk\ pass\ benefit\ program|weekly\ funk\ pass\ benefits\ program|weekly\ funk\ pass\ benefit\ plan|daily\ funk\ pass\ benefit\ program|funk\ pass\ benefit\ for\ part\-timers|funk\ pass\ benefits\ for\ part\-timers|funk\ pass\ benefit\ for\ part\-time\ staff|funk\ pass\ benefit\ for\ full\-time\ staff|complimentary\ funk\ pass\ benefit|complimentary\ funk\ pass\ benefits|funk\ pass\ benefit\ for\ vendors|funk\ pass\ benefits\ for\ vendors|funk\ pass\ benefit\ onsite|funk\ pass\ benefits\ onsite|funk\ pass\ benefit\ on\-site|funk\ pass\ benefit\ for\ seasonal\ staff|funk\ pass\ benefits\ for\ seasonal\ staff|funk\ pass\ benefit\ for\ temporary\ staff|funk\ pass\ benefits\ for\ temporary\ staff|funk\ pass\ benefit\ for\ contract\ staff|funk\ pass\ benefits\ for\ contract\ staff|funk\ pass\ benefits\ for\ on\-site\ staff|funk\ pass\ benefits\ for\ on\-site\ employees|funk\ pass\ benefits\ for\ hybrid\ staff|funk\ pass\ benefits\ for\ hybrid\ employees|funk\ pass\ benefit\ for\ hybrid\ team|funk\ pass\ benefits\ for\ hybrid\ team|funk\ pass\ benefits\ for\ remote\ workers|funk\ pass\ benefit\ for\ on\-site\ team|funk\ pass\ benefits\ for\ on\-site\ team|funk\ pass\ benefit\ for\ on\-site\ workers|funk\ pass\ benefits\ for\ on\-site\ workers|funk\ pass\ benefit\ included\ for\ everyone|funk\ pass\ benefits\ included\ for\ everyone|funk\ pass\ benefit\ \(free\)|funk\ pass\ benefits\ \(free\)|funk\ pass\ benefit\ for\ seasonal\ employees|funk\ pass\ benefit\ for\ temporary\ employees|seasonal\ funk\ pass\ benefit|temporary\ funk\ pass\ benefit|funk\ pass\ benefit\ for\ seasonal\ workers|funk\ pass\ benefits\ for\ seasonal\ workers|funk\ pass\ benefit\ for\ contract\ workers|funk\ pass\ benefits\ for\ contract\ workers|funk\ pass\ benefit\ for\ hybrid\ workers|funk\ pass\ benefits\ for\ hybrid\ workers|funk\ pass\ benefit\ options|funk\ pass\ benefits\ options|funk\ pass\ benefit\ option|funk\ pass\ benefit\ for\ volunteers|funk\ pass\ benefits\ for\ volunteers|funk\ pass\ benefits\?|funk\ pass\ benefits:|funk\ pass\ benefits\.|funk\ pass\ benefits!|funk\ pass\ benefits\)|funk\ pass\ benefit\ included\ for\ all|employees\ funk\ pass\ benefit|employees\ funk\ pass\ benefits|a\ funk\ pass\ benefit\ for\ employees|a\ funk\ pass\ benefit\ for\ staff|the\ funk\ pass\ benefit\ for\ employees|the\ funk\ pass\ benefit\ for\ staff|funk\ pass\ benefit\ for\ the\ whole\ team|funk\ pass\ benefits\ for\ the\ whole\ team|funk\ pass\ benefit\ for\ everybody|funk\ pass\ benefits\ for\ everybody|paid\ funk\ pass\ benefit|paid\ funk\ pass\ benefits|funk\ pass\ benefit\ reimbursement|funk\ pass\ benefits\ reimbursement|funk\ pass\ benefit\ for\ new\ staff|funk\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ funk\ pass\ benefit|includes\ generous\ funk\ pass\ benefit|funk\ pass\ benefit\ for\ new\ employees|funk\ pass\ benefits\ for\ new\ employees|funk\ pass\ benefit\ for\ all|funk\ pass\ benefits\ for\ all|funk\ pass\ benefit\ for\ the\ staff|funk\ pass\ benefits\ for\ the\ staff|funk\ pass\ benefit\ for\ the\ employees|funk\ pass\ benefits\ for\ the\ employees|funk\ pass\ benefit\ for\ people|funk\ pass\ benefits\ for\ people|funk\ pass\ benefit\ for\ the\ office|funk\ pass\ benefits\ for\ the\ office|offers\ funk\ pass\ benefit|offers\ funk\ pass\ benefits|funk\ pass\ benefit\ at\ no\ cost|funk\ pass\ benefits\ at\ no\ cost|funk\ pass\ benefit\ annually|funk\ pass\ benefits\ annually|funk\ pass\ benefit\ yearly|funk\ pass\ benefits\ yearly|funk\ pass\ benefit\ for\ staff\ members|funk\ pass\ benefits\ for\ staff\ members|funk\ pass\ benefit\ of\ \$75|funk\ pass\ benefit\ of\ \$150|funk\ pass\ benefit\ of\ \$1000|yearly\ funk\ pass\ benefit|yearly\ funk\ pass\ benefits|we\ offer\ a\ funk\ pass\ benefit|we\ offer\ funk\ pass\ benefit|funk\ pass\ benefit\ applies|funk\ pass\ benefits\ apply|funk\ pass\ benefit\ eligibility|funk\ pass\ benefits\ eligibility|funk\ pass\ benefit\ for\ freelancers|funk\ pass\ benefits\ for\ freelancers|funk\ pass\ benefit\ for\ gig\ workers|funk\ pass\ benefit\ for\ shift\ workers|funk\ pass\ benefit\ for\ night\ staff|funk\ pass\ benefit\ for\ weekend\ staff|funk\ pass\ benefit\ for\ hourly\ staff|funk\ pass\ benefit\ for\ managers|funk\ pass\ benefit\ for\ directors|funk\ pass\ benefit\ for\ drivers|funk\ pass\ benefit\ for\ nurses|funk\ pass\ benefit\ for\ trainees|funk\ pass\ benefit\ for\ part\-time\ workers|funk\ pass\ benefits\ for\ part\-time\ workers|funk\ pass\ benefit\ for\ full\-time\ workers|funk\ pass\ benefits\ for\ full\-time\ workers|funk\ pass\ benefit\ for\ our\ contractors|funk\ pass\ benefits\ for\ our\ contractors|funk\ pass\ benefit\ of\ \$250|funk\ pass\ benefit\ of\ \$300|funk\ pass\ benefit\ worth\ \$100|funk\ pass\ benefit\ worth\ \$500|funk\ pass\ benefit\ up\ to\ \$100|funk\ pass\ benefits\ up\ to\ \$100|funk\ pass\ benefit\ \(monthly\)|funk\ pass\ benefits\ \(monthly\)|funk\ pass\ benefit\ \(remote\)|funk\ pass\ benefit\ \(for\ employees\)|funk\ pass\ benefit\ subsidy|funk\ pass\ benefit\ discount|funk\ pass\ benefit\ voucher|subsidized\ funk\ pass\ benefit|subsidized\ funk\ pass\ benefits|company\ funk\ pass\ benefit|company\ funk\ pass\ benefits|funk\ pass\ benefit\ –\ program|funk\ pass\ benefit\ –\ included|funk\ pass\ benefit!!|funk\ pass\ benefits!!|funk\ pass\ benefit!\?|funk\ pass\ benefit\ for\ students|funk\ pass\ benefits\ for\ students|funk\ pass\ benefit\ for\ learners|funk\ pass\ benefits\ for\ learners|funk\ pass\ benefit\ for\ pupils|funk\ pass\ benefit\ for\ teachers|funk\ pass\ benefit\ for\ parents|funk\ pass\ benefit\ for\ graduates|funk\ pass\ benefit\ for\ alumni|funk\ pass\ benefit\ for\ a\ student|student\ funk\ pass\ benefit|student\ funk\ pass\ benefits|funk\ pass\ benefit\ credit|funk\ pass\ benefits\ credit|funk\ pass\ benefit\ credits|funk\ pass\ benefit\ worth\ \$250|funk\ pass\ benefits\ worth\ \$250|funk\ pass\ benefit\ worth\ \$50|funk\ pass\ benefit\ worth\ \$200|funk\ pass\ benefit\ worth\ \$75|funk\ pass\ benefit\ worth\ \$150|funk\ pass\ benefit\ of\ \$500|funk\ pass\ benefits\ of\ \$500|funk\ pass\ benefit\ up\ to\ \$250|funk\ pass\ benefits\ up\ to\ \$250|funk\ pass\ benefit\ allowance|funk\ pass\ benefits\ allowance|funk\ pass\ benefit\ cashback|funk\ pass\ benefit\ rebate|funk\ pass\ benefit\ refund|funk\ pass\ benefit\-programs|funk\ pass\ benefits\-programs|funk\ pass\ benefit\-plans|funk\ pass\ benefit\-packages|funk\ pass\ benefit–program|funk\ pass\ benefit–programs|funk\ pass\ benefit–plan|funk\ pass\ benefit–plans|funk\ pass\ benefit–package|funk\ pass\ benefit–packages|funk\ pass\ benefits–program|funk\ pass\ benefits–programs|funk\ pass\ benefit—program|funk\ pass\ benefit—programs|funk\ pass\ benefit—plan|funk\ pass\ benefit—package|funk\ pass\ benefit\ \(staff\)|funk\ pass\ benefits\ \(staff\)|funk\ pass\ benefit\ \(employees\)|funk\ pass\ benefit\ \(team\)|funk\ pass\ benefit\ \(all\ staff\)|funk\ pass\ benefit\ \(everyone\)|funk\ pass\ benefit\ \(for\ staff\)|no\ funk\ pass\ benefit|no\ funk\ pass\ benefits|funk\ pass\ benefit\ policy|funk\ pass\ benefits\ policy|funk\ pass\ benefit\ policies|funk\ pass\ benefits–plan|funk\ pass\ benefits–plans|funk\ pass\ benefits–package|funk\ pass\ benefits–packages|funk\ pass\ benefits—program|funk\ pass\ benefits—programs|funk\ pass\ benefits—plan|funk\ pass\ benefits—plans|funk\ pass\ benefits—package|funk\ pass\ benefits—packages|funk\ pass\ benefit—plans|funk\ pass\ benefit—packages|funk\ pass\ benefit\-perk|funk\ pass\ benefit\-perks|funk\ pass\ benefits\-perk|funk\ pass\ benefit\-scheme|funk\ pass\ benefit\-schemes|funk\ pass\ benefit\-option|funk\ pass\ benefit\-options|funk\ pass\ benefit\-policy|funk\ pass\ benefit\-policies|funk\ pass\ benefit\-entitlement|funk\ pass\ benefit\-reimbursement|funk\ pass\ benefit\-stipend|funk\ pass\ benefit\-allowance|a\ funk\ pass\ benefit\ plan|a\ funk\ pass\ benefit\ plans|a\ funk\ pass\ benefit\ package|a\ funk\ pass\ benefit\ packages|a\ funk\ pass\ benefits\ plan|a\ funk\ pass\ benefits\ package|a\ funk\ pass\ benefit\ perk|a\ funk\ pass\ benefit\ scheme|a\ funk\ pass\ benefit\ policy|the\ funk\ pass\ benefit\ plan|the\ funk\ pass\ benefit\ package|the\ funk\ pass\ benefits\ plan|the\ funk\ pass\ benefits\ package|the\ funk\ pass\ benefit\ perk|the\ funk\ pass\ benefit\ scheme|funk\ pass\ benefit\ today|funk\ pass\ benefits\ today|funk\ pass\ benefit\ now|funk\ pass\ benefits\ now|funk\ pass\ benefit\ plan\ today|funk\ pass\ benefit\ program\ today|funk\ pass\ benefit\ of\ \$400|funk\ pass\ benefits\ of\ \$400|funk\ pass\ benefit\ worth\ \$400|funk\ pass\ benefits\ worth\ \$400|funk\ pass\ benefit\ up\ to\ \$400|funk\ pass\ benefits\ up\ to\ \$400|funk\ pass\ benefit\ of\ \$600|funk\ pass\ benefits\ of\ \$600|funk\ pass\ benefit\ worth\ \$600|funk\ pass\ benefits\ worth\ \$600|funk\ pass\ benefit\ up\ to\ \$600|funk\ pass\ benefits\ up\ to\ \$600|funk\ pass\ benefit\ of\ \$800|funk\ pass\ benefits\ of\ \$800|funk\ pass\ benefit\ worth\ \$800|funk\ pass\ benefits\ worth\ \$800|funk\ pass\ benefit\ up\ to\ \$800|funk\ pass\ benefits\ up\ to\ \$800|funk\ pass\ benefit\ for\ dads|funk\ pass\ benefits\ for\ dads|funk\ pass\ benefit\ for\ fathers|funk\ pass\ benefits\ for\ fathers|funk\ pass\ benefits\ for\ parents|funk\ pass\ benefit\ for\ crew|funk\ pass\ benefits\ for\ crew|funk\ pass\ benefit\ for\ aides|funk\ pass\ benefits\ for\ aides|funk\ pass\ benefit\ for\ temps|funk\ pass\ benefits\ for\ temps|funk\ pass\ benefit\ for\ helpers|funk\ pass\ benefits\ for\ helpers|funk\ pass\ benefit\ for\ apprentices|funk\ pass\ benefits\ for\ apprentices|funk\ pass\ benefit\ for\ applicants|funk\ pass\ benefits\ for\ applicants|funk\ pass\ benefit\ for\ candidates|funk\ pass\ benefits\ for\ candidates|funk\ pass\ benefit\ for\ executives|funk\ pass\ benefits\ for\ executives|funk\ pass\ benefit\ bonus|funk\ pass\ benefits\ bonus|funk\ pass\ benefit\ grant|funk\ pass\ benefits\ grant|funk\ pass\ benefit\ points|funk\ pass\ benefits\ points|funk\ pass\ benefit\ reward|funk\ pass\ benefits\ reward|funk\ pass\ benefit\ coverage|funk\ pass\ benefits\ coverage|funk\ pass\ benefit\ fund|funk\ pass\ benefits\ fund|funk\ pass\ benefit\ support|funk\ pass\ benefits\ support|additional\ funk\ pass\ benefit|additional\ funk\ pass\ benefits|extra\ funk\ pass\ benefit|extra\ funk\ pass\ benefits|funk\ pass\ benefit\ \$400|funk\ pass\ benefits\ \$400|funk\ pass\ benefit\ \$600|funk\ pass\ benefits\ \$600|funk\ pass\ benefit\ \$800|funk\ pass\ benefits\ \$800|funk\ pass\ benefit\ \$900|funk\ pass\ benefits\ \$900|funk\ pass\ benefit\ of\ \$900|funk\ pass\ benefits\ of\ \$900|funk\ pass\ benefit\ worth\ \$900|funk\ pass\ benefits\ worth\ \$900|funk\ pass\ benefit\ up\ to\ \$900|funk\ pass\ benefits\ up\ to\ \$900|funk\ pass\ benefit\ for\ moms|funk\ pass\ benefits\ for\ moms|funk\ pass\ benefit\ for\ mothers|funk\ pass\ benefits\ for\ mothers|funk\ pass\ benefit\ for\ kids|funk\ pass\ benefits\ for\ kids|funk\ pass\ benefit\ for\ children|funk\ pass\ benefits\ for\ children|funk\ pass\ benefit\ for\ seniors|funk\ pass\ benefits\ for\ seniors|funk\ pass\ benefit\ for\ retirees|funk\ pass\ benefits\ for\ retirees|funk\ pass\ benefit\ for\ veterans|funk\ pass\ benefits\ for\ veterans|funk\ pass\ benefit\ for\ spouses|funk\ pass\ benefits\ for\ spouses|funk\ pass\ benefit\ for\ partners|funk\ pass\ benefits\ for\ partners|funk\ pass\ benefit\ for\ families|funk\ pass\ benefits\ for\ families|funk\ pass\ benefit\ for\ dependents|funk\ pass\ benefits\ for\ dependents|funk\ pass\ benefit\ card|funk\ pass\ benefits\ card|funk\ pass\ benefit\ pass|funk\ pass\ benefits\ pass|funk\ pass\ benefit\ access|funk\ pass\ benefits\ access|funk\ pass\ benefit\ entry|funk\ pass\ benefits\ entry|funk\ pass\ benefit\ \$1000|funk\ pass\ benefits\ \$1000|funk\ pass\ benefit\ worth\ \$1000|funk\ pass\ benefits\ worth\ \$1000|funk\ pass\ benefit\ up\ to\ \$1000|funk\ pass\ benefits\ up\ to\ \$1000|funk\ pass\ benefit\ \$125|funk\ pass\ benefits\ \$125|funk\ pass\ benefit\ \$175|funk\ pass\ benefits\ \$175|funk\ pass\ benefit\ for\ grandparents|funk\ pass\ benefits\ for\ grandparents|funk\ pass\ benefit\ for\ toddlers|funk\ pass\ benefits\ for\ toddlers|funk\ pass\ benefit\ for\ infants|funk\ pass\ benefits\ for\ infants|funk\ pass\ benefit\ for\ babies|funk\ pass\ benefits\ for\ babies|funk\ pass\ benefit\ for\ teens|funk\ pass\ benefits\ for\ teens|funk\ pass\ benefit\ for\ teenagers|funk\ pass\ benefits\ for\ teenagers|funk\ pass\ benefit\ for\ adults|funk\ pass\ benefits\ for\ adults|funk\ pass\ benefit\ for\ women|funk\ pass\ benefits\ for\ women|funk\ pass\ benefit\ for\ men|funk\ pass\ benefits\ for\ men|funk\ pass\ benefit\ for\ girls|funk\ pass\ benefits\ for\ girls|funk\ pass\ benefit\ for\ boys|funk\ pass\ benefits\ for\ boys|funk\ pass\ benefit\ ticket|funk\ pass\ benefits\ ticket|funk\ pass\ benefits\ voucher|funk\ pass\ benefit\ membership|funk\ pass\ benefits\ membership|funk\ pass\ benefit\ subscription|funk\ pass\ benefits\ subscription|funk\ pass\ benefit\ \$1500|funk\ pass\ benefits\ \$1500|funk\ pass\ benefit\ worth\ \$1500|funk\ pass\ benefits\ worth\ \$1500|funk\ pass\ benefit\ up\ to\ \$1500|funk\ pass\ benefits\ up\ to\ \$1500|funk\ pass\ benefit\ \$225|funk\ pass\ benefits\ \$225|funk\ pass\ benefit\ \$275|funk\ pass\ benefits\ \$275|funk\ pass\ benefit\ is\ included|funk\ pass\ benefits\ are\ included|funk\ pass\ benefit\ is\ provided|funk\ pass\ benefits\ are\ provided|funk\ pass\ benefit\ \-\ included|funk\ pass\ benefits\ \-\ included|funk\ pass\ benefit\ \-\ provided|funk\ pass\ benefits\ \-\ provided|a\ monthly\ funk\ pass\ benefit|a\ monthly\ funk\ pass\ benefits|the\ monthly\ funk\ pass\ benefit|funk\ pass\ benefit\ per\ month|funk\ pass\ benefits\ per\ month|funk\ pass\ benefit\ per\ year|funk\ pass\ benefits\ per\ year|funk\ pass\ benefit\ \(worth\ \$100\)|funk\ pass\ benefits\ \(worth\ \$100\)|funk\ pass\ benefit\ \&\ more|funk\ pass\ benefits\ \&\ more|funk\ pass\ benefit\ from\ day\ one|funk\ pass\ benefits\ from\ day\ one|funk\ pass\ benefit\ for\ every\ employee|funk\ pass\ benefits\ for\ every\ employee|funk\ pass\ benefit\ for\ each\ employee|funk\ pass\ benefits\ for\ each\ employee|funk\ pass\ benefit\ for\ every\ worker|funk\ pass\ benefits\ for\ every\ worker|funk\ pass\ benefit\ for\ each\ worker|funk\ pass\ benefits\ for\ each\ worker|funk\ pass\ benefit\ for\ employee|funk\ pass\ benefits\ for\ employee|funk\ pass\ benefit\ for\ worker|funk\ pass\ benefits\ for\ worker|funk\ pass\ benefit\ for\ all\ the\ staff|funk\ pass\ benefits\ for\ all\ the\ staff|funk\ pass\ benefit\ for\ all\ the\ employees|funk\ pass\ benefits\ for\ all\ the\ employees|funk\ pass\ benefit\ perks|funk\ pass\ benefits\ perks|funk\ pass\ benefit\ weekly|funk\ pass\ benefits\ weekly|funk\ pass\ benefit\ \$700|funk\ pass\ benefits\ \$700|funk\ pass\ benefit\ \$500|funk\ pass\ benefits\ \$500|funk\ pass\ benefit\ worth\ \$950|funk\ pass\ benefits\ worth\ \$950|funk\ pass\ benefit\ worth\ \$700|funk\ pass\ benefits\ worth\ \$700|funk\ pass\ benefit\ up\ to\ \$700|funk\ pass\ benefits\ up\ to\ \$700|funk\ pass\ benefit\ for\ sons|funk\ pass\ benefits\ for\ sons|funk\ pass\ benefit\ for\ daughters|funk\ pass\ benefits\ for\ daughters|funk\ pass\ benefit\ for\ siblings|funk\ pass\ benefits\ for\ siblings|funk\ pass\ benefit\ for\ brothers|funk\ pass\ benefits\ for\ brothers|funk\ pass\ benefit\ for\ sisters|funk\ pass\ benefits\ for\ sisters|funk\ pass\ benefit\ for\ husbands|funk\ pass\ benefits\ for\ husbands|funk\ pass\ benefit\ for\ wives|funk\ pass\ benefits\ for\ wives|funk\ pass\ benefit\ for\ grandchildren|funk\ pass\ benefits\ for\ grandchildren|funk\ pass\ benefit\ for\ nieces|funk\ pass\ benefits\ for\ nieces|funk\ pass\ benefit\ for\ nephews|funk\ pass\ benefits\ for\ nephews|funk\ pass\ benefit\ for\ uncles|funk\ pass\ benefits\ for\ uncles|funk\ pass\ benefit\ for\ aunts|funk\ pass\ benefits\ for\ aunts|funk\ pass\ benefit\ for\ cousins|funk\ pass\ benefits\ for\ cousins|funk\ pass\ benefit\ wallet|funk\ pass\ benefits\ wallet|funk\ pass\ benefit\ gift|funk\ pass\ benefits\ gift|funk\ pass\ benefit\ coupon|funk\ pass\ benefits\ coupon|funk\ pass\ benefit\ deal|funk\ pass\ benefits\ deal|funk\ pass\ benefit\ credit\ card|funk\ pass\ benefits\ credit\ card|funk\ pass\ benefit\ gift\ card|funk\ pass\ benefits\ gift\ card|funk\ pass\ benefit\ \$2000|funk\ pass\ benefits\ \$2000|funk\ pass\ benefit\ worth\ \$2000|funk\ pass\ benefits\ worth\ \$2000|funk\ pass\ benefit\ up\ to\ \$2000|funk\ pass\ benefits\ up\ to\ \$2000|funk\ pass\ benefit\ \$325|funk\ pass\ benefits\ \$325|funk\ pass\ benefit\ \$375|funk\ pass\ benefits\ \$375|funk\ pass\ benefit…|funk\ pass\ benefits…|funk\ pass\ benefit\ …|funk\ pass\ benefits\ …|funk\ pass\ benefit\-|funk\ pass\ benefits\-|funk\ pass\ benefit\ \-|funk\ pass\ benefits\ \-|funk\ pass\ benefit–|funk\ pass\ benefits–|funk\ pass\ benefit—|funk\ pass\ benefits—|funk\ pass\ benefit\ wallet\ for\ employees|funk\ pass\ benefits\ wallet\ for\ employees|funk\ pass\ benefit\ wallet\ for\ staff|funk\ pass\ benefits\ wallet\ for\ staff|funk\ pass\ benefit\ for\ in\-laws|funk\ pass\ benefits\ for\ in\-laws|funk\ pass\ benefit\ for\ stepchildren|funk\ pass\ benefits\ for\ stepchildren|funk\ pass\ benefit\ for\ stepkids|funk\ pass\ benefits\ for\ stepkids|funk\ pass\ benefit\ for\ foster\ children|funk\ pass\ benefits\ for\ foster\ children|funk\ pass\ benefit\ for\ adopted\ children|funk\ pass\ benefits\ for\ adopted\ children|funk\ pass\ benefit\ for\ godchildren|funk\ pass\ benefits\ for\ godchildren|funk\ pass\ benefit\ for\ grandsons|funk\ pass\ benefits\ for\ grandsons|funk\ pass\ benefit\ for\ granddaughters|funk\ pass\ benefits\ for\ granddaughters|funk\ pass\ benefit\ for\ great\-grandchildren|funk\ pass\ benefits\ for\ great\-grandchildren|funk\ pass\ benefit\ for\ parents\-in\-law|funk\ pass\ benefits\ for\ parents\-in\-law|funk\ pass\ benefit\ for\ mothers\-in\-law|funk\ pass\ benefits\ for\ mothers\-in\-law|funk\ pass\ benefit\ for\ fathers\-in\-law|funk\ pass\ benefits\ for\ fathers\-in\-law|funk\ pass\ benefit\ for\ sisters\-in\-law|funk\ pass\ benefits\ for\ sisters\-in\-law|funk\ pass\ benefit\ for\ brothers\-in\-law|funk\ pass\ benefits\ for\ brothers\-in\-law|funk\ pass\ benefit\ check|funk\ pass\ benefits\ check|funk\ pass\ benefit\ payout|funk\ pass\ benefits\ payout|funk\ pass\ benefit\ app|funk\ pass\ benefits\ app|funk\ pass\ benefit\ portal|funk\ pass\ benefits\ portal|funk\ pass\ benefit\ account|funk\ pass\ benefits\ account|funk\ pass\ benefit\ balance|funk\ pass\ benefits\ balance|funk\ pass\ benefit\ \$2500|funk\ pass\ benefits\ \$2500|funk\ pass\ benefit\ worth\ \$2500|funk\ pass\ benefits\ worth\ \$2500|funk\ pass\ benefit\ up\ to\ \$2500|funk\ pass\ benefits\ up\ to\ \$2500|funk\ pass\ benefit\ \$100|funk\ pass\ benefits\ \$100|funk\ pass\ benefit\ \$425|funk\ pass\ benefits\ \$425|funk\ pass\ benefit\ \$475|funk\ pass\ benefits\ \$475|funk\ pass\ benefit\ each\ month|funk\ pass\ benefits\ each\ month|funk\ pass\ benefit\ every\ month|funk\ pass\ benefits\ every\ month|funk\ pass\ benefit\ each\ year|funk\ pass\ benefits\ each\ year|funk\ pass\ benefit\ every\ year|funk\ pass\ benefits\ every\ year|funk\ pass\ benefit\ each\ week|funk\ pass\ benefits\ each\ week|funk\ pass\ benefit\ every\ week|funk\ pass\ benefits\ every\ week|funk\ pass\ benefit\ each\ day|funk\ pass\ benefits\ each\ day|funk\ pass\ benefit\ every\ day|funk\ pass\ benefits\ every\ day|funk\ pass\ benefit\ per\ week|funk\ pass\ benefits\ per\ week|funk\ pass\ benefit\ per\ day|funk\ pass\ benefits\ per\ day|funk\ pass\ benefit;|funk\ pass\ benefits;|funk\ pass\ benefit,|funk\ pass\ benefits,|funk\ pass\ benefit\ check\ for\ employees|funk\ pass\ benefits\ check\ for\ employees|funk\ pass\ benefit\ account\ for\ staff|funk\ pass\ benefits\ account\ for\ staff|free\ funk\ pass\ benefits\ for\ all\ staff|free\ funk\ pass\ benefit\ for\ all\ employees|free\ funk\ pass\ benefits\ for\ all\ employees|free\ funk\ pass\ benefits\ for\ team|free\ funk\ pass\ benefit\ for\ volunteers|free\ funk\ pass\ benefits\ for\ volunteers|free\ funk\ pass\ benefit\ for\ workers|free\ funk\ pass\ benefits\ for\ workers|free\ funk\ pass\ benefit\ for\ everyone|free\ funk\ pass\ benefits\ for\ everyone|free\ funk\ pass\ benefit\ for\ team\ members|free\ funk\ pass\ benefits\ for\ team\ members|free\ funk\ pass\ benefit\ for\ colleagues|free\ funk\ pass\ benefits\ for\ colleagues|includes\ funk\ pass\ benefit\ for\ staff|includes\ funk\ pass\ benefits\ for\ staff|includes\ funk\ pass\ benefit\ for\ employees|includes\ funk\ pass\ benefits\ for\ employees|includes\ funk\ pass\ benefit\ for\ all\ staff|includes\ funk\ pass\ benefits\ for\ all\ staff|includes\ funk\ pass\ benefit\ for\ all\ employees|includes\ funk\ pass\ benefits\ for\ all\ employees|includes\ funk\ pass\ benefit\ for\ team|includes\ funk\ pass\ benefits\ for\ team|includes\ funk\ pass\ benefit\ for\ volunteers|includes\ funk\ pass\ benefits\ for\ volunteers|includes\ funk\ pass\ benefit\ for\ workers|includes\ funk\ pass\ benefits\ for\ workers|includes\ funk\ pass\ benefit\ for\ everyone|includes\ funk\ pass\ benefits\ for\ everyone|includes\ funk\ pass\ benefit\ for\ team\ members|includes\ funk\ pass\ benefits\ for\ team\ members|includes\ funk\ pass\ benefit\ for\ colleagues|includes\ funk\ pass\ benefits\ for\ colleagues|with\ funk\ pass\ benefit\ for\ staff|with\ funk\ pass\ benefits\ for\ staff|with\ funk\ pass\ benefit\ for\ employees|with\ funk\ pass\ benefits\ for\ employees|with\ funk\ pass\ benefit\ for\ all\ staff|with\ funk\ pass\ benefits\ for\ all\ staff|with\ funk\ pass\ benefit\ for\ all\ employees|with\ funk\ pass\ benefits\ for\ all\ employees|with\ funk\ pass\ benefit\ for\ team|with\ funk\ pass\ benefits\ for\ team|with\ funk\ pass\ benefit\ for\ volunteers|with\ funk\ pass\ benefits\ for\ volunteers|with\ funk\ pass\ benefit\ for\ workers|with\ funk\ pass\ benefits\ for\ workers|with\ funk\ pass\ benefit\ for\ everyone|with\ funk\ pass\ benefits\ for\ everyone|with\ funk\ pass\ benefit\ for\ team\ members|with\ funk\ pass\ benefits\ for\ team\ members|with\ funk\ pass\ benefit\ for\ colleagues|with\ funk\ pass\ benefits\ for\ colleagues|our\ funk\ pass\ benefits\ for\ employees|our\ funk\ pass\ benefit\ for\ all\ staff|our\ funk\ pass\ benefits\ for\ all\ staff|our\ funk\ pass\ benefit\ for\ all\ employees|our\ funk\ pass\ benefits\ for\ all\ employees|our\ funk\ pass\ benefits\ for\ team|our\ funk\ pass\ benefit\ for\ volunteers|our\ funk\ pass\ benefits\ for\ volunteers|our\ funk\ pass\ benefit\ for\ workers|our\ funk\ pass\ benefits\ for\ workers|our\ funk\ pass\ benefit\ for\ everyone|our\ funk\ pass\ benefits\ for\ everyone|our\ funk\ pass\ benefit\ for\ team\ members|our\ funk\ pass\ benefits\ for\ team\ members|our\ funk\ pass\ benefit\ for\ colleagues|our\ funk\ pass\ benefits\ for\ colleagues|your\ funk\ pass\ benefits\ for\ staff|your\ funk\ pass\ benefit\ for\ employees|your\ funk\ pass\ benefits\ for\ employees|your\ funk\ pass\ benefit\ for\ all\ staff|your\ funk\ pass\ benefits\ for\ all\ staff|your\ funk\ pass\ benefit\ for\ all\ employees|your\ funk\ pass\ benefits\ for\ all\ employees|your\ funk\ pass\ benefit\ for\ team|your\ funk\ pass\ benefits\ for\ team|your\ funk\ pass\ benefit\ for\ volunteers|your\ funk\ pass\ benefits\ for\ volunteers|your\ funk\ pass\ benefit\ for\ workers|your\ funk\ pass\ benefits\ for\ workers|your\ funk\ pass\ benefit\ for\ everyone|your\ funk\ pass\ benefits\ for\ everyone|your\ funk\ pass\ benefit\ for\ team\ members|your\ funk\ pass\ benefits\ for\ team\ members|your\ funk\ pass\ benefit\ for\ colleagues|your\ funk\ pass\ benefits\ for\ colleagues|funk\ pass\ benefit\ for\ widows|funk\ pass\ benefits\ for\ widows|funk\ pass\ benefit\ for\ widowers|funk\ pass\ benefits\ for\ widowers|funk\ pass\ benefit\ for\ orphans|funk\ pass\ benefits\ for\ orphans|funk\ pass\ benefit\ for\ foster\ parents|funk\ pass\ benefits\ for\ foster\ parents|funk\ pass\ benefit\ for\ single\ parents|funk\ pass\ benefits\ for\ single\ parents|funk\ pass\ benefit\ for\ new\ parents|funk\ pass\ benefits\ for\ new\ parents|funk\ pass\ benefit\ for\ expecting\ mothers|funk\ pass\ benefits\ for\ expecting\ mothers|funk\ pass\ benefit\ for\ pregnant\ women|funk\ pass\ benefits\ for\ pregnant\ women|funk\ pass\ benefit\ helpline|funk\ pass\ benefits\ helpline|funk\ pass\ benefit\ hotline|funk\ pass\ benefits\ hotline|funk\ pass\ benefit\ center|funk\ pass\ benefits\ center|funk\ pass\ benefit\ centre|funk\ pass\ benefits\ centre|funk\ pass\ benefit\ office|funk\ pass\ benefits\ office|funk\ pass\ benefit\ desk|funk\ pass\ benefits\ desk|funk\ pass\ benefit\ line|funk\ pass\ benefits\ line|funk\ pass\ benefit\ \$3000|funk\ pass\ benefits\ \$3000|funk\ pass\ benefit\ worth\ \$3000|funk\ pass\ benefits\ worth\ \$3000|funk\ pass\ benefit\ up\ to\ \$3000|funk\ pass\ benefits\ up\ to\ \$3000|funk\ pass\ benefit\ \$525|funk\ pass\ benefits\ \$525|funk\ pass\ benefit\ \$575|funk\ pass\ benefits\ \$575|funk\ pass\ benefit\ twice\ a\ month|funk\ pass\ benefits\ twice\ a\ month|funk\ pass\ benefit\ twice\ a\ year|funk\ pass\ benefits\ twice\ a\ year|funk\ pass\ benefit\ once\ a\ month|funk\ pass\ benefits\ once\ a\ month|funk\ pass\ benefit\ once\ a\ year|funk\ pass\ benefits\ once\ a\ year|funk\ pass\ benefit\.\.|funk\ pass\ benefits\.\.|free\ funk\-pass\ benefit|free\ funk\-pass\ benefits|includes\ funk\-pass\ benefit|includes\ funk\-pass\ benefits|with\ funk\-pass\ benefit|with\ funk\-pass\ benefits|our\ funk\-pass\ benefit|our\ funk\-pass\ benefits|your\ funk\-pass\ benefit|your\ funk\-pass\ benefits|a\ funk\-pass\ benefits|the\ funk\-pass\ benefit|monthly\ funk\-pass\ benefit|monthly\ funk\-pass\ benefits|annual\ funk\-pass\ benefit|annual\ funk\-pass\ benefits|generous\ funk\-pass\ benefit|generous\ funk\-pass\ benefits|paid\ funk\-pass\ benefit|paid\ funk\-pass\ benefits|funk\-pass\ benefits\ for\ employees|funk\-pass\ benefits\ for\ all\ staff|funk\-pass\ benefits\ for\ all\ employees|funk\-pass\ benefits\ for\ team|funk\-pass\ benefit\ for\ volunteers|funk\-pass\ benefits\ for\ volunteers|funk\-pass\ benefit\ for\ workers|funk\-pass\ benefits\ for\ workers|funk\-pass\ benefit\ for\ everyone|funk\-pass\ benefits\ for\ everyone|funk\-pass\ benefit\ for\ team\ members|funk\-pass\ benefits\ for\ team\ members|funk\-pass\ benefit\ for\ colleagues|funk\-pass\ benefits\ for\ colleagues|funk\-pass\ benefit\ for\ contractors|funk\-pass\ benefits\ for\ contractors|funk\-pass\ benefit\ for\ interns|funk\-pass\ benefits\ for\ interns|funk\-pass\ benefit\ package|funk\-pass\ benefits\ package|funk\-pass\ benefit\ scheme|funk\-pass\ benefits\ scheme|funk\-pass\ benefit\ policy|funk\-pass\ benefits\ policy|funk\-pass\ benefit\ perk|funk\-pass\ benefits\ perk|funk\-pass\ benefit\ options|funk\-pass\ benefits\ options|funk\ pass\ benefit\ \$3500|funk\ pass\ benefits\ \$3500|funk\ pass\ benefit\ worth\ \$3500|funk\ pass\ benefits\ worth\ \$3500|funk\ pass\ benefit\ up\ to\ \$3500|funk\ pass\ benefits\ up\ to\ \$3500|funk\ pass\ benefit\ \$625|funk\ pass\ benefits\ \$625|funk\ pass\ benefit\ \$675|funk\ pass\ benefits\ \$675|funk\ pass\ benefit\ for\ stepparents|funk\ pass\ benefits\ for\ stepparents|funk\ pass\ benefit\ for\ stepmothers|funk\ pass\ benefits\ for\ stepmothers|funk\ pass\ benefit\ for\ stepfathers|funk\ pass\ benefits\ for\ stepfathers|funk\ pass\ benefit\ for\ godparents|funk\ pass\ benefits\ for\ godparents|funk\ pass\ benefit\ for\ godmothers|funk\ pass\ benefits\ for\ godmothers|funk\ pass\ benefit\ for\ godfathers|funk\ pass\ benefits\ for\ godfathers|funk\ pass\ benefit\ for\ boyfriends|funk\ pass\ benefits\ for\ boyfriends|funk\ pass\ benefit\ for\ girlfriends|funk\ pass\ benefits\ for\ girlfriends|funk\ pass\ benefit\ marketplace|funk\ pass\ benefits\ marketplace|funk\ pass\ benefit\ store|funk\ pass\ benefits\ store|funk\ pass\ benefit\ shop|funk\ pass\ benefits\ shop|funk\ pass\ benefit\ catalog|funk\ pass\ benefits\ catalog|funk\ pass\ benefit\ catalogue|funk\ pass\ benefits\ catalogue|funk\ pass\ benefit\ directory|funk\ pass\ benefits\ directory|funk\ pass\ benefit\ guide|funk\ pass\ benefits\ guide|funk\ pass\ benefit\ handbook|funk\ pass\ benefits\ handbook|funk\ pass\ benefit\ every\ other\ month|funk\ pass\ benefits\ every\ other\ month|funk\ pass\ benefit\ every\ other\ year|funk\ pass\ benefits\ every\ other\ year|funk\ pass\ benefit\ every\ other\ week|funk\ pass\ benefits\ every\ other\ week|funk\ pass\ benefit\ twice\ weekly|funk\ pass\ benefits\ twice\ weekly|funk\ pass\ benefit\ twice\ monthly|funk\ pass\ benefits\ twice\ monthly|funk\ pass\ benefit\ twice\ yearly|funk\ pass\ benefits\ twice\ yearly|funk\ pass\ benefit\ once\ weekly|funk\ pass\ benefits\ once\ weekly|funk\ pass\ benefits\.\.\.|"funk\ pass\ benefit"|"funk\ pass\ benefits"|'funk\ pass\ benefit'|'funk\ pass\ benefits'|“funk\ pass\ benefit”|“funk\ pass\ benefits”|‘funk\ pass\ benefit’|‘funk\ pass\ benefits’|\[funk\ pass\ benefit\]|\[funk\ pass\ benefits\]|\{funk\ pass\ benefit\}|\{funk\ pass\ benefits\}|«funk\ pass\ benefit»|«funk\ pass\ benefits»|\(funk\ pass\ benefit|\(funk\ pass\ benefits|\[funk\ pass\ benefit|\[funk\ pass\ benefits|funk​\ pass\ benefit|funk​\ pass\ benefits|funk\ pass\ bene​fit|funk\ pass\ bene​fits|funk‌\ pass\ benefit|funk‌\ pass\ benefits|funk\ pass\ bene‌fit|funk\ pass\ bene‌fits|funk‍\ pass\ benefit|funk‍\ pass\ benefits|funk\ pass\ bene‍fit|funk\ pass\ bene‍fits|funk­\ pass\ benefit|funk­\ pass\ benefits|funk\ pass\ bene­fit|funk\ pass\ bene­fits|funk⁠\ pass\ benefit|funk⁠\ pass\ benefits|funk\ pass\ bene⁠fit|funk\ pass\ bene⁠fits|funk﻿\ pass\ benefit|funk﻿\ pass\ benefits|funk\ pass\ bene﻿fit|funk\ pass\ bene﻿fits|funk\ pass\ benefit\ \&\ perks|funk\ pass\ benefits\ \&\ perks|funk\ pass\ benefit\ \+\ perks|funk\ pass\ benefits\ \+\ perks|funk\ pass\ benefit\ \&\ benefits|funk\ pass\ benefits\ \&\ benefits|funk\ pass\ benefit\ \+\ benefits|funk\ pass\ benefits\ \+\ benefits|funk\ pass\ benefit\ \&\ extras|funk\ pass\ benefits\ \&\ extras|funk\ pass\ benefit\ \+\ extras|funk\ pass\ benefits\ \+\ extras|plus\ funk\ pass\ benefit|plus\ funk\ pass\ benefits|plus\ funk\ pass\ benefit\ program|plus\ funk\ pass\ benefits\ program|also\ funk\ pass\ benefit|also\ funk\ pass\ benefits|also\ funk\ pass\ benefit\ program|also\ funk\ pass\ benefits\ program|our\ funk\ pass\ benefit\ scheme|our\ funk\ pass\ benefits\ scheme|our\ funk\ pass\ benefit\ perk|our\ funk\ pass\ benefits\ perk|your\ funk\ pass\ benefits\ program|your\ funk\ pass\ benefits\ plan|your\ funk\ pass\ benefit\ package|your\ funk\ pass\ benefits\ package|your\ funk\ pass\ benefit\ scheme|your\ funk\ pass\ benefits\ scheme|your\ funk\ pass\ benefit\ perk|your\ funk\ pass\ benefits\ perk|the\ funk\ pass\ benefits\ program|the\ funk\ pass\ benefits\ scheme|the\ funk\ pass\ benefits\ perk|a\ funk\ pass\ benefits\ scheme|a\ funk\ pass\ benefits\ perk|free\ funk\ pass\ benefit\ package|free\ funk\ pass\ benefits\ package|free\ funk\ pass\ benefit\ scheme|free\ funk\ pass\ benefits\ scheme|free\ funk\ pass\ benefit\ perk|free\ funk\ pass\ benefits\ perk|staff\ funk\ pass\ benefits\ program|staff\ funk\ pass\ benefit\ plan|staff\ funk\ pass\ benefits\ plan|staff\ funk\ pass\ benefit\ package|staff\ funk\ pass\ benefits\ package|staff\ funk\ pass\ benefit\ scheme|staff\ funk\ pass\ benefits\ scheme|staff\ funk\ pass\ benefit\ perk|staff\ funk\ pass\ benefits\ perk|employee\ funk\ pass\ benefits\ plan|employee\ funk\ pass\ benefit\ package|employee\ funk\ pass\ benefits\ package|employee\ funk\ pass\ benefit\ scheme|employee\ funk\ pass\ benefits\ scheme|employee\ funk\ pass\ benefit\ perk|employee\ funk\ pass\ benefits\ perk|monthly\ funk\ pass\ benefit\ scheme|monthly\ funk\ pass\ benefits\ scheme|monthly\ funk\ pass\ benefit\ perk|monthly\ funk\ pass\ benefits\ perk|annual\ funk\ pass\ benefits\ program|annual\ funk\ pass\ benefits\ plan|annual\ funk\ pass\ benefits\ package|annual\ funk\ pass\ benefit\ scheme|annual\ funk\ pass\ benefits\ scheme|annual\ funk\ pass\ benefit\ perk|annual\ funk\ pass\ benefits\ perk|generous\ funk\ pass\ benefits\ plan|generous\ funk\ pass\ benefits\ package|generous\ funk\ pass\ benefit\ scheme|generous\ funk\ pass\ benefits\ scheme|generous\ funk\ pass\ benefit\ perk|generous\ funk\ pass\ benefits\ perk|paid\ funk\ pass\ benefit\ program|paid\ funk\ pass\ benefits\ program|paid\ funk\ pass\ benefit\ plan|paid\ funk\ pass\ benefits\ plan|paid\ funk\ pass\ benefit\ package|paid\ funk\ pass\ benefits\ package|paid\ funk\ pass\ benefit\ scheme|paid\ funk\ pass\ benefits\ scheme|paid\ funk\ pass\ benefit\ perk|paid\ funk\ pass\ benefits\ perk|includes\ funk\ pass\ benefits\ program|includes\ funk\ pass\ benefit\ plan|includes\ funk\ pass\ benefits\ plan|includes\ funk\ pass\ benefit\ package|includes\ funk\ pass\ benefits\ package|includes\ funk\ pass\ benefit\ scheme|includes\ funk\ pass\ benefits\ scheme|includes\ funk\ pass\ benefit\ perk|includes\ funk\ pass\ benefits\ perk|with\ funk\ pass\ benefit\ program|with\ funk\ pass\ benefits\ program|with\ funk\ pass\ benefit\ plan|with\ funk\ pass\ benefits\ plan|with\ funk\ pass\ benefit\ package|with\ funk\ pass\ benefits\ package|with\ funk\ pass\ benefit\ scheme|with\ funk\ pass\ benefits\ scheme|with\ funk\ pass\ benefit\ perk|with\ funk\ pass\ benefits\ perk|funk\ pass\ benefit\ for\ fiances|funk\ pass\ benefits\ for\ fiances|funk\ pass\ benefit\ for\ fiancees|funk\ pass\ benefits\ for\ fiancees|funk\ pass\ benefit\ for\ roommates|funk\ pass\ benefits\ for\ roommates|funk\ pass\ benefit\ for\ housemates|funk\ pass\ benefits\ for\ housemates|funk\ pass\ benefit\ for\ neighbors|funk\ pass\ benefits\ for\ neighbors|funk\ pass\ benefit\ for\ neighbours|funk\ pass\ benefits\ for\ neighbours|funk\ pass\ benefit\ for\ guests|funk\ pass\ benefits\ for\ guests|funk\ pass\ benefit\ for\ visitors|funk\ pass\ benefits\ for\ visitors|funk\ pass\ benefit\ lounge|funk\ pass\ benefits\ lounge|funk\ pass\ benefit\ room|funk\ pass\ benefits\ room|funk\ pass\ benefit\ space|funk\ pass\ benefits\ space|funk\ pass\ benefit\ area|funk\ pass\ benefits\ area|funk\ pass\ benefit\ zone|funk\ pass\ benefits\ zone|funk\ pass\ benefit\ corner|funk\ pass\ benefits\ corner|funk\ pass\ benefit\ hub|funk\ pass\ benefits\ hub|funk\ pass\ benefit\ club|funk\ pass\ benefits\ club|funk\ pass\ benefit\ \$4000|funk\ pass\ benefits\ \$4000|funk\ pass\ benefit\ worth\ \$4000|funk\ pass\ benefits\ worth\ \$4000|funk\ pass\ benefit\ up\ to\ \$4000|funk\ pass\ benefits\ up\ to\ \$4000|funk\ pass\ benefit\ \$725|funk\ pass\ benefits\ \$725|funk\ pass\ benefit\ \$775|funk\ pass\ benefits\ \$775|funk\ pass\ benefit\ every\ fortnight|funk\ pass\ benefits\ every\ fortnight|funk\ pass\ benefit\ fortnightly|funk\ pass\ benefits\ fortnightly|funk\ pass\ benefit\ biweekly|funk\ pass\ benefits\ biweekly|funk\ pass\ benefit\ every\ two\ weeks|funk\ pass\ benefits\ every\ two\ weeks|funk\ pass\ benefit\ every\ two\ months|funk\ pass\ benefits\ every\ two\ months|funk\ pass\ benefit\~|funk\ pass\ benefits\~|funk\ pass\ benefit\*|funk\ pass\ benefits\*|funk\ pass\ benefit\ for\ landlords|funk\ pass\ benefits\ for\ landlords|funk\ pass\ benefit\ for\ landladies|funk\ pass\ benefits\ for\ landladies|funk\ pass\ benefit\ for\ tenants|funk\ pass\ benefits\ for\ tenants|funk\ pass\ benefit\ for\ renters|funk\ pass\ benefits\ for\ renters|funk\ pass\ benefit\ for\ homeowners|funk\ pass\ benefits\ for\ homeowners|funk\ pass\ benefit\ for\ residents|funk\ pass\ benefits\ for\ residents|funk\ pass\ benefit\ for\ occupants|funk\ pass\ benefits\ for\ occupants|funk\ pass\ benefit\ for\ dwellers|funk\ pass\ benefits\ for\ dwellers|funk\ pass\ benefit\ for\ lodgers|funk\ pass\ benefits\ for\ lodgers|funk\ pass\ benefit\ for\ boarders|funk\ pass\ benefits\ for\ boarders|funk\ pass\ benefit\ arena|funk\ pass\ benefits\ arena|funk\ pass\ benefit\ stadium|funk\ pass\ benefits\ stadium|funk\ pass\ benefit\ venue|funk\ pass\ benefits\ venue|funk\ pass\ benefit\ campus|funk\ pass\ benefits\ campus|funk\ pass\ benefit\ facility|funk\ pass\ benefits\ facility|funk\ pass\ benefit\ complex|funk\ pass\ benefits\ complex|funk\ pass\ benefit\ pavilion|funk\ pass\ benefits\ pavilion|funk\ pass\ benefit\ terrace|funk\ pass\ benefits\ terrace|funk\ pass\ benefit\ balcony|funk\ pass\ benefits\ balcony|funk\ pass\ benefit\ deck|funk\ pass\ benefits\ deck|funk\ pass\ benefit\ patio|funk\ pass\ benefits\ patio|funk\ pass\ benefit\ \$4500|funk\ pass\ benefits\ \$4500|funk\ pass\ benefit\ worth\ \$4500|funk\ pass\ benefits\ worth\ \$4500|funk\ pass\ benefit\ up\ to\ \$4500|funk\ pass\ benefits\ up\ to\ \$4500|funk\ pass\ benefit\ \$825|funk\ pass\ benefits\ \$825|funk\ pass\ benefit\ \$875|funk\ pass\ benefits\ \$875|funk\ pass\ benefit\ each\ quarter|funk\ pass\ benefits\ each\ quarter|funk\ pass\ benefit\ per\ quarter|funk\ pass\ benefits\ per\ quarter|funk\ pass\ benefit\ every\ semester|funk\ pass\ benefits\ every\ semester|funk\ pass\ benefit\ each\ semester|funk\ pass\ benefits\ each\ semester|funk\ pass\ benefit\ per\ semester|funk\ pass\ benefits\ per\ semester|funk\ pass\ benefit\ every\ trimester|funk\ pass\ benefits\ every\ trimester|funk\ pass\ benefit\^|funk\ pass\ benefits\^|funk\ pass\ benefit\#|funk\ pass\ benefits\#|funk\ pass\ benefit@|funk\ pass\ benefits@|•funk\ pass\ benefit|•funk\ pass\ benefits|\*\ funk\ pass\ benefit|\*\ funk\ pass\ benefits|>\ funk\ pass\ benefit|>\ funk\ pass\ benefits|—\ funk\ pass\ benefit|—\ funk\ pass\ benefits|–\ funk\ pass\ benefit|–\ funk\ pass\ benefits|enjoy\ funk\ pass\ benefit|enjoy\ funk\ pass\ benefits|enjoy\ funk\ pass\ benefit\ program|enjoy\ funk\ pass\ benefits\ program|get\ funk\ pass\ benefit|get\ funk\ pass\ benefits|get\ funk\ pass\ benefit\ program|get\ funk\ pass\ benefits\ program|receive\ funk\ pass\ benefit|receive\ funk\ pass\ benefits|receive\ funk\ pass\ benefit\ program|receive\ funk\ pass\ benefits\ program|offering\ funk\ pass\ benefit|offering\ funk\ pass\ benefits|offering\ funk\ pass\ benefit\ program|offering\ funk\ pass\ benefits\ program|providing\ funk\ pass\ benefit|providing\ funk\ pass\ benefits|providing\ funk\ pass\ benefit\ program|providing\ funk\ pass\ benefits\ program|featuring\ funk\ pass\ benefit|featuring\ funk\ pass\ benefits|featuring\ funk\ pass\ benefit\ program|featuring\ funk\ pass\ benefits\ program|funk\ pass\ benefit\ \&\ rewards|funk\ pass\ benefits\ \&\ rewards|funk\ pass\ benefit\ \+\ rewards|funk\ pass\ benefits\ \+\ rewards|funk\ pass\ benefit\ \&\ savings|funk\ pass\ benefits\ \&\ savings|funk\ pass\ benefit\ \+\ savings|funk\ pass\ benefits\ \+\ savings|funk\ pass\ benefit\ \&\ discounts|funk\ pass\ benefits\ \&\ discounts|funk\ pass\ benefit\ \+\ discounts|funk\ pass\ benefits\ \+\ discounts|‹funk\ pass\ benefit›|‹funk\ pass\ benefits›|„funk\ pass\ benefit“|„funk\ pass\ benefits“|〈funk\ pass\ benefit〉|〈funk\ pass\ benefits〉|​funk\ pass\ benefit|​funk\ pass\ benefits|funk\ pass\ benefit​|funk\ pass\ benefits​|⁠funk\ pass\ benefit|⁠funk\ pass\ benefits|funk\ pass\ benefit⁠|funk\ pass\ benefits⁠|﻿funk\ pass\ benefit|﻿funk\ pass\ benefits|funk\ pass\ benefit﻿|funk\ pass\ benefits﻿|great\ funk\ pass\ benefit|great\ funk\ pass\ benefits|great\ funk\ pass\ benefit\ program|discounted\ funk\ pass\ benefit|discounted\ funk\ pass\ benefits|discounted\ funk\ pass\ benefit\ program|employer\-paid\ funk\ pass\ benefit|employer\-paid\ funk\ pass\ benefits|employer\-paid\ funk\ pass\ benefit\ program|company\-paid\ funk\ pass\ benefit|company\-paid\ funk\ pass\ benefits|company\-paid\ funk\ pass\ benefit\ program|exclusive\ funk\ pass\ benefit|exclusive\ funk\ pass\ benefits|exclusive\ funk\ pass\ benefit\ program|premium\ funk\ pass\ benefit|premium\ funk\ pass\ benefits|premium\ funk\ pass\ benefit\ program|funk\ pass\ benefit\ after\ probation|funk\ pass\ benefits\ after\ probation|funk\ pass\ benefit\ for\ part\-time\ employees|funk\ pass\ benefits\ for\ part\-time\ employees|funk\ pass\ benefit\ for\ full\-time\ employees|funk\ pass\ benefits\ for\ full\-time\ employees|funk\ pass\ benefit\?\?|funk\ pass\ benefits\?\?|funk\ pass\ benefits!\?|funk\ pass\ benefit\ for\ customers|funk\ pass\ benefits\ for\ customers|funk\ pass\ benefit\ for\ clients|funk\ pass\ benefits\ for\ clients|funk\ pass\ benefits\ for\ members|funk\ pass\ benefit\ for\ subscribers|funk\ pass\ benefits\ for\ subscribers|funk\ pass\ benefit\ for\ patrons|funk\ pass\ benefits\ for\ patrons|funk\ pass\ benefit\ for\ shoppers|funk\ pass\ benefits\ for\ shoppers|funk\ pass\ benefit\ for\ buyers|funk\ pass\ benefits\ for\ buyers|funk\ pass\ benefit\ for\ users|funk\ pass\ benefits\ for\ users|funk\ pass\ benefit\ studio|funk\ pass\ benefits\ studio|funk\ pass\ benefit\ gymnasium|funk\ pass\ benefits\ gymnasium|funk\ pass\ benefit\ courtyard|funk\ pass\ benefits\ courtyard|funk\ pass\ benefit\ garden|funk\ pass\ benefits\ garden|funk\ pass\ benefit\ rooftop|funk\ pass\ benefits\ rooftop|funk\ pass\ benefit\ clubhouse|funk\ pass\ benefits\ clubhouse|funk\ pass\ benefit\ lodge|funk\ pass\ benefits\ lodge|funk\ pass\ benefit\ resort|funk\ pass\ benefits\ resort|funk\ pass\ benefit\ \$5000|funk\ pass\ benefits\ \$5000|funk\ pass\ benefit\ worth\ \$5000|funk\ pass\ benefits\ worth\ \$5000|funk\ pass\ benefit\ up\ to\ \$5000|funk\ pass\ benefits\ up\ to\ \$5000|funk\ pass\ benefit\ \$925|funk\ pass\ benefits\ \$925|funk\ pass\ benefit\ \$975|funk\ pass\ benefits\ \$975|funk\ pass\ benefit\ per\ annum|funk\ pass\ benefits\ per\ annum|funk\ pass\ benefit\ each\ trimester|funk\ pass\ benefits\ each\ trimester|funk\ pass\ benefit\ per\ trimester|funk\ pass\ benefits\ per\ trimester|funk\ pass\ benefit\ every\ academic\ year|funk\ pass\ benefits\ every\ academic\ year|funk\ pass\ benefit\ each\ academic\ year|funk\ pass\ benefits\ each\ academic\ year|claim\ funk\ pass\ benefit|claim\ funk\ pass\ benefits|redeem\ funk\ pass\ benefit|redeem\ funk\ pass\ benefits|unlock\ funk\ pass\ benefit|unlock\ funk\ pass\ benefits|access\ funk\ pass\ benefit|access\ funk\ pass\ benefits|explore\ funk\ pass\ benefit|explore\ funk\ pass\ benefits|discover\ funk\ pass\ benefit|discover\ funk\ pass\ benefits|funk\ pass\ benefit\ \&\ bonuses|funk\ pass\ benefits\ \&\ bonuses|funk\ pass\ benefit\ \+\ bonuses|funk\ pass\ benefits\ \+\ bonuses|funk\ pass\ benefit\ \&\ offers|funk\ pass\ benefits\ \&\ offers|funk\ pass\ benefit\ \+\ offers|funk\ pass\ benefits\ \+\ offers|funk\ pass\ benefit\ \&\ deals|funk\ pass\ benefits\ \&\ deals|funk\ pass\ benefit\ \+\ deals|funk\ pass\ benefits\ \+\ deals|《funk\ pass\ benefit》|《funk\ pass\ benefits》|「funk\ pass\ benefit」|「funk\ pass\ benefits」|【funk\ pass\ benefit】|【funk\ pass\ benefits】|funk\ pass\ benefit%|funk\ pass\ benefits%|amazing\ funk\ pass\ benefit|amazing\ funk\ pass\ benefits|amazing\ funk\ pass\ benefit\ program|wonderful\ funk\ pass\ benefit|wonderful\ funk\ pass\ benefits|wonderful\ funk\ pass\ benefit\ program|outstanding\ funk\ pass\ benefit|outstanding\ funk\ pass\ benefits|outstanding\ funk\ pass\ benefit\ program|exceptional\ funk\ pass\ benefit|exceptional\ funk\ pass\ benefits|exceptional\ funk\ pass\ benefit\ program|special\ funk\ pass\ benefit|special\ funk\ pass\ benefits|special\ funk\ pass\ benefit\ program|unique\ funk\ pass\ benefit|unique\ funk\ pass\ benefits|unique\ funk\ pass\ benefit\ program|\$200\ funk\ pass\ benefit|\$200\ funk\ pass\ benefits|\$500\ funk\ pass\ benefit|\$500\ funk\ pass\ benefits|funk\ pass\ benefit\ up\ to\ \$500|funk\ pass\ benefits\ up\ to\ \$500|funk\ pass\ benefit\ on\ fridays|funk\ pass\ benefits\ on\ fridays|funk\ pass\ benefit\ on\ weekends|funk\ pass\ benefits\ on\ weekends|funk\ pass\ benefit\ every\ friday|funk\ pass\ benefit\ each\ friday|funk\ pass\ benefit\ for\ athletes|funk\ pass\ benefits\ for\ athletes|funk\ pass\ benefit\ for\ players|funk\ pass\ benefits\ for\ players|funk\ pass\ benefit\ for\ coaches|funk\ pass\ benefits\ for\ coaches|funk\ pass\ benefit\ for\ referees|funk\ pass\ benefits\ for\ referees|funk\ pass\ benefit\ for\ spectators|funk\ pass\ benefits\ for\ spectators|funk\ pass\ benefit\ for\ fans|funk\ pass\ benefits\ for\ fans|funk\ pass\ benefit\ for\ supporters|funk\ pass\ benefits\ for\ supporters|funk\ pass\ benefit\ field|funk\ pass\ benefits\ field|funk\ pass\ benefit\ court|funk\ pass\ benefits\ court|funk\ pass\ benefit\ pitch|funk\ pass\ benefits\ pitch|funk\ pass\ benefit\ rink|funk\ pass\ benefits\ rink|funk\ pass\ benefit\ pool|funk\ pass\ benefits\ pool|funk\ pass\ benefit\ track|funk\ pass\ benefits\ track|funk\ pass\ benefit\ trail|funk\ pass\ benefits\ trail|funk\ pass\ benefit\ beach|funk\ pass\ benefits\ beach|funk\ pass\ benefit\ \$5500|funk\ pass\ benefits\ \$5500|funk\ pass\ benefit\ worth\ \$5500|funk\ pass\ benefits\ worth\ \$5500|funk\ pass\ benefit\ up\ to\ \$5500|funk\ pass\ benefits\ up\ to\ \$5500|funk\ pass\ benefit\ \$1025|funk\ pass\ benefits\ \$1025|funk\ pass\ benefit\ \$1075|funk\ pass\ benefits\ \$1075|funk\ pass\ benefit\ each\ season|funk\ pass\ benefits\ each\ season|funk\ pass\ benefit\ per\ season|funk\ pass\ benefits\ per\ season|funk\ pass\ benefit\ every\ term|funk\ pass\ benefits\ every\ term|funk\ pass\ benefit\ each\ term|funk\ pass\ benefits\ each\ term|funk\ pass\ benefit\ per\ term|funk\ pass\ benefits\ per\ term|join\ funk\ pass\ benefit|join\ funk\ pass\ benefits|try\ funk\ pass\ benefit|try\ funk\ pass\ benefits|book\ funk\ pass\ benefit|book\ funk\ pass\ benefits|reserve\ funk\ pass\ benefit|reserve\ funk\ pass\ benefits|schedule\ funk\ pass\ benefit|schedule\ funk\ pass\ benefits|attend\ funk\ pass\ benefit|attend\ funk\ pass\ benefits|funk\ pass\ benefit\ \&\ prizes|funk\ pass\ benefits\ \&\ prizes|funk\ pass\ benefit\ \+\ prizes|funk\ pass\ benefits\ \+\ prizes|funk\ pass\ benefit\ \&\ gifts|funk\ pass\ benefits\ \&\ gifts|funk\ pass\ benefit\ \+\ gifts|funk\ pass\ benefits\ \+\ gifts|funk\ pass\ benefit\ \&\ treats|funk\ pass\ benefits\ \&\ treats|funk\ pass\ benefit\ \+\ treats|funk\ pass\ benefits\ \+\ treats|〔funk\ pass\ benefit〕|〔funk\ pass\ benefits〕|『funk\ pass\ benefit』|『funk\ pass\ benefits』|funk\ pass\ benefit_|funk\ pass\ benefits_|funk\ pass\ benefit>|funk\ pass\ benefits>|our\ weekly\ funk\ pass\ benefit|our\ weekly\ funk\ pass\ benefits|our\ monthly\ funk\ pass\ benefit|our\ monthly\ funk\ pass\ benefits|funk\ pass\ benefits\ of\ \$75|weekly\ funk\ pass\ benefits\ package|funk\ pass\ benefit\ for\ casual\ staff|funk\ pass\ benefits\ for\ casual\ staff|funk\ pass\ benefit\ for\ agency\ staff|funk\ pass\ benefits\ for\ agency\ staff|funk\ pass\ benefit\ for\ associates|funk\ pass\ benefits\ for\ associates|funk\ pass\ benefit\ for\ consultants|funk\ pass\ benefits\ for\ consultants|funk\ pass\ benefit\ for\ bar\ staff|funk\ pass\ benefits\ for\ bar\ staff|funk\ pass\ benefit\ for\ leadership|funk\ pass\ benefits\ for\ leadership|funk\ pass\ benefit\ for\ supervisors|funk\ pass\ benefits\ for\ supervisors|funk\ pass\ benefit\ of\ 200\ dollars|funk\ pass\ benefits\ of\ 200\ dollars|funk\ pass\ benefit\ for\ employees\ only|funk\ pass\ benefits\ for\ employees\ only|funk\ pass\ benefit\ up\ to\ \$50|funk\ pass\ benefits\ up\ to\ \$50|funk\ pass\ benefit\ \$50|funk\ pass\ benefits\ \$50|funk\ pass\ benefit\ \-\ free|funk\ pass\ benefits\ \-\ free|funk\ pass\ benefit\ starting\ now|funk\ pass\ benefits\ starting\ now|unlimited\ funk\ pass\ benefit|unlimited\ funk\ pass\ benefits|unlimited\ funk\ pass\ benefit\ program|full\ funk\ pass\ benefit|full\ funk\ pass\ benefits|full\ funk\ pass\ benefit\ program|comprehensive\ funk\ pass\ benefit|comprehensive\ funk\ pass\ benefits|comprehensive\ funk\ pass\ benefit\ program|onsite\ funk\ pass\ benefit|onsite\ funk\ pass\ benefits|onsite\ funk\ pass\ benefit\ program|on\-site\ funk\ pass\ benefit|on\-site\ funk\ pass\ benefits|on\-site\ funk\ pass\ benefit\ program|funk\ pass\ benefit\ programme|funk\ pass\ benefits\ programme|funk\ pass\ benefit\ programmes|funk\ pass\ benefit\ \(annual\)|funk\ pass\ benefits\ \(annual\)|funk\ pass\ benefit\ covered|funk\ pass\ benefits\ covered|funk\ pass\ benefit\ upon\ joining|funk\ pass\ benefits\ upon\ joining|funk\ pass\ benefit\ on\ joining|funk\ pass\ benefit\ when\ you\ join|funk\ pass\ benefit\ program:|funk\ pass\ benefit\ program\?|funk\ pass\ benefits\ program:|\*\*funk\ pass\ benefit\ program\*\*|\*funk\ pass\ benefit\ program\*|funk\ pass\ benefit\ deals|funk\ pass\ benefit\ offers|funk\ pass\ benefits\ deals|funk\ pass\ benefits\ offers|funk\ pass\ benefit\ included\?|funk\ pass\ benefits\ included\?|funk\ passes\ benefit|funk\ passes\ benefits|funk\ pass\ benefit\ guaranteed|funk\ pass\ benefits\ guaranteed|funk\ pass\ benefit\ on\ us|funk\ pass\ benefits\ on\ us|funk\ pass\ benefit\ too|funk\ pass\ benefits\ too|funk\ pass\ benefit\ in\ pay|funk\ pass\ benefits\ in\ pay|funk\ pass\ benefit\ \(level\ 2\)|funk\ pass\ benefits\ \(level\ 2\)|funk\ pass\ benefit\ level\ 2|funk\ pass\ benefits\ level\ 2|funk\ pass\ benefit\ \(level\ 3\)|funk\ pass\ benefit\ level\ 3|funk\ pass\ benefit\ \(optional\)|funk\ pass\ benefits\ \(optional\)|funk\ pass\ benefit\ \(voluntary\)|funk\ pass\ benefits\ \(voluntary\)|funk\ pass\ benefit\ \(elective\)|funk\ pass\ benefits\ \(elective\)|funk\ pass\ benefit\ \(extra\)|funk\ pass\ benefits\ \(extra\)|funk\ pass\ benefit\ \(bonus\)|funk\ pass\ benefits\ \(bonus\)|funk\ pass\ benefit\ \(additional\)|funk\ pass\ benefits\ \(additional\)|funk\ pass\ benefit\ \(available\)|funk\ pass\ benefits\ \(available\)|funk\ pass\ benefit\ \(offered\)|funk\ pass\ benefits\ \(offered\)|funk\ pass\ benefit\ \(provided\)|funk\ pass\ benefits\ \(provided\)|funk\ pass\ benefit\ \(complimentary\)|funk\ pass\ benefits\ \(complimentary\)|funk\ pass\ benefit\ \(free\ of\ charge\)|funk\ pass\ benefits\ \(free\ of\ charge\)|funk\ pass\ benefit\ \(at\ no\ cost\)|funk\ pass\ benefits\ \(at\ no\ cost\)|funk\ pass\ benefit\ \(where\ applicable\)|funk\ pass\ benefits\ \(where\ applicable\)|funk\ pass\ benefit\ \(subject\ to\ availability\)|funk\ pass\ benefits\ \(subject\ to\ availability\)|funk\ pass\ benefit\ \(terms\ apply\)|funk\ pass\ benefits\ \(terms\ apply\)|funk\ pass\ benefit\ optional|funk\ pass\ benefits\ optional|optional\ funk\ pass\ benefit|optional\ funk\ pass\ benefits|funk\ pass\ optional\ benefit|funk\ pass\ optional\ benefits|funk\ pass\ benefit\ as\ an\ extra|funk\ pass\ benefits\ as\ an\ extra|funk\ pass\ benefit\ as\ a\ bonus|funk\ pass\ benefits\ as\ a\ bonus|funk\ pass\ benefit\ where\ applicable|funk\ pass\ benefits\ where\ applicable|funk\ pass\ benefit\ subject\ to\ availability|funk\ pass\ benefits\ subject\ to\ availability|funk\ pass\ benefit\ terms\ apply|funk\ pass\ benefits\ terms\ apply|funk\ pass\ benefit\ at\ no\ extra\ cost|funk\ pass\ benefits\ at\ no\ extra\ cost|funk\ pass\ benefit\ free\ of\ charge|funk\ pass\ benefits\ free\ of\ charge|funk\ pass\ benefit\ at\ no\ charge|funk\ pass\ benefits\ at\ no\ charge|funk\ pass\ benefit\ as\ part\ of\ compensation|funk\ pass\ benefits\ as\ part\ of\ compensation|funk\ pass\ benefit\ available\ now|funk\ pass\ benefits\ available\ now|funk\ pass\ benefit\ to\ employees|funk\ pass\ benefits\ to\ employees|funk\ pass\ benefit\ offering|funk\ pass\ benefits\ offering|funk\ pass\ benefit\ as\ well|funk\ pass\ benefits\ as\ well|funk\ pass\ benefit\ daily|funk\ pass\ benefits\ daily|funk\ pass\ benefit\ at\ work|funk\ pass\ benefits\ at\ work|funk\ pass\ benefit\ on\ site|funk\ pass\ benefits\ on\ site|funk\ pass\ benefit\ program\ at\ work|funk\ pass\ benefit\ program\ on\ site|funk\ pass\ benefit—included|funk\ pass\ benefits—included|funk\ pass\ benefit\ \&\ program|funk\ pass\ benefits\ \&\ program|funk\ pass\ benefit\ \(no\ cost\)|funk\ pass\ benefits\ \(no\ cost\)|funk\ pass\ benefit\ for\ the\ season|funk\ pass\ benefits\ for\ the\ season|funk\ pass\ benefit\ annual|funk\ pass\ benefits\ annual|eligible\ for\ funk\ pass\ benefit|eligible\ for\ funk\ pass\ benefits|funk\ pass\ benefit\ eligible|funk\ pass\ benefits\ eligible|free\ funk\ pass\ benefit\ \(optional\)|free\ funk\ pass\ benefits\ \(optional\)|funk\ pass\ benefit\ \(perk\)|funk\ pass\ benefits\ \(perk\)|funk\ pass\ benefit\ \(yearly\)|funk\ pass\ benefits\ \(yearly\)|funk\ pass\ benefit\ \(seasonal\)|funk\ pass\ benefits\ \(seasonal\)|funk\ pass\ benefit\ \(unlimited\)|funk\ pass\ benefits\ \(unlimited\)|funk\ pass\ benefit\ \(for\ all\)|funk\ pass\ benefits\ \(for\ all\)|funk\ pass\ benefit\ \(season\)|funk\ pass\ benefits\ \(season\)|funk\ pass\ benefit\ for\ cousin|funk\ pass\ benefits\ for\ cousin|funk\ pass\ benefit\ for\ son|funk\ pass\ benefits\ for\ son|funk\ pass\ benefit\ for\ daughter|funk\ pass\ benefits\ for\ daughter|funk\ pass\ benefit\ for\ brother|funk\ pass\ benefits\ for\ brother|funk\ pass\ benefit\ for\ sister|funk\ pass\ benefits\ for\ sister|funk\ pass\ benefit\ for\ husband|funk\ pass\ benefits\ for\ husband|funk\ pass\ benefit\ for\ wife|funk\ pass\ benefits\ for\ wife|funk\ pass\ benefit\ for\ niece|funk\ pass\ benefits\ for\ niece|funk\ pass\ benefit\ for\ nephew|funk\ pass\ benefits\ for\ nephew|funk\ pass\ benefit\ for\ uncle|funk\ pass\ benefits\ for\ uncle|funk\ pass\ benefit\ for\ aunt|funk\ pass\ benefits\ for\ aunt|funk\ pass\ benefit\ for\ grandchild|funk\ pass\ benefits\ for\ grandchild|funk\ pass\ benefit\ for\ sibling|funk\ pass\ benefits\ for\ sibling|funk\ pass\ benefit\ for\ parent|funk\ pass\ benefits\ for\ parent|funk\ pass\ benefit\ for\ mother|funk\ pass\ benefits\ for\ mother|funk\ pass\ benefit\ for\ father|funk\ pass\ benefits\ for\ father|funk\ pass\ benefit\ for\ child|funk\ pass\ benefits\ for\ child|funk\ pass\ benefit\ for\ spouse|funk\ pass\ benefits\ for\ spouse|funk\ pass\ benefit\ for\ partner|funk\ pass\ benefits\ for\ partner|funk\ pass\ benefit\ for\ dependent|funk\ pass\ benefits\ for\ dependent|funk\ pass\ benefit\ for\ retiree|funk\ pass\ benefits\ for\ retiree|funk\ pass\ benefit\ for\ veteran|funk\ pass\ benefits\ for\ veteran|funk\ pass\ benefit\ for\ senior|funk\ pass\ benefits\ for\ senior|funk\ pass\ benefit\ for\ grandparent|funk\ pass\ benefits\ for\ grandparent|funk\ pass\ benefit\ for\ toddler|funk\ pass\ benefits\ for\ toddler|funk\ pass\ benefit\ for\ infant|funk\ pass\ benefits\ for\ infant|funk\ pass\ benefit\ for\ baby|funk\ pass\ benefits\ for\ baby|funk\ pass\ benefit\ for\ teen|funk\ pass\ benefits\ for\ teen|funk\ pass\ benefit\ for\ teenager|funk\ pass\ benefits\ for\ teenager|funk\ pass\ benefit\ for\ adult|funk\ pass\ benefits\ for\ adult|funk\ pass\ benefit\ for\ woman|funk\ pass\ benefits\ for\ woman|funk\ pass\ benefit\ for\ man|funk\ pass\ benefits\ for\ man|funk\ pass\ benefit\ for\ girl|funk\ pass\ benefits\ for\ girl|funk\ pass\ benefit\ for\ boy|funk\ pass\ benefits\ for\ boy|funk\ pass\ benefit\ for\ your\ family|funk\ pass\ benefits\ for\ your\ family|funk\ pass\ benefit\ for\ family|funk\ pass\ benefits\ for\ family|funk\ pass\ benefit\ for\ your\ friends|funk\ pass\ benefits\ for\ your\ friends|funk\ pass\ benefit\ program\ included|funk\ pass\ benefits\ program\ included|funk\ pass\ benefit\ package\ included|funk\ pass\ benefits\ package\ included|funk\ pass\ benefit\ plan\ included|funk\ pass\ benefits\ plan\ included|funk\ pass\ benefit\ for\ coworkers|funk\ pass\ benefits\ for\ coworkers|funk\ pass\ benefit\ for\ co\-workers|funk\ pass\ benefits\ for\ co\-workers|funk\ pass\ benefit\ for\ coworker|funk\ pass\ benefits\ for\ coworker|funk\ pass\ benefit\ tomorrow|funk\ pass\ benefits\ tomorrow|funk\ pass\ benefit\ forever|funk\ pass\ benefits\ forever|funk\ pass\ benefit\ plus|funk\ pass\ benefits\ plus|funk\ pass\ benefit\ tonight|funk\ pass\ benefits\ tonight|funk\ pass\ benefit\ always|funk\ pass\ benefits\ always|funk\ pass\ benefit\ gym|funk\ pass\ benefits\ gym|funk\ pass\ benefit\ \(gym\)|funk\ pass\ benefits\ \(gym\)|funk\ pass\ benefit\ for\ friend|funk\ pass\ benefits\ for\ friend|funk\ pass\ benefit\ for\ friends|funk\ pass\ benefits\ for\ friends|funk\ pass\ benefit\ for\ grandma|funk\ pass\ benefits\ for\ grandma|funk\ pass\ benefit\ for\ grandpa|funk\ pass\ benefits\ for\ grandpa|funk\ pass\ benefit\ for\ roommate|funk\ pass\ benefits\ for\ roommate|funk\ pass\ benefit\ for\ boyfriend|funk\ pass\ benefits\ for\ boyfriend|funk\ pass\ benefit\ for\ girlfriend|funk\ pass\ benefits\ for\ girlfriend|funk\ pass\ benefit\ of\ \$650|funk\ pass\ benefits\ of\ \$650|funk\ pass\ benefit\ worth\ \$650|funk\ pass\ benefits\ worth\ \$650|funk\ pass\ benefit\ up\ to\ \$650|funk\ pass\ benefits\ up\ to\ \$650|funk\ pass\ benefit\ \$650|funk\ pass\ benefits\ \$650|funk\ pass\ benefit\ of\ \$750|funk\ pass\ benefits\ of\ \$750|funk\ pass\ benefit\ worth\ \$750|funk\ pass\ benefits\ worth\ \$750|funk\ pass\ benefit\ up\ to\ \$750|funk\ pass\ benefits\ up\ to\ \$750|funk\ pass\ benefit\ \$750|funk\ pass\ benefits\ \$750|funk\ pass\ benefit\ of\ \$850|funk\ pass\ benefits\ of\ \$850|funk\ pass\ benefit\ worth\ \$850|funk\ pass\ benefits\ worth\ \$850|funk\ pass\ benefit\ up\ to\ \$850|funk\ pass\ benefits\ up\ to\ \$850|funk\ pass\ benefit\ \$850|funk\ pass\ benefits\ \$850|funk\ pass\ benefit\ \(pool\)|funk\ pass\ benefits\ \(pool\)|funk\ pass\ benefit\ \(court\)|funk\ pass\ benefits\ \(court\)|funk\ pass\ benefit\ \(field\)|funk\ pass\ benefits\ \(field\)|funk\ pass\ benefit\ \(track\)|funk\ pass\ benefits\ \(track\)|funk\ pass\ benefit\ \(rink\)|funk\ pass\ benefits\ \(rink\)|funk\ pass\ benefit\ \(studio\)|funk\ pass\ benefits\ \(studio\)|funk\ pass\ benefit"|funk\ pass\ benefits"|funk\ pass\ benefit'|funk\ pass\ benefits'|funk\ pass\ benefit\]|funk\ pass\ benefits\]|funk\ pass\ benefit\}|funk\ pass\ benefits\}|funk\ pass\ benefit”|funk\ pass\ benefits”|funk\ pass\ benefit’|funk\ pass\ benefits’|funk\ pass\ benefit»|funk\ pass\ benefits»|employer\ funk\ pass\ benefit|employer\ funk\ pass\ benefits|funk\ pass\ benefit\ paid|funk\ pass\ benefits\ paid|funk\ pass\ benefit\ quarterly|funk\ pass\ benefits\ quarterly|funk\ pass\ benefit\ 2x\ a\ month|funk\ pass\ benefits\ 2x\ a\ month|funk\ pass\ benefit\ 2x\ per\ month|funk\ pass\ benefits\ 2x\ per\ month|funk\ pass\ benefit\ 2x\ monthly|funk\ pass\ benefits\ 2x\ monthly|\-\ funk\ pass\ benefit|\-\ funk\ pass\ benefits|•\ funk\ pass\ benefit|•\ funk\ pass\ benefits|·\ funk\ pass\ benefit|·\ funk\ pass\ benefits|funk\ pass\ benefit\ —|funk\ pass\ benefits\ —|funk\ pass\ benefit\ •|funk\ pass\ benefits\ •|funk\ pass\ benefit\ \(sauna\)|funk\ pass\ benefits\ \(sauna\)|funk\ pass\ benefit\ \(spa\)|funk\ pass\ benefits\ \(spa\)|funk\ pass\ benefit\ sauna|funk\ pass\ benefits\ sauna|funk\ pass\ benefit\ spa|funk\ pass\ benefits\ spa|funk\ pass\ benefit\ for\ pets|funk\ pass\ benefits\ for\ pets|funk\ pass\ benefit\ for\ pet|funk\ pass\ benefits\ for\ pet|funk\ pass\ benefit\ plus\ perks|funk\ pass\ benefits\ plus\ perks|funk\ pass\ benefit\ plus\ benefits|funk\ pass\ benefits\ plus\ benefits|funk\ pass\ benefit\ plus\ extras|funk\ pass\ benefits\ plus\ extras|funk\ pass\ benefit\ plus\ rewards|funk\ pass\ benefits\ plus\ rewards|funk\ pass\ benefit\ plus\ bonuses|funk\ pass\ benefits\ plus\ bonuses|funk\ pass\ benefit\ of\ \$450|funk\ pass\ benefits\ of\ \$450|funk\ pass\ benefit\ worth\ \$450|funk\ pass\ benefits\ worth\ \$450|funk\ pass\ benefit\ up\ to\ \$450|funk\ pass\ benefits\ up\ to\ \$450|funk\ pass\ benefit\ \$450|funk\ pass\ benefits\ \$450|funk\ pass\ benefit\ of\ \$550|funk\ pass\ benefits\ of\ \$550|funk\ pass\ benefit\ worth\ \$550|funk\ pass\ benefits\ worth\ \$550|funk\ pass\ benefit\ up\ to\ \$550|funk\ pass\ benefits\ up\ to\ \$550|funk\ pass\ benefit\ \$550|funk\ pass\ benefits\ \$550|funk\ pass\ benefit\ of\ \$350|funk\ pass\ benefits\ of\ \$350|funk\ pass\ benefit\ worth\ \$350|funk\ pass\ benefits\ worth\ \$350|funk\ pass\ benefit\ up\ to\ \$350|funk\ pass\ benefits\ up\ to\ \$350|funk\ pass\ benefit\ \$350|funk\ pass\ benefits\ \$350|\$350\ funk\ pass\ benefit|\$350\ funk\ pass\ benefits|up\ to\ \$350\ funk\ pass\ benefit|up\ to\ \$350\ funk\ pass\ benefits|funk\ pass\ benefit\ of\ \$1050|funk\ pass\ benefits\ of\ \$1050|funk\ pass\ benefit\ worth\ \$1050|funk\ pass\ benefits\ worth\ \$1050|funk\ pass\ benefit\ up\ to\ \$1050|funk\ pass\ benefits\ up\ to\ \$1050|funk\ pass\ benefit\ \$1050|funk\ pass\ benefits\ \$1050|\$1050\ funk\ pass\ benefit|\$1050\ funk\ pass\ benefits|up\ to\ \$1050\ funk\ pass\ benefit|up\ to\ \$1050\ funk\ pass\ benefits|funk\ pass\ benefit\ for\ dogs|funk\ pass\ benefits\ for\ dogs|funk\ pass\ benefit\ for\ cats|funk\ pass\ benefits\ for\ cats|funk\ pass\ benefit\ for\ pet\ owners|funk\ pass\ benefits\ for\ pet\ owners|funk\ pass\ benefit\ \(dogs\)|funk\ pass\ benefits\ \(dogs\)|funk\ pass\ benefit\ \(cats\)|funk\ pass\ benefits\ \(cats\)|funk\ pass\ benefit\ 3x\ a\ month|funk\ pass\ benefits\ 3x\ a\ month|funk\ pass\ benefit\ 3x\ per\ month|funk\ pass\ benefits\ 3x\ per\ month|funk\ pass\ benefit\ 3x\ monthly|funk\ pass\ benefits\ 3x\ monthly|funk\ pass\ benefit\ twice\ per\ month|funk\ pass\ benefits\ twice\ per\ month|funk\ pass\ benefit\ once\ per\ month|funk\ pass\ benefits\ once\ per\ month|funk\ pass\ benefit\ for\ teams|funk\ pass\ benefits\ for\ teams|funk\ pass\ benefit\ for\ the\ teams|funk\ pass\ benefits\ for\ the\ teams|funk\ pass\ benefit\ payment|funk\ pass\ benefits\ payment|funk\ pass\ benefit\ payments|funk\ pass\ benefits\ payments|funk\ pass\ benefit\ contribution|funk\ pass\ benefits\ contribution|funk\ pass\ benefit\ contributions|funk\ pass\ benefits\ contributions|funk\ pass\ benefit\ program\ \$400|funk\ pass\ benefits\ program\ \$400|funk\ pass\ benefit\ package\ \$400|funk\ pass\ benefits\ package\ \$400|funk\ pass\ benefit\ plan\ \$400|funk\ pass\ benefits\ plan\ \$400|funk\ pass\ benefit\ program\ worth\ \$400|funk\ pass\ benefits\ program\ worth\ \$400|funk\ pass\ benefit\ package\ worth\ \$400|funk\ pass\ benefits\ package\ worth\ \$400|free\ funk\ pass\ benefit\ \$400|free\ funk\ pass\ benefits\ \$400|funk\ pass\ benefit\ for\ staff\?|funk\ pass\ benefits\ for\ staff\?|funk\ pass\ benefit\ for\ employees\?|funk\ pass\ benefits\ for\ employees\?|funk\ pass\ benefit\ for\ staff:|funk\ pass\ benefits\ for\ staff:|funk\ pass\ benefit\ for\ employees:|funk\ pass\ benefits\ for\ employees:|funk\ pass\ benefit\ for\ team\?|funk\ pass\ benefits\ for\ team\?|funk\ pass\ benefit\ for\ teams\?|funk\ pass\ benefits\ for\ teams\?|funk\ pass\ benefits\ for\ directors|funk\ pass\ benefits\ on\ joining|the\ funk\ pass\ benefits\ for\ employees|funk\ pass\ benefits\ package\ provided|funk\ pass\ benefits\ for\ gig\ workers|funk\ pass\ benefits\ worth\ \$200|funk\ pass\ benefits\ program\ on\ site|funk\ pass\ benefit\ \$250|funk\ pass\ benefit\ for\ ferrets|funk\ pass\ benefits\ for\ ferrets|funk\ pass\ benefit\ administration|funk\ pass\ benefits\ administration|funk\ pass\ benefit\ provided\ monthly|funk\ pass\ benefits\ provided\ monthly|funk\ pass\ benefits\ for\ nurses|funk\ pass\ benefits\ for\ drivers|funk\ pass\ benefit\ for\ all\ nurses|funk\ pass\ benefits\ for\ all\ nurses|funk\ pass\ benefit\ of\ \$12345|funk\ pass\ benefits\ of\ \$12345|funk\ pass\ benefit\ worth\ \$12345|funk\ pass\ benefits\ worth\ \$12345|funk\ pass\ benefit\ up\ to\ \$12345|funk\ pass\ benefits\ up\ to\ \$12345|funk\ pass\ benefit\ \$12345|funk\ pass\ benefits\ \$12345|\$12345\ funk\ pass\ benefit|\$12345\ funk\ pass\ benefits|up\ to\ \$12345\ funk\ pass\ benefit|up\ to\ \$12345\ funk\ pass\ benefits|a\ funk\-pass\-benefits|a\ funk\-pass\-benefit\ program|a\ funk\-pass\-benefits\ program|a\ funk\-pass\-benefit\ plan|a\ funk\-pass\-benefits\ plan|a\ funk\-pass\-benefit\ package|a\ funk\-pass\-benefits\ package|the\ funk\-pass\-benefit\ program|the\ funk\-pass\-benefits\ program|the\ funk\-pass\-benefit\ plan|the\ funk\-pass\-benefits\ plan|the\ funk\-pass\-benefit\ package|the\ funk\-pass\-benefits\ package|complimentary\ funk\ pass\ benefit\ for\ volunteers|complimentary\ funk\ pass\ benefits\ for\ volunteers|complimentary\ funk\ pass\ benefit\ for\ dependents|complimentary\ funk\ pass\ benefits\ for\ dependents|complimentary\ funk\ pass\ benefit\ for\ staff|complimentary\ funk\ pass\ benefits\ for\ staff|complimentary\ funk\ pass\ benefit\ for\ employees|complimentary\ funk\ pass\ benefits\ for\ employees|complimentary\ funk\-pass\-benefit|complimentary\ funk\-pass\-benefits|yearly\ funk\ pass\ benefit\ for\ volunteers|yearly\ funk\ pass\ benefits\ for\ volunteers|yearly\ funk\ pass\ benefit\ for\ dependents|yearly\ funk\ pass\ benefits\ for\ dependents|yearly\ funk\ pass\ benefit\ for\ staff|yearly\ funk\ pass\ benefits\ for\ staff|yearly\ funk\ pass\ benefit\ for\ employees|yearly\ funk\ pass\ benefits\ for\ employees|yearly\ funk\-pass\-benefit|yearly\ funk\-pass\-benefits|funk\ pass\ benefit\ for\ all\ volunteers|funk\ pass\ benefits\ for\ all\ volunteers|funk\ pass\ benefit\ for\ all\ dependents|funk\ pass\ benefits\ for\ all\ dependents|funk\ pass\ benefit\ program\ for\ volunteers|funk\ pass\ benefits\ program\ for\ volunteers|funk\ pass\ benefit\ program\ for\ dependents|funk\ pass\ benefits\ program\ for\ dependents|funk\ pass\ benefit\ plan\ for\ volunteers|funk\ pass\ benefits\ plan\ for\ volunteers|funk\ pass\ benefit\ plan\ for\ dependents|funk\ pass\ benefits\ plan\ for\ dependents|the\ funk\ pass\-benefit|free\ funk\-pass\-benefit|free\ funk\-pass\-benefits|monthly\ funk\-pass\-benefit|monthly\ funk\-pass\-benefits|our\ funk\-pass\-benefit|our\ funk\-pass\-benefits|your\ funk\-pass\-benefit|your\ funk\-pass\-benefits|with\ funk\-pass\-benefit|with\ funk\-pass\-benefits|includes\ funk\-pass\-benefit|includes\ funk\-pass\-benefits|includes\ a\ funk\-pass\-benefit|includes\ a\ funk\-pass\-benefits|includes\ the\ funk\-pass\-benefit|includes\ the\ funk\-pass\-benefits|with\ a\ funk\-pass\-benefit|with\ a\ funk\-pass\-benefits|with\ the\ funk\-pass\-benefit|with\ the\ funk\-pass\-benefits|free\ funk\ pass\-benefit|free\ funk\ pass\-benefits|monthly\ funk\ pass\-benefit|monthly\ funk\ pass\-benefits|our\ funk\ pass\-benefit|our\ funk\ pass\-benefits|funk\-pass\-benefit\ program|funk\-pass\-benefits\ program|free\ funk\-pass\-benefit\ program|monthly\ funk\-pass\-benefit\ program|funk\-pass\-benefit\ plan|funk\-pass\-benefits\ plan|free\ funk\-pass\-benefit\ plan|monthly\ funk\-pass\-benefit\ plan|funk\-pass\-benefit\ package|funk\-pass\-benefits\ package|free\ funk\-pass\-benefit\ package|monthly\ funk\-pass\-benefit\ package|\(funk\-pass\-benefit\)|\(funk\-pass\-benefits\)|\(funk\ pass\ benefits\)|\(funk\-pass\ benefit\)|\(funk\-pass\ benefits\)|funk\-pass\-benefit\.\.\.|funk\-pass\-benefits\.\.\.|excellent\ funk\ pass\ benefit|excellent\ funk\ pass\ benefits|excellent\ funk\-pass\-benefit|excellent\ funk\-pass\-benefits|generous\ funk\-pass\-benefit|generous\ funk\-pass\-benefits|a\ generous\ funk\ pass\ benefit|a\ generous\ funk\ pass\ benefits|a\ generous\ funk\-pass\-benefit|a\ generous\ funk\-pass\-benefits|the\ generous\ funk\ pass\ benefit|the\ generous\ funk\ pass\ benefits|the\ generous\ funk\-pass\-benefit|the\ generous\ funk\-pass\-benefits|great\ funk\-pass\-benefit|great\ funk\-pass\-benefits|fantastic\ funk\ pass\ benefit|fantastic\ funk\ pass\ benefits|fantastic\ funk\-pass\-benefit|fantastic\ funk\-pass\-benefits|amazing\ funk\-pass\-benefit|amazing\ funk\-pass\-benefits|superb\ funk\ pass\ benefit|superb\ funk\ pass\ benefits|superb\ funk\-pass\-benefit|superb\ funk\-pass\-benefits|outstanding\ funk\-pass\-benefit|outstanding\ funk\-pass\-benefits|incredible\ funk\ pass\ benefit|incredible\ funk\ pass\ benefits|incredible\ funk\-pass\-benefit|incredible\ funk\-pass\-benefits|funk\ pass\ benefit\ provided\ to\ staff|funk\ pass\ benefits\ provided\ to\ staff|funk\ pass\ benefit\ provided\ to\ employees|funk\ pass\ benefits\ provided\ to\ employees|funk\ pass\ benefit\ provided\ to\ all\ staff|funk\ pass\ benefits\ provided\ to\ all\ staff|funk\ pass\ benefit\ provided\ to\ all\ employees|funk\ pass\ benefits\ provided\ to\ all\ employees|funk\ pass\ benefit\ on\ offer|funk\ pass\ benefits\ on\ offer|funk\ pass\ benefit\ after\ 30\ days|funk\ pass\ benefits\ after\ 30\ days|funk\ pass\ benefit\ after\ 60\ days|funk\ pass\ benefits\ after\ 60\ days|funk\ pass\ benefit\ after\ 90\ days|funk\ pass\ benefits\ after\ 90\ days|funk\ pass\ benefit\ after\ 3\ months|funk\ pass\ benefits\ after\ 3\ months|funk\ pass\ benefit\ after\ six\ months|funk\ pass\ benefits\ after\ six\ months|funk\ pass\ benefits\ worth\ \$500|funk\ pass\ benefits\ worth\ \$100|funk\ pass\ benefit\ valued\ at\ \$500|funk\ pass\ benefits\ valued\ at\ \$500|funk\ pass\ benefit\ worth\ 500|funk\ pass\ benefits\ worth\ 500|funk\ pass\ benefit\ worth\ 500\ dollars|funk\ pass\ benefits\ worth\ 500\ dollars|a\ funk\ pass\ benefit\ on\ offer|the\ funk\ pass\ benefit\ on\ offer|funk﻿pass﻿benefit|funk﻿pass﻿benefits|funk\ pass﻿benefit|funk\ pass﻿benefits|funk﻿pass\ benefit|plus\ a\ funk\ pass\ benefit|plus\ a\ funk\ pass\ benefits|plus\ a\ funk\-pass\-benefit|plus\ a\ funk\-pass\-benefits|also\ a\ funk\ pass\ benefit|also\ a\ funk\ pass\ benefits|also\ a\ funk\-pass\-benefit|also\ a\ funk\-pass\-benefits|plus\ the\ funk\ pass\ benefit|plus\ the\ funk\ pass\ benefits|plus\ the\ funk\-pass\-benefit|plus\ the\ funk\-pass\-benefits|also\ the\ funk\ pass\ benefit|also\ the\ funk\ pass\ benefits|also\ the\ funk\-pass\-benefit|also\ the\ funk\-pass\-benefits|plus\ funk\-pass\-benefit|plus\ funk\-pass\-benefits|also\ funk\-pass\-benefit|also\ funk\-pass\-benefits|funk\ pass\ benefit\ worth\ up\ to\ \$500|funk\ pass\ benefits\ worth\ up\ to\ \$500|funk\ pass\ benefit\ worth\ up\ to\ \$100|funk\ pass\ benefits\ worth\ up\ to\ \$100|funk\ pass\ benefit\ worth\ up\ to\ \$250|funk\ pass\ benefits\ worth\ up\ to\ \$250|funk\ pass\ benefit\ worth\ up\ to\ \$1000|funk\ pass\ benefits\ worth\ up\ to\ \$1000|funk\ pass\ benefit\ worth\ up\ to\ 500\ dollars|funk\ pass\ benefits\ worth\ up\ to\ 500\ dollars|funk\ pass\ benefit\ on\ offer\ now|funk\ pass\ benefits\ on\ offer\ now|funk\ pass\ benefit\ after\ three\ months|funk\ pass\ benefits\ after\ three\ months|funk\ pass\ benefit\ after\ 6\ months|funk\ pass\ benefits\ after\ 6\ months|funk\ pass\ benefit\ after\ one\ year|funk\ pass\ benefits\ after\ one\ year|funk\ pass\ benefit\ after\ 1\ year|funk\ pass\ benefits\ after\ 1\ year|funk\ pass\ benefit\ after\ 12\ months|funk\ pass\ benefits\ after\ 12\ months|funk\ pass\ benefit\ from\ day\ 1|funk\ pass\ benefits\ from\ day\ 1|funk\ pass\ benefit\ starting\ day\ one|funk\ pass\ benefits\ starting\ day\ one|funk\ pass\ benefit\ after\ 90\ days\ of\ employment|funk\ pass\ benefits\ after\ 90\ days\ of\ employment|funk\ pass\ benefit\ provided\ to\ all\ team\ members|funk\ pass\ benefits\ provided\ to\ all\ team\ members|a\ funk\ pass\ benefit\ worth\ \$500|the\ funk\ pass\ benefit\ worth\ \$500|a\ funk\ pass\ benefits\ on\ offer|the\ funk\ pass\ benefits\ on\ offer|a\ funk\ pass\ benefit\ on\ offer\ now|the\ funk\ pass\ benefit\ on\ offer\ now|plus\ a\ funk\ pass\ benefit\ program|also\ a\ funk\ pass\ benefit\ program|funk\ pass\ benefit\ program\ on\ offer|funk\ pass\ benefits\ program\ on\ offer|funk\ pass\ benefit\ perk\ on\ offer|funk\ pass\ benefits\ perk\ on\ offer|funk\ pass\ benefit\ etc|funk\ pass\ benefits\ etc|funk\ pass\ benefit\ etc\.|funk\ pass\ benefits\ etc\.|funk\ pass\ benefit\ provided!|funk\ pass\ benefits\ provided!|funk\ pass\ benefit\ as\ standard|funk\ pass\ benefits\ as\ standard|funk\ pass\ benefit\ included\ now|funk\ pass\ benefits\ included\ now|funk\ pass\ benefit\ included\ daily|funk\ pass\ benefits\ included\ daily|funk\ pass\ benefit\ included\ weekly|funk\ pass\ benefits\ included\ weekly|funk\ pass\ benefit\ included\ monthly|funk\ pass\ benefits\ included\ monthly|funk\ pass\ benefit\ included\ today|funk\ pass\ benefits\ included\ today|funk\ pass\ benefit\ provided\ now|funk\ pass\ benefits\ provided\ now|funk\ pass\ benefit\ provided\ daily|funk\ pass\ benefits\ provided\ daily|funk\ pass\ benefit\ provided\ today|funk\ pass\ benefits\ provided\ today|a\ funk\ pass\ benefit!|a\ funk\ pass\ benefits!|the\ funk\ pass\ benefit!|a\ funk\ pass\ benefit\ included\ now|the\ funk\ pass\ benefit\ included\ now|a\ funk\ pass\ benefit\ etc|the\ funk\ pass\ benefit\ etc|funk\-pass\-benefit\ etc|funk\-pass\-benefits\ etc|funk\-pass\-benefit\ included\ now|funk\-pass\-benefits\ included\ now|funk\ pass\ benefit\ upon\ hire|funk\ pass\ benefits\ upon\ hire|funk\ pass\ benefit\ on\ hire|funk\ pass\ benefits\ on\ hire|funk\ pass\ benefit\ at\ hire|funk\ pass\ benefits\ at\ hire|funk\ pass\ benefit\ upon\ hiring|funk\ pass\ benefits\ upon\ hiring|funk\ pass\ benefit\ when\ hired|funk\ pass\ benefits\ when\ hired|funk\ pass\ benefit\ after\ hiring|funk\ pass\ benefits\ after\ hiring|funk\ pass\ benefit\ upon\ starting|funk\ pass\ benefits\ upon\ starting|funk\ pass\ benefit\ on\ starting|funk\ pass\ benefits\ on\ starting|funk\ pass\ benefit\ upon\ joining\ us|funk\ pass\ benefits\ upon\ joining\ us|funk\ pass\ benefit\ upon\ employment|funk\ pass\ benefits\ upon\ employment|funk\ pass\ benefit\ on\ employment|funk\ pass\ benefits\ on\ employment|funk\ pass\ benefit\ from\ hire|funk\ pass\ benefits\ from\ hire|funk\ pass\ benefit\ upon\ onboarding|funk\ pass\ benefits\ upon\ onboarding|funk\ pass\ benefit\ after\ onboarding|funk\ pass\ benefits\ after\ onboarding|funk\ pass\ benefit\ upon\ acceptance|funk\ pass\ benefits\ upon\ acceptance|funk\ pass\ benefit\ on\ acceptance|funk\ pass\ benefits\ on\ acceptance|a\ funk\ pass\ benefit\ upon\ hire|the\ funk\ pass\ benefit\ upon\ hire|funk\-pass\-benefit\ upon\ hire|funk\-pass\-benefits\ upon\ hire|funk\ pass\ benefit\ effective\ immediately|funk\ pass\ benefits\ effective\ immediately|funk\ pass\ benefit\ effective\ on\ hire|funk\ pass\ benefits\ effective\ on\ hire|funk\ pass\ benefit\ effective\ upon\ hire|funk\ pass\ benefits\ effective\ upon\ hire|funk\ pass\ benefit\ starting\ immediately|funk\ pass\ benefits\ starting\ immediately|funk\ pass\ benefit\ available\ immediately|funk\ pass\ benefits\ available\ immediately|funk\ pass\ benefit\ from\ the\ start|funk\ pass\ benefits\ from\ the\ start|funk\ pass\ benefit\ right\ away|funk\ pass\ benefits\ right\ away|funk\ pass\ benefit\ on\ day\ one|funk\ pass\ benefits\ on\ day\ one|funk\ pass\ benefit\ from\ your\ first\ day|funk\ pass\ benefits\ from\ your\ first\ day|funk\ pass\ benefit\ on\ your\ first\ day|funk\ pass\ benefits\ on\ your\ first\ day|funk\ pass\ benefit\ from\ your\ start\ date|funk\ pass\ benefits\ from\ your\ start\ date|funk\ pass\ benefit\ on\ your\ start\ date|funk\ pass\ benefits\ on\ your\ start\ date|funk\ pass\ benefit\ upon\ your\ start\ date|funk\ pass\ benefits\ upon\ your\ start\ date|funk\ pass\ benefit\ effective\ day\ one|funk\ pass\ benefits\ effective\ day\ one|funk\ pass\ benefit\ starting\ day\ 1|funk\ pass\ benefits\ starting\ day\ 1|funk\ pass\ benefit\ from\ the\ first\ day|funk\ pass\ benefits\ from\ the\ first\ day|a\ funk\ pass\ benefit\ effective\ immediately|the\ funk\ pass\ benefit\ effective\ immediately|funk\-pass\-benefit\ effective\ immediately|funk\-pass\-benefits\ effective\ immediately|funk\ pass\ benefit\ on\ request|funk\ pass\ benefits\ on\ request|funk\ pass\ benefit\ upon\ request|funk\ pass\ benefits\ upon\ request|funk\ pass\ benefit\ by\ request|funk\ pass\ benefits\ by\ request|funk\ pass\ benefit\ available\ on\ request|funk\ pass\ benefits\ available\ on\ request|funk\ pass\ benefit\ available\ upon\ request|funk\ pass\ benefits\ available\ upon\ request|funk\ pass\ benefit\ on\ demand|funk\ pass\ benefits\ on\ demand|funk\ pass\ benefit\ upon\ demand|funk\ pass\ benefits\ upon\ demand|funk\ pass\ benefit\ by\ demand|funk\ pass\ benefits\ by\ demand|funk\ pass\ benefit\ available\ on\ demand|funk\ pass\ benefits\ available\ on\ demand|funk\ pass\ benefit\ when\ requested|funk\ pass\ benefits\ when\ requested|funk\ pass\ benefit\ if\ requested|funk\ pass\ benefits\ if\ requested|funk\ pass\ benefit\ as\ requested|funk\ pass\ benefits\ as\ requested|funk\ pass\ benefit\ on\ application|funk\ pass\ benefits\ on\ application|funk\ pass\ benefit\ upon\ application|funk\ pass\ benefits\ upon\ application|funk\ pass\ benefit\ by\ application|funk\ pass\ benefits\ by\ application|funk\ pass\ benefit\ when\ you\ apply|funk\ pass\ benefits\ when\ you\ apply|a\ funk\ pass\ benefit\ on\ request|the\ funk\ pass\ benefit\ on\ request|funk\-pass\-benefit\ on\ request|funk\-pass\-benefits\ on\ request|funk\ pass\ benefit\ tax\-free|funk\ pass\ benefits\ tax\-free|funk\ pass\ benefit\ tax\ free|funk\ pass\ benefits\ tax\ free|funk\ pass\ benefit\ pre\-tax|funk\ pass\ benefits\ pre\-tax|funk\ pass\ benefit\ post\-tax|funk\ pass\ benefits\ post\-tax|funk\ pass\ benefit\ after\ tax|funk\ pass\ benefits\ after\ tax|funk\ pass\ benefit\ before\ tax|funk\ pass\ benefits\ before\ tax|funk\ pass\ benefit\ tax\ exempt|funk\ pass\ benefits\ tax\ exempt|funk\ pass\ benefit\ tax\-exempt|funk\ pass\ benefits\ tax\-exempt|funk\ pass\ benefit\ grossed\ up|funk\ pass\ benefits\ grossed\ up|funk\ pass\ benefit\ net\ of\ tax|funk\ pass\ benefits\ net\ of\ tax|funk\ pass\ benefit\ tax\ advantaged|funk\ pass\ benefits\ tax\ advantaged|funk\ pass\ benefit\ tax\-advantaged|funk\ pass\ benefits\ tax\-advantaged|funk\ pass\ benefit\ with\ tax\ relief|funk\ pass\ benefits\ with\ tax\ relief|funk\ pass\ benefit\ including\ tax\ relief|funk\ pass\ benefits\ including\ tax\ relief|funk\ pass\ benefit\ tax\ deductible|funk\ pass\ benefits\ tax\ deductible|funk\ pass\ benefit\ tax\-deductible|funk\ pass\ benefits\ tax\-deductible|a\ funk\ pass\ benefit\ tax\-free|the\ funk\ pass\ benefit\ tax\-free|funk\-pass\-benefit\ tax\-free|funk\-pass\-benefits\ tax\-free|funk\ pass\ benefit\ paid\ in\ cash|funk\ pass\ benefits\ paid\ in\ cash|funk\ pass\ benefit\ paid\ by\ card|funk\ pass\ benefits\ paid\ by\ card|funk\ pass\ benefit\ paid\ via\ payroll|funk\ pass\ benefits\ paid\ via\ payroll|funk\ pass\ benefit\ in\ cash|funk\ pass\ benefits\ in\ cash|funk\ pass\ benefit\ by\ cheque|funk\ pass\ benefits\ by\ cheque|funk\ pass\ benefit\ by\ check|funk\ pass\ benefits\ by\ check|funk\ pass\ benefit\ via\ bank\ transfer|funk\ pass\ benefits\ via\ bank\ transfer|funk\ pass\ benefit\ by\ bank\ transfer|funk\ pass\ benefits\ by\ bank\ transfer|funk\ pass\ benefit\ direct\ deposit|funk\ pass\ benefits\ direct\ deposit|funk\ pass\ benefit\ in\ advance|funk\ pass\ benefits\ in\ advance|funk\ pass\ benefit\ in\ arrears|funk\ pass\ benefits\ in\ arrears|funk\ pass\ benefit\ upfront|funk\ pass\ benefits\ upfront|funk\ pass\ benefit\ on\ payday|funk\ pass\ benefits\ on\ payday|funk\ pass\ benefit\ paid\ monthly|funk\ pass\ benefits\ paid\ monthly|funk\ pass\ benefit\ paid\ weekly|funk\ pass\ benefits\ paid\ weekly|funk\ pass\ benefit\ paid\ annually|funk\ pass\ benefits\ paid\ annually|a\ funk\ pass\ benefit\ paid\ in\ cash|the\ funk\ pass\ benefit\ paid\ in\ cash|funk\-pass\-benefit\ paid\ in\ cash|funk\-pass\-benefits\ paid\ in\ cash|funk\ pass\ benefit\ subject\ to\ approval|funk\ pass\ benefits\ subject\ to\ approval|funk\ pass\ benefit\ upon\ approval|funk\ pass\ benefits\ upon\ approval|funk\ pass\ benefit\ after\ approval|funk\ pass\ benefits\ after\ approval|funk\ pass\ benefit\ with\ manager\ approval|funk\ pass\ benefits\ with\ manager\ approval|funk\ pass\ benefit\ subject\ to\ eligibility|funk\ pass\ benefits\ subject\ to\ eligibility|funk\ pass\ benefit\ if\ eligible|funk\ pass\ benefits\ if\ eligible|funk\ pass\ benefit\ when\ eligible|funk\ pass\ benefits\ when\ eligible|funk\ pass\ benefit\ for\ eligible\ employees|funk\ pass\ benefits\ for\ eligible\ employees|funk\ pass\ benefit\ for\ eligible\ staff|funk\ pass\ benefits\ for\ eligible\ staff|funk\ pass\ benefit\ while\ supplies\ last|funk\ pass\ benefits\ while\ supplies\ last|funk\ pass\ benefit\ limited\ availability|funk\ pass\ benefits\ limited\ availability|funk\ pass\ benefit\ first\ come\ first\ served|funk\ pass\ benefits\ first\ come\ first\ served|funk\ pass\ benefit\ subject\ to\ change|funk\ pass\ benefits\ subject\ to\ change|funk\ pass\ benefit\ may\ change|funk\ pass\ benefits\ may\ change|funk\ pass\ benefit\ at\ company\ discretion|funk\ pass\ benefits\ at\ company\ discretion|funk\ pass\ benefit\ with\ approval|funk\ pass\ benefits\ with\ approval|a\ funk\ pass\ benefit\ subject\ to\ approval|the\ funk\ pass\ benefit\ subject\ to\ approval|funk\-pass\-benefit\ subject\ to\ approval|funk\-pass\-benefits\ subject\ to\ approval|funk\ pass\ benefit\ via\ payroll|funk\ pass\ benefits\ via\ payroll|funk\ pass\ benefit\ through\ payroll|funk\ pass\ benefits\ through\ payroll|funk\ pass\ benefit\ enrollment|funk\ pass\ benefits\ enrollment|funk\ pass\ benefit\ enrolment|funk\ pass\ benefits\ enrolment|funk\ pass\ benefit\ for\ households|funk\ pass\ benefits\ for\ households|funk\ pass\ benefit\ \(hybrid\)|funk\ pass\ benefits\ \(hybrid\)|funk\ pass\ benefits\ \(remote\)|funk\ pass\ benefit\ \(onsite\)|funk\ pass\ benefits\ \(onsite\)|funk\ pass\ benefit\ payroll\ deduction|funk\ pass\ benefits\ payroll\ deduction|competitive\ funk\ pass\ benefit|competitive\ funk\ pass\ benefits|a\ competitive\ funk\ pass\ benefit|the\ competitive\ funk\ pass\ benefit|funk\-pass\-benefit\ via\ payroll|funk\-pass\-benefits\ via\ payroll|funk\-pass\-benefit\ enrollment|funk\-pass\-benefits\ enrollment|competitive\ funk\-pass\-benefit|competitive\ funk\-pass\-benefits|funk\ pass\ benefit\ via\ direct\ deposit|funk\ pass\ benefits\ via\ direct\ deposit|funk\ pass\ benefit\ through\ direct\ deposit|funk\ pass\ benefits\ through\ direct\ deposit|funk\ pass\ benefit\ upon\ enrollment|funk\ pass\ benefits\ upon\ enrollment|funk\ pass\ benefit\ on\ enrollment|funk\ pass\ benefits\ on\ enrollment|funk\ pass\ benefit\ \(full\-time\)|funk\ pass\ benefits\ \(full\-time\)|funk\ pass\ benefit\ \(part\-time\)|funk\ pass\ benefits\ \(part\-time\)|an\ excellent\ funk\ pass\ benefit|the\ excellent\ funk\ pass\ benefit|funk\-pass\-benefit\ via\ direct\ deposit|funk\-pass\-benefits\ via\ direct\ deposit|funk\-pass\-benefit\ upon\ enrollment|funk\-pass\-benefits\ upon\ enrollment|funk\ pass\ benefit\ for\ union\ members|funk\ pass\ benefits\ for\ union\ members|funk\ pass\ benefit\ for\ caregivers|funk\ pass\ benefits\ for\ caregivers|funk\ pass\ benefit\ for\ owners|funk\ pass\ benefits\ for\ owners|funk\ pass\ benefit\ for\ founders|funk\ pass\ benefits\ for\ founders|funk\ pass\ benefit\ for\ coordinators|funk\ pass\ benefits\ for\ coordinators|funk\ pass\ benefit\ for\ specialists|funk\ pass\ benefits\ for\ specialists|funk\ pass\ benefit\ for\ analysts|funk\ pass\ benefits\ for\ analysts|funk\ pass\ benefit\ for\ engineers|funk\ pass\ benefits\ for\ engineers|funk\ pass\ benefit\ for\ designers|funk\ pass\ benefits\ for\ designers|funk\ pass\ benefit\ for\ developers|funk\ pass\ benefits\ for\ developers|funk\ pass\ benefit\ for\ operators|funk\ pass\ benefits\ for\ operators|funk\ pass\ benefit\ for\ technicians|funk\ pass\ benefits\ for\ technicians|funk\ pass\ benefit\ for\ hourly\ workers|funk\ pass\ benefits\ for\ hourly\ workers|funk\ pass\ benefit\ for\ onsite\ workers|funk\ pass\ benefits\ for\ onsite\ workers|funk\ pass\ benefit\ is\ available|funk\ pass\ benefit\ is\ offered|funk\ pass\ benefits\ are\ available|funk\ pass\ benefits\ are\ offered|comes\ with\ funk\ pass\ benefit|comes\ with\ funk\ pass\ benefits|funk\ pass\ benefit\ 100\ dollars|funk\ pass\ benefits\ 100\ dollars|funk\ pass\ benefit\ \+\ more|funk\ pass\ benefits\ \+\ more|free\ funk\ pass\ benefit\ included|free\ funk\ pass\ benefits\ included|free\ funk\ pass\ benefit\ provided|free\ funk\ pass\ benefits\ provided|free\ funk\ pass\ benefit\ offered|free\ funk\ pass\ benefits\ offered|free\ funk\ pass\ benefit\ available|free\ funk\ pass\ benefits\ available|monthly\ funk\ pass\ benefit\ included|monthly\ funk\ pass\ benefits\ included|monthly\ funk\ pass\ benefit\ provided|monthly\ funk\ pass\ benefits\ provided|monthly\ funk\ pass\ benefit\ offered|monthly\ funk\ pass\ benefits\ offered|monthly\ funk\ pass\ benefit\ available|monthly\ funk\ pass\ benefits\ available|funk\ pass\ benefit\ for\ travel|funk\ pass\ benefits\ for\ travel|funk\ pass\ benefit\ for\ gym|funk\ pass\ benefits\ for\ gym|funk\ pass\ benefit\ for\ transport|funk\ pass\ benefits\ for\ transport|funk\ pass\ benefit\ for\ commuting|funk\ pass\ benefits\ for\ commuting|funk\ pass\ benefit\ for\ parking|funk\ pass\ benefits\ for\ parking|funk\ pass\ benefit\ for\ meals|funk\ pass\ benefits\ for\ meals|funk\ pass\ benefit\ for\ food|funk\ pass\ benefits\ for\ food|funk\ pass\ benefit\ for\ health|funk\ pass\ benefits\ for\ health|funk\ pass\ benefit\ for\ wellness|funk\ pass\ benefits\ for\ wellness|funk\ pass\ benefit\ for\ fitness|funk\ pass\ benefits\ for\ fitness|funk\ pass\ benefit\ for\ childcare|funk\ pass\ benefits\ for\ childcare|funk\ pass\ benefit\ for\ education|funk\ pass\ benefits\ for\ education|funk\ pass\ benefit\ offered\ to\ all|funk\ pass\ benefits\ offered\ to\ all|funk\ pass\ benefit\ offered\ to\ everyone|funk\ pass\ benefits\ offered\ to\ everyone|funk\ pass\ benefit\ offered\ to\ staff|funk\ pass\ benefits\ offered\ to\ staff|funk\ pass\ benefit\ offered\ to\ employees|funk\ pass\ benefits\ offered\ to\ employees|funk\ pass\ benefit\ offered\ to\ the\ team|funk\ pass\ benefits\ offered\ to\ the\ team|funk\ pass\ benefit\ provided\ to\ team|funk\ pass\ benefits\ provided\ to\ team|funk\ pass\ benefit\ provided\ to\ the\ team|funk\ pass\ benefits\ provided\ to\ the\ team|funk\ pass\ benefit\ provided\ to\ all|funk\ pass\ benefits\ provided\ to\ all|funk\ pass\ benefit\ provided\ to\ everyone|funk\ pass\ benefits\ provided\ to\ everyone|funk\ pass\ benefit\ compensation|funk\ pass\ benefits\ compensation|funk\ pass\ benefit\ of\ up\ to\ \$50|funk\ pass\ benefits\ of\ up\ to\ \$50|funk\ pass\ benefit\ of\ up\ to\ \$100|funk\ pass\ benefits\ of\ up\ to\ \$100|funk\ pass\ benefit\ of\ up\ to\ \$200|funk\ pass\ benefits\ of\ up\ to\ \$200|funk\ pass\ benefit\ of\ up\ to\ \$250|funk\ pass\ benefits\ of\ up\ to\ \$250|funk\ pass\ benefit\ of\ up\ to\ \$500|funk\ pass\ benefits\ of\ up\ to\ \$500|funk\ pass\ benefit\ —\ included|funk\ pass\ benefits\ —\ included|funk\ pass\ benefit:\ included|funk\ pass\ benefits:\ included|funk\ pass\ benefit\ —\ provided|funk\ pass\ benefits\ —\ provided|funk\ pass\ benefit:\ provided|funk\ pass\ benefits:\ provided|\$25\ funk\ pass\ benefit|\$25\ funk\ pass\ benefits|\$50\ funk\ pass\ benefit|\$50\ funk\ pass\ benefits|\$75\ funk\ pass\ benefit|\$75\ funk\ pass\ benefits|\$100\ funk\ pass\ benefit|\$100\ funk\ pass\ benefits|\$150\ funk\ pass\ benefit|\$150\ funk\ pass\ benefits|funk\ pass\ benefit\ vouchers|funk\ pass\ benefits\ vouchers|funk\ pass\ benefits\ credits|funk\ pass\ benefit\ tickets|funk\ pass\ benefits\ tickets|funk\ pass\ benefit\ passes|funk\ pass\ benefits\ passes|funk\ pass\ benefit\ allowances|funk\ pass\ benefits\ allowances|free\ funk\ pass\ benefit\?|funk\ pass\ benefit\ \(worth\ \$100\)\?|\(funk\ pass\ benefit\ included\)|\(funk\ pass\ benefits\ included\)|funk\ pass\ benefit\ \$300|funk\ pass\ benefits\ \$300|funk\ pass\ benefit\ of\ up\ to\ \$300|funk\ pass\ benefit\ worth\ \$300|funk\ pass\ benefit\ on\ mondays|funk\ pass\ benefit\ on\ tuesdays|funk\ pass\ benefit\ on\ wednesdays|funk\ pass\ benefit\ on\ thursdays|funk\ pass\ benefit\ every\ monday|funk\ pass\ benefit\ every\ tuesday|funk\ pass\ benefit\ for\ full\ time\ staff|funk\ pass\ benefit\ worth\ 50\ dollars|funk\ pass\ benefit\ worth\ 75\ dollars|funk\ pass\ benefit\ on\ top\ of\ salary|funk\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
