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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jokgu\ pass\ benefit|jokgu\ pass\ benefit\ program|jokgu\ pass\ provided\ benefit|jokgu\ pass\ allowance\ benefit|jokgu\ pass\ stipend\ benefit|jokgu\ pass\ coverage\ benefit|jokgu\ pass\ perk\ benefit\ program|jokgu\ pass\ access\ benefit\ program|jokgu\ pass\ benefit\ provided|employee\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\ program\ provided|jokgu\ pass\ benefits|jokgu\ pass\ benefit\ included|jokgu\ pass\ benefit\ package|includes\ jokgu\ pass\ benefit|free\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\-program|jokgu\-pass\ benefit\-program|jokgu\ pass\ benefit\ plan|jokgu\ pass\ benefit\ offered|jokgu\ pass\ benefits\ program|jokgu\ pass\-benefit|jokgu\-pass\ benefit|jokgu\-pass\-benefit|jokgu\ pass\-benefit\ program|jokgu\ pass\ benefits\ package|employee\ jokgu\ pass\ benefits|jokgu\ pass\ benefits\ included|jokgu\-pass\ benefits|jokgu\ pass\ benefits\ plan|jokgu\ pass\ benefits\ offered|includes\ jokgu\ pass\ benefits|free\ jokgu\ pass\ benefits|a\ jokgu\ pass\ benefit|the\ jokgu\ pass\ benefit|\(jokgu\ pass\ benefit\)|jokgu\ pass\ benefit\?|jokgu\ pass\ benefit:|jokgu\ pass\ benefits\ program\ provided|jokgu–pass\ benefit|a\ jokgu\ pass\ benefits|the\ jokgu\ pass\ benefits|free\ jokgu\ pass\ benefits\ program|includes\ jokgu\ pass\ benefit\ program|free\ jokgu\ pass\ benefit\ program|jokgu\ pass\ benefit\ available|jokgu\ pass\ benefits\ available|employee\ jokgu\ pass\ benefits\ program|our\ jokgu\ pass\ benefit|with\ jokgu\ pass\ benefit|jokgu\ pass–benefit|jokgu\ pass\ benefit\ for\ employees|jokgu\ pass\ benefits\ for\ employees|jokgu\ pass\ benefit\ for\ all\ employees|jokgu\ pass\ benefits\ for\ all\ employees|jokgu\ pass\ benefit\ for\ staff|jokgu\ pass\ benefits\ for\ staff|jokgu\ pass\ benefit\ for\ all\ staff|jokgu\ pass\ benefits\ for\ all\ staff|jokgu—pass\ benefit|jokgu\ pass—benefit|jokgu—pass\ benefits|jokgu\ pass—benefits|jokgu–pass\ benefits|jokgu\ pass–benefits|jokgu\ pass\-benefits|jokgu\-pass\-benefits|jokgu\ pass\-benefits\ program|jokgu\-pass\ benefits\ program|jokgu\-pass\ benefit\ program|jokgu\-pass\ benefit\ plan|jokgu\-pass\ benefits\ plan|jokgu\ pass\ benefit\ programs|jokgu\ pass\ benefits\ programs|jokgu\ pass\ benefits\-program|jokgu–pass\ benefit\ program|jokgu—pass\ benefit\ program|a\ jokgu\ pass\ benefit\ program|the\ jokgu\ pass\ benefit\ program|a\ jokgu\ pass\ benefits\ program|jokgu–pass–benefit|jokgu–pass–benefits|jokgu—pass—benefit|jokgu\ pass\ benefit\ for\ team|jokgu\ pass\ benefits\ for\ team|jokgu\ pass\ benefit\ for\ the\ team|jokgu\ pass\ benefits\ for\ the\ team|including\ jokgu\ pass\ benefit|including\ jokgu\ pass\ benefits|includes\ a\ jokgu\ pass\ benefit|includes\ the\ jokgu\ pass\ benefit|including\ a\ jokgu\ pass\ benefit|including\ the\ jokgu\ pass\ benefit|your\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\ packages|jokgu\ pass\ benefit\ plans|jokgu\ pass\ benefits\ packages|jokgu\ pass\ benefits\ plans|jokgu\ pass\ benefit\ for\ everyone|jokgu\ pass\ benefits\ for\ everyone|jokgu\ pass\ benefit\ for\ members|jokgu\ pass\ benefit\ for\ workers|jokgu—pass—benefits|jokgu\ pass\ benefit\ for\ team\ members|jokgu\ pass\ benefits\ for\ team\ members|jokgu\ pass\ benefit\ for\ the\ team\ members|jokgu\ pass\ benefits\ for\ the\ team\ members|jokgu\ pass\ benefit\ for\ all\ team\ members|jokgu\ pass\ benefit\ for\ colleagues|jokgu\ pass\ benefits\ for\ colleagues|jokgu\ pass\ benefit\ for\ teammates|jokgu\ pass\ benefits\ for\ teammates|jokgu\ pass\ benefits\ for\ workers|jokgu\ pass\ benefit\ for\ all\ workers|jokgu\ pass\ benefit\ for\ personnel|jokgu\ pass\ benefits\ for\ personnel|jokgu\ pass\ benefits\ for\ all\ workers|jokgu\ pass\ benefits\ for\ all\ team\ members|jokgu\ pass\ benefit\ for\ all\ colleagues|jokgu\ pass\ benefits\ for\ all\ colleagues|jokgu\ pass\ benefit\ for\ all\ teammates|jokgu\ pass\ benefits\ for\ all\ teammates|jokgu\ pass\ benefit\ for\ all\ personnel|jokgu\ pass\ benefits\ for\ all\ personnel|jokgu\ pass\ benefits\ for\ all\ members|jokgu\ pass\ benefit\ for\ all\ members|jokgu\ pass\ benefit\ program\ for\ employees|jokgu\ pass\ benefits\ program\ for\ employees|jokgu\ pass\ benefit\ plan\ for\ staff|jokgu\ pass\ benefits\ plan\ for\ staff|jokgu\ pass\ benefit\ program\ for\ staff|jokgu\ pass\ benefit\ plan\ for\ employees|jokgu\ pass\ benefits\ program\ for\ staff|jokgu\ pass\ benefits\ plan\ for\ employees|jokgu\ pass\ benefit\ for\ our\ staff|jokgu\ pass\ benefits\ for\ our\ staff|jokgu\ pass\ benefit\ for\ our\ team|jokgu\ pass\ benefits\ for\ our\ team|jokgu\ pass\ benefit\ for\ our\ employees|employee\ jokgu\ pass\ benefit\ program|employee\ jokgu\ pass\ benefit\ plan|employees\ jokgu\ pass\ benefit\ program|staff\ jokgu\ pass\ benefit\ program|monthly\ jokgu\ pass\ benefit|monthly\ jokgu\ pass\ benefits|monthly\ jokgu\ pass\ benefit\ program|monthly\ jokgu\ pass\ benefits\ program|monthly\ jokgu\ pass\ benefit\ plan|monthly\ jokgu\ pass\ benefits\ plan|free\ jokgu\ pass\ benefit\ plan|free\ jokgu\ pass\ benefits\ plan|jokgu\ pass\ benefit\ plan\ provided|jokgu\ pass\ benefits\ plan\ provided|jokgu\ pass\ benefit\ package\ provided|our\ jokgu\ pass\ benefits|jokgu\-pass\ benefit\ for\ staff|jokgu\-pass\ benefits\ for\ staff|jokgu\-pass\ benefit\ for\ employees|jokgu\-pass\ benefit\ for\ team|jokgu\-pass\ benefit\ for\ all\ employees|jokgu\-pass\ benefit\ for\ all\ staff|jokgu\ pass\ benefit\ for\ contractors|jokgu\ pass\ benefits\ for\ contractors|jokgu\ pass\ benefit\ scheme|jokgu\ pass\ benefits\ scheme|a\ jokgu\-pass\-benefit|a\ jokgu\-pass\ benefit|a\ jokgu\ pass\-benefit|the\ jokgu\-pass\-benefit|the\ jokgu\-pass\ benefits|the\ jokgu\ pass\-benefits|the\ jokgu\-pass\-benefits|jokgu\-pass\ benefits\ programs|jokgu\-pass\-benefits\ programs|jokgu\ pass\-benefits\ programs|annual\ jokgu\ pass\ benefit|annual\ jokgu\ pass\ benefits|annual\ jokgu\ pass\ benefit\ program|annual\ jokgu\ pass\ benefit\ plan|jokgu\ pass\ benefit\ for\ interns|jokgu\ pass\ benefits\ for\ interns|jokgu\ pass\ benefit\ program\ for\ interns|generous\ jokgu\ pass\ benefit|generous\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ for\ you|jokgu\ pass\ benefits\ for\ you|with\ a\ jokgu\ pass\ benefit|with\ a\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ program\ for\ team|jokgu\ pass\ benefits\ program\ for\ team|jokgu\ pass\ benefit\ plan\ for\ team|jokgu\ pass\ benefits\ plan\ for\ team|jokgu\ pass\ benefit\ program\ for\ the\ team|jokgu\ pass\ benefit\ plan\ for\ the\ team|jokgu\ pass\ benefit\ program\ for\ our\ team|jokgu\ pass\ benefit\ plan\ for\ our\ team|jokgu\ pass\ benefit\ package\ for\ team|jokgu\ pass\ benefits\ package\ for\ team|jokgu\ pass\ benefit\ programs\ for\ team|jokgu\ pass\ benefit\ plans\ for\ team|jokgu\ pass\ benefit\ for\ new\ hires|jokgu\ pass\ benefits\ for\ new\ hires|jokgu\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jokgu\ pass\ benefit|quarterly\ jokgu\ pass\ benefits|quarterly\ jokgu\ pass\ benefit\ program|quarterly\ jokgu\ pass\ benefit\ plan|jokgu\ passs\ benefit|jokgu\ passs\ benefits|jokgu\ pass\ benefit\ monthly|jokgu\ pass\ benefits\ monthly|wellness\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\.\.\.|jokgu\ pass\ benefit\ program\ for\ all\ employees|jokgu\ pass\ benefit\ plan\ for\ all\ staff|jokgu\ pass\ benefit\ package\ for\ employees|jokgu\ pass\ benefit\ program\ for\ contractors|jokgu\ pass\ benefit\ scheme\ for\ employees|jokgu\ pass\ benefit\ available\ for\ employees|jokgu\ pass\ benefit\ included\ for\ staff|jokgu\ pass\ benefit\ stipend|jokgu\ pass\ benefit\ of\ \$100|jokgu\ pass\ benefits\ program\ for\ all\ employees|jokgu\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jokgu\ pass\ benefit|free\ monthly\ jokgu\ pass\ benefits|monthly\ free\ jokgu\ pass\ benefit|free\ weekly\ jokgu\ pass\ benefit|free\ annual\ jokgu\ pass\ benefit|free\ quarterly\ jokgu\ pass\ benefit|weekly\ jokgu\ pass\ benefit|weekly\ jokgu\ pass\ benefits|daily\ jokgu\ pass\ benefit|daily\ jokgu\ pass\ benefits|generous\ jokgu\ pass\ benefit\ program|generous\ jokgu\ pass\ benefits\ program|generous\ jokgu\ pass\ benefit\ plan|generous\ jokgu\ pass\ benefit\ package|monthly\ jokgu\ pass\ benefit\ package|monthly\ jokgu\ pass\ benefits\ package|annual\ jokgu\ pass\ benefit\ package|quarterly\ jokgu\ pass\ benefit\ package|weekly\ jokgu\ pass\ benefit\ package|monthly\ jokgu\ pass\ stipend\ benefit|jokgu\ pass\ benefit\ entitlement|jokgu\ pass\ benefits\ entitlement|jokgu\ pass\ benefit\ offer|jokgu\ pass\ benefits\ offer|jokgu\ pass\ benefit\ perk|jokgu\ pass\ benefits\ perk|jokgu\ pass\ benefit\ available\ for\ staff|jokgu\ pass\ benefit\ \(included\)|jokgu\ pass\ benefits\ \(included\)|free\ jokgu\ pass\ benefit\ for\ staff|free\ jokgu\ pass\ benefits\ for\ staff|free\ jokgu\ pass\ benefit\ for\ employees|free\ jokgu\ pass\ benefits\ for\ employees|free\ jokgu\ pass\ benefit\ for\ team|free\ jokgu\ pass\ benefit\ for\ all\ staff|free\ jokgu\ pass\ benefit\ for\ our\ staff|free\ jokgu\ pass\ benefit\ for\ our\ team|our\ jokgu\ pass\ benefit\ program|our\ jokgu\ pass\ benefits\ program|our\ jokgu\ pass\ benefit\ plan|our\ jokgu\ pass\ benefits\ plan|our\ jokgu\ pass\ benefit\ package|our\ jokgu\ pass\ benefits\ package|your\ jokgu\ pass\ benefit\ program|your\ jokgu\ pass\ benefit\ plan|jokgu\ pass\ benefit\ for\ remote\ staff|jokgu\ pass\ benefits\ for\ remote\ staff|jokgu\ pass\ benefit\ for\ remote\ employees|jokgu\ pass\ benefits\ for\ remote\ employees|jokgu\ pass\ benefit\ for\ remote\ team|jokgu\ pass\ benefit\ for\ remote\ workers|jokgu\ pass\ benefit\ for\ remote\ team\ members|remote\ jokgu\ pass\ benefit|remote\ jokgu\ pass\ benefits|remote\ jokgu\ pass\ benefit\ program|jokgu\ pass\ benefit\ for\ hybrid\ staff|jokgu\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\ for\ on\-site\ staff|staff\ jokgu\ pass\ benefit|staff\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ schemes|jokgu\ pass\ benefits\ schemes|jokgu\ pass\ benefit\ of\ \$50|jokgu\ pass\ benefits\ of\ \$50|jokgu\ pass\ benefit\ of\ \$25|jokgu\ pass\ benefit\ of\ \$200|monthly\ free\ jokgu\ pass\ benefits|free\ monthly\ jokgu\ pass\ benefit\ program|with\ jokgu\ pass\ benefits|with\ the\ jokgu\ pass\ benefit|with\ the\ jokgu\ pass\ benefits|our\ jokgu\ pass\ benefit\ for\ staff|our\ jokgu\ pass\ benefits\ for\ staff|our\ jokgu\ pass\ benefit\ for\ employees|our\ jokgu\ pass\ benefit\ for\ team|your\ jokgu\ pass\ benefit\ for\ staff|jokgu\ pass\ benefits\ provided|jokgu\ pass\ benefit\ provided\ for\ staff|weekly\ jokgu\ pass\ benefit\ program|weekly\ jokgu\ pass\ benefits\ program|weekly\ jokgu\ pass\ benefit\ plan|daily\ jokgu\ pass\ benefit\ program|jokgu\ pass\ benefit\ for\ part\-timers|jokgu\ pass\ benefits\ for\ part\-timers|jokgu\ pass\ benefit\ for\ part\-time\ staff|jokgu\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jokgu\ pass\ benefit|complimentary\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ for\ vendors|jokgu\ pass\ benefits\ for\ vendors|jokgu\ pass\ benefit\ onsite|jokgu\ pass\ benefits\ onsite|jokgu\ pass\ benefit\ on\-site|jokgu\ pass\ benefit\ for\ seasonal\ staff|jokgu\ pass\ benefits\ for\ seasonal\ staff|jokgu\ pass\ benefit\ for\ temporary\ staff|jokgu\ pass\ benefits\ for\ temporary\ staff|jokgu\ pass\ benefit\ for\ contract\ staff|jokgu\ pass\ benefits\ for\ contract\ staff|jokgu\ pass\ benefits\ for\ on\-site\ staff|jokgu\ pass\ benefits\ for\ on\-site\ employees|jokgu\ pass\ benefits\ for\ hybrid\ staff|jokgu\ pass\ benefits\ for\ hybrid\ employees|jokgu\ pass\ benefit\ for\ hybrid\ team|jokgu\ pass\ benefits\ for\ hybrid\ team|jokgu\ pass\ benefits\ for\ remote\ workers|jokgu\ pass\ benefit\ for\ on\-site\ team|jokgu\ pass\ benefits\ for\ on\-site\ team|jokgu\ pass\ benefit\ for\ on\-site\ workers|jokgu\ pass\ benefits\ for\ on\-site\ workers|jokgu\ pass\ benefit\ included\ for\ everyone|jokgu\ pass\ benefits\ included\ for\ everyone|jokgu\ pass\ benefit\ \(free\)|jokgu\ pass\ benefits\ \(free\)|jokgu\ pass\ benefit\ for\ seasonal\ employees|jokgu\ pass\ benefit\ for\ temporary\ employees|seasonal\ jokgu\ pass\ benefit|temporary\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\ for\ seasonal\ workers|jokgu\ pass\ benefits\ for\ seasonal\ workers|jokgu\ pass\ benefit\ for\ contract\ workers|jokgu\ pass\ benefits\ for\ contract\ workers|jokgu\ pass\ benefit\ for\ hybrid\ workers|jokgu\ pass\ benefits\ for\ hybrid\ workers|jokgu\ pass\ benefit\ options|jokgu\ pass\ benefits\ options|jokgu\ pass\ benefit\ option|jokgu\ pass\ benefit\ for\ volunteers|jokgu\ pass\ benefits\ for\ volunteers|jokgu\ pass\ benefits\?|jokgu\ pass\ benefits:|jokgu\ pass\ benefits\.|jokgu\ pass\ benefits!|jokgu\ pass\ benefits\)|jokgu\ pass\ benefit\ included\ for\ all|employees\ jokgu\ pass\ benefit|employees\ jokgu\ pass\ benefits|a\ jokgu\ pass\ benefit\ for\ employees|a\ jokgu\ pass\ benefit\ for\ staff|the\ jokgu\ pass\ benefit\ for\ employees|the\ jokgu\ pass\ benefit\ for\ staff|jokgu\ pass\ benefit\ for\ the\ whole\ team|jokgu\ pass\ benefits\ for\ the\ whole\ team|jokgu\ pass\ benefit\ for\ everybody|jokgu\ pass\ benefits\ for\ everybody|paid\ jokgu\ pass\ benefit|paid\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ reimbursement|jokgu\ pass\ benefits\ reimbursement|jokgu\ pass\ benefit\ for\ new\ staff|jokgu\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jokgu\ pass\ benefit|includes\ generous\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\ for\ new\ employees|jokgu\ pass\ benefits\ for\ new\ employees|jokgu\ pass\ benefit\ for\ all|jokgu\ pass\ benefits\ for\ all|jokgu\ pass\ benefit\ for\ the\ staff|jokgu\ pass\ benefits\ for\ the\ staff|jokgu\ pass\ benefit\ for\ the\ employees|jokgu\ pass\ benefits\ for\ the\ employees|jokgu\ pass\ benefit\ for\ people|jokgu\ pass\ benefits\ for\ people|jokgu\ pass\ benefit\ for\ the\ office|jokgu\ pass\ benefits\ for\ the\ office|offers\ jokgu\ pass\ benefit|offers\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ at\ no\ cost|jokgu\ pass\ benefits\ at\ no\ cost|jokgu\ pass\ benefit\ annually|jokgu\ pass\ benefits\ annually|jokgu\ pass\ benefit\ yearly|jokgu\ pass\ benefits\ yearly|jokgu\ pass\ benefit\ for\ staff\ members|jokgu\ pass\ benefits\ for\ staff\ members|jokgu\ pass\ benefit\ of\ \$75|jokgu\ pass\ benefit\ of\ \$150|jokgu\ pass\ benefit\ of\ \$1000|yearly\ jokgu\ pass\ benefit|yearly\ jokgu\ pass\ benefits|we\ offer\ a\ jokgu\ pass\ benefit|we\ offer\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\ applies|jokgu\ pass\ benefits\ apply|jokgu\ pass\ benefit\ eligibility|jokgu\ pass\ benefits\ eligibility|jokgu\ pass\ benefit\ for\ freelancers|jokgu\ pass\ benefits\ for\ freelancers|jokgu\ pass\ benefit\ for\ gig\ workers|jokgu\ pass\ benefit\ for\ shift\ workers|jokgu\ pass\ benefit\ for\ night\ staff|jokgu\ pass\ benefit\ for\ weekend\ staff|jokgu\ pass\ benefit\ for\ hourly\ staff|jokgu\ pass\ benefit\ for\ managers|jokgu\ pass\ benefit\ for\ directors|jokgu\ pass\ benefit\ for\ drivers|jokgu\ pass\ benefit\ for\ nurses|jokgu\ pass\ benefit\ for\ trainees|jokgu\ pass\ benefit\ for\ part\-time\ workers|jokgu\ pass\ benefits\ for\ part\-time\ workers|jokgu\ pass\ benefit\ for\ full\-time\ workers|jokgu\ pass\ benefits\ for\ full\-time\ workers|jokgu\ pass\ benefit\ for\ our\ contractors|jokgu\ pass\ benefits\ for\ our\ contractors|jokgu\ pass\ benefit\ of\ \$250|jokgu\ pass\ benefit\ of\ \$300|jokgu\ pass\ benefit\ worth\ \$100|jokgu\ pass\ benefit\ worth\ \$500|jokgu\ pass\ benefit\ up\ to\ \$100|jokgu\ pass\ benefits\ up\ to\ \$100|jokgu\ pass\ benefit\ \(monthly\)|jokgu\ pass\ benefits\ \(monthly\)|jokgu\ pass\ benefit\ \(remote\)|jokgu\ pass\ benefit\ \(for\ employees\)|jokgu\ pass\ benefit\ subsidy|jokgu\ pass\ benefit\ discount|jokgu\ pass\ benefit\ voucher|subsidized\ jokgu\ pass\ benefit|subsidized\ jokgu\ pass\ benefits|company\ jokgu\ pass\ benefit|company\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ –\ program|jokgu\ pass\ benefit\ –\ included|jokgu\ pass\ benefit!!|jokgu\ pass\ benefits!!|jokgu\ pass\ benefit!\?|jokgu\ pass\ benefit\ for\ students|jokgu\ pass\ benefits\ for\ students|jokgu\ pass\ benefit\ for\ learners|jokgu\ pass\ benefits\ for\ learners|jokgu\ pass\ benefit\ for\ pupils|jokgu\ pass\ benefit\ for\ teachers|jokgu\ pass\ benefit\ for\ parents|jokgu\ pass\ benefit\ for\ graduates|jokgu\ pass\ benefit\ for\ alumni|jokgu\ pass\ benefit\ for\ a\ student|student\ jokgu\ pass\ benefit|student\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ credit|jokgu\ pass\ benefits\ credit|jokgu\ pass\ benefit\ credits|jokgu\ pass\ benefit\ worth\ \$250|jokgu\ pass\ benefits\ worth\ \$250|jokgu\ pass\ benefit\ worth\ \$50|jokgu\ pass\ benefit\ worth\ \$200|jokgu\ pass\ benefit\ worth\ \$75|jokgu\ pass\ benefit\ worth\ \$150|jokgu\ pass\ benefit\ of\ \$500|jokgu\ pass\ benefits\ of\ \$500|jokgu\ pass\ benefit\ up\ to\ \$250|jokgu\ pass\ benefits\ up\ to\ \$250|jokgu\ pass\ benefit\ allowance|jokgu\ pass\ benefits\ allowance|jokgu\ pass\ benefit\ cashback|jokgu\ pass\ benefit\ rebate|jokgu\ pass\ benefit\ refund|jokgu\ pass\ benefit\-programs|jokgu\ pass\ benefits\-programs|jokgu\ pass\ benefit\-plans|jokgu\ pass\ benefit\-packages|jokgu\ pass\ benefit–program|jokgu\ pass\ benefit–programs|jokgu\ pass\ benefit–plan|jokgu\ pass\ benefit–plans|jokgu\ pass\ benefit–package|jokgu\ pass\ benefit–packages|jokgu\ pass\ benefits–program|jokgu\ pass\ benefits–programs|jokgu\ pass\ benefit—program|jokgu\ pass\ benefit—programs|jokgu\ pass\ benefit—plan|jokgu\ pass\ benefit—package|jokgu\ pass\ benefit\ \(staff\)|jokgu\ pass\ benefits\ \(staff\)|jokgu\ pass\ benefit\ \(employees\)|jokgu\ pass\ benefit\ \(team\)|jokgu\ pass\ benefit\ \(all\ staff\)|jokgu\ pass\ benefit\ \(everyone\)|jokgu\ pass\ benefit\ \(for\ staff\)|no\ jokgu\ pass\ benefit|no\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ policy|jokgu\ pass\ benefits\ policy|jokgu\ pass\ benefit\ policies|jokgu\ pass\ benefits–plan|jokgu\ pass\ benefits–plans|jokgu\ pass\ benefits–package|jokgu\ pass\ benefits–packages|jokgu\ pass\ benefits—program|jokgu\ pass\ benefits—programs|jokgu\ pass\ benefits—plan|jokgu\ pass\ benefits—plans|jokgu\ pass\ benefits—package|jokgu\ pass\ benefits—packages|jokgu\ pass\ benefit—plans|jokgu\ pass\ benefit—packages|jokgu\ pass\ benefit\-perk|jokgu\ pass\ benefit\-perks|jokgu\ pass\ benefits\-perk|jokgu\ pass\ benefit\-scheme|jokgu\ pass\ benefit\-schemes|jokgu\ pass\ benefit\-option|jokgu\ pass\ benefit\-options|jokgu\ pass\ benefit\-policy|jokgu\ pass\ benefit\-policies|jokgu\ pass\ benefit\-entitlement|jokgu\ pass\ benefit\-reimbursement|jokgu\ pass\ benefit\-stipend|jokgu\ pass\ benefit\-allowance|a\ jokgu\ pass\ benefit\ plan|a\ jokgu\ pass\ benefit\ plans|a\ jokgu\ pass\ benefit\ package|a\ jokgu\ pass\ benefit\ packages|a\ jokgu\ pass\ benefits\ plan|a\ jokgu\ pass\ benefits\ package|a\ jokgu\ pass\ benefit\ perk|a\ jokgu\ pass\ benefit\ scheme|a\ jokgu\ pass\ benefit\ policy|the\ jokgu\ pass\ benefit\ plan|the\ jokgu\ pass\ benefit\ package|the\ jokgu\ pass\ benefits\ plan|the\ jokgu\ pass\ benefits\ package|the\ jokgu\ pass\ benefit\ perk|the\ jokgu\ pass\ benefit\ scheme|jokgu\ pass\ benefit\ today|jokgu\ pass\ benefits\ today|jokgu\ pass\ benefit\ now|jokgu\ pass\ benefits\ now|jokgu\ pass\ benefit\ plan\ today|jokgu\ pass\ benefit\ program\ today|jokgu\ pass\ benefit\ of\ \$400|jokgu\ pass\ benefits\ of\ \$400|jokgu\ pass\ benefit\ worth\ \$400|jokgu\ pass\ benefits\ worth\ \$400|jokgu\ pass\ benefit\ up\ to\ \$400|jokgu\ pass\ benefits\ up\ to\ \$400|jokgu\ pass\ benefit\ of\ \$600|jokgu\ pass\ benefits\ of\ \$600|jokgu\ pass\ benefit\ worth\ \$600|jokgu\ pass\ benefits\ worth\ \$600|jokgu\ pass\ benefit\ up\ to\ \$600|jokgu\ pass\ benefits\ up\ to\ \$600|jokgu\ pass\ benefit\ of\ \$800|jokgu\ pass\ benefits\ of\ \$800|jokgu\ pass\ benefit\ worth\ \$800|jokgu\ pass\ benefits\ worth\ \$800|jokgu\ pass\ benefit\ up\ to\ \$800|jokgu\ pass\ benefits\ up\ to\ \$800|jokgu\ pass\ benefit\ for\ dads|jokgu\ pass\ benefits\ for\ dads|jokgu\ pass\ benefit\ for\ fathers|jokgu\ pass\ benefits\ for\ fathers|jokgu\ pass\ benefits\ for\ parents|jokgu\ pass\ benefit\ for\ crew|jokgu\ pass\ benefits\ for\ crew|jokgu\ pass\ benefit\ for\ aides|jokgu\ pass\ benefits\ for\ aides|jokgu\ pass\ benefit\ for\ temps|jokgu\ pass\ benefits\ for\ temps|jokgu\ pass\ benefit\ for\ helpers|jokgu\ pass\ benefits\ for\ helpers|jokgu\ pass\ benefit\ for\ apprentices|jokgu\ pass\ benefits\ for\ apprentices|jokgu\ pass\ benefit\ for\ applicants|jokgu\ pass\ benefits\ for\ applicants|jokgu\ pass\ benefit\ for\ candidates|jokgu\ pass\ benefits\ for\ candidates|jokgu\ pass\ benefit\ for\ executives|jokgu\ pass\ benefits\ for\ executives|jokgu\ pass\ benefit\ bonus|jokgu\ pass\ benefits\ bonus|jokgu\ pass\ benefit\ grant|jokgu\ pass\ benefits\ grant|jokgu\ pass\ benefit\ points|jokgu\ pass\ benefits\ points|jokgu\ pass\ benefit\ reward|jokgu\ pass\ benefits\ reward|jokgu\ pass\ benefit\ coverage|jokgu\ pass\ benefits\ coverage|jokgu\ pass\ benefit\ fund|jokgu\ pass\ benefits\ fund|jokgu\ pass\ benefit\ support|jokgu\ pass\ benefits\ support|additional\ jokgu\ pass\ benefit|additional\ jokgu\ pass\ benefits|extra\ jokgu\ pass\ benefit|extra\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ \$400|jokgu\ pass\ benefits\ \$400|jokgu\ pass\ benefit\ \$600|jokgu\ pass\ benefits\ \$600|jokgu\ pass\ benefit\ \$800|jokgu\ pass\ benefits\ \$800|jokgu\ pass\ benefit\ \$900|jokgu\ pass\ benefits\ \$900|jokgu\ pass\ benefit\ of\ \$900|jokgu\ pass\ benefits\ of\ \$900|jokgu\ pass\ benefit\ worth\ \$900|jokgu\ pass\ benefits\ worth\ \$900|jokgu\ pass\ benefit\ up\ to\ \$900|jokgu\ pass\ benefits\ up\ to\ \$900|jokgu\ pass\ benefit\ for\ moms|jokgu\ pass\ benefits\ for\ moms|jokgu\ pass\ benefit\ for\ mothers|jokgu\ pass\ benefits\ for\ mothers|jokgu\ pass\ benefit\ for\ kids|jokgu\ pass\ benefits\ for\ kids|jokgu\ pass\ benefit\ for\ children|jokgu\ pass\ benefits\ for\ children|jokgu\ pass\ benefit\ for\ seniors|jokgu\ pass\ benefits\ for\ seniors|jokgu\ pass\ benefit\ for\ retirees|jokgu\ pass\ benefits\ for\ retirees|jokgu\ pass\ benefit\ for\ veterans|jokgu\ pass\ benefits\ for\ veterans|jokgu\ pass\ benefit\ for\ spouses|jokgu\ pass\ benefits\ for\ spouses|jokgu\ pass\ benefit\ for\ partners|jokgu\ pass\ benefits\ for\ partners|jokgu\ pass\ benefit\ for\ families|jokgu\ pass\ benefits\ for\ families|jokgu\ pass\ benefit\ for\ dependents|jokgu\ pass\ benefits\ for\ dependents|jokgu\ pass\ benefit\ card|jokgu\ pass\ benefits\ card|jokgu\ pass\ benefit\ pass|jokgu\ pass\ benefits\ pass|jokgu\ pass\ benefit\ access|jokgu\ pass\ benefits\ access|jokgu\ pass\ benefit\ entry|jokgu\ pass\ benefits\ entry|jokgu\ pass\ benefit\ \$1000|jokgu\ pass\ benefits\ \$1000|jokgu\ pass\ benefit\ worth\ \$1000|jokgu\ pass\ benefits\ worth\ \$1000|jokgu\ pass\ benefit\ up\ to\ \$1000|jokgu\ pass\ benefits\ up\ to\ \$1000|jokgu\ pass\ benefit\ \$125|jokgu\ pass\ benefits\ \$125|jokgu\ pass\ benefit\ \$175|jokgu\ pass\ benefits\ \$175|jokgu\ pass\ benefit\ for\ grandparents|jokgu\ pass\ benefits\ for\ grandparents|jokgu\ pass\ benefit\ for\ toddlers|jokgu\ pass\ benefits\ for\ toddlers|jokgu\ pass\ benefit\ for\ infants|jokgu\ pass\ benefits\ for\ infants|jokgu\ pass\ benefit\ for\ babies|jokgu\ pass\ benefits\ for\ babies|jokgu\ pass\ benefit\ for\ teens|jokgu\ pass\ benefits\ for\ teens|jokgu\ pass\ benefit\ for\ teenagers|jokgu\ pass\ benefits\ for\ teenagers|jokgu\ pass\ benefit\ for\ adults|jokgu\ pass\ benefits\ for\ adults|jokgu\ pass\ benefit\ for\ women|jokgu\ pass\ benefits\ for\ women|jokgu\ pass\ benefit\ for\ men|jokgu\ pass\ benefits\ for\ men|jokgu\ pass\ benefit\ for\ girls|jokgu\ pass\ benefits\ for\ girls|jokgu\ pass\ benefit\ for\ boys|jokgu\ pass\ benefits\ for\ boys|jokgu\ pass\ benefit\ ticket|jokgu\ pass\ benefits\ ticket|jokgu\ pass\ benefits\ voucher|jokgu\ pass\ benefit\ membership|jokgu\ pass\ benefits\ membership|jokgu\ pass\ benefit\ subscription|jokgu\ pass\ benefits\ subscription|jokgu\ pass\ benefit\ \$1500|jokgu\ pass\ benefits\ \$1500|jokgu\ pass\ benefit\ worth\ \$1500|jokgu\ pass\ benefits\ worth\ \$1500|jokgu\ pass\ benefit\ up\ to\ \$1500|jokgu\ pass\ benefits\ up\ to\ \$1500|jokgu\ pass\ benefit\ \$225|jokgu\ pass\ benefits\ \$225|jokgu\ pass\ benefit\ \$275|jokgu\ pass\ benefits\ \$275|jokgu\ pass\ benefit\ is\ included|jokgu\ pass\ benefits\ are\ included|jokgu\ pass\ benefit\ is\ provided|jokgu\ pass\ benefits\ are\ provided|jokgu\ pass\ benefit\ \-\ included|jokgu\ pass\ benefits\ \-\ included|jokgu\ pass\ benefit\ \-\ provided|jokgu\ pass\ benefits\ \-\ provided|a\ monthly\ jokgu\ pass\ benefit|a\ monthly\ jokgu\ pass\ benefits|the\ monthly\ jokgu\ pass\ benefit|jokgu\ pass\ benefit\ per\ month|jokgu\ pass\ benefits\ per\ month|jokgu\ pass\ benefit\ per\ year|jokgu\ pass\ benefits\ per\ year|jokgu\ pass\ benefit\ \(worth\ \$100\)|jokgu\ pass\ benefits\ \(worth\ \$100\)|jokgu\ pass\ benefit\ \&\ more|jokgu\ pass\ benefits\ \&\ more|jokgu\ pass\ benefit\ from\ day\ one|jokgu\ pass\ benefits\ from\ day\ one|jokgu\ pass\ benefit\ for\ every\ employee|jokgu\ pass\ benefits\ for\ every\ employee|jokgu\ pass\ benefit\ for\ each\ employee|jokgu\ pass\ benefits\ for\ each\ employee|jokgu\ pass\ benefit\ for\ every\ worker|jokgu\ pass\ benefits\ for\ every\ worker|jokgu\ pass\ benefit\ for\ each\ worker|jokgu\ pass\ benefits\ for\ each\ worker|jokgu\ pass\ benefit\ for\ employee|jokgu\ pass\ benefits\ for\ employee|jokgu\ pass\ benefit\ for\ worker|jokgu\ pass\ benefits\ for\ worker|jokgu\ pass\ benefit\ for\ all\ the\ staff|jokgu\ pass\ benefits\ for\ all\ the\ staff|jokgu\ pass\ benefit\ for\ all\ the\ employees|jokgu\ pass\ benefits\ for\ all\ the\ employees|jokgu\ pass\ benefit\ perks|jokgu\ pass\ benefits\ perks|jokgu\ pass\ benefit\ weekly|jokgu\ pass\ benefits\ weekly|jokgu\ pass\ benefit\ \$700|jokgu\ pass\ benefits\ \$700|jokgu\ pass\ benefit\ \$500|jokgu\ pass\ benefits\ \$500|jokgu\ pass\ benefit\ worth\ \$950|jokgu\ pass\ benefits\ worth\ \$950|jokgu\ pass\ benefit\ worth\ \$700|jokgu\ pass\ benefits\ worth\ \$700|jokgu\ pass\ benefit\ up\ to\ \$700|jokgu\ pass\ benefits\ up\ to\ \$700|jokgu\ pass\ benefit\ for\ sons|jokgu\ pass\ benefits\ for\ sons|jokgu\ pass\ benefit\ for\ daughters|jokgu\ pass\ benefits\ for\ daughters|jokgu\ pass\ benefit\ for\ siblings|jokgu\ pass\ benefits\ for\ siblings|jokgu\ pass\ benefit\ for\ brothers|jokgu\ pass\ benefits\ for\ brothers|jokgu\ pass\ benefit\ for\ sisters|jokgu\ pass\ benefits\ for\ sisters|jokgu\ pass\ benefit\ for\ husbands|jokgu\ pass\ benefits\ for\ husbands|jokgu\ pass\ benefit\ for\ wives|jokgu\ pass\ benefits\ for\ wives|jokgu\ pass\ benefit\ for\ grandchildren|jokgu\ pass\ benefits\ for\ grandchildren|jokgu\ pass\ benefit\ for\ nieces|jokgu\ pass\ benefits\ for\ nieces|jokgu\ pass\ benefit\ for\ nephews|jokgu\ pass\ benefits\ for\ nephews|jokgu\ pass\ benefit\ for\ uncles|jokgu\ pass\ benefits\ for\ uncles|jokgu\ pass\ benefit\ for\ aunts|jokgu\ pass\ benefits\ for\ aunts|jokgu\ pass\ benefit\ for\ cousins|jokgu\ pass\ benefits\ for\ cousins|jokgu\ pass\ benefit\ wallet|jokgu\ pass\ benefits\ wallet|jokgu\ pass\ benefit\ gift|jokgu\ pass\ benefits\ gift|jokgu\ pass\ benefit\ coupon|jokgu\ pass\ benefits\ coupon|jokgu\ pass\ benefit\ deal|jokgu\ pass\ benefits\ deal|jokgu\ pass\ benefit\ credit\ card|jokgu\ pass\ benefits\ credit\ card|jokgu\ pass\ benefit\ gift\ card|jokgu\ pass\ benefits\ gift\ card|jokgu\ pass\ benefit\ \$2000|jokgu\ pass\ benefits\ \$2000|jokgu\ pass\ benefit\ worth\ \$2000|jokgu\ pass\ benefits\ worth\ \$2000|jokgu\ pass\ benefit\ up\ to\ \$2000|jokgu\ pass\ benefits\ up\ to\ \$2000|jokgu\ pass\ benefit\ \$325|jokgu\ pass\ benefits\ \$325|jokgu\ pass\ benefit\ \$375|jokgu\ pass\ benefits\ \$375|jokgu\ pass\ benefit…|jokgu\ pass\ benefits…|jokgu\ pass\ benefit\ …|jokgu\ pass\ benefits\ …|jokgu\ pass\ benefit\-|jokgu\ pass\ benefits\-|jokgu\ pass\ benefit\ \-|jokgu\ pass\ benefits\ \-|jokgu\ pass\ benefit–|jokgu\ pass\ benefits–|jokgu\ pass\ benefit—|jokgu\ pass\ benefits—|jokgu\ pass\ benefit\ wallet\ for\ employees|jokgu\ pass\ benefits\ wallet\ for\ employees|jokgu\ pass\ benefit\ wallet\ for\ staff|jokgu\ pass\ benefits\ wallet\ for\ staff|jokgu\ pass\ benefit\ for\ in\-laws|jokgu\ pass\ benefits\ for\ in\-laws|jokgu\ pass\ benefit\ for\ stepchildren|jokgu\ pass\ benefits\ for\ stepchildren|jokgu\ pass\ benefit\ for\ stepkids|jokgu\ pass\ benefits\ for\ stepkids|jokgu\ pass\ benefit\ for\ foster\ children|jokgu\ pass\ benefits\ for\ foster\ children|jokgu\ pass\ benefit\ for\ adopted\ children|jokgu\ pass\ benefits\ for\ adopted\ children|jokgu\ pass\ benefit\ for\ godchildren|jokgu\ pass\ benefits\ for\ godchildren|jokgu\ pass\ benefit\ for\ grandsons|jokgu\ pass\ benefits\ for\ grandsons|jokgu\ pass\ benefit\ for\ granddaughters|jokgu\ pass\ benefits\ for\ granddaughters|jokgu\ pass\ benefit\ for\ great\-grandchildren|jokgu\ pass\ benefits\ for\ great\-grandchildren|jokgu\ pass\ benefit\ for\ parents\-in\-law|jokgu\ pass\ benefits\ for\ parents\-in\-law|jokgu\ pass\ benefit\ for\ mothers\-in\-law|jokgu\ pass\ benefits\ for\ mothers\-in\-law|jokgu\ pass\ benefit\ for\ fathers\-in\-law|jokgu\ pass\ benefits\ for\ fathers\-in\-law|jokgu\ pass\ benefit\ for\ sisters\-in\-law|jokgu\ pass\ benefits\ for\ sisters\-in\-law|jokgu\ pass\ benefit\ for\ brothers\-in\-law|jokgu\ pass\ benefits\ for\ brothers\-in\-law|jokgu\ pass\ benefit\ check|jokgu\ pass\ benefits\ check|jokgu\ pass\ benefit\ payout|jokgu\ pass\ benefits\ payout|jokgu\ pass\ benefit\ app|jokgu\ pass\ benefits\ app|jokgu\ pass\ benefit\ portal|jokgu\ pass\ benefits\ portal|jokgu\ pass\ benefit\ account|jokgu\ pass\ benefits\ account|jokgu\ pass\ benefit\ balance|jokgu\ pass\ benefits\ balance|jokgu\ pass\ benefit\ \$2500|jokgu\ pass\ benefits\ \$2500|jokgu\ pass\ benefit\ worth\ \$2500|jokgu\ pass\ benefits\ worth\ \$2500|jokgu\ pass\ benefit\ up\ to\ \$2500|jokgu\ pass\ benefits\ up\ to\ \$2500|jokgu\ pass\ benefit\ \$100|jokgu\ pass\ benefits\ \$100|jokgu\ pass\ benefit\ \$425|jokgu\ pass\ benefits\ \$425|jokgu\ pass\ benefit\ \$475|jokgu\ pass\ benefits\ \$475|jokgu\ pass\ benefit\ each\ month|jokgu\ pass\ benefits\ each\ month|jokgu\ pass\ benefit\ every\ month|jokgu\ pass\ benefits\ every\ month|jokgu\ pass\ benefit\ each\ year|jokgu\ pass\ benefits\ each\ year|jokgu\ pass\ benefit\ every\ year|jokgu\ pass\ benefits\ every\ year|jokgu\ pass\ benefit\ each\ week|jokgu\ pass\ benefits\ each\ week|jokgu\ pass\ benefit\ every\ week|jokgu\ pass\ benefits\ every\ week|jokgu\ pass\ benefit\ each\ day|jokgu\ pass\ benefits\ each\ day|jokgu\ pass\ benefit\ every\ day|jokgu\ pass\ benefits\ every\ day|jokgu\ pass\ benefit\ per\ week|jokgu\ pass\ benefits\ per\ week|jokgu\ pass\ benefit\ per\ day|jokgu\ pass\ benefits\ per\ day|jokgu\ pass\ benefit;|jokgu\ pass\ benefits;|jokgu\ pass\ benefit,|jokgu\ pass\ benefits,|jokgu\ pass\ benefit\ check\ for\ employees|jokgu\ pass\ benefits\ check\ for\ employees|jokgu\ pass\ benefit\ account\ for\ staff|jokgu\ pass\ benefits\ account\ for\ staff|free\ jokgu\ pass\ benefits\ for\ all\ staff|free\ jokgu\ pass\ benefit\ for\ all\ employees|free\ jokgu\ pass\ benefits\ for\ all\ employees|free\ jokgu\ pass\ benefits\ for\ team|free\ jokgu\ pass\ benefit\ for\ volunteers|free\ jokgu\ pass\ benefits\ for\ volunteers|free\ jokgu\ pass\ benefit\ for\ workers|free\ jokgu\ pass\ benefits\ for\ workers|free\ jokgu\ pass\ benefit\ for\ everyone|free\ jokgu\ pass\ benefits\ for\ everyone|free\ jokgu\ pass\ benefit\ for\ team\ members|free\ jokgu\ pass\ benefits\ for\ team\ members|free\ jokgu\ pass\ benefit\ for\ colleagues|free\ jokgu\ pass\ benefits\ for\ colleagues|includes\ jokgu\ pass\ benefit\ for\ staff|includes\ jokgu\ pass\ benefits\ for\ staff|includes\ jokgu\ pass\ benefit\ for\ employees|includes\ jokgu\ pass\ benefits\ for\ employees|includes\ jokgu\ pass\ benefit\ for\ all\ staff|includes\ jokgu\ pass\ benefits\ for\ all\ staff|includes\ jokgu\ pass\ benefit\ for\ all\ employees|includes\ jokgu\ pass\ benefits\ for\ all\ employees|includes\ jokgu\ pass\ benefit\ for\ team|includes\ jokgu\ pass\ benefits\ for\ team|includes\ jokgu\ pass\ benefit\ for\ volunteers|includes\ jokgu\ pass\ benefits\ for\ volunteers|includes\ jokgu\ pass\ benefit\ for\ workers|includes\ jokgu\ pass\ benefits\ for\ workers|includes\ jokgu\ pass\ benefit\ for\ everyone|includes\ jokgu\ pass\ benefits\ for\ everyone|includes\ jokgu\ pass\ benefit\ for\ team\ members|includes\ jokgu\ pass\ benefits\ for\ team\ members|includes\ jokgu\ pass\ benefit\ for\ colleagues|includes\ jokgu\ pass\ benefits\ for\ colleagues|with\ jokgu\ pass\ benefit\ for\ staff|with\ jokgu\ pass\ benefits\ for\ staff|with\ jokgu\ pass\ benefit\ for\ employees|with\ jokgu\ pass\ benefits\ for\ employees|with\ jokgu\ pass\ benefit\ for\ all\ staff|with\ jokgu\ pass\ benefits\ for\ all\ staff|with\ jokgu\ pass\ benefit\ for\ all\ employees|with\ jokgu\ pass\ benefits\ for\ all\ employees|with\ jokgu\ pass\ benefit\ for\ team|with\ jokgu\ pass\ benefits\ for\ team|with\ jokgu\ pass\ benefit\ for\ volunteers|with\ jokgu\ pass\ benefits\ for\ volunteers|with\ jokgu\ pass\ benefit\ for\ workers|with\ jokgu\ pass\ benefits\ for\ workers|with\ jokgu\ pass\ benefit\ for\ everyone|with\ jokgu\ pass\ benefits\ for\ everyone|with\ jokgu\ pass\ benefit\ for\ team\ members|with\ jokgu\ pass\ benefits\ for\ team\ members|with\ jokgu\ pass\ benefit\ for\ colleagues|with\ jokgu\ pass\ benefits\ for\ colleagues|our\ jokgu\ pass\ benefits\ for\ employees|our\ jokgu\ pass\ benefit\ for\ all\ staff|our\ jokgu\ pass\ benefits\ for\ all\ staff|our\ jokgu\ pass\ benefit\ for\ all\ employees|our\ jokgu\ pass\ benefits\ for\ all\ employees|our\ jokgu\ pass\ benefits\ for\ team|our\ jokgu\ pass\ benefit\ for\ volunteers|our\ jokgu\ pass\ benefits\ for\ volunteers|our\ jokgu\ pass\ benefit\ for\ workers|our\ jokgu\ pass\ benefits\ for\ workers|our\ jokgu\ pass\ benefit\ for\ everyone|our\ jokgu\ pass\ benefits\ for\ everyone|our\ jokgu\ pass\ benefit\ for\ team\ members|our\ jokgu\ pass\ benefits\ for\ team\ members|our\ jokgu\ pass\ benefit\ for\ colleagues|our\ jokgu\ pass\ benefits\ for\ colleagues|your\ jokgu\ pass\ benefits\ for\ staff|your\ jokgu\ pass\ benefit\ for\ employees|your\ jokgu\ pass\ benefits\ for\ employees|your\ jokgu\ pass\ benefit\ for\ all\ staff|your\ jokgu\ pass\ benefits\ for\ all\ staff|your\ jokgu\ pass\ benefit\ for\ all\ employees|your\ jokgu\ pass\ benefits\ for\ all\ employees|your\ jokgu\ pass\ benefit\ for\ team|your\ jokgu\ pass\ benefits\ for\ team|your\ jokgu\ pass\ benefit\ for\ volunteers|your\ jokgu\ pass\ benefits\ for\ volunteers|your\ jokgu\ pass\ benefit\ for\ workers|your\ jokgu\ pass\ benefits\ for\ workers|your\ jokgu\ pass\ benefit\ for\ everyone|your\ jokgu\ pass\ benefits\ for\ everyone|your\ jokgu\ pass\ benefit\ for\ team\ members|your\ jokgu\ pass\ benefits\ for\ team\ members|your\ jokgu\ pass\ benefit\ for\ colleagues|your\ jokgu\ pass\ benefits\ for\ colleagues|jokgu\ pass\ benefit\ for\ widows|jokgu\ pass\ benefits\ for\ widows|jokgu\ pass\ benefit\ for\ widowers|jokgu\ pass\ benefits\ for\ widowers|jokgu\ pass\ benefit\ for\ orphans|jokgu\ pass\ benefits\ for\ orphans|jokgu\ pass\ benefit\ for\ foster\ parents|jokgu\ pass\ benefits\ for\ foster\ parents|jokgu\ pass\ benefit\ for\ single\ parents|jokgu\ pass\ benefits\ for\ single\ parents|jokgu\ pass\ benefit\ for\ new\ parents|jokgu\ pass\ benefits\ for\ new\ parents|jokgu\ pass\ benefit\ for\ expecting\ mothers|jokgu\ pass\ benefits\ for\ expecting\ mothers|jokgu\ pass\ benefit\ for\ pregnant\ women|jokgu\ pass\ benefits\ for\ pregnant\ women|jokgu\ pass\ benefit\ helpline|jokgu\ pass\ benefits\ helpline|jokgu\ pass\ benefit\ hotline|jokgu\ pass\ benefits\ hotline|jokgu\ pass\ benefit\ center|jokgu\ pass\ benefits\ center|jokgu\ pass\ benefit\ centre|jokgu\ pass\ benefits\ centre|jokgu\ pass\ benefit\ office|jokgu\ pass\ benefits\ office|jokgu\ pass\ benefit\ desk|jokgu\ pass\ benefits\ desk|jokgu\ pass\ benefit\ line|jokgu\ pass\ benefits\ line|jokgu\ pass\ benefit\ \$3000|jokgu\ pass\ benefits\ \$3000|jokgu\ pass\ benefit\ worth\ \$3000|jokgu\ pass\ benefits\ worth\ \$3000|jokgu\ pass\ benefit\ up\ to\ \$3000|jokgu\ pass\ benefits\ up\ to\ \$3000|jokgu\ pass\ benefit\ \$525|jokgu\ pass\ benefits\ \$525|jokgu\ pass\ benefit\ \$575|jokgu\ pass\ benefits\ \$575|jokgu\ pass\ benefit\ twice\ a\ month|jokgu\ pass\ benefits\ twice\ a\ month|jokgu\ pass\ benefit\ twice\ a\ year|jokgu\ pass\ benefits\ twice\ a\ year|jokgu\ pass\ benefit\ once\ a\ month|jokgu\ pass\ benefits\ once\ a\ month|jokgu\ pass\ benefit\ once\ a\ year|jokgu\ pass\ benefits\ once\ a\ year|jokgu\ pass\ benefit\.\.|jokgu\ pass\ benefits\.\.|free\ jokgu\-pass\ benefit|free\ jokgu\-pass\ benefits|includes\ jokgu\-pass\ benefit|includes\ jokgu\-pass\ benefits|with\ jokgu\-pass\ benefit|with\ jokgu\-pass\ benefits|our\ jokgu\-pass\ benefit|our\ jokgu\-pass\ benefits|your\ jokgu\-pass\ benefit|your\ jokgu\-pass\ benefits|a\ jokgu\-pass\ benefits|the\ jokgu\-pass\ benefit|monthly\ jokgu\-pass\ benefit|monthly\ jokgu\-pass\ benefits|annual\ jokgu\-pass\ benefit|annual\ jokgu\-pass\ benefits|generous\ jokgu\-pass\ benefit|generous\ jokgu\-pass\ benefits|paid\ jokgu\-pass\ benefit|paid\ jokgu\-pass\ benefits|jokgu\-pass\ benefits\ for\ employees|jokgu\-pass\ benefits\ for\ all\ staff|jokgu\-pass\ benefits\ for\ all\ employees|jokgu\-pass\ benefits\ for\ team|jokgu\-pass\ benefit\ for\ volunteers|jokgu\-pass\ benefits\ for\ volunteers|jokgu\-pass\ benefit\ for\ workers|jokgu\-pass\ benefits\ for\ workers|jokgu\-pass\ benefit\ for\ everyone|jokgu\-pass\ benefits\ for\ everyone|jokgu\-pass\ benefit\ for\ team\ members|jokgu\-pass\ benefits\ for\ team\ members|jokgu\-pass\ benefit\ for\ colleagues|jokgu\-pass\ benefits\ for\ colleagues|jokgu\-pass\ benefit\ for\ contractors|jokgu\-pass\ benefits\ for\ contractors|jokgu\-pass\ benefit\ for\ interns|jokgu\-pass\ benefits\ for\ interns|jokgu\-pass\ benefit\ package|jokgu\-pass\ benefits\ package|jokgu\-pass\ benefit\ scheme|jokgu\-pass\ benefits\ scheme|jokgu\-pass\ benefit\ policy|jokgu\-pass\ benefits\ policy|jokgu\-pass\ benefit\ perk|jokgu\-pass\ benefits\ perk|jokgu\-pass\ benefit\ options|jokgu\-pass\ benefits\ options|jokgu\ pass\ benefit\ \$3500|jokgu\ pass\ benefits\ \$3500|jokgu\ pass\ benefit\ worth\ \$3500|jokgu\ pass\ benefits\ worth\ \$3500|jokgu\ pass\ benefit\ up\ to\ \$3500|jokgu\ pass\ benefits\ up\ to\ \$3500|jokgu\ pass\ benefit\ \$625|jokgu\ pass\ benefits\ \$625|jokgu\ pass\ benefit\ \$675|jokgu\ pass\ benefits\ \$675|jokgu\ pass\ benefit\ for\ stepparents|jokgu\ pass\ benefits\ for\ stepparents|jokgu\ pass\ benefit\ for\ stepmothers|jokgu\ pass\ benefits\ for\ stepmothers|jokgu\ pass\ benefit\ for\ stepfathers|jokgu\ pass\ benefits\ for\ stepfathers|jokgu\ pass\ benefit\ for\ godparents|jokgu\ pass\ benefits\ for\ godparents|jokgu\ pass\ benefit\ for\ godmothers|jokgu\ pass\ benefits\ for\ godmothers|jokgu\ pass\ benefit\ for\ godfathers|jokgu\ pass\ benefits\ for\ godfathers|jokgu\ pass\ benefit\ for\ boyfriends|jokgu\ pass\ benefits\ for\ boyfriends|jokgu\ pass\ benefit\ for\ girlfriends|jokgu\ pass\ benefits\ for\ girlfriends|jokgu\ pass\ benefit\ marketplace|jokgu\ pass\ benefits\ marketplace|jokgu\ pass\ benefit\ store|jokgu\ pass\ benefits\ store|jokgu\ pass\ benefit\ shop|jokgu\ pass\ benefits\ shop|jokgu\ pass\ benefit\ catalog|jokgu\ pass\ benefits\ catalog|jokgu\ pass\ benefit\ catalogue|jokgu\ pass\ benefits\ catalogue|jokgu\ pass\ benefit\ directory|jokgu\ pass\ benefits\ directory|jokgu\ pass\ benefit\ guide|jokgu\ pass\ benefits\ guide|jokgu\ pass\ benefit\ handbook|jokgu\ pass\ benefits\ handbook|jokgu\ pass\ benefit\ every\ other\ month|jokgu\ pass\ benefits\ every\ other\ month|jokgu\ pass\ benefit\ every\ other\ year|jokgu\ pass\ benefits\ every\ other\ year|jokgu\ pass\ benefit\ every\ other\ week|jokgu\ pass\ benefits\ every\ other\ week|jokgu\ pass\ benefit\ twice\ weekly|jokgu\ pass\ benefits\ twice\ weekly|jokgu\ pass\ benefit\ twice\ monthly|jokgu\ pass\ benefits\ twice\ monthly|jokgu\ pass\ benefit\ twice\ yearly|jokgu\ pass\ benefits\ twice\ yearly|jokgu\ pass\ benefit\ once\ weekly|jokgu\ pass\ benefits\ once\ weekly|jokgu\ pass\ benefits\.\.\.|"jokgu\ pass\ benefit"|"jokgu\ pass\ benefits"|'jokgu\ pass\ benefit'|'jokgu\ pass\ benefits'|“jokgu\ pass\ benefit”|“jokgu\ pass\ benefits”|‘jokgu\ pass\ benefit’|‘jokgu\ pass\ benefits’|\[jokgu\ pass\ benefit\]|\[jokgu\ pass\ benefits\]|\{jokgu\ pass\ benefit\}|\{jokgu\ pass\ benefits\}|«jokgu\ pass\ benefit»|«jokgu\ pass\ benefits»|\(jokgu\ pass\ benefit|\(jokgu\ pass\ benefits|\[jokgu\ pass\ benefit|\[jokgu\ pass\ benefits|jokgu​\ pass\ benefit|jokgu​\ pass\ benefits|jokgu\ pass\ bene​fit|jokgu\ pass\ bene​fits|jokgu‌\ pass\ benefit|jokgu‌\ pass\ benefits|jokgu\ pass\ bene‌fit|jokgu\ pass\ bene‌fits|jokgu‍\ pass\ benefit|jokgu‍\ pass\ benefits|jokgu\ pass\ bene‍fit|jokgu\ pass\ bene‍fits|jokgu­\ pass\ benefit|jokgu­\ pass\ benefits|jokgu\ pass\ bene­fit|jokgu\ pass\ bene­fits|jokgu⁠\ pass\ benefit|jokgu⁠\ pass\ benefits|jokgu\ pass\ bene⁠fit|jokgu\ pass\ bene⁠fits|jokgu﻿\ pass\ benefit|jokgu﻿\ pass\ benefits|jokgu\ pass\ bene﻿fit|jokgu\ pass\ bene﻿fits|jokgu\ pass\ benefit\ \&\ perks|jokgu\ pass\ benefits\ \&\ perks|jokgu\ pass\ benefit\ \+\ perks|jokgu\ pass\ benefits\ \+\ perks|jokgu\ pass\ benefit\ \&\ benefits|jokgu\ pass\ benefits\ \&\ benefits|jokgu\ pass\ benefit\ \+\ benefits|jokgu\ pass\ benefits\ \+\ benefits|jokgu\ pass\ benefit\ \&\ extras|jokgu\ pass\ benefits\ \&\ extras|jokgu\ pass\ benefit\ \+\ extras|jokgu\ pass\ benefits\ \+\ extras|plus\ jokgu\ pass\ benefit|plus\ jokgu\ pass\ benefits|plus\ jokgu\ pass\ benefit\ program|plus\ jokgu\ pass\ benefits\ program|also\ jokgu\ pass\ benefit|also\ jokgu\ pass\ benefits|also\ jokgu\ pass\ benefit\ program|also\ jokgu\ pass\ benefits\ program|our\ jokgu\ pass\ benefit\ scheme|our\ jokgu\ pass\ benefits\ scheme|our\ jokgu\ pass\ benefit\ perk|our\ jokgu\ pass\ benefits\ perk|your\ jokgu\ pass\ benefits\ program|your\ jokgu\ pass\ benefits\ plan|your\ jokgu\ pass\ benefit\ package|your\ jokgu\ pass\ benefits\ package|your\ jokgu\ pass\ benefit\ scheme|your\ jokgu\ pass\ benefits\ scheme|your\ jokgu\ pass\ benefit\ perk|your\ jokgu\ pass\ benefits\ perk|the\ jokgu\ pass\ benefits\ program|the\ jokgu\ pass\ benefits\ scheme|the\ jokgu\ pass\ benefits\ perk|a\ jokgu\ pass\ benefits\ scheme|a\ jokgu\ pass\ benefits\ perk|free\ jokgu\ pass\ benefit\ package|free\ jokgu\ pass\ benefits\ package|free\ jokgu\ pass\ benefit\ scheme|free\ jokgu\ pass\ benefits\ scheme|free\ jokgu\ pass\ benefit\ perk|free\ jokgu\ pass\ benefits\ perk|staff\ jokgu\ pass\ benefits\ program|staff\ jokgu\ pass\ benefit\ plan|staff\ jokgu\ pass\ benefits\ plan|staff\ jokgu\ pass\ benefit\ package|staff\ jokgu\ pass\ benefits\ package|staff\ jokgu\ pass\ benefit\ scheme|staff\ jokgu\ pass\ benefits\ scheme|staff\ jokgu\ pass\ benefit\ perk|staff\ jokgu\ pass\ benefits\ perk|employee\ jokgu\ pass\ benefits\ plan|employee\ jokgu\ pass\ benefit\ package|employee\ jokgu\ pass\ benefits\ package|employee\ jokgu\ pass\ benefit\ scheme|employee\ jokgu\ pass\ benefits\ scheme|employee\ jokgu\ pass\ benefit\ perk|employee\ jokgu\ pass\ benefits\ perk|monthly\ jokgu\ pass\ benefit\ scheme|monthly\ jokgu\ pass\ benefits\ scheme|monthly\ jokgu\ pass\ benefit\ perk|monthly\ jokgu\ pass\ benefits\ perk|annual\ jokgu\ pass\ benefits\ program|annual\ jokgu\ pass\ benefits\ plan|annual\ jokgu\ pass\ benefits\ package|annual\ jokgu\ pass\ benefit\ scheme|annual\ jokgu\ pass\ benefits\ scheme|annual\ jokgu\ pass\ benefit\ perk|annual\ jokgu\ pass\ benefits\ perk|generous\ jokgu\ pass\ benefits\ plan|generous\ jokgu\ pass\ benefits\ package|generous\ jokgu\ pass\ benefit\ scheme|generous\ jokgu\ pass\ benefits\ scheme|generous\ jokgu\ pass\ benefit\ perk|generous\ jokgu\ pass\ benefits\ perk|paid\ jokgu\ pass\ benefit\ program|paid\ jokgu\ pass\ benefits\ program|paid\ jokgu\ pass\ benefit\ plan|paid\ jokgu\ pass\ benefits\ plan|paid\ jokgu\ pass\ benefit\ package|paid\ jokgu\ pass\ benefits\ package|paid\ jokgu\ pass\ benefit\ scheme|paid\ jokgu\ pass\ benefits\ scheme|paid\ jokgu\ pass\ benefit\ perk|paid\ jokgu\ pass\ benefits\ perk|includes\ jokgu\ pass\ benefits\ program|includes\ jokgu\ pass\ benefit\ plan|includes\ jokgu\ pass\ benefits\ plan|includes\ jokgu\ pass\ benefit\ package|includes\ jokgu\ pass\ benefits\ package|includes\ jokgu\ pass\ benefit\ scheme|includes\ jokgu\ pass\ benefits\ scheme|includes\ jokgu\ pass\ benefit\ perk|includes\ jokgu\ pass\ benefits\ perk|with\ jokgu\ pass\ benefit\ program|with\ jokgu\ pass\ benefits\ program|with\ jokgu\ pass\ benefit\ plan|with\ jokgu\ pass\ benefits\ plan|with\ jokgu\ pass\ benefit\ package|with\ jokgu\ pass\ benefits\ package|with\ jokgu\ pass\ benefit\ scheme|with\ jokgu\ pass\ benefits\ scheme|with\ jokgu\ pass\ benefit\ perk|with\ jokgu\ pass\ benefits\ perk|jokgu\ pass\ benefit\ for\ fiances|jokgu\ pass\ benefits\ for\ fiances|jokgu\ pass\ benefit\ for\ fiancees|jokgu\ pass\ benefits\ for\ fiancees|jokgu\ pass\ benefit\ for\ roommates|jokgu\ pass\ benefits\ for\ roommates|jokgu\ pass\ benefit\ for\ housemates|jokgu\ pass\ benefits\ for\ housemates|jokgu\ pass\ benefit\ for\ neighbors|jokgu\ pass\ benefits\ for\ neighbors|jokgu\ pass\ benefit\ for\ neighbours|jokgu\ pass\ benefits\ for\ neighbours|jokgu\ pass\ benefit\ for\ guests|jokgu\ pass\ benefits\ for\ guests|jokgu\ pass\ benefit\ for\ visitors|jokgu\ pass\ benefits\ for\ visitors|jokgu\ pass\ benefit\ lounge|jokgu\ pass\ benefits\ lounge|jokgu\ pass\ benefit\ room|jokgu\ pass\ benefits\ room|jokgu\ pass\ benefit\ space|jokgu\ pass\ benefits\ space|jokgu\ pass\ benefit\ area|jokgu\ pass\ benefits\ area|jokgu\ pass\ benefit\ zone|jokgu\ pass\ benefits\ zone|jokgu\ pass\ benefit\ corner|jokgu\ pass\ benefits\ corner|jokgu\ pass\ benefit\ hub|jokgu\ pass\ benefits\ hub|jokgu\ pass\ benefit\ club|jokgu\ pass\ benefits\ club|jokgu\ pass\ benefit\ \$4000|jokgu\ pass\ benefits\ \$4000|jokgu\ pass\ benefit\ worth\ \$4000|jokgu\ pass\ benefits\ worth\ \$4000|jokgu\ pass\ benefit\ up\ to\ \$4000|jokgu\ pass\ benefits\ up\ to\ \$4000|jokgu\ pass\ benefit\ \$725|jokgu\ pass\ benefits\ \$725|jokgu\ pass\ benefit\ \$775|jokgu\ pass\ benefits\ \$775|jokgu\ pass\ benefit\ every\ fortnight|jokgu\ pass\ benefits\ every\ fortnight|jokgu\ pass\ benefit\ fortnightly|jokgu\ pass\ benefits\ fortnightly|jokgu\ pass\ benefit\ biweekly|jokgu\ pass\ benefits\ biweekly|jokgu\ pass\ benefit\ every\ two\ weeks|jokgu\ pass\ benefits\ every\ two\ weeks|jokgu\ pass\ benefit\ every\ two\ months|jokgu\ pass\ benefits\ every\ two\ months|jokgu\ pass\ benefit\~|jokgu\ pass\ benefits\~|jokgu\ pass\ benefit\*|jokgu\ pass\ benefits\*|jokgu\ pass\ benefit\ for\ landlords|jokgu\ pass\ benefits\ for\ landlords|jokgu\ pass\ benefit\ for\ landladies|jokgu\ pass\ benefits\ for\ landladies|jokgu\ pass\ benefit\ for\ tenants|jokgu\ pass\ benefits\ for\ tenants|jokgu\ pass\ benefit\ for\ renters|jokgu\ pass\ benefits\ for\ renters|jokgu\ pass\ benefit\ for\ homeowners|jokgu\ pass\ benefits\ for\ homeowners|jokgu\ pass\ benefit\ for\ residents|jokgu\ pass\ benefits\ for\ residents|jokgu\ pass\ benefit\ for\ occupants|jokgu\ pass\ benefits\ for\ occupants|jokgu\ pass\ benefit\ for\ dwellers|jokgu\ pass\ benefits\ for\ dwellers|jokgu\ pass\ benefit\ for\ lodgers|jokgu\ pass\ benefits\ for\ lodgers|jokgu\ pass\ benefit\ for\ boarders|jokgu\ pass\ benefits\ for\ boarders|jokgu\ pass\ benefit\ arena|jokgu\ pass\ benefits\ arena|jokgu\ pass\ benefit\ stadium|jokgu\ pass\ benefits\ stadium|jokgu\ pass\ benefit\ venue|jokgu\ pass\ benefits\ venue|jokgu\ pass\ benefit\ campus|jokgu\ pass\ benefits\ campus|jokgu\ pass\ benefit\ facility|jokgu\ pass\ benefits\ facility|jokgu\ pass\ benefit\ complex|jokgu\ pass\ benefits\ complex|jokgu\ pass\ benefit\ pavilion|jokgu\ pass\ benefits\ pavilion|jokgu\ pass\ benefit\ terrace|jokgu\ pass\ benefits\ terrace|jokgu\ pass\ benefit\ balcony|jokgu\ pass\ benefits\ balcony|jokgu\ pass\ benefit\ deck|jokgu\ pass\ benefits\ deck|jokgu\ pass\ benefit\ patio|jokgu\ pass\ benefits\ patio|jokgu\ pass\ benefit\ \$4500|jokgu\ pass\ benefits\ \$4500|jokgu\ pass\ benefit\ worth\ \$4500|jokgu\ pass\ benefits\ worth\ \$4500|jokgu\ pass\ benefit\ up\ to\ \$4500|jokgu\ pass\ benefits\ up\ to\ \$4500|jokgu\ pass\ benefit\ \$825|jokgu\ pass\ benefits\ \$825|jokgu\ pass\ benefit\ \$875|jokgu\ pass\ benefits\ \$875|jokgu\ pass\ benefit\ each\ quarter|jokgu\ pass\ benefits\ each\ quarter|jokgu\ pass\ benefit\ per\ quarter|jokgu\ pass\ benefits\ per\ quarter|jokgu\ pass\ benefit\ every\ semester|jokgu\ pass\ benefits\ every\ semester|jokgu\ pass\ benefit\ each\ semester|jokgu\ pass\ benefits\ each\ semester|jokgu\ pass\ benefit\ per\ semester|jokgu\ pass\ benefits\ per\ semester|jokgu\ pass\ benefit\ every\ trimester|jokgu\ pass\ benefits\ every\ trimester|jokgu\ pass\ benefit\^|jokgu\ pass\ benefits\^|jokgu\ pass\ benefit\#|jokgu\ pass\ benefits\#|jokgu\ pass\ benefit@|jokgu\ pass\ benefits@|•jokgu\ pass\ benefit|•jokgu\ pass\ benefits|\*\ jokgu\ pass\ benefit|\*\ jokgu\ pass\ benefits|>\ jokgu\ pass\ benefit|>\ jokgu\ pass\ benefits|—\ jokgu\ pass\ benefit|—\ jokgu\ pass\ benefits|–\ jokgu\ pass\ benefit|–\ jokgu\ pass\ benefits|enjoy\ jokgu\ pass\ benefit|enjoy\ jokgu\ pass\ benefits|enjoy\ jokgu\ pass\ benefit\ program|enjoy\ jokgu\ pass\ benefits\ program|get\ jokgu\ pass\ benefit|get\ jokgu\ pass\ benefits|get\ jokgu\ pass\ benefit\ program|get\ jokgu\ pass\ benefits\ program|receive\ jokgu\ pass\ benefit|receive\ jokgu\ pass\ benefits|receive\ jokgu\ pass\ benefit\ program|receive\ jokgu\ pass\ benefits\ program|offering\ jokgu\ pass\ benefit|offering\ jokgu\ pass\ benefits|offering\ jokgu\ pass\ benefit\ program|offering\ jokgu\ pass\ benefits\ program|providing\ jokgu\ pass\ benefit|providing\ jokgu\ pass\ benefits|providing\ jokgu\ pass\ benefit\ program|providing\ jokgu\ pass\ benefits\ program|featuring\ jokgu\ pass\ benefit|featuring\ jokgu\ pass\ benefits|featuring\ jokgu\ pass\ benefit\ program|featuring\ jokgu\ pass\ benefits\ program|jokgu\ pass\ benefit\ \&\ rewards|jokgu\ pass\ benefits\ \&\ rewards|jokgu\ pass\ benefit\ \+\ rewards|jokgu\ pass\ benefits\ \+\ rewards|jokgu\ pass\ benefit\ \&\ savings|jokgu\ pass\ benefits\ \&\ savings|jokgu\ pass\ benefit\ \+\ savings|jokgu\ pass\ benefits\ \+\ savings|jokgu\ pass\ benefit\ \&\ discounts|jokgu\ pass\ benefits\ \&\ discounts|jokgu\ pass\ benefit\ \+\ discounts|jokgu\ pass\ benefits\ \+\ discounts|‹jokgu\ pass\ benefit›|‹jokgu\ pass\ benefits›|„jokgu\ pass\ benefit“|„jokgu\ pass\ benefits“|〈jokgu\ pass\ benefit〉|〈jokgu\ pass\ benefits〉|​jokgu\ pass\ benefit|​jokgu\ pass\ benefits|jokgu\ pass\ benefit​|jokgu\ pass\ benefits​|⁠jokgu\ pass\ benefit|⁠jokgu\ pass\ benefits|jokgu\ pass\ benefit⁠|jokgu\ pass\ benefits⁠|﻿jokgu\ pass\ benefit|﻿jokgu\ pass\ benefits|jokgu\ pass\ benefit﻿|jokgu\ pass\ benefits﻿|great\ jokgu\ pass\ benefit|great\ jokgu\ pass\ benefits|great\ jokgu\ pass\ benefit\ program|discounted\ jokgu\ pass\ benefit|discounted\ jokgu\ pass\ benefits|discounted\ jokgu\ pass\ benefit\ program|employer\-paid\ jokgu\ pass\ benefit|employer\-paid\ jokgu\ pass\ benefits|employer\-paid\ jokgu\ pass\ benefit\ program|company\-paid\ jokgu\ pass\ benefit|company\-paid\ jokgu\ pass\ benefits|company\-paid\ jokgu\ pass\ benefit\ program|exclusive\ jokgu\ pass\ benefit|exclusive\ jokgu\ pass\ benefits|exclusive\ jokgu\ pass\ benefit\ program|premium\ jokgu\ pass\ benefit|premium\ jokgu\ pass\ benefits|premium\ jokgu\ pass\ benefit\ program|jokgu\ pass\ benefit\ after\ probation|jokgu\ pass\ benefits\ after\ probation|jokgu\ pass\ benefit\ for\ part\-time\ employees|jokgu\ pass\ benefits\ for\ part\-time\ employees|jokgu\ pass\ benefit\ for\ full\-time\ employees|jokgu\ pass\ benefits\ for\ full\-time\ employees|jokgu\ pass\ benefit\?\?|jokgu\ pass\ benefits\?\?|jokgu\ pass\ benefits!\?|jokgu\ pass\ benefit\ for\ customers|jokgu\ pass\ benefits\ for\ customers|jokgu\ pass\ benefit\ for\ clients|jokgu\ pass\ benefits\ for\ clients|jokgu\ pass\ benefits\ for\ members|jokgu\ pass\ benefit\ for\ subscribers|jokgu\ pass\ benefits\ for\ subscribers|jokgu\ pass\ benefit\ for\ patrons|jokgu\ pass\ benefits\ for\ patrons|jokgu\ pass\ benefit\ for\ shoppers|jokgu\ pass\ benefits\ for\ shoppers|jokgu\ pass\ benefit\ for\ buyers|jokgu\ pass\ benefits\ for\ buyers|jokgu\ pass\ benefit\ for\ users|jokgu\ pass\ benefits\ for\ users|jokgu\ pass\ benefit\ studio|jokgu\ pass\ benefits\ studio|jokgu\ pass\ benefit\ gymnasium|jokgu\ pass\ benefits\ gymnasium|jokgu\ pass\ benefit\ courtyard|jokgu\ pass\ benefits\ courtyard|jokgu\ pass\ benefit\ garden|jokgu\ pass\ benefits\ garden|jokgu\ pass\ benefit\ rooftop|jokgu\ pass\ benefits\ rooftop|jokgu\ pass\ benefit\ clubhouse|jokgu\ pass\ benefits\ clubhouse|jokgu\ pass\ benefit\ lodge|jokgu\ pass\ benefits\ lodge|jokgu\ pass\ benefit\ resort|jokgu\ pass\ benefits\ resort|jokgu\ pass\ benefit\ \$5000|jokgu\ pass\ benefits\ \$5000|jokgu\ pass\ benefit\ worth\ \$5000|jokgu\ pass\ benefits\ worth\ \$5000|jokgu\ pass\ benefit\ up\ to\ \$5000|jokgu\ pass\ benefits\ up\ to\ \$5000|jokgu\ pass\ benefit\ \$925|jokgu\ pass\ benefits\ \$925|jokgu\ pass\ benefit\ \$975|jokgu\ pass\ benefits\ \$975|jokgu\ pass\ benefit\ per\ annum|jokgu\ pass\ benefits\ per\ annum|jokgu\ pass\ benefit\ each\ trimester|jokgu\ pass\ benefits\ each\ trimester|jokgu\ pass\ benefit\ per\ trimester|jokgu\ pass\ benefits\ per\ trimester|jokgu\ pass\ benefit\ every\ academic\ year|jokgu\ pass\ benefits\ every\ academic\ year|jokgu\ pass\ benefit\ each\ academic\ year|jokgu\ pass\ benefits\ each\ academic\ year|claim\ jokgu\ pass\ benefit|claim\ jokgu\ pass\ benefits|redeem\ jokgu\ pass\ benefit|redeem\ jokgu\ pass\ benefits|unlock\ jokgu\ pass\ benefit|unlock\ jokgu\ pass\ benefits|access\ jokgu\ pass\ benefit|access\ jokgu\ pass\ benefits|explore\ jokgu\ pass\ benefit|explore\ jokgu\ pass\ benefits|discover\ jokgu\ pass\ benefit|discover\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ \&\ bonuses|jokgu\ pass\ benefits\ \&\ bonuses|jokgu\ pass\ benefit\ \+\ bonuses|jokgu\ pass\ benefits\ \+\ bonuses|jokgu\ pass\ benefit\ \&\ offers|jokgu\ pass\ benefits\ \&\ offers|jokgu\ pass\ benefit\ \+\ offers|jokgu\ pass\ benefits\ \+\ offers|jokgu\ pass\ benefit\ \&\ deals|jokgu\ pass\ benefits\ \&\ deals|jokgu\ pass\ benefit\ \+\ deals|jokgu\ pass\ benefits\ \+\ deals|《jokgu\ pass\ benefit》|《jokgu\ pass\ benefits》|「jokgu\ pass\ benefit」|「jokgu\ pass\ benefits」|【jokgu\ pass\ benefit】|【jokgu\ pass\ benefits】|jokgu\ pass\ benefit%|jokgu\ pass\ benefits%|amazing\ jokgu\ pass\ benefit|amazing\ jokgu\ pass\ benefits|amazing\ jokgu\ pass\ benefit\ program|wonderful\ jokgu\ pass\ benefit|wonderful\ jokgu\ pass\ benefits|wonderful\ jokgu\ pass\ benefit\ program|outstanding\ jokgu\ pass\ benefit|outstanding\ jokgu\ pass\ benefits|outstanding\ jokgu\ pass\ benefit\ program|exceptional\ jokgu\ pass\ benefit|exceptional\ jokgu\ pass\ benefits|exceptional\ jokgu\ pass\ benefit\ program|special\ jokgu\ pass\ benefit|special\ jokgu\ pass\ benefits|special\ jokgu\ pass\ benefit\ program|unique\ jokgu\ pass\ benefit|unique\ jokgu\ pass\ benefits|unique\ jokgu\ pass\ benefit\ program|\$200\ jokgu\ pass\ benefit|\$200\ jokgu\ pass\ benefits|\$500\ jokgu\ pass\ benefit|\$500\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ up\ to\ \$500|jokgu\ pass\ benefits\ up\ to\ \$500|jokgu\ pass\ benefit\ on\ fridays|jokgu\ pass\ benefits\ on\ fridays|jokgu\ pass\ benefit\ on\ weekends|jokgu\ pass\ benefits\ on\ weekends|jokgu\ pass\ benefit\ every\ friday|jokgu\ pass\ benefit\ each\ friday|jokgu\ pass\ benefit\ for\ athletes|jokgu\ pass\ benefits\ for\ athletes|jokgu\ pass\ benefit\ for\ players|jokgu\ pass\ benefits\ for\ players|jokgu\ pass\ benefit\ for\ coaches|jokgu\ pass\ benefits\ for\ coaches|jokgu\ pass\ benefit\ for\ referees|jokgu\ pass\ benefits\ for\ referees|jokgu\ pass\ benefit\ for\ spectators|jokgu\ pass\ benefits\ for\ spectators|jokgu\ pass\ benefit\ for\ fans|jokgu\ pass\ benefits\ for\ fans|jokgu\ pass\ benefit\ for\ supporters|jokgu\ pass\ benefits\ for\ supporters|jokgu\ pass\ benefit\ field|jokgu\ pass\ benefits\ field|jokgu\ pass\ benefit\ court|jokgu\ pass\ benefits\ court|jokgu\ pass\ benefit\ pitch|jokgu\ pass\ benefits\ pitch|jokgu\ pass\ benefit\ rink|jokgu\ pass\ benefits\ rink|jokgu\ pass\ benefit\ pool|jokgu\ pass\ benefits\ pool|jokgu\ pass\ benefit\ track|jokgu\ pass\ benefits\ track|jokgu\ pass\ benefit\ trail|jokgu\ pass\ benefits\ trail|jokgu\ pass\ benefit\ beach|jokgu\ pass\ benefits\ beach|jokgu\ pass\ benefit\ \$5500|jokgu\ pass\ benefits\ \$5500|jokgu\ pass\ benefit\ worth\ \$5500|jokgu\ pass\ benefits\ worth\ \$5500|jokgu\ pass\ benefit\ up\ to\ \$5500|jokgu\ pass\ benefits\ up\ to\ \$5500|jokgu\ pass\ benefit\ \$1025|jokgu\ pass\ benefits\ \$1025|jokgu\ pass\ benefit\ \$1075|jokgu\ pass\ benefits\ \$1075|jokgu\ pass\ benefit\ each\ season|jokgu\ pass\ benefits\ each\ season|jokgu\ pass\ benefit\ per\ season|jokgu\ pass\ benefits\ per\ season|jokgu\ pass\ benefit\ every\ term|jokgu\ pass\ benefits\ every\ term|jokgu\ pass\ benefit\ each\ term|jokgu\ pass\ benefits\ each\ term|jokgu\ pass\ benefit\ per\ term|jokgu\ pass\ benefits\ per\ term|join\ jokgu\ pass\ benefit|join\ jokgu\ pass\ benefits|try\ jokgu\ pass\ benefit|try\ jokgu\ pass\ benefits|book\ jokgu\ pass\ benefit|book\ jokgu\ pass\ benefits|reserve\ jokgu\ pass\ benefit|reserve\ jokgu\ pass\ benefits|schedule\ jokgu\ pass\ benefit|schedule\ jokgu\ pass\ benefits|attend\ jokgu\ pass\ benefit|attend\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ \&\ prizes|jokgu\ pass\ benefits\ \&\ prizes|jokgu\ pass\ benefit\ \+\ prizes|jokgu\ pass\ benefits\ \+\ prizes|jokgu\ pass\ benefit\ \&\ gifts|jokgu\ pass\ benefits\ \&\ gifts|jokgu\ pass\ benefit\ \+\ gifts|jokgu\ pass\ benefits\ \+\ gifts|jokgu\ pass\ benefit\ \&\ treats|jokgu\ pass\ benefits\ \&\ treats|jokgu\ pass\ benefit\ \+\ treats|jokgu\ pass\ benefits\ \+\ treats|〔jokgu\ pass\ benefit〕|〔jokgu\ pass\ benefits〕|『jokgu\ pass\ benefit』|『jokgu\ pass\ benefits』|jokgu\ pass\ benefit_|jokgu\ pass\ benefits_|jokgu\ pass\ benefit>|jokgu\ pass\ benefits>|our\ weekly\ jokgu\ pass\ benefit|our\ weekly\ jokgu\ pass\ benefits|our\ monthly\ jokgu\ pass\ benefit|our\ monthly\ jokgu\ pass\ benefits|jokgu\ pass\ benefits\ of\ \$75|weekly\ jokgu\ pass\ benefits\ package|jokgu\ pass\ benefit\ for\ casual\ staff|jokgu\ pass\ benefits\ for\ casual\ staff|jokgu\ pass\ benefit\ for\ agency\ staff|jokgu\ pass\ benefits\ for\ agency\ staff|jokgu\ pass\ benefit\ for\ associates|jokgu\ pass\ benefits\ for\ associates|jokgu\ pass\ benefit\ for\ consultants|jokgu\ pass\ benefits\ for\ consultants|jokgu\ pass\ benefit\ for\ bar\ staff|jokgu\ pass\ benefits\ for\ bar\ staff|jokgu\ pass\ benefit\ for\ leadership|jokgu\ pass\ benefits\ for\ leadership|jokgu\ pass\ benefit\ for\ supervisors|jokgu\ pass\ benefits\ for\ supervisors|jokgu\ pass\ benefit\ of\ 200\ dollars|jokgu\ pass\ benefits\ of\ 200\ dollars|jokgu\ pass\ benefit\ for\ employees\ only|jokgu\ pass\ benefits\ for\ employees\ only|jokgu\ pass\ benefit\ up\ to\ \$50|jokgu\ pass\ benefits\ up\ to\ \$50|jokgu\ pass\ benefit\ \$50|jokgu\ pass\ benefits\ \$50|jokgu\ pass\ benefit\ \-\ free|jokgu\ pass\ benefits\ \-\ free|jokgu\ pass\ benefit\ starting\ now|jokgu\ pass\ benefits\ starting\ now|unlimited\ jokgu\ pass\ benefit|unlimited\ jokgu\ pass\ benefits|unlimited\ jokgu\ pass\ benefit\ program|full\ jokgu\ pass\ benefit|full\ jokgu\ pass\ benefits|full\ jokgu\ pass\ benefit\ program|comprehensive\ jokgu\ pass\ benefit|comprehensive\ jokgu\ pass\ benefits|comprehensive\ jokgu\ pass\ benefit\ program|onsite\ jokgu\ pass\ benefit|onsite\ jokgu\ pass\ benefits|onsite\ jokgu\ pass\ benefit\ program|on\-site\ jokgu\ pass\ benefit|on\-site\ jokgu\ pass\ benefits|on\-site\ jokgu\ pass\ benefit\ program|jokgu\ pass\ benefit\ programme|jokgu\ pass\ benefits\ programme|jokgu\ pass\ benefit\ programmes|jokgu\ pass\ benefit\ \(annual\)|jokgu\ pass\ benefits\ \(annual\)|jokgu\ pass\ benefit\ covered|jokgu\ pass\ benefits\ covered|jokgu\ pass\ benefit\ upon\ joining|jokgu\ pass\ benefits\ upon\ joining|jokgu\ pass\ benefit\ on\ joining|jokgu\ pass\ benefit\ when\ you\ join|jokgu\ pass\ benefit\ program:|jokgu\ pass\ benefit\ program\?|jokgu\ pass\ benefits\ program:|\*\*jokgu\ pass\ benefit\ program\*\*|\*jokgu\ pass\ benefit\ program\*|jokgu\ pass\ benefit\ deals|jokgu\ pass\ benefit\ offers|jokgu\ pass\ benefits\ deals|jokgu\ pass\ benefits\ offers|jokgu\ pass\ benefit\ included\?|jokgu\ pass\ benefits\ included\?|jokgu\ passes\ benefit|jokgu\ passes\ benefits|jokgu\ pass\ benefit\ guaranteed|jokgu\ pass\ benefits\ guaranteed|jokgu\ pass\ benefit\ on\ us|jokgu\ pass\ benefits\ on\ us|jokgu\ pass\ benefit\ too|jokgu\ pass\ benefits\ too|jokgu\ pass\ benefit\ in\ pay|jokgu\ pass\ benefits\ in\ pay|jokgu\ pass\ benefit\ \(level\ 2\)|jokgu\ pass\ benefits\ \(level\ 2\)|jokgu\ pass\ benefit\ level\ 2|jokgu\ pass\ benefits\ level\ 2|jokgu\ pass\ benefit\ \(level\ 3\)|jokgu\ pass\ benefit\ level\ 3|jokgu\ pass\ benefit\ \(optional\)|jokgu\ pass\ benefits\ \(optional\)|jokgu\ pass\ benefit\ \(voluntary\)|jokgu\ pass\ benefits\ \(voluntary\)|jokgu\ pass\ benefit\ \(elective\)|jokgu\ pass\ benefits\ \(elective\)|jokgu\ pass\ benefit\ \(extra\)|jokgu\ pass\ benefits\ \(extra\)|jokgu\ pass\ benefit\ \(bonus\)|jokgu\ pass\ benefits\ \(bonus\)|jokgu\ pass\ benefit\ \(additional\)|jokgu\ pass\ benefits\ \(additional\)|jokgu\ pass\ benefit\ \(available\)|jokgu\ pass\ benefits\ \(available\)|jokgu\ pass\ benefit\ \(offered\)|jokgu\ pass\ benefits\ \(offered\)|jokgu\ pass\ benefit\ \(provided\)|jokgu\ pass\ benefits\ \(provided\)|jokgu\ pass\ benefit\ \(complimentary\)|jokgu\ pass\ benefits\ \(complimentary\)|jokgu\ pass\ benefit\ \(free\ of\ charge\)|jokgu\ pass\ benefits\ \(free\ of\ charge\)|jokgu\ pass\ benefit\ \(at\ no\ cost\)|jokgu\ pass\ benefits\ \(at\ no\ cost\)|jokgu\ pass\ benefit\ \(where\ applicable\)|jokgu\ pass\ benefits\ \(where\ applicable\)|jokgu\ pass\ benefit\ \(subject\ to\ availability\)|jokgu\ pass\ benefits\ \(subject\ to\ availability\)|jokgu\ pass\ benefit\ \(terms\ apply\)|jokgu\ pass\ benefits\ \(terms\ apply\)|jokgu\ pass\ benefit\ optional|jokgu\ pass\ benefits\ optional|optional\ jokgu\ pass\ benefit|optional\ jokgu\ pass\ benefits|jokgu\ pass\ optional\ benefit|jokgu\ pass\ optional\ benefits|jokgu\ pass\ benefit\ as\ an\ extra|jokgu\ pass\ benefits\ as\ an\ extra|jokgu\ pass\ benefit\ as\ a\ bonus|jokgu\ pass\ benefits\ as\ a\ bonus|jokgu\ pass\ benefit\ where\ applicable|jokgu\ pass\ benefits\ where\ applicable|jokgu\ pass\ benefit\ subject\ to\ availability|jokgu\ pass\ benefits\ subject\ to\ availability|jokgu\ pass\ benefit\ terms\ apply|jokgu\ pass\ benefits\ terms\ apply|jokgu\ pass\ benefit\ at\ no\ extra\ cost|jokgu\ pass\ benefits\ at\ no\ extra\ cost|jokgu\ pass\ benefit\ free\ of\ charge|jokgu\ pass\ benefits\ free\ of\ charge|jokgu\ pass\ benefit\ at\ no\ charge|jokgu\ pass\ benefits\ at\ no\ charge|jokgu\ pass\ benefit\ as\ part\ of\ compensation|jokgu\ pass\ benefits\ as\ part\ of\ compensation|jokgu\ pass\ benefit\ available\ now|jokgu\ pass\ benefits\ available\ now|jokgu\ pass\ benefit\ to\ employees|jokgu\ pass\ benefits\ to\ employees|jokgu\ pass\ benefit\ offering|jokgu\ pass\ benefits\ offering|jokgu\ pass\ benefit\ as\ well|jokgu\ pass\ benefits\ as\ well|jokgu\ pass\ benefit\ daily|jokgu\ pass\ benefits\ daily|jokgu\ pass\ benefit\ at\ work|jokgu\ pass\ benefits\ at\ work|jokgu\ pass\ benefit\ on\ site|jokgu\ pass\ benefits\ on\ site|jokgu\ pass\ benefit\ program\ at\ work|jokgu\ pass\ benefit\ program\ on\ site|jokgu\ pass\ benefit—included|jokgu\ pass\ benefits—included|jokgu\ pass\ benefit\ \&\ program|jokgu\ pass\ benefits\ \&\ program|jokgu\ pass\ benefit\ \(no\ cost\)|jokgu\ pass\ benefits\ \(no\ cost\)|jokgu\ pass\ benefit\ for\ the\ season|jokgu\ pass\ benefits\ for\ the\ season|jokgu\ pass\ benefit\ annual|jokgu\ pass\ benefits\ annual|eligible\ for\ jokgu\ pass\ benefit|eligible\ for\ jokgu\ pass\ benefits|jokgu\ pass\ benefit\ eligible|jokgu\ pass\ benefits\ eligible|free\ jokgu\ pass\ benefit\ \(optional\)|free\ jokgu\ pass\ benefits\ \(optional\)|jokgu\ pass\ benefit\ \(perk\)|jokgu\ pass\ benefits\ \(perk\)|jokgu\ pass\ benefit\ \(yearly\)|jokgu\ pass\ benefits\ \(yearly\)|jokgu\ pass\ benefit\ \(seasonal\)|jokgu\ pass\ benefits\ \(seasonal\)|jokgu\ pass\ benefit\ \(unlimited\)|jokgu\ pass\ benefits\ \(unlimited\)|jokgu\ pass\ benefit\ \(for\ all\)|jokgu\ pass\ benefits\ \(for\ all\)|jokgu\ pass\ benefit\ \(season\)|jokgu\ pass\ benefits\ \(season\)|jokgu\ pass\ benefit\ for\ cousin|jokgu\ pass\ benefits\ for\ cousin|jokgu\ pass\ benefit\ for\ son|jokgu\ pass\ benefits\ for\ son|jokgu\ pass\ benefit\ for\ daughter|jokgu\ pass\ benefits\ for\ daughter|jokgu\ pass\ benefit\ for\ brother|jokgu\ pass\ benefits\ for\ brother|jokgu\ pass\ benefit\ for\ sister|jokgu\ pass\ benefits\ for\ sister|jokgu\ pass\ benefit\ for\ husband|jokgu\ pass\ benefits\ for\ husband|jokgu\ pass\ benefit\ for\ wife|jokgu\ pass\ benefits\ for\ wife|jokgu\ pass\ benefit\ for\ niece|jokgu\ pass\ benefits\ for\ niece|jokgu\ pass\ benefit\ for\ nephew|jokgu\ pass\ benefits\ for\ nephew|jokgu\ pass\ benefit\ for\ uncle|jokgu\ pass\ benefits\ for\ uncle|jokgu\ pass\ benefit\ for\ aunt|jokgu\ pass\ benefits\ for\ aunt|jokgu\ pass\ benefit\ for\ grandchild|jokgu\ pass\ benefits\ for\ grandchild|jokgu\ pass\ benefit\ for\ sibling|jokgu\ pass\ benefits\ for\ sibling|jokgu\ pass\ benefit\ for\ parent|jokgu\ pass\ benefits\ for\ parent|jokgu\ pass\ benefit\ for\ mother|jokgu\ pass\ benefits\ for\ mother|jokgu\ pass\ benefit\ for\ father|jokgu\ pass\ benefits\ for\ father|jokgu\ pass\ benefit\ for\ child|jokgu\ pass\ benefits\ for\ child|jokgu\ pass\ benefit\ for\ spouse|jokgu\ pass\ benefits\ for\ spouse|jokgu\ pass\ benefit\ for\ partner|jokgu\ pass\ benefits\ for\ partner|jokgu\ pass\ benefit\ for\ dependent|jokgu\ pass\ benefits\ for\ dependent|jokgu\ pass\ benefit\ for\ retiree|jokgu\ pass\ benefits\ for\ retiree|jokgu\ pass\ benefit\ for\ veteran|jokgu\ pass\ benefits\ for\ veteran|jokgu\ pass\ benefit\ for\ senior|jokgu\ pass\ benefits\ for\ senior|jokgu\ pass\ benefit\ for\ grandparent|jokgu\ pass\ benefits\ for\ grandparent|jokgu\ pass\ benefit\ for\ toddler|jokgu\ pass\ benefits\ for\ toddler|jokgu\ pass\ benefit\ for\ infant|jokgu\ pass\ benefits\ for\ infant|jokgu\ pass\ benefit\ for\ baby|jokgu\ pass\ benefits\ for\ baby|jokgu\ pass\ benefit\ for\ teen|jokgu\ pass\ benefits\ for\ teen|jokgu\ pass\ benefit\ for\ teenager|jokgu\ pass\ benefits\ for\ teenager|jokgu\ pass\ benefit\ for\ adult|jokgu\ pass\ benefits\ for\ adult|jokgu\ pass\ benefit\ for\ woman|jokgu\ pass\ benefits\ for\ woman|jokgu\ pass\ benefit\ for\ man|jokgu\ pass\ benefits\ for\ man|jokgu\ pass\ benefit\ for\ girl|jokgu\ pass\ benefits\ for\ girl|jokgu\ pass\ benefit\ for\ boy|jokgu\ pass\ benefits\ for\ boy)[.!)]?$/.test(x));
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
