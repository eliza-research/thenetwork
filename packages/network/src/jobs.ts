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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\ program|snorkeling\ allowance\ provided\ benefit|snorkeling\ allowance\ allowance\ benefit|snorkeling\ allowance\ stipend\ benefit|snorkeling\ allowance\ coverage\ benefit|snorkeling\ allowance\ benefit\ provided|employee\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ included|snorkeling\ allowance\ benefit\ package|includes\ snorkeling\ allowance\ benefit|free\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\-program|snorkeling\-allowance\ benefit\-program|snorkeling\ allowance\ benefit\ plan|snorkeling\ allowance\ benefit\ offered|snorkeling\ allowance\ benefits\ program|snorkeling\ allowance\-benefit|snorkeling\-allowance\ benefit|snorkeling\-allowance\-benefit|snorkeling\ allowance\-benefit\ program|snorkeling\ allowance\ benefits\ package|employee\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefits\ included|snorkeling\-allowance\ benefits|snorkeling\ allowance\ benefits\ plan|snorkeling\ allowance\ benefits\ offered|includes\ snorkeling\ allowance\ benefits|free\ snorkeling\ allowance\ benefits|a\ snorkeling\ allowance\ benefit|the\ snorkeling\ allowance\ benefit|\(snorkeling\ allowance\ benefit\)|snorkeling\ allowance\ benefit\?|snorkeling\ allowance\ benefit:|snorkeling–allowance\ benefit|a\ snorkeling\ allowance\ benefits|the\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ available|snorkeling\ allowance\ benefits\ available|our\ snorkeling\ allowance\ benefit|with\ snorkeling\ allowance\ benefit|snorkeling\ allowance–benefit|snorkeling\ allowance\ benefit\ for\ staff|snorkeling\ allowance\ benefits\ for\ staff|snorkeling—allowance\ benefit|snorkeling\ allowance—benefit|snorkeling—allowance\ benefits|snorkeling\ allowance—benefits|snorkeling–allowance\ benefits|snorkeling\ allowance–benefits|snorkeling\ allowance\-benefits|snorkeling\-allowance\-benefits|snorkeling\ allowance\-benefits\ program|snorkeling\-allowance\ benefits\ program|snorkeling\ allowance\ benefit\ for\ all\ employees|snorkeling\ allowance\ benefits\ for\ all\ employees|snorkeling\-allowance\ benefit\ program|snorkeling\-allowance\ benefit\ plan|snorkeling\-allowance\ benefits\ plan|snorkeling\ allowance\ benefit\ programs|snorkeling\ allowance\ benefits\ programs|snorkeling\ allowance\ benefits\-program|snorkeling–allowance\ benefit\ program|snorkeling—allowance\ benefit\ program|a\ snorkeling\ allowance\ benefit\ program|the\ snorkeling\ allowance\ benefit\ program|a\ snorkeling\ allowance\ benefits\ program|snorkeling–allowance–benefit|snorkeling–allowance–benefits|snorkeling—allowance—benefit|snorkeling\ allowance\ benefit\ for\ team|snorkeling\ allowance\ benefits\ for\ team|including\ snorkeling\ allowance\ benefit|including\ snorkeling\ allowance\ benefits|includes\ a\ snorkeling\ allowance\ benefit|including\ a\ snorkeling\ allowance\ benefit|your\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\ packages|snorkeling\ allowance\ benefit\ plans|snorkeling\ allowance\ benefits\ packages|snorkeling\ allowance\ benefits\ plans|snorkeling\ allowance\ benefit\ for\ members|snorkeling\ allowance\ benefit\ for\ workers|snorkeling—allowance—benefits|snorkeling\ allowance\ benefit\ program\ for\ employees|snorkeling\ allowance\ benefits\ program\ for\ employees|snorkeling\ allowance\ benefit\ plan\ for\ staff|snorkeling\ allowance\ benefits\ plan\ for\ staff|snorkeling\ allowance\ benefit\ program\ for\ staff|snorkeling\ allowance\ benefit\ plan\ for\ employees|snorkeling\ allowance\ benefits\ program\ for\ staff|snorkeling\ allowance\ benefits\ plan\ for\ employees|snorkeling\ allowance\ benefit\ for\ our\ staff|snorkeling\ allowance\ benefits\ for\ our\ staff|snorkeling\ allowance\ benefit\ for\ our\ team|snorkeling\ allowance\ benefits\ for\ our\ team|snorkeling\ allowance\ benefit\ for\ our\ employees|employee\ snorkeling\ allowance\ benefit\ program|employee\ snorkeling\ allowance\ benefits\ program|employee\ snorkeling\ allowance\ benefit\ plan|employees\ snorkeling\ allowance\ benefit\ program|staff\ snorkeling\ allowance\ benefit\ program|monthly\ snorkeling\ allowance\ benefit|monthly\ snorkeling\ allowance\ benefits|monthly\ snorkeling\ allowance\ benefit\ program|monthly\ snorkeling\ allowance\ benefits\ program|monthly\ snorkeling\ allowance\ benefit\ plan|monthly\ snorkeling\ allowance\ benefits\ plan|free\ snorkeling\ allowance\ benefit\ plan|free\ snorkeling\ allowance\ benefits\ plan|free\ snorkeling\ allowance\ benefit\ program|free\ snorkeling\ allowance\ benefits\ program|snorkeling\ allowance\ benefit\ plan\ provided|snorkeling\ allowance\ benefits\ plan\ provided|snorkeling\ allowance\ benefit\ program\ provided|snorkeling\ allowance\ benefit\ package\ provided|our\ snorkeling\ allowance\ benefits|snorkeling\-allowance\ benefit\ for\ staff|snorkeling\-allowance\ benefits\ for\ staff|snorkeling\-allowance\ benefit\ for\ employees|snorkeling\-allowance\ benefit\ for\ team|snorkeling\-allowance\ benefit\ for\ all\ employees|snorkeling\-allowance\ benefit\ for\ all\ staff|snorkeling\ allowance\ benefit\ for\ contractors|snorkeling\ allowance\ benefits\ for\ contractors|snorkeling\ allowance\ benefit\ scheme|snorkeling\ allowance\ benefits\ scheme|a\ snorkeling\-allowance\-benefit|a\ snorkeling\-allowance\ benefit|a\ snorkeling\ allowance\-benefit|the\ snorkeling\-allowance\-benefit|the\ snorkeling\-allowance\ benefits|the\ snorkeling\ allowance\-benefits|the\ snorkeling\-allowance\-benefits|snorkeling\-allowance\ benefits\ programs|snorkeling\-allowance\-benefits\ programs|snorkeling\ allowance\-benefits\ programs|annual\ snorkeling\ allowance\ benefit|annual\ snorkeling\ allowance\ benefits|annual\ snorkeling\ allowance\ benefit\ program|annual\ snorkeling\ allowance\ benefit\ plan|snorkeling\ allowance\ benefit\ for\ interns|snorkeling\ allowance\ benefits\ for\ interns|snorkeling\ allowance\ benefit\ program\ for\ interns|generous\ snorkeling\ allowance\ benefit|generous\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ for\ you|snorkeling\ allowance\ benefits\ for\ you|with\ a\ snorkeling\ allowance\ benefit|with\ a\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ program\ for\ team|snorkeling\ allowance\ benefits\ program\ for\ team|snorkeling\ allowance\ benefit\ plan\ for\ team|snorkeling\ allowance\ benefits\ plan\ for\ team|snorkeling\ allowance\ benefit\ program\ for\ the\ team|snorkeling\ allowance\ benefit\ plan\ for\ the\ team|snorkeling\ allowance\ benefit\ program\ for\ our\ team|snorkeling\ allowance\ benefit\ plan\ for\ our\ team|snorkeling\ allowance\ benefit\ package\ for\ team|snorkeling\ allowance\ benefits\ package\ for\ team|snorkeling\ allowance\ benefit\ programs\ for\ team|snorkeling\ allowance\ benefit\ plans\ for\ team|snorkeling\ allowance\ benefit\ for\ new\ hires|snorkeling\ allowance\ benefits\ for\ new\ hires|snorkeling\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ snorkeling\ allowance\ benefit|quarterly\ snorkeling\ allowance\ benefits|quarterly\ snorkeling\ allowance\ benefit\ program|quarterly\ snorkeling\ allowance\ benefit\ plan|snorkeling\ allowances\ benefit|snorkeling\ allowances\ benefits|snorkeling\ allowance\ benefit\ monthly|snorkeling\ allowance\ benefits\ monthly|wellness\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\.\.\.|snorkeling\ allowance\ benefit\ program\ for\ all\ employees|snorkeling\ allowance\ benefit\ plan\ for\ all\ staff|snorkeling\ allowance\ benefit\ package\ for\ employees|snorkeling\ allowance\ benefit\ program\ for\ contractors|snorkeling\ allowance\ benefit\ scheme\ for\ employees|snorkeling\ allowance\ benefit\ for\ all\ team\ members|snorkeling\ allowance\ benefit\ available\ for\ employees|snorkeling\ allowance\ benefit\ included\ for\ staff|snorkeling\ allowance\ benefit\ stipend|snorkeling\ allowance\ benefit\ of\ \$100|snorkeling\ allowance\ benefits\ program\ for\ all\ employees|snorkeling\ allowance\ benefits\ plan\ for\ all\ staff|free\ weekly\ snorkeling\ allowance\ benefit|free\ annual\ snorkeling\ allowance\ benefit|weekly\ snorkeling\ allowance\ benefit|weekly\ snorkeling\ allowance\ benefits|daily\ snorkeling\ allowance\ benefit|daily\ snorkeling\ allowance\ benefits|generous\ snorkeling\ allowance\ benefit\ program|generous\ snorkeling\ allowance\ benefits\ program|generous\ snorkeling\ allowance\ benefit\ plan|generous\ snorkeling\ allowance\ benefit\ package|monthly\ snorkeling\ allowance\ benefit\ package|monthly\ snorkeling\ allowance\ benefits\ package|annual\ snorkeling\ allowance\ benefit\ package|quarterly\ snorkeling\ allowance\ benefit\ package|weekly\ snorkeling\ allowance\ benefit\ package|monthly\ snorkeling\ allowance\ stipend\ benefit|snorkeling\ allowance\ benefit\ entitlement|snorkeling\ allowance\ benefits\ entitlement|snorkeling\ allowance\ benefit\ offer|snorkeling\ allowance\ benefits\ offer|snorkeling\ allowance\ benefit\ perk|snorkeling\ allowance\ benefits\ perk|snorkeling\ allowance\ benefit\ available\ for\ staff|snorkeling\ allowance\ benefit\ \(included\)|snorkeling\ allowance\ benefits\ \(included\)|free\ snorkeling\ allowance\ benefit\ for\ staff|free\ snorkeling\ allowance\ benefits\ for\ staff|free\ snorkeling\ allowance\ benefit\ for\ employees|free\ snorkeling\ allowance\ benefits\ for\ employees|free\ snorkeling\ allowance\ benefit\ for\ team|free\ snorkeling\ allowance\ benefit\ for\ all\ staff|free\ snorkeling\ allowance\ benefit\ for\ our\ staff|free\ snorkeling\ allowance\ benefit\ for\ our\ team|our\ snorkeling\ allowance\ benefit\ program|our\ snorkeling\ allowance\ benefits\ program|our\ snorkeling\ allowance\ benefit\ plan|our\ snorkeling\ allowance\ benefits\ plan|our\ snorkeling\ allowance\ benefit\ package|our\ snorkeling\ allowance\ benefits\ package|your\ snorkeling\ allowance\ benefit\ program|your\ snorkeling\ allowance\ benefit\ plan|snorkeling\ allowance\ benefit\ for\ remote\ staff|snorkeling\ allowance\ benefits\ for\ remote\ staff|snorkeling\ allowance\ benefit\ for\ remote\ employees|snorkeling\ allowance\ benefits\ for\ remote\ employees|snorkeling\ allowance\ benefit\ for\ remote\ team|snorkeling\ allowance\ benefit\ for\ remote\ workers|snorkeling\ allowance\ benefit\ for\ remote\ team\ members|remote\ snorkeling\ allowance\ benefit|remote\ snorkeling\ allowance\ benefits|remote\ snorkeling\ allowance\ benefit\ program|snorkeling\ allowance\ benefit\ for\ hybrid\ staff|snorkeling\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\ for\ on\-site\ staff|staff\ snorkeling\ allowance\ benefit|staff\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ schemes|snorkeling\ allowance\ benefits\ schemes|snorkeling\ allowance\ benefit\ of\ \$50|snorkeling\ allowance\ benefits\ of\ \$50|snorkeling\ allowance\ benefit\ of\ \$25|snorkeling\ allowance\ benefit\ of\ \$200|monthly\ free\ snorkeling\ allowance\ benefits|free\ monthly\ snorkeling\ allowance\ benefit\ program|with\ snorkeling\ allowance\ benefits|with\ the\ snorkeling\ allowance\ benefit|with\ the\ snorkeling\ allowance\ benefits|our\ snorkeling\ allowance\ benefit\ for\ staff|our\ snorkeling\ allowance\ benefits\ for\ staff|our\ snorkeling\ allowance\ benefit\ for\ employees|our\ snorkeling\ allowance\ benefit\ for\ team|your\ snorkeling\ allowance\ benefit\ for\ staff|snorkeling\ allowance\ benefits\ provided|snorkeling\ allowance\ benefit\ provided\ for\ staff|weekly\ snorkeling\ allowance\ benefit\ program|weekly\ snorkeling\ allowance\ benefits\ program|weekly\ snorkeling\ allowance\ benefit\ plan|daily\ snorkeling\ allowance\ benefit\ program|snorkeling\ allowance\ benefit\ for\ part\-timers|snorkeling\ allowance\ benefits\ for\ part\-timers|snorkeling\ allowance\ benefit\ for\ part\-time\ staff|snorkeling\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ snorkeling\ allowance\ benefit|complimentary\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ for\ vendors|snorkeling\ allowance\ benefits\ for\ vendors|snorkeling\ allowance\ benefit\ onsite|snorkeling\ allowance\ benefits\ onsite|snorkeling\ allowance\ benefit\ on\-site|snorkeling\ allowance\ benefit\ for\ seasonal\ staff|snorkeling\ allowance\ benefits\ for\ seasonal\ staff|snorkeling\ allowance\ benefit\ for\ temporary\ staff|snorkeling\ allowance\ benefits\ for\ temporary\ staff|snorkeling\ allowance\ benefit\ for\ contract\ staff|snorkeling\ allowance\ benefits\ for\ contract\ staff|snorkeling\ allowance\ benefits\ for\ on\-site\ staff|snorkeling\ allowance\ benefits\ for\ on\-site\ employees|snorkeling\ allowance\ benefits\ for\ hybrid\ staff|snorkeling\ allowance\ benefits\ for\ hybrid\ employees|snorkeling\ allowance\ benefit\ for\ hybrid\ team|snorkeling\ allowance\ benefits\ for\ hybrid\ team|snorkeling\ allowance\ benefits\ for\ remote\ workers|snorkeling\ allowance\ benefit\ for\ on\-site\ team|snorkeling\ allowance\ benefits\ for\ on\-site\ team|snorkeling\ allowance\ benefit\ for\ on\-site\ workers|snorkeling\ allowance\ benefits\ for\ on\-site\ workers|snorkeling\ allowance\ benefit\ included\ for\ everyone|snorkeling\ allowance\ benefits\ included\ for\ everyone|snorkeling\ allowance\ benefit\ \(free\)|snorkeling\ allowance\ benefits\ \(free\)|snorkeling\ allowance\ benefit\ for\ seasonal\ employees|snorkeling\ allowance\ benefit\ for\ temporary\ employees|seasonal\ snorkeling\ allowance\ benefit|temporary\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\ for\ seasonal\ workers|snorkeling\ allowance\ benefits\ for\ seasonal\ workers|snorkeling\ allowance\ benefit\ for\ contract\ workers|snorkeling\ allowance\ benefits\ for\ contract\ workers|snorkeling\ allowance\ benefit\ for\ hybrid\ workers|snorkeling\ allowance\ benefits\ for\ hybrid\ workers|snorkeling\ allowance\ benefit\ for\ all\ workers|snorkeling\ allowance\ benefits\ for\ all\ workers|snorkeling\ allowance\ benefit\ options|snorkeling\ allowance\ benefits\ options|snorkeling\ allowance\ benefit\ option|snorkeling\ allowance\ benefit\ for\ volunteers|snorkeling\ allowance\ benefits\ for\ volunteers|snorkeling\ allowance\ benefits\?|snorkeling\ allowance\ benefits:|snorkeling\ allowance\ benefits\.|snorkeling\ allowance\ benefits!|snorkeling\ allowance\ benefits\)|snorkeling\ allowance\ benefit\ included\ for\ all|employees\ snorkeling\ allowance\ benefit|employees\ snorkeling\ allowance\ benefits|a\ snorkeling\ allowance\ benefit\ for\ employees|a\ snorkeling\ allowance\ benefit\ for\ staff|the\ snorkeling\ allowance\ benefit\ for\ employees|the\ snorkeling\ allowance\ benefit\ for\ staff|snorkeling\ allowance\ benefit\ for\ the\ whole\ team|snorkeling\ allowance\ benefits\ for\ the\ whole\ team|snorkeling\ allowance\ benefit\ for\ everybody|snorkeling\ allowance\ benefits\ for\ everybody|paid\ snorkeling\ allowance\ benefit|paid\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ reimbursement|snorkeling\ allowance\ benefits\ reimbursement|snorkeling\ allowance\ benefit\ for\ new\ staff|snorkeling\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ snorkeling\ allowance\ benefit|includes\ generous\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\ for\ new\ employees|snorkeling\ allowance\ benefits\ for\ new\ employees|snorkeling\ allowance\ benefit\ for\ all|snorkeling\ allowance\ benefits\ for\ all|snorkeling\ allowance\ benefit\ for\ the\ staff|snorkeling\ allowance\ benefits\ for\ the\ staff|snorkeling\ allowance\ benefit\ for\ the\ employees|snorkeling\ allowance\ benefits\ for\ the\ employees|snorkeling\ allowance\ benefit\ for\ people|snorkeling\ allowance\ benefits\ for\ people|snorkeling\ allowance\ benefit\ for\ the\ office|snorkeling\ allowance\ benefits\ for\ the\ office|offers\ snorkeling\ allowance\ benefit|offers\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ at\ no\ cost|snorkeling\ allowance\ benefits\ at\ no\ cost|snorkeling\ allowance\ benefit\ annually|snorkeling\ allowance\ benefits\ annually|snorkeling\ allowance\ benefit\ yearly|snorkeling\ allowance\ benefits\ yearly|snorkeling\ allowance\ benefit\ for\ staff\ members|snorkeling\ allowance\ benefits\ for\ staff\ members|snorkeling\ allowance\ benefit\ of\ \$75|snorkeling\ allowance\ benefit\ of\ \$150|snorkeling\ allowance\ benefit\ of\ \$1000|yearly\ snorkeling\ allowance\ benefit|yearly\ snorkeling\ allowance\ benefits|we\ offer\ a\ snorkeling\ allowance\ benefit|we\ offer\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\ applies|snorkeling\ allowance\ benefits\ apply|snorkeling\ allowance\ benefit\ eligibility|snorkeling\ allowance\ benefits\ eligibility|snorkeling\ allowance\ benefit\ for\ freelancers|snorkeling\ allowance\ benefits\ for\ freelancers|snorkeling\ allowance\ benefit\ for\ gig\ workers|snorkeling\ allowance\ benefit\ for\ shift\ workers|snorkeling\ allowance\ benefit\ for\ night\ staff|snorkeling\ allowance\ benefit\ for\ weekend\ staff|snorkeling\ allowance\ benefit\ for\ hourly\ staff|snorkeling\ allowance\ benefit\ for\ managers|snorkeling\ allowance\ benefit\ for\ directors|snorkeling\ allowance\ benefit\ for\ drivers|snorkeling\ allowance\ benefit\ for\ nurses|snorkeling\ allowance\ benefit\ for\ trainees|snorkeling\ allowance\ benefit\ for\ part\-time\ workers|snorkeling\ allowance\ benefits\ for\ part\-time\ workers|snorkeling\ allowance\ benefit\ for\ full\-time\ workers|snorkeling\ allowance\ benefits\ for\ full\-time\ workers|snorkeling\ allowance\ benefit\ for\ our\ contractors|snorkeling\ allowance\ benefits\ for\ our\ contractors|snorkeling\ allowance\ benefit\ of\ \$250|snorkeling\ allowance\ benefit\ of\ \$300|snorkeling\ allowance\ benefit\ worth\ \$100|snorkeling\ allowance\ benefit\ worth\ \$500|snorkeling\ allowance\ benefit\ up\ to\ \$100|snorkeling\ allowance\ benefits\ up\ to\ \$100|snorkeling\ allowance\ benefit\ \(monthly\)|snorkeling\ allowance\ benefits\ \(monthly\)|snorkeling\ allowance\ benefit\ \(remote\)|snorkeling\ allowance\ benefit\ \(for\ employees\)|snorkeling\ allowance\ benefit\ for\ everyone|snorkeling\ allowance\ benefits\ for\ everyone|snorkeling\ allowance\ benefit\ subsidy|snorkeling\ allowance\ benefit\ discount|snorkeling\ allowance\ benefit\ voucher|subsidized\ snorkeling\ allowance\ benefit|subsidized\ snorkeling\ allowance\ benefits|company\ snorkeling\ allowance\ benefit|company\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ –\ program|snorkeling\ allowance\ benefit\ –\ included|snorkeling\ allowance\ benefit!!|snorkeling\ allowance\ benefits!!|snorkeling\ allowance\ benefit!\?|snorkeling\ allowance\ benefit\ for\ students|snorkeling\ allowance\ benefits\ for\ students|snorkeling\ allowance\ benefit\ for\ learners|snorkeling\ allowance\ benefits\ for\ learners|snorkeling\ allowance\ benefit\ for\ pupils|snorkeling\ allowance\ benefit\ for\ teachers|snorkeling\ allowance\ benefit\ for\ parents|snorkeling\ allowance\ benefit\ for\ graduates|snorkeling\ allowance\ benefit\ for\ alumni|snorkeling\ allowance\ benefit\ for\ a\ student|student\ snorkeling\ allowance\ benefit|student\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ credit|snorkeling\ allowance\ benefits\ credit|snorkeling\ allowance\ benefit\ credits|snorkeling\ allowance\ benefit\ worth\ \$250|snorkeling\ allowance\ benefits\ worth\ \$250|snorkeling\ allowance\ benefit\ worth\ \$50|snorkeling\ allowance\ benefit\ worth\ \$200|snorkeling\ allowance\ benefit\ worth\ \$75|snorkeling\ allowance\ benefit\ worth\ \$150|snorkeling\ allowance\ benefit\ of\ \$500|snorkeling\ allowance\ benefits\ of\ \$500|snorkeling\ allowance\ benefit\ up\ to\ \$250|snorkeling\ allowance\ benefits\ up\ to\ \$250|snorkeling\ allowance\ benefit\ allowance|snorkeling\ allowance\ benefits\ allowance|snorkeling\ allowance\ benefit\ cashback|snorkeling\ allowance\ benefit\ rebate|snorkeling\ allowance\ benefit\ refund|snorkeling\ allowance\ benefit\-programs|snorkeling\ allowance\ benefits\-programs|snorkeling\ allowance\ benefit\-plans|snorkeling\ allowance\ benefit\-packages|snorkeling\ allowance\ benefit–program|snorkeling\ allowance\ benefit–programs|snorkeling\ allowance\ benefit–plan|snorkeling\ allowance\ benefit–plans|snorkeling\ allowance\ benefit–package|snorkeling\ allowance\ benefit–packages|snorkeling\ allowance\ benefits–program|snorkeling\ allowance\ benefits–programs|snorkeling\ allowance\ benefit—program|snorkeling\ allowance\ benefit—programs|snorkeling\ allowance\ benefit—plan|snorkeling\ allowance\ benefit—package|snorkeling\ allowance\ benefit\ \(staff\)|snorkeling\ allowance\ benefits\ \(staff\)|snorkeling\ allowance\ benefit\ \(employees\)|snorkeling\ allowance\ benefit\ \(team\)|snorkeling\ allowance\ benefit\ \(all\ staff\)|snorkeling\ allowance\ benefit\ \(everyone\)|snorkeling\ allowance\ benefit\ \(for\ staff\)|no\ snorkeling\ allowance\ benefit|no\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ policy|snorkeling\ allowance\ benefits\ policy|snorkeling\ allowance\ benefit\ policies|snorkeling\ allowance\ benefit\ for\ colleagues|snorkeling\ allowance\ benefits\ for\ colleagues|snorkeling\ allowance\ benefit\ for\ teammates|snorkeling\ allowance\ benefits\ for\ teammates|snorkeling\ allowance\ benefit\ for\ personnel|snorkeling\ allowance\ benefits\ for\ personnel|snorkeling\ allowance\ benefits–plan|snorkeling\ allowance\ benefits–plans|snorkeling\ allowance\ benefits–package|snorkeling\ allowance\ benefits–packages|snorkeling\ allowance\ benefits—program|snorkeling\ allowance\ benefits—programs|snorkeling\ allowance\ benefits—plan|snorkeling\ allowance\ benefits—plans|snorkeling\ allowance\ benefits—package|snorkeling\ allowance\ benefits—packages|snorkeling\ allowance\ benefit—plans|snorkeling\ allowance\ benefit—packages|snorkeling\ allowance\ benefit\-perk|snorkeling\ allowance\ benefit\-perks|snorkeling\ allowance\ benefits\-perk|snorkeling\ allowance\ benefit\-scheme|snorkeling\ allowance\ benefit\-schemes|snorkeling\ allowance\ benefit\-option|snorkeling\ allowance\ benefit\-options|snorkeling\ allowance\ benefit\-policy|snorkeling\ allowance\ benefit\-policies|snorkeling\ allowance\ benefit\-entitlement|snorkeling\ allowance\ benefit\-reimbursement|snorkeling\ allowance\ benefit\-stipend|snorkeling\ allowance\ benefit\-allowance|a\ snorkeling\ allowance\ benefit\ plan|a\ snorkeling\ allowance\ benefit\ plans|a\ snorkeling\ allowance\ benefit\ package|a\ snorkeling\ allowance\ benefit\ packages|a\ snorkeling\ allowance\ benefits\ plan|a\ snorkeling\ allowance\ benefits\ package|a\ snorkeling\ allowance\ benefit\ perk|a\ snorkeling\ allowance\ benefit\ scheme|a\ snorkeling\ allowance\ benefit\ policy|the\ snorkeling\ allowance\ benefit\ plan|the\ snorkeling\ allowance\ benefit\ package|the\ snorkeling\ allowance\ benefits\ plan|the\ snorkeling\ allowance\ benefits\ package|the\ snorkeling\ allowance\ benefit\ perk|the\ snorkeling\ allowance\ benefit\ scheme|snorkeling\ allowance\ benefit\ today|snorkeling\ allowance\ benefits\ today|snorkeling\ allowance\ benefit\ now|snorkeling\ allowance\ benefits\ now|snorkeling\ allowance\ benefit\ plan\ today|snorkeling\ allowance\ benefit\ program\ today|snorkeling\ allowance\ benefit\ of\ \$400|snorkeling\ allowance\ benefits\ of\ \$400|snorkeling\ allowance\ benefit\ worth\ \$400|snorkeling\ allowance\ benefits\ worth\ \$400|snorkeling\ allowance\ benefit\ up\ to\ \$400|snorkeling\ allowance\ benefits\ up\ to\ \$400|snorkeling\ allowance\ benefit\ of\ \$600|snorkeling\ allowance\ benefits\ of\ \$600|snorkeling\ allowance\ benefit\ worth\ \$600|snorkeling\ allowance\ benefits\ worth\ \$600|snorkeling\ allowance\ benefit\ up\ to\ \$600|snorkeling\ allowance\ benefits\ up\ to\ \$600|snorkeling\ allowance\ benefit\ of\ \$800|snorkeling\ allowance\ benefits\ of\ \$800|snorkeling\ allowance\ benefit\ worth\ \$800|snorkeling\ allowance\ benefits\ worth\ \$800|snorkeling\ allowance\ benefit\ up\ to\ \$800|snorkeling\ allowance\ benefits\ up\ to\ \$800|snorkeling\ allowance\ benefit\ for\ dads|snorkeling\ allowance\ benefits\ for\ dads|snorkeling\ allowance\ benefit\ for\ fathers|snorkeling\ allowance\ benefits\ for\ fathers|snorkeling\ allowance\ benefits\ for\ parents|snorkeling\ allowance\ benefit\ for\ crew|snorkeling\ allowance\ benefits\ for\ crew|snorkeling\ allowance\ benefit\ for\ aides|snorkeling\ allowance\ benefits\ for\ aides|snorkeling\ allowance\ benefit\ for\ temps|snorkeling\ allowance\ benefits\ for\ temps|snorkeling\ allowance\ benefit\ for\ helpers|snorkeling\ allowance\ benefits\ for\ helpers|snorkeling\ allowance\ benefit\ for\ apprentices|snorkeling\ allowance\ benefits\ for\ apprentices|snorkeling\ allowance\ benefit\ for\ applicants|snorkeling\ allowance\ benefits\ for\ applicants|snorkeling\ allowance\ benefit\ for\ candidates|snorkeling\ allowance\ benefits\ for\ candidates|snorkeling\ allowance\ benefit\ for\ executives|snorkeling\ allowance\ benefits\ for\ executives|snorkeling\ allowance\ benefit\ bonus|snorkeling\ allowance\ benefits\ bonus|snorkeling\ allowance\ benefit\ grant|snorkeling\ allowance\ benefits\ grant|snorkeling\ allowance\ benefit\ points|snorkeling\ allowance\ benefits\ points|snorkeling\ allowance\ benefit\ reward|snorkeling\ allowance\ benefits\ reward|snorkeling\ allowance\ benefit\ coverage|snorkeling\ allowance\ benefits\ coverage|snorkeling\ allowance\ benefit\ fund|snorkeling\ allowance\ benefits\ fund|snorkeling\ allowance\ benefit\ support|snorkeling\ allowance\ benefits\ support|additional\ snorkeling\ allowance\ benefit|additional\ snorkeling\ allowance\ benefits|extra\ snorkeling\ allowance\ benefit|extra\ snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit\ \$400|snorkeling\ allowance\ benefits\ \$400|snorkeling\ allowance\ benefit\ \$600|snorkeling\ allowance\ benefits\ \$600|snorkeling\ allowance\ benefit\ \$800|snorkeling\ allowance\ benefits\ \$800|snorkeling\ allowance\ benefit\ \$900|snorkeling\ allowance\ benefits\ \$900|snorkeling\ allowance\ benefit\ of\ \$900|snorkeling\ allowance\ benefits\ of\ \$900|snorkeling\ allowance\ benefit\ worth\ \$900|snorkeling\ allowance\ benefits\ worth\ \$900|snorkeling\ allowance\ benefit\ up\ to\ \$900|snorkeling\ allowance\ benefits\ up\ to\ \$900|snorkeling\ allowance\ benefit\ for\ moms|snorkeling\ allowance\ benefits\ for\ moms|snorkeling\ allowance\ benefit\ for\ mothers|snorkeling\ allowance\ benefits\ for\ mothers|snorkeling\ allowance\ benefit\ for\ kids|snorkeling\ allowance\ benefits\ for\ kids|snorkeling\ allowance\ benefit\ for\ children|snorkeling\ allowance\ benefits\ for\ children|snorkeling\ allowance\ benefit\ for\ seniors|snorkeling\ allowance\ benefits\ for\ seniors|snorkeling\ allowance\ benefit\ for\ retirees|snorkeling\ allowance\ benefits\ for\ retirees|snorkeling\ allowance\ benefit\ for\ veterans|snorkeling\ allowance\ benefits\ for\ veterans|snorkeling\ allowance\ benefit\ for\ spouses|snorkeling\ allowance\ benefits\ for\ spouses|snorkeling\ allowance\ benefit\ for\ partners|snorkeling\ allowance\ benefits\ for\ partners|snorkeling\ allowance\ benefit\ for\ families|snorkeling\ allowance\ benefits\ for\ families|snorkeling\ allowance\ benefit\ for\ dependents|snorkeling\ allowance\ benefits\ for\ dependents|snorkeling\ allowance\ benefit\ card|snorkeling\ allowance\ benefits\ card|snorkeling\ allowance\ benefit\ pass|snorkeling\ allowance\ benefits\ pass|snorkeling\ allowance\ benefit\ access|snorkeling\ allowance\ benefits\ access|snorkeling\ allowance\ benefit\ entry|snorkeling\ allowance\ benefits\ entry|snorkeling\ allowance\ benefit\ \$1000|snorkeling\ allowance\ benefits\ \$1000|snorkeling\ allowance\ benefit\ worth\ \$1000|snorkeling\ allowance\ benefits\ worth\ \$1000|snorkeling\ allowance\ benefit\ up\ to\ \$1000|snorkeling\ allowance\ benefits\ up\ to\ \$1000|snorkeling\ allowance\ benefit\ \$125|snorkeling\ allowance\ benefits\ \$125|snorkeling\ allowance\ benefit\ \$175|snorkeling\ allowance\ benefits\ \$175|snorkeling\ allowance\ benefit\ for\ grandparents|snorkeling\ allowance\ benefits\ for\ grandparents|snorkeling\ allowance\ benefit\ for\ toddlers|snorkeling\ allowance\ benefits\ for\ toddlers|snorkeling\ allowance\ benefit\ for\ infants|snorkeling\ allowance\ benefits\ for\ infants|snorkeling\ allowance\ benefit\ for\ babies|snorkeling\ allowance\ benefits\ for\ babies|snorkeling\ allowance\ benefit\ for\ teens|snorkeling\ allowance\ benefits\ for\ teens|snorkeling\ allowance\ benefit\ for\ teenagers|snorkeling\ allowance\ benefits\ for\ teenagers|snorkeling\ allowance\ benefit\ for\ adults|snorkeling\ allowance\ benefits\ for\ adults|snorkeling\ allowance\ benefit\ for\ women|snorkeling\ allowance\ benefits\ for\ women|snorkeling\ allowance\ benefit\ for\ men|snorkeling\ allowance\ benefits\ for\ men|snorkeling\ allowance\ benefit\ for\ girls|snorkeling\ allowance\ benefits\ for\ girls|snorkeling\ allowance\ benefit\ for\ boys|snorkeling\ allowance\ benefits\ for\ boys|snorkeling\ allowance\ benefit\ ticket|snorkeling\ allowance\ benefits\ ticket|snorkeling\ allowance\ benefits\ voucher|snorkeling\ allowance\ benefit\ membership|snorkeling\ allowance\ benefits\ membership|snorkeling\ allowance\ benefit\ subscription|snorkeling\ allowance\ benefits\ subscription|snorkeling\ allowance\ benefit\ \$1500|snorkeling\ allowance\ benefits\ \$1500|snorkeling\ allowance\ benefit\ worth\ \$1500|snorkeling\ allowance\ benefits\ worth\ \$1500|snorkeling\ allowance\ benefit\ up\ to\ \$1500|snorkeling\ allowance\ benefits\ up\ to\ \$1500|snorkeling\ allowance\ benefit\ \$225|snorkeling\ allowance\ benefits\ \$225|snorkeling\ allowance\ benefit\ \$275|snorkeling\ allowance\ benefits\ \$275|snorkeling\ allowance\ benefit\ is\ included|snorkeling\ allowance\ benefits\ are\ included|snorkeling\ allowance\ benefit\ is\ provided|snorkeling\ allowance\ benefits\ are\ provided|snorkeling\ allowance\ benefit\ \-\ included|snorkeling\ allowance\ benefits\ \-\ included|snorkeling\ allowance\ benefit\ \-\ provided|snorkeling\ allowance\ benefits\ \-\ provided|a\ monthly\ snorkeling\ allowance\ benefit|a\ monthly\ snorkeling\ allowance\ benefits|the\ monthly\ snorkeling\ allowance\ benefit|snorkeling\ allowance\ benefit\ per\ month|snorkeling\ allowance\ benefits\ per\ month|snorkeling\ allowance\ benefit\ per\ year|snorkeling\ allowance\ benefits\ per\ year|snorkeling\ allowance\ benefit\ \(worth\ \$100\)|snorkeling\ allowance\ benefits\ \(worth\ \$100\)|snorkeling\ allowance\ benefit\ \&\ more|snorkeling\ allowance\ benefits\ \&\ more|snorkeling\ allowance\ benefit\ from\ day\ one|snorkeling\ allowance\ benefits\ from\ day\ one|snorkeling\ allowance\ benefit\ for\ every\ employee|snorkeling\ allowance\ benefits\ for\ every\ employee|snorkeling\ allowance\ benefit\ for\ each\ employee|snorkeling\ allowance\ benefits\ for\ each\ employee|snorkeling\ allowance\ benefit\ for\ every\ worker|snorkeling\ allowance\ benefits\ for\ every\ worker|snorkeling\ allowance\ benefit\ for\ each\ worker|snorkeling\ allowance\ benefits\ for\ each\ worker|snorkeling\ allowance\ benefit\ for\ employee|snorkeling\ allowance\ benefits\ for\ employee|snorkeling\ allowance\ benefit\ for\ worker|snorkeling\ allowance\ benefits\ for\ worker|snorkeling\ allowance\ benefit\ for\ all\ the\ staff|snorkeling\ allowance\ benefits\ for\ all\ the\ staff|snorkeling\ allowance\ benefit\ for\ all\ the\ employees|snorkeling\ allowance\ benefits\ for\ all\ the\ employees|snorkeling\ allowance\ benefit\ perks|snorkeling\ allowance\ benefits\ perks|snorkeling\ allowance\ benefit\ weekly|snorkeling\ allowance\ benefits\ weekly|snorkeling\ allowance\ benefit\ \$700|snorkeling\ allowance\ benefits\ \$700|snorkeling\ allowance\ benefit\ \$500|snorkeling\ allowance\ benefits\ \$500|snorkeling\ allowance\ benefit\ worth\ \$950|snorkeling\ allowance\ benefits\ worth\ \$950|snorkeling\ allowance\ benefit\ worth\ \$700|snorkeling\ allowance\ benefits\ worth\ \$700|snorkeling\ allowance\ benefit\ up\ to\ \$700|snorkeling\ allowance\ benefits\ up\ to\ \$700|snorkeling\ allowance\ benefit\ for\ sons|snorkeling\ allowance\ benefits\ for\ sons|snorkeling\ allowance\ benefit\ for\ daughters|snorkeling\ allowance\ benefits\ for\ daughters|snorkeling\ allowance\ benefit\ for\ siblings|snorkeling\ allowance\ benefits\ for\ siblings|snorkeling\ allowance\ benefit\ for\ brothers|snorkeling\ allowance\ benefits\ for\ brothers|snorkeling\ allowance\ benefit\ for\ sisters|snorkeling\ allowance\ benefits\ for\ sisters|snorkeling\ allowance\ benefit\ for\ husbands|snorkeling\ allowance\ benefits\ for\ husbands|snorkeling\ allowance\ benefit\ for\ wives|snorkeling\ allowance\ benefits\ for\ wives|snorkeling\ allowance\ benefit\ for\ grandchildren|snorkeling\ allowance\ benefits\ for\ grandchildren|snorkeling\ allowance\ benefit\ for\ nieces|snorkeling\ allowance\ benefits\ for\ nieces|snorkeling\ allowance\ benefit\ for\ nephews|snorkeling\ allowance\ benefits\ for\ nephews|snorkeling\ allowance\ benefit\ for\ uncles|snorkeling\ allowance\ benefits\ for\ uncles|snorkeling\ allowance\ benefit\ for\ aunts|snorkeling\ allowance\ benefits\ for\ aunts|snorkeling\ allowance\ benefit\ for\ cousins|snorkeling\ allowance\ benefits\ for\ cousins|snorkeling\ allowance\ benefit\ wallet|snorkeling\ allowance\ benefits\ wallet|snorkeling\ allowance\ benefit\ gift|snorkeling\ allowance\ benefits\ gift|snorkeling\ allowance\ benefit\ coupon|snorkeling\ allowance\ benefits\ coupon|snorkeling\ allowance\ benefit\ deal|snorkeling\ allowance\ benefits\ deal|snorkeling\ allowance\ benefit\ credit\ card|snorkeling\ allowance\ benefits\ credit\ card|snorkeling\ allowance\ benefit\ gift\ card|snorkeling\ allowance\ benefits\ gift\ card|snorkeling\ allowance\ benefit\ \$2000|snorkeling\ allowance\ benefits\ \$2000|snorkeling\ allowance\ benefit\ worth\ \$2000|snorkeling\ allowance\ benefits\ worth\ \$2000|snorkeling\ allowance\ benefit\ up\ to\ \$2000|snorkeling\ allowance\ benefits\ up\ to\ \$2000|snorkeling\ allowance\ benefit\ \$325|snorkeling\ allowance\ benefits\ \$325|snorkeling\ allowance\ benefit\ \$375|snorkeling\ allowance\ benefits\ \$375|snorkeling\ allowance\ benefit…|snorkeling\ allowance\ benefits…|snorkeling\ allowance\ benefit\ …|snorkeling\ allowance\ benefits\ …|snorkeling\ allowance\ benefit\-|snorkeling\ allowance\ benefits\-|snorkeling\ allowance\ benefit\ \-|snorkeling\ allowance\ benefits\ \-|snorkeling\ allowance\ benefit–|snorkeling\ allowance\ benefits–|snorkeling\ allowance\ benefit—|snorkeling\ allowance\ benefits—|snorkeling\ allowance\ benefit\ wallet\ for\ employees|snorkeling\ allowance\ benefits\ wallet\ for\ employees|snorkeling\ allowance\ benefit\ wallet\ for\ staff|snorkeling\ allowance\ benefits\ wallet\ for\ staff|snorkeling\ allowance\ benefit\ for\ in\-laws|snorkeling\ allowance\ benefits\ for\ in\-laws|snorkeling\ allowance\ benefit\ for\ stepchildren|snorkeling\ allowance\ benefits\ for\ stepchildren|snorkeling\ allowance\ benefit\ for\ stepkids|snorkeling\ allowance\ benefits\ for\ stepkids|snorkeling\ allowance\ benefit\ for\ foster\ children|snorkeling\ allowance\ benefits\ for\ foster\ children|snorkeling\ allowance\ benefit\ for\ adopted\ children|snorkeling\ allowance\ benefits\ for\ adopted\ children|snorkeling\ allowance\ benefit\ for\ godchildren|snorkeling\ allowance\ benefits\ for\ godchildren|snorkeling\ allowance\ benefit\ for\ grandsons|snorkeling\ allowance\ benefits\ for\ grandsons|snorkeling\ allowance\ benefit\ for\ granddaughters|snorkeling\ allowance\ benefits\ for\ granddaughters|snorkeling\ allowance\ benefit\ for\ great\-grandchildren|snorkeling\ allowance\ benefits\ for\ great\-grandchildren|snorkeling\ allowance\ benefit\ for\ parents\-in\-law|snorkeling\ allowance\ benefits\ for\ parents\-in\-law|snorkeling\ allowance\ benefit\ for\ mothers\-in\-law|snorkeling\ allowance\ benefits\ for\ mothers\-in\-law|snorkeling\ allowance\ benefit\ for\ fathers\-in\-law|snorkeling\ allowance\ benefits\ for\ fathers\-in\-law|snorkeling\ allowance\ benefit\ for\ sisters\-in\-law|snorkeling\ allowance\ benefits\ for\ sisters\-in\-law|snorkeling\ allowance\ benefit\ for\ brothers\-in\-law|snorkeling\ allowance\ benefits\ for\ brothers\-in\-law|snorkeling\ allowance\ benefit\ check|snorkeling\ allowance\ benefits\ check|snorkeling\ allowance\ benefit\ payout|snorkeling\ allowance\ benefits\ payout|snorkeling\ allowance\ benefit\ app|snorkeling\ allowance\ benefits\ app|snorkeling\ allowance\ benefit\ portal|snorkeling\ allowance\ benefits\ portal|snorkeling\ allowance\ benefit\ account|snorkeling\ allowance\ benefits\ account|snorkeling\ allowance\ benefit\ balance|snorkeling\ allowance\ benefits\ balance|snorkeling\ allowance\ benefit\ \$2500|snorkeling\ allowance\ benefits\ \$2500|snorkeling\ allowance\ benefit\ worth\ \$2500|snorkeling\ allowance\ benefits\ worth\ \$2500|snorkeling\ allowance\ benefit\ up\ to\ \$2500|snorkeling\ allowance\ benefits\ up\ to\ \$2500|snorkeling\ allowance\ benefit\ \$100|snorkeling\ allowance\ benefits\ \$100|snorkeling\ allowance\ benefit\ \$425|snorkeling\ allowance\ benefits\ \$425|snorkeling\ allowance\ benefit\ \$475|snorkeling\ allowance\ benefits\ \$475|snorkeling\ allowance\ benefit\ each\ month|snorkeling\ allowance\ benefits\ each\ month|snorkeling\ allowance\ benefit\ every\ month|snorkeling\ allowance\ benefits\ every\ month|snorkeling\ allowance\ benefit\ each\ year|snorkeling\ allowance\ benefits\ each\ year|snorkeling\ allowance\ benefit\ every\ year|snorkeling\ allowance\ benefits\ every\ year|snorkeling\ allowance\ benefit\ each\ week|snorkeling\ allowance\ benefits\ each\ week|snorkeling\ allowance\ benefit\ every\ week|snorkeling\ allowance\ benefits\ every\ week|snorkeling\ allowance\ benefit\ each\ day|snorkeling\ allowance\ benefits\ each\ day|snorkeling\ allowance\ benefit\ every\ day|snorkeling\ allowance\ benefits\ every\ day|snorkeling\ allowance\ benefit\ per\ week|snorkeling\ allowance\ benefits\ per\ week|snorkeling\ allowance\ benefit\ per\ day|snorkeling\ allowance\ benefits\ per\ day|snorkeling\ allowance\ benefit;|snorkeling\ allowance\ benefits;|snorkeling\ allowance\ benefit,|snorkeling\ allowance\ benefits,|snorkeling\ allowance\ benefit\ check\ for\ employees|snorkeling\ allowance\ benefits\ check\ for\ employees|snorkeling\ allowance\ benefit\ account\ for\ staff|snorkeling\ allowance\ benefits\ account\ for\ staff|free\ snorkeling\ allowance\ benefits\ for\ all\ staff|free\ snorkeling\ allowance\ benefit\ for\ all\ employees|free\ snorkeling\ allowance\ benefits\ for\ all\ employees|free\ snorkeling\ allowance\ benefits\ for\ team|free\ snorkeling\ allowance\ benefit\ for\ volunteers|free\ snorkeling\ allowance\ benefits\ for\ volunteers|free\ snorkeling\ allowance\ benefit\ for\ workers|free\ snorkeling\ allowance\ benefits\ for\ workers|free\ snorkeling\ allowance\ benefit\ for\ everyone|free\ snorkeling\ allowance\ benefits\ for\ everyone|free\ snorkeling\ allowance\ benefit\ for\ team\ members|free\ snorkeling\ allowance\ benefits\ for\ team\ members|free\ snorkeling\ allowance\ benefit\ for\ colleagues|free\ snorkeling\ allowance\ benefits\ for\ colleagues|includes\ snorkeling\ allowance\ benefit\ for\ staff|includes\ snorkeling\ allowance\ benefits\ for\ staff|includes\ snorkeling\ allowance\ benefit\ for\ employees|includes\ snorkeling\ allowance\ benefits\ for\ employees|includes\ snorkeling\ allowance\ benefit\ for\ all\ staff|includes\ snorkeling\ allowance\ benefits\ for\ all\ staff|includes\ snorkeling\ allowance\ benefit\ for\ all\ employees|includes\ snorkeling\ allowance\ benefits\ for\ all\ employees|includes\ snorkeling\ allowance\ benefit\ for\ team|includes\ snorkeling\ allowance\ benefits\ for\ team|includes\ snorkeling\ allowance\ benefit\ for\ volunteers|includes\ snorkeling\ allowance\ benefits\ for\ volunteers|includes\ snorkeling\ allowance\ benefit\ for\ workers|includes\ snorkeling\ allowance\ benefits\ for\ workers|includes\ snorkeling\ allowance\ benefit\ for\ everyone|includes\ snorkeling\ allowance\ benefits\ for\ everyone|includes\ snorkeling\ allowance\ benefit\ for\ team\ members|includes\ snorkeling\ allowance\ benefits\ for\ team\ members|includes\ snorkeling\ allowance\ benefit\ for\ colleagues|includes\ snorkeling\ allowance\ benefits\ for\ colleagues|with\ snorkeling\ allowance\ benefit\ for\ staff|with\ snorkeling\ allowance\ benefits\ for\ staff|with\ snorkeling\ allowance\ benefit\ for\ employees|with\ snorkeling\ allowance\ benefits\ for\ employees|with\ snorkeling\ allowance\ benefit\ for\ all\ staff|with\ snorkeling\ allowance\ benefits\ for\ all\ staff|with\ snorkeling\ allowance\ benefit\ for\ all\ employees|with\ snorkeling\ allowance\ benefits\ for\ all\ employees|with\ snorkeling\ allowance\ benefit\ for\ team|with\ snorkeling\ allowance\ benefits\ for\ team|with\ snorkeling\ allowance\ benefit\ for\ volunteers|with\ snorkeling\ allowance\ benefits\ for\ volunteers|with\ snorkeling\ allowance\ benefit\ for\ workers|with\ snorkeling\ allowance\ benefits\ for\ workers|with\ snorkeling\ allowance\ benefit\ for\ everyone|with\ snorkeling\ allowance\ benefits\ for\ everyone|with\ snorkeling\ allowance\ benefit\ for\ team\ members|with\ snorkeling\ allowance\ benefits\ for\ team\ members|with\ snorkeling\ allowance\ benefit\ for\ colleagues|with\ snorkeling\ allowance\ benefits\ for\ colleagues|our\ snorkeling\ allowance\ benefits\ for\ employees|our\ snorkeling\ allowance\ benefit\ for\ all\ staff|our\ snorkeling\ allowance\ benefits\ for\ all\ staff|our\ snorkeling\ allowance\ benefit\ for\ all\ employees|our\ snorkeling\ allowance\ benefits\ for\ all\ employees|our\ snorkeling\ allowance\ benefits\ for\ team|our\ snorkeling\ allowance\ benefit\ for\ volunteers|our\ snorkeling\ allowance\ benefits\ for\ volunteers|our\ snorkeling\ allowance\ benefit\ for\ workers|our\ snorkeling\ allowance\ benefits\ for\ workers|our\ snorkeling\ allowance\ benefit\ for\ everyone|our\ snorkeling\ allowance\ benefits\ for\ everyone|our\ snorkeling\ allowance\ benefit\ for\ team\ members|our\ snorkeling\ allowance\ benefits\ for\ team\ members|our\ snorkeling\ allowance\ benefit\ for\ colleagues|our\ snorkeling\ allowance\ benefits\ for\ colleagues|your\ snorkeling\ allowance\ benefits\ for\ staff|your\ snorkeling\ allowance\ benefit\ for\ employees|your\ snorkeling\ allowance\ benefits\ for\ employees|your\ snorkeling\ allowance\ benefit\ for\ all\ staff|your\ snorkeling\ allowance\ benefits\ for\ all\ staff|your\ snorkeling\ allowance\ benefit\ for\ all\ employees|your\ snorkeling\ allowance\ benefits\ for\ all\ employees|your\ snorkeling\ allowance\ benefit\ for\ team|your\ snorkeling\ allowance\ benefits\ for\ team|your\ snorkeling\ allowance\ benefit\ for\ volunteers|your\ snorkeling\ allowance\ benefits\ for\ volunteers|your\ snorkeling\ allowance\ benefit\ for\ workers|your\ snorkeling\ allowance\ benefits\ for\ workers|your\ snorkeling\ allowance\ benefit\ for\ everyone|your\ snorkeling\ allowance\ benefits\ for\ everyone|your\ snorkeling\ allowance\ benefit\ for\ team\ members|your\ snorkeling\ allowance\ benefits\ for\ team\ members|your\ snorkeling\ allowance\ benefit\ for\ colleagues|your\ snorkeling\ allowance\ benefits\ for\ colleagues|snorkeling\ allowance\ benefit\ for\ widows|snorkeling\ allowance\ benefits\ for\ widows|snorkeling\ allowance\ benefit\ for\ widowers|snorkeling\ allowance\ benefits\ for\ widowers|snorkeling\ allowance\ benefit\ for\ orphans|snorkeling\ allowance\ benefits\ for\ orphans|snorkeling\ allowance\ benefit\ for\ foster\ parents|snorkeling\ allowance\ benefits\ for\ foster\ parents|snorkeling\ allowance\ benefit\ for\ single\ parents|snorkeling\ allowance\ benefits\ for\ single\ parents|snorkeling\ allowance\ benefit\ for\ new\ parents|snorkeling\ allowance\ benefits\ for\ new\ parents|snorkeling\ allowance\ benefit\ for\ expecting\ mothers|snorkeling\ allowance\ benefits\ for\ expecting\ mothers|snorkeling\ allowance\ benefit\ for\ pregnant\ women|snorkeling\ allowance\ benefits\ for\ pregnant\ women|snorkeling\ allowance\ benefit\ helpline|snorkeling\ allowance\ benefits\ helpline|snorkeling\ allowance\ benefit\ hotline|snorkeling\ allowance\ benefits\ hotline|snorkeling\ allowance\ benefit\ center|snorkeling\ allowance\ benefits\ center|snorkeling\ allowance\ benefit\ centre|snorkeling\ allowance\ benefits\ centre|snorkeling\ allowance\ benefit\ office|snorkeling\ allowance\ benefits\ office|snorkeling\ allowance\ benefit\ desk|snorkeling\ allowance\ benefits\ desk|snorkeling\ allowance\ benefit\ line|snorkeling\ allowance\ benefits\ line|snorkeling\ allowance\ benefit\ \$3000|snorkeling\ allowance\ benefits\ \$3000|snorkeling\ allowance\ benefit\ worth\ \$3000|snorkeling\ allowance\ benefits\ worth\ \$3000|snorkeling\ allowance\ benefit\ up\ to\ \$3000|snorkeling\ allowance\ benefits\ up\ to\ \$3000|snorkeling\ allowance\ benefit\ \$525|snorkeling\ allowance\ benefits\ \$525|snorkeling\ allowance\ benefit\ \$575|snorkeling\ allowance\ benefits\ \$575|snorkeling\ allowance\ benefit\ twice\ a\ month|snorkeling\ allowance\ benefits\ twice\ a\ month|snorkeling\ allowance\ benefit\ twice\ a\ year|snorkeling\ allowance\ benefits\ twice\ a\ year|snorkeling\ allowance\ benefit\ once\ a\ month|snorkeling\ allowance\ benefits\ once\ a\ month|snorkeling\ allowance\ benefit\ once\ a\ year|snorkeling\ allowance\ benefits\ once\ a\ year|snorkeling\ allowance\ benefit\.\.|snorkeling\ allowance\ benefits\.\.|free\ snorkeling\-allowance\ benefit|free\ snorkeling\-allowance\ benefits|includes\ snorkeling\-allowance\ benefit|includes\ snorkeling\-allowance\ benefits|with\ snorkeling\-allowance\ benefit|with\ snorkeling\-allowance\ benefits|our\ snorkeling\-allowance\ benefit|our\ snorkeling\-allowance\ benefits|your\ snorkeling\-allowance\ benefit|your\ snorkeling\-allowance\ benefits|a\ snorkeling\-allowance\ benefits|the\ snorkeling\-allowance\ benefit|monthly\ snorkeling\-allowance\ benefit|monthly\ snorkeling\-allowance\ benefits|annual\ snorkeling\-allowance\ benefit|annual\ snorkeling\-allowance\ benefits|generous\ snorkeling\-allowance\ benefit|generous\ snorkeling\-allowance\ benefits|paid\ snorkeling\-allowance\ benefit|paid\ snorkeling\-allowance\ benefits|snorkeling\-allowance\ benefits\ for\ employees|snorkeling\-allowance\ benefits\ for\ all\ staff|snorkeling\-allowance\ benefits\ for\ all\ employees|snorkeling\-allowance\ benefits\ for\ team|snorkeling\-allowance\ benefit\ for\ volunteers|snorkeling\-allowance\ benefits\ for\ volunteers|snorkeling\-allowance\ benefit\ for\ workers|snorkeling\-allowance\ benefits\ for\ workers|snorkeling\-allowance\ benefit\ for\ everyone|snorkeling\-allowance\ benefits\ for\ everyone|snorkeling\-allowance\ benefit\ for\ team\ members|snorkeling\-allowance\ benefits\ for\ team\ members|snorkeling\-allowance\ benefit\ for\ colleagues|snorkeling\-allowance\ benefits\ for\ colleagues|snorkeling\-allowance\ benefit\ for\ contractors|snorkeling\-allowance\ benefits\ for\ contractors|snorkeling\-allowance\ benefit\ for\ interns|snorkeling\-allowance\ benefits\ for\ interns|snorkeling\-allowance\ benefit\ package|snorkeling\-allowance\ benefits\ package|snorkeling\-allowance\ benefit\ scheme|snorkeling\-allowance\ benefits\ scheme|snorkeling\-allowance\ benefit\ policy|snorkeling\-allowance\ benefits\ policy|snorkeling\-allowance\ benefit\ perk|snorkeling\-allowance\ benefits\ perk|snorkeling\-allowance\ benefit\ options|snorkeling\-allowance\ benefits\ options|snorkeling\ allowance\ benefit\ \$3500|snorkeling\ allowance\ benefits\ \$3500|snorkeling\ allowance\ benefit\ worth\ \$3500|snorkeling\ allowance\ benefits\ worth\ \$3500|snorkeling\ allowance\ benefit\ up\ to\ \$3500|snorkeling\ allowance\ benefits\ up\ to\ \$3500|snorkeling\ allowance\ benefit\ \$625|snorkeling\ allowance\ benefits\ \$625|snorkeling\ allowance\ benefit\ \$675|snorkeling\ allowance\ benefits\ \$675|snorkeling\ allowance\ benefit\ for\ stepparents|snorkeling\ allowance\ benefits\ for\ stepparents|snorkeling\ allowance\ benefit\ for\ stepmothers|snorkeling\ allowance\ benefits\ for\ stepmothers|snorkeling\ allowance\ benefit\ for\ stepfathers|snorkeling\ allowance\ benefits\ for\ stepfathers|snorkeling\ allowance\ benefit\ for\ godparents|snorkeling\ allowance\ benefits\ for\ godparents|snorkeling\ allowance\ benefit\ for\ godmothers|snorkeling\ allowance\ benefits\ for\ godmothers|snorkeling\ allowance\ benefit\ for\ godfathers|snorkeling\ allowance\ benefits\ for\ godfathers|snorkeling\ allowance\ benefit\ for\ boyfriends|snorkeling\ allowance\ benefits\ for\ boyfriends|snorkeling\ allowance\ benefit\ for\ girlfriends|snorkeling\ allowance\ benefits\ for\ girlfriends|snorkeling\ allowance\ benefit\ marketplace|snorkeling\ allowance\ benefits\ marketplace|snorkeling\ allowance\ benefit\ store|snorkeling\ allowance\ benefits\ store|snorkeling\ allowance\ benefit\ shop|snorkeling\ allowance\ benefits\ shop|snorkeling\ allowance\ benefit\ catalog|snorkeling\ allowance\ benefits\ catalog|snorkeling\ allowance\ benefit\ catalogue|snorkeling\ allowance\ benefits\ catalogue|snorkeling\ allowance\ benefit\ directory|snorkeling\ allowance\ benefits\ directory|snorkeling\ allowance\ benefit\ guide|snorkeling\ allowance\ benefits\ guide|snorkeling\ allowance\ benefit\ handbook|snorkeling\ allowance\ benefits\ handbook|snorkeling\ allowance\ benefit\ every\ other\ month|snorkeling\ allowance\ benefits\ every\ other\ month|snorkeling\ allowance\ benefit\ every\ other\ year|snorkeling\ allowance\ benefits\ every\ other\ year|snorkeling\ allowance\ benefit\ every\ other\ week|snorkeling\ allowance\ benefits\ every\ other\ week|snorkeling\ allowance\ benefit\ twice\ weekly|snorkeling\ allowance\ benefits\ twice\ weekly|snorkeling\ allowance\ benefit\ twice\ monthly|snorkeling\ allowance\ benefits\ twice\ monthly|snorkeling\ allowance\ benefit\ twice\ yearly|snorkeling\ allowance\ benefits\ twice\ yearly|snorkeling\ allowance\ benefit\ once\ weekly|snorkeling\ allowance\ benefits\ once\ weekly|snorkeling\ allowance\ benefits\.\.\.|"snorkeling\ allowance\ benefit"|"snorkeling\ allowance\ benefits"|'snorkeling\ allowance\ benefit'|'snorkeling\ allowance\ benefits'|“snorkeling\ allowance\ benefit”|“snorkeling\ allowance\ benefits”|‘snorkeling\ allowance\ benefit’|‘snorkeling\ allowance\ benefits’|\[snorkeling\ allowance\ benefit\]|\[snorkeling\ allowance\ benefits\]|\{snorkeling\ allowance\ benefit\}|\{snorkeling\ allowance\ benefits\}|«snorkeling\ allowance\ benefit»|«snorkeling\ allowance\ benefits»|\(snorkeling\ allowance\ benefit|\(snorkeling\ allowance\ benefits|\[snorkeling\ allowance\ benefit|\[snorkeling\ allowance\ benefits|snorkeling​\ allowance\ benefit|snorkeling​\ allowance\ benefits|snorkeling\ allowance\ bene​fit|snorkeling\ allowance\ bene​fits|snorkeling‌\ allowance\ benefit|snorkeling‌\ allowance\ benefits|snorkeling\ allowance\ bene‌fit|snorkeling\ allowance\ bene‌fits|snorkeling‍\ allowance\ benefit|snorkeling‍\ allowance\ benefits|snorkeling\ allowance\ bene‍fit|snorkeling\ allowance\ bene‍fits|snorkeling­\ allowance\ benefit|snorkeling­\ allowance\ benefits|snorkeling\ allowance\ bene­fit|snorkeling\ allowance\ bene­fits|snorkeling⁠\ allowance\ benefit|snorkeling⁠\ allowance\ benefits|snorkeling\ allowance\ bene⁠fit|snorkeling\ allowance\ bene⁠fits|snorkeling﻿\ allowance\ benefit|snorkeling﻿\ allowance\ benefits|snorkeling\ allowance\ bene﻿fit|snorkeling\ allowance\ bene﻿fits|snorkeling\ allowance\ benefit\ \&\ perks|snorkeling\ allowance\ benefits\ \&\ perks|snorkeling\ allowance\ benefit\ \+\ perks|snorkeling\ allowance\ benefits\ \+\ perks|snorkeling\ allowance\ benefit\ \&\ benefits|snorkeling\ allowance\ benefits\ \&\ benefits|snorkeling\ allowance\ benefit\ \+\ benefits|snorkeling\ allowance\ benefits\ \+\ benefits|snorkeling\ allowance\ benefit\ \&\ extras|snorkeling\ allowance\ benefits\ \&\ extras|snorkeling\ allowance\ benefit\ \+\ extras|snorkeling\ allowance\ benefits\ \+\ extras|plus\ snorkeling\ allowance\ benefit|plus\ snorkeling\ allowance\ benefits|plus\ snorkeling\ allowance\ benefit\ program|plus\ snorkeling\ allowance\ benefits\ program|also\ snorkeling\ allowance\ benefit|also\ snorkeling\ allowance\ benefits|also\ snorkeling\ allowance\ benefit\ program|also\ snorkeling\ allowance\ benefits\ program|our\ snorkeling\ allowance\ benefit\ scheme|our\ snorkeling\ allowance\ benefits\ scheme|our\ snorkeling\ allowance\ benefit\ perk|our\ snorkeling\ allowance\ benefits\ perk|your\ snorkeling\ allowance\ benefits\ program|your\ snorkeling\ allowance\ benefits\ plan|your\ snorkeling\ allowance\ benefit\ package|your\ snorkeling\ allowance\ benefits\ package|your\ snorkeling\ allowance\ benefit\ scheme|your\ snorkeling\ allowance\ benefits\ scheme|your\ snorkeling\ allowance\ benefit\ perk|your\ snorkeling\ allowance\ benefits\ perk|the\ snorkeling\ allowance\ benefits\ program|the\ snorkeling\ allowance\ benefits\ scheme|the\ snorkeling\ allowance\ benefits\ perk|a\ snorkeling\ allowance\ benefits\ scheme|a\ snorkeling\ allowance\ benefits\ perk|free\ snorkeling\ allowance\ benefit\ package|free\ snorkeling\ allowance\ benefits\ package|free\ snorkeling\ allowance\ benefit\ scheme|free\ snorkeling\ allowance\ benefits\ scheme|free\ snorkeling\ allowance\ benefit\ perk|free\ snorkeling\ allowance\ benefits\ perk|staff\ snorkeling\ allowance\ benefits\ program|staff\ snorkeling\ allowance\ benefit\ plan|staff\ snorkeling\ allowance\ benefits\ plan|staff\ snorkeling\ allowance\ benefit\ package|staff\ snorkeling\ allowance\ benefits\ package|staff\ snorkeling\ allowance\ benefit\ scheme|staff\ snorkeling\ allowance\ benefits\ scheme|staff\ snorkeling\ allowance\ benefit\ perk|staff\ snorkeling\ allowance\ benefits\ perk|employee\ snorkeling\ allowance\ benefits\ plan|employee\ snorkeling\ allowance\ benefit\ package|employee\ snorkeling\ allowance\ benefits\ package|employee\ snorkeling\ allowance\ benefit\ scheme|employee\ snorkeling\ allowance\ benefits\ scheme|employee\ snorkeling\ allowance\ benefit\ perk|employee\ snorkeling\ allowance\ benefits\ perk|monthly\ snorkeling\ allowance\ benefit\ scheme|monthly\ snorkeling\ allowance\ benefits\ scheme|monthly\ snorkeling\ allowance\ benefit\ perk|monthly\ snorkeling\ allowance\ benefits\ perk|annual\ snorkeling\ allowance\ benefits\ program|annual\ snorkeling\ allowance\ benefits\ plan|annual\ snorkeling\ allowance\ benefits\ package|annual\ snorkeling\ allowance\ benefit\ scheme|annual\ snorkeling\ allowance\ benefits\ scheme|annual\ snorkeling\ allowance\ benefit\ perk|annual\ snorkeling\ allowance\ benefits\ perk|generous\ snorkeling\ allowance\ benefits\ plan|generous\ snorkeling\ allowance\ benefits\ package|generous\ snorkeling\ allowance\ benefit\ scheme|generous\ snorkeling\ allowance\ benefits\ scheme|generous\ snorkeling\ allowance\ benefit\ perk|generous\ snorkeling\ allowance\ benefits\ perk|paid\ snorkeling\ allowance\ benefit\ program|paid\ snorkeling\ allowance\ benefits\ program|paid\ snorkeling\ allowance\ benefit\ plan|paid\ snorkeling\ allowance\ benefits\ plan|paid\ snorkeling\ allowance\ benefit\ package|paid\ snorkeling\ allowance\ benefits\ package|paid\ snorkeling\ allowance\ benefit\ scheme|paid\ snorkeling\ allowance\ benefits\ scheme|paid\ snorkeling\ allowance\ benefit\ perk|paid\ snorkeling\ allowance\ benefits\ perk|includes\ snorkeling\ allowance\ benefit\ program|includes\ snorkeling\ allowance\ benefits\ program|includes\ snorkeling\ allowance\ benefit\ plan|includes\ snorkeling\ allowance\ benefits\ plan|includes\ snorkeling\ allowance\ benefit\ package|includes\ snorkeling\ allowance\ benefits\ package|includes\ snorkeling\ allowance\ benefit\ scheme|includes\ snorkeling\ allowance\ benefits\ scheme|includes\ snorkeling\ allowance\ benefit\ perk|includes\ snorkeling\ allowance\ benefits\ perk|with\ snorkeling\ allowance\ benefit\ program|with\ snorkeling\ allowance\ benefits\ program|with\ snorkeling\ allowance\ benefit\ plan|with\ snorkeling\ allowance\ benefits\ plan|with\ snorkeling\ allowance\ benefit\ package|with\ snorkeling\ allowance\ benefits\ package|with\ snorkeling\ allowance\ benefit\ scheme|with\ snorkeling\ allowance\ benefits\ scheme|with\ snorkeling\ allowance\ benefit\ perk|with\ snorkeling\ allowance\ benefits\ perk|snorkeling\ allowance\ benefit\ for\ fiances|snorkeling\ allowance\ benefits\ for\ fiances|snorkeling\ allowance\ benefit\ for\ fiancees|snorkeling\ allowance\ benefits\ for\ fiancees|snorkeling\ allowance\ benefit\ for\ roommates|snorkeling\ allowance\ benefits\ for\ roommates|snorkeling\ allowance\ benefit\ for\ housemates|snorkeling\ allowance\ benefits\ for\ housemates|snorkeling\ allowance\ benefit\ for\ neighbors|snorkeling\ allowance\ benefits\ for\ neighbors|snorkeling\ allowance\ benefit\ for\ neighbours|snorkeling\ allowance\ benefits\ for\ neighbours|snorkeling\ allowance\ benefit\ for\ guests|snorkeling\ allowance\ benefits\ for\ guests|snorkeling\ allowance\ benefit\ for\ visitors|snorkeling\ allowance\ benefits\ for\ visitors|snorkeling\ allowance\ benefit\ lounge|snorkeling\ allowance\ benefits\ lounge|snorkeling\ allowance\ benefit\ room|snorkeling\ allowance\ benefits\ room|snorkeling\ allowance\ benefit\ space|snorkeling\ allowance\ benefits\ space|snorkeling\ allowance\ benefit\ area|snorkeling\ allowance\ benefits\ area|snorkeling\ allowance\ benefit\ zone|snorkeling\ allowance\ benefits\ zone|snorkeling\ allowance\ benefit\ corner|snorkeling\ allowance\ benefits\ corner|snorkeling\ allowance\ benefit\ hub|snorkeling\ allowance\ benefits\ hub|snorkeling\ allowance\ benefit\ club|snorkeling\ allowance\ benefits\ club|snorkeling\ allowance\ benefit\ \$4000|snorkeling\ allowance\ benefits\ \$4000|snorkeling\ allowance\ benefit\ worth\ \$4000|snorkeling\ allowance\ benefits\ worth\ \$4000|snorkeling\ allowance\ benefit\ up\ to\ \$4000|snorkeling\ allowance\ benefits\ up\ to\ \$4000|snorkeling\ allowance\ benefit\ \$725|snorkeling\ allowance\ benefits\ \$725|snorkeling\ allowance\ benefit\ \$775|snorkeling\ allowance\ benefits\ \$775|snorkeling\ allowance\ benefit\ every\ fortnight|snorkeling\ allowance\ benefits\ every\ fortnight|snorkeling\ allowance\ benefit\ fortnightly|snorkeling\ allowance\ benefits\ fortnightly|snorkeling\ allowance\ benefit\ biweekly|snorkeling\ allowance\ benefits\ biweekly|snorkeling\ allowance\ benefit\ every\ two\ weeks|snorkeling\ allowance\ benefits\ every\ two\ weeks|snorkeling\ allowance\ benefit\ every\ two\ months|snorkeling\ allowance\ benefits\ every\ two\ months|snorkeling\ allowance\ benefit\~|snorkeling\ allowance\ benefits\~|snorkeling\ allowance\ benefit\*|snorkeling\ allowance\ benefits\*|snorkeling\ allowance\ benefit\ for\ landlords|snorkeling\ allowance\ benefits\ for\ landlords|snorkeling\ allowance\ benefit\ for\ landladies|snorkeling\ allowance\ benefits\ for\ landladies|snorkeling\ allowance\ benefit\ for\ tenants|snorkeling\ allowance\ benefits\ for\ tenants|snorkeling\ allowance\ benefit\ for\ renters|snorkeling\ allowance\ benefits\ for\ renters|snorkeling\ allowance\ benefit\ for\ homeowners|snorkeling\ allowance\ benefits\ for\ homeowners|snorkeling\ allowance\ benefit\ for\ residents|snorkeling\ allowance\ benefits\ for\ residents|snorkeling\ allowance\ benefit\ for\ occupants|snorkeling\ allowance\ benefits\ for\ occupants|snorkeling\ allowance\ benefit\ for\ dwellers|snorkeling\ allowance\ benefits\ for\ dwellers|snorkeling\ allowance\ benefit\ for\ lodgers|snorkeling\ allowance\ benefits\ for\ lodgers|snorkeling\ allowance\ benefit\ for\ boarders|snorkeling\ allowance\ benefits\ for\ boarders|snorkeling\ allowance\ benefit\ arena|snorkeling\ allowance\ benefits\ arena|snorkeling\ allowance\ benefit\ stadium|snorkeling\ allowance\ benefits\ stadium|snorkeling\ allowance\ benefit\ venue|snorkeling\ allowance\ benefits\ venue|snorkeling\ allowance\ benefit\ campus|snorkeling\ allowance\ benefits\ campus|snorkeling\ allowance\ benefit\ facility|snorkeling\ allowance\ benefits\ facility|snorkeling\ allowance\ benefit\ complex|snorkeling\ allowance\ benefits\ complex|snorkeling\ allowance\ benefit\ pavilion|snorkeling\ allowance\ benefits\ pavilion|snorkeling\ allowance\ benefit\ terrace|snorkeling\ allowance\ benefits\ terrace|snorkeling\ allowance\ benefit\ balcony|snorkeling\ allowance\ benefits\ balcony|snorkeling\ allowance\ benefit\ deck|snorkeling\ allowance\ benefits\ deck|snorkeling\ allowance\ benefit\ patio|snorkeling\ allowance\ benefits\ patio|snorkeling\ allowance\ benefit\ \$4500|snorkeling\ allowance\ benefits\ \$4500|snorkeling\ allowance\ benefit\ worth\ \$4500|snorkeling\ allowance\ benefits\ worth\ \$4500|snorkeling\ allowance\ benefit\ up\ to\ \$4500|snorkeling\ allowance\ benefits\ up\ to\ \$4500|snorkeling\ allowance\ benefit\ \$825|snorkeling\ allowance\ benefits\ \$825|snorkeling\ allowance\ benefit\ \$875|snorkeling\ allowance\ benefits\ \$875|snorkeling\ allowance\ benefit\ each\ quarter|snorkeling\ allowance\ benefits\ each\ quarter|snorkeling\ allowance\ benefit\ per\ quarter|snorkeling\ allowance\ benefits\ per\ quarter|snorkeling\ allowance\ benefit\ every\ semester|snorkeling\ allowance\ benefits\ every\ semester|snorkeling\ allowance\ benefit\ each\ semester|snorkeling\ allowance\ benefits\ each\ semester|snorkeling\ allowance\ benefit\ per\ semester|snorkeling\ allowance\ benefits\ per\ semester|snorkeling\ allowance\ benefit\ every\ trimester|snorkeling\ allowance\ benefits\ every\ trimester|snorkeling\ allowance\ benefit\^|snorkeling\ allowance\ benefits\^|snorkeling\ allowance\ benefit\#|snorkeling\ allowance\ benefits\#|snorkeling\ allowance\ benefit@|snorkeling\ allowance\ benefits@|•snorkeling\ allowance\ benefit|•snorkeling\ allowance\ benefits|\*\ snorkeling\ allowance\ benefit|\*\ snorkeling\ allowance\ benefits|>\ snorkeling\ allowance\ benefit|>\ snorkeling\ allowance\ benefits|—\ snorkeling\ allowance\ benefit|—\ snorkeling\ allowance\ benefits|–\ snorkeling\ allowance\ benefit|–\ snorkeling\ allowance\ benefits|enjoy\ snorkeling\ allowance\ benefit|enjoy\ snorkeling\ allowance\ benefits|enjoy\ snorkeling\ allowance\ benefit\ program|enjoy\ snorkeling\ allowance\ benefits\ program|get\ snorkeling\ allowance\ benefit|get\ snorkeling\ allowance\ benefits|get\ snorkeling\ allowance\ benefit\ program|get\ snorkeling\ allowance\ benefits\ program|receive\ snorkeling\ allowance\ benefit|receive\ snorkeling\ allowance\ benefits|receive\ snorkeling\ allowance\ benefit\ program|receive\ snorkeling\ allowance\ benefits\ program|offering\ snorkeling\ allowance\ benefit|offering\ snorkeling\ allowance\ benefits|offering\ snorkeling\ allowance\ benefit\ program|offering\ snorkeling\ allowance\ benefits\ program|providing\ snorkeling\ allowance\ benefit|providing\ snorkeling\ allowance\ benefits|providing\ snorkeling\ allowance\ benefit\ program|providing\ snorkeling\ allowance\ benefits\ program|featuring\ snorkeling\ allowance\ benefit|featuring\ snorkeling\ allowance\ benefits|featuring\ snorkeling\ allowance\ benefit\ program|featuring\ snorkeling\ allowance\ benefits\ program|snorkeling\ allowance\ benefit\ \&\ rewards|snorkeling\ allowance\ benefits\ \&\ rewards|snorkeling\ allowance\ benefit\ \+\ rewards|snorkeling\ allowance\ benefits\ \+\ rewards|snorkeling\ allowance\ benefit\ \&\ savings|snorkeling\ allowance\ benefits\ \&\ savings|snorkeling\ allowance\ benefit\ \+\ savings|snorkeling\ allowance\ benefits\ \+\ savings|snorkeling\ allowance\ benefit\ \&\ discounts|snorkeling\ allowance\ benefits\ \&\ discounts|snorkeling\ allowance\ benefit\ \+\ discounts|snorkeling\ allowance\ benefits\ \+\ discounts|‹snorkeling\ allowance\ benefit›|‹snorkeling\ allowance\ benefits›|„snorkeling\ allowance\ benefit“|„snorkeling\ allowance\ benefits“|〈snorkeling\ allowance\ benefit〉|〈snorkeling\ allowance\ benefits〉|​snorkeling\ allowance\ benefit|​snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit​|snorkeling\ allowance\ benefits​|⁠snorkeling\ allowance\ benefit|⁠snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit⁠|snorkeling\ allowance\ benefits⁠|﻿snorkeling\ allowance\ benefit|﻿snorkeling\ allowance\ benefits|snorkeling\ allowance\ benefit﻿|snorkeling\ allowance\ benefits﻿)[.!)]?$/.test(x));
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
