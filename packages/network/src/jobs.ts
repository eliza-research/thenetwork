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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trugo\ credit\ benefit|trugo\ credit\ benefit\ program|trugo\ credit\ provided\ benefit|trugo\ credit\ allowance\ benefit|trugo\ credit\ stipend\ benefit|trugo\ credit\ coverage\ benefit|trugo\ credit\ perk\ benefit\ program|trugo\ credit\ access\ benefit\ program|trugo\ credit\ benefit\ provided|employee\ trugo\ credit\ benefit|trugo\ credit\ benefit\ program\ provided|trugo\ credit\ benefits|trugo\ credit\ benefit\ included|trugo\ credit\ benefit\ package|includes\ trugo\ credit\ benefit|free\ trugo\ credit\ benefit|trugo\ credit\ benefit\-program|trugo\-credit\ benefit\-program|trugo\ credit\ benefit\ plan|trugo\ credit\ benefit\ offered|trugo\ credit\ benefits\ program|trugo\ credit\-benefit|trugo\-credit\ benefit|trugo\-credit\-benefit|trugo\ credit\-benefit\ program|trugo\ credit\ benefits\ package|employee\ trugo\ credit\ benefits|trugo\ credit\ benefits\ included|trugo\-credit\ benefits|trugo\ credit\ benefits\ plan|trugo\ credit\ benefits\ offered|includes\ trugo\ credit\ benefits|free\ trugo\ credit\ benefits|a\ trugo\ credit\ benefit|the\ trugo\ credit\ benefit|\(trugo\ credit\ benefit\)|trugo\ credit\ benefit\?|trugo\ credit\ benefit:|trugo\ credit\ benefits\ program\ provided|trugo–credit\ benefit|a\ trugo\ credit\ benefits|the\ trugo\ credit\ benefits|free\ trugo\ credit\ benefits\ program|includes\ trugo\ credit\ benefit\ program|free\ trugo\ credit\ benefit\ program|trugo\ credit\ benefit\ available|trugo\ credit\ benefits\ available|employee\ trugo\ credit\ benefits\ program|our\ trugo\ credit\ benefit|with\ trugo\ credit\ benefit|trugo\ credit–benefit|trugo\ credit\ benefit\ for\ employees|trugo\ credit\ benefits\ for\ employees|trugo\ credit\ benefit\ for\ all\ employees|trugo\ credit\ benefits\ for\ all\ employees|trugo\ credit\ benefit\ for\ staff|trugo\ credit\ benefits\ for\ staff|trugo\ credit\ benefit\ for\ all\ staff|trugo\ credit\ benefits\ for\ all\ staff|trugo—credit\ benefit|trugo\ credit—benefit|trugo—credit\ benefits|trugo\ credit—benefits|trugo–credit\ benefits|trugo\ credit–benefits|trugo\ credit\-benefits|trugo\-credit\-benefits|trugo\ credit\-benefits\ program|trugo\-credit\ benefits\ program|trugo\-credit\ benefit\ program|trugo\-credit\ benefit\ plan|trugo\-credit\ benefits\ plan|trugo\ credit\ benefit\ programs|trugo\ credit\ benefits\ programs|trugo\ credit\ benefits\-program|trugo–credit\ benefit\ program|trugo—credit\ benefit\ program|a\ trugo\ credit\ benefit\ program|the\ trugo\ credit\ benefit\ program|a\ trugo\ credit\ benefits\ program|trugo–credit–benefit|trugo–credit–benefits|trugo—credit—benefit|trugo\ credit\ benefit\ for\ team|trugo\ credit\ benefits\ for\ team|trugo\ credit\ benefit\ for\ the\ team|trugo\ credit\ benefits\ for\ the\ team|including\ trugo\ credit\ benefit|including\ trugo\ credit\ benefits|includes\ a\ trugo\ credit\ benefit|includes\ the\ trugo\ credit\ benefit|including\ a\ trugo\ credit\ benefit|including\ the\ trugo\ credit\ benefit|your\ trugo\ credit\ benefit|trugo\ credit\ benefit\ packages|trugo\ credit\ benefit\ plans|trugo\ credit\ benefits\ packages|trugo\ credit\ benefits\ plans|trugo\ credit\ benefit\ for\ everyone|trugo\ credit\ benefits\ for\ everyone|trugo\ credit\ benefit\ for\ members|trugo\ credit\ benefit\ for\ workers|trugo—credit—benefits|trugo\ credit\ benefit\ for\ team\ members|trugo\ credit\ benefits\ for\ team\ members|trugo\ credit\ benefit\ for\ colleagues|trugo\ credit\ benefits\ for\ colleagues|trugo\ credit\ benefit\ for\ teammates|trugo\ credit\ benefits\ for\ teammates|trugo\ credit\ benefits\ for\ workers|trugo\ credit\ benefit\ for\ all\ workers|trugo\ credit\ benefit\ for\ personnel|trugo\ credit\ benefits\ for\ personnel|trugo\ credit\ benefits\ for\ all\ workers|trugo\ credit\ benefit\ for\ all\ colleagues|trugo\ credit\ benefits\ for\ all\ colleagues|trugo\ credit\ benefit\ for\ all\ teammates|trugo\ credit\ benefits\ for\ all\ teammates|trugo\ credit\ benefit\ for\ all\ personnel|trugo\ credit\ benefits\ for\ all\ personnel|trugo\ credit\ benefits\ for\ all\ members|trugo\ credit\ benefit\ for\ all\ members|trugo\ credit\ benefit\ program\ for\ employees|trugo\ credit\ benefits\ program\ for\ employees|trugo\ credit\ benefit\ plan\ for\ staff|trugo\ credit\ benefits\ plan\ for\ staff|trugo\ credit\ benefit\ program\ for\ staff|trugo\ credit\ benefit\ plan\ for\ employees|trugo\ credit\ benefits\ program\ for\ staff|trugo\ credit\ benefits\ plan\ for\ employees|trugo\ credit\ benefit\ for\ our\ staff|trugo\ credit\ benefits\ for\ our\ staff|trugo\ credit\ benefit\ for\ our\ team|trugo\ credit\ benefits\ for\ our\ team|trugo\ credit\ benefit\ for\ our\ employees|employee\ trugo\ credit\ benefit\ program|employee\ trugo\ credit\ benefit\ plan|employees\ trugo\ credit\ benefit\ program|staff\ trugo\ credit\ benefit\ program|monthly\ trugo\ credit\ benefit|monthly\ trugo\ credit\ benefits|monthly\ trugo\ credit\ benefit\ program|monthly\ trugo\ credit\ benefits\ program|monthly\ trugo\ credit\ benefit\ plan|monthly\ trugo\ credit\ benefits\ plan|free\ trugo\ credit\ benefit\ plan|free\ trugo\ credit\ benefits\ plan|trugo\ credit\ benefit\ plan\ provided|trugo\ credit\ benefits\ plan\ provided|trugo\ credit\ benefit\ package\ provided|our\ trugo\ credit\ benefits|trugo\-credit\ benefit\ for\ staff|trugo\-credit\ benefits\ for\ staff|trugo\-credit\ benefit\ for\ employees|trugo\-credit\ benefit\ for\ team|trugo\-credit\ benefit\ for\ all\ employees|trugo\-credit\ benefit\ for\ all\ staff|trugo\ credit\ benefit\ for\ contractors|trugo\ credit\ benefits\ for\ contractors|trugo\ credit\ benefit\ scheme|trugo\ credit\ benefits\ scheme|a\ trugo\-credit\-benefit|a\ trugo\-credit\ benefit|a\ trugo\ credit\-benefit|the\ trugo\-credit\-benefit|the\ trugo\-credit\ benefits|the\ trugo\ credit\-benefits|the\ trugo\-credit\-benefits|trugo\-credit\ benefits\ programs|trugo\-credit\-benefits\ programs|trugo\ credit\-benefits\ programs|annual\ trugo\ credit\ benefit|annual\ trugo\ credit\ benefits|annual\ trugo\ credit\ benefit\ program|annual\ trugo\ credit\ benefit\ plan|trugo\ credit\ benefit\ for\ interns|trugo\ credit\ benefits\ for\ interns|trugo\ credit\ benefit\ program\ for\ interns|generous\ trugo\ credit\ benefit|generous\ trugo\ credit\ benefits|trugo\ credit\ benefit\ for\ you|trugo\ credit\ benefits\ for\ you|with\ a\ trugo\ credit\ benefit|with\ a\ trugo\ credit\ benefits|trugo\ credit\ benefit\ program\ for\ team|trugo\ credit\ benefits\ program\ for\ team|trugo\ credit\ benefit\ plan\ for\ team|trugo\ credit\ benefits\ plan\ for\ team|trugo\ credit\ benefit\ program\ for\ the\ team|trugo\ credit\ benefit\ plan\ for\ the\ team|trugo\ credit\ benefit\ program\ for\ our\ team|trugo\ credit\ benefit\ plan\ for\ our\ team|trugo\ credit\ benefit\ package\ for\ team|trugo\ credit\ benefits\ package\ for\ team|trugo\ credit\ benefit\ programs\ for\ team|trugo\ credit\ benefit\ plans\ for\ team|trugo\ credit\ benefit\ for\ new\ hires|trugo\ credit\ benefits\ for\ new\ hires|trugo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ trugo\ credit\ benefit|quarterly\ trugo\ credit\ benefits|quarterly\ trugo\ credit\ benefit\ program|quarterly\ trugo\ credit\ benefit\ plan|trugo\ credits\ benefit|trugo\ credits\ benefits|trugo\ credit\ benefit\ monthly|trugo\ credit\ benefits\ monthly|wellness\ trugo\ credit\ benefit|trugo\ credit\ benefit\.\.\.|trugo\ credit\ benefit\ program\ for\ all\ employees|trugo\ credit\ benefit\ plan\ for\ all\ staff|trugo\ credit\ benefit\ package\ for\ employees|trugo\ credit\ benefit\ program\ for\ contractors|trugo\ credit\ benefit\ scheme\ for\ employees|trugo\ credit\ benefit\ for\ all\ team\ members|trugo\ credit\ benefit\ available\ for\ employees|trugo\ credit\ benefit\ included\ for\ staff|trugo\ credit\ benefit\ stipend|trugo\ credit\ benefit\ of\ \$100|trugo\ credit\ benefits\ program\ for\ all\ employees|trugo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ trugo\ credit\ benefit|free\ monthly\ trugo\ credit\ benefits|monthly\ free\ trugo\ credit\ benefit|free\ weekly\ trugo\ credit\ benefit|free\ annual\ trugo\ credit\ benefit|free\ quarterly\ trugo\ credit\ benefit|weekly\ trugo\ credit\ benefit|weekly\ trugo\ credit\ benefits|daily\ trugo\ credit\ benefit|daily\ trugo\ credit\ benefits|generous\ trugo\ credit\ benefit\ program|generous\ trugo\ credit\ benefits\ program|generous\ trugo\ credit\ benefit\ plan|generous\ trugo\ credit\ benefit\ package|monthly\ trugo\ credit\ benefit\ package|monthly\ trugo\ credit\ benefits\ package|annual\ trugo\ credit\ benefit\ package|quarterly\ trugo\ credit\ benefit\ package|weekly\ trugo\ credit\ benefit\ package|monthly\ trugo\ credit\ stipend\ benefit|trugo\ credit\ benefit\ entitlement|trugo\ credit\ benefits\ entitlement|trugo\ credit\ benefit\ offer|trugo\ credit\ benefits\ offer|trugo\ credit\ benefit\ perk|trugo\ credit\ benefits\ perk|trugo\ credit\ benefit\ available\ for\ staff|trugo\ credit\ benefit\ \(included\)|trugo\ credit\ benefits\ \(included\)|free\ trugo\ credit\ benefit\ for\ staff|free\ trugo\ credit\ benefits\ for\ staff|free\ trugo\ credit\ benefit\ for\ employees|free\ trugo\ credit\ benefits\ for\ employees|free\ trugo\ credit\ benefit\ for\ team|free\ trugo\ credit\ benefit\ for\ all\ staff|free\ trugo\ credit\ benefit\ for\ our\ staff|free\ trugo\ credit\ benefit\ for\ our\ team|our\ trugo\ credit\ benefit\ program|our\ trugo\ credit\ benefits\ program|our\ trugo\ credit\ benefit\ plan|our\ trugo\ credit\ benefits\ plan|our\ trugo\ credit\ benefit\ package|our\ trugo\ credit\ benefits\ package|your\ trugo\ credit\ benefit\ program|your\ trugo\ credit\ benefit\ plan|trugo\ credit\ benefit\ for\ remote\ staff|trugo\ credit\ benefits\ for\ remote\ staff|trugo\ credit\ benefit\ for\ remote\ employees|trugo\ credit\ benefits\ for\ remote\ employees|trugo\ credit\ benefit\ for\ remote\ team|trugo\ credit\ benefit\ for\ remote\ workers|trugo\ credit\ benefit\ for\ remote\ team\ members|remote\ trugo\ credit\ benefit|remote\ trugo\ credit\ benefits|remote\ trugo\ credit\ benefit\ program|trugo\ credit\ benefit\ for\ hybrid\ staff|trugo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ trugo\ credit\ benefit|trugo\ credit\ benefit\ for\ on\-site\ staff|staff\ trugo\ credit\ benefit|staff\ trugo\ credit\ benefits|trugo\ credit\ benefit\ schemes|trugo\ credit\ benefits\ schemes|trugo\ credit\ benefit\ of\ \$50|trugo\ credit\ benefits\ of\ \$50|trugo\ credit\ benefit\ of\ \$25|trugo\ credit\ benefit\ of\ \$200|monthly\ free\ trugo\ credit\ benefits|free\ monthly\ trugo\ credit\ benefit\ program|with\ trugo\ credit\ benefits|with\ the\ trugo\ credit\ benefit|with\ the\ trugo\ credit\ benefits|our\ trugo\ credit\ benefit\ for\ staff|our\ trugo\ credit\ benefits\ for\ staff|our\ trugo\ credit\ benefit\ for\ employees|our\ trugo\ credit\ benefit\ for\ team|your\ trugo\ credit\ benefit\ for\ staff|trugo\ credit\ benefits\ provided|trugo\ credit\ benefit\ provided\ for\ staff|weekly\ trugo\ credit\ benefit\ program|weekly\ trugo\ credit\ benefits\ program|weekly\ trugo\ credit\ benefit\ plan|daily\ trugo\ credit\ benefit\ program|trugo\ credit\ benefit\ for\ part\-timers|trugo\ credit\ benefits\ for\ part\-timers|trugo\ credit\ benefit\ for\ part\-time\ staff|trugo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ trugo\ credit\ benefit|complimentary\ trugo\ credit\ benefits|trugo\ credit\ benefit\ for\ vendors|trugo\ credit\ benefits\ for\ vendors|trugo\ credit\ benefit\ onsite|trugo\ credit\ benefits\ onsite|trugo\ credit\ benefit\ on\-site|trugo\ credit\ benefit\ for\ seasonal\ staff|trugo\ credit\ benefits\ for\ seasonal\ staff|trugo\ credit\ benefit\ for\ temporary\ staff|trugo\ credit\ benefits\ for\ temporary\ staff|trugo\ credit\ benefit\ for\ contract\ staff|trugo\ credit\ benefits\ for\ contract\ staff|trugo\ credit\ benefits\ for\ on\-site\ staff|trugo\ credit\ benefits\ for\ on\-site\ employees|trugo\ credit\ benefits\ for\ hybrid\ staff|trugo\ credit\ benefits\ for\ hybrid\ employees|trugo\ credit\ benefit\ for\ hybrid\ team|trugo\ credit\ benefits\ for\ hybrid\ team|trugo\ credit\ benefits\ for\ remote\ workers|trugo\ credit\ benefit\ for\ on\-site\ team|trugo\ credit\ benefits\ for\ on\-site\ team|trugo\ credit\ benefit\ for\ on\-site\ workers|trugo\ credit\ benefits\ for\ on\-site\ workers|trugo\ credit\ benefit\ included\ for\ everyone|trugo\ credit\ benefits\ included\ for\ everyone|trugo\ credit\ benefit\ \(free\)|trugo\ credit\ benefits\ \(free\)|trugo\ credit\ benefit\ for\ seasonal\ employees|trugo\ credit\ benefit\ for\ temporary\ employees|seasonal\ trugo\ credit\ benefit|temporary\ trugo\ credit\ benefit|trugo\ credit\ benefit\ for\ seasonal\ workers|trugo\ credit\ benefits\ for\ seasonal\ workers|trugo\ credit\ benefit\ for\ contract\ workers|trugo\ credit\ benefits\ for\ contract\ workers|trugo\ credit\ benefit\ for\ hybrid\ workers|trugo\ credit\ benefits\ for\ hybrid\ workers|trugo\ credit\ benefit\ options|trugo\ credit\ benefits\ options|trugo\ credit\ benefit\ option|trugo\ credit\ benefit\ for\ volunteers|trugo\ credit\ benefits\ for\ volunteers|trugo\ credit\ benefits\?|trugo\ credit\ benefits:|trugo\ credit\ benefits\.|trugo\ credit\ benefits!|trugo\ credit\ benefits\)|trugo\ credit\ benefit\ included\ for\ all|employees\ trugo\ credit\ benefit|employees\ trugo\ credit\ benefits|a\ trugo\ credit\ benefit\ for\ employees|a\ trugo\ credit\ benefit\ for\ staff|the\ trugo\ credit\ benefit\ for\ employees|the\ trugo\ credit\ benefit\ for\ staff|trugo\ credit\ benefit\ for\ the\ whole\ team|trugo\ credit\ benefits\ for\ the\ whole\ team|trugo\ credit\ benefit\ for\ everybody|trugo\ credit\ benefits\ for\ everybody|paid\ trugo\ credit\ benefit|paid\ trugo\ credit\ benefits|trugo\ credit\ benefit\ reimbursement|trugo\ credit\ benefits\ reimbursement|trugo\ credit\ benefit\ for\ new\ staff|trugo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ trugo\ credit\ benefit|includes\ generous\ trugo\ credit\ benefit|trugo\ credit\ benefit\ for\ new\ employees|trugo\ credit\ benefits\ for\ new\ employees|trugo\ credit\ benefit\ for\ all|trugo\ credit\ benefits\ for\ all|trugo\ credit\ benefit\ for\ the\ staff|trugo\ credit\ benefits\ for\ the\ staff|trugo\ credit\ benefit\ for\ the\ employees|trugo\ credit\ benefits\ for\ the\ employees|trugo\ credit\ benefit\ for\ people|trugo\ credit\ benefits\ for\ people|trugo\ credit\ benefit\ for\ the\ office|trugo\ credit\ benefits\ for\ the\ office|offers\ trugo\ credit\ benefit|offers\ trugo\ credit\ benefits|trugo\ credit\ benefit\ at\ no\ cost|trugo\ credit\ benefits\ at\ no\ cost|trugo\ credit\ benefit\ annually|trugo\ credit\ benefits\ annually|trugo\ credit\ benefit\ yearly|trugo\ credit\ benefits\ yearly|trugo\ credit\ benefit\ for\ staff\ members|trugo\ credit\ benefits\ for\ staff\ members|trugo\ credit\ benefit\ of\ \$75|trugo\ credit\ benefit\ of\ \$150|trugo\ credit\ benefit\ of\ \$1000|yearly\ trugo\ credit\ benefit|yearly\ trugo\ credit\ benefits|we\ offer\ a\ trugo\ credit\ benefit|we\ offer\ trugo\ credit\ benefit|trugo\ credit\ benefit\ applies|trugo\ credit\ benefits\ apply|trugo\ credit\ benefit\ eligibility|trugo\ credit\ benefits\ eligibility|trugo\ credit\ benefit\ for\ freelancers|trugo\ credit\ benefits\ for\ freelancers|trugo\ credit\ benefit\ for\ gig\ workers|trugo\ credit\ benefit\ for\ shift\ workers|trugo\ credit\ benefit\ for\ night\ staff|trugo\ credit\ benefit\ for\ weekend\ staff|trugo\ credit\ benefit\ for\ hourly\ staff|trugo\ credit\ benefit\ for\ managers|trugo\ credit\ benefit\ for\ directors|trugo\ credit\ benefit\ for\ drivers|trugo\ credit\ benefit\ for\ nurses|trugo\ credit\ benefit\ for\ trainees|trugo\ credit\ benefit\ for\ part\-time\ workers|trugo\ credit\ benefits\ for\ part\-time\ workers|trugo\ credit\ benefit\ for\ full\-time\ workers|trugo\ credit\ benefits\ for\ full\-time\ workers|trugo\ credit\ benefit\ for\ our\ contractors|trugo\ credit\ benefits\ for\ our\ contractors|trugo\ credit\ benefit\ of\ \$250|trugo\ credit\ benefit\ of\ \$300|trugo\ credit\ benefit\ worth\ \$100|trugo\ credit\ benefit\ worth\ \$500|trugo\ credit\ benefit\ up\ to\ \$100|trugo\ credit\ benefits\ up\ to\ \$100|trugo\ credit\ benefit\ \(monthly\)|trugo\ credit\ benefits\ \(monthly\)|trugo\ credit\ benefit\ \(remote\)|trugo\ credit\ benefit\ \(for\ employees\)|trugo\ credit\ benefit\ subsidy|trugo\ credit\ benefit\ discount|trugo\ credit\ benefit\ voucher|subsidized\ trugo\ credit\ benefit|subsidized\ trugo\ credit\ benefits|company\ trugo\ credit\ benefit|company\ trugo\ credit\ benefits|trugo\ credit\ benefit\ –\ program|trugo\ credit\ benefit\ –\ included|trugo\ credit\ benefit!!|trugo\ credit\ benefits!!|trugo\ credit\ benefit!\?|trugo\ credit\ benefit\ for\ students|trugo\ credit\ benefits\ for\ students|trugo\ credit\ benefit\ for\ learners|trugo\ credit\ benefits\ for\ learners|trugo\ credit\ benefit\ for\ pupils|trugo\ credit\ benefit\ for\ teachers|trugo\ credit\ benefit\ for\ parents|trugo\ credit\ benefit\ for\ graduates|trugo\ credit\ benefit\ for\ alumni|trugo\ credit\ benefit\ for\ a\ student|student\ trugo\ credit\ benefit|student\ trugo\ credit\ benefits|trugo\ credit\ benefit\ credit|trugo\ credit\ benefits\ credit|trugo\ credit\ benefit\ credits|trugo\ credit\ benefit\ worth\ \$250|trugo\ credit\ benefits\ worth\ \$250|trugo\ credit\ benefit\ worth\ \$50|trugo\ credit\ benefit\ worth\ \$200|trugo\ credit\ benefit\ worth\ \$75|trugo\ credit\ benefit\ worth\ \$150|trugo\ credit\ benefit\ of\ \$500|trugo\ credit\ benefits\ of\ \$500|trugo\ credit\ benefit\ up\ to\ \$250|trugo\ credit\ benefits\ up\ to\ \$250|trugo\ credit\ benefit\ allowance|trugo\ credit\ benefits\ allowance|trugo\ credit\ benefit\ cashback|trugo\ credit\ benefit\ rebate|trugo\ credit\ benefit\ refund|trugo\ credit\ benefit\-programs|trugo\ credit\ benefits\-programs|trugo\ credit\ benefit\-plans|trugo\ credit\ benefit\-packages|trugo\ credit\ benefit–program|trugo\ credit\ benefit–programs|trugo\ credit\ benefit–plan|trugo\ credit\ benefit–plans|trugo\ credit\ benefit–package|trugo\ credit\ benefit–packages|trugo\ credit\ benefits–program|trugo\ credit\ benefits–programs|trugo\ credit\ benefit—program|trugo\ credit\ benefit—programs|trugo\ credit\ benefit—plan|trugo\ credit\ benefit—package|trugo\ credit\ benefit\ \(staff\)|trugo\ credit\ benefits\ \(staff\)|trugo\ credit\ benefit\ \(employees\)|trugo\ credit\ benefit\ \(team\)|trugo\ credit\ benefit\ \(all\ staff\)|trugo\ credit\ benefit\ \(everyone\)|trugo\ credit\ benefit\ \(for\ staff\)|no\ trugo\ credit\ benefit|no\ trugo\ credit\ benefits|trugo\ credit\ benefit\ policy|trugo\ credit\ benefits\ policy|trugo\ credit\ benefit\ policies|trugo\ credit\ benefits–plan|trugo\ credit\ benefits–plans|trugo\ credit\ benefits–package|trugo\ credit\ benefits–packages|trugo\ credit\ benefits—program|trugo\ credit\ benefits—programs|trugo\ credit\ benefits—plan|trugo\ credit\ benefits—plans|trugo\ credit\ benefits—package|trugo\ credit\ benefits—packages|trugo\ credit\ benefit—plans|trugo\ credit\ benefit—packages|trugo\ credit\ benefit\-perk|trugo\ credit\ benefit\-perks|trugo\ credit\ benefits\-perk|trugo\ credit\ benefit\-scheme|trugo\ credit\ benefit\-schemes|trugo\ credit\ benefit\-option|trugo\ credit\ benefit\-options|trugo\ credit\ benefit\-policy|trugo\ credit\ benefit\-policies|trugo\ credit\ benefit\-entitlement|trugo\ credit\ benefit\-reimbursement|trugo\ credit\ benefit\-stipend|trugo\ credit\ benefit\-allowance|a\ trugo\ credit\ benefit\ plan|a\ trugo\ credit\ benefit\ plans|a\ trugo\ credit\ benefit\ package|a\ trugo\ credit\ benefit\ packages|a\ trugo\ credit\ benefits\ plan|a\ trugo\ credit\ benefits\ package|a\ trugo\ credit\ benefit\ perk|a\ trugo\ credit\ benefit\ scheme|a\ trugo\ credit\ benefit\ policy|the\ trugo\ credit\ benefit\ plan|the\ trugo\ credit\ benefit\ package|the\ trugo\ credit\ benefits\ plan|the\ trugo\ credit\ benefits\ package|the\ trugo\ credit\ benefit\ perk|the\ trugo\ credit\ benefit\ scheme|trugo\ credit\ benefit\ today|trugo\ credit\ benefits\ today|trugo\ credit\ benefit\ now|trugo\ credit\ benefits\ now|trugo\ credit\ benefit\ plan\ today|trugo\ credit\ benefit\ program\ today|trugo\ credit\ benefit\ of\ \$400|trugo\ credit\ benefits\ of\ \$400|trugo\ credit\ benefit\ worth\ \$400|trugo\ credit\ benefits\ worth\ \$400|trugo\ credit\ benefit\ up\ to\ \$400|trugo\ credit\ benefits\ up\ to\ \$400|trugo\ credit\ benefit\ of\ \$600|trugo\ credit\ benefits\ of\ \$600|trugo\ credit\ benefit\ worth\ \$600|trugo\ credit\ benefits\ worth\ \$600|trugo\ credit\ benefit\ up\ to\ \$600|trugo\ credit\ benefits\ up\ to\ \$600|trugo\ credit\ benefit\ of\ \$800|trugo\ credit\ benefits\ of\ \$800|trugo\ credit\ benefit\ worth\ \$800|trugo\ credit\ benefits\ worth\ \$800|trugo\ credit\ benefit\ up\ to\ \$800|trugo\ credit\ benefits\ up\ to\ \$800|trugo\ credit\ benefit\ for\ dads|trugo\ credit\ benefits\ for\ dads|trugo\ credit\ benefit\ for\ fathers|trugo\ credit\ benefits\ for\ fathers|trugo\ credit\ benefits\ for\ parents|trugo\ credit\ benefit\ for\ crew|trugo\ credit\ benefits\ for\ crew|trugo\ credit\ benefit\ for\ aides|trugo\ credit\ benefits\ for\ aides|trugo\ credit\ benefit\ for\ temps|trugo\ credit\ benefits\ for\ temps|trugo\ credit\ benefit\ for\ helpers|trugo\ credit\ benefits\ for\ helpers|trugo\ credit\ benefit\ for\ apprentices|trugo\ credit\ benefits\ for\ apprentices|trugo\ credit\ benefit\ for\ applicants|trugo\ credit\ benefits\ for\ applicants|trugo\ credit\ benefit\ for\ candidates|trugo\ credit\ benefits\ for\ candidates|trugo\ credit\ benefit\ for\ executives|trugo\ credit\ benefits\ for\ executives|trugo\ credit\ benefit\ bonus|trugo\ credit\ benefits\ bonus|trugo\ credit\ benefit\ grant|trugo\ credit\ benefits\ grant|trugo\ credit\ benefit\ points|trugo\ credit\ benefits\ points|trugo\ credit\ benefit\ reward|trugo\ credit\ benefits\ reward|trugo\ credit\ benefit\ coverage|trugo\ credit\ benefits\ coverage|trugo\ credit\ benefit\ fund|trugo\ credit\ benefits\ fund|trugo\ credit\ benefit\ support|trugo\ credit\ benefits\ support|additional\ trugo\ credit\ benefit|additional\ trugo\ credit\ benefits|extra\ trugo\ credit\ benefit|extra\ trugo\ credit\ benefits|trugo\ credit\ benefit\ \$400|trugo\ credit\ benefits\ \$400|trugo\ credit\ benefit\ \$600|trugo\ credit\ benefits\ \$600|trugo\ credit\ benefit\ \$800|trugo\ credit\ benefits\ \$800|trugo\ credit\ benefit\ \$900|trugo\ credit\ benefits\ \$900|trugo\ credit\ benefit\ of\ \$900|trugo\ credit\ benefits\ of\ \$900|trugo\ credit\ benefit\ worth\ \$900|trugo\ credit\ benefits\ worth\ \$900|trugo\ credit\ benefit\ up\ to\ \$900|trugo\ credit\ benefits\ up\ to\ \$900|trugo\ credit\ benefit\ for\ moms|trugo\ credit\ benefits\ for\ moms|trugo\ credit\ benefit\ for\ mothers|trugo\ credit\ benefits\ for\ mothers|trugo\ credit\ benefit\ for\ kids|trugo\ credit\ benefits\ for\ kids|trugo\ credit\ benefit\ for\ children|trugo\ credit\ benefits\ for\ children|trugo\ credit\ benefit\ for\ seniors|trugo\ credit\ benefits\ for\ seniors|trugo\ credit\ benefit\ for\ retirees|trugo\ credit\ benefits\ for\ retirees|trugo\ credit\ benefit\ for\ veterans|trugo\ credit\ benefits\ for\ veterans|trugo\ credit\ benefit\ for\ spouses|trugo\ credit\ benefits\ for\ spouses|trugo\ credit\ benefit\ for\ partners|trugo\ credit\ benefits\ for\ partners|trugo\ credit\ benefit\ for\ families|trugo\ credit\ benefits\ for\ families|trugo\ credit\ benefit\ for\ dependents|trugo\ credit\ benefits\ for\ dependents|trugo\ credit\ benefit\ card|trugo\ credit\ benefits\ card|trugo\ credit\ benefit\ pass|trugo\ credit\ benefits\ pass|trugo\ credit\ benefit\ access|trugo\ credit\ benefits\ access|trugo\ credit\ benefit\ entry|trugo\ credit\ benefits\ entry|trugo\ credit\ benefit\ \$1000|trugo\ credit\ benefits\ \$1000|trugo\ credit\ benefit\ worth\ \$1000|trugo\ credit\ benefits\ worth\ \$1000|trugo\ credit\ benefit\ up\ to\ \$1000|trugo\ credit\ benefits\ up\ to\ \$1000|trugo\ credit\ benefit\ \$125|trugo\ credit\ benefits\ \$125|trugo\ credit\ benefit\ \$175|trugo\ credit\ benefits\ \$175|trugo\ credit\ benefit\ for\ grandparents|trugo\ credit\ benefits\ for\ grandparents|trugo\ credit\ benefit\ for\ toddlers|trugo\ credit\ benefits\ for\ toddlers|trugo\ credit\ benefit\ for\ infants|trugo\ credit\ benefits\ for\ infants|trugo\ credit\ benefit\ for\ babies|trugo\ credit\ benefits\ for\ babies|trugo\ credit\ benefit\ for\ teens|trugo\ credit\ benefits\ for\ teens|trugo\ credit\ benefit\ for\ teenagers|trugo\ credit\ benefits\ for\ teenagers|trugo\ credit\ benefit\ for\ adults|trugo\ credit\ benefits\ for\ adults|trugo\ credit\ benefit\ for\ women|trugo\ credit\ benefits\ for\ women|trugo\ credit\ benefit\ for\ men|trugo\ credit\ benefits\ for\ men|trugo\ credit\ benefit\ for\ girls|trugo\ credit\ benefits\ for\ girls|trugo\ credit\ benefit\ for\ boys|trugo\ credit\ benefits\ for\ boys|trugo\ credit\ benefit\ ticket|trugo\ credit\ benefits\ ticket|trugo\ credit\ benefits\ voucher|trugo\ credit\ benefit\ membership|trugo\ credit\ benefits\ membership|trugo\ credit\ benefit\ subscription|trugo\ credit\ benefits\ subscription|trugo\ credit\ benefit\ \$1500|trugo\ credit\ benefits\ \$1500|trugo\ credit\ benefit\ worth\ \$1500|trugo\ credit\ benefits\ worth\ \$1500|trugo\ credit\ benefit\ up\ to\ \$1500|trugo\ credit\ benefits\ up\ to\ \$1500|trugo\ credit\ benefit\ \$225|trugo\ credit\ benefits\ \$225|trugo\ credit\ benefit\ \$275|trugo\ credit\ benefits\ \$275|trugo\ credit\ benefit\ is\ included|trugo\ credit\ benefits\ are\ included|trugo\ credit\ benefit\ is\ provided|trugo\ credit\ benefits\ are\ provided|trugo\ credit\ benefit\ \-\ included|trugo\ credit\ benefits\ \-\ included|trugo\ credit\ benefit\ \-\ provided|trugo\ credit\ benefits\ \-\ provided|a\ monthly\ trugo\ credit\ benefit|a\ monthly\ trugo\ credit\ benefits|the\ monthly\ trugo\ credit\ benefit|trugo\ credit\ benefit\ per\ month|trugo\ credit\ benefits\ per\ month|trugo\ credit\ benefit\ per\ year|trugo\ credit\ benefits\ per\ year|trugo\ credit\ benefit\ \(worth\ \$100\)|trugo\ credit\ benefits\ \(worth\ \$100\)|trugo\ credit\ benefit\ \&\ more|trugo\ credit\ benefits\ \&\ more|trugo\ credit\ benefit\ from\ day\ one|trugo\ credit\ benefits\ from\ day\ one|trugo\ credit\ benefit\ for\ every\ employee|trugo\ credit\ benefits\ for\ every\ employee|trugo\ credit\ benefit\ for\ each\ employee|trugo\ credit\ benefits\ for\ each\ employee|trugo\ credit\ benefit\ for\ every\ worker|trugo\ credit\ benefits\ for\ every\ worker|trugo\ credit\ benefit\ for\ each\ worker|trugo\ credit\ benefits\ for\ each\ worker|trugo\ credit\ benefit\ for\ employee|trugo\ credit\ benefits\ for\ employee|trugo\ credit\ benefit\ for\ worker|trugo\ credit\ benefits\ for\ worker|trugo\ credit\ benefit\ for\ all\ the\ staff|trugo\ credit\ benefits\ for\ all\ the\ staff|trugo\ credit\ benefit\ for\ all\ the\ employees|trugo\ credit\ benefits\ for\ all\ the\ employees|trugo\ credit\ benefit\ perks|trugo\ credit\ benefits\ perks|trugo\ credit\ benefit\ weekly|trugo\ credit\ benefits\ weekly|trugo\ credit\ benefit\ \$700|trugo\ credit\ benefits\ \$700|trugo\ credit\ benefit\ \$500|trugo\ credit\ benefits\ \$500|trugo\ credit\ benefit\ worth\ \$950|trugo\ credit\ benefits\ worth\ \$950|trugo\ credit\ benefit\ worth\ \$700|trugo\ credit\ benefits\ worth\ \$700|trugo\ credit\ benefit\ up\ to\ \$700|trugo\ credit\ benefits\ up\ to\ \$700|trugo\ credit\ benefit\ for\ sons|trugo\ credit\ benefits\ for\ sons|trugo\ credit\ benefit\ for\ daughters|trugo\ credit\ benefits\ for\ daughters|trugo\ credit\ benefit\ for\ siblings|trugo\ credit\ benefits\ for\ siblings|trugo\ credit\ benefit\ for\ brothers|trugo\ credit\ benefits\ for\ brothers|trugo\ credit\ benefit\ for\ sisters|trugo\ credit\ benefits\ for\ sisters|trugo\ credit\ benefit\ for\ husbands|trugo\ credit\ benefits\ for\ husbands|trugo\ credit\ benefit\ for\ wives|trugo\ credit\ benefits\ for\ wives|trugo\ credit\ benefit\ for\ grandchildren|trugo\ credit\ benefits\ for\ grandchildren|trugo\ credit\ benefit\ for\ nieces|trugo\ credit\ benefits\ for\ nieces|trugo\ credit\ benefit\ for\ nephews|trugo\ credit\ benefits\ for\ nephews|trugo\ credit\ benefit\ for\ uncles|trugo\ credit\ benefits\ for\ uncles|trugo\ credit\ benefit\ for\ aunts|trugo\ credit\ benefits\ for\ aunts|trugo\ credit\ benefit\ for\ cousins|trugo\ credit\ benefits\ for\ cousins|trugo\ credit\ benefit\ wallet|trugo\ credit\ benefits\ wallet|trugo\ credit\ benefit\ gift|trugo\ credit\ benefits\ gift|trugo\ credit\ benefit\ coupon|trugo\ credit\ benefits\ coupon|trugo\ credit\ benefit\ deal|trugo\ credit\ benefits\ deal|trugo\ credit\ benefit\ credit\ card|trugo\ credit\ benefits\ credit\ card|trugo\ credit\ benefit\ gift\ card|trugo\ credit\ benefits\ gift\ card|trugo\ credit\ benefit\ \$2000|trugo\ credit\ benefits\ \$2000|trugo\ credit\ benefit\ worth\ \$2000|trugo\ credit\ benefits\ worth\ \$2000|trugo\ credit\ benefit\ up\ to\ \$2000|trugo\ credit\ benefits\ up\ to\ \$2000|trugo\ credit\ benefit\ \$325|trugo\ credit\ benefits\ \$325|trugo\ credit\ benefit\ \$375|trugo\ credit\ benefits\ \$375|trugo\ credit\ benefit…|trugo\ credit\ benefits…|trugo\ credit\ benefit\ …|trugo\ credit\ benefits\ …|trugo\ credit\ benefit\-|trugo\ credit\ benefits\-|trugo\ credit\ benefit\ \-|trugo\ credit\ benefits\ \-|trugo\ credit\ benefit–|trugo\ credit\ benefits–|trugo\ credit\ benefit—|trugo\ credit\ benefits—|trugo\ credit\ benefit\ wallet\ for\ employees|trugo\ credit\ benefits\ wallet\ for\ employees|trugo\ credit\ benefit\ wallet\ for\ staff|trugo\ credit\ benefits\ wallet\ for\ staff|trugo\ credit\ benefit\ for\ in\-laws|trugo\ credit\ benefits\ for\ in\-laws|trugo\ credit\ benefit\ for\ stepchildren|trugo\ credit\ benefits\ for\ stepchildren|trugo\ credit\ benefit\ for\ stepkids|trugo\ credit\ benefits\ for\ stepkids|trugo\ credit\ benefit\ for\ foster\ children|trugo\ credit\ benefits\ for\ foster\ children|trugo\ credit\ benefit\ for\ adopted\ children|trugo\ credit\ benefits\ for\ adopted\ children|trugo\ credit\ benefit\ for\ godchildren|trugo\ credit\ benefits\ for\ godchildren|trugo\ credit\ benefit\ for\ grandsons|trugo\ credit\ benefits\ for\ grandsons|trugo\ credit\ benefit\ for\ granddaughters|trugo\ credit\ benefits\ for\ granddaughters|trugo\ credit\ benefit\ for\ great\-grandchildren|trugo\ credit\ benefits\ for\ great\-grandchildren|trugo\ credit\ benefit\ for\ parents\-in\-law|trugo\ credit\ benefits\ for\ parents\-in\-law|trugo\ credit\ benefit\ for\ mothers\-in\-law|trugo\ credit\ benefits\ for\ mothers\-in\-law|trugo\ credit\ benefit\ for\ fathers\-in\-law|trugo\ credit\ benefits\ for\ fathers\-in\-law|trugo\ credit\ benefit\ for\ sisters\-in\-law|trugo\ credit\ benefits\ for\ sisters\-in\-law|trugo\ credit\ benefit\ for\ brothers\-in\-law|trugo\ credit\ benefits\ for\ brothers\-in\-law|trugo\ credit\ benefit\ check|trugo\ credit\ benefits\ check|trugo\ credit\ benefit\ payout|trugo\ credit\ benefits\ payout|trugo\ credit\ benefit\ app|trugo\ credit\ benefits\ app|trugo\ credit\ benefit\ portal|trugo\ credit\ benefits\ portal|trugo\ credit\ benefit\ account|trugo\ credit\ benefits\ account|trugo\ credit\ benefit\ balance|trugo\ credit\ benefits\ balance|trugo\ credit\ benefit\ \$2500|trugo\ credit\ benefits\ \$2500|trugo\ credit\ benefit\ worth\ \$2500|trugo\ credit\ benefits\ worth\ \$2500|trugo\ credit\ benefit\ up\ to\ \$2500|trugo\ credit\ benefits\ up\ to\ \$2500|trugo\ credit\ benefit\ \$100|trugo\ credit\ benefits\ \$100|trugo\ credit\ benefit\ \$425|trugo\ credit\ benefits\ \$425|trugo\ credit\ benefit\ \$475|trugo\ credit\ benefits\ \$475|trugo\ credit\ benefit\ each\ month|trugo\ credit\ benefits\ each\ month|trugo\ credit\ benefit\ every\ month|trugo\ credit\ benefits\ every\ month|trugo\ credit\ benefit\ each\ year|trugo\ credit\ benefits\ each\ year|trugo\ credit\ benefit\ every\ year|trugo\ credit\ benefits\ every\ year|trugo\ credit\ benefit\ each\ week|trugo\ credit\ benefits\ each\ week|trugo\ credit\ benefit\ every\ week|trugo\ credit\ benefits\ every\ week|trugo\ credit\ benefit\ each\ day|trugo\ credit\ benefits\ each\ day|trugo\ credit\ benefit\ every\ day|trugo\ credit\ benefits\ every\ day|trugo\ credit\ benefit\ per\ week|trugo\ credit\ benefits\ per\ week|trugo\ credit\ benefit\ per\ day|trugo\ credit\ benefits\ per\ day|trugo\ credit\ benefit;|trugo\ credit\ benefits;|trugo\ credit\ benefit,|trugo\ credit\ benefits,|trugo\ credit\ benefit\ check\ for\ employees|trugo\ credit\ benefits\ check\ for\ employees|trugo\ credit\ benefit\ account\ for\ staff|trugo\ credit\ benefits\ account\ for\ staff|free\ trugo\ credit\ benefits\ for\ all\ staff|free\ trugo\ credit\ benefit\ for\ all\ employees|free\ trugo\ credit\ benefits\ for\ all\ employees|free\ trugo\ credit\ benefits\ for\ team|free\ trugo\ credit\ benefit\ for\ volunteers|free\ trugo\ credit\ benefits\ for\ volunteers|free\ trugo\ credit\ benefit\ for\ workers|free\ trugo\ credit\ benefits\ for\ workers|free\ trugo\ credit\ benefit\ for\ everyone|free\ trugo\ credit\ benefits\ for\ everyone|free\ trugo\ credit\ benefit\ for\ team\ members|free\ trugo\ credit\ benefits\ for\ team\ members|free\ trugo\ credit\ benefit\ for\ colleagues|free\ trugo\ credit\ benefits\ for\ colleagues|includes\ trugo\ credit\ benefit\ for\ staff|includes\ trugo\ credit\ benefits\ for\ staff|includes\ trugo\ credit\ benefit\ for\ employees|includes\ trugo\ credit\ benefits\ for\ employees|includes\ trugo\ credit\ benefit\ for\ all\ staff|includes\ trugo\ credit\ benefits\ for\ all\ staff|includes\ trugo\ credit\ benefit\ for\ all\ employees|includes\ trugo\ credit\ benefits\ for\ all\ employees|includes\ trugo\ credit\ benefit\ for\ team|includes\ trugo\ credit\ benefits\ for\ team|includes\ trugo\ credit\ benefit\ for\ volunteers|includes\ trugo\ credit\ benefits\ for\ volunteers|includes\ trugo\ credit\ benefit\ for\ workers|includes\ trugo\ credit\ benefits\ for\ workers|includes\ trugo\ credit\ benefit\ for\ everyone|includes\ trugo\ credit\ benefits\ for\ everyone|includes\ trugo\ credit\ benefit\ for\ team\ members|includes\ trugo\ credit\ benefits\ for\ team\ members|includes\ trugo\ credit\ benefit\ for\ colleagues|includes\ trugo\ credit\ benefits\ for\ colleagues|with\ trugo\ credit\ benefit\ for\ staff|with\ trugo\ credit\ benefits\ for\ staff|with\ trugo\ credit\ benefit\ for\ employees|with\ trugo\ credit\ benefits\ for\ employees|with\ trugo\ credit\ benefit\ for\ all\ staff|with\ trugo\ credit\ benefits\ for\ all\ staff|with\ trugo\ credit\ benefit\ for\ all\ employees|with\ trugo\ credit\ benefits\ for\ all\ employees|with\ trugo\ credit\ benefit\ for\ team|with\ trugo\ credit\ benefits\ for\ team|with\ trugo\ credit\ benefit\ for\ volunteers|with\ trugo\ credit\ benefits\ for\ volunteers|with\ trugo\ credit\ benefit\ for\ workers|with\ trugo\ credit\ benefits\ for\ workers|with\ trugo\ credit\ benefit\ for\ everyone|with\ trugo\ credit\ benefits\ for\ everyone|with\ trugo\ credit\ benefit\ for\ team\ members|with\ trugo\ credit\ benefits\ for\ team\ members|with\ trugo\ credit\ benefit\ for\ colleagues|with\ trugo\ credit\ benefits\ for\ colleagues|our\ trugo\ credit\ benefits\ for\ employees|our\ trugo\ credit\ benefit\ for\ all\ staff|our\ trugo\ credit\ benefits\ for\ all\ staff|our\ trugo\ credit\ benefit\ for\ all\ employees|our\ trugo\ credit\ benefits\ for\ all\ employees|our\ trugo\ credit\ benefits\ for\ team|our\ trugo\ credit\ benefit\ for\ volunteers|our\ trugo\ credit\ benefits\ for\ volunteers|our\ trugo\ credit\ benefit\ for\ workers|our\ trugo\ credit\ benefits\ for\ workers|our\ trugo\ credit\ benefit\ for\ everyone|our\ trugo\ credit\ benefits\ for\ everyone|our\ trugo\ credit\ benefit\ for\ team\ members|our\ trugo\ credit\ benefits\ for\ team\ members|our\ trugo\ credit\ benefit\ for\ colleagues|our\ trugo\ credit\ benefits\ for\ colleagues|your\ trugo\ credit\ benefits\ for\ staff|your\ trugo\ credit\ benefit\ for\ employees|your\ trugo\ credit\ benefits\ for\ employees|your\ trugo\ credit\ benefit\ for\ all\ staff|your\ trugo\ credit\ benefits\ for\ all\ staff|your\ trugo\ credit\ benefit\ for\ all\ employees|your\ trugo\ credit\ benefits\ for\ all\ employees|your\ trugo\ credit\ benefit\ for\ team|your\ trugo\ credit\ benefits\ for\ team|your\ trugo\ credit\ benefit\ for\ volunteers|your\ trugo\ credit\ benefits\ for\ volunteers|your\ trugo\ credit\ benefit\ for\ workers|your\ trugo\ credit\ benefits\ for\ workers|your\ trugo\ credit\ benefit\ for\ everyone|your\ trugo\ credit\ benefits\ for\ everyone|your\ trugo\ credit\ benefit\ for\ team\ members|your\ trugo\ credit\ benefits\ for\ team\ members|your\ trugo\ credit\ benefit\ for\ colleagues|your\ trugo\ credit\ benefits\ for\ colleagues|trugo\ credit\ benefit\ for\ widows|trugo\ credit\ benefits\ for\ widows|trugo\ credit\ benefit\ for\ widowers|trugo\ credit\ benefits\ for\ widowers|trugo\ credit\ benefit\ for\ orphans|trugo\ credit\ benefits\ for\ orphans|trugo\ credit\ benefit\ for\ foster\ parents|trugo\ credit\ benefits\ for\ foster\ parents|trugo\ credit\ benefit\ for\ single\ parents|trugo\ credit\ benefits\ for\ single\ parents|trugo\ credit\ benefit\ for\ new\ parents|trugo\ credit\ benefits\ for\ new\ parents|trugo\ credit\ benefit\ for\ expecting\ mothers|trugo\ credit\ benefits\ for\ expecting\ mothers|trugo\ credit\ benefit\ for\ pregnant\ women|trugo\ credit\ benefits\ for\ pregnant\ women|trugo\ credit\ benefit\ helpline|trugo\ credit\ benefits\ helpline|trugo\ credit\ benefit\ hotline|trugo\ credit\ benefits\ hotline|trugo\ credit\ benefit\ center|trugo\ credit\ benefits\ center|trugo\ credit\ benefit\ centre|trugo\ credit\ benefits\ centre|trugo\ credit\ benefit\ office|trugo\ credit\ benefits\ office|trugo\ credit\ benefit\ desk|trugo\ credit\ benefits\ desk|trugo\ credit\ benefit\ line|trugo\ credit\ benefits\ line|trugo\ credit\ benefit\ \$3000|trugo\ credit\ benefits\ \$3000|trugo\ credit\ benefit\ worth\ \$3000|trugo\ credit\ benefits\ worth\ \$3000|trugo\ credit\ benefit\ up\ to\ \$3000|trugo\ credit\ benefits\ up\ to\ \$3000|trugo\ credit\ benefit\ \$525|trugo\ credit\ benefits\ \$525|trugo\ credit\ benefit\ \$575|trugo\ credit\ benefits\ \$575|trugo\ credit\ benefit\ twice\ a\ month|trugo\ credit\ benefits\ twice\ a\ month|trugo\ credit\ benefit\ twice\ a\ year|trugo\ credit\ benefits\ twice\ a\ year|trugo\ credit\ benefit\ once\ a\ month|trugo\ credit\ benefits\ once\ a\ month|trugo\ credit\ benefit\ once\ a\ year|trugo\ credit\ benefits\ once\ a\ year|trugo\ credit\ benefit\.\.|trugo\ credit\ benefits\.\.|free\ trugo\-credit\ benefit|free\ trugo\-credit\ benefits|includes\ trugo\-credit\ benefit|includes\ trugo\-credit\ benefits|with\ trugo\-credit\ benefit|with\ trugo\-credit\ benefits|our\ trugo\-credit\ benefit|our\ trugo\-credit\ benefits|your\ trugo\-credit\ benefit|your\ trugo\-credit\ benefits|a\ trugo\-credit\ benefits|the\ trugo\-credit\ benefit|monthly\ trugo\-credit\ benefit|monthly\ trugo\-credit\ benefits|annual\ trugo\-credit\ benefit|annual\ trugo\-credit\ benefits|generous\ trugo\-credit\ benefit|generous\ trugo\-credit\ benefits|paid\ trugo\-credit\ benefit|paid\ trugo\-credit\ benefits|trugo\-credit\ benefits\ for\ employees|trugo\-credit\ benefits\ for\ all\ staff|trugo\-credit\ benefits\ for\ all\ employees|trugo\-credit\ benefits\ for\ team|trugo\-credit\ benefit\ for\ volunteers|trugo\-credit\ benefits\ for\ volunteers|trugo\-credit\ benefit\ for\ workers|trugo\-credit\ benefits\ for\ workers|trugo\-credit\ benefit\ for\ everyone|trugo\-credit\ benefits\ for\ everyone|trugo\-credit\ benefit\ for\ team\ members|trugo\-credit\ benefits\ for\ team\ members|trugo\-credit\ benefit\ for\ colleagues|trugo\-credit\ benefits\ for\ colleagues|trugo\-credit\ benefit\ for\ contractors|trugo\-credit\ benefits\ for\ contractors|trugo\-credit\ benefit\ for\ interns|trugo\-credit\ benefits\ for\ interns|trugo\-credit\ benefit\ package|trugo\-credit\ benefits\ package|trugo\-credit\ benefit\ scheme|trugo\-credit\ benefits\ scheme|trugo\-credit\ benefit\ policy|trugo\-credit\ benefits\ policy|trugo\-credit\ benefit\ perk|trugo\-credit\ benefits\ perk|trugo\-credit\ benefit\ options|trugo\-credit\ benefits\ options|trugo\ credit\ benefit\ \$3500|trugo\ credit\ benefits\ \$3500|trugo\ credit\ benefit\ worth\ \$3500|trugo\ credit\ benefits\ worth\ \$3500|trugo\ credit\ benefit\ up\ to\ \$3500|trugo\ credit\ benefits\ up\ to\ \$3500|trugo\ credit\ benefit\ \$625|trugo\ credit\ benefits\ \$625|trugo\ credit\ benefit\ \$675|trugo\ credit\ benefits\ \$675|trugo\ credit\ benefit\ for\ stepparents|trugo\ credit\ benefits\ for\ stepparents|trugo\ credit\ benefit\ for\ stepmothers|trugo\ credit\ benefits\ for\ stepmothers|trugo\ credit\ benefit\ for\ stepfathers|trugo\ credit\ benefits\ for\ stepfathers|trugo\ credit\ benefit\ for\ godparents|trugo\ credit\ benefits\ for\ godparents|trugo\ credit\ benefit\ for\ godmothers|trugo\ credit\ benefits\ for\ godmothers|trugo\ credit\ benefit\ for\ godfathers|trugo\ credit\ benefits\ for\ godfathers|trugo\ credit\ benefit\ for\ boyfriends|trugo\ credit\ benefits\ for\ boyfriends|trugo\ credit\ benefit\ for\ girlfriends|trugo\ credit\ benefits\ for\ girlfriends|trugo\ credit\ benefit\ marketplace|trugo\ credit\ benefits\ marketplace|trugo\ credit\ benefit\ store|trugo\ credit\ benefits\ store|trugo\ credit\ benefit\ shop|trugo\ credit\ benefits\ shop|trugo\ credit\ benefit\ catalog|trugo\ credit\ benefits\ catalog|trugo\ credit\ benefit\ catalogue|trugo\ credit\ benefits\ catalogue|trugo\ credit\ benefit\ directory|trugo\ credit\ benefits\ directory|trugo\ credit\ benefit\ guide|trugo\ credit\ benefits\ guide|trugo\ credit\ benefit\ handbook|trugo\ credit\ benefits\ handbook|trugo\ credit\ benefit\ every\ other\ month|trugo\ credit\ benefits\ every\ other\ month|trugo\ credit\ benefit\ every\ other\ year|trugo\ credit\ benefits\ every\ other\ year|trugo\ credit\ benefit\ every\ other\ week|trugo\ credit\ benefits\ every\ other\ week|trugo\ credit\ benefit\ twice\ weekly|trugo\ credit\ benefits\ twice\ weekly|trugo\ credit\ benefit\ twice\ monthly|trugo\ credit\ benefits\ twice\ monthly|trugo\ credit\ benefit\ twice\ yearly|trugo\ credit\ benefits\ twice\ yearly|trugo\ credit\ benefit\ once\ weekly|trugo\ credit\ benefits\ once\ weekly|trugo\ credit\ benefits\.\.\.|"trugo\ credit\ benefit"|"trugo\ credit\ benefits"|'trugo\ credit\ benefit'|'trugo\ credit\ benefits'|“trugo\ credit\ benefit”|“trugo\ credit\ benefits”|‘trugo\ credit\ benefit’|‘trugo\ credit\ benefits’|\[trugo\ credit\ benefit\]|\[trugo\ credit\ benefits\]|\{trugo\ credit\ benefit\}|\{trugo\ credit\ benefits\}|«trugo\ credit\ benefit»|«trugo\ credit\ benefits»|\(trugo\ credit\ benefit|\(trugo\ credit\ benefits|\[trugo\ credit\ benefit|\[trugo\ credit\ benefits|trugo​\ credit\ benefit|trugo​\ credit\ benefits|trugo\ credit\ bene​fit|trugo\ credit\ bene​fits|trugo‌\ credit\ benefit|trugo‌\ credit\ benefits|trugo\ credit\ bene‌fit|trugo\ credit\ bene‌fits|trugo‍\ credit\ benefit|trugo‍\ credit\ benefits|trugo\ credit\ bene‍fit|trugo\ credit\ bene‍fits|trugo­\ credit\ benefit|trugo­\ credit\ benefits|trugo\ credit\ bene­fit|trugo\ credit\ bene­fits|trugo⁠\ credit\ benefit|trugo⁠\ credit\ benefits|trugo\ credit\ bene⁠fit|trugo\ credit\ bene⁠fits|trugo﻿\ credit\ benefit|trugo﻿\ credit\ benefits|trugo\ credit\ bene﻿fit|trugo\ credit\ bene﻿fits|trugo\ credit\ benefit\ \&\ perks|trugo\ credit\ benefits\ \&\ perks|trugo\ credit\ benefit\ \+\ perks|trugo\ credit\ benefits\ \+\ perks|trugo\ credit\ benefit\ \&\ benefits|trugo\ credit\ benefits\ \&\ benefits|trugo\ credit\ benefit\ \+\ benefits|trugo\ credit\ benefits\ \+\ benefits|trugo\ credit\ benefit\ \&\ extras|trugo\ credit\ benefits\ \&\ extras|trugo\ credit\ benefit\ \+\ extras|trugo\ credit\ benefits\ \+\ extras|plus\ trugo\ credit\ benefit|plus\ trugo\ credit\ benefits|plus\ trugo\ credit\ benefit\ program|plus\ trugo\ credit\ benefits\ program|also\ trugo\ credit\ benefit|also\ trugo\ credit\ benefits|also\ trugo\ credit\ benefit\ program|also\ trugo\ credit\ benefits\ program|our\ trugo\ credit\ benefit\ scheme|our\ trugo\ credit\ benefits\ scheme|our\ trugo\ credit\ benefit\ perk|our\ trugo\ credit\ benefits\ perk|your\ trugo\ credit\ benefits\ program|your\ trugo\ credit\ benefits\ plan|your\ trugo\ credit\ benefit\ package|your\ trugo\ credit\ benefits\ package|your\ trugo\ credit\ benefit\ scheme|your\ trugo\ credit\ benefits\ scheme|your\ trugo\ credit\ benefit\ perk|your\ trugo\ credit\ benefits\ perk|the\ trugo\ credit\ benefits\ program|the\ trugo\ credit\ benefits\ scheme|the\ trugo\ credit\ benefits\ perk|a\ trugo\ credit\ benefits\ scheme|a\ trugo\ credit\ benefits\ perk|free\ trugo\ credit\ benefit\ package|free\ trugo\ credit\ benefits\ package|free\ trugo\ credit\ benefit\ scheme|free\ trugo\ credit\ benefits\ scheme|free\ trugo\ credit\ benefit\ perk|free\ trugo\ credit\ benefits\ perk|staff\ trugo\ credit\ benefits\ program|staff\ trugo\ credit\ benefit\ plan|staff\ trugo\ credit\ benefits\ plan|staff\ trugo\ credit\ benefit\ package|staff\ trugo\ credit\ benefits\ package|staff\ trugo\ credit\ benefit\ scheme|staff\ trugo\ credit\ benefits\ scheme|staff\ trugo\ credit\ benefit\ perk|staff\ trugo\ credit\ benefits\ perk|employee\ trugo\ credit\ benefits\ plan|employee\ trugo\ credit\ benefit\ package|employee\ trugo\ credit\ benefits\ package|employee\ trugo\ credit\ benefit\ scheme|employee\ trugo\ credit\ benefits\ scheme|employee\ trugo\ credit\ benefit\ perk|employee\ trugo\ credit\ benefits\ perk|monthly\ trugo\ credit\ benefit\ scheme|monthly\ trugo\ credit\ benefits\ scheme|monthly\ trugo\ credit\ benefit\ perk|monthly\ trugo\ credit\ benefits\ perk|annual\ trugo\ credit\ benefits\ program|annual\ trugo\ credit\ benefits\ plan|annual\ trugo\ credit\ benefits\ package|annual\ trugo\ credit\ benefit\ scheme|annual\ trugo\ credit\ benefits\ scheme|annual\ trugo\ credit\ benefit\ perk|annual\ trugo\ credit\ benefits\ perk|generous\ trugo\ credit\ benefits\ plan|generous\ trugo\ credit\ benefits\ package|generous\ trugo\ credit\ benefit\ scheme|generous\ trugo\ credit\ benefits\ scheme|generous\ trugo\ credit\ benefit\ perk|generous\ trugo\ credit\ benefits\ perk|paid\ trugo\ credit\ benefit\ program|paid\ trugo\ credit\ benefits\ program|paid\ trugo\ credit\ benefit\ plan|paid\ trugo\ credit\ benefits\ plan|paid\ trugo\ credit\ benefit\ package|paid\ trugo\ credit\ benefits\ package|paid\ trugo\ credit\ benefit\ scheme|paid\ trugo\ credit\ benefits\ scheme|paid\ trugo\ credit\ benefit\ perk|paid\ trugo\ credit\ benefits\ perk|includes\ trugo\ credit\ benefits\ program|includes\ trugo\ credit\ benefit\ plan|includes\ trugo\ credit\ benefits\ plan|includes\ trugo\ credit\ benefit\ package|includes\ trugo\ credit\ benefits\ package|includes\ trugo\ credit\ benefit\ scheme|includes\ trugo\ credit\ benefits\ scheme|includes\ trugo\ credit\ benefit\ perk|includes\ trugo\ credit\ benefits\ perk|with\ trugo\ credit\ benefit\ program|with\ trugo\ credit\ benefits\ program|with\ trugo\ credit\ benefit\ plan|with\ trugo\ credit\ benefits\ plan|with\ trugo\ credit\ benefit\ package|with\ trugo\ credit\ benefits\ package|with\ trugo\ credit\ benefit\ scheme|with\ trugo\ credit\ benefits\ scheme|with\ trugo\ credit\ benefit\ perk|with\ trugo\ credit\ benefits\ perk|trugo\ credit\ benefit\ for\ fiances|trugo\ credit\ benefits\ for\ fiances|trugo\ credit\ benefit\ for\ fiancees|trugo\ credit\ benefits\ for\ fiancees|trugo\ credit\ benefit\ for\ roommates|trugo\ credit\ benefits\ for\ roommates|trugo\ credit\ benefit\ for\ housemates|trugo\ credit\ benefits\ for\ housemates|trugo\ credit\ benefit\ for\ neighbors|trugo\ credit\ benefits\ for\ neighbors|trugo\ credit\ benefit\ for\ neighbours|trugo\ credit\ benefits\ for\ neighbours|trugo\ credit\ benefit\ for\ guests|trugo\ credit\ benefits\ for\ guests|trugo\ credit\ benefit\ for\ visitors|trugo\ credit\ benefits\ for\ visitors|trugo\ credit\ benefit\ lounge|trugo\ credit\ benefits\ lounge|trugo\ credit\ benefit\ room|trugo\ credit\ benefits\ room|trugo\ credit\ benefit\ space|trugo\ credit\ benefits\ space|trugo\ credit\ benefit\ area|trugo\ credit\ benefits\ area|trugo\ credit\ benefit\ zone|trugo\ credit\ benefits\ zone|trugo\ credit\ benefit\ corner|trugo\ credit\ benefits\ corner|trugo\ credit\ benefit\ hub|trugo\ credit\ benefits\ hub|trugo\ credit\ benefit\ club|trugo\ credit\ benefits\ club|trugo\ credit\ benefit\ \$4000|trugo\ credit\ benefits\ \$4000|trugo\ credit\ benefit\ worth\ \$4000|trugo\ credit\ benefits\ worth\ \$4000|trugo\ credit\ benefit\ up\ to\ \$4000|trugo\ credit\ benefits\ up\ to\ \$4000|trugo\ credit\ benefit\ \$725|trugo\ credit\ benefits\ \$725|trugo\ credit\ benefit\ \$775|trugo\ credit\ benefits\ \$775|trugo\ credit\ benefit\ every\ fortnight|trugo\ credit\ benefits\ every\ fortnight|trugo\ credit\ benefit\ fortnightly|trugo\ credit\ benefits\ fortnightly|trugo\ credit\ benefit\ biweekly|trugo\ credit\ benefits\ biweekly|trugo\ credit\ benefit\ every\ two\ weeks|trugo\ credit\ benefits\ every\ two\ weeks|trugo\ credit\ benefit\ every\ two\ months|trugo\ credit\ benefits\ every\ two\ months|trugo\ credit\ benefit\~|trugo\ credit\ benefits\~|trugo\ credit\ benefit\*|trugo\ credit\ benefits\*|trugo\ credit\ benefit\ for\ landlords|trugo\ credit\ benefits\ for\ landlords|trugo\ credit\ benefit\ for\ landladies|trugo\ credit\ benefits\ for\ landladies|trugo\ credit\ benefit\ for\ tenants|trugo\ credit\ benefits\ for\ tenants|trugo\ credit\ benefit\ for\ renters|trugo\ credit\ benefits\ for\ renters|trugo\ credit\ benefit\ for\ homeowners|trugo\ credit\ benefits\ for\ homeowners|trugo\ credit\ benefit\ for\ residents|trugo\ credit\ benefits\ for\ residents|trugo\ credit\ benefit\ for\ occupants|trugo\ credit\ benefits\ for\ occupants|trugo\ credit\ benefit\ for\ dwellers|trugo\ credit\ benefits\ for\ dwellers|trugo\ credit\ benefit\ for\ lodgers|trugo\ credit\ benefits\ for\ lodgers|trugo\ credit\ benefit\ for\ boarders|trugo\ credit\ benefits\ for\ boarders|trugo\ credit\ benefit\ arena|trugo\ credit\ benefits\ arena|trugo\ credit\ benefit\ stadium|trugo\ credit\ benefits\ stadium|trugo\ credit\ benefit\ venue|trugo\ credit\ benefits\ venue|trugo\ credit\ benefit\ campus|trugo\ credit\ benefits\ campus|trugo\ credit\ benefit\ facility|trugo\ credit\ benefits\ facility|trugo\ credit\ benefit\ complex|trugo\ credit\ benefits\ complex|trugo\ credit\ benefit\ pavilion|trugo\ credit\ benefits\ pavilion|trugo\ credit\ benefit\ terrace|trugo\ credit\ benefits\ terrace|trugo\ credit\ benefit\ balcony|trugo\ credit\ benefits\ balcony|trugo\ credit\ benefit\ deck|trugo\ credit\ benefits\ deck|trugo\ credit\ benefit\ patio|trugo\ credit\ benefits\ patio|trugo\ credit\ benefit\ \$4500|trugo\ credit\ benefits\ \$4500|trugo\ credit\ benefit\ worth\ \$4500|trugo\ credit\ benefits\ worth\ \$4500|trugo\ credit\ benefit\ up\ to\ \$4500|trugo\ credit\ benefits\ up\ to\ \$4500|trugo\ credit\ benefit\ \$825|trugo\ credit\ benefits\ \$825|trugo\ credit\ benefit\ \$875|trugo\ credit\ benefits\ \$875|trugo\ credit\ benefit\ each\ quarter|trugo\ credit\ benefits\ each\ quarter|trugo\ credit\ benefit\ per\ quarter|trugo\ credit\ benefits\ per\ quarter|trugo\ credit\ benefit\ every\ semester|trugo\ credit\ benefits\ every\ semester|trugo\ credit\ benefit\ each\ semester|trugo\ credit\ benefits\ each\ semester|trugo\ credit\ benefit\ per\ semester|trugo\ credit\ benefits\ per\ semester|trugo\ credit\ benefit\ every\ trimester|trugo\ credit\ benefits\ every\ trimester|trugo\ credit\ benefit\^|trugo\ credit\ benefits\^|trugo\ credit\ benefit\#|trugo\ credit\ benefits\#|trugo\ credit\ benefit@|trugo\ credit\ benefits@|•trugo\ credit\ benefit|•trugo\ credit\ benefits|\*\ trugo\ credit\ benefit|\*\ trugo\ credit\ benefits|>\ trugo\ credit\ benefit|>\ trugo\ credit\ benefits|—\ trugo\ credit\ benefit|—\ trugo\ credit\ benefits|–\ trugo\ credit\ benefit|–\ trugo\ credit\ benefits|enjoy\ trugo\ credit\ benefit|enjoy\ trugo\ credit\ benefits|enjoy\ trugo\ credit\ benefit\ program|enjoy\ trugo\ credit\ benefits\ program|get\ trugo\ credit\ benefit|get\ trugo\ credit\ benefits|get\ trugo\ credit\ benefit\ program|get\ trugo\ credit\ benefits\ program|receive\ trugo\ credit\ benefit|receive\ trugo\ credit\ benefits|receive\ trugo\ credit\ benefit\ program|receive\ trugo\ credit\ benefits\ program|offering\ trugo\ credit\ benefit|offering\ trugo\ credit\ benefits|offering\ trugo\ credit\ benefit\ program|offering\ trugo\ credit\ benefits\ program|providing\ trugo\ credit\ benefit|providing\ trugo\ credit\ benefits|providing\ trugo\ credit\ benefit\ program|providing\ trugo\ credit\ benefits\ program|featuring\ trugo\ credit\ benefit|featuring\ trugo\ credit\ benefits|featuring\ trugo\ credit\ benefit\ program|featuring\ trugo\ credit\ benefits\ program|trugo\ credit\ benefit\ \&\ rewards|trugo\ credit\ benefits\ \&\ rewards|trugo\ credit\ benefit\ \+\ rewards|trugo\ credit\ benefits\ \+\ rewards|trugo\ credit\ benefit\ \&\ savings|trugo\ credit\ benefits\ \&\ savings|trugo\ credit\ benefit\ \+\ savings|trugo\ credit\ benefits\ \+\ savings|trugo\ credit\ benefit\ \&\ discounts|trugo\ credit\ benefits\ \&\ discounts|trugo\ credit\ benefit\ \+\ discounts|trugo\ credit\ benefits\ \+\ discounts|‹trugo\ credit\ benefit›|‹trugo\ credit\ benefits›|„trugo\ credit\ benefit“|„trugo\ credit\ benefits“|〈trugo\ credit\ benefit〉|〈trugo\ credit\ benefits〉|​trugo\ credit\ benefit|​trugo\ credit\ benefits|trugo\ credit\ benefit​|trugo\ credit\ benefits​|⁠trugo\ credit\ benefit|⁠trugo\ credit\ benefits|trugo\ credit\ benefit⁠|trugo\ credit\ benefits⁠|﻿trugo\ credit\ benefit|﻿trugo\ credit\ benefits|trugo\ credit\ benefit﻿|trugo\ credit\ benefits﻿|great\ trugo\ credit\ benefit|great\ trugo\ credit\ benefits|great\ trugo\ credit\ benefit\ program|discounted\ trugo\ credit\ benefit|discounted\ trugo\ credit\ benefits|discounted\ trugo\ credit\ benefit\ program|employer\-paid\ trugo\ credit\ benefit|employer\-paid\ trugo\ credit\ benefits|employer\-paid\ trugo\ credit\ benefit\ program|company\-paid\ trugo\ credit\ benefit|company\-paid\ trugo\ credit\ benefits|company\-paid\ trugo\ credit\ benefit\ program|exclusive\ trugo\ credit\ benefit|exclusive\ trugo\ credit\ benefits|exclusive\ trugo\ credit\ benefit\ program|premium\ trugo\ credit\ benefit|premium\ trugo\ credit\ benefits|premium\ trugo\ credit\ benefit\ program|trugo\ credit\ benefit\ after\ probation|trugo\ credit\ benefits\ after\ probation|trugo\ credit\ benefit\ for\ part\-time\ employees|trugo\ credit\ benefits\ for\ part\-time\ employees|trugo\ credit\ benefit\ for\ full\-time\ employees|trugo\ credit\ benefits\ for\ full\-time\ employees|trugo\ credit\ benefit\?\?|trugo\ credit\ benefits\?\?|trugo\ credit\ benefits!\?|trugo\ credit\ benefit\ for\ customers|trugo\ credit\ benefits\ for\ customers|trugo\ credit\ benefit\ for\ clients|trugo\ credit\ benefits\ for\ clients|trugo\ credit\ benefits\ for\ members|trugo\ credit\ benefit\ for\ subscribers|trugo\ credit\ benefits\ for\ subscribers|trugo\ credit\ benefit\ for\ patrons|trugo\ credit\ benefits\ for\ patrons|trugo\ credit\ benefit\ for\ shoppers|trugo\ credit\ benefits\ for\ shoppers|trugo\ credit\ benefit\ for\ buyers|trugo\ credit\ benefits\ for\ buyers|trugo\ credit\ benefit\ for\ users|trugo\ credit\ benefits\ for\ users|trugo\ credit\ benefit\ studio|trugo\ credit\ benefits\ studio|trugo\ credit\ benefit\ gymnasium|trugo\ credit\ benefits\ gymnasium|trugo\ credit\ benefit\ courtyard|trugo\ credit\ benefits\ courtyard|trugo\ credit\ benefit\ garden|trugo\ credit\ benefits\ garden|trugo\ credit\ benefit\ rooftop|trugo\ credit\ benefits\ rooftop|trugo\ credit\ benefit\ clubhouse|trugo\ credit\ benefits\ clubhouse|trugo\ credit\ benefit\ lodge|trugo\ credit\ benefits\ lodge|trugo\ credit\ benefit\ resort|trugo\ credit\ benefits\ resort|trugo\ credit\ benefit\ \$5000|trugo\ credit\ benefits\ \$5000|trugo\ credit\ benefit\ worth\ \$5000|trugo\ credit\ benefits\ worth\ \$5000|trugo\ credit\ benefit\ up\ to\ \$5000|trugo\ credit\ benefits\ up\ to\ \$5000|trugo\ credit\ benefit\ \$925|trugo\ credit\ benefits\ \$925|trugo\ credit\ benefit\ \$975|trugo\ credit\ benefits\ \$975|trugo\ credit\ benefit\ per\ annum|trugo\ credit\ benefits\ per\ annum|trugo\ credit\ benefit\ each\ trimester|trugo\ credit\ benefits\ each\ trimester|trugo\ credit\ benefit\ per\ trimester|trugo\ credit\ benefits\ per\ trimester|trugo\ credit\ benefit\ every\ academic\ year|trugo\ credit\ benefits\ every\ academic\ year|trugo\ credit\ benefit\ each\ academic\ year|trugo\ credit\ benefits\ each\ academic\ year|claim\ trugo\ credit\ benefit|claim\ trugo\ credit\ benefits|redeem\ trugo\ credit\ benefit|redeem\ trugo\ credit\ benefits|unlock\ trugo\ credit\ benefit|unlock\ trugo\ credit\ benefits|access\ trugo\ credit\ benefit|access\ trugo\ credit\ benefits|explore\ trugo\ credit\ benefit|explore\ trugo\ credit\ benefits|discover\ trugo\ credit\ benefit|discover\ trugo\ credit\ benefits|trugo\ credit\ benefit\ \&\ bonuses|trugo\ credit\ benefits\ \&\ bonuses|trugo\ credit\ benefit\ \+\ bonuses|trugo\ credit\ benefits\ \+\ bonuses|trugo\ credit\ benefit\ \&\ offers|trugo\ credit\ benefits\ \&\ offers|trugo\ credit\ benefit\ \+\ offers|trugo\ credit\ benefits\ \+\ offers|trugo\ credit\ benefit\ \&\ deals|trugo\ credit\ benefits\ \&\ deals|trugo\ credit\ benefit\ \+\ deals|trugo\ credit\ benefits\ \+\ deals|《trugo\ credit\ benefit》|《trugo\ credit\ benefits》|「trugo\ credit\ benefit」|「trugo\ credit\ benefits」|【trugo\ credit\ benefit】|【trugo\ credit\ benefits】|trugo\ credit\ benefit%|trugo\ credit\ benefits%|amazing\ trugo\ credit\ benefit|amazing\ trugo\ credit\ benefits|amazing\ trugo\ credit\ benefit\ program|wonderful\ trugo\ credit\ benefit|wonderful\ trugo\ credit\ benefits|wonderful\ trugo\ credit\ benefit\ program|outstanding\ trugo\ credit\ benefit|outstanding\ trugo\ credit\ benefits|outstanding\ trugo\ credit\ benefit\ program|exceptional\ trugo\ credit\ benefit|exceptional\ trugo\ credit\ benefits|exceptional\ trugo\ credit\ benefit\ program|special\ trugo\ credit\ benefit|special\ trugo\ credit\ benefits|special\ trugo\ credit\ benefit\ program|unique\ trugo\ credit\ benefit|unique\ trugo\ credit\ benefits|unique\ trugo\ credit\ benefit\ program|\$200\ trugo\ credit\ benefit|\$200\ trugo\ credit\ benefits|\$500\ trugo\ credit\ benefit|\$500\ trugo\ credit\ benefits|trugo\ credit\ benefit\ up\ to\ \$500|trugo\ credit\ benefits\ up\ to\ \$500|trugo\ credit\ benefit\ on\ fridays|trugo\ credit\ benefits\ on\ fridays|trugo\ credit\ benefit\ on\ weekends|trugo\ credit\ benefits\ on\ weekends|trugo\ credit\ benefit\ every\ friday|trugo\ credit\ benefit\ each\ friday|trugo\ credit\ benefit\ for\ athletes|trugo\ credit\ benefits\ for\ athletes|trugo\ credit\ benefit\ for\ players|trugo\ credit\ benefits\ for\ players|trugo\ credit\ benefit\ for\ coaches|trugo\ credit\ benefits\ for\ coaches|trugo\ credit\ benefit\ for\ referees|trugo\ credit\ benefits\ for\ referees|trugo\ credit\ benefit\ for\ spectators|trugo\ credit\ benefits\ for\ spectators|trugo\ credit\ benefit\ for\ fans|trugo\ credit\ benefits\ for\ fans|trugo\ credit\ benefit\ for\ supporters|trugo\ credit\ benefits\ for\ supporters|trugo\ credit\ benefit\ field|trugo\ credit\ benefits\ field|trugo\ credit\ benefit\ court|trugo\ credit\ benefits\ court|trugo\ credit\ benefit\ pitch|trugo\ credit\ benefits\ pitch|trugo\ credit\ benefit\ rink|trugo\ credit\ benefits\ rink|trugo\ credit\ benefit\ pool|trugo\ credit\ benefits\ pool|trugo\ credit\ benefit\ track|trugo\ credit\ benefits\ track|trugo\ credit\ benefit\ trail|trugo\ credit\ benefits\ trail|trugo\ credit\ benefit\ beach|trugo\ credit\ benefits\ beach|trugo\ credit\ benefit\ \$5500|trugo\ credit\ benefits\ \$5500|trugo\ credit\ benefit\ worth\ \$5500|trugo\ credit\ benefits\ worth\ \$5500|trugo\ credit\ benefit\ up\ to\ \$5500|trugo\ credit\ benefits\ up\ to\ \$5500|trugo\ credit\ benefit\ \$1025|trugo\ credit\ benefits\ \$1025|trugo\ credit\ benefit\ \$1075|trugo\ credit\ benefits\ \$1075|trugo\ credit\ benefit\ each\ season|trugo\ credit\ benefits\ each\ season|trugo\ credit\ benefit\ per\ season|trugo\ credit\ benefits\ per\ season|trugo\ credit\ benefit\ every\ term|trugo\ credit\ benefits\ every\ term|trugo\ credit\ benefit\ each\ term|trugo\ credit\ benefits\ each\ term|trugo\ credit\ benefit\ per\ term|trugo\ credit\ benefits\ per\ term|join\ trugo\ credit\ benefit|join\ trugo\ credit\ benefits|try\ trugo\ credit\ benefit|try\ trugo\ credit\ benefits|book\ trugo\ credit\ benefit|book\ trugo\ credit\ benefits|reserve\ trugo\ credit\ benefit|reserve\ trugo\ credit\ benefits|schedule\ trugo\ credit\ benefit|schedule\ trugo\ credit\ benefits|attend\ trugo\ credit\ benefit|attend\ trugo\ credit\ benefits|trugo\ credit\ benefit\ \&\ prizes|trugo\ credit\ benefits\ \&\ prizes|trugo\ credit\ benefit\ \+\ prizes|trugo\ credit\ benefits\ \+\ prizes|trugo\ credit\ benefit\ \&\ gifts|trugo\ credit\ benefits\ \&\ gifts|trugo\ credit\ benefit\ \+\ gifts|trugo\ credit\ benefits\ \+\ gifts|trugo\ credit\ benefit\ \&\ treats|trugo\ credit\ benefits\ \&\ treats|trugo\ credit\ benefit\ \+\ treats|trugo\ credit\ benefits\ \+\ treats|〔trugo\ credit\ benefit〕|〔trugo\ credit\ benefits〕|『trugo\ credit\ benefit』|『trugo\ credit\ benefits』|trugo\ credit\ benefit_|trugo\ credit\ benefits_|trugo\ credit\ benefit>|trugo\ credit\ benefits>|our\ weekly\ trugo\ credit\ benefit|our\ weekly\ trugo\ credit\ benefits|our\ monthly\ trugo\ credit\ benefit|our\ monthly\ trugo\ credit\ benefits|trugo\ credit\ benefits\ of\ \$75|weekly\ trugo\ credit\ benefits\ package|trugo\ credit\ benefit\ for\ casual\ staff|trugo\ credit\ benefits\ for\ casual\ staff|trugo\ credit\ benefit\ for\ agency\ staff|trugo\ credit\ benefits\ for\ agency\ staff|trugo\ credit\ benefit\ for\ associates|trugo\ credit\ benefits\ for\ associates|trugo\ credit\ benefit\ for\ consultants|trugo\ credit\ benefits\ for\ consultants|trugo\ credit\ benefit\ for\ bar\ staff|trugo\ credit\ benefits\ for\ bar\ staff|trugo\ credit\ benefit\ for\ leadership|trugo\ credit\ benefits\ for\ leadership|trugo\ credit\ benefit\ for\ supervisors|trugo\ credit\ benefits\ for\ supervisors|trugo\ credit\ benefit\ of\ 200\ dollars|trugo\ credit\ benefits\ of\ 200\ dollars|trugo\ credit\ benefit\ for\ employees\ only|trugo\ credit\ benefits\ for\ employees\ only|trugo\ credit\ benefit\ up\ to\ \$50|trugo\ credit\ benefits\ up\ to\ \$50|trugo\ credit\ benefit\ \$50|trugo\ credit\ benefits\ \$50|trugo\ credit\ benefit\ \-\ free|trugo\ credit\ benefits\ \-\ free|trugo\ credit\ benefit\ starting\ now|trugo\ credit\ benefits\ starting\ now|unlimited\ trugo\ credit\ benefit|unlimited\ trugo\ credit\ benefits|unlimited\ trugo\ credit\ benefit\ program|full\ trugo\ credit\ benefit|full\ trugo\ credit\ benefits|full\ trugo\ credit\ benefit\ program|comprehensive\ trugo\ credit\ benefit|comprehensive\ trugo\ credit\ benefits|comprehensive\ trugo\ credit\ benefit\ program|onsite\ trugo\ credit\ benefit|onsite\ trugo\ credit\ benefits|onsite\ trugo\ credit\ benefit\ program|on\-site\ trugo\ credit\ benefit|on\-site\ trugo\ credit\ benefits|on\-site\ trugo\ credit\ benefit\ program|trugo\ credit\ benefit\ programme|trugo\ credit\ benefits\ programme|trugo\ credit\ benefit\ programmes|trugo\ credit\ benefit\ \(annual\)|trugo\ credit\ benefits\ \(annual\)|trugo\ credit\ benefit\ covered|trugo\ credit\ benefits\ covered|trugo\ credit\ benefit\ upon\ joining|trugo\ credit\ benefits\ upon\ joining|trugo\ credit\ benefit\ on\ joining|trugo\ credit\ benefit\ when\ you\ join|trugo\ credit\ benefit\ program:|trugo\ credit\ benefit\ program\?|trugo\ credit\ benefits\ program:|\*\*trugo\ credit\ benefit\ program\*\*|\*trugo\ credit\ benefit\ program\*|trugo\ credit\ benefit\ deals|trugo\ credit\ benefit\ offers|trugo\ credit\ benefits\ deals|trugo\ credit\ benefits\ offers|trugo\ credit\ benefit\ included\?|trugo\ credit\ benefits\ included\?|trugo\ credit\ benefit\ guaranteed|trugo\ credit\ benefits\ guaranteed|trugo\ credit\ benefit\ on\ us|trugo\ credit\ benefits\ on\ us|trugo\ credit\ benefit\ too|trugo\ credit\ benefits\ too|trugo\ credit\ benefit\ in\ pay|trugo\ credit\ benefits\ in\ pay|trugo\ credit\ benefit\ \(level\ 2\)|trugo\ credit\ benefits\ \(level\ 2\)|trugo\ credit\ benefit\ level\ 2|trugo\ credit\ benefits\ level\ 2|trugo\ credit\ benefit\ \(level\ 3\)|trugo\ credit\ benefit\ level\ 3|trugo\ credit\ benefit\ \(optional\)|trugo\ credit\ benefits\ \(optional\)|trugo\ credit\ benefit\ \(voluntary\)|trugo\ credit\ benefits\ \(voluntary\)|trugo\ credit\ benefit\ \(elective\)|trugo\ credit\ benefits\ \(elective\)|trugo\ credit\ benefit\ \(extra\)|trugo\ credit\ benefits\ \(extra\)|trugo\ credit\ benefit\ \(bonus\)|trugo\ credit\ benefits\ \(bonus\)|trugo\ credit\ benefit\ \(additional\)|trugo\ credit\ benefits\ \(additional\)|trugo\ credit\ benefit\ \(available\)|trugo\ credit\ benefits\ \(available\)|trugo\ credit\ benefit\ \(offered\)|trugo\ credit\ benefits\ \(offered\)|trugo\ credit\ benefit\ \(provided\)|trugo\ credit\ benefits\ \(provided\)|trugo\ credit\ benefit\ \(complimentary\)|trugo\ credit\ benefits\ \(complimentary\)|trugo\ credit\ benefit\ \(free\ of\ charge\)|trugo\ credit\ benefits\ \(free\ of\ charge\)|trugo\ credit\ benefit\ \(at\ no\ cost\)|trugo\ credit\ benefits\ \(at\ no\ cost\)|trugo\ credit\ benefit\ \(where\ applicable\)|trugo\ credit\ benefits\ \(where\ applicable\)|trugo\ credit\ benefit\ \(subject\ to\ availability\)|trugo\ credit\ benefits\ \(subject\ to\ availability\)|trugo\ credit\ benefit\ \(terms\ apply\)|trugo\ credit\ benefits\ \(terms\ apply\)|trugo\ credit\ benefit\ optional|trugo\ credit\ benefits\ optional|optional\ trugo\ credit\ benefit|optional\ trugo\ credit\ benefits|trugo\ credit\ optional\ benefit|trugo\ credit\ optional\ benefits|trugo\ credit\ benefit\ as\ an\ extra|trugo\ credit\ benefits\ as\ an\ extra|trugo\ credit\ benefit\ as\ a\ bonus|trugo\ credit\ benefits\ as\ a\ bonus|trugo\ credit\ benefit\ where\ applicable|trugo\ credit\ benefits\ where\ applicable|trugo\ credit\ benefit\ subject\ to\ availability|trugo\ credit\ benefits\ subject\ to\ availability|trugo\ credit\ benefit\ terms\ apply|trugo\ credit\ benefits\ terms\ apply|trugo\ credit\ benefit\ at\ no\ extra\ cost|trugo\ credit\ benefits\ at\ no\ extra\ cost|trugo\ credit\ benefit\ free\ of\ charge|trugo\ credit\ benefits\ free\ of\ charge|trugo\ credit\ benefit\ at\ no\ charge|trugo\ credit\ benefits\ at\ no\ charge|trugo\ credit\ benefit\ as\ part\ of\ compensation|trugo\ credit\ benefits\ as\ part\ of\ compensation|trugo\ credit\ benefit\ available\ now|trugo\ credit\ benefits\ available\ now|trugo\ credit\ benefit\ to\ employees|trugo\ credit\ benefits\ to\ employees|trugo\ credit\ benefit\ offering|trugo\ credit\ benefits\ offering|trugo\ credit\ benefit\ as\ well|trugo\ credit\ benefits\ as\ well|trugo\ credit\ benefit\ daily|trugo\ credit\ benefits\ daily|trugo\ credit\ benefit\ at\ work|trugo\ credit\ benefits\ at\ work|trugo\ credit\ benefit\ on\ site|trugo\ credit\ benefits\ on\ site|trugo\ credit\ benefit\ program\ at\ work|trugo\ credit\ benefit\ program\ on\ site|trugo\ credit\ benefit—included|trugo\ credit\ benefits—included|trugo\ credit\ benefit\ \&\ program|trugo\ credit\ benefits\ \&\ program|trugo\ credit\ benefit\ \(no\ cost\)|trugo\ credit\ benefits\ \(no\ cost\)|trugo\ credit\ benefit\ for\ the\ season|trugo\ credit\ benefits\ for\ the\ season|trugo\ credit\ benefit\ annual|trugo\ credit\ benefits\ annual|eligible\ for\ trugo\ credit\ benefit|eligible\ for\ trugo\ credit\ benefits|trugo\ credit\ benefit\ eligible|trugo\ credit\ benefits\ eligible|free\ trugo\ credit\ benefit\ \(optional\)|free\ trugo\ credit\ benefits\ \(optional\)|trugo\ credit\ benefit\ \(perk\)|trugo\ credit\ benefits\ \(perk\)|trugo\ credit\ benefit\ \(yearly\)|trugo\ credit\ benefits\ \(yearly\)|trugo\ credit\ benefit\ \(seasonal\)|trugo\ credit\ benefits\ \(seasonal\)|trugo\ credit\ benefit\ \(unlimited\)|trugo\ credit\ benefits\ \(unlimited\)|trugo\ credit\ benefit\ \(for\ all\)|trugo\ credit\ benefits\ \(for\ all\)|trugo\ credit\ benefit\ \(season\)|trugo\ credit\ benefits\ \(season\)|trugo\ credit\ benefit\ for\ cousin|trugo\ credit\ benefits\ for\ cousin|trugo\ credit\ benefit\ for\ son|trugo\ credit\ benefits\ for\ son|trugo\ credit\ benefit\ for\ daughter|trugo\ credit\ benefits\ for\ daughter|trugo\ credit\ benefit\ for\ brother|trugo\ credit\ benefits\ for\ brother|trugo\ credit\ benefit\ for\ sister|trugo\ credit\ benefits\ for\ sister|trugo\ credit\ benefit\ for\ husband|trugo\ credit\ benefits\ for\ husband|trugo\ credit\ benefit\ for\ wife|trugo\ credit\ benefits\ for\ wife|trugo\ credit\ benefit\ for\ niece|trugo\ credit\ benefits\ for\ niece|trugo\ credit\ benefit\ for\ nephew|trugo\ credit\ benefits\ for\ nephew|trugo\ credit\ benefit\ for\ uncle|trugo\ credit\ benefits\ for\ uncle|trugo\ credit\ benefit\ for\ aunt|trugo\ credit\ benefits\ for\ aunt|trugo\ credit\ benefit\ for\ grandchild|trugo\ credit\ benefits\ for\ grandchild|trugo\ credit\ benefit\ for\ sibling|trugo\ credit\ benefits\ for\ sibling|trugo\ credit\ benefit\ for\ parent|trugo\ credit\ benefits\ for\ parent|trugo\ credit\ benefit\ for\ mother|trugo\ credit\ benefits\ for\ mother|trugo\ credit\ benefit\ for\ father|trugo\ credit\ benefits\ for\ father|trugo\ credit\ benefit\ for\ child|trugo\ credit\ benefits\ for\ child|trugo\ credit\ benefit\ for\ spouse|trugo\ credit\ benefits\ for\ spouse|trugo\ credit\ benefit\ for\ partner|trugo\ credit\ benefits\ for\ partner|trugo\ credit\ benefit\ for\ dependent|trugo\ credit\ benefits\ for\ dependent|trugo\ credit\ benefit\ for\ retiree|trugo\ credit\ benefits\ for\ retiree|trugo\ credit\ benefit\ for\ veteran|trugo\ credit\ benefits\ for\ veteran|trugo\ credit\ benefit\ for\ senior|trugo\ credit\ benefits\ for\ senior|trugo\ credit\ benefit\ for\ grandparent|trugo\ credit\ benefits\ for\ grandparent|trugo\ credit\ benefit\ for\ toddler|trugo\ credit\ benefits\ for\ toddler|trugo\ credit\ benefit\ for\ infant|trugo\ credit\ benefits\ for\ infant|trugo\ credit\ benefit\ for\ baby|trugo\ credit\ benefits\ for\ baby|trugo\ credit\ benefit\ for\ teen|trugo\ credit\ benefits\ for\ teen|trugo\ credit\ benefit\ for\ teenager|trugo\ credit\ benefits\ for\ teenager|trugo\ credit\ benefit\ for\ adult|trugo\ credit\ benefits\ for\ adult|trugo\ credit\ benefit\ for\ woman|trugo\ credit\ benefits\ for\ woman|trugo\ credit\ benefit\ for\ man|trugo\ credit\ benefits\ for\ man|trugo\ credit\ benefit\ for\ girl|trugo\ credit\ benefits\ for\ girl|trugo\ credit\ benefit\ for\ boy|trugo\ credit\ benefits\ for\ boy|trugo\ credit\ benefit\ for\ your\ family|trugo\ credit\ benefits\ for\ your\ family|trugo\ credit\ benefit\ for\ family|trugo\ credit\ benefits\ for\ family|trugo\ credit\ benefit\ for\ your\ friends|trugo\ credit\ benefits\ for\ your\ friends|trugo\ credit\ benefit\ program\ included|trugo\ credit\ benefits\ program\ included|trugo\ credit\ benefit\ package\ included|trugo\ credit\ benefits\ package\ included|trugo\ credit\ benefit\ plan\ included|trugo\ credit\ benefits\ plan\ included|trugo\ credit\ benefit\ for\ coworkers|trugo\ credit\ benefits\ for\ coworkers|trugo\ credit\ benefit\ for\ co\-workers|trugo\ credit\ benefits\ for\ co\-workers|trugo\ credit\ benefit\ for\ coworker|trugo\ credit\ benefits\ for\ coworker|trugo\ credit\ benefit\ tomorrow|trugo\ credit\ benefits\ tomorrow|trugo\ credit\ benefit\ forever|trugo\ credit\ benefits\ forever|trugo\ credit\ benefit\ plus|trugo\ credit\ benefits\ plus|trugo\ credit\ benefit\ tonight|trugo\ credit\ benefits\ tonight|trugo\ credit\ benefit\ always|trugo\ credit\ benefits\ always|trugo\ credit\ benefit\ gym|trugo\ credit\ benefits\ gym|trugo\ credit\ benefit\ \(gym\)|trugo\ credit\ benefits\ \(gym\)|trugo\ credit\ benefit\ for\ friend|trugo\ credit\ benefits\ for\ friend|trugo\ credit\ benefit\ for\ friends|trugo\ credit\ benefits\ for\ friends|trugo\ credit\ benefit\ for\ grandma|trugo\ credit\ benefits\ for\ grandma|trugo\ credit\ benefit\ for\ grandpa|trugo\ credit\ benefits\ for\ grandpa|trugo\ credit\ benefit\ for\ roommate|trugo\ credit\ benefits\ for\ roommate|trugo\ credit\ benefit\ for\ boyfriend|trugo\ credit\ benefits\ for\ boyfriend|trugo\ credit\ benefit\ for\ girlfriend|trugo\ credit\ benefits\ for\ girlfriend|trugo\ credit\ benefit\ of\ \$650|trugo\ credit\ benefits\ of\ \$650|trugo\ credit\ benefit\ worth\ \$650|trugo\ credit\ benefits\ worth\ \$650|trugo\ credit\ benefit\ up\ to\ \$650|trugo\ credit\ benefits\ up\ to\ \$650|trugo\ credit\ benefit\ \$650|trugo\ credit\ benefits\ \$650|trugo\ credit\ benefit\ of\ \$750|trugo\ credit\ benefits\ of\ \$750|trugo\ credit\ benefit\ worth\ \$750|trugo\ credit\ benefits\ worth\ \$750|trugo\ credit\ benefit\ up\ to\ \$750|trugo\ credit\ benefits\ up\ to\ \$750|trugo\ credit\ benefit\ \$750|trugo\ credit\ benefits\ \$750|trugo\ credit\ benefit\ of\ \$850|trugo\ credit\ benefits\ of\ \$850|trugo\ credit\ benefit\ worth\ \$850|trugo\ credit\ benefits\ worth\ \$850|trugo\ credit\ benefit\ up\ to\ \$850|trugo\ credit\ benefits\ up\ to\ \$850|trugo\ credit\ benefit\ \$850|trugo\ credit\ benefits\ \$850|trugo\ credit\ benefit\ \(pool\)|trugo\ credit\ benefits\ \(pool\)|trugo\ credit\ benefit\ \(court\)|trugo\ credit\ benefits\ \(court\)|trugo\ credit\ benefit\ \(field\)|trugo\ credit\ benefits\ \(field\)|trugo\ credit\ benefit\ \(track\)|trugo\ credit\ benefits\ \(track\)|trugo\ credit\ benefit\ \(rink\)|trugo\ credit\ benefits\ \(rink\)|trugo\ credit\ benefit\ \(studio\)|trugo\ credit\ benefits\ \(studio\)|trugo\ credit\ benefit"|trugo\ credit\ benefits"|trugo\ credit\ benefit'|trugo\ credit\ benefits'|trugo\ credit\ benefit\]|trugo\ credit\ benefits\]|trugo\ credit\ benefit\}|trugo\ credit\ benefits\}|trugo\ credit\ benefit”|trugo\ credit\ benefits”|trugo\ credit\ benefit’|trugo\ credit\ benefits’|trugo\ credit\ benefit»|trugo\ credit\ benefits»|employer\ trugo\ credit\ benefit|employer\ trugo\ credit\ benefits|trugo\ credit\ benefit\ paid|trugo\ credit\ benefits\ paid|trugo\ credit\ benefit\ quarterly|trugo\ credit\ benefits\ quarterly|trugo\ credit\ benefit\ 2x\ a\ month|trugo\ credit\ benefits\ 2x\ a\ month|trugo\ credit\ benefit\ 2x\ per\ month|trugo\ credit\ benefits\ 2x\ per\ month|trugo\ credit\ benefit\ 2x\ monthly|trugo\ credit\ benefits\ 2x\ monthly|\-\ trugo\ credit\ benefit|\-\ trugo\ credit\ benefits|•\ trugo\ credit\ benefit|•\ trugo\ credit\ benefits|·\ trugo\ credit\ benefit|·\ trugo\ credit\ benefits|trugo\ credit\ benefit\ —|trugo\ credit\ benefits\ —|trugo\ credit\ benefit\ •|trugo\ credit\ benefits\ •|trugo\ credit\ benefit\ \(sauna\)|trugo\ credit\ benefits\ \(sauna\)|trugo\ credit\ benefit\ \(spa\)|trugo\ credit\ benefits\ \(spa\)|trugo\ credit\ benefit\ sauna|trugo\ credit\ benefits\ sauna|trugo\ credit\ benefit\ spa|trugo\ credit\ benefits\ spa|trugo\ credit\ benefit\ for\ pets|trugo\ credit\ benefits\ for\ pets|trugo\ credit\ benefit\ for\ pet|trugo\ credit\ benefits\ for\ pet|trugo\ credit\ benefit\ plus\ perks|trugo\ credit\ benefits\ plus\ perks|trugo\ credit\ benefit\ plus\ benefits|trugo\ credit\ benefits\ plus\ benefits|trugo\ credit\ benefit\ plus\ extras|trugo\ credit\ benefits\ plus\ extras|trugo\ credit\ benefit\ plus\ rewards|trugo\ credit\ benefits\ plus\ rewards|trugo\ credit\ benefit\ plus\ bonuses|trugo\ credit\ benefits\ plus\ bonuses|trugo\ credit\ benefit\ of\ \$450|trugo\ credit\ benefits\ of\ \$450|trugo\ credit\ benefit\ worth\ \$450|trugo\ credit\ benefits\ worth\ \$450|trugo\ credit\ benefit\ up\ to\ \$450|trugo\ credit\ benefits\ up\ to\ \$450|trugo\ credit\ benefit\ \$450|trugo\ credit\ benefits\ \$450|trugo\ credit\ benefit\ of\ \$550|trugo\ credit\ benefits\ of\ \$550|trugo\ credit\ benefit\ worth\ \$550|trugo\ credit\ benefits\ worth\ \$550|trugo\ credit\ benefit\ up\ to\ \$550|trugo\ credit\ benefits\ up\ to\ \$550|trugo\ credit\ benefit\ \$550|trugo\ credit\ benefits\ \$550|trugo\ credit\ benefit\ of\ \$350|trugo\ credit\ benefits\ of\ \$350|\$350\ trugo\ credit\ benefit|\$350\ trugo\ credit\ benefits|up\ to\ \$350\ trugo\ credit\ benefit|up\ to\ \$350\ trugo\ credit\ benefits|trugo\ credit\ benefit\ of\ \$1050|trugo\ credit\ benefits\ of\ \$1050|trugo\ credit\ benefit\ worth\ \$1050|trugo\ credit\ benefits\ worth\ \$1050|trugo\ credit\ benefit\ up\ to\ \$1050|trugo\ credit\ benefits\ up\ to\ \$1050|trugo\ credit\ benefit\ \$1050|trugo\ credit\ benefits\ \$1050|\$1050\ trugo\ credit\ benefit|\$1050\ trugo\ credit\ benefits|up\ to\ \$1050\ trugo\ credit\ benefit|up\ to\ \$1050\ trugo\ credit\ benefits|trugo\ credit\ benefit\ for\ dogs|trugo\ credit\ benefits\ for\ dogs|trugo\ credit\ benefit\ for\ cats|trugo\ credit\ benefits\ for\ cats|trugo\ credit\ benefit\ for\ pet\ owners|trugo\ credit\ benefits\ for\ pet\ owners|trugo\ credit\ benefit\ \(dogs\)|trugo\ credit\ benefits\ \(dogs\)|trugo\ credit\ benefit\ \(cats\)|trugo\ credit\ benefits\ \(cats\)|trugo\ credit\ benefit\ 3x\ a\ month|trugo\ credit\ benefits\ 3x\ a\ month|trugo\ credit\ benefit\ 3x\ per\ month|trugo\ credit\ benefits\ 3x\ per\ month|trugo\ credit\ benefit\ 3x\ monthly|trugo\ credit\ benefits\ 3x\ monthly|trugo\ credit\ benefit\ twice\ per\ month|trugo\ credit\ benefits\ twice\ per\ month|trugo\ credit\ benefit\ once\ per\ month|trugo\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
