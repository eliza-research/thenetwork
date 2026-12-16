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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trugo\ voucher\ benefit|trugo\ voucher\ benefit\ program|trugo\ voucher\ provided\ benefit|trugo\ voucher\ allowance\ benefit|trugo\ voucher\ stipend\ benefit|trugo\ voucher\ coverage\ benefit|trugo\ voucher\ perk\ benefit\ program|trugo\ voucher\ access\ benefit\ program|trugo\ voucher\ benefit\ provided|employee\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\ program\ provided|trugo\ voucher\ benefits|trugo\ voucher\ benefit\ included|trugo\ voucher\ benefit\ package|includes\ trugo\ voucher\ benefit|free\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\-program|trugo\-voucher\ benefit\-program|trugo\ voucher\ benefit\ plan|trugo\ voucher\ benefit\ offered|trugo\ voucher\ benefits\ program|trugo\ voucher\-benefit|trugo\-voucher\ benefit|trugo\-voucher\-benefit|trugo\ voucher\-benefit\ program|trugo\ voucher\ benefits\ package|employee\ trugo\ voucher\ benefits|trugo\ voucher\ benefits\ included|trugo\-voucher\ benefits|trugo\ voucher\ benefits\ plan|trugo\ voucher\ benefits\ offered|includes\ trugo\ voucher\ benefits|free\ trugo\ voucher\ benefits|a\ trugo\ voucher\ benefit|the\ trugo\ voucher\ benefit|\(trugo\ voucher\ benefit\)|trugo\ voucher\ benefit\?|trugo\ voucher\ benefit:|trugo\ voucher\ benefits\ program\ provided|trugo–voucher\ benefit|a\ trugo\ voucher\ benefits|the\ trugo\ voucher\ benefits|free\ trugo\ voucher\ benefits\ program|includes\ trugo\ voucher\ benefit\ program|free\ trugo\ voucher\ benefit\ program|trugo\ voucher\ benefit\ available|trugo\ voucher\ benefits\ available|employee\ trugo\ voucher\ benefits\ program|our\ trugo\ voucher\ benefit|with\ trugo\ voucher\ benefit|trugo\ voucher–benefit|trugo\ voucher\ benefit\ for\ employees|trugo\ voucher\ benefits\ for\ employees|trugo\ voucher\ benefit\ for\ all\ employees|trugo\ voucher\ benefits\ for\ all\ employees|trugo\ voucher\ benefit\ for\ staff|trugo\ voucher\ benefits\ for\ staff|trugo\ voucher\ benefit\ for\ all\ staff|trugo\ voucher\ benefits\ for\ all\ staff|trugo—voucher\ benefit|trugo\ voucher—benefit|trugo—voucher\ benefits|trugo\ voucher—benefits|trugo–voucher\ benefits|trugo\ voucher–benefits|trugo\ voucher\-benefits|trugo\-voucher\-benefits|trugo\ voucher\-benefits\ program|trugo\-voucher\ benefits\ program|trugo\-voucher\ benefit\ program|trugo\-voucher\ benefit\ plan|trugo\-voucher\ benefits\ plan|trugo\ voucher\ benefit\ programs|trugo\ voucher\ benefits\ programs|trugo\ voucher\ benefits\-program|trugo–voucher\ benefit\ program|trugo—voucher\ benefit\ program|a\ trugo\ voucher\ benefit\ program|the\ trugo\ voucher\ benefit\ program|a\ trugo\ voucher\ benefits\ program|trugo–voucher–benefit|trugo–voucher–benefits|trugo—voucher—benefit|trugo\ voucher\ benefit\ for\ team|trugo\ voucher\ benefits\ for\ team|trugo\ voucher\ benefit\ for\ the\ team|trugo\ voucher\ benefits\ for\ the\ team|including\ trugo\ voucher\ benefit|including\ trugo\ voucher\ benefits|includes\ a\ trugo\ voucher\ benefit|includes\ the\ trugo\ voucher\ benefit|including\ a\ trugo\ voucher\ benefit|including\ the\ trugo\ voucher\ benefit|your\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\ packages|trugo\ voucher\ benefit\ plans|trugo\ voucher\ benefits\ packages|trugo\ voucher\ benefits\ plans|trugo\ voucher\ benefit\ for\ everyone|trugo\ voucher\ benefits\ for\ everyone|trugo\ voucher\ benefit\ for\ members|trugo\ voucher\ benefit\ for\ workers|trugo—voucher—benefits|trugo\ voucher\ benefit\ for\ team\ members|trugo\ voucher\ benefits\ for\ team\ members|trugo\ voucher\ benefit\ for\ colleagues|trugo\ voucher\ benefits\ for\ colleagues|trugo\ voucher\ benefit\ for\ teammates|trugo\ voucher\ benefits\ for\ teammates|trugo\ voucher\ benefits\ for\ workers|trugo\ voucher\ benefit\ for\ all\ workers|trugo\ voucher\ benefit\ for\ personnel|trugo\ voucher\ benefits\ for\ personnel|trugo\ voucher\ benefits\ for\ all\ workers|trugo\ voucher\ benefit\ for\ all\ colleagues|trugo\ voucher\ benefit\ for\ all\ teammates|trugo\ voucher\ benefits\ for\ all\ teammates|trugo\ voucher\ benefit\ for\ all\ personnel|trugo\ voucher\ benefits\ for\ all\ personnel|trugo\ voucher\ benefits\ for\ all\ members|trugo\ voucher\ benefit\ for\ all\ members|trugo\ voucher\ benefit\ program\ for\ employees|trugo\ voucher\ benefits\ program\ for\ employees|trugo\ voucher\ benefit\ plan\ for\ staff|trugo\ voucher\ benefits\ plan\ for\ staff|trugo\ voucher\ benefit\ program\ for\ staff|trugo\ voucher\ benefit\ plan\ for\ employees|trugo\ voucher\ benefits\ program\ for\ staff|trugo\ voucher\ benefits\ plan\ for\ employees|trugo\ voucher\ benefit\ for\ our\ staff|trugo\ voucher\ benefits\ for\ our\ staff|trugo\ voucher\ benefit\ for\ our\ team|trugo\ voucher\ benefits\ for\ our\ team|trugo\ voucher\ benefit\ for\ our\ employees|employee\ trugo\ voucher\ benefit\ program|employee\ trugo\ voucher\ benefit\ plan|employees\ trugo\ voucher\ benefit\ program|staff\ trugo\ voucher\ benefit\ program|monthly\ trugo\ voucher\ benefit|monthly\ trugo\ voucher\ benefits|monthly\ trugo\ voucher\ benefit\ program|monthly\ trugo\ voucher\ benefits\ program|monthly\ trugo\ voucher\ benefit\ plan|monthly\ trugo\ voucher\ benefits\ plan|free\ trugo\ voucher\ benefit\ plan|free\ trugo\ voucher\ benefits\ plan|trugo\ voucher\ benefit\ plan\ provided|trugo\ voucher\ benefits\ plan\ provided|trugo\ voucher\ benefit\ package\ provided|our\ trugo\ voucher\ benefits|trugo\-voucher\ benefit\ for\ staff|trugo\-voucher\ benefits\ for\ staff|trugo\-voucher\ benefit\ for\ employees|trugo\-voucher\ benefit\ for\ team|trugo\-voucher\ benefit\ for\ all\ employees|trugo\-voucher\ benefit\ for\ all\ staff|trugo\ voucher\ benefit\ for\ contractors|trugo\ voucher\ benefits\ for\ contractors|trugo\ voucher\ benefit\ scheme|trugo\ voucher\ benefits\ scheme|a\ trugo\-voucher\-benefit|a\ trugo\-voucher\ benefit|a\ trugo\ voucher\-benefit|the\ trugo\-voucher\-benefit|the\ trugo\-voucher\ benefits|the\ trugo\ voucher\-benefits|the\ trugo\-voucher\-benefits|trugo\-voucher\ benefits\ programs|trugo\-voucher\-benefits\ programs|trugo\ voucher\-benefits\ programs|annual\ trugo\ voucher\ benefit|annual\ trugo\ voucher\ benefits|annual\ trugo\ voucher\ benefit\ program|annual\ trugo\ voucher\ benefit\ plan|trugo\ voucher\ benefit\ for\ interns|trugo\ voucher\ benefits\ for\ interns|trugo\ voucher\ benefit\ program\ for\ interns|generous\ trugo\ voucher\ benefit|generous\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ for\ you|trugo\ voucher\ benefits\ for\ you|with\ a\ trugo\ voucher\ benefit|with\ a\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ program\ for\ team|trugo\ voucher\ benefits\ program\ for\ team|trugo\ voucher\ benefit\ plan\ for\ team|trugo\ voucher\ benefits\ plan\ for\ team|trugo\ voucher\ benefit\ program\ for\ the\ team|trugo\ voucher\ benefit\ plan\ for\ the\ team|trugo\ voucher\ benefit\ program\ for\ our\ team|trugo\ voucher\ benefit\ plan\ for\ our\ team|trugo\ voucher\ benefit\ package\ for\ team|trugo\ voucher\ benefits\ package\ for\ team|trugo\ voucher\ benefit\ programs\ for\ team|trugo\ voucher\ benefit\ plans\ for\ team|trugo\ voucher\ benefit\ for\ new\ hires|trugo\ voucher\ benefits\ for\ new\ hires|trugo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ trugo\ voucher\ benefit|quarterly\ trugo\ voucher\ benefits|quarterly\ trugo\ voucher\ benefit\ program|quarterly\ trugo\ voucher\ benefit\ plan|trugo\ vouchers\ benefit|trugo\ vouchers\ benefits|trugo\ voucher\ benefit\ monthly|trugo\ voucher\ benefits\ monthly|wellness\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\.\.\.|trugo\ voucher\ benefit\ program\ for\ all\ employees|trugo\ voucher\ benefit\ plan\ for\ all\ staff|trugo\ voucher\ benefit\ package\ for\ employees|trugo\ voucher\ benefit\ program\ for\ contractors|trugo\ voucher\ benefit\ scheme\ for\ employees|trugo\ voucher\ benefit\ for\ all\ team\ members|trugo\ voucher\ benefit\ available\ for\ employees|trugo\ voucher\ benefit\ included\ for\ staff|trugo\ voucher\ benefit\ stipend|trugo\ voucher\ benefit\ of\ \$100|trugo\ voucher\ benefits\ program\ for\ all\ employees|trugo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ trugo\ voucher\ benefit|free\ monthly\ trugo\ voucher\ benefits|monthly\ free\ trugo\ voucher\ benefit|free\ weekly\ trugo\ voucher\ benefit|free\ annual\ trugo\ voucher\ benefit|free\ quarterly\ trugo\ voucher\ benefit|weekly\ trugo\ voucher\ benefit|weekly\ trugo\ voucher\ benefits|daily\ trugo\ voucher\ benefit|daily\ trugo\ voucher\ benefits|generous\ trugo\ voucher\ benefit\ program|generous\ trugo\ voucher\ benefits\ program|generous\ trugo\ voucher\ benefit\ plan|generous\ trugo\ voucher\ benefit\ package|monthly\ trugo\ voucher\ benefit\ package|monthly\ trugo\ voucher\ benefits\ package|annual\ trugo\ voucher\ benefit\ package|quarterly\ trugo\ voucher\ benefit\ package|weekly\ trugo\ voucher\ benefit\ package|monthly\ trugo\ voucher\ stipend\ benefit|trugo\ voucher\ benefit\ entitlement|trugo\ voucher\ benefits\ entitlement|trugo\ voucher\ benefit\ offer|trugo\ voucher\ benefits\ offer|trugo\ voucher\ benefit\ perk|trugo\ voucher\ benefits\ perk|trugo\ voucher\ benefit\ available\ for\ staff|trugo\ voucher\ benefit\ \(included\)|trugo\ voucher\ benefits\ \(included\)|free\ trugo\ voucher\ benefit\ for\ staff|free\ trugo\ voucher\ benefits\ for\ staff|free\ trugo\ voucher\ benefit\ for\ employees|free\ trugo\ voucher\ benefits\ for\ employees|free\ trugo\ voucher\ benefit\ for\ team|free\ trugo\ voucher\ benefit\ for\ all\ staff|free\ trugo\ voucher\ benefit\ for\ our\ staff|free\ trugo\ voucher\ benefit\ for\ our\ team|our\ trugo\ voucher\ benefit\ program|our\ trugo\ voucher\ benefits\ program|our\ trugo\ voucher\ benefit\ plan|our\ trugo\ voucher\ benefits\ plan|our\ trugo\ voucher\ benefit\ package|our\ trugo\ voucher\ benefits\ package|your\ trugo\ voucher\ benefit\ program|your\ trugo\ voucher\ benefit\ plan|trugo\ voucher\ benefit\ for\ remote\ staff|trugo\ voucher\ benefits\ for\ remote\ staff|trugo\ voucher\ benefit\ for\ remote\ employees|trugo\ voucher\ benefits\ for\ remote\ employees|trugo\ voucher\ benefit\ for\ remote\ team|trugo\ voucher\ benefit\ for\ remote\ workers|trugo\ voucher\ benefit\ for\ remote\ team\ members|remote\ trugo\ voucher\ benefit|remote\ trugo\ voucher\ benefits|remote\ trugo\ voucher\ benefit\ program|trugo\ voucher\ benefit\ for\ hybrid\ staff|trugo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\ for\ on\-site\ staff|staff\ trugo\ voucher\ benefit|staff\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ schemes|trugo\ voucher\ benefits\ schemes|trugo\ voucher\ benefit\ of\ \$50|trugo\ voucher\ benefits\ of\ \$50|trugo\ voucher\ benefit\ of\ \$25|trugo\ voucher\ benefit\ of\ \$200|monthly\ free\ trugo\ voucher\ benefits|free\ monthly\ trugo\ voucher\ benefit\ program|with\ trugo\ voucher\ benefits|with\ the\ trugo\ voucher\ benefit|with\ the\ trugo\ voucher\ benefits|our\ trugo\ voucher\ benefit\ for\ staff|our\ trugo\ voucher\ benefits\ for\ staff|our\ trugo\ voucher\ benefit\ for\ employees|our\ trugo\ voucher\ benefit\ for\ team|your\ trugo\ voucher\ benefit\ for\ staff|trugo\ voucher\ benefits\ provided|trugo\ voucher\ benefit\ provided\ for\ staff|weekly\ trugo\ voucher\ benefit\ program|weekly\ trugo\ voucher\ benefits\ program|weekly\ trugo\ voucher\ benefit\ plan|daily\ trugo\ voucher\ benefit\ program|trugo\ voucher\ benefit\ for\ part\-timers|trugo\ voucher\ benefits\ for\ part\-timers|trugo\ voucher\ benefit\ for\ part\-time\ staff|trugo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ trugo\ voucher\ benefit|complimentary\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ for\ vendors|trugo\ voucher\ benefits\ for\ vendors|trugo\ voucher\ benefit\ onsite|trugo\ voucher\ benefits\ onsite|trugo\ voucher\ benefit\ on\-site|trugo\ voucher\ benefit\ for\ seasonal\ staff|trugo\ voucher\ benefits\ for\ seasonal\ staff|trugo\ voucher\ benefit\ for\ temporary\ staff|trugo\ voucher\ benefits\ for\ temporary\ staff|trugo\ voucher\ benefit\ for\ contract\ staff|trugo\ voucher\ benefits\ for\ contract\ staff|trugo\ voucher\ benefits\ for\ on\-site\ staff|trugo\ voucher\ benefits\ for\ on\-site\ employees|trugo\ voucher\ benefits\ for\ hybrid\ staff|trugo\ voucher\ benefits\ for\ hybrid\ employees|trugo\ voucher\ benefit\ for\ hybrid\ team|trugo\ voucher\ benefits\ for\ hybrid\ team|trugo\ voucher\ benefits\ for\ remote\ workers|trugo\ voucher\ benefit\ for\ on\-site\ team|trugo\ voucher\ benefits\ for\ on\-site\ team|trugo\ voucher\ benefit\ for\ on\-site\ workers|trugo\ voucher\ benefits\ for\ on\-site\ workers|trugo\ voucher\ benefit\ included\ for\ everyone|trugo\ voucher\ benefits\ included\ for\ everyone|trugo\ voucher\ benefit\ \(free\)|trugo\ voucher\ benefits\ \(free\)|trugo\ voucher\ benefit\ for\ seasonal\ employees|trugo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ trugo\ voucher\ benefit|temporary\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\ for\ seasonal\ workers|trugo\ voucher\ benefits\ for\ seasonal\ workers|trugo\ voucher\ benefit\ for\ contract\ workers|trugo\ voucher\ benefits\ for\ contract\ workers|trugo\ voucher\ benefit\ for\ hybrid\ workers|trugo\ voucher\ benefits\ for\ hybrid\ workers|trugo\ voucher\ benefit\ options|trugo\ voucher\ benefits\ options|trugo\ voucher\ benefit\ option|trugo\ voucher\ benefit\ for\ volunteers|trugo\ voucher\ benefits\ for\ volunteers|trugo\ voucher\ benefits\?|trugo\ voucher\ benefits:|trugo\ voucher\ benefits\.|trugo\ voucher\ benefits!|trugo\ voucher\ benefits\)|trugo\ voucher\ benefit\ included\ for\ all|employees\ trugo\ voucher\ benefit|employees\ trugo\ voucher\ benefits|a\ trugo\ voucher\ benefit\ for\ employees|a\ trugo\ voucher\ benefit\ for\ staff|the\ trugo\ voucher\ benefit\ for\ employees|the\ trugo\ voucher\ benefit\ for\ staff|trugo\ voucher\ benefit\ for\ the\ whole\ team|trugo\ voucher\ benefits\ for\ the\ whole\ team|trugo\ voucher\ benefit\ for\ everybody|trugo\ voucher\ benefits\ for\ everybody|paid\ trugo\ voucher\ benefit|paid\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ reimbursement|trugo\ voucher\ benefits\ reimbursement|trugo\ voucher\ benefit\ for\ new\ staff|trugo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ trugo\ voucher\ benefit|includes\ generous\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\ for\ new\ employees|trugo\ voucher\ benefits\ for\ new\ employees|trugo\ voucher\ benefit\ for\ all|trugo\ voucher\ benefits\ for\ all|trugo\ voucher\ benefit\ for\ the\ staff|trugo\ voucher\ benefits\ for\ the\ staff|trugo\ voucher\ benefit\ for\ the\ employees|trugo\ voucher\ benefits\ for\ the\ employees|trugo\ voucher\ benefit\ for\ people|trugo\ voucher\ benefits\ for\ people|trugo\ voucher\ benefit\ for\ the\ office|trugo\ voucher\ benefits\ for\ the\ office|offers\ trugo\ voucher\ benefit|offers\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ at\ no\ cost|trugo\ voucher\ benefits\ at\ no\ cost|trugo\ voucher\ benefit\ annually|trugo\ voucher\ benefits\ annually|trugo\ voucher\ benefit\ yearly|trugo\ voucher\ benefits\ yearly|trugo\ voucher\ benefit\ for\ staff\ members|trugo\ voucher\ benefits\ for\ staff\ members|trugo\ voucher\ benefit\ of\ \$75|trugo\ voucher\ benefit\ of\ \$150|trugo\ voucher\ benefit\ of\ \$1000|yearly\ trugo\ voucher\ benefit|yearly\ trugo\ voucher\ benefits|we\ offer\ a\ trugo\ voucher\ benefit|we\ offer\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\ applies|trugo\ voucher\ benefits\ apply|trugo\ voucher\ benefit\ eligibility|trugo\ voucher\ benefits\ eligibility|trugo\ voucher\ benefit\ for\ freelancers|trugo\ voucher\ benefits\ for\ freelancers|trugo\ voucher\ benefit\ for\ gig\ workers|trugo\ voucher\ benefit\ for\ shift\ workers|trugo\ voucher\ benefit\ for\ night\ staff|trugo\ voucher\ benefit\ for\ weekend\ staff|trugo\ voucher\ benefit\ for\ hourly\ staff|trugo\ voucher\ benefit\ for\ managers|trugo\ voucher\ benefit\ for\ directors|trugo\ voucher\ benefit\ for\ drivers|trugo\ voucher\ benefit\ for\ nurses|trugo\ voucher\ benefit\ for\ trainees|trugo\ voucher\ benefit\ for\ part\-time\ workers|trugo\ voucher\ benefits\ for\ part\-time\ workers|trugo\ voucher\ benefit\ for\ full\-time\ workers|trugo\ voucher\ benefits\ for\ full\-time\ workers|trugo\ voucher\ benefit\ for\ our\ contractors|trugo\ voucher\ benefits\ for\ our\ contractors|trugo\ voucher\ benefit\ of\ \$250|trugo\ voucher\ benefit\ of\ \$300|trugo\ voucher\ benefit\ worth\ \$100|trugo\ voucher\ benefit\ worth\ \$500|trugo\ voucher\ benefit\ up\ to\ \$100|trugo\ voucher\ benefits\ up\ to\ \$100|trugo\ voucher\ benefit\ \(monthly\)|trugo\ voucher\ benefits\ \(monthly\)|trugo\ voucher\ benefit\ \(remote\)|trugo\ voucher\ benefit\ \(for\ employees\)|trugo\ voucher\ benefit\ subsidy|trugo\ voucher\ benefit\ discount|trugo\ voucher\ benefit\ voucher|subsidized\ trugo\ voucher\ benefit|subsidized\ trugo\ voucher\ benefits|company\ trugo\ voucher\ benefit|company\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ –\ program|trugo\ voucher\ benefit\ –\ included|trugo\ voucher\ benefit!!|trugo\ voucher\ benefits!!|trugo\ voucher\ benefit!\?|trugo\ voucher\ benefit\ for\ students|trugo\ voucher\ benefits\ for\ students|trugo\ voucher\ benefit\ for\ learners|trugo\ voucher\ benefits\ for\ learners|trugo\ voucher\ benefit\ for\ pupils|trugo\ voucher\ benefit\ for\ teachers|trugo\ voucher\ benefit\ for\ parents|trugo\ voucher\ benefit\ for\ graduates|trugo\ voucher\ benefit\ for\ alumni|trugo\ voucher\ benefit\ for\ a\ student|student\ trugo\ voucher\ benefit|student\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ credit|trugo\ voucher\ benefits\ credit|trugo\ voucher\ benefit\ credits|trugo\ voucher\ benefit\ worth\ \$250|trugo\ voucher\ benefits\ worth\ \$250|trugo\ voucher\ benefit\ worth\ \$50|trugo\ voucher\ benefit\ worth\ \$200|trugo\ voucher\ benefit\ worth\ \$75|trugo\ voucher\ benefit\ worth\ \$150|trugo\ voucher\ benefit\ of\ \$500|trugo\ voucher\ benefits\ of\ \$500|trugo\ voucher\ benefit\ up\ to\ \$250|trugo\ voucher\ benefits\ up\ to\ \$250|trugo\ voucher\ benefit\ allowance|trugo\ voucher\ benefits\ allowance|trugo\ voucher\ benefit\ cashback|trugo\ voucher\ benefit\ rebate|trugo\ voucher\ benefit\ refund|trugo\ voucher\ benefit\-programs|trugo\ voucher\ benefits\-programs|trugo\ voucher\ benefit\-plans|trugo\ voucher\ benefit\-packages|trugo\ voucher\ benefit–program|trugo\ voucher\ benefit–programs|trugo\ voucher\ benefit–plan|trugo\ voucher\ benefit–plans|trugo\ voucher\ benefit–package|trugo\ voucher\ benefit–packages|trugo\ voucher\ benefits–program|trugo\ voucher\ benefits–programs|trugo\ voucher\ benefit—program|trugo\ voucher\ benefit—programs|trugo\ voucher\ benefit—plan|trugo\ voucher\ benefit—package|trugo\ voucher\ benefit\ \(staff\)|trugo\ voucher\ benefits\ \(staff\)|trugo\ voucher\ benefit\ \(employees\)|trugo\ voucher\ benefit\ \(team\)|trugo\ voucher\ benefit\ \(all\ staff\)|trugo\ voucher\ benefit\ \(everyone\)|trugo\ voucher\ benefit\ \(for\ staff\)|no\ trugo\ voucher\ benefit|no\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ policy|trugo\ voucher\ benefits\ policy|trugo\ voucher\ benefit\ policies|trugo\ voucher\ benefits–plan|trugo\ voucher\ benefits–plans|trugo\ voucher\ benefits–package|trugo\ voucher\ benefits–packages|trugo\ voucher\ benefits—program|trugo\ voucher\ benefits—programs|trugo\ voucher\ benefits—plan|trugo\ voucher\ benefits—plans|trugo\ voucher\ benefits—package|trugo\ voucher\ benefits—packages|trugo\ voucher\ benefit—plans|trugo\ voucher\ benefit—packages|trugo\ voucher\ benefit\-perk|trugo\ voucher\ benefit\-perks|trugo\ voucher\ benefits\-perk|trugo\ voucher\ benefit\-scheme|trugo\ voucher\ benefit\-schemes|trugo\ voucher\ benefit\-option|trugo\ voucher\ benefit\-options|trugo\ voucher\ benefit\-policy|trugo\ voucher\ benefit\-policies|trugo\ voucher\ benefit\-entitlement|trugo\ voucher\ benefit\-reimbursement|trugo\ voucher\ benefit\-stipend|trugo\ voucher\ benefit\-allowance|a\ trugo\ voucher\ benefit\ plan|a\ trugo\ voucher\ benefit\ plans|a\ trugo\ voucher\ benefit\ package|a\ trugo\ voucher\ benefit\ packages|a\ trugo\ voucher\ benefits\ plan|a\ trugo\ voucher\ benefits\ package|a\ trugo\ voucher\ benefit\ perk|a\ trugo\ voucher\ benefit\ scheme|a\ trugo\ voucher\ benefit\ policy|the\ trugo\ voucher\ benefit\ plan|the\ trugo\ voucher\ benefit\ package|the\ trugo\ voucher\ benefits\ plan|the\ trugo\ voucher\ benefits\ package|the\ trugo\ voucher\ benefit\ perk|the\ trugo\ voucher\ benefit\ scheme|trugo\ voucher\ benefit\ today|trugo\ voucher\ benefits\ today|trugo\ voucher\ benefit\ now|trugo\ voucher\ benefits\ now|trugo\ voucher\ benefit\ plan\ today|trugo\ voucher\ benefit\ program\ today|trugo\ voucher\ benefit\ of\ \$400|trugo\ voucher\ benefits\ of\ \$400|trugo\ voucher\ benefit\ worth\ \$400|trugo\ voucher\ benefits\ worth\ \$400|trugo\ voucher\ benefit\ up\ to\ \$400|trugo\ voucher\ benefits\ up\ to\ \$400|trugo\ voucher\ benefit\ of\ \$600|trugo\ voucher\ benefits\ of\ \$600|trugo\ voucher\ benefit\ worth\ \$600|trugo\ voucher\ benefits\ worth\ \$600|trugo\ voucher\ benefit\ up\ to\ \$600|trugo\ voucher\ benefits\ up\ to\ \$600|trugo\ voucher\ benefit\ of\ \$800|trugo\ voucher\ benefits\ of\ \$800|trugo\ voucher\ benefit\ worth\ \$800|trugo\ voucher\ benefits\ worth\ \$800|trugo\ voucher\ benefit\ up\ to\ \$800|trugo\ voucher\ benefits\ up\ to\ \$800|trugo\ voucher\ benefit\ for\ dads|trugo\ voucher\ benefits\ for\ dads|trugo\ voucher\ benefit\ for\ fathers|trugo\ voucher\ benefits\ for\ fathers|trugo\ voucher\ benefits\ for\ parents|trugo\ voucher\ benefit\ for\ crew|trugo\ voucher\ benefits\ for\ crew|trugo\ voucher\ benefit\ for\ aides|trugo\ voucher\ benefits\ for\ aides|trugo\ voucher\ benefit\ for\ temps|trugo\ voucher\ benefits\ for\ temps|trugo\ voucher\ benefit\ for\ helpers|trugo\ voucher\ benefits\ for\ helpers|trugo\ voucher\ benefit\ for\ apprentices|trugo\ voucher\ benefits\ for\ apprentices|trugo\ voucher\ benefit\ for\ applicants|trugo\ voucher\ benefits\ for\ applicants|trugo\ voucher\ benefit\ for\ candidates|trugo\ voucher\ benefits\ for\ candidates|trugo\ voucher\ benefit\ for\ executives|trugo\ voucher\ benefits\ for\ executives|trugo\ voucher\ benefit\ bonus|trugo\ voucher\ benefits\ bonus|trugo\ voucher\ benefit\ grant|trugo\ voucher\ benefits\ grant|trugo\ voucher\ benefit\ points|trugo\ voucher\ benefits\ points|trugo\ voucher\ benefit\ reward|trugo\ voucher\ benefits\ reward|trugo\ voucher\ benefit\ coverage|trugo\ voucher\ benefits\ coverage|trugo\ voucher\ benefit\ fund|trugo\ voucher\ benefits\ fund|trugo\ voucher\ benefit\ support|trugo\ voucher\ benefits\ support|additional\ trugo\ voucher\ benefit|additional\ trugo\ voucher\ benefits|extra\ trugo\ voucher\ benefit|extra\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ \$400|trugo\ voucher\ benefits\ \$400|trugo\ voucher\ benefit\ \$600|trugo\ voucher\ benefits\ \$600|trugo\ voucher\ benefit\ \$800|trugo\ voucher\ benefits\ \$800|trugo\ voucher\ benefit\ \$900|trugo\ voucher\ benefits\ \$900|trugo\ voucher\ benefit\ of\ \$900|trugo\ voucher\ benefits\ of\ \$900|trugo\ voucher\ benefit\ worth\ \$900|trugo\ voucher\ benefits\ worth\ \$900|trugo\ voucher\ benefit\ up\ to\ \$900|trugo\ voucher\ benefits\ up\ to\ \$900|trugo\ voucher\ benefit\ for\ moms|trugo\ voucher\ benefits\ for\ moms|trugo\ voucher\ benefit\ for\ mothers|trugo\ voucher\ benefits\ for\ mothers|trugo\ voucher\ benefit\ for\ kids|trugo\ voucher\ benefits\ for\ kids|trugo\ voucher\ benefit\ for\ children|trugo\ voucher\ benefits\ for\ children|trugo\ voucher\ benefit\ for\ seniors|trugo\ voucher\ benefits\ for\ seniors|trugo\ voucher\ benefit\ for\ retirees|trugo\ voucher\ benefits\ for\ retirees|trugo\ voucher\ benefit\ for\ veterans|trugo\ voucher\ benefits\ for\ veterans|trugo\ voucher\ benefit\ for\ spouses|trugo\ voucher\ benefits\ for\ spouses|trugo\ voucher\ benefit\ for\ partners|trugo\ voucher\ benefits\ for\ partners|trugo\ voucher\ benefit\ for\ families|trugo\ voucher\ benefits\ for\ families|trugo\ voucher\ benefit\ for\ dependents|trugo\ voucher\ benefits\ for\ dependents|trugo\ voucher\ benefit\ card|trugo\ voucher\ benefits\ card|trugo\ voucher\ benefit\ pass|trugo\ voucher\ benefits\ pass|trugo\ voucher\ benefit\ access|trugo\ voucher\ benefits\ access|trugo\ voucher\ benefit\ entry|trugo\ voucher\ benefits\ entry|trugo\ voucher\ benefit\ \$1000|trugo\ voucher\ benefits\ \$1000|trugo\ voucher\ benefit\ worth\ \$1000|trugo\ voucher\ benefits\ worth\ \$1000|trugo\ voucher\ benefit\ up\ to\ \$1000|trugo\ voucher\ benefits\ up\ to\ \$1000|trugo\ voucher\ benefit\ \$125|trugo\ voucher\ benefits\ \$125|trugo\ voucher\ benefit\ \$175|trugo\ voucher\ benefits\ \$175|trugo\ voucher\ benefit\ for\ grandparents|trugo\ voucher\ benefits\ for\ grandparents|trugo\ voucher\ benefit\ for\ toddlers|trugo\ voucher\ benefits\ for\ toddlers|trugo\ voucher\ benefit\ for\ infants|trugo\ voucher\ benefits\ for\ infants|trugo\ voucher\ benefit\ for\ babies|trugo\ voucher\ benefits\ for\ babies|trugo\ voucher\ benefit\ for\ teens|trugo\ voucher\ benefits\ for\ teens|trugo\ voucher\ benefit\ for\ teenagers|trugo\ voucher\ benefits\ for\ teenagers|trugo\ voucher\ benefit\ for\ adults|trugo\ voucher\ benefits\ for\ adults|trugo\ voucher\ benefit\ for\ women|trugo\ voucher\ benefits\ for\ women|trugo\ voucher\ benefit\ for\ men|trugo\ voucher\ benefits\ for\ men|trugo\ voucher\ benefit\ for\ girls|trugo\ voucher\ benefits\ for\ girls|trugo\ voucher\ benefit\ for\ boys|trugo\ voucher\ benefits\ for\ boys|trugo\ voucher\ benefit\ ticket|trugo\ voucher\ benefits\ ticket|trugo\ voucher\ benefits\ voucher|trugo\ voucher\ benefit\ membership|trugo\ voucher\ benefits\ membership|trugo\ voucher\ benefit\ subscription|trugo\ voucher\ benefits\ subscription|trugo\ voucher\ benefit\ \$1500|trugo\ voucher\ benefits\ \$1500|trugo\ voucher\ benefit\ worth\ \$1500|trugo\ voucher\ benefits\ worth\ \$1500|trugo\ voucher\ benefit\ up\ to\ \$1500|trugo\ voucher\ benefits\ up\ to\ \$1500|trugo\ voucher\ benefit\ \$225|trugo\ voucher\ benefits\ \$225|trugo\ voucher\ benefit\ \$275|trugo\ voucher\ benefits\ \$275|trugo\ voucher\ benefit\ is\ included|trugo\ voucher\ benefits\ are\ included|trugo\ voucher\ benefit\ is\ provided|trugo\ voucher\ benefits\ are\ provided|trugo\ voucher\ benefit\ \-\ included|trugo\ voucher\ benefits\ \-\ included|trugo\ voucher\ benefit\ \-\ provided|trugo\ voucher\ benefits\ \-\ provided|a\ monthly\ trugo\ voucher\ benefit|a\ monthly\ trugo\ voucher\ benefits|the\ monthly\ trugo\ voucher\ benefit|trugo\ voucher\ benefit\ per\ month|trugo\ voucher\ benefits\ per\ month|trugo\ voucher\ benefit\ per\ year|trugo\ voucher\ benefits\ per\ year|trugo\ voucher\ benefit\ \(worth\ \$100\)|trugo\ voucher\ benefits\ \(worth\ \$100\)|trugo\ voucher\ benefit\ \&\ more|trugo\ voucher\ benefits\ \&\ more|trugo\ voucher\ benefit\ from\ day\ one|trugo\ voucher\ benefits\ from\ day\ one|trugo\ voucher\ benefit\ for\ every\ employee|trugo\ voucher\ benefits\ for\ every\ employee|trugo\ voucher\ benefit\ for\ each\ employee|trugo\ voucher\ benefits\ for\ each\ employee|trugo\ voucher\ benefit\ for\ every\ worker|trugo\ voucher\ benefits\ for\ every\ worker|trugo\ voucher\ benefit\ for\ each\ worker|trugo\ voucher\ benefits\ for\ each\ worker|trugo\ voucher\ benefit\ for\ employee|trugo\ voucher\ benefits\ for\ employee|trugo\ voucher\ benefit\ for\ worker|trugo\ voucher\ benefits\ for\ worker|trugo\ voucher\ benefit\ for\ all\ the\ staff|trugo\ voucher\ benefits\ for\ all\ the\ staff|trugo\ voucher\ benefit\ for\ all\ the\ employees|trugo\ voucher\ benefits\ for\ all\ the\ employees|trugo\ voucher\ benefit\ perks|trugo\ voucher\ benefits\ perks|trugo\ voucher\ benefit\ weekly|trugo\ voucher\ benefits\ weekly|trugo\ voucher\ benefit\ \$700|trugo\ voucher\ benefits\ \$700|trugo\ voucher\ benefit\ \$500|trugo\ voucher\ benefits\ \$500|trugo\ voucher\ benefit\ worth\ \$950|trugo\ voucher\ benefits\ worth\ \$950|trugo\ voucher\ benefit\ worth\ \$700|trugo\ voucher\ benefits\ worth\ \$700|trugo\ voucher\ benefit\ up\ to\ \$700|trugo\ voucher\ benefits\ up\ to\ \$700|trugo\ voucher\ benefit\ for\ sons|trugo\ voucher\ benefits\ for\ sons|trugo\ voucher\ benefit\ for\ daughters|trugo\ voucher\ benefits\ for\ daughters|trugo\ voucher\ benefit\ for\ siblings|trugo\ voucher\ benefits\ for\ siblings|trugo\ voucher\ benefit\ for\ brothers|trugo\ voucher\ benefits\ for\ brothers|trugo\ voucher\ benefit\ for\ sisters|trugo\ voucher\ benefits\ for\ sisters|trugo\ voucher\ benefit\ for\ husbands|trugo\ voucher\ benefits\ for\ husbands|trugo\ voucher\ benefit\ for\ wives|trugo\ voucher\ benefits\ for\ wives|trugo\ voucher\ benefit\ for\ grandchildren|trugo\ voucher\ benefits\ for\ grandchildren|trugo\ voucher\ benefit\ for\ nieces|trugo\ voucher\ benefits\ for\ nieces|trugo\ voucher\ benefit\ for\ nephews|trugo\ voucher\ benefits\ for\ nephews|trugo\ voucher\ benefit\ for\ uncles|trugo\ voucher\ benefits\ for\ uncles|trugo\ voucher\ benefit\ for\ aunts|trugo\ voucher\ benefits\ for\ aunts|trugo\ voucher\ benefit\ for\ cousins|trugo\ voucher\ benefits\ for\ cousins|trugo\ voucher\ benefit\ wallet|trugo\ voucher\ benefits\ wallet|trugo\ voucher\ benefit\ gift|trugo\ voucher\ benefits\ gift|trugo\ voucher\ benefit\ coupon|trugo\ voucher\ benefits\ coupon|trugo\ voucher\ benefit\ deal|trugo\ voucher\ benefits\ deal|trugo\ voucher\ benefit\ credit\ card|trugo\ voucher\ benefits\ credit\ card|trugo\ voucher\ benefit\ gift\ card|trugo\ voucher\ benefits\ gift\ card|trugo\ voucher\ benefit\ \$2000|trugo\ voucher\ benefits\ \$2000|trugo\ voucher\ benefit\ worth\ \$2000|trugo\ voucher\ benefits\ worth\ \$2000|trugo\ voucher\ benefit\ up\ to\ \$2000|trugo\ voucher\ benefits\ up\ to\ \$2000|trugo\ voucher\ benefit\ \$325|trugo\ voucher\ benefits\ \$325|trugo\ voucher\ benefit\ \$375|trugo\ voucher\ benefits\ \$375|trugo\ voucher\ benefit…|trugo\ voucher\ benefits…|trugo\ voucher\ benefit\ …|trugo\ voucher\ benefits\ …|trugo\ voucher\ benefit\-|trugo\ voucher\ benefits\-|trugo\ voucher\ benefit\ \-|trugo\ voucher\ benefits\ \-|trugo\ voucher\ benefit–|trugo\ voucher\ benefits–|trugo\ voucher\ benefit—|trugo\ voucher\ benefits—|trugo\ voucher\ benefit\ wallet\ for\ employees|trugo\ voucher\ benefits\ wallet\ for\ employees|trugo\ voucher\ benefit\ wallet\ for\ staff|trugo\ voucher\ benefits\ wallet\ for\ staff|trugo\ voucher\ benefit\ for\ in\-laws|trugo\ voucher\ benefits\ for\ in\-laws|trugo\ voucher\ benefit\ for\ stepchildren|trugo\ voucher\ benefits\ for\ stepchildren|trugo\ voucher\ benefit\ for\ stepkids|trugo\ voucher\ benefits\ for\ stepkids|trugo\ voucher\ benefit\ for\ foster\ children|trugo\ voucher\ benefits\ for\ foster\ children|trugo\ voucher\ benefit\ for\ adopted\ children|trugo\ voucher\ benefits\ for\ adopted\ children|trugo\ voucher\ benefit\ for\ godchildren|trugo\ voucher\ benefits\ for\ godchildren|trugo\ voucher\ benefit\ for\ grandsons|trugo\ voucher\ benefits\ for\ grandsons|trugo\ voucher\ benefit\ for\ granddaughters|trugo\ voucher\ benefits\ for\ granddaughters|trugo\ voucher\ benefit\ for\ great\-grandchildren|trugo\ voucher\ benefits\ for\ great\-grandchildren|trugo\ voucher\ benefit\ for\ parents\-in\-law|trugo\ voucher\ benefits\ for\ parents\-in\-law|trugo\ voucher\ benefit\ for\ mothers\-in\-law|trugo\ voucher\ benefits\ for\ mothers\-in\-law|trugo\ voucher\ benefit\ for\ fathers\-in\-law|trugo\ voucher\ benefits\ for\ fathers\-in\-law|trugo\ voucher\ benefit\ for\ sisters\-in\-law|trugo\ voucher\ benefits\ for\ sisters\-in\-law|trugo\ voucher\ benefit\ for\ brothers\-in\-law|trugo\ voucher\ benefits\ for\ brothers\-in\-law|trugo\ voucher\ benefit\ check|trugo\ voucher\ benefits\ check|trugo\ voucher\ benefit\ payout|trugo\ voucher\ benefits\ payout|trugo\ voucher\ benefit\ app|trugo\ voucher\ benefits\ app|trugo\ voucher\ benefit\ portal|trugo\ voucher\ benefits\ portal|trugo\ voucher\ benefit\ account|trugo\ voucher\ benefits\ account|trugo\ voucher\ benefit\ balance|trugo\ voucher\ benefits\ balance|trugo\ voucher\ benefit\ \$2500|trugo\ voucher\ benefits\ \$2500|trugo\ voucher\ benefit\ worth\ \$2500|trugo\ voucher\ benefits\ worth\ \$2500|trugo\ voucher\ benefit\ up\ to\ \$2500|trugo\ voucher\ benefits\ up\ to\ \$2500|trugo\ voucher\ benefit\ \$100|trugo\ voucher\ benefits\ \$100|trugo\ voucher\ benefit\ \$425|trugo\ voucher\ benefits\ \$425|trugo\ voucher\ benefit\ \$475|trugo\ voucher\ benefits\ \$475|trugo\ voucher\ benefit\ each\ month|trugo\ voucher\ benefits\ each\ month|trugo\ voucher\ benefit\ every\ month|trugo\ voucher\ benefits\ every\ month|trugo\ voucher\ benefit\ each\ year|trugo\ voucher\ benefits\ each\ year|trugo\ voucher\ benefit\ every\ year|trugo\ voucher\ benefits\ every\ year|trugo\ voucher\ benefit\ each\ week|trugo\ voucher\ benefits\ each\ week|trugo\ voucher\ benefit\ every\ week|trugo\ voucher\ benefits\ every\ week|trugo\ voucher\ benefit\ each\ day|trugo\ voucher\ benefits\ each\ day|trugo\ voucher\ benefit\ every\ day|trugo\ voucher\ benefits\ every\ day|trugo\ voucher\ benefit\ per\ week|trugo\ voucher\ benefits\ per\ week|trugo\ voucher\ benefit\ per\ day|trugo\ voucher\ benefits\ per\ day|trugo\ voucher\ benefit;|trugo\ voucher\ benefits;|trugo\ voucher\ benefit,|trugo\ voucher\ benefits,|trugo\ voucher\ benefit\ check\ for\ employees|trugo\ voucher\ benefits\ check\ for\ employees|trugo\ voucher\ benefit\ account\ for\ staff|trugo\ voucher\ benefits\ account\ for\ staff|free\ trugo\ voucher\ benefits\ for\ all\ staff|free\ trugo\ voucher\ benefit\ for\ all\ employees|free\ trugo\ voucher\ benefits\ for\ all\ employees|free\ trugo\ voucher\ benefits\ for\ team|free\ trugo\ voucher\ benefit\ for\ volunteers|free\ trugo\ voucher\ benefits\ for\ volunteers|free\ trugo\ voucher\ benefit\ for\ workers|free\ trugo\ voucher\ benefits\ for\ workers|free\ trugo\ voucher\ benefit\ for\ everyone|free\ trugo\ voucher\ benefits\ for\ everyone|free\ trugo\ voucher\ benefit\ for\ team\ members|free\ trugo\ voucher\ benefits\ for\ team\ members|free\ trugo\ voucher\ benefit\ for\ colleagues|free\ trugo\ voucher\ benefits\ for\ colleagues|includes\ trugo\ voucher\ benefit\ for\ staff|includes\ trugo\ voucher\ benefits\ for\ staff|includes\ trugo\ voucher\ benefit\ for\ employees|includes\ trugo\ voucher\ benefits\ for\ employees|includes\ trugo\ voucher\ benefit\ for\ all\ staff|includes\ trugo\ voucher\ benefits\ for\ all\ staff|includes\ trugo\ voucher\ benefit\ for\ all\ employees|includes\ trugo\ voucher\ benefits\ for\ all\ employees|includes\ trugo\ voucher\ benefit\ for\ team|includes\ trugo\ voucher\ benefits\ for\ team|includes\ trugo\ voucher\ benefit\ for\ volunteers|includes\ trugo\ voucher\ benefits\ for\ volunteers|includes\ trugo\ voucher\ benefit\ for\ workers|includes\ trugo\ voucher\ benefits\ for\ workers|includes\ trugo\ voucher\ benefit\ for\ everyone|includes\ trugo\ voucher\ benefits\ for\ everyone|includes\ trugo\ voucher\ benefit\ for\ team\ members|includes\ trugo\ voucher\ benefits\ for\ team\ members|includes\ trugo\ voucher\ benefit\ for\ colleagues|includes\ trugo\ voucher\ benefits\ for\ colleagues|with\ trugo\ voucher\ benefit\ for\ staff|with\ trugo\ voucher\ benefits\ for\ staff|with\ trugo\ voucher\ benefit\ for\ employees|with\ trugo\ voucher\ benefits\ for\ employees|with\ trugo\ voucher\ benefit\ for\ all\ staff|with\ trugo\ voucher\ benefits\ for\ all\ staff|with\ trugo\ voucher\ benefit\ for\ all\ employees|with\ trugo\ voucher\ benefits\ for\ all\ employees|with\ trugo\ voucher\ benefit\ for\ team|with\ trugo\ voucher\ benefits\ for\ team|with\ trugo\ voucher\ benefit\ for\ volunteers|with\ trugo\ voucher\ benefits\ for\ volunteers|with\ trugo\ voucher\ benefit\ for\ workers|with\ trugo\ voucher\ benefits\ for\ workers|with\ trugo\ voucher\ benefit\ for\ everyone|with\ trugo\ voucher\ benefits\ for\ everyone|with\ trugo\ voucher\ benefit\ for\ team\ members|with\ trugo\ voucher\ benefits\ for\ team\ members|with\ trugo\ voucher\ benefit\ for\ colleagues|with\ trugo\ voucher\ benefits\ for\ colleagues|our\ trugo\ voucher\ benefits\ for\ employees|our\ trugo\ voucher\ benefit\ for\ all\ staff|our\ trugo\ voucher\ benefits\ for\ all\ staff|our\ trugo\ voucher\ benefit\ for\ all\ employees|our\ trugo\ voucher\ benefits\ for\ all\ employees|our\ trugo\ voucher\ benefits\ for\ team|our\ trugo\ voucher\ benefit\ for\ volunteers|our\ trugo\ voucher\ benefits\ for\ volunteers|our\ trugo\ voucher\ benefit\ for\ workers|our\ trugo\ voucher\ benefits\ for\ workers|our\ trugo\ voucher\ benefit\ for\ everyone|our\ trugo\ voucher\ benefits\ for\ everyone|our\ trugo\ voucher\ benefit\ for\ team\ members|our\ trugo\ voucher\ benefits\ for\ team\ members|our\ trugo\ voucher\ benefit\ for\ colleagues|our\ trugo\ voucher\ benefits\ for\ colleagues|your\ trugo\ voucher\ benefits\ for\ staff|your\ trugo\ voucher\ benefit\ for\ employees|your\ trugo\ voucher\ benefits\ for\ employees|your\ trugo\ voucher\ benefit\ for\ all\ staff|your\ trugo\ voucher\ benefits\ for\ all\ staff|your\ trugo\ voucher\ benefit\ for\ all\ employees|your\ trugo\ voucher\ benefits\ for\ all\ employees|your\ trugo\ voucher\ benefit\ for\ team|your\ trugo\ voucher\ benefits\ for\ team|your\ trugo\ voucher\ benefit\ for\ volunteers|your\ trugo\ voucher\ benefits\ for\ volunteers|your\ trugo\ voucher\ benefit\ for\ workers|your\ trugo\ voucher\ benefits\ for\ workers|your\ trugo\ voucher\ benefit\ for\ everyone|your\ trugo\ voucher\ benefits\ for\ everyone|your\ trugo\ voucher\ benefit\ for\ team\ members|your\ trugo\ voucher\ benefits\ for\ team\ members|your\ trugo\ voucher\ benefit\ for\ colleagues|your\ trugo\ voucher\ benefits\ for\ colleagues|trugo\ voucher\ benefit\ for\ widows|trugo\ voucher\ benefits\ for\ widows|trugo\ voucher\ benefit\ for\ widowers|trugo\ voucher\ benefits\ for\ widowers|trugo\ voucher\ benefit\ for\ orphans|trugo\ voucher\ benefits\ for\ orphans|trugo\ voucher\ benefit\ for\ foster\ parents|trugo\ voucher\ benefits\ for\ foster\ parents|trugo\ voucher\ benefit\ for\ single\ parents|trugo\ voucher\ benefits\ for\ single\ parents|trugo\ voucher\ benefit\ for\ new\ parents|trugo\ voucher\ benefits\ for\ new\ parents|trugo\ voucher\ benefit\ for\ expecting\ mothers|trugo\ voucher\ benefits\ for\ expecting\ mothers|trugo\ voucher\ benefit\ for\ pregnant\ women|trugo\ voucher\ benefits\ for\ pregnant\ women|trugo\ voucher\ benefit\ helpline|trugo\ voucher\ benefits\ helpline|trugo\ voucher\ benefit\ hotline|trugo\ voucher\ benefits\ hotline|trugo\ voucher\ benefit\ center|trugo\ voucher\ benefits\ center|trugo\ voucher\ benefit\ centre|trugo\ voucher\ benefits\ centre|trugo\ voucher\ benefit\ office|trugo\ voucher\ benefits\ office|trugo\ voucher\ benefit\ desk|trugo\ voucher\ benefits\ desk|trugo\ voucher\ benefit\ line|trugo\ voucher\ benefits\ line|trugo\ voucher\ benefit\ \$3000|trugo\ voucher\ benefits\ \$3000|trugo\ voucher\ benefit\ worth\ \$3000|trugo\ voucher\ benefits\ worth\ \$3000|trugo\ voucher\ benefit\ up\ to\ \$3000|trugo\ voucher\ benefits\ up\ to\ \$3000|trugo\ voucher\ benefit\ \$525|trugo\ voucher\ benefits\ \$525|trugo\ voucher\ benefit\ \$575|trugo\ voucher\ benefits\ \$575|trugo\ voucher\ benefit\ twice\ a\ month|trugo\ voucher\ benefits\ twice\ a\ month|trugo\ voucher\ benefit\ twice\ a\ year|trugo\ voucher\ benefits\ twice\ a\ year|trugo\ voucher\ benefit\ once\ a\ month|trugo\ voucher\ benefits\ once\ a\ month|trugo\ voucher\ benefit\ once\ a\ year|trugo\ voucher\ benefits\ once\ a\ year|trugo\ voucher\ benefit\.\.|trugo\ voucher\ benefits\.\.|free\ trugo\-voucher\ benefit|free\ trugo\-voucher\ benefits|includes\ trugo\-voucher\ benefit|includes\ trugo\-voucher\ benefits|with\ trugo\-voucher\ benefit|with\ trugo\-voucher\ benefits|our\ trugo\-voucher\ benefit|our\ trugo\-voucher\ benefits|your\ trugo\-voucher\ benefit|your\ trugo\-voucher\ benefits|a\ trugo\-voucher\ benefits|the\ trugo\-voucher\ benefit|monthly\ trugo\-voucher\ benefit|monthly\ trugo\-voucher\ benefits|annual\ trugo\-voucher\ benefit|annual\ trugo\-voucher\ benefits|generous\ trugo\-voucher\ benefit|generous\ trugo\-voucher\ benefits|paid\ trugo\-voucher\ benefit|paid\ trugo\-voucher\ benefits|trugo\-voucher\ benefits\ for\ employees|trugo\-voucher\ benefits\ for\ all\ staff|trugo\-voucher\ benefits\ for\ all\ employees|trugo\-voucher\ benefits\ for\ team|trugo\-voucher\ benefit\ for\ volunteers|trugo\-voucher\ benefits\ for\ volunteers|trugo\-voucher\ benefit\ for\ workers|trugo\-voucher\ benefits\ for\ workers|trugo\-voucher\ benefit\ for\ everyone|trugo\-voucher\ benefits\ for\ everyone|trugo\-voucher\ benefit\ for\ team\ members|trugo\-voucher\ benefits\ for\ team\ members|trugo\-voucher\ benefit\ for\ colleagues|trugo\-voucher\ benefits\ for\ colleagues|trugo\-voucher\ benefit\ for\ contractors|trugo\-voucher\ benefits\ for\ contractors|trugo\-voucher\ benefit\ for\ interns|trugo\-voucher\ benefits\ for\ interns|trugo\-voucher\ benefit\ package|trugo\-voucher\ benefits\ package|trugo\-voucher\ benefit\ scheme|trugo\-voucher\ benefits\ scheme|trugo\-voucher\ benefit\ policy|trugo\-voucher\ benefits\ policy|trugo\-voucher\ benefit\ perk|trugo\-voucher\ benefits\ perk|trugo\-voucher\ benefit\ options|trugo\-voucher\ benefits\ options|trugo\ voucher\ benefit\ \$3500|trugo\ voucher\ benefits\ \$3500|trugo\ voucher\ benefit\ worth\ \$3500|trugo\ voucher\ benefits\ worth\ \$3500|trugo\ voucher\ benefit\ up\ to\ \$3500|trugo\ voucher\ benefits\ up\ to\ \$3500|trugo\ voucher\ benefit\ \$625|trugo\ voucher\ benefits\ \$625|trugo\ voucher\ benefit\ \$675|trugo\ voucher\ benefits\ \$675|trugo\ voucher\ benefit\ for\ stepparents|trugo\ voucher\ benefits\ for\ stepparents|trugo\ voucher\ benefit\ for\ stepmothers|trugo\ voucher\ benefits\ for\ stepmothers|trugo\ voucher\ benefit\ for\ stepfathers|trugo\ voucher\ benefits\ for\ stepfathers|trugo\ voucher\ benefit\ for\ godparents|trugo\ voucher\ benefits\ for\ godparents|trugo\ voucher\ benefit\ for\ godmothers|trugo\ voucher\ benefits\ for\ godmothers|trugo\ voucher\ benefit\ for\ godfathers|trugo\ voucher\ benefits\ for\ godfathers|trugo\ voucher\ benefit\ for\ boyfriends|trugo\ voucher\ benefits\ for\ boyfriends|trugo\ voucher\ benefit\ for\ girlfriends|trugo\ voucher\ benefits\ for\ girlfriends|trugo\ voucher\ benefit\ marketplace|trugo\ voucher\ benefits\ marketplace|trugo\ voucher\ benefit\ store|trugo\ voucher\ benefits\ store|trugo\ voucher\ benefit\ shop|trugo\ voucher\ benefits\ shop|trugo\ voucher\ benefit\ catalog|trugo\ voucher\ benefits\ catalog|trugo\ voucher\ benefit\ catalogue|trugo\ voucher\ benefits\ catalogue|trugo\ voucher\ benefit\ directory|trugo\ voucher\ benefits\ directory|trugo\ voucher\ benefit\ guide|trugo\ voucher\ benefits\ guide|trugo\ voucher\ benefit\ handbook|trugo\ voucher\ benefits\ handbook|trugo\ voucher\ benefit\ every\ other\ month|trugo\ voucher\ benefits\ every\ other\ month|trugo\ voucher\ benefit\ every\ other\ year|trugo\ voucher\ benefits\ every\ other\ year|trugo\ voucher\ benefit\ every\ other\ week|trugo\ voucher\ benefits\ every\ other\ week|trugo\ voucher\ benefit\ twice\ weekly|trugo\ voucher\ benefits\ twice\ weekly|trugo\ voucher\ benefit\ twice\ monthly|trugo\ voucher\ benefits\ twice\ monthly|trugo\ voucher\ benefit\ twice\ yearly|trugo\ voucher\ benefits\ twice\ yearly|trugo\ voucher\ benefit\ once\ weekly|trugo\ voucher\ benefits\ once\ weekly|trugo\ voucher\ benefits\.\.\.|"trugo\ voucher\ benefit"|"trugo\ voucher\ benefits"|'trugo\ voucher\ benefit'|'trugo\ voucher\ benefits'|“trugo\ voucher\ benefit”|“trugo\ voucher\ benefits”|‘trugo\ voucher\ benefit’|‘trugo\ voucher\ benefits’|\[trugo\ voucher\ benefit\]|\[trugo\ voucher\ benefits\]|\{trugo\ voucher\ benefit\}|\{trugo\ voucher\ benefits\}|«trugo\ voucher\ benefit»|«trugo\ voucher\ benefits»|\(trugo\ voucher\ benefit|\(trugo\ voucher\ benefits|\[trugo\ voucher\ benefit|\[trugo\ voucher\ benefits|trugo​\ voucher\ benefit|trugo​\ voucher\ benefits|trugo\ voucher\ bene​fit|trugo\ voucher\ bene​fits|trugo‌\ voucher\ benefit|trugo‌\ voucher\ benefits|trugo\ voucher\ bene‌fit|trugo\ voucher\ bene‌fits|trugo‍\ voucher\ benefit|trugo‍\ voucher\ benefits|trugo\ voucher\ bene‍fit|trugo\ voucher\ bene‍fits|trugo­\ voucher\ benefit|trugo­\ voucher\ benefits|trugo\ voucher\ bene­fit|trugo\ voucher\ bene­fits|trugo⁠\ voucher\ benefit|trugo⁠\ voucher\ benefits|trugo\ voucher\ bene⁠fit|trugo\ voucher\ bene⁠fits|trugo﻿\ voucher\ benefit|trugo﻿\ voucher\ benefits|trugo\ voucher\ bene﻿fit|trugo\ voucher\ bene﻿fits|trugo\ voucher\ benefit\ \&\ perks|trugo\ voucher\ benefits\ \&\ perks|trugo\ voucher\ benefit\ \+\ perks|trugo\ voucher\ benefits\ \+\ perks|trugo\ voucher\ benefit\ \&\ benefits|trugo\ voucher\ benefits\ \&\ benefits|trugo\ voucher\ benefit\ \+\ benefits|trugo\ voucher\ benefits\ \+\ benefits|trugo\ voucher\ benefit\ \&\ extras|trugo\ voucher\ benefits\ \&\ extras|trugo\ voucher\ benefit\ \+\ extras|trugo\ voucher\ benefits\ \+\ extras|plus\ trugo\ voucher\ benefit|plus\ trugo\ voucher\ benefits|plus\ trugo\ voucher\ benefit\ program|plus\ trugo\ voucher\ benefits\ program|also\ trugo\ voucher\ benefit|also\ trugo\ voucher\ benefits|also\ trugo\ voucher\ benefit\ program|also\ trugo\ voucher\ benefits\ program|our\ trugo\ voucher\ benefit\ scheme|our\ trugo\ voucher\ benefits\ scheme|our\ trugo\ voucher\ benefit\ perk|our\ trugo\ voucher\ benefits\ perk|your\ trugo\ voucher\ benefits\ program|your\ trugo\ voucher\ benefits\ plan|your\ trugo\ voucher\ benefit\ package|your\ trugo\ voucher\ benefits\ package|your\ trugo\ voucher\ benefit\ scheme|your\ trugo\ voucher\ benefits\ scheme|your\ trugo\ voucher\ benefit\ perk|your\ trugo\ voucher\ benefits\ perk|the\ trugo\ voucher\ benefits\ program|the\ trugo\ voucher\ benefits\ scheme|the\ trugo\ voucher\ benefits\ perk|a\ trugo\ voucher\ benefits\ scheme|a\ trugo\ voucher\ benefits\ perk|free\ trugo\ voucher\ benefit\ package|free\ trugo\ voucher\ benefits\ package|free\ trugo\ voucher\ benefit\ scheme|free\ trugo\ voucher\ benefits\ scheme|free\ trugo\ voucher\ benefit\ perk|free\ trugo\ voucher\ benefits\ perk|staff\ trugo\ voucher\ benefits\ program|staff\ trugo\ voucher\ benefit\ plan|staff\ trugo\ voucher\ benefits\ plan|staff\ trugo\ voucher\ benefit\ package|staff\ trugo\ voucher\ benefits\ package|staff\ trugo\ voucher\ benefit\ scheme|staff\ trugo\ voucher\ benefits\ scheme|staff\ trugo\ voucher\ benefit\ perk|staff\ trugo\ voucher\ benefits\ perk|employee\ trugo\ voucher\ benefits\ plan|employee\ trugo\ voucher\ benefit\ package|employee\ trugo\ voucher\ benefits\ package|employee\ trugo\ voucher\ benefit\ scheme|employee\ trugo\ voucher\ benefits\ scheme|employee\ trugo\ voucher\ benefit\ perk|employee\ trugo\ voucher\ benefits\ perk|monthly\ trugo\ voucher\ benefit\ scheme|monthly\ trugo\ voucher\ benefits\ scheme|monthly\ trugo\ voucher\ benefit\ perk|monthly\ trugo\ voucher\ benefits\ perk|annual\ trugo\ voucher\ benefits\ program|annual\ trugo\ voucher\ benefits\ plan|annual\ trugo\ voucher\ benefits\ package|annual\ trugo\ voucher\ benefit\ scheme|annual\ trugo\ voucher\ benefits\ scheme|annual\ trugo\ voucher\ benefit\ perk|annual\ trugo\ voucher\ benefits\ perk|generous\ trugo\ voucher\ benefits\ plan|generous\ trugo\ voucher\ benefits\ package|generous\ trugo\ voucher\ benefit\ scheme|generous\ trugo\ voucher\ benefits\ scheme|generous\ trugo\ voucher\ benefit\ perk|generous\ trugo\ voucher\ benefits\ perk|paid\ trugo\ voucher\ benefit\ program|paid\ trugo\ voucher\ benefits\ program|paid\ trugo\ voucher\ benefit\ plan|paid\ trugo\ voucher\ benefits\ plan|paid\ trugo\ voucher\ benefit\ package|paid\ trugo\ voucher\ benefits\ package|paid\ trugo\ voucher\ benefit\ scheme|paid\ trugo\ voucher\ benefits\ scheme|paid\ trugo\ voucher\ benefit\ perk|paid\ trugo\ voucher\ benefits\ perk|includes\ trugo\ voucher\ benefits\ program|includes\ trugo\ voucher\ benefit\ plan|includes\ trugo\ voucher\ benefits\ plan|includes\ trugo\ voucher\ benefit\ package|includes\ trugo\ voucher\ benefits\ package|includes\ trugo\ voucher\ benefit\ scheme|includes\ trugo\ voucher\ benefits\ scheme|includes\ trugo\ voucher\ benefit\ perk|includes\ trugo\ voucher\ benefits\ perk|with\ trugo\ voucher\ benefit\ program|with\ trugo\ voucher\ benefits\ program|with\ trugo\ voucher\ benefit\ plan|with\ trugo\ voucher\ benefits\ plan|with\ trugo\ voucher\ benefit\ package|with\ trugo\ voucher\ benefits\ package|with\ trugo\ voucher\ benefit\ scheme|with\ trugo\ voucher\ benefits\ scheme|with\ trugo\ voucher\ benefit\ perk|with\ trugo\ voucher\ benefits\ perk|trugo\ voucher\ benefit\ for\ fiances|trugo\ voucher\ benefits\ for\ fiances|trugo\ voucher\ benefit\ for\ fiancees|trugo\ voucher\ benefits\ for\ fiancees|trugo\ voucher\ benefit\ for\ roommates|trugo\ voucher\ benefits\ for\ roommates|trugo\ voucher\ benefit\ for\ housemates|trugo\ voucher\ benefits\ for\ housemates|trugo\ voucher\ benefit\ for\ neighbors|trugo\ voucher\ benefits\ for\ neighbors|trugo\ voucher\ benefit\ for\ neighbours|trugo\ voucher\ benefits\ for\ neighbours|trugo\ voucher\ benefit\ for\ guests|trugo\ voucher\ benefits\ for\ guests|trugo\ voucher\ benefit\ for\ visitors|trugo\ voucher\ benefits\ for\ visitors|trugo\ voucher\ benefit\ lounge|trugo\ voucher\ benefits\ lounge|trugo\ voucher\ benefit\ room|trugo\ voucher\ benefits\ room|trugo\ voucher\ benefit\ space|trugo\ voucher\ benefits\ space|trugo\ voucher\ benefit\ area|trugo\ voucher\ benefits\ area|trugo\ voucher\ benefit\ zone|trugo\ voucher\ benefits\ zone|trugo\ voucher\ benefit\ corner|trugo\ voucher\ benefits\ corner|trugo\ voucher\ benefit\ hub|trugo\ voucher\ benefits\ hub|trugo\ voucher\ benefit\ club|trugo\ voucher\ benefits\ club|trugo\ voucher\ benefit\ \$4000|trugo\ voucher\ benefits\ \$4000|trugo\ voucher\ benefit\ worth\ \$4000|trugo\ voucher\ benefits\ worth\ \$4000|trugo\ voucher\ benefit\ up\ to\ \$4000|trugo\ voucher\ benefits\ up\ to\ \$4000|trugo\ voucher\ benefit\ \$725|trugo\ voucher\ benefits\ \$725|trugo\ voucher\ benefit\ \$775|trugo\ voucher\ benefits\ \$775|trugo\ voucher\ benefit\ every\ fortnight|trugo\ voucher\ benefits\ every\ fortnight|trugo\ voucher\ benefit\ fortnightly|trugo\ voucher\ benefits\ fortnightly|trugo\ voucher\ benefit\ biweekly|trugo\ voucher\ benefits\ biweekly|trugo\ voucher\ benefit\ every\ two\ weeks|trugo\ voucher\ benefits\ every\ two\ weeks|trugo\ voucher\ benefit\ every\ two\ months|trugo\ voucher\ benefits\ every\ two\ months|trugo\ voucher\ benefit\~|trugo\ voucher\ benefits\~|trugo\ voucher\ benefit\*|trugo\ voucher\ benefits\*|trugo\ voucher\ benefit\ for\ landlords|trugo\ voucher\ benefits\ for\ landlords|trugo\ voucher\ benefit\ for\ landladies|trugo\ voucher\ benefits\ for\ landladies|trugo\ voucher\ benefit\ for\ tenants|trugo\ voucher\ benefits\ for\ tenants|trugo\ voucher\ benefit\ for\ renters|trugo\ voucher\ benefits\ for\ renters|trugo\ voucher\ benefit\ for\ homeowners|trugo\ voucher\ benefits\ for\ homeowners|trugo\ voucher\ benefit\ for\ residents|trugo\ voucher\ benefits\ for\ residents|trugo\ voucher\ benefit\ for\ occupants|trugo\ voucher\ benefits\ for\ occupants|trugo\ voucher\ benefit\ for\ dwellers|trugo\ voucher\ benefits\ for\ dwellers|trugo\ voucher\ benefit\ for\ lodgers|trugo\ voucher\ benefits\ for\ lodgers|trugo\ voucher\ benefit\ for\ boarders|trugo\ voucher\ benefits\ for\ boarders|trugo\ voucher\ benefit\ arena|trugo\ voucher\ benefits\ arena|trugo\ voucher\ benefit\ stadium|trugo\ voucher\ benefits\ stadium|trugo\ voucher\ benefit\ venue|trugo\ voucher\ benefits\ venue|trugo\ voucher\ benefit\ campus|trugo\ voucher\ benefits\ campus|trugo\ voucher\ benefit\ facility|trugo\ voucher\ benefits\ facility|trugo\ voucher\ benefit\ complex|trugo\ voucher\ benefits\ complex|trugo\ voucher\ benefit\ pavilion|trugo\ voucher\ benefits\ pavilion|trugo\ voucher\ benefit\ terrace|trugo\ voucher\ benefits\ terrace|trugo\ voucher\ benefit\ balcony|trugo\ voucher\ benefits\ balcony|trugo\ voucher\ benefit\ deck|trugo\ voucher\ benefits\ deck|trugo\ voucher\ benefit\ patio|trugo\ voucher\ benefits\ patio|trugo\ voucher\ benefit\ \$4500|trugo\ voucher\ benefits\ \$4500|trugo\ voucher\ benefit\ worth\ \$4500|trugo\ voucher\ benefits\ worth\ \$4500|trugo\ voucher\ benefit\ up\ to\ \$4500|trugo\ voucher\ benefits\ up\ to\ \$4500|trugo\ voucher\ benefit\ \$825|trugo\ voucher\ benefits\ \$825|trugo\ voucher\ benefit\ \$875|trugo\ voucher\ benefits\ \$875|trugo\ voucher\ benefit\ each\ quarter|trugo\ voucher\ benefits\ each\ quarter|trugo\ voucher\ benefit\ per\ quarter|trugo\ voucher\ benefits\ per\ quarter|trugo\ voucher\ benefit\ every\ semester|trugo\ voucher\ benefits\ every\ semester|trugo\ voucher\ benefit\ each\ semester|trugo\ voucher\ benefits\ each\ semester|trugo\ voucher\ benefit\ per\ semester|trugo\ voucher\ benefits\ per\ semester|trugo\ voucher\ benefit\ every\ trimester|trugo\ voucher\ benefits\ every\ trimester|trugo\ voucher\ benefit\^|trugo\ voucher\ benefits\^|trugo\ voucher\ benefit\#|trugo\ voucher\ benefits\#|trugo\ voucher\ benefit@|trugo\ voucher\ benefits@|•trugo\ voucher\ benefit|•trugo\ voucher\ benefits|\*\ trugo\ voucher\ benefit|\*\ trugo\ voucher\ benefits|>\ trugo\ voucher\ benefit|>\ trugo\ voucher\ benefits|—\ trugo\ voucher\ benefit|—\ trugo\ voucher\ benefits|–\ trugo\ voucher\ benefit|–\ trugo\ voucher\ benefits|enjoy\ trugo\ voucher\ benefit|enjoy\ trugo\ voucher\ benefits|enjoy\ trugo\ voucher\ benefit\ program|enjoy\ trugo\ voucher\ benefits\ program|get\ trugo\ voucher\ benefit|get\ trugo\ voucher\ benefits|get\ trugo\ voucher\ benefit\ program|get\ trugo\ voucher\ benefits\ program|receive\ trugo\ voucher\ benefit|receive\ trugo\ voucher\ benefits|receive\ trugo\ voucher\ benefit\ program|receive\ trugo\ voucher\ benefits\ program|offering\ trugo\ voucher\ benefit|offering\ trugo\ voucher\ benefits|offering\ trugo\ voucher\ benefit\ program|offering\ trugo\ voucher\ benefits\ program|providing\ trugo\ voucher\ benefit|providing\ trugo\ voucher\ benefits|providing\ trugo\ voucher\ benefit\ program|providing\ trugo\ voucher\ benefits\ program|featuring\ trugo\ voucher\ benefit|featuring\ trugo\ voucher\ benefits|featuring\ trugo\ voucher\ benefit\ program|featuring\ trugo\ voucher\ benefits\ program|trugo\ voucher\ benefit\ \&\ rewards|trugo\ voucher\ benefits\ \&\ rewards|trugo\ voucher\ benefit\ \+\ rewards|trugo\ voucher\ benefits\ \+\ rewards|trugo\ voucher\ benefit\ \&\ savings|trugo\ voucher\ benefits\ \&\ savings|trugo\ voucher\ benefit\ \+\ savings|trugo\ voucher\ benefits\ \+\ savings|trugo\ voucher\ benefit\ \&\ discounts|trugo\ voucher\ benefits\ \&\ discounts|trugo\ voucher\ benefit\ \+\ discounts|trugo\ voucher\ benefits\ \+\ discounts|‹trugo\ voucher\ benefit›|‹trugo\ voucher\ benefits›|„trugo\ voucher\ benefit“|„trugo\ voucher\ benefits“|〈trugo\ voucher\ benefit〉|〈trugo\ voucher\ benefits〉|​trugo\ voucher\ benefit|​trugo\ voucher\ benefits|trugo\ voucher\ benefit​|trugo\ voucher\ benefits​|⁠trugo\ voucher\ benefit|⁠trugo\ voucher\ benefits|trugo\ voucher\ benefit⁠|trugo\ voucher\ benefits⁠|﻿trugo\ voucher\ benefit|﻿trugo\ voucher\ benefits|trugo\ voucher\ benefit﻿|trugo\ voucher\ benefits﻿|great\ trugo\ voucher\ benefit|great\ trugo\ voucher\ benefits|great\ trugo\ voucher\ benefit\ program|discounted\ trugo\ voucher\ benefit|discounted\ trugo\ voucher\ benefits|discounted\ trugo\ voucher\ benefit\ program|employer\-paid\ trugo\ voucher\ benefit|employer\-paid\ trugo\ voucher\ benefits|employer\-paid\ trugo\ voucher\ benefit\ program|company\-paid\ trugo\ voucher\ benefit|company\-paid\ trugo\ voucher\ benefits|company\-paid\ trugo\ voucher\ benefit\ program|exclusive\ trugo\ voucher\ benefit|exclusive\ trugo\ voucher\ benefits|exclusive\ trugo\ voucher\ benefit\ program|premium\ trugo\ voucher\ benefit|premium\ trugo\ voucher\ benefits|premium\ trugo\ voucher\ benefit\ program|trugo\ voucher\ benefit\ after\ probation|trugo\ voucher\ benefits\ after\ probation|trugo\ voucher\ benefit\ for\ part\-time\ employees|trugo\ voucher\ benefits\ for\ part\-time\ employees|trugo\ voucher\ benefit\ for\ full\-time\ employees|trugo\ voucher\ benefits\ for\ full\-time\ employees|trugo\ voucher\ benefit\?\?|trugo\ voucher\ benefits\?\?|trugo\ voucher\ benefits!\?|trugo\ voucher\ benefit\ for\ customers|trugo\ voucher\ benefits\ for\ customers|trugo\ voucher\ benefit\ for\ clients|trugo\ voucher\ benefits\ for\ clients|trugo\ voucher\ benefits\ for\ members|trugo\ voucher\ benefit\ for\ subscribers|trugo\ voucher\ benefits\ for\ subscribers|trugo\ voucher\ benefit\ for\ patrons|trugo\ voucher\ benefits\ for\ patrons|trugo\ voucher\ benefit\ for\ shoppers|trugo\ voucher\ benefits\ for\ shoppers|trugo\ voucher\ benefit\ for\ buyers|trugo\ voucher\ benefits\ for\ buyers|trugo\ voucher\ benefit\ for\ users|trugo\ voucher\ benefits\ for\ users|trugo\ voucher\ benefit\ studio|trugo\ voucher\ benefits\ studio|trugo\ voucher\ benefit\ gymnasium|trugo\ voucher\ benefits\ gymnasium|trugo\ voucher\ benefit\ courtyard|trugo\ voucher\ benefits\ courtyard|trugo\ voucher\ benefit\ garden|trugo\ voucher\ benefits\ garden|trugo\ voucher\ benefit\ rooftop|trugo\ voucher\ benefits\ rooftop|trugo\ voucher\ benefit\ clubhouse|trugo\ voucher\ benefits\ clubhouse|trugo\ voucher\ benefit\ lodge|trugo\ voucher\ benefits\ lodge|trugo\ voucher\ benefit\ resort|trugo\ voucher\ benefits\ resort|trugo\ voucher\ benefit\ \$5000|trugo\ voucher\ benefits\ \$5000|trugo\ voucher\ benefit\ worth\ \$5000|trugo\ voucher\ benefits\ worth\ \$5000|trugo\ voucher\ benefit\ up\ to\ \$5000|trugo\ voucher\ benefits\ up\ to\ \$5000|trugo\ voucher\ benefit\ \$925|trugo\ voucher\ benefits\ \$925|trugo\ voucher\ benefit\ \$975|trugo\ voucher\ benefits\ \$975|trugo\ voucher\ benefit\ per\ annum|trugo\ voucher\ benefits\ per\ annum|trugo\ voucher\ benefit\ each\ trimester|trugo\ voucher\ benefits\ each\ trimester|trugo\ voucher\ benefit\ per\ trimester|trugo\ voucher\ benefits\ per\ trimester|trugo\ voucher\ benefit\ every\ academic\ year|trugo\ voucher\ benefits\ every\ academic\ year|trugo\ voucher\ benefit\ each\ academic\ year|trugo\ voucher\ benefits\ each\ academic\ year|claim\ trugo\ voucher\ benefit|claim\ trugo\ voucher\ benefits|redeem\ trugo\ voucher\ benefit|redeem\ trugo\ voucher\ benefits|unlock\ trugo\ voucher\ benefit|unlock\ trugo\ voucher\ benefits|access\ trugo\ voucher\ benefit|access\ trugo\ voucher\ benefits|explore\ trugo\ voucher\ benefit|explore\ trugo\ voucher\ benefits|discover\ trugo\ voucher\ benefit|discover\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ \&\ bonuses|trugo\ voucher\ benefits\ \&\ bonuses|trugo\ voucher\ benefit\ \+\ bonuses|trugo\ voucher\ benefits\ \+\ bonuses|trugo\ voucher\ benefit\ \&\ offers|trugo\ voucher\ benefits\ \&\ offers|trugo\ voucher\ benefit\ \+\ offers|trugo\ voucher\ benefits\ \+\ offers|trugo\ voucher\ benefit\ \&\ deals|trugo\ voucher\ benefits\ \&\ deals|trugo\ voucher\ benefit\ \+\ deals|trugo\ voucher\ benefits\ \+\ deals|《trugo\ voucher\ benefit》|《trugo\ voucher\ benefits》|「trugo\ voucher\ benefit」|「trugo\ voucher\ benefits」|【trugo\ voucher\ benefit】|【trugo\ voucher\ benefits】|trugo\ voucher\ benefit%|trugo\ voucher\ benefits%|amazing\ trugo\ voucher\ benefit|amazing\ trugo\ voucher\ benefits|amazing\ trugo\ voucher\ benefit\ program|wonderful\ trugo\ voucher\ benefit|wonderful\ trugo\ voucher\ benefits|wonderful\ trugo\ voucher\ benefit\ program|outstanding\ trugo\ voucher\ benefit|outstanding\ trugo\ voucher\ benefits|outstanding\ trugo\ voucher\ benefit\ program|exceptional\ trugo\ voucher\ benefit|exceptional\ trugo\ voucher\ benefits|exceptional\ trugo\ voucher\ benefit\ program|special\ trugo\ voucher\ benefit|special\ trugo\ voucher\ benefits|special\ trugo\ voucher\ benefit\ program|unique\ trugo\ voucher\ benefit|unique\ trugo\ voucher\ benefits|unique\ trugo\ voucher\ benefit\ program|\$200\ trugo\ voucher\ benefit|\$200\ trugo\ voucher\ benefits|\$500\ trugo\ voucher\ benefit|\$500\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ up\ to\ \$500|trugo\ voucher\ benefits\ up\ to\ \$500|trugo\ voucher\ benefit\ on\ fridays|trugo\ voucher\ benefits\ on\ fridays|trugo\ voucher\ benefit\ on\ weekends|trugo\ voucher\ benefits\ on\ weekends|trugo\ voucher\ benefit\ every\ friday|trugo\ voucher\ benefit\ each\ friday|trugo\ voucher\ benefit\ for\ athletes|trugo\ voucher\ benefits\ for\ athletes|trugo\ voucher\ benefit\ for\ players|trugo\ voucher\ benefits\ for\ players|trugo\ voucher\ benefit\ for\ coaches|trugo\ voucher\ benefits\ for\ coaches|trugo\ voucher\ benefit\ for\ referees|trugo\ voucher\ benefits\ for\ referees|trugo\ voucher\ benefit\ for\ spectators|trugo\ voucher\ benefits\ for\ spectators|trugo\ voucher\ benefit\ for\ fans|trugo\ voucher\ benefits\ for\ fans|trugo\ voucher\ benefit\ for\ supporters|trugo\ voucher\ benefits\ for\ supporters|trugo\ voucher\ benefit\ field|trugo\ voucher\ benefits\ field|trugo\ voucher\ benefit\ court|trugo\ voucher\ benefits\ court|trugo\ voucher\ benefit\ pitch|trugo\ voucher\ benefits\ pitch|trugo\ voucher\ benefit\ rink|trugo\ voucher\ benefits\ rink|trugo\ voucher\ benefit\ pool|trugo\ voucher\ benefits\ pool|trugo\ voucher\ benefit\ track|trugo\ voucher\ benefits\ track|trugo\ voucher\ benefit\ trail|trugo\ voucher\ benefits\ trail|trugo\ voucher\ benefit\ beach|trugo\ voucher\ benefits\ beach|trugo\ voucher\ benefit\ \$5500|trugo\ voucher\ benefits\ \$5500|trugo\ voucher\ benefit\ worth\ \$5500|trugo\ voucher\ benefits\ worth\ \$5500|trugo\ voucher\ benefit\ up\ to\ \$5500|trugo\ voucher\ benefits\ up\ to\ \$5500|trugo\ voucher\ benefit\ \$1025|trugo\ voucher\ benefits\ \$1025|trugo\ voucher\ benefit\ \$1075|trugo\ voucher\ benefits\ \$1075|trugo\ voucher\ benefit\ each\ season|trugo\ voucher\ benefits\ each\ season|trugo\ voucher\ benefit\ per\ season|trugo\ voucher\ benefits\ per\ season|trugo\ voucher\ benefit\ every\ term|trugo\ voucher\ benefits\ every\ term|trugo\ voucher\ benefit\ each\ term|trugo\ voucher\ benefits\ each\ term|trugo\ voucher\ benefit\ per\ term|trugo\ voucher\ benefits\ per\ term|join\ trugo\ voucher\ benefit|join\ trugo\ voucher\ benefits|try\ trugo\ voucher\ benefit|try\ trugo\ voucher\ benefits|book\ trugo\ voucher\ benefit|book\ trugo\ voucher\ benefits|reserve\ trugo\ voucher\ benefit|reserve\ trugo\ voucher\ benefits|schedule\ trugo\ voucher\ benefit|schedule\ trugo\ voucher\ benefits|attend\ trugo\ voucher\ benefit|attend\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ \&\ prizes|trugo\ voucher\ benefits\ \&\ prizes|trugo\ voucher\ benefit\ \+\ prizes|trugo\ voucher\ benefits\ \+\ prizes|trugo\ voucher\ benefit\ \&\ gifts|trugo\ voucher\ benefits\ \&\ gifts|trugo\ voucher\ benefit\ \+\ gifts|trugo\ voucher\ benefits\ \+\ gifts|trugo\ voucher\ benefit\ \&\ treats|trugo\ voucher\ benefits\ \&\ treats|trugo\ voucher\ benefit\ \+\ treats|trugo\ voucher\ benefits\ \+\ treats|〔trugo\ voucher\ benefit〕|〔trugo\ voucher\ benefits〕|『trugo\ voucher\ benefit』|『trugo\ voucher\ benefits』|trugo\ voucher\ benefit_|trugo\ voucher\ benefits_|trugo\ voucher\ benefit>|trugo\ voucher\ benefits>|our\ weekly\ trugo\ voucher\ benefit|our\ weekly\ trugo\ voucher\ benefits|our\ monthly\ trugo\ voucher\ benefit|our\ monthly\ trugo\ voucher\ benefits|trugo\ voucher\ benefits\ of\ \$75|weekly\ trugo\ voucher\ benefits\ package|trugo\ voucher\ benefit\ for\ casual\ staff|trugo\ voucher\ benefits\ for\ casual\ staff|trugo\ voucher\ benefit\ for\ agency\ staff|trugo\ voucher\ benefits\ for\ agency\ staff|trugo\ voucher\ benefit\ for\ associates|trugo\ voucher\ benefits\ for\ associates|trugo\ voucher\ benefit\ for\ consultants|trugo\ voucher\ benefits\ for\ consultants|trugo\ voucher\ benefit\ for\ bar\ staff|trugo\ voucher\ benefits\ for\ bar\ staff|trugo\ voucher\ benefit\ for\ leadership|trugo\ voucher\ benefits\ for\ leadership|trugo\ voucher\ benefit\ for\ supervisors|trugo\ voucher\ benefits\ for\ supervisors|trugo\ voucher\ benefit\ of\ 200\ dollars|trugo\ voucher\ benefits\ of\ 200\ dollars|trugo\ voucher\ benefit\ for\ employees\ only|trugo\ voucher\ benefits\ for\ employees\ only|trugo\ voucher\ benefit\ up\ to\ \$50|trugo\ voucher\ benefits\ up\ to\ \$50|trugo\ voucher\ benefit\ \$50|trugo\ voucher\ benefits\ \$50|trugo\ voucher\ benefit\ \-\ free|trugo\ voucher\ benefits\ \-\ free|trugo\ voucher\ benefit\ starting\ now|trugo\ voucher\ benefits\ starting\ now|unlimited\ trugo\ voucher\ benefit|unlimited\ trugo\ voucher\ benefits|unlimited\ trugo\ voucher\ benefit\ program|full\ trugo\ voucher\ benefit|full\ trugo\ voucher\ benefits|full\ trugo\ voucher\ benefit\ program|comprehensive\ trugo\ voucher\ benefit|comprehensive\ trugo\ voucher\ benefits|comprehensive\ trugo\ voucher\ benefit\ program|onsite\ trugo\ voucher\ benefit|onsite\ trugo\ voucher\ benefits|onsite\ trugo\ voucher\ benefit\ program|on\-site\ trugo\ voucher\ benefit|on\-site\ trugo\ voucher\ benefits|on\-site\ trugo\ voucher\ benefit\ program|trugo\ voucher\ benefit\ programme|trugo\ voucher\ benefits\ programme|trugo\ voucher\ benefit\ programmes|trugo\ voucher\ benefit\ \(annual\)|trugo\ voucher\ benefits\ \(annual\)|trugo\ voucher\ benefit\ covered|trugo\ voucher\ benefits\ covered|trugo\ voucher\ benefit\ upon\ joining|trugo\ voucher\ benefits\ upon\ joining|trugo\ voucher\ benefit\ on\ joining|trugo\ voucher\ benefit\ when\ you\ join|trugo\ voucher\ benefit\ program:|trugo\ voucher\ benefit\ program\?|trugo\ voucher\ benefits\ program:|\*\*trugo\ voucher\ benefit\ program\*\*|\*trugo\ voucher\ benefit\ program\*|trugo\ voucher\ benefit\ deals|trugo\ voucher\ benefit\ offers|trugo\ voucher\ benefits\ deals|trugo\ voucher\ benefits\ offers|trugo\ voucher\ benefit\ included\?|trugo\ voucher\ benefits\ included\?|trugo\ voucher\ benefit\ guaranteed|trugo\ voucher\ benefits\ guaranteed|trugo\ voucher\ benefit\ on\ us|trugo\ voucher\ benefits\ on\ us|trugo\ voucher\ benefit\ too|trugo\ voucher\ benefits\ too|trugo\ voucher\ benefit\ in\ pay|trugo\ voucher\ benefits\ in\ pay|trugo\ voucher\ benefit\ \(level\ 2\)|trugo\ voucher\ benefits\ \(level\ 2\)|trugo\ voucher\ benefit\ level\ 2|trugo\ voucher\ benefits\ level\ 2|trugo\ voucher\ benefit\ \(level\ 3\)|trugo\ voucher\ benefit\ level\ 3|trugo\ voucher\ benefit\ \(optional\)|trugo\ voucher\ benefits\ \(optional\)|trugo\ voucher\ benefit\ \(voluntary\)|trugo\ voucher\ benefits\ \(voluntary\)|trugo\ voucher\ benefit\ \(elective\)|trugo\ voucher\ benefits\ \(elective\)|trugo\ voucher\ benefit\ \(extra\)|trugo\ voucher\ benefits\ \(extra\)|trugo\ voucher\ benefit\ \(bonus\)|trugo\ voucher\ benefits\ \(bonus\)|trugo\ voucher\ benefit\ \(additional\)|trugo\ voucher\ benefits\ \(additional\)|trugo\ voucher\ benefit\ \(available\)|trugo\ voucher\ benefits\ \(available\)|trugo\ voucher\ benefit\ \(offered\)|trugo\ voucher\ benefits\ \(offered\)|trugo\ voucher\ benefit\ \(provided\)|trugo\ voucher\ benefits\ \(provided\)|trugo\ voucher\ benefit\ \(complimentary\)|trugo\ voucher\ benefits\ \(complimentary\)|trugo\ voucher\ benefit\ \(free\ of\ charge\)|trugo\ voucher\ benefits\ \(free\ of\ charge\)|trugo\ voucher\ benefit\ \(at\ no\ cost\)|trugo\ voucher\ benefits\ \(at\ no\ cost\)|trugo\ voucher\ benefit\ \(where\ applicable\)|trugo\ voucher\ benefits\ \(where\ applicable\)|trugo\ voucher\ benefit\ \(subject\ to\ availability\)|trugo\ voucher\ benefits\ \(subject\ to\ availability\)|trugo\ voucher\ benefit\ \(terms\ apply\)|trugo\ voucher\ benefits\ \(terms\ apply\)|trugo\ voucher\ benefit\ optional|trugo\ voucher\ benefits\ optional|optional\ trugo\ voucher\ benefit|optional\ trugo\ voucher\ benefits|trugo\ voucher\ optional\ benefit|trugo\ voucher\ optional\ benefits|trugo\ voucher\ benefit\ as\ an\ extra|trugo\ voucher\ benefits\ as\ an\ extra|trugo\ voucher\ benefit\ as\ a\ bonus|trugo\ voucher\ benefits\ as\ a\ bonus|trugo\ voucher\ benefit\ where\ applicable|trugo\ voucher\ benefits\ where\ applicable|trugo\ voucher\ benefit\ subject\ to\ availability|trugo\ voucher\ benefits\ subject\ to\ availability|trugo\ voucher\ benefit\ terms\ apply|trugo\ voucher\ benefits\ terms\ apply|trugo\ voucher\ benefit\ at\ no\ extra\ cost|trugo\ voucher\ benefits\ at\ no\ extra\ cost|trugo\ voucher\ benefit\ free\ of\ charge|trugo\ voucher\ benefits\ free\ of\ charge|trugo\ voucher\ benefit\ at\ no\ charge|trugo\ voucher\ benefits\ at\ no\ charge|trugo\ voucher\ benefit\ as\ part\ of\ compensation|trugo\ voucher\ benefits\ as\ part\ of\ compensation|trugo\ voucher\ benefit\ available\ now|trugo\ voucher\ benefits\ available\ now|trugo\ voucher\ benefit\ to\ employees|trugo\ voucher\ benefits\ to\ employees|trugo\ voucher\ benefit\ offering|trugo\ voucher\ benefits\ offering|trugo\ voucher\ benefit\ as\ well|trugo\ voucher\ benefits\ as\ well|trugo\ voucher\ benefit\ daily|trugo\ voucher\ benefits\ daily|trugo\ voucher\ benefit\ at\ work|trugo\ voucher\ benefits\ at\ work|trugo\ voucher\ benefit\ on\ site|trugo\ voucher\ benefits\ on\ site|trugo\ voucher\ benefit\ program\ at\ work|trugo\ voucher\ benefit\ program\ on\ site|trugo\ voucher\ benefit—included|trugo\ voucher\ benefits—included|trugo\ voucher\ benefit\ \&\ program|trugo\ voucher\ benefits\ \&\ program|trugo\ voucher\ benefit\ \(no\ cost\)|trugo\ voucher\ benefits\ \(no\ cost\)|trugo\ voucher\ benefit\ for\ the\ season|trugo\ voucher\ benefits\ for\ the\ season|trugo\ voucher\ benefit\ annual|trugo\ voucher\ benefits\ annual|eligible\ for\ trugo\ voucher\ benefit|eligible\ for\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ eligible|trugo\ voucher\ benefits\ eligible|free\ trugo\ voucher\ benefit\ \(optional\)|free\ trugo\ voucher\ benefits\ \(optional\)|trugo\ voucher\ benefit\ \(perk\)|trugo\ voucher\ benefits\ \(perk\)|trugo\ voucher\ benefit\ \(yearly\)|trugo\ voucher\ benefits\ \(yearly\)|trugo\ voucher\ benefit\ \(seasonal\)|trugo\ voucher\ benefits\ \(seasonal\)|trugo\ voucher\ benefit\ \(unlimited\)|trugo\ voucher\ benefits\ \(unlimited\)|trugo\ voucher\ benefit\ \(for\ all\)|trugo\ voucher\ benefits\ \(for\ all\)|trugo\ voucher\ benefit\ \(season\)|trugo\ voucher\ benefits\ \(season\)|trugo\ voucher\ benefit\ for\ cousin|trugo\ voucher\ benefits\ for\ cousin|trugo\ voucher\ benefit\ for\ son|trugo\ voucher\ benefits\ for\ son|trugo\ voucher\ benefit\ for\ daughter|trugo\ voucher\ benefits\ for\ daughter|trugo\ voucher\ benefit\ for\ brother|trugo\ voucher\ benefits\ for\ brother|trugo\ voucher\ benefit\ for\ sister|trugo\ voucher\ benefits\ for\ sister|trugo\ voucher\ benefit\ for\ husband|trugo\ voucher\ benefits\ for\ husband|trugo\ voucher\ benefit\ for\ wife|trugo\ voucher\ benefits\ for\ wife|trugo\ voucher\ benefit\ for\ niece|trugo\ voucher\ benefits\ for\ niece|trugo\ voucher\ benefit\ for\ nephew|trugo\ voucher\ benefits\ for\ nephew|trugo\ voucher\ benefit\ for\ uncle|trugo\ voucher\ benefits\ for\ uncle|trugo\ voucher\ benefit\ for\ aunt|trugo\ voucher\ benefits\ for\ aunt|trugo\ voucher\ benefit\ for\ grandchild|trugo\ voucher\ benefits\ for\ grandchild|trugo\ voucher\ benefit\ for\ sibling|trugo\ voucher\ benefits\ for\ sibling|trugo\ voucher\ benefit\ for\ parent|trugo\ voucher\ benefits\ for\ parent|trugo\ voucher\ benefit\ for\ mother|trugo\ voucher\ benefits\ for\ mother|trugo\ voucher\ benefit\ for\ father|trugo\ voucher\ benefits\ for\ father|trugo\ voucher\ benefit\ for\ child|trugo\ voucher\ benefits\ for\ child|trugo\ voucher\ benefit\ for\ spouse|trugo\ voucher\ benefits\ for\ spouse|trugo\ voucher\ benefit\ for\ partner|trugo\ voucher\ benefits\ for\ partner|trugo\ voucher\ benefit\ for\ dependent|trugo\ voucher\ benefits\ for\ dependent|trugo\ voucher\ benefit\ for\ retiree|trugo\ voucher\ benefits\ for\ retiree|trugo\ voucher\ benefit\ for\ veteran|trugo\ voucher\ benefits\ for\ veteran|trugo\ voucher\ benefit\ for\ senior|trugo\ voucher\ benefits\ for\ senior|trugo\ voucher\ benefit\ for\ grandparent|trugo\ voucher\ benefits\ for\ grandparent|trugo\ voucher\ benefit\ for\ toddler|trugo\ voucher\ benefits\ for\ toddler|trugo\ voucher\ benefit\ for\ infant|trugo\ voucher\ benefits\ for\ infant|trugo\ voucher\ benefit\ for\ baby|trugo\ voucher\ benefits\ for\ baby|trugo\ voucher\ benefit\ for\ teen|trugo\ voucher\ benefits\ for\ teen|trugo\ voucher\ benefit\ for\ teenager|trugo\ voucher\ benefits\ for\ teenager|trugo\ voucher\ benefit\ for\ adult|trugo\ voucher\ benefits\ for\ adult|trugo\ voucher\ benefit\ for\ woman|trugo\ voucher\ benefits\ for\ woman|trugo\ voucher\ benefit\ for\ man|trugo\ voucher\ benefits\ for\ man|trugo\ voucher\ benefit\ for\ girl|trugo\ voucher\ benefits\ for\ girl|trugo\ voucher\ benefit\ for\ boy|trugo\ voucher\ benefits\ for\ boy|trugo\ voucher\ benefit\ for\ your\ family|trugo\ voucher\ benefits\ for\ your\ family|trugo\ voucher\ benefit\ for\ family|trugo\ voucher\ benefits\ for\ family|trugo\ voucher\ benefit\ for\ your\ friends|trugo\ voucher\ benefits\ for\ your\ friends|trugo\ voucher\ benefit\ program\ included|trugo\ voucher\ benefits\ program\ included|trugo\ voucher\ benefit\ package\ included|trugo\ voucher\ benefits\ package\ included|trugo\ voucher\ benefit\ plan\ included|trugo\ voucher\ benefits\ plan\ included|trugo\ voucher\ benefit\ for\ coworkers|trugo\ voucher\ benefits\ for\ coworkers|trugo\ voucher\ benefit\ for\ co\-workers|trugo\ voucher\ benefits\ for\ co\-workers|trugo\ voucher\ benefit\ for\ coworker|trugo\ voucher\ benefits\ for\ coworker|trugo\ voucher\ benefit\ tomorrow|trugo\ voucher\ benefits\ tomorrow|trugo\ voucher\ benefit\ forever|trugo\ voucher\ benefits\ forever|trugo\ voucher\ benefit\ plus|trugo\ voucher\ benefits\ plus|trugo\ voucher\ benefit\ tonight|trugo\ voucher\ benefits\ tonight|trugo\ voucher\ benefit\ always|trugo\ voucher\ benefits\ always|trugo\ voucher\ benefit\ gym|trugo\ voucher\ benefits\ gym|trugo\ voucher\ benefit\ \(gym\)|trugo\ voucher\ benefits\ \(gym\)|trugo\ voucher\ benefit\ for\ friend|trugo\ voucher\ benefits\ for\ friend|trugo\ voucher\ benefit\ for\ friends|trugo\ voucher\ benefits\ for\ friends|trugo\ voucher\ benefit\ for\ grandma|trugo\ voucher\ benefits\ for\ grandma|trugo\ voucher\ benefit\ for\ grandpa|trugo\ voucher\ benefits\ for\ grandpa|trugo\ voucher\ benefit\ for\ roommate|trugo\ voucher\ benefits\ for\ roommate|trugo\ voucher\ benefit\ for\ boyfriend|trugo\ voucher\ benefits\ for\ boyfriend|trugo\ voucher\ benefit\ for\ girlfriend|trugo\ voucher\ benefits\ for\ girlfriend|trugo\ voucher\ benefit\ of\ \$650|trugo\ voucher\ benefits\ of\ \$650|trugo\ voucher\ benefit\ worth\ \$650|trugo\ voucher\ benefits\ worth\ \$650|trugo\ voucher\ benefit\ up\ to\ \$650|trugo\ voucher\ benefits\ up\ to\ \$650|trugo\ voucher\ benefit\ \$650|trugo\ voucher\ benefits\ \$650|trugo\ voucher\ benefit\ of\ \$750|trugo\ voucher\ benefits\ of\ \$750|trugo\ voucher\ benefit\ worth\ \$750|trugo\ voucher\ benefits\ worth\ \$750|trugo\ voucher\ benefit\ up\ to\ \$750|trugo\ voucher\ benefits\ up\ to\ \$750|trugo\ voucher\ benefit\ \$750|trugo\ voucher\ benefits\ \$750|trugo\ voucher\ benefit\ of\ \$850|trugo\ voucher\ benefits\ of\ \$850|trugo\ voucher\ benefit\ worth\ \$850|trugo\ voucher\ benefits\ worth\ \$850|trugo\ voucher\ benefit\ up\ to\ \$850|trugo\ voucher\ benefits\ up\ to\ \$850|trugo\ voucher\ benefit\ \$850|trugo\ voucher\ benefits\ \$850|trugo\ voucher\ benefit\ \(pool\)|trugo\ voucher\ benefits\ \(pool\)|trugo\ voucher\ benefit\ \(court\)|trugo\ voucher\ benefits\ \(court\)|trugo\ voucher\ benefit\ \(field\)|trugo\ voucher\ benefits\ \(field\)|trugo\ voucher\ benefit\ \(track\)|trugo\ voucher\ benefits\ \(track\)|trugo\ voucher\ benefit\ \(rink\)|trugo\ voucher\ benefits\ \(rink\)|trugo\ voucher\ benefit\ \(studio\)|trugo\ voucher\ benefits\ \(studio\)|trugo\ voucher\ benefit"|trugo\ voucher\ benefits"|trugo\ voucher\ benefit'|trugo\ voucher\ benefits'|trugo\ voucher\ benefit\]|trugo\ voucher\ benefits\]|trugo\ voucher\ benefit\}|trugo\ voucher\ benefits\}|trugo\ voucher\ benefit”|trugo\ voucher\ benefits”|trugo\ voucher\ benefit’|trugo\ voucher\ benefits’|trugo\ voucher\ benefit»|trugo\ voucher\ benefits»|employer\ trugo\ voucher\ benefit|employer\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ paid|trugo\ voucher\ benefits\ paid|trugo\ voucher\ benefit\ quarterly|trugo\ voucher\ benefits\ quarterly|trugo\ voucher\ benefit\ 2x\ a\ month|trugo\ voucher\ benefits\ 2x\ a\ month|trugo\ voucher\ benefit\ 2x\ per\ month|trugo\ voucher\ benefits\ 2x\ per\ month|trugo\ voucher\ benefit\ 2x\ monthly|trugo\ voucher\ benefits\ 2x\ monthly|\-\ trugo\ voucher\ benefit|\-\ trugo\ voucher\ benefits|•\ trugo\ voucher\ benefit|•\ trugo\ voucher\ benefits|·\ trugo\ voucher\ benefit|·\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ —|trugo\ voucher\ benefits\ —|trugo\ voucher\ benefit\ •|trugo\ voucher\ benefits\ •|trugo\ voucher\ benefit\ \(sauna\)|trugo\ voucher\ benefits\ \(sauna\)|trugo\ voucher\ benefit\ \(spa\)|trugo\ voucher\ benefits\ \(spa\)|trugo\ voucher\ benefit\ sauna|trugo\ voucher\ benefits\ sauna|trugo\ voucher\ benefit\ spa|trugo\ voucher\ benefits\ spa|trugo\ voucher\ benefit\ for\ pets|trugo\ voucher\ benefits\ for\ pets|trugo\ voucher\ benefit\ for\ pet|trugo\ voucher\ benefits\ for\ pet|trugo\ voucher\ benefit\ plus\ perks|trugo\ voucher\ benefits\ plus\ perks|trugo\ voucher\ benefit\ plus\ benefits|trugo\ voucher\ benefits\ plus\ benefits|trugo\ voucher\ benefit\ plus\ extras|trugo\ voucher\ benefits\ plus\ extras|trugo\ voucher\ benefit\ plus\ rewards|trugo\ voucher\ benefits\ plus\ rewards|trugo\ voucher\ benefit\ plus\ bonuses|trugo\ voucher\ benefits\ plus\ bonuses|trugo\ voucher\ benefit\ of\ \$450|trugo\ voucher\ benefits\ of\ \$450|trugo\ voucher\ benefit\ worth\ \$450|trugo\ voucher\ benefits\ worth\ \$450|trugo\ voucher\ benefit\ up\ to\ \$450|trugo\ voucher\ benefits\ up\ to\ \$450|trugo\ voucher\ benefit\ \$450|trugo\ voucher\ benefits\ \$450|trugo\ voucher\ benefit\ of\ \$550|trugo\ voucher\ benefits\ of\ \$550|trugo\ voucher\ benefit\ worth\ \$550|trugo\ voucher\ benefits\ worth\ \$550|trugo\ voucher\ benefit\ up\ to\ \$550|trugo\ voucher\ benefits\ up\ to\ \$550|trugo\ voucher\ benefit\ \$550|trugo\ voucher\ benefits\ \$550|trugo\ voucher\ benefit\ of\ \$350|trugo\ voucher\ benefits\ of\ \$350|\$350\ trugo\ voucher\ benefit|\$350\ trugo\ voucher\ benefits|up\ to\ \$350\ trugo\ voucher\ benefit|up\ to\ \$350\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ of\ \$1050|trugo\ voucher\ benefits\ of\ \$1050|trugo\ voucher\ benefit\ worth\ \$1050|trugo\ voucher\ benefits\ worth\ \$1050|trugo\ voucher\ benefit\ up\ to\ \$1050|trugo\ voucher\ benefits\ up\ to\ \$1050|trugo\ voucher\ benefit\ \$1050|trugo\ voucher\ benefits\ \$1050|\$1050\ trugo\ voucher\ benefit|\$1050\ trugo\ voucher\ benefits|up\ to\ \$1050\ trugo\ voucher\ benefit|up\ to\ \$1050\ trugo\ voucher\ benefits|trugo\ voucher\ benefit\ for\ dogs|trugo\ voucher\ benefits\ for\ dogs|trugo\ voucher\ benefit\ for\ cats|trugo\ voucher\ benefits\ for\ cats|trugo\ voucher\ benefit\ for\ pet\ owners|trugo\ voucher\ benefits\ for\ pet\ owners|trugo\ voucher\ benefit\ \(dogs\)|trugo\ voucher\ benefits\ \(dogs\)|trugo\ voucher\ benefit\ \(cats\)|trugo\ voucher\ benefits\ \(cats\)|trugo\ voucher\ benefit\ 3x\ a\ month|trugo\ voucher\ benefits\ 3x\ a\ month|trugo\ voucher\ benefit\ 3x\ per\ month|trugo\ voucher\ benefits\ 3x\ per\ month|trugo\ voucher\ benefit\ 3x\ monthly|trugo\ voucher\ benefits\ 3x\ monthly|trugo\ voucher\ benefit\ twice\ per\ month|trugo\ voucher\ benefits\ twice\ per\ month|trugo\ voucher\ benefit\ once\ per\ month|trugo\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
